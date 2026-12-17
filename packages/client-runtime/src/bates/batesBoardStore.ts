import type {
  BatesBoardSnapshot,
  BatesCardView,
  BatesColumn,
  BatesColumnCounts,
  BatesDecision,
  BatesEvent,
  BatesPendingDecisionSummary,
  BatesPriority,
  BatesRpcEvent,
} from "@t3tools/contracts/bates";

export type BatesViewId = "workspace" | "graph" | "board" | "decisions" | "releases" | "studio";

export const BATES_VIEW_IDS: readonly BatesViewId[] = [
  "workspace",
  "graph",
  "board",
  "decisions",
  "releases",
  "studio",
] as const;

export interface BatesBoardFilters {
  readonly search: string;
  readonly columns: ReadonlyArray<BatesColumn>;
  readonly priorities: ReadonlyArray<BatesPriority>;
  readonly department: string | null;
  readonly groupId: string | null;
  readonly blockedOnly: boolean;
  readonly needsFeedbackOnly: boolean;
}

export const DEFAULT_BATES_BOARD_FILTERS: BatesBoardFilters = {
  search: "",
  columns: [],
  priorities: [],
  department: null,
  groupId: null,
  blockedOnly: false,
  needsFeedbackOnly: false,
};

export interface BatesOptimisticCardTransition {
  readonly cardId: string;
  readonly previousColumn: BatesColumn;
  readonly targetColumn: BatesColumn;
  readonly previousVersion: number;
}

export interface BatesOptimisticCardAck {
  readonly cardId: string;
  readonly ackedVersion: number;
  readonly previousUnreadHumanComments: number;
}

export interface BatesWorkerOutputEntry {
  readonly runId: string;
  readonly attemptId: string;
  readonly cardId: string;
  readonly stream: "stdout" | "stderr" | "telemetry";
  readonly chunk: string;
  readonly emittedAt: string;
}

export interface BatesBoardStoreState {
  readonly snapshot: BatesBoardSnapshot | null;
  readonly activeView: BatesViewId;
  readonly selectedCardId: string | null;
  readonly filters: BatesBoardFilters;
  readonly pendingCardTransitions: Readonly<Record<string, BatesOptimisticCardTransition>>;
  readonly pendingCardAcks: Readonly<Record<string, BatesOptimisticCardAck>>;
  readonly acknowledgedCardVersions: Readonly<Record<string, number>>;
  readonly workerOutputByAttemptId: Readonly<Record<string, ReadonlyArray<BatesWorkerOutputEntry>>>;
  readonly recentEvents: ReadonlyArray<BatesEvent>;
  readonly lastEventSeq: number;
}

export interface BatesShellBadgeCounts {
  readonly activeCardsCount: number;
  readonly readyCount: number;
  readonly inProgressCount: number;
  readonly reviewCount: number;
  readonly blockedCount: number;
  readonly pendingDecisionsCount: number;
  readonly pendingReleasesCount: number;
  readonly activeAgentsCount: number;
  readonly pendingFeedbackCount: number;
}

const MAX_RECENT_EVENTS = 200;
const MAX_WORKER_OUTPUT_ENTRIES = 500;

export function createInitialBatesBoardStoreState(
  overrides?: Partial<BatesBoardStoreState>,
): BatesBoardStoreState {
  return {
    snapshot: overrides?.snapshot ?? null,
    activeView: overrides?.activeView ?? "workspace",
    selectedCardId: overrides?.selectedCardId ?? null,
    filters: overrides?.filters ?? DEFAULT_BATES_BOARD_FILTERS,
    pendingCardTransitions: overrides?.pendingCardTransitions ?? {},
    pendingCardAcks: overrides?.pendingCardAcks ?? {},
    acknowledgedCardVersions: overrides?.acknowledgedCardVersions ?? {},
    workerOutputByAttemptId: overrides?.workerOutputByAttemptId ?? {},
    recentEvents: overrides?.recentEvents ?? [],
    lastEventSeq: overrides?.lastEventSeq ?? overrides?.snapshot?.latest_event_seq ?? 0,
  };
}

