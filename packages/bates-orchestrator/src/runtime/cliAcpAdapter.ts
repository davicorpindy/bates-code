import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import {
  type AdapterExecutionContext,
  type AdapterExecutionResult,
  type ProviderAdapterBridge,
  WorkerRuntimeError,
} from "./workerRuntime.ts";

export const CLI_ACP_PROVIDER_KINDS = [
  "claudeAgent",
  "codex",
  "opencode",
  "acp",
  "antigravity",
  "gemini",
] as const;
export type CliAcpProviderKind = (typeof CLI_ACP_PROVIDER_KINDS)[number];

export function isCliAcpProviderKind(provider: string): provider is CliAcpProviderKind {
  return (CLI_ACP_PROVIDER_KINDS as ReadonlyArray<string>).includes(provider);
}

export interface CliAcpLaunchSpec {
  readonly provider: CliAcpProviderKind;
  readonly transport: "cli" | "acp";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly readOnly: boolean;
  readonly readOnlyHint: string;
  readonly stdinPrompt: string;
}

export interface CliAcpProcessOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly summary?: string | undefined;
}

export type CliAcpProcessExecutor = (
  spec: CliAcpLaunchSpec,
  emit: AdapterExecutionContext["emit"],
) => Effect.Effect<CliAcpProcessOutcome, WorkerRuntimeError>;

export interface CliAcpAdapterOptions {
  readonly binaries?: Partial<Record<CliAcpProviderKind, string>> | undefined;
  readonly executor?: CliAcpProcessExecutor | undefined;
}

const DEFAULT_PROVIDER_BINARIES: Readonly<Record<CliAcpProviderKind, string>> = {
  claudeAgent: "claude",
  codex: "codex",
  opencode: "opencode",
  acp: "acp",
  antigravity: "agy",
  gemini: "gemini",
};

/** Build a provider-specific CLI/ACP launch specification scoped to the card worktree. */
export function buildCliAcpLaunchSpec(
  ctx: AdapterExecutionContext,
  options?: Pick<CliAcpAdapterOptions, "binaries">,
): Effect.Effect<CliAcpLaunchSpec, WorkerRuntimeError> {
  const provider = ctx.modelConfig.provider;
  if (!isCliAcpProviderKind(provider)) {
    return Effect.fail(
      new WorkerRuntimeError({
        reason: "adapter_unavailable",
        detail: `Unsupported CLI/ACP provider '${provider}'`,
        cardId: ctx.card.id,
        sessionId: ctx.sessionId,
        provider,
      }),
    );
  }

  const command = options?.binaries?.[provider] ?? DEFAULT_PROVIDER_BINARIES[provider];
  const tierFlags = ctx.modelConfig.cliFlags;
  const modelId = ctx.modelConfig.modelId;
  const readOnly = ctx.readOnly;

  let transport: "cli" | "acp";
  let args: ReadonlyArray<string>;
  let readOnlyHint: string;

  switch (provider) {
    case "claudeAgent": {
      transport = "cli";
      const permissionFlags = readOnly
        ? ["--permission-mode", "plan", "--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit"]
        : ["--permission-mode", "acceptEdits"];
      args = [
        "--print",
        "--output-format",
        "stream-json",
        "--model",
        modelId,
        ...permissionFlags,
        ...tierFlags,
      ];
      readOnlyHint = readOnly
        ? "claude --permission-mode plan with Edit/Write tools disallowed"
        : "claude --permission-mode acceptEdits inside isolated worktree";
      break;
    }
    case "codex": {
      transport = "cli";
      const sandboxMode = readOnly ? "read-only" : "workspace-write";
      args = [
        "exec",
        "--json",
        "--model",
        modelId,
        "-C",
        ctx.cwd,
        "--sandbox",
        sandboxMode,
        ...tierFlags,
      ];
      readOnlyHint = `codex --sandbox ${sandboxMode}`;
      break;
    }
    case "opencode": {
      transport = "cli";
      args = [
        "run",
        "--format",
        "json",
        "--model",
        modelId,
        ...(readOnly ? ["--mode", "plan"] : []),
        ...tierFlags,
      ];
      readOnlyHint = readOnly
        ? "opencode --mode plan + BATES_READ_ONLY=1"
        : "opencode workspace execution";
      break;
    }
    case "acp": {
      transport = "acp";
      args = [
        "--stdio",
        "--cwd",
        ctx.cwd,
        "--model",
        modelId,
        ...(readOnly ? ["--read-only"] : []),
        ...tierFlags,
      ];
      readOnlyHint = readOnly
        ? "acp --read-only + ACP permission policy deny_writes"
        : "acp isolated worktree session";
      break;
    }
    case "antigravity": {
      transport = "acp";
      args = [
        "acp",
        "--cwd",
        ctx.cwd,
        ...(modelId !== "antigravity-default" ? ["--model", modelId] : []),
        ...(readOnly ? ["--sandbox", "read-only"] : []),
        ...tierFlags,
      ];
      readOnlyHint = readOnly
        ? "agy acp --sandbox read-only + ACP permission policy deny_writes"
        : "agy acp isolated worktree session";
      break;
    }
    case "gemini": {
      transport = "cli";
      args = [
        "--output-format",
        "stream-json",
        "--model",
        modelId,
        ...(readOnly ? ["--sandbox"] : []),
        ...tierFlags,
      ];
      readOnlyHint = readOnly ? "gemini --sandbox + BATES_READ_ONLY=1" : "gemini worktree session";
      break;
    }
  }

  const env: Record<string, string> = {
    ...ctx.env,
    BATES_CARD_ID: ctx.card.id,
    BATES_RUN_ID: ctx.runId,
    BATES_ATTEMPT_ID: ctx.attemptId,
    BATES_SESSION_ID: ctx.sessionId,
    BATES_AGENT_ID: ctx.agentId,
    BATES_CATEGORY: ctx.profile.slug,
    BATES_WORKTREE_PATH: ctx.cwd,
    BATES_READ_ONLY: readOnly ? "1" : "0",
    ...(readOnly ? { BATES_PERMISSION_POLICY: "deny_writes" } : {}),
  };

  return Effect.succeed({
    provider,
    transport,
    command,
    args,
    cwd: ctx.cwd,
    env,
    readOnly,
    readOnlyHint,
    stdinPrompt: ctx.compiledPrompt.fullPrompt,
  });
}

