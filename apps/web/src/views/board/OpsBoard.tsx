import type { BatesBoardStore } from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesCardView,
  BatesCategorySlug,
  BatesColumn,
  BatesPriority,
  BatesReceipt,
} from "@t3tools/contracts/bates";
import { T, Var, useGT, useMessages } from "gt-react";
import {
  AlertOctagon,
  Archive,
  BellDot,
  Bot,
  CheckCheck,
  CheckCircle2,
  CheckSquare,
  Clock,
  Cpu,
  FilterX,
  GripVertical,
  Lock,
  Plus,
  Search,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore, type DragEvent, type MouseEvent } from "react";

import { batesAppBoardStore } from "~/bates/batesShellLogic";
import { CardModal, TaskDrawer, type CardDetailActions } from "~/components/task";
import {
  computeWorkSegmentSummary,
  formatDurationCompact,
  resolveCardFeedbackInboxState,
} from "~/components/task/taskLogic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { cn } from "~/lib/utils";
import {
  DEFAULT_OPS_BOARD_EXTRA_FILTERS,
  OPS_BOARD_COLUMNS,
  collectOpsBoardFilterOptions,
  computeBatchSelectionSummary,
  computeCategoryWipBadges,
  computeDepartmentWipBadges,
  computeLeaseCountdown,
  computeNextRankForColumn,
  executeOccBoardMove,
  filterOpsBoardCards,
  formatBoardReceiptSummary,
  getOpsBoardColumnCards,
  getOpsBoardColumnMeta,
  getWaitingCapacityForCard,
  groupCardsForOpsBoard,
  isCardBlocked,
  isCardReadyAndUnclaimed,
  toggleMultiSelectCardIds,
  type OccBoardMovePayload,
  type OpsBoardColumnId,
  type OpsBoardExtraFilters,
} from "./opsBoardLogic";

export interface OpsBoardProps extends CardDetailActions {
  readonly store?: BatesBoardStore | undefined;
  readonly nowMs?: number | undefined;
  readonly receiptsByCardId?: Readonly<Record<string, ReadonlyArray<BatesReceipt>>> | undefined;
  readonly onCommitMove?: ((payload: OccBoardMovePayload) => Promise<void> | void) | undefined;
  readonly onBatchApprove?:
    | ((cards: ReadonlyArray<BatesCardView>) => Promise<void> | void)
    | undefined;
  readonly onBatchMarkDone?:
    | ((cards: ReadonlyArray<BatesCardView>) => Promise<void> | void)
    | undefined;
  readonly onBatchArchive?:
    | ((cards: ReadonlyArray<BatesCardView>) => Promise<void> | void)
    | undefined;
  readonly onSelectCard?: ((card: BatesCardView) => void) | undefined;
  readonly onOpenNewCard?: (() => void) | undefined;
  readonly enableBuiltInInspector?: boolean | undefined;
  readonly className?: string | undefined;
}

function priorityBadgeVariant(priority: BatesPriority): "error" | "warning" | "secondary" {
  switch (priority) {
    case "P0":
      return "error";
    case "P1":
      return "warning";
    case "P2":
      return "secondary";
  }
}

