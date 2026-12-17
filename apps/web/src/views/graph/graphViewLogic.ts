import {
  selectFilteredBatesCards,
  type BatesBoardStoreState,
} from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesAgentIdentity,
  BatesAgentStatus,
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategoryProfile,
  BatesColumn,
  BatesDependency,
  BatesDepartment,
  BatesGroup,
  BatesModelTier,
} from "@t3tools/contracts/bates";

import { msg } from "gt-react";

import {
  layoutGraph,
  readableView,
  solveYoloLineage,
  type GraphGroupInput,
  type GraphLayoutResult,
  type GraphOrientation,
  type GraphTaskInput,
  type GraphTaskState,
  type GraphYoloSummary,
  type PlacedEdge,
} from "../../../../../packages/bates-graph/src/index.ts";
import {
  projectLanes,
  sortGraphGroups,
  suggestLanes,
  type GraphGroupFilter,
  type LaneSuggestion,
  type ProjectedLanesResult,
} from "./graphLanes.ts";

export const DEFAULT_LEVEL_GAP = 90;
export const MIN_LEVEL_GAP = 30;
export const MAX_LEVEL_GAP = 240;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2.0;

export interface GraphCamera {
  readonly k: number;
  readonly x: number;
  readonly y: number;
}

export const DEFAULT_GRAPH_CAMERA: GraphCamera = {
  k: 1,
  x: 24,
  y: 24,
};

export interface CardCategoryBadge {
  readonly slug: string;
  readonly label: string;
  readonly tier: BatesModelTier | null;
  readonly hue: string | null;
}

export interface CardWorkerLeaseBadge {
  readonly agentId: string;
  readonly displayName: string;
  readonly isLive: boolean;
  readonly status: BatesAgentStatus;
  readonly leaseToken: number | null;
  readonly isHuman: boolean;
}

export interface GraphYoloHighlights extends GraphYoloSummary {
  readonly targetSet: ReadonlySet<string>;
  readonly stopBeforeSet: ReadonlySet<string>;
  readonly upstreamSet: ReadonlySet<string>;
  readonly coveredSet: ReadonlySet<string>;
  readonly activeCount: number;
}

export interface GraphViewBuildOptions {
  readonly orientation?: GraphOrientation | undefined;
  readonly levelGap?: number | undefined;
  readonly manualMode?: boolean | undefined;
  readonly manualLaneOrder?: readonly string[] | undefined;
  readonly showDone?: boolean | undefined;
  readonly expandedDoneGroups?: ReadonlySet<string> | undefined;
  readonly groupFilter?: GraphGroupFilter | undefined;
  readonly focusedTaskId?: string | null | undefined;
}