export function computeBatesColumnCounts(cards: ReadonlyArray<BatesCardView>): BatesColumnCounts {
  let backlog = 0;
  let ready = 0;
  let in_progress = 0;
  let review = 0;
  let blocked = 0;
  let done = 0;
  let archived = 0;

  for (const card of cards) {
    switch (card.column) {
      case "backlog":
        backlog += 1;
        break;
      case "ready":
        ready += 1;
        break;
      case "in_progress":
        in_progress += 1;
        break;
      case "review":
        review += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
      case "done":
        done += 1;
        break;
      case "archived":
        archived += 1;
        break;
    }
  }

  return { backlog, ready, in_progress, review, blocked, done, archived };
}

function computeReadyCount(cards: ReadonlyArray<BatesCardView>): number {
  let ready = 0;
  for (const card of cards) {
    if (card.column === "ready" && card.derived_blocked !== true && card.blocked_by.length === 0) {
      ready += 1;
    }
  }
  return ready;
}

function upsertById<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  next: T,
): ReadonlyArray<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }
  const updated = items.slice();
  updated[index] = next;
  return updated;
}

function toPendingDecisionSummary(decision: BatesDecision): BatesPendingDecisionSummary {
  return {
    id: decision.id,
    version: decision.version,
    title: decision.title,
    scope: decision.scope,
    scope_target: decision.scope_target,
    status: decision.status,
    rule_kind: decision.rule_kind,
    rule_key: decision.rule_key,
  };
}

function derivePendingDecisions(
  decisions: ReadonlyArray<BatesDecision>,
): ReadonlyArray<BatesPendingDecisionSummary> {
  return decisions
    .filter((decision) => decision.status === "proposed" || decision.status === "conflict")
    .map(toPendingDecisionSummary);
}

function removeRecordKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  const next: Record<string, T> = {};
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey !== key) {
      next[entryKey] = value;
    }
  }
  return next;
}

function updateSnapshotCards(
  snapshot: BatesBoardSnapshot,
  cards: ReadonlyArray<BatesCardView>,
): BatesBoardSnapshot {
  return {
    ...snapshot,
    cards,
    counts: computeBatesColumnCounts(cards),
    ready_count: computeReadyCount(cards),
  };
}

function reconcilePendingTransitionsOnSnapshot(
  pending: Readonly<Record<string, BatesOptimisticCardTransition>>,
  snapshot: BatesBoardSnapshot,
): Readonly<Record<string, BatesOptimisticCardTransition>> {
  const entries = Object.entries(pending);
  if (entries.length === 0) return pending;

  const cardsById = new Map(snapshot.cards.map((card) => [card.id, card]));
  const next: Record<string, BatesOptimisticCardTransition> = {};
  let changed = false;

  for (const [cardId, transition] of entries) {
    const serverCard = cardsById.get(cardId);
    if (
      !serverCard ||
      serverCard.column === transition.targetColumn ||
      serverCard.version > transition.previousVersion
    ) {
      changed = true;
      continue;
    }
    next[cardId] = transition;
  }

  return changed ? next : pending;
}

