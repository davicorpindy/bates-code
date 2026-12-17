// oxlint-disable effecttsgo/node-builtin-import -- content-addressed artifact blobs, SHA-256 hashing, and row IDs
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  assertAcyclic,
  getUnresolvedDependencies,
  solveYoloSubgraph,
} from "@t3tools/bates-core/dag";
import {
  BatesStore,
  type ClaimCardInput,
  type ClaimCardOutput,
  type CompleteCardInput,
  type CompleteCardOutput,
  type CreateCardInput,
  type CreateGroupInput,
  type DepartmentCapacity,
  type HeartbeatInput,
  type HeartbeatOutput,
  type NextTaskInput,
  type NextTaskOutput,
  type PostProgressInput,
  type PostProgressOutput,
  type ReleaseLeaseInput,
  type ReleaseLeaseOutput,
  type RequestReviewInput,
  type RequestReviewOutput,
  type UpdateCardInput,
} from "@t3tools/bates-core/batesStore";
import {
  type BatesError,
  Conflict,
  NotFound,
  PolicyViolation,
  WipLimitExceeded,
  toBatesSqlError,
} from "@t3tools/bates-core/errors";
import { generateKeyBetween } from "@t3tools/bates-core/fractionalIndex";
import { applyBatesMigrations } from "@t3tools/bates-core/migrations";
import { DefaultPolicyEvaluator } from "@t3tools/bates-policy/admission";
import {
  makeDecisionLifecycle,
  type DecisionStore,
  type ListDecisionsFilter,
  type ProposeDecisionInput as PolicyProposeDecisionInput,
  type ProposeWithConflictCheckOutput,
} from "@t3tools/bates-policy/decisions";
import type { BatesPolicyError } from "@t3tools/bates-policy/errors";
import {
  type BatesActorContext,
  type BatesAgentIdentity,
  type BatesArtifact,
  type BatesArtifactKind,
  type BatesBoardMeta,
  type BatesCard,
  type BatesCardView,
  type BatesColumn,
  type BatesColumnCounts,
  type BatesDecision,
  type BatesDecisionScope,
  type BatesDependency,
  type BatesEvent,
  type BatesGroup,
  type BatesLease,
  type BatesPendingDecisionSummary,
  type BatesPendingFeedbackCard,
  type BatesPriority,
  type BatesReceipt,
  type BatesReceiptSubmission,
  type BatesRelease,
  type BatesReviewDecision,
  type BatesSemverBump,
  type BatesTaskNote,
  type BatesTaskNoteKind,
  type BatesWorkflowState,
  type BatesYoloMode,
  type BatesYoloRole,
} from "@t3tools/contracts/bates";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { organizeProposals } from "./organize.ts";

