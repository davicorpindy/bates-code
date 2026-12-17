import type {
  BatesActorContext,
  BatesCard,
  BatesDecision,
  BatesEvent,
  BatesPendingDecisionSummary,
} from "@t3tools/contracts/bates";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  findBlockingPendingDecisions,
  findStaleDecisions,
  makeDecisionLifecycle,
  type CreateConflictCardInput,
  type DecisionStore,
  type ListDecisionsFilter,
  type ProposeDecisionInput,
  type UpdateDecisionInput,
} from "./decisions.ts";
import { isBatesPolicyError } from "./errors.ts";

const FIXED_ISO = "2026-12-17T12:00:00.000Z";
const PAST_ISO = "2026-12-16T12:00:00.000Z";
const FUTURE_ISO = "2026-12-18T12:00:00.000Z";

const USER_ACTOR: BatesActorContext = {
  actor_type: "user",
  actor_id: "operator_1",
};

const AGENT_ACTOR: BatesActorContext = {
  actor_type: "agent",
  actor_id: "coder-core-02",
  agent_model: "flash",
  session_id: "sess_1",
};

class InMemoryDecisionStore implements DecisionStore {
  readonly decisions = new Map<string, BatesDecision>();
  readonly conflictCards: BatesCard[] = [];
  private seq = 0;

  listDecisions(filter?: ListDecisionsFilter) {
    return Effect.sync(() => {
      const items = [...this.decisions.values()];
      if (!filter) {
        return items;
      }
      return items.filter((d) => {
        if (filter.status && d.status !== filter.status) return false;
        if (filter.scope && d.scope !== filter.scope) return false;
        if (filter.scope_target !== undefined && d.scope_target !== filter.scope_target) {
          return false;
        }
        if (filter.rule_key && d.rule_key !== filter.rule_key) return false;
        return true;
      });
    });
  }

  getDecision(id: string) {
    return Effect.sync(() => this.decisions.get(id));
  }

  proposeDecision(input: ProposeDecisionInput, actor: BatesActorContext) {
    return Effect.sync(() => {
      this.seq += 1;
      const id = input.id ?? `dec_${this.seq}`;
      const decision: BatesDecision = {
        id,
        title: input.title,
        rationale: input.rationale,
        scope: input.scope,
        scope_target: input.scope_target ?? null,
        rule_kind: input.rule_kind,
        rule_key: input.rule_key,
        rule_value: input.rule_value,
        status: "proposed",
        conflicts_with_id: null,
        review_after: input.review_after ?? null,
        source_hash: input.source_hash ?? null,
        proposed_by_actor_type: actor.actor_type,
        proposed_by_actor_id: actor.actor_id,
        approved_by: null,
        approved_at: null,
        version: 1,
        created_at: FIXED_ISO,
        updated_at: FIXED_ISO,
      };
      this.decisions.set(id, decision);
      return {
        decision,
        conflicts_with: null,
        conflict_card_id: null,
        event_seq: this.seq,
      };
    });
  }

  updateDecision(input: UpdateDecisionInput, actor: BatesActorContext) {
    return Effect.sync(() => {
      const existing = this.decisions.get(input.id)!;
      this.seq += 1;
      const updated: BatesDecision = {
        ...existing,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.conflicts_with_id !== undefined
          ? { conflicts_with_id: input.conflicts_with_id }
          : {}),
        ...(input.approved_by !== undefined ? { approved_by: input.approved_by } : {}),
        ...(input.approved_at !== undefined ? { approved_at: input.approved_at } : {}),
        version: input.expected_version + 1,
        updated_at: FIXED_ISO,
      };
      this.decisions.set(updated.id, updated);
      const event: BatesEvent = {
        seq: this.seq,
        id: `evt_${this.seq}`,
        event_type: "decision.approved",
        entity_type: "decision",
        entity_id: updated.id,
        actor_type: actor.actor_type,
        actor_id: actor.actor_id,
        agent_model: actor.agent_model ?? null,
        session_id: actor.session_id ?? null,
        idempotency_key: input.idempotency_key ?? null,
        before_json: null,
        after_json: null,
        payload_json: "{}",
        created_at: FIXED_ISO,
      };
      return { decision: updated, event };
    });
  }

  createConflictCard(input: CreateConflictCardInput) {
    return Effect.sync(() => {
      this.seq += 1;
      const card: BatesCard = {
        id: `card_conflict_${this.seq}`,
        title: input.title,
        description: input.description,
        column: input.column,
        priority: input.priority,
        rank: "a0",
        department: input.department,
        repo: input.repo,
        branch: null,
        worktree_path: null,
        pr_url: null,
        target_release: null,
        semver_bump: "none",
        version: 1,
        reclaim_count: 0,
        max_reclaims: 3,
        tags: [...input.tags],
        metadata_json: input.metadata_json,
        created_at: FIXED_ISO,
        updated_at: FIXED_ISO,
      };
      this.conflictCards.push(card);
      return { card };
    });
  }
}

