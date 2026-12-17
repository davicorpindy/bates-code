import type {
  BatesCompressionStyle,
  BatesDecision,
  BatesDecisionScope,
} from "@t3tools/contracts/bates";

export const DEFAULT_CODEX_BUDGET_BYTES = 32 * 1024;
export const CODEX_BUDGET_WARNING_PERCENT = 85;
export const CODEX_BUDGET_EXCEEDED_PERCENT = 100;

export const DECISION_COLUMNS = ["proposed", "conflict", "active", "drift"] as const;
export type DecisionColumn = (typeof DECISION_COLUMNS)[number];

export const INSTRUCTION_COMPRESSION_STYLES: readonly BatesCompressionStyle[] = [
  "off",
  "caveman",
  "ponytail",
  "both",
] as const;

export type InstructionCompressionStyle = BatesCompressionStyle;
export type BudgetSeverity = "nominal" | "warning" | "exceeded";

export interface DecisionColumnBuckets {
  readonly proposed: ReadonlyArray<BatesDecision>;
  readonly conflict: ReadonlyArray<BatesDecision>;
  readonly active: ReadonlyArray<BatesDecision>;
  readonly drift: ReadonlyArray<BatesDecision>;
}

export interface CodexBudgetMetrics {
  readonly bytesUsed: number;
  readonly budgetBytes: number;
  readonly remainingBytes: number;
  readonly percentUsed: number;
  readonly barPercent: number;
  readonly severity: BudgetSeverity;
  readonly formattedUsed: string;
  readonly formattedBudget: string;
}

export interface PolicyCompressionComparison {
  readonly style: InstructionCompressionStyle;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly savedBytes: number;
  readonly estimatedRawTokens: number;
  readonly estimatedCompressedTokens: number;
  readonly savedTokens: number;
  readonly savingsPercent: number;
  readonly bytesUsed: number;
  readonly budgetBytes: number;
  readonly overBudget: boolean;
}

export interface PolicyCompressionTelemetry {
  readonly style: InstructionCompressionStyle;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly savedBytes: number;
  readonly estimatedRawTokens: number;
  readonly estimatedCompressedTokens: number;
  readonly savedTokens: number;
  readonly savingsPercent: number;
  readonly comparisons: ReadonlyArray<PolicyCompressionComparison>;
}

export interface AgentsPreviewResult {
  readonly telemetry: PolicyCompressionTelemetry;
  readonly markdownByStyle: Readonly<Record<InstructionCompressionStyle, string>>;
}

export interface PendingDecisionCounts {
  readonly total: number;
  readonly proposed: number;
  readonly conflict: number;
  readonly globalOrRepoBlockers: number;
}

const SCOPE_ORDER: Readonly<Record<BatesDecisionScope, number>> = {
  global: 0,
  repo: 1,
  department: 2,
  model: 3,
};

const SCOPE_SPECIFICITY_ORDER: Readonly<Record<BatesDecisionScope, number>> = {
  model: 0,
  department: 1,
  repo: 2,
  global: 3,
};

const SCOPE_HEADINGS: Readonly<Record<BatesDecisionScope, string>> = {
  global: "Global Policy",
  repo: "Repository Rules",
  department: "Department Rules",
  model: "Model Rules",
};

const INSTRUCTION_STYLE_KEYS = new Set(["bates:instruction_style", "instruction_style"]);

const STYLE_DIRECTIVES: Readonly<Record<InstructionCompressionStyle, ReadonlyArray<string>>> = {
  off: [],
  caveman: ["Style: caveman - terse, answer first; keep code/paths/negations exact."],
  ponytail: [
    "Style: ponytail - smallest diff, reuse helpers, no extra wrappers; note skipped/risks.",
  ],
  both: ["Style: caveman + ponytail - terse; smallest diff, reuse helpers, note risks."],
};

const UTF8_ENCODER = new TextEncoder();
const BYTE_FORMATTER = new Intl.NumberFormat("en-US");

interface Segment {
  readonly protected: boolean;
  readonly text: string;
}