export function applyBatesRpcEvent(
  state: BatesBoardStoreState,
  event: BatesRpcEvent,
): BatesBoardStoreState {
  switch (event._tag) {
    case "board.snapshot": {
      const nextSelectedCardId =
        state.selectedCardId &&
        event.snapshot.cards.some((card) => card.id === state.selectedCardId)
          ? state.selectedCardId
          : null;
      return {
        ...state,
        snapshot: event.snapshot,
        selectedCardId: nextSelectedCardId,
        pendingCardTransitions: reconcilePendingTransitionsOnSnapshot(
          state.pendingCardTransitions,
          event.snapshot,
        ),
        lastEventSeq: Math.max(state.lastEventSeq, event.snapshot.latest_event_seq),
      };
    }

    case "board.event": {
      const nextSeq = Math.max(state.lastEventSeq, event.event.seq);
      const nextEvents = [...state.recentEvents, event.event].slice(-MAX_RECENT_EVENTS);
      const nextSnapshot = state.snapshot
        ? {
            ...state.snapshot,
            latest_event_seq: Math.max(state.snapshot.latest_event_seq, event.event.seq),
          }
        : null;
      return {
        ...state,
        snapshot: nextSnapshot,
        recentEvents: nextEvents,
        lastEventSeq: nextSeq,
      };
    }

    case "card.upserted": {
      if (!state.snapshot) return state;
      const cards = upsertById(state.snapshot.cards, event.card);
      const pendingTransition = state.pendingCardTransitions[event.card.id];
      const nextPendingTransitions =
        pendingTransition &&
        (event.card.column === pendingTransition.targetColumn ||
          event.card.version > pendingTransition.previousVersion)
          ? removeRecordKey(state.pendingCardTransitions, event.card.id)
          : state.pendingCardTransitions;
      return {
        ...state,
        snapshot: updateSnapshotCards(state.snapshot, cards),
        pendingCardTransitions: nextPendingTransitions,
      };
    }

    case "card.deleted": {
      const nextSeq = Math.max(state.lastEventSeq, event.event_seq);
      if (!state.snapshot) {
        return nextSeq === state.lastEventSeq ? state : { ...state, lastEventSeq: nextSeq };
      }
      const cards = state.snapshot.cards.filter((card) => card.id !== event.card_id);
      const dependencies = state.snapshot.dependencies.filter(
        (dep) => dep.card_id !== event.card_id && dep.depends_on_id !== event.card_id,
      );
      return {
        ...state,
        snapshot: {
          ...updateSnapshotCards(state.snapshot, cards),
          dependencies,
          latest_event_seq: Math.max(state.snapshot.latest_event_seq, event.event_seq),
        },
        selectedCardId: state.selectedCardId === event.card_id ? null : state.selectedCardId,
        pendingCardTransitions: removeRecordKey(state.pendingCardTransitions, event.card_id),
        pendingCardAcks: removeRecordKey(state.pendingCardAcks, event.card_id),
        lastEventSeq: nextSeq,
      };
    }

    case "agent.updated": {
      if (!state.snapshot) return state;
      return {
        ...state,
        snapshot: {
          ...state.snapshot,
          agents: upsertById(state.snapshot.agents, event.agent),
        },
      };
    }

    case "decision.updated": {
      if (!state.snapshot) return state;
      const decisions = upsertById(state.snapshot.decisions, event.decision);
      return {
        ...state,
        snapshot: {
          ...state.snapshot,
          decisions,
          pending_decisions: derivePendingDecisions(decisions),
        },
      };
    }

    case "release.updated": {
      if (!state.snapshot) return state;
      return {
        ...state,
        snapshot: {
          ...state.snapshot,
          releases: upsertById(state.snapshot.releases, event.release),
        },
      };
    }

    case "orchestrator.run_updated": {
      if (!state.snapshot) return state;
      return {
        ...state,
        snapshot: {
          ...state.snapshot,
          active_runs: upsertById(state.snapshot.active_runs, event.run),
        },
      };
    }

    case "orchestrator.attempt_updated": {
      if (!state.snapshot) return state;
      let changed = false;
      const cards = state.snapshot.cards.map((card) => {
        if (card.id !== event.attempt.card_id) return card;
        changed = true;
        return { ...card, latest_attempt: event.attempt };
      });
      return changed ? { ...state, snapshot: { ...state.snapshot, cards } } : state;
    }

    case "orchestrator.verification_updated": {
      if (!state.snapshot) return state;
      let changed = false;
      const cards = state.snapshot.cards.map((card) => {
        if (card.id !== event.verification.card_id) return card;
        changed = true;
        return { ...card, latest_verification: event.verification };
      });
      return changed ? { ...state, snapshot: { ...state.snapshot, cards } } : state;
    }

    case "orchestrator.integration_updated": {
      if (!state.snapshot) return state;
      return {
        ...state,
        snapshot: {
          ...state.snapshot,
          integration_queue: upsertById(state.snapshot.integration_queue, event.entry),
        },
      };
    }

    case "orchestrator.worker_output": {
      const existing = state.workerOutputByAttemptId[event.attempt_id] ?? [];
      const nextEntries = [
        ...existing,
        {
          runId: event.run_id,
          attemptId: event.attempt_id,
          cardId: event.card_id,
          stream: event.stream,
          chunk: event.chunk,
          emittedAt: event.emitted_at,
        },
      ].slice(-MAX_WORKER_OUTPUT_ENTRIES);
      return {
        ...state,
        workerOutputByAttemptId: {
          ...state.workerOutputByAttemptId,
          [event.attempt_id]: nextEntries,
        },
      };
    }
  }
}