describe("decisions lifecycle & pending gate helpers", () => {
  it.effect("enforces manual approval, conflict trapping, and retirement", () =>
    Effect.gen(function* () {
      const store = new InMemoryDecisionStore();
      const lifecycle = makeDecisionLifecycle(store);

      const proposed = yield* lifecycle.proposeWithConflictCheck(
        {
          id: "dec_tests",
          title: "Require tests",
          rationale: "Baseline rule",
          scope: "global",
          rule_kind: "require",
          rule_key: "tests-before-done",
          rule_value: "true",
        },
        AGENT_ACTOR,
      );
      expect(proposed.decision.status).toBe("proposed");

      const agentApproveExit = yield* Effect.exit(
        lifecycle.approveDecision(proposed.decision.id, proposed.decision.version, AGENT_ACTOR),
      );
      expect(Exit.isFailure(agentApproveExit)).toBe(true);
      if (Exit.isFailure(agentApproveExit)) {
        const err = agentApproveExit.cause.reasons[0];
        if (err && "error" in err && isBatesPolicyError(err.error)) {
          expect(err.error.code).toBe("POLICY_DENIED");
        }
      }

      const approved = yield* lifecycle.approveDecision(
        proposed.decision.id,
        proposed.decision.version,
        USER_ACTOR,
      );
      expect(approved.decision.status).toBe("active");
      expect(approved.decision.approved_by).toBe("operator_1");

      const conflict = yield* lifecycle.proposeWithConflictCheck(
        {
          id: "dec_disable",
          title: "Disable tests",
          rationale: "Conflict test",
          scope: "global",
          rule_kind: "forbid",
          rule_key: "tests-before-done",
          rule_value: "true",
        },
        AGENT_ACTOR,
      );
      expect(conflict.decision.status).toBe("conflict");
      expect(conflict.decision.conflicts_with_id).toBe("dec_tests");
      expect(conflict.conflict_card_id).toBeTruthy();
      expect(store.conflictCards).toHaveLength(1);

      const approveConflictExit = yield* Effect.exit(
        lifecycle.approveDecision(conflict.decision.id, conflict.decision.version, USER_ACTOR),
      );
      expect(Exit.isFailure(approveConflictExit)).toBe(true);

      const retired = yield* lifecycle.retireDecision(
        approved.decision.id,
        approved.decision.version,
        USER_ACTOR,
      );
      expect(retired.decision.status).toBe("retired");
    }),
  );

  it("identifies stale decisions and blocking pending decisions by scope", () => {
    const staleDecision: BatesDecision = {
      id: "dec_stale",
      title: "Review monthly",
      rationale: "Periodic review",
      scope: "global",
      scope_target: null,
      rule_kind: "require",
      rule_key: "audit",
      rule_value: "true",
      status: "active",
      conflicts_with_id: null,
      review_after: PAST_ISO,
      source_hash: null,
      proposed_by_actor_type: "user",
      proposed_by_actor_id: "operator_1",
      approved_by: "operator_1",
      approved_at: PAST_ISO,
      version: 1,
      created_at: PAST_ISO,
      updated_at: PAST_ISO,
    };
    const freshDecision: BatesDecision = {
      ...staleDecision,
      id: "dec_fresh",
      review_after: FUTURE_ISO,
    };
    expect(findStaleDecisions([staleDecision, freshDecision], FIXED_ISO).map((d) => d.id)).toEqual([
      "dec_stale",
    ]);

    const pending: BatesPendingDecisionSummary[] = [
      {
        id: "p_global",
        title: "Global pending",
        scope: "global",
        scope_target: null,
        status: "proposed",
        rule_kind: "require",
        rule_key: "k1",
      },
      {
        id: "p_repo_match",
        title: "Repo match",
        scope: "repo",
        scope_target: "bates-code",
        status: "conflict",
        rule_kind: "require",
        rule_key: "k2",
      },
      {
        id: "p_repo_other",
        title: "Repo other",
        scope: "repo",
        scope_target: "other-repo",
        status: "proposed",
        rule_kind: "require",
        rule_key: "k3",
      },
      {
        id: "p_dept_match",
        title: "Dept match",
        scope: "department",
        scope_target: "core",
        status: "proposed",
        rule_kind: "require",
        rule_key: "k4",
      },
      {
        id: "p_model",
        title: "Model rule",
        scope: "model",
        scope_target: "flash",
        status: "proposed",
        rule_kind: "require",
        rule_key: "k5",
      },
    ];

    const blocking = findBlockingPendingDecisions(pending, {
      repo: "Bates-Code",
      department: "Core",
    });
    expect(blocking.map((d) => d.id)).toEqual(["p_global", "p_repo_match", "p_dept_match"]);
  });
});
