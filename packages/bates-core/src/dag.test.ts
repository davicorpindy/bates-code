import type { BatesCard, BatesColumn, BatesPriority } from "@t3tools/contracts/bates";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  assertAcyclic,
  computeReadyFrontier,
  getUnresolvedDependencies,
  topologicalSort,
  wouldCreateCycle,
} from "./dag.ts";
import { generateKeyBetween, generateNKeysBetween } from "./fractionalIndex.ts";

function makeCardRef(
  id: string,
  overrides?: {
    readonly column?: BatesColumn;
    readonly priority?: BatesPriority;
    readonly rank?: string;
    readonly department?: string | null;
    readonly yolo_mode?: BatesCard["yolo_mode"];
  },
) {
  return {
    id,
    column: overrides?.column ?? ("ready" as const),
    priority: overrides?.priority ?? ("P1" as const),
    rank: overrides?.rank ?? "a0",
    department: overrides?.department ?? null,
    repo: null,
    target_release: null,
    yolo_mode: overrides?.yolo_mode ?? ("off" as const),
    created_at: "2026-12-17T00:00:00.000Z",
  };
}

describe("dag & fractionalIndex", () => {
  it("detects self-dependencies and multi-hop cycles via DFS", () => {
    const deps = [
      { card_id: "B", depends_on_id: "A" },
      { card_id: "C", depends_on_id: "B" },
    ];
    expect(wouldCreateCycle(deps, "A", "A")).toBe(true);
    expect(wouldCreateCycle(deps, "A", "C")).toBe(true);
    expect(wouldCreateCycle(deps, "D", "C")).toBe(false);
  });

  it.effect("assertAcyclic fails with CycleDetected on cycle and topologicalSort orders DAG", () =>
    Effect.gen(function* () {
      const deps = [
        { card_id: "B", depends_on_id: "A" },
        { card_id: "C", depends_on_id: "B" },
      ];
      const err = yield* assertAcyclic(deps, "A", "C").pipe(Effect.flip);
      expect(err._tag).toBe("CycleDetected");
      expect(err.code).toBe("DAG_CYCLE");

      const sorted = yield* topologicalSort(["C", "B", "A"], deps);
      expect(sorted).toEqual(["A", "B", "C"]);
    }),
  );

  it("computes ready frontier sorted by priority then fractional rank", () => {
    const cards = [
      makeCardRef("c_p1_b", { priority: "P1", rank: "a1" }),
      makeCardRef("c_p0", { priority: "P0", rank: "a9" }),
      makeCardRef("c_p1_a", { priority: "P1", rank: "a0" }),
      makeCardRef("c_blocked", { priority: "P0", rank: "a0" }),
      makeCardRef("c_leased", { priority: "P0", rank: "a0" }),
      makeCardRef("c_stop", { priority: "P0", rank: "a0", yolo_mode: "yolo_before" }),
      makeCardRef("c_done", { column: "done", priority: "P0", rank: "a0" }),
    ];
    const deps = [
      { card_id: "c_blocked", depends_on_id: "c_p1_a" },
      { card_id: "c_p0", depends_on_id: "c_done" },
    ];
    const frontier = computeReadyFrontier(cards, deps, new Set(["c_leased"]), {
      exclude_yolo_stop_before: true,
    });
    expect(frontier.map((c) => c.id)).toEqual(["c_p0", "c_p1_a", "c_p1_b"]);
    expect(
      getUnresolvedDependencies(
        "c_blocked",
        new Map(cards.map((c) => [c.id, { id: c.id, column: c.column }])),
        deps,
      ),
    ).toEqual(["c_p1_a"]);
  });

  it("generates strictly increasing base-62 fractional index keys", () => {
    const first = generateKeyBetween(null, null);
    const second = generateKeyBetween(first, null);
    const mid = generateKeyBetween(first, second);
    const before = generateKeyBetween(null, first);
    expect(before < first).toBe(true);
    expect(first < mid).toBe(true);
    expect(mid < second).toBe(true);

    const batch = generateNKeysBetween(first, second, 5);
    expect(batch).toHaveLength(5);
    for (let i = 1; i < batch.length; i += 1) {
      expect(batch[i - 1]! < batch[i]!).toBe(true);
    }
    expect(first < batch[0]!).toBe(true);
    expect(batch[batch.length - 1]! < second).toBe(true);
  });
});
