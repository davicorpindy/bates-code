import type { BatesDecision } from "@t3tools/contracts/bates";
import { describe, expect, it } from "@effect/vitest";

import {
  BOTH_RUNTIME_DIRECTIVE,
  CAVEMAN_MICRO_DIRECTIVE,
  CAVEMAN_RUNTIME_DIRECTIVE,
  DEFAULT_INSTRUCTION_COMPRESSION_STYLE,
  INSTRUCTION_COMPRESSION_STYLES,
  PONYTAIL_RUNTIME_DIRECTIVE,
  compressInstructionMarkdown,
  estimateTokenCount,
  getInstructionStyleDirectives,
  parseInstructionCompressionStyle,
  resolveInstructionCompressionStyle,
} from "./compressor.ts";

const FIXED_ISO = "2026-12-17T00:00:00.000Z";

function makeDecision(
  overrides: Partial<BatesDecision> & Pick<BatesDecision, "id" | "rule_key" | "rule_value">,
): BatesDecision {
  return {
    title: "Instruction compression style",
    rationale: "Keep prompts concise",
    scope: "global",
    scope_target: null,
    rule_kind: "config",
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

describe("compressor", () => {
  it("exposes style constants, directives, and CAVEMAN_MICRO_DIRECTIVE within 60-85 tokens", () => {
    expect(INSTRUCTION_COMPRESSION_STYLES).toEqual(["off", "caveman", "ponytail", "both"]);
    expect(DEFAULT_INSTRUCTION_COMPRESSION_STYLE).toBe("both");
    expect(getInstructionStyleDirectives("off")).toEqual([]);
    expect(getInstructionStyleDirectives("caveman")).toEqual([CAVEMAN_RUNTIME_DIRECTIVE]);
    expect(getInstructionStyleDirectives("ponytail")).toEqual([PONYTAIL_RUNTIME_DIRECTIVE]);
    expect(getInstructionStyleDirectives("both")).toEqual([BOTH_RUNTIME_DIRECTIVE]);

    const microTokens = estimateTokenCount(CAVEMAN_MICRO_DIRECTIVE);
    expect(microTokens).toBeGreaterThanOrEqual(60);
    expect(microTokens).toBeLessThanOrEqual(85);
  });

  it("parses and resolves instruction compression style by explicit > env > decision > default", () => {
    expect(parseInstructionCompressionStyle("off")).toBe("off");
    expect(parseInstructionCompressionStyle(" CAVEMAN ")).toBe("caveman");
    expect(parseInstructionCompressionStyle("Ponytail")).toBe("ponytail");
    expect(parseInstructionCompressionStyle("none")).toBe("off");
    expect(parseInstructionCompressionStyle("all")).toBe("both");
    expect(parseInstructionCompressionStyle(undefined)).toBe("both");
    expect(parseInstructionCompressionStyle("unknown")).toBe("both");

    const decisions: BatesDecision[] = [
      makeDecision({
        id: "dec_proposed",
        rule_key: "bates:instruction_style",
        rule_value: "off",
        status: "proposed",
      }),
      makeDecision({
        id: "dec_short",
        rule_key: "instruction_style",
        rule_value: "ponytail",
      }),
      makeDecision({
        id: "dec_bates",
        rule_key: "bates:instruction_style",
        rule_value: "caveman",
      }),
    ];

    expect(
      resolveInstructionCompressionStyle(decisions, "ponytail", {
        BATES_INSTRUCTION_STYLE: "off",
      }),
    ).toBe("ponytail");
    expect(
      resolveInstructionCompressionStyle(decisions, undefined, {
        BATES_INSTRUCTION_STYLE: "off",
      }),
    ).toBe("off");
    expect(resolveInstructionCompressionStyle(decisions, undefined, {})).toBe("caveman");
    expect(resolveInstructionCompressionStyle([], undefined, {})).toBe("both");
  });

  it("returns byte-identical output for off and compresses caveman, ponytail, and both", () => {
    const raw =
      "In order to implement a solution for the bug, please note that you should utilize the helper.\n";
    const off = compressInstructionMarkdown(raw, "off");
    expect(off.markdown).toBe(raw);
    expect(off.savedBytes).toBe(0);

    const verboseDoc = [
      "# Worker Guidelines",
      "",
      "- In order to complete a task, please note that you should utilize the repository helper at all times, if needed in the future.",
      "- Whenever you are updating the configuration or documentation, it is recommended that you verify the schema just in case.",
      "- As a best practice, feel free to reuse the shared utilities for future extensibility.",
      "",
    ].join("\n");

    const caveman = compressInstructionMarkdown(verboseDoc, "caveman");
    expect(caveman.markdown).toContain(CAVEMAN_RUNTIME_DIRECTIVE);
    expect(caveman.markdown).toContain("use");
    expect(caveman.compressedBytes).toBeLessThan(caveman.rawBytes);

    const ponytail = compressInstructionMarkdown(verboseDoc, "ponytail");
    expect(ponytail.markdown).toContain(PONYTAIL_RUNTIME_DIRECTIVE);
    expect(ponytail.markdown).toContain("the repository helper");
    expect(ponytail.compressedBytes).toBeLessThan(ponytail.rawBytes);

    const both = compressInstructionMarkdown(verboseDoc, "both");
    expect(both.markdown).toContain(BOTH_RUNTIME_DIRECTIVE);
    expect(both.compressedBytes).toBeLessThan(both.rawBytes);
    expect(both.savedTokens).toBeGreaterThan(0);
  });

  it("preserves code blocks, inline code, HTML comments, URLs, paths, identifiers, numbers, and negations byte-verbatim", () => {
    const input = [
      "<!-- bates:begin -->",
      "<!-- bates:generated sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa decisions=dec_1 -->",
      "",
      "### In order to check the rules",
      "",
      "In order to update `/Users/walter/Projects/bates/packages/policy/src/compressor.ts` and `.agents/skills/bates/SKILL.md`, utilize `claim_task` and `board_snapshot.groups` via [the policy docs](docs/decisions/the_in_order_to_rule.md) or https://example.com/in-order-to/the-path.",
      "",
      "Check BATES_INSTRUCTION_STYLE and POLICY_DENIED with ~90 s timeout and 32 KiB cap and v1.2.3.",
      "- You must not skip tests and never suppress errors; only a few lines changed unless no guard fails.",
      "",
      "```ts",
      "// In order to verify, do not touch the fenced code block!",
      'const msg = "Please note that you should utilize the helper at all times";',
      "```",
      "",
      "<!-- bates:end -->",
      "",
    ].join("\n");

    const res = compressInstructionMarkdown(input, "both");
    expect(res.markdown).toContain("<!-- bates:begin -->");
    expect(res.markdown).toContain(
      "<!-- bates:generated sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa decisions=dec_1 -->",
    );
    expect(res.markdown).toContain("<!-- bates:end -->");
    expect(res.markdown).toContain("### In order to check the rules");
    expect(res.markdown).toContain(
      "`/Users/walter/Projects/bates/packages/policy/src/compressor.ts`",
    );
    expect(res.markdown).toContain("`.agents/skills/bates/SKILL.md`");
    expect(res.markdown).toContain("`claim_task`");
    expect(res.markdown).toContain("`board_snapshot.groups`");
    expect(res.markdown).toContain("(docs/decisions/the_in_order_to_rule.md)");
    expect(res.markdown).toContain("https://example.com/in-order-to/the-path");
    expect(res.markdown).toContain("BATES_INSTRUCTION_STYLE");
    expect(res.markdown).toContain("POLICY_DENIED");
    expect(res.markdown).toContain("~90 s");
    expect(res.markdown).toContain("32 KiB");
    expect(res.markdown).toContain("v1.2.3");
    expect(res.markdown).toContain("must not skip");
    expect(res.markdown).toContain("never suppress");
    expect(res.markdown).toContain("only a few");
    expect(res.markdown).toContain("unless no guard");
    expect(res.markdown).toContain(
      '```ts\n// In order to verify, do not touch the fenced code block!\nconst msg = "Please note that you should utilize the helper at all times";\n```',
    );
  });

  it("is strictly idempotent across all compression styles", () => {
    const sample = [
      "## Operating Rules",
      "",
      "- In order to complete the task, please note that you should utilize `complete_task` with a verified receipt.",
      "- Never skip verification, even if needed in the future.",
      "",
      CAVEMAN_MICRO_DIRECTIVE,
    ].join("\n");

    for (const style of INSTRUCTION_COMPRESSION_STYLES) {
      const first = compressInstructionMarkdown(sample, style);
      const second = compressInstructionMarkdown(first.markdown, style);
      expect(second.markdown).toBe(first.markdown);
    }
  });
});
