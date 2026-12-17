import type {
  BatesActorContext,
  BatesCard,
  BatesDecision,
  BatesDepartment,
  BatesPendingDecisionSummary,
} from "@t3tools/contracts/bates";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { DefaultPolicyEvaluator, type PolicyAdmissionContext } from "./admission.ts";
import { isBatesPolicyError } from "./errors.ts";

const FIXED_ISO = "2026-12-17T00:00:00.000Z";

const AGENT: BatesActorContext = {
  actor_type: "agent",
  actor_id: "coder-core-02",
  agent_model: "flash",
  session_id: "sess_1",
};

function makeCard(overrides: Partial<BatesCard> = {}): BatesCard {
  return {
    id: "card_01",
    title: "Implement policy engine",
    description: "Port policy engine to Effect v4",
    column: "ready",
    priority: "P1",
    rank: "a0",
    department: "core",
    repo: "bates-code",
    branch: null,
    worktree_path: null,
    pr_url: null,
    target_release: null,
    semver_bump: "none",
    version: 1,
    reclaim_count: 0,
    max_reclaims: 3,
    tags: ["policy"],
    metadata_json: "{}",
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

function makeDepartment(overrides: Partial<BatesDepartment> = {}): BatesDepartment {
  return {
    id: "core",
    name: "Core",
    hue: "#3b82f6",
    wip_limit: 2,
    model_policy_json: JSON.stringify({
      allowed_models: ["flash", "flash_lite"],
      preferred_tier: "cheap",
      require_tests_before_done: true,
    }),
    budget_cap_usd: 10,
    room_zone_json: JSON.stringify({ x: 0, y: 0, width: 4, height: 4 }),
    created_at: FIXED_ISO,
    ...overrides,
  };
}

function makeDecision(
  overrides: Partial<BatesDecision> &
    Pick<BatesDecision, "id" | "rule_kind" | "rule_key" | "rule_value">,
): BatesDecision {
  return {
    title: overrides.id,
    rationale: "Policy check",
    scope: "global",
    scope_target: null,
    status: "active",
    conflicts_with_id: null,
    review_after: null,
    source_hash: null,
    proposed_by_actor_type: "user",
    proposed_by_actor_id: "operator_1",
    approved_by: "operator_1",
    approved_at: FIXED_ISO,
    version: 1,
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

function makeCtx(overrides: Partial<PolicyAdmissionContext> = {}): PolicyAdmissionContext {
  return {
    action: "claim_task",
    actor: AGENT,
    card: makeCard(),
    active_decisions: [],
    department: makeDepartment(),
    agent_active_count: 0,
    department_active_count: 0,
    ...overrides,
  };
}

describe("admission evaluator", () => {
  const evaluator = new DefaultPolicyEvaluator();

  it.effect(
    "rejects claim_task with DECISION_APPROVAL_REQUIRED when matching pending decisions exist",
    () =>
      Effect.gen(function* () {
        const pending: BatesPendingDecisionSummary[] = [
          {
            id: "dec_pending_1",
            title: "Pending repo decision",
            scope: "repo",
            scope_target: "bates-code",
            status: "proposed",
            rule_kind: "require",
            rule_key: "tests-before-done",
          },
        ];

        const exit = yield* Effect.exit(
          evaluator.evaluate(makeCtx({ pending_decisions: pending })),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const squashed = Cause.squash(exit.cause);
          expect(isBatesPolicyError(squashed)).toBe(true);
          if (isBatesPolicyError(squashed)) {
            expect(squashed.code).toBe("DECISION_APPROVAL_REQUIRED");
          }
        }
      }),
  );

  it.effect("enforces WIP limits, model allowlist, model tier rules, and budget caps", () =>
    Effect.gen(function* () {
      const wipDenied = yield* evaluator.evaluate(makeCtx({ agent_active_count: 1 }));
      expect(wipDenied.allowed).toBe(false);
      expect(wipDenied.code).toBe("WIP_LIMIT_EXCEEDED");

      const modelDenied = yield* evaluator.evaluate(
        makeCtx({
          actor: { ...AGENT, agent_model: "pro" },
        }),
      );
      expect(modelDenied.allowed).toBe(false);
      expect(modelDenied.code).toBe("POLICY_DENIED");

      const tierDenied = yield* evaluator.evaluate(
        makeCtx({
          model_tier: "pro",
          active_decisions: [
            makeDecision({
              id: "dec_cheap_tier",
              rule_kind: "require",
              rule_key: "allowed-model-tiers",
              rule_value: "cheap",
            }),
          ],
        }),
      );
      expect(tierDenied.allowed).toBe(false);
      expect(tierDenied.code).toBe("POLICY_DENIED");
      expect(tierDenied.violated_decision_ids).toEqual(["dec_cheap_tier"]);

      const budgetDenied = yield* evaluator.evaluate(
        makeCtx({
          card: makeCard({
            metadata_json: JSON.stringify({ spent_usd: 8, estimated_cost_usd: 3 }),
          }),
        }),
      );
      expect(budgetDenied.allowed).toBe(false);
      expect(budgetDenied.code).toBe("POLICY_DENIED");
    }),
  );

  it.effect("evaluates deny rules with scope precedence and receipt mode trust policy", () =>
    Effect.gen(function* () {
      const freezeDenied = yield* evaluator.evaluate(
        makeCtx({
          active_decisions: [
            makeDecision({
              id: "dec_freeze",
              scope: "repo",
              scope_target: "bates-code",
              rule_kind: "deny",
              rule_key: "tag",
              rule_value: "policy",
            }),
          ],
        }),
      );
      expect(freezeDenied.allowed).toBe(false);
      expect(freezeDenied.code).toBe("POLICY_DENIED");

      const missingReceipt = yield* evaluator.evaluate(
        makeCtx({
          action: "complete_task",
        }),
      );
      expect(missingReceipt.allowed).toBe(false);
      expect(missingReceipt.code).toBe("RECEIPT_REQUIRED");

      const untrustedMode = yield* evaluator.evaluate(
        makeCtx({
          action: "complete_task",
          receipt: {
            branch: "feat/core-02",
            commit_shas: ["abc123"],
            test_command: "vp test",
            test_exit_code: 0,
          },
          verification: {
            valid: true,
            verification_mode: "agent_asserted",
          },
          receipt_trust_policy: {
            allowed_modes: ["verified", "client_attested"],
          },
        }),
      );
      expect(untrustedMode.allowed).toBe(false);
      expect(untrustedMode.code).toBe("RECEIPT_INVALID");

      const allowedComplete = yield* evaluator.evaluate(
        makeCtx({
          action: "complete_task",
          receipt: {
            branch: "feat/core-02",
            commit_shas: ["abc123"],
            test_command: "vp test",
            test_exit_code: 0,
          },
          verification: {
            valid: true,
            verification_mode: "verified",
          },
          receipt_trust_policy: {
            allowed_modes: ["verified", "client_attested"],
          },
        }),
      );
      expect(allowedComplete.allowed).toBe(true);
    }),
  );
});
