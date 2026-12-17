// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous UUID/hex generation for row IDs
import * as NodeCrypto from "node:crypto";

import type {
  BatesActorContext,
  BatesAgentInbox,
  BatesAgentRole,
  BatesAgentStatus,
  BatesArtifact,
  BatesBoardMeta,
  BatesCard,
  BatesCardComment,
  BatesCardWorkMetrics,
  BatesColumn,
  BatesDecision,
  BatesDecisionScope,
  BatesDecisionStatus,
  BatesDepartment,
  BatesDependency,
  BatesEvent,
  BatesGroup,
  BatesLease,
  BatesPendingDecisionSummary,
  BatesPendingFeedbackCard,
  BatesPriority,
  BatesReceipt,
  BatesReceiptSubmission,
  BatesReceiptTrustPolicy,
  BatesReviewDecision,
  BatesReviewVerdict,
  BatesSemverBump,
  BatesWorkMetricsOutput,
  BatesWorkSegment,
  BatesWorkSegmentKind,
  BatesWorkState,
  BatesYoloMode,
} from "@t3tools/contracts/bates";
import {
  BatesAgentDisplayName,
  BatesCommentKind,
  BatesGroupPrefix,
  BatesReceiptSubmission as BatesReceiptSubmissionSchema,
  BatesReceiptTrustPolicy as BatesReceiptTrustPolicySchema,
  BatesReviewDecision as BatesReviewDecisionSchema,
  BatesYoloMode as BatesYoloModeSchema,
} from "@t3tools/contracts/bates";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  assertAcyclic,
  computeReadyFrontier,
  getUnresolvedDependencies,
  solveYoloSubgraph,
} from "./dag.ts";
import {
  type BatesError,
  CardUpdatedAckRequired,
  Conflict,
  DeadLettered,
  DecisionApprovalRequired,
  LeaseExpired,
  NotFound,
  PolicyViolation,
  WipLimitExceeded,
  toBatesSqlError,
} from "./errors.ts";
import { generateKeyBetween } from "./fractionalIndex.ts";
import {
  type ArtifactReceiptSubmission,
  GitReceiptVerifier,
  assertReceiptTrustPolicy,
  verifyArtifactReceipt,
} from "./receiptVerifier.ts";

const DEFAULT_LEASE_TTL_SECONDS = 300;
const DEFAULT_AGENT_WIP_LIMIT = 1;
const RECOMMENDED_PROGRESS_INTERVAL_SECONDS = 90;

const decodeGroupPrefix = Schema.decodeUnknownOption(BatesGroupPrefix);
const decodeDisplayName = Schema.decodeUnknownOption(BatesAgentDisplayName);
const decodeYoloMode = Schema.decodeUnknownOption(BatesYoloModeSchema);
const decodeCommentKind = Schema.decodeUnknownOption(BatesCommentKind);
const decodeReviewDecision = Schema.decodeUnknownOption(BatesReviewDecisionSchema);
const decodeReceiptSubmission = Schema.decodeUnknownOption(BatesReceiptSubmissionSchema);
const decodeReceiptTrustPolicy = Schema.decodeUnknownOption(BatesReceiptTrustPolicySchema);