export interface BatesMcpStoreOptions {
  readonly artifactsDir?: string | undefined;
  readonly maxArtifactBytes?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface BoardSnapshotFilter {
  readonly columns?: ReadonlyArray<BatesColumn> | undefined;
  readonly department?: string | undefined;
  readonly repo?: string | undefined;
  readonly target_release?: string | undefined;
  readonly include_done?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly max_tokens?: number | undefined;
  readonly notes_card_id?: string | undefined;
}

export interface BoardSnapshotOutput {
  readonly board_meta: BatesBoardMeta | null;
  readonly counts: BatesColumnCounts;
  readonly groups: ReadonlyArray<BatesGroup>;
  readonly cards: ReadonlyArray<BatesCardView>;
  readonly dependencies: ReadonlyArray<BatesDependency>;
  readonly departments: ReadonlyArray<DepartmentCapacity>;
  readonly agents: ReadonlyArray<BatesAgentIdentity>;
  readonly decisions: ReadonlyArray<BatesDecision>;
  readonly releases: ReadonlyArray<BatesRelease>;
  readonly pending_feedback_cards: ReadonlyArray<BatesPendingFeedbackCard>;
  readonly pending_decisions: ReadonlyArray<BatesPendingDecisionSummary>;
  readonly ready_count: number;
  readonly latest_event_seq: number;
  readonly snapshot_at: string;
  readonly truncated: boolean;
  readonly task_notes?: ReadonlyArray<BatesTaskNote> | undefined;
}

export interface GetPolicyInput {
  readonly agent_id?: string | undefined;
  readonly department?: string | undefined;
  readonly repo?: string | undefined;
  readonly model?: string | undefined;
  readonly card_id?: string | undefined;
  readonly max_tokens?: number | undefined;
}

export interface PolicyRuleView {
  readonly id: string;
  readonly title: string;
  readonly scope: BatesDecisionScope;
  readonly scope_target: string | null;
  readonly rule_kind: string;
  readonly rule_key: string;
  readonly rule_value: string;
  readonly status: BatesDecision["status"];
  readonly review_after: string | null;
}

export interface GetPolicyOutput {
  readonly rules: ReadonlyArray<PolicyRuleView>;
  readonly source_hash: string | null;
  readonly truncated: boolean;
  readonly total_rules: number;
}

export interface ProposeTaskInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly priority?: BatesPriority | undefined;
  readonly department?: string | undefined;
  readonly repo?: string | undefined;
  readonly branch?: string | undefined;
  readonly worktree_path?: string | undefined;
  readonly target_release?: string | undefined;
  readonly semver_bump?: BatesSemverBump | undefined;
  readonly depends_on?: ReadonlyArray<string> | undefined;
  readonly group?: string | undefined;
  readonly group_id?: string | undefined;
  readonly group_prefix?: string | undefined;
  readonly manual_order?: number | undefined;
  readonly requires_approval?: boolean | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly max_reclaims?: number | undefined;
  readonly yolo_mode?: BatesYoloMode | undefined;
  readonly metadata_json?: string | undefined;
  readonly auto_group?: boolean | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface BatchProposeInput {
  readonly groups?: ReadonlyArray<CreateGroupInput> | undefined;
  readonly tasks: ReadonlyArray<ProposeTaskInput>;
  readonly idempotency_key?: string | undefined;
}

export interface BatchProposeOutput {
  readonly groups: ReadonlyArray<BatesGroup>;
  readonly cards: ReadonlyArray<BatesCard>;
  readonly event_seq: number;
}

export interface AskHumanInput {
  readonly card_id: string;
  readonly question: string;
  readonly asked_by?: string | undefined;
  readonly expected_version?: number | undefined;
  readonly lease_token?: number | undefined;
  readonly attachment_ids?: ReadonlyArray<string> | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface AttachArtifactInput {
  readonly card_id: string;
  readonly agent_id: string;
  readonly content_base64: string;
  readonly mime_type: string;
  readonly kind?: BatesArtifactKind | undefined;
  readonly label?: string | null | undefined;
  readonly note_id?: string | undefined;
  readonly note_body?: string | undefined;
  readonly note_kind?: BatesTaskNoteKind | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface FinishTaskInput {
  readonly card_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly lease_token: number;
  readonly expected_version?: number | undefined;
  readonly summary: string;
  readonly pr_url?: string | undefined;
  readonly receipt?: BatesReceiptSubmission | undefined;
  readonly artifact_ids?: ReadonlyArray<string> | undefined;
  readonly last_seen_seq?: number | undefined;
  readonly ack_card_version?: number | undefined;
  readonly idempotency_key?: string | undefined;
}

export type YoloOutcome = "none" | "target_review" | "auto_done" | "escalated_to_review";

export interface FinishTaskOutput {
  readonly card: BatesCard;
  readonly card_id: string;
  readonly column: BatesColumn;
  readonly result_column: BatesColumn;
  readonly version: number;
  readonly lease_token: number;
  readonly lease_status: "active" | "completed";
  readonly receipt: BatesReceipt | null;
  readonly receipt_id: string | null;
  readonly yolo_outcome: YoloOutcome;
  readonly yolo_escalated: boolean;
  readonly escalation_reason: string | null;
  readonly yolo_role: BatesYoloRole;
  readonly yolo_target_ids: ReadonlyArray<string>;
  readonly reached_stop_before_ids: ReadonlyArray<string>;
  readonly event_seq: number;
}

export interface AddNoteInput {
  readonly id?: string | undefined;
  readonly card_id: string;
  readonly kind?: BatesTaskNoteKind | undefined;
  readonly body: string;
  readonly attachment_ids?: ReadonlyArray<string> | undefined;
  readonly ack_note_id?: string | undefined;
  readonly ack_revision?: string | undefined;
  readonly idempotency_key?: string | undefined;
}

export type BatesMcpStoreError = BatesError | BatesPolicyError;

const DEFAULT_MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const MIME_TYPE_REGEX =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:\s*;\s*[^;\s]+=(?:[^;\s"]+|"[^"]*"))*$/i;

const COLUMN_TO_WORKFLOW_STATE: Readonly<Record<BatesColumn, BatesWorkflowState>> = {
  backlog: "proposed",
  ready: "todo",
  in_progress: "doing",
  review: "review",
  blocked: "blocked",
  done: "done",
  archived: "archived",
};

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
  readonly category_slug: BatesCard["category_slug"];
  readonly needs_agent_sync: number;
  readonly last_human_edit_version: number;
  readonly last_human_edit_seq: number;
  readonly last_agent_sync_seq: number;
  readonly created_at: string;
  readonly updated_at: string;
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

interface TaskNoteRow {
  readonly id: string;
  readonly card_id: string;
  readonly author_type: BatesActorContext["actor_type"];
  readonly author_id: string;
  readonly kind: BatesTaskNoteKind;
  readonly body: string;
  readonly attachment_ids_json: string;
  readonly created_at: string;
  readonly edited_at: string | null;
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

const RecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeRecordFromJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(RecordSchema) as never,
) as (
  raw: string,
) => { readonly _tag: "Some"; readonly value: Record<string, unknown> } | { readonly _tag: "None" };

function createPrefixedId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomBytes(8).toString("hex")}`;
}

function encodeJson(value: unknown): string {
  return JSON.stringify(value);
}

function decodeJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function sha256Hex(content: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const decoded = decodeRecordFromJson(raw);
  return decoded._tag === "Some" ? decoded.value : {};
}

function mapCardRow(row: CardRow): BatesCard {
  const meta = parseJsonObject(row.metadata_json);
  const requiresApproval = meta["requires_approval"] === true;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    column: row.column,
    priority: row.priority,
    rank: row.rank,
    department: row.department,
    category_slug: row.category_slug,
    write_scope: decodeJson<string[]>(row.write_scope_json || "[]"),
    repo: row.repo,
    branch: row.branch,
    worktree_path: row.worktree_path,
    pr_url: row.pr_url,
    target_release: row.target_release,
    semver_bump: row.semver_bump,
    version: row.version,
    reclaim_count: row.reclaim_count,
    max_reclaims: row.max_reclaims,
    tags: decodeJson<string[]>(row.tags_json || "[]"),
    metadata_json: row.metadata_json,
    ...(requiresApproval ? { requires_approval: true } : {}),
    completion_summary: row.completion_summary,
    started_at: row.started_at,
    completed_at: row.completed_at,
    group_id: row.group_id,
    display_seq: row.display_seq,
    display_id: row.display_id,
    waiting_for_human: row.waiting_for_human === 1,
    question_text: row.question_text,
    asked_at: row.asked_at,
    asked_by: row.asked_by,
    started_by: row.started_by,
    manual_order: row.manual_order,
    yolo_mode: row.yolo_mode,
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
    ...(row.claimed_card_version !== null
      ? { claimed_card_version: row.claimed_card_version }
      : {}),
    ...(row.acked_card_version !== null ? { acked_card_version: row.acked_card_version } : {}),
    ...(row.claim_seq !== null ? { claim_seq: row.claim_seq } : {}),
    acked_comment_seq: row.acked_comment_seq,
    created_at: row.created_at,
  };
}

function mapReceiptRow(row: ReceiptRow): BatesReceipt {
  const details = row.verification_details_json
    ? parseJsonObject(row.verification_details_json)
    : null;
  if (details && details["receipt_kind"] === "artifact" && Array.isArray(details["artifacts"])) {
    return {
      receipt_kind: "artifact",
      id: row.id,
      card_id: row.card_id,
      agent_id: row.agent_id,
      lease_token: row.lease_token,
      artifact_ids: decodeJson<string[]>(row.artifact_ids_json || "[]") as [string, ...string[]],
      artifacts: details["artifacts"] as BatesReceipt["receipt_kind"] extends "artifact"
        ? never
        : never,
      oracle_command: row.test_command,
      oracle_exit_code: row.test_exit_code,
      summary: row.test_output_tail,
      verification_mode:
        row.verification_mode === "verified_remote" ? "verified" : row.verification_mode,
      verification_details: details,
      verified_at: row.verified_at,
      created_at: row.created_at,
    } as BatesReceipt;
  }
  return {
    receipt_kind: "git",
    id: row.id,
    card_id: row.card_id,
    agent_id: row.agent_id,
    lease_token: row.lease_token,
    branch: row.branch,
    commit_shas: decodeJson<string[]>(row.commit_shas_json || "[]"),
    diffstat: row.diffstat,
    test_command: row.test_command,
    test_exit_code: row.test_exit_code,
    test_output_tail: row.test_output_tail,
    artifact_ids: decodeJson<string[]>(row.artifact_ids_json || "[]"),
    verification_mode: row.verification_mode,
    verification_details: details,
    verified_at: row.verified_at,
    created_at: row.created_at,
  };
}

function mapTaskNoteRow(row: TaskNoteRow): BatesTaskNote {
  return {
    id: row.id,
    card_id: row.card_id,
    author_type: row.author_type,
    author_id: row.author_id,
    kind: row.kind,
    body: row.body,
    attachment_ids: decodeJson<string[]>(row.attachment_ids_json || "[]"),
    created_at: row.created_at,
    edited_at: row.edited_at,
  };
}

function decodeBase64Artifact(raw: string, maxBytes: number): Buffer {
  const cleaned = raw.replace(/\s+/g, "");
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new PolicyViolation({
      reason: "validation_error",
      detail: "Invalid base64 encoding in content_base64",
    });
  }
  const data = Buffer.from(cleaned, "base64");
  if (data.byteLength === 0) {
    throw new PolicyViolation({
      reason: "validation_error",
      detail: "Artifact content_base64 must decode to non-empty bytes",
    });
  }
  if (data.byteLength > maxBytes) {
    throw new PolicyViolation({
      reason: "validation_error",
      detail: `Decoded artifact size (${data.byteLength} bytes) exceeds limit (${maxBytes} bytes)`,
    });
  }
  return data;
}

function extractReviewDecision(metadataJson: string): BatesReviewDecision | null {
  const meta = parseJsonObject(metadataJson);
  const raw = meta["review_decision"];
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (
    (record["verdict"] === "approved" || record["verdict"] === "denied") &&
    typeof record["reviewer_id"] === "string" &&
    typeof record["decided_at"] === "string" &&
    typeof record["event_seq"] === "number"
  ) {
    return {
      verdict: record["verdict"],
      reviewer_id: record["reviewer_id"],
      note: typeof record["note"] === "string" ? record["note"] : null,
      decided_at: record["decided_at"],
      event_seq: record["event_seq"],
    };
  }
  return null;
}

function mapBatesErrorToPolicyError(error: BatesError): BatesPolicyError {
  return {
    _tag: "BatesPolicyError",
    code:
      error.code === "DECISION_APPROVAL_REQUIRED" ||
      error.code === "WIP_LIMIT_EXCEEDED" ||
      error.code === "NOT_FOUND" ||
      error.code === "RECEIPT_REQUIRED" ||
      error.code === "RECEIPT_INVALID" ||
      error.code === "VALIDATION_ERROR"
        ? error.code
        : "POLICY_DENIED",
    detail: error.message,
    statusCode: error.statusCode,
    message: error.message,
  } as unknown as BatesPolicyError;
}

export interface BatesMcpStoreShape {
  readonly bates: BatesStore["Service"];
  readonly getBoardSnapshot: (
    filter?: BoardSnapshotFilter,
  ) => Effect.Effect<BoardSnapshotOutput, BatesMcpStoreError>;
  readonly nextTask: (input: NextTaskInput) => Effect.Effect<
    NextTaskOutput & {
      readonly wip_status: NextTaskOutput["wip_status"] & {
        readonly department_wip: ReadonlyArray<{
          readonly id: string;
          readonly name: string;
          readonly wip_limit: number;
          readonly active_count: number;
          readonly at_capacity: boolean;
        }>;
      };
    },
    BatesMcpStoreError
  >;
  readonly claimTask: (
    input: ClaimCardInput,
    actor: BatesActorContext,
  ) => Effect.Effect<ClaimCardOutput, BatesMcpStoreError>;
  readonly heartbeat: (
    input: HeartbeatInput,
    actor: BatesActorContext,
  ) => Effect.Effect<HeartbeatOutput, BatesMcpStoreError>;
  readonly postProgress: (
    input: PostProgressInput,
    actor: BatesActorContext,
  ) => Effect.Effect<PostProgressOutput, BatesMcpStoreError>;
  readonly comment: (
    input: {
      readonly card_id: string;
      readonly body: string;
      readonly kind?: "note" | "question" | "blocker" | "review_note" | undefined;
    },
    actor: BatesActorContext,
  ) => Effect.Effect<{ readonly event_id: string; readonly event_seq: number }, BatesMcpStoreError>;
  readonly requestReview: (
    input: RequestReviewInput,
    actor: BatesActorContext,
  ) => Effect.Effect<RequestReviewOutput, BatesMcpStoreError>;
  readonly completeTask: (
    input: CompleteCardInput,
    actor: BatesActorContext,
  ) => Effect.Effect<CompleteCardOutput, BatesMcpStoreError>;
  readonly releaseTask: (
    input: ReleaseLeaseInput,
    actor: BatesActorContext,
  ) => Effect.Effect<ReleaseLeaseOutput, BatesMcpStoreError>;
  readonly createTask: (
    input: CreateCardInput & {
      readonly group?: string | undefined;
      readonly auto_group?: boolean | undefined;
    },
    actor: BatesActorContext,
  ) => Effect.Effect<
    {
      readonly card: BatesCard;
      readonly depends_on: ReadonlyArray<string>;
      readonly event_seq: number;
    },
    BatesMcpStoreError
  >;
  readonly proposeDecision: (
    input: PolicyProposeDecisionInput,
    actor: BatesActorContext,
  ) => Effect.Effect<ProposeWithConflictCheckOutput, BatesMcpStoreError>;
  readonly getPolicy: (
    input?: GetPolicyInput,
  ) => Effect.Effect<GetPolicyOutput, BatesMcpStoreError>;
  readonly listGroups: () => Effect.Effect<ReadonlyArray<BatesGroup>, BatesMcpStoreError>;
  readonly createGroup: (
    input: CreateGroupInput,
    actor: BatesActorContext,
  ) => Effect.Effect<
    { readonly group: BatesGroup; readonly event_seq: number },
    BatesMcpStoreError
  >;
  readonly proposeTask: (
    input: ProposeTaskInput,
    actor: BatesActorContext,
  ) => Effect.Effect<
    {
      readonly card: BatesCard;
      readonly depends_on: ReadonlyArray<string>;
      readonly event_seq: number;
    },
    BatesMcpStoreError
  >;
  readonly batchPropose: (
    input: BatchProposeInput,
    actor: BatesActorContext,
  ) => Effect.Effect<BatchProposeOutput, BatesMcpStoreError>;
  readonly editProposal: (
    input: Omit<UpdateCardInput, "expected_version"> & {
      readonly expected_version?: number | undefined;
      readonly group_prefix?: string | undefined;
    },
    actor: BatesActorContext,
  ) => Effect.Effect<{ readonly card: BatesCard; readonly event_seq: number }, BatesMcpStoreError>;
  readonly withdrawProposal: (
    input: {
      readonly card_id: string;
      readonly expected_version?: number | undefined;
      readonly idempotency_key?: string | undefined;
    },
    actor: BatesActorContext,
  ) => Effect.Effect<
    { readonly withdrawn: true; readonly card_id: string; readonly event_seq: number },
    BatesMcpStoreError
  >;
  readonly addDependency: (
    input: {
      readonly card_id: string;
      readonly depends_on_id: string;
      readonly idempotency_key?: string | undefined;
    },
    actor: BatesActorContext,
  ) => Effect.Effect<
    { readonly dependency: BatesDependency; readonly event_seq: number },
    BatesMcpStoreError
  >;
  readonly removeDependency: (
    cardId: string,
    dependsOnId: string,
    actor: BatesActorContext,
  ) => Effect.Effect<
    {
      readonly removed: boolean;
      readonly card_id: string;
      readonly depends_on_id: string;
      readonly event_seq: number | null;
    },
    BatesMcpStoreError
  >;
  readonly askHuman: (
    input: AskHumanInput,
    actor: BatesActorContext,
  ) => Effect.Effect<
    { readonly card: BatesCard; readonly note: BatesTaskNote; readonly event_seq: number },
    BatesMcpStoreError
  >;
  readonly attachArtifact: (
    input: AttachArtifactInput,
    actor: BatesActorContext,
  ) => Effect.Effect<
    {
      readonly artifact: BatesArtifact;
      readonly note?: BatesTaskNote | undefined;
      readonly event_seq: number;
    },
    BatesMcpStoreError
  >;
  readonly finishTask: (
    input: FinishTaskInput,
    actor: BatesActorContext,
  ) => Effect.Effect<FinishTaskOutput, BatesMcpStoreError>;
  readonly addNote: (
    input: AddNoteInput,
    actor: BatesActorContext,
  ) => Effect.Effect<
    { readonly note: BatesTaskNote; readonly card: BatesCard; readonly event_seq: number },
    BatesMcpStoreError
  >;
  readonly getCardDetails: (cardId: string) => Effect.Effect<
    {
      readonly card: BatesCard;
      readonly blocked_by: ReadonlyArray<string>;
      readonly active_lease: BatesLease | null;
      readonly receipts: ReadonlyArray<BatesReceipt>;
      readonly artifacts: ReadonlyArray<BatesArtifact>;
      readonly task_notes: ReadonlyArray<BatesTaskNote>;
    },
    BatesMcpStoreError
  >;
  readonly listLeases: (filter?: {
    readonly status?: BatesLease["status"] | undefined;
  }) => Effect.Effect<ReadonlyArray<BatesLease>, BatesMcpStoreError>;
  readonly listDecisions: (
    filter?: ListDecisionsFilter,
  ) => Effect.Effect<ReadonlyArray<BatesDecision>, BatesMcpStoreError>;
  readonly listEventsSince: (
    seq: number,
  ) => Effect.Effect<ReadonlyArray<BatesEvent>, BatesMcpStoreError>;
  readonly getLatestEventSeq: () => Effect.Effect<number, BatesMcpStoreError>;
  readonly resolveCardRef: (ref: string) => Effect.Effect<BatesCard, BatesMcpStoreError>;
  readonly resolveGroupRef: (ref: string) => Effect.Effect<BatesGroup | null, BatesMcpStoreError>;
}

const makeBatesMcpStore = Effect.fn("BatesMcpStore.make")(function* (
  options?: BatesMcpStoreOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const bates = yield* BatesStore;
  const policyEvaluator = new DefaultPolicyEvaluator();
  const maxArtifactBytes = options?.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;

  const getNowIso = Effect.fn("BatesMcpStore.getNowIso")(function* () {
    if (options?.now) {
      return options.now().toISOString();
    }
    const now = yield* DateTime.now;
    return DateTime.formatIso(now);
  });

  const runSql = <A>(
    op: string,
    eff: Effect.Effect<A, BatesMcpStoreError | SqlError.SqlError>,
  ): Effect.Effect<A, BatesMcpStoreError> =>
    eff.pipe(
      Effect.catchTags({
        SqlError: (err) => Effect.fail(toBatesSqlError(op)(err)),
      }),
    );

  const runSqlTx = <A>(
    op: string,
    eff: Effect.Effect<A, BatesMcpStoreError | SqlError.SqlError>,
  ): Effect.Effect<A, BatesMcpStoreError> => runSql(op, sql.withTransaction(eff));

  const appendEvent = Effect.fn("BatesMcpStore.appendEvent")(function* (input: {
    readonly event_type: string;
    readonly entity_type: BatesEvent["entity_type"];
    readonly entity_id: string;
    readonly actor: BatesActorContext;
    readonly idempotency_key?: string | null;
    readonly before_json?: string | null;
    readonly after_json?: string | null;
    readonly payload_json?: string;
    readonly created_at: string;
  }) {
    const id = createPrefixedId("evt");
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
        ${input.payload_json ?? "{}"}, ${input.created_at}
      )
      RETURNING *
    `;
    return rows[0]!;
  });

