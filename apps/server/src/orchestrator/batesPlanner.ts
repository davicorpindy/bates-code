/// <reference types="node" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- generates deterministic/unique plan IDs without extra dependencies
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- read-only repository inventory inspection for planner write_scope grounding
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins and normalizes repo-relative paths safely
import * as NodePath from "node:path";

import { BatesStore, type BatesError } from "@t3tools/bates-core";
import {
  DEFAULT_CATEGORY_CATALOG,
  doWriteScopesOverlap,
  type CategoryCatalog,
} from "@t3tools/bates-orchestrator";
import type {
  BatesActorContext,
  BatesCard,
  BatesCategorySlug,
  BatesOrchestratorRun,
  BatesPriority,
  BatesVerificationOracle,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

const IGNORED_DIRS = new Set([
  ".git",
  ".bates",
  ".turbo",
  ".next",
  ".vite",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "vendor",
]);

const EXPLICIT_PLAN_PREFIX_RE = /^\/(?:plan|orchestrate|bates|dag)\b|^(?:plan|orchestrate):/i;
const QUESTION_START_RE =
  /^(?:what|why|how\s+(?:does|do|is|are|can)|where\s+is|when\s+did|who|which|explain|describe|summarize|show\s+me|tell\s+me|list)\b/i;
const ACTION_VERB_RE =
  /\b(?:implement|build|create|refactor|migrate|wire|integrate|add|fix|update|upgrade|design|ship|release|test|verify|scaffold|rewrite)\b/i;
const MULTI_DELIVERABLE_CUE_RE =
  /(?:^\s*(?:\d+\.|[-*])\s+.+(?:\n\s*(?:\d+\.|[-*])\s+.+)+|\b(?:and\s+then|then\s+|end-to-end|parallel|across\s+(?:server|web|packages|apps)|full[- ]stack|multi[- ]step|wave)\b)/im;
const UI_KEYWORDS_RE =
  /\b(?:ui|ux|web|view|views|component|components|panel|drawer|modal|canvas|studio|dither|css|tailwind|layout|button|tab|route|react|frontend)\b/i;
const BACKEND_KEYWORDS_RE =
  /\b(?:server|api|http|route|routes|endpoint|endpoints|db|sqlite|store|persistence|orchestrator|scheduler|planner|rpc|sse|service|mcp|cli|backend|contract|contracts)\b/i;
const DOCS_RELEASE_KEYWORDS_RE =
  /\b(?:docs|documentation|readme|changelog|release|semver|tag|notes)\b/i;
const ARCH_KEYWORDS_RE =
  /\b(?:architect|architecture|schema|contract|contracts|design|invariant|spec|boundary|boundaries|dag)\b/i;

export type PlannerIntentMode = "quick_chat" | "multi_step";

export interface PlannerIntentClassification {
  readonly mode: PlannerIntentMode;
  readonly confidence: number;
  readonly reason: string;
  readonly signals: ReadonlyArray<string>;
}

export interface RepoPackageInventory {
  readonly name: string;
  readonly relPath: string;
  readonly kind: "app" | "package" | "root";
  readonly hasTests: boolean;
  readonly hasBuild: boolean;
  readonly testCommand: string;
  readonly buildCommand: string;
  readonly sampleFiles: ReadonlyArray<string>;
}

export interface RepoScopeInventory {
  readonly projectRoot: string;
  readonly rootName: string | null;
  readonly isGitRepo: boolean;
  readonly topLevelDirs: ReadonlyArray<string>;
  readonly packages: ReadonlyArray<RepoPackageInventory>;
}

export interface BatesPlannedCardDraft {
  readonly tempId: string;
  readonly title: string;
  readonly description: string;
  readonly priority: BatesPriority;
  readonly categorySlug: BatesCategorySlug;
  readonly department: string;
  readonly writeScope: ReadonlyArray<string>;
  readonly dependsOn: ReadonlyArray<string>;
  readonly verificationOracle: BatesVerificationOracle;
  readonly rationale: string;
}

export interface BatesPlanDraft {
  readonly planId: string;
  readonly title: string;
  readonly goal: string;
  readonly projectRoot: string;
  readonly threadId: string | null;
  readonly intent: PlannerIntentClassification;
  readonly inventory: RepoScopeInventory;
  readonly maxConcurrency: number;
  readonly cards: ReadonlyArray<BatesPlannedCardDraft>;
  readonly waves: ReadonlyArray<ReadonlyArray<string>>;
  readonly createdAt: string;
}

export interface DraftBatesPlanInput {
  readonly projectRoot: string;
  readonly goal: string;
  readonly threadId?: string | null | undefined;
  readonly planTitle?: string | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly forceMultiStep?: boolean | undefined;
  readonly inventory?: RepoScopeInventory | undefined;
  readonly categoryCatalog?: CategoryCatalog | undefined;
}

export interface CommitBatesPlanOptions {
  readonly actor?: BatesActorContext | undefined;
  readonly groupId?: string | undefined;
  readonly column?: "backlog" | "ready" | undefined;
  readonly integrationBranch?: string | undefined;
  readonly baseBranch?: string | undefined;
}

export interface CommitBatesPlanResult {
  readonly run: BatesOrchestratorRun;
  readonly cards: ReadonlyArray<BatesCard>;
  readonly tempIdToCardId: Readonly<Record<string, string>>;
}

export const PlannerDraftInputSchema = Schema.Struct({
  projectRoot: Schema.optional(Schema.String),
  goal: Schema.String,
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
  planTitle: Schema.optional(Schema.String),
  maxConcurrency: Schema.optional(Schema.Int),
  forceMultiStep: Schema.optional(Schema.Boolean),
});

export class BatesPlannerError extends Schema.TaggedError<BatesPlannerError>()(
  "BatesPlannerError",
  {
    reason: Schema.Literals(["invalid_goal", "invalid_project_root", "cycle_detected", "io_error"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function createId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomBytes(12).toString("hex")}`;
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function clampTitle(raw: string, fallback: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return fallback;
  return cleaned.length <= 96 ? cleaned : `${cleaned.slice(0, 93).trimEnd()}...`;
}

/** Deterministically classify whether a prompt should stay in quick chat or spawn a multi-step DAG. */
export function classifyPlannerIntent(
  rawPrompt: string,
  options?: { readonly forceMultiStep?: boolean | undefined },
): PlannerIntentClassification {
  const prompt = rawPrompt.trim();
  const signals: Array<string> = [];

  if (options?.forceMultiStep) {
    return {
      mode: "multi_step",
      confidence: 1,
      reason: "Explicitly requested multi-step Bates plan.",
      signals: ["force_multi_step"],
    };
  }

  if (EXPLICIT_PLAN_PREFIX_RE.test(prompt)) {
    signals.push("explicit_plan_command");
    return {
      mode: "multi_step",
      confidence: 0.98,
      reason: "Explicit /plan or orchestrate directive.",
      signals,
    };
  }

  const hasAction = ACTION_VERB_RE.test(prompt);
  if (hasAction) signals.push("action_verb");

  const hasMultiCue = MULTI_DELIVERABLE_CUE_RE.test(prompt);
  if (hasMultiCue) signals.push("multi_deliverable_cue");

  const mentionsUiAndBackend = UI_KEYWORDS_RE.test(prompt) && BACKEND_KEYWORDS_RE.test(prompt);
  if (mentionsUiAndBackend) signals.push("cross_layer_scope");

  const commaOrAndClauses = prompt
    .split(/(?:\n+|;\s*|\s+and\s+|\s+then\s+)/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (commaOrAndClauses.length >= 3) signals.push("multiple_clauses");

  const wordCount = prompt.split(/\s+/).filter(Boolean).length;
  const looksLikeQuestion = QUESTION_START_RE.test(prompt) || prompt.endsWith("?");

  if (
    hasMultiCue ||
    mentionsUiAndBackend ||
    (hasAction && commaOrAndClauses.length >= 2) ||
    (hasAction && wordCount >= 14 && !looksLikeQuestion)
  ) {
    return {
      mode: "multi_step",
      confidence: mentionsUiAndBackend || hasMultiCue ? 0.9 : 0.78,
      reason: "Detected multi-deliverable implementation scope suitable for parallel Bates cards.",
      signals,
    };
  }

  if (looksLikeQuestion || wordCount <= 12) {
    signals.push(looksLikeQuestion ? "question_form" : "short_single_turn");
    return {
      mode: "quick_chat",
      confidence: 0.88,
      reason: "Single conversational question or short request better suited for quick chat.",
      signals,
    };
  }

  return {
    mode: hasAction ? "multi_step" : "quick_chat",
    confidence: 0.62,
    reason: hasAction
      ? "Single actionable task that can be drafted as a focused workflow."
      : "General discussion prompt without multi-step orchestration cues.",
    signals,
  };
}

async function readPackageJsonSafe(dirPath: string): Promise<{
  readonly name?: string;
  readonly scripts?: Record<string, string>;
} | null> {
  try {
    const raw = await NodeFSP.readFile(NodePath.join(dirPath, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const name = typeof parsed["name"] === "string" ? parsed["name"] : undefined;
    const rawScripts = parsed["scripts"];
    const scripts: Record<string, string> = {};
    if (rawScripts && typeof rawScripts === "object" && !Array.isArray(rawScripts)) {
      for (const [k, v] of Object.entries(rawScripts)) {
        if (typeof v === "string") scripts[k] = v;
      }
    }
    return {
      ...(name !== undefined ? { name } : {}),
      scripts,
    };
  } catch {
    return null;
  }
}

async function collectSampleFiles(
  rootDir: string,
  baseRel: string,
  maxFiles: number,
  depthLimit = 3,
): Promise<ReadonlyArray<string>> {
  const results: Array<string> = [];

  async function walk(absDir: string, relDir: string, depth: number): Promise<void> {
    if (results.length >= maxFiles || depth > depthLimit) return;
    let entries;
    try {
      entries = await NodeFSP.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = entries.toSorted((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      if (results.length >= maxFiles) break;
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(NodePath.join(absDir, entry.name), childRel, depth + 1);
      } else if (entry.isFile()) {
        results.push(normalizeRelPath(baseRel ? `${baseRel}/${childRel}` : childRel));
      }
    }
  }

  await walk(rootDir, "", 0);
  return results;
}

/** Read-only repository structure and workspace package inventory for grounding planner scopes. */
export const inspectRepoScope = Effect.fn("batesPlanner.inspectRepoScope")(function* (
  projectRoot: string,
  options?: { readonly maxFilesPerPackage?: number | undefined },
): Effect.fn.Return<RepoScopeInventory, BatesPlannerError> {
  const trimmedRoot = projectRoot.trim();
  if (trimmedRoot.length === 0) {
    return yield* new BatesPlannerError({
      reason: "invalid_project_root",
      detail: "projectRoot must be a non-empty directory path",
    });
  }

  return yield* Effect.tryPromise({
    try: async (): Promise<RepoScopeInventory> => {
      const resolvedRoot = NodePath.resolve(trimmedRoot);
      const stat = await NodeFSP.stat(resolvedRoot);
      if (!stat.isDirectory()) {
        throw new Error(`Project root is not a directory: ${resolvedRoot}`);
      }

      const maxFiles = Math.max(4, options?.maxFilesPerPackage ?? 12);
      const rootPkg = await readPackageJsonSafe(resolvedRoot);
      const topEntries = await NodeFSP.readdir(resolvedRoot, { withFileTypes: true });
      const topLevelDirs = topEntries
        .filter((e) => e.isDirectory() && !IGNORED_DIRS.has(e.name) && !e.name.startsWith("."))
        .map((e) => e.name)
        .toSorted();

      let isGitRepo = false;
      try {
        await NodeFSP.stat(NodePath.join(resolvedRoot, ".git"));
        isGitRepo = true;
      } catch {
        isGitRepo = false;
      }

      const packages: Array<RepoPackageInventory> = [];
      for (const container of ["apps", "packages"] as const) {
        const containerAbs = NodePath.join(resolvedRoot, container);
        let subEntries;
        try {
          subEntries = await NodeFSP.readdir(containerAbs, { withFileTypes: true });
        } catch {
          continue;
        }
        const sortedSubs = subEntries
          .filter((e) => e.isDirectory() && !IGNORED_DIRS.has(e.name) && !e.name.startsWith("."))
          .toSorted((a, b) => a.name.localeCompare(b.name));

        for (const sub of sortedSubs) {
          const pkgAbs = NodePath.join(containerAbs, sub.name);
          const relPath = `${container}/${sub.name}`;
          const pkgJson = await readPackageJsonSafe(pkgAbs);
          const hasTests = Boolean(pkgJson?.scripts?.["test"]);
          const hasBuild = Boolean(pkgJson?.scripts?.["build"]);
          const sampleFiles = await collectSampleFiles(pkgAbs, relPath, maxFiles);
          packages.push({
            name: pkgJson?.name ?? relPath,
            relPath,
            kind: container === "apps" ? "app" : "package",
            hasTests,
            hasBuild,
            testCommand: `vp test run ${relPath}`,
            buildCommand: pkgJson?.name ? `vp run --filter ${pkgJson.name} build` : "vp check",
            sampleFiles,
          });
        }
      }

      if (packages.length === 0) {
        const sampleFiles = await collectSampleFiles(resolvedRoot, "", maxFiles);
        packages.push({
          name: rootPkg?.name ?? NodePath.basename(resolvedRoot),
          relPath: "src",
          kind: "root",
          hasTests: Boolean(rootPkg?.scripts?.["test"]),
          hasBuild: Boolean(rootPkg?.scripts?.["build"]),
          testCommand: rootPkg?.scripts?.["test"] ? "vp test run" : "vp check",
          buildCommand: rootPkg?.scripts?.["build"] ? "vp run build" : "vp check",
          sampleFiles,
        });
      }

      return {
        projectRoot: resolvedRoot,
        rootName: rootPkg?.name ?? null,
        isGitRepo,
        topLevelDirs,
        packages,
      };
    },
    catch: (cause) =>
      new BatesPlannerError({
        reason: "invalid_project_root",
        detail: `Failed to inspect project scope at '${trimmedRoot}': ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });
});

