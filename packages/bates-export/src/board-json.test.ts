// oxlint-disable effecttsgo/node-builtin-import -- Test suite loads fixtures and verifies atomic file writes on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import type { BatesActorContext, BatesGitReceipt, BatesLease } from "@t3tools/contracts/bates";
import * as Schema from "effect/Schema";
import {
  BatesBoardJsonSchema,
  KanvasBoardJsonSchema,
  exportBatesBoardJson,
  exportBoardJsonFile,
  exportKanvasBoardJson,
  importBoardJson,
  importBoardJsonFile,
  isAutoMirrorBoardJsonEnabled,
} from "./index.ts";
import { MemoryExportStore } from "./testStore.testkit.ts";

const HUMAN_ACTOR: BatesActorContext = {
  actor_type: "user",
  actor_id: "operator",
};

const AGENT_ACTOR: BatesActorContext = {
  actor_type: "agent",
  actor_id: "export-worker",
  session_id: "sess-1",
  role: "subagent",
  harness: "antigravity",
};

const decodeKanvas = Schema.decodeUnknownSync(KanvasBoardJsonSchema);
const decodeBatesJson = Schema.decodeUnknownSync(BatesBoardJsonSchema);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-board-json-test-"));
  tempDirs.push(dir);
  return dir;
}

async function loadDroneFixture(): Promise<string> {
  return NodeFSP.readFile(new URL("./fixtures/drone.json", import.meta.url), "utf8");
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0, tempDirs.length)
      .map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("@t3tools/bates-export bidirectional bates-board.json & kanvas.json sync", () => {
  it("round-trips drone.json through ExportStore -> kanvas.json -> bates-board.json with 0-byte determinism", async () => {
    const store = new MemoryExportStore();
    const droneJson = await loadDroneFixture();

    const firstImport = await importBoardJson(store, droneJson, HUMAN_ACTOR);
    expect(firstImport.format).toBe("kanvas");
    expect(firstImport.imported_groups).toBe(4);
    expect(firstImport.imported_cards).toBe(13);
    expect(firstImport.imported_notes).toBe(8);
    expect(firstImport.added_dependencies).toBe(14);
    expect(firstImport.drifts).toEqual([]);

    const cards = await store.listCards();
    const cardByDisplayId = new Map(cards.map((c) => [c.display_id ?? c.id, c]));

    const sm04 = cardByDisplayId.get("SM-04");
    expect(sm04?.column).toBe("in_progress");
    expect(sm04?.waiting_for_human).toBe(true);
    expect(sm04?.started_by).toBeNull();

    const ev02 = cardByDisplayId.get("EV-02");
    expect(ev02?.column).toBe("ready");
    expect(ev02?.yolo_mode).toBe("yolo");

    const tr02 = cardByDisplayId.get("TR-02");
    expect(tr02?.column).toBe("review");
    const tr02Notes = await store.listTaskNotes(tr02!.id);
    expect(tr02Notes.map((n) => n.kind)).toEqual(["plan", "note"]);

    const tr03 = cardByDisplayId.get("TR-03");
    expect(tr03?.column).toBe("backlog");

    const kanvasExport1 = await exportKanvasBoardJson(store);
    const kanvasExport2 = await exportKanvasBoardJson(store);
    expect(kanvasExport1).toBe(kanvasExport2);

    const kanvasParsed = decodeKanvas(JSON.parse(kanvasExport1));
    expect(kanvasParsed.kanvas).toBe(1);
    expect(kanvasParsed.title).toBe("Learning to fly");
    expect(kanvasParsed.groups).toEqual([
      { id: "SM", name: "Simulation" },
      { id: "TR", name: "Training" },
      { id: "EV", name: "Benchmark" },
      { id: "FT", name: "Flight tests" },
    ]);

    const batesExport1 = await exportBatesBoardJson(store);
    const batesParsed = decodeBatesJson(JSON.parse(batesExport1));
    expect(batesParsed.bates).toBe(1);
    expect(batesParsed.tasks).toHaveLength(13);

    const secondImport = await importBoardJson(store, batesExport1, HUMAN_ACTOR);
    expect(secondImport.skipped_unchanged).toBe(13);
    expect(secondImport.drifts).toEqual([]);
  });

  it("performs 3-way merge drift reconciliation protecting active leases/receipts and supports auto-mirror", async () => {
    const store = new MemoryExportStore();
    const droneJson = await loadDroneFixture();
    await importBoardJson(store, droneJson, HUMAN_ACTOR);

    const cards = await store.listCards();
    const ev01 = cards.find((c) => c.display_id === "EV-01")!;

    const lease: BatesLease = {
      id: "lease_1",
      card_id: ev01.id,
      agent_id: AGENT_ACTOR.actor_id,
      session_id: "sess-1",
      lease_token: 1,
      lease_expires_at: "2026-12-17T18:00:00.000Z",
      last_heartbeat_at: "2026-12-17T16:00:00.000Z",
      latest_artifact_id: null,
      status: "active",
      created_at: "2026-12-17T16:00:00.000Z",
    };
    store.setActiveLease(lease);

    const receipt: BatesGitReceipt = {
      receipt_kind: "git",
      id: "rec_1",
      card_id: ev01.id,
      agent_id: AGENT_ACTOR.actor_id,
      lease_token: 1,
      branch: "feat/ev-01",
      commit_shas: ["abc1234"],
      diffstat: "1 file changed",
      test_command: "vp test run",
      test_exit_code: 0,
      test_output_tail: "ok",
      artifact_ids: [],
      verification_mode: "verified",
      verification_details: null,
      verified_at: "2026-12-17T16:00:00.000Z",
      created_at: "2026-12-17T16:00:00.000Z",
    };
    store.addReceipt(receipt);

    const editedDoc = JSON.parse(await exportBatesBoardJson(store)) as {
      bates: 1;
      title: string;
      groups: Array<{ id: string; name: string }>;
      tasks: Array<{
        id: string;
        title: string;
        notes?: Array<{ at: string; by: string; text: string }>;
      }>;
    };
    const editedEv01 = editedDoc.tasks.find((t) => t.id === "EV-01")!;
    editedEv01.title = "Mutated externally";
    editedEv01.notes = [
      ...(editedEv01.notes ?? []),
      { at: "2026-12-17T16:05:00.000Z", by: "human", text: "Appended note during active lease" },
    ];

    const mergeRes = await importBoardJson(store, JSON.stringify(editedDoc), HUMAN_ACTOR);
    expect(mergeRes.drifts).toHaveLength(1);
    expect(mergeRes.drifts[0]?.entity_id).toBe("EV-01");
    expect(mergeRes.imported_notes).toBe(1);
    expect((await store.getCardOrThrow(ev01.id)).title).not.toBe("Mutated externally");

    expect(await isAutoMirrorBoardJsonEnabled(store)).toBe(false);
    const dir = await makeTempDir();
    const skippedFile = await exportBoardJsonFile(store, dir, { only_if_auto_mirror: true });
    expect(skippedFile.written).toBe(false);

    const writtenFile = await exportBoardJsonFile(store, dir, { format: "bates" });
    expect(writtenFile.written).toBe(true);
    const roundTripped = await importBoardJsonFile(store, writtenFile.file_path, HUMAN_ACTOR);
    expect(roundTripped.format).toBe("bates");
  });
});
