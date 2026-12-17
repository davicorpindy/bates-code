/// <reference types="node" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns real git CLI in isolated temp test repos
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- creates and cleans temp test repos
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins temp repo file paths
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { BatesIntegrationQueueEntry } from "@t3tools/contracts/bates";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  assertUnprotectedGitTarget,
  integrationBranchForPlan,
  matchWriteScope,
  OperatorGateError,
  StagedIntegrationQueue,
  WorktreePool,
  WriteScopeViolationError,
} from "./index.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const GIT_TEST_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Bates Test",
  GIT_AUTHOR_EMAIL: "test@bates.local",
  GIT_COMMITTER_NAME: "Bates Test",
  GIT_COMMITTER_EMAIL: "test@bates.local",
};

async function gitExec(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: GIT_TEST_ENV,
  });
  return stdout.trim();
}

async function initTempRepo(): Promise<{
  readonly repoPath: string;
  readonly mainSha: string;
}> {
  const rawDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-orch-git-"));
  const repoPath = await NodeFSP.realpath(rawDir);
  await gitExec(repoPath, ["init", "-b", "main"]);
  await gitExec(repoPath, ["config", "user.name", "Bates Test"]);
  await gitExec(repoPath, ["config", "user.email", "test@bates.local"]);
  await NodeFSP.writeFile(NodePath.join(repoPath, "README.md"), "# Bates\n", "utf8");
  await NodeFSP.writeFile(NodePath.join(repoPath, "shared.txt"), "base line\n", "utf8");
  await gitExec(repoPath, ["add", "README.md", "shared.txt"]);
  await gitExec(repoPath, ["commit", "-m", "chore: initial commit"]);
  const mainSha = await gitExec(repoPath, ["rev-parse", "HEAD"]);
  return { repoPath, mainSha };
}

async function writeAndCommitFile(
  worktreePath: string,
  relPath: string,
  content: string,
  message: string,
): Promise<string> {
  const fullPath = NodePath.join(worktreePath, relPath);
  await NodeFSP.mkdir(NodePath.dirname(fullPath), { recursive: true });
  await NodeFSP.writeFile(fullPath, content, "utf8");
  await gitExec(worktreePath, ["add", relPath]);
  await gitExec(worktreePath, ["commit", "-m", message]);
  return gitExec(worktreePath, ["rev-parse", "HEAD"]);
}

const TestLayer = Layer.mergeAll(WorktreePool.layer, StagedIntegrationQueue.layer);
const decodeQueueEntry = Schema.decodeUnknownSync(BatesIntegrationQueueEntry, {
  onExcessProperty: "error",
});
const isWriteScopeViolationError = Schema.is(WriteScopeViolationError);
const isOperatorGateError = Schema.is(OperatorGateError);

