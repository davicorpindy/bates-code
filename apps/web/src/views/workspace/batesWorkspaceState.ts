import {
  BATES_VIEW_IDS,
  type BatesViewId,
  type BatesWorkerOutputEntry,
} from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategorySlug,
  BatesDecision,
  BatesOrchestratorRun,
  BatesPriority,
  BatesReceipt,
  BatesRelease,
  BatesRunAttemptStatus,
  BatesVerificationOracle,
} from "@t3tools/contracts/bates";

export type BatesSlotViewId = Exclude<BatesViewId, "workspace">;

export interface BatesViewSlotMap<TSlot = unknown> {
  readonly graph?: TSlot | undefined;
  readonly board?: TSlot | undefined;
  readonly decisions?: TSlot | undefined;
  readonly releases?: TSlot | undefined;
  readonly studio?: TSlot | undefined;
}

export interface BatesViewSlotCoverage {
  readonly totalViews: number;
  readonly wiredViews: ReadonlyArray<BatesViewId>;
  readonly missingSlotViews: ReadonlyArray<BatesSlotViewId>;
  readonly allWired: boolean;
}

export const BATES_SLOT_VIEW_IDS: readonly BatesSlotViewId[] = [
  "graph",
  "board",
  "decisions",
  "releases",
  "studio",
] as const;

/** Verify that all 6 Bates views (workspace + 5 slotted views) are wired without placeholders. */
export function evaluateBatesViewSlots<TSlot>(
  slots: BatesViewSlotMap<TSlot>,
): BatesViewSlotCoverage {
  const wiredViews: Array<BatesViewId> = ["workspace"];
  const missingSlotViews: Array<BatesSlotViewId> = [];

  for (const viewId of BATES_SLOT_VIEW_IDS) {
    if (slots[viewId] !== undefined && slots[viewId] !== null) {
      wiredViews.push(viewId);
    } else {
      missingSlotViews.push(viewId);
    }
  }

  return {
    totalViews: BATES_VIEW_IDS.length,
    wiredViews,
    missingSlotViews,
    allWired: missingSlotViews.length === 0 && wiredViews.length === BATES_VIEW_IDS.length,
  };
}

export interface WorkspacePlannedCardPreview {
  readonly tempId: string;
  readonly title: string;
  readonly description: string;
  readonly priority: BatesPriority;
  readonly categorySlug: BatesCategorySlug;
  readonly department: string;
  readonly writeScope: ReadonlyArray<string>;
  readonly dependsOn: ReadonlyArray<string>;
  readonly verificationOracle: BatesVerificationOracle;
  readonly rationale: string;
}

export interface WorkspacePlanDraftPreview {
  readonly planId: string;
  readonly title: string;
  readonly goal: string;
  readonly projectRoot: string;
  readonly threadId: string | null;
  readonly intent: {
    readonly mode: "quick_chat" | "multi_step";
    readonly confidence: number;
    readonly reason: string;
    readonly signals: ReadonlyArray<string>;
  };
  readonly maxConcurrency: number;
  readonly cards: ReadonlyArray<WorkspacePlannedCardPreview>;
  readonly waves: ReadonlyArray<ReadonlyArray<string>>;
  readonly createdAt: string;
}

export type WorkspacePlannerStatus =
  | "idle"
  | "drafting"
  | "ready"
  | "committing"
  | "committed"
  | "error";

export interface WorkspacePlannerState {
  readonly open: boolean;
  readonly goal: string;
  readonly forceMultiStep: boolean;
  readonly status: WorkspacePlannerStatus;
  readonly draft: WorkspacePlanDraftPreview | null;
  readonly excludedTempIds: ReadonlyArray<string>;
  readonly lastCommittedRunId: string | null;
  readonly errorMessage: string | null;
}

export type WorkspacePlannerAction =
  | { readonly type: "open"; readonly initialGoal?: string | undefined }
  | { readonly type: "close" }
  | { readonly type: "set_goal"; readonly goal: string }
  | { readonly type: "set_force_multi_step"; readonly forceMultiStep: boolean }
  | { readonly type: "draft_started" }
  | { readonly type: "draft_succeeded"; readonly draft: WorkspacePlanDraftPreview }
  | { readonly type: "draft_failed"; readonly message: string }
  | { readonly type: "toggle_card"; readonly tempId: string }
  | { readonly type: "remove_card"; readonly tempId: string }
  | { readonly type: "commit_started" }
  | { readonly type: "commit_succeeded"; readonly runId: string }
  | { readonly type: "commit_failed"; readonly message: string }
  | { readonly type: "reset" };

