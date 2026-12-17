// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns git CLI in isolated temp test repositories
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- creates temp repo fixtures and verifies artifact files
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins temp repo paths
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { BatesPlanDraft, BatesPlannedCardDraft } from "../batesPlanner.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

export async function runGit(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Bates E2E Test",
      GIT_AUTHOR_EMAIL: "bates-e2e@local",
      GIT_COMMITTER_NAME: "Bates E2E Test",
      GIT_COMMITTER_EMAIL: "bates-e2e@local",
    },
  });
  return stdout.trim();
}

export async function initTempE2ERepo(
  baseDir: string,
): Promise<{ readonly repoRoot: string; readonly mainSha: string }> {
  const repoRoot = NodePath.join(baseDir, "workspace");
  await NodeFSP.mkdir(NodePath.join(repoRoot, "packages", "a", "src"), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(repoRoot, "packages", "b", "src"), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(repoRoot, "docs"), { recursive: true });

  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "package.json"),
    JSON.stringify({ name: "temp-bates-e2e-repo", private: true }),
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "packages", "a", "src", "index.ts"),
    "export const a = 1;\n",
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "packages", "b", "src", "index.ts"),
    "export const b = 1;\n",
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "docs", "README.md"),
    "# Temp E2E Repo\n",
    "utf8",
  );

  await runGit(repoRoot, ["init", "-b", "main"]);
  await runGit(repoRoot, ["config", "user.name", "Bates E2E Test"]);
  await runGit(repoRoot, ["config", "user.email", "bates-e2e@local"]);
  await runGit(repoRoot, ["add", "-A"]);
  await runGit(repoRoot, ["commit", "-m", "init"]);
  const mainSha = await runGit(repoRoot, ["rev-parse", "main"]);

  return { repoRoot, mainSha };
}

export async function writeScopedFile(
  cwd: string,
  relPath: string,
  content: string,
): Promise<void> {
  const fullPath = NodePath.join(cwd, relPath);
  await NodeFSP.mkdir(NodePath.dirname(fullPath), { recursive: true });
  await NodeFSP.writeFile(fullPath, content, "utf8");
}

function computeTopologicalWaves(
  cards: ReadonlyArray<BatesPlannedCardDraft>,
): ReadonlyArray<ReadonlyArray<string>> {
  const byId = new Map(cards.map((c) => [c.tempId, c]));
  const depth = new Map<string, number>();

  const getDepth = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    const card = byId.get(id);
    let maxParent = -1;
    for (const dep of card?.dependsOn ?? []) {
      maxParent = Math.max(maxParent, getDepth(dep));
    }
    const d = maxParent + 1;
    depth.set(id, d);
    return d;
  };

  const waves: Array<Array<string>> = [];
  for (const card of cards) {
    const d = getDepth(card.tempId);
    while (waves.length <= d) waves.push([]);
    waves[d]!.push(card.tempId);
  }
  return waves;
}

export function buildManualPlanDraft(input: {
  readonly planId: string;
  readonly title: string;
  readonly goal: string;
  readonly projectRoot: string;
  readonly maxConcurrency: number;
  readonly cards: ReadonlyArray<BatesPlannedCardDraft>;
}): BatesPlanDraft {
  return {
    planId: input.planId,
    title: input.title,
    goal: input.goal,
    projectRoot: input.projectRoot,
    threadId: `thread_${input.planId}`,
    intent: {
      mode: "multi_step",
      confidence: 1,
      reason: "Explicit E2E test DAG",
      signals: ["force_multi_step"],
    },
    inventory: {
      projectRoot: input.projectRoot,
      rootName: "temp-bates-e2e-repo",
      isGitRepo: true,
      topLevelDirs: ["docs", "packages"],
      packages: [],
    },
    maxConcurrency: input.maxConcurrency,
    cards: input.cards,
    waves: computeTopologicalWaves(input.cards),
    createdAt: "2026-12-17T18:00:00.000Z",
  };
}
