// oxlint-disable effecttsgo/node-builtin-import -- CLI tests create temp .bates workspaces and real git commits
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { openManagedMcpStore } from "@t3tools/bates-mcp/storeAdapter";
import type { BatesActorContext } from "@t3tools/contracts/bates";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { runCli } from "./index.ts";

const USER_ACTOR: BatesActorContext = {
  actor_type: "user",
  actor_id: "walter",
};

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<{
  readonly dir: string;
  readonly dbPath: string;
}> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-cli-test-"));
  tempDirs.push(dir);
  const dbPath = NodePath.join(dir, ".bates", "bates.db");
  const handle = await openManagedMcpStore(dbPath);
  await handle.run(
    handle.store.bates.upsertBoardMeta({ id: "default", name: "CLI Test Board" }, USER_ACTOR),
  );
  await handle.close();
  return { dir, dbPath };
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Rhea CLI",
      GIT_AUTHOR_EMAIL: "rhea@bates.local",
      GIT_COMMITTER_NAME: "Rhea CLI",
      GIT_COMMITTER_EMAIL: "rhea@bates.local",
    },
  }).trim();
}

async function execCli(args: string[], cwd: string, stdin?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    cwd,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    stdin,
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("@t3tools/bates-cli", () => {
  it("runs status, add-group, propose, batch, start, ask, note, finish, and workers", async () => {
    const { dir, dbPath } = await makeTempWorkspace();

    runGit(dir, ["init", "-b", "feat/cli-test"]);
    NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "cli test\n", "utf8");
    runGit(dir, ["add", "README.md"]);
    runGit(dir, ["commit", "-m", "init cli test"]);
    const commitSha = runGit(dir, ["rev-parse", "HEAD"]);

    // 1. status on fresh board
    const status0 = await execCli(["status"], dir);
    expect(status0.code).toBe(0);
    expect(status0.stdout).toContain("Board: CLI Test Board");
    expect(status0.stdout).toContain("backlog=0 ready=0");

    // 2. add-group + propose
    const grp = await execCli(["add-group", "Core", "--prefix", "CORE", "--as", "rhea"], dir);
    expect(grp.code).toBe(0);
    expect(grp.stdout).toContain("CORE");

    const prop = await execCli(
      [
        "propose",
        "Build CLI",
        "--group",
        "CORE",
        "--desc",
        "Implement b8s",
        "--as",
        "rhea",
        "--json",
      ],
      dir,
    );
    expect(prop.code).toBe(0);
    const propJson = JSON.parse(prop.stdout) as {
      readonly card: { readonly id: string; readonly display_id: string };
    };
    expect(propJson.card.display_id).toBe("CORE-01");

    // 3. batch propose via stdin
    const batch = await execCli(
      ["batch", "--stdin", "--as", "rhea", "--json"],
      dir,
      JSON.stringify({
        groups: [{ name: "API", prefix: "API" }],
        tasks: [
          { title: "Schema", group: "API" },
          { title: "Endpoints", group: "API", deps: ["Schema"] },
        ],
      }),
    );
    expect(batch.code).toBe(0);
    const batchJson = JSON.parse(batch.stdout) as {
      readonly cards: ReadonlyArray<{ readonly id: string; readonly display_id: string }>;
    };
    expect(batchJson.cards).toHaveLength(2);
    expect(batchJson.cards.map((c) => c.display_id)).toEqual(["API-01", "API-02"]);

    // 4. edit + withdraw + depend + undepend
    const edited = await execCli(
      ["edit", "API-02", "--title", "HTTP Endpoints", "--as", "rhea"],
      dir,
    );
    expect(edited.code).toBe(0);

    const undep = await execCli(["undepend", "API-02", "API-01", "--as", "rhea"], dir);
    expect(undep.code).toBe(0);
    const dep = await execCli(["depend", "API-02", "API-01", "--as", "rhea"], dir);
    expect(dep.code).toBe(0);
    const withdrawn = await execCli(["withdraw", "API-02", "--as", "rhea"], dir);
    expect(withdrawn.code).toBe(0);

    // Move CORE-01 to ready so start can claim it
    const handle = await openManagedMcpStore(dbPath);
    const coreCard = (await handle.run(handle.store.bates.getCard(propJson.card.id)))!;
    await handle.run(
      handle.store.bates.updateCard(
        { id: coreCard.id, expected_version: coreCard.version, column: "ready" },
        USER_ACTOR,
      ),
    );
    await handle.close();

    // 5. start, ask, note, finish
    const started = await execCli(
      ["start", "CORE-01", "-m", "Plan: build CLI", "--as", "rhea"],
      dir,
    );
    expect(started.code).toBe(0);
    expect(started.stdout).toContain("Started CORE-01");

    const status1 = await execCli(["status"], dir);
    expect(status1.code).toBe(0);
    expect(status1.stdout).toContain("Active leases: 1");

    const asked = await execCli(
      ["ask", "CORE-01", "Should --json be pretty?", "--as", "rhea"],
      dir,
    );
    expect(asked.code).toBe(0);
    expect(asked.stdout).toContain("Waiting for you on CORE-01");

    const noted = await execCli(["note", "CORE-01", "Yes, 2-space JSON", "--as", "walter"], dir);
    expect(noted.code).toBe(0);
    expect(noted.stdout).toContain("cleared waiting_for_human");

    const finished = await execCli(
      [
        "finish",
        "CORE-01",
        "-m",
        "Implemented b8s CLI",
        "--commit",
        commitSha,
        "--branch",
        "feat/cli-test",
        "--as",
        "rhea",
      ],
      dir,
    );
    expect(finished.code).toBe(0);
    expect(finished.stdout).toContain("Finished CORE-01");

    // 6. workers list & set
    const workersSet = await execCli(["workers", "set", "core", "3"], dir);
    expect(workersSet.code).toBe(0);
    const workersList = await execCli(["workers", "list", "--json"], dir);
    expect(workersList.code).toBe(0);
    const workersJson = JSON.parse(workersList.stdout) as {
      readonly departments: ReadonlyArray<{ readonly id: string; readonly wip_limit: number }>;
    };
    expect(workersJson.departments.find((d) => d.id === "core")?.wip_limit).toBe(3);

    // 7. policy write/check/preview + export --board
    const policyWrite = await execCli(["policy", "write", "--repo", dir], dir);
    expect(policyWrite.code).toBe(0);
    const policyCheck = await execCli(["policy", "check", "--repo", dir], dir);
    expect(policyCheck.code).toBe(0);
    const policyPreview = await execCli(["policy", "preview", "--repo", dir, "--json"], dir);
    expect(policyPreview.code).toBe(0);

    const boardExport = await execCli(["export", "--board", NodePath.join(dir, "board.json")], dir);
    expect(boardExport.code).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(dir, "board.json"))).toBe(true);
  });
});