export function createInitialWorkspacePlannerState(
  overrides?: Partial<WorkspacePlannerState>,
): WorkspacePlannerState {
  return {
    open: overrides?.open ?? false,
    goal: overrides?.goal ?? "",
    forceMultiStep: overrides?.forceMultiStep ?? false,
    status: overrides?.status ?? "idle",
    draft: overrides?.draft ?? null,
    excludedTempIds: overrides?.excludedTempIds ?? [],
    lastCommittedRunId: overrides?.lastCommittedRunId ?? null,
    errorMessage: overrides?.errorMessage ?? null,
  };
}

export function reduceWorkspacePlannerState(
  state: WorkspacePlannerState,
  action: WorkspacePlannerAction,
): WorkspacePlannerState {
  switch (action.type) {
    case "open":
      return {
        ...state,
        open: true,
        goal: action.initialGoal !== undefined ? action.initialGoal : state.goal,
        errorMessage: null,
      };
    case "close":
      return {
        ...state,
        open: false,
      };
    case "set_goal":
      return {
        ...state,
        goal: action.goal,
        errorMessage: null,
      };
    case "set_force_multi_step":
      return {
        ...state,
        forceMultiStep: action.forceMultiStep,
      };
    case "draft_started":
      return {
        ...state,
        open: true,
        status: "drafting",
        errorMessage: null,
      };
    case "draft_succeeded":
      return {
        ...state,
        open: true,
        status: "ready",
        draft: action.draft,
        excludedTempIds: [],
        errorMessage: null,
      };
    case "draft_failed":
      return {
        ...state,
        status: "error",
        errorMessage: action.message,
      };
    case "toggle_card": {
      const exists = state.excludedTempIds.includes(action.tempId);
      const excludedTempIds = exists
        ? state.excludedTempIds.filter((id) => id !== action.tempId)
        : [...state.excludedTempIds, action.tempId];
      return {
        ...state,
        excludedTempIds,
      };
    }
    case "remove_card": {
      if (!state.draft) return state;
      const remainingCards = state.draft.cards
        .filter((card) => card.tempId !== action.tempId)
        .map((card) => ({
          ...card,
          dependsOn: card.dependsOn.filter((dep) => dep !== action.tempId),
        }));
      const remainingIds = new Set(remainingCards.map((c) => c.tempId));
      const nextWaves = state.draft.waves
        .map((wave) => wave.filter((id) => remainingIds.has(id)))
        .filter((wave) => wave.length > 0);
      return {
        ...state,
        draft: {
          ...state.draft,
          cards: remainingCards,
          waves: nextWaves,
        },
        excludedTempIds: state.excludedTempIds.filter((id) => id !== action.tempId),
      };
    }
    case "commit_started":
      return {
        ...state,
        status: "committing",
        errorMessage: null,
      };
    case "commit_succeeded":
      return {
        ...state,
        status: "committed",
        lastCommittedRunId: action.runId,
        errorMessage: null,
      };
    case "commit_failed":
      return {
        ...state,
        status: "error",
        errorMessage: action.message,
      };
    case "reset":
      return createInitialWorkspacePlannerState({ open: state.open });
  }
}

/** Filter excluded draft cards and prune dangling dependency IDs before committing. */
export function buildApprovedDraftPayload(
  draft: WorkspacePlanDraftPreview,
  excludedTempIds: ReadonlyArray<string>,
): WorkspacePlanDraftPreview {
  const excluded = new Set(excludedTempIds);
  const cards = draft.cards
    .filter((card) => !excluded.has(card.tempId))
    .map((card) => ({
      ...card,
      dependsOn: card.dependsOn.filter((dep) => !excluded.has(dep)),
    }));
  const keptIds = new Set(cards.map((card) => card.tempId));
  const waves = draft.waves
    .map((wave) => wave.filter((id) => keptIds.has(id)))
    .filter((wave) => wave.length > 0);
  return {
    ...draft,
    cards,
    waves,
  };
}

