import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import {
    acknowledgeSkill,
    installSkill,
    replaceSkill,
    syncSkill,
} from "./skill-sync.ts";
import type { UpdateCheckResult } from "./api.ts";
import {
    fetchLatestRelease,
    fetchLatestPluginRelease,
    isNewerVersion,
    type PluginReleaseInfo,
    type ReleaseInfo,
} from "./update-check.ts";
import { buildNotices, type Notice } from "./notices.ts";
import { UpdateJob } from "./update-job.ts";
import { applyUpdate } from "./updater.ts";
import { joinSession, createCanvas } from "@github/copilot-sdk/extension";
import { ArgusStore } from "./db.ts";
import { DEFAULT_INGEST_PORT, setIngestPort } from "./ingest.ts";
import { countReviewComments, fetchPrThreads } from "./ado/client.ts";
import {
    startServer,
    stopInstance,
    startIngestServer,
    type Instance,
    type ServerContext,
} from "./server.ts";
import {
    defaultConfig,
    hasRequiredSetup,
    mergeConfig,
    type ArgusConfig,
    type ConfigOverrides,
} from "./config.ts";
import {
    startPoller,
    stopPoller,
    reconcileOnce,
    runWhenPollerIdle,
    refreshPr,
    trackByNumber,
    getPollerStatus,
    type PollerContext,
} from "./ado/poller.ts";
import { setSession, logger } from "./log.ts";
import {
    choiceFilePath,
    localDbPath,
    oneDriveDbPath,
    resolveDbFile,
    migrateToChoice,
    readChoice,
    writeChoice,
    type DbLocation,
} from "./storage.ts";
import type { StorageInfo } from "./api.ts";
import { readInstallation } from "./installation.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const installation = readInstallation(__dirname);
const DIST_DIR = path.join(__dirname, "dist");
const BOOT_AT = new Date().toISOString();
const log = logger.child({ component: "extension" });

// Where the database lives: see server/storage.ts for the order of choice.
const STORAGE_ENV = { env: process.env, extensionDir: __dirname };
const resolvedStorage = resolveDbFile(STORAGE_ENV);
const DB_FILE = resolvedStorage.file;
// A failed copy must stop startup: opening the target would create an empty
// database and hide the history in the source file.
try {
    const from = migrateToChoice(STORAGE_ENV, resolvedStorage);
    if (from) log.info("Database copied to the selected location");
} catch (err) {
    log.error({ err }, "Database copy failed");
    throw err;
}

const store = new ArgusStore(DB_FILE);

// Effective config = env defaults + saved overrides, read fresh on every call so
// any store write (Settings save, or the poller backfilling `me`) is reflected.
const getConfig = (): ArgusConfig =>
    mergeConfig(defaultConfig(), store.getConfigOverrides());
const saveConfig = (overrides: ConfigOverrides): ArgusConfig => {
    store.saveConfigOverrides(overrides);
    return getConfig();
};

// Backfill the first-run gate for installs that predate it: anyone with saved
// config or tracked PRs has already set things up, so don't show them setup.
if (
    !store.isSetupComplete() &&
    hasRequiredSetup(getConfig()) &&
    (store.counts().prs > 0 ||
        Object.keys(store.getConfigOverrides()).length > 0)
) {
    store.markSetupComplete();
}

const pollerCtx: PollerContext = { store, getConfig };

// One server per open canvas instance; all share the single store and poller.
const instances = new Map<string, Instance>();
let pollerRunning = false;

// Count the comments I authored on a PR (one az call), right after I record a
// verdict. Best-effort: on failure the count stays null and the poller retries.
async function countMyComments(canonical: string): Promise<void> {
    try {
        const cfg = getConfig();
        const pr = store.getPr(canonical);
        if (!cfg.me || !pr) return;
        const threads = await fetchPrThreads(
            cfg.orgUrl,
            pr.project,
            pr.repo,
            pr.number,
        );
        const comments = countReviewComments(threads, cfg.me);
        store.setCommentCounts(canonical, comments.mine, comments.others);
    } catch (err) {
        log.debug(
            { err },
            "Review comment count unavailable; poller will retry",
        );
    }
}

// Record a verdict and kick off the comment count. Shared by the canvas action
// and the headless HTTP ingest endpoint so both paths behave identically.
function doRecordReview(
    canonical: string,
    opts: {
        verdict?: string;
        sha?: string;
        sessionId?: string;
        provisional?: boolean;
        requestId?: string;
    },
): void {
    store.recordReview(canonical, opts);
    if (!opts.provisional) void countMyComments(canonical);
}