const defaultCliAcpProcessExecutor: CliAcpProcessExecutor = Effect.fn(
  "CliAcpAdapter.defaultProcessExecutor",
)(function* (spec: CliAcpLaunchSpec, emit: AdapterExecutionContext["emit"]) {
  const maybeSpawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  if (Option.isNone(maybeSpawner)) {
    return yield* new WorkerRuntimeError({
      reason: "adapter_unavailable",
      detail: `ChildProcessSpawner service is required to execute '${spec.command}' when no custom executor is provided`,
      provider: spec.provider,
    });
  }

  const spawner = maybeSpawner.value;
  const command = ChildProcess.make(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    extendEnv: true,
    stdin: Stream.make(new TextEncoder().encode(spec.stdinPrompt)),
  });

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command).pipe(
        Effect.mapError(
          (cause) =>
            new WorkerRuntimeError({
              reason: "spawn_failed",
              detail: `Failed to spawn '${spec.command}' for provider '${spec.provider}': ${String(cause)}`,
              provider: spec.provider,
              cause,
            }),
        ),
      );

      const collectStream = (
        source: typeof handle.stdout,
        streamName: "stdout" | "stderr",
      ): Effect.Effect<string, WorkerRuntimeError> =>
        source.pipe(
          Stream.decodeText(),
          Stream.tap((chunk) => emit({ _tag: "output", stream: streamName, chunk })),
          Stream.runCollect,
          Effect.map((chunks) => chunks.join("")),
          Effect.mapError(
            (cause) =>
              new WorkerRuntimeError({
                reason: "execution_failed",
                detail: `Failed reading ${streamName} for provider '${spec.provider}': ${String(cause)}`,
                provider: spec.provider,
                cause,
              }),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectStream(handle.stdout, "stdout"),
          collectStream(handle.stderr, "stderr"),
          handle.exitCode.pipe(
            Effect.map((code) => Number(code)),
            Effect.mapError(
              (cause) =>
                new WorkerRuntimeError({
                  reason: "execution_failed",
                  detail: `Failed waiting for '${spec.command}' exit code: ${String(cause)}`,
                  provider: spec.provider,
                  cause,
                }),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      return {
        exitCode,
        stdout,
        stderr,
      } satisfies CliAcpProcessOutcome;
    }),
  );
});

/** Create the T3 CLI/ACP ProviderAdapterBridge supporting all 6 built-in CLI/ACP providers. */
export function createCliAcpAdapter(options: CliAcpAdapterOptions = {}): ProviderAdapterBridge {
  const executor = options.executor ?? defaultCliAcpProcessExecutor;
  return {
    runnerKind: "cli_acp",
    supportsProvider: isCliAcpProviderKind,
    execute: Effect.fn("CliAcpAdapter.execute")(function* (ctx: AdapterExecutionContext) {
      const spec = yield* buildCliAcpLaunchSpec(ctx, options);
      yield* ctx.emit({
        _tag: "output",
        stream: "telemetry",
        chunk: `launch provider=${spec.provider} transport=${spec.transport} cwd=${spec.cwd} readOnly=${String(spec.readOnly)} hint=${spec.readOnlyHint}`,
      });

      const outcome = yield* executor(spec, ctx.emit);
      const summary =
        outcome.summary ??
        (outcome.exitCode === 0
          ? `${spec.provider} completed in ${spec.cwd}`
          : `${spec.provider} exited with code ${outcome.exitCode}`);

      const result: AdapterExecutionResult = {
        exitCode: outcome.exitCode,
        summary,
        outputText: outcome.stdout,
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        cachedInputTokens: outcome.cachedInputTokens,
        costUsd: outcome.costUsd,
      };
      return result;
    }),
  };
}
