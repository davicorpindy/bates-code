import type { BatesBoardStore } from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategorySlug,
  BatesReceipt,
} from "@t3tools/contracts/bates";
import { T, Var, useGT } from "gt-react";
import {
  Building2,
  Clock,
  Cpu,
  Layers,
  Maximize2,
  Minus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Users,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { batesAppBoardStore } from "~/bates/batesShellLogic";
import { DitherTransition, type DitherTrigger } from "~/components/dither";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  BATES_CATEGORY_ROOMS,
  type CategoryRoomOccupancy,
  type StudioActorState,
  type StudioHitTarget,
  StudioSimulation,
  TIME_OF_DAY_PRESETS,
  TIME_OF_DAY_PRESET_HOURS,
  type TimeOfDayPreset,
  computeCategoryRoomOccupancy,
  createDefaultIsoStudioLayout,
  createDefaultIsoStudioProps,
  evaluateStudioUnlocks,
  getDefaultIsoRoomMetrics,
  getTimeOfDayLighting,
  pickStudioHitTarget,
  renderStudioSceneWithActors,
  resolveBatesCategorySlug,
} from "~/studio";

export interface PixelStudioProps {
  readonly store?: BatesBoardStore | undefined;
  readonly onSelectCard?: ((cardId: string) => void) | undefined;
  readonly className?: string | undefined;
}

type TimeSelectionMode = "live" | TimeOfDayPreset | "custom";

interface MilestoneBannerState {
  readonly key: string;
  readonly trigger: DitherTrigger | null;
  readonly label: string;
  readonly department: string | undefined;
}

const EMPTY_HIT_TARGETS: readonly StudioHitTarget[] = [];