// Install the bundled baseline pr-review skill into the user's skills directory,
// so the first-run setup can offer it. Never overwrites an existing pr-review
// skill (the user may have their own tailored one).
const BUNDLED_SKILL = path.join(__dirname, "skills", "pr-review");
const INSTALLED_SKILL = path.join(
    process.env.COPILOT_HOME || path.join(homedir(), ".copilot"),
    "skills",
    "pr-review",
);

// Replace the installed skill with the bundled one. The backup goes outside the
// skills folder, so Copilot does not load it as a second pr-review skill.
function useBundledSkill(): { backupPath: string } {
    if (installation.plugin)
        throw new Error("The plugin manager owns the bundled review skill.");
    const backupPath = path.join(
        path.dirname(path.dirname(INSTALLED_SKILL)),
        "skill-backups",
        `pr-review-${new Date().toISOString().replaceAll(":", "-")}`,
    );
    replaceSkill(BUNDLED_SKILL, INSTALLED_SKILL, backupPath);
    pendingSkillHash = null;
    return { backupPath };
}

function installBaselineSkill(): { installed: boolean; reason?: string } {
    const src = BUNDLED_SKILL;
    if (!existsSync(src))
        return { installed: false, reason: "bundled skill not found" };
    if (installation.plugin) return { installed: true };
    const dest = INSTALLED_SKILL;
    if (existsSync(dest))
        return {
            installed: false,
            reason: "a pr-review skill already exists; left it untouched",
        };
    try {
        installSkill(src, dest);
        return { installed: true };
    } catch (err) {
        log.warn({ err }, "Baseline review skill installation failed");
        return { installed: false, reason: (err as Error).message };
    }
}

const APP_VERSION = installation.version;
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

let latestRelease: ReleaseInfo | null = null;
let latestPluginRelease: PluginReleaseInfo | null = null;
let pendingSkillHash: string | null = null;

try {
    const sync = installation.plugin
        ? { state: "none" as const }
        : syncSkill(BUNDLED_SKILL, INSTALLED_SKILL);
    if (sync.state === "pending") pendingSkillHash = sync.bundledHash;
    if (sync.state === "updated") log.info("Baseline review skill updated");
} catch (err) {
    log.warn({ err }, "Review skill sync failed");
}

async function checkForUpdate(): Promise<void> {
    if (!getConfig().checkForUpdates) return;
    if (installation.plugin) {
        const cached = store.getPluginUpdateCheck();
        latestPluginRelease = cached?.release ?? null;
        if (Date.now() - (cached?.checkedAt ?? 0) < UPDATE_CHECK_INTERVAL_MS)
            return;
        const release = await fetchLatestPluginRelease();
        if (release) {
            latestPluginRelease = release;
            store.setPluginUpdateCheck({ checkedAt: Date.now(), release });
        }
        return;
    }
    // Session hosts share the store, so the last-check time limits GitHub calls to one a day.
    const last = Number(store.getUpdateCheck()?.checkedAt ?? 0);
    const cached = store.getUpdateCheck()?.release ?? null;
    // Entries saved by older builds have no checksumUrl. Fetch again for those.
    if (
        Date.now() - last < UPDATE_CHECK_INTERVAL_MS &&
        (!cached || cached.checksumUrl)
    ) {
        latestRelease = cached;
        return;
    }
    const release = await fetchLatestRelease();
    if (!release) return;
    latestRelease = release;
    store.setUpdateCheck({ checkedAt: Date.now(), release });
}

// Manual check: skips the daily limit and keeps the cached release if GitHub fails.
async function checkForUpdatesNow(): Promise<UpdateCheckResult> {
    if (installation.plugin) {
        const release = await fetchLatestPluginRelease();
        if (release) {
            latestPluginRelease = release;
            store.setPluginUpdateCheck({ checkedAt: Date.now(), release });
        }
        const current =
            release ??
            latestPluginRelease ??
            store.getPluginUpdateCheck()?.release;
        return {
            ok: release !== null,
            latest: current?.version ?? null,
            updateAvailable: current
                ? isNewerVersion(current.version, APP_VERSION)
                : false,
        };
    }
    const release = await fetchLatestRelease();
    if (release) {
        latestRelease = release;
        store.setUpdateCheck({ checkedAt: Date.now(), release });
    }
    const current = release ?? latestRelease;
    return {
        ok: release !== null,
        latest: current?.version ?? null,
        updateAvailable: current
            ? isNewerVersion(current.version, APP_VERSION)
            : false,
    };
}

