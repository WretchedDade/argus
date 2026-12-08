import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrations } from "./migrations.ts";
import * as events from "./events.ts";
import * as prs from "./prs.ts";
import type { PrUpsert } from "../types.ts";
import { reconcile } from "../ado/reconcile.ts";
import { normalizePr } from "../ado/normalize.ts";
import { fetchAuthorMeta } from "../ado/authorMeta.ts";
import { listPrPolicies, setAuthProvider, useBroker } from "../ado/client.ts";
import { describe, it, vi } from "vitest";

describe("server/store/prs", () => {
    function open(): DatabaseSync {
        const db = new DatabaseSync(":memory:");
        for (const m of migrations) m.up(db);
        return db;
    }

    function pr(canonical: string, over: Partial<PrUpsert> = {}): PrUpsert {
        return {
            canonical,
            org: "o",
            project: "p",
            repo: "r",
            number: 1,
            title: "title",
            description: "",
            author: "alice",
            isVendor: false,
            role: "reviewer",
            teams: [],
            isDraft: false,
            lastCommitSha: "sha1",
            lastCommitAt: null,
            prCreatedAt: null,
            sourceBranch: null,
            targetBranch: null,
            ...over,
        };
    }

    const current = normalizePr(
        {
            pullRequestId: 1,
            title: "Edited title",
            status: "active",
            isDraft: false,
            mergeStatus: "succeeded",
            creationDate: new Date().toISOString(),
            repository: { name: "r", id: "repo", project: { id: "project" } },
            lastMergeSourceCommit: { commitId: "sha1" },
            sourceRefName: "refs/heads/new",
            targetRefName: "refs/heads/release",
        },
        "o",
        "p",
        { role: "author", teams: [], reviewState: null, otherVotes: [] },
    );

    it("upsertPr inserts, then refreshes ADO columns and keeps triage columns", () => {
        const db = open();
        prs.upsertPr(db, pr("c", { title: "one" }));
        prs.setLane(db, "c", "quick");
        prs.upsertPr(db, pr("c", { title: "two" }));
        const row = prs.getPr(db, "c");
        assert.equal(row?.title, "two");
        assert.equal(row?.lane, "quick");
        assert.equal(prs.findCanonicalByNumber(db, 1), "c");
        assert.equal(prs.findCanonicalByNumber(db, 99), null);
    });

    it("derives queued reviews from events without changing votes or completed counts", () => {
        const db = open();
        prs.upsertPr(db, pr("a"));
        prs.upsertPr(db, pr("b", { number: 2 }));
        for (const outcome of [
            "reviewed",
            "review_provisional",
            "review_queue_cleared",
        ] as const) {
            const completedCount = prs.getPr(db, "a")?.reviewCount;
            events.appendEvent(db, "a", "review_queued", { mode: "for-me" });
            prs.setReviewSession(db, "a", "session");
            prs.upsertPr(db, pr("a", { title: "Refreshed title" }));
            assert.equal(prs.getPr(db, "a")?.reviewQueued, true);
            assert.equal(
                prs.listPrs(db).find((p) => p.canonical === "a")?.reviewQueued,
                true,
            );
            assert.equal(prs.getPr(db, "b")?.reviewQueued, false);
            assert.equal(prs.getPr(db, "a")?.reviewState, null);
            assert.equal(prs.getPr(db, "a")?.reviewCount, completedCount);
            events.appendEvent(db, "a", outcome, { verdict: "waiting" });
            assert.equal(prs.getPr(db, "a")?.reviewQueued, false);
        }
        db.close();
    });

    it("listPrs hides dismissed and closed PRs by default", () => {
        const db = open();
        prs.upsertPr(db, pr("a", { number: 1 }));
        prs.upsertPr(db, pr("b", { number: 2 }));
        prs.markClosed(db, "b", "merged");
        assert.deepEqual(
            prs.listPrs(db).map((p) => p.canonical),
            ["a"],
        );
        assert.equal(prs.listPrs(db, { includeClosed: true }).length, 2);
    });

    it("keeps a later queue active after an old result or repeated release", () => {
        const db = open();
        prs.upsertPr(db, pr("a"));
        const first = prs.queueReview(db, "a", "delegate");
        assert.ok(first?.token);
        assert.equal(prs.queueReview(db, "a", "delegate"), null);
        prs.recordReview(db, "a", {
            verdict: "waiting",
            provisional: true,
            requestId: first.requestId,
        });
        const second = prs.queueReview(db, "a", "with-me");
        assert.ok(second);
        for (let i = 0; i < 2; i++) {
            const eventCount = events.listEvents(db, "a").length;
            prs.releaseReview(db, "a", first.requestId);
            assert.equal(events.listEvents(db, "a").length, eventCount);
            assert.equal(prs.getPr(db, "a")?.reviewQueued, true);
        }
        prs.recordReview(db, "a", {
            verdict: "waiting",
            requestId: first.requestId,
        });
        assert.equal(prs.getPr(db, "a")?.reviewQueued, true);
        const completed = prs.getPr(db, "a")?.reviewCount;
        prs.releaseReview(db, "a", second.requestId);
        assert.equal(prs.getPr(db, "a")?.reviewQueued, false);
        assert.equal(prs.getPr(db, "a")?.reviewCount, completed);
        const eventCount = events.listEvents(db, "a").length;
        prs.releaseReview(db, "a", second.requestId);
        assert.equal(events.listEvents(db, "a").length, eventCount);
        const third = prs.queueReview(db, "a", "for-me");
        assert.ok(third);
        prs.recordReview(db, "a", {
            verdict: "approved",
            requestId: third.requestId,
        });
        assert.equal(prs.getPr(db, "a")?.reviewQueued, false);
        db.close();
    });

    it("repo scope archives out PRs, keeps named ones, and revives on change", () => {
        const db = open();
        prs.upsertPr(db, pr("t", { number: 1, repo: "x", role: "team" }));
        prs.upsertPr(db, pr("r", { number: 2, repo: "x", role: "reviewer" }));
        const out = prs.setRepoScope(db, "x", "out");
        assert.equal(out.archived, 1);
        assert.equal(out.kept, 1);
        assert.equal(prs.getPr(db, "t")?.dismissed, true);
        assert.equal(prs.listArchived(db).length, 1);
        const back = prs.setRepoScope(db, "x", null);
        assert.equal(back.revived, 1);
        assert.equal(prs.getPr(db, "t")?.dismissed, false);
    });

    it("restorePr keeps an out-of-scope PR visible", () => {
        const db = open();
        prs.upsertPr(db, pr("t", { repo: "x", role: "team" }));
        prs.setRepoScope(db, "x", "out");
        assert.equal(prs.restorePr(db, "t"), true);
        const row = prs.getPr(db, "t");
        assert.equal(row?.dismissed, false);
        assert.equal(row?.outOfScope, false);
        assert.equal(prs.restorePr(db, "t"), false);
    });

    it("automatic review tokens gate the approved verdict", () => {
        const db = open();
        assert.equal(prs.checkVerdictAllowed(db, "c", "approved"), true);
        const token = prs.issueAutomaticReviewToken(db, "c", 1000);
        assert.equal(
            prs.checkVerdictAllowed(db, "c", "approved", undefined, 2000),
            false,
        );
        assert.equal(
            prs.checkVerdictAllowed(db, "c", "waiting", undefined, 2000),
            true,
        );
        assert.equal(
            prs.checkVerdictAllowed(db, "c", "approved", token, 2000),
            true,
        );
        assert.equal(
            prs.checkVerdictAllowed(db, "c", "approved", undefined, 2000),
            true,
        );
    });

    it("automatic review tokens expire and can be revoked", () => {
        const db = open();
        prs.issueAutomaticReviewToken(db, "c", 0);
        const later = 7 * 60 * 60 * 1000;
        assert.equal(
            prs.checkVerdictAllowed(db, "c", "approved", undefined, later),
            true,
        );
        const token = prs.issueAutomaticReviewToken(db, "c", later);
        prs.revokeAutomaticReviewToken(db, "c", token);
        assert.equal(
            prs.checkVerdictAllowed(db, "c", "approved", undefined, later),
            true,
        );
    });

    it("recordReview sets state and appends review events", () => {
        const db = open();
        prs.upsertPr(db, pr("c"));
        prs.recordReview(db, "c", {
            verdict: "approved",
            sha: "sha1",
            sessionId: "s1",
        });
        const row = prs.getPr(db, "c");
        assert.equal(row?.reviewState, "approved");
        assert.equal(row?.reviewedSha, "sha1");
        assert.equal(row?.reviewSessionId, "s1");
        const types = events.listEvents(db, "c").map((e) => e.type);
        assert.deepEqual(types, ["review_state", "reviewed"]);
    });

    it("staleCandidates and archiveStale respect snooze and the preview list", () => {
        const db = open();
        prs.upsertPr(db, pr("old", { number: 1 }));
        prs.upsertPr(db, pr("snoozed", { number: 2 }));
        prs.setSnooze(db, "snoozed", "2999-01-01T00:00:00.000Z");
        const later = Date.now() + 60 * 86_400_000;
        const ids = prs.staleCandidates(db, later, 30).map((c) => c.canonical);
        assert.deepEqual(ids, ["old"]);
        assert.equal(prs.archiveStale(db, ["other"], later), 0);
        assert.equal(prs.archiveStale(db, ["old"], later), 1);
        assert.equal(prs.getPr(db, "old")?.dismissedReason, "stale");
    });

    it("applyPlan rolls back every change when one item fails", () => {
        const db = open();
        const good = {
            upsert: pr("good"),
            events: [],
            votes: {},
            revive: false,
            isAdd: true,
        };
        const bad = { ...good, upsert: null as unknown as PrUpsert };
        assert.throws(() => prs.applyPlan(db, { items: [good, bad] } as never));
        assert.equal(prs.getPr(db, "good"), null);
    });

    it("metadata-only polls keep the activity clock, archive, and user choices", (t) => {
        const db = open();
        t.onTestFinished(() => db.close());
        const key = current.canonical;
        prs.upsertPr(db, pr(key));
        prs.setLane(db, key, "quick");
        prs.setReviewSession(db, key, "session");
        const old = "2000-01-01T00:00:00.000Z";
        db.prepare("UPDATE prs SET updated_at = ? WHERE canonical = ?").run(
            old,
            key,
        );
        let metadata = current;
        const apply = (sha: string | null = "sha1") =>
            prs.applyPlan(
                db,
                reconcile([{ ...metadata, sha }], prs.listSnapshots(db), {
                    nowMs: Date.now(),
                    recencyDays: 7,
                }),
            );
        assert.deepEqual(apply(), { added: 0, updated: 0, events: 0 });
        assert.equal(prs.getPr(db, key)?.title, "Edited title");
        assert.equal(prs.getPr(db, key)?.updatedAt, old);
        assert.equal(prs.getPr(db, key)?.lane, "quick");
        assert.equal(prs.getPr(db, key)?.reviewSessionId, "session");
        assert.deepEqual(prs.prsNeedingFileCount(db)[0]?.sourceBranch, "new");
        assert.equal(prs.prsNeedingFileCount(db)[0]?.targetBranch, "release");
        for (const branch of ["sourceBranch", "targetBranch"] as const) {
            prs.setChangedFiles(db, key, 4, "sha1");
            assert.equal(prs.prsNeedingFileCount(db).length, 0);
            metadata = { ...metadata, [branch]: `changed-${branch}` };
            assert.deepEqual(apply(), { added: 0, updated: 0, events: 0 });
            assert.equal(prs.getPr(db, key)?.changedFiles, null);
            assert.equal(prs.prsNeedingFileCount(db).length, 1);
            assert.equal(prs.getPr(db, key)?.updatedAt, old);
            prs.setChangedFiles(db, key, 5, "sha1");
            apply();
            assert.equal(prs.getPr(db, key)?.changedFiles, 5);
            assert.equal(prs.prsNeedingFileCount(db).length, 0);
        }
        prs.setReviewSession(db, key, null);
        assert.equal(prs.archiveStale(db, [key]), 1);
        prs.setReviewSession(db, key, "archived-session");
        const priorEvents = events.listEvents(db, key);
        apply();
        assert.equal(prs.getPr(db, key)?.dismissedReason, "stale");
        assert.equal(prs.getPr(db, key)?.reviewSessionId, "archived-session");
        assert.deepEqual(events.listEvents(db, key), priorEvents);
        assert.deepEqual(apply("sha2"), { added: 0, updated: 1, events: 1 });
        assert.equal(prs.getPr(db, key)?.dismissed, false);
        assert.equal(prs.getPr(db, key)?.reviewSessionId, null);
        assert.notEqual(prs.getPr(db, key)?.updatedAt, old);
    });

    it("a missing poll SHA keeps the known commit without false activity", (t) => {
        const db = open();
        t.onTestFinished(() => db.close());
        const key = current.canonical;
        const old = "2000-01-01T00:00:00.000Z";
        prs.upsertPr(db, pr(key, { lastCommitAt: old }));
        db.prepare("UPDATE prs SET updated_at = ? WHERE canonical = ?").run(
            old,
            key,
        );
        prs.archiveStale(db, [key]);
        const priorEvents = events.listEvents(db, key);
        for (const sha of [null, "sha1"]) {
            const result = prs.applyPlan(
                db,
                reconcile([{ ...current, sha }], prs.listSnapshots(db), {
                    nowMs: Date.now(),
                    recencyDays: 7,
                }),
            );
            assert.deepEqual(result, { added: 0, updated: 0, events: 0 });
            const saved = prs.getPr(db, key);
            assert.equal(saved?.lastCommitSha, "sha1");
            assert.equal(saved?.lastCommitAt, old);
            assert.equal(saved?.updatedAt, old);
            assert.equal(saved?.dismissedReason, "stale");
            assert.deepEqual(events.listEvents(db, key), priorEvents);
        }
    });

    it("author fetches preserve failed fields and refresh successful fields independently", async (t) => {
        const db = open();
        t.onTestFinished(() => db.close());
        prs.upsertPr(db, pr("c"));
        const previous = {
            completable: false,
            blockers: ["Build"],
            activeComments: 3,
            resolvedComments: 2,
            mergeStatus: "succeeded",
            lastSuccessfulAt: {
                policies: "2026-01-01T00:00:00.000Z",
                comments: "2026-01-01T00:00:00.000Z",
            },
        };
        const seed = (meta: object) =>
            db
                .prepare(
                    "UPDATE prs SET author_meta_json = ? WHERE canonical = ?",
                )
                .run(JSON.stringify(meta), "c");
        const fail = () => Promise.reject(new Error("Lookup failed"));
        for (const policiesFail of [false, true]) {
            for (const commentsFail of [false, true]) {
                seed(previous);
                const failures: string[] = [];
                const update = await fetchAuthorMeta(
                    current,
                    "https://dev.azure.com/o",
                    (operation) => {
                        failures.push(operation);
                    },
                    {
                        listPrPolicies: policiesFail
                            ? fail
                            : () => Promise.resolve([]),
                        fetchPrThreads: commentsFail
                            ? fail
                            : () => Promise.resolve([]),
                    },
                );
                assert.equal(update.policies.ok, !policiesFail);
                assert.equal(update.comments.ok, !commentsFail);
                assert.deepEqual(failures, [
                    ...(policiesFail ? ["policies"] : []),
                    ...(commentsFail ? ["authorComments"] : []),
                ]);
                for (const result of [update.policies, update.comments]) {
                    if (result.ok)
                        assert.ok(
                            Number.isFinite(
                                Date.parse(result.lastSuccessfulAt),
                            ),
                        );
                    else assert.match(result.error, /Lookup failed/);
                }
                prs.setAuthorMeta(db, "c", update);
                assert.deepEqual(prs.getPr(db, "c")?.authorMeta, {
                    ...previous,
                    completable: !policiesFail,
                    blockers: policiesFail ? previous.blockers : [],
                    activeComments: commentsFail ? previous.activeComments : 0,
                    resolvedComments: commentsFail
                        ? previous.resolvedComments
                        : 0,
                    lastSuccessfulAt: {
                        policies: update.policies.ok
                            ? update.policies.lastSuccessfulAt
                            : previous.lastSuccessfulAt.policies,
                        comments: update.comments.ok
                            ? update.comments.lastSuccessfulAt
                            : previous.lastSuccessfulAt.comments,
                    },
                });
            }
        }
        const { lastSuccessfulAt: _times, ...legacy } = previous;
        seed(legacy);
        const failed = await fetchAuthorMeta(
            { ...current, repoId: "" },
            "https://dev.azure.com/o",
            () => {},
            {
                listPrPolicies: () => Promise.resolve(null),
                fetchPrThreads: () => {
                    throw new Error("Must not fetch without a repository");
                },
            },
        );
        assert.equal(failed.policies.ok, false);
        assert.equal(failed.comments.ok, false);
        prs.setAuthorMeta(db, "c", failed);
        assert.deepEqual(prs.getPr(db, "c")?.authorMeta, {
            ...legacy,
            lastSuccessfulAt: { policies: null, comments: null },
        });
        const { AdoRestClient } = await import("@devstart/ado-client");
        const previousProvider = useBroker() ? "broker" : "az";
        t.onTestFinished(() => setAuthProvider(previousProvider));
        setAuthProvider("broker");
        let response: unknown;
        vi.spyOn(AdoRestClient.prototype, "request").mockImplementation(
            async () => Response.json(response),
        );
        for (const [payload, valid] of [
            [null, false],
            [{}, false],
            [{ value: null }, false],
            [{ value: {} }, false],
            [{ value: [] }, true],
        ] as const) {
            response = payload;
            seed(previous);
            const update = await fetchAuthorMeta(
                current,
                "https://dev.azure.com/o",
                () => {},
                { listPrPolicies, fetchPrThreads: () => Promise.resolve([]) },
            );
            assert.equal(update.policies.ok, valid);
            assert.equal(update.comments.ok, true);
            prs.setAuthorMeta(db, "c", update);
            const saved = prs.getPr(db, "c")?.authorMeta;
            assert.deepEqual(saved?.blockers, valid ? [] : previous.blockers);
            assert.equal(saved?.completable, valid);
            assert.equal(
                saved?.lastSuccessfulAt?.policies,
                update.policies.ok
                    ? update.policies.lastSuccessfulAt
                    : previous.lastSuccessfulAt.policies,
            );
        }
    });

    it("removePr deletes the row and its events", () => {
        const db = open();
        prs.upsertPr(db, pr("c"));
        prs.setLane(db, "c", "quick");
        prs.removePr(db, "c");
        assert.equal(prs.getPr(db, "c"), null);
        assert.equal(events.listEvents(db, "c").length, 0);
    });

    it("stale sweep approval is stored as a setting", () => {
        const db = open();
        assert.equal(prs.isStaleSweepApproved(db), false);
        prs.approveStaleSweep(db);
        assert.equal(prs.isStaleSweepApproved(db), true);
    });
});