export function applyOptimisticCardTransition(
  state: BatesBoardStoreState,
  input: { readonly cardId: string; readonly toColumn: BatesColumn },
): BatesBoardStoreState {
  if (!state.snapshot) return state;
  const targetCard = state.snapshot.cards.find((card) => card.id === input.cardId);
  if (!targetCard || targetCard.column === input.toColumn) return state;

  const existingTransition = state.pendingCardTransitions[input.cardId];
  const transition: BatesOptimisticCardTransition = {
    cardId: input.cardId,
    previousColumn: existingTransition?.previousColumn ?? targetCard.column,
    targetColumn: input.toColumn,
    previousVersion: existingTransition?.previousVersion ?? targetCard.version,
  };

  const cards = state.snapshot.cards.map((card) =>
    card.id === input.cardId ? { ...card, column: input.toColumn } : card,
  );

  return {
    ...state,
    snapshot: updateSnapshotCards(state.snapshot, cards),
    pendingCardTransitions: {
      ...state.pendingCardTransitions,
      [input.cardId]: transition,
    },
  };
}

export function rollbackOptimisticCardTransition(
  state: BatesBoardStoreState,
  cardId: string,
): BatesBoardStoreState {
  const transition = state.pendingCardTransitions[cardId];
  if (!transition) return state;

  const nextPending = removeRecordKey(state.pendingCardTransitions, cardId);
  if (!state.snapshot) {
    return { ...state, pendingCardTransitions: nextPending };
  }

  const cards = state.snapshot.cards.map((card) =>
    card.id === cardId ? { ...card, column: transition.previousColumn } : card,
  );

  return {
    ...state,
    snapshot: updateSnapshotCards(state.snapshot, cards),
    pendingCardTransitions: nextPending,
  };
}

export function confirmOptimisticCardTransition(
  state: BatesBoardStoreState,
  cardId: string,
): BatesBoardStoreState {
  if (!(cardId in state.pendingCardTransitions)) return state;
  return {
    ...state,
    pendingCardTransitions: removeRecordKey(state.pendingCardTransitions, cardId),
  };
}

export function applyOptimisticCardAck(
  state: BatesBoardStoreState,
  input: { readonly cardId: string; readonly ackedVersion?: number },
): BatesBoardStoreState {
  if (!state.snapshot) return state;
  const targetCard = state.snapshot.cards.find((card) => card.id === input.cardId);
  if (!targetCard) return state;

  const ackedVersion = input.ackedVersion ?? targetCard.version;
  const existingAck = state.pendingCardAcks[input.cardId];
  const ackRecord: BatesOptimisticCardAck = {
    cardId: input.cardId,
    ackedVersion,
    previousUnreadHumanComments:
      existingAck?.previousUnreadHumanComments ?? targetCard.unread_human_comments ?? 0,
  };

  const cards = state.snapshot.cards.map((card) =>
    card.id === input.cardId ? { ...card, unread_human_comments: 0 } : card,
  );
  const pendingFeedbackCards = state.snapshot.pending_feedback_cards?.map((item) =>
    item.card_id === input.cardId
      ? { ...item, unread_comment_count: 0, needs_agent_sync: false }
      : item,
  );

  return {
    ...state,
    snapshot: {
      ...state.snapshot,
      cards,
      ...(pendingFeedbackCards !== undefined
        ? { pending_feedback_cards: pendingFeedbackCards }
        : {}),
    },
    pendingCardAcks: {
      ...state.pendingCardAcks,
      [input.cardId]: ackRecord,
    },
    acknowledgedCardVersions: {
      ...state.acknowledgedCardVersions,
      [input.cardId]: ackedVersion,
    },
  };
}

