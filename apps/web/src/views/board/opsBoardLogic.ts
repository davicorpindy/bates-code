import {
  filterBatesCards,
  type BatesBoardFilters,
  type BatesBoardStore,
} from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategoryProfile,
  BatesCategorySlug,
  BatesColumn,
  BatesDepartment,
  BatesPendingFeedbackCard,
  BatesPriority,
  BatesReceipt,
  BatesVerificationMode,
} from "@t3tools/contracts/bates";
import { mSource, msg } from "gt-react";

import { getVerificationTierMeta, summarizeReceipt } from "~/components/task/taskLogic";
import type { MessageResolver } from "~/i18n/messages";

export const OPS_BOARD_COLUMNS = [
  "backlog",
  "ready",
  "in_progress",
  "review",
  "done",
] as const satisfies ReadonlyArray<BatesColumn>;

export type OpsBoardColumnId = (typeof OPS_BOARD_COLUMNS)[number];

export interface OpsBoardColumnMeta {
  readonly id: OpsBoardColumnId;
  readonly title: string;
  readonly subtitle: string;
  readonly dotClass: string;
}

export const OPS_BOARD_COLUMN_META: Readonly<Record<OpsBoardColumnId, OpsBoardColumnMeta>> = {
  backlog: {
    id: "backlog",
    title: mSource(msg("Proposed")),
    subtitle: mSource(msg("Awaiting approval")),
    dotClass: "bg-muted-foreground/70",
  },
  ready: {
    id: "ready",
    title: mSource(msg("Ready")),
    subtitle: mSource(msg("Approved & queued")),
    dotClass: "bg-info",
  },
  in_progress: {
    id: "in_progress",
    title: mSource(msg("In Progress")),
    subtitle: mSource(msg("Active work")),
    dotClass: "bg-primary",
  },
  review: {
    id: "review",
    title: mSource(msg("Review")),
    subtitle: mSource(msg("Receipt audit")),
    dotClass: "bg-warning",
  },
  done: {
    id: "done",
    title: mSource(msg("Done")),
    subtitle: mSource(msg("Accepted & completed")),
    dotClass: "bg-success",
  },
};

export function getOpsBoardColumnMeta(
  column: OpsBoardColumnId,
  resolve: MessageResolver = mSource,
): OpsBoardColumnMeta {
  switch (column) {
    case "backlog":
      return {
        id: "backlog",
        title: resolve(msg("Proposed")),
        subtitle: resolve(msg("Awaiting approval")),
        dotClass: "bg-muted-foreground/70",
      };
    case "ready":
      return {
        id: "ready",
        title: resolve(msg("Ready")),
        subtitle: resolve(msg("Approved & queued")),
        dotClass: "bg-info",
      };
    case "in_progress":
      return {
        id: "in_progress",
        title: resolve(msg("In Progress")),
        subtitle: resolve(msg("Active work")),
        dotClass: "bg-primary",
      };
    case "review":
      return {
        id: "review",
        title: resolve(msg("Review")),
        subtitle: resolve(msg("Receipt audit")),
        dotClass: "bg-warning",
      };
    case "done":
      return {
        id: "done",
        title: resolve(msg("Done")),
        subtitle: resolve(msg("Accepted & completed")),
        dotClass: "bg-success",
      };
  }
}

export type OpsBoardGroupedCards = Record<BatesColumn, BatesCardView[]>;

function compareBoardCards(a: BatesCardView, b: BatesCardView): number {
  const orderA =
    typeof a.manual_order === "number" && Number.isFinite(a.manual_order)
      ? a.manual_order
      : Number.POSITIVE_INFINITY;
  const orderB =
    typeof b.manual_order === "number" && Number.isFinite(b.manual_order)
      ? b.manual_order
      : Number.POSITIVE_INFINITY;
  if (orderA !== orderB) return orderA - orderB;
  return a.rank.localeCompare(b.rank) || a.id.localeCompare(b.id);
}

export function groupCardsForOpsBoard(cards: ReadonlyArray<BatesCardView>): OpsBoardGroupedCards {
  const grouped: OpsBoardGroupedCards = {
    backlog: [],
    ready: [],
    in_progress: [],
    review: [],
    blocked: [],
    done: [],
    archived: [],
  };

  for (const card of cards) {
    grouped[card.column].push(card);
  }

  for (const column of Object.keys(grouped) as BatesColumn[]) {
    grouped[column].sort(compareBoardCards);
  }

  return grouped;
}

export function getOpsBoardColumnCards(
  grouped: OpsBoardGroupedCards,
  column: OpsBoardColumnId,
): ReadonlyArray<BatesCardView> {
  if (column === "ready") {
    return [...grouped.ready, ...grouped.blocked];
  }
  return grouped[column];
}

