import type { BatesDecision } from "@t3tools/contracts/bates";
import { describe, expect, it } from "vite-plus/test";

import {
  canApproveDecision,
  compileAgentsMarkdownPreview,
  computeCodexBudgetMetrics,
  countPendingDecisions,
  countRetiredDecisions,
  DEFAULT_CODEX_BUDGET_BYTES,
  formatRuleStatement,
  isDecisionStale,
  partitionDecisionColumns,
  resolveInstructionStyleFromDecisions,
} from "./decisionsLogic";

const BASE_NOW_MS = Date.parse("2026-12-17T16:00:00.000Z");

function makeDecision(
  overrides: Partial<BatesDecision> & Pick<BatesDecision, "id" | "title" | "status">,
): BatesDecision {
  const iso = "2026-12-17T15:00:00.000Z";
  return {
    id: overrides.id,
    title: overrides.title,
    rationale: overrides.rationale ?? "Keep repository policy consistent across workers.",
    scope: overrides.scope ?? "global",
    scope_target: overrides.scope_target ?? null,
    rule_kind: overrides.rule_kind ?? "require",
    rule_key: overrides.rule_key ?? "policy-rule",
    rule_value: overrides.rule_value ?? "true",
    status: overrides.status,
    conflicts_with_id: overrides.conflicts_with_id ?? null,
    review_after: overrides.review_after ?? null,
    source_hash: overrides.source_hash ?? null,
    proposed_by_actor_type: overrides.proposed_by_actor_type ?? "user",
    proposed_by_actor_id: overrides.proposed_by_actor_id ?? "local-operator",
    approved_by: overrides.approved_by ?? null,
    approved_at: overrides.approved_at ?? null,
    version: overrides.version ?? 1,
    created_at: overrides.created_at ?? iso,
    updated_at: overrides.updated_at ?? iso,
  };
}

