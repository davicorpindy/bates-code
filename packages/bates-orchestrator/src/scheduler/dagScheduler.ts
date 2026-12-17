import type {
  BatesCard,
  BatesCategoryProfile,
  BatesCategorySlug,
  BatesColumn,
  BatesDecision,
  BatesDepartment,
  BatesDependency,
  BatesLease,
  BatesModelTier,
  BatesOrchestratorRun,
  BatesPriority,
  BatesRunAttempt,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  type CategoryCatalog,
  type CategoryPromptCardBrief,
  DEFAULT_CATEGORY_CATALOG,
} from "../categories/index.ts";
import {
  type WorkerCompletionResult,
  type WorkerHandle,
  type WorkerLeaseConfig,
  WorkerRuntime,
  type WorkerRuntimeError,
  type WorkerRunnerKind,
} from "../runtime/index.ts";
import { type EscalationAttemptRef, type NextAttemptPlan, planNextAttempt } from "./escalation.ts";
import {
  type ReconciledOrchestratorRun,
  type ReconciledRunAttempt,
  reconcileInFlightRuns,
  type ReconciliationReport,
} from "./reconciler.ts";
import { doWriteScopesOverlap } from "./writeScopeLock.ts";

export const DagSchedulerErrorReason = Schema.Literals([
  "invalid_request",
  "run_not_active",
  "budget_exhausted",
  "worker_dispatch_failed",
]);
export type DagSchedulerErrorReason = typeof DagSchedulerErrorReason.Type;

