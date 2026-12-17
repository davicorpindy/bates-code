import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_CATEGORY_CATALOG,
  SelfCertificationError,
  VerificationGate,
  makeMockReplayWorkerRuntimeLayer,
} from "@t3tools/bates-orchestrator";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe } from "vite-plus/test";

import { BatesProjectDatabase } from "../../persistence/bates/BatesProjectDatabase.ts";
import { BatesOrchestratorService } from "../index.ts";
import { buildManualPlanDraft, initTempE2ERepo, runGit, writeScopedFile } from "./e2eFixtures.ts";

const isSelfCertificationError = Schema.is(SelfCertificationError);

interface WorkerTiming {
  readonly cardId: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly activeAtBarrier: ReadonlyArray<string>;
}

describe("Parallel Swarm & 2-Strike Escalation E2E", () => {
  it.live(
    "runs 3 disjoint write_scope cards concurrently, auto-serializes overlapping card, enforces independent qa-verifier + SelfCertificationError, and lands on bates/integrate/<plan> without touching main",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-e2e-swarm-" });
        const { repoRoot, mainSha } = yield* Effect.promise(() => initTempE2ERepo(tmpDir));

        const activeSet = new Set<string>();
        let maxConcurrent = 0;
        let wave1Arrived = 0;
        let barrierSnapshot: ReadonlyArray<string> = [];
        const wave1Barrier = yield* Deferred.make<void>();
        const executionTimeline: Array<string> = [];
        const timingsByCard = new Map<string, WorkerTiming>();
        const authorIdentities = new Map<
          string,
          { readonly agentId: string; readonly sessionId: string }
        >();
        const verifierIdentities = new Map<
          string,
          { readonly agentId: string; readonly sessionId: string }
        >();
        let tempIdMap: Record<string, string> = {};

        const verbosePassLogs = Array.from(
          { length: 24 },
          (_, i) => `verbose test runner log line ${i + 1}: assertion ok`,
        )
          .concat(["Tests  12 passed (12)", "Duration 42ms"])
          .join("\n");

        const serviceLayer = BatesOrchestratorService.makeLayer({
          defaultProjectRoot: repoRoot,
          dbOptions: { readerWorker: false, writerWorker: false },
          mockReplay: {
            scenario: (ctx) => {
              if (ctx.profile.slug === "qa-verifier" || ctx.profile.slug === "unslop-reviewer") {
                verifierIdentities.set(ctx.card.id, {
                  agentId: ctx.agentId,
                  sessionId: ctx.sessionId,
                });
                return {
                  steps: [
                    { _tag: "output", stream: "stdout", chunk: `${verbosePassLogs}\n` },
                    { _tag: "usage", inputTokens: 90, outputTokens: 25, costUsd: 0.001 },
                  ],
                  exitCode: 0,
                  summary: `Verified ${ctx.card.id}`,
                };
              }

              authorIdentities.set(ctx.card.id, {
                agentId: ctx.agentId,
                sessionId: ctx.sessionId,
              });

              return Effect.gen(function* () {
                const startedAt = yield* Clock.currentTimeMillis;
                activeSet.add(ctx.card.id);
                maxConcurrent = Math.max(maxConcurrent, activeSet.size);
                executionTimeline.push(`start:${ctx.card.id}`);

                const isOverlapCard = ctx.card.id === tempIdMap["card_a_overlap"];
                const targetFile =
                  ctx.card.id === tempIdMap["card_a"]
                    ? "packages/a/src/alpha.ts"
                    : ctx.card.id === tempIdMap["card_b"]
                      ? "packages/b/src/beta.ts"
                      : ctx.card.id === tempIdMap["card_docs"]
                        ? "docs/guide.md"
                        : "packages/a/src/overlap.ts";

                yield* Effect.promise(() =>
                  writeScopedFile(ctx.cwd, targetFile, `// generated for ${ctx.card.id}\n`),
                );

                // Synchronize all 3 disjoint Wave-1 cards at a barrier to prove true concurrent execution.
                if (!isOverlapCard) {
                  wave1Arrived += 1;
                  if (wave1Arrived === 3) {
                    barrierSnapshot = [...activeSet];
                    yield* Deferred.succeed(wave1Barrier, undefined);
                  }
                  yield* Deferred.await(wave1Barrier);
                }

                const activeAtBarrier = isOverlapCard ? [...activeSet] : barrierSnapshot;
                const endedAt = yield* Clock.currentTimeMillis;
                activeSet.delete(ctx.card.id);
                executionTimeline.push(`end:${ctx.card.id}`);
                timingsByCard.set(ctx.card.id, {
                  cardId: ctx.card.id,
                  startedAt,
                  endedAt,
                  activeAtBarrier,
                });

                return {
                  steps: [
                    { _tag: "output", stream: "stdout", chunk: `updated ${targetFile}\n` },
                    { _tag: "usage", inputTokens: 140, outputTokens: 55, costUsd: 0.002 },
                  ],
                  exitCode: 0,
                  summary: `Completed ${targetFile}`,
                };
              });
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const svc = yield* BatesOrchestratorService;

          const draft = buildManualPlanDraft({
            planId: "plan_parallel_swarm",
            title: "Parallel Swarm Disjoint and Overlap",
            goal: "Execute 3 disjoint scopes concurrently and serialize overlapping scope",
            projectRoot: repoRoot,
            maxConcurrency: 4,
            cards: [
              {
                tempId: "card_a",
                title: "Implement package A module",
                description: "Write alpha.ts inside packages/a",
                priority: "P0",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/a/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Disjoint scope packages/a/**",
              },
              {
                tempId: "card_b",
                title: "Implement package B module",
                description: "Write beta.ts inside packages/b",
                priority: "P0",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/b/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Disjoint scope packages/b/**",
              },
              {
                tempId: "card_docs",
                title: "Write docs guide",
                description: "Write guide.md inside docs",
                priority: "P0",
                categorySlug: "docs-release",
                department: "docs-release",
                writeScope: ["docs/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG["docs-release"].verification_oracle,
                rationale: "Disjoint scope docs/**",
              },
              {
                tempId: "card_a_overlap",
                title: "Extend package A module (overlapping)",
                description: "Write overlap.ts inside packages/a after lock release",
                priority: "P1",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/a/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Overlaps card_a write_scope; auto-serialized without dep edge",
              },
            ],
          });

          const committed = yield* svc.commitPlan({
            projectRoot: repoRoot,
            draft,
            options: { baseBranch: "main" },
          });
          tempIdMap = committed.tempIdToCardId;

          const execResult = yield* svc.startExecution({
            projectRoot: repoRoot,
            runId: committed.run.id,
            runnerKind: "mock_replay",
            baseBranch: "main",
            awaitCompletion: true,
          });

          expect(execResult.started).toBe(true);
          expect(execResult.run.status).toBe("completed");
          const integrationBranch = execResult.run.integration_branch!;
          expect(integrationBranch).toMatch(/^bates\/integrate\//);

          // 1. Prove the 3 disjoint cards ran concurrently while overlapping card waited.
          expect(maxConcurrent).toBe(3);

          const cardAId = tempIdMap["card_a"]!;
          const cardBId = tempIdMap["card_b"]!;
          const cardDocsId = tempIdMap["card_docs"]!;
          const cardOverlapId = tempIdMap["card_a_overlap"]!;

          const tA = timingsByCard.get(cardAId)!;
          const tB = timingsByCard.get(cardBId)!;
          const tDocs = timingsByCard.get(cardDocsId)!;
          const tOverlap = timingsByCard.get(cardOverlapId)!;

          // All 3 disjoint cards met simultaneously at the barrier.
          expect(barrierSnapshot).toHaveLength(3);
          expect(tA.activeAtBarrier).toHaveLength(3);
          expect(tB.activeAtBarrier).toHaveLength(3);
          expect(tDocs.activeAtBarrier).toHaveLength(3);
          expect(tOverlap.activeAtBarrier).toEqual([cardOverlapId]);

          // Overlapping card started strictly after card_a finished and released its lock.
          expect(executionTimeline.indexOf(`start:${cardOverlapId}`)).toBeGreaterThan(
            executionTimeline.indexOf(`end:${cardAId}`),
          );
          expect(tOverlap.startedAt).toBeGreaterThanOrEqual(tA.endedAt);

          // 2. Verify independent qa-verifier identity + compressed pass summary.
          const snapshot = yield* svc.getSnapshot(repoRoot);
          expect(snapshot.counts.done).toBe(4);
          for (const card of snapshot.cards) {
            expect(card.column).toBe("done");
            const author = authorIdentities.get(card.id)!;
            const verifier = verifierIdentities.get(card.id)!;
            expect(author).toBeDefined();
            expect(verifier).toBeDefined();
            expect(verifier.agentId).not.toBe(author.agentId);
            expect(verifier.sessionId).not.toBe(author.sessionId);
            expect(card.latest_verification?.status).toBe("passed");
            expect(card.latest_verification?.verifier_category).toBe("qa-verifier");
            expect(card.latest_verification?.verifier_agent_id).not.toBe(author.agentId);
            expect(card.latest_verification?.verifier_session_id).not.toBe(author.sessionId);
            expect(card.latest_verification?.summary).toContain("PASS (12/12 passed, 0 failed");
            expect(card.latest_verification?.summary).not.toContain("verbose test runner log line");
          }

          // 3. Verify commits landed in wave/topological order on bates/integrate/<plan> and main untouched.
          const queueByCard = new Map(snapshot.integration_queue.map((e) => [e.card_id, e]));
          expect(snapshot.integration_queue).toHaveLength(4);
          expect(snapshot.integration_queue.every((e) => e.status === "merged")).toBe(true);
          expect(queueByCard.get(cardOverlapId)!.queue_position).toBe(3);

          const integratedFiles = yield* Effect.promise(() =>
            runGit(repoRoot, ["ls-tree", "-r", "--name-only", integrationBranch]),
          );
          expect(integratedFiles).toContain("packages/a/src/alpha.ts");
          expect(integratedFiles).toContain("packages/b/src/beta.ts");
          expect(integratedFiles).toContain("docs/guide.md");
          expect(integratedFiles).toContain("packages/a/src/overlap.ts");

          const afterMainSha = yield* Effect.promise(() => runGit(repoRoot, ["rev-parse", "main"]));
          expect(afterMainSha).toBe(mainSha);
        }).pipe(Effect.provide(serviceLayer));

        // 4. Prove SelfCertificationError rejects same agent_id and same session_id on VerificationGate.
        const gateLayer = VerificationGate.layer.pipe(
          Layer.provideMerge(makeMockReplayWorkerRuntimeLayer()),
        );
        yield* Effect.gen(function* () {
          const gate = yield* VerificationGate;
          const sameAgentExit = yield* Effect.exit(
            gate.verify({
              card: { id: "card_self_cert", title: "Self cert check", description: "check" },
              authorAgentId: "coder-1",
              authorSessionId: "sess_author_1",
              verifierAgentId: "coder-1",
              verifierSessionId: "sess_verifier_1",
              cwd: repoRoot,
              deliverable: { kind: "code" },
            }),
          );
          expect(Exit.isFailure(sameAgentExit)).toBe(true);
          if (Exit.isFailure(sameAgentExit)) {
            const err = Cause.squash(sameAgentExit.cause);
            expect(isSelfCertificationError(err)).toBe(true);
            if (isSelfCertificationError(err)) {
              expect(err.reason).toBe("same_agent_id");
            }
          }

          const sameSessionExit = yield* Effect.exit(
            gate.verify({
              card: { id: "card_self_cert", title: "Self cert check", description: "check" },
              authorAgentId: "coder-1",
              authorSessionId: "sess_shared",
              verifierAgentId: "qa-verifier-1",
              verifierSessionId: "sess_shared",
              cwd: repoRoot,
              deliverable: { kind: "code" },
            }),
          );
          expect(Exit.isFailure(sameSessionExit)).toBe(true);
          if (Exit.isFailure(sameSessionExit)) {
            const err = Cause.squash(sameSessionExit.cause);
            expect(isSelfCertificationError(err)).toBe(true);
            if (isSelfCertificationError(err)) {
              expect(err.reason).toBe("same_session_id");
            }
          }
        }).pipe(Effect.provide(gateLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "executes 2-strike escalation with lossless-on-failure logs and blocks exhausted card without deadlocking sibling branches",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-e2e-escalate-" });
        const { repoRoot, mainSha } = yield* Effect.promise(() => initTempE2ERepo(tmpDir));

        let tempIdMap: Record<string, string> = {};
        const flakyWorkerPrompts: Array<{
          readonly attempt: number;
          readonly tier: string;
          readonly prompt: string;
        }> = [];
        const dispatchedCards: Array<string> = [];

        const fullFailureLines = Array.from(
          { length: 40 },
          (_, idx) =>
            `FAIL_TRACE_LINE_${idx + 1}: AssertionError at packages/a/src/flaky.ts:${idx + 10}`,
        ).join("\n");

        const serviceLayer = BatesOrchestratorService.makeLayer({
          defaultProjectRoot: repoRoot,
          dbOptions: { readerWorker: false, writerWorker: false },
          mockReplay: {
            scenario: (ctx) => {
              if (ctx.profile.slug === "qa-verifier" || ctx.profile.slug === "unslop-reviewer") {
                if (ctx.card.id === tempIdMap["card_flaky"]) {
                  return {
                    steps: [
                      { _tag: "output", stream: "stderr", chunk: `${fullFailureLines}\n` },
                      { _tag: "usage", inputTokens: 60, outputTokens: 20, costUsd: 0.001 },
                    ],
                    exitCode: 1,
                    summary: `Verification failed on attempt ${ctx.attemptNumber}`,
                  };
                }
                const verboseSiblingPass = Array.from(
                  { length: 20 },
                  (_, i) => `sibling verbose pass line ${i + 1}`,
                )
                  .concat(["Tests  6 passed (6)", "Duration 18ms"])
                  .join("\n");
                return {
                  steps: [
                    { _tag: "output", stream: "stdout", chunk: `${verboseSiblingPass}\n` },
                    { _tag: "usage", inputTokens: 50, outputTokens: 15, costUsd: 0.001 },
                  ],
                  exitCode: 0,
                  summary: "Sibling passed",
                };
              }

              dispatchedCards.push(ctx.card.id);
              if (ctx.card.id === tempIdMap["card_flaky"]) {
                flakyWorkerPrompts.push({
                  attempt: ctx.attemptNumber,
                  tier: ctx.modelConfig.tier,
                  prompt: ctx.compiledPrompt.fullPrompt,
                });
              }

              return Effect.gen(function* () {
                const targetFile =
                  ctx.card.id === tempIdMap["card_flaky"]
                    ? "packages/a/src/flaky.ts"
                    : "packages/b/src/sibling.ts";
                yield* Effect.promise(() =>
                  writeScopedFile(
                    ctx.cwd,
                    targetFile,
                    `// attempt ${ctx.attemptNumber} for ${ctx.card.id}\n`,
                  ),
                );
                return {
                  steps: [
                    { _tag: "output", stream: "stdout", chunk: `wrote ${targetFile}\n` },
                    { _tag: "usage", inputTokens: 100, outputTokens: 40, costUsd: 0.002 },
                  ],
                  exitCode: 0,
                  summary: `Implemented ${targetFile}`,
                };
              });
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const svc = yield* BatesOrchestratorService;

          const draft = buildManualPlanDraft({
            planId: "plan_escalation_2strike",
            title: "2-Strike Escalation & Sibling Isolation",
            goal: "Verify 2-strike escalation preserves lossless failure logs and does not deadlock sibling branch",
            projectRoot: repoRoot,
            maxConcurrency: 3,
            cards: [
              {
                tempId: "card_flaky",
                title: "Flaky package A change",
                description: "Modify packages/a/src/flaky.ts",
                priority: "P0",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/a/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Fails verification across escalation ladder",
              },
              {
                tempId: "card_flaky_downstream",
                title: "Downstream of flaky card",
                description: "Depends on card_flaky",
                priority: "P1",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/a/downstream/**"],
                dependsOn: ["card_flaky"],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Must wait while upstream is blocked",
              },
              {
                tempId: "card_sibling",
                title: "Independent sibling package B",
                description: "Modify packages/b/src/sibling.ts",
                priority: "P0",
                categorySlug: "coder",
                department: "coder",
                writeScope: ["packages/b/**"],
                dependsOn: [],
                verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
                rationale: "Disjoint sibling branch must finish cleanly",
              },
            ],
          });

          const committed = yield* svc.commitPlan({
            projectRoot: repoRoot,
            draft,
            options: { baseBranch: "main" },
          });
          tempIdMap = committed.tempIdToCardId;

          const execResult = yield* svc.startExecution({
            projectRoot: repoRoot,
            runId: committed.run.id,
            runnerKind: "mock_replay",
            baseBranch: "main",
            awaitCompletion: true,
          });

          // Run pauses because card_flaky exhausted escalation into blocked (sibling still succeeded).
          expect(execResult.run.status).toBe("paused");

          const cardFlakyId = tempIdMap["card_flaky"]!;
          const cardDownstreamId = tempIdMap["card_flaky_downstream"]!;
          const cardSiblingId = tempIdMap["card_sibling"]!;

          // 1. Verify 2-strike escalation ladder: Attempt 1 (cheap) -> Attempt 2 (cheap + verbatim trace) -> Attempt 3 (pro) -> blocked.
          expect(flakyWorkerPrompts.map((p) => `${p.attempt}:${p.tier}`)).toEqual([
            "1:cheap",
            "2:cheap",
            "3:pro",
          ]);
          expect(flakyWorkerPrompts[1]!.prompt).toContain("FAIL_TRACE_LINE_1:");
          expect(flakyWorkerPrompts[1]!.prompt).toContain("FAIL_TRACE_LINE_40:");
          expect(flakyWorkerPrompts[2]!.prompt).toContain("FAIL_TRACE_LINE_40:");

          const snapshot = yield* svc.getSnapshot(repoRoot);
          const cardsById = new Map(snapshot.cards.map((c) => [c.id, c]));

          expect(cardsById.get(cardFlakyId)?.column).toBe("blocked");
          expect(cardsById.get(cardSiblingId)?.column).toBe("done");
          expect(cardsById.get(cardDownstreamId)?.column).toBe("ready");
          expect(dispatchedCards).not.toContain(cardDownstreamId);

          // 2. Sibling branch passed with compressed summary & merged onto bates/integrate/<plan>.
          const siblingVer = cardsById.get(cardSiblingId)!.latest_verification!;
          expect(siblingVer.status).toBe("passed");
          expect(siblingVer.summary).toContain("PASS (6/6 passed, 0 failed, 18ms)");
          expect(siblingVer.summary).not.toContain("sibling verbose pass line");
          expect(
            snapshot.integration_queue.some(
              (e) => e.card_id === cardSiblingId && e.status === "merged",
            ),
          ).toBe(true);

          // Read directly from BatesProjectDatabase to inspect persisted tables cleanly.
          const dbSvc = yield* BatesProjectDatabase;
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const attempts = yield* sql<{
              readonly attempt_number: number;
              readonly model_tier: string;
              readonly status: string;
            }>`
              SELECT attempt_number, model_tier, status
              FROM run_attempts
              WHERE card_id = ${cardFlakyId}
              ORDER BY attempt_number ASC
            `;
            expect(attempts).toEqual([
              { attempt_number: 1, model_tier: "cheap", status: "failed" },
              { attempt_number: 2, model_tier: "cheap", status: "escalated" },
              { attempt_number: 3, model_tier: "pro", status: "failed" },
            ]);

            const verRecords = yield* sql<{
              readonly status: string;
              readonly failure_trace: string | null;
            }>`
              SELECT status, failure_trace
              FROM verification_records
              WHERE card_id = ${cardFlakyId}
              ORDER BY created_at ASC
            `;
            expect(verRecords).toHaveLength(3);
            for (const rec of verRecords) {
              expect(rec.status).toBe("failed");
              expect(rec.failure_trace).not.toBeNull();
              expect(rec.failure_trace).toContain("FAIL_TRACE_LINE_1:");
              expect(rec.failure_trace).toContain("FAIL_TRACE_LINE_40:");
            }
          }).pipe(
            Effect.provide(
              dbSvc.openProject(repoRoot, { readerWorker: false, writerWorker: false }),
            ),
          );

          const afterMainSha = yield* Effect.promise(() => runGit(repoRoot, ["rev-parse", "main"]));
          expect(afterMainSha).toBe(mainSha);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              serviceLayer,
              BatesProjectDatabase.layer.pipe(Layer.provide(NodeServices.layer)),
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
