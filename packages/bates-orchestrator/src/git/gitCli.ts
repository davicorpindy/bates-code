/// <reference types="node" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- invokes git CLI directly in isolated repo/worktree paths
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- inspects realpath/worktree directories on disk
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins and resolves local git/worktree paths
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const PROTECTED_BRANCH_REFS = new Set([
  "main",
  "master",
  "refs/heads/main",
  "refs/heads/master",
  "origin/main",
  "origin/master",
  "refs/remotes/origin/main",
  "refs/remotes/origin/master",
]);

export class GitWorktreeError extends Schema.TaggedError<GitWorktreeError>()("GitWorktreeError", {
  operation: Schema.String,
  detail: Schema.String,
  repoPath: Schema.optional(Schema.String),
  worktreePath: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Int),
  stderr: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.detail;
  }
}

export class WriteScopeViolationError extends Schema.TaggedError<WriteScopeViolationError>()(
  "WriteScopeViolationError",
  {
    cardId: Schema.optional(Schema.String),
    writeScope: Schema.Array(Schema.String),
    violatingFiles: Schema.Array(Schema.String),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class OperatorGateError extends Schema.TaggedError<OperatorGateError>()(
  "OperatorGateError",
  {
    operation: Schema.String,
    target: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class IntegrationQueueError extends Schema.TaggedError<IntegrationQueueError>()(
  "IntegrationQueueError",
  {
    entryId: Schema.optional(Schema.String),
    reason: Schema.Literals(["conflict", "verification_failed", "git_error", "validation_error"]),
    targetBranch: Schema.String,
    sourceBranch: Schema.String,
    conflictFiles: Schema.optional(Schema.Array(Schema.String)),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface OperatorAuthorization {
  readonly allowProtectedTarget?: boolean;
  readonly operatorAuthorizedBy?: string;
}

export interface ProtectedOperationInput {
  readonly operation: "integrate" | "worktree" | "push" | "tag";
  readonly target: string;
  readonly allowProtectedTarget?: boolean;
  readonly operatorAuthorizedBy?: string;
}

export interface GitCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function nowIsoString(): string {
  return DateTime.formatIso(DateTime.nowUnsafe());
}

export function isProtectedGitTarget(rawTarget: string): boolean {
  const normalized = rawTarget.trim().replace(/^\/+/, "");
  if (normalized.length === 0) return true;
  if (PROTECTED_BRANCH_REFS.has(normalized)) return true;
  if (normalized.startsWith("refs/tags/") || normalized.startsWith("tag:")) return true;
  return normalized === "HEAD";
}

export function hasExplicitOperatorAuthorization(auth?: OperatorAuthorization): boolean {
  return (
    auth?.allowProtectedTarget === true &&
    typeof auth.operatorAuthorizedBy === "string" &&
    auth.operatorAuthorizedBy.trim().length > 0
  );
}

/**
 * Hard operator gate: rejects targeting `main`/`master`, tags, or pushing without
 * explicit operator authorization (`allowProtectedTarget: true` + `operatorAuthorizedBy`).
 */
export function assertUnprotectedGitTarget(
  input: ProtectedOperationInput,
): Effect.Effect<void, OperatorGateError> {
  const target = input.target.trim();
  const requiresAuth =
    input.operation === "push" || input.operation === "tag" || isProtectedGitTarget(target);

  if (!requiresAuth) {
    return Effect.void;
  }

  if (
    hasExplicitOperatorAuthorization({
      ...(input.allowProtectedTarget !== undefined
        ? { allowProtectedTarget: input.allowProtectedTarget }
        : {}),
      ...(input.operatorAuthorizedBy !== undefined
        ? { operatorAuthorizedBy: input.operatorAuthorizedBy }
        : {}),
    })
  ) {
    return Effect.void;
  }

  return Effect.fail(
    new OperatorGateError({
      operation: input.operation,
      target,
      detail: `Operator gate rejected ${input.operation} on protected target '${target}'. Set allowProtectedTarget: true with non-empty operatorAuthorizedBy after explicit operator approval.`,
    }),
  );
}

export async function runGitRaw(
  cwd: string,
  args: ReadonlyArray<string>,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return {
      ok: true,
      exitCode: 0,
      stdout,
      stderr,
    };
  } catch (err) {
    const e = err as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    const exitCode = typeof e.code === "number" && Number.isInteger(e.code) ? e.code : 1;
    const stderr =
      typeof e.stderr === "string" && e.stderr.length > 0
        ? e.stderr
        : typeof e.message === "string"
          ? e.message
          : "git command failed";
    return {
      ok: false,
      exitCode,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr,
    };
  }
}

export function runGitEffect(
  cwd: string,
  args: ReadonlyArray<string>,
  operation: string,
  context?: { readonly repoPath?: string; readonly worktreePath?: string },
): Effect.Effect<string, GitWorktreeError> {
  return Effect.flatMap(
    Effect.promise(() => runGitRaw(cwd, args)),
    (res) =>
      res.ok
        ? Effect.succeed(res.stdout.trim())
        : Effect.fail(
            new GitWorktreeError({
              operation,
              detail: `git ${args[0] ?? "command"} failed in ${cwd}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
              ...(context?.repoPath ? { repoPath: context.repoPath } : {}),
              ...(context?.worktreePath ? { worktreePath: context.worktreePath } : {}),
              exitCode: res.exitCode,
              stderr: res.stderr.trim(),
            }),
          ),
  );
}

export async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const resolved = NodePath.resolve(targetPath);
  try {
    return await NodeFSP.realpath(resolved);
  } catch {
    return resolved;
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDirectory(dirPath: string): Promise<void> {
  await NodeFSP.mkdir(dirPath, { recursive: true });
}

export interface ParsedWorktreeEntry {
  readonly path: string;
  readonly headSha: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

export function parseWorktreeListPorcelain(output: string): ReadonlyArray<ParsedWorktreeEntry> {
  const blocks = output
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  const entries: Array<ParsedWorktreeEntry> = [];
  for (const block of blocks) {
    let path: string | null = null;
    let headSha: string | null = null;
    let branch: string | null = null;
    let detached = false;
    let bare = false;
    let locked = false;
    let prunable = false;

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        path = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        headSha = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") {
        detached = true;
      } else if (line === "bare") {
        bare = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = true;
      }
    }

    if (path !== null) {
      entries.push({ path, headSha, branch, detached, bare, locked, prunable });
    }
  }
  return entries;
}
