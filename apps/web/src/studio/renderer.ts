/**
 * Core isometric studio simulation & Painter's-Algorithm diorama compositor
 * bound to `@t3tools/contracts/bates` cards, categories, agents, and ephemeral leases.
 */

import type {
  BatesAgentIdentity,
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategorySlug,
  BatesEvent,
  BatesLease,
  BatesRelease,
  BatesRoomZone,
  BatesRunAttempt,
} from "@t3tools/contracts/bates";
import {
  type AvatarConfig,
  type AvatarDirection,
  type AvatarState,
  type ResolvedAvatarConfig,
  composeAvatarConfig,
} from "./avatar-composer";
import { assignCrewNames, resolveDisplayName, resolveRoleLabel } from "./identity";
import {
  ISO_AVATAR_HEIGHT,
  ISO_AVATAR_WIDTH,
  type IsoAvatarRenderOptions,
  cardinalToIsoDirection,
  renderIsoAvatarFrame,
} from "./iso-avatars";
import {
  type IsoCanvasContext,
  computeIsoDepthKey,
  drawIsoDiamond,
  gridToIso,
  isoToGrid,
} from "./iso-math";
import {
  ISO_PROP_CATALOG,
  getIsoPropDepthKeys,
  getIsoSeatAnchor,
  renderIsoPropBack,
  renderIsoPropFront,
  renderIsoPropShadow,
} from "./iso-props";
import {
  BATES_CATEGORY_ROOMS,
  type IsoPartitionSegment,
  type IsoRoomMetrics,
  type IsoStudioLayout,
  STUDIO_DESKS,
  createDefaultIsoStudioLayout,
  getDefaultIsoRoomMetrics,
  renderIsoDioramaShell,
  renderIsoLightingLayer,
  renderIsoPartitionSegment,
  resolveCategoryRoomSpec,
} from "./iso-room";
import {
  BATES_STUDIO_CATEGORIES,
  type PixelBounds,
  STUDIO_PALETTE,
  type StudioDepartmentId,
  type TimeOfDayLighting,
  drawPixelRect,
  getTimeOfDayLighting,
  hexWithAlpha,
  mapCategoryToStudioDepartment,
  measurePixelTextWidth,
  renderPixelText,
  resolveBatesCategorySlug,
} from "./palette";
import {
  type GridPoint,
  buildIsoWalkableGrid,
  computeDirection,
  findGridPath,
  interpolateActorPosition,
  isTileWalkable,
  resolveIsoPropApproachTile,
} from "./pathfinding";
import type { PropType } from "./props-catalog";
import type { StudioPropPlacement } from "./room-art";

export type StudioActivityMode =
  | "desk_work"
  | "coffee_break"
  | "fridge_visit"
  | "water_cooler"
  | "lounge_rest"
  | "qa_bench"
  | "art_easel"
  | "sound_booth"
  | "celebrating"
  | "blocked_wait"
  | "roaming";

export interface StudioActorState {
  readonly agentId: string;
  readonly displayName: string;
  readonly categorySlug: BatesCategorySlug;
  readonly departmentId: StudioDepartmentId;
  readonly isEphemeralLease: boolean;
  readonly leaseExpiresAt: string | null;
  readonly seatId: string | null;
  readonly status: BatesAgentIdentity["status"];
  readonly currentCardId: string | null;
  readonly currentCardTitle: string | null;
  readonly currentCardStatus: string | null;
  readonly currentAction: string | null;
  readonly avatarConfig: ResolvedAvatarConfig;
  readonly position: GridPoint;
  readonly path: readonly GridPoint[];
  readonly pathIndex: number;
  readonly moveProgress: number;
  readonly direction: AvatarDirection;
  readonly animState: AvatarState;
  readonly activityMode: StudioActivityMode;
  readonly targetPropId: string | null;
  readonly activityTicksRemaining: number;
  readonly stepCount: number;
  readonly seated: boolean;
}

export interface StudioHitTarget {
  readonly kind: "actor" | "prop";
  readonly id: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly agentId?: string;
  readonly categorySlug?: BatesCategorySlug;
  readonly cardId?: string | null;
  readonly cardTitle?: string | null;
  readonly leaseExpiresAt?: string | null;
  readonly isEphemeralLease?: boolean;
  readonly propType?: PropType;
}

export interface CategoryRoomOccupancy {
  readonly slug: BatesCategorySlug;
  readonly label: string;
  readonly shortLabel: string;
  readonly departmentId: StudioDepartmentId;
  readonly accentColor: string;
  readonly seatId: string;
  readonly activeActors: readonly StudioActorState[];
  readonly activeCards: readonly BatesCardView[];
  readonly ephemeralCount: number;
}

export interface StudioSyncInput {
  readonly agents?: readonly BatesAgentIdentity[] | undefined;
  readonly cards?: readonly BatesCardView[] | undefined;
  readonly activeRuns?: readonly BatesRunAttempt[] | undefined;
  readonly events?: readonly BatesEvent[] | undefined;
  readonly releases?: readonly BatesRelease[] | undefined;
  readonly nowMs?: number | undefined;
}