let updateTimer: NodeJS.Timeout | null = null;

// Runs only while this host has a canvas open, like the poller. The shared
// last-check time still limits GitHub calls if two hosts have a canvas open.
function startUpdateChecks(): void {
    void checkForUpdate();
    updateTimer = setInterval(
        () => void checkForUpdate(),
        UPDATE_CHECK_INTERVAL_MS,
    );
    updateTimer.unref();
}

function stopUpdateChecks(): void {
    if (updateTimer) clearInterval(updateTimer);
    updateTimer = null;
}

function getStorage(): StorageInfo {
    return {
        location: resolvedStorage.location,
        choosable: resolvedStorage.source !== "env",
        oneDriveAvailable: oneDriveDbPath(process.env) !== null,
    };
}

// Saves the choice for the next start. The open database stays in use until
// extensions reload. At that start, Argus copies the database to the new
// location if no file is there yet, and never replaces an existing file.
function setDbLocation(location: DbLocation): {
    ok: boolean;
    restartRequired: boolean;
    reason?: string;
} {
    if (resolvedStorage.source === "env")
        return {
            ok: false,
            restartRequired: false,
            reason: "ARGUS_DB_FILE sets the path",
        };
    const target =
        location === "onedrive"
            ? oneDriveDbPath(process.env)
            : localDbPath(STORAGE_ENV);
    if (!target)
        return {
            ok: false,
            restartRequired: false,
            reason: "OneDrive was not found on this device",
        };
    try {
        writeChoice(STORAGE_ENV, location);
        return {
            ok: true,
            restartRequired: path.resolve(target) !== path.resolve(DB_FILE),
        };
    } catch (err) {
        log.warn({ err }, "Database location choice could not be saved");
        return {
            ok: false,
            restartRequired: false,
            reason: (err as Error).message,
        };
    }
}

function getNotices(): Notice[] {
    return buildNotices({
        legacyDb:
            resolvedStorage.legacyPath && !readChoice(STORAGE_ENV)
                ? {
                      path: resolvedStorage.legacyPath,
                      localPath: localDbPath(STORAGE_ENV),
                      choiceFile: choiceFilePath(STORAGE_ENV),
                  }
                : null,
        appVersion: APP_VERSION,
        release: latestRelease,
        pluginRelease: latestPluginRelease,
        pluginInstalled: installation.plugin,
        checkForUpdates: getConfig().checkForUpdates,
        skill: pendingSkillHash
            ? {
                  bundledHash: pendingSkillHash,
                  bundledPath: BUNDLED_SKILL,
                  installedPath: INSTALLED_SKILL,
              }
            : null,
    });
}

// One job for every canvas and the ingest server, so only one install runs.
const updateJob = new UpdateJob();

const serverCtx = (): ServerContext => ({
    store,
    updateJob,
    bootAt: BOOT_AT,
    distDir: DIST_DIR,
    reconcile: () => reconcileOnce(pollerCtx),
    deleteAllData: () => runWhenPollerIdle(() => store.deleteAllData()),
    refreshPr: (canonical: string) => refreshPr(pollerCtx, canonical),
    trackPr: (number: number) => trackByNumber(pollerCtx, number),
    recordReview: doRecordReview,
    dispatch: (message: string) => session.send(message),
    pollerStatus: getPollerStatus,
    getConfig,
    saveConfig,
    markSetupComplete: () => store.markSetupComplete(),
    installBaselineSkill,
    useBundledSkill: installation.plugin ? undefined : useBundledSkill,
    storage: getStorage,
    setDbLocation,
    getNotices,
    appVersion: APP_VERSION,
    pluginInstalled: installation.plugin,
    checkForUpdatesNow,
    applyUpdate: installation.plugin
        ? undefined
        : async (setPhase) => {
              if (!latestRelease) throw new Error("No release is known yet.");
              await applyUpdate(latestRelease, __dirname, {}, setPhase);
          },
});