export function rollbackOptimisticCardAck(
  state: BatesBoardStoreState,
  cardId: string,
): BatesBoardStoreState {
  const ackRecord = state.pendingCardAcks[cardId];
  if (!ackRecord) return state;

  const nextPendingAcks = removeRecordKey(state.pendingCardAcks, cardId);
  const nextAckVersions = removeRecordKey(state.acknowledgedCardVersions, cardId);
  if (!state.snapshot) {
    return {
      ...state,
      pendingCardAcks: nextPendingAcks,
      acknowledgedCardVersions: nextAckVersions,
    };
  }

  const cards = state.snapshot.cards.map((card) =>
    card.id === cardId
      ? { ...card, unread_human_comments: ackRecord.previousUnreadHumanComments }
      : card,
  );
  const pendingFeedbackCards = state.snapshot.pending_feedback_cards?.map((item) =>
    item.card_id === cardId
      ? {
          ...item,
          unread_comment_count: ackRecord.previousUnreadHumanComments,
          needs_agent_sync: ackRecord.previousUnreadHumanComments > 0,
        }
      : item,
  );

  return {
    ...state,
    snapshot: {
      ...state.snapshot,
      cards,
      ...(pendingFeedbackCards !== undefined
        ? { pending_feedback_cards: pendingFeedbackCards }
        : {}),
    },
    pendingCardAcks: nextPendingAcks,
    acknowledgedCardVersions: nextAckVersions,
  };
}

export function filterBatesCards(
  cards: ReadonlyArray<BatesCardView>,
  filters: BatesBoardFilters,
): ReadonlyArray<BatesCardView> {
  const query = filters.search.trim().toLowerCase();
  const hasColumns = filters.columns.length > 0;
  const hasPriorities = filters.priorities.length > 0;

  return cards.filter((card) => {
    if (hasColumns && !filters.columns.includes(card.column)) {
      return false;
    }
    if (hasPriorities && !filters.priorities.includes(card.priority)) {
      return false;
    }
    if (filters.department !== null && card.department !== filters.department) {
      return false;
    }
    if (filters.groupId !== null && card.group_id !== filters.groupId) {
      return false;
    }
    if (
      filters.blockedOnly &&
      card.column !== "blocked" &&
      card.derived_blocked !== true &&
      card.blocked_by.length === 0
    ) {
      return false;
    }
    if (filters.needsFeedbackOnly && (card.unread_human_comments ?? 0) === 0) {
      return false;
    }
    if (query.length > 0) {
      const haystack = [
        card.id,
        card.display_id ?? "",
        card.title,
        card.description,
        card.department ?? "",
        ...card.tags,
      ]
        .join("\n")
        .toLowerCase();
      if (!haystack.includes(query)) {
        return false;
      }
    }
    return true;
  });
}

export function selectFilteredBatesCards(
  state: BatesBoardStoreState,
): ReadonlyArray<BatesCardView> {
  if (!state.snapshot) return [];
  return filterBatesCards(state.snapshot.cards, state.filters);
}

