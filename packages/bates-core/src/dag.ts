import type {
  BatesCard,
  BatesColumn,
  BatesDependency,
  BatesPriority,
  BatesYoloMode,
  BatesYoloRole,
} from "@t3tools/contracts/bates";
import * as Effect from "effect/Effect";

import { CycleDetected } from "./errors.ts";

export type DependencyEdge = Pick<BatesDependency, "card_id" | "depends_on_id">;
export type CardColumnRef = Pick<BatesCard, "id" | "column">;
export type YoloCardRef = Pick<BatesCard, "id" | "column"> & {
  readonly yolo_mode?: BatesYoloMode | undefined;
};

export interface ComputeReadyOptions {
  readonly eligible_columns?: ReadonlyArray<BatesColumn> | undefined;
  readonly department?: string | undefined;
  readonly repo?: string | undefined;
  readonly target_release?: string | undefined;
  readonly priority?: BatesPriority | undefined;
  readonly exclude_yolo_stop_before?: boolean | undefined;
}

export interface YoloNodeInfo {
  readonly card_id: string;
  readonly role: BatesYoloRole;
  readonly chain_target_ids: ReadonlyArray<string>;
  readonly covered_by_id: string | null;
}

export interface YoloGraphSolution {
  readonly target_ids: ReadonlyArray<string>;
  readonly stop_before_ids: ReadonlyArray<string>;
  readonly intermediate_ids: ReadonlyArray<string>;
  readonly nodes: ReadonlyMap<string, YoloNodeInfo>;
}

const DEFAULT_ELIGIBLE_COLUMNS: ReadonlySet<BatesColumn> = new Set(["ready"]);
const ACTIVE_YOLO_DRIVER_COLUMNS: ReadonlySet<BatesColumn> = new Set([
  "ready",
  "in_progress",
  "blocked",
]);
const PRIORITY_RANK: Readonly<Record<BatesPriority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

function buildDepsByCardMap(
  dependencies: ReadonlyArray<DependencyEdge>,
): Map<string, Array<string>> {
  const depsByCard = new Map<string, Array<string>>();
  for (const edge of dependencies) {
    let list = depsByCard.get(edge.card_id);
    if (!list) {
      list = [];
      depsByCard.set(edge.card_id, list);
    }
    list.push(edge.depends_on_id);
  }
  return depsByCard;
}

/**
 * DFS reachability check: adding `cardId -> dependsOnId` introduces a cycle iff
 * `cardId === dependsOnId` or `cardId` is reachable from `dependsOnId`.
 */
export function wouldCreateCycle(
  dependencies: ReadonlyArray<DependencyEdge>,
  cardId: string,
  dependsOnId: string,
): boolean {
  if (cardId === dependsOnId) {
    return true;
  }

  const adj = buildDepsByCardMap(dependencies);
  const visited = new Set<string>();
  const stack: Array<string> = [dependsOnId];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === cardId) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    const neighbors = adj.get(current);
    if (neighbors) {
      for (const next of neighbors) {
        if (!visited.has(next)) {
          stack.push(next);
        }
      }
    }
  }

  return false;
}

/** Fails with `CycleDetected` if adding `cardId -> dependsOnId` creates a DAG cycle. */
export function assertAcyclic(
  dependencies: ReadonlyArray<DependencyEdge>,
  cardId: string,
  dependsOnId: string,
): Effect.Effect<void, CycleDetected> {
  if (!wouldCreateCycle(dependencies, cardId, dependsOnId)) {
    return Effect.void;
  }
  return Effect.fail(
    new CycleDetected({
      cardId,
      dependsOnId,
      detail:
        cardId === dependsOnId
          ? `Card "${cardId}" cannot depend on itself`
          : `Adding dependency "${cardId}" -> "${dependsOnId}" would create a cycle`,
    }),
  );
}