  const listDecisionsImpl = Effect.fn("BatesMcpStore.listDecisions")(function* (
    filter?: ListDecisionsFilter,
  ) {
    return yield* runSql(
      "listDecisions",
      Effect.gen(function* () {
        const rows =
          yield* sql<BatesDecision>`SELECT * FROM decisions ORDER BY created_at ASC, id ASC`;
        return rows.filter((row) => {
          if (filter?.status !== undefined && row.status !== filter.status) return false;
          if (filter?.scope !== undefined && row.scope !== filter.scope) return false;
          if (filter?.scope_target !== undefined && row.scope_target !== filter.scope_target) {
            return false;
          }
          if (filter?.rule_key !== undefined && row.rule_key !== filter.rule_key) return false;
          return true;
        });
      }),
    );
  });

  const decisionStoreAdapter: DecisionStore = {
    listDecisions: (filter) =>
      listDecisionsImpl(filter).pipe(
        Effect.mapError((err) =>
          err._tag === "BatesPolicyError" ? err : mapBatesErrorToPolicyError(err),
        ),
      ),
    getDecision: (id) =>
      runSql(
        "getDecision",
        Effect.map(sql<BatesDecision>`SELECT * FROM decisions WHERE id = ${id}`, (rows) => rows[0]),
      ).pipe(
        Effect.mapError((err) =>
          err._tag === "BatesPolicyError" ? err : mapBatesErrorToPolicyError(err),
        ),
      ),
    proposeDecision: (input, actor) =>
      runSqlTx(
        "proposeDecision",
        Effect.gen(function* () {
          const ts = yield* getNowIso();
          const id = input.id ?? createPrefixedId("dec");
          const rows = yield* sql<BatesDecision>`
            INSERT INTO decisions (
              id, title, rationale, scope, scope_target, rule_kind, rule_key, rule_value,
              status, review_after, source_hash, proposed_by_actor_type, proposed_by_actor_id,
              version, created_at, updated_at
            ) VALUES (
              ${id}, ${input.title}, ${input.rationale}, ${input.scope},
              ${input.scope_target ?? null}, ${input.rule_kind}, ${input.rule_key}, ${input.rule_value},
              'proposed', ${input.review_after ?? null}, ${input.source_hash ?? null},
              ${actor.actor_type}, ${actor.actor_id}, 1, ${ts}, ${ts}
            )
            RETURNING *
          `;
          const decision = rows[0]!;
          const event = yield* appendEvent({
            event_type: "decision.proposed",
            entity_type: "decision",
            entity_id: decision.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            after_json: encodeJson(decision),
            created_at: ts,
          });
          return {
            decision,
            conflicts_with: null,
            conflict_card_id: null,
            event_seq: event.seq,
          };
        }),
      ).pipe(
        Effect.mapError((err) =>
          err._tag === "BatesPolicyError" ? err : mapBatesErrorToPolicyError(err),
        ),
      ),
    updateDecision: (input, actor) =>
      runSqlTx(
        "updateDecision",
        Effect.gen(function* () {
          const ts = yield* getNowIso();
          const existingRows =
            yield* sql<BatesDecision>`SELECT * FROM decisions WHERE id = ${input.id}`;
          const existing = existingRows[0];
          if (!existing) {
            return yield* new NotFound({
              entityType: "decision",
              entityId: input.id,
              detail: `Decision not found: ${input.id}`,
            });
          }
          const updatedRows = yield* sql<BatesDecision>`
            UPDATE decisions
            SET title = ${input.title ?? existing.title},
                rationale = ${input.rationale ?? existing.rationale},
                status = ${input.status ?? existing.status},
                conflicts_with_id = ${input.conflicts_with_id !== undefined ? input.conflicts_with_id : existing.conflicts_with_id},
                review_after = ${input.review_after !== undefined ? input.review_after : existing.review_after},
                source_hash = ${input.source_hash !== undefined ? input.source_hash : existing.source_hash},
                approved_by = ${input.approved_by !== undefined ? input.approved_by : existing.approved_by},
                approved_at = ${input.approved_at !== undefined ? input.approved_at : existing.approved_at},
                version = version + 1,
                updated_at = ${ts}
            WHERE id = ${existing.id} AND version = ${input.expected_version}
            RETURNING *
          `;
          const updated = updatedRows[0];
          if (!updated) {
            return yield* new Conflict({
              reason: "version_conflict",
              expectedVersion: input.expected_version,
              actualVersion: existing.version,
              detail: `Decision '${existing.id}' version mismatch`,
            });
          }
          const eventType =
            updated.status === "conflict"
              ? "decision.conflict"
              : updated.status === "active"
                ? "decision.approved"
                : "decision.retired";
          const event = yield* appendEvent({
            event_type: eventType,
            entity_type: "decision",
            entity_id: updated.id,
            actor,
            idempotency_key: input.idempotency_key ?? null,
            before_json: encodeJson(existing),
            after_json: encodeJson(updated),
            created_at: ts,
          });
          return { decision: updated, event };
        }),
      ).pipe(
        Effect.mapError((err) =>
          err._tag === "BatesPolicyError" ? err : mapBatesErrorToPolicyError(err),
        ),
      ),
    createConflictCard: (input, actor) =>
      bates
        .createCard(
          {
            title: input.title,
            description: input.description,
            column: input.column,
            priority: input.priority,
            department: input.department,
            repo: input.repo,
            tags: input.tags,
            metadata_json: input.metadata_json,
          },
          actor,
        )
        .pipe(
          Effect.map((res) => ({ card: res.card })),
          Effect.mapError((err) => mapBatesErrorToPolicyError(err)),
        ),
  };