describe("bates-orchestrator git worktree pool & staged integration queue", () => {
  it.effect(
    "creates isolated .bates/worktrees/<slug>, lists active worktrees, enforces write_scope, and cleans up safely",
    () =>
      Effect.gen(function* () {
        const { repoPath } = yield* Effect.promise(initTempRepo);
        const pool = yield* WorktreePool;

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const created = yield* pool.createWorktree({
              repoPath,
              cardSlug: "ORCH-03",
              baseBranch: "main",
            });

            expect(created.created).toBe(true);
            expect(created.branch).toBe("bates/work/orch-03");
            expect(created.worktreePath).toBe(
              NodePath.join(repoPath, ".bates", "worktrees", "orch-03"),
            );

            const worktrees = yield* pool.listWorktrees(repoPath);
            expect(worktrees.some((wt) => wt.isMain && wt.branch === "main")).toBe(true);
            const workerWt = worktrees.find((wt) => wt.path === created.worktreePath);
            expect(workerWt).toBeDefined();
            expect(workerWt?.isBatesWorktree).toBe(true);
            expect(workerWt?.branch).toBe("bates/work/orch-03");

            // Commit allowed file inside write_scope and leave one untracked allowed file.
            yield* Effect.promise(() =>
              writeAndCommitFile(
                created.worktreePath,
                "packages/bates-orchestrator/src/git/example.ts",
                "export const ok = true;\n",
                "feat: add example",
              ),
            );
            yield* Effect.promise(async () => {
              const draftPath = NodePath.join(
                created.worktreePath,
                "packages/bates-orchestrator/src/git/draft.ts",
              );
              await NodeFSP.writeFile(draftPath, "export const draft = 1;\n", "utf8");
            });

            const compliant = yield* pool.assertWriteScopeCompliance({
              cardId: "ORCH-03",
              worktreePath: created.worktreePath,
              baseRef: "main",
              writeScope: ["packages/bates-orchestrator/src/git/**"],
            });
            expect(compliant.compliant).toBe(true);
            expect(compliant.checkedFiles).toEqual([
              "packages/bates-orchestrator/src/git/draft.ts",
              "packages/bates-orchestrator/src/git/example.ts",
            ]);

            // Write an out-of-scope file and verify fail-closed rejection.
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(created.worktreePath, "package.json"),
                '{"name":"tampered"}\n',
                "utf8",
              ),
            );

            const violation = yield* pool
              .assertWriteScopeCompliance({
                cardId: "ORCH-03",
                worktreePath: created.worktreePath,
                baseRef: "main",
                writeScope: ["packages/bates-orchestrator/src/git/**"],
              })
              .pipe(Effect.flip);

            expect(isWriteScopeViolationError(violation)).toBe(true);
            if (isWriteScopeViolationError(violation)) {
              expect(violation.violatingFiles).toEqual(["package.json"]);
            }

            // Refuse removing the main checkout.
            const mainRemovalErr = yield* pool
              .removeWorktree({ repoPath, worktreePath: repoPath, force: true })
              .pipe(Effect.flip);
            expect(mainRemovalErr._tag).toBe("GitWorktreeError");

            // Cleanly remove worker worktree + branch.
            const removed = yield* pool.removeWorktree({
              repoPath,
              worktreePath: created.worktreePath,
              force: true,
              deleteBranch: true,
            });
            expect(removed.removedPath).toBe(created.worktreePath);
            expect(removed.deletedBranch).toBe("bates/work/orch-03");

            const remaining = yield* pool.listWorktrees(repoPath);
            expect(remaining.some((wt) => wt.path === created.worktreePath)).toBe(false);
          }),
          Effect.promise(() => NodeFSP.rm(repoPath, { recursive: true, force: true })),
        );
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "merges parallel card commits sequentially onto bates/integrate/plan-1 without touching main",
    () =>
      Effect.gen(function* () {
        const { repoPath, mainSha } = yield* Effect.promise(initTempRepo);
        const pool = yield* WorktreePool;
        const queue = yield* StagedIntegrationQueue;

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const targetBranch = yield* integrationBranchForPlan("plan-1");
            expect(targetBranch).toBe("bates/integrate/plan-1");

            const wt1 = yield* pool.createWorktree({
              repoPath,
              cardSlug: "card-a",
              baseBranch: "main",
            });
            const wt2 = yield* pool.createWorktree({
              repoPath,
              cardSlug: "card-b",
              baseBranch: "main",
            });

            const sha1 = yield* Effect.promise(() =>
              writeAndCommitFile(
                wt1.worktreePath,
                "src/a.ts",
                "export const a = 1;\n",
                "feat(card-a): add a",
              ),
            );
            const sha2 = yield* Effect.promise(() =>
              writeAndCommitFile(
                wt2.worktreePath,
                "src/b.ts",
                "export const b = 2;\n",
                "feat(card-b): add b",
              ),
            );

            const entry1 = yield* queue.enqueue({
              runId: "run-plan-1",
              cardId: "card-a",
              sourceBranch: wt1.branch,
              targetBranch,
              commitSha: sha1,
            });
            const entry2 = yield* queue.enqueue({
              runId: "run-plan-1",
              cardId: "card-b",
              sourceBranch: wt2.branch,
              targetBranch,
              commitSha: sha2,
            });

            expect(decodeQueueEntry(entry1).queue_position).toBe(0);
            expect(decodeQueueEntry(entry2).queue_position).toBe(1);

            const verifiedCalls: Array<string> = [];
            const processed = yield* queue.processAll({
              repoPath,
              runId: "run-plan-1",
              baseBranch: "main",
              strategy: "merge",
              verify: (ctx) =>
                Effect.sync(() => {
                  verifiedCalls.push(ctx.entry.card_id);
                  return { passed: true };
                }),
            });

            expect(processed).toHaveLength(2);
            expect(processed[0]?.status).toBe("merged");
            expect(processed[1]?.status).toBe("merged");
            expect(processed[0]?.merged_sha).toBeTruthy();
            expect(processed[1]?.merged_sha).toBeTruthy();
            expect(verifiedCalls).toEqual(["card-a", "card-b"]);

            // Both files exist on bates/integrate/plan-1, and main remains at mainSha.
            const mainHead = yield* Effect.promise(() => gitExec(repoPath, ["rev-parse", "main"]));
            expect(mainHead).toBe(mainSha);

            const integratedFiles = yield* Effect.promise(() =>
              gitExec(repoPath, ["ls-tree", "-r", "--name-only", targetBranch]),
            );
            expect(integratedFiles.split("\n")).toContain("src/a.ts");
            expect(integratedFiles.split("\n")).toContain("src/b.ts");
          }),
          Effect.promise(() => NodeFSP.rm(repoPath, { recursive: true, force: true })),
        );
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "aborts cleanly on merge and cherry-pick conflicts, keeps staging branch clean, and rolls back failed verification",
    () =>
      Effect.gen(function* () {
        const { repoPath } = yield* Effect.promise(initTempRepo);
        const pool = yield* WorktreePool;
        const queue = yield* StagedIntegrationQueue;

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const targetBranch = yield* integrationBranchForPlan("plan-conflict");

            const wt1 = yield* pool.createWorktree({
              repoPath,
              cardSlug: "c1",
              baseBranch: "main",
            });
            const wt2 = yield* pool.createWorktree({
              repoPath,
              cardSlug: "c2",
              baseBranch: "main",
            });
            const wt3 = yield* pool.createWorktree({
              repoPath,
              cardSlug: "c3",
              baseBranch: "main",
            });
            const wt4 = yield* pool.createWorktree({
              repoPath,
              cardSlug: "c4",
              baseBranch: "main",
            });

            const sha1 = yield* Effect.promise(() =>
              writeAndCommitFile(wt1.worktreePath, "shared.txt", "c1 line\n", "feat: c1 shared"),
            );
            const sha2 = yield* Effect.promise(() =>
              writeAndCommitFile(wt2.worktreePath, "shared.txt", "c2 line\n", "feat: c2 conflict"),
            );
            const sha3 = yield* Effect.promise(() =>
              writeAndCommitFile(wt3.worktreePath, "independent.txt", "ok\n", "feat: c3 ok"),
            );
            const sha4 = yield* Effect.promise(() =>
              writeAndCommitFile(wt4.worktreePath, "bad.txt", "bad\n", "feat: c4 fails verify"),
            );

            yield* queue.enqueue({
              runId: "run-c",
              cardId: "c1",
              sourceBranch: wt1.branch,
              targetBranch,
              commitSha: sha1,
            });
            yield* queue.enqueue({
              runId: "run-c",
              cardId: "c2",
              sourceBranch: wt2.branch,
              targetBranch,
              commitSha: sha2,
            });
            yield* queue.enqueue({
              runId: "run-c",
              cardId: "c3",
              sourceBranch: wt3.branch,
              targetBranch,
              commitSha: sha3,
            });

            const first = yield* queue.processNext({
              repoPath,
              runId: "run-c",
              baseBranch: "main",
              strategy: "merge",
            });
            expect(first?.status).toBe("merged");

            const shaAfterFirst = yield* Effect.promise(() =>
              gitExec(repoPath, ["rev-parse", targetBranch]),
            );

            // c2 conflicts with c1 on shared.txt and must abort cleanly without moving targetBranch.
            const second = yield* queue.processNext({
              repoPath,
              runId: "run-c",
              baseBranch: "main",
              strategy: "merge",
            });
            expect(second?.status).toBe("conflict");
            expect(second?.conflict_files).toEqual(["shared.txt"]);
            expect(second?.merged_sha).toBeNull();

            const shaAfterConflict = yield* Effect.promise(() =>
              gitExec(repoPath, ["rev-parse", targetBranch]),
            );
            expect(shaAfterConflict).toBe(shaAfterFirst);

            const stagingPath = NodePath.join(repoPath, ".bates", "integration", "plan-conflict");
            const stagingStatusAfterAbort = yield* Effect.promise(() =>
              gitExec(stagingPath, ["status", "--porcelain"]),
            );
            expect(stagingStatusAfterAbort).toBe("");

            // Also verify cherry-pick conflict abort works cleanly.
            yield* queue.enqueue({
              runId: "run-c",
              cardId: "c2-cp",
              sourceBranch: wt2.branch,
              targetBranch,
              commitSha: sha2,
            });

            // Process c3 first (merged), then c2-cp (cherry-pick conflict).
            const third = yield* queue.processNext({
              repoPath,
              runId: "run-c",
              baseBranch: "main",
              strategy: "cherry-pick",
            });
            expect(third?.status).toBe("merged");

            const shaBeforeCherryConflict = yield* Effect.promise(() =>
              gitExec(repoPath, ["rev-parse", targetBranch]),
            );
            const fourth = yield* queue.processNext({
              repoPath,
              runId: "run-c",
              baseBranch: "main",
              strategy: "cherry-pick",
            });
            expect(fourth?.status).toBe("conflict");
            expect(fourth?.conflict_files).toEqual(["shared.txt"]);
            expect(
              yield* Effect.promise(() => gitExec(repoPath, ["rev-parse", targetBranch])),
            ).toBe(shaBeforeCherryConflict);
            expect(
              yield* Effect.promise(() => gitExec(stagingPath, ["status", "--porcelain"])),
            ).toBe("");

            // Verification hook failure rolls back targetBranch and marks entry failed.
            yield* queue.enqueue({
              runId: "run-c",
              cardId: "c4",
              sourceBranch: wt4.branch,
              targetBranch,
              commitSha: sha4,
            });
            const failedVerify = yield* queue.processNext({
              repoPath,
              runId: "run-c",
              baseBranch: "main",
              strategy: "merge",
              verify: () => Effect.succeed({ passed: false, error: "typecheck failed" }),
            });
            expect(failedVerify?.status).toBe("failed");
            expect(failedVerify?.error_message).toContain("typecheck failed");
            expect(failedVerify?.merged_sha).toBeNull();
            expect(
              yield* Effect.promise(() => gitExec(repoPath, ["rev-parse", targetBranch])),
            ).toBe(shaBeforeCherryConflict);
          }),
          Effect.promise(() => NodeFSP.rm(repoPath, { recursive: true, force: true })),
        );
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "enforces hard OperatorGateError on main/master/tag/push without explicit operator authorization",
    () =>
      Effect.gen(function* () {
        const { repoPath, mainSha } = yield* Effect.promise(initTempRepo);
        const pool = yield* WorktreePool;
        const queue = yield* StagedIntegrationQueue;

        yield* Effect.ensuring(
          Effect.gen(function* () {
            for (const protectedTarget of [
              "main",
              "master",
              "refs/heads/main",
              "refs/heads/master",
              "refs/tags/v1.0.0",
              "HEAD",
            ]) {
              const enqueueErr = yield* queue
                .enqueue({
                  runId: "run-gate",
                  cardId: "card-gate",
                  sourceBranch: "bates/work/card-gate",
                  targetBranch: protectedTarget,
                  commitSha: mainSha,
                })
                .pipe(Effect.flip);
              expect(isOperatorGateError(enqueueErr)).toBe(true);
            }

            const worktreeGateErr = yield* pool
              .createWorktree({
                repoPath,
                cardSlug: "protected",
                branch: "main",
              })
              .pipe(Effect.flip);
            expect(isOperatorGateError(worktreeGateErr)).toBe(true);

            const pushGateErr = yield* queue
              .guardProtectedOperation({
                operation: "push",
                target: "bates/integrate/plan-1",
              })
              .pipe(Effect.flip);
            expect(isOperatorGateError(pushGateErr)).toBe(true);

            const tagGateErr = yield* queue
              .guardProtectedOperation({
                operation: "tag",
                target: "v0.1.0",
                allowProtectedTarget: true,
                // Missing operatorAuthorizedBy must still fail closed.
                operatorAuthorizedBy: "   ",
              })
              .pipe(Effect.flip);
            expect(isOperatorGateError(tagGateErr)).toBe(true);

            // Explicit operator authorization succeeds when explicitly supplied.
            yield* assertUnprotectedGitTarget({
              operation: "push",
              target: "bates/integrate/plan-1",
              allowProtectedTarget: true,
              operatorAuthorizedBy: "walter",
            });

            // Sanity-check write_scope glob matching semantics (positive + negation + traversal).
            expect(
              matchWriteScope("packages/bates-orchestrator/src/git/worktreePool.ts", [
                "packages/bates-orchestrator/src/git/**",
              ]),
            ).toBe(true);
            expect(
              matchWriteScope("packages/bates-orchestrator/src/git/secret.ts", [
                "packages/bates-orchestrator/src/git/**",
                "!**/secret.ts",
              ]),
            ).toBe(false);
            expect(
              matchWriteScope("../outside.ts", ["packages/bates-orchestrator/src/git/**"]),
            ).toBe(false);
          }),
          Effect.promise(() => NodeFSP.rm(repoPath, { recursive: true, force: true })),
        );
      }).pipe(Effect.provide(TestLayer)),
  );
});
