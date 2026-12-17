import type { BatesBoardStore } from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesArtifactDigest,
  BatesArtifactReceipt,
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategorySlug,
  BatesColumn,
  BatesDependency,
  BatesGitReceipt,
  BatesPriority,
  BatesReceipt,
  BatesReviewDecision,
  BatesReviewVerdict,
  BatesSemverBump,
  BatesVerificationMode,
  BatesWorkSegmentKind,
} from "@t3tools/contracts/bates";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export const BATES_CATEGORY_SLUGS: readonly BatesCategorySlug[] = [
  "researcher",
  "architect",
  "coder",
  "ui-designer",
  "qa-verifier",
  "unslop-reviewer",
  "docs-release",
] as const;

export const BATES_PRIORITIES: readonly BatesPriority[] = ["P0", "P1", "P2"] as const;

export const BATES_SEMVER_BUMPS: readonly BatesSemverBump[] = [
  "none",
  "patch",
  "minor",
  "major",
] as const;

export const BATES_EDITABLE_COLUMNS: readonly BatesColumn[] = [
  "backlog",
  "ready",
  "in_progress",
  "review",
  "blocked",
  "done",
  "archived",
] as const;

export const BATES_COLUMN_LABELS: Readonly<Record<BatesColumn, string>> = {
  backlog: mSource(msg("Proposed")),
  ready: mSource(msg("Ready")),
  in_progress: mSource(msg("In Progress")),
  review: mSource(msg("Review")),
  blocked: mSource(msg("Blocked")),
  done: mSource(msg("Done")),
  archived: mSource(msg("Archived")),
};

export function getBatesColumnLabel(
  column: BatesColumn,
  resolve: MessageResolver = mSource,
): string {
  switch (column) {
    case "backlog":
      return resolve(msg("Proposed"));
    case "ready":
      return resolve(msg("Ready"));
    case "in_progress":
      return resolve(msg("In Progress"));
    case "review":
      return resolve(msg("Review"));
    case "blocked":
      return resolve(msg("Blocked"));
    case "done":
      return resolve(msg("Done"));
    case "archived":
      return resolve(msg("Archived"));
  }
}

export interface CardMetadataDraft {
  readonly title: string;
  readonly description: string;
  readonly priority: BatesPriority;
  readonly column: BatesColumn;
  readonly department: string;
  readonly category_slug: BatesCategorySlug | "";
  readonly write_scope_raw: string;
  readonly target_release: string;
  readonly semver_bump: BatesSemverBump;
  readonly tags_raw: string;
  readonly requires_approval: boolean;
}

export interface CardOccPatchFields {
  readonly title?: string;
  readonly description?: string;
  readonly priority?: BatesPriority;
  readonly column?: BatesColumn;
  readonly department?: string | null;
  readonly category_slug?: BatesCategorySlug | null;
  readonly write_scope?: string[];
  readonly target_release?: string | null;
  readonly semver_bump?: BatesSemverBump;
  readonly tags?: string[];
  readonly requires_approval?: boolean;
}

export interface CardOccPatchPayload {
  readonly card_id: string;
  readonly expected_version: number;
  readonly patch: CardOccPatchFields;
}

export function parseWriteScopeInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function createCardMetadataDraft(card: BatesCardView): CardMetadataDraft {
  return {
    title: card.title,
    description: card.description,
    priority: card.priority,
    column: card.column,
    department: card.department ?? "",
    category_slug: card.category_slug ?? "",
    write_scope_raw: (card.write_scope ?? []).join("\n"),
    target_release: card.target_release ?? "",
    semver_bump: card.semver_bump,
    tags_raw: card.tags.join(", "),
    requires_approval: card.requires_approval === true,
  };
}

export function validateCardMetadataDraft(
  card: Pick<BatesCardView, "column" | "requires_approval">,
  draft: CardMetadataDraft,
  resolve: MessageResolver = mSource,
): string | null {
  if (draft.title.trim().length === 0) {
    return resolve(msg("Title is required."));
  }
  if (
    draft.column === "done" &&
    card.column !== "done" &&
    (draft.requires_approval || card.requires_approval === true)
  ) {
    return resolve(msg("Cards requiring human approval must pass Review before moving to Done."));
  }
  return null;
}

function arraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let idx = 0; idx < a.length; idx += 1) {
    if (a[idx] !== b[idx]) return false;
  }
  return true;
}

export function buildCardOccPatchPayload(
  card: BatesCardView,
  draft: CardMetadataDraft,
): CardOccPatchPayload | null {
  const patch: {
    title?: string;
    description?: string;
    priority?: BatesPriority;
    column?: BatesColumn;
    department?: string | null;
    category_slug?: BatesCategorySlug | null;
    write_scope?: string[];
    target_release?: string | null;
    semver_bump?: BatesSemverBump;
    tags?: string[];
    requires_approval?: boolean;
  } = {};

  const nextTitle = draft.title.trim();
  if (nextTitle !== card.title) patch.title = nextTitle;
  if (draft.description !== card.description) patch.description = draft.description;
  if (draft.priority !== card.priority) patch.priority = draft.priority;
  if (draft.column !== card.column) patch.column = draft.column;

  const nextDepartment = draft.department.trim().length > 0 ? draft.department.trim() : null;
  if (nextDepartment !== card.department) patch.department = nextDepartment;

  const nextCategory: BatesCategorySlug | null =
    draft.category_slug === "" ? null : draft.category_slug;
  if (nextCategory !== (card.category_slug ?? null)) patch.category_slug = nextCategory;

  const nextWriteScope = parseWriteScopeInput(draft.write_scope_raw);
  if (!arraysEqual(nextWriteScope, card.write_scope ?? [])) {
    patch.write_scope = nextWriteScope;
  }

  const nextTargetRelease =
    draft.target_release.trim().length > 0 ? draft.target_release.trim() : null;
  if (nextTargetRelease !== card.target_release) patch.target_release = nextTargetRelease;

  if (draft.semver_bump !== card.semver_bump) patch.semver_bump = draft.semver_bump;

  const nextTags = parseTagsInput(draft.tags_raw);
  if (!arraysEqual(nextTags, card.tags)) patch.tags = nextTags;

  const currentApproval = card.requires_approval === true;
  if (draft.requires_approval !== currentApproval) {
    patch.requires_approval = draft.requires_approval;
  }

  if (Object.keys(patch).length === 0) {
    return null;
  }

  return {
    card_id: card.id,
    expected_version: card.version,
    patch,
  };
}

export interface DependencyCardSummary {
  readonly id: string;
  readonly displayLabel: string;
  readonly title: string;
  readonly column: BatesColumn;
  readonly priority: BatesPriority;
  readonly isDone: boolean;
}

export function wouldCreateDependencyCycle(
  cardId: string,
  dependsOnId: string,
  dependencies: ReadonlyArray<Pick<BatesDependency, "card_id" | "depends_on_id">>,
): boolean {
  if (cardId === dependsOnId) return true;
  const adjacency = new Map<string, string[]>();
  for (const dep of dependencies) {
    const list = adjacency.get(dep.card_id);
    if (list) {
      list.push(dep.depends_on_id);
    } else {
      adjacency.set(dep.card_id, [dep.depends_on_id]);
    }
  }
  const visited = new Set<string>();
  const stack = [dependsOnId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current)) continue;
    if (current === cardId) return true;
    visited.add(current);
    const next = adjacency.get(current);
    if (next) {
      for (const target of next) {
        if (!visited.has(target)) stack.push(target);
      }
    }
  }
  return false;
}

function toDependencySummary(card: BatesCardView): DependencyCardSummary {
  return {
    id: card.id,
    displayLabel: card.display_id ?? card.id,
    title: card.title,
    column: card.column,
    priority: card.priority,
    isDone: card.column === "done" || card.column === "archived",
  };
}