export interface StudioCompositorOptions {
  readonly layout?: IsoStudioLayout | undefined;
  readonly props?: readonly StudioPropPlacement[] | undefined;
  readonly actors?: readonly StudioActorState[] | undefined;
  readonly lighting?: TimeOfDayLighting | undefined;
  readonly hour?: number | undefined;
  readonly tick?: number | undefined;
  readonly scale?: number | undefined;
  readonly originX?: number | undefined;
  readonly originY?: number | undefined;
  readonly canvasWidth?: number | undefined;
  readonly canvasHeight?: number | undefined;
  readonly hoveredActorId?: string | null | undefined;
  readonly selectedActorId?: string | null | undefined;
  readonly hoveredPropId?: string | null | undefined;
  readonly selectedPropId?: string | null | undefined;
  readonly showRoomLabels?: boolean | undefined;
  readonly showActorNameplates?: boolean | undefined;
  readonly showHitBoxes?: boolean | undefined;
  readonly paintBackdrop?: boolean | undefined;
  readonly collectHitTargets?: boolean | undefined;
  readonly avatarOptions?: IsoAvatarRenderOptions | undefined;
}

export interface StudioRenderResult {
  readonly metrics: IsoRoomMetrics;
  readonly hitTargets: readonly StudioHitTarget[];
}

export interface StudioSceneSnapshot {
  readonly width_tiles: number;
  readonly height_tiles: number;
  readonly zones: readonly BatesRoomZone[];
  readonly props: readonly StudioPropPlacement[];
}

export function createDefaultIsoStudioProps(): StudioPropPlacement[] {
  const deskProps: StudioPropPlacement[] = STUDIO_DESKS.map(([tileX, tileY], idx) => ({
    id: `desk-${String(idx + 1)}`,
    propType: "workstation_dual",
    tileX,
    tileY,
    roomId: "studio",
    interactive: true,
    options: { active: true, variant: idx },
  }));

  const sharedProps: StudioPropPlacement[] = [
    {
      id: "qa-bench",
      propType: "qa_oscilloscope",
      tileX: 11,
      tileY: 9,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "art-easel",
      propType: "art_easel",
      tileX: 15,
      tileY: 8,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "sound-console",
      propType: "sound_turntable",
      tileX: 7,
      tileY: 1,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "release-board",
      propType: "whiteboard_release",
      tileX: 14,
      tileY: 1,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "cafe-fridge",
      propType: "refrigerator",
      tileX: 6,
      tileY: 10,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "cafe-espresso",
      propType: "espresso_machine",
      tileX: 8,
      tileY: 10,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "water-cooler",
      propType: "water_cooler",
      tileX: 5,
      tileY: 10,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "lounge-sofa",
      propType: "lounge_couch",
      tileX: 10,
      tileY: 10,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "bookshelf",
      propType: "bookshelf",
      tileX: 1,
      tileY: 9,
      roomId: "studio",
      interactive: false,
    },
    {
      id: "server-rack",
      propType: "server_rack",
      tileX: 16,
      tileY: 2,
      roomId: "studio",
      interactive: true,
    },
    {
      id: "plant-1",
      propType: "plant_monstera",
      tileX: 1,
      tileY: 1,
      roomId: "studio",
      interactive: false,
    },
    {
      id: "plant-2",
      propType: "plant_fiddle",
      tileX: 16,
      tileY: 11,
      roomId: "studio",
      interactive: false,
    },
    {
      id: "pendant-center",
      propType: "pendant_lamp",
      tileX: 8,
      tileY: 8,
      roomId: "studio",
      interactive: false,
    },
  ];

  return [...deskProps, ...sharedProps];
}

export function createDefaultIsoStudioSceneLayout(): StudioSceneSnapshot {
  const isoLayout = createDefaultIsoStudioLayout();
  const zones: BatesRoomZone[] = BATES_STUDIO_CATEGORIES.map(
    (slug) => BATES_CATEGORY_ROOMS[slug].zone,
  );
  return {
    width_tiles: isoLayout.widthTiles,
    height_tiles: isoLayout.heightTiles,
    zones,
    props: createDefaultIsoStudioProps(),
  };
}

