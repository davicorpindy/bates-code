/// <reference types="node" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins and resolves local repo and worktree paths
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  assertUnprotectedGitTarget,
  ensureDirectory,
  GitWorktreeError,
  isProtectedGitTarget,
  type OperatorAuthorization,
  type OperatorGateError,
  parseWorktreeListPorcelain,
  pathExists,
  resolveCanonicalPath,
  runGitEffect,
  runGitRaw,
  WriteScopeViolationError,
} from "./gitCli.ts";

export interface WorktreeInfo {
  readonly path: string;
  readonly headSha: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly isMain: boolean;
  readonly isBatesWorktree: boolean;
}

export interface CreateWorktreeInput {
  readonly repoPath: string;
  readonly cardSlug: string;
  readonly baseBranch?: string;
  readonly branch?: string;
  readonly worktreesDirName?: string;
  readonly reuseExisting?: boolean;
  readonly operatorAuthorization?: OperatorAuthorization;
}

export interface CreateWorktreeResult {
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly created: boolean;
}

export interface RemoveWorktreeInput {
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly force?: boolean;
  readonly deleteBranch?: boolean;
}

export interface RemoveWorktreeResult {
  readonly removedPath: string;
  readonly deletedBranch: string | null;
}

export interface AssertWriteScopeInput {
  readonly writeScope: ReadonlyArray<string>;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly worktreePath?: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly includeWorkingTree?: boolean;
  readonly cardId?: string;
}

export interface WriteScopeComplianceResult {
  readonly compliant: true;
  readonly checkedFiles: ReadonlyArray<string>;
  readonly writeScope: ReadonlyArray<string>;
}

export interface WorktreePoolShape {
  readonly createWorktree: (
    input: CreateWorktreeInput,
  ) => Effect.Effect<CreateWorktreeResult, GitWorktreeError | OperatorGateError>;
  readonly listWorktrees: (
    repoPath: string,
  ) => Effect.Effect<ReadonlyArray<WorktreeInfo>, GitWorktreeError>;
  readonly removeWorktree: (
    input: RemoveWorktreeInput,
  ) => Effect.Effect<RemoveWorktreeResult, GitWorktreeError>;
  readonly assertWriteScopeCompliance: (
    input: AssertWriteScopeInput,
  ) => Effect.Effect<WriteScopeComplianceResult, GitWorktreeError | WriteScopeViolationError>;
}

function normalizeRelativeRepoPath(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function hasPathTraversal(normalizedPath: string): boolean {
  return normalizedPath.split("/").some((segment) => segment === "..");
}

/** Sanitize a card identifier into a safe single-segment directory slug under `.bates/worktrees/`. */
export function sanitizeWorktreeSlug(rawSlug: string): Effect.Effect<string, GitWorktreeError> {
  const cleaned = rawSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");

  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") {
    return Effect.fail(
      new GitWorktreeError({
        operation: "sanitizeWorktreeSlug",
        detail: `Invalid worktree card slug '${rawSlug}'`,
      }),
    );
  }
  return Effect.succeed(cleaned);
}

/** Compile a POSIX path glob (supporting `**`, `*`, `?`, `{a,b}`, `[abc]`) into a RegExp. */
export function compileGlobToRegExp(rawPattern: string): RegExp {
  let pattern = normalizeRelativeRepoPath(rawPattern);
  if (pattern.endsWith("/")) {
    pattern = `${pattern}**`;
  }

  let regex = "^";
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const afterDouble = pattern[i + 2];
        const prev = i > 0 ? pattern[i - 1] : undefined;
        if (afterDouble === "/" && (i === 0 || prev === "/")) {
          regex += "(?:.+/)?";
          i += 3;
          continue;
        }
        if (i > 0 && prev === "/" && afterDouble === undefined) {
          regex += ".+";
          i += 2;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }

    if (ch === "{") {
      const closeIdx = pattern.indexOf("}", i + 1);
      if (closeIdx > i + 1) {
        const options = pattern
          .slice(i + 1, closeIdx)
          .split(",")
          .map((opt) => opt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        regex += `(?:${options.join("|")})`;
        i = closeIdx + 1;
        continue;
      }
    }

    if (ch === "[") {
      const closeIdx = pattern.indexOf("]", i + 1);
      if (closeIdx > i + 1) {
        const body = pattern.slice(i + 1, closeIdx);
        const negated = body.startsWith("!") || body.startsWith("^");
        const content = (negated ? body.slice(1) : body).replace(/\\/g, "\\\\");
        regex += `[${negated ? "^" : ""}${content}]`;
        i = closeIdx + 1;
        continue;
      }
    }

    regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }

  regex += "$";
  return new RegExp(regex);
}