export function isCardBlocked(
  card: Pick<BatesCardView, "column" | "derived_blocked" | "blocked_by">,
): boolean {
  return card.column === "blocked" || card.derived_blocked === true || card.blocked_by.length > 0;
}

export function isCardReadyAndUnclaimed(
  card: Pick<BatesCardView, "column" | "derived_blocked" | "blocked_by" | "active_lease">,
): boolean {
  return card.column === "ready" && !isCardBlocked(card) && card.active_lease === null;
}

export interface OpsBoardExtraFilters {
  readonly categorySlug: BatesCategorySlug | null;
}

export const DEFAULT_OPS_BOARD_EXTRA_FILTERS: OpsBoardExtraFilters = {
  categorySlug: null,
};

export function filterOpsBoardCards(
  cards: ReadonlyArray<BatesCardView>,
  filters: BatesBoardFilters,
  extra: OpsBoardExtraFilters = DEFAULT_OPS_BOARD_EXTRA_FILTERS,
  pendingFeedbackCards?: ReadonlyArray<BatesPendingFeedbackCard>,
): BatesCardView[] {
  const baseFilters: BatesBoardFilters = filters.needsFeedbackOnly
    ? { ...filters, needsFeedbackOnly: false }
    : filters;
  const baseFiltered = filterBatesCards(cards, baseFilters);

  const pendingSyncIds =
    filters.needsFeedbackOnly && pendingFeedbackCards
      ? new Set(
          pendingFeedbackCards
            .filter((item) => item.needs_agent_sync || item.unread_comment_count > 0)
            .map((item) => item.card_id),
        )
      : null;

  return baseFiltered.filter((card) => {
    if (extra.categorySlug !== null && (card.category_slug ?? null) !== extra.categorySlug) {
      return false;
    }
    if (filters.needsFeedbackOnly) {
      const hasUnread = (card.unread_human_comments ?? 0) > 0;
      const inPending = pendingSyncIds?.has(card.id) ?? false;
      if (!hasUnread && !inPending && card.waiting_for_human !== true) {
        return false;
      }
    }
    return true;
  });
}

export interface OpsBoardFilterOptions {
  readonly departments: ReadonlyArray<string>;
  readonly categories: ReadonlyArray<BatesCategorySlug>;
  readonly priorities: ReadonlyArray<BatesPriority>;
  readonly groups: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly prefix: string;
  }>;
}

export function collectOpsBoardFilterOptions(
  snapshot: BatesBoardSnapshot | null,
): OpsBoardFilterOptions {
  if (!snapshot) {
    return {
      departments: [],
      categories: [],
      priorities: ["P0", "P1", "P2"],
      groups: [],
    };
  }

  const departmentSet = new Set<string>();
  for (const dept of snapshot.departments) {
    departmentSet.add(dept.id);
  }
  for (const card of snapshot.cards) {
    if (card.department) departmentSet.add(card.department);
  }

  const categorySet = new Set<BatesCategorySlug>();
  for (const cat of snapshot.categories) {
    categorySet.add(cat.slug);
  }
  for (const card of snapshot.cards) {
    if (card.category_slug) categorySet.add(card.category_slug);
  }

  return {
    departments: Array.from(departmentSet).sort((a, b) => a.localeCompare(b)),
    categories: Array.from(categorySet).sort((a, b) => a.localeCompare(b)),
    priorities: ["P0", "P1", "P2"],
    groups: snapshot.groups.map((group) => ({
      id: group.id,
      name: group.name,
      prefix: group.prefix,
    })),
  };
}

export interface LeaseCountdown {
  readonly remainingMs: number;
  readonly expired: boolean;
  readonly urgent: boolean;
  readonly label: string;
}

export function computeLeaseCountdown(
  leaseExpiresAt: string,
  nowMs: number = Date.now(),
): LeaseCountdown {
  const expiresMs = Date.parse(leaseExpiresAt);
  if (Number.isNaN(expiresMs)) {
    return { remainingMs: 0, expired: true, urgent: true, label: "EXPIRED" };
  }

  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return { remainingMs: 0, expired: true, urgent: true, label: "EXPIRED" };
  }

  const totalSeconds = Math.floor(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");

  return {
    remainingMs,
    expired: false,
    urgent: remainingMs <= 120_000,
    label:
      hours > 0
        ? `${String(hours)}:${pad(minutes)}:${pad(seconds)}`
        : `${pad(minutes)}:${pad(seconds)}`,
  };
}