export function formatAgentNameplateLabel(
  displayName: string,
  roleLabel: string,
  _isWorking: boolean,
): string {
  const cleanName = displayName.trim() || "Agent";
  const cleanRole = roleLabel.trim();
  return cleanRole ? `${cleanName} · ${cleanRole}` : cleanName;
}

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function isLeaseExpired(lease: BatesLease, nowMs: number): boolean {
  if (lease.status !== "active") {
    return true;
  }
  const expiresMs = Date.parse(lease.lease_expires_at);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function resolvePropById(
  props: readonly StudioPropPlacement[],
  propId: string | null | undefined,
): StudioPropPlacement | null {
  if (!propId) return null;
  return props.find((p) => p.id === propId) ?? null;
}

function resolvePropCenter(prop: StudioPropPlacement): GridPoint {
  const spec = ISO_PROP_CATALOG[prop.propType];
  return {
    x: prop.tileX + Math.max(0, Math.floor((spec.footprintW - 1) / 2)),
    y: prop.tileY + Math.max(0, Math.floor((spec.footprintD - 1) / 2)),
  };
}

function mapCardStatusToAction(card: BatesCardView | null | undefined): string | null {
  if (!card) return null;
  if (card.kanvas_state === "blocked" || card.column === "blocked") return "blocked";
  if (card.kanvas_state === "review" || card.column === "review") return "review";
  if (card.kanvas_state === "done" || card.column === "done") return "done";
  if (card.kanvas_state === "doing" || card.column === "in_progress") {
    return "implementing";
  }
  return card.column;
}

function parseAvatarConfigOverride(raw: string | null | undefined): Partial<AvatarConfig> | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed as Partial<AvatarConfig>;
  } catch {
    return null;
  }
}

export function computeCategoryRoomOccupancy(
  actors: readonly StudioActorState[],
  cards: readonly BatesCardView[] = [],
): readonly CategoryRoomOccupancy[] {
  return BATES_STUDIO_CATEGORIES.map((slug) => {
    const spec = BATES_CATEGORY_ROOMS[slug];
    const activeActors = actors.filter((actor) => actor.categorySlug === slug);
    const activeCards = cards.filter((card) => {
      if (card.kanvas_state === "done" || card.column === "done") return false;
      const resolved = resolveBatesCategorySlug({
        categorySlug: card.category_slug,
        departmentId: card.department,
        agentId: card.active_lease?.agent_id ?? null,
      });
      return resolved === slug;
    });
    const ephemeralCount = activeActors.filter((actor) => actor.isEphemeralLease).length;
    return {
      slug,
      label: spec.label,
      shortLabel: spec.shortLabel,
      departmentId: spec.departmentId,
      accentColor: spec.accentColor,
      seatId: spec.seatId,
      activeActors,
      activeCards,
      ephemeralCount,
    };
  });
}

export class StudioSimulation {
  private readonly layout: IsoStudioLayout;
  private readonly props: readonly StudioPropPlacement[];
  private readonly walkableGrid: ReturnType<typeof buildIsoWalkableGrid>;
  private readonly actors = new Map<string, StudioActorState>();
  private readonly openFridgeIds = new Set<string>();
  private readonly celebrationTicks = new Map<string, number>();
  private readonly lastSeenEventIds = new Set<string>();
  private tickCount = 0;

  constructor(
    layout: IsoStudioLayout = createDefaultIsoStudioLayout(),
    props: readonly StudioPropPlacement[] = createDefaultIsoStudioProps(),
  ) {
    this.layout = layout;
    this.props = props.map((prop) => ({ ...prop }));
    this.walkableGrid = buildIsoWalkableGrid(this.layout, this.props);
  }

  getLayout(): IsoStudioLayout {
    return this.layout;
  }

  getProps(): readonly StudioPropPlacement[] {
    return this.props;
  }

  getTick(): number {
    return this.tickCount;
  }

  getActors(): readonly StudioActorState[] {
    return [...this.actors.values()];
  }

  getActor(agentId: string): StudioActorState | undefined {
    return this.actors.get(agentId);
  }

  getOpenFridgeIds(): ReadonlySet<string> {
    return this.openFridgeIds;
  }

  private pickWalkableApproach(propId: string | null, fallback: GridPoint): GridPoint {
    const prop = resolvePropById(this.props, propId);
    if (!prop) return fallback;
    return resolveIsoPropApproachTile(this.walkableGrid, prop) ?? fallback;
  }

  private resolveSeatPropId(
    preferredSeatId: string | null,
    categorySlug: BatesCategorySlug,
    usedSeats: ReadonlySet<string>,
  ): string | null {
    const roomSpec = resolveCategoryRoomSpec(categorySlug);
    const candidates = [
      preferredSeatId,
      roomSpec.seatId,
      ...roomSpec.overflowSeatIds,
      ...this.props.filter((p) => p.propType === "workstation_dual").map((p) => p.id),
    ].filter((id): id is string => Boolean(id));

    for (const candidate of candidates) {
      if (!usedSeats.has(candidate) && resolvePropById(this.props, candidate)) {
        return candidate;
      }
    }
    return resolvePropById(this.props, roomSpec.seatId) ? roomSpec.seatId : null;
  }

