import type {
  BatesActorContext,
  BatesCard,
  BatesDecision,
  BatesDecisionScope,
  BatesDecisionStatus,
  BatesEvent,
  BatesPendingDecisionSummary,
} from "@t3tools/contracts/bates";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  detectDecisionConflicts,
  normalizeScopeTarget,
  type ConflictDetectionResult,
} from "./conflictDetector.ts";
import {
  type BatesPolicyError,
  notFoundError,
  policyDeniedError,
  validationError,
} from "./errors.ts";

export interface ProposeDecisionInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly rationale: string;
  readonly scope: BatesDecisionScope;
  readonly scope_target?: string | null | undefined;
  readonly rule_kind: string;
  readonly rule_key: string;
  readonly rule_value: string;
  readonly review_after?: string | null | undefined;
  readonly source_hash?: string | null | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface ProposeDecisionResult {
  readonly decision: BatesDecision;
  readonly conflicts_with: BatesDecision | null;
  readonly conflict_card_id: string | null;
  readonly event_seq: number;
}

export interface UpdateDecisionInput {
  readonly id: string;
  readonly expected_version: number;
  readonly title?: string | undefined;
  readonly rationale?: string | undefined;
  readonly status?: BatesDecisionStatus | undefined;
  readonly conflicts_with_id?: string | null | undefined;
  readonly review_after?: string | null | undefined;
  readonly source_hash?: string | null | undefined;
  readonly approved_by?: string | null | undefined;
  readonly approved_at?: string | null | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface DecisionTransitionResult {
  readonly decision: BatesDecision;
  readonly event: BatesEvent;
}

export interface CreateConflictCardInput {
  readonly title: string;
  readonly description: string;
  readonly column: "blocked";
  readonly priority: "P0";
  readonly department: string | null;
  readonly repo: string | null;
  readonly tags: ReadonlyArray<string>;
  readonly metadata_json: string;
}

export interface ListDecisionsFilter {
  readonly status?: BatesDecisionStatus | undefined;
  readonly scope?: BatesDecisionScope | undefined;
  readonly scope_target?: string | undefined;
  readonly rule_key?: string | undefined;
}

export interface DecisionStore {
  readonly listDecisions: (
    filter?: ListDecisionsFilter,
  ) => Effect.Effect<ReadonlyArray<BatesDecision>, BatesPolicyError>;
  readonly getDecision: (id: string) => Effect.Effect<BatesDecision | undefined, BatesPolicyError>;
  readonly proposeDecision: (
    input: ProposeDecisionInput,
    actor: BatesActorContext,
  ) => Effect.Effect<ProposeDecisionResult, BatesPolicyError>;
  readonly updateDecision: (
    input: UpdateDecisionInput,
    actor: BatesActorContext,
  ) => Effect.Effect<DecisionTransitionResult, BatesPolicyError>;
  readonly createConflictCard: (
    input: CreateConflictCardInput,
    actor: BatesActorContext,
  ) => Effect.Effect<{ readonly card: BatesCard }, BatesPolicyError>;
}

export interface ProposeWithConflictCheckOutput extends ProposeDecisionResult {
  readonly conflict_report: ConflictDetectionResult;
}

export interface PendingDecisionMatchOptions {
  readonly department?: string | null | undefined;
}

function parseEpochMillis(value: DateTime.DateTime.Input, label: string): number {
  const parsed = DateTime.make(value);
  if (Option.isNone(parsed)) {
    throw validationError(`Invalid ${label} timestamp`, { value: String(value) });
  }
  return DateTime.toEpochMillis(parsed.value);
}

/** Return active decisions whose `review_after` timestamp elapsed at or before `now`. */
export function findStaleDecisions(
  decisions: ReadonlyArray<BatesDecision>,
  now: DateTime.DateTime.Input = DateTime.nowUnsafe(),
): BatesDecision[] {
  const nowMs = parseEpochMillis(now, "reference");
  return decisions.filter((decision) => {
    if (decision.status !== "active" || decision.review_after === null) {
      return false;
    }
    const parsed = DateTime.make(decision.review_after);
    if (Option.isNone(parsed)) {
      return false;
    }
    return DateTime.toEpochMillis(parsed.value) <= nowMs;
  });
}

/** Effect variant of {@link findStaleDecisions} reading `DateTime.now` from Effect Clock. */
export const findStaleDecisionsEffect = Effect.fn("BatesPolicy.findStaleDecisions")(function* (
  decisions: ReadonlyArray<BatesDecision>,
): Effect.fn.Return<BatesDecision[]> {
  const now = yield* DateTime.now;
  return findStaleDecisions(decisions, now);
});

/**
 * Return unresolved ('proposed' or 'conflict') decisions whose scope blocks claiming
 * the target card (matching global, card.repo, or card.department).
 */
export function findBlockingPendingDecisions<T extends BatesPendingDecisionSummary>(
  decisions: ReadonlyArray<T>,
  card: Pick<BatesCard, "repo" | "department">,
  options?: PendingDecisionMatchOptions,
): T[] {
  const effectiveDepartmentId =
    options?.department !== undefined ? options.department : card.department;
  const cardRepo =
    card.repo !== null && card.repo.trim() !== "" ? card.repo.trim().toLowerCase() : null;
  const cardDept =
    effectiveDepartmentId !== null && effectiveDepartmentId.trim() !== ""
      ? effectiveDepartmentId.trim().toLowerCase()
      : null;

  return decisions.filter((decision) => {
    if (decision.status !== "proposed" && decision.status !== "conflict") {
      return false;
    }

    const target = normalizeScopeTarget(decision.scope, decision.scope_target);

    switch (decision.scope) {
      case "global":
        return true;
      case "repo":
        return target === "" || (cardRepo !== null && cardRepo === target);
      case "department":
        return target === "" || (cardDept !== null && cardDept === target);
      case "model":
        return false;
    }
  });
}

export interface DecisionLifecycleShape {
  readonly proposeWithConflictCheck: (
    input: ProposeDecisionInput,
    actor: BatesActorContext,
  ) => Effect.Effect<ProposeWithConflictCheckOutput, BatesPolicyError>;
  readonly approveDecision: (
    decisionId: string,
    expectedVersion: number,
    actor: BatesActorContext,
  ) => Effect.Effect<DecisionTransitionResult, BatesPolicyError>;
  readonly retireDecision: (
    decisionId: string,
    expectedVersion: number,
    actor: BatesActorContext,
  ) => Effect.Effect<DecisionTransitionResult, BatesPolicyError>;
  readonly findStaleDecisions: (
    decisions: ReadonlyArray<BatesDecision>,
  ) => Effect.Effect<BatesDecision[]>;
}

const encodeConflictMetadata = Schema.encodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      decision_id: Schema.String,
      conflicts_with_id: Schema.String,
    }),
  ) as never,
) as (value: { readonly decision_id: string; readonly conflicts_with_id: string }) => string;

