import {
  type BatesBoardStore,
  type BatesBoardStoreState,
} from "@t3tools/client-runtime/bates-board-store";
import type { BatesCardView } from "@t3tools/contracts/bates";
import { T, useGT, useMessages } from "gt-react";
import {
  Bot,
  CheckCircle2,
  Columns3,
  Crosshair,
  Eye,
  EyeOff,
  Flame,
  GitBranch,
  History,
  Layers,
  Lock,
  Maximize2,
  Minus,
  OctagonAlert,
  Plus,
  Rows3,
  User,
  X,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";

import {
  GRAPH_CONSTANTS,
  UNGROUPED_COLOR,
  curvePath,
  type GraphOrientation,
  type PlacedEdge,
  type PlacedLane,
  type PlacedStub,
} from "../../../../../packages/bates-graph/src/index.ts";
import { batesAppBoardStore } from "~/bates/batesShellLogic";
import { Badge } from "~/components/ui/badge";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { toggleDoneStubGroup, type GraphGroupFilter } from "./graphLanes.ts";
import {
  DEFAULT_GRAPH_CAMERA,
  DEFAULT_LEVEL_GAP,
  MAX_LEVEL_GAP,
  MAX_ZOOM,
  MIN_LEVEL_GAP,
  MIN_ZOOM,
  buildGraphViewModel,
  cardAccentColor,
  cardStateLabel,
  clampCamera,
  clampNumber,
  computeFitCamera,
  computeFocusCamera,
  isCardBlocked,
  isEdgeYoloHighlighted,
  mapCardColumnToGraphState,
  panCameraBy,
  zoomCameraAtPoint,
  type CardCategoryBadge,
  type CardWorkerLeaseBadge,
  type GraphCamera,
  type GraphViewModel,
} from "./graphViewLogic.ts";

export interface GraphViewProps {
  readonly store?: BatesBoardStore | undefined;
  readonly state?: BatesBoardStoreState | undefined;
  readonly selectedCardId?: string | null | undefined;
  readonly onSelectCard?: ((card: BatesCardView) => void) | undefined;
  readonly onResetFilters?: (() => void) | undefined;
  readonly workspaceKey?: string | undefined;
  readonly className?: string | undefined;
}

interface PersistedGraphPrefs {
  readonly orientation: GraphOrientation;
  readonly levelGap: number;
  readonly showDone: boolean;
  readonly camera: GraphCamera;
}

function readPersistedPrefs(storageKey: string | null): PersistedGraphPrefs | null {
  if (!storageKey || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedGraphPrefs> | null;
    if (
      !parsed ||
      (parsed.orientation !== "horizontal" && parsed.orientation !== "vertical") ||
      typeof parsed.showDone !== "boolean" ||
      typeof parsed.levelGap !== "number" ||
      !Number.isFinite(parsed.levelGap) ||
      parsed.levelGap < MIN_LEVEL_GAP ||
      parsed.levelGap > MAX_LEVEL_GAP ||
      !parsed.camera ||
      ![parsed.camera.k, parsed.camera.x, parsed.camera.y].every(Number.isFinite) ||
      parsed.camera.k < MIN_ZOOM ||
      parsed.camera.k > MAX_ZOOM
    ) {
      return null;
    }
    return {
      orientation: parsed.orientation,
      levelGap: parsed.levelGap,
      showDone: parsed.showDone,
      camera: parsed.camera,
    };
  } catch {
    return null;
  }
}

function savePersistedPrefs(storageKey: string | null, prefs: PersistedGraphPrefs): void {
  if (!storageKey || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function pillButtonClass(active: boolean): string {
  return cn(
    "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:transition-colors motion-safe:duration-150",
    active
      ? "border-primary/60 bg-primary/15 text-foreground"
      : "border-border/80 bg-card text-muted-foreground hover:bg-accent/60 hover:text-foreground",
  );
}

export function GraphView({
  store = batesAppBoardStore,
  state: stateProp,
  selectedCardId: selectedCardIdProp,
  onSelectCard,
  onResetFilters,
  workspaceKey,
  className,
}: GraphViewProps) {
  const gt = useGT();
  const m = useMessages();
  const subscribedState = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const boardState = stateProp ?? subscribedState;

  const storageKey = workspaceKey ? `bates.graph.v1.${workspaceKey}` : null;
  const [savedPrefs] = useState<PersistedGraphPrefs | null>(() => readPersistedPrefs(storageKey));

  const [orientation, setOrientation] = useState<GraphOrientation>(
    savedPrefs?.orientation ?? "horizontal",
  );
  const [levelGap, setLevelGap] = useState<number>(savedPrefs?.levelGap ?? DEFAULT_LEVEL_GAP);
  const [showDone, setShowDone] = useState<boolean>(savedPrefs?.showDone ?? true);
  const [expandedDoneGroups, setExpandedDoneGroups] = useState<Set<string>>(() => new Set());
  const [groupFilter, setGroupFilter] = useState<GraphGroupFilter>("all");
  const [yoloOnlyHighlight, setYoloOnlyHighlight] = useState<boolean>(false);
  const [hoveredCardId, setHoveredCardId] = useState<string | null>(null);
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null);
  const [panel, setPanel] = useState<"history" | "suggest" | null>(null);
  const [historyQuery, setHistoryQuery] = useState<string>("");
  const [camera, setCamera] = useState<GraphCamera>(savedPrefs?.camera ?? DEFAULT_GRAPH_CAMERA);
  const [cameraAnimated, setCameraAnimated] = useState<boolean>(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const panStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const initialFramedRef = useRef<boolean>(false);

  const effectiveSelectedCardId =
    selectedCardIdProp !== undefined ? selectedCardIdProp : boardState.selectedCardId;
  const focusedTaskId = hoveredCardId ?? effectiveSelectedCardId;

  const model: GraphViewModel = buildGraphViewModel(boardState, {
    orientation,
    levelGap,
    showDone,
    expandedDoneGroups,
    groupFilter,
    focusedTaskId,
  });

  const { layout, yolo } = model;
  const isVertical = layout.vertical;

  const persist = (patch: Partial<PersistedGraphPrefs>) => {
    if (!initialFramedRef.current || groupFilter !== "all") return;
    savePersistedPrefs(storageKey, {
      orientation: patch.orientation ?? orientation,
      levelGap: patch.levelGap ?? levelGap,
      showDone: patch.showDone ?? showDone,
      camera: patch.camera ?? camera,
    });
  };

  const applyCamera = (next: GraphCamera, animate = true) => {
    const clamped = clampCamera(next);
    setCameraAnimated(animate);
    setCamera(clamped);
    persist({ camera: clamped });
  };

  const toggleOrientation = () => {
    const next: GraphOrientation = orientation === "horizontal" ? "vertical" : "horizontal";
    setOrientation(next);
    persist({ orientation: next });
  };

  const toggleShowDone = () => {
    const next = !showDone;
    setShowDone(next);
    persist({ showDone: next });
  };

  const adjustLevelGap = (delta: number) => {
    const next = clampNumber(levelGap + delta, MIN_LEVEL_GAP, MAX_LEVEL_GAP);
    setLevelGap(next);
    persist({ levelGap: next });
  };

  const fitGraphToViewport = (preferFocus = false) => {
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || layout.width <= 0 || layout.height <= 0) {
      return;
    }
    const viewport = { width: rect.width, height: rect.height };
    const next = preferFocus
      ? computeFocusCamera(viewport, layout, model.cards)
      : computeFitCamera(viewport, layout);
    applyCamera(next, true);
  };

  const frameKey = `${orientation}:${String(groupFilter)}:${String(showDone)}`;
  const framedKeyRef = useRef<string>("");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frames camera to viewport bounds on mount and orientation/filter changes via observeResize
  useEffect(() => {
    const changed = framedKeyRef.current !== frameKey;
    if ((initialFramedRef.current && !changed) || model.tasks.length === 0) return;
    const el = viewportRef.current;
    if (!el) return;

    const frame = (): boolean => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const prior = !initialFramedRef.current ? savedPrefs?.camera : undefined;
      initialFramedRef.current = true;
      framedKeyRef.current = frameKey;

      if (prior) {
        for (const point of layout.pos.values()) {
          const cx = prior.x + (point.x + GRAPH_CONSTANTS.CW / 2) * prior.k;
          const cy = prior.y + (point.y + GRAPH_CONSTANTS.CH / 2) * prior.k;
          if (cx > 0 && cx < rect.width && cy > 0 && cy < rect.height) {
            setCameraAnimated(false);
            setCamera(clampCamera(prior));
            return true;
          }
        }
      }

      setCameraAnimated(false);
      setCamera(
        computeFocusCamera({ width: rect.width, height: rect.height }, layout, model.cards),
      );
      return true;
    };

    if (frame()) return;
    const stopObserving = observeResize(el, () => {
      if (frame()) stopObserving();
    });
    return stopObserving;
  }, [frameKey, layout, model.cards, model.tasks.length, savedPrefs, framedKeyRef, viewportRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers global graph keyboard shortcuts while mounted
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      switch (event.key) {
        case "l":
        case "L":
          event.preventDefault();
          toggleOrientation();
          break;
        case "h":
        case "H":
          event.preventDefault();
          toggleShowDone();
          break;
        case "f":
        case "F":
          event.preventDefault();
          fitGraphToViewport(false);
          break;
        case "[":
          event.preventDefault();
          adjustLevelGap(-30);
          break;
        case "]":
          event.preventDefault();
          adjustLevelGap(30);
          break;
        case "=":
        case "+":
          event.preventDefault();
          applyCamera({ ...camera, k: camera.k + 0.15 }, true);
          break;
        case "-":
          event.preventDefault();
          applyCamera({ ...camera, k: camera.k - 0.15 }, true);
          break;
        case "Escape":
          setPanel(null);
          break;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const handleSelectCard = (card: BatesCardView) => {
    store.selectCard(card.id);
    onSelectCard?.(card);
  };

  const handleToggleStub = (stub: PlacedStub) => {
    setExpandedDoneGroups((prev) => toggleDoneStubGroup(prev, stub.groupId));
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    if (event.ctrlKey || event.metaKey || Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
      const factor = event.deltaY < 0 ? 1.1 : 0.9;
      applyCamera(
        zoomCameraAtPoint(camera, factor, event.clientX - rect.left, event.clientY - rect.top),
        false,
      );
    } else {
      applyCamera(panCameraBy(camera, -event.deltaX, -event.deltaY), false);
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest('[data-graph-interactive="true"]')) return;
    panStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origX: camera.x,
      origY: camera.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panStateRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    applyCamera(
      {
        ...camera,
        x: pan.origX + (event.clientX - pan.startX),
        y: pan.origY + (event.clientY - pan.startY),
      },
      false,
    );
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panStateRef.current;
    if (pan && pan.pointerId === event.pointerId) {
      panStateRef.current = null;
    }
  };

  const isEmptyCanvas = layout.pos.size === 0 && layout.stubs.length === 0;

  return (
    <section
      data-testid="bates-graph-view"
      aria-label={gt`Task Dependency Graph`}
      className={cn(
        "relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground",
        className,
      )}
    >
      {/* Toolbar */}
      <div
        data-graph-toolbar="true"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-card/90 px-3 py-2 text-xs"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setGroupFilter("all")}
            className={pillButtonClass(groupFilter === "all")}
          >
            <Layers className="size-3.5" />
            <span>
              <T>All lanes</T> (<span className="tabular-nums">{model.tasks.length}</span>)
            </span>
          </button>

          {model.groups.map((group) => {
            const active = groupFilter === group.id;
            const hasLive = model.tasks.some((t) => t.groupId === group.id && t.state !== "done");
            if (!active && !hasLive) return null;
            const count = model.tasks.filter((t) => t.groupId === group.id).length;
            const color = group.color ?? "var(--muted-foreground)";
            return (
              <button
                key={group.id}
                type="button"
                onClick={() => setGroupFilter((prev) => (prev === group.id ? "all" : group.id))}
                className={pillButtonClass(active)}
                style={
                  active
                    ? {
                        borderColor: color,
                        backgroundColor: `color-mix(in srgb, ${color} 16%, var(--card))`,
                      }
                    : undefined
                }
              >
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
                <span className="truncate">{group.name}</span>
                <span className="text-muted-foreground tabular-nums">{count}</span>
              </button>
            );
          })}

          {model.hasUngroupedActive && (
            <button
              type="button"
              onClick={() => setGroupFilter((prev) => (prev === null ? "all" : null))}
              className={pillButtonClass(groupFilter === null)}
            >
              <span>
                <T>Ungrouped</T>
              </span>
            </button>
          )}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {/* Completion progress */}
          <div
            data-testid="graph-progress"
            className="inline-flex h-7 items-center gap-2 rounded-md border border-border/80 bg-background px-2.5"
          >
            <div
              role="progressbar"
              aria-label={gt`Graph completion`}
              aria-valuemin={0}
              aria-valuemax={model.progressTotal}
              aria-valuenow={model.progressDone}
              className="h-1.5 w-14 overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full bg-success motion-safe:transition-all motion-safe:duration-300"
                style={{ width: `${String(model.progressPercent)}%` }}
              />
            </div>
            <span className="text-2xs font-medium text-muted-foreground tabular-nums">
              {model.progressDone}/{model.progressTotal} ({model.progressPercent}%)
            </span>
          </div>

          {yolo.activeCount > 0 && (
            <button
              type="button"
              data-testid="yolo-chip"
              aria-pressed={yoloOnlyHighlight}
              aria-label={gt`Highlight YOLO execution chain`}
              onClick={() => setYoloOnlyHighlight((prev) => !prev)}
              className={cn(
                pillButtonClass(yoloOnlyHighlight),
                "border-warning/40 bg-warning/10 text-warning-foreground hover:bg-warning/15",
              )}
            >
              <Flame className="size-3.5 text-warning" />
              <span className="tabular-nums">
                {gt`YOLO`} · {yolo.activeCount}
              </span>
            </button>
          )}

          {model.suggestions.size > 0 && (
            <button
              type="button"
              aria-expanded={panel === "suggest"}
              onClick={() => setPanel((prev) => (prev === "suggest" ? null : "suggest"))}
              className={pillButtonClass(panel === "suggest")}
            >
              <GitBranch className="size-3.5" />
              <span className="tabular-nums">{gt`Suggestions (${model.suggestions.size})`}</span>
            </button>
          )}

          <button
            type="button"
            aria-expanded={panel === "history"}
            onClick={() => setPanel((prev) => (prev === "history" ? null : "history"))}
            className={pillButtonClass(panel === "history")}
          >
            <History className="size-3.5" />
            <span className="tabular-nums">{gt`History (${model.historyCards.length})`}</span>
          </button>

          <button
            type="button"
            onClick={toggleOrientation}
            aria-label={gt`Toggle graph orientation`}
            className={pillButtonClass(false)}
          >
            {isVertical ? <Rows3 className="size-3.5" /> : <Columns3 className="size-3.5" />}
            <span>{isVertical ? gt`Vertical` : gt`Horizontal`}</span>
            <kbd className="rounded border border-border/80 px-1 text-4xs text-muted-foreground">
              L
            </kbd>
          </button>

          <button
            type="button"
            onClick={toggleShowDone}
            aria-pressed={showDone}
            aria-label={gt`Show or hide completed tasks`}
            className={pillButtonClass(!showDone)}
          >
            {showDone ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
            <span className="tabular-nums">{gt`Done (${model.doneCount})`}</span>
          </button>

          <div className="inline-flex h-7 items-center rounded-md border border-border/80 bg-card px-1">
            <button
              type="button"
              onClick={() => adjustLevelGap(-30)}
              aria-label={gt`Tighten depth spacing`}
              className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            >
              <Minus className="size-3" />
            </button>
            <span className="px-1.5 text-3xs text-muted-foreground tabular-nums">
              {gt`gap ${levelGap}`}
            </span>
            <button
              type="button"
              onClick={() => adjustLevelGap(30)}
              aria-label={gt`Widen depth spacing`}
              className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            >
              <Plus className="size-3" />
            </button>
          </div>
        </div>
      </div>

      {/* History / Suggestions overlay */}
      {panel !== null && (
        <div
          className="absolute inset-x-4 top-13 z-30 mx-auto max-h-[65%] max-w-xl overflow-auto rounded-lg border border-border bg-popover p-4 text-xs shadow-xl"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setPanel(null);
            }
          }}
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <strong className="text-sm font-semibold text-foreground">
              {panel === "history" ? gt`Completed tasks` : gt`Suggested lanes`}
            </strong>
            <button
              type="button"
              aria-label={gt`Close panel`}
              onClick={() => setPanel(null)}
              className={pillButtonClass(false)}
            >
              <X className="size-3.5" />
              <span>{gt`Close`}</span>
            </button>
          </div>
          {panel === "history" ? (
            <>
              <input
                type="search"
                aria-label={gt`Search completed tasks`}
                placeholder={gt`Search by task, ID or lane`}
                value={historyQuery}
                onChange={(event) => setHistoryQuery(event.target.value)}
                className="mb-2 w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-inset"
              />
              <div className="flex flex-col gap-1">
                {model.historyCards
                  .filter((card) => {
                    const q = historyQuery.trim().toLowerCase();
                    if (!q) return true;
                    const groupName =
                      model.groups.find((g) => g.id === card.group_id)?.name ?? gt`Ungrouped`;
                    return [card.id, card.display_id ?? "", card.title, groupName]
                      .join(" ")
                      .toLowerCase()
                      .includes(q);
                  })
                  .map((card) => {
                    const groupName =
                      model.groups.find((g) => g.id === card.group_id)?.name ?? gt`Ungrouped`;
                    return (
                      <button
                        key={card.id}
                        type="button"
                        onClick={() => {
                          setPanel(null);
                          handleSelectCard(card);
                        }}
                        className="flex w-full cursor-pointer flex-col rounded-md px-2.5 py-1.5 text-left hover:bg-accent"
                      >
                        <span className="text-3xs text-muted-foreground">
                          {groupName} · {card.display_id ?? card.id}
                        </span>
                        <span className="font-medium text-foreground">{card.title}</span>
                      </button>
                    );
                  })}
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-2">
              {[...model.suggestions].map(([cardId, suggestion]) => {
                const card = model.cardById.get(cardId);
                if (!card) return null;
                return (
                  <div
                    key={cardId}
                    className="flex items-center justify-between gap-3 rounded-md border border-border/70 bg-card/70 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{card.title}</p>
                      <p className="text-2xs text-muted-foreground">
                        {m(suggestion.reason)} → {suggestion.group.name}
                      </p>
                    </div>
                    <Badge size="sm" variant="secondary">
                      {suggestion.group.name}
                    </Badge>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Interactive pan/zoom canvas */}
      <div
        ref={viewportRef}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          panStateRef.current = null;
        }}
        className="relative min-h-0 flex-1 cursor-grab overflow-hidden active:cursor-grabbing"
        style={{
          backgroundImage:
            "radial-gradient(circle, color-mix(in srgb, var(--muted-foreground) 20%, transparent) 1px, transparent 1px)",
          backgroundSize: "22px 22px",
        }}
      >
        {isEmptyCanvas ? (
          <div className="flex h-full items-center justify-center p-8 text-center">
            <div
              data-testid="graph-empty-state"
              className="max-w-sm space-y-3 rounded-xl border border-dashed border-border bg-card/90 p-6 shadow-xs"
            >
              <p className="text-sm font-semibold text-foreground">
                {model.hasSnapshot
                  ? gt`No tasks match the active graph view`
                  : gt`Waiting for board snapshot stream`}
              </p>
              <p className="text-xs text-muted-foreground">
                {model.historyCards.length > 0
                  ? gt`${model.historyCards.length} completed tasks are available in History.`
                  : gt`Adjust lane or board filters to display dependency nodes.`}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {model.historyCards.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowDone(true);
                      persist({ showDone: true });
                      setPanel("history");
                    }}
                    className={pillButtonClass(false)}
                  >
                    <History className="size-3.5" />
                    <span>{gt`Open History`}</span>
                  </button>
                )}
                {groupFilter !== "all" && (
                  <button
                    type="button"
                    onClick={() => setGroupFilter("all")}
                    className={pillButtonClass(false)}
                  >
                    <Layers className="size-3.5" />
                    <span>{gt`All lanes`}</span>
                  </button>
                )}
                {onResetFilters && (
                  <button type="button" onClick={onResetFilters} className={pillButtonClass(false)}>
                    <span>{gt`Reset filters`}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            style={{
              width: layout.width,
              height: layout.height,
              transform: `translate(${String(camera.x)}px, ${String(camera.y)}px) scale(${String(camera.k)})`,
              transformOrigin: "0 0",
              transition: cameraAnimated
                ? "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)"
                : "none",
            }}
            className="relative"
          >
            {/* Swimlane tracks */}
            {layout.lanes.map((lane: PlacedLane) => {
              const laneColor =
                lane.color === UNGROUPED_COLOR ? "var(--muted-foreground)" : lane.color;
              return (
                <div
                  key={lane.id ?? "__ungrouped__"}
                  data-lane-id={lane.id ?? ""}
                  style={{
                    left: lane.left,
                    top: lane.top,
                    width: Math.max(220, lane.width),
                    height: Math.max(120, lane.height),
                    borderColor: `color-mix(in srgb, ${laneColor} 30%, var(--border))`,
                    backgroundColor: `color-mix(in srgb, ${laneColor} 4%, var(--card))`,
                  }}
                  className="absolute rounded-lg border"
                >
                  <div
                    className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5 text-2xs"
                    style={{
                      backgroundColor: `color-mix(in srgb, ${laneColor} 8%, transparent)`,
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: laneColor }}
                      />
                      <span className="truncate font-semibold text-foreground">{lane.name}</span>
                    </div>
                    <span className="flex shrink-0 items-center gap-2 text-2xs text-muted-foreground tabular-nums">
                      <span
                        role="progressbar"
                        aria-label={gt`${lane.name} completion`}
                        aria-valuemin={0}
                        aria-valuemax={lane.total}
                        aria-valuenow={lane.done}
                        className="h-1.5 w-12 overflow-hidden rounded-full bg-muted"
                      >
                        <span
                          className="block h-full rounded-full"
                          style={{
                            backgroundColor: laneColor,
                            width: `${String(Math.round((100 * lane.done) / Math.max(1, lane.total)))}%`,
                          }}
                        />
                      </span>
                      {lane.done}/{lane.total}
                    </span>
                  </div>
                </div>
              );
            })}

            {/* Dependency SVG Layer */}
            <svg
              width={Math.max(1, layout.width)}
              height={Math.max(1, layout.height)}
              className="pointer-events-none absolute inset-0 overflow-visible"
            >
              <defs>
                <marker
                  id="bates-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--muted-foreground)" />
                </marker>
                <marker
                  id="bates-arrow-live"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--info)" />
                </marker>
                <marker
                  id="bates-arrow-yolo"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--warning)" />
                </marker>
              </defs>

              {layout.edges.map((edge: PlacedEdge) => {
                const key = `${edge.from}>${edge.to}`;
                const fromCard = model.cardById.get(edge.from);
                const toCard = model.cardById.get(edge.to);
                const isImpliedHidden =
                  edge.implied === true && edge.revealed !== true && hoveredEdgeKey !== key;
                const isLive =
                  fromCard?.column === "in_progress" || toCard?.column === "in_progress";
                const isYolo = isEdgeYoloHighlighted(edge, yolo);
                const isDimmedByFocus =
                  layout.focus !== undefined && !edge.focused && hoveredEdgeKey !== key;
                const isDimmedByYolo = yoloOnlyHighlight && !isYolo;
                const strokeColor = isYolo
                  ? "var(--warning)"
                  : isLive
                    ? "var(--info)"
                    : "var(--muted-foreground)";
                const markerEnd = isYolo
                  ? "url(#bates-arrow-yolo)"
                  : isLive
                    ? "url(#bates-arrow-live)"
                    : "url(#bates-arrow)";
                const d = curvePath(edge.segs);

                return (
                  <g
                    key={key}
                    data-edge-key={key}
                    data-edge-yolo={isYolo ? "true" : "false"}
                    style={{
                      display: isImpliedHidden ? "none" : undefined,
                      opacity: isDimmedByFocus || isDimmedByYolo ? 0.16 : 1,
                    }}
                  >
                    <path
                      d={d}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={
                        isYolo ? 2.75 : hoveredEdgeKey === key || edge.focused ? 2.25 : 1.5
                      }
                      strokeDasharray={edge.implied ? "5 4" : undefined}
                      markerEnd={markerEnd}
                    />
                    <path
                      data-graph-interactive="true"
                      d={d}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={12}
                      className="pointer-events-auto cursor-pointer"
                      onMouseEnter={() => setHoveredEdgeKey(key)}
                      onMouseLeave={() => setHoveredEdgeKey((prev) => (prev === key ? null : prev))}
                    />
                  </g>
                );
              })}
            </svg>

            {/* Folded "N done" stubs */}
            {layout.stubs.map((stub) => (
              <button
                key={stub.key}
                type="button"
                data-graph-interactive="true"
                data-testid={`graph-done-stub-${stub.groupId ?? "ungrouped"}`}
                onClick={() => handleToggleStub(stub)}
                style={{
                  left: stub.x,
                  top: stub.y,
                  width: GRAPH_CONSTANTS.CW,
                  height: GRAPH_CONSTANTS.STUB,
                }}
                className="absolute flex cursor-pointer items-center justify-between rounded-md border border-dashed border-border bg-card/85 px-3 font-mono text-xs text-muted-foreground hover:border-primary/60 hover:text-foreground"
              >
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="size-3.5 text-success" />
                  <span>
                    {stub.open
                      ? gt`Collapse ${stub.ids.length} done`
                      : gt`${stub.folded.length} done`}
                  </span>
                </span>
                <span className="text-3xs text-muted-foreground">
                  {stub.open ? gt`Hide` : gt`Expand`}
                </span>
              </button>
            ))}

            {/* Task cards */}
            {model.tasks.map((task) => {
              const coord = layout.pos.get(task.id);
              const card = model.cardById.get(task.id);
              if (!coord || !card) return null;

              const isSelected = effectiveSelectedCardId === card.id;
              const isYoloCovered = yolo.coveredSet.has(card.id);
              const isStopBefore =
                yolo.stopBeforeSet.has(card.id) || card.yolo_mode === "yolo_before";
              const isFocusDimmed =
                layout.focus !== undefined &&
                !layout.focus.upstream.has(card.id) &&
                !layout.focus.downstream.has(card.id);
              const isYoloDimmed = yoloOnlyHighlight && !isYoloCovered && !isStopBefore;

              return (
                <GraphCardNode
                  key={card.id}
                  card={card}
                  x={coord.x}
                  y={coord.y}
                  isSelected={isSelected}
                  isYoloCovered={isYoloCovered}
                  isStopBefore={isStopBefore}
                  dimmed={isFocusDimmed || isYoloDimmed}
                  categoryBadge={model.categoryBadges.get(card.id) ?? null}
                  workerBadge={model.workerBadges.get(card.id) ?? null}
                  onSelect={handleSelectCard}
                  onHoverStart={() => setHoveredCardId(card.id)}
                  onHoverEnd={() => setHoveredCardId((prev) => (prev === card.id ? null : prev))}
                />
              );
            })}
          </div>
        )}

        {/* Floating zoom & fit controls */}
        <div
          data-graph-interactive="true"
          data-testid="graph-zoom-bar"
          className="absolute right-3 bottom-3 flex items-center gap-1 rounded-lg border border-border/80 bg-card/95 p-1 font-mono shadow-lg backdrop-blur-xs"
        >
          <button
            type="button"
            onClick={() => applyCamera({ ...camera, k: camera.k - 0.15 }, true)}
            aria-label={gt`Zoom out`}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          >
            <Minus className="size-3.5" />
          </button>
          <span className="min-w-10 text-center text-3xs text-muted-foreground tabular-nums">
            {Math.round(camera.k * 100)}%
          </span>
          <button
            type="button"
            onClick={() => applyCamera({ ...camera, k: camera.k + 0.15 }, true)}
            aria-label={gt`Zoom in`}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          >
            <Plus className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => fitGraphToViewport(false)}
            aria-label={gt`Fit graph to screen`}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded px-2 text-3xs text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          >
            <Maximize2 className="size-3.5" />
            <span>{gt`Fit`}</span>
          </button>
          <button
            type="button"
            onClick={() => fitGraphToViewport(true)}
            aria-label={gt`Focus actionable tasks`}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded px-2 text-3xs text-success-foreground hover:bg-accent/60"
          >
            <Crosshair className="size-3.5" />
            <span>{gt`Focus`}</span>
          </button>
        </div>
      </div>
    </section>
  );
}

interface GraphCardNodeProps {
  readonly card: BatesCardView;
  readonly x: number;
  readonly y: number;
  readonly isSelected: boolean;
  readonly isYoloCovered: boolean;
  readonly isStopBefore: boolean;
  readonly dimmed: boolean;
  readonly categoryBadge: CardCategoryBadge | null;
  readonly workerBadge: CardWorkerLeaseBadge | null;
  readonly onSelect: (card: BatesCardView) => void;
  readonly onHoverStart: () => void;
  readonly onHoverEnd: () => void;
}

function GraphCardNode({
  card,
  x,
  y,
  isSelected,
  isYoloCovered,
  isStopBefore,
  dimmed,
  categoryBadge,
  workerBadge,
  onSelect,
  onHoverStart,
  onHoverEnd,
}: GraphCardNodeProps) {
  const gt = useGT();
  const m = useMessages();
  const state = mapCardColumnToGraphState(card.column);
  const blocked = isCardBlocked(card);
  const accent = cardAccentColor(card);

  return (
    <div
      data-graph-interactive="true"
      data-graph-card-id={card.id}
      data-yolo-covered={isYoloCovered ? "true" : "false"}
      data-yolo-stop={isStopBefore ? "true" : "false"}
      role="button"
      tabIndex={0}
      aria-pressed={isSelected}
      aria-label={`${card.display_id ?? card.id}: ${card.title}`}
      onMouseEnter={onHoverStart}
      onMouseLeave={onHoverEnd}
      onClick={(event) => {
        event.stopPropagation();
        onSelect(card);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(card);
        }
      }}
      style={{
        left: x,
        top: y,
        width: GRAPH_CONSTANTS.CW,
        height: GRAPH_CONSTANTS.CH,
      }}
      className={cn(
        "group absolute flex cursor-pointer select-none flex-col justify-between overflow-hidden rounded-lg border bg-card p-2.5 pl-3 text-left shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:transition-[opacity,border-color,box-shadow] motion-safe:duration-150 hover:shadow-md",
        isSelected
          ? "border-primary ring-2 ring-primary/60"
          : card.waiting_for_human
            ? "border-warning/70"
            : blocked
              ? "border-destructive/50"
              : isStopBefore || isYoloCovered
                ? "border-warning/60"
                : state === "review"
                  ? "border-primary/50"
                  : state === "doing"
                    ? "border-info/55"
                    : "border-border hover:border-foreground/35",
        state === "proposed" && "border-dashed",
        state === "done" && "opacity-75",
        dimmed && "opacity-25",
      )}
    >
      {/* Inset vertical accent bar */}
      <div
        aria-hidden="true"
        data-testid="graph-card-accent-bar"
        className="pointer-events-none absolute inset-y-2 left-0 w-0.5 rounded-r"
        style={{ backgroundColor: accent }}
      />

      {/* Top metadata row */}
      <div className="flex items-center justify-between gap-1.5 font-mono text-3xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-semibold text-muted-foreground">
            {card.display_id ?? card.id}
          </span>
          <span className="rounded border border-border/80 bg-background px-1 text-4xs text-muted-foreground">
            {card.priority}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {card.waiting_for_human && (
            <Badge size="sm" variant="warning">
              <T>Waiting</T>
            </Badge>
          )}
          {isStopBefore && (
            <Badge size="sm" variant="warning" data-testid="graph-card-yolo-stop">
              <OctagonAlert className="size-2.5" />
              <T>STOP</T>
            </Badge>
          )}
          {!isStopBefore && (card.yolo_mode === "yolo" || isYoloCovered) && (
            <Badge size="sm" variant="warning" data-testid="graph-card-yolo-badge">
              <Flame className="size-2.5" />
              <T>YOLO</T>
            </Badge>
          )}
        </div>
      </div>

      {/* Card title */}
      <p className="line-clamp-2 text-xs font-semibold leading-tight text-foreground">
        {card.title}
      </p>

      {/* Bottom status, category/tier pill, and live active-lease badge */}
      <div className="flex items-center justify-between gap-1.5 font-mono text-3xs">
        <span className="inline-flex min-w-0 items-center gap-1 truncate text-muted-foreground">
          {blocked && <Lock className="size-2.5 shrink-0 text-destructive" />}
          {card.column === "in_progress" && !card.waiting_for_human && (
            <span className="size-1.5 shrink-0 rounded-full bg-info motion-safe:animate-pulse" />
          )}
          <span className="truncate">{m(cardStateLabel(card))}</span>
        </span>

        <div className="flex shrink-0 items-center gap-1">
          {categoryBadge && (
            <span
              data-testid="graph-card-category-pill"
              aria-label={
                categoryBadge.tier
                  ? gt`${categoryBadge.label} tier ${categoryBadge.tier}`
                  : categoryBadge.label
              }
              className="inline-flex max-w-24 items-center gap-1 truncate rounded border border-border/80 bg-background px-1.5 py-0.5 text-4xs text-muted-foreground"
            >
              {categoryBadge.hue && (
                <span
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: categoryBadge.hue }}
                />
              )}
              <span className="truncate">
                {categoryBadge.slug}
                {categoryBadge.tier ? ` · ${categoryBadge.tier}` : ""}
              </span>
            </span>
          )}

          {workerBadge && (
            <span
              data-testid="graph-card-lease-badge"
              data-lease-live={workerBadge.isLive ? "true" : "false"}
              aria-label={
                workerBadge.leaseToken !== null
                  ? gt`Active lease ${workerBadge.leaseToken} by ${workerBadge.displayName}`
                  : workerBadge.displayName
              }
              className={cn(
                "inline-flex max-w-20 items-center gap-1 truncate rounded border px-1.5 py-0.5 text-4xs",
                workerBadge.isLive
                  ? "border-success/45 bg-success/10 text-success-foreground"
                  : "border-border/80 bg-background text-muted-foreground",
              )}
            >
              {workerBadge.isLive ? (
                <span className="size-1.5 shrink-0 rounded-full bg-success motion-safe:animate-pulse" />
              ) : workerBadge.isHuman ? (
                <User className="size-2.5 shrink-0" />
              ) : (
                <Bot className="size-2.5 shrink-0" />
              )}
              <span className="truncate">
                {workerBadge.isHuman ? m(workerBadge.displayName) : workerBadge.displayName}
              </span>
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