export class DagSchedulerError extends Schema.TaggedError<DagSchedulerError>()(
  "DagSchedulerError",
  {
    reason: DagSchedulerErrorReason,
    detail: Schema.String,
    runId: Schema.optional(Schema.String),
    cardId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type SchedulerCardInput = Pick<
  BatesCard,
  "id" | "title" | "description" | "column" | "priority" | "rank" | "department" | "created_at"
> & {
  readonly category_slug?: BatesCategorySlug | null | undefined;
  readonly write_scope?: ReadonlyArray<string> | undefined;
  readonly branch?: string | null | undefined;
  readonly worktree_path?: string | null | undefined;
  readonly display_id?: string | null | undefined;
  readonly waiting_for_human?: boolean | undefined;
};

export type SchedulerDepartmentInput = Pick<BatesDepartment, "id" | "wip_limit" | "budget_cap_usd">;

export type SchedulerDependencyEdge = Pick<BatesDependency, "card_id" | "depends_on_id">;

export interface DispatchCardInput {
  readonly runId: string;
  readonly card: SchedulerCardInput;
  readonly attemptNumber: number;
  readonly modelTier?: BatesModelTier | undefined;
  readonly categoryProfile?: BatesCategoryProfile | undefined;
  readonly decisions?: ReadonlyArray<BatesDecision> | undefined;
  readonly agentId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly runnerKind?: WorkerRunnerKind | undefined;
  readonly provider?: string | undefined;
  readonly modelId?: string | undefined;
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly lease?: WorkerLeaseConfig | undefined;
  readonly failureTrace?: string | null | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface DispatchCardResult {
  readonly attempt: BatesRunAttempt;
  readonly handle: WorkerHandle;
}

export interface ScheduleNextWaveInput {
  readonly run: BatesOrchestratorRun | ReconciledOrchestratorRun;
  readonly cards: ReadonlyArray<SchedulerCardInput>;
  readonly dependencies: ReadonlyArray<SchedulerDependencyEdge>;
  readonly attempts?: ReadonlyArray<BatesRunAttempt | ReconciledRunAttempt> | undefined;
  readonly activeLeases?: ReadonlyArray<BatesLease> | undefined;
  readonly departments?: ReadonlyArray<SchedulerDepartmentInput> | undefined;
  readonly categoryCatalog?: CategoryCatalog | undefined;
  readonly decisions?: ReadonlyArray<BatesDecision> | undefined;
  readonly cwdByCardId?: Readonly<Record<string, string>> | undefined;
  readonly defaultCwd: string;
  readonly runnerKind?: WorkerRunnerKind | undefined;
  readonly provider?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly eligibleColumns?: ReadonlyArray<BatesColumn> | undefined;
  readonly nowIso?: string | undefined;
  readonly reconcileOrphans?: boolean | undefined;
}

export type ScheduleSkipReason =
  | "run_not_active"
  | "run_uncertain"
  | "run_concurrency_limit"
  | "reconciled_or_active_lease"
  | "category_wip_limit"
  | "department_wip_limit"
  | "write_scope_overlap";

export interface ScheduledSkipEntry {
  readonly cardId: string;
  readonly reason: ScheduleSkipReason;
  readonly detail: string;
}

export interface PausedForHumanEntry {
  readonly cardId: string;
  readonly reasonCode:
    | "budget_exhausted"
    | "escalation_exhausted"
    | "active_attempt_exists"
    | "already_succeeded";
  readonly reason: string;
}

export interface ScheduleWaveResult {
  readonly dispatched: ReadonlyArray<DispatchCardResult>;
  readonly pausedForHuman: ReadonlyArray<PausedForHumanEntry>;
  readonly skipped: ReadonlyArray<ScheduledSkipEntry>;
  readonly reconciliation: ReconciliationReport;
}

export interface HandleAttemptResultInput {
  readonly run: BatesOrchestratorRun;
  readonly attempt: BatesRunAttempt;
  readonly result: Pick<
    WorkerCompletionResult,
    | "status"
    | "summary"
    | "outputText"
    | "errorMessage"
    | "costUsd"
    | "inputTokens"
    | "outputTokens"
  > & {
    readonly endedAt?: string | undefined;
    readonly failureTrace?: string | null | undefined;
  };
  readonly category?: BatesCategorySlug | BatesCategoryProfile | undefined;
  readonly priorAttempts?: ReadonlyArray<EscalationAttemptRef> | undefined;
  readonly budgetRemainingUsd?: number | null | undefined;
}

export type AttemptResultDisposition =
  | {
      readonly action: "completed";
      readonly attempt: BatesRunAttempt;
      readonly run: BatesOrchestratorRun;
    }
  | {
      readonly action: "retry";
      readonly attempt: BatesRunAttempt;
      readonly run: BatesOrchestratorRun;
      readonly nextPlan: Extract<NextAttemptPlan, { readonly action: "dispatch" }>;
    }
  | {
      readonly action: "pause_waiting_for_human";
      readonly attempt: BatesRunAttempt;
      readonly run: BatesOrchestratorRun;
      readonly reasonCode:
        | "budget_exhausted"
        | "escalation_exhausted"
        | "active_attempt_exists"
        | "already_succeeded";
      readonly reason: string;
    };

export interface DagSchedulerShape {
  readonly scheduleNextWave: (
    input: ScheduleNextWaveInput,
  ) => Effect.Effect<ScheduleWaveResult, DagSchedulerError | WorkerRuntimeError>;
  readonly dispatchCard: (
    input: DispatchCardInput,
  ) => Effect.Effect<DispatchCardResult, DagSchedulerError | WorkerRuntimeError>;
  readonly handleAttemptResult: (
    input: HandleAttemptResultInput,
  ) => Effect.Effect<AttemptResultDisposition, DagSchedulerError>;
}

export interface DagSchedulerOptions {
  readonly defaultCategorySlug?: BatesCategorySlug | undefined;
}

const PRIORITY_RANK: Readonly<Record<BatesPriority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

const ACTIVE_ATTEMPT_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "verifying"]);

function isoFromMillis(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function minNonNull(values: ReadonlyArray<number | null | undefined>): number | null {
  let min: number | null = null;
  for (const val of values) {
    if (val === null || val === undefined) continue;
    min = min === null ? val : Math.min(min, val);
  }
  return min;
}

function hasUnresolvedDependencies(
  cardId: string,
  cardsById: ReadonlyMap<string, SchedulerCardInput>,
  dependencies: ReadonlyArray<SchedulerDependencyEdge>,
): boolean {
  for (const edge of dependencies) {
    if (edge.card_id !== cardId) continue;
    const parent = cardsById.get(edge.depends_on_id);
    if (!parent || parent.column !== "done") {
      return true;
    }
  }
  return false;
}

function computeReadyCandidates(
  cards: ReadonlyArray<SchedulerCardInput>,
  dependencies: ReadonlyArray<SchedulerDependencyEdge>,
  eligibleColumns: ReadonlySet<BatesColumn>,
): Array<SchedulerCardInput> {
  const cardsById = new Map<string, SchedulerCardInput>();
  for (const card of cards) {
    cardsById.set(card.id, card);
  }

  const ready = cards.filter(
    (card) =>
      eligibleColumns.has(card.column) &&
      card.waiting_for_human !== true &&
      !hasUnresolvedDependencies(card.id, cardsById, dependencies),
  );

  ready.sort((a, b) => {
    const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (pDiff !== 0) return pDiff;
    if (a.rank < b.rank) return -1;
    if (a.rank > b.rank) return 1;
    return a.created_at.localeCompare(b.created_at);
  });

  return ready;
}

function extractVerbatimFailureTrace(result: HandleAttemptResultInput["result"]): string | null {
  if (result.failureTrace !== undefined && result.failureTrace !== null) {
    return result.failureTrace;
  }
  if (result.outputText.length > 0) {
    return result.outputText;
  }
  if (result.errorMessage !== null && result.errorMessage.length > 0) {
    return result.errorMessage;
  }
  if (result.summary.length > 0) {
    return result.summary;
  }
  return null;
}

const makeDagScheduler = Effect.fn("makeDagScheduler")(function* (
  options: DagSchedulerOptions = {},
) {
  const workerRuntime = yield* WorkerRuntime;
  const random = yield* SecureRandom.SecureRandom;
  const fallbackCategorySlug: BatesCategorySlug = options.defaultCategorySlug ?? "coder";

  const dispatchCard: DagSchedulerShape["dispatchCard"] = Effect.fn("DagScheduler.dispatchCard")(
    function* (input: DispatchCardInput) {
      if (input.runId.trim().length === 0) {
        return yield* new DagSchedulerError({
          reason: "invalid_request",
          detail: "runId must be non-empty",
          cardId: input.card.id,
        });
      }
      if (!Number.isInteger(input.attemptNumber) || input.attemptNumber < 1) {
        return yield* new DagSchedulerError({
          reason: "invalid_request",
          detail: "attemptNumber must be a positive integer",
          runId: input.runId,
          cardId: input.card.id,
        });
      }

      const categorySlug: BatesCategorySlug =
        input.categoryProfile?.slug ?? input.card.category_slug ?? fallbackCategorySlug;
      const profile = input.categoryProfile ?? DEFAULT_CATEGORY_CATALOG[categorySlug];
      const agentId = input.agentId?.trim() || `${categorySlug}-${input.card.id}`;

      const uuid = yield* random.uuidV4();
      const attemptId = `att_${input.card.id}_${input.attemptNumber}_${uuid.replaceAll("-", "").slice(0, 8)}`;

      const descriptionWithTrace =
        input.failureTrace !== undefined &&
        input.failureTrace !== null &&
        input.failureTrace.length > 0
          ? `${input.card.description}\n\n## Prior Attempt Failure Trace (Verbatim)\n\`\`\`\n${input.failureTrace}\n\`\`\``
          : input.card.description;

      const cardBrief: CategoryPromptCardBrief = {
        id: input.card.id,
        title: input.card.title,
        description: descriptionWithTrace,
        ...(input.card.display_id !== undefined ? { display_id: input.card.display_id } : {}),
        ...(input.card.write_scope !== undefined ? { write_scope: input.card.write_scope } : {}),
        ...(input.card.branch !== undefined ? { branch: input.card.branch } : {}),
        ...(input.card.worktree_path !== undefined
          ? { worktree_path: input.card.worktree_path }
          : {}),
      };

      const handle = yield* workerRuntime.spawnWorker({
        runId: input.runId,
        attemptId,
        attemptNumber: input.attemptNumber,
        card: cardBrief,
        categorySlug,
        categoryProfile: profile,
        decisions: input.decisions,
        agentId,
        sessionId: input.sessionId,
        runnerKind: input.runnerKind,
        provider: input.provider,
        modelTier: input.modelTier,
        modelId: input.modelId,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        env: input.env,
        lease: input.lease,
        metadata:
          input.failureTrace !== undefined && input.failureTrace !== null
            ? { ...input.metadata, failureTrace: input.failureTrace }
            : input.metadata,
      });

      const nowIso = isoFromMillis(yield* Clock.currentTimeMillis);
      const attempt: BatesRunAttempt = {
        id: attemptId,
        run_id: input.runId,
        card_id: input.card.id,
        attempt_number: input.attemptNumber,
        category_slug: categorySlug,
        agent_id: agentId,
        session_id: handle.sessionId,
        lease_token: input.lease?.leaseToken ?? null,
        provider_kind: handle.provider,
        model_tier: handle.tier,
        model_id: handle.modelId,
        isolation_mode: profile.isolation_mode,
        worktree_path: input.card.worktree_path ?? null,
        branch: input.card.branch ?? null,
        status: "running",
        error_message: null,
        failure_trace: input.failureTrace ?? null,
        cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        started_at: nowIso,
        ended_at: null,
        created_at: nowIso,
      };

      return { attempt, handle } satisfies DispatchCardResult;
    },
  );

  const scheduleNextWave: DagSchedulerShape["scheduleNextWave"] = Effect.fn(
    "DagScheduler.scheduleNextWave",
  )(function* (input: ScheduleNextWaveInput) {
    const nowIso = input.nowIso ?? isoFromMillis(yield* Clock.currentTimeMillis);
    const liveWorkers = yield* workerRuntime.listActiveWorkers();
    const liveSessionIds = new Set(liveWorkers.map((w) => w.sessionId));

    const allAttempts = input.attempts ?? [];
    const allLeases = input.activeLeases ?? [];
    const reconciliation =
      input.reconcileOrphans === false
        ? reconcileInFlightRuns([input.run], allAttempts, allLeases, {
            nowIso,
            liveSessionIds: new Set([...liveSessionIds, ...allAttempts.map((a) => a.session_id)]),
          })
        : reconcileInFlightRuns([input.run], allAttempts, allLeases, {
            nowIso,
            liveSessionIds,
          });

    const reconciledRun = reconciliation.runs[0] ?? input.run;
    const categoryCatalog = input.categoryCatalog ?? DEFAULT_CATEGORY_CATALOG;
    const eligibleColumns = new Set<BatesColumn>(input.eligibleColumns ?? ["ready"]);
    const readyCandidates = computeReadyCandidates(
      input.cards,
      input.dependencies,
      eligibleColumns,
    );

    if (reconciledRun.status === "uncertain") {
      return {
        dispatched: [],
        pausedForHuman: [],
        skipped: readyCandidates.map((c) => ({
          cardId: c.id,
          reason: "run_uncertain" as const,
          detail: `Run '${reconciledRun.id}' marked uncertain after restart reconciliation`,
        })),
        reconciliation,
      } satisfies ScheduleWaveResult;
    }

    if (reconciledRun.status !== "running" && reconciledRun.status !== "planned") {
      return {
        dispatched: [],
        pausedForHuman: [],
        skipped: readyCandidates.map((c) => ({
          cardId: c.id,
          reason: "run_not_active" as const,
          detail: `Run '${reconciledRun.id}' is in status '${reconciledRun.status}'`,
        })),
        reconciliation,
      } satisfies ScheduleWaveResult;
    }

    const cardsById = new Map<string, SchedulerCardInput>();
    for (const card of input.cards) {
      cardsById.set(card.id, card);
    }

    const departmentsById = new Map<string, SchedulerDepartmentInput>();
    for (const dept of input.departments ?? []) {
      departmentsById.set(dept.id, dept);
    }

    // Track current active WIP across in_progress cards and live attempts in this run.
    const activeCardIds = new Set<string>();
    const activeScopeHolders: Array<{
      readonly id: string;
      readonly write_scope?: ReadonlyArray<string> | undefined;
    }> = [];
    const activeCountByCategory = new Map<BatesCategorySlug, number>();
    const activeCountByDepartment = new Map<string, number>();

    for (const card of input.cards) {
      if (card.column === "in_progress") {
        activeCardIds.add(card.id);
        activeScopeHolders.push(card);
        const cat = card.category_slug ?? fallbackCategorySlug;
        activeCountByCategory.set(cat, (activeCountByCategory.get(cat) ?? 0) + 1);
        if (card.department) {
          activeCountByDepartment.set(
            card.department,
            (activeCountByDepartment.get(card.department) ?? 0) + 1,
          );
        }
      }
    }

    let activeRunWorkers = 0;
    const spentByCategory = new Map<BatesCategorySlug, number>();
    const spentByDepartment = new Map<string, number>();
    const attemptsByCardId = new Map<string, Array<ReconciledRunAttempt>>();

    for (const attempt of reconciliation.attempts) {
      if (attempt.run_id !== reconciledRun.id) continue;

      let list = attemptsByCardId.get(attempt.card_id);
      if (!list) {
        list = [];
        attemptsByCardId.set(attempt.card_id, list);
      }
      list.push(attempt);

      spentByCategory.set(
        attempt.category_slug,
        (spentByCategory.get(attempt.category_slug) ?? 0) + attempt.cost_usd,
      );
      const attemptCard = cardsById.get(attempt.card_id);
      if (attemptCard?.department) {
        spentByDepartment.set(
          attemptCard.department,
          (spentByDepartment.get(attemptCard.department) ?? 0) + attempt.cost_usd,
        );
      }

      if (ACTIVE_ATTEMPT_STATUSES.has(attempt.status)) {
        activeRunWorkers += 1;
        if (!activeCardIds.has(attempt.card_id)) {
          activeCardIds.add(attempt.card_id);
          if (attemptCard) {
            activeScopeHolders.push(attemptCard);
          }
          activeCountByCategory.set(
            attempt.category_slug,
            (activeCountByCategory.get(attempt.category_slug) ?? 0) + 1,
          );
          if (attemptCard?.department) {
            activeCountByDepartment.set(
              attemptCard.department,
              (activeCountByDepartment.get(attemptCard.department) ?? 0) + 1,
            );
          }
        }
      }
    }

    const dispatched: Array<DispatchCardResult> = [];
    const pausedForHuman: Array<PausedForHumanEntry> = [];
    const skipped: Array<ScheduledSkipEntry> = [];

    const runBudgetRemaining =
      reconciledRun.budget_cap_usd !== null
        ? Math.max(0, reconciledRun.budget_cap_usd - reconciledRun.spent_usd)
        : null;

    for (const card of readyCandidates) {
      if (reconciliation.blockedCardIds.has(card.id) || activeCardIds.has(card.id)) {
        skipped.push({
          cardId: card.id,
          reason: "reconciled_or_active_lease",
          detail: `Card '${card.id}' has an active lease, in-flight attempt, or uncertain reconciliation state`,
        });
        continue;
      }

      if (activeRunWorkers >= reconciledRun.max_concurrency) {
        skipped.push({
          cardId: card.id,
          reason: "run_concurrency_limit",
          detail: `Run max_concurrency (${reconciledRun.max_concurrency}) reached`,
        });
        continue;
      }

      const categorySlug = card.category_slug ?? fallbackCategorySlug;
      const profile = categoryCatalog[categorySlug];
      const activeCatCount = activeCountByCategory.get(categorySlug) ?? 0;
      if (profile.wip_limit > 0 && activeCatCount >= profile.wip_limit) {
        skipped.push({
          cardId: card.id,
          reason: "category_wip_limit",
          detail: `Category '${categorySlug}' WIP limit (${profile.wip_limit}) reached`,
        });
        continue;
      }

      const dept = card.department ? departmentsById.get(card.department) : undefined;
      const activeDeptCount = card.department
        ? (activeCountByDepartment.get(card.department) ?? 0)
        : 0;
      if (dept && dept.wip_limit > 0 && activeDeptCount >= dept.wip_limit) {
        skipped.push({
          cardId: card.id,
          reason: "department_wip_limit",
          detail: `Department '${dept.id}' WIP limit (${dept.wip_limit}) reached`,
        });
        continue;
      }

      const writeScope = card.write_scope ?? [];
      if (
        writeScope.length > 0 &&
        activeScopeHolders.some((holder) => doWriteScopesOverlap(writeScope, holder.write_scope))
      ) {
        skipped.push({
          cardId: card.id,
          reason: "write_scope_overlap",
          detail: `Card '${card.id}' write_scope overlaps an active or already-scheduled card`,
        });
        continue;
      }

      const catSpent = spentByCategory.get(categorySlug) ?? 0;
      const catBudgetRemaining =
        profile.budget_cap_usd !== null ? Math.max(0, profile.budget_cap_usd - catSpent) : null;
      const deptSpent = card.department ? (spentByDepartment.get(card.department) ?? 0) : 0;
      const deptBudgetRemaining =
        dept?.budget_cap_usd !== null && dept?.budget_cap_usd !== undefined
          ? Math.max(0, dept.budget_cap_usd - deptSpent)
          : null;

      const effectiveBudgetRemaining = minNonNull([
        runBudgetRemaining,
        catBudgetRemaining,
        deptBudgetRemaining,
      ]);

      const priorCardAttempts = attemptsByCardId.get(card.id) ?? [];
      const plan = planNextAttempt({
        category: profile,
        priorAttempts: priorCardAttempts,
        budgetRemainingUsd: effectiveBudgetRemaining,
      });

      if (plan.action === "pause_waiting_for_human") {
        pausedForHuman.push({
          cardId: card.id,
          reasonCode: plan.reasonCode,
          reason: plan.reason,
        });
        continue;
      }

      const cwd = input.cwdByCardId?.[card.id] ?? card.worktree_path ?? input.defaultCwd;
      const result = yield* dispatchCard({
        runId: reconciledRun.id,
        card,
        attemptNumber: plan.attemptNumber,
        modelTier: plan.modelTier,
        categoryProfile: profile,
        decisions: input.decisions,
        runnerKind: input.runnerKind,
        provider: input.provider,
        cwd,
        timeoutMs: input.timeoutMs,
        failureTrace: plan.failureTrace,
      });

      dispatched.push(result);
      activeRunWorkers += 1;
      activeCardIds.add(card.id);
      if (writeScope.length > 0) {
        activeScopeHolders.push(card);
      }
      activeCountByCategory.set(categorySlug, activeCatCount + 1);
      if (card.department) {
        activeCountByDepartment.set(card.department, activeDeptCount + 1);
      }
    }

    return {
      dispatched,
      pausedForHuman,
      skipped,
      reconciliation,
    } satisfies ScheduleWaveResult;
  });

  const handleAttemptResult: DagSchedulerShape["handleAttemptResult"] = Effect.fn(
    "DagScheduler.handleAttemptResult",
  )(function* (input: HandleAttemptResultInput) {
    const endedAt = input.result.endedAt ?? isoFromMillis(yield* Clock.currentTimeMillis);
    const updatedRun: BatesOrchestratorRun = {
      ...input.run,
      spent_usd: input.run.spent_usd + input.result.costUsd,
      updated_at: endedAt,
    };

    if (input.result.status === "succeeded") {
      const updatedAttempt: BatesRunAttempt = {
        ...input.attempt,
        status: "succeeded",
        error_message: null,
        cost_usd: input.result.costUsd,
        input_tokens: input.result.inputTokens,
        output_tokens: input.result.outputTokens,
        ended_at: endedAt,
      };
      return {
        action: "completed",
        attempt: updatedAttempt,
        run: updatedRun,
      } satisfies AttemptResultDisposition;
    }

    const verbatimTrace = extractVerbatimFailureTrace(input.result);
    const failedAttempt: BatesRunAttempt = {
      ...input.attempt,
      status: "failed",
      error_message: input.result.errorMessage ?? input.result.summary,
      failure_trace: verbatimTrace,
      cost_usd: input.result.costUsd,
      input_tokens: input.result.inputTokens,
      output_tokens: input.result.outputTokens,
      ended_at: endedAt,
    };

    const existingOthers = (input.priorAttempts ?? []).filter(
      (a) => a.attempt_number !== failedAttempt.attempt_number,
    );
    const allCardAttempts: ReadonlyArray<EscalationAttemptRef> = [...existingOthers, failedAttempt];

    const computedRunBudget =
      updatedRun.budget_cap_usd !== null
        ? Math.max(0, updatedRun.budget_cap_usd - updatedRun.spent_usd)
        : null;
    const budgetRemainingUsd =
      input.budgetRemainingUsd !== undefined ? input.budgetRemainingUsd : computedRunBudget;

    const nextPlan = planNextAttempt({
      category: input.category ?? input.attempt.category_slug,
      priorAttempts: allCardAttempts,
      lastFailureTrace: verbatimTrace,
      budgetRemainingUsd,
    });

    if (nextPlan.action === "pause_waiting_for_human") {
      return {
        action: "pause_waiting_for_human",
        attempt: failedAttempt,
        run: updatedRun,
        reasonCode: nextPlan.reasonCode,
        reason: nextPlan.reason,
      } satisfies AttemptResultDisposition;
    }

    const recordedAttempt: BatesRunAttempt = nextPlan.escalated
      ? { ...failedAttempt, status: "escalated" }
      : failedAttempt;

    return {
      action: "retry",
      attempt: recordedAttempt,
      run: updatedRun,
      nextPlan,
    } satisfies AttemptResultDisposition;
  });

  return {
    scheduleNextWave,
    dispatchCard,
    handleAttemptResult,
  } satisfies DagSchedulerShape;
});

export class DagScheduler extends Context.Service<DagScheduler, DagSchedulerShape>()(
  "@t3tools/bates-orchestrator/scheduler/dagScheduler",
) {
  static readonly make = (
    options?: DagSchedulerOptions,
  ): Layer.Layer<DagScheduler, never, WorkerRuntime> =>
    Layer.effect(DagScheduler, makeDagScheduler(options)).pipe(
      Layer.provide(SecureRandom.layerWebCrypto),
    );

  static readonly layer: Layer.Layer<DagScheduler, never, WorkerRuntime> = DagScheduler.make();
}
