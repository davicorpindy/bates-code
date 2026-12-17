// oxlint-disable effecttsgo/node-builtin-import -- integration tests for compiler file sync create real temp workspaces
import type { BatesDecision } from "@t3tools/contracts/bates";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  BATES_BLOCK_BEGIN,
  BATES_BLOCK_END,
  DEFAULT_CODEX_BUDGET_BYTES,
  LEGACY_BUREAUHAUS_BLOCK_BEGIN,
  LEGACY_BUREAUHAUS_BLOCK_END,
  compileHarnessContractMarkdown,
  compilePolicyFiles,
  detectAgentInstructionTargets,
  sha256Hex,
  syncHarnessInstructionFiles,
} from "./compiler.ts";
import { isBatesPolicyError } from "./errors.ts";

const FIXED_ISO = "2026-12-17T00:00:00.000Z";
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-policy-compiler-"));
  tempDirs.push(dir);
  return dir;
}

function makeDecision(
  overrides: Partial<BatesDecision> &
    Pick<BatesDecision, "id" | "title" | "rule_key" | "rule_value">,
): BatesDecision {
  return {
    rationale: "Keep invariants crisp and verifiable.",
    scope: "global",
    scope_target: null,
    rule_kind: "invariant",
    status: "active",
    conflicts_with_id: null,
    review_after: null,
    source_hash: null,
    proposed_by_actor_type: "user",
    proposed_by_actor_id: "operator-1",
    approved_by: "operator-1",
    approved_at: FIXED_ISO,
    version: 1,
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0, tempDirs.length)
      .map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("compiler", () => {
  it("compiles byte-identical AGENTS.md, CLAUDE.md, and GEMINI.md across shuffled decisions", () => {
    const decisions: BatesDecision[] = [
      makeDecision({
        id: "dec_model_1",
        title: "Model rule for flash",
        scope: "model",
        scope_target: "flash",
        rule_kind: "routing",
        rule_key: "max_diff_lines",
        rule_value: "400",
      }),
      makeDecision({
        id: "dec_dept_1",
        title: "Core WIP cap",
        scope: "department",
        scope_target: "core",
        rule_kind: "wip_limit",
        rule_key: "dept_wip",
        rule_value: "3",
      }),
      makeDecision({
        id: "dec_repo_1",
        title: "Require strict typecheck",
        scope: "repo",
        scope_target: "bates-code",
        rule_kind: "verification",
        rule_key: "typecheck_gate",
        rule_value: "strict",
      }),
      makeDecision({
        id: "dec_global_a",
        title: "No silent fallbacks",
        scope: "global",
        rule_kind: "invariant",
        rule_key: "fail_closed",
        rule_value: "true",
      }),
      makeDecision({
        id: "dec_proposed_ignored",
        title: "Ignored proposed",
        scope: "global",
        rule_kind: "invariant",
        rule_key: "ignored_proposed",
        rule_value: "true",
        status: "proposed",
      }),
    ];

    const forward = compilePolicyFiles(decisions, { env: {} });
    const reversed = compilePolicyFiles([...decisions].reverse(), { env: {} });
    expect(forward).toEqual(reversed);
    expect(forward.decisionIds).toEqual([
      "dec_global_a",
      "dec_repo_1",
      "dec_dept_1",
      "dec_model_1",
    ]);
    expect(forward.budgetBytes).toBe(DEFAULT_CODEX_BUDGET_BYTES);
    expect(forward.hashes["AGENTS.md"]).toBe(
      sha256Hex(Buffer.from(forward.files["AGENTS.md"], "utf8")),
    );
    expect(forward.files["AGENTS.md"]).not.toContain("ignored_proposed");
    expect(forward.files["CLAUDE.md"]).toContain("AGENTS.md");
    expect(forward.files["GEMINI.md"]).toContain("fail_closed");
  });

  it("rejects compiled AGENTS.md exceeding 32 KiB Codex budget with POLICY_DENIED", () => {
    const oversizedDecisions: BatesDecision[] = Array.from({ length: 280 }, (_, index) =>
      makeDecision({
        id: `dec_big_${String(index).padStart(3, "0")}`,
        title: `Enforce invariant rule number ${index} across all repository worktrees`,
        rule_kind: "invariant",
        rule_key: `rule_${String(index).padStart(3, "0")}`,
        rule_value: `value_${String(index).padStart(3, "0")}`,
        rationale:
          "Long detailed rationale explaining why this policy rule is mandatory for safe multi-agent coordination.",
      }),
    );

    let caught: unknown;
    try {
      compilePolicyFiles(oversizedDecisions, { env: {} });
    } catch (error) {
      caught = error;
    }

    expect(isBatesPolicyError(caught)).toBe(true);
    if (isBatesPolicyError(caught)) {
      expect(caught.code).toBe("POLICY_DENIED");
      expect(caught.details?.budget_bytes).toBe(DEFAULT_CODEX_BUDGET_BYTES);
      expect(Number(caught.details?.bytes_used)).toBeGreaterThan(DEFAULT_CODEX_BUDGET_BYTES);
    }
  });

  it("syncs AGENTS.md, CLAUDE.md, GEMINI.md, CODEX.md, and .cursor/rules/bates.mdc while preserving user content", async () => {
    const dir = await makeTempDir();
    await NodeFSP.mkdir(NodePath.join(dir, ".cursor", "rules"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(dir, "CODEX.md"), "# User Codex Notes\n\nKeep me.\n");
    await NodeFSP.writeFile(
      NodePath.join(dir, ".cursor", "rules", "bureauhaus.mdc"),
      `---\ndescription: Bureauhaus Agent Operating Contract & Active Policy\nalwaysApply: true\n---\n\n${LEGACY_BUREAUHAUS_BLOCK_BEGIN}\nold\n${LEGACY_BUREAUHAUS_BLOCK_END}\n`,
    );

    const decisions = [
      makeDecision({
        id: "dec_1",
        title: "Keep tests green",
        rule_kind: "require",
        rule_key: "tests_green",
        rule_value: "true",
      }),
    ];

    const first = syncHarnessInstructionFiles(dir, decisions, { harness: "codex", env: {} });
    expect(first.updatedFiles).toContain("AGENTS.md");
    expect(first.updatedFiles).toContain("CLAUDE.md");
    expect(first.updatedFiles).toContain("GEMINI.md");
    expect(first.updatedFiles).toContain("CODEX.md");
    expect(first.updatedFiles).toContain(".cursor/rules/bates.mdc");

    const codexText = await NodeFSP.readFile(NodePath.join(dir, "CODEX.md"), "utf8");
    expect(codexText).toContain("# User Codex Notes");
    expect(codexText).toContain(BATES_BLOCK_BEGIN);
    expect(codexText).toContain(BATES_BLOCK_END);

    expect(NodeFS.existsSync(NodePath.join(dir, ".cursor", "rules", "bureauhaus.mdc"))).toBe(false);
    const cursorText = await NodeFSP.readFile(
      NodePath.join(dir, ".cursor", "rules", "bates.mdc"),
      "utf8",
    );
    expect(cursorText).toContain("description: Bates Agent Operating Contract & Active Policy");
    expect(cursorText).toContain(BATES_BLOCK_BEGIN);

    const detected = detectAgentInstructionTargets(dir);
    expect(detected.existingFiles).toContain("CODEX.md");
    expect(
      detected.targets.some((t) => t.relPath === ".cursor/rules/bates.mdc" && t.hasManagedBlock),
    ).toBe(true);

    const second = syncHarnessInstructionFiles(dir, decisions, { harness: "codex", env: {} });
    expect(second.updatedFiles).toEqual([]);
  });

  it("compiles harness contract respecting BATES_POTETO_MODE opt-out", () => {
    const enabled = compileHarnessContractMarkdown({ harness: "claude", env: {} });
    expect(enabled).toContain("poteto-mode");

    const disabled = compileHarnessContractMarkdown({
      harness: "claude",
      env: { BATES_POTETO_MODE: "0" },
    });
    expect(disabled).not.toContain("poteto");
    expect(disabled).toContain("claim_task");
  });
});
