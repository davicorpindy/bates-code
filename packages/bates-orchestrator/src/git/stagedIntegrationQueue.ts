/// <reference types="node" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- generates unique entry IDs without extra dependencies
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins staging worktree paths
import * as NodePath from "node:path";

import type {
  BatesIntegrationQueueEntry,
  BatesIntegrationQueueStatus,
} from "@t3tools/contracts/bates";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import {
  assertUnprotectedGitTarget,
  ensureDirectory,
  GitWorktreeError,
  IntegrationQueueError,
  nowIsoString,
  type OperatorAuthorization,
  type OperatorGateError,
  parseWorktreeListPorcelain,
  type ProtectedOperationInput,
  resolveCanonicalPath,
  runGitEffect,
  runGitRaw,
} from "./gitCli.ts";
import { sanitizeWorktreeSlug } from "./worktreePool.ts";

const GIT_SHA_PATTERN = /^[0-9a-fA-F]{4,64}$/;

export type IntegrationStrategy = "merge" | "cherry-pick";

export interface EnqueueIntegrationInput {
  readonly id?: string;
  readonly runId: string;
  readonly cardId: string;
  readonly attemptId?: string | null;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly commitSha: string;
  readonly operatorAuthorization?: OperatorAuthorization;
}

export interface IntegrationVerificationContext {
  readonly entry: BatesIntegrationQueueEntry;
  readonly stagingWorktreePath: string;
  readonly targetBranch: string;
  readonly candidateSha: string;
}

export interface IntegrationVerificationResult {
  readonly passed: boolean;
  readonly error?: string;
}

export type IntegrationVerificationHook = (
  ctx: IntegrationVerificationContext,
) => Effect.Effect<IntegrationVerificationResult, Error | IntegrationQueueError | GitWorktreeError>;

export interface ProcessIntegrationOptions {
  readonly repoPath: string;
  readonly runId?: string;
  readonly targetBranch?: string;
  readonly baseBranch?: string;
  readonly strategy?: IntegrationStrategy;
  readonly verify?: IntegrationVerificationHook;
  readonly stagingWorktreesDir?: string;
  readonly cleanupStagingWorktree?: boolean;
  readonly operatorAuthorization?: OperatorAuthorization;
}

export interface ProcessAllIntegrationOptions extends ProcessIntegrationOptions {
  readonly stopOnFailure?: boolean;
}

export interface StagedIntegrationQueueOptions {
  readonly initialEntries?: ReadonlyArray<BatesIntegrationQueueEntry>;
  readonly onEntryUpdated?: (entry: BatesIntegrationQueueEntry) => Effect.Effect<void>;
}

export interface StagedIntegrationQueueShape {
  readonly enqueue: (
    input: EnqueueIntegrationInput,
  ) => Effect.Effect<BatesIntegrationQueueEntry, OperatorGateError | IntegrationQueueError>;
  readonly listEntries: (filter?: {
    readonly runId?: string;
    readonly targetBranch?: string;
    readonly status?: BatesIntegrationQueueStatus;
  }) => Effect.Effect<ReadonlyArray<BatesIntegrationQueueEntry>>;
  readonly getEntry: (entryId: string) => Effect.Effect<BatesIntegrationQueueEntry | null>;
  readonly processNext: (
    options: ProcessIntegrationOptions,
  ) => Effect.Effect<
    BatesIntegrationQueueEntry | null,
    OperatorGateError | IntegrationQueueError | GitWorktreeError
  >;
  readonly processAll: (
    options: ProcessAllIntegrationOptions,
  ) => Effect.Effect<
    ReadonlyArray<BatesIntegrationQueueEntry>,
    OperatorGateError | IntegrationQueueError | GitWorktreeError
  >;
  readonly guardProtectedOperation: (
    input: ProtectedOperationInput,
  ) => Effect.Effect<void, OperatorGateError>;
}

/** Build the canonical staged integration branch name `bates/integrate/<plan>` after validating the slug. */
export const integrationBranchForPlan = Effect.fn(
  "StagedIntegrationQueue.integrationBranchForPlan",
)(function* (planSlug: string) {
  const slug = yield* sanitizeWorktreeSlug(planSlug);
  const branch = `bates/integrate/${slug}`;
  yield* assertUnprotectedGitTarget({ operation: "integrate", target: branch });
  return branch;
});