function extractDeliverableClauses(goal: string): ReadonlyArray<string> {
  const cleanedGoal = goal.replace(EXPLICIT_PLAN_PREFIX_RE, "").trim();
  const lines = cleanedGoal
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:\d+\.|[-*•])\s+/, "").trim())
    .filter((line) => line.length > 0);

  if (lines.length >= 2) {
    return lines.slice(0, 6);
  }

  const byDelimiter = cleanedGoal
    .split(/(?:;\s*|\s+and\s+then\s+|\s+then\s+|\s*,\s*(?:and\s+)?)/i)
    .map((part) => part.trim())
    .filter((part) => part.length >= 8);

  if (byDelimiter.length >= 2) {
    return byDelimiter.slice(0, 6);
  }

  if (UI_KEYWORDS_RE.test(cleanedGoal) && BACKEND_KEYWORDS_RE.test(cleanedGoal)) {
    return [
      `Server & contracts implementation for: ${cleanedGoal}`,
      `Web UI & state wiring for: ${cleanedGoal}`,
    ];
  }

  return [cleanedGoal];
}

function scorePackageMatch(clause: string, pkg: RepoPackageInventory): number {
  const lower = clause.toLowerCase();
  const relLower = pkg.relPath.toLowerCase();
  const shortName = relLower.split("/").pop() ?? relLower;
  let score = 0;

  if (lower.includes(relLower) || lower.includes(pkg.name.toLowerCase())) {
    score += 20;
  }
  if (lower.includes(shortName)) {
    score += 10;
  }
  if (UI_KEYWORDS_RE.test(clause) && (shortName === "web" || relLower.includes("ui"))) {
    score += 8;
  }
  if (
    BACKEND_KEYWORDS_RE.test(clause) &&
    (shortName === "server" || shortName === "contracts" || shortName.includes("bates"))
  ) {
    score += 8;
  }
  return score;
}