function formatClockHour(hour: number): string {
  const wrapped = ((hour % 24) + 24) % 24;
  const wholeHours = Math.floor(wrapped);
  const mins = Math.round((wrapped - wholeHours) * 60) % 60;
  return `${String(wholeHours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

export function formatLeaseCountdown(
  leaseExpiresAt: string | null | undefined,
  nowMs: number,
  gt?: ReturnType<typeof useGT>,
): string {
  if (!leaseExpiresAt) {
    return gt ? gt`persistent seat` : "persistent seat";
  }
  const expiryMs = Date.parse(leaseExpiresAt);
  if (!Number.isFinite(expiryMs)) {
    return gt ? gt`lease active` : "lease active";
  }
  const remainingSec = Math.max(0, Math.floor((expiryMs - nowMs) / 1000));
  if (remainingSec === 0) {
    return gt ? gt`lease expired` : "lease expired";
  }
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return gt ? gt`${hrs}h ${remMins}m left` : `${hrs}h ${remMins}m left`;
  }
  const paddedSecs = String(secs).padStart(2, "0");
  if (mins > 0) {
    return gt ? gt`${mins}m ${paddedSecs}s left` : `${mins}m ${paddedSecs}s left`;
  }
  return gt ? gt`${secs}s left` : `${secs}s left`;
}

function detectMilestoneUpdate(
  prev: BatesBoardSnapshot | null,
  next: BatesBoardSnapshot | null,
  gt: ReturnType<typeof useGT>,
): MilestoneBannerState | null {
  if (!next) return null;
  if (!prev) {
    return {
      key: `snapshot-${next.latest_event_seq}`,
      trigger: null,
      label: gt`${next.counts.done} done · ${next.agents.length} active`,
      department: undefined,
    };
  }

  for (const card of next.cards) {
    const before = prev.cards.find((c) => c.id === card.id);
    if (
      before &&
      before.kanvas_state !== "done" &&
      before.column !== "done" &&
      (card.kanvas_state === "done" || card.column === "done")
    ) {
      const slug = resolveBatesCategorySlug({
        categorySlug: card.category_slug,
        departmentId: card.department,
        agentId: card.active_lease?.agent_id ?? null,
      });
      return {
        key: `card-done-${card.id}-${next.latest_event_seq}`,
        trigger: "card.done",
        label: card.title,
        department: slug,
      };
    }
  }

  for (const decision of next.decisions) {
    const before = prev.decisions.find((d) => d.id === decision.id);
    if (before && before.status !== "active" && decision.status === "active") {
      return {
        key: `decision-${decision.id}-${next.latest_event_seq}`,
        trigger: "decision.approved",
        label: decision.title,
        department: "architect",
      };
    }
  }

  for (const release of next.releases) {
    const before = prev.releases.find((r) => r.id === release.id);
    if (before && before.status !== "shipped" && release.status === "shipped") {
      return {
        key: `release-${release.id}-${next.latest_event_seq}`,
        trigger: "release.shipped",
        label: release.version,
        department: "docs-release",
      };
    }
  }

  return null;
}

function buildStaticSnapshotActors(
  snapshot: BatesBoardSnapshot | null,
): readonly StudioActorState[] {
  if (!snapshot) return [];
  const sim = new StudioSimulation(createDefaultIsoStudioLayout(), createDefaultIsoStudioProps());
  sim.syncBoardSnapshot(snapshot);
  return sim.getActors();
}

function presetDisplayLabel(preset: TimeOfDayPreset, gt: ReturnType<typeof useGT>): string {
  switch (preset) {
    case "morning":
      return gt`Morning`;
    case "daylight":
      return gt`Daylight`;
    case "golden_hour":
      return gt`Golden`;
    case "midnight":
      return gt`Night`;
  }
}

export function PixelStudio({ store, onSelectCard, className }: PixelStudioProps) {
  const gt = useGT();
  const activeStore = store ?? batesAppBoardStore;
  const boardState = useSyncExternalStore(
    activeStore.subscribe,
    activeStore.getState,
    activeStore.getState,
  );
  const snapshot = boardState.snapshot;

  const [timeMode, setTimeMode] = useState<TimeSelectionMode>("daylight");
  const [customHour, setCustomHour] = useState<number>(14);
  const [liveHour, setLiveHour] = useState<number>(() => {
    const now = new Date();
    return now.getHours() + now.getMinutes() / 60;
  });
  const [scale, setScale] = useState<number>(2);
  const [panOffset, setPanOffset] = useState<{ readonly x: number; readonly y: number }>({
    x: 0,
    y: 0,
  });
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [fringeEnabled, setFringeEnabled] = useState<boolean>(true);
  const [selectedCategory, setSelectedCategory] = useState<BatesCategorySlug | null>(null);
  const [hoveredTarget, setHoveredTarget] = useState<StudioHitTarget | null>(null);
  const [selectedActorId, setSelectedActorId] = useState<string | null>(null);
  const [selectedPropId, setSelectedPropId] = useState<string | null>(null);
  const [tickNowMs, setTickNowMs] = useState<number>(() => Date.now());
  const [milestone, setMilestone] = useState<MilestoneBannerState>(() => ({
    key: `init-${snapshot?.latest_event_seq ?? 0}`,
    trigger: null,
    label: snapshot
      ? gt`${snapshot.counts.done} done · ${snapshot.agents.length} agents`
      : gt`Studio standby`,
    department: undefined,
  }));

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simRef = useRef<StudioSimulation | null>(null);
  const hitTargetsRef = useRef<readonly StudioHitTarget[]>(EMPTY_HIT_TARGETS);
  const prevSnapshotRef = useRef<BatesBoardSnapshot | null>(snapshot);
  const dragStateRef = useRef<{
    dragging: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    originPanX: number;
    originPanY: number;
  }>({
    dragging: false,
    moved: false,
    startX: 0,
    startY: 0,
    originPanX: 0,
    originPanY: 0,
  });

  const actors = buildStaticSnapshotActors(snapshot);
  const occupancy: readonly CategoryRoomOccupancy[] = computeCategoryRoomOccupancy(
    actors,
    snapshot?.cards ?? [],
  );

  const activeHour =
    timeMode === "live"
      ? liveHour
      : timeMode === "custom"
        ? customHour
        : TIME_OF_DAY_PRESET_HOURS[timeMode];
  const lighting = getTimeOfDayLighting(activeHour);

  const receipts: BatesReceipt[] = [];
  for (const card of snapshot?.cards ?? []) {
    if (card.latest_receipt) {
      receipts.push(card.latest_receipt);
    }
  }
  const unlocks = snapshot
    ? evaluateStudioUnlocks({
        receipts,
        releases: snapshot.releases,
        events: [],
      })
    : null;

  const activeCardMap = new Map<string, BatesCardView>();
  for (const card of snapshot?.cards ?? []) {
    activeCardMap.set(card.id, card);
  }

  const targetActorId =
    selectedActorId ?? (hoveredTarget?.kind === "actor" ? hoveredTarget.id : null);
  const inspectedActor = targetActorId
    ? (actors.find((a) => a.agentId === targetActorId) ?? null)
    : null;
  const inspectedCard = inspectedActor?.currentCardId
    ? (activeCardMap.get(inspectedActor.currentCardId) ?? null)
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external BatesBoardStore for milestone triggers and sim updates
  useEffect(() => {
    const unsubscribe = activeStore.subscribe(() => {
      const next = activeStore.getState().snapshot;
      const prev = prevSnapshotRef.current;
      prevSnapshotRef.current = next;
      const nextMilestone = detectMilestoneUpdate(prev, next, gt);
      if (nextMilestone) {
        setMilestone(nextMilestone);
      }
      if (simRef.current && next) {
        simRef.current.syncBoardSnapshot(next);
      }
    });
    return unsubscribe;
  }, [activeStore, gt]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs wall-clock live hour timer while timeMode === "live"
  useEffect(() => {
    if (timeMode !== "live") return;
    const timer = window.setInterval(() => {
      const now = new Date();
      setLiveHour(now.getHours() + now.getMinutes() / 60);
    }, 30_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [timeMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks 1s lease TTL countdown clock while mounted
  useEffect(() => {
    const timer = window.setInterval(() => {
      setTickNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives imperative Canvas 2D requestAnimationFrame diorama render loop
  useEffect(() => {
    if (!simRef.current) {
      simRef.current = new StudioSimulation(
        createDefaultIsoStudioLayout(),
        createDefaultIsoStudioProps(),
      );
    }
    if (snapshot) {
      simRef.current.syncBoardSnapshot(snapshot);
    }

    let rafId = 0;
    let lastFrameMs = performance.now();

    const renderFrame = (now: number) => {
      const sim = simRef.current;
      const canvas = canvasRef.current;
      if (sim && canvas) {
        const dtMs = Math.min(120, Math.max(0, now - lastFrameMs));
        if (!isPaused && dtMs >= 32) {
          sim.step(1);
          lastFrameMs = now;
        }

        const baseMetrics = getDefaultIsoRoomMetrics(sim.getLayout(), { scale });
        if (canvas.width !== baseMetrics.canvasWidth) {
          canvas.width = baseMetrics.canvasWidth;
        }
        if (canvas.height !== baseMetrics.canvasHeight) {
          canvas.height = baseMetrics.canvasHeight;
        }

        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.imageSmoothingEnabled = false;
          ctx.clearRect(0, 0, canvas.width, canvas.height);

          const result = renderStudioSceneWithActors(ctx, {
            layout: sim.getLayout(),
            props: sim.getProps(),
            actors: sim.getActors(),
            lighting,
            tick: sim.getTick(),
            scale,
            originX: baseMetrics.originX + panOffset.x,
            originY: baseMetrics.originY + panOffset.y,
            canvasWidth: canvas.width,
            canvasHeight: canvas.height,
            hoveredActorId: hoveredTarget?.kind === "actor" ? hoveredTarget.id : null,
            selectedActorId,
            hoveredPropId: hoveredTarget?.kind === "prop" ? hoveredTarget.id : null,
            selectedPropId,
            showRoomLabels: true,
            showActorNameplates: true,
            paintBackdrop: true,
            collectHitTargets: true,
          });
          hitTargetsRef.current = result.hitTargets;
        }
      }
      rafId = window.requestAnimationFrame(renderFrame);
    };

    rafId = window.requestAnimationFrame(renderFrame);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [
    hoveredTarget,
    isPaused,
    lighting,
    panOffset.x,
    panOffset.y,
    scale,
    selectedActorId,
    selectedPropId,
    snapshot,
  ]);

  const toCanvasCoords = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * canvas.width,
      y: ((clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    dragStateRef.current = {
      dragging: true,
      moved: false,
      startX: event.clientX,
      startY: event.clientY,
      originPanX: panOffset.x,
      originPanY: panOffset.y,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    if (drag.dragging) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        drag.moved = true;
        setPanOffset({
          x: Math.round(drag.originPanX + dx),
          y: Math.round(drag.originPanY + dy),
        });
      }
      return;
    }

    const pt = toCanvasCoords(event.clientX, event.clientY);
    if (!pt) return;
    const hit = pickStudioHitTarget(hitTargetsRef.current, pt.x, pt.y);
    setHoveredTarget(hit);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const wasMoved = dragStateRef.current.moved;
    dragStateRef.current.dragging = false;
    if (wasMoved) return;

    const pt = toCanvasCoords(event.clientX, event.clientY);
    if (!pt) return;
    const hit = pickStudioHitTarget(hitTargetsRef.current, pt.x, pt.y);
    if (!hit) {
      setSelectedActorId(null);
      setSelectedPropId(null);
      return;
    }

    if (hit.kind === "actor") {
      setSelectedActorId((prev) => (prev === hit.id ? null : hit.id));
      setSelectedPropId(null);
      if (hit.categorySlug) {
        setSelectedCategory(hit.categorySlug);
      }
    } else {
      setSelectedPropId((prev) => (prev === hit.id ? null : hit.id));
      setSelectedActorId(null);
    }
  };

  const handlePointerLeave = () => {
    dragStateRef.current.dragging = false;
    setHoveredTarget(null);
  };

  const handleTriggerDemoDither = () => {
    setMilestone((prev) => ({
      key: `preview-${Date.now()}`,
      trigger: "card.done",
      label: prev.label,
      department: selectedCategory ?? "ui-designer",
    }));
  };

  const handleSelectCategoryRoom = (room: CategoryRoomOccupancy) => {
    setSelectedCategory((prev) => (prev === room.slug ? null : room.slug));
    const leadActor = room.activeActors[0];
    if (leadActor) {
      setSelectedActorId(leadActor.agentId);
      setSelectedPropId(null);
    }
  };

  const totalEphemeralWorkers = actors.filter((a) => a.isEphemeralLease).length;
  const totalExhibits = unlocks ? unlocks.unlockedIds.length + unlocks.lockedIds.length : 0;
  const unlockedExhibits = unlocks ? unlocks.unlockedIds.length : 0;
  const phaseLabel = presetDisplayLabel(lighting.phase, gt);
  const formattedHour = formatClockHour(activeHour);

  return (
    <section
      aria-label={gt`Bates Pixel Studio`}
      className={`flex h-full min-h-0 flex-col bg-background text-foreground ${className ?? ""}`}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 bg-card/70 px-3 py-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-md border border-border/80 bg-background/80 text-warning">
            <Building2 className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-xs font-semibold tracking-wide text-foreground uppercase">
                <T>Pixel Studio Diorama</T>
              </h2>
              <Badge variant="outline">
                <Users className="mr-1 h-3 w-3" aria-hidden="true" />
                <T>
                  <Var>{actors.length}</Var> crew
                </T>
              </Badge>
              {totalEphemeralWorkers > 0 ? (
                <Badge variant="secondary">
                  <Cpu className="mr-1 h-3 w-3" aria-hidden="true" />
                  <T>
                    <Var>{totalEphemeralWorkers}</Var> leased
                  </T>
                </Badge>
              ) : null}
            </div>
            <p className="text-2xs text-muted-foreground">
              <T>
                2:1 isometric category suites · <Var>{phaseLabel}</Var> (<Var>{formattedHour}</Var>)
              </T>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <DitherTransition
            trigger={milestone.trigger}
            activeKey={milestone.key}
            department={milestone.department}
            fringe={fringeEnabled}
            className="rounded-md"
          >
            <div className="flex items-center gap-1.5 rounded-md border border-border/75 bg-background/85 px-2 py-1 text-2xs text-foreground">
              <Layers className="h-3.5 w-3.5 text-success" aria-hidden="true" />
              <span className="max-w-[220px] truncate">{milestone.label}</span>
            </div>
          </DitherTransition>

          <Button
            type="button"
            size="xs"
            variant={fringeEnabled ? "secondary" : "outline"}
            onClick={() => setFringeEnabled((prev) => !prev)}
            aria-pressed={fringeEnabled}
            aria-label={gt`Toggle RGB chromatic dither fringe`}
          >
            {fringeEnabled ? <T>RGB Fringe On</T> : <T>RGB Fringe Off</T>}
          </Button>

          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={handleTriggerDemoDither}
            aria-label={gt`Preview Bayer dither transition`}
          >
            <T>Dither Wave</T>
          </Button>
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-background/50 px-3 py-1.5 text-2xs">
        <div
          className="flex flex-wrap items-center gap-1"
          role="group"
          aria-label={gt`Time of day`}
        >
          <Clock className="mr-1 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          <Button
            type="button"
            size="xs"
            variant={timeMode === "live" ? "default" : "ghost"}
            onClick={() => setTimeMode("live")}
          >
            <T>Live</T>
          </Button>
          {TIME_OF_DAY_PRESETS.map((preset) => (
            <Button
              key={preset}
              type="button"
              size="xs"
              variant={timeMode === preset ? "default" : "ghost"}
              onClick={() => {
                setTimeMode(preset);
                setCustomHour(TIME_OF_DAY_PRESET_HOURS[preset]);
              }}
            >
              {presetDisplayLabel(preset, gt)}
            </Button>
          ))}
          <label className="ml-2 flex items-center gap-1.5 text-muted-foreground">
            <span className="sr-only">
              <T>Studio hour</T>
            </span>
            <input
              type="range"
              min={0}
              max={23.5}
              step={0.5}
              value={activeHour}
              onChange={(event) => {
                setTimeMode("custom");
                setCustomHour(Number(event.target.value));
              }}
              aria-label={gt`Studio hour of day`}
              className="h-1.5 w-24 accent-primary"
            />
            <span className="w-10 font-mono text-3xs tabular-nums">{formattedHour}</span>
          </label>
        </div>

        <div className="flex items-center gap-1">
          {unlocks ? (
            <span className="mr-2 hidden text-3xs text-muted-foreground sm:inline">
              <T>
                Exhibits <Var>{unlockedExhibits}</Var>/<Var>{totalExhibits}</Var>
              </T>
            </span>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="outline"
            onClick={() => setIsPaused((prev) => !prev)}
            aria-label={isPaused ? gt`Resume studio simulation` : gt`Pause studio simulation`}
          >
            {isPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="outline"
            onClick={() => setScale((prev) => Math.max(1, prev - 1))}
            aria-label={gt`Zoom out pixel studio`}
          >
            <Minus className="h-3.5 w-3.5" />
          </Button>
          <span className="w-7 text-center font-mono text-3xs text-muted-foreground">{scale}x</span>
          <Button
            type="button"
            size="icon-xs"
            variant="outline"
            onClick={() => setScale((prev) => Math.min(4, prev + 1))}
            aria-label={gt`Zoom in pixel studio`}
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="outline"
            onClick={() => setPanOffset({ x: 0, y: 0 })}
            aria-label={gt`Center studio camera`}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="outline"
            onClick={() => {
              if (simRef.current && snapshot) {
                simRef.current.syncBoardSnapshot(snapshot);
              }
            }}
            aria-label={gt`Resync studio agents`}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="scrollbar-gutter-both relative flex flex-1 items-center justify-center overflow-auto p-3">
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerLeave={handlePointerLeave}
            aria-label={gt`Isometric studio floor canvas`}
            className="max-h-full max-w-full cursor-grab rounded-lg border border-border/60 bg-card shadow-2xl active:cursor-grabbing"
            style={{ imageRendering: "pixelated" }}
          />

          {hoveredTarget ? (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-none absolute top-4 left-4 z-20 max-w-xs rounded-lg border border-border/90 bg-card/95 px-3 py-2 text-xs shadow-xl backdrop-blur"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">{hoveredTarget.label}</span>
                {hoveredTarget.categorySlug ? (
                  <span
                    className="rounded px-1.5 py-0.5 text-3xs font-semibold uppercase"
                    style={{
                      backgroundColor: `${BATES_CATEGORY_ROOMS[hoveredTarget.categorySlug].accentColor}26`,
                      color: BATES_CATEGORY_ROOMS[hoveredTarget.categorySlug].accentColor,
                    }}
                  >
                    {BATES_CATEGORY_ROOMS[hoveredTarget.categorySlug].label}
                  </span>
                ) : null}
              </div>
              {hoveredTarget.kind === "actor" ? (
                <div className="mt-1 space-y-0.5 text-2xs text-muted-foreground">
                  {hoveredTarget.cardTitle ? (
                    <div className="truncate text-foreground/90">
                      {hoveredTarget.cardId ? `${hoveredTarget.cardId}: ` : ""}
                      {hoveredTarget.cardTitle}
                    </div>
                  ) : (
                    <div>
                      <T>No active card assigned</T>
                    </div>
                  )}
                  <div className="flex items-center gap-2 text-3xs">
                    <span>
                      {hoveredTarget.isEphemeralLease ? (
                        <T>Ephemeral worker</T>
                      ) : (
                        <T>Persistent crew</T>
                      )}
                    </span>
                    <span>·</span>
                    <span>{formatLeaseCountdown(hoveredTarget.leaseExpiresAt, tickNowMs, gt)}</span>
                  </div>
                </div>
              ) : (
                <div className="mt-0.5 text-2xs text-muted-foreground">
                  <T>
                    Prop: <Var>{hoveredTarget.propType ?? hoveredTarget.id}</Var>
                  </T>
                </div>
              )}
            </div>
          ) : null}
        </div>

        {inspectedActor ? (
          <aside
            aria-label={gt`Agent inspector`}
            className="flex w-72 shrink-0 flex-col border-l border-border/75 bg-card/90 p-3 text-xs"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5">
                  <h3 className="text-sm font-semibold text-foreground">
                    {inspectedActor.displayName}
                  </h3>
                  <Badge variant="outline">{inspectedActor.animState}</Badge>
                </div>
                <p className="mt-0.5 font-mono text-3xs text-muted-foreground">
                  {inspectedActor.agentId}
                </p>
              </div>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                onClick={() => setSelectedActorId(null)}
                aria-label={gt`Close inspector`}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>

            <div className="mt-3 space-y-2 rounded-md border border-border/70 bg-background/70 p-2.5">
              <div className="flex items-center justify-between text-2xs">
                <span className="text-muted-foreground">
                  <T>Category Room</T>
                </span>
                <span
                  className="font-medium"
                  style={{ color: BATES_CATEGORY_ROOMS[inspectedActor.categorySlug].accentColor }}
                >
                  {BATES_CATEGORY_ROOMS[inspectedActor.categorySlug].label}
                </span>
              </div>
              <div className="flex items-center justify-between text-2xs">
                <span className="text-muted-foreground">
                  <T>Lease Mode</T>
                </span>
                <span className="text-foreground">
                  {inspectedActor.isEphemeralLease ? <T>Ephemeral Lease</T> : <T>Crew Seat</T>}
                </span>
              </div>
              <div className="flex items-center justify-between text-2xs">
                <span className="text-muted-foreground">
                  <T>Lease TTL</T>
                </span>
                <span className="font-mono text-3xs text-foreground">
                  {formatLeaseCountdown(inspectedActor.leaseExpiresAt, tickNowMs, gt)}
                </span>
              </div>
              <div className="flex items-center justify-between text-2xs">
                <span className="text-muted-foreground">
                  <T>Workstation</T>
                </span>
                <span className="font-mono text-3xs text-foreground">
                  {inspectedActor.seatId ?? gt`Roaming`}
                </span>
              </div>
            </div>

            <div className="mt-3 rounded-md border border-border/70 bg-background/70 p-2.5">
              <div className="text-3xs font-medium tracking-wide text-muted-foreground uppercase">
                <T>Assigned Card</T>
              </div>
              {inspectedCard ? (
                <div className="mt-1.5 space-y-1.5">
                  <div className="font-medium text-foreground">{inspectedCard.title}</div>
                  <div className="flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
                    <Badge variant="secondary">{inspectedCard.kanvas_state}</Badge>
                    <span className="font-mono">{inspectedCard.id}</span>
                  </div>
                  {onSelectCard ? (
                    <Button
                      type="button"
                      size="xs"
                      className="mt-1 w-full"
                      onClick={() => onSelectCard(inspectedCard.id)}
                    >
                      <T>Open Card Details</T>
                    </Button>
                  ) : null}
                </div>
              ) : (
                <p className="mt-1 text-2xs text-muted-foreground">
                  {inspectedActor.currentCardTitle ?? gt`Idle in studio lounge`}
                </p>
              )}
            </div>
          </aside>
        ) : null}
      </div>

      <footer
        aria-label={gt`Category room occupancy`}
        className="grid grid-cols-2 gap-1.5 border-t border-border/75 bg-card/80 px-3 py-2 sm:grid-cols-4 lg:grid-cols-7"
      >
        {occupancy.map((room) => {
          const isSelected = selectedCategory === room.slug;
          const activeCardsCount = room.activeCards.length;
          const leasedCount = room.ephemeralCount;
          return (
            <button
              key={room.slug}
              type="button"
              onClick={() => handleSelectCategoryRoom(room)}
              aria-pressed={isSelected}
              className={`flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left transition-colors ${
                isSelected
                  ? "border-primary/70 bg-background text-foreground"
                  : "border-border/70 bg-background/60 text-muted-foreground hover:border-border hover:text-foreground"
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 shrink-0 rounded-xs"
                    style={{ backgroundColor: room.accentColor }}
                  />
                  <span className="truncate text-2xs font-medium text-foreground">
                    {room.label}
                  </span>
                </div>
                <div className="mt-0.5 text-3xs text-muted-foreground">
                  <T>
                    <Var>{activeCardsCount}</Var> cards
                  </T>
                  {leasedCount > 0 ? (
                    <T>
                      {" "}
                      · <Var>{leasedCount}</Var> leased
                    </T>
                  ) : null}
                </div>
              </div>
              <Badge variant={room.activeActors.length > 0 ? "default" : "outline"}>
                {room.activeActors.length}
              </Badge>
            </button>
          );
        })}
      </footer>
    </section>
  );
}
