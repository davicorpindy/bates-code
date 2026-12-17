import type {
  BatesLease,
  BatesOrchestratorRun,
  BatesOrchestratorRunStatus,
  BatesRunAttempt,
  BatesRunAttemptStatus,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type ReconciledOrchestratorRunStatus = BatesOrchestratorRunStatus | "uncertain";
export type ReconciledRunAttemptStatus = BatesRunAttemptStatus | "uncertain";

export interface ReconciledOrchestratorRun extends Omit<BatesOrchestratorRun, "status"> {
  readonly status: ReconciledOrchestratorRunStatus;
}

export interface ReconciledRunAttempt extends Omit<BatesRunAttempt, "status"> {
  readonly status: ReconciledRunAttemptStatus;
}

export interface ReconcileInFlightOptions {
  readonly nowIso?: string | undefined;
  readonly liveSessionIds?: ReadonlySet<string> | undefined;
}

export interface ReleasedLeaseRecord {
  readonly leaseId: string;
  readonly cardId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly leaseToken: number;
  readonly reason: "expired";
}

export interface ReconciliationReport {
  readonly runs: ReadonlyArray<ReconciledOrchestratorRun>;
  readonly attempts: ReadonlyArray<ReconciledRunAttempt>;
  readonly leases: ReadonlyArray<BatesLease>;
  readonly uncertainRunIds: ReadonlyArray<string>;
  readonly uncertainAttemptIds: ReadonlyArray<string>;
  readonly uncertainCardIds: ReadonlyArray<string>;
  readonly releasedLeases: ReadonlyArray<ReleasedLeaseRecord>;
  readonly blockedCardIds: ReadonlySet<string>;
}

const IN_FLIGHT_ATTEMPT_STATUSES: ReadonlySet<ReconciledRunAttemptStatus> = new Set([
  "queued",
  "running",
  "verifying",
]);

function isLeaseExpired(lease: BatesLease, nowMs: number): boolean {
  if (lease.status !== "active") return false;
  const expiresMs = Date.parse(lease.lease_expires_at);
  return Number.isNaN(expiresMs) || expiresMs <= nowMs;
}

/**
 * Reconcile persisted runs, attempts, and active leases after a crash or server restart.
 * Releases expired leases, marks orphaned in-flight attempts/runs `'uncertain'`, and blocks duplicate dispatch.
 */
export function reconcileInFlightRuns(
  runs: ReadonlyArray<BatesOrchestratorRun | ReconciledOrchestratorRun>,
  attempts: ReadonlyArray<BatesRunAttempt | ReconciledRunAttempt>,
  activeLeases: ReadonlyArray<BatesLease>,
  options: ReconcileInFlightOptions = {},
): ReconciliationReport {
  const nowMs =
    options.nowIso !== undefined
      ? Date.parse(options.nowIso)
      : DateTime.toEpochMillis(DateTime.nowUnsafe());
  const liveSessionIds = options.liveSessionIds ?? new Set<string>();

  const releasedLeases: Array<ReleasedLeaseRecord> = [];
  const blockedCardIds = new Set<string>();

  const reconciledLeases: Array<BatesLease> = activeLeases.map((lease) => {
    if (lease.status !== "active") {
      return lease;
    }
    if (isLeaseExpired(lease, nowMs)) {
      releasedLeases.push({
        leaseId: lease.id,
        cardId: lease.card_id,
        agentId: lease.agent_id,
        sessionId: lease.session_id,
        leaseToken: lease.lease_token,
        reason: "expired",
      });
      return {
        ...lease,
        status: "released",
      };
    }

    blockedCardIds.add(lease.card_id);
    return lease;
  });

  const uncertainAttemptIds: Array<string> = [];
  const uncertainCardSet = new Set<string>();
  const runsWithUncertainAttempts = new Set<string>();

  const reconciledAttempts: Array<ReconciledRunAttempt> = attempts.map((attempt) => {
    if (attempt.status === "uncertain") {
      uncertainAttemptIds.push(attempt.id);
      uncertainCardSet.add(attempt.card_id);
      blockedCardIds.add(attempt.card_id);
      runsWithUncertainAttempts.add(attempt.run_id);
      return attempt;
    }

    if (IN_FLIGHT_ATTEMPT_STATUSES.has(attempt.status) && !liveSessionIds.has(attempt.session_id)) {
      uncertainAttemptIds.push(attempt.id);
      uncertainCardSet.add(attempt.card_id);
      blockedCardIds.add(attempt.card_id);
      runsWithUncertainAttempts.add(attempt.run_id);
      return {
        ...attempt,
        status: "uncertain",
        error_message:
          attempt.error_message ??
          "Orphaned in-flight attempt detected on restart; awaiting reconciliation",
      };
    }

    if (IN_FLIGHT_ATTEMPT_STATUSES.has(attempt.status)) {
      blockedCardIds.add(attempt.card_id);
    }

    return attempt;
  });

  const uncertainRunIds: Array<string> = [];
  const reconciledRuns: Array<ReconciledOrchestratorRun> = runs.map((run) => {
    if (run.status === "uncertain") {
      uncertainRunIds.push(run.id);
      return run;
    }

    if (run.status === "running" && runsWithUncertainAttempts.has(run.id)) {
      uncertainRunIds.push(run.id);
      return {
        ...run,
        status: "uncertain",
      };
    }

    return run;
  });

  return {
    runs: reconciledRuns,
    attempts: reconciledAttempts,
    leases: reconciledLeases,
    uncertainRunIds,
    uncertainAttemptIds,
    uncertainCardIds: [...uncertainCardSet],
    releasedLeases,
    blockedCardIds,
  };
}