const session = await joinSession({
    canvases: [
        createCanvas({
            id: "argus",
            displayName: "Argus",
            description:
                "React + TanStack canvas served by its own Node process.",
            inputSchema: {
                type: "object",
                properties: {},
                additionalProperties: false,
            },
            actions: [
                {
                    name: "acknowledgeSkillMerge",
                    description:
                        "Call after you merged the bundled pr-review skill into the installed one. Clears the skill-update notice.",
                    inputSchema: {
                        type: "object",
                        properties: {},
                        additionalProperties: false,
                    },
                    handler: async () => {
                        if (installation.plugin)
                            throw new Error(
                                "The plugin manager owns the bundled review skill.",
                            );
                        acknowledgeSkill(BUNDLED_SKILL, INSTALLED_SKILL);
                        pendingSkillHash = null;
                        return { ok: true };
                    },
                },
                {
                    name: "linkReviewSession",
                    description:
                        "Link the child session reviewing a PR so re-reviews can re-engage it. Call after spawning the review session.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            canonical: { type: "string" },
                            sessionId: { type: "string" },
                        },
                        required: ["canonical", "sessionId"],
                        additionalProperties: false,
                    },
                    handler: async (ctx) => {
                        const { canonical, sessionId } = (ctx.input ?? {}) as {
                            canonical?: string;
                            sessionId?: string;
                        };
                        if (canonical && sessionId)
                            store.setReviewSession(canonical, sessionId);
                        return { ok: !!(canonical && sessionId) };
                    },
                },
                {
                    name: "recordReview",
                    description:
                        "Record a review outcome for a PR: the verdict, the reviewed commit sha (for re-push detection), and optionally the session that did it.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            canonical: { type: "string" },
                            verdict: {
                                type: "string",
                                description:
                                    "approved | suggestions | rejected | waiting | reviewed",
                            },
                            sha: {
                                type: "string",
                                description: "head commit sha reviewed",
                            },
                            sessionId: { type: "string" },
                            requestId: { type: "string" },
                            provisional: {
                                type: "boolean",
                                description:
                                    "Record Delegate findings with verdict waiting, without completing the review.",
                            },
                        },
                        required: ["canonical"],
                        additionalProperties: false,
                    },
                    handler: async (ctx) => {
                        const {
                            canonical,
                            verdict,
                            sha,
                            sessionId,
                            provisional,
                            requestId,
                        } = (ctx.input ?? {}) as {
                            canonical?: string;
                            verdict?: string;
                            sha?: string;
                            sessionId?: string;
                            provisional?: boolean;
                            requestId?: string;
                        };
                        if (!canonical) return { ok: false };
                        doRecordReview(canonical, {
                            verdict,
                            sha,
                            sessionId,
                            provisional,
                            requestId,
                        });
                        return { ok: true };
                    },
                },
            ],
            open: async (ctx) => {
                let instance = instances.get(ctx.instanceId);
                if (!instance) {
                    instance = {
                        instanceId: ctx.instanceId,
                        server: null,
                        url: null,
                    };
                    instances.set(ctx.instanceId, instance);
                    await startServer(instance, serverCtx());
                }
                // The poller runs only in a host that actually has the canvas open, so it
                // doesn't run in every session's background host. Start it when the first
                // canvas instance opens here.
                if (!pollerRunning) {
                    pollerRunning = true;
                    log.debug("Canvas opened; starting poller in this host");
                    startPoller(pollerCtx);
                    startUpdateChecks();
                }
                return { title: "Argus", url: instance.url! };
            },
            onClose: async (ctx) => {
                const instance = instances.get(ctx.instanceId);
                if (!instance) return;
                instances.delete(ctx.instanceId);
                await stopInstance(instance);
                // Stop polling once this host has no canvas open — nothing here is
                // watching, and headless verdict ingest keeps working independently.
                if (instances.size === 0 && pollerRunning) {
                    pollerRunning = false;
                    log.debug(
                        "Last canvas closed; stopping poller in this host",
                    );
                    stopPoller();
                    stopUpdateChecks();
                }
            },
        }),
    ],
});

setSession(session);

// Headless verdict ingest: a fixed-port HTTP listener so review sessions can
// record via a plain POST — no canvas, no per-session extension host. Stays on
// regardless of any open canvas (first host to bind wins). The poller is
// separate and runs only in a canvas-open host (see the canvas open/onClose).
const INGEST_PORT = Number(
    process.env.ARGUS_INGEST_PORT ?? DEFAULT_INGEST_PORT,
);
setIngestPort(INGEST_PORT);
const ingestServer = startIngestServer(serverCtx(), INGEST_PORT);

log.info({ version: APP_VERSION, counts: store.counts() }, "Argus loaded");

// Release loopback ports and close the store cleanly on teardown.
let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "Argus shutting down");
    stopPoller();
    if (ingestServer) ingestServer.close();
    await Promise.race([
        Promise.all([...instances.values()].map(stopInstance)),
        new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    store.close();
    process.exit(0);
}
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
