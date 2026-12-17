import type { BatesDecision } from "@t3tools/contracts/bates";
import { describe, expect, it } from "@effect/vitest";

import {
  detectDecisionConflicts,
  normalizeRuleKey,
  normalizeScopeTarget,
} from "./conflictDetector.ts";

const FIXED_ISO = "2026-12-17T00:00:00.000Z";

function makeDecision(
  overrides: Partial<BatesDecision> &
    Pick<BatesDecision, "id" | "title" | "rule_key" | "rule_value">,
): BatesDecision {
  return {
    rationale: "Every coding agent must pass the test suite before marking done.",
    scope: "global",
    scope_target: null,
    rule_kind: "require",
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

describe("conflictDetector", () => {
  it("normalizes scope targets and rule keys across case, whitespace, and separators", () => {
    expect(normalizeScopeTarget("global", "Global")).toBe("");
    expect(normalizeScopeTarget("global", null)).toBe("");
    expect(normalizeScopeTarget("department", " Core ")).toBe("core");
    expect(normalizeRuleKey("Tests_Before Done")).toBe("tests-before-done");
  });

  it("detects opposite polarity contradictions, differing rule_value, and allow/deny list exceptions", () => {
    const requireTests = makeDecision({
      id: "dec_tests",
      title: "Require tests before completion",
      scope: "department",
      scope_target: "Core",
      rule_kind: "require",
      rule_key: "tests-before-done",
      rule_value: "true",
    });

    const oppositePolarity = detectDecisionConflicts(
      {
        title: "Forbid tests gate",
        rationale: "Skip test enforcement.",
        scope: "department",
        scope_target: " core ",
        rule_kind: "forbid",
        rule_key: "tests_before_done",
        rule_value: "true",
      },
      [requireTests],
    );
    expect(oppositePolarity.hasConflict).toBe(true);
    expect(oppositePolarity.conflictsWith?.id).toBe("dec_tests");
    expect(oppositePolarity.duplicateOf).toBeNull();

    const valueMismatch = detectDecisionConflicts(
      {
        title: "Disable tests gate",
        rationale: "Skip tests.",
        scope: "department",
        scope_target: "core",
        rule_kind: "require",
        rule_key: "tests-before-done",
        rule_value: "false",
      },
      [requireTests],
    );
    expect(valueMismatch.hasConflict).toBe(true);
    expect(valueMismatch.conflictsWith?.id).toBe("dec_tests");

    const allowFlash = makeDecision({
      id: "dec_allow_flash",
      title: "Allow flash model",
      scope: "repo",
      scope_target: "bates-code",
      rule_kind: "allow",
      rule_key: "model",
      rule_value: "flash",
    });
    const denyPro = detectDecisionConflicts(
      {
        title: "Deny pro model",
        rationale: "Keep costs low",
        scope: "repo",
        scope_target: "Bates-Code",
        rule_kind: "deny",
        rule_key: "model",
        rule_value: "pro",
      },
      [allowFlash],
    );
    expect(denyPro.hasConflict).toBe(false);
    expect(denyPro.conflictsWith).toBeNull();
  });

  it("detects exact and high-similarity duplicates while isolating distinct scopes", () => {
    const active = makeDecision({
      id: "dec_tests",
      title: "Require tests before completion",
      scope: "department",
      scope_target: "core",
      rule_kind: "require",
      rule_key: "tests-before-done",
      rule_value: "true",
    });

    const duplicate = detectDecisionConflicts(
      {
        title: "Require tests before completion!",
        rationale: "Every coding agent must pass the test suite before marking a task done.",
        scope: "department",
        scope_target: "core",
        rule_kind: "require",
        rule_key: "tests-before-done",
        rule_value: "true",
      },
      [active],
    );
    expect(duplicate.hasConflict).toBe(false);
    expect(duplicate.duplicateOf?.id).toBe("dec_tests");

    const differentDept = detectDecisionConflicts(
      {
        title: "Forbid tests in QA",
        rationale: "Different department",
        scope: "department",
        scope_target: "qa",
        rule_kind: "forbid",
        rule_key: "tests-before-done",
        rule_value: "true",
      },
      [active],
    );
    expect(differentDept.hasConflict).toBe(false);
    expect(differentDept.conflictsWith).toBeNull();
    expect(differentDept.duplicateOf).toBeNull();
  });
});