function createId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomBytes(16).toString("hex")}`;
}

function encodeJson(value: unknown): string {
  return JSON.stringify(value);
}

function decodeJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function addSecondsIso(iso: string, seconds: number): string {
  const millis = Date.parse(iso) + seconds * 1000;
  return DateTime.formatIso(DateTime.makeUnsafe(millis));
}

function formatDisplayId(prefix: string, seq: number): string {
  return `${prefix}-${String(seq).padStart(2, "0")}`;
}

function inferAgentRole(agentId: string): BatesAgentRole {
  return /^pm\b|pm-|overlord|coordinator/i.test(agentId) ? "pm" : "subagent";
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // Fallback to empty object when non-object JSON is stored.
  }
  return {};
}

function parseJsonStringArray(raw: string): Array<string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function extractReviewDecision(metadataJson: string): BatesReviewDecision | null {
  const metadata = parseJsonObject(metadataJson);
  const parsed = decodeReviewDecision(metadata["review_decision"]);
  return parsed._tag === "Some" ? parsed.value : null;
}

function withReviewDecision(metadataJson: string, decision: BatesReviewDecision | null): string {
  const metadata = parseJsonObject(metadataJson);
  if (decision === null) {
    delete metadata["review_decision"];
  } else {
    metadata["review_decision"] = decision;
  }
  return JSON.stringify(metadata);
}

function normalizeRepoIdentifier(raw: string): {
  readonly normalized: string;
  readonly isAbsolute: boolean;
  readonly isSlug: boolean;
} {
  let normalized = raw.trim().replace(/\\+/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  const isAbsolute = normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized);
  const isSlug = !isAbsolute && !normalized.includes("/") && !/^[A-Za-z]:/.test(normalized);
  return { normalized, isAbsolute, isSlug };
}

function repoTargetsMatch(targetRepo: string, queryRepo: string): boolean {
  if (targetRepo.trim().length === 0 || queryRepo.trim().length === 0) return false;
  const a = normalizeRepoIdentifier(targetRepo);
  const b = normalizeRepoIdentifier(queryRepo);
  if (a.normalized === b.normalized) return true;
  if (a.isSlug && b.isAbsolute) {
    return a.normalized === b.normalized.split("/").pop();
  }
  if (b.isSlug && a.isAbsolute) {
    return b.normalized === a.normalized.split("/").pop();
  }
  return false;
}

interface CardRow {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly column: BatesColumn;
  readonly priority: BatesPriority;
  readonly rank: string;
  readonly department: string | null;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly worktree_path: string | null;
  readonly pr_url: string | null;
  readonly target_release: string | null;
  readonly semver_bump: BatesSemverBump;
  readonly version: number;
  readonly reclaim_count: number;
  readonly max_reclaims: number;
  readonly tags_json: string;
  readonly metadata_json: string;
  readonly needs_agent_sync: number;
  readonly last_human_edit_version: number;
  readonly last_human_edit_seq: number;
  readonly last_agent_sync_seq: number;
  readonly completion_summary: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly group_id: string | null;
  readonly display_seq: number | null;
  readonly display_id: string | null;
  readonly waiting_for_human: number;
  readonly question_text: string | null;
  readonly asked_at: string | null;
  readonly asked_by: string | null;
  readonly started_by: string | null;
  readonly manual_order: number;
  readonly yolo_mode: BatesYoloMode;
  readonly write_scope_json: string;
  readonly category_slug: BatesCard["category_slug"] | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface LeaseRow {
  readonly id: string;
  readonly card_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly lease_token: number;
  readonly lease_expires_at: string;
  readonly last_heartbeat_at: string;
  readonly latest_artifact_id: string | null;
  readonly status: BatesLease["status"];
  readonly claimed_card_version: number | null;
  readonly acked_card_version: number | null;
  readonly claim_seq: number | null;
  readonly acked_comment_seq: number;
  readonly created_at: string;
}

interface ReceiptRow {
  readonly id: string;
  readonly card_id: string;
  readonly agent_id: string;
  readonly lease_token: number;
  readonly branch: string;
  readonly commit_shas_json: string;
  readonly diffstat: string;
  readonly test_command: string;
  readonly test_exit_code: number;
  readonly test_output_tail: string;
  readonly artifact_ids_json: string;
  readonly verification_mode: BatesReceipt["verification_mode"];
  readonly verification_details_json: string | null;
  readonly verified_at: string | null;
  readonly created_at: string;
}

interface AgentRow {
  readonly id: string;
  readonly display_name: string;
  readonly department_id: string | null;
  readonly seat_id: string | null;
  readonly avatar_seed: string;
  readonly avatar_config_json: string;
  readonly status: BatesAgentStatus;
  readonly current_card_id: string | null;
  readonly latest_artifact_id: string | null;
  readonly last_seen_at: string;
  readonly role: BatesAgentRole | null;
  readonly harness: string | null;
}

function mapCardRow(row: CardRow): BatesCard {
  const metadata = parseJsonObject(row.metadata_json);
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    column: row.column,
    priority: row.priority,
    rank: row.rank,
    department: row.department,
    category_slug: row.category_slug ?? null,
    write_scope: parseJsonStringArray(row.write_scope_json),
    repo: row.repo,
    branch: row.branch,
    worktree_path: row.worktree_path,
    pr_url: row.pr_url,
    target_release: row.target_release,
    semver_bump: row.semver_bump,
    version: row.version,
    reclaim_count: row.reclaim_count,
    max_reclaims: row.max_reclaims,
    tags: parseJsonStringArray(row.tags_json),
    metadata_json: row.metadata_json,
    ...(metadata["requires_approval"] === true ? { requires_approval: true } : {}),
    completion_summary: row.completion_summary ?? "",
    started_at: row.started_at ?? null,
    completed_at: row.completed_at ?? null,
    group_id: row.group_id ?? null,
    display_seq: row.display_seq ?? null,
    display_id: row.display_id ?? null,
    waiting_for_human: row.waiting_for_human === 1,
    question_text: row.question_text ?? null,
    asked_at: row.asked_at ?? null,
    asked_by: row.asked_by ?? null,
    started_by: row.started_by ?? null,
    manual_order: row.manual_order ?? 0,
    yolo_mode: row.yolo_mode ?? "off",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapLeaseRow(row: LeaseRow): BatesLease {
  return {
    id: row.id,
    card_id: row.card_id,
    agent_id: row.agent_id,
    session_id: row.session_id,
    lease_token: row.lease_token,
    lease_expires_at: row.lease_expires_at,
    last_heartbeat_at: row.last_heartbeat_at,
    latest_artifact_id: row.latest_artifact_id,
    status: row.status,
    claimed_card_version: row.claimed_card_version,
    acked_card_version: row.acked_card_version,
    claim_seq: row.claim_seq,
    acked_comment_seq: row.acked_comment_seq,
    created_at: row.created_at,
  };
}

function mapReceiptRow(row: ReceiptRow): BatesReceipt {
  return {
    receipt_kind: "git",
    id: row.id,
    card_id: row.card_id,
    agent_id: row.agent_id,
    lease_token: row.lease_token,
    branch: row.branch,
    commit_shas: parseJsonStringArray(row.commit_shas_json),
    diffstat: row.diffstat,
    test_command: row.test_command,
    test_exit_code: row.test_exit_code,
    test_output_tail: row.test_output_tail,
    artifact_ids: parseJsonStringArray(row.artifact_ids_json),
    verification_mode: row.verification_mode,
    verification_details: row.verification_details_json
      ? parseJsonObject(row.verification_details_json)
      : null,
    verified_at: row.verified_at,
    created_at: row.created_at,
  };
}

function computeTimingBreakdown(
  card: Pick<BatesCard, "started_at" | "completed_at">,
  segments: ReadonlyArray<BatesWorkSegment>,
  nowMs: number,
) {
  const elapsed_ms =
    card.started_at !== null && card.started_at !== undefined
      ? Math.max(
          0,
          Math.round(
            (card.completed_at !== null && card.completed_at !== undefined
              ? Date.parse(card.completed_at)
              : nowMs) - Date.parse(card.started_at),
          ),
        )
      : null;

  let active_work_ms = 0;
  let waiting_input_ms = 0;
  let blocked_ms = 0;
  let review_ms = 0;

  for (const seg of segments) {
    const startMs = Date.parse(seg.started_at);
    const endMs = seg.ended_at !== null ? Date.parse(seg.ended_at) : nowMs;
    const duration = Math.max(0, Math.round(endMs - startMs));
    if (seg.kind === "working") active_work_ms += duration;
    else if (seg.kind === "waiting_input") waiting_input_ms += duration;
    else if (seg.kind === "blocked") blocked_ms += duration;
    else if (seg.kind === "review") review_ms += duration;
  }

  return {
    elapsed_ms,
    active_work_ms,
    waiting_ms: waiting_input_ms + blocked_ms + review_ms,
    waiting_input_ms,
    blocked_ms,
    review_ms,
  };
}

export interface DepartmentCapacity extends BatesDepartment {
  readonly active_count: number;
  readonly at_capacity: boolean;
}

export interface CreateGroupInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly prefix: string;
  readonly color?: string | null | undefined;
  readonly position?: number | undefined;
  readonly next_seq?: number | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface CreateCardInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly column?: BatesColumn | undefined;
  readonly priority?: BatesPriority | undefined;
  readonly rank?: string | undefined;
  readonly department?: string | null | undefined;
  readonly category_slug?: BatesCard["category_slug"] | undefined;
  readonly write_scope?: ReadonlyArray<string> | undefined;
  readonly repo?: string | null | undefined;
  readonly branch?: string | null | undefined;
  readonly worktree_path?: string | null | undefined;
  readonly pr_url?: string | null | undefined;
  readonly target_release?: string | null | undefined;
  readonly semver_bump?: BatesSemverBump | undefined;
  readonly max_reclaims?: number | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly requires_approval?: boolean | undefined;
  readonly metadata_json?: string | undefined;
  readonly depends_on?: ReadonlyArray<string> | undefined;
  readonly group_id?: string | null | undefined;
  readonly display_seq?: number | undefined;
  readonly display_id?: string | undefined;
  readonly yolo_mode?: BatesYoloMode | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface UpdateCardInput {
  readonly id: string;
  readonly expected_version: number;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly column?: BatesColumn | undefined;
  readonly priority?: BatesPriority | undefined;
  readonly rank?: string | undefined;
  readonly department?: string | null | undefined;
  readonly repo?: string | null | undefined;
  readonly branch?: string | null | undefined;
  readonly worktree_path?: string | null | undefined;
  readonly pr_url?: string | null | undefined;
  readonly target_release?: string | null | undefined;
  readonly semver_bump?: BatesSemverBump | undefined;
  readonly max_reclaims?: number | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly requires_approval?: boolean | undefined;
  readonly metadata_json?: string | undefined;
  readonly yolo_mode?: BatesYoloMode | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface UpsertDepartmentInput {
  readonly id: string;
  readonly name: string;
  readonly hue?: string | undefined;
  readonly wip_limit?: number | undefined;
  readonly model_policy_json?: string | undefined;
  readonly budget_cap_usd?: number | null | undefined;
  readonly room_zone_json?: string | undefined;
}

export interface ProposeDecisionInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly rationale?: string | undefined;
  readonly scope: BatesDecisionScope;
  readonly scope_target?: string | null | undefined;
  readonly rule_kind: string;
  readonly rule_key: string;
  readonly rule_value: string;
  readonly status?: BatesDecisionStatus | undefined;
}

export interface ClaimCardInput {
  readonly card_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly expected_version?: number | undefined;
  readonly lease_ttl_seconds?: number | undefined;
  readonly department?: string | undefined;
  readonly display_name?: string | undefined;
  readonly takeover?: boolean | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface ClaimCardOutput {
  readonly card_id: string;
  readonly lease_id: string;
  readonly lease_token: number;
  readonly lease_expires_at: string;
  readonly version: number;
  readonly column: BatesColumn;
  readonly reclaim_count: number;
  readonly event_seq: number;
}

export interface HeartbeatInput {
  readonly card_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly lease_token: number;
  readonly extend_seconds?: number | undefined;
  readonly latest_artifact_id?: string | undefined;
  readonly work_state?: BatesWorkState | undefined;
  readonly progress_note?: string | undefined;
  readonly ack_card_version?: number | undefined;
  readonly last_seen_seq?: number | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface HeartbeatOutput {
  readonly card_id: string;
  readonly lease_id: string;
  readonly lease_token: number;
  readonly lease_expires_at: string;
  readonly last_heartbeat_at: string;
  readonly latest_artifact_id: string | null;
  readonly event_seq: number;
  readonly inbox: BatesAgentInbox;
}

export interface PostProgressInput {
  readonly card_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly lease_token: number;
  readonly summary: string;
  readonly percent_complete?: number | undefined;
  readonly work_state?: BatesWorkState | undefined;
  readonly artifact_ids?: ReadonlyArray<string> | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly ack_card_version?: number | undefined;
  readonly last_seen_seq?: number | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface PostProgressOutput {
  readonly card_id: string;
  readonly lease_token: number;
  readonly event_id: string;
  readonly event_seq: number;
  readonly latest_artifact_id: string | null;
  readonly created_at: string;
  readonly inbox: BatesAgentInbox;
}

export interface ReleaseLeaseInput {
  readonly card_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly lease_token?: number | undefined;
  readonly force?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly target_column?: BatesColumn | undefined;
  readonly expected_version?: number | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface ReleaseLeaseOutput {
  readonly card_id: string;
  readonly column: BatesColumn;
  readonly version: number;
  readonly lease_status: "released";
  readonly lease_token: number;
  readonly event_seq: number;
}

export interface SweepExpiredLeasesResult {
  readonly expired_lease_ids: ReadonlyArray<string>;
  readonly requeued_card_ids: ReadonlyArray<string>;
  readonly dead_lettered_card_ids: ReadonlyArray<string>;
  readonly events: ReadonlyArray<BatesEvent>;
}

export interface NextTaskInput {
  readonly agent_id: string;
  readonly department?: string | undefined;
  readonly repo?: string | undefined;
  readonly target_release?: string | undefined;
  readonly priority?: BatesPriority | undefined;
  readonly limit?: number | undefined;
}

export interface NextTaskOutput {
  readonly candidates: ReadonlyArray<BatesCard>;
  readonly total_ready: number;
  readonly wip_status: {
    readonly current: number;
    readonly limit: number;
    readonly exceeded: boolean;
  };
  readonly pending_feedback_cards?: ReadonlyArray<BatesPendingFeedbackCard>;
  readonly pending_decisions?: ReadonlyArray<BatesPendingDecisionSummary>;
}

export interface RequestReviewInput {
  readonly card_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly lease_token: number;
  readonly summary?: string | undefined;
  readonly pr_url?: string | undefined;
  readonly receipt?: BatesReceiptSubmission | ArtifactReceiptSubmission | undefined;
  readonly artifact_ids?: ReadonlyArray<string> | undefined;
  readonly expected_version?: number | undefined;
  readonly ack_card_version?: number | undefined;
  readonly last_seen_seq?: number | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface RequestReviewOutput {
  readonly card_id: string;
  readonly column: BatesColumn;
  readonly version: number;
  readonly lease_token: number;
  readonly receipt_id: string | null;
  readonly event_seq: number;
}

export interface CompleteCardInput {
  readonly card_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly lease_token: number;
  readonly receipt: BatesReceiptSubmission | ArtifactReceiptSubmission;
  readonly summary?: string | undefined;
  readonly pr_url?: string | undefined;
  readonly expected_version?: number | undefined;
  readonly ack_card_version?: number | undefined;
  readonly last_seen_seq?: number | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface CompleteCardOutput {
  readonly card_id: string;
  readonly column: BatesColumn;
  readonly version: number;
  readonly receipt: BatesReceipt;
  readonly lease_status: "completed";
  readonly event_seq: number;
}

export interface ReviewCardInput {
  readonly card_id: string;
  readonly decision: "approve" | "deny";
  readonly note?: string | undefined;
  readonly release_lease?: boolean | undefined;
  readonly expected_version?: number | undefined;
}

export interface CreateArtifactInput {
  readonly id?: string | undefined;
  readonly card_id: string;
  readonly agent_id: string;
  readonly kind: string;
  readonly mime_type: string;
  readonly sha256: string;
  readonly byte_size: number;
  readonly storage_path: string;
  readonly label?: string | null | undefined;
}

export interface BatesStoreOptions {
  readonly now?: (() => Date) | undefined;
  readonly receiptVerifier?: GitReceiptVerifier | undefined;
  readonly defaultAgentWipLimit?: number | undefined;
  readonly defaultLeaseTtlSeconds?: number | undefined;
}

export interface BatesStoreShape {
  readonly upsertBoardMeta: (
    input: {
      readonly id?: string;
      readonly name: string;
      readonly description?: string;
      readonly config_json?: string;
    },
    actor: BatesActorContext,
  ) => Effect.Effect<BatesBoardMeta, BatesError>;
  readonly getBoardMeta: () => Effect.Effect<BatesBoardMeta | null, BatesError>;
  readonly upsertDepartment: (
    input: UpsertDepartmentInput,
    actor: BatesActorContext,
  ) => Effect.Effect<BatesDepartment, BatesError>;
  readonly getDepartment: (id: string) => Effect.Effect<BatesDepartment | null, BatesError>;
  readonly listDepartmentCapacities: () => Effect.Effect<
    ReadonlyArray<DepartmentCapacity>,
    BatesError
  >;
  readonly createGroup: (
    input: CreateGroupInput,
    actor: BatesActorContext,
  ) => Effect.Effect<{ readonly group: BatesGroup; readonly event: BatesEvent }, BatesError>;
  readonly getGroup: (idOrPrefix: string) => Effect.Effect<BatesGroup | null, BatesError>;
  readonly createCard: (
    input: CreateCardInput,
    actor: BatesActorContext,
  ) => Effect.Effect<
    {
      readonly card: BatesCard;
      readonly depends_on: ReadonlyArray<string>;
      readonly event: BatesEvent;
    },
    BatesError
  >;
  readonly getCard: (id: string) => Effect.Effect<BatesCard | null, BatesError>;
  readonly listCards: (filter?: {
    readonly column?: BatesColumn;
    readonly department?: string;
  }) => Effect.Effect<ReadonlyArray<BatesCard>, BatesError>;
  readonly updateCard: (
    input: UpdateCardInput,
    actor: BatesActorContext,
  ) => Effect.Effect<{ readonly card: BatesCard; readonly event: BatesEvent }, BatesError>;
  readonly addDependency: (
    input: {
      readonly card_id: string;
      readonly depends_on_id: string;
      readonly idempotency_key?: string;
    },
    actor: BatesActorContext,
  ) => Effect.Effect<
    { readonly dependency: BatesDependency; readonly event: BatesEvent },
    BatesError
  >;
  readonly listDependencies: (
    cardId?: string,
  ) => Effect.Effect<ReadonlyArray<BatesDependency>, BatesError>;
  readonly proposeDecision: (
    input: ProposeDecisionInput,
    actor: BatesActorContext,
  ) => Effect.Effect<BatesDecision, BatesError>;
  readonly approveDecision: (
    id: string,
    actor: BatesActorContext,
  ) => Effect.Effect<BatesDecision, BatesError>;
  readonly commentOnCard: (
    input: {
      readonly card_id: string;
      readonly body: string;
      readonly kind?: BatesCardComment["kind"];
    },
    actor: BatesActorContext,
  ) => Effect.Effect<{ readonly event_id: string; readonly event_seq: number }, BatesError>;
  readonly reviewCard: (
    input: ReviewCardInput,
    actor: BatesActorContext,
  ) => Effect.Effect<
    { readonly card: BatesCard; readonly verdict: BatesReviewVerdict; readonly event_seq: number },
    BatesError
  >;
  readonly claimCard: (
    input: ClaimCardInput,
    actor: BatesActorContext,
  ) => Effect.Effect<ClaimCardOutput, BatesError>;
  readonly heartbeat: (
    input: HeartbeatInput,
    actor: BatesActorContext,
  ) => Effect.Effect<HeartbeatOutput, BatesError>;
  readonly postProgress: (
    input: PostProgressInput,
    actor: BatesActorContext,
  ) => Effect.Effect<PostProgressOutput, BatesError>;
  readonly releaseLease: (
    input: ReleaseLeaseInput,
    actor: BatesActorContext,
  ) => Effect.Effect<ReleaseLeaseOutput, BatesError>;
  readonly sweepExpiredLeases: (
    nowIso?: string,
    actor?: BatesActorContext,
  ) => Effect.Effect<SweepExpiredLeasesResult, BatesError>;
  readonly nextTask: (input: NextTaskInput) => Effect.Effect<NextTaskOutput, BatesError>;
  readonly requestReview: (
    input: RequestReviewInput,
    actor: BatesActorContext,
  ) => Effect.Effect<RequestReviewOutput, BatesError>;
  readonly completeCard: (
    input: CompleteCardInput,
    actor: BatesActorContext,
  ) => Effect.Effect<CompleteCardOutput, BatesError>;
  readonly createArtifact: (
    input: CreateArtifactInput,
    actor: BatesActorContext,
  ) => Effect.Effect<BatesArtifact, BatesError>;
  readonly listWorkSegments: (
    cardId?: string,
  ) => Effect.Effect<ReadonlyArray<BatesWorkSegment>, BatesError>;
  readonly getWorkMetrics: (cardId?: string) => Effect.Effect<BatesWorkMetricsOutput, BatesError>;
  readonly getActiveLease: (cardId: string) => Effect.Effect<BatesLease | null, BatesError>;
}

function isArtifactReceiptSubmission(
  receipt: BatesReceiptSubmission | ArtifactReceiptSubmission,
): receipt is ArtifactReceiptSubmission {
  return "artifacts" in receipt && Array.isArray(receipt.artifacts);
}

const makeBatesStore = Effect.fn("BatesStore.make")(function* (options?: BatesStoreOptions) {
  const sql = yield* SqlClient.SqlClient;
  const nowFn = options?.now ?? (() => DateTime.toDate(DateTime.nowUnsafe()));
  const nowIso = () => nowFn().toISOString();
  const defaultAgentWipLimit = options?.defaultAgentWipLimit ?? DEFAULT_AGENT_WIP_LIMIT;
  const defaultLeaseTtlSeconds = options?.defaultLeaseTtlSeconds ?? DEFAULT_LEASE_TTL_SECONDS;
  const verifier = options?.receiptVerifier ?? new GitReceiptVerifier({ now: nowFn });

  const runQuery = <A>(
    operation: string,
    effect: Effect.Effect<A, BatesError | SqlError.SqlError>,
  ): Effect.Effect<A, BatesError> =>
    effect.pipe(
      Effect.catchTags({
        SqlError: (err) => Effect.fail(toBatesSqlError(operation)(err)),
      }),
    );

  const runTx = <A>(
    operation: string,
    effect: Effect.Effect<A, BatesError | SqlError.SqlError>,
  ): Effect.Effect<A, BatesError> => runQuery(operation, sql.withTransaction(effect));

  const getIdempotencyHit = Effect.fn("BatesStore.getIdempotencyHit")(function* <T>(
    key: string | undefined,
    toolName: string,
  ) {
    if (!key) return null;
    const rows = yield* sql<{ readonly tool_name: string; readonly response_json: string }>`
      SELECT tool_name, response_json FROM idempotency_keys WHERE idempotency_key = ${key}
    `;
    const row = rows[0];
    if (!row) return null;
    if (row.tool_name !== toolName) {
      return yield* new PolicyViolation({
        reason: "validation_error",
        detail: `Idempotency key '${key}' already used for tool '${row.tool_name}'`,
      });
    }
    return decodeJson<T>(row.response_json);
  });

  const saveIdempotency = Effect.fn("BatesStore.saveIdempotency")(function* (
    key: string | undefined,
    toolName: string,
    actorId: string,
    response: unknown,
    createdAt: string,
  ) {
    if (!key) return;
    yield* sql`
      INSERT INTO idempotency_keys (idempotency_key, tool_name, actor_id, request_hash, response_json, created_at)
      VALUES (${key}, ${toolName}, ${actorId}, NULL, ${encodeJson(response)}, ${createdAt})
      ON CONFLICT(idempotency_key) DO UPDATE SET response_json = excluded.response_json
    `;
  });

  const appendEvent = Effect.fn("BatesStore.appendEvent")(function* (input: {
    readonly event_type: string;
    readonly entity_type: BatesEvent["entity_type"];
    readonly entity_id: string;
    readonly actor: BatesActorContext;
    readonly idempotency_key?: string | null;
    readonly before_json?: string | null;
    readonly after_json?: string | null;
    readonly payload_json?: string;
    readonly created_at?: string;
  }) {
    const id = createId("evt");
    const createdAt = input.created_at ?? nowIso();
    const rows = yield* sql<BatesEvent>`
      INSERT INTO events (
        id, event_type, entity_type, entity_id,
        actor_type, actor_id, agent_model, session_id,
        idempotency_key, before_json, after_json, payload_json, created_at
      ) VALUES (
        ${id}, ${input.event_type}, ${input.entity_type}, ${input.entity_id},
        ${input.actor.actor_type}, ${input.actor.actor_id}, ${input.actor.agent_model ?? null},
        ${input.actor.session_id ?? null}, ${input.idempotency_key ?? null},
        ${input.before_json ?? null}, ${input.after_json ?? null},
        ${input.payload_json ?? "{}"}, ${createdAt}
      )
      RETURNING *
    `;
    return rows[0]!;
  });

  const getCardRowOrThrow = Effect.fn("BatesStore.getCardRowOrThrow")(function* (id: string) {
    const rows = yield* sql<CardRow>`SELECT * FROM cards WHERE id = ${id}`;
    const row = rows[0];
    if (!row) {
      return yield* new NotFound({
        entityType: "card",
        entityId: id,
        detail: `Card not found: ${id}`,
      });
    }
    return row;
  });

  const listAllDependencies = () =>
    sql<BatesDependency>`
      SELECT * FROM card_dependencies ORDER BY created_at ASC, card_id ASC, depends_on_id ASC
    `;

  const listCardWorkSegments = (cardId?: string) =>
    cardId !== undefined
      ? sql<BatesWorkSegment>`
          SELECT * FROM card_work_segments WHERE card_id = ${cardId} ORDER BY started_at ASC, rowid ASC
        `
      : sql<BatesWorkSegment>`
          SELECT * FROM card_work_segments ORDER BY started_at ASC, rowid ASC
        `;

  const closeOpenWorkSegments = (cardId: string, endedAt: string) =>
    sql`UPDATE card_work_segments SET ended_at = ${endedAt} WHERE card_id = ${cardId} AND ended_at IS NULL`.pipe(
      Effect.asVoid,
    );

  const openWorkSegment = (params: {
    readonly card_id: string;
    readonly agent_id: string;
    readonly session_id: string;
    readonly lease_token: number;
    readonly kind: BatesWorkSegmentKind;
    readonly started_at: string;
    readonly note?: string;
  }) =>
    sql`
      INSERT INTO card_work_segments (
        id, card_id, agent_id, session_id, lease_token, kind, started_at, ended_at, note
      ) VALUES (
        ${createId("seg")}, ${params.card_id}, ${params.agent_id}, ${params.session_id},
        ${params.lease_token}, ${params.kind}, ${params.started_at}, NULL, ${params.note ?? ""}
      )
    `.pipe(Effect.asVoid);

  const applyWorkStateTransition = Effect.fn("BatesStore.applyWorkStateTransition")(
    function* (params: {
      readonly cardId: string;
      readonly agentId: string;
      readonly sessionId: string;
      readonly leaseToken: number;
      readonly workState?: BatesWorkState | undefined;
      readonly nowStr: string;
      readonly note?: string | undefined;
    }) {
      const openRows = yield* sql<BatesWorkSegment>`
      SELECT * FROM card_work_segments
      WHERE card_id = ${params.cardId} AND ended_at IS NULL
      ORDER BY started_at DESC, rowid DESC LIMIT 1
    `;
      const openSeg = openRows[0];
      if (params.workState === "waiting_for_input") {
        if (openSeg?.kind !== "waiting_input") {
          yield* closeOpenWorkSegments(params.cardId, params.nowStr);
          yield* openWorkSegment({
            card_id: params.cardId,
            agent_id: params.agentId,
            session_id: params.sessionId,
            lease_token: params.leaseToken,
            kind: "waiting_input",
            started_at: params.nowStr,
            note: params.note ?? "",
          });
        }
        return;
      }
      if (params.workState === "working" || openSeg?.kind === "waiting_input") {
        if (openSeg?.kind !== "working") {
          yield* closeOpenWorkSegments(params.cardId, params.nowStr);
          yield* openWorkSegment({
            card_id: params.cardId,
            agent_id: params.agentId,
            session_id: params.sessionId,
            lease_token: params.leaseToken,
            kind: "working",
            started_at: params.nowStr,
            note: params.note ?? "",
          });
        }
      }
    },
  );

  const getActiveLeaseRow = (cardId: string) =>
    Effect.map(
      sql<LeaseRow>`SELECT * FROM leases WHERE card_id = ${cardId} AND status = 'active'`,
      (rows) => rows[0] ?? null,
    );

  const enrichCard = Effect.fn("BatesStore.enrichCard")(function* (card: BatesCard) {
    const segments = yield* listCardWorkSegments(card.id);
    const timing = computeTimingBreakdown(card, segments, nowFn().getTime());
    const deps = yield* listAllDependencies();
    const cardRefs = yield* sql<{
      readonly id: string;
      readonly column: BatesColumn;
      readonly yolo_mode: BatesYoloMode;
    }>`SELECT id, "column", yolo_mode FROM cards`;
    const cardsById = new Map(cardRefs.map((c) => [c.id, c]));
    const blockedBy = getUnresolvedDependencies(card.id, cardsById, deps);
    const yoloNode = solveYoloSubgraph(cardRefs, deps).nodes.get(card.id);
    return {
      ...card,
      elapsed_ms: timing.elapsed_ms,
      active_work_ms: timing.active_work_ms,
      waiting_ms: timing.waiting_ms,
      yolo_role: yoloNode?.role ?? "none",
      yolo_chain_target_ids: [...(yoloNode?.chain_target_ids ?? [])],
      derived_blocked:
        card.column === "blocked" ||
        (card.column !== "done" && card.column !== "archived" && blockedBy.length > 0),
    } satisfies BatesCard;
  });

  const listCardComments = Effect.fn("BatesStore.listCardComments")(function* (
    cardId: string,
    sinceSeq?: number,
    authorType?: BatesActorContext["actor_type"],
  ) {
    const rows =
      sinceSeq !== undefined && sinceSeq > 0 && authorType !== undefined
        ? yield* sql<BatesEvent>`
            SELECT * FROM events
            WHERE entity_type = 'card' AND entity_id = ${cardId}
              AND event_type = 'card.commented' AND seq > ${sinceSeq} AND actor_type = ${authorType}
            ORDER BY seq ASC
          `
        : sinceSeq !== undefined && sinceSeq > 0
          ? yield* sql<BatesEvent>`
              SELECT * FROM events
              WHERE entity_type = 'card' AND entity_id = ${cardId}
                AND event_type = 'card.commented' AND seq > ${sinceSeq}
              ORDER BY seq ASC
            `
          : authorType !== undefined
            ? yield* sql<BatesEvent>`
                SELECT * FROM events
                WHERE entity_type = 'card' AND entity_id = ${cardId}
                  AND event_type = 'card.commented' AND actor_type = ${authorType}
                ORDER BY seq ASC
              `
            : yield* sql<BatesEvent>`
                SELECT * FROM events
                WHERE entity_type = 'card' AND entity_id = ${cardId}
                  AND event_type = 'card.commented'
                ORDER BY seq ASC
              `;
    return rows.map((row): BatesCardComment => {
      const payload = parseJsonObject(row.payload_json);
      const kindParsed = decodeCommentKind(payload["kind"]);
      return {
        id: row.id,
        card_id: row.entity_id,
        author_type: row.actor_type,
        author_id: row.actor_id,
        body:
          typeof payload["body"] === "string" && payload["body"].length > 0
            ? payload["body"]
            : "(empty)",
        kind: kindParsed._tag === "Some" ? kindParsed.value : "note",
        event_seq: row.seq,
        created_at: row.created_at,
      };
    });
  });

  const syncLeaseAckAndBuildInbox = Effect.fn("BatesStore.syncLeaseAckAndBuildInbox")(function* (
    cardRow: CardRow,
    leaseRow: LeaseRow,
    ackCardVersion?: number,
    lastSeenSeq?: number,
  ) {
    let ackedCardVersion =
      leaseRow.acked_card_version ?? leaseRow.claimed_card_version ?? cardRow.version;
    if (ackCardVersion !== undefined && ackCardVersion <= cardRow.version) {
      ackedCardVersion = ackCardVersion;
      yield* sql`UPDATE leases SET acked_card_version = ${ackedCardVersion} WHERE id = ${leaseRow.id}`;
    }

    let nextAckedCommentSeq = leaseRow.acked_comment_seq;
    if (lastSeenSeq !== undefined) {
      nextAckedCommentSeq = Math.max(nextAckedCommentSeq, lastSeenSeq);
    }
    const ackedByVersion = ackCardVersion !== undefined && ackCardVersion === cardRow.version;
    const ackedBySeq =
      lastSeenSeq !== undefined &&
      cardRow.last_human_edit_seq > 0 &&
      lastSeenSeq >= cardRow.last_human_edit_seq;

    if (ackedByVersion && cardRow.last_human_edit_seq > 0) {
      nextAckedCommentSeq = Math.max(nextAckedCommentSeq, cardRow.last_human_edit_seq);
    }
    if (nextAckedCommentSeq > leaseRow.acked_comment_seq) {
      yield* sql`UPDATE leases SET acked_comment_seq = ${nextAckedCommentSeq} WHERE id = ${leaseRow.id}`;
    }
    if ((ackedByVersion || ackedBySeq) && cardRow.needs_agent_sync === 1) {
      const nextSyncSeq = Math.max(cardRow.last_agent_sync_seq, nextAckedCommentSeq);
      yield* sql`
        UPDATE cards SET needs_agent_sync = 0, last_agent_sync_seq = ${nextSyncSeq} WHERE id = ${cardRow.id}
      `;
    }

    const sinceSeq = Math.max(leaseRow.claim_seq ?? 0, nextAckedCommentSeq);
    const unreadHumanComments = yield* listCardComments(cardRow.id, sinceSeq, "user");
    const cardEditedSinceClaim =
      leaseRow.claimed_card_version !== null && cardRow.last_human_edit_version > ackedCardVersion;

    const storedReview = extractReviewDecision(cardRow.metadata_json);
    const reviewDecision =
      storedReview !== null && storedReview.event_seq > sinceSeq ? storedReview : undefined;

    const latestCommentSeq =
      unreadHumanComments.length > 0
        ? unreadHumanComments[unreadHumanComments.length - 1]!.event_seq
        : 0;
    const latestHumanEditSeq = cardEditedSinceClaim ? cardRow.last_human_edit_seq : 0;
    const reviewSeq = reviewDecision !== undefined ? reviewDecision.event_seq : 0;

    return {
      card_version: cardRow.version,
      card_edited_since_claim: cardEditedSinceClaim,
      ...(cardEditedSinceClaim
        ? { updated_title: cardRow.title, updated_description: cardRow.description }
        : {}),
      unread_human_comments: unreadHumanComments,
      ...(reviewDecision !== undefined ? { review_decision: reviewDecision } : {}),
      latest_feedback_seq: Math.max(latestCommentSeq, latestHumanEditSeq, reviewSeq),
    } satisfies BatesAgentInbox;
  });

  const assertCardAckedForSubmit = Effect.fn("BatesStore.assertCardAckedForSubmit")(function* (
    cardRow: CardRow,
    leaseRow: LeaseRow,
    ackCardVersion?: number,
    lastSeenSeq?: number,
  ) {
    const claimedVersion = leaseRow.claimed_card_version ?? cardRow.version;
    const ackedVersion = leaseRow.acked_card_version ?? claimedVersion;
    if (cardRow.last_human_edit_version <= claimedVersion) return;

    const humanEditedSinceAck = cardRow.last_human_edit_version > ackedVersion;
    const explicitWrongAck = ackCardVersion !== undefined && ackCardVersion !== cardRow.version;
    const ackedNow = ackCardVersion === cardRow.version;

    if (explicitWrongAck || (humanEditedSinceAck && !ackedNow)) {
      const sinceSeq = Math.max(leaseRow.claim_seq ?? 0, lastSeenSeq ?? 0);
      const unread = yield* listCardComments(cardRow.id, sinceSeq, "user");
      return yield* new CardUpdatedAckRequired({
        cardId: cardRow.id,
        cardVersion: cardRow.version,
        unreadCommentCount: unread.length,
        detail:
          "CARD_UPDATED_ACK_REQUIRED: Card was updated by operator; acknowledge latest card_version and human comments before submitting",
      });
    }
  });

  const recordSubmitAck = Effect.fn("BatesStore.recordSubmitAck")(function* (
    cardRow: CardRow,
    leaseRow: LeaseRow,
    ackCardVersion?: number,
    lastSeenSeq?: number,
  ) {
    let nextAckedCommentSeq = leaseRow.acked_comment_seq;
    if (lastSeenSeq !== undefined) {
      nextAckedCommentSeq = Math.max(nextAckedCommentSeq, lastSeenSeq);
    }
    if (ackCardVersion !== undefined && ackCardVersion === cardRow.version) {
      yield* sql`UPDATE leases SET acked_card_version = ${ackCardVersion} WHERE id = ${leaseRow.id}`;
      if (cardRow.last_human_edit_seq > 0) {
        nextAckedCommentSeq = Math.max(nextAckedCommentSeq, cardRow.last_human_edit_seq);
      }
    }
    if (nextAckedCommentSeq > leaseRow.acked_comment_seq) {
      yield* sql`UPDATE leases SET acked_comment_seq = ${nextAckedCommentSeq} WHERE id = ${leaseRow.id}`;
    }
  });

  const validateActiveLease = Effect.fn("BatesStore.validateActiveLease")(function* (
    cardId: string,
    leaseToken: number,
    agentId: string,
    nowStr: string,
  ) {
    const active = yield* getActiveLeaseRow(cardId);
    if (!active) {
      const newer = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present FROM leases WHERE card_id = ${cardId} AND lease_token > ${leaseToken} LIMIT 1
      `;
      if (newer[0]?.present === 1) {
        return yield* new Conflict({
          reason: "lease_superseded",
          cardId,
          leaseToken,
          detail: `Lease token ${leaseToken} for card '${cardId}' has been superseded`,
        });
      }
      return yield* new LeaseExpired({
        cardId,
        leaseToken,
        detail: `No active lease found for card '${cardId}' (token ${leaseToken})`,
      });
    }

    if (active.lease_token !== leaseToken) {
      return yield* new Conflict({
        reason: "lease_superseded",
        cardId,
        leaseToken,
        activeLeaseToken: active.lease_token,
        detail: `Lease token ${leaseToken} for card '${cardId}' superseded by token ${active.lease_token}`,
      });
    }

    if (active.agent_id !== agentId) {
      return yield* new PolicyViolation({
        reason: "policy_denied",
        cardId,
        detail: `Lease token ${leaseToken} for card '${cardId}' belongs to agent '${active.agent_id}'`,
      });
    }

    if (active.lease_expires_at <= nowStr) {
      return yield* new LeaseExpired({
        cardId,
        leaseToken,
        expiredAt: active.lease_expires_at,
        detail: `Lease token ${leaseToken} for card '${cardId}' expired at ${active.lease_expires_at}`,
      });
    }

    return active;
  });

  const upsertAgentActivity = Effect.fn("BatesStore.upsertAgentActivity")(function* (
    actor: BatesActorContext,
    opts: {
      readonly status?: BatesAgentStatus;
      readonly current_card_id?: string | null;
      readonly department_id?: string | null;
      readonly latest_artifact_id?: string | null;
      readonly display_name?: string;
      readonly nowStr: string;
    },
  ) {
    if (actor.actor_type !== "agent") return;
    const existingRows = yield* sql<AgentRow>`SELECT * FROM agents WHERE id = ${actor.actor_id}`;
    const existing = existingRows[0];
    const role = actor.role ?? existing?.role ?? inferAgentRole(actor.actor_id);
    const harness = actor.harness ?? existing?.harness ?? null;
    const displayName =
      opts.display_name ?? actor.display_name ?? existing?.display_name ?? actor.actor_id;

    if (existing) {
      yield* sql`
        UPDATE agents
        SET display_name = ${displayName},
            status = ${opts.status ?? existing.status},
            current_card_id = ${opts.current_card_id !== undefined ? opts.current_card_id : existing.current_card_id},
            department_id = COALESCE(department_id, ${opts.department_id ?? null}),
            latest_artifact_id = COALESCE(${opts.latest_artifact_id ?? null}, latest_artifact_id),
            role = ${role},
            harness = ${harness},
            last_seen_at = ${opts.nowStr}
        WHERE id = ${actor.actor_id}
      `;
    } else {
      yield* sql`
        INSERT INTO agents (
          id, display_name, department_id, seat_id, avatar_seed,
          avatar_config_json, status, current_card_id, latest_artifact_id,
          role, harness, last_seen_at
        ) VALUES (
          ${actor.actor_id}, ${displayName}, ${opts.department_id ?? null}, NULL, ${actor.actor_id},
          ${"{}"}, ${opts.status ?? "idle"}, ${opts.current_card_id ?? null},
          ${opts.latest_artifact_id ?? null}, ${role}, ${harness}, ${opts.nowStr}
        )
      `;
    }
  });

  const releaseAgentFromCard = (
    agentId: string,
    cardId: string,
    nowStr: string,
    nextStatus: BatesAgentStatus = "idle",
  ) =>
    sql`
      UPDATE agents
      SET status = ${nextStatus}, current_card_id = NULL, last_seen_at = ${nowStr}
      WHERE id = ${agentId} AND (current_card_id = ${cardId} OR current_card_id IS NULL)
    `.pipe(Effect.asVoid);

  const sweepExpiredLeasesInTx = Effect.fn("BatesStore.sweepExpiredLeasesInTx")(function* (
    nowStr: string,
    systemActor: BatesActorContext,
  ) {
    const expiredRows = yield* sql<LeaseRow>`
      SELECT * FROM leases
      WHERE status = 'active' AND lease_expires_at <= ${nowStr}
      ORDER BY lease_expires_at ASC, lease_token ASC
    `;
    const expiredLeaseIds: Array<string> = [];
    const requeuedCardIds: Array<string> = [];
    const deadLetteredCardIds: Array<string> = [];
    const events: Array<BatesEvent> = [];

    for (const lease of expiredRows) {
      yield* sql`UPDATE leases SET status = 'expired' WHERE id = ${lease.id}`;
      yield* closeOpenWorkSegments(lease.card_id, nowStr);

      const cardRow = yield* getCardRowOrThrow(lease.card_id);
      const beforeCard = mapCardRow(cardRow);
      const nextReclaimCount = beforeCard.reclaim_count + 1;
      const deadLettered = nextReclaimCount >= beforeCard.max_reclaims;
      const nextColumn: BatesColumn = deadLettered ? "blocked" : "ready";

      if (deadLettered) {
        yield* openWorkSegment({
          card_id: beforeCard.id,
          agent_id: lease.agent_id,
          session_id: lease.session_id,
          lease_token: lease.lease_token,
          kind: "blocked",
          started_at: nowStr,
          note: "dead-lettered after max_reclaims",
        });
      }

      const updatedRows = yield* sql<CardRow>`
        UPDATE cards
        SET "column" = ${nextColumn},
            reclaim_count = ${nextReclaimCount},
            version = version + 1,
            updated_at = ${nowStr}
        WHERE id = ${beforeCard.id}
        RETURNING *
      `;
      const afterCard = yield* enrichCard(mapCardRow(updatedRows[0]!));
      yield* releaseAgentFromCard(
        lease.agent_id,
        beforeCard.id,
        nowStr,
        deadLettered ? "blocked" : "idle",
      );

      const evt = yield* appendEvent({
        event_type: deadLettered ? "card.dead_lettered" : "card.lease_expired",
        entity_type: "card",
        entity_id: beforeCard.id,
        actor: systemActor,
        before_json: encodeJson(beforeCard),
        after_json: encodeJson(afterCard),
        payload_json: encodeJson({
          lease_id: lease.id,
          lease_token: lease.lease_token,
          agent_id: lease.agent_id,
          reclaim_count: nextReclaimCount,
          max_reclaims: beforeCard.max_reclaims,
        }),
        created_at: nowStr,
      });

      expiredLeaseIds.push(lease.id);
      if (deadLettered) deadLetteredCardIds.push(beforeCard.id);
      else requeuedCardIds.push(beforeCard.id);
      events.push(evt);
    }

    return {
      expired_lease_ids: expiredLeaseIds,
      requeued_card_ids: requeuedCardIds,
      dead_lettered_card_ids: deadLetteredCardIds,
      events,
    } satisfies SweepExpiredLeasesResult;
  });

  const sweepExpiredLeasesIfNeeded = Effect.fn("BatesStore.sweepExpiredLeasesIfNeeded")(function* (
    nowStr: string,
  ) {
    const rows = yield* sql<{ readonly has_expired: number }>`
      SELECT 1 AS has_expired FROM leases WHERE status = 'active' AND lease_expires_at <= ${nowStr} LIMIT 1
    `;
    if (rows[0]?.has_expired !== 1) return null;
    return yield* sweepExpiredLeasesInTx(nowStr, {
      actor_type: "system",
      actor_id: "lease-sweeper",
    });
  });

  const readBoardConfig = Effect.fn("BatesStore.readBoardConfig")(function* () {
    const rows = yield* sql<{ readonly config_json: string }>`
      SELECT config_json FROM board_meta ORDER BY created_at ASC LIMIT 1
    `;
    const raw = rows[0]?.config_json;
    return raw ? parseJsonObject(raw) : null;
  });

  const getReceiptTrustPolicy = Effect.fn("BatesStore.getReceiptTrustPolicy")(function* () {
    const cfg = yield* readBoardConfig();
    if (!cfg || cfg["receipt_policy"] === undefined || cfg["receipt_policy"] === null) {
      return null;
    }
    const parsed = decodeReceiptTrustPolicy(cfg["receipt_policy"]);
    if (parsed._tag === "None") {
      return yield* new PolicyViolation({
        reason: "policy_violation",
        detail: "Board config_json contains invalid receipt_policy",
      });
    }
    return parsed.value satisfies BatesReceiptTrustPolicy;
  });

  const listPendingDecisions = Effect.fn("BatesStore.listPendingDecisions")(function* (filter?: {
    readonly department?: string;
    readonly repo?: string;
  }) {
    const rows = yield* sql<BatesPendingDecisionSummary>`
      SELECT id, version, title, scope, scope_target, status, rule_kind, rule_key
      FROM decisions
      WHERE status IN ('proposed', 'conflict')
      ORDER BY created_at ASC, id ASC
    `;
    if (!filter?.department && !filter?.repo) return rows;
    return rows.filter((d) => {
      if (d.scope === "global") return true;
      if (d.scope === "department") {
        return (
          !filter.department || d.scope_target === null || d.scope_target === filter.department
        );
      }
      if (d.scope === "repo") {
        return (
          !filter.repo || d.scope_target === null || repoTargetsMatch(d.scope_target, filter.repo)
        );
      }
      return true;
    });
  });

  const assertDecisionGateForClaim = Effect.fn("BatesStore.assertDecisionGateForClaim")(function* (
    card: Pick<BatesCard, "id" | "repo" | "department">,
    overrideDept?: string,
  ) {
    const cfg = yield* readBoardConfig();
    if (cfg?.["enforce_decision_gate"] === false) return;
    const effectiveDept = card.department ?? overrideDept ?? null;
    const rows = yield* sql<BatesPendingDecisionSummary>`
      SELECT id, version, title, scope, scope_target, status, rule_kind, rule_key
      FROM decisions WHERE status IN ('proposed', 'conflict')
      ORDER BY created_at ASC, id ASC
    `;
    const blocking = rows.filter((d) => {
      if (d.scope === "global") return true;
      if (d.scope === "repo") {
        return (
          d.scope_target === null ||
          (card.repo !== null && repoTargetsMatch(d.scope_target, card.repo))
        );
      }
      if (d.scope === "department") {
        return (
          d.scope_target === null || (effectiveDept !== null && d.scope_target === effectiveDept)
        );
      }
      return false;
    });
    if (blocking.length > 0) {
      return yield* new DecisionApprovalRequired({
        cardId: card.id,
        pendingDecisionIds: blocking.map((d) => d.id),
        detail: `Cannot claim card '${card.id}' while ${blocking.length} matching decision(s) await approval`,
      });
    }
  });

  const allocateGroupDisplayId = Effect.fn("BatesStore.allocateGroupDisplayId")(function* (
    groupRef: string,
    nowStr: string,
    explicitSeq?: number,
    explicitDisplayId?: string,
  ) {
    const rows = yield* sql<BatesGroup>`
      SELECT * FROM groups WHERE id = ${groupRef} OR UPPER(prefix) = UPPER(${groupRef}) LIMIT 1
    `;
    const group = rows[0];
    if (!group) {
      return yield* new NotFound({
        entityType: "group",
        entityId: groupRef,
        detail: `Group not found: ${groupRef}`,
      });
    }
    const seq = explicitSeq ?? group.next_seq;
    const nextSeq = Math.max(group.next_seq, seq + 1);
    yield* sql`UPDATE groups SET next_seq = ${nextSeq}, updated_at = ${nowStr} WHERE id = ${group.id}`;
    return {
      group_id: group.id,
      display_seq: seq,
      display_id: explicitDisplayId ?? formatDisplayId(group.prefix, seq),
    };
  });

  const computePendingFeedbackCards = Effect.fn("BatesStore.computePendingFeedbackCards")(
    function* (filter?: { readonly department?: string; readonly repo?: string }) {
      const cardRows = yield* sql<CardRow>`
      SELECT * FROM cards WHERE "column" IN ('ready', 'in_progress', 'review')
      ORDER BY rank ASC, created_at ASC, id ASC
    `;
      const activeLeases = yield* sql<LeaseRow>`SELECT * FROM leases WHERE status = 'active'`;
      const activeByCard = new Map(activeLeases.map((l) => [l.card_id, l]));
      const items: Array<BatesPendingFeedbackCard> = [];

      for (const cardRow of cardRows) {
        if (filter?.department !== undefined && cardRow.department !== filter.department) continue;
        if (filter?.repo !== undefined && cardRow.repo !== filter.repo) continue;
        const leaseRow = activeByCard.get(cardRow.id);
        const sinceSeq =
          (cardRow.column === "in_progress" || cardRow.column === "review") && leaseRow
            ? Math.max(leaseRow.claim_seq ?? 0, leaseRow.acked_comment_seq)
            : cardRow.last_agent_sync_seq;
        const unread = yield* listCardComments(cardRow.id, sinceSeq, "user");
        const needsSync = cardRow.needs_agent_sync === 1;
        if (!needsSync && unread.length === 0) continue;
        const reviewDecision = extractReviewDecision(cardRow.metadata_json);
        const showVerdict = reviewDecision !== null && (needsSync || cardRow.column === "review");
        items.push({
          card_id: cardRow.id,
          title: cardRow.title,
          column: cardRow.column,
          version: cardRow.version,
          unread_comment_count: unread.length,
          last_human_comment: unread.length > 0 ? unread[unread.length - 1]!.body : null,
          needs_agent_sync: needsSync,
          ...(showVerdict ? { review_verdict: reviewDecision.verdict } : {}),
        });
      }
      return items;
    },
  );

  const insertReceiptInTx = Effect.fn("BatesStore.insertReceiptInTx")(function* (params: {
    readonly cardId: string;
    readonly agentId: string;
    readonly leaseToken: number;
    readonly branch: string;
    readonly commitShas: ReadonlyArray<string>;
    readonly diffstat: string;
    readonly testCommand: string;
    readonly testExitCode: number;
    readonly testOutputTail: string;
    readonly artifactIds: ReadonlyArray<string>;
    readonly verificationMode: BatesReceipt["verification_mode"];
    readonly verificationDetails: Record<string, unknown> | null;
    readonly verifiedAt: string | null;
    readonly createdAt: string;
  }) {
    const id = createId("rcpt");
    const rows = yield* sql<ReceiptRow>`
      INSERT INTO receipts (
        id, card_id, agent_id, lease_token, branch,
        commit_shas_json, diffstat, test_command, test_exit_code, test_output_tail,
        artifact_ids_json, verification_mode, verification_details_json, verified_at, created_at
      ) VALUES (
        ${id}, ${params.cardId}, ${params.agentId}, ${params.leaseToken}, ${params.branch},
        ${encodeJson(params.commitShas)}, ${params.diffstat}, ${params.testCommand},
        ${params.testExitCode}, ${params.testOutputTail}, ${encodeJson(params.artifactIds)},
        ${params.verificationMode},
        ${params.verificationDetails ? encodeJson(params.verificationDetails) : null},
        ${params.verifiedAt}, ${params.createdAt}
      )
      RETURNING *
    `;
    return mapReceiptRow(rows[0]!);
  });

  const verifySubmittedReceipt = Effect.fn("BatesStore.verifySubmittedReceipt")(function* (
    card: BatesCard,
    rawReceipt: BatesReceiptSubmission | ArtifactReceiptSubmission,
  ) {
    if (isArtifactReceiptSubmission(rawReceipt)) {
      const result = yield* Effect.promise(() => verifyArtifactReceipt(rawReceipt, { now: nowFn }));
      if (!result.valid) {
        return yield* new PolicyViolation({
          reason: "receipt_invalid",
          cardId: card.id,
          detail: result.error_message ?? "Artifact receipt verification failed",
        });
      }
      const policy = yield* getReceiptTrustPolicy();
      yield* assertReceiptTrustPolicy(card.id, result.verification_mode, policy);
      return {
        kind: "artifact" as const,
        result,
        submission: rawReceipt,
      };
    }

    const decoded = decodeReceiptSubmission(rawReceipt);
    if (decoded._tag === "None") {
      return yield* new PolicyViolation({
        reason: "receipt_invalid",
        cardId: card.id,
        detail: "Invalid receipt submission",
      });
    }
    const submission = decoded.value;
    const verification = yield* verifier.verifyEffect({
      card,
      submission,
      repo_path: submission.repo_path,
      worktree_path: submission.worktree_path ?? card.worktree_path ?? undefined,
    });
    if (!verification.valid) {
      return yield* new PolicyViolation({
        reason: "receipt_invalid",
        cardId: card.id,
        detail: verification.error_message ?? "Receipt verification failed",
      });
    }
    const policy = yield* getReceiptTrustPolicy();
    yield* assertReceiptTrustPolicy(card.id, verification.verification_mode, policy);
    return {
      kind: "git" as const,
      verification,
      submission,
    };
  });

  return BatesStore.of({
    upsertBoardMeta: Effect.fn("BatesStore.upsertBoardMeta")(function* (input, actor) {
      return yield* runTx(
        "upsertBoardMeta",
        Effect.gen(function* () {
          const ts = nowIso();
          const existing = yield* sql<BatesBoardMeta>`
            SELECT * FROM board_meta ORDER BY created_at ASC LIMIT 1
          `;
          const prev = existing[0];
          const id = input.id ?? prev?.id ?? "default";
          const rows = yield* sql<BatesBoardMeta>`
            INSERT INTO board_meta (id, name, description, config_json, created_at, updated_at)
            VALUES (${id}, ${input.name}, ${input.description ?? prev?.description ?? ""}, ${input.config_json ?? prev?.config_json ?? "{}"}, ${prev?.created_at ?? ts}, ${ts})
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              description = excluded.description,
              config_json = excluded.config_json,
              updated_at = excluded.updated_at
            RETURNING *
          `;
          const meta = rows[0]!;
          yield* appendEvent({
            event_type: "board.updated",
            entity_type: "board",
            entity_id: meta.id,
            actor,
            after_json: encodeJson(meta),
            created_at: ts,
          });
          return meta;
        }),
      );
    }),

    getBoardMeta: Effect.fn("BatesStore.getBoardMeta")(function* () {
      return yield* runQuery(
        "getBoardMeta",
        Effect.map(
          sql<BatesBoardMeta>`SELECT * FROM board_meta ORDER BY created_at ASC LIMIT 1`,
          (rows) => rows[0] ?? null,
        ),
      );
    }),

    upsertDepartment: Effect.fn("BatesStore.upsertDepartment")(function* (input, actor) {
      return yield* runTx(
        "upsertDepartment",
        Effect.gen(function* () {
          const ts = nowIso();
          const rows = yield* sql<BatesDepartment>`
            INSERT INTO departments (
              id, name, hue, wip_limit, model_policy_json, budget_cap_usd, room_zone_json, created_at
            ) VALUES (
              ${input.id}, ${input.name}, ${input.hue ?? "#6fa8dc"}, ${input.wip_limit ?? 1},
              ${input.model_policy_json ?? "{}"}, ${input.budget_cap_usd ?? null},
              ${input.room_zone_json ?? "{}"}, ${ts}
            )
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              hue = excluded.hue,
              wip_limit = excluded.wip_limit,
              model_policy_json = excluded.model_policy_json,
              budget_cap_usd = excluded.budget_cap_usd,
              room_zone_json = excluded.room_zone_json
            RETURNING *
          `;
          const dept = rows[0]!;
          yield* appendEvent({
            event_type: "department.upserted",
            entity_type: "department",
            entity_id: dept.id,
            actor,
            after_json: encodeJson(dept),
            created_at: ts,
          });
          return dept;
        }),
      );
    }),

    getDepartment: Effect.fn("BatesStore.getDepartment")(function* (id) {
      return yield* runQuery(
        "getDepartment",
        Effect.map(
          sql<BatesDepartment>`SELECT * FROM departments WHERE id = ${id}`,
          (r) => r[0] ?? null,
        ),
      );
    }),

    listDepartmentCapacities: Effect.fn("BatesStore.listDepartmentCapacities")(function* () {
      return yield* runTx(
        "listDepartmentCapacities",
        Effect.gen(function* () {
          yield* sweepExpiredLeasesIfNeeded(nowIso());
          const depts = yield* sql<BatesDepartment>`
            SELECT * FROM departments ORDER BY created_at ASC, id ASC
          `;
          const counts = yield* sql<{
            readonly department_id: string;
            readonly active_count: number;
          }>`
            SELECT c.department AS department_id, COUNT(DISTINCT c.id) AS active_count
            FROM cards c
            LEFT JOIN leases l ON l.card_id = c.id AND l.status = 'active'
            WHERE c.department IS NOT NULL AND (l.id IS NOT NULL OR c."column" = 'in_progress')
            GROUP BY c.department
          `;
          const countMap = new Map(counts.map((c) => [c.department_id, c.active_count]));
          return depts.map((dept) => {
            const activeCount = countMap.get(dept.id) ?? 0;
            return {
              ...dept,
              active_count: activeCount,
              at_capacity: dept.wip_limit > 0 && activeCount >= dept.wip_limit,
            } satisfies DepartmentCapacity;
          });
        }),
      );
    }),

    createGroup: Effect.fn("BatesStore.createGroup")(function* (input, actor) {
      return yield* runTx(
        "createGroup",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<{
            readonly group: BatesGroup;
            readonly event: BatesEvent;
          }>(input.idempotency_key, "create_group");
          if (hit) return hit;

          const name = input.name.trim();
          if (name.length === 0) {
            return yield* new PolicyViolation({
              reason: "validation_error",
              detail: "Group name must be non-empty",
            });
          }
          const parsedPrefix = decodeGroupPrefix(input.prefix);
          if (parsedPrefix._tag === "None") {
            return yield* new PolicyViolation({
              reason: "validation_error",
              detail: `Invalid group prefix: ${input.prefix}`,
            });
          }
          const prefix = parsedPrefix.value;
          const dup = yield* sql<{ readonly id: string }>`
            SELECT id FROM groups WHERE UPPER(prefix) = UPPER(${prefix})
          `;
          if (dup.length > 0) {
            return yield* new Conflict({
              reason: "duplicate_prefix",
              detail: `Group prefix '${prefix}' already exists`,
            });
          }
          const maxPosRows = yield* sql<{ readonly max_pos: number }>`
            SELECT COALESCE(MAX(position), -1) AS max_pos FROM groups
          `;
          const position = input.position ?? (maxPosRows[0]?.max_pos ?? -1) + 1;
          const nextSeq = input.next_seq ?? 1;
          const ts = nowIso();
          const id = input.id ?? createId("grp");
          const rows = yield* sql<BatesGroup>`
            INSERT INTO groups (id, name, prefix, color, position, next_seq, created_at, updated_at)
            VALUES (${id}, ${name}, ${prefix}, ${input.color ?? null}, ${position}, ${nextSeq}, ${ts}, ${ts})
            RETURNING *
          `;
          const group = rows[0]!;
          const event = yield* appendEvent({
            event_type: "group.created",
            entity_type: "group",
            entity_id: group.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            after_json: encodeJson(group),
            created_at: ts,
          });
          const result = { group, event };
          yield* saveIdempotency(input.idempotency_key, "create_group", actor.actor_id, result, ts);
          return result;
        }),
      );
    }),

    getGroup: Effect.fn("BatesStore.getGroup")(function* (idOrPrefix) {
      return yield* runQuery(
        "getGroup",
        Effect.map(
          sql<BatesGroup>`SELECT * FROM groups WHERE id = ${idOrPrefix} OR UPPER(prefix) = UPPER(${idOrPrefix}) LIMIT 1`,
          (r) => r[0] ?? null,
        ),
      );
    }),

    createCard: Effect.fn("BatesStore.createCard")(function* (input, actor) {
      return yield* runTx(
        "createCard",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<{
            readonly card: BatesCard;
            readonly depends_on: ReadonlyArray<string>;
            readonly event: BatesEvent;
          }>(input.idempotency_key, "create_task");
          if (hit) return hit;

          const ts = nowIso();
          const id = input.id ?? createId("card");
          const column = input.column ?? "backlog";
          if (column === "done" && input.requires_approval) {
            return yield* new PolicyViolation({
              reason: "policy_denied",
              cardId: id,
              detail: "A card requiring human approval cannot start in Done",
            });
          }
          const yoloMode: BatesYoloMode = input.yolo_mode ?? "off";
          if (decodeYoloMode(yoloMode)._tag === "None") {
            return yield* new PolicyViolation({
              reason: "validation_error",
              detail: `Invalid yolo_mode: ${String(yoloMode)}`,
            });
          }

          const lastRankRows = yield* sql<{ readonly rank: string }>`
            SELECT rank FROM cards ORDER BY rank DESC LIMIT 1
          `;
          const rank = input.rank ?? generateKeyBetween(lastRankRows[0]?.rank ?? null, null);

          const metaObj = parseJsonObject(input.metadata_json ?? "{}");
          if (input.requires_approval) metaObj["requires_approval"] = true;
          const metadataJson = encodeJson(metaObj);

          let groupId: string | null = null;
          let displaySeq: number | null = input.display_seq ?? null;
          let displayId: string | null = input.display_id ?? null;
          if (input.group_id) {
            const alloc = yield* allocateGroupDisplayId(
              input.group_id,
              ts,
              input.display_seq,
              input.display_id,
            );
            groupId = alloc.group_id;
            displaySeq = alloc.display_seq;
            displayId = alloc.display_id;
          }

          const startedAt = column === "in_progress" ? ts : null;
          const completedAt = column === "done" ? ts : null;

          yield* sql`
            INSERT INTO cards (
              id, title, description, "column", priority, rank,
              department, repo, branch, worktree_path, pr_url, target_release,
              semver_bump, version, reclaim_count, max_reclaims,
              tags_json, metadata_json, started_at, completed_at,
              group_id, display_seq, display_id, yolo_mode,
              write_scope_json, category_slug, created_at, updated_at
            ) VALUES (
              ${id}, ${input.title}, ${input.description ?? ""}, ${column},
              ${input.priority ?? "P1"}, ${rank}, ${input.department ?? null},
              ${input.repo ?? null}, ${input.branch ?? null}, ${input.worktree_path ?? null},
              ${input.pr_url ?? null}, ${input.target_release ?? null},
              ${input.semver_bump ?? "none"}, 1, 0, ${input.max_reclaims ?? 3},
              ${encodeJson(input.tags ?? [])}, ${metadataJson}, ${startedAt}, ${completedAt},
              ${groupId}, ${displaySeq}, ${displayId}, ${yoloMode},
              ${encodeJson(input.write_scope ?? [])}, ${input.category_slug ?? null},
              ${ts}, ${ts}
            )
          `;

          const dependsOn = Array.from(new Set(input.depends_on ?? []));
          for (const depId of dependsOn) {
            yield* getCardRowOrThrow(depId);
            const allDeps = yield* listAllDependencies();
            yield* assertAcyclic(allDeps, id, depId);
            yield* sql`
              INSERT INTO card_dependencies (card_id, depends_on_id, created_at)
              VALUES (${id}, ${depId}, ${ts})
            `;
          }

          const insertedRow = yield* getCardRowOrThrow(id);
          const card = yield* enrichCard(mapCardRow(insertedRow));
          yield* upsertAgentActivity(actor, { department_id: card.department, nowStr: ts });
          const event = yield* appendEvent({
            event_type: "card.created",
            entity_type: "card",
            entity_id: card.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            after_json: encodeJson(card),
            payload_json: encodeJson({ depends_on: dependsOn }),
            created_at: ts,
          });
          const result = { card, depends_on: dependsOn, event };
          yield* saveIdempotency(input.idempotency_key, "create_task", actor.actor_id, result, ts);
          return result;
        }),
      );
    }),

    getCard: Effect.fn("BatesStore.getCard")(function* (id) {
      return yield* runQuery(
        "getCard",
        Effect.gen(function* () {
          const rows = yield* sql<CardRow>`SELECT * FROM cards WHERE id = ${id}`;
          const row = rows[0];
          return row ? yield* enrichCard(mapCardRow(row)) : null;
        }),
      );
    }),

    listCards: Effect.fn("BatesStore.listCards")(function* (filter) {
      return yield* runQuery(
        "listCards",
        Effect.gen(function* () {
          const rows =
            filter?.column !== undefined && filter?.department !== undefined
              ? yield* sql<CardRow>`
                  SELECT * FROM cards WHERE "column" = ${filter.column} AND department = ${filter.department}
                  ORDER BY rank ASC, created_at ASC, id ASC
                `
              : filter?.column !== undefined
                ? yield* sql<CardRow>`
                    SELECT * FROM cards WHERE "column" = ${filter.column}
                    ORDER BY rank ASC, created_at ASC, id ASC
                  `
                : filter?.department !== undefined
                  ? yield* sql<CardRow>`
                      SELECT * FROM cards WHERE department = ${filter.department}
                      ORDER BY rank ASC, created_at ASC, id ASC
                    `
                  : yield* sql<CardRow>`
                      SELECT * FROM cards ORDER BY rank ASC, created_at ASC, id ASC
                    `;
          return yield* Effect.forEach(rows, (r) => enrichCard(mapCardRow(r)));
        }),
      );
    }),

    updateCard: Effect.fn("BatesStore.updateCard")(function* (input, actor) {
      return yield* runTx(
        "updateCard",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<{
            readonly card: BatesCard;
            readonly event: BatesEvent;
          }>(input.idempotency_key, "update_card");
          if (hit) return hit;

          const existingRow = yield* getCardRowOrThrow(input.id);
          const existing = mapCardRow(existingRow);
          if (existing.version !== input.expected_version) {
            return yield* new Conflict({
              reason: "version_conflict",
              cardId: existing.id,
              expectedVersion: input.expected_version,
              actualVersion: existing.version,
              detail: `Card '${existing.id}' version mismatch: expected ${input.expected_version}, actual ${existing.version}`,
            });
          }

          if (actor.actor_type === "agent" && existing.column !== "backlog") {
            if (
              (input.title !== undefined && input.title !== existing.title) ||
              (input.description !== undefined && input.description !== existing.description)
            ) {
              return yield* new PolicyViolation({
                reason: "policy_denied",
                cardId: existing.id,
                detail: `Agent '${actor.actor_id}' cannot edit title or description in column '${existing.column}'`,
              });
            }
          }

          const ts = nowIso();
          const nextColumn = input.column ?? existing.column;
          const metaObj = parseJsonObject(input.metadata_json ?? existing.metadata_json);
          if (input.requires_approval === true) metaObj["requires_approval"] = true;
          else if (input.requires_approval === false) delete metaObj["requires_approval"];
          const metadataJson = encodeJson(metaObj);

          if (nextColumn !== existing.column) {
            yield* closeOpenWorkSegments(existing.id, ts);
            if (nextColumn === "blocked" || nextColumn === "review") {
              yield* openWorkSegment({
                card_id: existing.id,
                agent_id: actor.actor_id,
                session_id: actor.session_id ?? "manual",
                lease_token: 0,
                kind: nextColumn === "blocked" ? "blocked" : "review",
                started_at: ts,
              });
            }
          }

          const updatedRows = yield* sql<CardRow>`
            UPDATE cards
            SET title = ${input.title ?? existing.title},
                description = ${input.description ?? existing.description},
                "column" = ${nextColumn},
                priority = ${input.priority ?? existing.priority},
                rank = ${input.rank ?? existing.rank},
                department = ${input.department !== undefined ? input.department : existing.department},
                repo = ${input.repo !== undefined ? input.repo : existing.repo},
                branch = ${input.branch !== undefined ? input.branch : existing.branch},
                worktree_path = ${input.worktree_path !== undefined ? input.worktree_path : existing.worktree_path},
                pr_url = ${input.pr_url !== undefined ? input.pr_url : existing.pr_url},
                target_release = ${input.target_release !== undefined ? input.target_release : existing.target_release},
                semver_bump = ${input.semver_bump ?? existing.semver_bump},
                max_reclaims = ${input.max_reclaims ?? existing.max_reclaims},
                tags_json = ${encodeJson(input.tags ?? existing.tags)},
                metadata_json = ${metadataJson},
                yolo_mode = ${input.yolo_mode ?? existing.yolo_mode ?? "off"},
                version = version + 1,
                updated_at = ${ts}
            WHERE id = ${existing.id} AND version = ${input.expected_version}
            RETURNING *
          `;
          const updatedRow = updatedRows[0];
          if (!updatedRow) {
            return yield* new Conflict({
              reason: "version_conflict",
              cardId: existing.id,
              expectedVersion: input.expected_version,
              detail: `Card '${existing.id}' updated concurrently`,
            });
          }

          const activeLease = yield* getActiveLeaseRow(existing.id);
          const afterCard = yield* enrichCard(mapCardRow(updatedRow));
          const event = yield* appendEvent({
            event_type: nextColumn !== existing.column ? "card.moved" : "card.updated",
            entity_type: "card",
            entity_id: afterCard.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            before_json: encodeJson(existing),
            after_json: encodeJson(afterCard),
            created_at: ts,
          });

          if (actor.actor_type === "user") {
            const markNeedsSync =
              !activeLease &&
              (existing.column === "review" ||
                existing.column === "in_progress" ||
                existing.column === "blocked")
                ? 1
                : updatedRow.needs_agent_sync;
            yield* sql`
              UPDATE cards
              SET last_human_edit_version = ${afterCard.version},
                  last_human_edit_seq = ${event.seq},
                  needs_agent_sync = ${markNeedsSync}
              WHERE id = ${afterCard.id}
            `;
          }

          const result = { card: afterCard, event };
          yield* saveIdempotency(input.idempotency_key, "update_card", actor.actor_id, result, ts);
          return result;
        }),
      );
    }),

    addDependency: Effect.fn("BatesStore.addDependency")(function* (input, actor) {
      return yield* runTx(
        "addDependency",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<{
            readonly dependency: BatesDependency;
            readonly event: BatesEvent;
          }>(input.idempotency_key, "add_dependency");
          if (hit) return hit;

          yield* getCardRowOrThrow(input.card_id);
          yield* getCardRowOrThrow(input.depends_on_id);
          const allDeps = yield* listAllDependencies();
          yield* assertAcyclic(allDeps, input.card_id, input.depends_on_id);

          const ts = nowIso();
          const existing = yield* sql<BatesDependency>`
            SELECT * FROM card_dependencies
            WHERE card_id = ${input.card_id} AND depends_on_id = ${input.depends_on_id}
          `;
          const dependency =
            existing[0] ??
            (yield* sql<BatesDependency>`
              INSERT INTO card_dependencies (card_id, depends_on_id, created_at)
              VALUES (${input.card_id}, ${input.depends_on_id}, ${ts})
              RETURNING *
            `)[0]!;

          const event = yield* appendEvent({
            event_type: "dependency.added",
            entity_type: "dependency",
            entity_id: `${input.card_id}:${input.depends_on_id}`,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            after_json: encodeJson(dependency),
            payload_json: encodeJson(dependency),
            created_at: ts,
          });
          const result = { dependency, event };
          yield* saveIdempotency(
            input.idempotency_key,
            "add_dependency",
            actor.actor_id,
            result,
            ts,
          );
          return result;
        }),
      );
    }),

    listDependencies: Effect.fn("BatesStore.listDependencies")(function* (cardId) {
      return yield* runQuery(
        "listDependencies",
        cardId !== undefined
          ? sql<BatesDependency>`
              SELECT * FROM card_dependencies WHERE card_id = ${cardId} ORDER BY created_at ASC, depends_on_id ASC
            `
          : listAllDependencies(),
      );
    }),

    proposeDecision: Effect.fn("BatesStore.proposeDecision")(function* (input, actor) {
      return yield* runTx(
        "proposeDecision",
        Effect.gen(function* () {
          const ts = nowIso();
          const id = input.id ?? createId("dec");
          const status = input.status ?? "proposed";
          const rows = yield* sql<BatesDecision>`
            INSERT INTO decisions (
              id, title, rationale, scope, scope_target, rule_kind, rule_key, rule_value,
              status, proposed_by_actor_type, proposed_by_actor_id,
              approved_by, approved_at, version, created_at, updated_at
            ) VALUES (
              ${id}, ${input.title}, ${input.rationale ?? ""}, ${input.scope},
              ${input.scope_target ?? null}, ${input.rule_kind}, ${input.rule_key}, ${input.rule_value},
              ${status}, ${actor.actor_type}, ${actor.actor_id},
              ${status === "active" ? actor.actor_id : null}, ${status === "active" ? ts : null},
              1, ${ts}, ${ts}
            )
            RETURNING *
          `;
          const decision = rows[0]!;
          yield* appendEvent({
            event_type: status === "active" ? "decision.approved" : "decision.proposed",
            entity_type: "decision",
            entity_id: decision.id,
            actor,
            after_json: encodeJson(decision),
            created_at: ts,
          });
          return decision;
        }),
      );
    }),

    approveDecision: Effect.fn("BatesStore.approveDecision")(function* (id, actor) {
      return yield* runTx(
        "approveDecision",
        Effect.gen(function* () {
          if (actor.actor_type !== "user") {
            return yield* new PolicyViolation({
              reason: "policy_denied",
              detail: "Only a user can approve governance decisions",
            });
          }
          const ts = nowIso();
          const rows = yield* sql<BatesDecision>`
            UPDATE decisions
            SET status = 'active', approved_by = ${actor.actor_id}, approved_at = ${ts},
                version = version + 1, updated_at = ${ts}
            WHERE id = ${id}
            RETURNING *
          `;
          const decision = rows[0];
          if (!decision) {
            return yield* new NotFound({
              entityType: "decision",
              entityId: id,
              detail: `Decision not found: ${id}`,
            });
          }
          yield* appendEvent({
            event_type: "decision.approved",
            entity_type: "decision",
            entity_id: decision.id,
            actor,
            after_json: encodeJson(decision),
            created_at: ts,
          });
          return decision;
        }),
      );
    }),

    commentOnCard: Effect.fn("BatesStore.commentOnCard")(function* (input, actor) {
      return yield* runTx(
        "commentOnCard",
        Effect.gen(function* () {
          const cardRow = yield* getCardRowOrThrow(input.card_id);
          const ts = nowIso();
          if (actor.actor_type === "user" && cardRow.waiting_for_human === 1) {
            yield* sql`
              UPDATE cards SET waiting_for_human = 0, question_text = NULL, asked_at = NULL, asked_by = NULL, updated_at = ${ts}
              WHERE id = ${cardRow.id}
            `;
          }
          const event = yield* appendEvent({
            event_type: "card.commented",
            entity_type: "card",
            entity_id: cardRow.id,
            actor,
            payload_json: encodeJson({
              body: input.body,
              kind: input.kind ?? "note",
              artifact_ids: [],
            }),
            created_at: ts,
          });
          return { event_id: event.id, event_seq: event.seq };
        }),
      );
    }),

    reviewCard: Effect.fn("BatesStore.reviewCard")(function* (input, actor) {
      return yield* runTx(
        "reviewCard",
        Effect.gen(function* () {
          if (actor.actor_type !== "user") {
            return yield* new PolicyViolation({
              reason: "policy_denied",
              cardId: input.card_id,
              detail: "Only a user can issue a review verdict",
            });
          }
          const cardRow = yield* getCardRowOrThrow(input.card_id);
          const card = mapCardRow(cardRow);
          if (input.expected_version !== undefined && card.version !== input.expected_version) {
            return yield* new Conflict({
              reason: "version_conflict",
              cardId: card.id,
              expectedVersion: input.expected_version,
              actualVersion: card.version,
              detail: `Card '${card.id}' version mismatch`,
            });
          }
          if (card.column !== "review") {
            return yield* new PolicyViolation({
              reason: "policy_denied",
              cardId: card.id,
              detail: `Card '${card.id}' must be in 'review' column`,
            });
          }
          const ts = nowIso();
          yield* closeOpenWorkSegments(card.id, ts);
          const verdict: BatesReviewVerdict = input.decision === "approve" ? "approved" : "denied";
          const trimmedNote = input.note && input.note.trim().length > 0 ? input.note.trim() : null;
          const activeLease = yield* getActiveLeaseRow(card.id);
          let targetColumn: BatesColumn = "review";

          if (verdict === "approved" && activeLease) {
            yield* validateActiveLease(card.id, activeLease.lease_token, activeLease.agent_id, ts);
            const until = addSecondsIso(ts, defaultLeaseTtlSeconds);
            yield* sql`
              UPDATE leases SET lease_expires_at = MAX(lease_expires_at, ${until}) WHERE id = ${activeLease.id}
            `;
          } else if (verdict === "denied") {
            if (activeLease && input.release_lease !== true) {
              targetColumn = "in_progress";
              yield* openWorkSegment({
                card_id: card.id,
                agent_id: activeLease.agent_id,
                session_id: activeLease.session_id,
                lease_token: activeLease.lease_token,
                kind: "working",
                started_at: ts,
                note: trimmedNote ?? "Review denied",
              });
            } else {
              targetColumn = "ready";
              if (activeLease) {
                yield* sql`UPDATE leases SET status = 'released' WHERE id = ${activeLease.id}`;
                yield* releaseAgentFromCard(activeLease.agent_id, card.id, ts, "idle");
              }
            }
          }

          const commentEvent = yield* appendEvent({
            event_type: "card.commented",
            entity_type: "card",
            entity_id: card.id,
            actor,
            payload_json: encodeJson({
              body: trimmedNote ?? (verdict === "approved" ? "[APPROVED]" : "[DENIED]"),
              kind: "review_note",
              artifact_ids: [],
            }),
            created_at: ts,
          });

          const expectedSeq = commentEvent.seq + 1;
          const decision: BatesReviewDecision = {
            verdict,
            reviewer_id: actor.actor_id,
            note: trimmedNote,
            decided_at: ts,
            event_seq: expectedSeq,
          };
          const metaJson = withReviewDecision(card.metadata_json, decision);
          const updatedRows = yield* sql<CardRow>`
            UPDATE cards
            SET "column" = ${targetColumn},
                metadata_json = ${metaJson},
                needs_agent_sync = 1,
                last_human_edit_version = version + 1,
                version = version + 1,
                updated_at = ${ts}
            WHERE id = ${card.id} AND version = ${card.version}
            RETURNING *
          `;
          const afterCard = yield* enrichCard(mapCardRow(updatedRows[0]!));
          const reviewEvent = yield* appendEvent({
            event_type: verdict === "approved" ? "card.review_approved" : "card.review_denied",
            entity_type: "card",
            entity_id: card.id,
            actor,
            before_json: encodeJson(card),
            after_json: encodeJson(afterCard),
            created_at: ts,
          });
          if (reviewEvent.seq !== expectedSeq) {
            const syncedMeta = withReviewDecision(card.metadata_json, {
              ...decision,
              event_seq: reviewEvent.seq,
            });
            yield* sql`UPDATE cards SET metadata_json = ${syncedMeta} WHERE id = ${card.id}`;
          }
          yield* sql`UPDATE cards SET last_human_edit_seq = ${reviewEvent.seq} WHERE id = ${card.id}`;
          return { card: afterCard, verdict, event_seq: reviewEvent.seq };
        }),
      );
    }),

    claimCard: Effect.fn("BatesStore.claimCard")(function* (input, actor) {
      return yield* runTx(
        "claimCard",
        Effect.gen(function* () {
          if (
            input.display_name !== undefined &&
            decodeDisplayName(input.display_name)._tag === "None"
          ) {
            return yield* new PolicyViolation({
              reason: "validation_error",
              cardId: input.card_id,
              detail: "Invalid display_name",
            });
          }
          const hit = yield* getIdempotencyHit<ClaimCardOutput>(
            input.idempotency_key,
            "claim_task",
          );
          if (hit) return hit;

          const ts = nowIso();
          yield* sweepExpiredLeasesIfNeeded(ts);

          const cardRow = yield* getCardRowOrThrow(input.card_id);
          const card = mapCardRow(cardRow);

          if (input.expected_version !== undefined && card.version !== input.expected_version) {
            return yield* new Conflict({
              reason: "version_conflict",
              cardId: card.id,
              expectedVersion: input.expected_version,
              actualVersion: card.version,
              detail: `Card '${card.id}' version mismatch: expected ${input.expected_version}, actual ${card.version}`,
            });
          }

          const existingLease = yield* getActiveLeaseRow(card.id);
          if (existingLease) {
            return yield* new Conflict({
              reason: "already_claimed",
              cardId: card.id,
              leaseToken: existingLease.lease_token,
              detail: `Card '${card.id}' is already claimed by '${existingLease.agent_id}'`,
            });
          }

          if (card.column === "in_progress" && input.takeover !== true) {
            return yield* new Conflict({
              reason: "already_claimed",
              cardId: card.id,
              detail: `Card '${card.id}' is already in progress`,
            });
          }

          if (card.column === "blocked") {
            if (card.reclaim_count > 0 && card.reclaim_count >= card.max_reclaims) {
              return yield* new DeadLettered({
                cardId: card.id,
                reclaimCount: card.reclaim_count,
                maxReclaims: card.max_reclaims,
                detail: `Card '${card.id}' is dead-lettered after ${card.reclaim_count} reclaims`,
              });
            }
            return yield* new PolicyViolation({
              reason: "policy_denied",
              cardId: card.id,
              detail: `Card '${card.id}' is blocked and cannot be claimed`,
            });
          }

          if (card.column === "done" || card.column === "archived" || card.column === "review") {
            return yield* new PolicyViolation({
              reason: "policy_denied",
              cardId: card.id,
              detail: `Card '${card.id}' in column '${card.column}' cannot be claimed`,
            });
          }

          const deps = yield* listAllDependencies();
          const cardRefs = yield* sql<{ readonly id: string; readonly column: BatesColumn }>`
            SELECT id, "column" FROM cards
          `;
          const blockedBy = getUnresolvedDependencies(
            card.id,
            new Map(cardRefs.map((c) => [c.id, c])),
            deps,
          );
          if (blockedBy.length > 0) {
            return yield* new PolicyViolation({
              reason: "policy_denied",
              cardId: card.id,
              detail: `Card '${card.id}' has unresolved dependencies: ${blockedBy.join(", ")}`,
            });
          }

          if (card.yolo_mode === "yolo_before" && actor.actor_type !== "user") {
            return yield* new PolicyViolation({
              reason: "policy_denied",
              cardId: card.id,
              detail: `Card '${card.id}' has yolo_mode='yolo_before' and cannot be claimed by an agent`,
            });
          }

          yield* assertDecisionGateForClaim(card, input.department);

          const agentActiveRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM leases WHERE agent_id = ${input.agent_id} AND status = 'active'
          `;
          const agentActiveCount = agentActiveRows[0]?.count ?? 0;
          if (agentActiveCount >= defaultAgentWipLimit) {
            return yield* new WipLimitExceeded({
              scope: "agent",
              targetId: input.agent_id,
              current: agentActiveCount,
              limit: defaultAgentWipLimit,
              detail: `Agent '${input.agent_id}' reached active WIP limit (${agentActiveCount}/${defaultAgentWipLimit})`,
            });
          }

          const effectiveDeptId = card.department ?? input.department ?? null;
          if (effectiveDeptId) {
            const deptRows = yield* sql<BatesDepartment>`
              SELECT * FROM departments WHERE id = ${effectiveDeptId}
            `;
            const dept = deptRows[0];
            if (dept && dept.wip_limit > 0) {
              const deptActiveRows = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM leases l JOIN cards c ON c.id = l.card_id
                WHERE l.status = 'active' AND c.department = ${dept.id}
              `;
              const deptActive = deptActiveRows[0]?.count ?? 0;
              if (deptActive >= dept.wip_limit) {
                return yield* new WipLimitExceeded({
                  scope: "department",
                  targetId: dept.id,
                  current: deptActive,
                  limit: dept.wip_limit,
                  detail: `Department '${dept.id}' reached WIP limit (${deptActive}/${dept.wip_limit})`,
                });
              }
            }
          }

          const ttlSeconds = input.lease_ttl_seconds ?? defaultLeaseTtlSeconds;
          const leaseExpiresAt = addSecondsIso(ts, ttlSeconds);
          const counterRows = yield* sql<{ readonly value: number }>`
            INSERT INTO counters (name, value) VALUES ('lease_token', 1)
            ON CONFLICT(name) DO UPDATE SET value = counters.value + 1
            RETURNING value
          `;
          const leaseToken = counterRows[0]!.value;
          const leaseId = createId("lease");

          yield* sql`
            INSERT INTO leases (
              id, card_id, agent_id, session_id, lease_token,
              lease_expires_at, last_heartbeat_at, latest_artifact_id, status, created_at
            ) VALUES (
              ${leaseId}, ${card.id}, ${input.agent_id}, ${input.session_id}, ${leaseToken},
              ${leaseExpiresAt}, ${ts}, NULL, 'active', ${ts}
            )
          `;

          const updatedRows = yield* sql<CardRow>`
            UPDATE cards
            SET "column" = 'in_progress',
                needs_agent_sync = 0,
                started_at = COALESCE(started_at, ${ts}),
                started_by = ${input.agent_id},
                version = version + 1,
                updated_at = ${ts}
            WHERE id = ${card.id} AND version = ${card.version}
            RETURNING *
          `;
          const updatedCardRow = updatedRows[0];
          if (!updatedCardRow) {
            return yield* new Conflict({
              reason: "already_claimed",
              cardId: card.id,
              detail: `Card '${card.id}' was modified concurrently`,
            });
          }

          yield* closeOpenWorkSegments(card.id, ts);
          yield* openWorkSegment({
            card_id: card.id,
            agent_id: input.agent_id,
            session_id: input.session_id,
            lease_token: leaseToken,
            kind: "working",
            started_at: ts,
          });

          const afterCard = yield* enrichCard(mapCardRow(updatedCardRow));
          yield* upsertAgentActivity(
            { ...actor, actor_type: "agent", actor_id: input.agent_id },
            {
              status: "working",
              current_card_id: card.id,
              department_id: effectiveDeptId,
              ...(input.display_name !== undefined ? { display_name: input.display_name } : {}),
              nowStr: ts,
            },
          );

          const event = yield* appendEvent({
            event_type: "card.claimed",
            entity_type: "card",
            entity_id: card.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            before_json: encodeJson(card),
            after_json: encodeJson(afterCard),
            payload_json: encodeJson({
              lease_id: leaseId,
              lease_token: leaseToken,
              lease_expires_at: leaseExpiresAt,
              agent_id: input.agent_id,
              session_id: input.session_id,
            }),
            created_at: ts,
          });

          yield* sql`
            UPDATE leases
            SET claimed_card_version = ${afterCard.version},
                acked_card_version = ${afterCard.version},
                claim_seq = ${event.seq}
            WHERE id = ${leaseId}
          `;

          const progressEvt = yield* appendEvent({
            event_type: "card.progress",
            entity_type: "card",
            entity_id: card.id,
            actor,
            payload_json: encodeJson({
              source: "system",
              summary: `Claimed by ${input.agent_id}`,
              lease_token: leaseToken,
            }),
            created_at: ts,
          });

          yield* sql`UPDATE cards SET last_agent_sync_seq = ${progressEvt.seq} WHERE id = ${card.id}`;

          const result: ClaimCardOutput = {
            card_id: card.id,
            lease_id: leaseId,
            lease_token: leaseToken,
            lease_expires_at: leaseExpiresAt,
            version: afterCard.version,
            column: afterCard.column,
            reclaim_count: afterCard.reclaim_count,
            event_seq: progressEvt.seq,
          };
          yield* saveIdempotency(input.idempotency_key, "claim_task", actor.actor_id, result, ts);
          return result;
        }),
      );
    }),

    heartbeat: Effect.fn("BatesStore.heartbeat")(function* (input, actor) {
      return yield* runTx(
        "heartbeat",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<HeartbeatOutput>(input.idempotency_key, "heartbeat");
          if (hit) return hit;

          const cardRow = yield* getCardRowOrThrow(input.card_id);
          const ts = nowIso();
          const leaseRow = yield* validateActiveLease(
            input.card_id,
            input.lease_token,
            input.agent_id,
            ts,
          );

          let latestArtifactId = leaseRow.latest_artifact_id;
          if (input.latest_artifact_id !== undefined) {
            const found = yield* sql<{ readonly present: number }>`
              SELECT 1 AS present FROM artifacts WHERE id = ${input.latest_artifact_id}
            `;
            if (found[0]?.present !== 1) {
              return yield* new NotFound({
                entityType: "artifact",
                entityId: input.latest_artifact_id,
                detail: `Artifact not found: ${input.latest_artifact_id}`,
              });
            }
            latestArtifactId = input.latest_artifact_id;
          }

          const extendSeconds = input.extend_seconds ?? defaultLeaseTtlSeconds;
          const leaseExpiresAt = addSecondsIso(ts, extendSeconds);

          yield* sql`
            UPDATE leases
            SET lease_expires_at = ${leaseExpiresAt},
                last_heartbeat_at = ${ts},
                latest_artifact_id = ${latestArtifactId}
            WHERE id = ${leaseRow.id}
          `;

          yield* applyWorkStateTransition({
            cardId: input.card_id,
            agentId: input.agent_id,
            sessionId: input.session_id,
            leaseToken: leaseRow.lease_token,
            workState: input.work_state,
            nowStr: ts,
            note: input.progress_note,
          });

          const inbox = yield* syncLeaseAckAndBuildInbox(
            cardRow,
            leaseRow,
            input.ack_card_version,
            input.last_seen_seq,
          );

          yield* upsertAgentActivity(
            { ...actor, actor_type: "agent", actor_id: input.agent_id },
            {
              status: "working",
              current_card_id: input.card_id,
              latest_artifact_id: input.latest_artifact_id ?? null,
              nowStr: ts,
            },
          );

          const event = yield* appendEvent({
            event_type: "card.heartbeat",
            entity_type: "card",
            entity_id: input.card_id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            payload_json: encodeJson({
              lease_id: leaseRow.id,
              lease_token: leaseRow.lease_token,
              lease_expires_at: leaseExpiresAt,
              work_state: input.work_state ?? null,
            }),
            created_at: ts,
          });

          const result: HeartbeatOutput = {
            card_id: input.card_id,
            lease_id: leaseRow.id,
            lease_token: leaseRow.lease_token,
            lease_expires_at: leaseExpiresAt,
            last_heartbeat_at: ts,
            latest_artifact_id: latestArtifactId,
            event_seq: event.seq,
            inbox,
          };
          yield* saveIdempotency(input.idempotency_key, "heartbeat", actor.actor_id, result, ts);
          return result;
        }),
      );
    }),

    postProgress: Effect.fn("BatesStore.postProgress")(function* (input, actor) {
      return yield* runTx(
        "postProgress",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<PostProgressOutput>(
            input.idempotency_key,
            "post_progress",
          );
          if (hit) return hit;

          const cardRow = yield* getCardRowOrThrow(input.card_id);
          const ts = nowIso();
          const leaseRow = yield* validateActiveLease(
            input.card_id,
            input.lease_token,
            input.agent_id,
            ts,
          );

          let latestArtifactId = leaseRow.latest_artifact_id;
          const artifactIds = input.artifact_ids ?? [];
          for (const artifactId of artifactIds) {
            const found = yield* sql<{ readonly present: number }>`
              SELECT 1 AS present FROM artifacts WHERE id = ${artifactId}
            `;
            if (found[0]?.present !== 1) {
              return yield* new NotFound({
                entityType: "artifact",
                entityId: artifactId,
                detail: `Artifact not found: ${artifactId}`,
              });
            }
          }
          if (artifactIds.length > 0) {
            latestArtifactId = artifactIds[artifactIds.length - 1]!;
            yield* sql`UPDATE leases SET latest_artifact_id = ${latestArtifactId} WHERE id = ${leaseRow.id}`;
          }

          yield* applyWorkStateTransition({
            cardId: input.card_id,
            agentId: input.agent_id,
            sessionId: input.session_id,
            leaseToken: leaseRow.lease_token,
            workState: input.work_state,
            nowStr: ts,
            note: input.summary,
          });

          const inbox = yield* syncLeaseAckAndBuildInbox(
            cardRow,
            leaseRow,
            input.ack_card_version,
            input.last_seen_seq,
          );

          const event = yield* appendEvent({
            event_type: "card.progress",
            entity_type: "card",
            entity_id: input.card_id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            payload_json: encodeJson({
              lease_id: leaseRow.id,
              lease_token: leaseRow.lease_token,
              summary: input.summary,
              percent_complete: input.percent_complete ?? null,
              work_state: input.work_state ?? null,
              artifact_ids: artifactIds,
              metadata: input.metadata ?? null,
              recommended_interval_seconds: RECOMMENDED_PROGRESS_INTERVAL_SECONDS,
            }),
            created_at: ts,
          });

          const result: PostProgressOutput = {
            card_id: input.card_id,
            lease_token: leaseRow.lease_token,
            event_id: event.id,
            event_seq: event.seq,
            latest_artifact_id: latestArtifactId,
            created_at: event.created_at,
            inbox,
          };
          yield* saveIdempotency(
            input.idempotency_key,
            "post_progress",
            actor.actor_id,
            result,
            ts,
          );
          return result;
        }),
      );
    }),

    releaseLease: Effect.fn("BatesStore.releaseLease")(function* (input, actor) {
      return yield* runTx(
        "releaseLease",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<ReleaseLeaseOutput>(
            input.idempotency_key,
            "release_task",
          );
          if (hit) return hit;

          const isForced = input.force === true;
          if (isForced) {
            if (actor.actor_type !== "user" && actor.role !== "pm") {
              return yield* new PolicyViolation({
                reason: "policy_denied",
                cardId: input.card_id,
                detail: 'Only PM (role="pm") or user can force-release another worker\'s lease',
              });
            }
          } else if (
            input.lease_token === undefined ||
            !Number.isInteger(input.lease_token) ||
            input.lease_token < 1
          ) {
            return yield* new PolicyViolation({
              reason: "validation_error",
              cardId: input.card_id,
              detail: "lease_token is required unless force is true",
            });
          }

          const cardRow = yield* getCardRowOrThrow(input.card_id);
          const card = mapCardRow(cardRow);
          if (input.expected_version !== undefined && card.version !== input.expected_version) {
            return yield* new Conflict({
              reason: "version_conflict",
              cardId: card.id,
              expectedVersion: input.expected_version,
              actualVersion: card.version,
              detail: `Card '${card.id}' version mismatch`,
            });
          }

          const ts = nowIso();
          const targetColumn = input.target_column ?? "ready";
          const nextAgentStatus: BatesAgentStatus = targetColumn === "blocked" ? "blocked" : "idle";
          let releasedLeaseToken = 0;

          if (isForced) {
            const active = yield* getActiveLeaseRow(card.id);
            if (active) {
              yield* sql`UPDATE leases SET status = 'released' WHERE id = ${active.id}`;
              releasedLeaseToken = active.lease_token;
              yield* releaseAgentFromCard(active.agent_id, card.id, ts, nextAgentStatus);
            }
            yield* closeOpenWorkSegments(card.id, ts);
            if (targetColumn === "blocked") {
              yield* openWorkSegment({
                card_id: card.id,
                agent_id: active?.agent_id ?? input.agent_id,
                session_id: active?.session_id ?? input.session_id,
                lease_token: releasedLeaseToken,
                kind: "blocked",
                started_at: ts,
                note: input.reason ?? "",
              });
            }
          } else {
            const leaseRow = yield* validateActiveLease(
              card.id,
              input.lease_token!,
              input.agent_id,
              ts,
            );
            releasedLeaseToken = leaseRow.lease_token;
            yield* sql`UPDATE leases SET status = 'released' WHERE id = ${leaseRow.id}`;
            yield* closeOpenWorkSegments(card.id, ts);
            if (targetColumn === "blocked") {
              yield* openWorkSegment({
                card_id: card.id,
                agent_id: input.agent_id,
                session_id: input.session_id,
                lease_token: leaseRow.lease_token,
                kind: "blocked",
                started_at: ts,
                note: input.reason ?? "",
              });
            }
            yield* releaseAgentFromCard(input.agent_id, card.id, ts, nextAgentStatus);
          }

          const nextStartedBy =
            targetColumn === "ready" || targetColumn === "backlog"
              ? null
              : (card.started_by ?? null);
          const updatedRows = yield* sql<CardRow>`
            UPDATE cards
            SET "column" = ${targetColumn},
                started_by = ${nextStartedBy},
                version = version + 1,
                updated_at = ${ts}
            WHERE id = ${card.id} AND version = ${card.version}
            RETURNING *
          `;
          const afterCard = yield* enrichCard(mapCardRow(updatedRows[0]!));
          const event = yield* appendEvent({
            event_type: "card.released",
            entity_type: "card",
            entity_id: card.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            before_json: encodeJson(card),
            after_json: encodeJson(afterCard),
            payload_json: encodeJson({
              forced: isForced,
              lease_token: releasedLeaseToken,
              target_column: targetColumn,
              reason: input.reason ?? null,
            }),
            created_at: ts,
          });

          const result: ReleaseLeaseOutput = {
            card_id: card.id,
            column: afterCard.column,
            version: afterCard.version,
            lease_status: "released",
            lease_token: releasedLeaseToken,
            event_seq: event.seq,
          };
          yield* saveIdempotency(input.idempotency_key, "release_task", actor.actor_id, result, ts);
          return result;
        }),
      );
    }),

    sweepExpiredLeases: Effect.fn("BatesStore.sweepExpiredLeases")(function* (nowOverride, actor) {
      return yield* runTx(
        "sweepExpiredLeases",
        sweepExpiredLeasesInTx(
          nowOverride ?? nowIso(),
          actor ?? { actor_type: "system", actor_id: "lease-sweeper" },
        ),
      );
    }),

    nextTask: Effect.fn("BatesStore.nextTask")(function* (input) {
      return yield* runTx(
        "nextTask",
        Effect.gen(function* () {
          yield* sweepExpiredLeasesIfNeeded(nowIso());
          const cardRows = yield* sql<CardRow>`
            SELECT * FROM cards ORDER BY rank ASC, created_at ASC, id ASC
          `;
          const allCards = yield* Effect.forEach(cardRows, (r) => enrichCard(mapCardRow(r)));
          const allDeps = yield* listAllDependencies();
          const activeRows = yield* sql<{ readonly card_id: string }>`
            SELECT card_id FROM leases WHERE status = 'active'
          `;
          const activeSet = new Set(activeRows.map((r) => r.card_id));

          const readyCards = computeReadyFrontier(allCards, allDeps, activeSet, {
            eligible_columns: ["ready"],
            department: input.department,
            repo: input.repo,
            target_release: input.target_release,
            priority: input.priority,
            exclude_yolo_stop_before: true,
          });

          const syncRows = yield* sql<{ readonly id: string }>`
            SELECT id FROM cards WHERE "column" = 'ready' AND needs_agent_sync = 1
          `;
          if (syncRows.length > 0) {
            const syncSet = new Set(syncRows.map((r) => r.id));
            readyCards.sort((a, b) => (syncSet.has(a.id) ? 0 : 1) - (syncSet.has(b.id) ? 0 : 1));
          }

          const agentCountRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM leases WHERE agent_id = ${input.agent_id} AND status = 'active'
          `;
          const agentActiveCount = agentCountRows[0]?.count ?? 0;
          let deptExceeded = false;
          if (input.department) {
            const deptRows = yield* sql<BatesDepartment>`
              SELECT * FROM departments WHERE id = ${input.department}
            `;
            const dept = deptRows[0];
            if (dept && dept.wip_limit > 0) {
              const deptCountRows = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM leases l JOIN cards c ON c.id = l.card_id
                WHERE l.status = 'active' AND c.department = ${dept.id}
              `;
              deptExceeded = (deptCountRows[0]?.count ?? 0) >= dept.wip_limit;
            }
          }

          const pendingFeedback = yield* computePendingFeedbackCards({
            ...(input.department !== undefined ? { department: input.department } : {}),
            ...(input.repo !== undefined ? { repo: input.repo } : {}),
          });
          const pendingDecisions = yield* listPendingDecisions({
            ...(input.department !== undefined ? { department: input.department } : {}),
            ...(input.repo !== undefined ? { repo: input.repo } : {}),
          });

          return {
            candidates: readyCards.slice(0, input.limit ?? 5),
            total_ready: readyCards.length,
            wip_status: {
              current: agentActiveCount,
              limit: defaultAgentWipLimit,
              exceeded: agentActiveCount >= defaultAgentWipLimit || deptExceeded,
            },
            ...(pendingFeedback.length > 0 ? { pending_feedback_cards: pendingFeedback } : {}),
            ...(pendingDecisions.length > 0 ? { pending_decisions: pendingDecisions } : {}),
          } satisfies NextTaskOutput;
        }),
      );
    }),

    requestReview: Effect.fn("BatesStore.requestReview")(function* (input, actor) {
      return yield* runTx(
        "requestReview",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<RequestReviewOutput>(
            input.idempotency_key,
            "request_review",
          );
          if (hit) return hit;

          const cardRow = yield* getCardRowOrThrow(input.card_id);
          const card = mapCardRow(cardRow);
          if (input.expected_version !== undefined && card.version !== input.expected_version) {
            return yield* new Conflict({
              reason: "version_conflict",
              cardId: card.id,
              expectedVersion: input.expected_version,
              actualVersion: card.version,
              detail: `Card '${card.id}' version mismatch`,
            });
          }

          const ts = nowIso();
          const leaseRow = yield* validateActiveLease(
            input.card_id,
            input.lease_token,
            input.agent_id,
            ts,
          );
          yield* assertCardAckedForSubmit(
            cardRow,
            leaseRow,
            input.ack_card_version,
            input.last_seen_seq,
          );
          yield* recordSubmitAck(cardRow, leaseRow, input.ack_card_version, input.last_seen_seq);

          let receiptId: string | null = null;
          if (input.receipt !== undefined) {
            const verified = yield* verifySubmittedReceipt(card, input.receipt);
            if (verified.kind === "git") {
              const rcpt = yield* insertReceiptInTx({
                cardId: card.id,
                agentId: input.agent_id,
                leaseToken: leaseRow.lease_token,
                branch: verified.verification.branch,
                commitShas: verified.verification.commit_shas,
                diffstat: verified.verification.diffstat,
                testCommand: verified.submission.test_command,
                testExitCode: verified.submission.test_exit_code,
                testOutputTail: verified.submission.test_output_tail ?? "",
                artifactIds: verified.submission.artifact_ids ?? [],
                verificationMode: verified.verification.verification_mode,
                verificationDetails: verified.verification.verification_details,
                verifiedAt: verified.verification.verified_at,
                createdAt: ts,
              });
              receiptId = rcpt.id;
            } else {
              const rcpt = yield* insertReceiptInTx({
                cardId: card.id,
                agentId: input.agent_id,
                leaseToken: leaseRow.lease_token,
                branch: "artifact",
                commitShas: [],
                diffstat: "",
                testCommand: verified.submission.oracle_command ?? "artifact",
                testExitCode: verified.submission.oracle_exit_code ?? 0,
                testOutputTail: verified.submission.summary,
                artifactIds: verified.result.artifact_ids,
                verificationMode: verified.result.verification_mode,
                verificationDetails: {
                  receipt_kind: "artifact",
                  artifacts: verified.result.artifacts,
                  ...verified.result.verification_details,
                },
                verifiedAt: verified.result.verified_at,
                createdAt: ts,
              });
              receiptId = rcpt.id;
            }
          }

          const cleanedMeta = withReviewDecision(card.metadata_json, null);
          const summary =
            input.summary && input.summary.trim().length > 0
              ? input.summary
              : cardRow.completion_summary;
          const updatedRows = yield* sql<CardRow>`
            UPDATE cards
            SET "column" = 'review',
                pr_url = ${input.pr_url ?? card.pr_url},
                completion_summary = ${summary},
                metadata_json = ${cleanedMeta},
                needs_agent_sync = 0,
                waiting_for_human = 0,
                question_text = NULL,
                asked_at = NULL,
                asked_by = NULL,
                version = version + 1,
                updated_at = ${ts}
            WHERE id = ${card.id} AND version = ${card.version}
            RETURNING *
          `;
          yield* closeOpenWorkSegments(card.id, ts);
          yield* openWorkSegment({
            card_id: card.id,
            agent_id: input.agent_id,
            session_id: input.session_id,
            lease_token: leaseRow.lease_token,
            kind: "review",
            started_at: ts,
            note: input.summary ?? "",
          });

          const afterCard = yield* enrichCard(mapCardRow(updatedRows[0]!));
          yield* appendEvent({
            event_type: "card.review_requested",
            entity_type: "card",
            entity_id: card.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            before_json: encodeJson(card),
            after_json: encodeJson(afterCard),
            payload_json: encodeJson({ lease_token: leaseRow.lease_token, receipt_id: receiptId }),
            created_at: ts,
          });
          const progressEvt = yield* appendEvent({
            event_type: "card.progress",
            entity_type: "card",
            entity_id: card.id,
            actor,
            payload_json: encodeJson({
              source: "system",
              summary: "Submitted for review",
              lease_token: leaseRow.lease_token,
            }),
            created_at: ts,
          });

          const result: RequestReviewOutput = {
            card_id: card.id,
            column: afterCard.column,
            version: afterCard.version,
            lease_token: leaseRow.lease_token,
            receipt_id: receiptId,
            event_seq: progressEvt.seq,
          };
          yield* saveIdempotency(
            input.idempotency_key,
            "request_review",
            actor.actor_id,
            result,
            ts,
          );
          return result;
        }),
      );
    }),

    completeCard: Effect.fn("BatesStore.completeCard")(function* (input, actor) {
      return yield* runTx(
        "completeCard",
        Effect.gen(function* () {
          const hit = yield* getIdempotencyHit<CompleteCardOutput>(
            input.idempotency_key,
            "complete_task",
          );
          if (hit) return hit;

          const cardRow = yield* getCardRowOrThrow(input.card_id);
          const card = mapCardRow(cardRow);
          if (input.expected_version !== undefined && card.version !== input.expected_version) {
            return yield* new Conflict({
              reason: "version_conflict",
              cardId: card.id,
              expectedVersion: input.expected_version,
              actualVersion: card.version,
              detail: `Card '${card.id}' version mismatch`,
            });
          }

          const ts = nowIso();
          const leaseRow = yield* validateActiveLease(
            input.card_id,
            input.lease_token,
            input.agent_id,
            ts,
          );
          yield* assertCardAckedForSubmit(
            cardRow,
            leaseRow,
            input.ack_card_version,
            input.last_seen_seq,
          );

          if (card.requires_approval) {
            const decision = extractReviewDecision(card.metadata_json);
            if (card.column !== "review" || decision?.verdict !== "approved") {
              return yield* new PolicyViolation({
                reason: "policy_denied",
                cardId: card.id,
                detail: `Card '${card.id}' requires human approval before completion`,
              });
            }
          }

          if (Object.keys(input.receipt).length === 0) {
            return yield* new PolicyViolation({
              reason: "receipt_required",
              cardId: card.id,
              detail: `Proof-of-work receipt is required to complete card '${card.id}'`,
            });
          }

          const verified = yield* verifySubmittedReceipt(card, input.receipt);
          yield* recordSubmitAck(cardRow, leaseRow, input.ack_card_version, input.last_seen_seq);

          const receipt =
            verified.kind === "git"
              ? yield* insertReceiptInTx({
                  cardId: card.id,
                  agentId: input.agent_id,
                  leaseToken: leaseRow.lease_token,
                  branch: verified.verification.branch,
                  commitShas: verified.verification.commit_shas,
                  diffstat: verified.verification.diffstat,
                  testCommand: verified.submission.test_command,
                  testExitCode: verified.submission.test_exit_code,
                  testOutputTail: verified.submission.test_output_tail ?? "",
                  artifactIds: verified.submission.artifact_ids ?? [],
                  verificationMode: verified.verification.verification_mode,
                  verificationDetails: verified.verification.verification_details,
                  verifiedAt: verified.verification.verified_at,
                  createdAt: ts,
                })
              : yield* insertReceiptInTx({
                  cardId: card.id,
                  agentId: input.agent_id,
                  leaseToken: leaseRow.lease_token,
                  branch: "artifact",
                  commitShas: [],
                  diffstat: "",
                  testCommand: verified.submission.oracle_command ?? "artifact",
                  testExitCode: verified.submission.oracle_exit_code ?? 0,
                  testOutputTail: verified.submission.summary,
                  artifactIds: verified.result.artifact_ids,
                  verificationMode: verified.result.verification_mode,
                  verificationDetails: {
                    receipt_kind: "artifact",
                    artifacts: verified.result.artifacts,
                    ...verified.result.verification_details,
                  },
                  verifiedAt: verified.result.verified_at,
                  createdAt: ts,
                });

          yield* sql`UPDATE leases SET status = 'completed' WHERE id = ${leaseRow.id}`;
          yield* closeOpenWorkSegments(card.id, ts);

          const summary =
            input.summary && input.summary.trim().length > 0
              ? input.summary
              : cardRow.completion_summary;
          const updatedRows = yield* sql<CardRow>`
            UPDATE cards
            SET "column" = 'done',
                pr_url = ${input.pr_url ?? card.pr_url},
                completion_summary = ${summary},
                needs_agent_sync = 0,
                waiting_for_human = 0,
                question_text = NULL,
                asked_at = NULL,
                asked_by = NULL,
                started_at = COALESCE(started_at, ${leaseRow.created_at}),
                completed_at = ${ts},
                version = version + 1,
                updated_at = ${ts}
            WHERE id = ${card.id} AND version = ${card.version}
            RETURNING *
          `;

          const afterCard = yield* enrichCard(mapCardRow(updatedRows[0]!));
          yield* releaseAgentFromCard(input.agent_id, card.id, ts, "idle");

          if (receipt.verification_mode !== "agent_asserted") {
            yield* appendEvent({
              event_type: "receipt.verified",
              entity_type: "receipt",
              entity_id: receipt.id,
              actor,
              after_json: encodeJson(receipt),
              payload_json: encodeJson({ card_id: card.id, lease_token: leaseRow.lease_token }),
              created_at: ts,
            });
          }

          const event = yield* appendEvent({
            event_type: "card.completed",
            entity_type: "card",
            entity_id: card.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            before_json: encodeJson(card),
            after_json: encodeJson(afterCard),
            payload_json: encodeJson({
              lease_id: leaseRow.id,
              lease_token: leaseRow.lease_token,
              receipt_id: receipt.id,
            }),
            created_at: ts,
          });

          const result: CompleteCardOutput = {
            card_id: card.id,
            column: afterCard.column,
            version: afterCard.version,
            receipt,
            lease_status: "completed",
            event_seq: event.seq,
          };
          yield* saveIdempotency(
            input.idempotency_key,
            "complete_task",
            actor.actor_id,
            result,
            ts,
          );
          return result;
        }),
      );
    }),

    createArtifact: Effect.fn("BatesStore.createArtifact")(function* (input, actor) {
      return yield* runTx(
        "createArtifact",
        Effect.gen(function* () {
          yield* getCardRowOrThrow(input.card_id);
          const ts = nowIso();
          const id = input.id ?? createId("art");
          const rows = yield* sql<BatesArtifact>`
            INSERT INTO artifacts (
              id, card_id, agent_id, kind, mime_type, sha256, byte_size, storage_path, label, created_at
            ) VALUES (
              ${id}, ${input.card_id}, ${input.agent_id}, ${input.kind}, ${input.mime_type},
              ${input.sha256}, ${input.byte_size}, ${input.storage_path}, ${input.label ?? null}, ${ts}
            )
            RETURNING *
          `;
          const artifact = rows[0]!;
          yield* appendEvent({
            event_type: "artifact.created",
            entity_type: "artifact",
            entity_id: artifact.id,
            actor,
            after_json: encodeJson(artifact),
            created_at: ts,
          });
          return artifact;
        }),
      );
    }),

    listWorkSegments: Effect.fn("BatesStore.listWorkSegments")(function* (cardId) {
      return yield* runQuery("listWorkSegments", listCardWorkSegments(cardId));
    }),

    getWorkMetrics: Effect.fn("BatesStore.getWorkMetrics")(function* (cardId) {
      return yield* runQuery(
        "getWorkMetrics",
        Effect.gen(function* () {
          const cardRows =
            cardId !== undefined
              ? yield* sql<CardRow>`SELECT * FROM cards WHERE id = ${cardId}`
              : yield* sql<CardRow>`SELECT * FROM cards ORDER BY rank ASC, created_at ASC, id ASC`;
          const allSegs = yield* listCardWorkSegments(cardId);
          const segsByCard = new Map<string, Array<BatesWorkSegment>>();
          for (const seg of allSegs) {
            const list = segsByCard.get(seg.card_id);
            if (list) list.push(seg);
            else segsByCard.set(seg.card_id, [seg]);
          }
          const nowMs = nowFn().getTime();
          const cards: Array<BatesCardWorkMetrics> = [];
          let totalElapsed = 0;
          let totalActive = 0;
          let totalWaiting = 0;
          let completedCount = 0;
          let elapsedSamples = 0;
          let activeSamples = 0;

          for (const row of cardRows) {
            const card = mapCardRow(row);
            const segs = segsByCard.get(card.id) ?? [];
            const timing = computeTimingBreakdown(card, segs, nowMs);
            if (card.completed_at) completedCount += 1;
            if (timing.elapsed_ms !== null) {
              totalElapsed += timing.elapsed_ms;
              elapsedSamples += 1;
            }
            if (card.started_at || segs.length > 0) activeSamples += 1;
            totalActive += timing.active_work_ms;
            totalWaiting += timing.waiting_ms;
            cards.push({
              card_id: card.id,
              title: card.title,
              column: card.column,
              department: card.department,
              repo: card.repo,
              started_at: card.started_at ?? null,
              completed_at: card.completed_at ?? null,
              elapsed_ms: timing.elapsed_ms,
              active_work_ms: timing.active_work_ms,
              waiting_ms: timing.waiting_ms,
              blocked_ms: timing.blocked_ms,
              review_ms: timing.review_ms,
              waiting_input_ms: timing.waiting_input_ms,
              segments: segs,
            });
          }

          return {
            cards,
            totals: {
              card_count: cards.length,
              completed_count: completedCount,
              elapsed_ms: totalElapsed,
              active_work_ms: totalActive,
              waiting_ms: totalWaiting,
              avg_elapsed_ms: elapsedSamples > 0 ? Math.round(totalElapsed / elapsedSamples) : null,
              avg_active_work_ms:
                activeSamples > 0 ? Math.round(totalActive / activeSamples) : null,
            },
          } satisfies BatesWorkMetricsOutput;
        }),
      );
    }),

    getActiveLease: Effect.fn("BatesStore.getActiveLease")(function* (cardId) {
      return yield* runQuery(
        "getActiveLease",
        Effect.map(getActiveLeaseRow(cardId), (row) => (row ? mapLeaseRow(row) : null)),
      );
    }),
  });
});

export class BatesStore extends Context.Service<BatesStore, BatesStoreShape>()(
  "@t3tools/bates-core/batesStore",
) {
  static readonly make = (
    options?: BatesStoreOptions,
  ): Layer.Layer<BatesStore, never, SqlClient.SqlClient> =>
    Layer.effect(BatesStore, makeBatesStore(options));

  static readonly layer: Layer.Layer<BatesStore, never, SqlClient.SqlClient> = BatesStore.make();
}
