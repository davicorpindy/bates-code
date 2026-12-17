import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";

import {
  type AdapterExecutionContext,
  type AdapterExecutionResult,
  type ProviderAdapterBridge,
  WorkerRuntime,
  WorkerRuntimeError,
  type WorkerRuntimeErrorReason,
  type WorkerRuntimeOptions,
} from "./workerRuntime.ts";

export type MockReplayStep =
  | {
      readonly _tag: "output";
      readonly stream: "stdout" | "stderr" | "telemetry";
      readonly chunk: string;
      readonly delayMs?: number | undefined;
    }
  | {
      readonly _tag: "usage";
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cachedInputTokens?: number | undefined;
      readonly costUsd?: number | undefined;
      readonly delayMs?: number | undefined;
    }
  | {
      readonly _tag: "sleep";
      readonly delayMs: number;
    }
  | {
      readonly _tag: "fail";
      readonly reason?: WorkerRuntimeErrorReason | undefined;
      readonly detail: string;
    };

export interface MockReplayScenario {
  readonly steps: ReadonlyArray<MockReplayStep>;
  readonly exitCode?: number | undefined;
  readonly summary?: string | undefined;
  readonly outputText?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly costUsd?: number | undefined;
}

export type MockReplayScenarioResolver = (
  ctx: AdapterExecutionContext,
) => MockReplayScenario | Effect.Effect<MockReplayScenario, WorkerRuntimeError>;

export interface MockReplayAdapterOptions {
  readonly scenario?: MockReplayScenario | MockReplayScenarioResolver | undefined;
  readonly supportedProviders?: ReadonlyArray<string> | undefined;
  readonly onExecute?: ((ctx: AdapterExecutionContext) => void) | undefined;
}

export interface MockReplayController {
  readonly adapter: ProviderAdapterBridge;
  readonly recordedContexts: ReadonlyArray<AdapterExecutionContext>;
}

const DEFAULT_SCENARIO: MockReplayScenario = {
  steps: [
    { _tag: "output", stream: "telemetry", chunk: "mock-replay:started" },
    { _tag: "output", stream: "stdout", chunk: "mock-replay:ok\n" },
    {
      _tag: "usage",
      inputTokens: 120,
      outputTokens: 45,
      cachedInputTokens: 80,
      costUsd: 0.0012,
    },
  ],
  exitCode: 0,
  summary: "mock-replay completed",
};

/** Create a deterministic mock/replay ProviderAdapterBridge with full invocation recording. */
export function createMockReplayController(
  options: MockReplayAdapterOptions = {},
): MockReplayController {
  const recorded: Array<AdapterExecutionContext> = [];
  const supportedSet = options.supportedProviders ? new Set(options.supportedProviders) : undefined;

  const resolveScenario = (
    ctx: AdapterExecutionContext,
  ): Effect.Effect<MockReplayScenario, WorkerRuntimeError> => {
    const raw = options.scenario;
    if (raw === undefined) {
      return Effect.succeed(DEFAULT_SCENARIO);
    }
    if (typeof raw === "function") {
      const result = raw(ctx);
      return Effect.isEffect(result) ? result : Effect.succeed(result);
    }
    return Effect.succeed(raw);
  };

  const adapter: ProviderAdapterBridge = {
    runnerKind: "mock_replay",
    supportsProvider: (provider) =>
      supportedSet ? supportedSet.has(provider) : provider === "mock_replay",
    execute: Effect.fn("MockReplayAdapter.execute")(function* (ctx: AdapterExecutionContext) {
      recorded.push(ctx);
      options.onExecute?.(ctx);

      const scenario = yield* resolveScenario(ctx);
      const stdoutChunks: Array<string> = [];
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedInputTokens = 0;
      let costUsd = 0;

      for (const step of scenario.steps) {
        if ("delayMs" in step && step.delayMs !== undefined && step.delayMs > 0) {
          yield* Effect.sleep(Duration.millis(step.delayMs));
        }

        switch (step._tag) {
          case "sleep":
            break;
          case "output":
            if (step.stream === "stdout") {
              stdoutChunks.push(step.chunk);
            }
            yield* ctx.emit({
              _tag: "output",
              stream: step.stream,
              chunk: step.chunk,
            });
            break;
          case "usage":
            inputTokens = step.inputTokens;
            outputTokens = step.outputTokens;
            cachedInputTokens = step.cachedInputTokens ?? 0;
            costUsd = step.costUsd ?? 0;
            yield* ctx.emit({
              _tag: "usage",
              inputTokens,
              outputTokens,
              cachedInputTokens,
              costUsd,
            });
            break;
          case "fail":
            return yield* new WorkerRuntimeError({
              reason: step.reason ?? "execution_failed",
              detail: step.detail,
              cardId: ctx.card.id,
              sessionId: ctx.sessionId,
              provider: ctx.modelConfig.provider,
            });
        }
      }

      const exitCode = scenario.exitCode ?? 0;
      const result: AdapterExecutionResult = {
        exitCode,
        summary: scenario.summary ?? `mock-replay exited with code ${exitCode}`,
        outputText: scenario.outputText ?? stdoutChunks.join(""),
        inputTokens: scenario.inputTokens ?? inputTokens,
        outputTokens: scenario.outputTokens ?? outputTokens,
        cachedInputTokens: scenario.cachedInputTokens ?? cachedInputTokens,
        costUsd: scenario.costUsd ?? costUsd,
      };
      return result;
    }),
  };

  return {
    adapter,
    recordedContexts: recorded,
  };
}

/** Build a WorkerRuntime Layer pre-wired with the deterministic mock/replay adapter. */
export function makeMockReplayWorkerRuntimeLayer(
  options: MockReplayAdapterOptions & {
    readonly extraAdapters?: ReadonlyArray<ProviderAdapterBridge> | undefined;
    readonly defaultHeartbeatIntervalMs?: WorkerRuntimeOptions["defaultHeartbeatIntervalMs"];
  } = {},
): Layer.Layer<WorkerRuntime> {
  const controller = createMockReplayController(options);
  return WorkerRuntime.make({
    adapters: [controller.adapter, ...(options.extraAdapters ?? [])],
    defaultHeartbeatIntervalMs: options.defaultHeartbeatIntervalMs,
  });
}
