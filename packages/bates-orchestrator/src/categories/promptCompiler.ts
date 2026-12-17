import type {
  BatesCategoryProfile,
  BatesDecision,
  BatesVerificationOracle,
} from "@t3tools/contracts";

import { CATEGORY_TERMINAL_POLICIES } from "./catalog.ts";

export const PROMPT_CACHE_BOUNDARY_MARKER = "<!-- bates:dynamic-card-brief -->";

export const CAVEMAN_MICRO_PROMPT =
  "Response style (caveman-micro): Answer first; cut greetings, hedging, filler, recaps, and closers. Drop articles when clear. Keep not/never/no/only/except, numbers, units, paths, commands, symbols, and errors verbatim. Use active voice, one idea per sentence, under 20 words. Use plain prose for security warnings, irreversible confirmations, ambiguity, code, comments, and commits.";

export const PONYTAIL_LADDER_DIRECTIVE = [
  "Code minimalism (ponytail 7-rung ladder):",
  "1. Question existence: skip unrequested features, options, and future-proofing.",
  "2. Reuse codebase helpers, components, services, and conventions first.",
  "3. Prefer standard library or platform features over custom utilities.",
  "4. Use installed dependencies; never add a package for a few lines.",
  "5. Write one clear line when readable at a glance.",
  "6. Otherwise write the smallest working diff while keeping validation, error handling, and edge-case correctness.",
  "7. Pair non-trivial logic with one focused check and mark known limits with `shortcut: <limit>, <when to upgrade>`.",
].join("\n");

const PSTACK_SKILL_DIRECTIVES: Readonly<Record<string, string>> = {
  how: "pstack/how: Trace call sites, types, tests, and runtime boundaries before editing.",
  "poteto-mode":
    "pstack/poteto-mode: Restate goal, smallest change, and verification oracle; keep scope strict.",
  worker:
    "pstack/worker: Deliver the bar in your kickoff without inventing extra gates or unrequested features.",
  "principle-prove-it-works":
    "pstack/principle-prove-it-works: Verify against real runtime commands and actual outputs after the final edit.",
  unslop:
    "pstack/unslop: Remove dead code, redundant comments, speculative fallbacks, and AI prose tells.",
};

export interface CategoryPromptCardBrief {
  readonly id: string;
  readonly display_id?: string | null;
  readonly title: string;
  readonly description: string;
  readonly write_scope?: ReadonlyArray<string>;
  readonly blocked_by?: ReadonlyArray<string>;
  readonly blocks?: ReadonlyArray<string>;
  readonly deps_summary?: string | null;
  readonly branch?: string | null;
  readonly worktree_path?: string | null;
  readonly verification_oracle?: BatesVerificationOracle;
}

export interface CompileCategoryPromptInput {
  readonly profile: BatesCategoryProfile;
  readonly decisions?: ReadonlyArray<BatesDecision>;
  readonly card: CategoryPromptCardBrief;
}

export interface CompiledCategoryPromptSegments {
  readonly categorySystemPrompt: string;
  readonly activeDecisions: string;
  readonly pinnedDirectives: string;
  readonly dynamicCardBrief: string;
}

