// oxlint-disable effecttsgo/node-builtin-import -- synchronous policy compilation and harness file sync outside Effect
import type { BatesDecision, BatesDecisionScope } from "@t3tools/contracts/bates";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  compressInstructionMarkdown,
  estimateTokenCount,
  resolveInstructionCompressionStyle,
  type InstructionCompressionResult,
  type InstructionCompressionStyle,
} from "./compressor.ts";
import { policyDeniedError, validationError } from "./errors.ts";

/** Hard Codex instruction byte cap (32 KiB) enforced on compiled instruction files. */
export const DEFAULT_CODEX_BUDGET_BYTES = 32 * 1024;

export const POLICY_FILE_NAMES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;
export type PolicyFileName = (typeof POLICY_FILE_NAMES)[number];

export const AGENT_DOT_FOLDERS = [".claude", ".gemini", ".codex", ".cursor", ".agents"] as const;
export type AgentDotFolder = (typeof AGENT_DOT_FOLDERS)[number];

export const ROOT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "CODEX.md"] as const;
export type RootInstructionFile = (typeof ROOT_INSTRUCTION_FILES)[number];

export type AgentInstructionTargetKind = "full" | "shim" | "cursor_mdc";

export interface AgentInstructionTarget {
  readonly dotFolder: AgentDotFolder;
  readonly relPath: string;
  readonly absPath: string;
  readonly kind: AgentInstructionTargetKind;
  readonly exists: boolean;
  readonly hasManagedBlock: boolean;
}

export interface DetectedAgentWorkspace {
  readonly rootDir: string;
  readonly inputWasFile: boolean;
  readonly detectedDotFolders: AgentDotFolder[];
  readonly existingFiles: RootInstructionFile[];
  readonly targets: AgentInstructionTarget[];
}

export const BATES_BLOCK_BEGIN = "<!-- bates:begin -->";
export const BATES_BLOCK_END = "<!-- bates:end -->";
export const LEGACY_BUREAUHAUS_BLOCK_BEGIN = "<!-- bureauhaus:begin -->";
export const LEGACY_BUREAUHAUS_BLOCK_END = "<!-- bureauhaus:end -->";

const LEGACY_CURSOR_MDC_FRONTMATTER_DESC =
  "description: Bureauhaus Agent Operating Contract & Active Policy";
const CURSOR_MDC_FRONTMATTER_DESC = "description: Bates Agent Operating Contract & Active Policy";
const CURSOR_MDC_FRONTMATTER = `---\n${CURSOR_MDC_FRONTMATTER_DESC}\nalwaysApply: true\n---\n\n`;

const PROJECT_ROOT_MARKERS = [".git", ".bates", ".bureauhaus", "package.json"] as const;
const MAX_PROJECT_ROOT_SEARCH_LEVELS = 8;
const LEGACY_CURSOR_MDC_REL_PATH = ".cursor/rules/bureauhaus.mdc";

const DOT_FOLDER_TARGETS: ReadonlyArray<{
  readonly dotFolder: AgentDotFolder;
  readonly relPath: string;
  readonly kind: AgentInstructionTargetKind;
}> = [
  { dotFolder: ".claude", relPath: ".claude/CLAUDE.md", kind: "shim" },
  { dotFolder: ".gemini", relPath: ".gemini/GEMINI.md", kind: "shim" },
  { dotFolder: ".codex", relPath: ".codex/AGENTS.md", kind: "full" },
  { dotFolder: ".cursor", relPath: ".cursor/rules/bates.mdc", kind: "cursor_mdc" },
  { dotFolder: ".agents", relPath: ".agents/AGENTS.md", kind: "full" },
];

const FULL_POLICY_TARGETS = new Set<string>([
  "AGENTS.md",
  ".codex/AGENTS.md",
  ".agents/AGENTS.md",
  "CODEX.md",
]);