describe("DecisionsBoard logic", () => {
  it("partitions decisions into proposed, conflict, active, and drift lanes while excluding retired", () => {
    const decisions: BatesDecision[] = [
      makeDecision({ id: "d_proposed", title: "Proposed rule", status: "proposed" }),
      makeDecision({
        id: "d_conflict",
        title: "Conflicting rule",
        status: "conflict",
        conflicts_with_id: "d_active",
      }),
      makeDecision({
        id: "d_active",
        title: "Active rule",
        status: "active",
        approved_by: "local-operator",
      }),
      makeDecision({
        id: "d_drift",
        title: "AGENTS.md hash drift",
        status: "proposed",
        rule_kind: "policy_drift",
        rule_key: "drift:AGENTS.md",
        source_hash: "a".repeat(64),
      }),
      makeDecision({ id: "d_retired", title: "Old rule", status: "retired" }),
    ];

    const buckets = partitionDecisionColumns(decisions);
    expect(buckets.proposed.map((d) => d.id)).toEqual(["d_proposed"]);
    expect(buckets.conflict.map((d) => d.id)).toEqual(["d_conflict"]);
    expect(buckets.active.map((d) => d.id)).toEqual(["d_active"]);
    expect(buckets.drift.map((d) => d.id)).toEqual(["d_drift"]);
    expect(countRetiredDecisions(decisions)).toBe(1);

    const pending = countPendingDecisions(decisions);
    expect(pending).toEqual({
      total: 3,
      proposed: 2,
      conflict: 1,
      globalOrRepoBlockers: 3,
    });
  });

  it("computes 32 KiB Codex budget thresholds (nominal <=85%, warning >85%, exceeded >100%)", () => {
    expect(DEFAULT_CODEX_BUDGET_BYTES).toBe(32768);

    const nominal = computeCodexBudgetMetrics(16384);
    expect(nominal.severity).toBe("nominal");
    expect(nominal.percentUsed).toBe(50);
    expect(nominal.remainingBytes).toBe(16384);
    expect(nominal.formattedUsed).toBe("16,384 B");
    expect(nominal.formattedBudget).toBe("32,768 B");

    const warning = computeCodexBudgetMetrics(28000);
    expect(warning.severity).toBe("warning");
    expect(warning.percentUsed).toBeGreaterThan(85);
    expect(warning.barPercent).toBeLessThan(100);

    const exceeded = computeCodexBudgetMetrics(40000);
    expect(exceeded.severity).toBe("exceeded");
    expect(exceeded.remainingBytes).toBe(-7232);
    expect(exceeded.barPercent).toBe(100);
  });

  it("detects stale review_after timestamps, approval guards, and formats rule statements", () => {
    const stale = makeDecision({
      id: "d_stale",
      title: "Stale active rule",
      status: "active",
      scope: "department",
      scope_target: "frontend",
      rule_kind: "allow",
      rule_key: "preferred_tier",
      rule_value: "cheap",
      review_after: "2026-12-10T00:00:00.000Z",
    });
    const fresh = makeDecision({
      id: "d_fresh",
      title: "Fresh proposed rule",
      status: "proposed",
      review_after: "2026-12-25T00:00:00.000Z",
    });
    const conflict = makeDecision({
      id: "d_conflict",
      title: "Conflict",
      status: "conflict",
      conflicts_with_id: "d_stale",
    });

    expect(isDecisionStale(stale, BASE_NOW_MS)).toBe(true);
    expect(isDecisionStale(fresh, BASE_NOW_MS)).toBe(false);
    expect(formatRuleStatement(stale)).toBe("[department:frontend] allow preferred_tier = cheap");
    expect(canApproveDecision(fresh)).toEqual({ allowed: true });
    expect(canApproveDecision(conflict)).toEqual({
      allowed: false,
      reason: "Unresolved conflict with d_stale.",
    });
  });

  it("compiles AGENTS.md preview with live off/caveman/ponytail/both compression comparison", () => {
    const decisions: BatesDecision[] = [
      makeDecision({
        id: "d_style",
        title: "Use caveman compression",
        rationale:
          "In order to reduce token overhead, you should keep the configuration and documentation concise prior to execution, if needed in the future.",
        status: "active",
        scope: "repo",
        scope_target: "bates-code",
        rule_kind: "policy",
        rule_key: "bates:instruction_style",
        rule_value: "caveman",
      }),
      makeDecision({
        id: "d_prose_1",
        title: "Verbose guidance for future use",
        rationale:
          "In order to keep the repository clean, you should make sure that all tests pass prior to review, if needed in the future.",
        status: "active",
        scope: "global",
        rule_kind: "require",
        rule_key: "tests-before-review",
        rule_value: "true",
      }),
      makeDecision({
        id: "d_prose_2",
        title: "Keep documentation and configuration synced",
        rationale:
          "It is recommended that you verify the configuration as well as the documentation prior to opening a pull request, for future extensibility, just in case, as a best practice.",
        status: "active",
        scope: "global",
        rule_kind: "require",
        rule_key: "docs-and-config-sync",
        rule_value: "true",
      }),
      makeDecision({
        id: "d_prose_3",
        title: "Avoid speculative wrappers when editing",
        rationale:
          "You may want to keep diffs minimal for clarity and maintainability, and feel free to remove unused helpers where appropriate, if needed in the future.",
        status: "active",
        scope: "global",
        rule_kind: "require",
        rule_key: "minimal-diffs",
        rule_value: "true",
      }),
    ];

    expect(resolveInstructionStyleFromDecisions(decisions)).toBe("caveman");

    const preview = compileAgentsMarkdownPreview(decisions);
    expect(preview.telemetry.style).toBe("caveman");
    expect(preview.telemetry.comparisons.map((c) => c.style)).toEqual([
      "off",
      "caveman",
      "ponytail",
      "both",
    ]);

    const offComp = preview.telemetry.comparisons.find((c) => c.style === "off")!;
    const cavemanComp = preview.telemetry.comparisons.find((c) => c.style === "caveman")!;
    const ponytailComp = preview.telemetry.comparisons.find((c) => c.style === "ponytail")!;
    const bothComp = preview.telemetry.comparisons.find((c) => c.style === "both")!;

    expect(offComp.savedBytes).toBe(0);
    expect(preview.markdownByStyle.off).toContain("## Global Policy");
    expect(preview.markdownByStyle.off).toContain("## Repository Rules");
    expect(preview.markdownByStyle.caveman).toContain("Style: caveman");
    expect(preview.markdownByStyle.ponytail).toContain("Style: ponytail");
    expect(preview.markdownByStyle.both).toContain("Style: caveman + ponytail");
    expect(cavemanComp.compressedBytes).toBeLessThan(offComp.rawBytes);
    expect(ponytailComp.compressedBytes).toBeLessThan(offComp.rawBytes);
    expect(bothComp.compressedBytes).toBeLessThan(offComp.rawBytes);
  });
});
