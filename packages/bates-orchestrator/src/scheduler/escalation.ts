import type {
  BatesCategoryProfile,
  BatesCategorySlug,
  BatesModelTier,
  BatesRunAttempt,
} from "@t3tools/contracts";

import { getDefaultCategoryProfile } from "../categories/index.ts";

export interface EscalationAttemptRef {
  readonly attempt_number: number;
  readonly model_tier: BatesModelTier;
  readonly status: BatesRunAttempt["status"] | "uncertain";
  readonly failure_trace?: string | null | undefined;
  readonly error_message?: string | null | undefined;
}

export interface PlanNextAttemptInput {
  readonly category: BatesCategorySlug | BatesCategoryProfile;
  readonly priorAttempts: ReadonlyArray<EscalationAttemptRef>;
  readonly lastFailureTrace?: string | null | undefined;
  readonly budgetRemainingUsd?: number | null | undefined;
}

export type NextAttemptPlan =
  | {
      readonly action: "dispatch";
      readonly attemptNumber: number;
      readonly modelTier: BatesModelTier;
      readonly failureTrace: string | null;
      readonly escalated: boolean;
    }
  | {
      readonly action: "pause_waiting_for_human";
      readonly reason: string;
      readonly reasonCode:
        | "budget_exhausted"
        | "escalation_exhausted"
        | "active_attempt_exists"
        | "already_succeeded";
    };

function resolveProfile(category: BatesCategorySlug | BatesCategoryProfile): BatesCategoryProfile {
  return typeof category === "string" ? getDefaultCategoryProfile(category) : category;
}

function resolveDefaultTier(profile: BatesCategoryProfile): BatesModelTier {
  const preferred = profile.model_policy?.preferred_tier;
  if (preferred === "cheap") return "cheap";
  if (preferred === "pro" || preferred === "neon") return "pro";
  return profile.default_model_tier;
}

function resolveVerbatimFailureTrace(
  lastFailureTrace: string | null | undefined,
  priorAttempts: ReadonlyArray<EscalationAttemptRef>,
): string | null {
  if (lastFailureTrace !== undefined && lastFailureTrace !== null) {
    return lastFailureTrace;
  }
  const ordered = [...priorAttempts].toSorted((a, b) => b.attempt_number - a.attempt_number);
  for (const attempt of ordered) {
    if (attempt.failure_trace !== undefined && attempt.failure_trace !== null) {
      return attempt.failure_trace;
    }
    if (attempt.error_message !== undefined && attempt.error_message !== null) {
      return attempt.error_message;
    }
  }
  return null;
}

/**
 * 2-Strike Escalation Ladder: default tier (Attempt 1) -> `cheap` retry with verbatim trace (Attempt 2)
 * -> single `pro` escalation (Attempt 3) -> `pause_waiting_for_human` on further failure or budget exhaustion.
 */
export function planNextAttempt(input: PlanNextAttemptInput): NextAttemptPlan {
  const profile = resolveProfile(input.category);

  if (
    input.budgetRemainingUsd !== undefined &&
    input.budgetRemainingUsd !== null &&
    input.budgetRemainingUsd <= 0
  ) {
    return {
      action: "pause_waiting_for_human",
      reasonCode: "budget_exhausted",
      reason: `Budget exhausted for category '${profile.slug}' (remaining USD: ${input.budgetRemainingUsd})`,
    };
  }

  const inFlight = input.priorAttempts.find(
    (attempt) =>
      attempt.status === "queued" ||
      attempt.status === "running" ||
      attempt.status === "verifying" ||
      attempt.status === "uncertain",
  );
  if (inFlight) {
    return {
      action: "pause_waiting_for_human",
      reasonCode: "active_attempt_exists",
      reason: `Existing attempt #${inFlight.attempt_number} is in '${inFlight.status}' state`,
    };
  }

  const succeeded = input.priorAttempts.find((attempt) => attempt.status === "succeeded");
  if (succeeded) {
    return {
      action: "pause_waiting_for_human",
      reasonCode: "already_succeeded",
      reason: `Attempt #${succeeded.attempt_number} already succeeded`,
    };
  }

  const maxPriorNumber = input.priorAttempts.reduce(
    (max, attempt) => Math.max(max, attempt.attempt_number),
    0,
  );
  const nextAttemptNumber = maxPriorNumber + 1;
  const defaultTier = resolveDefaultTier(profile);
  const failureCount = input.priorAttempts.length;

  if (failureCount === 0) {
    return {
      action: "dispatch",
      attemptNumber: nextAttemptNumber,
      modelTier: defaultTier,
      failureTrace: null,
      escalated: false,
    };
  }

  const verbatimTrace = resolveVerbatimFailureTrace(input.lastFailureTrace, input.priorAttempts);

  if (defaultTier === "cheap") {
    if (failureCount === 1) {
      return {
        action: "dispatch",
        attemptNumber: nextAttemptNumber,
        modelTier: "cheap",
        failureTrace: verbatimTrace,
        escalated: false,
      };
    }

    const alreadyEscalatedToPro = input.priorAttempts.some(
      (attempt) => attempt.model_tier === "pro",
    );
    if (failureCount === 2 && !alreadyEscalatedToPro) {
      return {
        action: "dispatch",
        attemptNumber: nextAttemptNumber,
        modelTier: "pro",
        failureTrace: verbatimTrace,
        escalated: true,
      };
    }

    return {
      action: "pause_waiting_for_human",
      reasonCode: "escalation_exhausted",
      reason: `2-strike escalation exhausted after ${failureCount} failed attempts (including pro escalation)`,
    };
  }

  // Category already defaults to `pro`: allow one retry with verbatim failure trace, then pause.
  if (failureCount === 1) {
    return {
      action: "dispatch",
      attemptNumber: nextAttemptNumber,
      modelTier: "pro",
      failureTrace: verbatimTrace,
      escalated: false,
    };
  }

  return {
    action: "pause_waiting_for_human",
    reasonCode: "escalation_exhausted",
    reason: `Retries exhausted on '${profile.slug}' (${defaultTier}) after ${failureCount} failed attempts`,
  };
}