  private resolveDefaultHomeTile(seatId: string | null, agentId: string): GridPoint {
    const seatProp = resolvePropById(this.props, seatId);
    if (seatProp) {
      return this.pickWalkableApproach(seatProp.id, { x: 8, y: 7 });
    }
    const deskIndex = hashSeed(agentId) % STUDIO_DESKS.length;
    const desk = STUDIO_DESKS[deskIndex] ?? [4, 4];
    const candidate = { x: desk[0], y: desk[1] + 1 };
    if (isTileWalkable(this.walkableGrid, candidate.x, candidate.y)) {
      return candidate;
    }
    return { x: 8, y: 7 };
  }

  private resolveIdleBreakProp(
    agentId: string,
    tickSeed: number,
  ): {
    mode: StudioActivityMode;
    propId: string | null;
  } {
    const hash = hashSeed(`${agentId}:${tickSeed}`);
    const roll = hash % 6;
    const byType = (type: PropType): string | null =>
      this.props.find((p) => p.propType === type)?.id ?? null;

    switch (roll) {
      case 0:
        return { mode: "coffee_break", propId: byType("espresso_machine") };
      case 1:
        return { mode: "fridge_visit", propId: byType("refrigerator") };
      case 2:
        return { mode: "water_cooler", propId: byType("water_cooler") };
      case 3:
        return { mode: "lounge_rest", propId: byType("lounge_couch") };
      case 4:
        return { mode: "qa_bench", propId: byType("qa_oscilloscope") };
      default:
        return { mode: "art_easel", propId: byType("art_easel") };
    }
  }

  triggerCelebration(agentId: string, durationTicks = 120): void {
    this.celebrationTicks.set(agentId, Math.max(24, durationTicks));
  }