export function resolveCardDependencies(
  card: BatesCardView,
  allCards: ReadonlyArray<BatesCardView>,
  dependencies: ReadonlyArray<BatesDependency>,
): {
  readonly blockedBy: DependencyCardSummary[];
  readonly blocks: DependencyCardSummary[];
  readonly availableCandidates: DependencyCardSummary[];
} {
  const byId = new Map(allCards.map((item) => [item.id, item]));
  const blockerIds = new Set<string>(card.blocked_by);
  const blockedIds = new Set<string>(card.blocks);

  for (const dep of dependencies) {
    if (dep.card_id === card.id) blockerIds.add(dep.depends_on_id);
    if (dep.depends_on_id === card.id) blockedIds.add(dep.card_id);
  }

  const blockedBy: DependencyCardSummary[] = [];
  for (const id of blockerIds) {
    const target = byId.get(id);
    if (target) blockedBy.push(toDependencySummary(target));
  }

  const blocks: DependencyCardSummary[] = [];
  for (const id of blockedIds) {
    const target = byId.get(id);
    if (target) blocks.push(toDependencySummary(target));
  }

  const availableCandidates: DependencyCardSummary[] = [];
  for (const candidate of allCards) {
    if (candidate.id === card.id) continue;
    if (blockerIds.has(candidate.id)) continue;
    if (wouldCreateDependencyCycle(card.id, candidate.id, dependencies)) continue;
    availableCandidates.push(toDependencySummary(candidate));
  }

  return { blockedBy, blocks, availableCandidates };
}

export interface VerificationTierMeta {
  readonly mode: BatesVerificationMode;
  readonly label: string;
  readonly shortLabel: "VERIFIED" | "VERIFIED_REMOTE" | "CLIENT_ATTESTED" | "AGENT_ASSERTED";
  readonly description: string;
  readonly tone: "success" | "info" | "warning";
}

export function getVerificationTierMeta(
  mode: BatesVerificationMode,
  resolve: MessageResolver = mSource,
): VerificationTierMeta {
  switch (mode) {
    case "verified":
      return {
        mode,
        label: resolve(msg("Verified Local")),
        shortLabel: "VERIFIED",
        description: resolve(
          msg("Verified directly against local git commits and diffstat or file digests."),
        ),
        tone: "success",
      };
    case "verified_remote":
      return {
        mode,
        label: resolve(msg("Verified Remote")),
        // oxlint-disable-next-line t3code/no-untranslated-copy -- canonical verification tier identifier
        shortLabel: "VERIFIED_REMOTE",
        description: resolve(msg("Verified against a remote git repository.")),
        tone: "info",
      };
    case "client_attested":
      return {
        mode,
        label: resolve(msg("Client Attested")),
        // oxlint-disable-next-line t3code/no-untranslated-copy -- canonical verification tier identifier
        shortLabel: "CLIENT_ATTESTED",
        description: resolve(msg("Signed with a client cryptographic attestation.")),
        tone: "info",
      };
    case "agent_asserted":
      return {
        mode,
        label: resolve(msg("Agent Asserted")),
        // oxlint-disable-next-line t3code/no-untranslated-copy -- canonical verification tier identifier
        shortLabel: "AGENT_ASSERTED",
        description: resolve(
          msg("Self-reported by the agent without git or cryptographic verification."),
        ),
        tone: "warning",
      };
  }
}

export function isArtifactReceipt(receipt: BatesReceipt): receipt is BatesArtifactReceipt {
  return receipt.receipt_kind === "artifact";
}

export function parseDiffstatCounts(
  diffstat: string,
  resolve: MessageResolver = mSource,
): {
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly compact: string;
} {
  const plusMatch = /(\d+)\s+insertion/.exec(diffstat) ?? /\+(\d+)/.exec(diffstat);
  const minusMatch = /(\d+)\s+deletion/.exec(diffstat) ?? /-(\d+)/.exec(diffstat);
  const additions = plusMatch?.[1] ? Number(plusMatch[1]) : null;
  const deletions = minusMatch?.[1] ? Number(minusMatch[1]) : null;

  if (additions !== null || deletions !== null) {
    return {
      additions,
      deletions,
      compact: `+${String(additions ?? 0)}/-${String(deletions ?? 0)}`,
    };
  }

  const firstLine = diffstat
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  return {
    additions: null,
    deletions: null,
    compact: firstLine ?? resolve(msg("0 changes")),
  };
}