  const decisionLifecycle = makeDecisionLifecycle(decisionStoreAdapter);

  const listGroupsImpl = Effect.fn("BatesMcpStore.listGroups")(function* () {
    return yield* runSql(
      "listGroups",
      sql<BatesGroup>`SELECT * FROM groups ORDER BY position ASC, id ASC`,
    );
  });

  const listAllCardRows = Effect.fn("BatesMcpStore.listAllCardRows")(function* () {
    return yield* runSql(
      "listAllCardRows",
      sql<CardRow>`SELECT * FROM cards ORDER BY rank ASC, created_at ASC, id ASC`,
    );
  });

  const getLatestEventSeqImpl = Effect.fn("BatesMcpStore.getLatestEventSeq")(function* () {
    return yield* runSql(
      "getLatestEventSeq",
      Effect.map(
        sql<{ readonly max_seq: number | null }>`SELECT MAX(seq) AS max_seq FROM events`,
        (rows) => rows[0]?.max_seq ?? 0,
      ),
    );
  });

  const listTaskNotesImpl = Effect.fn("BatesMcpStore.listTaskNotes")(function* (cardId: string) {
    return yield* runSql(
      "listTaskNotes",
      Effect.map(
        sql<TaskNoteRow>`SELECT * FROM task_notes WHERE card_id = ${cardId} ORDER BY created_at ASC, id ASC`,
        (rows) => rows.map(mapTaskNoteRow),
      ),
    );
  });

  const resolveArtifactsDir = Effect.fn("BatesMcpStore.resolveArtifactsDir")(function* () {
    if (options?.artifactsDir && options.artifactsDir.trim().length > 0) {
      return NodePath.resolve(options.artifactsDir);
    }
    const dbRows = yield* runSql(
      "pragmaDatabaseList",
      sql<{ readonly name: string; readonly file: string }>`PRAGMA database_list`,
    );
    const mainFile = dbRows.find((r) => r.name === "main")?.file;
    if (typeof mainFile === "string" && mainFile.trim().length > 0) {
      return NodePath.join(NodePath.dirname(NodePath.resolve(mainFile)), "artifacts");
    }
    return NodePath.join(NodeOS.tmpdir(), "bates-mcp-artifacts");
  });

  const resolveGroupRefImpl = Effect.fn("BatesMcpStore.resolveGroupRef")(function* (ref: string) {
    const trimmed = ref.trim();
    if (trimmed.length === 0) return null;
    const direct = yield* bates.getGroup(trimmed);
    if (direct) return direct;
    const groups = yield* listGroupsImpl();
    const lower = trimmed.toLowerCase();
    return groups.find((g) => g.name.toLowerCase() === lower) ?? null;
  });

  const resolveCardRefImpl = Effect.fn("BatesMcpStore.resolveCardRef")(function* (ref: string) {
    const trimmed = ref.trim();
    if (trimmed.length === 0) {
      return yield* new PolicyViolation({
        reason: "validation_error",
        detail: "Card reference must be non-empty",
      });
    }
    const direct = yield* bates.getCard(trimmed);
    if (direct) return direct;
    const cards = yield* bates.listCards();
    const upper = trimmed.toUpperCase();
    const byDisplayId = cards.find(
      (c) =>
        c.display_id !== null && c.display_id !== undefined && c.display_id.toUpperCase() === upper,
    );
    if (!byDisplayId) {
      return yield* new NotFound({
        entityType: "card",
        entityId: trimmed,
        detail: `Card not found: ${ref}`,
      });
    }
    return byDisplayId;
  });

  const resolveGroupForCreate = Effect.fn("BatesMcpStore.resolveGroupForCreate")(function* (
    input: {
      readonly title: string;
      readonly department?: string | null | undefined;
      readonly tags?: ReadonlyArray<string> | undefined;
      readonly group?: string | undefined;
      readonly group_id?: string | null | undefined;
      readonly group_prefix?: string | undefined;
      readonly auto_group?: boolean | undefined;
    },
    actor: BatesActorContext,
  ) {
    if (input.group_id !== undefined && input.group_id !== null) {
      return input.group_id;
    }
    const explicitGroup = input.group ?? input.group_prefix;
    if (explicitGroup !== undefined && explicitGroup.trim().length > 0) {
      const found = yield* resolveGroupRefImpl(explicitGroup);
      if (found) return found.id;
      return yield* new NotFound({
        entityType: "group",
        entityId: explicitGroup,
        detail: `Group not found: ${explicitGroup}`,
      });
    }
    if (input.auto_group === false) {
      return undefined;
    }
    const existingGroups = yield* listGroupsImpl();
    const plan = organizeProposals(
      {
        tasks: [
          {
            title: input.title,
            group: undefined as string | undefined,
            ...(input.department ? { department: input.department } : {}),
            ...(input.tags ? { tags: input.tags } : {}),
          },
        ],
      },
      existingGroups,
    );
    const inferredPrefix = plan.tasks[0]?.group;
    if (inferredPrefix === undefined) return undefined;
    const newGroup = plan.groups?.find(
      (g) => g.prefix.toUpperCase() === inferredPrefix.toUpperCase(),
    );
    if (newGroup) {
      const created = yield* bates.createGroup(
        { name: newGroup.name, prefix: newGroup.prefix },
        actor,
      );
      return created.group.id;
    }
    const matched = existingGroups.find(
      (g) => g.prefix.toUpperCase() === inferredPrefix.toUpperCase(),
    );
    return matched?.id;
  });

  const getBoardSnapshot = Effect.fn("BatesMcpStore.getBoardSnapshot")(function* (
    filter?: BoardSnapshotFilter,
  ) {
    return yield* runSql(
      "getBoardSnapshot",
      Effect.gen(function* () {
        const ts = yield* getNowIso();
        const [
          boardMeta,
          groups,
          cardRows,
          deps,
          departments,
          agentRows,
          decisions,
          releases,
          leaseRows,
          receiptRows,
          noteCounts,
          commentEvents,
          latestSeq,
        ] = yield* Effect.all(
          [
            bates.getBoardMeta(),
            listGroupsImpl(),
            listAllCardRows(),
            bates.listDependencies(),
            bates.listDepartmentCapacities(),
            sql<BatesAgentIdentity>`SELECT * FROM agents ORDER BY id ASC`,
            listDecisionsImpl(),
            sql<BatesRelease>`SELECT * FROM releases ORDER BY created_at ASC, id ASC`,
            sql<LeaseRow>`SELECT * FROM leases WHERE status = 'active'`,
            sql<ReceiptRow>`SELECT * FROM receipts ORDER BY created_at DESC, id DESC`,
            sql<{ readonly card_id: string; readonly count: number }>`
              SELECT card_id, COUNT(*) AS count FROM task_notes GROUP BY card_id
            `,
            sql<BatesEvent>`
              SELECT * FROM events WHERE event_type = 'card.commented' AND actor_type = 'user'
              ORDER BY seq ASC
            `,
            getLatestEventSeqImpl(),
          ],
          { concurrency: "unbounded" },
        );

        const counts: Record<BatesColumn, number> = {
          backlog: 0,
          ready: 0,
          in_progress: 0,
          review: 0,
          blocked: 0,
          done: 0,
          archived: 0,
        };

        const cards = cardRows.map(mapCardRow);
        for (const card of cards) {
          counts[card.column] += 1;
        }

        const cardById = new Map(cards.map((c) => [c.id, c]));
        const leaseByCard = new Map(leaseRows.map((l) => [l.card_id, mapLeaseRow(l)]));
        const receiptByCard = new Map<string, BatesReceipt>();
        for (const r of receiptRows) {
          if (!receiptByCard.has(r.card_id)) {
            receiptByCard.set(r.card_id, mapReceiptRow(r));
          }
        }
        const notesCountByCard = new Map(noteCounts.map((n) => [n.card_id, n.count]));

        const blocksMap = new Map<string, string[]>();
        for (const dep of deps) {
          const list = blocksMap.get(dep.depends_on_id) ?? [];
          list.push(dep.card_id);
          blocksMap.set(dep.depends_on_id, list);
        }

        const commentsByCard = new Map<string, BatesEvent[]>();
        for (const evt of commentEvents) {
          const list = commentsByCard.get(evt.entity_id) ?? [];
          list.push(evt);
          commentsByCard.set(evt.entity_id, list);
        }

        const pendingDecisions: BatesPendingDecisionSummary[] = decisions
          .filter((d) => d.status === "proposed" || d.status === "conflict")
          .map((d) => ({
            id: d.id,
            version: d.version,
            title: d.title,
            scope: d.scope,
            scope_target: d.scope_target,
            status: d.status,
            rule_kind: d.rule_kind,
            rule_key: d.rule_key,
          }));

        const pendingFeedbackCards: BatesPendingFeedbackCard[] = [];
        for (const row of cardRows) {
          const card = cardById.get(row.id)!;
          const activeLease = leaseByCard.get(card.id) ?? null;
          const ackedSeq = activeLease?.acked_comment_seq ?? row.last_agent_sync_seq;
          const humanComments = (commentsByCard.get(card.id) ?? []).filter((e) => e.seq > ackedSeq);
          const verdict = extractReviewDecision(card.metadata_json)?.verdict;
          const needsSync = row.needs_agent_sync === 1;
          if (needsSync || humanComments.length > 0 || verdict !== undefined) {
            const lastComment = humanComments[humanComments.length - 1];
            const lastBody = lastComment ? parseJsonObject(lastComment.payload_json)["body"] : null;
            pendingFeedbackCards.push({
              card_id: card.id,
              title: card.title,
              column: card.column,
              version: card.version,
              unread_comment_count: humanComments.length,
              last_human_comment: typeof lastBody === "string" ? lastBody : null,
              needs_agent_sync: needsSync,
              ...(verdict !== undefined ? { review_verdict: verdict } : {}),
            });
          }
        }

        const includeDone = filter?.include_done === true;
        const allowedColumns = filter?.columns ? new Set(filter.columns) : null;

        let cardViews: BatesCardView[] = cards
          .filter((card) => {
            if (allowedColumns !== null) {
              if (!allowedColumns.has(card.column)) return false;
            } else if (!includeDone && (card.column === "done" || card.column === "archived")) {
              return false;
            }
            if (filter?.department !== undefined && card.department !== filter.department) {
              return false;
            }
            if (filter?.repo !== undefined && card.repo !== filter.repo) return false;
            if (
              filter?.target_release !== undefined &&
              card.target_release !== filter.target_release
            ) {
              return false;
            }
            return true;
          })
          .map((card) => {
            const blockedBy = getUnresolvedDependencies(card.id, cardById, deps);
            const blocks = blocksMap.get(card.id) ?? [];
            const activeLease = leaseByCard.get(card.id) ?? null;
            const latestReceipt = receiptByCard.get(card.id) ?? null;
            const derivedBlocked =
              card.column !== "done" &&
              card.column !== "archived" &&
              (card.column === "blocked" || blockedBy.length > 0);
            return {
              ...card,
              derived_blocked: derivedBlocked,
              kanvas_state: COLUMN_TO_WORKFLOW_STATE[card.column],
              blocked_by: blockedBy,
              blocks,
              active_lease: activeLease,
              latest_receipt: latestReceipt,
              notes_count: notesCountByCard.get(card.id) ?? 0,
            };
          });

        let truncated = false;
        if (filter?.limit !== undefined && cardViews.length > filter.limit) {
          cardViews = cardViews.slice(0, filter.limit);
          truncated = true;
        }
        if (filter?.max_tokens !== undefined) {
          const maxBytes = filter.max_tokens * 4;
          while (
            cardViews.length > 0 &&
            Buffer.byteLength(encodeJson(cardViews), "utf8") > maxBytes
          ) {
            cardViews = cardViews.slice(0, -1);
            truncated = true;
          }
        }

        let readyCount = 0;
        for (const card of cards) {
          if (
            card.column === "ready" &&
            !leaseByCard.has(card.id) &&
            getUnresolvedDependencies(card.id, cardById, deps).length === 0
          ) {
            readyCount += 1;
          }
        }

        const taskNotes =
          filter?.notes_card_id !== undefined
            ? yield* listTaskNotesImpl(filter.notes_card_id)
            : undefined;

        return {
          board_meta: boardMeta,
          counts,
          groups,
          cards: cardViews,
          dependencies: deps,
          departments,
          agents: agentRows,
          decisions,
          releases,
          pending_feedback_cards: pendingFeedbackCards,
          pending_decisions: pendingDecisions,
          ready_count: readyCount,
          latest_event_seq: latestSeq,
          snapshot_at: ts,
          truncated,
          ...(taskNotes !== undefined ? { task_notes: taskNotes } : {}),
        };
      }),
    );
  });