  syncBoardSnapshot(snapshot: BatesBoardSnapshot | StudioSyncInput): void {
    const nowMs =
      "nowMs" in snapshot && typeof snapshot.nowMs === "number" ? snapshot.nowMs : Date.now();
    const cards = snapshot.cards ?? [];
    const baseAgents = snapshot.agents ?? [];
    const events = "events" in snapshot && snapshot.events ? snapshot.events : [];

    for (const event of events) {
      if (this.lastSeenEventIds.has(event.id)) continue;
      this.lastSeenEventIds.add(event.id);
      if (
        event.event_type === "card.completed" ||
        event.event_type === "decision.approved" ||
        event.event_type === "release.shipped"
      ) {
        if (event.actor_type === "agent" && event.actor_id) {
          this.triggerCelebration(event.actor_id, 120);
        } else {
          for (const id of this.actors.keys()) {
            this.triggerCelebration(id, 90);
          }
        }
      }
    }

    const cardsById = new Map<string, BatesCardView>();
    const activeLeaseByAgentId = new Map<string, { card: BatesCardView; lease: BatesLease }>();
    for (const card of cards) {
      cardsById.set(card.id, card);
      const lease = card.active_lease;
      if (lease && !isLeaseExpired(lease, nowMs)) {
        activeLeaseByAgentId.set(lease.agent_id, { card, lease });
      }
    }

    const synthesizedAgents: BatesAgentIdentity[] = [...baseAgents];
    const knownAgentIds = new Set(baseAgents.map((a) => a.id));
    for (const [agentId, { card, lease }] of activeLeaseByAgentId.entries()) {
      if (knownAgentIds.has(agentId)) continue;
      const categorySlug = resolveBatesCategorySlug({
        categorySlug: card.category_slug,
        departmentId: card.department,
        agentId,
      });
      const roomSpec = resolveCategoryRoomSpec(categorySlug);
      synthesizedAgents.push({
        id: agentId,
        display_name: agentId,
        department_id: roomSpec.departmentId,
        seat_id: roomSpec.seatId,
        avatar_seed: agentId,
        avatar_config_json: "",
        status: card.kanvas_state === "blocked" ? "blocked" : "working",
        current_card_id: card.id,
        latest_artifact_id: lease.latest_artifact_id,
        last_seen_at: lease.last_heartbeat_at,
        role: "subagent",
      });
      knownAgentIds.add(agentId);
    }

    const crewNameMap = assignCrewNames(synthesizedAgents.map((a) => a.id));
    const usedSeats = new Set<string>();
    const nextActorIds = new Set<string>();

    for (const agent of synthesizedAgents) {
      nextActorIds.add(agent.id);
      const leased = activeLeaseByAgentId.get(agent.id);
      const currentCard =
        leased?.card ??
        (agent.current_card_id ? (cardsById.get(agent.current_card_id) ?? null) : null);

      const categorySlug = resolveBatesCategorySlug({
        categorySlug: currentCard?.category_slug ?? null,
        departmentId: agent.department_id ?? currentCard?.department ?? null,
        agentId: agent.id,
      });
      const departmentId = mapCategoryToStudioDepartment(categorySlug);
      const seatId = this.resolveSeatPropId(agent.seat_id, categorySlug, usedSeats);
      if (seatId) {
        usedSeats.add(seatId);
      }

      const displayName =
        agent.display_name && agent.display_name.trim() && agent.display_name !== agent.id
          ? agent.display_name
          : (crewNameMap.get(agent.id) ??
            resolveDisplayName(agent.id, agent.display_name || agent.id, crewNameMap));

      const avatarOverride = parseAvatarConfigOverride(agent.avatar_config_json);
      const avatarConfig = composeAvatarConfig(
        agent.avatar_seed || agent.id,
        avatarOverride ? { ...avatarOverride, departmentId } : { departmentId },
      );

      const isBlocked =
        agent.status === "blocked" ||
        currentCard?.kanvas_state === "blocked" ||
        currentCard?.column === "blocked";
      const isCelebrating = (this.celebrationTicks.get(agent.id) ?? 0) > 0;
      const isWorking =
        Boolean(leased) ||
        agent.status === "working" ||
        currentCard?.kanvas_state === "doing" ||
        currentCard?.column === "in_progress";

      const prev = this.actors.get(agent.id);
      const homeTile = this.resolveDefaultHomeTile(seatId, agent.id);
      const seatProp = resolvePropById(this.props, seatId);
      const seatAnchor = seatProp
        ? getIsoSeatAnchor(seatProp.propType, seatProp.tileX, seatProp.tileY)
        : null;

      let activityMode: StudioActivityMode = "desk_work";
      let targetPropId: string | null = seatId;
      let animState: AvatarState = isWorking ? "type" : "idle";
      let seated = false;

      if (isCelebrating) {
        activityMode = "celebrating";
        animState = "celebrate";
      } else if (isBlocked) {
        activityMode = "blocked_wait";
        animState = "blocked";
      } else if (isWorking) {
        activityMode = "desk_work";
        animState = "type";
      } else if (prev && prev.activityTicksRemaining > 0) {
        activityMode = prev.activityMode;
        targetPropId = prev.targetPropId ?? seatId;
        animState = prev.animState;
      } else {
        const nextActivity = this.resolveIdleBreakProp(agent.id, Math.floor(this.tickCount / 180));
        activityMode = nextActivity.mode;
        targetPropId = nextActivity.propId ?? seatId;
        animState = nextActivity.mode === "lounge_rest" ? "idle" : "read";
      }

      const destinationTile =
        activityMode === "desk_work" && seatId
          ? homeTile
          : this.pickWalkableApproach(targetPropId, homeTile);

      const startPos = prev ? prev.position : destinationTile;
      const atDestination = startPos.x === destinationTile.x && startPos.y === destinationTile.y;

      let path: readonly GridPoint[] = [];
      let pathIndex = 0;
      let moveProgress = 0;
      let direction = prev?.direction ?? "down";

      if (!atDestination) {
        if (
          prev &&
          prev.path.length > 0 &&
          prev.path[prev.path.length - 1]?.x === destinationTile.x &&
          prev.path[prev.path.length - 1]?.y === destinationTile.y
        ) {
          path = prev.path;
          pathIndex = prev.pathIndex;
          moveProgress = prev.moveProgress;
        } else {
          path = findGridPath(this.walkableGrid, startPos, destinationTile);
          pathIndex = 0;
          moveProgress = 0;
        }
        if (path.length > 1) {
          animState = "walk";
        }
      } else if (activityMode === "desk_work" && seatAnchor) {
        seated = true;
        direction = seatAnchor.direction;
      }

      const isEphemeralLease =
        Boolean(leased) ||
        agent.role === "subagent" ||
        !baseAgents.some((base) => base.id === agent.id);

      this.actors.set(agent.id, {
        agentId: agent.id,
        displayName,
        categorySlug,
        departmentId,
        isEphemeralLease,
        leaseExpiresAt: leased?.lease.lease_expires_at ?? null,
        seatId,
        status: agent.status,
        currentCardId: currentCard?.id ?? agent.current_card_id ?? null,
        currentCardTitle: currentCard?.title ?? null,
        currentCardStatus: currentCard?.kanvas_state ?? currentCard?.column ?? null,
        currentAction: mapCardStatusToAction(currentCard),
        avatarConfig,
        position: startPos,
        path,
        pathIndex,
        moveProgress,
        direction,
        animState,
        activityMode,
        targetPropId,
        activityTicksRemaining:
          prev && prev.activityTicksRemaining > 0
            ? prev.activityTicksRemaining
            : 140 + (hashSeed(agent.id) % 120),
        stepCount: prev?.stepCount ?? 0,
        seated,
      });
    }

    for (const existingId of this.actors.keys()) {
      if (!nextActorIds.has(existingId)) {
        this.actors.delete(existingId);
      }
    }
  }