const PROTECTED_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:`{3,}|~{3,})[ \t]*(?=\n|$)|$)/g,
  /<!--[\s\S]*?-->/g,
  /(`+)(?:[^\n`]|`(?!\1))+?\1/g,
  /\]\([^)\n]+\)/g,
  /\b(?:https?|file|ui|board|policy|pstack):\/\/[^\s<>()]+/gi,
  /"[^"\n]*"/g,
  /(?:(?:~|\.{1,2})?\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*|\b(?:packages|docs|vendor|src|dist)\/[A-Za-z0-9._/-]+|\.[a-z0-9_-]+\/[A-Za-z0-9._/-]+|\b(?:AGENTS|CLAUDE|GEMINI|CODEX|SKILL|README|NOTICE|LICENSE)\.(?:md|mdc|json|ts|js|mjs)\b)/g,
  /^(?:- )?(?:Style: (?:caveman|ponytail|caveman \+ ponytail) (?:-|\u2014|:)|Voice: caveman-micro\.) [^\n]+/gm,
  /^#{1,6}[ \t]+[^\n]+/gm,
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g,
  /\b[a-z][a-z0-9]*(?:(?:_[a-z0-9]+)+|(?:\.[a-z][a-z0-9_]*)+|(?::[a-z0-9_-]+)+)\b/g,
  /(?:~?\d+(?:\.\d+)?(?:\s*(?:s|ms|KiB|MiB|KB|MB|bytes?|B|%))?|\bv\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\b)/g,
  /\b(?:not|never|no|none|neither|nor|only|except|without|unless|cannot|can't|won't|don't|doesn't|didn't|shouldn't|mustn't|isn't|aren't|wasn't|weren't)\b/gi,
];

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

export function estimateTokenCount(bytes: number): number {
  return bytes <= 0 ? 0 : Math.ceil(bytes / 4);
}

export function formatByteCount(bytes: number): string {
  return `${BYTE_FORMATTER.format(bytes)} B`;
}

export function formatTokenCount(tokens: number): string {
  return BYTE_FORMATTER.format(tokens);
}

/**
 * Partition decisions into the 4 governance lanes:
 * `proposed`, `conflict`, `active`, and `drift` (`rule_kind === "policy_drift"`).
 * Retired decisions are excluded from the active governance lanes.
 */
export function partitionDecisionColumns(
  decisions: ReadonlyArray<BatesDecision>,
): DecisionColumnBuckets {
  const proposed: BatesDecision[] = [];
  const conflict: BatesDecision[] = [];
  const active: BatesDecision[] = [];
  const drift: BatesDecision[] = [];

  decisions.forEach((decision) => {
    if (decision.status === "retired") {
      return;
    }
    if (decision.status === "conflict") {
      conflict.push(decision);
      return;
    }
    if (decision.rule_kind === "policy_drift") {
      drift.push(decision);
      return;
    }
    if (decision.status === "active") {
      active.push(decision);
      return;
    }
    if (decision.status === "proposed") {
      proposed.push(decision);
    }
  });

  return { proposed, conflict, active, drift };
}

export function countRetiredDecisions(decisions: ReadonlyArray<BatesDecision>): number {
  return decisions.filter((decision) => decision.status === "retired").length;
}

export function getPendingDecisions(
  decisions: ReadonlyArray<BatesDecision>,
): ReadonlyArray<BatesDecision> {
  return decisions.filter(
    (decision) => decision.status === "proposed" || decision.status === "conflict",
  );
}

export function countPendingDecisions(
  decisions: ReadonlyArray<BatesDecision>,
): PendingDecisionCounts {
  const pending = getPendingDecisions(decisions);
  let proposed = 0;
  let conflict = 0;
  let globalOrRepoBlockers = 0;

  pending.forEach((decision) => {
    if (decision.status === "conflict") {
      conflict += 1;
    } else {
      proposed += 1;
    }
    if (decision.scope === "global" || decision.scope === "repo") {
      globalOrRepoBlockers += 1;
    }
  });

  return {
    total: pending.length,
    proposed,
    conflict,
    globalOrRepoBlockers,
  };
}

export function canApproveDecision(
  decision: BatesDecision,
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (decision.status === "conflict") {
    return {
      allowed: false,
      reason: `Unresolved conflict with ${decision.conflicts_with_id ?? "active rule"}.`,
    };
  }
  if (decision.status === "active") {
    return {
      allowed: false,
      reason: "Decision is already active.",
    };
  }
  if (decision.status === "retired") {
    return {
      allowed: false,
      reason: "Retired decisions cannot be approved.",
    };
  }
  return { allowed: true };
}

/**
 * Compute Codex instruction byte budget utilization against the 32 KiB (32768 B) limit.
 * Severity becomes `warning` above 85% and `exceeded` above 100%.
 */