  const nextTask = Effect.fn("BatesMcpStore.nextTask")(function* (input: NextTaskInput) {
    const [result, capacities] = yield* Effect.all(
      [bates.nextTask(input), bates.listDepartmentCapacities()],
      { concurrency: 2 },
    );
    const scoped = input.department
      ? capacities.filter((d) => d.id === input.department)
      : capacities;
    return {
      ...result,
      wip_status: {
        ...result.wip_status,
        department_wip: scoped.map((d) => ({
          id: d.id,
          name: d.name,
          wip_limit: d.wip_limit,
          active_count: d.active_count,
          at_capacity: d.at_capacity,
        })),
      },
    };
  });

  const claimTask = Effect.fn("BatesMcpStore.claimTask")(function* (
    input: ClaimCardInput,
    actor: BatesActorContext,
  ) {
    const card = yield* bates.getCard(input.card_id);
    if (card) {
      const [allDecisions, capacities, activeAgentLeases] = yield* Effect.all(
        [
          listDecisionsImpl(),
          bates.listDepartmentCapacities(),
          runSql(
            "countAgentLeases",
            sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM leases WHERE agent_id = ${input.agent_id} AND status = 'active'
            `,
          ),
        ],
        { concurrency: 3 },
      );

      const effectiveDeptId = input.department ?? card.department;
      const deptCap = effectiveDeptId
        ? (capacities.find((d) => d.id === effectiveDeptId) ?? null)
        : null;
      const activeDecisions = allDecisions.filter((d) => d.status === "active");
      const pendingDecisions: BatesPendingDecisionSummary[] = allDecisions
        .filter((d) => d.status === "proposed" || d.status === "conflict")
        .map((d) => ({
          id: d.id,
          version: d.version,
          title: d.title,
          scope: d.scope,
          scope_target: d.scope_target,
          status: d.status,
          rule_kind: d.rule_kind,
          rule_key: d.rule_key,
        }));

      const admission = yield* policyEvaluator.evaluate({
        action: "claim_task",
        actor,
        card,
        active_decisions: activeDecisions,
        pending_decisions: pendingDecisions,
        department: deptCap,
        department_active_count: deptCap?.active_count,
        agent_active_count: activeAgentLeases[0]?.count ?? 0,
      });

      if (!admission.allowed) {
        if (admission.code === "WIP_LIMIT_EXCEEDED") {
          return yield* new WipLimitExceeded({
            scope: "agent",
            targetId: input.agent_id,
            current: activeAgentLeases[0]?.count ?? 0,
            limit: deptCap?.wip_limit ?? 1,
            detail: admission.reason ?? "WIP limit exceeded",
          });
        }
        return yield* new PolicyViolation({
          reason: "policy_denied",
          cardId: card.id,
          detail: admission.reason ?? "Policy denied claim_task",
        });
      }
    }
    return yield* bates.claimCard(input, actor);
  });

  const getPolicy = Effect.fn("BatesMcpStore.getPolicy")(function* (input?: GetPolicyInput) {
    const activeDecisions = yield* listDecisionsImpl({ status: "active" });
    let deptFilter = input?.department;
    let repoFilter = input?.repo;

    if (input?.card_id) {
      const card = yield* bates.getCard(input.card_id);
      if (card) {
        deptFilter = deptFilter ?? card.department ?? undefined;
        repoFilter = repoFilter ?? card.repo ?? undefined;
      }
    }

    const filtered = activeDecisions.filter((d) => {
      switch (d.scope) {
        case "global":
          return true;
        case "repo":
          if (!repoFilter) return true;
          return !d.scope_target || d.scope_target.toLowerCase() === repoFilter.toLowerCase();
        case "department":
          if (!deptFilter) return true;
          return !d.scope_target || d.scope_target.toLowerCase() === deptFilter.toLowerCase();
        case "model":
          if (!input?.model) return true;
          return !d.scope_target || d.scope_target.toLowerCase() === input.model.toLowerCase();
      }
    });

    const allRules: PolicyRuleView[] = filtered.map((d) => ({
      id: d.id,
      title: d.title,
      scope: d.scope,
      scope_target: d.scope_target,
      rule_kind: d.rule_kind,
      rule_key: d.rule_key,
      rule_value: d.rule_value,
      status: d.status,
      review_after: d.review_after,
    }));

    const sourceHash = allRules.length > 0 ? sha256Hex(encodeJson(allRules)) : null;
    let rules = allRules;
    let truncated = false;

    if (input?.max_tokens !== undefined) {
      const maxBytes = input.max_tokens * 4;
      while (rules.length > 0 && Buffer.byteLength(encodeJson(rules), "utf8") > maxBytes) {
        rules = rules.slice(0, -1);
        truncated = true;
      }
    }

    return {
      rules,
      source_hash: sourceHash,
      truncated,
      total_rules: allRules.length,
    };
  });

  const createTask = Effect.fn("BatesMcpStore.createTask")(function* (
    input: CreateCardInput & {
      readonly group?: string | undefined;
      readonly auto_group?: boolean | undefined;
    },
    actor: BatesActorContext,
  ) {
    const resolvedGroupId = yield* resolveGroupForCreate(input, actor);
    const created = yield* bates.createCard(
      {
        ...input,
        ...(resolvedGroupId !== undefined ? { group_id: resolvedGroupId } : {}),
      },
      actor,
    );
    return {
      card: created.card,
      depends_on: created.depends_on,
      event_seq: created.event.seq,
    };
  });

  const proposeTask = Effect.fn("BatesMcpStore.proposeTask")(function* (
    input: ProposeTaskInput,
    actor: BatesActorContext,
  ) {
    const resolvedGroupId = yield* resolveGroupForCreate(input, actor);
    const created = yield* bates.createCard(
      {
        id: input.id,
        title: input.title,
        description: input.description,
        column: "backlog",
        priority: input.priority,
        department: input.department,
        repo: input.repo,
        branch: input.branch,
        worktree_path: input.worktree_path,
        target_release: input.target_release,
        semver_bump: input.semver_bump,
        depends_on: input.depends_on,
        group_id: resolvedGroupId ?? null,
        requires_approval: input.requires_approval,
        tags: input.tags,
        max_reclaims: input.max_reclaims,
        yolo_mode: input.yolo_mode,
        metadata_json: input.metadata_json,
        idempotency_key: input.idempotency_key,
      },
      actor,
    );
    if (input.manual_order !== undefined) {
      yield* runSql(
        "setManualOrder",
        sql`UPDATE cards SET manual_order = ${input.manual_order} WHERE id = ${created.card.id}`,
      );
    }
    const refreshed = (yield* bates.getCard(created.card.id)) ?? created.card;
    return {
      card: refreshed,
      depends_on: created.depends_on,
      event_seq: created.event.seq,
    };
  });

  const batchPropose = Effect.fn("BatesMcpStore.batchPropose")(function* (
    input: BatchProposeInput,
    actor: BatesActorContext,
  ) {
    return yield* runSqlTx(
      "batchPropose",
      Effect.gen(function* () {
        const ts = yield* getNowIso();
        const existingGroups = yield* listGroupsImpl();
        const organized = organizeProposals(
          {
            ...(input.groups ? { groups: input.groups } : {}),
            tasks: input.tasks.map((t) => ({
              ...t,
              group: t.group ?? t.group_prefix,
            })),
          },
          existingGroups,
          input.tasks.map((t) => t.auto_group !== false),
        );

        const groupByRef = new Map<string, BatesGroup>();
        for (const g of existingGroups) {
          groupByRef.set(g.id, g);
          groupByRef.set(g.prefix.toUpperCase(), g);
          groupByRef.set(g.name.toLowerCase(), g);
        }

        const createdGroups: BatesGroup[] = [];
        let lastSeq = yield* getLatestEventSeqImpl();

        for (const gInput of organized.groups ?? []) {
          const existing =
            (gInput.id ? groupByRef.get(gInput.id) : undefined) ??
            groupByRef.get(gInput.prefix.toUpperCase()) ??
            groupByRef.get(gInput.name.toLowerCase());
          if (existing) continue;
          const prefix = gInput.prefix.trim().toUpperCase();
          const gid = gInput.id ?? createPrefixedId("grp");
          const maxPosRows = yield* sql<{ readonly max_pos: number }>`
            SELECT COALESCE(MAX(position), -1) AS max_pos FROM groups
          `;
          const position = gInput.position ?? (maxPosRows[0]?.max_pos ?? -1) + 1;
          const nextSeq = gInput.next_seq ?? 1;
          const inserted = yield* sql<BatesGroup>`
            INSERT INTO groups (id, name, prefix, color, position, next_seq, created_at, updated_at)
            VALUES (${gid}, ${gInput.name.trim()}, ${prefix}, ${gInput.color ?? null}, ${position}, ${nextSeq}, ${ts}, ${ts})
            RETURNING *
          `;
          const group = inserted[0]!;
          createdGroups.push(group);
          groupByRef.set(group.id, group);
          groupByRef.set(group.prefix.toUpperCase(), group);
          groupByRef.set(group.name.toLowerCase(), group);
          const evt = yield* appendEvent({
            event_type: "group.created",
            entity_type: "group",
            entity_id: group.id,
            actor,
            after_json: encodeJson(group),
            created_at: ts,
          });
          lastSeq = evt.seq;
        }

        const createdCards: BatesCard[] = [];
        const titleToId = new Map<string, string>();
        const existingCards = yield* bates.listCards();
        const existingCardMap = new Map<string, string>();
        for (const c of existingCards) {
          existingCardMap.set(c.id, c.id);
          if (c.display_id) existingCardMap.set(c.display_id.toUpperCase(), c.id);
        }

        const pendingDeps: Array<{
          readonly cardId: string;
          readonly deps: ReadonlyArray<string>;
        }> = [];

        for (const task of organized.tasks) {
          const cid = task.id ?? createPrefixedId("card");
          const rawGroupRef = task.group_id ?? task.group;
          let groupId: string | null = null;
          let displaySeq: number | null = null;
          let displayId: string | null = null;

          if (rawGroupRef) {
            const grp =
              groupByRef.get(rawGroupRef) ??
              groupByRef.get(rawGroupRef.toUpperCase()) ??
              groupByRef.get(rawGroupRef.toLowerCase());
            if (!grp) {
              return yield* new NotFound({
                entityType: "group",
                entityId: rawGroupRef,
                detail: `Group not found: ${rawGroupRef}`,
              });
            }
            const allocRows = yield* sql<{ readonly next_seq: number; readonly prefix: string }>`
              UPDATE groups SET next_seq = next_seq + 1, updated_at = ${ts}
              WHERE id = ${grp.id}
              RETURNING next_seq - 1 AS next_seq, prefix
            `;
            groupId = grp.id;
            displaySeq = allocRows[0]!.next_seq;
            displayId = `${allocRows[0]!.prefix}-${String(displaySeq).padStart(2, "0")}`;
          }

          const lastRankRows = yield* sql<{ readonly rank: string }>`
            SELECT rank FROM cards ORDER BY rank DESC LIMIT 1
          `;
          const rank = generateKeyBetween(lastRankRows[0]?.rank ?? null, null);
          const metaObj = parseJsonObject(task.metadata_json ?? "{}");
          if (task.requires_approval) metaObj["requires_approval"] = true;

          yield* sql`
            INSERT INTO cards (
              id, title, description, "column", priority, rank,
              department, repo, branch, worktree_path, target_release,
              semver_bump, version, reclaim_count, max_reclaims,
              tags_json, metadata_json, group_id, display_seq, display_id,
              manual_order, yolo_mode, created_at, updated_at
            ) VALUES (
              ${cid}, ${task.title}, ${task.description ?? ""}, 'backlog',
              ${task.priority ?? "P1"}, ${rank}, ${task.department ?? null},
              ${task.repo ?? null}, ${task.branch ?? null}, ${task.worktree_path ?? null},
              ${task.target_release ?? null}, ${task.semver_bump ?? "none"},
              1, 0, ${task.max_reclaims ?? 3}, ${encodeJson(task.tags ?? [])},
              ${encodeJson(metaObj)}, ${groupId}, ${displaySeq}, ${displayId},
              ${task.manual_order ?? 0}, ${task.yolo_mode ?? "off"}, ${ts}, ${ts}
            )
          `;

          const row = (yield* sql<CardRow>`SELECT * FROM cards WHERE id = ${cid}`)[0]!;
          const card = mapCardRow(row);
          createdCards.push(card);
          titleToId.set(task.title, card.id);
          existingCardMap.set(card.id, card.id);
          if (card.display_id) existingCardMap.set(card.display_id.toUpperCase(), card.id);

          if (task.depends_on && task.depends_on.length > 0) {
            pendingDeps.push({ cardId: card.id, deps: task.depends_on });
          }

          const evt = yield* appendEvent({
            event_type: "card.created",
            entity_type: "card",
            entity_id: card.id,
            actor,
            after_json: encodeJson(card),
            created_at: ts,
          });
          lastSeq = evt.seq;
        }

        const allDeps = [...(yield* sql<BatesDependency>`SELECT * FROM card_dependencies`)];
        for (const item of pendingDeps) {
          for (const depRef of item.deps) {
            const depId =
              titleToId.get(depRef) ??
              existingCardMap.get(depRef) ??
              existingCardMap.get(depRef.toUpperCase());
            if (!depId) {
              return yield* new NotFound({
                entityType: "card",
                entityId: depRef,
                detail: `Dependency card not found: ${depRef}`,
              });
            }
            yield* assertAcyclic(allDeps, item.cardId, depId);
            yield* sql`
              INSERT OR IGNORE INTO card_dependencies (card_id, depends_on_id, created_at)
              VALUES (${item.cardId}, ${depId}, ${ts})
            `;
            allDeps.push({ card_id: item.cardId, depends_on_id: depId, created_at: ts });
          }
        }

        return {
          groups: createdGroups,
          cards: createdCards,
          event_seq: lastSeq,
        };
      }),
    );
  });

  const editProposal = Effect.fn("BatesMcpStore.editProposal")(function* (
    input: Omit<UpdateCardInput, "expected_version"> & {
      readonly expected_version?: number | undefined;
      readonly group_prefix?: string | undefined;
    },
    actor: BatesActorContext,
  ) {
    const existing = yield* bates.getCard(input.id);
    if (!existing) {
      return yield* new NotFound({
        entityType: "card",
        entityId: input.id,
        detail: `Card not found: ${input.id}`,
      });
    }
    const updated = yield* bates.updateCard(
      {
        ...input,
        expected_version: input.expected_version ?? existing.version,
      },
      actor,
    );
    return { card: updated.card, event_seq: updated.event.seq };
  });

  const withdrawProposal = Effect.fn("BatesMcpStore.withdrawProposal")(function* (
    input: {
      readonly card_id: string;
      readonly expected_version?: number | undefined;
      readonly idempotency_key?: string | undefined;
    },
    actor: BatesActorContext,
  ) {
    return yield* runSqlTx(
      "withdrawProposal",
      Effect.gen(function* () {
        const ts = yield* getNowIso();
        const rows = yield* sql<CardRow>`SELECT * FROM cards WHERE id = ${input.card_id}`;
        const row = rows[0];
        if (!row) {
          return yield* new NotFound({
            entityType: "card",
            entityId: input.card_id,
            detail: `Card not found: ${input.card_id}`,
          });
        }
        const card = mapCardRow(row);
        if (input.expected_version !== undefined && card.version !== input.expected_version) {
          return yield* new Conflict({
            reason: "version_conflict",
            cardId: card.id,
            expectedVersion: input.expected_version,
            actualVersion: card.version,
            detail: `Card '${card.id}' version mismatch`,
          });
        }
        if (card.column !== "backlog") {
          return yield* new PolicyViolation({
            reason: "policy_denied",
            cardId: card.id,
            detail: `Cannot withdraw card '${card.id}' in column '${card.column}'; only backlog proposals can be withdrawn`,
          });
        }
        const activeLease = yield* bates.getActiveLease(card.id);
        if (activeLease) {
          return yield* new Conflict({
            reason: "already_claimed",
            cardId: card.id,
            detail: `Cannot withdraw claimed card '${card.id}'`,
          });
        }

        yield* sql`DELETE FROM cards WHERE id = ${card.id}`;
        const evt = yield* appendEvent({
          event_type: "card.proposal_withdrawn",
          entity_type: "card",
          entity_id: card.id,
          actor,
          idempotency_key: input.idempotency_key ?? null,
          before_json: encodeJson(card),
          created_at: ts,
        });
        return { withdrawn: true as const, card_id: card.id, event_seq: evt.seq };
      }),
    );
  });

  const removeDependency = Effect.fn("BatesMcpStore.removeDependency")(function* (
    cardId: string,
    dependsOnId: string,
    actor: BatesActorContext,
  ) {
    return yield* runSqlTx(
      "removeDependency",
      Effect.gen(function* () {
        const ts = yield* getNowIso();
        const existing = yield* sql<BatesDependency>`
          SELECT * FROM card_dependencies WHERE card_id = ${cardId} AND depends_on_id = ${dependsOnId}
        `;
        if (existing.length === 0) {
          return { removed: false, card_id: cardId, depends_on_id: dependsOnId, event_seq: null };
        }
        yield* sql`
          DELETE FROM card_dependencies WHERE card_id = ${cardId} AND depends_on_id = ${dependsOnId}
        `;
        const evt = yield* appendEvent({
          event_type: "dependency.removed",
          entity_type: "dependency",
          entity_id: `${cardId}:${dependsOnId}`,
          actor,
          before_json: encodeJson(existing[0]!),
          created_at: ts,
        });
        return { removed: true, card_id: cardId, depends_on_id: dependsOnId, event_seq: evt.seq };
      }),
    );
  });

  const askHuman = Effect.fn("BatesMcpStore.askHuman")(function* (
    input: AskHumanInput,
    actor: BatesActorContext,
  ) {
    return yield* runSqlTx(
      "askHuman",
      Effect.gen(function* () {
        const ts = yield* getNowIso();
        const rows = yield* sql<CardRow>`SELECT * FROM cards WHERE id = ${input.card_id}`;
        const row = rows[0];
        if (!row) {
          return yield* new NotFound({
            entityType: "card",
            entityId: input.card_id,
            detail: `Card not found: ${input.card_id}`,
          });
        }
        if (input.expected_version !== undefined && row.version !== input.expected_version) {
          return yield* new Conflict({
            reason: "version_conflict",
            cardId: row.id,
            expectedVersion: input.expected_version,
            actualVersion: row.version,
            detail: `Card '${row.id}' version mismatch`,
          });
        }

        const askedBy = input.asked_by ?? actor.actor_id;
        const updatedRows = yield* sql<CardRow>`
          UPDATE cards
          SET waiting_for_human = 1,
              question_text = ${input.question},
              asked_at = ${ts},
              asked_by = ${askedBy},
              version = version + 1,
              updated_at = ${ts}
          WHERE id = ${row.id}
          RETURNING *
        `;
        const card = mapCardRow(updatedRows[0]!);

        const noteId = createPrefixedId("note");
        const attachments = input.attachment_ids ?? [];
        const noteRows = yield* sql<TaskNoteRow>`
          INSERT INTO task_notes (
            id, card_id, author_type, author_id, kind, body, attachment_ids_json, created_at
          ) VALUES (
            ${noteId}, ${card.id}, ${actor.actor_type}, ${actor.actor_id},
            'question', ${input.question}, ${encodeJson(attachments)}, ${ts}
          )
          RETURNING *
        `;
        const note = mapTaskNoteRow(noteRows[0]!);

        const evt = yield* appendEvent({
          event_type: "card.asked",
          entity_type: "card",
          entity_id: card.id,
          actor,
          idempotency_key: input.idempotency_key ?? null,
          after_json: encodeJson(card),
          payload_json: encodeJson({ question: input.question, note_id: note.id }),
          created_at: ts,
        });

        return { card, note, event_seq: evt.seq };
      }),
    );
  });

  const addNote = Effect.fn("BatesMcpStore.addNote")(function* (
    input: AddNoteInput,
    actor: BatesActorContext,
  ) {
    return yield* runSqlTx(
      "addNote",
      Effect.gen(function* () {
        const ts = yield* getNowIso();
        const rows = yield* sql<CardRow>`SELECT * FROM cards WHERE id = ${input.card_id}`;
        const row = rows[0];
        if (!row) {
          return yield* new NotFound({
            entityType: "card",
            entityId: input.card_id,
            detail: `Card not found: ${input.card_id}`,
          });
        }

        let body = input.body;
        if (body.startsWith("[bates-ack:")) {
          return yield* new PolicyViolation({
            reason: "validation_error",
            cardId: row.id,
            detail: "Use ack_note_id to acknowledge a reply",
          });
        }
        if (input.ack_note_id !== undefined || input.ack_revision !== undefined) {
          const notes = yield* listTaskNotesImpl(row.id);
          const reply = notes.find((n) => n.id === input.ack_note_id);
          if (
            !reply ||
            reply.author_type !== "user" ||
            (reply.edited_at ?? reply.created_at) !== input.ack_revision
          ) {
            return yield* new PolicyViolation({
              reason: "validation_error",
              cardId: row.id,
              detail:
                "Read the current operator reply with board_snapshot notes_card_id before acknowledging",
            });
          }
          body = `[bates-ack:${encodeURIComponent(reply.id)}:${encodeURIComponent(reply.edited_at ?? reply.created_at)}]\n${body}`;
        }

        const noteId = input.id ?? createPrefixedId("note");
        const noteRows = yield* sql<TaskNoteRow>`
          INSERT INTO task_notes (
            id, card_id, author_type, author_id, kind, body, attachment_ids_json, created_at
          ) VALUES (
            ${noteId}, ${row.id}, ${actor.actor_type}, ${actor.actor_id},
            ${input.kind ?? "note"}, ${body}, ${encodeJson(input.attachment_ids ?? [])}, ${ts}
          )
          RETURNING *
        `;
        const note = mapTaskNoteRow(noteRows[0]!);

        let nextRow = row;
        if (row.waiting_for_human === 1) {
          const cleared = yield* sql<CardRow>`
            UPDATE cards
            SET waiting_for_human = 0,
                question_text = NULL,
                asked_at = NULL,
                asked_by = NULL,
                version = version + 1,
                updated_at = ${ts}
            WHERE id = ${row.id}
            RETURNING *
          `;
          nextRow = cleared[0]!;
        }
        const card = mapCardRow(nextRow);

        const evt = yield* appendEvent({
          event_type: "task_note.created",
          entity_type: "task_note",
          entity_id: note.id,
          actor,
          idempotency_key: input.idempotency_key ?? null,
          after_json: encodeJson(note),
          created_at: ts,
        });

        return { note, card, event_seq: evt.seq };
      }),
    );
  });

  const attachArtifact = Effect.fn("BatesMcpStore.attachArtifact")(function* (
    input: AttachArtifactInput,
    actor: BatesActorContext,
  ) {
    if (input.note_id !== undefined && input.note_body !== undefined) {
      return yield* new PolicyViolation({
        reason: "validation_error",
        cardId: input.card_id,
        detail: "Provide either note_id or note_body, not both",
      });
    }

    const mimeType = input.mime_type.trim();
    if (!MIME_TYPE_REGEX.test(mimeType)) {
      return yield* new PolicyViolation({
        reason: "validation_error",
        cardId: input.card_id,
        detail: `Invalid mime_type "${input.mime_type}"`,
      });
    }

    const bytes = decodeBase64Artifact(input.content_base64, maxArtifactBytes);
    const card = yield* bates.getCard(input.card_id);
    if (!card) {
      return yield* new NotFound({
        entityType: "card",
        entityId: input.card_id,
        detail: `Card not found: ${input.card_id}`,
      });
    }

    const artifactsDir = yield* resolveArtifactsDir();
    const digest = sha256Hex(bytes);
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(artifactsDir, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(artifactsDir, digest), bytes);
      },
      catch: (cause) =>
        new PolicyViolation({
          reason: "validation_error",
          cardId: card.id,
          detail: cause instanceof Error ? cause.message : "Failed to write artifact blob",
        }),
    });

    const kind: BatesArtifactKind =
      input.kind ?? (mimeType.toLowerCase().startsWith("image/") ? "image" : "file");

    const artifact = yield* bates.createArtifact(
      {
        card_id: card.id,
        agent_id: input.agent_id,
        kind,
        mime_type: mimeType,
        sha256: digest,
        byte_size: bytes.byteLength,
        storage_path: digest,
        label: input.label ?? null,
      },
      actor,
    );

    let linkedNote: BatesTaskNote | undefined;
    let latestSeq = yield* getLatestEventSeqImpl();

    if (input.note_id !== undefined) {
      const notes = yield* listTaskNotesImpl(card.id);
      const existing = notes.find((n) => n.id === input.note_id);
      if (!existing) {
        return yield* new NotFound({
          entityType: "task_note",
          entityId: input.note_id,
          detail: `Task note '${input.note_id}' not found on card '${card.id}'`,
        });
      }
      const nextIds = Array.from(new Set([...existing.attachment_ids, artifact.id]));
      const ts = yield* getNowIso();
      const updated = yield* runSql(
        "updateNoteAttachment",
        sql<TaskNoteRow>`
          UPDATE task_notes SET attachment_ids_json = ${encodeJson(nextIds)}, edited_at = ${ts}
          WHERE id = ${existing.id}
          RETURNING *
        `,
      );
      linkedNote = mapTaskNoteRow(updated[0]!);
    } else if (input.note_body !== undefined) {
      const noteRes = yield* addNote(
        {
          card_id: card.id,
          kind: input.note_kind ?? "note",
          body: input.note_body,
          attachment_ids: [artifact.id],
        },
        actor,
      );
      linkedNote = noteRes.note;
      latestSeq = noteRes.event_seq;
    }

    return {
      artifact,
      ...(linkedNote !== undefined ? { note: linkedNote } : {}),
      event_seq: latestSeq,
    };
  });

  const finishTask = Effect.fn("BatesMcpStore.finishTask")(function* (
    input: FinishTaskInput,
    actor: BatesActorContext,
  ) {
    const [allCards, allDeps] = yield* Effect.all([bates.listCards(), bates.listDependencies()], {
      concurrency: 2,
    });
    const card = allCards.find((c) => c.id === input.card_id);
    if (!card) {
      return yield* new NotFound({
        entityType: "card",
        entityId: input.card_id,
        detail: `Card not found: ${input.card_id}`,
      });
    }

    const yolo = solveYoloSubgraph(allCards, allDeps);
    const nodeInfo = yolo.nodes.get(card.id);
    const yoloRole: BatesYoloRole = nodeInfo?.role ?? "none";
    const yoloTargetIds = nodeInfo?.chain_target_ids ?? [];

    let resultColumn: BatesColumn;
    let version: number;
    let leaseStatus: "active" | "completed";
    let receipt: BatesReceipt | null = null;
    let yoloOutcome: YoloOutcome = "none";
    let escalationReason: string | null = null;
    let eventSeq: number;

    if (yoloRole === "intermediate" && !card.requires_approval && input.receipt !== undefined) {
      const completed = yield* bates.completeCard(
        {
          card_id: card.id,
          agent_id: input.agent_id,
          session_id: input.session_id,
          lease_token: input.lease_token,
          receipt: input.receipt,
          summary: input.summary,
          pr_url: input.pr_url,
          expected_version: input.expected_version,
          ack_card_version: input.ack_card_version,
          last_seen_seq: input.last_seen_seq,
          idempotency_key: input.idempotency_key,
        },
        actor,
      );
      resultColumn = completed.column;
      version = completed.version;
      leaseStatus = "completed";
      receipt = completed.receipt;
      yoloOutcome = "auto_done";
      eventSeq = completed.event_seq;
    } else {
      if (yoloRole === "intermediate") {
        yoloOutcome = "escalated_to_review";
        escalationReason = card.requires_approval
          ? "requires_approval=true escalates YOLO intermediate card to human review"
          : "No receipt supplied for YOLO intermediate auto-completion";
      } else if (yoloRole === "target") {
        yoloOutcome = "target_review";
      }
      const reviewRes = yield* bates.requestReview(
        {
          card_id: card.id,
          agent_id: input.agent_id,
          session_id: input.session_id,
          lease_token: input.lease_token,
          summary: input.summary,
          pr_url: input.pr_url,
          receipt: input.receipt,
          artifact_ids: input.artifact_ids,
          expected_version: input.expected_version,
          ack_card_version: input.ack_card_version,
          last_seen_seq: input.last_seen_seq,
          idempotency_key: input.idempotency_key,
        },
        actor,
      );
      resultColumn = reviewRes.column;
      version = reviewRes.version;
      leaseStatus = "active";
      eventSeq = reviewRes.event_seq;
    }

    const updatedCard = (yield* bates.getCard(card.id)) ?? card;
    const cardStateMap = new Map(
      allCards.map((c) => [c.id, { id: c.id, column: c.id === card.id ? resultColumn : c.column }]),
    );
    const reachedStopBeforeIds = yolo.stop_before_ids.filter(
      (stopId) => getUnresolvedDependencies(stopId, cardStateMap, allDeps).length === 0,
    );

    return {
      card: updatedCard,
      card_id: updatedCard.id,
      column: resultColumn,
      result_column: resultColumn,
      version,
      lease_token: input.lease_token,
      lease_status: leaseStatus,
      receipt,
      receipt_id: receipt?.id ?? null,
      yolo_outcome: yoloOutcome,
      yolo_escalated: yoloOutcome === "escalated_to_review",
      escalation_reason: escalationReason,
      yolo_role: yoloRole,
      yolo_target_ids: yoloTargetIds,
      reached_stop_before_ids: reachedStopBeforeIds,
      event_seq: eventSeq,
    };
  });

  const getCardDetails = Effect.fn("BatesMcpStore.getCardDetails")(function* (cardId: string) {
    const card = yield* bates.getCard(cardId);
    if (!card) {
      return yield* new NotFound({
        entityType: "card",
        entityId: cardId,
        detail: `Card '${cardId}' not found`,
      });
    }
    const [allCards, deps, activeLease, receipts, artifacts, taskNotes] = yield* Effect.all(
      [
        bates.listCards(),
        bates.listDependencies(),
        bates.getActiveLease(card.id),
        runSql(
          "listReceiptsForCard",
          Effect.map(
            sql<ReceiptRow>`SELECT * FROM receipts WHERE card_id = ${card.id} ORDER BY created_at DESC, id DESC`,
            (rows) => rows.map(mapReceiptRow),
          ),
        ),
        runSql(
          "listArtifactsForCard",
          sql<BatesArtifact>`SELECT * FROM artifacts WHERE card_id = ${card.id} ORDER BY created_at ASC, id ASC`,
        ),
        listTaskNotesImpl(card.id),
      ],
      { concurrency: "unbounded" },
    );
    const blockedBy = getUnresolvedDependencies(
      card.id,
      new Map(allCards.map((c) => [c.id, c])),
      deps,
    );
    return {
      card,
      blocked_by: blockedBy,
      active_lease: activeLease,
      receipts,
      artifacts,
      task_notes: taskNotes,
    };
  });

  return {
    bates,
    getBoardSnapshot,
    nextTask,
    claimTask,
    heartbeat: bates.heartbeat,
    postProgress: bates.postProgress,
    comment: (input, actor) =>
      bates.commentOnCard(
        {
          card_id: input.card_id,
          body: input.body,
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
        },
        actor,
      ),
    requestReview: bates.requestReview,
    completeTask: bates.completeCard,
    releaseTask: bates.releaseLease,
    createTask,
    proposeDecision: (input: PolicyProposeDecisionInput, actor: BatesActorContext) =>
      decisionLifecycle.proposeWithConflictCheck(input, actor),
    getPolicy,
    listGroups: listGroupsImpl,
    createGroup: Effect.fn("BatesMcpStore.createGroup")(function* (
      input: CreateGroupInput,
      actor: BatesActorContext,
    ) {
      const res = yield* bates.createGroup(input, actor);
      return { group: res.group, event_seq: res.event.seq };
    }),
    proposeTask,
    batchPropose,
    editProposal,
    withdrawProposal,
    addDependency: Effect.fn("BatesMcpStore.addDependency")(function* (
      input: {
        readonly card_id: string;
        readonly depends_on_id: string;
        readonly idempotency_key?: string | undefined;
      },
      actor: BatesActorContext,
    ) {
      const res = yield* bates.addDependency(
        {
          card_id: input.card_id,
          depends_on_id: input.depends_on_id,
          ...(input.idempotency_key !== undefined
            ? { idempotency_key: input.idempotency_key }
            : {}),
        },
        actor,
      );
      return { dependency: res.dependency, event_seq: res.event.seq };
    }),
    removeDependency,
    askHuman,
    attachArtifact,
    finishTask,
    addNote,
    getCardDetails,
    listLeases: Effect.fn("BatesMcpStore.listLeases")(function* (filter?: {
      readonly status?: BatesLease["status"] | undefined;
    }) {
      return yield* runSql(
        "listLeases",
        Effect.map(
          filter?.status !== undefined
            ? sql<LeaseRow>`SELECT * FROM leases WHERE status = ${filter.status} ORDER BY created_at ASC`
            : sql<LeaseRow>`SELECT * FROM leases ORDER BY created_at ASC`,
          (rows) => rows.map(mapLeaseRow),
        ),
      );
    }),
    listDecisions: listDecisionsImpl,
    listEventsSince: Effect.fn("BatesMcpStore.listEventsSince")(function* (seq: number) {
      return yield* runSql(
        "listEventsSince",
        sql<BatesEvent>`SELECT * FROM events WHERE seq > ${seq} ORDER BY seq ASC`,
      );
    }),
    getLatestEventSeq: getLatestEventSeqImpl,
    resolveCardRef: resolveCardRefImpl,
    resolveGroupRef: resolveGroupRefImpl,
  } satisfies BatesMcpStoreShape;
});

/** Effect service providing full Bates MCP + CLI store operations over `BatesStore` and `SqlClient`. */
export class BatesMcpStore extends Context.Service<BatesMcpStore, BatesMcpStoreShape>()(
  "@t3tools/bates-mcp/storeAdapter/BatesMcpStore",
) {
  static readonly make = (
    options?: BatesMcpStoreOptions,
  ): Layer.Layer<BatesMcpStore, never, BatesStore | SqlClient.SqlClient> =>
    Layer.effect(BatesMcpStore, makeBatesMcpStore(options));

  static readonly layer: Layer.Layer<BatesMcpStore, never, BatesStore | SqlClient.SqlClient> =
    BatesMcpStore.make();
}

export function makeSqliteMcpStoreLayer(
  filename: string,
  options?: BatesMcpStoreOptions,
): Layer.Layer<BatesMcpStore | BatesStore | SqlClient.SqlClient, SqlError.SqlError> {
  const sqlLayer = NodeSqliteClient.layer({ filename });
  const migrationLayer = Layer.effectDiscard(applyBatesMigrations()).pipe(Layer.provide(sqlLayer));
  const batesLayer = BatesStore.make(options?.now ? { now: options.now } : undefined).pipe(
    Layer.provide(sqlLayer),
  );
  const mcpLayer = BatesMcpStore.make(options).pipe(
    Layer.provide(Layer.mergeAll(sqlLayer, batesLayer)),
  );
  return Layer.mergeAll(sqlLayer, migrationLayer, batesLayer, mcpLayer);
}

export interface ManagedMcpStoreHandle {
  readonly store: BatesMcpStoreShape;
  readonly run: <A, E>(
    eff: Effect.Effect<A, E, BatesMcpStore | BatesStore | SqlClient.SqlClient>,
  ) => Promise<A>;
  readonly close: () => Promise<void>;
}

/** Open a managed SQLite-backed `BatesMcpStore` runtime for MCP/CLI sessions outside Effect. */
export async function openManagedMcpStore(
  dbPath: string,
  options?: BatesMcpStoreOptions,
): Promise<ManagedMcpStoreHandle> {
  const resolved = dbPath === ":memory:" ? ":memory:" : NodePath.resolve(dbPath);
  if (resolved !== ":memory:") {
    await NodeFSP.mkdir(NodePath.dirname(resolved), { recursive: true });
  }
  const layer = makeSqliteMcpStoreLayer(resolved, options);
  const runtime = ManagedRuntime.make(layer);
  try {
    const store = await runtime.runPromise(Effect.map(BatesMcpStore, (s) => s));
    return {
      store,
      run: (eff) => runtime.runPromise(eff),
      close: () => runtime.dispose(),
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