export interface GraphViewModel {
  readonly hasSnapshot: boolean;
  readonly cards: readonly BatesCardView[];
  readonly allCards: readonly BatesCardView[];
  readonly historyCards: readonly BatesCardView[];
  readonly proposedCards: readonly BatesCardView[];
  readonly tasks: readonly GraphTaskInput[];
  readonly groups: readonly GraphGroupInput[];
  readonly cardById: ReadonlyMap<string, BatesCardView>;
  readonly projection: ProjectedLanesResult;
  readonly layout: GraphLayoutResult;
  readonly yolo: GraphYoloHighlights;
  readonly suggestions: ReadonlyMap<string, LaneSuggestion>;
  readonly categoryBadges: ReadonlyMap<string, CardCategoryBadge>;
  readonly workerBadges: ReadonlyMap<string, CardWorkerLeaseBadge>;
  readonly progressDone: number;
  readonly progressTotal: number;
  readonly progressPercent: number;
  readonly doneCount: number;
  readonly hasUngroupedActive: boolean;
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function mapCardColumnToGraphState(column: BatesColumn): GraphTaskState {
  switch (column) {
    case "backlog":
      return "proposed";
    case "ready":
    case "blocked":
      return "todo";
    case "in_progress":
      return "doing";
    case "review":
      return "review";
    case "done":
    case "archived":
      return "done";
  }
}

export function isCardBlocked(card: BatesCardView): boolean {
  if (card.column === "blocked") return true;
  if (card.column === "done" || card.column === "archived" || card.column === "backlog") {
    return false;
  }
  return card.derived_blocked === true || card.blocked_by.length > 0;
}

export function cardStateLabel(card: BatesCardView): string {
  if (card.waiting_for_human) return msg("Waiting for you");
  if (isCardBlocked(card)) return msg("Blocked");
  switch (card.column) {
    case "backlog":
      return msg("Proposed");
    case "ready":
      return msg("Ready");
    case "in_progress":
      return msg("In progress");
    case "review":
      return msg("Review");
    case "blocked":
      return msg("Blocked");
    case "done":
      return msg("Done");
    case "archived":
      return msg("Archived");
  }
}

export function cardAccentColor(card: BatesCardView): string {
  if (card.waiting_for_human) return "var(--warning)";
  if (isCardBlocked(card)) return "var(--destructive)";
  switch (card.column) {
    case "ready":
      return "var(--success)";
    case "in_progress":
      return "var(--info)";
    case "review":
      return "var(--primary)";
    case "blocked":
      return "var(--destructive)";
    case "backlog":
    case "done":
    case "archived":
      return "var(--muted-foreground)";
  }
}

export function buildGraphLayoutInput(
  cards: ReadonlyArray<BatesCardView>,
  groups: ReadonlyArray<BatesGroup>,
  dependencies: ReadonlyArray<BatesDependency>,
  manualLaneOrder?: readonly string[] | undefined,
): {
  tasks: GraphTaskInput[];
  graphGroups: GraphGroupInput[];
  cardById: Map<string, BatesCardView>;
} {
  const activeCards = cards.filter((card) => card.column !== "archived");
  const cardById = new Map<string, BatesCardView>(activeCards.map((card) => [card.id, card]));

  const depsMap = new Map<string, string[]>();
  const addDep = (cardId: string, dependsOnId: string) => {
    if (cardId === dependsOnId) return;
    if (!cardById.has(cardId) || !cardById.has(dependsOnId)) return;
    const existing = depsMap.get(cardId);
    if (existing) {
      if (!existing.includes(dependsOnId)) {
        existing.push(dependsOnId);
      }
    } else {
      depsMap.set(cardId, [dependsOnId]);
    }
  };

  for (const dep of dependencies) {
    addDep(dep.card_id, dep.depends_on_id);
  }
  for (const card of activeCards) {
    for (const blockerId of card.blocked_by) {
      addDep(card.id, blockerId);
    }
  }

  const graphGroups = sortGraphGroups(groups, manualLaneOrder);

  const tasks: GraphTaskInput[] = activeCards.map((card) => ({
    id: card.id,
    displayId: card.display_id ?? card.id,
    title: card.title,
    state: mapCardColumnToGraphState(card.column),
    groupId: card.group_id ?? null,
    deps: depsMap.get(card.id) ?? [],
    manualOrder: card.manual_order ?? 0,
    yoloMode: card.yolo_mode ?? "off",
  }));

  return { tasks, graphGroups, cardById };
}

export function buildActionableTiers(cards: ReadonlyArray<BatesCardView>): string[][] {
  const askingOrReview: string[] = [];
  const doing: string[] = [];
  const readyUnblocked: string[] = [];
  const proposed: string[] = [];

  for (const card of cards) {
    if (card.waiting_for_human || card.column === "review") {
      askingOrReview.push(card.id);
    } else if (card.column === "in_progress") {
      doing.push(card.id);
    } else if (card.column === "ready" && !card.derived_blocked && card.blocked_by.length === 0) {
      readyUnblocked.push(card.id);
    } else if (card.column === "backlog") {
      proposed.push(card.id);
    }
  }

  return [askingOrReview, doing, readyUnblocked, proposed].filter((tier) => tier.length > 0);
}

export function computeYoloHighlights(
  tasks: readonly GraphTaskInput[],
  depsOf?: ReadonlyMap<string, readonly string[]>,
): GraphYoloHighlights {
  const solved = solveYoloLineage(tasks, depsOf);
  const targetSet = new Set(solved.targets);
  const stopBeforeSet = new Set(solved.stopBefore);
  const upstreamSet = new Set(solved.upstream);
  const coveredSet = new Set(solved.cover.keys());

  return {
    cover: solved.cover,
    targets: solved.targets,
    stopBefore: solved.stopBefore,
    upstream: solved.upstream,
    targetSet,
    stopBeforeSet,
    upstreamSet,
    coveredSet,
    activeCount: solved.targets.length + solved.stopBefore.length,
  };
}

export function isEdgeYoloHighlighted(edge: PlacedEdge, yolo: GraphYoloHighlights): boolean {
  if (edge.yolo === true) return true;
  return (
    yolo.coveredSet.has(edge.from) &&
    (yolo.coveredSet.has(edge.to) || yolo.stopBeforeSet.has(edge.to))
  );
}

export function resolveCardCategoryBadge(
  card: BatesCardView,
  categoriesBySlug: ReadonlyMap<string, BatesCategoryProfile>,
  departmentsById: ReadonlyMap<string, BatesDepartment>,
): CardCategoryBadge | null {
  const slug = card.category_slug ?? card.latest_attempt?.category_slug ?? null;
  if (slug) {
    const profile = categoriesBySlug.get(slug);
    return {
      slug,
      label: profile?.name ?? slug,
      tier: card.latest_attempt?.model_tier ?? profile?.default_model_tier ?? null,
      hue: profile?.hue ?? null,
    };
  }
  if (card.department) {
    const dept = departmentsById.get(card.department);
    return {
      slug: card.department,
      label: dept?.name ?? card.department,
      tier: card.latest_attempt?.model_tier ?? null,
      hue: dept?.hue ?? null,
    };
  }
  return null;
}

export function resolveCardWorkerLeaseBadge(
  card: BatesCardView,
  agentsById: ReadonlyMap<string, BatesAgentIdentity>,
): CardWorkerLeaseBadge | null {
  const activeLease = card.active_lease?.status === "active" ? card.active_lease : null;
  if (activeLease) {
    const agent = agentsById.get(activeLease.agent_id);
    return {
      agentId: activeLease.agent_id,
      displayName: agent?.display_name ?? activeLease.agent_id,
      isLive: true,
      status: agent?.status ?? "working",
      leaseToken: activeLease.lease_token,
      isHuman: false,
    };
  }

  if (
    card.latest_attempt &&
    (card.latest_attempt.status === "running" || card.latest_attempt.status === "verifying")
  ) {
    const agent = agentsById.get(card.latest_attempt.agent_id);
    return {
      agentId: card.latest_attempt.agent_id,
      displayName: agent?.display_name ?? card.latest_attempt.agent_id,
      isLive: true,
      status: agent?.status ?? "working",
      leaseToken: card.latest_attempt.lease_token,
      isHuman: false,
    };
  }

  if (card.started_by) {
    const isHuman = card.started_by === "human";
    const agent = isHuman ? undefined : agentsById.get(card.started_by);
    return {
      agentId: card.started_by,
      displayName: isHuman ? msg("Human") : (agent?.display_name ?? card.started_by),
      isLive: false,
      status: agent?.status ?? "idle",
      leaseToken: null,
      isHuman,
    };
  }

  return null;
}

export function clampCamera(camera: GraphCamera): GraphCamera {
  return {
    k: clampNumber(camera.k, MIN_ZOOM, MAX_ZOOM),
    x: Number.isFinite(camera.x) ? camera.x : DEFAULT_GRAPH_CAMERA.x,
    y: Number.isFinite(camera.y) ? camera.y : DEFAULT_GRAPH_CAMERA.y,
  };
}

export function panCameraBy(camera: GraphCamera, dx: number, dy: number): GraphCamera {
  return clampCamera({
    ...camera,
    x: camera.x + dx,
    y: camera.y + dy,
  });
}

export function zoomCameraAtPoint(
  camera: GraphCamera,
  factorOrNextK: number,
  anchorX: number,
  anchorY: number,
  isFactor = true,
): GraphCamera {
  const targetK = isFactor ? camera.k * factorOrNextK : factorOrNextK;
  const nextK = clampNumber(targetK, MIN_ZOOM, MAX_ZOOM);
  const safeK = camera.k > 0 ? camera.k : 1;
  const gx = (anchorX - camera.x) / safeK;
  const gy = (anchorY - camera.y) / safeK;
  return clampCamera({
    k: nextK,
    x: anchorX - gx * nextK,
    y: anchorY - gy * nextK,
  });
}

export function computeFitCamera(
  viewport: { readonly width: number; readonly height: number },
  layout: Pick<GraphLayoutResult, "width" | "height">,
  pad = 28,
): GraphCamera {
  if (viewport.width <= 0 || viewport.height <= 0 || layout.width <= 0 || layout.height <= 0) {
    return DEFAULT_GRAPH_CAMERA;
  }
  const availW = Math.max(120, viewport.width - pad * 2);
  const availH = Math.max(120, viewport.height - pad * 2);
  const k = clampNumber(Math.min(availW / layout.width, availH / layout.height), MIN_ZOOM, 1.15);
  const x = (viewport.width - layout.width * k) / 2;
  const y = (viewport.height - layout.height * k) / 2;
  return clampCamera({ k, x, y });
}

export function computeFocusCamera(
  viewport: { readonly width: number; readonly height: number },
  layout: GraphLayoutResult,
  cards: ReadonlyArray<BatesCardView>,
  readableMinZoom = 0.65,
): GraphCamera {
  if (viewport.width <= 0 || viewport.height <= 0 || layout.width <= 0 || layout.height <= 0) {
    return DEFAULT_GRAPH_CAMERA;
  }
  const pad = 20;
  const tiers = buildActionableTiers(cards);
  const view = readableView(
    {
      left: pad,
      top: pad,
      right: Math.max(pad + 1, viewport.width - pad),
      bottom: Math.max(pad + 1, viewport.height - pad),
    },
    layout,
    tiers,
    readableMinZoom,
  );
  return clampCamera(view);
}

const EMPTY_PROJECTION: ProjectedLanesResult = {
  visible: [],
  stubs: [],
  allTasks: [],
  filteredGroups: [],
};

const EMPTY_LAYOUT: GraphLayoutResult = {
  pos: new Map(),
  lanes: [],
  width: 0,
  height: 0,
  depsOf: new Map(),
  vertical: false,
  edges: [],
  stubs: [],
  cross: 0,
};

const EMPTY_YOLO: GraphYoloHighlights = {
  cover: new Map(),
  targets: [],
  stopBefore: [],
  upstream: [],
  targetSet: new Set(),
  stopBeforeSet: new Set(),
  upstreamSet: new Set(),
  coveredSet: new Set(),
  activeCount: 0,
};

/**
 * Converts `BatesBoardStoreState` (respecting active `state.filters`) into a complete
 * graph view model with `@t3tools/bates-graph` layout, done stubs, YOLO lineage,
 * advisory lane suggestions, and category/worker-lease metadata badges.
 */
export function buildGraphViewModel(
  boardState: BatesBoardStoreState,
  options: GraphViewBuildOptions = {},
): GraphViewModel {
  const snapshot: BatesBoardSnapshot | null = boardState.snapshot;
  if (!snapshot) {
    return {
      hasSnapshot: false,
      cards: [],
      allCards: [],
      historyCards: [],
      proposedCards: [],
      tasks: [],
      groups: [],
      cardById: new Map(),
      projection: EMPTY_PROJECTION,
      layout: EMPTY_LAYOUT,
      yolo: EMPTY_YOLO,
      suggestions: new Map(),
      categoryBadges: new Map(),
      workerBadges: new Map(),
      progressDone: 0,
      progressTotal: 0,
      progressPercent: 0,
      doneCount: 0,
      hasUngroupedActive: false,
    };
  }

  const orientation = options.orientation ?? "horizontal";
  const levelGap = clampNumber(options.levelGap ?? DEFAULT_LEVEL_GAP, MIN_LEVEL_GAP, MAX_LEVEL_GAP);
  const manualMode = options.manualMode ?? false;
  const showDone = options.showDone ?? true;
  const expandedDoneGroups = options.expandedDoneGroups ?? new Set<string>();
  const groupFilter: GraphGroupFilter =
    options.groupFilter !== undefined
      ? options.groupFilter
      : boardState.filters.groupId !== null
        ? boardState.filters.groupId
        : "all";
  const focusedTaskId = options.focusedTaskId ?? boardState.selectedCardId;

  const filteredCards = selectFilteredBatesCards(boardState);
  const { tasks, graphGroups, cardById } = buildGraphLayoutInput(
    filteredCards,
    snapshot.groups,
    snapshot.dependencies,
    manualMode ? options.manualLaneOrder : undefined,
  );

  const projection = projectLanes(tasks, graphGroups, {
    groupFilter,
    expandedDoneGroups,
    showDone,
    keepTaskId: focusedTaskId,
  });

  const normalizedGroupFilter = groupFilter === "all" ? undefined : groupFilter;

  const layout = layoutGraph(projection.visible, graphGroups, {
    allTasks: projection.allTasks,
    stubs: projection.stubs,
    emptyLanes: manualMode,
    orientation,
    levelGap,
    manualMode,
    showDone,
    expandedDoneGroups,
    groupFilter: normalizedGroupFilter,
    focusedTaskId,
  });

  const yolo = computeYoloHighlights(projection.allTasks, layout.depsOf);
  const suggestions = suggestLanes(tasks, graphGroups);

  const categoriesBySlug = new Map(snapshot.categories.map((cat) => [cat.slug, cat]));
  const departmentsById = new Map(snapshot.departments.map((dept) => [dept.id, dept]));
  const agentsById = new Map(snapshot.agents.map((agent) => [agent.id, agent]));

  const categoryBadges = new Map<string, CardCategoryBadge>();
  const workerBadges = new Map<string, CardWorkerLeaseBadge>();
  for (const card of filteredCards) {
    const catBadge = resolveCardCategoryBadge(card, categoriesBySlug, departmentsById);
    if (catBadge) categoryBadges.set(card.id, catBadge);
    const workerBadge = resolveCardWorkerLeaseBadge(card, agentsById);
    if (workerBadge) workerBadges.set(card.id, workerBadge);
  }

  const historyCards = snapshot.cards.filter((card) => card.column === "done");
  const proposedCards = filteredCards.filter((card) => card.column === "backlog");
  const progressTotal = projection.allTasks.length;
  const progressDone = projection.allTasks.filter((task) => task.state === "done").length;
  const progressPercent = progressTotal > 0 ? Math.round((progressDone / progressTotal) * 100) : 0;
  const doneCount = filteredCards.filter((card) => card.column === "done").length;
  const knownGroupIds = new Set(graphGroups.map((g) => g.id));
  const hasUngroupedActive = filteredCards.some(
    (card) =>
      card.column !== "archived" &&
      card.column !== "done" &&
      (!card.group_id || !knownGroupIds.has(card.group_id)),
  );

  return {
    hasSnapshot: true,
    cards: filteredCards,
    allCards: snapshot.cards,
    historyCards,
    proposedCards,
    tasks,
    groups: graphGroups,
    cardById,
    projection,
    layout,
    yolo,
    suggestions,
    categoryBadges,
    workerBadges,
    progressDone,
    progressTotal,
    progressPercent,
    doneCount,
    hasUngroupedActive,
  };
}