export type ReceiptSummaryView =
  | {
      readonly kind: "git";
      readonly id: string;
      readonly agentId: string;
      readonly leaseToken: number;
      readonly verificationMode: BatesVerificationMode;
      readonly verifiedAt: string | null;
      readonly createdAt: string;
      readonly branch: string;
      readonly commitShas: ReadonlyArray<string>;
      readonly diffstat: string;
      readonly diffAdditions: number | null;
      readonly diffDeletions: number | null;
      readonly diffCompact: string;
      readonly testCommand: string;
      readonly testExitCode: number;
      readonly testOutputTail: string;
      readonly passing: boolean;
      readonly artifactIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "artifact";
      readonly id: string;
      readonly agentId: string;
      readonly leaseToken: number;
      readonly verificationMode: BatesVerificationMode;
      readonly verifiedAt: string | null;
      readonly createdAt: string;
      readonly artifacts: ReadonlyArray<BatesArtifactDigest>;
      readonly oracleCommand: string | null;
      readonly oracleExitCode: number | null;
      readonly summary: string;
      readonly passing: boolean;
      readonly artifactIds: ReadonlyArray<string>;
    };

export function summarizeReceipt(receipt: BatesReceipt): ReceiptSummaryView {
  if (isArtifactReceipt(receipt)) {
    const oracleExitCode = receipt.oracle_exit_code ?? null;
    return {
      kind: "artifact",
      id: receipt.id,
      agentId: receipt.agent_id,
      leaseToken: receipt.lease_token,
      verificationMode: receipt.verification_mode,
      verifiedAt: receipt.verified_at,
      createdAt: receipt.created_at,
      artifacts: receipt.artifacts,
      oracleCommand: receipt.oracle_command ?? null,
      oracleExitCode,
      summary: receipt.summary,
      passing: oracleExitCode === null || oracleExitCode === 0,
      artifactIds: receipt.artifact_ids,
    };
  }

  const gitReceipt: BatesGitReceipt = receipt;
  const diff = parseDiffstatCounts(gitReceipt.diffstat);
  return {
    kind: "git",
    id: gitReceipt.id,
    agentId: gitReceipt.agent_id,
    leaseToken: gitReceipt.lease_token,
    verificationMode: gitReceipt.verification_mode,
    verifiedAt: gitReceipt.verified_at,
    createdAt: gitReceipt.created_at,
    branch: gitReceipt.branch,
    commitShas: gitReceipt.commit_shas,
    diffstat: gitReceipt.diffstat,
    diffAdditions: diff.additions,
    diffDeletions: diff.deletions,
    diffCompact: diff.compact,
    testCommand: gitReceipt.test_command,
    testExitCode: gitReceipt.test_exit_code,
    testOutputTail: gitReceipt.test_output_tail,
    passing: gitReceipt.test_exit_code === 0,
    artifactIds: gitReceipt.artifact_ids,
  };
}

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export function normalizeDurationMs(ms: number | null | undefined): number | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return null;
  }
  return Math.floor(ms);
}

export function formatDurationCompact(ms: number | null | undefined): string {
  const normalized = normalizeDurationMs(ms);
  if (normalized === null) return "-";
  if (normalized === 0) return "0s";
  if (normalized < MS_PER_MINUTE) return "<1m";
  if (normalized < MS_PER_HOUR) {
    return `${String(Math.floor(normalized / MS_PER_MINUTE))}m`;
  }
  if (normalized < MS_PER_DAY) {
    const hours = Math.floor(normalized / MS_PER_HOUR);
    const remMinutes = Math.floor((normalized % MS_PER_HOUR) / MS_PER_MINUTE);
    return remMinutes > 0 ? `${String(hours)}h ${String(remMinutes)}m` : `${String(hours)}h`;
  }
  const days = Math.floor(normalized / MS_PER_DAY);
  const remHours = Math.floor((normalized % MS_PER_DAY) / MS_PER_HOUR);
  return remHours > 0 ? `${String(days)}d ${String(remHours)}h` : `${String(days)}d`;
}