/** Return true iff `filePath` matches at least one positive glob and no negated (`!`) glob. */
export function matchWriteScope(filePath: string, writeScope: ReadonlyArray<string>): boolean {
  const normalized = normalizeRelativeRepoPath(filePath);
  if (normalized.length === 0 || hasPathTraversal(normalized)) {
    return false;
  }

  const positive: Array<RegExp> = [];
  const negative: Array<RegExp> = [];

  for (const rawPattern of writeScope) {
    const trimmed = rawPattern.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("!")) {
      const body = trimmed.slice(1).trim();
      if (body.length > 0 && !hasPathTraversal(normalizeRelativeRepoPath(body))) {
        negative.push(compileGlobToRegExp(body));
      }
    } else if (!hasPathTraversal(normalizeRelativeRepoPath(trimmed))) {
      positive.push(compileGlobToRegExp(trimmed));
    }
  }

  if (positive.length === 0) {
    return false;
  }
  if (!positive.some((re) => re.test(normalized))) {
    return false;
  }
  return !negative.some((re) => re.test(normalized));
}

function parsePorcelainStatusPaths(stdout: string): ReadonlyArray<string> {
  if (stdout.length === 0) return [];
  const tokens = stdout.split("\0");
  const paths: Array<string> = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const primaryPath = token.slice(3);
    if (primaryPath.length > 0) {
      paths.push(primaryPath);
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const origPath = tokens[i + 1];
      if (origPath && origPath.length > 0) {
        paths.push(origPath);
      }
      i += 1;
    }
  }
  return paths;
}

const collectWorktreeChangedFiles = Effect.fn("WorktreePool.collectWorktreeChangedFiles")(
  function* (
    worktreePath: string,
    baseRef: string | undefined,
    headRef: string | undefined,
    includeWorkingTree: boolean,
  ) {
    const canonicalWorktree = yield* Effect.promise(() => resolveCanonicalPath(worktreePath));
    const changed = new Set<string>();

    if (baseRef !== undefined && baseRef.trim().length > 0) {
      const targetHead = headRef?.trim() || "HEAD";
      const tripleDot = yield* Effect.promise(() =>
        runGitRaw(canonicalWorktree, ["diff", "--name-only", `${baseRef.trim()}...${targetHead}`]),
      );
      const diffRes = tripleDot.ok
        ? tripleDot
        : yield* Effect.promise(() =>
            runGitRaw(canonicalWorktree, ["diff", "--name-only", baseRef.trim(), targetHead]),
          );

      if (!diffRes.ok) {
        return yield* new GitWorktreeError({
          operation: "collectChangedFiles",
          worktreePath: canonicalWorktree,
          exitCode: diffRes.exitCode,
          stderr: diffRes.stderr.trim(),
          detail: `Failed to compute git diff between '${baseRef}' and '${targetHead}': ${diffRes.stderr.trim()}`,
        });
      }
      for (const line of diffRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length > 0) changed.add(normalizeRelativeRepoPath(trimmed));
      }
    } else if (headRef !== undefined && headRef.trim().length > 0) {
      const commitFiles = yield* runGitEffect(
        canonicalWorktree,
        ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", headRef.trim()],
        "collectCommitFiles",
        { worktreePath: canonicalWorktree },
      );
      for (const line of commitFiles.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length > 0) changed.add(normalizeRelativeRepoPath(trimmed));
      }
    }

    if (includeWorkingTree) {
      const statusRes = yield* Effect.promise(() =>
        runGitRaw(canonicalWorktree, ["status", "--porcelain=v1", "-z", "-uall"]),
      );
      if (!statusRes.ok) {
        return yield* new GitWorktreeError({
          operation: "collectWorkingTreeStatus",
          worktreePath: canonicalWorktree,
          exitCode: statusRes.exitCode,
          stderr: statusRes.stderr.trim(),
          detail: `Failed to inspect git status in ${canonicalWorktree}: ${statusRes.stderr.trim()}`,
        });
      }
      for (const filePath of parsePorcelainStatusPaths(statusRes.stdout)) {
        changed.add(normalizeRelativeRepoPath(filePath));
      }
    }

    return [...changed].toSorted();
  },
);

