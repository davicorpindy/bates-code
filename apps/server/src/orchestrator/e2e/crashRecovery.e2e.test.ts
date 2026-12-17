// oxlint-disable-next-line effecttsgo/node-builtin-import -- verifies orphaned worktree cleanup on disk
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins temp worktree file paths
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { BatesStore } from "@t3tools/bates-core";
import { DEFAULT_CATEGORY_CATALOG, WorktreePool } from "@t3tools/bates-orchestrator";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe } from "vite-plus/test";

import { BatesProjectDatabase } from "../../persistence/bates/BatesProjectDatabase.ts";
import { BatesOrchestratorService, BatesOrchestratorServiceError } from "../index.ts";
import { buildManualPlanDraft, initTempE2ERepo, runGit, writeScopedFile } from "./e2eFixtures.ts";

const isOrchestratorServiceError = Schema.is(BatesOrchestratorServiceError);

describe("Crash Recovery & Governance Gate E2E", () => {
  it.live(
    "reconciles mid-flight crash: sweeps expired leases (and dead-letters on max_reclaims), cleans orphaned dirty worktrees, preserves completed cards idempotently, and finishes DAG",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-e2e-crash-" });
        const { repoRoot, mainSha } = yield* Effect.promise(() => initTempE2ERepo(tmpDir));

        const initialLayer = BatesOrchestratorService.makeLayer({
          defaultProjectRoot: repoRoot,
          dbOptions: { readerWorker: false, writerWorker: false },
        }).pipe(Layer.provide(NodeServices.layer));

        const dbLayer = BatesProjectDatabase.layer.pipe(Layer.provide(NodeServices.layer));

        let runId = "";
        let integrationBranch = "";
        let doneCardId = "";
        let reclaimableCardId = "";
        let deadLetterCardId = "";
        let downstreamCardId = "";
        let reclaimWtPath = "";
        let deadLetterWtPath = "";

        // Phase 1: Seed a multi-card run, simulate partial completion + mid-flight crash state in DB & disk.
        yield* Effect.gen(function* () {
          const svc = yield* BatesOrchestratorService;
          const dbSvc = yield* BatesProjectDatabase;
          const wtPool = yield* WorktreePool;

          const draft = buildManualPlanDraft({
            planId: "plan_crash_recovery",
            title: "Crash Recovery Plan",
            goal: "Recover expired leases, dead-letter max_reclaims, clean orphaned worktrees, and finish DAG",
            projectRoot: repoRoot,
            maxConcurrency: 3,
            cards: [
              {
                tempId: "card_done",
                title: "Already completed card",
                description: "Already done before crash",
                priority: "P0",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/a/done/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Must never be re-run after restart",
              },
              {
                tempId: "card_reclaimable",
                title: "Reclaimable crashed card",
                description: "Crashed mid-flight with expired lease",
                priority: "P0",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/a/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Reclaimed and re-executed cleanly",
              },
              {
                tempId: "card_dead_letter",
                title: "Dead-lettered crashed card",
                description: "At max_reclaims - 1 before crash",
                priority: "P1",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/b/dead/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Exceeds max_reclaims and moves to blocked",
              },
              {
                tempId: "card_downstream",
                title: "Downstream card after reclaimable",
                description: "Waits for card_reclaimable",
                priority: "P1",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/b/**"],
                dependsOn: ["card_reclaimable"],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Runs after reclaimed card finishes",
              },
            ],
          });

          const committed = yield* svc.commitPlan({
            projectRoot: repoRoot,
            draft,
            options: { baseBranch: "main" },
          });
          runId = committed.run.id;
          integrationBranch = committed.run.integration_branch!;
          doneCardId = committed.tempIdToCardId["card_done"]!;
          reclaimableCardId = committed.tempIdToCardId["card_reclaimable"]!;
          deadLetterCardId = committed.tempIdToCardId["card_dead_letter"]!;
          downstreamCardId = committed.tempIdToCardId["card_downstream"]!;

          // Create orphaned dirty worktrees on disk for the two crashed cards.
          const reclaimWt = yield* wtPool.createWorktree({
            repoPath: repoRoot,
            cardSlug: reclaimableCardId,
            baseBranch: "main",
          });
          reclaimWtPath = reclaimWt.worktreePath;
          yield* Effect.promise(() =>
            writeScopedFile(reclaimWtPath, "packages/a/dirty-orphan.ts", "crash residue\n"),
          );

          const deadWt = yield* wtPool.createWorktree({
            repoPath: repoRoot,
            cardSlug: deadLetterCardId,
            baseBranch: "main",
          });
          deadLetterWtPath = deadWt.worktreePath;
          yield* Effect.promise(() =>
            writeScopedFile(deadLetterWtPath, "packages/b/dead/dirty-orphan.ts", "dead residue\n"),
          );

          // Simulate pre-crash DB state: card_done finished; reclaimable & dead_letter expired mid-flight.
          const pastIso = "2020-01-01T00:00:00.000Z";
          const nowIso = "2026-12-17T18:10:00.000Z";
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              UPDATE orchestrator_runs
              SET status = 'running', started_at = ${nowIso}, updated_at = ${nowIso}
              WHERE id = ${runId}
            `;

            // Mark card_done as already completed with succeeded attempt & merged integration entry.
            yield* sql`
              UPDATE cards SET "column" = 'done', version = 2, updated_at = ${nowIso}
              WHERE id = ${doneCardId}
            `;
            yield* sql`
              INSERT INTO run_attempts (
                id, run_id, card_id, attempt_number, category_slug, agent_id, session_id,
                lease_token, provider_kind, model_tier, model_id, isolation_mode,
                status, cost_usd, input_tokens, output_tokens, started_at, ended_at, created_at
              ) VALUES (
                'att_pre_done', ${runId}, ${doneCardId}, 1, 'coder', 'coder-pre', 'sess_pre_done',
                99, 'mock_replay', 'cheap', 'mock-cheap', 'git_worktree',
                'succeeded', 0.001, 50, 20, ${nowIso}, ${nowIso}, ${nowIso}
              )
            `;

            // Set card_reclaimable to in_progress with expired lease and orphaned running attempt.
            yield* sql`
              UPDATE cards
              SET "column" = 'in_progress', reclaim_count = 0, max_reclaims = 3,
                  worktree_path = ${reclaimWtPath}, branch = ${reclaimWt.branch},
                  version = 2, updated_at = ${nowIso}
              WHERE id = ${reclaimableCardId}
            `;
            yield* sql`
              INSERT INTO leases (
                id, card_id, agent_id, session_id, lease_token,
                lease_expires_at, last_heartbeat_at, status, created_at
              ) VALUES (
                'lease_orphan_reclaim', ${reclaimableCardId}, 'coder-crashed-1', 'sess_crashed_1', 1001,
                ${pastIso}, ${pastIso}, 'active', ${pastIso}
              )
            `;
            yield* sql`
              INSERT INTO run_attempts (
                id, run_id, card_id, attempt_number, category_slug, agent_id, session_id,
                lease_token, provider_kind, model_tier, model_id, isolation_mode,
                worktree_path, branch, status, cost_usd, input_tokens, output_tokens, started_at, created_at
              ) VALUES (
                'att_orphan_reclaim', ${runId}, ${reclaimableCardId}, 1, 'coder', 'coder-crashed-1', 'sess_crashed_1',
                1001, 'mock_replay', 'cheap', 'mock-cheap', 'git_worktree',
                ${reclaimWtPath}, ${reclaimWt.branch}, 'running', 0, 0, 0, ${pastIso}, ${pastIso}
              )
            `;

            // Set card_dead_letter to reclaim_count = 2, max_reclaims = 3 -> next expiry dead-letters to blocked.
            yield* sql`
              UPDATE cards
              SET "column" = 'in_progress', reclaim_count = 2, max_reclaims = 3,
                  worktree_path = ${deadLetterWtPath}, branch = ${deadWt.branch},
                  version = 4, updated_at = ${nowIso}
              WHERE id = ${deadLetterCardId}
            `;
            yield* sql`
              INSERT INTO leases (
                id, card_id, agent_id, session_id, lease_token,
                lease_expires_at, last_heartbeat_at, status, created_at
              ) VALUES (
                'lease_orphan_dead', ${deadLetterCardId}, 'coder-crashed-2', 'sess_crashed_2', 1002,
                ${pastIso}, ${pastIso}, 'active', ${pastIso}
              )
            `;
            yield* sql`
              INSERT INTO run_attempts (
                id, run_id, card_id, attempt_number, category_slug, agent_id, session_id,
                lease_token, provider_kind, model_tier, model_id, isolation_mode,
                worktree_path, branch, status, cost_usd, input_tokens, output_tokens, started_at, created_at
              ) VALUES (
                'att_orphan_dead', ${runId}, ${deadLetterCardId}, 1, 'coder', 'coder-crashed-2', 'sess_crashed_2',
                1002, 'mock_replay', 'cheap', 'mock-cheap', 'git_worktree',
                ${deadLetterWtPath}, ${deadWt.branch}, 'running', 0, 0, 0, ${pastIso}, ${pastIso}
              )
            `;
          }).pipe(
            Effect.provide(
              dbSvc.openProject(repoRoot, { readerWorker: false, writerWorker: false }),
            ),
          );
        }).pipe(Effect.provide(Layer.mergeAll(initialLayer, dbLayer, WorktreePool.layer)));

        // Phase 2: Fresh restarted BatesOrchestratorService reconciles and resumes cleanly.
        const executedWorkerCards: Array<string> = [];
        const restartedLayer = BatesOrchestratorService.makeLayer({
          defaultProjectRoot: repoRoot,
          dbOptions: { readerWorker: false, writerWorker: false },
          mockReplay: {
            scenario: (ctx) => {
              if (ctx.profile.slug === "qa-verifier" || ctx.profile.slug === "unslop-reviewer") {
                return {
                  steps: [
                    {
                      _tag: "output",
                      stream: "stdout",
                      chunk: "Tests  3 passed (3)\nDuration 10ms\n",
                    },
                  ],
                  exitCode: 0,
                  summary: `Verified ${ctx.card.id}`,
                };
              }
              executedWorkerCards.push(ctx.card.id);
              return Effect.gen(function* () {
                const filePath =
                  ctx.card.id === reclaimableCardId
                    ? "packages/a/recovered.ts"
                    : "packages/b/downstream.ts";
                yield* Effect.promise(() =>
                  writeScopedFile(ctx.cwd, filePath, `// recovered ${ctx.card.id}\n`),
                );
                // Ensure the dirty orphan residue from the crashed worktree is NOT present.
                const dirtyExists = yield* Effect.promise(() =>
                  NodeFSP.access(NodePath.join(ctx.cwd, "packages/a/dirty-orphan.ts"))
                    .then(() => true)
                    .catch(() => false),
                );
                expect(dirtyExists).toBe(false);
                return {
                  steps: [
                    { _tag: "output", stream: "stdout", chunk: `recovered ${filePath}\n` },
                    { _tag: "usage", inputTokens: 90, outputTokens: 30, costUsd: 0.001 },
                  ],
                  exitCode: 0,
                  summary: `Completed ${filePath}`,
                };
              });
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const svc = yield* BatesOrchestratorService;
          const dbSvc = yield* BatesProjectDatabase;

          const reconciled = yield* svc.reconcileOrphanedRun({
            projectRoot: repoRoot,
            runId,
          });

          expect(reconciled.uncertainRunDetected).toBe(true);
          expect(reconciled.reconciledAttemptIds.toSorted()).toEqual([
            "att_orphan_dead",
            "att_orphan_reclaim",
          ]);
          expect(reconciled.reclaimedCardIds).toEqual([reclaimableCardId]);
          expect(reconciled.deadLetteredCardIds).toEqual([deadLetterCardId]);
          expect(reconciled.removedWorktreePaths.toSorted()).toEqual(
            [deadLetterWtPath, reclaimWtPath].toSorted(),
          );
          expect(reconciled.run.status).toBe("paused");

          // Verify orphaned worktree directories are actually removed from disk.
          const reclaimExists = yield* Effect.promise(() =>
            NodeFSP.access(reclaimWtPath)
              .then(() => true)
              .catch(() => false),
          );
          const deadExists = yield* Effect.promise(() =>
            NodeFSP.access(deadLetterWtPath)
              .then(() => true)
              .catch(() => false),
          );
          expect(reclaimExists).toBe(false);
          expect(deadExists).toBe(false);

          // Verify dead-lettered card rejects direct claimCard with DeadLettered.
          yield* Effect.gen(function* () {
            const store = yield* BatesStore;
            const dlqClaim = yield* Effect.exit(
              store.claimCard(
                { card_id: deadLetterCardId, agent_id: "coder-x", session_id: "sess_x" },
                {
                  actor_type: "agent",
                  actor_id: "coder-x",
                  role: "subagent",
                  harness: "antigravity",
                },
              ),
            );
            expect(Exit.isFailure(dlqClaim)).toBe(true);
            if (Exit.isFailure(dlqClaim)) {
              expect((Cause.squash(dlqClaim.cause) as { readonly _tag?: string })._tag).toBe(
                "DeadLettered",
              );
            }
          }).pipe(
            Effect.provide(
              BatesStore.layer.pipe(
                Layer.provideMerge(
                  dbSvc.openProject(repoRoot, { readerWorker: false, writerWorker: false }),
                ),
              ),
            ),
          );

          // Resume the run and finish remaining cards onto bates/integrate/<plan>.
          const resumed = yield* svc.startExecution({
            projectRoot: repoRoot,
            runId,
            runnerKind: "mock_replay",
            baseBranch: "main",
            awaitCompletion: true,
          });
          expect(resumed.started).toBe(true);
          expect(resumed.run.status).toBe("paused"); // dead-lettered card stays blocked

          // Already-completed and dead-lettered cards were NOT re-run; reclaimable & downstream ran in order.
          expect(executedWorkerCards).toEqual([reclaimableCardId, downstreamCardId]);
          expect(executedWorkerCards).not.toContain(doneCardId);
          expect(executedWorkerCards).not.toContain(deadLetterCardId);

          const snap = yield* svc.getSnapshot(repoRoot);
          const cardsById = new Map(snap.cards.map((c) => [c.id, c]));
          expect(cardsById.get(doneCardId)?.column).toBe("done");
          expect(cardsById.get(reclaimableCardId)?.column).toBe("done");
          expect(cardsById.get(reclaimableCardId)?.reclaim_count).toBe(1);
          expect(cardsById.get(downstreamCardId)?.column).toBe("done");
          expect(cardsById.get(deadLetterCardId)?.column).toBe("blocked");
          expect(cardsById.get(deadLetterCardId)?.reclaim_count).toBe(3);

          const integratedFiles = yield* Effect.promise(() =>
            runGit(repoRoot, ["ls-tree", "-r", "--name-only", integrationBranch]),
          );
          expect(integratedFiles).toContain("packages/a/recovered.ts");
          expect(integratedFiles).toContain("packages/b/downstream.ts");
          expect(integratedFiles).not.toContain("packages/a/dirty-orphan.ts");

          const afterMainSha = yield* Effect.promise(() => runGit(repoRoot, ["rev-parse", "main"]));
          expect(afterMainSha).toBe(mainSha);
        }).pipe(Effect.provide(Layer.mergeAll(restartedLayer, dbLayer)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "enforces fail-closed governance gate (bureauhaus:decision:013) while proposed decision is pending, then proceeds after approval",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-e2e-gov-" });
        const { repoRoot, mainSha } = yield* Effect.promise(() => initTempE2ERepo(tmpDir));

        const executedCards: Array<string> = [];
        const serviceLayer = BatesOrchestratorService.makeLayer({
          defaultProjectRoot: repoRoot,
          dbOptions: { readerWorker: false, writerWorker: false },
          mockReplay: {
            scenario: (ctx) => {
              if (ctx.profile.slug === "qa-verifier" || ctx.profile.slug === "unslop-reviewer") {
                return {
                  steps: [
                    {
                      _tag: "output",
                      stream: "stdout",
                      chunk: "Tests 2 passed (2)\nDuration 5ms\n",
                    },
                  ],
                  exitCode: 0,
                  summary: "Verified",
                };
              }
              executedCards.push(ctx.card.id);
              return Effect.gen(function* () {
                yield* Effect.promise(() =>
                  writeScopedFile(
                    ctx.cwd,
                    "packages/a/governed.ts",
                    "export const governed = true;\n",
                  ),
                );
                return {
                  steps: [{ _tag: "output", stream: "stdout", chunk: "implemented\n" }],
                  exitCode: 0,
                  summary: "Implemented governed change",
                };
              });
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        const dbLayer = BatesProjectDatabase.layer.pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const svc = yield* BatesOrchestratorService;
          const dbSvc = yield* BatesProjectDatabase;

          const draft = buildManualPlanDraft({
            planId: "plan_gov_gate",
            title: "Governance Gate Plan",
            goal: "Block execution until proposed decision is approved",
            projectRoot: repoRoot,
            maxConcurrency: 2,
            cards: [
              {
                tempId: "card_gov_1",
                title: "Governed code card",
                description: "Modify packages/a/governed.ts",
                priority: "P0",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/a/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Blocked until decision approval",
              },
            ],
          });

          const committed = yield* svc.commitPlan({
            projectRoot: repoRoot,
            draft,
            options: { baseBranch: "main" },
          });
          const cardId = committed.tempIdToCardId["card_gov_1"]!;

          // Propose a pending global governance decision directly in .bates/bates.db.
          const decision = yield* Effect.gen(function* () {
            const store = yield* BatesStore;
            return yield* store.proposeDecision(
              {
                title: "Require explicit approval before wave dispatch",
                scope: "global",
                rule_kind: "policy",
                rule_key: "governance:pre_work_gate",
                rule_value: "strict",
                rationale: "Enforce bureauhaus:decision:013",
              },
              {
                actor_type: "agent",
                actor_id: "architect-01",
                role: "subagent",
                harness: "antigravity",
              },
            );
          }).pipe(
            Effect.provide(
              BatesStore.layer.pipe(
                Layer.provideMerge(
                  dbSvc.openProject(repoRoot, { readerWorker: false, writerWorker: false }),
                ),
              ),
            ),
          );

          const snapBefore = yield* svc.getSnapshot(repoRoot);
          expect(snapBefore.pending_decisions?.map((d) => d.id)).toContain(decision.id);

          // 1. Direct store.claimCard fails closed with DecisionApprovalRequired.
          yield* Effect.gen(function* () {
            const store = yield* BatesStore;
            const claimExit = yield* Effect.exit(
              store.claimCard(
                { card_id: cardId, agent_id: "coder-1", session_id: "sess_gov_1" },
                {
                  actor_type: "agent",
                  actor_id: "coder-1",
                  role: "subagent",
                  harness: "antigravity",
                },
              ),
            );
            expect(Exit.isFailure(claimExit)).toBe(true);
            if (Exit.isFailure(claimExit)) {
              expect((Cause.squash(claimExit.cause) as { readonly _tag?: string })._tag).toBe(
                "DecisionApprovalRequired",
              );
            }
          }).pipe(
            Effect.provide(
              BatesStore.layer.pipe(
                Layer.provideMerge(
                  dbSvc.openProject(repoRoot, { readerWorker: false, writerWorker: false }),
                ),
              ),
            ),
          );

          // 2. Orchestrator startExecution fails closed without spawning any worker.
          const startExit = yield* Effect.exit(
            svc.startExecution({
              projectRoot: repoRoot,
              runId: committed.run.id,
              runnerKind: "mock_replay",
              baseBranch: "main",
              awaitCompletion: true,
            }),
          );
          expect(Exit.isFailure(startExit)).toBe(true);
          if (Exit.isFailure(startExit)) {
            const err = Cause.squash(startExit.cause);
            expect(isOrchestratorServiceError(err)).toBe(true);
            if (isOrchestratorServiceError(err)) {
              expect(err.reason).toBe("conflict");
              expect(err.detail).toContain("DECISION_APPROVAL_REQUIRED");
            }
          }
          expect(executedCards).toHaveLength(0);

          // 3. Approve decision and re-run: succeeds cleanly.
          const approved = yield* svc.decidePolicy({
            projectRoot: repoRoot,
            decisionId: decision.id,
            action: "approve",
          });
          expect(approved.status).toBe("active");

          const snapAfterApprove = yield* svc.getSnapshot(repoRoot);
          expect(snapAfterApprove.pending_decisions).toHaveLength(0);

          const execResult = yield* svc.startExecution({
            projectRoot: repoRoot,
            runId: committed.run.id,
            runnerKind: "mock_replay",
            baseBranch: "main",
            awaitCompletion: true,
          });
          expect(execResult.started).toBe(true);
          expect(execResult.run.status).toBe("completed");
          expect(executedCards).toEqual([cardId]);

          const afterMainSha = yield* Effect.promise(() => runGit(repoRoot, ["rev-parse", "main"]));
          expect(afterMainSha).toBe(mainSha);
        }).pipe(Effect.provide(Layer.mergeAll(serviceLayer, dbLayer)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