export interface ActiveWorkSegmentInfo {
  readonly kind: BatesWorkSegmentKind;
  readonly agentId: string;
  readonly sessionId: string;
  readonly leaseToken: number;
  readonly startedAt: string;
  readonly liveDurationMs: number;
  readonly note: string;
}

export interface WorkSegmentSummary {
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly elapsedMs: number | null;
  readonly activeWorkMs: number;
  readonly waitingMs: number;
  readonly blockedMs: number;
  readonly reviewMs: number;
  readonly waitingInputMs: number;
  readonly activeSegment: ActiveWorkSegmentInfo | null;
  readonly segmentCount: number;
}

export function computeWorkSegmentSummary(
  card: Pick<
    BatesCardView,
    "started_at" | "completed_at" | "elapsed_ms" | "active_work_ms" | "waiting_ms" | "work_metrics"
  >,
  nowMs: number = Date.now(),
): WorkSegmentSummary {
  const metrics = card.work_metrics ?? null;
  const segments = metrics?.segments ?? [];
  const openSegment = [...segments].reverse().find((segment) => segment.ended_at === null) ?? null;

  let activeSegment: ActiveWorkSegmentInfo | null = null;
  let liveDeltaMs = 0;

  if (openSegment) {
    const startedMs = Date.parse(openSegment.started_at);
    liveDeltaMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
    activeSegment = {
      kind: openSegment.kind,
      agentId: openSegment.agent_id,
      sessionId: openSegment.session_id,
      leaseToken: openSegment.lease_token,
      startedAt: openSegment.started_at,
      liveDurationMs: liveDeltaMs,
      note: openSegment.note,
    };
  }

  const baseActive = normalizeDurationMs(metrics?.active_work_ms ?? card.active_work_ms) ?? 0;
  const baseWaiting = normalizeDurationMs(metrics?.waiting_ms ?? card.waiting_ms) ?? 0;
  const baseBlocked = normalizeDurationMs(metrics?.blocked_ms) ?? 0;
  const baseReview = normalizeDurationMs(metrics?.review_ms) ?? 0;
  const baseWaitingInput = normalizeDurationMs(metrics?.waiting_input_ms) ?? 0;
  const baseElapsed = normalizeDurationMs(metrics?.elapsed_ms ?? card.elapsed_ms);
  const startedAt = metrics?.started_at ?? card.started_at ?? null;
  const completedAt = metrics?.completed_at ?? card.completed_at ?? null;

  const activeWorkMs = activeSegment?.kind === "working" ? baseActive + liveDeltaMs : baseActive;
  const blockedMs = activeSegment?.kind === "blocked" ? baseBlocked + liveDeltaMs : baseBlocked;
  const reviewMs = activeSegment?.kind === "review" ? baseReview + liveDeltaMs : baseReview;
  const waitingInputMs =
    activeSegment?.kind === "waiting_input" ? baseWaitingInput + liveDeltaMs : baseWaitingInput;
  const waitingMs =
    activeSegment && activeSegment.kind !== "working" ? baseWaiting + liveDeltaMs : baseWaiting;

  let elapsedMs = baseElapsed;
  if (elapsedMs === null && startedAt && !completedAt) {
    const parsedStart = Date.parse(startedAt);
    if (Number.isFinite(parsedStart)) {
      elapsedMs = Math.max(0, nowMs - parsedStart);
    }
  }

  return {
    startedAt,
    completedAt,
    elapsedMs,
    activeWorkMs,
    waitingMs,
    blockedMs,
    reviewMs,
    waitingInputMs,
    activeSegment,
    segmentCount: segments.length,
  };
}