/** Fail-closed enforcement verifying changed files match `writeScope` globs. */
export const assertWriteScopeCompliance = Effect.fn("assertWriteScopeCompliance")(function* (
  input: AssertWriteScopeInput,
) {
  let checkedFiles: ReadonlyArray<string>;

  if (input.changedFiles !== undefined) {
    checkedFiles = [
      ...new Set(input.changedFiles.map(normalizeRelativeRepoPath).filter((f) => f.length > 0)),
    ].toSorted();
  } else if (input.worktreePath !== undefined) {
    checkedFiles = yield* collectWorktreeChangedFiles(
      input.worktreePath,
      input.baseRef,
      input.headRef,
      input.includeWorkingTree ?? true,
    );
  } else {
    return yield* new GitWorktreeError({
      operation: "assertWriteScopeCompliance",
      detail: "Either changedFiles or worktreePath must be provided for write_scope verification",
    });
  }

  const violatingFiles = checkedFiles.filter(
    (filePath) => !matchWriteScope(filePath, input.writeScope),
  );

  if (violatingFiles.length > 0) {
    return yield* new WriteScopeViolationError({
      ...(input.cardId ? { cardId: input.cardId } : {}),
      writeScope: [...input.writeScope],
      violatingFiles,
      detail: `Write scope violation${input.cardId ? ` for ${input.cardId}` : ""}: files outside allowed scope [${input.writeScope.join(", ")}]: ${violatingFiles.join(", ")}`,
    });
  }

  return {
    compliant: true,
    checkedFiles,
    writeScope: [...input.writeScope],
  } satisfies WriteScopeComplianceResult;
});

function resolveRepoRoot(repoPath: string): Effect.Effect<string, GitWorktreeError> {
  return Effect.flatMap(
    Effect.promise(() => resolveCanonicalPath(repoPath)),
    (canonical) =>
      runGitEffect(canonical, ["rev-parse", "--show-toplevel"], "resolveRepoRoot", {
        repoPath: canonical,
      }).pipe(Effect.flatMap((topLevel) => Effect.promise(() => resolveCanonicalPath(topLevel)))),
  );
}

const listWorktreesImpl = Effect.fn("WorktreePool.listWorktreesImpl")(function* (repoPath: string) {
  const repoRoot = yield* resolveRepoRoot(repoPath);
  const batesWorktreesRoot = yield* Effect.promise(() =>
    resolveCanonicalPath(NodePath.join(repoRoot, ".bates", "worktrees")),
  );
  const raw = yield* runGitEffect(repoRoot, ["worktree", "list", "--porcelain"], "listWorktrees", {
    repoPath: repoRoot,
  });
  const parsed = parseWorktreeListPorcelain(raw);
  const entries: Array<WorktreeInfo> = [];

  for (let i = 0; i < parsed.length; i += 1) {
    const entry = parsed[i]!;
    const canonicalEntryPath = yield* Effect.promise(() => resolveCanonicalPath(entry.path));
    const isMain = i === 0 || canonicalEntryPath === repoRoot;
    const rel = NodePath.relative(batesWorktreesRoot, canonicalEntryPath);
    const isBatesWorktree = rel.length > 0 && !rel.startsWith("..") && !NodePath.isAbsolute(rel);

    entries.push({
      path: canonicalEntryPath,
      headSha: entry.headSha,
      branch: entry.branch,
      detached: entry.detached,
      bare: entry.bare,
      locked: entry.locked,
      prunable: entry.prunable,
      isMain,
      isBatesWorktree,
    });
  }

  return entries satisfies ReadonlyArray<WorktreeInfo>;
});