function inferSubScopeGlobs(
  clause: string,
  pkg: RepoPackageInventory,
  alreadyClaimed: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const base = normalizeRelPath(pkg.relPath);
  const candidates: Array<string> = [];

  // Derive distinct sub-directory globs from sample files so parallel cards stay disjoint.
  const subDirs = new Set<string>();
  for (const file of pkg.sampleFiles) {
    const relInside = file.startsWith(`${base}/`) ? file.slice(base.length + 1) : file;
    const parts = relInside.split("/").filter(Boolean);
    if (parts.length >= 2 && parts[0] === "src") {
      subDirs.add(`${base}/src/${parts[1]}/**`);
    } else if (parts.length >= 1) {
      subDirs.add(`${base}/${parts[0]}/**`);
    }
  }

  const lower = clause.toLowerCase();
  for (const sub of subDirs) {
    const segment = sub.split("/").slice(-2, -1)[0]?.toLowerCase() ?? "";
    if (segment && lower.includes(segment)) {
      candidates.push(sub);
    }
  }

  if (candidates.length === 0) {
    if (UI_KEYWORDS_RE.test(clause) && pkg.relPath === "apps/web") {
      candidates.push(`${base}/src/views/**`);
    } else if (BACKEND_KEYWORDS_RE.test(clause) && pkg.relPath === "apps/server") {
      candidates.push(`${base}/src/orchestrator/**`);
    } else {
      candidates.push(`${base}/**`);
    }
  }

  for (const candidate of candidates) {
    if (!doWriteScopesOverlap([candidate], alreadyClaimed)) {
      return [candidate];
    }
  }

  for (const sub of subDirs) {
    if (!doWriteScopesOverlap([sub], alreadyClaimed)) {
      return [sub];
    }
  }

  // Fallback synthetic disjoint sub-scope grounded under the matched package.
  const slotIndex = alreadyClaimed.length + 1;
  const fallbackSub =
    pkg.kind === "root" ? `${base}/unit-${slotIndex}/**` : `${base}/src/unit-${slotIndex}/**`;
  return [fallbackSub];
}