export function selectBatesShellBadges(state: BatesBoardStoreState): BatesShellBadgeCounts {
  const snapshot = state.snapshot;
  if (!snapshot) {
    return {
      activeCardsCount: 0,
      readyCount: 0,
      inProgressCount: 0,
      reviewCount: 0,
      blockedCount: 0,
      pendingDecisionsCount: 0,
      pendingReleasesCount: 0,
      activeAgentsCount: 0,
      pendingFeedbackCount: 0,
    };
  }

  const { counts } = snapshot;
  const activeCardsCount = counts.ready + counts.in_progress + counts.review + counts.blocked;
  const pendingDecisionsCount =
    snapshot.pending_decisions?.length ?? derivePendingDecisions(snapshot.decisions).length;
  const pendingReleasesCount = snapshot.releases.filter(
    (release) => release.status !== "shipped",
  ).length;
  const activeAgentsCount = snapshot.agents.filter(
    (agent) => agent.status === "working" || agent.status === "blocked",
  ).length;
  const pendingFeedbackCount = snapshot.pending_feedback_cards?.length ?? 0;

  return {
    activeCardsCount,
    readyCount: snapshot.ready_count,
    inProgressCount: counts.in_progress,
    reviewCount: counts.review,
    blockedCount: counts.blocked,
    pendingDecisionsCount,
    pendingReleasesCount,
    activeAgentsCount,
    pendingFeedbackCount,
  };
}

export type BatesBoardStoreListener = (state: BatesBoardStoreState) => void;

export interface BatesBoardStore {
  getState: () => BatesBoardStoreState;
  subscribe: (listener: BatesBoardStoreListener) => () => void;
  dispatchEvent: (event: BatesRpcEvent) => BatesBoardStoreState;
  setSnapshot: (snapshot: BatesBoardSnapshot) => BatesBoardStoreState;
  setActiveView: (view: BatesViewId) => BatesBoardStoreState;
  selectCard: (cardId: string | null) => BatesBoardStoreState;
  setFilters: (patch: Partial<BatesBoardFilters>) => BatesBoardStoreState;
  resetFilters: () => BatesBoardStoreState;
  optimisticMoveCard: (cardId: string, toColumn: BatesColumn) => BatesBoardStoreState;
  rollbackCardMove: (cardId: string) => BatesBoardStoreState;
  confirmCardMove: (cardId: string) => BatesBoardStoreState;
  optimisticAckCard: (cardId: string, ackedVersion?: number) => BatesBoardStoreState;
  rollbackCardAck: (cardId: string) => BatesBoardStoreState;
}

export function createBatesBoardStore(
  initialOverrides?: Partial<BatesBoardStoreState>,
): BatesBoardStore {
  let state = createInitialBatesBoardStoreState(initialOverrides);
  const listeners = new Set<BatesBoardStoreListener>();

  const commit = (nextState: BatesBoardStoreState): BatesBoardStoreState => {
    if (Object.is(nextState, state)) {
      return state;
    }
    state = nextState;
    for (const listener of Array.from(listeners)) {
      listener(state);
    }
    return state;
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispatchEvent: (event) => commit(applyBatesRpcEvent(state, event)),
    setSnapshot: (snapshot) =>
      commit(applyBatesRpcEvent(state, { _tag: "board.snapshot", snapshot })),
    setActiveView: (activeView) =>
      state.activeView === activeView ? state : commit({ ...state, activeView }),
    selectCard: (selectedCardId) =>
      state.selectedCardId === selectedCardId ? state : commit({ ...state, selectedCardId }),
    setFilters: (patch) =>
      commit({
        ...state,
        filters: {
          ...state.filters,
          ...patch,
        },
      }),
    resetFilters: () => commit({ ...state, filters: DEFAULT_BATES_BOARD_FILTERS }),
    optimisticMoveCard: (cardId, toColumn) =>
      commit(applyOptimisticCardTransition(state, { cardId, toColumn })),
    rollbackCardMove: (cardId) => commit(rollbackOptimisticCardTransition(state, cardId)),
    confirmCardMove: (cardId) => commit(confirmOptimisticCardTransition(state, cardId)),
    optimisticAckCard: (cardId, ackedVersion) =>
      commit(
        applyOptimisticCardAck(
          state,
          ackedVersion === undefined ? { cardId } : { cardId, ackedVersion },
        ),
      ),
    rollbackCardAck: (cardId) => commit(rollbackOptimisticCardAck(state, cardId)),
  };
}
