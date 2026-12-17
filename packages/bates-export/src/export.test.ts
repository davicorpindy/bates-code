// oxlint-disable effecttsgo/node-builtin-import -- Test suite verifies disk export/import round-trips in temporary directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import type { BatesActorContext } from "@t3tools/contracts/bates";
import { parse as parseToml } from "smol-toml";
import {
  FileExportAdapter,
  exportBoard,
  formatCardMarkdown,
  importBoard,
  migrateProjectKanban,
  migrateProjectKanbanData,
} from "./index.ts";
import { MemoryExportStore } from "./testStore.testkit.ts";

const TEST_ACTOR: BatesActorContext = {
  actor_type: "user",
  actor_id: "operator",
};

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-export-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0, tempDirs.length)
      .map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("@t3tools/bates-export deterministic export, 3-way SHA-256 import, and migrator", () => {
  it("exports deterministic Markdown, board.toml (smol-toml), board.json, and .bates-hashes.json with 0-byte repeatability", async () => {
    const store = new MemoryExportStore();
    await store.upsertBoardMeta(
      { id: "default", name: "Bates Board", description: "Core board\r\nline 2" },
      TEST_ACTOR,
    );
    await store.upsertDepartment(
      { id: "core", name: "Core", hue: "#2bb3a3", wip_limit: 2 },
      TEST_ACTOR,
    );
    const { card: c1 } = await store.createCard(
      {
        id: "t_001",
        title: "Build core schemas",
        description: "First line\r\nSecond line",
        column: "done",
        priority: "P0",
        rank: "a0",
        department: "core",
        semver_bump: "minor",
        tags: ["foundation"],
      },
      TEST_ACTOR,
    );
    await store.createCard(
      {
        id: "t_002",
        title: "Wire export adapter",
        description: "Depends on t_001",
        column: "ready",
        priority: "P1",
        rank: "a1",
        department: "core",
        semver_bump: "patch",
      },
      TEST_ACTOR,
    );
    await store.addDependency({ card_id: "t_002", depends_on_id: "t_001" }, TEST_ACTOR);

    const { decision } = await store.proposeDecision(
      {
        id: "dec_001",
        title: "Fail closed on drift",
        rationale: "Never overwrite user edits.",
        scope: "global",
        rule_kind: "export_policy",
        rule_key: "drift",
        rule_value: "fail_closed",
      },
      TEST_ACTOR,
    );
    await store.updateDecision(
      {
        id: decision.id,
        expected_version: decision.version,
        status: "active",
        approved_by: "operator",
        approved_at: "2026-12-17T16:00:00.000Z",
      },
      TEST_ACTOR,
    );

    await store.createRelease(
      {
        id: "rel_010",
        version: "0.1.0",
        bump: "minor",
        theme: "Initial release",
        status: "planned",
      },
      TEST_ACTOR,
    );

    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const resA = await exportBoard(store, dirA);
    const resB = await exportBoard(store, dirB);

    expect(resA.files_written).toEqual([
      ".bates-hashes.json",
      "board.json",
      "board.toml",
      "cards/t_001.md",
      "cards/t_002.md",
      "decisions/dec_001.md",
    ]);
    expect(resA.hashes.map((h) => [h.rel_path, h.sha256])).toEqual(
      resB.hashes.map((h) => [h.rel_path, h.sha256]),
    );

    const tomlRaw = await NodeFSP.readFile(NodePath.join(dirA, "board.toml"), "utf8");
    const parsedToml = parseToml(tomlRaw) as {
      cards: Array<{ id: string }>;
      decisions: Array<{ id: string }>;
      releases: Array<{ version: string }>;
    };
    expect(parsedToml.cards.map((c) => c.id)).toEqual(["t_001", "t_002"]);
    expect(parsedToml.decisions.map((d) => d.id)).toEqual(["dec_001"]);
    expect(parsedToml.releases.map((r) => r.version)).toEqual(["0.1.0"]);

    const cardMd = formatCardMarkdown(c1, []);
    expect(cardMd).not.toContain("\r\n");
    expect(cardMd).toContain("First line\nSecond line");
  });

  it("round-trips into a clean store and detects modified_on_disk + schema_error drifts", async () => {
    const source = new MemoryExportStore();
    await source.upsertBoardMeta({ id: "default", name: "Roundtrip Board" }, TEST_ACTOR);
    await source.createCard(
      { id: "c_1", title: "Card One", description: "Body one", column: "ready", rank: "a0" },
      TEST_ACTOR,
    );
    await source.createCard(
      { id: "c_2", title: "Card Two", description: "Body two", column: "backlog", rank: "a1" },
      TEST_ACTOR,
    );
    await source.addDependency({ card_id: "c_2", depends_on_id: "c_1" }, TEST_ACTOR);

    const exportDir = await makeTempDir();
    await exportBoard(source, exportDir);

    const target = new MemoryExportStore();
    const adapter = new FileExportAdapter();
    const cleanImport = await adapter.importBoard(target, exportDir, TEST_ACTOR);
    expect(cleanImport.drifts).toEqual([]);
    expect(cleanImport.imported_cards).toBe(2);
    expect((await target.listDependencies()).length).toBe(1);

    const cardPath = NodePath.join(exportDir, "cards/c_1.md");
    const original = await NodeFSP.readFile(cardPath, "utf8");
    await NodeFSP.writeFile(cardPath, `${original}\n<!-- external edit -->\n`, "utf8");

    const decisionPath = NodePath.join(exportDir, "decisions/bad.md");
    await NodeFSP.writeFile(decisionPath, "not frontmatter", "utf8");

    const driftedImport = await importBoard(target, exportDir, TEST_ACTOR);
    expect(driftedImport.drifts).toHaveLength(2);
    expect(driftedImport.drifts.find((d) => d.rel_path === "cards/c_1.md")?.reason).toBe(
      "modified_on_disk",
    );
    expect(driftedImport.drifts.find((d) => d.rel_path === "decisions/bad.md")?.reason).toBe(
      "schema_error",
    );

    const decisions = await target.listDecisions();
    expect(decisions.filter((d) => d.rule_kind === "import_drift")).toHaveLength(2);
  });

  it("migrates /project-kanban board.json payloads from memory and disk", async () => {
    const store = new MemoryExportStore();
    const payload = {
      project: "Legacy Project",
      decisions: ["Fail closed on invalid inputs."],
      versioning: {
        release_train: [
          { version: "0.1.0", bump: "minor", theme: "Alpha", status: "planned", cards: ["PK-01"] },
        ],
      },
      cards: [
        {
          id: "PK-01",
          title: "Bootstrap",
          column: "done",
          priority: "P0",
          track: "core-engine",
          semver_bump: "minor",
          summary: "Initial setup",
          deliverables: ["Schema"],
        },
        {
          id: "PK-02",
          title: "Follow-up",
          column: "in_review",
          priority: "P1",
          track: "core-engine",
          depends_on: ["PK-01"],
          target_version: "0.1.0",
        },
      ],
    };

    const res = await migrateProjectKanbanData(store, payload, TEST_ACTOR);
    expect(res.imported_cards).toBe(2);
    expect(res.imported_departments).toBe(1);
    expect(res.imported_decisions).toBe(1);
    expect(res.imported_releases).toBe(1);
    expect((await store.getCard("PK-02"))?.column).toBe("review");

    const diskDir = await makeTempDir();
    const filePath = NodePath.join(diskDir, "board.json");
    await NodeFSP.writeFile(filePath, JSON.stringify(payload), "utf8");
    const diskStore = new MemoryExportStore();
    const diskRes = await migrateProjectKanban(diskStore, filePath, TEST_ACTOR);
    expect(diskRes.imported_cards).toBe(2);
  });
});