export function OpsBoard({
  store = batesAppBoardStore,
  nowMs: nowMsProp,
  receiptsByCardId,
  onCommitMove,
  onBatchApprove,
  onBatchMarkDone,
  onBatchArchive,
  onSelectCard,
  onOpenNewCard,
  enableBuiltInInspector = true,
  className,
  ...detailActions
}: OpsBoardProps) {
  const gt = useGT();
  const m = useMessages();
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [tickMs, setTickMs] = useState(() => Date.now());
  const [extraFilters, setExtraFilters] = useState<OpsBoardExtraFilters>(
    DEFAULT_OPS_BOARD_EXTRA_FILTERS,
  );
  const [showArchived, setShowArchived] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [anchorCardId, setAnchorCardId] = useState<string | null>(null);
  const [draggedCardId, setDraggedCardId] = useState<string | null>(null);
  const [dropColumn, setDropColumn] = useState<OpsBoardColumnId | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [modalCardId, setModalCardId] = useState<string | null>(null);
  const [mobileColumn, setMobileColumn] = useState<OpsBoardColumnId>("ready");

  const snapshot = state.snapshot;
  const allCards = snapshot?.cards ?? [];
  const departments = snapshot?.departments ?? [];
  const categories = snapshot?.categories ?? [];

  const hasActiveLease = allCards.some((card) => card.active_lease !== null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1s timer keeps active lease countdowns and live work segments updated
  useEffect(() => {
    if (!hasActiveLease || nowMsProp !== undefined) return;
    const interval = window.setInterval(() => setTickMs(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [hasActiveLease, nowMsProp]);

  const nowMs = nowMsProp ?? tickMs;

  const filterOptions = collectOpsBoardFilterOptions(snapshot);

  const filteredCards = filterOpsBoardCards(
    allCards,
    state.filters,
    extraFilters,
    snapshot?.pending_feedback_cards,
  );

  const grouped = groupCardsForOpsBoard(filteredCards);
  const archivedCards = allCards.filter((card) => card.column === "archived");

  const orderedVisibleCardIds: string[] = [];
  for (const col of OPS_BOARD_COLUMNS) {
    for (const card of getOpsBoardColumnCards(grouped, col)) {
      orderedVisibleCardIds.push(card.id);
    }
  }

  const departmentWip = computeDepartmentWipBadges(departments, allCards);
  const categoryWip = computeCategoryWipBadges(categories, allCards);

  const wipBadges = categoryWip.length > 0 ? categoryWip : departmentWip;

  const agentNameById = new Map<string, string>();
  for (const agent of snapshot?.agents ?? []) {
    agentNameById.set(agent.id, agent.display_name);
  }

  const multiSelectedCards = allCards.filter((card) => selectedIds.has(card.id));
  const batchSummary = computeBatchSelectionSummary(multiSelectedCards);

  const hasActiveFilters =
    state.filters.search.trim().length > 0 ||
    state.filters.department !== null ||
    state.filters.priorities.length > 0 ||
    state.filters.blockedOnly ||
    state.filters.needsFeedbackOnly ||
    extraFilters.categorySlug !== null;

  const cardById = new Map(allCards.map((card) => [card.id, card]));

  const triggerMove = async (
    card: BatesCardView,
    targetColumn: BatesColumn,
    targetRank?: string,
  ) => {
    setMoveError(null);
    const result = await executeOccBoardMove({
      store,
      card,
      targetColumn,
      targetRank,
      onCommitMove:
        onCommitMove ??
        (detailActions.onMoveColumn
          ? async (payload) => {
              await detailActions.onMoveColumn?.(card, payload.targetColumn);
            }
          : undefined),
      resolve: m,
    });
    if (!result.ok) {
      setMoveError(
        result.rolledBack
          ? gt`${card.display_id ?? card.id}: ${result.error} (rolled back)`
          : `${card.display_id ?? card.id}: ${result.error}`,
      );
    }
  };

  const handleCardSelect = (
    card: BatesCardView,
    event: Pick<MouseEvent<HTMLElement>, "metaKey" | "ctrlKey" | "shiftKey">,
  ) => {
    if (selectMode || event.metaKey || event.ctrlKey || event.shiftKey) {
      const next = toggleMultiSelectCardIds(selectedIds, orderedVisibleCardIds, card.id, {
        additive: selectMode || event.metaKey || event.ctrlKey,
        range: event.shiftKey,
        anchorId: anchorCardId,
      });
      setSelectedIds(next.selectedIds);
      setAnchorCardId(next.anchorId);
      return;
    }

    if (onSelectCard) {
      onSelectCard(card);
    } else {
      store.selectCard(card.id);
    }
  };

  const handleBatchAction = async (
    cardsToMove: ReadonlyArray<BatesCardView>,
    targetColumn: BatesColumn,
    externalHandler?: (cards: ReadonlyArray<BatesCardView>) => Promise<void> | void,
  ) => {
    if (cardsToMove.length === 0) return;
    if (externalHandler) {
      await externalHandler(cardsToMove);
    } else {
      for (const card of cardsToMove) {
        await triggerMove(card, targetColumn);
      }
    }
    setSelectedIds(new Set());
    setAnchorCardId(null);
  };

  const handleDropOnColumn = (event: DragEvent<HTMLElement>, targetColumn: OpsBoardColumnId) => {
    event.preventDefault();
    const droppedId = draggedCardId || event.dataTransfer.getData("text/plain");
    setDraggedCardId(null);
    setDropColumn(null);
    if (!droppedId) return;
    const card = cardById.get(droppedId);
    if (!card) return;
    const colCards = getOpsBoardColumnCards(grouped, targetColumn);
    const nextRank = computeNextRankForColumn(colCards, colCards.length, card.id);
    void triggerMove(card, targetColumn, nextRank);
  };

  const drawerCard =
    enableBuiltInInspector && state.selectedCardId && modalCardId === null
      ? (cardById.get(state.selectedCardId) ?? null)
      : null;
  const modalCard =
    enableBuiltInInspector && modalCardId ? (cardById.get(modalCardId) ?? null) : null;

  return (
    <div
      data-testid="ops-board"
      className={cn(
        "relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground",
        className,
      )}
    >
      {/* Top Filter & WIP Capacity Toolbar */}
      <header className="flex shrink-0 flex-col gap-2 border-b border-border/75 bg-card/40 px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <div className="w-full min-w-44 max-w-64">
              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <Search className="size-3.5 text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  size="compact"
                  type="search"
                  aria-label={gt`Filter cards`}
                  placeholder={gt`Search ID, title, tag...`}
                  value={state.filters.search}
                  onChange={(e) => store.setFilters({ search: e.target.value })}
                />
              </InputGroup>
            </div>

            <Select
              value={state.filters.department ?? "__all__"}
              onValueChange={(value) =>
                store.setFilters({
                  department: value === "__all__" || value === null ? null : value,
                })
              }
            >
              <SelectTrigger size="compact" className="w-36 min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="__all__">
                  <T>All depts</T>
                </SelectItem>
                {filterOptions.departments.map((dept) => (
                  <SelectItem key={dept} value={dept}>
                    {dept}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Select
              value={extraFilters.categorySlug ?? "__all__"}
              onValueChange={(value) =>
                setExtraFilters((prev) => ({
                  ...prev,
                  categorySlug:
                    value === "__all__" || value === null ? null : (value as BatesCategorySlug),
                }))
              }
            >
              <SelectTrigger size="compact" className="w-36 min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="__all__">
                  <T>All categories</T>
                </SelectItem>
                {filterOptions.categories.map((slug) => (
                  <SelectItem key={slug} value={slug}>
                    {slug}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Select
              value={state.filters.priorities[0] ?? "__all__"}
              onValueChange={(value) =>
                store.setFilters({
                  priorities: value === "__all__" || value === null ? [] : [value as BatesPriority],
                })
              }
            >
              <SelectTrigger size="compact" className="w-28 min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="__all__">
                  <T>Priority</T>
                </SelectItem>
                {filterOptions.priorities.map((priority) => (
                  <SelectItem key={priority} value={priority}>
                    {priority}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <Button
              size="xs"
              variant={state.filters.blockedOnly ? "destructive-outline" : "outline"}
              aria-pressed={state.filters.blockedOnly}
              onClick={() => store.setFilters({ blockedOnly: !state.filters.blockedOnly })}
            >
              <Lock className="size-3" />
              <T>Blocked</T>
            </Button>

            <Button
              size="xs"
              variant={state.filters.needsFeedbackOnly ? "warning-outline" : "outline"}
              aria-pressed={state.filters.needsFeedbackOnly}
              onClick={() =>
                store.setFilters({ needsFeedbackOnly: !state.filters.needsFeedbackOnly })
              }
            >
              <BellDot className="size-3" />
              <T>Needs Sync</T>
            </Button>

            {hasActiveFilters ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  store.resetFilters();
                  setExtraFilters(DEFAULT_OPS_BOARD_EXTRA_FILTERS);
                }}
              >
                <FilterX className="size-3" />
                <T>Reset</T>
              </Button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              variant={selectMode ? "default" : "outline"}
              aria-pressed={selectMode}
              onClick={() => setSelectMode((prev) => !prev)}
            >
              <CheckSquare className="size-3" />
              <T>Select</T>
            </Button>

            {archivedCards.length > 0 ? (
              <Button
                size="xs"
                variant={showArchived ? "secondary" : "outline"}
                aria-pressed={showArchived}
                onClick={() => setShowArchived((prev) => !prev)}
              >
                <Archive className="size-3" />
                <T>
                  Archived (<Var>{String(archivedCards.length)}</Var>)
                </T>
              </Button>
            ) : null}

            {onOpenNewCard ? (
              <Button size="xs" variant="default" onClick={onOpenNewCard}>
                <Plus className="size-3" />
                <T>New Card</T>
              </Button>
            ) : null}
          </div>
        </div>

        {/* Department / Category WIP Capacity Strip */}
        {wipBadges.length > 0 ? (
          <div
            aria-label={gt`WIP capacity`}
            data-testid="ops-board-wip-strip"
            className="flex flex-wrap items-center gap-1.5 font-mono text-2xs tabular-nums"
          >
            <span className="text-muted-foreground uppercase">
              <T>WIP:</T>
            </span>
            {wipBadges.map((wip) => (
              <Badge
                key={`${wip.kind}:${wip.id}`}
                size="sm"
                variant={wip.overCapacity ? "error" : wip.atCapacity ? "warning" : "secondary"}
              >
                <span>{wip.label}</span>
                <span>
                  {wip.limit > 0
                    ? `${String(wip.active)}/${String(wip.limit)}`
                    : `${String(wip.active)}/∞`}
                </span>
              </Badge>
            ))}
          </div>
        ) : null}

        {moveError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-md border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive-foreground"
          >
            <span>{moveError}</span>
            <Button size="icon-tiny" variant="ghost" onClick={() => setMoveError(null)}>
              <X className="size-3" />
            </Button>
          </div>
        ) : null}
      </header>

      {/* Mobile column switcher */}
      <div
        role="tablist"
        aria-label={gt`Kanban columns`}
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/75 bg-card/30 px-3 py-1.5 md:hidden"
      >
        {OPS_BOARD_COLUMNS.map((col) => {
          const meta = getOpsBoardColumnMeta(col, m);
          const count = getOpsBoardColumnCards(grouped, col).length;
          const active = mobileColumn === col;
          return (
            <Button
              key={col}
              size="xs"
              variant={active ? "default" : "outline"}
              role="tab"
              aria-selected={active}
              onClick={() => setMobileColumn(col)}
            >
              <span className={cn("size-1.5 rounded-full", meta.dotClass)} />
              <span>{meta.title}</span>
              <span className="font-mono tabular-nums">{String(count)}</span>
            </Button>
          );
        })}
      </div>

      {/* 5-Column Kanban Board */}
      <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden p-3">
        <div className="grid h-full min-w-0 grid-cols-1 gap-3 md:min-w-[980px] md:grid-cols-5">
          {OPS_BOARD_COLUMNS.map((col) => {
            const meta = getOpsBoardColumnMeta(col, m);
            const columnCards = getOpsBoardColumnCards(grouped, col);
            const isDropTarget = dropColumn === col;
            const readyUnblockedCount =
              col === "ready"
                ? columnCards.filter((card) => isCardReadyAndUnclaimed(card)).length
                : columnCards.length;

            return (
              <section
                key={col}
                aria-label={gt`${meta.title} column`}
                data-board-column={col}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropColumn !== col) setDropColumn(col);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDropColumn((prev) => (prev === col ? null : prev));
                  }
                }}
                onDrop={(e) => handleDropOnColumn(e, col)}
                className={cn(
                  mobileColumn === col ? "flex" : "hidden md:flex",
                  "h-full min-h-0 min-w-0 flex-col rounded-xl border transition-colors",
                  isDropTarget ? "border-primary bg-primary/5" : "border-border/75 bg-card/45",
                )}
              >
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/75 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 font-mono tabular-nums">
                      <span className={cn("size-2 shrink-0 rounded-full", meta.dotClass)} />
                      <h2 className="truncate font-sans text-xs font-semibold uppercase tracking-wider text-foreground">
                        {meta.title}
                      </h2>
                      <Badge size="sm" variant="secondary">
                        {col === "ready" && readyUnblockedCount !== columnCards.length
                          ? `${String(readyUnblockedCount)}/${String(columnCards.length)}`
                          : String(columnCards.length)}
                      </Badge>
                    </div>
                    <p className="mt-0.5 truncate font-mono text-3xs text-muted-foreground">
                      {meta.subtitle}
                    </p>
                  </div>
                </div>

                <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
                  {columnCards.length === 0 ? (
                    <div className="flex h-24 items-center justify-center rounded-lg border border-dashed border-border/70 px-3 text-center font-mono text-2xs text-muted-foreground">
                      <T>Drop card here</T>
                    </div>
                  ) : (
                    columnCards.map((card) => (
                      <OpsBoardCard
                        key={card.id}
                        card={card}
                        agentName={
                          card.active_lease
                            ? (agentNameById.get(card.active_lease.agent_id) ??
                              card.active_lease.agent_id)
                            : null
                        }
                        nowMs={nowMs}
                        isSelected={state.selectedCardId === card.id}
                        isMultiSelected={selectedIds.has(card.id)}
                        isDragging={draggedCardId === card.id}
                        isPendingTransition={card.id in state.pendingCardTransitions}
                        waitingCapacity={getWaitingCapacityForCard(
                          card,
                          departments,
                          categories,
                          allCards,
                        )}
                        feedbackInbox={resolveCardFeedbackInboxState(
                          card,
                          snapshot,
                          state.acknowledgedCardVersions,
                          m,
                        )}
                        onSelect={(e) => handleCardSelect(card, e)}
                        onDragStart={(e) => {
                          setDraggedCardId(card.id);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", card.id);
                        }}
                        onDragEnd={() => {
                          setDraggedCardId(null);
                          setDropColumn(null);
                        }}
                        onQuickMove={(targetCol) => void triggerMove(card, targetCol)}
                      />
                    ))
                  )}
                </div>
              </section>
            );
          })}
        </div>
      </div>

      {/* Collapsible Archived Strip */}
      {showArchived && archivedCards.length > 0 ? (
        <div
          data-testid="ops-board-archived-strip"
          className="shrink-0 border-t border-border/75 bg-card/60 px-4 py-2.5"
        >
          <div className="mb-1.5 flex items-center justify-between text-2xs font-medium text-muted-foreground">
            <span>
              <T>
                Archived (<Var>{String(archivedCards.length)}</Var>)
              </T>
            </span>
            <Button size="micro" variant="ghost" onClick={() => setShowArchived(false)}>
              <T>Hide</T>
            </Button>
          </div>
          <div className="flex gap-2 overflow-x-auto pb-1 font-mono">
            {archivedCards.map((card) => (
              <Button
                key={card.id}
                size="xs"
                variant="outline"
                onClick={() => (onSelectCard ? onSelectCard(card) : store.selectCard(card.id))}
              >
                <span className="text-muted-foreground">{card.display_id ?? card.id}</span>
                <span className="max-w-48 truncate">{card.title}</span>
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      {/* Multi-select Batch Action Bar */}
      {batchSummary.total > 0 ? (
        <div
          data-testid="ops-board-batch-bar"
          className="fixed bottom-4 left-1/2 z-30 flex -translate-x-1/2 flex-wrap items-center gap-2 rounded-xl border border-border bg-popover px-3.5 py-2 shadow-xl"
        >
          <span className="font-mono text-xs font-semibold tabular-nums">
            <T>
              <Var>{String(batchSummary.total)}</Var> selected
            </T>
          </span>

          {batchSummary.backlogCount > 0 ? (
            <Button
              size="xs"
              variant="default"
              onClick={() =>
                void handleBatchAction(
                  multiSelectedCards.filter((card) => card.column === "backlog"),
                  "ready",
                  onBatchApprove,
                )
              }
            >
              <CheckCheck className="size-3" />
              <T>
                Approve <Var>{String(batchSummary.backlogCount)}</Var>
              </T>
            </Button>
          ) : null}

          {batchSummary.markDoneCount > 0 ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                void handleBatchAction(
                  multiSelectedCards.filter(
                    (card) => card.column !== "done" && card.column !== "archived",
                  ),
                  "done",
                  onBatchMarkDone,
                )
              }
            >
              <CheckCircle2 className="size-3" />
              <T>
                Mark Done (<Var>{String(batchSummary.markDoneCount)}</Var>)
              </T>
            </Button>
          ) : null}

          {batchSummary.archivableCount > 0 ? (
            <Button
              size="xs"
              variant="destructive-outline"
              onClick={() =>
                void handleBatchAction(
                  multiSelectedCards.filter((card) => card.column !== "archived"),
                  "archived",
                  onBatchArchive,
                )
              }
            >
              <Archive className="size-3" />
              <T>
                Archive (<Var>{String(batchSummary.archivableCount)}</Var>)
              </T>
            </Button>
          ) : null}

          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Clear selection`}
            onClick={() => {
              setSelectedIds(new Set());
              setAnchorCardId(null);
            }}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      ) : null}

      {/* Built-in Drawer & Modal Inspector */}
      {enableBuiltInInspector ? (
        <>
          <TaskDrawer
            open={drawerCard !== null}
            store={store}
            card={drawerCard}
            receipts={drawerCard ? receiptsByCardId?.[drawerCard.id] : undefined}
            nowMs={nowMs}
            onClose={() => store.selectCard(null)}
            onOpenModal={(card) => setModalCardId(card.id)}
            {...detailActions}
            onMoveColumn={async (card, targetCol) => {
              await triggerMove(card, targetCol);
            }}
          />
          <CardModal
            open={modalCard !== null}
            store={store}
            card={modalCard}
            receipts={modalCard ? receiptsByCardId?.[modalCard.id] : undefined}
            nowMs={nowMs}
            onClose={() => setModalCardId(null)}
            {...detailActions}
            onMoveColumn={async (card, targetCol) => {
              await triggerMove(card, targetCol);
            }}
          />
        </>
      ) : null}
    </div>
  );
}

function OpsBoardCard({
  card,
  agentName,
  nowMs,
  isSelected,
  isMultiSelected,
  isDragging,
  isPendingTransition,
  waitingCapacity,
  feedbackInbox,
  onSelect,
  onDragStart,
  onDragEnd,
  onQuickMove,
}: {
  readonly card: BatesCardView;
  readonly agentName: string | null;
  readonly nowMs: number;
  readonly isSelected: boolean;
  readonly isMultiSelected: boolean;
  readonly isDragging: boolean;
  readonly isPendingTransition: boolean;
  readonly waitingCapacity: ReturnType<typeof getWaitingCapacityForCard>;
  readonly feedbackInbox: ReturnType<typeof resolveCardFeedbackInboxState>;
  readonly onSelect: (
    event: Pick<MouseEvent<HTMLElement>, "metaKey" | "ctrlKey" | "shiftKey">,
  ) => void;
  readonly onDragStart: (event: DragEvent<HTMLElement>) => void;
  readonly onDragEnd: () => void;
  readonly onQuickMove: (targetColumn: BatesColumn) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const blocked = isCardBlocked(card);
  const readyUnclaimed = isCardReadyAndUnclaimed(card);
  const leaseCountdown = card.active_lease
    ? computeLeaseCountdown(card.active_lease.lease_expires_at, nowMs)
    : null;
  const workSummary = computeWorkSegmentSummary(card, nowMs);
  const receiptBadge = card.latest_receipt
    ? formatBoardReceiptSummary(card.latest_receipt, m)
    : null;
  const deadLettered = card.max_reclaims > 0 && card.reclaim_count >= card.max_reclaims;

  return (
    <article
      draggable={!isPendingTransition}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(e);
        }
      }}
      tabIndex={0}
      role="button"
      aria-label={`${card.display_id ?? card.id}: ${card.title}`}
      data-card-id={card.id}
      className={cn(
        "group flex cursor-pointer flex-col gap-2 rounded-lg border bg-card p-3 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        isSelected || isMultiSelected
          ? "border-primary ring-1 ring-primary"
          : blocked
            ? "border-destructive/40 hover:border-destructive/70"
            : "border-border/75 hover:border-border hover:bg-accent/35",
        (isDragging || isPendingTransition) && "opacity-60",
      )}
    >
      {/* Top row: ID, version, category/department, priority */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 font-mono text-3xs tabular-nums">
        <div className="flex items-center gap-1">
          <GripVertical className="size-3 shrink-0 text-muted-foreground/60 group-hover:text-muted-foreground" />
          <span className="font-semibold text-foreground">{card.display_id ?? card.id}</span>
          <span className="text-muted-foreground">v{String(card.version)}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {card.category_slug ? (
            <Badge size="sm" variant="info">
              {card.category_slug}
            </Badge>
          ) : card.department ? (
            <Badge size="sm" variant="outline">
              {card.department.toUpperCase()}
            </Badge>
          ) : null}
          <Badge size="sm" variant={priorityBadgeVariant(card.priority)}>
            {card.priority}
          </Badge>
        </div>
      </div>

      {/* Title */}
      <h3 className="line-clamp-2 text-xs font-medium leading-snug text-foreground">
        {card.title}
      </h3>

      {/* Status flags: feedback sync, waiting for human, blocked, approval gate */}
      {(feedbackInbox.needsAgentSync ||
        card.waiting_for_human ||
        blocked ||
        card.requires_approval) && (
        <div className="flex flex-wrap items-center gap-1">
          {card.waiting_for_human ? (
            <Badge size="sm" variant="warning">
              <AlertOctagon className="size-3" />
              <T>Waiting for human</T>
            </Badge>
          ) : null}
          {feedbackInbox.needsAgentSync ? (
            <Badge size="sm" variant="warning" data-testid="card-needs-agent-sync-badge">
              <BellDot className="size-3" />
              <T>
                Sync (<Var>{String(feedbackInbox.unreadCommentCount)}</Var>)
              </T>
            </Badge>
          ) : null}
          {blocked ? (
            <Badge size="sm" variant="error">
              <Lock className="size-3" />
              <T>
                Blocked (<Var>{String(card.blocked_by.length)}</Var>)
              </T>
            </Badge>
          ) : null}
          {card.requires_approval ? (
            <Badge size="sm" variant="secondary">
              <ShieldCheck className="size-3" />
              <T>Gate</T>
            </Badge>
          ) : null}
        </div>
      )}

      {/* Column-specific metadata */}
      {card.column === "backlog" ? (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="font-mono text-3xs text-muted-foreground">
            <T>PROPOSED</T>
          </span>
          <Button
            size="micro"
            variant="outline"
            onClick={(e) => {
              e.stopPropagation();
              onQuickMove("ready");
            }}
          >
            <T>Approve</T>
          </Button>
        </div>
      ) : null}

      {card.column === "ready" && !blocked ? (
        <div className="flex flex-wrap items-center gap-1 font-mono text-3xs">
          {readyUnclaimed ? (
            <Badge size="sm" variant="info">
              <T>READY</T>
            </Badge>
          ) : null}
          {waitingCapacity ? (
            <Badge size="sm" variant="warning">
              <T>
                Wait · <Var>{waitingCapacity.label}</Var>{" "}
                <Var>{String(waitingCapacity.active)}</Var>/
                <Var>{String(waitingCapacity.limit)}</Var>
              </T>
            </Badge>
          ) : null}
          {card.target_release ? (
            <Badge size="sm" variant="outline">
              {card.target_release}
            </Badge>
          ) : null}
        </div>
      ) : null}

      {(card.active_lease || card.column === "in_progress") && (
        <div className="flex flex-wrap items-center justify-between gap-1.5 font-mono text-3xs tabular-nums">
          <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
            <Bot className="size-3 shrink-0 text-primary" />
            <span className="truncate">{agentName ?? card.started_by ?? gt`unassigned`}</span>
          </span>
          {leaseCountdown ? (
            <Badge
              size="sm"
              variant={leaseCountdown.expired || leaseCountdown.urgent ? "error" : "info"}
            >
              <Clock className="size-3" />
              {leaseCountdown.label}
            </Badge>
          ) : null}
        </div>
      )}

      {/* Active work segment or cumulative metrics */}
      {(workSummary.activeSegment !== null ||
        workSummary.activeWorkMs > 0 ||
        workSummary.elapsedMs !== null) && (
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-3xs text-muted-foreground tabular-nums">
          <Cpu className="size-3 text-primary" />
          {workSummary.activeSegment ? (
            <span className="text-info-foreground">
              {workSummary.activeSegment.kind}{" "}
              {formatDurationCompact(workSummary.activeSegment.liveDurationMs)}
            </span>
          ) : (
            <span>
              <T>
                active <Var>{formatDurationCompact(workSummary.activeWorkMs)}</Var>
              </T>
            </span>
          )}
          <span>
            <T>
              / elapsed <Var>{formatDurationCompact(workSummary.elapsedMs)}</Var>
            </T>
          </span>
        </div>
      )}

      {/* Receipt summary */}
      {receiptBadge ? (
        <div className="flex items-center justify-between gap-1.5 rounded-md border border-border/60 bg-background/60 px-2 py-1 font-mono text-3xs">
          <Badge size="sm" variant={receiptBadge.passing ? "success" : "error"}>
            {receiptBadge.passing ? (
              <CheckCircle2 className="size-3" />
            ) : (
              <XCircle className="size-3" />
            )}
            {receiptBadge.label}
          </Badge>
          <span className="truncate text-muted-foreground tabular-nums">{receiptBadge.detail}</span>
        </div>
      ) : null}

      {deadLettered ? (
        <div className="font-mono">
          <Badge size="sm" variant="error">
            <T>
              DEAD-LETTER (<Var>{String(card.reclaim_count)}</Var>/
              <Var>{String(card.max_reclaims)}</Var>)
            </T>
          </Badge>
        </div>
      ) : null}
    </article>
  );
}