  step(deltaTicks = 1): void {
    const steps = Math.max(1, Math.round(deltaTicks));
    for (let s = 0; s < steps; s += 1) {
      this.tickCount += 1;
      this.openFridgeIds.clear();

      for (const [id, remaining] of this.celebrationTicks.entries()) {
        if (remaining <= 1) {
          this.celebrationTicks.delete(id);
        } else {
          this.celebrationTicks.set(id, remaining - 1);
        }
      }

      for (const [agentId, actor] of this.actors.entries()) {
        const celebrating = (this.celebrationTicks.get(agentId) ?? 0) > 0;
        let next = actor;

        if (actor.path.length > 1 && actor.pathIndex < actor.path.length - 1) {
          const from = actor.path[actor.pathIndex] ?? actor.position;
          const to = actor.path[actor.pathIndex + 1] ?? from;
          const nextProgress = actor.moveProgress + 0.14;
          const direction = computeDirection(from, to, actor.direction);

          if (nextProgress >= 1) {
            const nextIndex = actor.pathIndex + 1;
            const reachedEnd = nextIndex >= actor.path.length - 1;
            const settledSeat =
              reachedEnd && actor.activityMode === "desk_work" && Boolean(actor.seatId);
            next = {
              ...actor,
              position: to,
              path: reachedEnd ? [] : actor.path,
              pathIndex: reachedEnd ? 0 : nextIndex,
              moveProgress: 0,
              direction,
              animState: celebrating
                ? "celebrate"
                : reachedEnd
                  ? actor.status === "blocked"
                    ? "blocked"
                    : actor.activityMode === "desk_work"
                      ? "type"
                      : "idle"
                  : "walk",
              stepCount: actor.stepCount + 1,
              seated: settledSeat,
            };
          } else {
            next = {
              ...actor,
              moveProgress: nextProgress,
              direction,
              animState: celebrating ? "celebrate" : "walk",
              seated: false,
            };
          }
        } else {
          const dec = Math.max(0, actor.activityTicksRemaining - 1);
          const nextAnim: AvatarState = celebrating
            ? "celebrate"
            : actor.status === "blocked"
              ? "blocked"
              : actor.activityMode === "desk_work"
                ? "type"
                : actor.activityMode === "lounge_rest"
                  ? "idle"
                  : "read";
          next = {
            ...actor,
            animState: nextAnim,
            activityTicksRemaining: dec,
            seated: actor.activityMode === "desk_work" && Boolean(actor.seatId),
          };
        }

        if (next.activityMode === "fridge_visit" && next.targetPropId) {
          const fridge = resolvePropById(this.props, next.targetPropId);
          if (fridge) {
            const dist =
              Math.abs(next.position.x - fridge.tileX) + Math.abs(next.position.y - fridge.tileY);
            if (dist <= 2) {
              this.openFridgeIds.add(fridge.id);
            }
          }
        }

        this.actors.set(agentId, next);
      }
    }
  }
}

interface DrawableItem {
  readonly depth: number;
  readonly draw: () => void;
}

function resolveActorWorldCoords(
  actor: StudioActorState,
  props: readonly StudioPropPlacement[],
): { gx: number; gy: number; zOffsetPx: number; seated: boolean } {
  if (actor.path.length > 1 && actor.pathIndex < actor.path.length - 1) {
    const from = actor.path[actor.pathIndex] ?? actor.position;
    const to = actor.path[actor.pathIndex + 1] ?? from;
    const interp = interpolateActorPosition(from, to, actor.moveProgress);
    return {
      gx: interp.tileX + 0.5,
      gy: interp.tileY + 0.5,
      zOffsetPx: 0,
      seated: false,
    };
  }

  if (actor.seated && actor.seatId) {
    const prop = resolvePropById(props, actor.seatId);
    if (prop) {
      const anchor = getIsoSeatAnchor(prop.propType, prop.tileX, prop.tileY);
      if (anchor) {
        return {
          gx: anchor.tileX,
          gy: anchor.tileY,
          zOffsetPx: anchor.zOffsetPx,
          seated: true,
        };
      }
    }
  }

  return {
    gx: actor.position.x + 0.5,
    gy: actor.position.y + 0.5,
    zOffsetPx: 0,
    seated: false,
  };
}

