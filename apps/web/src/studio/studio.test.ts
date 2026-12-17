import type {
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategorySlug,
} from "@t3tools/contracts/bates";
import { describe, expect, it } from "vite-plus/test";
import {
  BATES_CATEGORY_ROOMS,
  BATES_STUDIO_CATEGORIES,
  type IsoCanvasContext,
  StudioSimulation,
  buildIsoWalkableGrid,
  computeCategoryRoomOccupancy,
  createDefaultIsoStudioLayout,
  createDefaultIsoStudioProps,
  findGridPathAStar,
  gridToIso,
  isTileWalkable,
  isoToGrid,
  renderStudioSceneWithActors,
  resolveBatesCategorySlug,
} from "./index";

const FIXED_NOW_MS = Date.parse("2026-12-17T16:00:00.000Z");

function makeRecordingIsoContext() {
  const rects: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }> = [];
  const ctx: IsoCanvasContext = {
    fillStyle: "",
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push({
        x,
        y,
        w,
        h,
        fillStyle: typeof this.fillStyle === "string" ? this.fillStyle : "",
      });
    },
  };
  return { ctx, rects };
}

function makeTestCard(
  id: string,
  categorySlug: BatesCategorySlug,
  agentId: string | null,
  column: BatesCardView["column"] = "in_progress",
): BatesCardView {
  return {
    id,
    title: `Task ${id}`,
    description: "Test card",
    column,
    kanvas_state: column === "done" ? "done" : column === "blocked" ? "blocked" : "doing",
    priority: "P1",
    rank: "a0",
    department: categorySlug,
    category_slug: categorySlug,
    repo: null,
    branch: null,
    worktree_path: null,
    pr_url: null,
    target_release: null,
    semver_bump: "none",
    version: 1,
    reclaim_count: 0,
    max_reclaims: 3,
    tags: [],
    metadata_json: "{}",
    created_at: "2026-12-17T15:00:00.000Z",
    updated_at: "2026-12-17T15:30:00.000Z",
    blocked_by: [],
    blocks: [],
    active_lease: agentId
      ? {
          id: `lease-${id}`,
          card_id: id,
          agent_id: agentId,
          session_id: `sess-${id}`,
          lease_token: 1,
          lease_expires_at: "2026-12-17T16:30:00.000Z",
          last_heartbeat_at: "2026-12-17T15:59:00.000Z",
          latest_artifact_id: null,
          status: "active",
          created_at: "2026-12-17T15:30:00.000Z",
        }
      : null,
    latest_receipt: null,
    notes_count: 0,
    latest_attempt: null,
    latest_verification: null,
  };
}

function makeTestSnapshot(cards: readonly BatesCardView[]): BatesBoardSnapshot {
  return {
    project_path: "/Users/walter/Projects/bates-code",
    board_meta: {
      id: "bates-test",
      name: "bates-code",
      description: "Test board",
      config_json: "{}",
      created_at: "2026-12-17T15:00:00.000Z",
      updated_at: "2026-12-17T15:00:00.000Z",
    },
    counts: {
      backlog: 0,
      ready: 0,
      in_progress: cards.length,
      review: 0,
      blocked: 0,
      done: 0,
      archived: 0,
    },
    groups: [],
    cards,
    dependencies: [],
    departments: [],
    categories: [],
    agents: [],
    decisions: [],
    releases: [],
    active_runs: [],
    integration_queue: [],
    ready_count: 0,
    latest_event_seq: 1,
    snapshot_at: "2026-12-17T16:00:00.000Z",
  };
}

describe("2:1 isometric projection", () => {
  it("projects integer tiles along 2:1 dimetric axes and round-trips back via isoToGrid", () => {
    const originX = 320;
    const originY = 140;

    const pt0 = gridToIso(0, 0, 0, originX, originY);
    expect(pt0).toEqual({ sx: 320, sy: 140 });

    const stepX = gridToIso(1, 0, 0, originX, originY);
    const stepY = gridToIso(0, 1, 0, originX, originY);
    expect(stepX).toEqual({ sx: 336, sy: 148 });
    expect(stepY).toEqual({ sx: 304, sy: 148 });

    const elevated = gridToIso(4.25, 7.5, 18, originX, originY);
    const roundTrip = isoToGrid(elevated.sx, elevated.sy, originX, originY, 18);
    expect(roundTrip.gx).toBeCloseTo(4.25, 5);
    expect(roundTrip.gy).toBeCloseTo(7.5, 5);
    expect(roundTrip.tileX).toBe(4);
    expect(roundTrip.tileY).toBe(7);
  });

  it("recovers cleanly to origin when non-finite inputs are passed", () => {
    expect(gridToIso(Number.NaN, 2, 0, 100, 100)).toEqual({ sx: 0, sy: 0 });
    expect(isoToGrid(Number.POSITIVE_INFINITY, 10, 100, 100)).toEqual({
      gx: 0,
      gy: 0,
      tileX: 0,
      tileY: 0,
    });
  });
});