export interface CompileHarnessContractOptions {
  readonly harness?: string | undefined;
  readonly decisions?: ReadonlyArray<BatesDecision> | undefined;
  readonly compressionStyle?: InstructionCompressionStyle | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface SyncHarnessInstructionOptions {
  readonly harness?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly compressionStyle?: InstructionCompressionStyle | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface SyncHarnessInstructionResult {
  readonly updatedFiles: string[];
  readonly harness: string;
  readonly bytesByFile: Record<string, number>;
  readonly rootDir: string;
  readonly detectedDotFolders: AgentDotFolder[];
  readonly detectedFiles: RootInstructionFile[];
}

export interface CompilePolicyOptions {
  readonly maxBytes?: number | undefined;
  readonly boardName?: string | undefined;
  readonly detailedRationaleThreshold?: number | undefined;
  readonly compressionStyle?: InstructionCompressionStyle | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface CompiledPolicyFiles {
  readonly "AGENTS.md": string;
  readonly "CLAUDE.md": string;
  readonly "GEMINI.md": string;
}

export type CompiledFileCompressionMetrics = Omit<InstructionCompressionResult, "markdown">;

export interface CompiledPolicyCompressionTelemetry {
  readonly style: InstructionCompressionStyle;
  readonly byFile: Record<PolicyFileName, CompiledFileCompressionMetrics>;
  readonly totalRawBytes: number;
  readonly totalCompressedBytes: number;
  readonly totalSavedBytes: number;
  readonly totalEstimatedRawTokens: number;
  readonly totalEstimatedCompressedTokens: number;
  readonly totalSavedTokens: number;
  readonly savingsPercent: number;
}

export interface CompiledPolicyBundle {
  readonly files: CompiledPolicyFiles;
  readonly hashes: Record<PolicyFileName, string>;
  readonly bytesUsed: number;
  readonly budgetBytes: number;
  readonly decisionIds: string[];
  readonly compression: CompiledPolicyCompressionTelemetry;
}

const SCOPE_ORDER: Readonly<Record<BatesDecisionScope, number>> = {
  global: 0,
  repo: 1,
  department: 2,
  model: 3,
};

const SCOPE_HEADINGS: Readonly<Record<BatesDecisionScope, string>> = {
  global: "Global Policy",
  repo: "Repository Rules",
  department: "Department Rules",
  model: "Model Rules",
};

const DEFAULT_DETAILED_RATIONALE_THRESHOLD = 120;
const MAX_SHIM_GLOBAL_INVARIANTS = 12;

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function readPotetoEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const primary = env["BATES_POTETO_MODE"];
  if (primary !== undefined && primary.trim().length > 0) {
    return primary;
  }
  const legacy = env["BUREAUHAUS_POTETO_MODE"];
  if (legacy !== undefined && legacy.trim().length > 0) {
    return legacy;
  }
  return undefined;
}

export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function sha256Hex(content: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

function compareDecisionsDeterministically(a: BatesDecision, b: BatesDecision): number {
  const scopeDiff = SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope];
  if (scopeDiff !== 0) {
    return scopeDiff;
  }
  const targetDiff = compareStrings(a.scope_target ?? "", b.scope_target ?? "");
  if (targetDiff !== 0) {
    return targetDiff;
  }
  const keyDiff = compareStrings(a.rule_key, b.rule_key);
  if (keyDiff !== 0) {
    return keyDiff;
  }
  return compareStrings(a.id, b.id);
}

function collapseInlineText(text: string): string {
  return normalizeLf(text).replace(/\s+/g, " ").trim();
}

function formatRationaleSegment(
  decision: BatesDecision,
  threshold: number,
): { summary: string; linkOut: string } {
  const normalized = normalizeLf(decision.rationale).trim();
  if (normalized.length === 0) {
    return { summary: "", linkOut: "" };
  }

  const isDetailed = normalized.includes("\n") || normalized.length > threshold;
  if (!isDetailed) {
    return { summary: collapseInlineText(normalized), linkOut: "" };
  }

  const firstLine = collapseInlineText(normalized.split("\n")[0] ?? normalized);
  const clipped =
    firstLine.length > threshold
      ? `${firstLine.slice(0, Math.max(1, threshold - 3)).trimEnd()}...`
      : firstLine;

  return {
    summary: clipped,
    linkOut: ` ([details](docs/decisions/${decision.id}.md))`,
  };
}

function isProseRuleValue(value: string): boolean {
  return value.trim().split(/\s+/).length >= 3;
}

function normalizeDedupText(text: string): string {
  return text
    .replace(/\.{3}$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function textCovers(container: string, candidate: string): boolean {
  const normContainer = normalizeDedupText(container);
  const normCandidate = normalizeDedupText(candidate);
  if (normContainer.length === 0 || normCandidate.length === 0) {
    return false;
  }
  return (
    normContainer === normCandidate ||
    normContainer.startsWith(normCandidate) ||
    normContainer.includes(normCandidate)
  );
}

function joinProseSegments(parts: ReadonlyArray<string>): string {
  let result = "";
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (result.length === 0) {
      result = trimmed;
      continue;
    }
    result += /[.!?]$/.test(result) ? ` ${trimmed}` : `. ${trimmed}`;
  }
  return result;
}

function formatDecisionBullet(decision: BatesDecision, threshold: number, compact = false): string {
  const title = collapseInlineText(decision.title);
  const kind = collapseInlineText(decision.rule_kind);
  const key = collapseInlineText(decision.rule_key);
  const value = collapseInlineText(decision.rule_value);
  const target =
    decision.scope_target !== null && decision.scope_target.length > 0
      ? ` [${collapseInlineText(decision.scope_target)}]`
      : "";

  const { summary, linkOut } = formatRationaleSegment(decision, threshold);
  if (!compact) {
    const rationaleSuffix = summary.length > 0 ? `: ${summary}` : "";
    return `- **${title}**${target} (\`${kind}\` \`${key}\` = \`${value}\`)${rationaleSuffix}${linkOut}`;
  }

  const proseValue = isProseRuleValue(value);
  const metaParts: string[] = [];
  if (kind !== "project_decision") {
    metaParts.push(`\`${kind}\``);
  }
  metaParts.push(proseValue ? `\`${key}\`` : `\`${key}\`=\`${value}\``);
  const meta = `(${metaParts.join(" ")})`;

  let headline = title;
  const bodyParts: string[] = [];

  if (proseValue) {
    if (textCovers(value, title)) {
      headline = value;
    } else if (!textCovers(title, value)) {
      bodyParts.push(value);
    }
  }

  if (
    summary.length > 0 &&
    !textCovers(headline, summary) &&
    !(proseValue && textCovers(value, summary))
  ) {
    bodyParts.push(summary);
  }

  const body = joinProseSegments(bodyParts);
  const bodySuffix = body.length > 0 ? `: ${body}` : "";
  return `- **${headline}**${target} ${meta}${bodySuffix}${linkOut}`;
}

function buildCompressionMetricsAgainstBaseline(
  rawBody: string,
  compressed: InstructionCompressionResult,
): CompiledFileCompressionMetrics {
  const rawBytes = Buffer.byteLength(rawBody, "utf8");
  const estimatedRawTokens = estimateTokenCount(rawBody);
  const savedBytes = rawBytes - compressed.compressedBytes;
  const savedTokens = estimatedRawTokens - compressed.estimatedCompressedTokens;
  const savingsPercent = rawBytes > 0 ? Number(((savedBytes / rawBytes) * 100).toFixed(2)) : 0;

  return {
    style: compressed.style,
    rawBytes,
    compressedBytes: compressed.compressedBytes,
    estimatedRawTokens,
    estimatedCompressedTokens: compressed.estimatedCompressedTokens,
    savedBytes,
    savedTokens,
    savingsPercent,
  };
}

function wrapWithGeneratedHeader(body: string, decisionIds: ReadonlyArray<string>): string {
  const normalizedBody = normalizeLf(body);
  const contentSha256 = sha256Hex(normalizedBody);
  const decisionsAttr = decisionIds.join(",");
  return `<!-- bates:generated sha256=${contentSha256} decisions=${decisionsAttr} -->\n${normalizedBody}`;
}

function buildAgentsMarkdownBody(
  sortedDecisions: ReadonlyArray<BatesDecision>,
  boardName: string | undefined,
  rationaleThreshold: number,
  compact: boolean,
): string {
  const lines: string[] = [
    compact
      ? "> Generated by Bates Policy Compiler; edit via Decisions board. Skill: `.agents/skills/bates/SKILL.md` (`propose`/`ask`/`finish`; groups: `board_snapshot.groups`/`create_group`)."
      : "> Generated by Bates Policy Compiler; edit via Decisions board. Workflow: `.agents/skills/bates/SKILL.md` (`propose`/`ask`/`finish`; assign workstream groups via `board_snapshot.groups` / `create_group`).",
    "",
    boardName !== undefined && boardName.trim().length > 0
      ? `# AGENTS.md - ${collapseInlineText(boardName)}`
      : "# AGENTS.md",
    "",
  ];

  if (sortedDecisions.length === 0) {
    lines.push("_No active policy decisions._");
    return `${lines.join("\n")}\n`;
  }

  const byScope = new Map<BatesDecisionScope, BatesDecision[]>([
    ["global", []],
    ["repo", []],
    ["department", []],
    ["model", []],
  ]);

  for (const decision of sortedDecisions) {
    byScope.get(decision.scope)?.push(decision);
  }

  const scopes: ReadonlyArray<BatesDecisionScope> = ["global", "repo", "department", "model"];
  for (const scope of scopes) {
    const group = byScope.get(scope) ?? [];
    if (group.length === 0) {
      continue;
    }
    lines.push(`## ${SCOPE_HEADINGS[scope]}`, "");
    for (const decision of group) {
      lines.push(formatDecisionBullet(decision, rationaleThreshold, compact));
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function renderAgentsMarkdown(
  sortedDecisions: ReadonlyArray<BatesDecision>,
  boardName: string | undefined,
  rationaleThreshold: number,
  style: InstructionCompressionStyle,
): { content: string; compression: CompiledFileCompressionMetrics } {
  const decisionIds = sortedDecisions.map((d) => d.id);
  const rawBody = buildAgentsMarkdownBody(sortedDecisions, boardName, rationaleThreshold, false);
  const sourceBody =
    style === "off"
      ? rawBody
      : buildAgentsMarkdownBody(sortedDecisions, boardName, rationaleThreshold, true);
  const compressed = compressInstructionMarkdown(sourceBody, style);
  return {
    content: wrapWithGeneratedHeader(compressed.markdown, decisionIds),
    compression: buildCompressionMetricsAgainstBaseline(rawBody, compressed),
  };
}

function buildToolShimBody(
  toolLabel: "CLAUDE.md" | "GEMINI.md",
  globalDecisions: ReadonlyArray<BatesDecision>,
  rationaleThreshold: number,
  compact: boolean,
): string {
  const lines: string[] = [
    compact
      ? "> Generated by Bates Policy Compiler; edit via Decisions board. Skill: `.agents/skills/bates/SKILL.md` (`propose`/`ask`/`finish`; groups: `board_snapshot.groups`/`create_group`)."
      : "> Generated by Bates Policy Compiler; edit via Decisions board. Workflow: `.agents/skills/bates/SKILL.md` (`propose`/`ask`/`finish`; assign workstream groups via `board_snapshot.groups` / `create_group`).",
    "",
    `# ${toolLabel}`,
    "",
    compact
      ? "Canonical rules live in [`AGENTS.md`](./AGENTS.md)."
      : "Canonical agent instructions live in [`AGENTS.md`](./AGENTS.md). Follow all scoped rules defined there.",
    "",
    "## Top Global Invariants",
    "",
  ];

  if (globalDecisions.length === 0) {
    lines.push("_No active global invariants; see `AGENTS.md` for scoped rules._");
  } else {
    const topGlobals = globalDecisions.slice(0, MAX_SHIM_GLOBAL_INVARIANTS);
    for (const decision of topGlobals) {
      lines.push(formatDecisionBullet(decision, rationaleThreshold, compact));
    }
    if (globalDecisions.length > topGlobals.length) {
      const remaining = globalDecisions.length - topGlobals.length;
      lines.push(`- _And ${remaining} more global rule(s) in \`AGENTS.md\`._`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function renderToolShim(
  toolLabel: "CLAUDE.md" | "GEMINI.md",
  globalDecisions: ReadonlyArray<BatesDecision>,
  allDecisionIds: ReadonlyArray<string>,
  rationaleThreshold: number,
  style: InstructionCompressionStyle,
): { content: string; compression: CompiledFileCompressionMetrics } {
  const rawBody = buildToolShimBody(toolLabel, globalDecisions, rationaleThreshold, false);
  const sourceBody =
    style === "off"
      ? rawBody
      : buildToolShimBody(toolLabel, globalDecisions, rationaleThreshold, true);
  const compressed = compressInstructionMarkdown(sourceBody, style, { appendDirectives: false });
  return {
    content: wrapWithGeneratedHeader(compressed.markdown, allDecisionIds),
    compression: buildCompressionMetricsAgainstBaseline(rawBody, compressed),
  };
}

/**
 * Compile active `BatesDecision` records into deterministic, LF-normalized
 * `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` policy files, failing closed with
 * `POLICY_DENIED` if compiled `AGENTS.md` exceeds `maxBytes`.
 */
export function compilePolicyFiles(
  activeDecisions: ReadonlyArray<BatesDecision>,
  options: CompilePolicyOptions = {},
): CompiledPolicyBundle {
  const budgetBytes = options.maxBytes ?? DEFAULT_CODEX_BUDGET_BYTES;
  if (!Number.isInteger(budgetBytes) || budgetBytes <= 0) {
    throw validationError("maxBytes must be a positive integer", {
      max_bytes: budgetBytes,
    });
  }

  const rationaleThreshold =
    options.detailedRationaleThreshold ?? DEFAULT_DETAILED_RATIONALE_THRESHOLD;

  const sortedDecisions = activeDecisions
    .filter((decision) => decision.status === "active")
    .sort(compareDecisionsDeterministically);

  const compressionStyle = resolveInstructionCompressionStyle(
    sortedDecisions,
    options.compressionStyle,
    options.env,
  );

  const decisionIds = sortedDecisions.map((decision) => decision.id);
  const globalDecisions = sortedDecisions.filter((decision) => decision.scope === "global");

  const renderedAgents = renderAgentsMarkdown(
    sortedDecisions,
    options.boardName,
    rationaleThreshold,
    compressionStyle,
  );
  const agentsMd = renderedAgents.content;
  const bytesUsed = Buffer.byteLength(agentsMd, "utf8");

  if (bytesUsed > budgetBytes) {
    throw policyDeniedError(
      `Compiled AGENTS.md exceeds budget (${bytesUsed} > ${budgetBytes} bytes)`,
      {
        file: "AGENTS.md",
        bytes_used: bytesUsed,
        budget_bytes: budgetBytes,
        decision_count: sortedDecisions.length,
      },
    );
  }

  const renderedClaude = renderToolShim(
    "CLAUDE.md",
    globalDecisions,
    decisionIds,
    rationaleThreshold,
    compressionStyle,
  );
  const renderedGemini = renderToolShim(
    "GEMINI.md",
    globalDecisions,
    decisionIds,
    rationaleThreshold,
    compressionStyle,
  );
  const claudeMd = renderedClaude.content;
  const geminiMd = renderedGemini.content;

  const files: CompiledPolicyFiles = {
    "AGENTS.md": agentsMd,
    "CLAUDE.md": claudeMd,
    "GEMINI.md": geminiMd,
  };

  const hashes: Record<PolicyFileName, string> = {
    "AGENTS.md": sha256Hex(Buffer.from(agentsMd, "utf8")),
    "CLAUDE.md": sha256Hex(Buffer.from(claudeMd, "utf8")),
    "GEMINI.md": sha256Hex(Buffer.from(geminiMd, "utf8")),
  };

  const byFile: Record<PolicyFileName, CompiledFileCompressionMetrics> = {
    "AGENTS.md": renderedAgents.compression,
    "CLAUDE.md": renderedClaude.compression,
    "GEMINI.md": renderedGemini.compression,
  };
  const metricList = [byFile["AGENTS.md"], byFile["CLAUDE.md"], byFile["GEMINI.md"]];
  const totalRawBytes = metricList.reduce((sum, m) => sum + m.rawBytes, 0);
  const totalCompressedBytes = metricList.reduce((sum, m) => sum + m.compressedBytes, 0);
  const totalSavedBytes = totalRawBytes - totalCompressedBytes;
  const totalEstimatedRawTokens = metricList.reduce((sum, m) => sum + m.estimatedRawTokens, 0);
  const totalEstimatedCompressedTokens = metricList.reduce(
    (sum, m) => sum + m.estimatedCompressedTokens,
    0,
  );
  const totalSavedTokens = totalEstimatedRawTokens - totalEstimatedCompressedTokens;
  const savingsPercent =
    totalRawBytes > 0 ? Number(((totalSavedBytes / totalRawBytes) * 100).toFixed(2)) : 0;

  return {
    files,
    hashes,
    bytesUsed,
    budgetBytes,
    decisionIds,
    compression: {
      style: compressionStyle,
      byFile,
      totalRawBytes,
      totalCompressedBytes,
      totalSavedBytes,
      totalEstimatedRawTokens,
      totalEstimatedCompressedTokens,
      totalSavedTokens,
      savingsPercent,
    },
  };
}

function isDecisionArray(
  value: ReadonlyArray<BatesDecision> | CompileHarnessContractOptions | undefined,
): value is ReadonlyArray<BatesDecision> {
  return Array.isArray(value);
}

/**
 * Compile the universal Bates PM + `poteto-mode` cheap-tier subagent operating contract
 * into concise Markdown for MCP instructions and managed harness files.
 */
export function compileHarnessContractMarkdown(options?: CompileHarnessContractOptions): string;
export function compileHarnessContractMarkdown(
  decisions: ReadonlyArray<BatesDecision>,
  options?: Omit<CompileHarnessContractOptions, "decisions">,
): string;
export function compileHarnessContractMarkdown(
  decisionsOrOptions?: ReadonlyArray<BatesDecision> | CompileHarnessContractOptions,
  maybeOptions?: Omit<CompileHarnessContractOptions, "decisions">,
): string {
  const options: CompileHarnessContractOptions = isDecisionArray(decisionsOrOptions)
    ? { ...maybeOptions, decisions: decisionsOrOptions }
    : (decisionsOrOptions ?? {});

  const harnessLabel =
    options.harness !== undefined && options.harness.trim().length > 0
      ? collapseInlineText(options.harness)
      : undefined;
  const compressionStyle = resolveInstructionCompressionStyle(
    options.decisions,
    options.compressionStyle,
    options.env,
  );

  const potetoEnabled = readPotetoEnv(options.env) !== "0";

  const lines: string[] =
    compressionStyle === "off"
      ? [
          "## Bates Agent Operating Contract",
          "",
          ...(harnessLabel !== undefined ? [`- **Active Harness:** \`${harnessLabel}\``] : []),
          '- PM (`role: "pm"`): plan, delegate, track in Bates, verify read-only; never edit code.',
          '- Workers (`role: "subagent"`): use flash/flash_lite; pro/Neon for visual/3D/core only.',
          "- Concurrent workers: distinct stable agent_id, fresh session_id per run; alias separate from agent_model.",
          "- On `claim_task` pass a short first-name `display_name` once; keep separate from `agent_model`.",
          ...(potetoEnabled
            ? [
                '- Default poteto-mode: pstack_skill "poteto-mode", read SKILL.md, pass worker.md to poteto-agent.',
                "- poteto-agent: 1 scope, goal/change/check, how, principle-prove-it-works, exact counts, unslop.",
              ]
            : []),
          "- Track `create_task`, `claim_task`, `heartbeat`, `post_progress`, `complete_task` (`role`+`harness`) + `inbox` (`last_seen_seq`, `ack_card_version`).",
          "- Call `post_progress` (summary + `percent_complete`) at least every ~90 s and at each milestone; heartbeats alone show no progress.",
          "- Call `complete_task` directly unless `requires_approval` or review requested; else `request_review`, keep sending heartbeats, check `inbox.review_decision`/`pending_feedback_cards.review_verdict`. On denial revise and resubmit. On approval call `complete_task` with receipt.",
          "- PM: `release_task` (`force: true`) on stuck leases.",
          "- Check `pending_decisions` (`board_snapshot`/`next_task`); await approval.",
          "- Groups: check `board_snapshot.groups`, pass `group`/`group_id` on `create_task`/`propose_task`/`batch_propose` (or `create_group`/`b8s add-group`; avoid `Ungrouped`).",
          "- Set `summary` (`completion_summary`) on `complete_task`/`request_review`.",
          '- `work_state: "waiting_for_input"` while waiting, then `work_state: "working"`.',
          "- `bates` skill (`.agents/skills/bates/SKILL.md`): `propose`/`ask`/`finish`.",
          "- `_update` (`update_available`): offer `b8s update` on request.",
        ]
      : [
          "## Bates Agent Operating Contract",
          "",
          ...(harnessLabel !== undefined ? [`- **Active Harness:** \`${harnessLabel}\``] : []),
          '- PM (`role: "pm"`): plan/delegate/track, read-only verify; never edit code.',
          '- Workers (`role: "subagent"`): flash/flash_lite; pro/Neon visual/3D/core only.',
          "- Concurrent: distinct stable agent_id, fresh session_id/run; alias separate from agent_model.",
          "- On `claim_task` pass a short first-name `display_name` once; keep separate from `agent_model`.",
          ...(potetoEnabled
            ? [
                '- poteto-mode: pstack_skill "poteto-mode", SKILL.md, worker.md to poteto-agent (1 scope, goal/change/check, how, principle-prove-it-works, exact counts, unslop).',
              ]
            : []),
          "- Track `create_task`/`claim_task`/`heartbeat`/`post_progress`/`complete_task` (`role`+`harness`), `inbox` (`last_seen_seq`/`ack_card_version`).",
          "- Call `post_progress` (summary + `percent_complete`) at least every ~90 s and at each milestone; heartbeats alone show no progress.",
          "- Call `complete_task` directly unless `requires_approval`/review; else `request_review`, keep sending heartbeats, check `inbox.review_decision`/`pending_feedback_cards.review_verdict`. On denial revise and resubmit. On approval call `complete_task` with receipt.",
          "- PM: `release_task` (`force: true`) stuck leases; check `pending_decisions` (`board_snapshot`/`next_task`), await approval.",
          "- Groups: `board_snapshot.groups`, pass `group`/`group_id` on `create_task`/`propose_task`/`batch_propose` (`create_group`/`b8s add-group`; avoid `Ungrouped`).",
          '- `summary` (`completion_summary`) on `complete_task`/`request_review`; `work_state: "waiting_for_input"` waiting, else `work_state: "working"`.',
          "- `.agents/skills/bates/SKILL.md`: `propose`/`ask`/`finish`; `_update` (`update_available`): offer `b8s update`.",
        ];

  return compressInstructionMarkdown(`${lines.join("\n")}\n`, compressionStyle).markdown;
}

function renderManagedBlockBody(
  fileName: string,
  contractMd: string,
  decisions: ReadonlyArray<BatesDecision>,
  totalDecisionCount: number,
  rationaleThreshold: number,
  style: InstructionCompressionStyle,
): string {
  const decisionLines: string[] = [
    FULL_POLICY_TARGETS.has(fileName)
      ? "### Active Policy Decisions"
      : "### Active Global Invariants (see `AGENTS.md`)",
    "",
  ];

  if (totalDecisionCount === 0) {
    decisionLines.push("_No active policy decisions._");
  } else {
    const compact = style !== "off";
    for (const decision of decisions) {
      decisionLines.push(formatDecisionBullet(decision, rationaleThreshold, compact));
    }
    if (decisions.length < totalDecisionCount) {
      const remaining = totalDecisionCount - decisions.length;
      decisionLines.push(`- _And ${remaining} more active decision(s); query MCP \`get_policy\`._`);
    }
  }

  const compressedDecisions = compressInstructionMarkdown(decisionLines.join("\n"), style, {
    appendDirectives: false,
  }).markdown;

  return [BATES_BLOCK_BEGIN, contractMd.trimEnd(), "", compressedDecisions, BATES_BLOCK_END].join(
    "\n",
  );
}

function spliceManagedBlock(
  existingContent: string | null,
  managedBlock: string,
  fileName: string,
): string {
  if (existingContent === null) {
    return `${managedBlock}\n`;
  }

  const beginIdx = existingContent.indexOf(BATES_BLOCK_BEGIN);
  const endIdx = existingContent.indexOf(BATES_BLOCK_END);

  if ((beginIdx === -1) !== (endIdx === -1) || (beginIdx !== -1 && endIdx < beginIdx)) {
    throw validationError(`Malformed Bates managed block markers in ${fileName}`, {
      file: fileName,
    });
  }

  if (beginIdx !== -1) {
    const before = existingContent.slice(0, beginIdx);
    const after = existingContent.slice(endIdx + BATES_BLOCK_END.length);
    return `${before}${managedBlock}${after}`;
  }

  const legacyBeginIdx = existingContent.indexOf(LEGACY_BUREAUHAUS_BLOCK_BEGIN);
  const legacyEndIdx = existingContent.indexOf(LEGACY_BUREAUHAUS_BLOCK_END);

  if (
    (legacyBeginIdx === -1) !== (legacyEndIdx === -1) ||
    (legacyBeginIdx !== -1 && legacyEndIdx < legacyBeginIdx)
  ) {
    throw validationError(`Malformed legacy Bureauhaus managed block markers in ${fileName}`, {
      file: fileName,
    });
  }

  if (legacyBeginIdx !== -1) {
    const before = existingContent.slice(0, legacyBeginIdx);
    const after = existingContent.slice(legacyEndIdx + LEGACY_BUREAUHAUS_BLOCK_END.length);
    return `${before}${managedBlock}${after}`;
  }

  if (existingContent.length === 0) {
    return `${managedBlock}\n`;
  }
  const separator = existingContent.endsWith("\n\n")
    ? ""
    : existingContent.endsWith("\n")
      ? "\n"
      : "\n\n";
  return `${existingContent}${separator}${managedBlock}\n`;
}

function renderBoundedManagedContent(
  fileName: string,
  existingContent: string | null,
  contractMd: string,
  decisions: ReadonlyArray<BatesDecision>,
  budgetBytes: number,
  rationaleThreshold: number,
  style: InstructionCompressionStyle,
): string {
  const fullBlock = renderManagedBlockBody(
    fileName,
    contractMd,
    decisions,
    decisions.length,
    rationaleThreshold,
    style,
  );
  const fullContent = spliceManagedBlock(existingContent, fullBlock, fileName);
  if (Buffer.byteLength(fullContent, "utf8") <= budgetBytes) {
    return fullContent;
  }

  // Binary search the maximum prefix of decisions that keeps the whole file <= budgetBytes.
  let low = 0;
  let high = decisions.length;
  let bestContent: string | null = null;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const block = renderManagedBlockBody(
      fileName,
      contractMd,
      decisions.slice(0, mid),
      decisions.length,
      rationaleThreshold,
      style,
    );
    const candidate = spliceManagedBlock(existingContent, block, fileName);
    if (Buffer.byteLength(candidate, "utf8") <= budgetBytes) {
      bestContent = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (bestContent !== null) {
    return bestContent;
  }

  const minBlock = renderManagedBlockBody(
    fileName,
    contractMd,
    [],
    decisions.length,
    rationaleThreshold,
    style,
  );
  const minContent = spliceManagedBlock(existingContent, minBlock, fileName);
  const minBytes = Buffer.byteLength(minContent, "utf8");
  throw policyDeniedError(
    `${fileName} exceeds ${budgetBytes}-byte instruction cap (${minBytes} bytes) even after trimming decisions`,
    {
      file: fileName,
      bytes_used: minBytes,
      budget_bytes: budgetBytes,
    },
  );
}

function isExistingFile(absPath: string): boolean {
  try {
    return NodeFS.existsSync(absPath) && NodeFS.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isExistingDirectory(absPath: string): boolean {
  try {
    return NodeFS.existsSync(absPath) && NodeFS.statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

/** Resolve the project root directory from either a directory path or a file path inside it. */
export function resolveProjectRootFromInput(inputPath: string): {
  readonly rootDir: string;
  readonly inputWasFile: boolean;
} {
  const resolved = NodePath.resolve(inputPath);
  if (!isExistingFile(resolved)) {
    return { rootDir: resolved, inputWasFile: false };
  }

  const startDir = NodePath.dirname(resolved);
  let current = startDir;
  for (let level = 0; level <= MAX_PROJECT_ROOT_SEARCH_LEVELS; level += 1) {
    if (PROJECT_ROOT_MARKERS.some((marker) => NodeFS.existsSync(NodePath.join(current, marker)))) {
      return { rootDir: current, inputWasFile: true };
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return { rootDir: startDir, inputWasFile: true };
}

/** Inspect a project root for agent dot-folders and instruction files. */
export function detectAgentInstructionTargets(inputPath: string): DetectedAgentWorkspace {
  const { rootDir, inputWasFile } = resolveProjectRootFromInput(inputPath);

  const detectedDotFolders = AGENT_DOT_FOLDERS.filter((dotFolder) =>
    isExistingDirectory(NodePath.join(rootDir, dotFolder)),
  );
  const detectedDotFolderSet = new Set<AgentDotFolder>(detectedDotFolders);

  const existingFiles = ROOT_INSTRUCTION_FILES.filter((fileName) =>
    isExistingFile(NodePath.join(rootDir, fileName)),
  );

  const targets: AgentInstructionTarget[] = [];
  for (const mapping of DOT_FOLDER_TARGETS) {
    if (!detectedDotFolderSet.has(mapping.dotFolder)) {
      continue;
    }
    const absPath = NodePath.join(rootDir, ...mapping.relPath.split("/"));
    const exists = isExistingFile(absPath);
    let hasManagedBlock = false;
    if (exists) {
      const content = NodeFS.readFileSync(absPath, "utf8");
      hasManagedBlock =
        (content.includes(BATES_BLOCK_BEGIN) && content.includes(BATES_BLOCK_END)) ||
        (content.includes(LEGACY_BUREAUHAUS_BLOCK_BEGIN) &&
          content.includes(LEGACY_BUREAUHAUS_BLOCK_END));
    }
    targets.push({
      dotFolder: mapping.dotFolder,
      relPath: mapping.relPath,
      absPath,
      kind: mapping.kind,
      exists,
      hasManagedBlock,
    });
  }

  return {
    rootDir,
    inputWasFile,
    detectedDotFolders,
    existingFiles,
    targets,
  };
}

function readOptionalUtf8(absPath: string): string | null {
  try {
    return NodeFS.readFileSync(absPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * Idempotently create or update Bates managed blocks in root `AGENTS.md`, `CLAUDE.md`,
 * `GEMINI.md`, existing `CODEX.md`, and detected agent dot-folder targets (including
 * `.cursor/rules/bates.mdc`) while enforcing the 32 KiB cap per file.
 */
export function syncHarnessInstructionFiles(
  repoOrFilePath: string,
  activeDecisions: readonly BatesDecision[],
  options: SyncHarnessInstructionOptions = {},
): SyncHarnessInstructionResult {
  const budgetBytes = options.maxBytes ?? DEFAULT_CODEX_BUDGET_BYTES;
  if (!Number.isInteger(budgetBytes) || budgetBytes <= 0) {
    throw validationError("maxBytes must be a positive integer", {
      max_bytes: budgetBytes,
    });
  }

  const harness =
    options.harness !== undefined && options.harness.trim().length > 0
      ? collapseInlineText(options.harness)
      : "universal";

  const detected = detectAgentInstructionTargets(repoOrFilePath);
  const { rootDir } = detected;

  const sortedDecisions = activeDecisions
    .filter((decision) => decision.status === "active")
    .sort(compareDecisionsDeterministically);
  const globalDecisions = sortedDecisions.filter((decision) => decision.scope === "global");

  const compressionStyle = resolveInstructionCompressionStyle(
    sortedDecisions,
    options.compressionStyle,
    options.env,
  );
  const contractMd = compileHarnessContractMarkdown(sortedDecisions, {
    harness,
    compressionStyle,
    env: options.env,
  });
  const updatedFiles: string[] = [];
  const bytesByFile: Record<string, number> = {};

  NodeFS.mkdirSync(rootDir, { recursive: true });

  const syncTargets: Array<{
    readonly relPath: string;
    readonly absPath: string;
    readonly kind: AgentInstructionTargetKind;
  }> = [
    ...POLICY_FILE_NAMES.map((fileName) => ({
      relPath: fileName,
      absPath: NodePath.join(rootDir, fileName),
      kind: (fileName === "AGENTS.md" ? "full" : "shim") as AgentInstructionTargetKind,
    })),
    ...(detected.existingFiles.includes("CODEX.md")
      ? [
          {
            relPath: "CODEX.md",
            absPath: NodePath.join(rootDir, "CODEX.md"),
            kind: "full" as AgentInstructionTargetKind,
          },
        ]
      : []),
    ...detected.targets.map((target) => ({
      relPath: target.relPath,
      absPath: target.absPath,
      kind: target.kind,
    })),
  ];

  const plannedWrites: Array<{
    readonly relPath: string;
    readonly absPath: string;
    readonly existing: string | null;
    readonly next: string;
    readonly bytes: number;
    readonly removeLegacyPath?: string | undefined;
  }> = [];

  for (const target of syncTargets) {
    const existing = readOptionalUtf8(target.absPath);
    let seedContent: string | null = existing;
    let removeLegacyPath: string | undefined;

    if (existing === null && target.kind === "cursor_mdc") {
      const legacyAbsPath = NodePath.join(rootDir, ...LEGACY_CURSOR_MDC_REL_PATH.split("/"));
      const legacyContent = readOptionalUtf8(legacyAbsPath);
      if (legacyContent !== null) {
        seedContent = legacyContent.replace(
          LEGACY_CURSOR_MDC_FRONTMATTER_DESC,
          CURSOR_MDC_FRONTMATTER_DESC,
        );
        removeLegacyPath = legacyAbsPath;
      } else {
        seedContent = CURSOR_MDC_FRONTMATTER;
      }
    }

    const scopedDecisions = FULL_POLICY_TARGETS.has(target.relPath)
      ? sortedDecisions
      : globalDecisions;

    const next = renderBoundedManagedContent(
      target.relPath,
      seedContent,
      contractMd,
      scopedDecisions,
      budgetBytes,
      DEFAULT_DETAILED_RATIONALE_THRESHOLD,
      compressionStyle,
    );
    const bytes = Buffer.byteLength(next, "utf8");
    plannedWrites.push({
      relPath: target.relPath,
      absPath: target.absPath,
      existing,
      next,
      bytes,
      removeLegacyPath,
    });
  }

  for (const item of plannedWrites) {
    bytesByFile[item.relPath] = item.bytes;
    if (item.existing !== item.next) {
      NodeFS.mkdirSync(NodePath.dirname(item.absPath), { recursive: true });
      NodeFS.writeFileSync(item.absPath, item.next, "utf8");
      updatedFiles.push(item.relPath);
    }
    if (item.removeLegacyPath !== undefined) {
      try {
        NodeFS.unlinkSync(item.removeLegacyPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw error;
        }
      }
    }
  }

  return {
    updatedFiles,
    harness,
    bytesByFile,
    rootDir,
    detectedDotFolders: detected.detectedDotFolders,
    detectedFiles: detected.existingFiles,
  };
}