/** Deterministic Kahn topological sort placing dependencies before dependents. */
export function topologicalSort(
  cardIds: ReadonlyArray<string>,
  dependencies: ReadonlyArray<DependencyEdge>,
): Effect.Effect<ReadonlyArray<string>, CycleDetected> {
  const uniqueIds: Array<string> = [];
  const nodeSet = new Set<string>();
  for (const id of cardIds) {
    if (!nodeSet.has(id)) {
      nodeSet.add(id);
      uniqueIds.push(id);
    }
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, Array<string>>();
  for (const id of uniqueIds) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }

  const seenEdges = new Set<string>();
  for (const edge of dependencies) {
    if (!nodeSet.has(edge.card_id) || !nodeSet.has(edge.depends_on_id)) {
      continue;
    }
    const edgeKey = `${edge.depends_on_id}\0${edge.card_id}`;
    if (seenEdges.has(edgeKey)) {
      continue;
    }
    seenEdges.add(edgeKey);

    if (edge.card_id === edge.depends_on_id) {
      return Effect.fail(
        new CycleDetected({
          cardId: edge.card_id,
          dependsOnId: edge.depends_on_id,
          detail: `Self-dependency detected on card "${edge.card_id}"`,
        }),
      );
    }

    dependents.get(edge.depends_on_id)!.push(edge.card_id);
    inDegree.set(edge.card_id, (inDegree.get(edge.card_id) ?? 0) + 1);
  }

  const queue: Array<string> = [];
  for (const id of uniqueIds) {
    if (inDegree.get(id) === 0) {
      queue.push(id);
    }
  }

  const sorted: Array<string> = [];
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i]!;
    sorted.push(current);
    for (const dependentId of dependents.get(current)!) {
      const nextDegree = (inDegree.get(dependentId) ?? 0) - 1;
      inDegree.set(dependentId, nextDegree);
      if (nextDegree === 0) {
        queue.push(dependentId);
      }
    }
  }

  if (sorted.length !== uniqueIds.length) {
    const cycleNodes = uniqueIds.filter((id) => (inDegree.get(id) ?? 0) > 0);
    return Effect.fail(
      new CycleDetected({
        cardId: cycleNodes[0] ?? "",
        cycleNodes,
        detail: "Cycle detected in card dependency graph",
      }),
    );
  }

  return Effect.succeed(sorted);
}

/** Returns unique `depends_on_id` entries not yet in `done`. */
export function getUnresolvedDependencies(
  cardId: string,
  cardsById: ReadonlyMap<string, CardColumnRef>,
  dependencies: ReadonlyArray<DependencyEdge>,
): Array<string> {
  const unresolved: Array<string> = [];
  const seen = new Set<string>();

  for (const dep of dependencies) {
    if (dep.card_id !== cardId || seen.has(dep.depends_on_id)) {
      continue;
    }
    seen.add(dep.depends_on_id);
    const parent = cardsById.get(dep.depends_on_id);
    if (!parent || parent.column !== "done") {
      unresolved.push(dep.depends_on_id);
    }
  }

  return unresolved;
}

/** Compute the ready execution frontier sorted stably by priority (`P0` < `P1` < `P2`), then `rank`. */
export function computeReadyFrontier<
  T extends Pick<
    BatesCard,
    | "id"
    | "column"
    | "priority"
    | "rank"
    | "department"
    | "repo"
    | "target_release"
    | "yolo_mode"
    | "created_at"
  >,
>(
  cards: ReadonlyArray<T>,
  dependencies: ReadonlyArray<DependencyEdge>,
  activeLeaseCardIds?: ReadonlySet<string>,
  options?: ComputeReadyOptions,
): Array<T> {
  const eligibleColumns = options?.eligible_columns
    ? new Set<BatesColumn>(options.eligible_columns)
    : DEFAULT_ELIGIBLE_COLUMNS;

  const cardsById = new Map<string, CardColumnRef>();
  for (const card of cards) {
    cardsById.set(card.id, card);
  }

  const ready: Array<T> = [];
  for (const card of cards) {
    if (!eligibleColumns.has(card.column)) continue;
    if (options?.department !== undefined && card.department !== options.department) continue;
    if (options?.repo !== undefined && card.repo !== options.repo) continue;
    if (options?.target_release !== undefined && card.target_release !== options.target_release) {
      continue;
    }
    if (options?.priority !== undefined && card.priority !== options.priority) continue;
    if (options?.exclude_yolo_stop_before && card.yolo_mode === "yolo_before") continue;
    if (activeLeaseCardIds?.has(card.id)) continue;
    if (getUnresolvedDependencies(card.id, cardsById, dependencies).length > 0) continue;
    ready.push(card);
  }

  ready.sort((a, b) => {
    const priorityDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (priorityDiff !== 0) return priorityDiff;
    if (a.rank < b.rank) return -1;
    if (a.rank > b.rank) return 1;
    return a.created_at.localeCompare(b.created_at);
  });

  return ready;
}

