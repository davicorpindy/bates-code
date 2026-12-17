import { describe, expect, it } from "@effect/vitest";
import type { BatesDecision } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { getDefaultCategoryProfile, PROMPT_CACHE_BOUNDARY_MARKER } from "../categories/index.ts";
import {
  buildCliAcpLaunchSpec,
  CLI_ACP_PROVIDER_KINDS,
  type CliAcpLaunchSpec,
  createCliAcpAdapter,
  createDirectApiPlaceholderAdapter,
  createMockReplayController,
  makeMockReplayWorkerRuntimeLayer,
  type ProviderAdapterBridge,
  resolveWorkerModelConfig,
  WorkerRuntime,
  WorkerRuntimeError,
  type WorkerSpawnRequest,
} from "./index.ts";

const NOW = "2026-12-17T17:00:00.000Z";
const isWorkerRuntimeError = Schema.is(WorkerRuntimeError);

function makeDecision(
  partial: Partial<BatesDecision> & Pick<BatesDecision, "id" | "title" | "rule_key" | "rule_value">,
): BatesDecision {
  return {
    id: partial.id,
    title: partial.title,
    rationale: partial.rationale ?? "Rationale",
    scope: partial.scope ?? "global",
    scope_target: partial.scope_target ?? null,
    rule_kind: partial.rule_kind ?? "architecture",
    rule_key: partial.rule_key,
    rule_value: partial.rule_value,
    status: partial.status ?? "active",
    conflicts_with_id: partial.conflicts_with_id ?? null,
    review_after: null,
    source_hash: null,
    proposed_by_actor_type: "agent",
    proposed_by_actor_id: "architect-cat-01",
    approved_by: "walter",
    approved_at: NOW,
    version: 1,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeSpawnRequest(overrides: Partial<WorkerSpawnRequest> = {}): WorkerSpawnRequest {
  return {
    runId: "run_001",
    attemptId: "att_001",
    attemptNumber: 1,
    card: {
      id: "card_001",
      display_id: "CAT-02",
      title: "Implement worker runtime",
      description: "Build Effect v4 WorkerRuntime service",
      write_scope: ["packages/bates-orchestrator/src/runtime/**"],
      branch: "feat/wave2-cat-02",
      worktree_path: "/tmp/worktrees/cat-02",
    },
    categorySlug: "coder",
    agentId: "coder-cat-02",
    runnerKind: "mock_replay",
    cwd: "/tmp/worktrees/cat-02",
    ...overrides,
  };
}

describe("WorkerRuntime", () => {
  it.effect(
    "spawns ephemeral per-attempt sessions with byte-identical cache-warm category prefix",
    () => {
      const controller = createMockReplayController();
      return Effect.gen(function* () {
        const runtime = yield* WorkerRuntime;

        const decA = makeDecision({
          id: "dec_a",
          title: "Effect v4 only",
          rule_key: "effect-v4",
          rule_value: "required",
        });
        const decB = makeDecision({
          id: "dec_b",
          title: "Fail closed",
          rule_key: "fail-closed",
          rule_value: "true",
        });

        const handle1 = yield* runtime.spawnWorker(
          makeSpawnRequest({
            attemptId: "att_001",
            attemptNumber: 1,
            decisions: [decA, decB],
          }),
        );
        const result1 = yield* handle1.await;

        const handle2 = yield* runtime.spawnWorker(
          makeSpawnRequest({
            attemptId: "att_002",
            attemptNumber: 2,
            decisions: [decB, decA],
            card: {
              id: "card_002",
              display_id: "CAT-03",
              title: "Implement verification runner",
              description: "Different dynamic card brief",
              write_scope: ["packages/bates-orchestrator/src/verify/**"],
            },
            cwd: "/tmp/worktrees/cat-03",
          }),
        );
        const result2 = yield* handle2.await;

        expect(handle1.sessionId).not.toBe(handle2.sessionId);
        expect(result1.status).toBe("succeeded");
        expect(result2.status).toBe("succeeded");
        expect(controller.recordedContexts).toHaveLength(2);

        const [ctx1, ctx2] = controller.recordedContexts;
        expect(ctx1).toBeDefined();
        expect(ctx2).toBeDefined();
        expect(ctx1!.compiledPrompt.staticPrefix).toBe(ctx2!.compiledPrompt.staticPrefix);
        expect(ctx1!.compiledPrompt.fullPrompt).toContain(PROMPT_CACHE_BOUNDARY_MARKER);
        expect(ctx1!.compiledPrompt.dynamicSuffix).not.toBe(ctx2!.compiledPrompt.dynamicSuffix);
        expect(ctx1!.readOnly).toBe(false);

        const duplicateExit = yield* Effect.exit(
          runtime.spawnWorker(
            makeSpawnRequest({
              attemptId: "att_003",
              attemptNumber: 3,
              sessionId: handle1.sessionId,
            }),
          ),
        );
        expect(Exit.isFailure(duplicateExit)).toBe(true);
        if (Exit.isFailure(duplicateExit)) {
          const err = Cause.squash(duplicateExit.cause);
          expect(isWorkerRuntimeError(err)).toBe(true);
          if (isWorkerRuntimeError(err)) {
            expect(err.reason).toBe("session_conflict");
          }
        }
      }).pipe(Effect.provide(WorkerRuntime.make({ adapters: [controller.adapter] })));
    },
  );

  it.effect("streams telemetry, stdout/stderr, usage, and completed events in order", () =>
    Effect.gen(function* () {
      const layer = makeMockReplayWorkerRuntimeLayer({
        scenario: {
          steps: [
            { _tag: "output", stream: "telemetry", chunk: "step-1" },
            { _tag: "output", stream: "stdout", chunk: "hello " },
            { _tag: "output", stream: "stderr", chunk: "warn\n" },
            { _tag: "output", stream: "stdout", chunk: "world\n" },
            {
              _tag: "usage",
              inputTokens: 450,
              outputTokens: 150,
              cachedInputTokens: 300,
              costUsd: 0.0042,
            },
          ],
          exitCode: 0,
          summary: "all checks green",
        },
      });

      const program = Effect.gen(function* () {
        const runtime = yield* WorkerRuntime;
        const handle = yield* runtime.spawnWorker(makeSpawnRequest());
        const [events, result] = yield* Effect.all([
          Stream.runCollect(handle.events),
          handle.await,
        ]);

        expect(events.map((event) => event._tag)).toEqual([
          "started",
          "output",
          "output",
          "output",
          "output",
          "usage",
          "completed",
        ]);
        expect(result.status).toBe("succeeded");
        expect(result.exitCode).toBe(0);
        expect(result.summary).toBe("all checks green");
        expect(result.outputText).toBe("hello world\n");
        expect(result.inputTokens).toBe(450);
        expect(result.outputTokens).toBe(150);
        expect(result.cachedInputTokens).toBe(300);
        expect(result.costUsd).toBe(0.0042);

        const active = yield* runtime.listActiveWorkers();
        expect(active).toEqual([]);
      });

      yield* program.pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "emits periodic lease heartbeats during execution and stops cleanly on completion",
    () =>
      Effect.gen(function* () {
        const layer = makeMockReplayWorkerRuntimeLayer({
          scenario: {
            steps: [
              { _tag: "sleep", delayMs: 3_500 },
              { _tag: "output", stream: "stdout", chunk: "done" },
            ],
            exitCode: 0,
            summary: "finished with heartbeats",
          },
        });

        const recordedHeartbeats: Array<{
          readonly leaseToken: number;
          readonly sessionId: string;
        }> = [];

        const program = Effect.gen(function* () {
          const runtime = yield* WorkerRuntime;
          const handle = yield* runtime.spawnWorker(
            makeSpawnRequest({
              lease: {
                leaseToken: 42,
                intervalMs: 1_000,
                extendSeconds: 300,
                onHeartbeat: (input) =>
                  Effect.sync(() => {
                    recordedHeartbeats.push({
                      leaseToken: input.leaseToken,
                      sessionId: input.sessionId,
                    });
                    return { leaseExpiresAt: "2026-12-17T17:10:00.000Z" };
                  }),
              },
            }),
          );

          const collectFiber = yield* Stream.runCollect(handle.events).pipe(Effect.forkChild);
          const awaitFiber = yield* handle.await.pipe(Effect.forkChild);

          yield* TestClock.adjust("1000 millis");
          yield* TestClock.adjust("1000 millis");
          yield* TestClock.adjust("1000 millis");
          yield* TestClock.adjust("500 millis");

          const result = yield* Fiber.join(awaitFiber);
          const events = yield* Fiber.join(collectFiber);

          // Advance further to confirm no trailing heartbeat fires after completion.
          yield* TestClock.adjust("3000 millis");

          expect(result.status).toBe("succeeded");
          expect(result.heartbeatsSent).toBe(3);
          expect(recordedHeartbeats).toHaveLength(3);
          expect(recordedHeartbeats.every((hb) => hb.leaseToken === 42)).toBe(true);
          expect(events.filter((event) => event._tag === "heartbeat")).toHaveLength(3);
        });

        yield* program.pipe(Effect.provide(layer));
      }),
  );

  it.effect("fails closed when lease heartbeat handler errors and cleans up active worker", () =>
    Effect.gen(function* () {
      const layer = makeMockReplayWorkerRuntimeLayer({
        scenario: {
          steps: [{ _tag: "sleep", delayMs: 10_000 }],
        },
      });

      const program = Effect.gen(function* () {
        const runtime = yield* WorkerRuntime;
        const handle = yield* runtime.spawnWorker(
          makeSpawnRequest({
            lease: {
              leaseToken: 99,
              intervalMs: 1_000,
              onHeartbeat: () =>
                Effect.fail(
                  new WorkerRuntimeError({
                    reason: "lease_heartbeat_failed",
                    detail: "lease superseded by token 100",
                    cardId: "card_001",
                  }),
                ),
            },
          }),
        );

        const collectFiber = yield* Stream.runCollect(handle.events).pipe(Effect.forkChild);
        const exitFiber = yield* Effect.exit(handle.await).pipe(Effect.forkChild);

        yield* TestClock.adjust("1000 millis");

        const exit = yield* Fiber.join(exitFiber);
        const events = yield* Fiber.join(collectFiber);

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const squashed = String(exit.cause);
          expect(squashed).toContain("lease superseded by token 100");
        }
        const terminal = events.at(-1);
        expect(terminal?._tag).toBe("completed");
        if (terminal?._tag === "completed") {
          expect(terminal.status).toBe("failed");
        }
        expect(yield* runtime.listActiveWorkers()).toEqual([]);
      });

      yield* program.pipe(Effect.provide(layer));
    }),
  );

  it.effect("handles worker timeout cleanly and removes worker from active registry", () =>
    Effect.gen(function* () {
      const layer = makeMockReplayWorkerRuntimeLayer({
        scenario: {
          steps: [
            { _tag: "output", stream: "stdout", chunk: "partial-output" },
            { _tag: "sleep", delayMs: 10_000 },
          ],
        },
      });

      const program = Effect.gen(function* () {
        const runtime = yield* WorkerRuntime;
        const handle = yield* runtime.spawnWorker(
          makeSpawnRequest({
            timeoutMs: 1_500,
            lease: {
              leaseToken: 7,
              intervalMs: 1_000,
              onHeartbeat: () => Effect.succeed({ leaseExpiresAt: NOW }),
            },
          }),
        );

        expect(yield* runtime.listActiveWorkers()).toHaveLength(1);

        const collectFiber = yield* Stream.runCollect(handle.events).pipe(Effect.forkChild);
        const awaitFiber = yield* handle.await.pipe(Effect.forkChild);

        yield* TestClock.adjust("1000 millis");
        yield* TestClock.adjust("500 millis");

        const result = yield* Fiber.join(awaitFiber);
        const events = yield* Fiber.join(collectFiber);

        expect(result.status).toBe("timed_out");
        expect(result.exitCode).toBeNull();
        expect(result.outputText).toBe("partial-output");
        expect(result.heartbeatsSent).toBe(1);
        expect(yield* runtime.listActiveWorkers()).toEqual([]);
        const completed = events.at(-1);
        expect(completed?._tag).toBe("completed");
        if (completed?._tag === "completed") {
          expect(completed.status).toBe("timed_out");
        }
      });

      yield* program.pipe(Effect.provide(layer));
    }),
  );

  it.effect("supports explicit cancelWorker cleanup and rejects unknown session ids", () =>
    Effect.gen(function* () {
      const startedGate = yield* Deferred.make<void>();
      const neverEndingAdapter: ProviderAdapterBridge = {
        runnerKind: "mock_replay",
        supportsProvider: (provider) => provider === "mock_replay",
        execute: Effect.fn("Test.neverEndingExecute")(function* (ctx) {
          yield* ctx.emit({ _tag: "output", stream: "stdout", chunk: "running..." });
          yield* Deferred.succeed(startedGate, void 0);
          return yield* Effect.never;
        }),
      };

      const program = Effect.gen(function* () {
        const runtime = yield* WorkerRuntime;
        const handle = yield* runtime.spawnWorker(makeSpawnRequest());
        yield* Deferred.await(startedGate);

        expect(yield* runtime.listActiveWorkers()).toHaveLength(1);

        const collectFiber = yield* Stream.runCollect(handle.events).pipe(Effect.forkChild);
        yield* runtime.cancelWorker(handle.sessionId, "operator aborted wave");

        const result = yield* handle.await;
        const events = yield* Fiber.join(collectFiber);

        expect(result.status).toBe("cancelled");
        expect(result.summary).toBe("operator aborted wave");
        expect(result.outputText).toBe("running...");
        expect(yield* runtime.listActiveWorkers()).toEqual([]);
        expect(events.at(-1)?._tag).toBe("completed");

        const unknownExit = yield* Effect.exit(runtime.cancelWorker("sess_missing"));
        expect(Exit.isFailure(unknownExit)).toBe(true);
        if (Exit.isFailure(unknownExit)) {
          const err = Cause.squash(unknownExit.cause);
          expect(isWorkerRuntimeError(err)).toBe(true);
          if (isWorkerRuntimeError(err)) {
            expect(err.reason).toBe("worker_not_found");
          }
        }
      });

      yield* program.pipe(Effect.provide(WorkerRuntime.make({ adapters: [neverEndingAdapter] })));
    }),
  );

  it.effect(
    "routes category tiers (cheap vs pro), enforces allowed_models, and wires direct_api slot",
    () =>
      Effect.gen(function* () {
        const coderProfile = getDefaultCategoryProfile("coder");
        const architectProfile = getDefaultCategoryProfile("architect");

        const coderCodex = yield* resolveWorkerModelConfig(coderProfile, {
          runnerKind: "cli_acp",
          provider: "codex",
        });
        expect(coderCodex.tier).toBe("cheap");
        expect(coderCodex.modelId).toBe("gpt-6-luna");
        expect(coderCodex.cliFlags).toEqual(["-c", "model_reasoning_effort=low"]);

        const architectClaude = yield* resolveWorkerModelConfig(architectProfile, {
          runnerKind: "cli_acp",
          provider: "claudeAgent",
        });
        expect(architectClaude.tier).toBe("pro");
        expect(architectClaude.modelId).toBe("claude-opus-5-5");
        expect(architectClaude.cliFlags).toEqual(["--effort", "high"]);

        const restrictedProfile = {
          ...coderProfile,
          model_policy: {
            ...coderProfile.model_policy,
            allowed_models: ["gpt-6-luna"],
          },
        };
        const disallowedExit = yield* Effect.exit(
          resolveWorkerModelConfig(restrictedProfile, {
            runnerKind: "cli_acp",
            provider: "codex",
            modelId: "gpt-6.3-astra",
          }),
        );
        expect(Exit.isFailure(disallowedExit)).toBe(true);

        // Direct-API placeholder fails closed with adapter_unavailable.
        const placeholderExit = yield* Effect.gen(function* () {
          const placeholderRuntime = yield* WorkerRuntime;
          const placeholderHandle = yield* placeholderRuntime.spawnWorker(
            makeSpawnRequest({ runnerKind: "direct_api", provider: "direct_api" }),
          );
          return yield* Effect.exit(placeholderHandle.await);
        }).pipe(
          Effect.provide(
            WorkerRuntime.make({
              adapters: [createDirectApiPlaceholderAdapter()],
            }),
          ),
        );
        expect(Exit.isFailure(placeholderExit)).toBe(true);
        if (Exit.isFailure(placeholderExit)) {
          const err = Cause.squash(placeholderExit.cause);
          expect(isWorkerRuntimeError(err)).toBe(true);
          if (isWorkerRuntimeError(err)) {
            expect(err.reason).toBe("adapter_unavailable");
          }
        }

        // Custom Direct-API adapter routes cleanly through the same WorkerRunnerKind slot.
        const customDirectApi: ProviderAdapterBridge = {
          runnerKind: "direct_api",
          supportsProvider: (provider) => provider === "anthropic_direct",
          execute: Effect.fn("Test.customDirectApi")(function* (ctx) {
            yield* ctx.emit({ _tag: "output", stream: "stdout", chunk: "direct-ok" });
            return {
              exitCode: 0,
              summary: "direct api ok",
              outputText: "direct-ok",
              inputTokens: 10,
              outputTokens: 5,
            };
          }),
        };
        const directResult = yield* Effect.gen(function* () {
          const directRuntime = yield* WorkerRuntime;
          const directHandle = yield* directRuntime.spawnWorker(
            makeSpawnRequest({
              runnerKind: "direct_api",
              provider: "anthropic_direct",
              modelId: "claude-opus-5-5",
            }),
          );
          return yield* directHandle.await;
        }).pipe(Effect.provide(WorkerRuntime.make({ adapters: [customDirectApi] })));
        expect(directResult.runnerKind).toBe("direct_api");
        expect(directResult.provider).toBe("anthropic_direct");
        expect(directResult.status).toBe("succeeded");
        expect(directResult.outputText).toBe("direct-ok");
      }),
  );

  it.effect(
    "maps all 6 T3 CLI/ACP providers with worktree cwd and read-only enforcement hints",
    () =>
      Effect.gen(function* () {
        const launchedSpecs: Array<CliAcpLaunchSpec> = [];
        const cliAcpAdapter = createCliAcpAdapter({
          binaries: {
            claudeAgent: "/opt/bin/claude",
            codex: "/opt/bin/codex",
            opencode: "/opt/bin/opencode",
            acp: "/opt/bin/acp",
            antigravity: "/opt/bin/agy",
            gemini: "/opt/bin/gemini",
          },
          executor: Effect.fn("Test.cliAcpExecutor")(function* (spec, emit) {
            launchedSpecs.push(spec);
            yield* emit({ _tag: "output", stream: "stdout", chunk: `${spec.provider}:ok` });
            return {
              exitCode: 0,
              stdout: `${spec.provider}:ok`,
              stderr: "",
              inputTokens: 100,
              outputTokens: 25,
            };
          }),
        });

        yield* Effect.gen(function* () {
          const runtime = yield* WorkerRuntime;

          for (const [index, provider] of CLI_ACP_PROVIDER_KINDS.entries()) {
            const isReadOnlyCategory = index % 2 === 0;
            const categorySlug = isReadOnlyCategory ? "researcher" : "coder";
            const worktreePath = `/tmp/worktrees/card_${index}`;

            const handle = yield* runtime.spawnWorker(
              makeSpawnRequest({
                attemptId: `att_cli_${index}`,
                attemptNumber: index + 1,
                card: {
                  id: `card_cli_${index}`,
                  title: `CLI test ${provider}`,
                  description: "Verify provider launch mapping",
                  worktree_path: worktreePath,
                },
                categorySlug,
                runnerKind: "cli_acp",
                provider,
                cwd: worktreePath,
              }),
            );
            const result = yield* handle.await;
            expect(result.status).toBe("succeeded");
            expect(result.provider).toBe(provider);
            expect(result.outputText).toBe(`${provider}:ok`);
          }
        }).pipe(Effect.provide(WorkerRuntime.make({ adapters: [cliAcpAdapter] })));

        expect(launchedSpecs).toHaveLength(6);
        expect(launchedSpecs.map((spec) => spec.provider)).toEqual([...CLI_ACP_PROVIDER_KINDS]);

        const claudeReadOnlySpec = launchedSpecs[0]!;
        expect(claudeReadOnlySpec.command).toBe("/opt/bin/claude");
        expect(claudeReadOnlySpec.cwd).toBe("/tmp/worktrees/card_0");
        expect(claudeReadOnlySpec.readOnly).toBe(true);
        expect(claudeReadOnlySpec.args).toContain("--permission-mode");
        expect(claudeReadOnlySpec.args).toContain("plan");
        expect(claudeReadOnlySpec.env["BATES_READ_ONLY"]).toBe("1");
        expect(claudeReadOnlySpec.env["BATES_PERMISSION_POLICY"]).toBe("deny_writes");

        const codexWritableSpec = launchedSpecs[1]!;
        expect(codexWritableSpec.command).toBe("/opt/bin/codex");
        expect(codexWritableSpec.cwd).toBe("/tmp/worktrees/card_1");
        expect(codexWritableSpec.readOnly).toBe(false);
        expect(codexWritableSpec.args).toContain("workspace-write");
        expect(codexWritableSpec.env["BATES_READ_ONLY"]).toBe("0");

        const antigravityReadOnlySpec = launchedSpecs[4]!;
        expect(antigravityReadOnlySpec.transport).toBe("acp");
        expect(antigravityReadOnlySpec.readOnly).toBe(true);
        expect(antigravityReadOnlySpec.args).toContain("read-only");

        // Unsupported provider fails cleanly with WorkerRuntimeError.
        const badProfile = getDefaultCategoryProfile("researcher");
        const modelConfig = yield* resolveWorkerModelConfig(badProfile, {
          runnerKind: "cli_acp",
          provider: "unknown_cli",
        });
        const badSpecExit = yield* Effect.exit(
          buildCliAcpLaunchSpec({
            runId: "r",
            attemptId: "a",
            attemptNumber: 1,
            card: { id: "c", title: "t", description: "d" },
            profile: badProfile,
            compiledPrompt: {
              staticPrefix: "",
              dynamicSuffix: "",
              fullPrompt: "",
              segments: {
                categorySystemPrompt: "",
                activeDecisions: "",
                pinnedDirectives: "",
                dynamicCardBrief: "",
              },
            },
            modelConfig,
            agentId: "agent",
            sessionId: "sess",
            cwd: "/tmp",
            readOnly: true,
            env: {},
            emit: () => Effect.void,
          }),
        );
        expect(Exit.isFailure(badSpecExit)).toBe(true);
        if (Exit.isFailure(badSpecExit)) {
          const squashed = badSpecExit.cause;
          expect(String(squashed)).toContain("Unsupported CLI/ACP provider");
        }
        expect(
          isWorkerRuntimeError(
            new WorkerRuntimeError({
              reason: "adapter_unavailable",
              detail: "test",
            }),
          ),
        ).toBe(true);
      }),
  );
});