export interface LiveWorkerRow {
  readonly attemptId: string;
  readonly runId: string;
  readonly cardId: string;
  readonly cardTitle: string;
  readonly categorySlug: BatesCategorySlug;
  readonly agentId: string;
  readonly sessionId: string;
  readonly modelTier: "cheap" | "pro";
  readonly modelId: string | null;
  readonly status: BatesRunAttemptStatus;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly errorMessage: string | null;
  readonly failureTrace: string | null;
  readonly outputChunks: ReadonlyArray<BatesWorkerOutputEntry>;
  readonly startedAt: string;
  readonly endedAt: string | null;
}

export interface LiveWorkerSummary {
  readonly activeRun: BatesOrchestratorRun | null;
  readonly rows: ReadonlyArray<LiveWorkerRow>;
  readonly activeCount: number;
  readonly failedCount: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostUsd: number;
}

const ATTEMPT_STATUS_ORDER: Readonly<Record<BatesRunAttemptStatus, number>> = {
  running: 0,
  verifying: 1,
  queued: 2,
  failed: 3,
  escalated: 4,
  cancelled: 5,
  succeeded: 6,
};

/** Derive active/recent worker rows, token telemetry, and lossless failure traces from snapshot state. */
export function deriveLiveWorkerSummary(
  snapshot: BatesBoardSnapshot | null,
  workerOutputByAttemptId: Readonly<Record<string, ReadonlyArray<BatesWorkerOutputEntry>>>,
): LiveWorkerSummary {
  if (!snapshot) {
    return {
      activeRun: null,
      rows: [],
      activeCount: 0,
      failedCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCostUsd: 0,
    };
  }

  const activeRun =
    snapshot.active_runs.find((r) => r.status === "running" || r.status === "paused") ??
    snapshot.active_runs[0] ??
    null;

  const rows: Array<LiveWorkerRow> = [];
  for (const card of snapshot.cards) {
    const attempt = card.latest_attempt;
    if (!attempt) continue;
    rows.push({
      attemptId: attempt.id,
      runId: attempt.run_id,
      cardId: card.id,
      cardTitle: card.title,
      categorySlug: attempt.category_slug,
      agentId: attempt.agent_id,
      sessionId: attempt.session_id,
      modelTier: attempt.model_tier,
      modelId: attempt.model_id,
      status: attempt.status,
      inputTokens: attempt.input_tokens,
      outputTokens: attempt.output_tokens,
      costUsd: attempt.cost_usd,
      errorMessage: attempt.error_message,
      failureTrace: attempt.failure_trace ?? card.latest_verification?.failure_trace ?? null,
      outputChunks: workerOutputByAttemptId[attempt.id] ?? [],
      startedAt: attempt.started_at,
      endedAt: attempt.ended_at,
    });
  }

  rows.sort((a, b) => {
    const rankDiff = ATTEMPT_STATUS_ORDER[a.status] - ATTEMPT_STATUS_ORDER[b.status];
    if (rankDiff !== 0) return rankDiff;
    return b.startedAt.localeCompare(a.startedAt);
  });

  let activeCount = 0;
  let failedCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;

  for (const row of rows) {
    if (row.status === "running" || row.status === "verifying" || row.status === "queued") {
      activeCount += 1;
    }
    if (row.status === "failed" || row.status === "escalated") {
      failedCount += 1;
    }
    totalInputTokens += row.inputTokens;
    totalOutputTokens += row.outputTokens;
    totalCostUsd += row.costUsd;
  }

  return {
    activeRun,
    rows,
    activeCount,
    failedCount,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd,
  };
}

export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.floor(tokens));
}

export function formatCostUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return "$0.00";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function buildDecisionsBoardPropsFromSnapshot(snapshot: BatesBoardSnapshot | null): {
  readonly decisions: ReadonlyArray<BatesDecision>;
} {
  return {
    decisions: snapshot?.decisions ?? [],
  };
}

export function buildReleaseTrainPropsFromSnapshot(snapshot: BatesBoardSnapshot | null): {
  readonly releases: ReadonlyArray<BatesRelease>;
  readonly cards: ReadonlyArray<BatesCardView>;
  readonly receiptsByCardId: ReadonlyMap<string, ReadonlyArray<BatesReceipt>>;
} {
  const cards = snapshot?.cards ?? [];
  const receiptsByCardId = new Map<string, ReadonlyArray<BatesReceipt>>();
  for (const card of cards) {
    if (card.latest_receipt) {
      receiptsByCardId.set(card.id, [card.latest_receipt]);
    }
  }
  return {
    releases: snapshot?.releases ?? [],
    cards,
    receiptsByCardId,
  };
}
