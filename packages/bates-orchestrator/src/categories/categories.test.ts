import { describe, expect, it } from "@effect/vitest";
import { BatesCategoryProfile, type BatesDecision } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  CATEGORY_SLUGS,
  CATEGORY_TERMINAL_POLICIES,
  CAVEMAN_MICRO_PROMPT,
  compileCategoryPrompt,
  DEFAULT_CATEGORY_CATALOG,
  getDefaultCategoryProfile,
  listDefaultCategoryProfiles,
  loadProjectCategoryOverrides,
  parseCategoryOverridesToml,
  PONYTAIL_LADDER_DIRECTIVE,
  resolveCategoryCatalog,
  resolveCategoryProfile,
  splitStaticPrefixAndDynamicSuffix,
} from "./index.ts";

const NOW = "2026-12-17T16:00:00.000Z";

function makeDecision(
  partial: Partial<BatesDecision> & Pick<BatesDecision, "id" | "title" | "rule_key" | "rule_value">,
): BatesDecision {
  return {
    id: partial.id,
    title: partial.title,
    rationale: partial.rationale ?? "Rationale",
    scope: partial.scope ?? "global",
    scope_target: partial.scope_target ?? null,
    rule_kind: partial.rule_kind ?? "architecture",
    rule_key: partial.rule_key,
    rule_value: partial.rule_value,
    status: partial.status ?? "active",
    conflicts_with_id: partial.conflicts_with_id ?? null,
    review_after: null,
    source_hash: null,
    proposed_by_actor_type: "agent",
    proposed_by_actor_id: "architect-cat-01",
    approved_by: "walter",
    approved_at: NOW,
    version: 1,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeMemoryFsLayer(files: Readonly<Record<string, string>>) {
  const fsLayer = FileSystem.layerNoop({
    exists: (targetPath) => Effect.succeed(Object.hasOwn(files, targetPath)),
    readFileString: (targetPath) => {
      const content = files[targetPath];
      return content !== undefined
        ? Effect.succeed(content)
        : Effect.fail(new Error(`ENOENT: ${targetPath}`) as never);
    },
  });
  return Layer.mergeAll(fsLayer, Path.layer);
}

describe("Bates 7-category catalog", () => {
  it("validates all 7 default category profiles against BatesCategoryProfile", () => {
    const decodeProfile = Schema.decodeUnknownSync(BatesCategoryProfile, {
      onExcessProperty: "error",
    });

    const profiles = listDefaultCategoryProfiles();
    expect(profiles).toHaveLength(7);
    expect(profiles.map((profile) => profile.slug)).toEqual(CATEGORY_SLUGS);

    for (const slug of CATEGORY_SLUGS) {
      const profile = getDefaultCategoryProfile(slug);
      expect(decodeProfile(profile)).toEqual(profile);
    }

    expect(DEFAULT_CATEGORY_CATALOG.researcher.default_model_tier).toBe("cheap");
    expect(DEFAULT_CATEGORY_CATALOG.researcher.isolation_mode).toBe("read_only");
    expect(DEFAULT_CATEGORY_CATALOG.researcher.wip_limit).toBe(0);
    expect(DEFAULT_CATEGORY_CATALOG.researcher.pstack_skills).toEqual(["how"]);
    expect(DEFAULT_CATEGORY_CATALOG.researcher.compression_style).toBe("caveman");
    expect(DEFAULT_CATEGORY_CATALOG.researcher.verification_oracle.kind).toBe("artifact_receipt");

    expect(DEFAULT_CATEGORY_CATALOG.architect.default_model_tier).toBe("pro");
    expect(DEFAULT_CATEGORY_CATALOG.architect.isolation_mode).toBe("read_only");
    expect(DEFAULT_CATEGORY_CATALOG.architect.wip_limit).toBe(2);
    expect(DEFAULT_CATEGORY_CATALOG.architect.pstack_skills).toEqual(["how", "poteto-mode"]);
    expect(DEFAULT_CATEGORY_CATALOG.architect.compression_style).toBe("caveman");

    expect(DEFAULT_CATEGORY_CATALOG.coder.default_model_tier).toBe("cheap");
    expect(DEFAULT_CATEGORY_CATALOG.coder.isolation_mode).toBe("git_worktree");
    expect(DEFAULT_CATEGORY_CATALOG.coder.wip_limit).toBe(4);
    expect(DEFAULT_CATEGORY_CATALOG.coder.pstack_skills).toEqual([
      "worker",
      "how",
      "principle-prove-it-works",
    ]);
    expect(DEFAULT_CATEGORY_CATALOG.coder.compression_style).toBe("both");
    expect(DEFAULT_CATEGORY_CATALOG.coder.verification_oracle.kind).toBe("git_receipt");

    expect(DEFAULT_CATEGORY_CATALOG["ui-designer"].default_model_tier).toBe("pro");
    expect(DEFAULT_CATEGORY_CATALOG["ui-designer"].isolation_mode).toBe("git_worktree");
    expect(DEFAULT_CATEGORY_CATALOG["ui-designer"].wip_limit).toBe(2);
    expect(DEFAULT_CATEGORY_CATALOG["ui-designer"].compression_style).toBe("both");

    expect(DEFAULT_CATEGORY_CATALOG["qa-verifier"].default_model_tier).toBe("cheap");
    expect(DEFAULT_CATEGORY_CATALOG["qa-verifier"].isolation_mode).toBe("read_only");
    expect(DEFAULT_CATEGORY_CATALOG["qa-verifier"].wip_limit).toBe(6);
    expect(DEFAULT_CATEGORY_CATALOG["qa-verifier"].compression_style).toBe("caveman");
    expect(CATEGORY_TERMINAL_POLICIES["qa-verifier"].lossless_on_failure).toBe(true);

    expect(DEFAULT_CATEGORY_CATALOG["unslop-reviewer"].default_model_tier).toBe("cheap");
    expect(DEFAULT_CATEGORY_CATALOG["unslop-reviewer"].isolation_mode).toBe("read_only");
    expect(DEFAULT_CATEGORY_CATALOG["unslop-reviewer"].wip_limit).toBe(6);
    expect(DEFAULT_CATEGORY_CATALOG["unslop-reviewer"].pstack_skills).toEqual(["unslop"]);
    expect(DEFAULT_CATEGORY_CATALOG["unslop-reviewer"].compression_style).toBe("both");

    expect(DEFAULT_CATEGORY_CATALOG["docs-release"].default_model_tier).toBe("cheap");
    expect(DEFAULT_CATEGORY_CATALOG["docs-release"].isolation_mode).toBe("git_worktree");
    expect(DEFAULT_CATEGORY_CATALOG["docs-release"].wip_limit).toBe(1);
    expect(DEFAULT_CATEGORY_CATALOG["docs-release"].compression_style).toBe("caveman");
  });
});

describe("Project .bates/categories.toml overrides", () => {
  it.effect("returns empty overrides when .bates/categories.toml is absent", () =>
    Effect.gen(function* () {
      const overrides = yield* loadProjectCategoryOverrides("/repo");
      expect(overrides).toEqual({});
      expect(resolveCategoryProfile("coder", overrides)).toEqual(DEFAULT_CATEGORY_CATALOG.coder);
    }).pipe(Effect.provide(makeMemoryFsLayer({}))),
  );

  it.effect("parses valid .bates/categories.toml and merges overrides onto catalog defaults", () =>
    Effect.gen(function* () {
      const overrides = yield* loadProjectCategoryOverrides("/repo");
      const catalog = resolveCategoryCatalog(overrides);

      expect(catalog.coder.wip_limit).toBe(2);
      expect(catalog.coder.default_model_tier).toBe("pro");
      expect(catalog.coder.budget_cap_usd).toBe(40);
      expect(catalog.coder.isolation_mode).toBe("git_worktree");
      expect(catalog.coder.verification_oracle.kind).toBe("git_receipt");
      expect(catalog.coder.verification_oracle.commands).toEqual([
        "vp check",
        "vp test run",
        "vp build",
      ]);
      expect(catalog.coder.room_zone.sign_label).toBe("CORE CODERS");
      expect(catalog.coder.room_zone.width).toBe(DEFAULT_CATEGORY_CATALOG.coder.room_zone.width);
      expect(catalog.researcher.wip_limit).toBe(3);
      expect(catalog.researcher.compression_style).toBe("off");
    }).pipe(
      Effect.provide(
        makeMemoryFsLayer({
          "/repo/.bates/categories.toml": `
[coder]
wip_limit = 2
default_model_tier = "pro"
budget_cap_usd = 40
system_prompt_prefix = "Run extra smoke tests."

[coder.verification_oracle]
commands = ["vp check", "vp test run", "vp build"]

[coder.room_zone]
sign_label = "CORE CODERS"

[categories.researcher]
wip_limit = 3
compression_style = "off"
`,
        }),
      ),
    ),
  );

  it.effect(
    "rejects unknown categories, unknown fields, bad types, and duplicates fail-closed",
    () =>
      Effect.gen(function* () {
        const invalidInputs = [
          {
            label: "unknown category",
            toml: `[wizard]\nwip_limit = 1\n`,
          },
          {
            label: "unknown nested category",
            toml: `[categories.wizard]\nwip_limit = 1\n`,
          },
          {
            label: "unknown field",
            toml: `[coder]\nunknown_toggle = true\n`,
          },
          {
            label: "invalid compression_style",
            toml: `[coder]\ncompression_style = "turbo"\n`,
          },
          {
            label: "negative wip_limit",
            toml: `[coder]\nwip_limit = -1\n`,
          },
          {
            label: "duplicate top-level and categories section",
            toml: `[coder]\nwip_limit = 2\n\n[categories.coder]\nwip_limit = 3\n`,
          },
          {
            label: "malformed TOML syntax",
            toml: `[coder\nwip_limit = 2\n`,
          },
        ];

        for (const sample of invalidInputs) {
          const exit = yield* Effect.exit(parseCategoryOverridesToml(sample.toml));
          expect(Exit.isFailure(exit), `expected failure for ${sample.label}`).toBe(true);
        }
      }),
  );
});

describe("Prompt-cache-warm category prompt compiler", () => {
  it("produces byte-identical staticPrefix across distinct cards and shuffled decision order", () => {
    const decisionA = makeDecision({
      id: "dec_001",
      title: "Dual SQLite topology",
      scope: "global",
      rule_kind: "architecture",
      rule_key: "persistence.dual_sqlite",
      rule_value: "enabled",
    });
    const decisionB = makeDecision({
      id: "dec_002",
      title: "Fail closed on invalid overrides",
      scope: "repo",
      scope_target: "/Users/walter/Projects/bates-code",
      rule_kind: "validation",
      rule_key: "categories.overrides",
      rule_value: "fail_closed",
    });
    const retiredDecision = makeDecision({
      id: "dec_retired",
      title: "Legacy rule",
      rule_key: "legacy.rule",
      rule_value: "off",
      status: "retired",
    });
    const proposedDecision = makeDecision({
      id: "dec_proposed",
      title: "Pending rule",
      rule_key: "pending.rule",
      rule_value: "draft",
      status: "proposed",
    });

    const compiledCard1 = compileCategoryPrompt({
      profile: DEFAULT_CATEGORY_CATALOG.coder,
      decisions: [decisionB, retiredDecision, decisionA, proposedDecision],
      card: {
        id: "card_1",
        display_id: "CORE-01",
        title: "Port DAG",
        description: "Implement deterministic topological sort.",
        write_scope: ["packages/bates-core/**"],
        blocked_by: [],
        blocks: ["card_2"],
        branch: "feat/wave1-core-01",
      },
    });

    const compiledCard2 = compileCategoryPrompt({
      profile: DEFAULT_CATEGORY_CATALOG.coder,
      decisions: [decisionA, proposedDecision, decisionB],
      card: {
        id: "card_2",
        display_id: "CORE-02",
        title: "Port policy engine",
        description: "Implement conflict detector and compressor.",
        write_scope: ["packages/bates-policy/**"],
        blocked_by: ["card_1"],
        blocks: [],
        branch: "feat/wave1-core-02",
      },
    });

    expect(compiledCard1.staticPrefix).toBe(compiledCard2.staticPrefix);
    expect(compiledCard1.dynamicSuffix).not.toBe(compiledCard2.dynamicSuffix);
    expect(compiledCard1.staticPrefix + compiledCard1.dynamicSuffix).toBe(compiledCard1.fullPrompt);

    const split1 = splitStaticPrefixAndDynamicSuffix(compiledCard1.fullPrompt);
    const split2 = splitStaticPrefixAndDynamicSuffix(compiledCard2.fullPrompt);
    expect(split1.staticPrefix).toBe(compiledCard1.staticPrefix);
    expect(split1.dynamicSuffix).toBe(compiledCard1.dynamicSuffix);
    expect(split1.staticPrefix).toBe(split2.staticPrefix);

    expect(compiledCard1.segments.activeDecisions).toContain("dec_001");
    expect(compiledCard1.segments.activeDecisions).toContain("dec_002");
    expect(compiledCard1.segments.activeDecisions).not.toContain("dec_retired");
    expect(compiledCard1.segments.activeDecisions).not.toContain("dec_proposed");

    const idxSystem = compiledCard1.fullPrompt.indexOf("## Category System Prompt (coder)");
    const idxDecisions = compiledCard1.fullPrompt.indexOf("## Active Decisions");
    const idxPinned = compiledCard1.fullPrompt.indexOf("## Pinned Methodology & Compression");
    const idxCard = compiledCard1.fullPrompt.indexOf("## Card Brief");
    expect(idxSystem).toBeGreaterThanOrEqual(0);
    expect(idxSystem).toBeLessThan(idxDecisions);
    expect(idxDecisions).toBeLessThan(idxPinned);
    expect(idxPinned).toBeLessThan(idxCard);
  });

  it("enables ponytail on coder/ui-designer/unslop-reviewer and omits it on researcher/architect/qa-verifier/docs-release", () => {
    const coderPrompt = compileCategoryPrompt({
      profile: DEFAULT_CATEGORY_CATALOG.coder,
      card: {
        id: "card_coder",
        title: "Implement module",
        description: "Build feature.",
      },
    });
    expect(coderPrompt.staticPrefix).toContain(CAVEMAN_MICRO_PROMPT);
    expect(coderPrompt.staticPrefix).toContain(PONYTAIL_LADDER_DIRECTIVE);

    const researcherPrompt = compileCategoryPrompt({
      profile: DEFAULT_CATEGORY_CATALOG.researcher,
      card: {
        id: "card_researcher",
        title: "Explore module",
        description: "Inspect architecture.",
      },
    });
    expect(researcherPrompt.staticPrefix).toContain(CAVEMAN_MICRO_PROMPT);
    expect(researcherPrompt.staticPrefix).not.toContain(PONYTAIL_LADDER_DIRECTIVE);

    const qaPrompt = compileCategoryPrompt({
      profile: DEFAULT_CATEGORY_CATALOG["qa-verifier"],
      card: {
        id: "card_qa",
        title: "Verify module",
        description: "Run runtime suite.",
      },
    });
    expect(qaPrompt.staticPrefix).toContain(CAVEMAN_MICRO_PROMPT);
    expect(qaPrompt.staticPrefix).not.toContain(PONYTAIL_LADDER_DIRECTIVE);
    expect(qaPrompt.staticPrefix).toContain("lossless-on-failure");

    const ponytailOnlyProfile = resolveCategoryProfile("coder", {
      coder: { compression_style: "ponytail" },
    });
    const ponytailOnlyPrompt = compileCategoryPrompt({
      profile: ponytailOnlyProfile,
      card: {
        id: "card_ponytail_only",
        title: "Minimal diff",
        description: "Trim code.",
      },
    });
    expect(ponytailOnlyPrompt.staticPrefix).not.toContain(CAVEMAN_MICRO_PROMPT);
    expect(ponytailOnlyPrompt.staticPrefix).toContain(PONYTAIL_LADDER_DIRECTIVE);

    const cavemanWordCount = CAVEMAN_MICRO_PROMPT.split(/\s+/).length;
    expect(cavemanWordCount).toBeGreaterThanOrEqual(45);
    expect(cavemanWordCount).toBeLessThanOrEqual(75);
  });
});