function validateNonEmpty(
  value: string,
  field: string,
  targetBranch: string,
  sourceBranch: string,
): Effect.Effect<string, IntegrationQueueError> {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new IntegrationQueueError({
        reason: "validation_error",
        targetBranch,
        sourceBranch,
        detail: `${field} must be a non-empty string`,
      }),
    );
  }
  return Effect.succeed(trimmed);
}

async function resolveGitIdentityArgs(cwd: string): Promise<ReadonlyArray<string>> {
  const [nameRes, emailRes] = await Promise.all([
    runGitRaw(cwd, ["config", "--get", "user.name"]),
    runGitRaw(cwd, ["config", "--get", "user.email"]),
  ]);
  const args: Array<string> = [];
  if (!nameRes.ok || nameRes.stdout.trim().length === 0) {
    args.push("-c", "user.name=Bates Integrator");
  }
  if (!emailRes.ok || emailRes.stdout.trim().length === 0) {
    args.push("-c", "user.email=bates-integrator@local");
  }
  return args;
}

const ensureStagingWorktree = Effect.fn("StagedIntegrationQueue.ensureStagingWorktree")(function* (
  repoRoot: string,
  targetBranch: string,
  baseBranch: string,
  stagingWorktreesDir: string | undefined,
) {
  const rawList = yield* runGitEffect(
    repoRoot,
    ["worktree", "list", "--porcelain"],
    "listStagingWorktrees",
    { repoPath: repoRoot },
  );
  const worktrees = parseWorktreeListPorcelain(rawList);
  const existing = worktrees.find((wt) => wt.branch === targetBranch);
  if (existing) {
    return {
      stagingPath: yield* Effect.promise(() => resolveCanonicalPath(existing.path)),
      createdStagingWorktree: false,
    };
  }

  const baseDir = NodePath.join(
    repoRoot,
    stagingWorktreesDir?.trim() || NodePath.join(".bates", "integration"),
  );
  yield* Effect.tryPromise({
    try: () => ensureDirectory(baseDir),
    catch: (cause) =>
      new GitWorktreeError({
        operation: "ensureStagingWorktree",
        repoPath: repoRoot,
        detail: `Failed to create staging worktrees directory ${baseDir}: ${String(cause)}`,
      }),
  });

  const canonicalBaseDir = yield* Effect.promise(() => resolveCanonicalPath(baseDir));
  const branchSlug = yield* sanitizeWorktreeSlug(targetBranch.replace(/^bates\/integrate\//, ""));
  const stagingPath = NodePath.join(canonicalBaseDir, branchSlug);

  const branchExists = yield* Effect.promise(() =>
    runGitRaw(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`]),
  );

  if (branchExists.ok) {
    yield* runGitEffect(
      repoRoot,
      ["worktree", "add", stagingPath, targetBranch],
      "attachStagingWorktree",
      { repoPath: repoRoot, worktreePath: stagingPath },
    );
  } else {
    yield* runGitEffect(
      repoRoot,
      ["worktree", "add", "-b", targetBranch, stagingPath, baseBranch],
      "createStagingWorktree",
      { repoPath: repoRoot, worktreePath: stagingPath },
    );
  }

  return {
    stagingPath,
    createdStagingWorktree: true,
  };
});

const abortAndResetStagingWorktree = Effect.fn(
  "StagedIntegrationQueue.abortAndResetStagingWorktree",
)(function* (stagingPath: string, strategy: IntegrationStrategy, preMergeSha: string) {
  const unmergedRes = yield* Effect.promise(() =>
    runGitRaw(stagingPath, ["diff", "--name-only", "--diff-filter=U"]),
  );
  const conflictFiles = unmergedRes.ok
    ? unmergedRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : [];

  const abortArgs = strategy === "cherry-pick" ? ["cherry-pick", "--abort"] : ["merge", "--abort"];
  yield* Effect.promise(() => runGitRaw(stagingPath, abortArgs));

  const statusAfterAbort = yield* Effect.promise(() =>
    runGitRaw(stagingPath, ["status", "--porcelain"]),
  );
  const headAfterAbort = yield* Effect.promise(() => runGitRaw(stagingPath, ["rev-parse", "HEAD"]));
  if (
    !statusAfterAbort.ok ||
    statusAfterAbort.stdout.trim().length > 0 ||
    !headAfterAbort.ok ||
    headAfterAbort.stdout.trim() !== preMergeSha
  ) {
    yield* runGitEffect(stagingPath, ["reset", "--hard", preMergeSha], "resetStagingWorktree", {
      worktreePath: stagingPath,
    });
    yield* runGitEffect(stagingPath, ["clean", "-fd"], "cleanStagingWorktree", {
      worktreePath: stagingPath,
    });
  }

  return conflictFiles;
});

export const makeStagedIntegrationQueue = Effect.fn("StagedIntegrationQueue.make")(function* (
  options?: StagedIntegrationQueueOptions,
) {
  const entriesRef = yield* Ref.make<ReadonlyArray<BatesIntegrationQueueEntry>>(
    options?.initialEntries ? [...options.initialEntries] : [],
  );
  const integrationLock = yield* Semaphore.make(1);

  const saveEntry = Effect.fn("StagedIntegrationQueue.saveEntry")(function* (
    updated: BatesIntegrationQueueEntry,
  ) {
    yield* Ref.update(entriesRef, (entries) =>
      entries.map((entry) => (entry.id === updated.id ? updated : entry)),
    );
    if (options?.onEntryUpdated) {
      yield* options.onEntryUpdated(updated);
    }
    return updated;
  });

  const processNext: StagedIntegrationQueueShape["processNext"] = Effect.fn(
    "StagedIntegrationQueue.processNext",
  )(function* (procOptions) {
    return yield* integrationLock.withPermits(1)(
      Effect.gen(function* () {
        const entries = yield* Ref.get(entriesRef);
        const next = entries
          .filter((entry) => {
            if (entry.status !== "queued") return false;
            if (procOptions.runId !== undefined && entry.run_id !== procOptions.runId) {
              return false;
            }
            if (
              procOptions.targetBranch !== undefined &&
              entry.target_branch !== procOptions.targetBranch
            ) {
              return false;
            }
            return true;
          })
          .toSorted((a, b) => a.queue_position - b.queue_position)[0];

        if (!next) {
          return null;
        }

        yield* assertUnprotectedGitTarget({
          operation: "integrate",
          target: next.target_branch,
          ...(procOptions.operatorAuthorization?.allowProtectedTarget !== undefined
            ? {
                allowProtectedTarget: procOptions.operatorAuthorization.allowProtectedTarget,
              }
            : {}),
          ...(procOptions.operatorAuthorization?.operatorAuthorizedBy !== undefined
            ? {
                operatorAuthorizedBy: procOptions.operatorAuthorization.operatorAuthorizedBy,
              }
            : {}),
        });

        const strategy: IntegrationStrategy = procOptions.strategy ?? "merge";
        const repoRoot = yield* Effect.promise(() =>
          resolveCanonicalPath(procOptions.repoPath),
        ).pipe(
          Effect.flatMap((canonical) =>
            runGitEffect(canonical, ["rev-parse", "--show-toplevel"], "resolveRepoRoot", {
              repoPath: canonical,
            }),
          ),
          Effect.flatMap((topLevel) => Effect.promise(() => resolveCanonicalPath(topLevel))),
        );

        const { stagingPath, createdStagingWorktree } = yield* ensureStagingWorktree(
          repoRoot,
          next.target_branch,
          procOptions.baseBranch?.trim() || "HEAD",
          procOptions.stagingWorktreesDir,
        );

        const cleanupStagingIfRequested = Effect.gen(function* () {
          if (procOptions.cleanupStagingWorktree && createdStagingWorktree) {
            yield* Effect.promise(() =>
              runGitRaw(repoRoot, ["worktree", "remove", "--force", stagingPath]),
            );
            yield* Effect.promise(() => runGitRaw(repoRoot, ["worktree", "prune"]));
          }
        });

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const preStatus = yield* runGitEffect(
              stagingPath,
              ["status", "--porcelain"],
              "checkStagingClean",
              { repoPath: repoRoot, worktreePath: stagingPath },
            );
            if (preStatus.length > 0) {
              return yield* new IntegrationQueueError({
                entryId: next.id,
                reason: "git_error",
                targetBranch: next.target_branch,
                sourceBranch: next.source_branch,
                detail: `Staging worktree ${stagingPath} is dirty before integration`,
              });
            }

            const preMergeSha = yield* runGitEffect(
              stagingPath,
              ["rev-parse", "HEAD"],
              "readPreMergeSha",
              { repoPath: repoRoot, worktreePath: stagingPath },
            );

            let current = yield* saveEntry({
              ...next,
              status: "rebasing",
              updated_at: nowIsoString(),
            });

            const identityArgs = yield* Effect.promise(() => resolveGitIdentityArgs(stagingPath));
            const gitArgs =
              strategy === "cherry-pick"
                ? [...identityArgs, "cherry-pick", next.commit_sha]
                : [
                    ...identityArgs,
                    "merge",
                    "--no-ff",
                    "--no-edit",
                    "-m",
                    `bates: integrate ${next.card_id} (${next.commit_sha.slice(0, 8)})`,
                    next.commit_sha,
                  ];

            const mergeRes = yield* Effect.promise(() => runGitRaw(stagingPath, gitArgs));
            if (!mergeRes.ok) {
              const conflictFiles = yield* abortAndResetStagingWorktree(
                stagingPath,
                strategy,
                preMergeSha,
              );
              const combinedOutput = `${mergeRes.stdout}\n${mergeRes.stderr}`;
              const isConflict =
                conflictFiles.length > 0 ||
                /\bCONFLICT\b/i.test(combinedOutput) ||
                /could not apply/i.test(combinedOutput);

              return yield* saveEntry({
                ...current,
                status: isConflict ? "conflict" : "failed",
                conflict_files: [...conflictFiles],
                merged_sha: null,
                merged_at: null,
                error_message:
                  mergeRes.stderr.trim() ||
                  mergeRes.stdout.trim() ||
                  `git ${strategy} failed with exit ${mergeRes.exitCode}`,
                updated_at: nowIsoString(),
              });
            }

            const candidateSha = yield* runGitEffect(
              stagingPath,
              ["rev-parse", "HEAD"],
              "readMergedSha",
              { repoPath: repoRoot, worktreePath: stagingPath },
            );

            if (procOptions.verify) {
              current = yield* saveEntry({
                ...current,
                status: "verifying",
                updated_at: nowIsoString(),
              });

              const verifyExit = yield* Effect.exit(
                procOptions.verify({
                  entry: current,
                  stagingWorktreePath: stagingPath,
                  targetBranch: next.target_branch,
                  candidateSha,
                }),
              );

              let verifyError: string | null = null;
              if (Exit.isFailure(verifyExit)) {
                verifyError = String(Cause.squash(verifyExit.cause));
              } else if (!verifyExit.value.passed) {
                verifyError =
                  verifyExit.value.error?.trim() ||
                  `Verification hook rejected integration of ${next.card_id}`;
              }

              if (verifyError !== null) {
                yield* runGitEffect(
                  stagingPath,
                  ["reset", "--hard", preMergeSha],
                  "rollbackFailedVerification",
                  { repoPath: repoRoot, worktreePath: stagingPath },
                );
                yield* runGitEffect(stagingPath, ["clean", "-fd"], "cleanFailedVerification", {
                  repoPath: repoRoot,
                  worktreePath: stagingPath,
                });
                return yield* saveEntry({
                  ...current,
                  status: "failed",
                  conflict_files: [],
                  merged_sha: null,
                  merged_at: null,
                  error_message: verifyError,
                  updated_at: nowIsoString(),
                });
              }
            }

            const mergedAt = nowIsoString();
            return yield* saveEntry({
              ...current,
              status: "merged",
              merged_sha: candidateSha,
              conflict_files: [],
              error_message: null,
              updated_at: mergedAt,
              merged_at: mergedAt,
            });
          }),
          cleanupStagingIfRequested,
        );
      }),
    );
  });

  const shape: StagedIntegrationQueueShape = {
    enqueue: Effect.fn("StagedIntegrationQueue.enqueue")(function* (input) {
      const targetBranch = yield* validateNonEmpty(
        input.targetBranch,
        "targetBranch",
        input.targetBranch,
        input.sourceBranch,
      );
      const sourceBranch = yield* validateNonEmpty(
        input.sourceBranch,
        "sourceBranch",
        targetBranch,
        input.sourceBranch,
      );
      const runId = yield* validateNonEmpty(input.runId, "runId", targetBranch, sourceBranch);
      const cardId = yield* validateNonEmpty(input.cardId, "cardId", targetBranch, sourceBranch);
      const commitSha = yield* validateNonEmpty(
        input.commitSha,
        "commitSha",
        targetBranch,
        sourceBranch,
      );

      yield* assertUnprotectedGitTarget({
        operation: "integrate",
        target: targetBranch,
        ...(input.operatorAuthorization?.allowProtectedTarget !== undefined
          ? { allowProtectedTarget: input.operatorAuthorization.allowProtectedTarget }
          : {}),
        ...(input.operatorAuthorization?.operatorAuthorizedBy !== undefined
          ? { operatorAuthorizedBy: input.operatorAuthorization.operatorAuthorizedBy }
          : {}),
      });

      if (!GIT_SHA_PATTERN.test(commitSha)) {
        return yield* new IntegrationQueueError({
          reason: "validation_error",
          targetBranch,
          sourceBranch,
          detail: `Malformed commit SHA '${commitSha}'`,
        });
      }

      const now = nowIsoString();
      const entry = yield* Ref.modify(entriesRef, (entries) => {
        const runEntries = entries.filter((e) => e.run_id === runId);
        const nextPosition =
          runEntries.length === 0 ? 0 : Math.max(...runEntries.map((e) => e.queue_position)) + 1;
        const created: BatesIntegrationQueueEntry = {
          id: input.id?.trim() || `intq_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
          run_id: runId,
          card_id: cardId,
          attempt_id: input.attemptId ?? null,
          source_branch: sourceBranch,
          target_branch: targetBranch,
          commit_sha: commitSha,
          queue_position: nextPosition,
          status: "queued",
          merged_sha: null,
          conflict_files: [],
          error_message: null,
          enqueued_at: now,
          updated_at: now,
          merged_at: null,
        };
        return [created, [...entries, created]] as const;
      });

      if (options?.onEntryUpdated) {
        yield* options.onEntryUpdated(entry);
      }
      return entry;
    }),

    listEntries: Effect.fn("StagedIntegrationQueue.listEntries")(function* (filter) {
      const entries = yield* Ref.get(entriesRef);
      return entries
        .filter((entry) => {
          if (filter?.runId !== undefined && entry.run_id !== filter.runId) return false;
          if (filter?.targetBranch !== undefined && entry.target_branch !== filter.targetBranch) {
            return false;
          }
          if (filter?.status !== undefined && entry.status !== filter.status) return false;
          return true;
        })
        .toSorted((a, b) => a.queue_position - b.queue_position);
    }),

    getEntry: Effect.fn("StagedIntegrationQueue.getEntry")(function* (entryId) {
      const entries = yield* Ref.get(entriesRef);
      return entries.find((entry) => entry.id === entryId) ?? null;
    }),

    processNext,

    processAll: Effect.fn("StagedIntegrationQueue.processAll")(function* (procOptions) {
      const processed: Array<BatesIntegrationQueueEntry> = [];
      while (true) {
        const entry = yield* processNext(procOptions);
        if (entry === null) {
          break;
        }
        processed.push(entry);
        if (
          procOptions.stopOnFailure &&
          (entry.status === "conflict" || entry.status === "failed")
        ) {
          break;
        }
      }
      return processed;
    }),

    guardProtectedOperation: Effect.fn("StagedIntegrationQueue.guardProtectedOperation")(
      function* (input) {
        return yield* assertUnprotectedGitTarget(input);
      },
    ),
  };

  return shape;
});

export class StagedIntegrationQueue extends Context.Service<
  StagedIntegrationQueue,
  StagedIntegrationQueueShape
>()("@t3tools/bates-orchestrator/git/stagedIntegrationQueue") {
  static readonly make = (
    options?: StagedIntegrationQueueOptions,
  ): Layer.Layer<StagedIntegrationQueue> =>
    Layer.effect(StagedIntegrationQueue, makeStagedIntegrationQueue(options));

  static readonly layer: Layer.Layer<StagedIntegrationQueue> = StagedIntegrationQueue.make();
}