export function computeCodexBudgetMetrics(
  bytesUsed: number,
  budgetBytes: number = DEFAULT_CODEX_BUDGET_BYTES,
): CodexBudgetMetrics {
  const safeBudget =
    Number.isFinite(budgetBytes) && budgetBytes > 0
      ? Math.floor(budgetBytes)
      : DEFAULT_CODEX_BUDGET_BYTES;
  const safeUsed = Number.isFinite(bytesUsed) && bytesUsed >= 0 ? Math.floor(bytesUsed) : 0;

  const percentUsed = (safeUsed / safeBudget) * 100;
  const barPercent = Math.min(100, Math.max(0, percentUsed));
  const remainingBytes = safeBudget - safeUsed;

  let severity: BudgetSeverity = "nominal";
  if (percentUsed > CODEX_BUDGET_EXCEEDED_PERCENT) {
    severity = "exceeded";
  } else if (percentUsed > CODEX_BUDGET_WARNING_PERCENT) {
    severity = "warning";
  }

  return {
    bytesUsed: safeUsed,
    budgetBytes: safeBudget,
    remainingBytes,
    percentUsed,
    barPercent,
    severity,
    formattedUsed: formatByteCount(safeUsed),
    formattedBudget: formatByteCount(safeBudget),
  };
}

/** Return true when a non-retired decision's `review_after` timestamp has elapsed. */
export function isDecisionStale(decision: BatesDecision, nowMs: number): boolean {
  if (decision.status === "retired" || decision.review_after === null) {
    return false;
  }
  const reviewAfterMs = Date.parse(decision.review_after);
  if (Number.isNaN(reviewAfterMs)) {
    return false;
  }
  return reviewAfterMs <= nowMs;
}

export function formatRuleStatement(decision: BatesDecision): string {
  const scopeLabel =
    decision.scope_target !== null && decision.scope_target.trim().length > 0
      ? `${decision.scope}:${decision.scope_target.trim()}`
      : decision.scope;

  return `[${scopeLabel}] ${decision.rule_kind} ${decision.rule_key} = ${decision.rule_value}`;
}

export function truncateDigest(hash: string | null | undefined): string {
  if (!hash) return "unknown";
  if (hash.length <= 16) return hash;
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

export function resolveInstructionStyleFromDecisions(
  decisions: ReadonlyArray<BatesDecision>,
): InstructionCompressionStyle {
  const matching = decisions
    .filter(
      (decision) =>
        decision.status === "active" &&
        INSTRUCTION_STYLE_KEYS.has(decision.rule_key.trim().toLowerCase()),
    )
    .toSorted((a, b) => {
      const keyPrefA = a.rule_key.trim().toLowerCase() === "bates:instruction_style" ? 0 : 1;
      const keyPrefB = b.rule_key.trim().toLowerCase() === "bates:instruction_style" ? 0 : 1;
      if (keyPrefA !== keyPrefB) return keyPrefA - keyPrefB;
      const scopeDiff = SCOPE_SPECIFICITY_ORDER[a.scope] - SCOPE_SPECIFICITY_ORDER[b.scope];
      if (scopeDiff !== 0) return scopeDiff;
      return compareAscii(a.id, b.id);
    });

  for (const decision of matching) {
    const val = decision.rule_value.trim().toLowerCase();
    if ((INSTRUCTION_COMPRESSION_STYLES as readonly string[]).includes(val)) {
      return val as InstructionCompressionStyle;
    }
  }
  return "both";
}

function collapseInlineText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\s+/g, " ").trim();
}

function formatAgentsPreviewBullet(decision: BatesDecision): string {
  const title = collapseInlineText(decision.title);
  const kind = collapseInlineText(decision.rule_kind);
  const key = collapseInlineText(decision.rule_key);
  const value = collapseInlineText(decision.rule_value);
  const target =
    decision.scope_target !== null && decision.scope_target.length > 0
      ? ` [${collapseInlineText(decision.scope_target)}]`
      : "";
  const normalizedRationale = collapseInlineText(decision.rationale);
  const clippedRationale =
    normalizedRationale.length > 120
      ? `${normalizedRationale.slice(0, 117).trimEnd()}... ([details](docs/decisions/${decision.id}.md))`
      : normalizedRationale;
  const suffix = clippedRationale.length > 0 ? `: ${clippedRationale}` : "";

  return `- **${title}**${target} (\`${kind}\` \`${key}\` = \`${value}\`)${suffix}`;
}