describe("A* grid pathfinding", () => {
  it("routes around solid workstations and never steps into blocked prop footprints", () => {
    const layout = createDefaultIsoStudioLayout();
    const props = createDefaultIsoStudioProps();
    const grid = buildIsoWalkableGrid(layout, props);

    const start = { x: 1, y: 4 };
    const goal = { x: 15, y: 10 };
    const path = findGridPathAStar(grid, start, goal);

    expect(path.length).toBeGreaterThan(10);
    expect(path[0]).toEqual(start);
    expect(path[path.length - 1]).toEqual(goal);

    for (let i = 1; i < path.length; i += 1) {
      const prev = path[i - 1];
      const curr = path[i];
      if (!prev || !curr) continue;
      const manhattan = Math.abs(curr.x - prev.x) + Math.abs(curr.y - prev.y);
      expect(manhattan).toBe(1);
      expect(isTileWalkable(grid, curr.x, curr.y)).toBe(true);
    }
  });
});

describe("Bates 7-category room mapping and ephemeral worker leases", () => {
  it("covers all 7 canonical Bates categories with distinct room seats and zones", () => {
    expect(BATES_STUDIO_CATEGORIES).toEqual([
      "researcher",
      "architect",
      "coder",
      "ui-designer",
      "qa-verifier",
      "unslop-reviewer",
      "docs-release",
    ]);

    const seatIds = new Set(
      BATES_STUDIO_CATEGORIES.map((slug) => BATES_CATEGORY_ROOMS[slug].seatId),
    );
    expect(seatIds.size).toBe(7);
  });

  it("maps agent/card identifiers onto canonical Bates category slugs", () => {
    expect(resolveBatesCategorySlug({ agentId: "qa-verifier-q1" })).toBe("qa-verifier");
    expect(resolveBatesCategorySlug({ agentId: "unslop-reviewer-u2" })).toBe("unslop-reviewer");
    expect(resolveBatesCategorySlug({ departmentId: "sound" })).toBe("architect");
    expect(resolveBatesCategorySlug({ categorySlug: "ui-designer" })).toBe("ui-designer");
  });

  it("synthesizes ephemeral worker actors from active card leases and computes room occupancy", () => {
    const cards = [
      makeTestCard("C-1", "researcher", "researcher-r1"),
      makeTestCard("C-2", "ui-designer", "ui-designer-u1"),
      makeTestCard("C-3", "docs-release", "docs-release-d1"),
    ];
    const snapshot = makeTestSnapshot(cards);

    const sim = new StudioSimulation(createDefaultIsoStudioLayout(), createDefaultIsoStudioProps());
    sim.syncBoardSnapshot({ ...snapshot, nowMs: FIXED_NOW_MS });

    const actors = sim.getActors();
    expect(actors).toHaveLength(3);
    expect(actors.every((actor) => actor.isEphemeralLease)).toBe(true);
    expect(sim.getActor("ui-designer-u1")?.seatId).toBe(BATES_CATEGORY_ROOMS["ui-designer"].seatId);

    const occupancy = computeCategoryRoomOccupancy(actors, cards);
    expect(occupancy).toHaveLength(7);
    const uiRoom = occupancy.find((r) => r.slug === "ui-designer");
    expect(uiRoom?.activeActors).toHaveLength(1);
    expect(uiRoom?.ephemeralCount).toBe(1);
    expect(uiRoom?.activeCards).toHaveLength(1);
  });

  it("renders the isometric diorama and emits actor hit targets without DOM globals", () => {
    const cards = [makeTestCard("UI-05", "ui-designer", "ui-designer-ui-05")];
    const sim = new StudioSimulation(createDefaultIsoStudioLayout(), createDefaultIsoStudioProps());
    sim.syncBoardSnapshot({ ...makeTestSnapshot(cards), nowMs: FIXED_NOW_MS });

    const { ctx, rects } = makeRecordingIsoContext();
    const result = renderStudioSceneWithActors(ctx, {
      layout: sim.getLayout(),
      props: sim.getProps(),
      actors: sim.getActors(),
      hour: 14,
      tick: 12,
      scale: 1,
    });

    expect(rects.length).toBeGreaterThan(50);
    const actorHit = result.hitTargets.find(
      (target) => target.kind === "actor" && target.agentId === "ui-designer-ui-05",
    );
    expect(actorHit).toBeDefined();
    expect(actorHit?.categorySlug).toBe("ui-designer");
    expect(actorHit?.cardId).toBe("UI-05");
  });
});