export function renderStudioSceneWithActors(
  ctx: IsoCanvasContext,
  options: StudioCompositorOptions = {},
): StudioRenderResult {
  const layout = options.layout ?? createDefaultIsoStudioLayout();
  const props = options.props ?? createDefaultIsoStudioProps();
  const actors = options.actors ?? [];
  const tick = options.tick ?? 0;
  const scale =
    Number.isFinite(options.scale) && (options.scale ?? 1) >= 1
      ? Math.round(options.scale ?? 1)
      : 1;
  const timeState = options.lighting ?? getTimeOfDayLighting(options.hour ?? 14);
  const metrics = getDefaultIsoRoomMetrics(layout, {
    scale,
    canvasWidth: options.canvasWidth,
    canvasHeight: options.canvasHeight,
    originX: options.originX,
    originY: options.originY,
  });

  const openFridgeIds = new Set<string>();
  for (const actor of actors) {
    if (actor.activityMode === "fridge_visit" && actor.targetPropId) {
      openFridgeIds.add(actor.targetPropId);
    }
  }

  renderIsoDioramaShell(ctx, layout, timeState, tick, {
    scale,
    canvasWidth: metrics.canvasWidth,
    canvasHeight: metrics.canvasHeight,
    originX: metrics.originX,
    originY: metrics.originY,
    openFridgeIds,
    paintBackdrop: options.paintBackdrop,
  });

  renderIsoLightingLayer(ctx, layout, timeState, tick, {
    scale,
    canvasWidth: metrics.canvasWidth,
    canvasHeight: metrics.canvasHeight,
    originX: metrics.originX,
    originY: metrics.originY,
    openFridgeIds,
  });

  const activeAgentIdsBySeat = new Set(
    actors.filter((a) => a.seated && a.seatId).map((a) => a.seatId as string),
  );

  for (const prop of props) {
    const spec = ISO_PROP_CATALOG[prop.propType];
    if (!spec.castsShadow) continue;
    renderIsoPropShadow(
      ctx,
      {
        propType: prop.propType,
        gx: prop.tileX,
        gy: prop.tileY,
        doorOpen: openFridgeIds.has(prop.id),
      },
      metrics.originX,
      metrics.originY,
      timeState,
      { scale, bounds: metrics.bounds },
    );
  }

  const drawables: DrawableItem[] = [];
  const hitTargets: StudioHitTarget[] = [];

  for (const seg of layout.partitions) {
    const depth =
      seg.depthKey ||
      (seg.orientation === "NW"
        ? computeIsoDepthKey(seg.gx, seg.gy, seg.lengthTiles, 0.2, 0, -2)
        : computeIsoDepthKey(seg.gx, seg.gy, 0.2, seg.lengthTiles, 0, -2));
    drawables.push({
      depth,
      draw: () => {
        renderIsoPartitionSegment(
          ctx,
          seg,
          metrics.originX,
          metrics.originY,
          scale,
          timeState.neonGlowStrength,
          metrics.bounds,
        );
      },
    });
  }

  for (let i = 0; i < props.length; i += 1) {
    const prop = props[i];
    if (!prop) continue;
    const spec = ISO_PROP_CATALOG[prop.propType];
    const depths = getIsoPropDepthKeys(prop.propType, prop.tileX, prop.tileY);
    const doorOpen = openFridgeIds.has(prop.id);
    const active = activeAgentIdsBySeat.has(prop.id) || options.selectedPropId === prop.id;
    const renderOpts = {
      accentColor: prop.options?.accentColor,
      doorOpen,
      active,
      variant: prop.options?.variant ?? i,
      scale,
      bounds: metrics.bounds,
      lighting: timeState,
      drawShadow: false,
    };

    drawables.push({
      depth: depths.backDepth,
      draw: () => {
        renderIsoPropBack(
          ctx,
          prop.propType,
          prop.tileX,
          prop.tileY,
          metrics.originX,
          metrics.originY,
          tick,
          renderOpts,
        );
      },
    });

    if (prop.propType === "workstation_dual" || prop.propType === "lounge_couch") {
      drawables.push({
        depth: depths.frontDepth,
        draw: () => {
          renderIsoPropFront(
            ctx,
            prop.propType,
            prop.tileX,
            prop.tileY,
            metrics.originX,
            metrics.originY,
            tick,
            renderOpts,
          );
        },
      });
    }

    if (options.collectHitTargets !== false) {
      const center = resolvePropCenter(prop);
      const pt = gridToIso(
        (center.x + 0.5) * scale,
        (center.y + 0.5) * scale,
        (spec.zOffsetPx + Math.round(spec.heightPx * 0.4)) * scale,
        metrics.originX,
        metrics.originY,
      );
      const w = Math.max(24, spec.footprintW * 24) * scale;
      const h = Math.max(20, spec.heightPx) * scale;
      hitTargets.push({
        kind: "prop",
        id: prop.id,
        label: spec.label,
        x: Math.round(pt.sx - w * 0.5),
        y: Math.round(pt.sy - h * 0.5),
        width: w,
        height: h,
        propType: prop.propType,
      });
    }
  }

  for (const actor of actors) {
    const coords = resolveActorWorldCoords(actor, props);
    const isoPt = gridToIso(
      coords.gx * scale,
      coords.gy * scale,
      coords.zOffsetPx * scale,
      metrics.originX,
      metrics.originY,
    );
    const actorDepth = computeIsoDepthKey(coords.gx, coords.gy, 0.4, 0.4, coords.zOffsetPx, 1);
    const isoDir = cardinalToIsoDirection(actor.direction);
    const isHighlighted =
      options.hoveredActorId === actor.agentId || options.selectedActorId === actor.agentId;
    const roomAccent = BATES_CATEGORY_ROOMS[actor.categorySlug].accentColor;

    drawables.push({
      depth: actorDepth,
      draw: () => {
        if (isHighlighted) {
          drawIsoDiamond(
            ctx,
            isoPt.sx - 10 * scale,
            isoPt.sy - 2 * scale,
            0.7 * scale,
            0.7 * scale,
            hexWithAlpha(roomAccent, 0.25),
            roomAccent,
            metrics.bounds,
          );
        }

        renderIsoAvatarFrame(
          ctx,
          isoPt.sx,
          isoPt.sy,
          actor.avatarConfig,
          actor.animState,
          isoDir,
          tick,
          scale,
          {
            ...options.avatarOptions,
            seated: coords.seated,
            bounds: metrics.bounds,
          },
        );

        if (options.showActorNameplates !== false) {
          const roleShort = BATES_CATEGORY_ROOMS[actor.categorySlug].shortLabel;
          const label = formatAgentNameplateLabel(
            actor.displayName,
            roleShort,
            actor.animState === "type",
          );
          const textW = measurePixelTextWidth(label);
          const pillW = Math.max(24, textW + 8) * scale;
          const pillH = 9 * scale;
          const pillX = Math.round(isoPt.sx - pillW * 0.5);
          const pillY = Math.round(isoPt.sy - (ISO_AVATAR_HEIGHT + 11) * scale);

          drawPixelRect(
            ctx,
            pillX,
            pillY,
            pillW,
            pillH,
            isHighlighted ? "#1c2233" : "rgba(11, 13, 20, 0.84)",
            metrics.bounds,
          );
          drawPixelRect(ctx, pillX, pillY, 2 * scale, pillH, roomAccent, metrics.bounds);
          renderPixelText(
            ctx,
            label,
            pillX + 4 * scale,
            pillY + 2 * scale,
            scale,
            STUDIO_PALETTE.cream.bright,
            metrics.bounds,
          );
        }
      },
    });

    if (options.collectHitTargets !== false) {
      const boxW = ISO_AVATAR_WIDTH * scale + 8 * scale;
      const boxH = ISO_AVATAR_HEIGHT * scale + 10 * scale;
      hitTargets.push({
        kind: "actor",
        id: actor.agentId,
        label: actor.displayName,
        x: Math.round(isoPt.sx - boxW * 0.5),
        y: Math.round(isoPt.sy - boxH + 4 * scale),
        width: boxW,
        height: boxH,
        agentId: actor.agentId,
        categorySlug: actor.categorySlug,
        cardId: actor.currentCardId,
        cardTitle: actor.currentCardTitle,
        leaseExpiresAt: actor.leaseExpiresAt,
        isEphemeralLease: actor.isEphemeralLease,
      });
    }
  }

  drawables.sort((a, b) => a.depth - b.depth);
  for (const item of drawables) {
    item.draw();
  }

  if (options.showRoomLabels !== false) {
    for (const slug of BATES_STUDIO_CATEGORIES) {
      const spec = BATES_CATEGORY_ROOMS[slug];
      const badgePt = gridToIso(
        (spec.zone.x + 0.35) * scale,
        (spec.zone.y + 0.35) * scale,
        0,
        metrics.originX,
        metrics.originY,
      );
      const textW = measurePixelTextWidth(spec.shortLabel);
      const badgeW = (textW + 6) * scale;
      const badgeH = 8 * scale;
      const bx = Math.round(badgePt.sx - badgeW * 0.5);
      const by = Math.round(badgePt.sy - 4 * scale);

      drawPixelRect(ctx, bx, by, badgeW, badgeH, "rgba(10, 12, 18, 0.72)", metrics.bounds);
      drawPixelRect(ctx, bx, by, 2 * scale, badgeH, spec.accentColor, metrics.bounds);
      renderPixelText(
        ctx,
        spec.shortLabel,
        bx + 3 * scale,
        by + 2 * scale,
        scale,
        STUDIO_PALETTE.cream.light,
        metrics.bounds,
      );
    }
  }

  return { metrics, hitTargets };
}

export function pickStudioHitTarget(
  hitTargets: readonly StudioHitTarget[],
  canvasX: number,
  canvasY: number,
): StudioHitTarget | null {
  for (let i = hitTargets.length - 1; i >= 0; i -= 1) {
    const target = hitTargets[i];
    if (!target) continue;
    if (
      canvasX >= target.x &&
      canvasX <= target.x + target.width &&
      canvasY >= target.y &&
      canvasY <= target.y + target.height
    ) {
      return target;
    }
  }
  return null;
}

export function screenToStudioTile(sx: number, sy: number, metrics: IsoRoomMetrics): GridPoint {
  const pt = isoToGrid(sx, sy, metrics.originX, metrics.originY, 0);
  return {
    x: Math.floor(pt.gx / metrics.scale),
    y: Math.floor(pt.gy / metrics.scale),
  };
}

export function formatRoleBadge(categorySlug: BatesCategorySlug): string {
  return resolveRoleLabel(BATES_CATEGORY_ROOMS[categorySlug].departmentId);
}

export type { PixelBounds, IsoRoomMetrics, IsoStudioLayout, IsoPartitionSegment };