function protectPattern(segments: ReadonlyArray<Segment>, pattern: RegExp): Segment[] {
  const next: Segment[] = [];
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;

  segments.forEach((seg) => {
    if (seg.protected) {
      next.push(seg);
      return;
    }
    const re = new RegExp(pattern.source, flags);
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(seg.text)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (match.index > lastIndex) {
        next.push({ protected: false, text: seg.text.slice(lastIndex, match.index) });
      }
      next.push({ protected: true, text: match[0] });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < seg.text.length) {
      next.push({ protected: false, text: seg.text.slice(lastIndex) });
    }
  });

  return next;
}

function tokenizeProtectedSpans(markdown: string): Segment[] {
  let segments: Segment[] = [
    { protected: false, text: markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n") },
  ];
  PROTECTED_PATTERNS.forEach((pattern) => {
    segments = protectPattern(segments, pattern);
  });
  return segments;
}

function compressProseSegment(
  rawText: string,
  style: Exclude<InstructionCompressionStyle, "off">,
): string {
  let text = rawText;

  if (style === "ponytail" || style === "both") {
    text = text
      .replace(
        /,?[ \t]*\b(?:if needed in the future|for future extensibility|for future use|just to be safe|just in case|if applicable|where applicable|when appropriate|where appropriate)\b,?/gi,
        "",
      )
      .replace(
        /\b(?:as a best practice|to be extra safe|for clarity and maintainability),?[ \t]*/gi,
        "",
      )
      .replace(
        /\b(?:feel free to|it is recommended that you|it is recommended to|it is best to|you may want to)[ \t]+/gi,
        "",
      );
  }

  if (style === "caveman" || style === "both") {
    text = text
      .replace(/\bin order to\b/gi, "to")
      .replace(/\bprior to\b/gi, "before")
      .replace(/\bsubsequent to\b/gi, "after")
      .replace(/\bmake sure (?:that|to)\b/gi, "ensure")
      .replace(/\bas well as\b/gi, "and")
      .replace(/\butiliz(e|es|ed|ing)\b/gi, (_m, suffix: string) => `us${suffix.toLowerCase()}`)
      .replace(/\brepositories\b/gi, "repos")
      .replace(/\brepository\b/gi, "repo")
      .replace(/\bdocumentation\b/gi, "docs")
      .replace(/\bconfiguration\b/gi, "config")
      .replace(
        /\b(?:please note that|keep in mind that|it is important to|you should|please)[ \t]+/gi,
        "",
      )
      .replace(/(?:^|(?<=[\s([:"'*-]|_))(?<![A-Za-z0-9])(?:the|an)[ \t]+(?=[A-Za-z0-9`"'_*])/gi, "")
      .replace(
        /(?:^|(?<=[\s([:"'*-]|_))(?<![A-Za-z0-9])a[ \t]+(?!(?:few|little|bit|lot)\b)(?=[A-Za-z0-9`"'_*])/gi,
        "",
      );
  }

  return text
    .replace(/([^ \t\n])[ \t]+([.,;:!?])/g, "$1$2")
    .replace(/,\s*,+/g, ",")
    .replace(/([^\n])[ \t]{2,}/g, "$1 ")
    .replace(/[ \t]+(?=\n)/g, "")
    .replace(/\n{3,}/g, "\n\n");
}

export function compressPreviewMarkdown(
  rawMarkdown: string,
  style: InstructionCompressionStyle,
  budgetBytes: number = DEFAULT_CODEX_BUDGET_BYTES,
): { readonly comparison: PolicyCompressionComparison; readonly markdown: string } {
  const rawBytes = utf8ByteLength(rawMarkdown);
  const estimatedRawTokens = estimateTokenCount(rawBytes);

  if (style === "off" || rawMarkdown.trim().length === 0) {
    return {
      markdown: rawMarkdown,
      comparison: {
        style,
        rawBytes,
        compressedBytes: rawBytes,
        savedBytes: 0,
        estimatedRawTokens,
        estimatedCompressedTokens: estimatedRawTokens,
        savedTokens: 0,
        savingsPercent: 0,
        bytesUsed: rawBytes,
        budgetBytes,
        overBudget: rawBytes > budgetBytes,
      },
    };
  }

  const segments = tokenizeProtectedSpans(rawMarkdown);
  let body = segments
    .map((seg) => (seg.protected ? seg.text : compressProseSegment(seg.text, style)))
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();

  const directives = STYLE_DIRECTIVES[style]
    .filter((line) => !body.includes(line))
    .map((line) => `- ${line}`);
  const markdown = directives.length > 0 ? `${body}\n${directives.join("\n")}\n` : `${body}\n`;

  const compressedBytes = utf8ByteLength(markdown);
  const estimatedCompressedTokens = estimateTokenCount(compressedBytes);
  const savedBytes = rawBytes - compressedBytes;
  const savedTokens = estimatedRawTokens - estimatedCompressedTokens;
  const savingsPercent = rawBytes > 0 ? Number(((savedBytes / rawBytes) * 100).toFixed(2)) : 0;

  return {
    markdown,
    comparison: {
      style,
      rawBytes,
      compressedBytes,
      savedBytes,
      estimatedRawTokens,
      estimatedCompressedTokens,
      savedTokens,
      savingsPercent,
      bytesUsed: compressedBytes,
      budgetBytes,
      overBudget: compressedBytes > budgetBytes,
    },
  };
}

/**
 * Compile active decisions into a deterministic `AGENTS.md` preview across all 4
 * compression styles (`off | caveman | ponytail | both`) with byte/token metrics.
 */
export function compileAgentsMarkdownPreview(
  decisions: ReadonlyArray<BatesDecision>,
  budgetBytes: number = DEFAULT_CODEX_BUDGET_BYTES,
): AgentsPreviewResult {
  const active = decisions
    .filter((decision) => decision.status === "active")
    .toSorted((a, b) => {
      const scopeDiff = SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope];
      if (scopeDiff !== 0) return scopeDiff;
      const targetDiff = compareAscii(a.scope_target ?? "", b.scope_target ?? "");
      if (targetDiff !== 0) return targetDiff;
      const keyDiff = compareAscii(a.rule_key, b.rule_key);
      if (keyDiff !== 0) return keyDiff;
      return compareAscii(a.id, b.id);
    });

  const lines: string[] = [
    "<!-- bates:generated preview -->",
    "> Generated by Bates Policy Compiler; edit via Decisions board.",
    "",
    "# AGENTS.md",
    "",
  ];

  if (active.length === 0) {
    lines.push("_No active policy decisions._");
  } else {
    const scopes: ReadonlyArray<BatesDecisionScope> = ["global", "repo", "department", "model"];
    scopes.forEach((scope) => {
      const group = active.filter((decision) => decision.scope === scope);
      if (group.length === 0) return;
      lines.push(`## ${SCOPE_HEADINGS[scope]}`, "");
      group.forEach((decision) => {
        lines.push(formatAgentsPreviewBullet(decision));
      });
      lines.push("");
    });
  }

  const rawMarkdown = `${lines.join("\n").trimEnd()}\n`;
  const activeStyle = resolveInstructionStyleFromDecisions(active);

  const offEntry = compressPreviewMarkdown(rawMarkdown, "off", budgetBytes);
  const cavemanEntry = compressPreviewMarkdown(rawMarkdown, "caveman", budgetBytes);
  const ponytailEntry = compressPreviewMarkdown(rawMarkdown, "ponytail", budgetBytes);
  const bothEntry = compressPreviewMarkdown(rawMarkdown, "both", budgetBytes);

  const markdownByStyle: Record<InstructionCompressionStyle, string> = {
    off: offEntry.markdown,
    caveman: cavemanEntry.markdown,
    ponytail: ponytailEntry.markdown,
    both: bothEntry.markdown,
  };

  const comparisons: ReadonlyArray<PolicyCompressionComparison> = [
    offEntry.comparison,
    cavemanEntry.comparison,
    ponytailEntry.comparison,
    bothEntry.comparison,
  ];

  const activeMetrics =
    comparisons.find((entry) => entry.style === activeStyle) ?? offEntry.comparison;

  return {
    telemetry: {
      style: activeStyle,
      rawBytes: activeMetrics.rawBytes,
      compressedBytes: activeMetrics.compressedBytes,
      savedBytes: activeMetrics.savedBytes,
      estimatedRawTokens: activeMetrics.estimatedRawTokens,
      estimatedCompressedTokens: activeMetrics.estimatedCompressedTokens,
      savedTokens: activeMetrics.savedTokens,
      savingsPercent: activeMetrics.savingsPercent,
      comparisons,
    },
    markdownByStyle,
  };
}