export function extractCardReviewDecision(
  card: Pick<BatesCardView, "metadata_json">,
): BatesReviewDecision | null {
  try {
    const parsed: unknown = JSON.parse(card.metadata_json);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const raw = (parsed as Record<string, unknown>).review_decision;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return null;
    }
    const rec = raw as Record<string, unknown>;
    if (rec.verdict !== "approved" && rec.verdict !== "denied") {
      return null;
    }
    if (
      typeof rec.reviewer_id !== "string" ||
      rec.reviewer_id.trim().length === 0 ||
      typeof rec.decided_at !== "string" ||
      rec.decided_at.trim().length === 0 ||
      typeof rec.event_seq !== "number" ||
      !Number.isInteger(rec.event_seq) ||
      rec.event_seq < 1
    ) {
      return null;
    }
    if (rec.note !== undefined && rec.note !== null && typeof rec.note !== "string") {
      return null;
    }
    return {
      verdict: rec.verdict,
      reviewer_id: rec.reviewer_id.trim(),
      note: typeof rec.note === "string" ? rec.note : null,
      decided_at: rec.decided_at.trim(),
      event_seq: rec.event_seq,
    };
  } catch {
    return null;
  }
}

export interface CardFeedbackInboxState {
  readonly needsAgentSync: boolean;
  readonly unreadCommentCount: number;
  readonly lastHumanComment: string | null;
  readonly reviewVerdict: BatesReviewVerdict | null;
  readonly ackedVersion: number | null;
  readonly currentVersion: number;
  readonly waitingForHuman: boolean;
  readonly statusLabel: string;
}

export function resolveCardFeedbackInboxState(
  card: BatesCardView,
  snapshot: BatesBoardSnapshot | null,
  acknowledgedCardVersions: Readonly<Record<string, number>>,
  resolve: MessageResolver = mSource,
): CardFeedbackInboxState {
  const pendingItem = snapshot?.pending_feedback_cards?.find((item) => item.card_id === card.id);
  const unreadCommentCount = Math.max(
    card.unread_human_comments ?? 0,
    pendingItem?.unread_comment_count ?? 0,
  );
  const ackedVersion = acknowledgedCardVersions[card.id] ?? null;
  const isVersionSynced = ackedVersion !== null && ackedVersion >= card.version;

  const needsAgentSync =
    !isVersionSynced && (pendingItem ? pendingItem.needs_agent_sync : unreadCommentCount > 0);
  const reviewVerdict =
    pendingItem?.review_verdict ?? extractCardReviewDecision(card)?.verdict ?? null;
  const lastHumanComment = pendingItem?.last_human_comment ?? null;
  const waitingForHuman = card.waiting_for_human === true;

  let statusLabel = resolve(msg("Synced"));
  if (waitingForHuman) {
    statusLabel = resolve(msg("Waiting for human input"));
  } else if (needsAgentSync) {
    statusLabel =
      unreadCommentCount > 0
        ? resolve(msg`Agent sync pending · ${{ count: String(unreadCommentCount) }} unread`)
        : resolve(msg("Agent sync pending"));
  } else if (reviewVerdict === "approved") {
    statusLabel = resolve(msg("Review approved"));
  } else if (reviewVerdict === "denied") {
    statusLabel = resolve(msg("Review denied"));
  }

  return {
    needsAgentSync,
    unreadCommentCount,
    lastHumanComment,
    reviewVerdict,
    ackedVersion,
    currentVersion: card.version,
    waitingForHuman,
    statusLabel,
  };
}

export async function acknowledgeCardFeedback(params: {
  readonly store: BatesBoardStore;
  readonly card: BatesCardView;
  readonly onAcknowledge?:
    | ((input: { readonly cardId: string; readonly ackedVersion: number }) => Promise<void> | void)
    | undefined;
  readonly resolve?: MessageResolver | undefined;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const { store, card, onAcknowledge, resolve = mSource } = params;
  store.optimisticAckCard(card.id, card.version);
  if (!onAcknowledge) {
    return { ok: true };
  }
  try {
    await onAcknowledge({ cardId: card.id, ackedVersion: card.version });
    return { ok: true };
  } catch (err) {
    store.rollbackCardAck(card.id);
    return {
      ok: false,
      error: err instanceof Error ? err.message : resolve(msg("Failed to acknowledge feedback")),
    };
  }
}

export function formatIsoTimestampCompact(iso: string | null | undefined): string {
  if (typeof iso !== "string" || iso.trim().length === 0) return "-";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return `${new Date(parsed).toISOString().replace("T", " ").slice(0, 16)} UTC`;
}