export function formatCompactAge(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return "0s";
  const seconds = Math.floor(ageMs / 1000);
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)}h`;
  return `${String(Math.floor(hours / 24))}d`;
}

export function computeNextRankForColumn(
  columnCards: ReadonlyArray<Pick<BatesCardView, "id" | "rank">>,
  targetIndex: number,
  movingCardId?: string,
): string {
  const filtered = columnCards.filter((card) => card.id !== movingCardId);
  if (filtered.length === 0) return "000010";

  const clamped = Math.max(0, Math.min(targetIndex, filtered.length));
  const prev = clamped > 0 ? filtered[clamped - 1] : undefined;
  const next = clamped < filtered.length ? filtered[clamped] : undefined;

  if (!prev && next) {
    const num = Number.parseInt(next.rank, 10);
    if (Number.isFinite(num) && num > 1) {
      return String(Math.floor(num / 2)).padStart(6, "0");
    }
    return `000000_${next.rank}`;
  }

  if (prev && !next) {
    const num = Number.parseInt(prev.rank, 10);
    if (Number.isFinite(num)) {
      return String(num + 10).padStart(6, "0");
    }
    return `${prev.rank}_z`;
  }

  if (prev && next) {
    const prevNum = Number.parseInt(prev.rank, 10);
    const nextNum = Number.parseInt(next.rank, 10);
    if (Number.isFinite(prevNum) && Number.isFinite(nextNum) && nextNum - prevNum > 1) {
      return String(Math.floor((prevNum + nextNum) / 2)).padStart(6, "0");
    }
    return `${prev.rank}_m`;
  }

  return "000010";
}

export interface OccBoardMovePayload {
  readonly cardId: string;
  readonly expectedVersion: number;
  readonly targetColumn: BatesColumn;
  readonly targetRank: string;
}

export function buildOccBoardMovePayload(
  card: Pick<BatesCardView, "id" | "version" | "rank">,
  targetColumn: BatesColumn,
  targetRank?: string | undefined,
): OccBoardMovePayload {
  return {
    cardId: card.id,
    expectedVersion: card.version,
    targetColumn,
    targetRank: targetRank && targetRank.length > 0 ? targetRank : card.rank,
  };
}

export async function executeOccBoardMove(params: {
  readonly store: BatesBoardStore;
  readonly card: BatesCardView;
  readonly targetColumn: BatesColumn;
  readonly targetRank?: string | undefined;
  readonly onCommitMove?: ((payload: OccBoardMovePayload) => Promise<void> | void) | undefined;
  readonly resolve?: MessageResolver | undefined;
}): Promise<
  | { readonly ok: true; readonly moved: boolean; readonly payload?: OccBoardMovePayload }
  | { readonly ok: false; readonly error: string; readonly rolledBack: boolean }
> {
  const { store, card, targetColumn, targetRank, onCommitMove, resolve = mSource } = params;
  const payload = buildOccBoardMovePayload(card, targetColumn, targetRank);
  if (card.column === targetColumn && payload.targetRank === card.rank) {
    return { ok: true, moved: false };
  }

  if (card.column !== targetColumn) {
    store.optimisticMoveCard(card.id, targetColumn);
  }

  if (!onCommitMove) {
    if (card.column !== targetColumn) {
      store.confirmCardMove(card.id);
    }
    return { ok: true, moved: true, payload };
  }

  try {
    await onCommitMove(payload);
    if (card.column !== targetColumn) {
      store.confirmCardMove(card.id);
    }
    return { ok: true, moved: true, payload };
  } catch (err) {
    if (card.column !== targetColumn) {
      store.rollbackCardMove(card.id);
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : resolve(msg("Failed to move card")),
      rolledBack: card.column !== targetColumn,
    };
  }
}

export interface WipCapacityStatus {
  readonly kind: "department" | "category";
  readonly id: string;
  readonly label: string;
  readonly hue: string;
  readonly active: number;
  readonly limit: number;
  readonly atCapacity: boolean;
  readonly overCapacity: boolean;
}

export function computeDepartmentWipBadges(
  departments: ReadonlyArray<BatesDepartment>,
  cards: ReadonlyArray<Pick<BatesCardView, "column" | "department">>,
): WipCapacityStatus[] {
  const activeByDept = new Map<string, number>();
  for (const card of cards) {
    if (card.column !== "in_progress" || !card.department) continue;
    const key = card.department.toLowerCase();
    activeByDept.set(key, (activeByDept.get(key) ?? 0) + 1);
  }

  return departments.map((dept) => {
    const active = activeByDept.get(dept.id.toLowerCase()) ?? 0;
    const limit = dept.wip_limit;
    return {
      kind: "department",
      id: dept.id,
      label: dept.name,
      hue: dept.hue,
      active,
      limit,
      atCapacity: limit > 0 && active >= limit,
      overCapacity: limit > 0 && active > limit,
    };
  });
}

export function computeCategoryWipBadges(
  categories: ReadonlyArray<BatesCategoryProfile>,
  cards: ReadonlyArray<Pick<BatesCardView, "column" | "category_slug">>,
): WipCapacityStatus[] {
  const activeByCategory = new Map<string, number>();
  for (const card of cards) {
    if (card.column !== "in_progress" || !card.category_slug) continue;
    activeByCategory.set(card.category_slug, (activeByCategory.get(card.category_slug) ?? 0) + 1);
  }

  return categories.map((category) => {
    const active = activeByCategory.get(category.slug) ?? 0;
    const limit = category.wip_limit;
    return {
      kind: "category",
      id: category.slug,
      label: category.name,
      hue: category.hue,
      active,
      limit,
      atCapacity: limit > 0 && active >= limit,
      overCapacity: limit > 0 && active > limit,
    };
  });
}

export function getWaitingCapacityForCard(
  card: Pick<
    BatesCardView,
    "column" | "derived_blocked" | "blocked_by" | "department" | "category_slug"
  >,
  departments: ReadonlyArray<BatesDepartment>,
  categories: ReadonlyArray<BatesCategoryProfile>,
  cards: ReadonlyArray<Pick<BatesCardView, "column" | "department" | "category_slug">>,
): WipCapacityStatus | null {
  if (card.column !== "ready" || isCardBlocked({ ...card, column: card.column })) {
    return null;
  }

  if (card.category_slug) {
    const catStatus = computeCategoryWipBadges(categories, cards).find(
      (entry) => entry.id === card.category_slug && entry.atCapacity,
    );
    if (catStatus) return catStatus;
  }

  if (card.department) {
    const deptKey = card.department.toLowerCase();
    const deptStatus = computeDepartmentWipBadges(departments, cards).find(
      (entry) => entry.id.toLowerCase() === deptKey && entry.atCapacity,
    );
    if (deptStatus) return deptStatus;
  }

  return null;
}

export function toggleMultiSelectCardIds(
  current: ReadonlySet<string>,
  orderedCardIds: ReadonlyArray<string>,
  cardId: string,
  options: {
    readonly additive?: boolean;
    readonly range?: boolean;
    readonly anchorId?: string | null;
  },
): { readonly selectedIds: Set<string>; readonly anchorId: string | null } {
  if (options.range && options.anchorId) {
    const startIdx = orderedCardIds.indexOf(options.anchorId);
    const endIdx = orderedCardIds.indexOf(cardId);
    if (startIdx !== -1 && endIdx !== -1) {
      const [lo, hi] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
      const next = new Set(options.additive ? current : []);
      for (let idx = lo; idx <= hi; idx += 1) {
        const id = orderedCardIds[idx];
        if (id) next.add(id);
      }
      return { selectedIds: next, anchorId: options.anchorId };
    }
  }

  if (options.additive) {
    const next = new Set(current);
    if (next.has(cardId)) {
      next.delete(cardId);
    } else {
      next.add(cardId);
    }
    return { selectedIds: next, anchorId: cardId };
  }

  const next = new Set<string>();
  if (!(current.size === 1 && current.has(cardId))) {
    next.add(cardId);
  }
  return { selectedIds: next, anchorId: next.size > 0 ? cardId : null };
}

export interface BatchSelectionSummary {
  readonly total: number;
  readonly backlogCount: number;
  readonly markDoneCount: number;
  readonly archivableCount: number;
}

export function computeBatchSelectionSummary(
  selectedCards: ReadonlyArray<BatesCardView>,
): BatchSelectionSummary {
  let backlogCount = 0;
  let markDoneCount = 0;
  let archivableCount = 0;

  for (const card of selectedCards) {
    if (card.column === "backlog") backlogCount += 1;
    if (card.column !== "done" && card.column !== "archived") markDoneCount += 1;
    if (card.column !== "archived") archivableCount += 1;
  }

  return {
    total: selectedCards.length,
    backlogCount,
    markDoneCount,
    archivableCount,
  };
}

export interface BoardReceiptBadgeSummary {
  readonly kind: "git" | "artifact";
  readonly label: string;
  readonly verificationMode: BatesVerificationMode;
  readonly passing: boolean;
  readonly detail: string;
}

export function formatBoardReceiptSummary(
  receipt: BatesReceipt,
  resolve: MessageResolver = mSource,
): BoardReceiptBadgeSummary {
  const summary = summarizeReceipt(receipt);
  const tier = getVerificationTierMeta(summary.verificationMode, resolve);
  if (summary.kind === "artifact") {
    const count = summary.artifacts.length;
    return {
      kind: "artifact",
      label: tier.shortLabel,
      verificationMode: summary.verificationMode,
      passing: summary.passing,
      detail:
        count === 1
          ? resolve(msg("1 artifact"))
          : resolve(msg`${{ count: String(count) }} artifacts`),
    };
  }
  return {
    kind: "git",
    label: tier.shortLabel,
    verificationMode: summary.verificationMode,
    passing: summary.passing,
    detail: `${String(summary.commitShas.length)}c · ${summary.diffCompact}`,
  };
}