/** Effect service tag for Decision governance lifecycle operations. */
export class DecisionLifecycle extends Context.Service<DecisionLifecycle, DecisionLifecycleShape>()(
  "@t3tools/bates-policy/decisions/DecisionLifecycle",
) {}

/** Build a {@link DecisionLifecycleShape} backed by `store`. */
export function makeDecisionLifecycle(store: DecisionStore): DecisionLifecycleShape {
  const proposeWithConflictCheck = Effect.fn("DecisionLifecycle.proposeWithConflictCheck")(
    function* (
      input: ProposeDecisionInput,
      actor: BatesActorContext,
    ): Effect.fn.Return<ProposeWithConflictCheckOutput, BatesPolicyError> {
      const activeDecisions = yield* store.listDecisions({ status: "active" });
      const conflictReport = detectDecisionConflicts(input, activeDecisions);
      const proposed = yield* store.proposeDecision(input, actor);

      if (
        conflictReport.hasConflict &&
        conflictReport.conflictsWith &&
        (proposed.decision.status !== "conflict" || proposed.decision.conflicts_with_id === null)
      ) {
        const updated = yield* store.updateDecision(
          {
            id: proposed.decision.id,
            expected_version: proposed.decision.version,
            status: "conflict",
            conflicts_with_id: conflictReport.conflictsWith.id,
          },
          actor,
        );

        let conflictCardId = proposed.conflict_card_id;
        if (conflictCardId === null) {
          const conflictCard = yield* store.createConflictCard(
            {
              title: `Policy conflict: ${input.rule_key}`,
              description:
                conflictReport.reason ??
                `Proposed decision '${input.title}' contradicts active decision '${conflictReport.conflictsWith.title}'.`,
              column: "blocked",
              priority: "P0",
              department: input.scope === "department" ? (input.scope_target ?? null) : null,
              repo: input.scope === "repo" ? (input.scope_target ?? null) : null,
              tags: ["policy-conflict"],
              metadata_json: encodeConflictMetadata({
                decision_id: updated.decision.id,
                conflicts_with_id: conflictReport.conflictsWith.id,
              }),
            },
            actor,
          );
          conflictCardId = conflictCard.card.id;
        }

        return {
          decision: updated.decision,
          conflicts_with: conflictReport.conflictsWith,
          conflict_card_id: conflictCardId,
          event_seq: updated.event.seq,
          conflict_report: conflictReport,
        };
      }

      return {
        ...proposed,
        conflict_report: conflictReport,
      };
    },
  );

  const approveDecision = Effect.fn("DecisionLifecycle.approveDecision")(function* (
    decisionId: string,
    expectedVersion: number,
    actor: BatesActorContext,
  ): Effect.fn.Return<DecisionTransitionResult, BatesPolicyError> {
    if (actor.actor_type !== "user") {
      return yield* policyDeniedError(
        `Manual user approval required: actor_type '${actor.actor_type}' cannot approve decisions`,
        {
          decision_id: decisionId,
          actor_type: actor.actor_type,
          actor_id: actor.actor_id,
        },
      );
    }

    const existing = yield* store.getDecision(decisionId);
    if (!existing) {
      return yield* notFoundError(`Decision not found: ${decisionId}`, {
        decision_id: decisionId,
      });
    }

    if (existing.status === "conflict" || existing.conflicts_with_id !== null) {
      return yield* policyDeniedError(
        `Decision '${decisionId}' has an unresolved conflict and cannot be approved`,
        {
          decision_id: decisionId,
          status: existing.status,
          conflicts_with_id: existing.conflicts_with_id,
        },
      );
    }

    if (existing.status !== "proposed") {
      return yield* policyDeniedError(
        `Decision '${decisionId}' in status '${existing.status}' cannot be approved`,
        {
          decision_id: decisionId,
          status: existing.status,
        },
      );
    }

    const activeDecisions = yield* store.listDecisions({ status: "active" });
    const conflictReport = detectDecisionConflicts(existing, activeDecisions);
    if (conflictReport.hasConflict && conflictReport.conflictsWith) {
      return yield* policyDeniedError(
        conflictReport.reason ??
          `Decision '${decisionId}' contradicts active decision '${conflictReport.conflictsWith.id}'`,
        {
          decision_id: decisionId,
          conflicts_with_id: conflictReport.conflictsWith.id,
        },
      );
    }

    const approvedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* store.updateDecision(
      {
        id: decisionId,
        expected_version: expectedVersion,
        status: "active",
        approved_by: actor.actor_id,
        approved_at: approvedAt,
        conflicts_with_id: null,
      },
      actor,
    );
  });

  const retireDecision = Effect.fn("DecisionLifecycle.retireDecision")(function* (
    decisionId: string,
    expectedVersion: number,
    actor: BatesActorContext,
  ): Effect.fn.Return<DecisionTransitionResult, BatesPolicyError> {
    const existing = yield* store.getDecision(decisionId);
    if (!existing) {
      return yield* notFoundError(`Decision not found: ${decisionId}`, {
        decision_id: decisionId,
      });
    }

    if (existing.status !== "active") {
      return yield* policyDeniedError(
        `Only active decisions can be retired (current status: '${existing.status}')`,
        {
          decision_id: decisionId,
          status: existing.status,
        },
      );
    }

    return yield* store.updateDecision(
      {
        id: decisionId,
        expected_version: expectedVersion,
        status: "retired",
      },
      actor,
    );
  });

  return {
    proposeWithConflictCheck,
    approveDecision,
    retireDecision,
    findStaleDecisions: findStaleDecisionsEffect,
  };
}