function makeWorktreePool(): WorktreePoolShape {
  return {
    createWorktree: Effect.fn("WorktreePool.createWorktree")(function* (input) {
      const repoRoot = yield* resolveRepoRoot(input.repoPath);
      const slug = yield* sanitizeWorktreeSlug(input.cardSlug);
      const branch = input.branch?.trim() || `bates/work/${slug}`;
      const baseBranch = input.baseBranch?.trim() || "HEAD";

      yield* assertUnprotectedGitTarget({
        operation: "worktree",
        target: branch,
        ...(input.operatorAuthorization?.allowProtectedTarget !== undefined
          ? { allowProtectedTarget: input.operatorAuthorization.allowProtectedTarget }
          : {}),
        ...(input.operatorAuthorization?.operatorAuthorizedBy !== undefined
          ? { operatorAuthorizedBy: input.operatorAuthorization.operatorAuthorizedBy }
          : {}),
      });

      const worktreesBaseDir = NodePath.join(
        repoRoot,
        input.worktreesDirName?.trim() || NodePath.join(".bates", "worktrees"),
      );
      yield* Effect.tryPromise({
        try: () => ensureDirectory(worktreesBaseDir),
        catch: (cause) =>
          new GitWorktreeError({
            operation: "createWorktree",
            repoPath: repoRoot,
            detail: `Failed to create worktrees directory ${worktreesBaseDir}: ${String(cause)}`,
          }),
      });

      const canonicalBaseDir = yield* Effect.promise(() => resolveCanonicalPath(worktreesBaseDir));
      const worktreePath = NodePath.join(canonicalBaseDir, slug);
      const existingList = yield* listWorktreesImpl(repoRoot);
      const existingAtPath = existingList.find((wt) => wt.path === worktreePath);

      if (existingAtPath) {
        if (input.reuseExisting && existingAtPath.branch === branch) {
          const headSha =
            existingAtPath.headSha ??
            (yield* runGitEffect(worktreePath, ["rev-parse", "HEAD"], "revParseHead", {
              repoPath: repoRoot,
              worktreePath,
            }));
          return {
            worktreePath,
            branch,
            baseBranch,
            headSha,
            created: false,
          } satisfies CreateWorktreeResult;
        }
        return yield* new GitWorktreeError({
          operation: "createWorktree",
          repoPath: repoRoot,
          worktreePath,
          detail: `Worktree already exists at ${worktreePath} (branch: ${existingAtPath.branch ?? "detached"})`,
        });
      }

      if (yield* Effect.promise(() => pathExists(worktreePath))) {
        return yield* new GitWorktreeError({
          operation: "createWorktree",
          repoPath: repoRoot,
          worktreePath,
          detail: `Worktree target path already exists on disk: ${worktreePath}`,
        });
      }

      const branchRefCheck = yield* Effect.promise(() =>
        runGitRaw(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]),
      );

      if (branchRefCheck.ok) {
        if (!input.reuseExisting) {
          return yield* new GitWorktreeError({
            operation: "createWorktree",
            repoPath: repoRoot,
            worktreePath,
            detail: `Branch '${branch}' already exists; pass reuseExisting: true or choose a distinct branch`,
          });
        }
        yield* runGitEffect(repoRoot, ["worktree", "add", worktreePath, branch], "addWorktree", {
          repoPath: repoRoot,
          worktreePath,
        });
      } else {
        yield* runGitEffect(
          repoRoot,
          ["worktree", "add", "-b", branch, worktreePath, baseBranch],
          "addWorktree",
          {
            repoPath: repoRoot,
            worktreePath,
          },
        );
      }

      const headSha = yield* runGitEffect(worktreePath, ["rev-parse", "HEAD"], "revParseHead", {
        repoPath: repoRoot,
        worktreePath,
      });

      return {
        worktreePath,
        branch,
        baseBranch,
        headSha,
        created: true,
      } satisfies CreateWorktreeResult;
    }),

    listWorktrees: Effect.fn("WorktreePool.listWorktrees")(function* (repoPath) {
      return yield* listWorktreesImpl(repoPath);
    }),

    removeWorktree: Effect.fn("WorktreePool.removeWorktree")(function* (input) {
      const repoRoot = yield* resolveRepoRoot(input.repoPath);
      const targetPath = yield* Effect.promise(() => resolveCanonicalPath(input.worktreePath));

      if (targetPath === repoRoot) {
        return yield* new GitWorktreeError({
          operation: "removeWorktree",
          repoPath: repoRoot,
          worktreePath: targetPath,
          detail: "Refusing to remove the main repository checkout via removeWorktree",
        });
      }

      const existing = (yield* listWorktreesImpl(repoRoot)).find((wt) => wt.path === targetPath);
      if (existing?.isMain) {
        return yield* new GitWorktreeError({
          operation: "removeWorktree",
          repoPath: repoRoot,
          worktreePath: targetPath,
          detail: `Refusing to remove main worktree at ${targetPath}`,
        });
      }

      const args = input.force
        ? ["worktree", "remove", "--force", targetPath]
        : ["worktree", "remove", targetPath];

      if (existing !== undefined || (yield* Effect.promise(() => pathExists(targetPath)))) {
        yield* runGitEffect(repoRoot, args, "removeWorktree", {
          repoPath: repoRoot,
          worktreePath: targetPath,
        });
      }

      yield* runGitEffect(repoRoot, ["worktree", "prune"], "pruneWorktrees", {
        repoPath: repoRoot,
      });

      let deletedBranch: string | null = null;
      if (input.deleteBranch && existing?.branch && !isProtectedGitTarget(existing.branch)) {
        yield* runGitEffect(
          repoRoot,
          ["branch", input.force ? "-D" : "-d", existing.branch],
          "deleteWorktreeBranch",
          { repoPath: repoRoot, worktreePath: targetPath },
        );
        deletedBranch = existing.branch;
      }

      return {
        removedPath: targetPath,
        deletedBranch,
      } satisfies RemoveWorktreeResult;
    }),

    assertWriteScopeCompliance,
  };
}

export class WorktreePool extends Context.Service<WorktreePool, WorktreePoolShape>()(
  "@t3tools/bates-orchestrator/git/worktreePool",
) {
  static readonly layer: Layer.Layer<WorktreePool> = Layer.succeed(
    WorktreePool,
    makeWorktreePool(),
  );
}
