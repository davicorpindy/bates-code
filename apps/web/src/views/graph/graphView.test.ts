import {
  computeBatesColumnCounts,
  createBatesBoardStore,
} from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesAgentIdentity,
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategoryProfile,
  BatesDependency,
  BatesGroup,
} from "@t3tools/contracts/bates";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_GRAPH_CAMERA,
  MAX_ZOOM,
  MIN_ZOOM,
  buildGraphViewModel,
  computeFitCamera,
  computeFocusCamera,
  isEdgeYoloHighlighted,
  panCameraBy,
  projectLanes,
  sortGraphGroups,
  suggestLanes,
  toggleDoneStubGroup,
  zoomCameraAtPoint,
} from "./index.ts";

const NOW = "2026-12-17T16:00:00.000Z";

function makeGroup(
  id: string,
  name: string,
  position: number,
  color: string | null = null,
): BatesGroup {
  return {
    id,
    name,
    prefix: id.toUpperCase().slice(0, 6),
    color,
    position,
    next_seq: 1,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeCard(
  id: string,
  title: string,
  column: BatesCardView["column"],
  overrides: Partial<BatesCardView> = {},
): BatesCardView {
  return {
    id,
    display_id: overrides.display_id ?? id,
    title,
    description: overrides.description ?? `${title} description`,
    column,
    priority: overrides.priority ?? "P1",
    rank: overrides.rank ?? "a0",
    department: overrides.department ?? "frontend",
    category_slug: overrides.category_slug ?? "coder",
    repo: "/Users/walter/Projects/bates-code",
    branch: null,
    worktree_path: null,
    pr_url: null,
    target_release: null,
    semver_bump: "none",
    version: 1,
    reclaim_count: 0,
    max_reclaims: 3,
    tags: overrides.tags ?? [],
    metadata_json: "{}",
    group_id: overrides.group_id ?? null,
    manual_order: overrides.manual_order ?? 0,
    yolo_mode: overrides.yolo_mode ?? "off",
    waiting_for_human: overrides.waiting_for_human ?? false,
    derived_blocked: overrides.derived_blocked ?? false,
    started_by: overrides.started_by ?? null,
    created_at: NOW,
    updated_at: NOW,
    kanvas_state:
      column === "backlog"
        ? "proposed"
        : column === "in_progress"
          ? "doing"
          : column === "review"
            ? "review"
            : column === "done"
              ? "done"
              : column === "blocked"
                ? "blocked"
                : "todo",
    blocked_by: overrides.blocked_by ?? [],
    blocks: overrides.blocks ?? [],
    active_lease: overrides.active_lease ?? null,
    notes_count: 0,
    ...overrides,
  };
}

function makeCategory(
  slug: BatesCategoryProfile["slug"],
  default_model_tier: BatesCategoryProfile["default_model_tier"],
  hue: string,
): BatesCategoryProfile {
  return {
    slug,
    name: slug,
    description: `${slug} profile`,
    hue,
    pstack_skills: [],
    compression_style: "both",
    isolation_mode: "git_worktree",
    verification_oracle: {
      kind: "command",
      commands: ["vp test"],
      require_fresh_verifier: false,
    },
    default_model_tier,
    wip_limit: 2,
    budget_cap_usd: null,
    room_zone: { x: 0, y: 0, width: 100, height: 100 },
  };
}

function makeAgent(
  id: string,
  display_name: string,
  current_card_id: string | null,
): BatesAgentIdentity {
  return {
    id,
    display_name,
    department_id: "frontend",
    seat_id: null,
    avatar_seed: id,
    avatar_config_json: "{}",
    status: current_card_id ? "working" : "idle",
    current_card_id,
    latest_artifact_id: null,
    last_seen_at: NOW,
    role: "subagent",
    harness: "antigravity",
  };
}

function makeSnapshot(
  cards: readonly BatesCardView[],
  groups: readonly BatesGroup[],
  dependencies: readonly BatesDependency[],
): BatesBoardSnapshot {
  return {
    project_path: "/Users/walter/Projects/bates-code",
    board_meta: null,
    counts: computeBatesColumnCounts(cards),
    groups: [...groups],
    cards: [...cards],
    dependencies: [...dependencies],
    departments: [],
    categories: [
      makeCategory("coder", "cheap", "#3b82f6"),
      makeCategory("ui-designer", "pro", "#a855f7"),
    ],
    agents: [makeAgent("coder-ui-02", "Ezra", "c4")],
    decisions: [],
    releases: [],
    active_runs: [],
    integration_queue: [],
    ready_count: cards.filter((c) => c.column === "ready").length,
    latest_event_seq: 12,
    snapshot_at: NOW,
  };
}

describe("graphView adapters and layout logic", () => {
  it("handles null snapshot safely", () => {
    const store = createBatesBoardStore();
    const model = buildGraphViewModel(store.getState());
    expect(model.hasSnapshot).toBe(false);
    expect(model.tasks).toHaveLength(0);
    expect(model.layout.pos.size).toBe(0);
    expect(model.layout.lanes).toHaveLength(0);
    expect(model.progressPercent).toBe(0);
  });

  it("sorts lanes canonically by position then id and applies manual order overrides", () => {
    const groups = [
      makeGroup("g_b", "Backend", 2, null),
      makeGroup("g_a2", "Alpha Two", 1, "#10b981"),
      makeGroup("g_a1", "Alpha One", 1, null),
    ];

    const canonical = sortGraphGroups(groups);
    expect(canonical.map((g) => g.id)).toEqual(["g_a1", "g_a2", "g_b"]);
    expect(canonical[0]?.color).toBeDefined();
    expect(canonical[1]?.color).toBe("#10b981");

    const reordered = sortGraphGroups(groups, ["g_b", "g_a1"]);
    expect(reordered.map((g) => g.id)).toEqual(["g_b", "g_a1", "g_a2"]);
    expect(reordered[0]?.color).toBe(canonical[2]?.color);
  });

  it("projects layout in horizontal and vertical orientations with category/tier and active-lease badges", () => {
    const groups = [makeGroup("ui", "UI", 1), makeGroup("core", "Core", 0)];
    const cards = [
      makeCard("c1", "Core Schema", "done", { group_id: "core", display_id: "CR-01" }),
      makeCard("c2", "Graph Canvas", "in_progress", {
        group_id: "ui",
        display_id: "UI-02",
        category_slug: "ui-designer",
        active_lease: {
          id: "lease_1",
          card_id: "c2",
          agent_id: "coder-ui-02",
          session_id: "sess_1",
          lease_token: 13,
          lease_expires_at: NOW,
          last_heartbeat_at: NOW,
          latest_artifact_id: null,
          status: "active",
          created_at: NOW,
        },
      }),
      makeCard("c3", "Board Host", "blocked", {
        group_id: "ui",
        display_id: "UI-03",
        blocked_by: ["c2"],
      }),
    ];
    const deps: BatesDependency[] = [
      { card_id: "c2", depends_on_id: "c1", created_at: NOW },
      { card_id: "c3", depends_on_id: "c2", created_at: NOW },
    ];

    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot(cards, groups, deps));

    const horiz = buildGraphViewModel(store.getState(), { orientation: "horizontal" });
    expect(horiz.hasSnapshot).toBe(true);
    expect(horiz.layout.vertical).toBe(false);
    expect(horiz.layout.lanes.map((l) => l.id)).toEqual(["core", "ui"]);
    expect(horiz.layout.pos.has("c1")).toBe(true);
    expect(horiz.layout.pos.has("c2")).toBe(true);
    expect(horiz.layout.pos.has("c3")).toBe(true);
    expect(horiz.layout.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["c1>c2", "c2>c3"]);

    const c2X = horiz.layout.pos.get("c2")?.x ?? 0;
    const c3X = horiz.layout.pos.get("c3")?.x ?? 0;
    expect(c3X).toBeGreaterThan(c2X);

    const vert = buildGraphViewModel(store.getState(), { orientation: "vertical" });
    expect(vert.layout.vertical).toBe(true);
    const vc2Y = vert.layout.pos.get("c2")?.y ?? 0;
    const vc3Y = vert.layout.pos.get("c3")?.y ?? 0;
    expect(vc3Y).toBeGreaterThan(vc2Y);

    expect(horiz.categoryBadges.get("c2")).toEqual({
      slug: "ui-designer",
      label: "ui-designer",
      tier: "pro",
      hue: "#a855f7",
    });
    expect(horiz.workerBadges.get("c2")).toEqual({
      agentId: "coder-ui-02",
      displayName: "Ezra",
      isLive: true,
      status: "working",
      leaseToken: 13,
      isHuman: false,
    });
  });

  it("folds >= 3 done cards per lane into stubs, expands on toggle, and hides done when showDone is false", () => {
    const groups = [makeGroup("ui", "UI", 0)];
    const cards = [
      makeCard("d1", "Done 1", "done", { group_id: "ui" }),
      makeCard("d2", "Done 2", "done", { group_id: "ui" }),
      makeCard("d3", "Done 3", "done", { group_id: "ui" }),
      makeCard("a1", "Active 1", "ready", { group_id: "ui" }),
    ];
    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot(cards, groups, []));

    const foldedModel = buildGraphViewModel(store.getState(), { showDone: true });
    expect(foldedModel.layout.stubs).toHaveLength(1);
    expect(foldedModel.layout.stubs[0]?.folded).toEqual(["d1", "d2", "d3"]);
    expect(foldedModel.layout.pos.has("d1")).toBe(false);
    expect(foldedModel.layout.pos.has("a1")).toBe(true);

    const expandedSet = toggleDoneStubGroup(new Set(), "ui");
    expect(expandedSet.has("ui")).toBe(true);
    const expandedModel = buildGraphViewModel(store.getState(), {
      showDone: true,
      expandedDoneGroups: expandedSet,
    });
    expect(expandedModel.layout.stubs[0]?.open).toBe(true);
    expect(expandedModel.layout.stubs[0]?.folded).toEqual([]);
    expect(expandedModel.layout.pos.has("d1")).toBe(true);
    expect(expandedModel.layout.pos.has("d2")).toBe(true);
    expect(expandedModel.layout.pos.has("d3")).toBe(true);

    const hiddenDoneModel = buildGraphViewModel(store.getState(), { showDone: false });
    expect(hiddenDoneModel.layout.stubs).toHaveLength(0);
    expect(hiddenDoneModel.layout.pos.has("d1")).toBe(false);
    expect(hiddenDoneModel.layout.pos.has("a1")).toBe(true);
  });

  it("highlights YOLO lineage chains and respects yolo_before stop barriers", () => {
    const groups = [makeGroup("core", "Core", 0)];
    const cards = [
      makeCard("y1", "Step 1", "ready", { group_id: "core" }),
      makeCard("y2", "Stop Gate", "ready", { group_id: "core", yolo_mode: "yolo_before" }),
      makeCard("y3", "Step 3", "in_progress", { group_id: "core" }),
      makeCard("y4", "YOLO Target", "ready", { group_id: "core", yolo_mode: "yolo" }),
      makeCard("y5", "Unrelated", "ready", { group_id: "core" }),
    ];
    const deps: BatesDependency[] = [
      { card_id: "y2", depends_on_id: "y1", created_at: NOW },
      { card_id: "y3", depends_on_id: "y2", created_at: NOW },
      { card_id: "y4", depends_on_id: "y3", created_at: NOW },
    ];
    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot(cards, groups, deps));

    const model = buildGraphViewModel(store.getState());
    expect(model.yolo.targets).toEqual(["y4"]);
    expect(model.yolo.stopBefore).toEqual(["y2"]);
    expect(model.yolo.coveredSet.has("y4")).toBe(true);
    expect(model.yolo.coveredSet.has("y3")).toBe(true);
    expect(model.yolo.coveredSet.has("y1")).toBe(true);
    expect(model.yolo.coveredSet.has("y2")).toBe(false);
    expect(model.yolo.coveredSet.has("y5")).toBe(false);
    expect(model.yolo.activeCount).toBe(2);

    const edgeY3ToY4 = model.layout.edges.find((e) => e.from === "y3" && e.to === "y4");
    expect(edgeY3ToY4).toBeDefined();
    if (edgeY3ToY4) {
      expect(isEdgeYoloHighlighted(edgeY3ToY4, model.yolo)).toBe(true);
    }
  });

  it("integrates BatesBoardStore filters (search, priority, blockedOnly, groupId) and lane suggestions", () => {
    const groups = [makeGroup("ui", "Frontend", 0), makeGroup("be", "Backend", 1)];
    const cards = [
      makeCard("f1", "Navbar", "ready", { group_id: "ui", priority: "P0" }),
      makeCard("f2", "Graph View", "blocked", {
        group_id: "ui",
        priority: "P1",
        blocked_by: ["f1"],
      }),
      makeCard("b1", "SQLite Store", "in_progress", {
        group_id: "be",
        department: "backend",
        priority: "P2",
      }),
      makeCard("u1", "Frontend Polish", "ready", { group_id: null, priority: "P1" }),
    ];
    const deps: BatesDependency[] = [{ card_id: "f2", depends_on_id: "f1", created_at: NOW }];

    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot(cards, groups, deps));

    const unfiltered = buildGraphViewModel(store.getState());
    expect(unfiltered.suggestions.get("u1")?.group.id).toBe("ui");
    expect(suggestLanes(unfiltered.tasks, unfiltered.groups).get("u1")?.group.id).toBe("ui");

    store.setFilters({ search: "Graph" });
    const searchFiltered = buildGraphViewModel(store.getState());
    expect([...searchFiltered.layout.pos.keys()]).toEqual(["f2"]);
    expect(searchFiltered.layout.edges).toHaveLength(0);

    store.resetFilters();
    store.setFilters({ blockedOnly: true });
    const blockedFiltered = buildGraphViewModel(store.getState());
    expect([...blockedFiltered.layout.pos.keys()]).toEqual(["f2"]);

    store.resetFilters();
    store.setFilters({ priorities: ["P0", "P2"] });
    const priorityFiltered = buildGraphViewModel(store.getState());
    expect(new Set(priorityFiltered.layout.pos.keys())).toEqual(new Set(["f1", "b1"]));

    const projected = projectLanes(unfiltered.tasks, unfiltered.groups, { groupFilter: "be" });
    expect(projected.visible.map((t) => t.id)).toEqual(["b1"]);
    expect(projected.filteredGroups.map((g) => g.id)).toEqual(["be"]);
  });

  it("computes clamped pan, zoom-at-point, fit, and focus camera transforms", () => {
    const zoomedIn = zoomCameraAtPoint(DEFAULT_GRAPH_CAMERA, 10, 200, 100);
    expect(zoomedIn.k).toBe(MAX_ZOOM);

    const zoomedOut = zoomCameraAtPoint(DEFAULT_GRAPH_CAMERA, 0.01, 200, 100);
    expect(zoomedOut.k).toBe(MIN_ZOOM);

    const panned = panCameraBy({ k: 1, x: 10, y: 20 }, -5, 15);
    expect(panned).toEqual({ k: 1, x: 5, y: 35 });

    const groups = [makeGroup("ui", "UI", 0)];
    const cards = [makeCard("c1", "Node 1", "in_progress", { group_id: "ui" })];
    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot(cards, groups, []));
    const model = buildGraphViewModel(store.getState());

    const fit = computeFitCamera({ width: 1200, height: 800 }, model.layout);
    expect(fit.k).toBeGreaterThanOrEqual(MIN_ZOOM);
    expect(fit.k).toBeLessThanOrEqual(1.15);

    const focus = computeFocusCamera({ width: 1200, height: 800 }, model.layout, model.cards);
    expect(focus.k).toBeGreaterThanOrEqual(0.65);
    expect(focus.k).toBeLessThanOrEqual(1);
  });
});