function buildWavesFromDraft(
  cards: ReadonlyArray<BatesPlannedCardDraft>,
): ReadonlyArray<ReadonlyArray<string>> {
  const byId = new Map(cards.map((c) => [c.tempId, c]));
  const depth = new Map<string, number>();

  const computeDepth = (id: string, visiting: Set<string>): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) {
      throw new Error(`Cycle detected in planned DAG at '${id}'`);
    }
    visiting.add(id);
    const card = byId.get(id);
    let maxParent = -1;
    for (const dep of card?.dependsOn ?? []) {
      maxParent = Math.max(maxParent, computeDepth(dep, visiting));
    }
    visiting.delete(id);
    const d = maxParent + 1;
    depth.set(id, d);
    return d;
  };

  for (const card of cards) {
    computeDepth(card.tempId, new Set());
  }

  const waves: Array<Array<string>> = [];
  for (const card of cards) {
    const d = depth.get(card.tempId) ?? 0;
    while (waves.length <= d) waves.push([]);
    waves[d]!.push(card.tempId);
  }
  return waves;
}

/** Draft a parallel Bates card DAG with disjoint write_scope globs, 7 categories, and verification oracles. */
export const draftBatesPlan = Effect.fn("batesPlanner.draftBatesPlan")(function* (
  input: DraftBatesPlanInput,
): Effect.fn.Return<BatesPlanDraft, BatesPlannerError> {
  const goal = input.goal.trim();
  if (goal.length === 0) {
    return yield* new BatesPlannerError({
      reason: "invalid_goal",
      detail: "Goal prompt must be non-empty.",
    });
  }

  const catalog = input.categoryCatalog ?? DEFAULT_CATEGORY_CATALOG;
  const intent = classifyPlannerIntent(goal, { forceMultiStep: input.forceMultiStep });
  const inventory = input.inventory ?? (yield* inspectRepoScope(input.projectRoot));
  const rawClauses = extractDeliverableClauses(goal);
  const hasDedicatedDocs = DOCS_RELEASE_KEYWORDS_RE.test(goal);
  const filteredClauses = hasDedicatedDocs
    ? rawClauses.filter(
        (clause) =>
          !(
            DOCS_RELEASE_KEYWORDS_RE.test(clause) &&
            !BACKEND_KEYWORDS_RE.test(clause) &&
            !UI_KEYWORDS_RE.test(clause)
          ),
      )
    : rawClauses;
  const clauses = filteredClauses.length > 0 ? filteredClauses : rawClauses;

  const cards: Array<BatesPlannedCardDraft> = [];
  const leadDeps: Array<string> = [];

  // Lead discovery/architecture card for multi-step or architecture-heavy requests.
  if (intent.mode === "multi_step" || clauses.length > 1 || ARCH_KEYWORDS_RE.test(goal)) {
    const leadSlug: BatesCategorySlug = ARCH_KEYWORDS_RE.test(goal) ? "architect" : "researcher";
    const leadId = leadSlug === "architect" ? "plan_architect" : "plan_research";
    cards.push({
      tempId: leadId,
      title:
        leadSlug === "architect"
          ? "Validate contracts & DAG boundaries"
          : "Inspect affected modules & test oracles",
      description: `Read-only grounding for goal: ${goal}`,
      priority: "P0",
      categorySlug: leadSlug,
      department: leadSlug,
      writeScope: [],
      dependsOn: [],
      verificationOracle: catalog[leadSlug].verification_oracle,
      rationale: "Read-only grounding before parallel implementation.",
    });
    leadDeps.push(leadId);
  }

  // Parallel implementation cards with guaranteed disjoint write_scope globs.
  const implCardIds: Array<string> = [];
  const claimedGlobs: Array<string> = [];
  const testCommands = new Set<string>();

  clauses.forEach((clause, index) => {
    const isUi = UI_KEYWORDS_RE.test(clause) && !BACKEND_KEYWORDS_RE.test(clause);
    const categorySlug: BatesCategorySlug = isUi ? "ui-designer" : "coder";

    const rankedPackages = inventory.packages
      .map((pkg) => ({ pkg, score: scorePackageMatch(clause, pkg) }))
      .toSorted((a, b) => b.score - a.score);
    const targetPkg = rankedPackages[index % rankedPackages.length]?.pkg ?? inventory.packages[0];
    const matchedPkg =
      rankedPackages[0] && rankedPackages[0].score > 0 ? rankedPackages[0].pkg : targetPkg;

    const writeScope = matchedPkg
      ? inferSubScopeGlobs(clause, matchedPkg, claimedGlobs)
      : [`src/unit-${index + 1}/**`];

    // Check against earlier parallel cards; serialize only if a synthetic collision remains.
    const overlappingParents: Array<string> = [];
    for (const prevCard of cards) {
      if (
        implCardIds.includes(prevCard.tempId) &&
        doWriteScopesOverlap(writeScope, prevCard.writeScope)
      ) {
        overlappingParents.push(prevCard.tempId);
      }
    }
    claimedGlobs.push(...writeScope);

    if (matchedPkg) {
      testCommands.add(matchedPkg.testCommand);
    }

    const tempId = `plan_impl_${index + 1}`;
    implCardIds.push(tempId);

    const baseOracle = catalog[categorySlug].verification_oracle;
    cards.push({
      tempId,
      title: clampTitle(clause, `Implement deliverable ${index + 1}`),
      description: `Deliverable: ${clause}\nGoal context: ${goal}`,
      priority: index === 0 ? "P0" : "P1",
      categorySlug,
      department: categorySlug,
      writeScope,
      dependsOn: overlappingParents.length > 0 ? overlappingParents : [...leadDeps],
      verificationOracle: {
        ...baseOracle,
        commands: matchedPkg ? [matchedPkg.testCommand, "vp check"] : baseOracle.commands,
      },
      rationale: `Assigned to ${categorySlug} with disjoint write_scope (${writeScope.join(", ")}).`,
    });
  });

  // Independent QA verifier gate depending on all implementation cards.
  const qaId = "plan_qa_verifier";
  cards.push({
    tempId: qaId,
    title: "Independent QA verification & receipt check",
    description: `Verify build, typecheck, and targeted tests for: ${goal}`,
    priority: "P0",
    categorySlug: "qa-verifier",
    department: "qa-verifier",
    writeScope: [],
    dependsOn: [...implCardIds],
    verificationOracle: {
      ...catalog["qa-verifier"].verification_oracle,
      commands:
        testCommands.size > 0
          ? [...testCommands, "vp check"]
          : catalog["qa-verifier"].verification_oracle.commands,
    },
    rationale:
      "Independent qa-verifier enforces non-self-certification and verification oracle checks.",
  });

  const postQaDeps: Array<string> = [qaId];

  if (implCardIds.length >= 2 || intent.mode === "multi_step") {
    const unslopId = "plan_unslop_review";
    cards.push({
      tempId: unslopId,
      title: "Unslop & minimalism diff review",
      description: `Audit changed files for dead code, AI slop, and boundary discipline on: ${goal}`,
      priority: "P1",
      categorySlug: "unslop-reviewer",
      department: "unslop-reviewer",
      writeScope: [],
      dependsOn: [...implCardIds],
      verificationOracle: catalog["unslop-reviewer"].verification_oracle,
      rationale: "Read-only unslop-reviewer checks diff clarity in parallel with qa-verifier.",
    });
    postQaDeps.push(unslopId);
  }

  if (DOCS_RELEASE_KEYWORDS_RE.test(goal)) {
    cards.push({
      tempId: "plan_docs_release",
      title: "Update documentation & release notes",
      description: `Prepare changelog and documentation updates for: ${goal}`,
      priority: "P2",
      categorySlug: "docs-release",
      department: "docs-release",
      writeScope: ["docs/**", "CHANGELOG.md", "README.md"],
      dependsOn: postQaDeps,
      verificationOracle: catalog["docs-release"].verification_oracle,
      rationale: "Docs & release packaging after QA and unslop gates pass.",
    });
  }

  const waves = yield* Effect.try({
    try: () => buildWavesFromDraft(cards),
    catch: (cause) =>
      new BatesPlannerError({
        reason: "cycle_detected",
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

  const maxConcurrency = Math.max(
    1,
    input.maxConcurrency ?? Math.max(2, ...waves.map((w) => w.length)),
  );
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const title = clampTitle(
    input.planTitle ?? goal.replace(EXPLICIT_PLAN_PREFIX_RE, "").trim(),
    "Bates Orchestration Plan",
  );

  return {
    planId: createId("plan"),
    title,
    goal,
    projectRoot: inventory.projectRoot,
    threadId: input.threadId ?? null,
    intent,
    inventory,
    maxConcurrency,
    cards,
    waves,
    createdAt: nowIso,
  };
});

/** Atomically commit a drafted Bates card DAG and orchestrator run into `.bates/bates.db`. */
export const commitBatesPlan = Effect.fn("batesPlanner.commitBatesPlan")(function* (
  draft: BatesPlanDraft,
  options?: CommitBatesPlanOptions,
): Effect.fn.Return<
  CommitBatesPlanResult,
  BatesError | BatesPlannerError | SqlError.SqlError,
  BatesStore | SqlClient.SqlClient
> {
  // Validate acyclicity before touching SQLite.
  yield* Effect.try({
    try: () => buildWavesFromDraft(draft.cards),
    catch: (cause) =>
      new BatesPlannerError({
        reason: "cycle_detected",
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

  const store = yield* BatesStore;
  const sql = yield* SqlClient.SqlClient;
  const actor: BatesActorContext = options?.actor ?? {
    actor_type: "user",
    actor_id: "bates-planner",
  };
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const runId = createId("run");
  const slugBase =
    draft.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "plan";
  const integrationBranch =
    options?.integrationBranch ?? `bates/integrate/${slugBase}-${runId.slice(-6)}`;
  const baseBranch = options?.baseBranch ?? "HEAD";

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const runMetadata = encodeUnknownJson({
        plan_id: draft.planId,
        intent: draft.intent,
        waves: draft.waves,
      });

      const runRows = yield* sql<BatesOrchestratorRun>`
        INSERT INTO orchestrator_runs (
          id, thread_id, plan_title, goal, status,
          integration_branch, base_branch, max_concurrency,
          budget_cap_usd, spent_usd, metadata_json,
          started_at, ended_at, created_at, updated_at
        ) VALUES (
          ${runId}, ${draft.threadId}, ${draft.title}, ${draft.goal}, 'planned',
          ${integrationBranch}, ${baseBranch}, ${draft.maxConcurrency},
          NULL, 0, ${runMetadata},
          NULL, NULL, ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;
      const run = runRows[0]!;

      const tempIdToCardId: Record<string, string> = {};
      const createdCards: Array<BatesCard> = [];

      // Insert in topological wave order so every depends_on card already exists.
      const orderedIds = draft.waves.flat();
      const cardByTempId = new Map(draft.cards.map((c) => [c.tempId, c]));

      for (const tempId of orderedIds) {
        const planned = cardByTempId.get(tempId);
        if (!planned) continue;
        const resolvedDeps = planned.dependsOn
          .map((depTempId) => tempIdToCardId[depTempId])
          .filter((depId): depId is string => typeof depId === "string");

        const created = yield* store.createCard(
          {
            title: planned.title,
            description: planned.description,
            column: options?.column ?? "ready",
            priority: planned.priority,
            department: planned.department,
            category_slug: planned.categorySlug,
            write_scope: [...planned.writeScope],
            repo: draft.projectRoot,
            depends_on: resolvedDeps,
            group_id: options?.groupId ?? null,
            metadata_json: encodeUnknownJson({
              plan_id: draft.planId,
              run_id: run.id,
              temp_id: planned.tempId,
              rationale: planned.rationale,
              verification_oracle: planned.verificationOracle,
            }),
          },
          actor,
        );
        tempIdToCardId[planned.tempId] = created.card.id;
        createdCards.push(created.card);
      }

      return {
        run,
        cards: createdCards,
        tempIdToCardId,
      };
    }),
  );
});