function collectUpstreamFromMap(
  rootId: string,
  depsByCard: ReadonlyMap<string, ReadonlyArray<string>>,
): Set<string> {
  const visited = new Set<string>();
  const stack = [...(depsByCard.get(rootId) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === rootId || visited.has(current)) {
      continue;
    }
    visited.add(current);
    const parents = depsByCard.get(current);
    if (parents) {
      for (const parent of parents) {
        if (parent !== rootId && !visited.has(parent)) {
          stack.push(parent);
        }
      }
    }
  }
  return visited;
}

/** Strict upstream ancestor card IDs reachable from `cardId` (cycle-safe). */
export function getUpstreamAncestors(
  cardId: string,
  dependencies: ReadonlyArray<DependencyEdge>,
): Set<string> {
  return collectUpstreamFromMap(cardId, buildDepsByCardMap(dependencies));
}

/** Derive YOLO subgraph roles (`none`, `intermediate`, `target`, `stop_before`) from DAG + `yolo_mode`. */
export function solveYoloSubgraph(
  cards: ReadonlyArray<YoloCardRef>,
  dependencies: ReadonlyArray<DependencyEdge>,
): YoloGraphSolution {
  const depsByCard = buildDepsByCardMap(dependencies);
  const stopCards = cards.filter(
    (c) => c.yolo_mode === "yolo_before" && ACTIVE_YOLO_DRIVER_COLUMNS.has(c.column),
  );
  const stopSet = new Set(stopCards.map((c) => c.id));
  const yoloCards = cards.filter(
    (c) => c.yolo_mode === "yolo" && ACTIVE_YOLO_DRIVER_COLUMNS.has(c.column) && !stopSet.has(c.id),
  );

  const upstreamByDriver = new Map<string, Set<string>>();
  const inside = new Set<string>();
  for (const driver of [...yoloCards, ...stopCards]) {
    const up = collectUpstreamFromMap(driver.id, depsByCard);
    upstreamByDriver.set(driver.id, up);
    for (const id of up) {
      inside.add(id);
    }
  }

  const outerTargets = yoloCards.filter((c) => !inside.has(c.id));
  const outerTargetSet = new Set(outerTargets.map((c) => c.id));
  const intermediateIds: Array<string> = [];
  const nodes = new Map<string, YoloNodeInfo>();

  for (const card of cards) {
    if (stopSet.has(card.id)) {
      nodes.set(card.id, {
        card_id: card.id,
        role: "stop_before",
        chain_target_ids: [],
        covered_by_id: null,
      });
      continue;
    }

    if (outerTargetSet.has(card.id)) {
      nodes.set(card.id, {
        card_id: card.id,
        role: "target",
        chain_target_ids: [card.id],
        covered_by_id: card.id,
      });
      continue;
    }

    if (card.column === "done" || card.column === "archived") {
      nodes.set(card.id, {
        card_id: card.id,
        role: "none",
        chain_target_ids: [],
        covered_by_id: null,
      });
      continue;
    }

    const coveringIds: Array<string> = [];
    for (const target of outerTargets) {
      if (upstreamByDriver.get(target.id)?.has(card.id)) {
        coveringIds.push(target.id);
      }
    }
    for (const stop of stopCards) {
      if (upstreamByDriver.get(stop.id)?.has(card.id) && !coveringIds.includes(stop.id)) {
        coveringIds.push(stop.id);
      }
    }

    if (coveringIds.length > 0) {
      intermediateIds.push(card.id);
      nodes.set(card.id, {
        card_id: card.id,
        role: "intermediate",
        chain_target_ids: coveringIds,
        covered_by_id: coveringIds[0] ?? null,
      });
    } else {
      nodes.set(card.id, {
        card_id: card.id,
        role: "none",
        chain_target_ids: [],
        covered_by_id: null,
      });
    }
  }

  return {
    target_ids: outerTargets.map((c) => c.id),
    stop_before_ids: stopCards.map((c) => c.id),
    intermediate_ids: intermediateIds,
    nodes,
  };
}