export interface CompiledCategoryPrompt {
  readonly staticPrefix: string;
  readonly dynamicSuffix: string;
  readonly fullPrompt: string;
  readonly segments: CompiledCategoryPromptSegments;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortActiveDecisions(
  decisions: ReadonlyArray<BatesDecision>,
): ReadonlyArray<BatesDecision> {
  return decisions
    .filter((decision) => decision.status === "active")
    .toSorted((left, right) => {
      const checks: ReadonlyArray<number> = [
        compareLex(left.scope, right.scope),
        compareLex(left.scope_target ?? "", right.scope_target ?? ""),
        compareLex(left.rule_kind, right.rule_kind),
        compareLex(left.rule_key, right.rule_key),
        compareLex(left.id, right.id),
      ];
      return checks.find((value) => value !== 0) ?? 0;
    });
}

function buildCategorySystemPromptSegment(profile: BatesCategoryProfile): string {
  const lines = [
    `## Category System Prompt (${profile.slug})`,
    `Role: ${profile.name}`,
    `Summary: ${profile.description}`,
    `Isolation: ${profile.isolation_mode}`,
    `Default Model Tier: ${profile.default_model_tier}`,
  ];
  if (profile.system_prompt_prefix && profile.system_prompt_prefix.trim().length > 0) {
    lines.push(`Mandate: ${profile.system_prompt_prefix.trim()}`);
  }
  return lines.join("\n");
}

function buildActiveDecisionsSegment(decisions: ReadonlyArray<BatesDecision>): string {
  const sorted = sortActiveDecisions(decisions);
  if (sorted.length === 0) {
    return "## Active Decisions\n(none)";
  }
  const lines = sorted.map((decision) => {
    const scopeLabel = decision.scope_target
      ? `${decision.scope}:${decision.scope_target}`
      : decision.scope;
    return `- [${decision.id}] (${scopeLabel}) ${decision.rule_kind}/${decision.rule_key} = ${decision.rule_value} | ${decision.title}`;
  });
  return `## Active Decisions\n${lines.join("\n")}`;
}

function buildPinnedDirectivesSegment(profile: BatesCategoryProfile): string {
  const lines: Array<string> = ["## Pinned Methodology & Compression"];

  if (profile.pstack_skills.length > 0) {
    for (const skill of profile.pstack_skills) {
      const directive = PSTACK_SKILL_DIRECTIVES[skill];
      lines.push(
        directive !== undefined ? `- ${directive}` : `- pstack/${skill}: Follow ${skill}.`,
      );
    }
  } else {
    lines.push("- pstack: Follow scoped execution and factual verification.");
  }

  if (CATEGORY_TERMINAL_POLICIES[profile.slug].lossless_on_failure) {
    lines.push(
      "- Terminal policy: lossless-on-failure (preserve full failing stdout/stderr verbatim on non-zero exit).",
    );
  }

  if (profile.compression_style === "caveman" || profile.compression_style === "both") {
    lines.push("", CAVEMAN_MICRO_PROMPT);
  }

  if (profile.compression_style === "ponytail" || profile.compression_style === "both") {
    lines.push("", PONYTAIL_LADDER_DIRECTIVE);
  }

  return lines.join("\n");
}

function buildDynamicCardBriefSegment(
  profile: BatesCategoryProfile,
  card: CategoryPromptCardBrief,
): string {
  const oracle = card.verification_oracle ?? profile.verification_oracle;
  const taskIdLabel =
    card.display_id && card.display_id.trim().length > 0
      ? `${card.display_id} (${card.id})`
      : card.id;
  const writeScopeLabel =
    card.write_scope && card.write_scope.length > 0
      ? card.write_scope.join(", ")
      : profile.isolation_mode === "read_only"
        ? "read-only"
        : "(unspecified)";

  const blockedBy = card.blocked_by ?? [];
  const blocks = card.blocks ?? [];
  const depsParts: Array<string> = [];
  if (card.deps_summary && card.deps_summary.trim().length > 0) {
    depsParts.push(card.deps_summary.trim());
  }
  depsParts.push(`blocked_by=[${blockedBy.join(", ")}]`, `blocks=[${blocks.join(", ")}]`);

  const oracleCommands = oracle.commands.length > 0 ? oracle.commands.join(" ; ") : "(none)";
  const requiredArtifacts =
    oracle.required_artifacts && oracle.required_artifacts.length > 0
      ? oracle.required_artifacts.join(", ")
      : "none";

  const lines = [
    "## Card Brief",
    `task_id: ${taskIdLabel}`,
    `title: ${card.title}`,
    `write_scope: ${writeScopeLabel}`,
  ];
  if (card.branch) {
    lines.push(`branch: ${card.branch}`);
  }
  if (card.worktree_path) {
    lines.push(`worktree_path: ${card.worktree_path}`);
  }
  lines.push(
    `deps_summary: ${depsParts.join(" | ")}`,
    `verification_oracle: kind=${oracle.kind}; require_fresh_verifier=${String(oracle.require_fresh_verifier)}; commands=[${oracleCommands}]; required_artifacts=[${requiredArtifacts}]`,
  );
  if (card.description.trim().length > 0) {
    lines.push("", card.description.trim());
  }
  return lines.join("\n");
}

/** Compile a prompt-cache-warm prompt with strict immutable-to-mutable ordering across 4 segments. */
export function compileCategoryPrompt(input: CompileCategoryPromptInput): CompiledCategoryPrompt {
  const categorySystemPrompt = buildCategorySystemPromptSegment(input.profile);
  const activeDecisions = buildActiveDecisionsSegment(input.decisions ?? []);
  const pinnedDirectives = buildPinnedDirectivesSegment(input.profile);
  const dynamicCardBrief = buildDynamicCardBriefSegment(input.profile, input.card);

  const staticPrefix = `${[categorySystemPrompt, activeDecisions, pinnedDirectives].join("\n\n")}\n\n`;
  const dynamicSuffix = `${PROMPT_CACHE_BOUNDARY_MARKER}\n${dynamicCardBrief}`;
  const fullPrompt = `${staticPrefix}${dynamicSuffix}`;

  return {
    staticPrefix,
    dynamicSuffix,
    fullPrompt,
    segments: {
      categorySystemPrompt,
      activeDecisions,
      pinnedDirectives,
      dynamicCardBrief,
    },
  };
}

/** Split a compiled prompt into its byte-identical static cache prefix and dynamic card suffix. */
export function splitStaticPrefixAndDynamicSuffix(prompt: string): {
  readonly staticPrefix: string;
  readonly dynamicSuffix: string;
} {
  const boundaryIndex = prompt.indexOf(PROMPT_CACHE_BOUNDARY_MARKER);
  if (boundaryIndex === -1) {
    return {
      staticPrefix: prompt,
      dynamicSuffix: "",
    };
  }
  return {
    staticPrefix: prompt.slice(0, boundaryIndex),
    dynamicSuffix: prompt.slice(boundaryIndex),
  };
}
