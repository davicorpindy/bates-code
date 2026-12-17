import type {
  BatesActorContext,
  BatesDecision,
  BatesExportHashRecord,
} from "@t3tools/contracts/bates";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { compilePolicyFiles } from "./compiler.ts";
import type { ProposeDecisionInput, ProposeDecisionResult } from "./decisions.ts";
import { reconcilePolicyFiles, type ReconcileStore } from "./reconciler.ts";

const FIXED_ISO = "2026-12-17T00:00:00.000Z";
const ACTOR: BatesActorContext = { actor_type: "user", actor_id: "operator_1" };

function makeInMemoryFsLayer(initialFiles: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const fsLayer = FileSystem.layerNoop({
    makeDirectory: () => Effect.void,
    readFile: (filePath) => {
      const content = files.get(filePath);
      if (content === undefined) {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readFile",
            pathOrDescriptor: filePath,
          }),
        );
      }
      return Effect.succeed(new TextEncoder().encode(content));
    },
    writeFileString: (filePath, data) =>
      Effect.sync(() => {
        files.set(filePath, data);
      }),
  });
  return {
    files,
    layer: Layer.merge(fsLayer, Path.layer),
  };
}

class InMemoryReconcileStore implements ReconcileStore {
  readonly decisions: BatesDecision[] = [];
  readonly hashes = new Map<string, BatesExportHashRecord>();
  private seq = 0;

  constructor(initialDecisions: ReadonlyArray<BatesDecision> = []) {
    this.decisions.push(...initialDecisions);
  }

  listDecisions(filter?: {
    readonly status?: BatesDecision["status"] | undefined;
    readonly scope?: BatesDecision["scope"] | undefined;
    readonly rule_key?: string | undefined;
  }) {
    return Effect.sync(() =>
      this.decisions.filter((d) => {
        if (filter?.status && d.status !== filter.status) return false;
        if (filter?.scope && d.scope !== filter.scope) return false;
        if (filter?.rule_key && d.rule_key !== filter.rule_key) return false;
        return true;
      }),
    );
  }

  getExportHash(relPath: string) {
    return Effect.sync(() => this.hashes.get(relPath));
  }

  setExportHash(record: BatesExportHashRecord) {
    return Effect.sync(() => {
      this.hashes.set(record.rel_path, record);
    });
  }

  proposeDecision(input: ProposeDecisionInput, actor: BatesActorContext) {
    return Effect.sync((): ProposeDecisionResult => {
      this.seq += 1;
      const decision: BatesDecision = {
        id: input.id ?? `dec_drift_${this.seq}`,
        title: input.title,
        rationale: input.rationale,
        scope: input.scope,
        scope_target: input.scope_target ?? null,
        rule_kind: input.rule_kind,
        rule_key: input.rule_key,
        rule_value: input.rule_value,
        status: "proposed",
        conflicts_with_id: null,
        review_after: null,
        source_hash: input.source_hash ?? null,
        proposed_by_actor_type: actor.actor_type,
        proposed_by_actor_id: actor.actor_id,
        approved_by: null,
        approved_at: null,
        version: 1,
        created_at: FIXED_ISO,
        updated_at: FIXED_ISO,
      };
      this.decisions.push(decision);
      return {
        decision,
        conflicts_with: null,
        conflict_card_id: null,
        event_seq: this.seq,
      };
    });
  }
}

describe("reconciler", () => {
  const activeDecision: BatesDecision = {
    id: "dec_1",
    title: "Require tests",
    rationale: "Run tests",
    scope: "global",
    scope_target: null,
    rule_kind: "require",
    rule_key: "tests_before_done",
    rule_value: "true",
    status: "active",
    conflicts_with_id: null,
    review_after: null,
    source_hash: null,
    proposed_by_actor_type: "user",
    proposed_by_actor_id: "operator_1",
    approved_by: "operator_1",
    approved_at: FIXED_ISO,
    version: 1,
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
  };

  it.effect(
    "writes missing files cleanly, detects stale_on_disk, and flags hand edits without overwriting",
    () =>
      Effect.gen(function* () {
        const store = new InMemoryReconcileStore([activeDecision]);
        const { files, layer } = makeInMemoryFsLayer();
        const repoDir = "/repo";

        const initialCheck = yield* reconcilePolicyFiles(store, repoDir, ACTOR, {
          mode: "check",
        }).pipe(Effect.provide(layer));
        expect(initialCheck.clean).toBe(false);
        expect(initialCheck.drifts.map((d) => d.reason)).toEqual([
          "missing_on_disk",
          "missing_on_disk",
          "missing_on_disk",
        ]);

        const writeRes = yield* reconcilePolicyFiles(store, repoDir, ACTOR, {
          mode: "write",
        }).pipe(Effect.provide(layer));
        expect(writeRes.clean).toBe(true);
        expect(writeRes.writtenFiles).toEqual(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);

        const cleanCheck = yield* reconcilePolicyFiles(store, repoDir, ACTOR, {
          mode: "check",
        }).pipe(Effect.provide(layer));
        expect(cleanCheck.clean).toBe(true);
        expect(cleanCheck.drifts).toEqual([]);

        // Simulate stale file matching a prior recorded hash (policy updated in DB).
        const compiled = compilePolicyFiles([activeDecision]);
        expect(files.get("/repo/AGENTS.md")).toBe(compiled.files["AGENTS.md"]);

        // Hand-edit AGENTS.md on disk -> must preserve edit and propose policy_drift once.
        const handEditedContent = "# Hand-edited AGENTS.md\n";
        files.set("/repo/AGENTS.md", handEditedContent);

        const driftRes1 = yield* reconcilePolicyFiles(store, repoDir, ACTOR, {
          mode: "write",
        }).pipe(Effect.provide(layer));
        expect(driftRes1.clean).toBe(false);
        expect(driftRes1.writtenFiles).toEqual([]);
        expect(files.get("/repo/AGENTS.md")).toBe(handEditedContent);
        expect(driftRes1.drifts).toHaveLength(1);
        expect(driftRes1.drifts[0]?.reason).toBe("modified_on_disk");
        const firstDecisionId = driftRes1.drifts[0]?.decisionId;
        expect(firstDecisionId).toBeTruthy();

        const driftRes2 = yield* reconcilePolicyFiles(store, repoDir, ACTOR, {
          mode: "write",
        }).pipe(Effect.provide(layer));
        expect(driftRes2.drifts[0]?.decisionId).toBe(firstDecisionId);
        expect(store.decisions.filter((d) => d.rule_kind === "policy_drift")).toHaveLength(1);
      }),
  );
});
