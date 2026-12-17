import type {
  BatesCategoryProfile,
  BatesCategorySlug,
  BatesDecision,
  BatesModelTier,
  BatesWorkState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  type CategoryPromptCardBrief,
  type CompiledCategoryPrompt,
  compileCategoryPrompt,
  getDefaultCategoryProfile,
} from "../categories/index.ts";

export const WORKER_RUNNER_KINDS = ["cli_acp", "direct_api", "mock_replay"] as const;
export type WorkerRunnerKind = (typeof WORKER_RUNNER_KINDS)[number];

export const WorkerRuntimeErrorReason = Schema.Literals([
  "spawn_failed",
  "adapter_unavailable",
  "session_conflict",
  "worker_not_found",
  "worker_timeout",
  "worker_cancelled",
  "lease_heartbeat_failed",
  "execution_failed",
  "invalid_request",
]);
export type WorkerRuntimeErrorReason = typeof WorkerRuntimeErrorReason.Type;

export class WorkerRuntimeError extends Schema.TaggedError<WorkerRuntimeError>()(
  "WorkerRuntimeError",
  {
    reason: WorkerRuntimeErrorReason,
    detail: Schema.String,
    cardId: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
    provider: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type WorkerTerminalStatus = "succeeded" | "failed" | "cancelled" | "timed_out";

export type WorkerStreamEvent =
  | {
      readonly _tag: "started";
      readonly runId: string;
      readonly attemptId: string;
      readonly cardId: string;
      readonly sessionId: string;
      readonly runnerKind: WorkerRunnerKind;
      readonly provider: string;
      readonly modelId: string;
      readonly tier: BatesModelTier;
      readonly emittedAt: string;
    }
  | {
      readonly _tag: "output";
      readonly runId: string;
      readonly attemptId: string;
      readonly cardId: string;
      readonly sessionId: string;
      readonly stream: "stdout" | "stderr" | "telemetry";
      readonly chunk: string;
      readonly emittedAt: string;
    }
  | {
      readonly _tag: "heartbeat";
      readonly runId: string;
      readonly attemptId: string;
      readonly cardId: string;
      readonly sessionId: string;
      readonly leaseToken: number;
      readonly leaseExpiresAt: string;
      readonly emittedAt: string;
    }
  | {
      readonly _tag: "usage";
      readonly runId: string;
      readonly attemptId: string;
      readonly cardId: string;
      readonly sessionId: string;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cachedInputTokens: number;
      readonly costUsd: number;
      readonly emittedAt: string;
    }
  | {
      readonly _tag: "completed";
      readonly runId: string;
      readonly attemptId: string;
      readonly cardId: string;
      readonly sessionId: string;
      readonly status: WorkerTerminalStatus;
      readonly exitCode: number | null;
      readonly summary: string;
      readonly emittedAt: string;
    };

export interface WorkerLeaseHeartbeatInput {
  readonly cardId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly leaseToken: number;
  readonly extendSeconds?: number | undefined;
  readonly workState?: BatesWorkState | undefined;
  readonly progressNote?: string | undefined;
}

export interface WorkerLeaseHeartbeatResult {
  readonly leaseExpiresAt: string;
  readonly cardEditedSinceClaim?: boolean | undefined;
}

export type WorkerLeaseHeartbeatHandler = (
  input: WorkerLeaseHeartbeatInput,
) => Effect.Effect<WorkerLeaseHeartbeatResult, WorkerRuntimeError>;

export interface WorkerLeaseConfig {
  readonly leaseToken: number;
  readonly intervalMs?: number | undefined;
  readonly extendSeconds?: number | undefined;
  readonly onHeartbeat: WorkerLeaseHeartbeatHandler;
}

export interface WorkerSpawnRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly card: CategoryPromptCardBrief;
  readonly categorySlug: BatesCategorySlug;
  readonly categoryProfile?: BatesCategoryProfile | undefined;
  readonly decisions?: ReadonlyArray<BatesDecision> | undefined;
  readonly agentId: string;
  readonly sessionId?: string | undefined;
  readonly runnerKind?: WorkerRunnerKind | undefined;
  readonly provider?: string | undefined;
  readonly modelTier?: BatesModelTier | undefined;
  readonly modelId?: string | undefined;
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly lease?: WorkerLeaseConfig | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface ResolvedWorkerModelConfig {
  readonly runnerKind: WorkerRunnerKind;
  readonly provider: string;
  readonly tier: BatesModelTier;
  readonly modelId: string;
  readonly cliFlags: ReadonlyArray<string>;
}

export type WorkerAdapterEmitEvent =
  | {
      readonly _tag: "output";
      readonly stream: "stdout" | "stderr" | "telemetry";
      readonly chunk: string;
    }
  | {
      readonly _tag: "usage";
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cachedInputTokens?: number | undefined;
      readonly costUsd?: number | undefined;
    };

export interface AdapterExecutionContext {
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly card: CategoryPromptCardBrief;
  readonly profile: BatesCategoryProfile;
  readonly compiledPrompt: CompiledCategoryPrompt;
  readonly modelConfig: ResolvedWorkerModelConfig;
  readonly agentId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly readOnly: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly emit: (event: WorkerAdapterEmitEvent) => Effect.Effect<void>;
}

export interface AdapterExecutionResult {
  readonly exitCode: number | null;
  readonly summary: string;
  readonly outputText: string;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly costUsd?: number | undefined;
}

export interface ProviderAdapterBridge {
  readonly runnerKind: WorkerRunnerKind;
  readonly supportsProvider: (provider: string) => boolean;
  readonly execute: (
    ctx: AdapterExecutionContext,
  ) => Effect.Effect<AdapterExecutionResult, WorkerRuntimeError>;
}

export interface WorkerCompletionResult {
  readonly runId: string;
  readonly attemptId: string;
  readonly cardId: string;
  readonly sessionId: string;
  readonly runnerKind: WorkerRunnerKind;
  readonly provider: string;
  readonly modelId: string;
  readonly tier: BatesModelTier;
  readonly status: WorkerTerminalStatus;
  readonly exitCode: number | null;
  readonly summary: string;
  readonly outputText: string;
  readonly errorMessage: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly costUsd: number;
  readonly heartbeatsSent: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
}

export interface WorkerHandle {
  readonly runId: string;
  readonly attemptId: string;
  readonly cardId: string;
  readonly sessionId: string;
  readonly runnerKind: WorkerRunnerKind;
  readonly provider: string;
  readonly modelId: string;
  readonly tier: BatesModelTier;
  readonly compiledPrompt: CompiledCategoryPrompt;
  readonly events: Stream.Stream<WorkerStreamEvent>;
  readonly await: Effect.Effect<WorkerCompletionResult, WorkerRuntimeError>;
  readonly cancel: (reason?: string) => Effect.Effect<void, WorkerRuntimeError>;
}

export interface ActiveWorkerInfo {
  readonly runId: string;
  readonly attemptId: string;
  readonly cardId: string;
  readonly sessionId: string;
  readonly runnerKind: WorkerRunnerKind;
  readonly provider: string;
  readonly modelId: string;
  readonly tier: BatesModelTier;
  readonly startedAt: string;
}

export interface WorkerRuntimeShape {
  readonly spawnWorker: (
    request: WorkerSpawnRequest,
  ) => Effect.Effect<WorkerHandle, WorkerRuntimeError>;
  readonly cancelWorker: (
    sessionId: string,
    reason?: string,
  ) => Effect.Effect<void, WorkerRuntimeError>;
  readonly listActiveWorkers: () => Effect.Effect<ReadonlyArray<ActiveWorkerInfo>>;
}

export interface WorkerRuntimeOptions {
  readonly adapters?: ReadonlyArray<ProviderAdapterBridge> | undefined;
  readonly defaultHeartbeatIntervalMs?: number | undefined;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

const DEFAULT_PROVIDER_BY_RUNNER: Readonly<Record<WorkerRunnerKind, string>> = {
  cli_acp: "codex",
  direct_api: "direct_api",
  mock_replay: "mock_replay",
};

const TIER_MODELS_BY_PROVIDER: Readonly<Record<string, Readonly<Record<BatesModelTier, string>>>> =
  {
    claudeAgent: { cheap: "claude-haiku-5-5", pro: "claude-opus-5-5" },
    codex: { cheap: "gpt-6-luna", pro: "gpt-6.3-astra" },
    opencode: { cheap: "opencode/big-pickle", pro: "openai/gpt-5" },
    antigravity: { cheap: "gemini-2.5-flash", pro: "antigravity-default" },
    gemini: { cheap: "gemini-2.5-flash", pro: "gemini-2.5-pro" },
    acp: { cheap: "default", pro: "default" },
    direct_api: { cheap: "gpt-6-luna", pro: "gpt-6.3-astra" },
    mock_replay: { cheap: "mock-cheap", pro: "mock-pro" },
  };

const TIER_CLI_FLAGS_BY_PROVIDER: Readonly<
  Record<string, Readonly<Record<BatesModelTier, ReadonlyArray<string>>>>
> = {
  codex: {
    cheap: ["-c", "model_reasoning_effort=low"],
    pro: ["-c", "model_reasoning_effort=high"],
  },
  claudeAgent: {
    cheap: ["--effort", "low"],
    pro: ["--effort", "high"],
  },
};

function normalizeCategoryTier(profile: BatesCategoryProfile): BatesModelTier {
  const preferred = profile.model_policy?.preferred_tier;
  if (preferred === "cheap") return "cheap";
  if (preferred === "pro" || preferred === "neon") return "pro";
  return profile.default_model_tier;
}

/** Resolve runner, provider, model ID, and CLI tier flags for a category profile and request. */
export function resolveWorkerModelConfig(
  profile: BatesCategoryProfile,
  request: Pick<WorkerSpawnRequest, "runnerKind" | "provider" | "modelTier" | "modelId">,
): Effect.Effect<ResolvedWorkerModelConfig, WorkerRuntimeError> {
  const runnerKind: WorkerRunnerKind = request.runnerKind ?? "cli_acp";
  const tier: BatesModelTier = request.modelTier ?? normalizeCategoryTier(profile);
  const provider = request.provider?.trim() || DEFAULT_PROVIDER_BY_RUNNER[runnerKind];
  const providerModels = TIER_MODELS_BY_PROVIDER[provider];
  const modelId =
    request.modelId?.trim() ||
    profile.model_policy?.default_model ||
    providerModels?.[tier] ||
    (tier === "pro" ? "pro-default" : "cheap-default");

  const allowedModels = profile.model_policy?.allowed_models;
  if (allowedModels && allowedModels.length > 0 && !allowedModels.includes(modelId)) {
    return Effect.fail(
      new WorkerRuntimeError({
        reason: "invalid_request",
        detail: `Model '${modelId}' is not in category '${profile.slug}' allowed_models [${allowedModels.join(", ")}]`,
        provider,
      }),
    );
  }

  const cliFlags =
    runnerKind === "cli_acp" ? (TIER_CLI_FLAGS_BY_PROVIDER[provider]?.[tier] ?? []) : [];

  return Effect.succeed({
    runnerKind,
    provider,
    tier,
    modelId,
    cliFlags,
  });
}

/** Wave 2 Direct-API adapter slot. Fails fail-closed until a Direct-API client is wired. */
export function createDirectApiPlaceholderAdapter(): ProviderAdapterBridge {
  return {
    runnerKind: "direct_api",
    supportsProvider: (provider) => provider === "direct_api",
    execute: (ctx) =>
      Effect.fail(
        new WorkerRuntimeError({
          reason: "adapter_unavailable",
          detail: `Direct-API runner is not configured for provider '${ctx.modelConfig.provider}'`,
          cardId: ctx.card.id,
          sessionId: ctx.sessionId,
          provider: ctx.modelConfig.provider,
        }),
      ),
  };
}

const isWorkerRuntimeError = Schema.is(WorkerRuntimeError);

function isoFromMillis(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

interface ActiveWorkerEntry {
  readonly info: ActiveWorkerInfo;
  readonly cancelReasonRef: Ref.Ref<string | null>;
  readonly executionFiber: Fiber.Fiber<Option.Option<AdapterExecutionResult>, WorkerRuntimeError>;
  readonly completionDeferred: Deferred.Deferred<WorkerCompletionResult, WorkerRuntimeError>;
}

function validateSpawnRequest(
  request: WorkerSpawnRequest,
): Effect.Effect<void, WorkerRuntimeError> {
  if (request.runId.trim().length === 0) {
    return Effect.fail(
      new WorkerRuntimeError({ reason: "invalid_request", detail: "runId must be non-empty" }),
    );
  }
  if (request.attemptId.trim().length === 0) {
    return Effect.fail(
      new WorkerRuntimeError({ reason: "invalid_request", detail: "attemptId must be non-empty" }),
    );
  }
  if (!Number.isInteger(request.attemptNumber) || request.attemptNumber < 1) {
    return Effect.fail(
      new WorkerRuntimeError({
        reason: "invalid_request",
        detail: "attemptNumber must be a positive integer",
        cardId: request.card.id,
      }),
    );
  }
  if (request.card.id.trim().length === 0) {
    return Effect.fail(
      new WorkerRuntimeError({ reason: "invalid_request", detail: "card.id must be non-empty" }),
    );
  }
  if (request.agentId.trim().length === 0) {
    return Effect.fail(
      new WorkerRuntimeError({
        reason: "invalid_request",
        detail: "agentId must be non-empty",
        cardId: request.card.id,
      }),
    );
  }
  if (request.cwd.trim().length === 0) {
    return Effect.fail(
      new WorkerRuntimeError({
        reason: "invalid_request",
        detail: "cwd must be non-empty",
        cardId: request.card.id,
      }),
    );
  }
  if (
    request.timeoutMs !== undefined &&
    (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0)
  ) {
    return Effect.fail(
      new WorkerRuntimeError({
        reason: "invalid_request",
        detail: "timeoutMs must be a positive number",
        cardId: request.card.id,
      }),
    );
  }
  if (
    request.lease?.intervalMs !== undefined &&
    (!Number.isFinite(request.lease.intervalMs) || request.lease.intervalMs <= 0)
  ) {
    return Effect.fail(
      new WorkerRuntimeError({
        reason: "invalid_request",
        detail: "lease.intervalMs must be a positive number",
        cardId: request.card.id,
      }),
    );
  }
  return Effect.void;
}

const makeWorkerRuntime = Effect.fn("makeWorkerRuntime")(function* (
  options: WorkerRuntimeOptions = {},
) {
  const runtimeScope = yield* Scope.Scope;
  const random = yield* SecureRandom.SecureRandom;
  const adapters = options.adapters ?? [];
  const defaultHeartbeatIntervalMs =
    options.defaultHeartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;

  const activeWorkersRef = yield* Ref.make(new Map<string, ActiveWorkerEntry>());
  const usedSessionIdsRef = yield* Ref.make(new Set<string>());

  const generateEphemeralSessionId = Effect.fn("WorkerRuntime.generateSessionId")(function* (
    cardId: string,
    attemptNumber: number,
  ) {
    const uuid = yield* random.uuidV4();
    const suffix = uuid.replaceAll("-", "").slice(0, 10);
    return `sess_${cardId}_a${attemptNumber}_${suffix}`;
  });

  const resolveAdapter = (
    runnerKind: WorkerRunnerKind,
    provider: string,
    cardId: string,
    sessionId: string,
  ): Effect.Effect<ProviderAdapterBridge, WorkerRuntimeError> => {
    const match = adapters.find(
      (adapter) => adapter.runnerKind === runnerKind && adapter.supportsProvider(provider),
    );
    if (!match) {
      return Effect.fail(
        new WorkerRuntimeError({
          reason: "adapter_unavailable",
          detail: `No adapter registered for runnerKind='${runnerKind}' provider='${provider}'`,
          cardId,
          sessionId,
          provider,
        }),
      );
    }
    return Effect.succeed(match);
  };

  const cancelWorkerInternal = Effect.fn("WorkerRuntime.cancelWorkerInternal")(function* (
    entry: ActiveWorkerEntry,
    reason?: string,
  ) {
    yield* Ref.set(entry.cancelReasonRef, reason?.trim() || "Worker cancelled");
    yield* Fiber.interrupt(entry.executionFiber);
    yield* Deferred.await(entry.completionDeferred).pipe(Effect.ignore);
  });

  yield* Scope.addFinalizer(
    runtimeScope,
    Effect.gen(function* () {
      const entries = Array.from((yield* Ref.get(activeWorkersRef)).values());
      for (const entry of entries) {
        yield* cancelWorkerInternal(entry, "WorkerRuntime scope closed").pipe(Effect.ignore);
      }
    }),
  );

  const spawnWorker: WorkerRuntimeShape["spawnWorker"] = Effect.fn("WorkerRuntime.spawnWorker")(
    function* (request: WorkerSpawnRequest) {
      yield* validateSpawnRequest(request);

      const profile = request.categoryProfile ?? getDefaultCategoryProfile(request.categorySlug);
      const sessionId =
        request.sessionId?.trim() ||
        (yield* generateEphemeralSessionId(request.card.id, request.attemptNumber));

      const alreadyUsed = yield* Ref.modify(usedSessionIdsRef, (used) => {
        if (used.has(sessionId)) {
          return [true, used] as const;
        }
        const next = new Set(used);
        next.add(sessionId);
        return [false, next] as const;
      });
      if (alreadyUsed) {
        return yield* new WorkerRuntimeError({
          reason: "session_conflict",
          detail: `Ephemeral session_id '${sessionId}' has already been used`,
          cardId: request.card.id,
          sessionId,
        });
      }

      const modelConfig = yield* resolveWorkerModelConfig(profile, request);
      const adapter = yield* resolveAdapter(
        modelConfig.runnerKind,
        modelConfig.provider,
        request.card.id,
        sessionId,
      );

      const compiledPrompt = compileCategoryPrompt({
        profile,
        decisions: request.decisions ?? [],
        card: request.card,
      });

      const startedMs = yield* Clock.currentTimeMillis;
      const startedAt = isoFromMillis(startedMs);

      const eventQueue = yield* Queue.unbounded<WorkerStreamEvent, Cause.Done>();
      const completionDeferred = yield* Deferred.make<WorkerCompletionResult, WorkerRuntimeError>();
      const cancelReasonRef = yield* Ref.make<string | null>(null);
      const heartbeatsRef = yield* Ref.make(0);
      const outputChunksRef = yield* Ref.make<Array<string>>([]);
      const usageRef = yield* Ref.make({
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        costUsd: 0,
      });

      const emitEvent = (event: WorkerStreamEvent): Effect.Effect<void> =>
        Queue.offer(eventQueue, event).pipe(Effect.asVoid);

      const emitAdapterEvent: AdapterExecutionContext["emit"] = Effect.fn(
        "WorkerRuntime.emitAdapterEvent",
      )(function* (event: WorkerAdapterEmitEvent) {
        const emittedAt = isoFromMillis(yield* Clock.currentTimeMillis);
        if (event._tag === "output") {
          if (event.stream === "stdout") {
            yield* Ref.update(outputChunksRef, (chunks) => [...chunks, event.chunk]);
          }
          yield* emitEvent({
            _tag: "output",
            runId: request.runId,
            attemptId: request.attemptId,
            cardId: request.card.id,
            sessionId,
            stream: event.stream,
            chunk: event.chunk,
            emittedAt,
          });
          return;
        }

        const cached = event.cachedInputTokens ?? 0;
        const cost = event.costUsd ?? 0;
        yield* Ref.set(usageRef, {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cachedInputTokens: cached,
          costUsd: cost,
        });
        yield* emitEvent({
          _tag: "usage",
          runId: request.runId,
          attemptId: request.attemptId,
          cardId: request.card.id,
          sessionId,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cachedInputTokens: cached,
          costUsd: cost,
          emittedAt,
        });
      });

      const activeInfo: ActiveWorkerInfo = {
        runId: request.runId,
        attemptId: request.attemptId,
        cardId: request.card.id,
        sessionId,
        runnerKind: modelConfig.runnerKind,
        provider: modelConfig.provider,
        modelId: modelConfig.modelId,
        tier: modelConfig.tier,
        startedAt,
      };

      yield* emitEvent({
        _tag: "started",
        runId: request.runId,
        attemptId: request.attemptId,
        cardId: request.card.id,
        sessionId,
        runnerKind: modelConfig.runnerKind,
        provider: modelConfig.provider,
        modelId: modelConfig.modelId,
        tier: modelConfig.tier,
        emittedAt: startedAt,
      });

      const adapterCtx: AdapterExecutionContext = {
        runId: request.runId,
        attemptId: request.attemptId,
        attemptNumber: request.attemptNumber,
        card: request.card,
        profile,
        compiledPrompt,
        modelConfig,
        agentId: request.agentId,
        sessionId,
        cwd: request.cwd,
        readOnly: profile.isolation_mode === "read_only",
        env: request.env ?? {},
        metadata: request.metadata,
        emit: emitAdapterEvent,
      };

      const executionProgram = adapter
        .execute(adapterCtx)
        .pipe(
          request.timeoutMs !== undefined
            ? Effect.timeoutOption(Duration.millis(request.timeoutMs))
            : Effect.map((res) => Option.some(res)),
        );
      const execFiber = yield* Effect.forkIn(executionProgram, runtimeScope);

      yield* Effect.gen(function* () {
        const heartbeatFailureRef = yield* Ref.make<WorkerRuntimeError | null>(null);
        let heartbeatFiber: Fiber.Fiber<void, never> | null = null;

        if (request.lease) {
          const lease = request.lease;
          const intervalMs = lease.intervalMs ?? defaultHeartbeatIntervalMs;
          heartbeatFiber = yield* Effect.forkChild(
            Effect.forever(
              Effect.sleep(Duration.millis(intervalMs)).pipe(
                Effect.andThen(
                  lease.onHeartbeat({
                    cardId: request.card.id,
                    agentId: request.agentId,
                    sessionId,
                    leaseToken: lease.leaseToken,
                    extendSeconds: lease.extendSeconds,
                    workState: "working",
                  }),
                ),
                Effect.andThen((hbResult) =>
                  Effect.gen(function* () {
                    const hbAt = isoFromMillis(yield* Clock.currentTimeMillis);
                    yield* Ref.update(heartbeatsRef, (n) => n + 1);
                    yield* emitEvent({
                      _tag: "heartbeat",
                      runId: request.runId,
                      attemptId: request.attemptId,
                      cardId: request.card.id,
                      sessionId,
                      leaseToken: lease.leaseToken,
                      leaseExpiresAt: hbResult.leaseExpiresAt,
                      emittedAt: hbAt,
                    });
                  }),
                ),
              ),
            ).pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) {
                  return Effect.void;
                }
                const squashed = Cause.squash(cause);
                const err = isWorkerRuntimeError(squashed)
                  ? squashed
                  : new WorkerRuntimeError({
                      reason: "lease_heartbeat_failed",
                      detail: `Lease heartbeat failed: ${String(squashed)}`,
                      cardId: request.card.id,
                      sessionId,
                      cause: squashed,
                    });
                return Ref.set(heartbeatFailureRef, err).pipe(
                  Effect.andThen(Fiber.interrupt(execFiber)),
                );
              }),
            ),
          );
        }

        const exit = yield* Fiber.await(execFiber);
        if (heartbeatFiber !== null) {
          yield* Fiber.interrupt(heartbeatFiber);
        }

        const endedMs = yield* Clock.currentTimeMillis;
        const endedAt = isoFromMillis(endedMs);
        const durationMs = Math.max(0, endedMs - startedMs);
        const heartbeatsSent = yield* Ref.get(heartbeatsRef);
        const usage = yield* Ref.get(usageRef);
        const collectedStdout = (yield* Ref.get(outputChunksRef)).join("");
        const cancelReason = yield* Ref.get(cancelReasonRef);
        const heartbeatFailure = yield* Ref.get(heartbeatFailureRef);

        const cleanupActive = Ref.update(activeWorkersRef, (map) => {
          const next = new Map(map);
          next.delete(sessionId);
          return next;
        });

        if (heartbeatFailure !== null) {
          yield* emitEvent({
            _tag: "completed",
            runId: request.runId,
            attemptId: request.attemptId,
            cardId: request.card.id,
            sessionId,
            status: "failed",
            exitCode: null,
            summary: heartbeatFailure.message,
            emittedAt: endedAt,
          });
          yield* Queue.end(eventQueue);
          yield* cleanupActive;
          yield* Deferred.fail(completionDeferred, heartbeatFailure);
          return;
        }

        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause) || cancelReason !== null) {
            const summary = cancelReason ?? "Worker cancelled";
            const result: WorkerCompletionResult = {
              runId: request.runId,
              attemptId: request.attemptId,
              cardId: request.card.id,
              sessionId,
              runnerKind: modelConfig.runnerKind,
              provider: modelConfig.provider,
              modelId: modelConfig.modelId,
              tier: modelConfig.tier,
              status: "cancelled",
              exitCode: null,
              summary,
              outputText: collectedStdout,
              errorMessage: summary,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cachedInputTokens: usage.cachedInputTokens,
              costUsd: usage.costUsd,
              heartbeatsSent,
              startedAt,
              endedAt,
              durationMs,
            };
            yield* emitEvent({
              _tag: "completed",
              runId: request.runId,
              attemptId: request.attemptId,
              cardId: request.card.id,
              sessionId,
              status: "cancelled",
              exitCode: null,
              summary,
              emittedAt: endedAt,
            });
            yield* Queue.end(eventQueue);
            yield* cleanupActive;
            yield* Deferred.succeed(completionDeferred, result);
            return;
          }

          const squashed = Cause.squash(exit.cause);
          const error = isWorkerRuntimeError(squashed)
            ? squashed
            : new WorkerRuntimeError({
                reason: "execution_failed",
                detail: `Worker execution failed: ${String(squashed)}`,
                cardId: request.card.id,
                sessionId,
                provider: modelConfig.provider,
                cause: squashed,
              });

          yield* emitEvent({
            _tag: "completed",
            runId: request.runId,
            attemptId: request.attemptId,
            cardId: request.card.id,
            sessionId,
            status: "failed",
            exitCode: null,
            summary: error.message,
            emittedAt: endedAt,
          });
          yield* Queue.end(eventQueue);
          yield* cleanupActive;
          yield* Deferred.fail(completionDeferred, error);
          return;
        }

        const maybeOutcome = exit.value;
        if (Option.isNone(maybeOutcome)) {
          const summary = `Worker timed out after ${request.timeoutMs ?? 0}ms`;
          const result: WorkerCompletionResult = {
            runId: request.runId,
            attemptId: request.attemptId,
            cardId: request.card.id,
            sessionId,
            runnerKind: modelConfig.runnerKind,
            provider: modelConfig.provider,
            modelId: modelConfig.modelId,
            tier: modelConfig.tier,
            status: "timed_out",
            exitCode: null,
            summary,
            outputText: collectedStdout,
            errorMessage: summary,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            costUsd: usage.costUsd,
            heartbeatsSent,
            startedAt,
            endedAt,
            durationMs,
          };
          yield* emitEvent({
            _tag: "completed",
            runId: request.runId,
            attemptId: request.attemptId,
            cardId: request.card.id,
            sessionId,
            status: "timed_out",
            exitCode: null,
            summary,
            emittedAt: endedAt,
          });
          yield* Queue.end(eventQueue);
          yield* cleanupActive;
          yield* Deferred.succeed(completionDeferred, result);
          return;
        }

        const outcome = maybeOutcome.value;
        const status: WorkerTerminalStatus =
          outcome.exitCode === 0 || outcome.exitCode === null ? "succeeded" : "failed";
        const inputTokens = outcome.inputTokens ?? usage.inputTokens;
        const outputTokens = outcome.outputTokens ?? usage.outputTokens;
        const cachedInputTokens = outcome.cachedInputTokens ?? usage.cachedInputTokens;
        const costUsd = outcome.costUsd ?? usage.costUsd;
        const outputText = outcome.outputText || collectedStdout;

        const result: WorkerCompletionResult = {
          runId: request.runId,
          attemptId: request.attemptId,
          cardId: request.card.id,
          sessionId,
          runnerKind: modelConfig.runnerKind,
          provider: modelConfig.provider,
          modelId: modelConfig.modelId,
          tier: modelConfig.tier,
          status,
          exitCode: outcome.exitCode,
          summary: outcome.summary,
          outputText,
          errorMessage: status === "failed" ? outcome.summary : null,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          costUsd,
          heartbeatsSent,
          startedAt,
          endedAt,
          durationMs,
        };

        yield* emitEvent({
          _tag: "completed",
          runId: request.runId,
          attemptId: request.attemptId,
          cardId: request.card.id,
          sessionId,
          status,
          exitCode: outcome.exitCode,
          summary: outcome.summary,
          emittedAt: endedAt,
        });
        yield* Queue.end(eventQueue);
        yield* cleanupActive;
        yield* Deferred.succeed(completionDeferred, result);
      }).pipe(Effect.forkIn(runtimeScope));

      const entry: ActiveWorkerEntry = {
        info: activeInfo,
        cancelReasonRef,
        executionFiber: execFiber,
        completionDeferred,
      };
      yield* Ref.update(activeWorkersRef, (map) => {
        const next = new Map(map);
        next.set(sessionId, entry);
        return next;
      });

      const handle: WorkerHandle = {
        runId: request.runId,
        attemptId: request.attemptId,
        cardId: request.card.id,
        sessionId,
        runnerKind: modelConfig.runnerKind,
        provider: modelConfig.provider,
        modelId: modelConfig.modelId,
        tier: modelConfig.tier,
        compiledPrompt,
        events: Stream.fromQueue(eventQueue),
        await: Deferred.await(completionDeferred),
        cancel: (reason) => cancelWorkerInternal(entry, reason),
      };

      return handle;
    },
  );

  const cancelWorker: WorkerRuntimeShape["cancelWorker"] = Effect.fn("WorkerRuntime.cancelWorker")(
    function* (sessionId: string, reason?: string) {
      const entry = (yield* Ref.get(activeWorkersRef)).get(sessionId);
      if (!entry) {
        return yield* new WorkerRuntimeError({
          reason: "worker_not_found",
          detail: `No active worker found for session_id '${sessionId}'`,
          sessionId,
        });
      }
      yield* cancelWorkerInternal(entry, reason);
    },
  );

  const listActiveWorkers: WorkerRuntimeShape["listActiveWorkers"] = () =>
    Ref.get(activeWorkersRef).pipe(
      Effect.map((map) => Array.from(map.values(), (entry) => entry.info)),
    );

  return {
    spawnWorker,
    cancelWorker,
    listActiveWorkers,
  } satisfies WorkerRuntimeShape;
});

export class WorkerRuntime extends Context.Service<WorkerRuntime, WorkerRuntimeShape>()(
  "@t3tools/bates-orchestrator/runtime/workerRuntime",
) {
  static readonly make = (options?: WorkerRuntimeOptions): Layer.Layer<WorkerRuntime> =>
    Layer.effect(WorkerRuntime, makeWorkerRuntime(options)).pipe(
      Layer.provide(SecureRandom.layerWebCrypto),
    );

  static readonly layer: Layer.Layer<WorkerRuntime> = WorkerRuntime.make();
}
