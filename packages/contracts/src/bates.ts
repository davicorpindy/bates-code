import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";

const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const YEAR_0000 = Date.parse("0000-01-01T00:00:00Z");
const YEAR_10000 = Date.parse("+010000-01-01T00:00:00Z");

function isIsoTimestampWithOffset(value: string): boolean {
  const match = ISO_WITH_OFFSET.exec(value);
  const time = Date.parse(value);
  if (!match || !(time >= YEAR_0000 && time < YEAR_10000)) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

function isValidJsonString(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

const NonNegativeNumber = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

export const BatesIsoTimestamp = TrimmedNonEmptyString.check(
  Schema.makeFilter(
    (value) =>
      isIsoTimestampWithOffset(value) || "Expected an ISO-8601 timestamp with timezone offset.",
  ),
);
export type BatesIsoTimestamp = typeof BatesIsoTimestamp.Type;

export const BatesSha256 = Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{64}$/)).annotate({
  description: "64-character hexadecimal SHA-256 digest.",
});
export type BatesSha256 = typeof BatesSha256.Type;

export const BatesJsonString = Schema.String.check(
  Schema.makeFilter((value) => isValidJsonString(value) || "Expected a valid JSON string."),
);
export type BatesJsonString = typeof BatesJsonString.Type;

export const BatesGroupPrefix = TrimmedString.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (value) => Effect.succeed(value.toUpperCase()),
      encode: (value) => Effect.succeed(value.toUpperCase()),
    }),
  ),
).check(Schema.isPattern(/^[A-Z0-9]{1,6}$/));
export type BatesGroupPrefix = typeof BatesGroupPrefix.Type;

export const BatesAgentDisplayName = TrimmedString.check(
  Schema.makeFilter(
    (value) =>
      !/[\u0000-\u001f\u007f-\u009f]/.test(value) ||
      "display_name must not contain control characters",
  ),
  Schema.isMinLength(1),
  Schema.isMaxLength(28),
  Schema.makeFilter(
    (value) => !/[/\\]/.test(value) || "display_name must not contain '/' or '\\\\'",
  ),
  Schema.makeFilter((value) => !/^\d+$/.test(value) || "display_name must not be digits-only"),
);
export type BatesAgentDisplayName = typeof BatesAgentDisplayName.Type;

export const BatesColumn = Schema.Literals([
  "backlog",
  "ready",
  "in_progress",
  "review",
  "blocked",
  "done",
  "archived",
]);
export type BatesColumn = typeof BatesColumn.Type;

export const BatesKanvasState = Schema.Literals(["proposed", "todo", "doing", "review", "done"]);
export type BatesKanvasState = typeof BatesKanvasState.Type;

export const BatesWorkflowState = Schema.Literals([
  "proposed",
  "todo",
  "blocked",
  "doing",
  "review",
  "done",
  "archived",
]);
export type BatesWorkflowState = typeof BatesWorkflowState.Type;

export const BatesTaskNoteKind = Schema.Literals([
  "note",
  "question",
  "change_request",
  "plan",
  "summary",
  "system",
]);
export type BatesTaskNoteKind = typeof BatesTaskNoteKind.Type;

export const BatesYoloMode = Schema.Literals(["off", "yolo", "yolo_before"]);
export type BatesYoloMode = typeof BatesYoloMode.Type;

export const BatesYoloRole = Schema.Literals(["none", "intermediate", "target", "stop_before"]);
export type BatesYoloRole = typeof BatesYoloRole.Type;

export const BatesPriority = Schema.Literals(["P0", "P1", "P2"]);
export type BatesPriority = typeof BatesPriority.Type;

export const BatesSemverBump = Schema.Literals(["none", "patch", "minor", "major"]);
export type BatesSemverBump = typeof BatesSemverBump.Type;

export const BatesActorType = Schema.Literals(["user", "agent", "system"]);
export type BatesActorType = typeof BatesActorType.Type;

export const BatesLeaseStatus = Schema.Literals(["active", "released", "expired", "completed"]);
export type BatesLeaseStatus = typeof BatesLeaseStatus.Type;

export const BatesVerificationMode = Schema.Literals([
  "verified",
  "verified_remote",
  "client_attested",
  "agent_asserted",
]);
export type BatesVerificationMode = typeof BatesVerificationMode.Type;

export const BatesDecisionScope = Schema.Literals(["global", "repo", "department", "model"]);
export type BatesDecisionScope = typeof BatesDecisionScope.Type;

export const BatesDecisionStatus = Schema.Literals(["proposed", "conflict", "active", "retired"]);
export type BatesDecisionStatus = typeof BatesDecisionStatus.Type;

export const BatesReleaseBump = Schema.Literals(["patch", "minor", "major"]);
export type BatesReleaseBump = typeof BatesReleaseBump.Type;

export const BatesReleaseStatus = Schema.Literals(["planned", "proposed", "shipped"]);
export type BatesReleaseStatus = typeof BatesReleaseStatus.Type;

export const BatesAgentStatus = Schema.Literals(["idle", "working", "blocked", "offline"]);
export type BatesAgentStatus = typeof BatesAgentStatus.Type;

export const BatesAgentRole = Schema.Literals(["pm", "subagent"]);
export type BatesAgentRole = typeof BatesAgentRole.Type;

export const BatesWorkState = Schema.Literals(["working", "waiting_for_input"]);
export type BatesWorkState = typeof BatesWorkState.Type;

export const BatesWorkSegmentKind = Schema.Literals([
  "working",
  "waiting_input",
  "blocked",
  "review",
]);
export type BatesWorkSegmentKind = typeof BatesWorkSegmentKind.Type;

export const BatesEntityType = Schema.Literals([
  "card",
  "dependency",
  "lease",
  "receipt",
  "artifact",
  "decision",
  "release",
  "department",
  "agent",
  "board",
  "policy",
  "group",
  "task_note",
  "category",
  "orchestrator_run",
  "run_attempt",
  "verification_record",
  "integration_queue",
]);
export type BatesEntityType = typeof BatesEntityType.Type;

export const BatesCommentKind = Schema.Literals(["note", "question", "blocker", "review_note"]);
export type BatesCommentKind = typeof BatesCommentKind.Type;

export const BatesReviewVerdict = Schema.Literals(["approved", "denied"]);
export type BatesReviewVerdict = typeof BatesReviewVerdict.Type;

export const BatesArtifactKind = Schema.Literals([
  "screenshot",
  "log",
  "diff",
  "report",
  "image",
  "file",
]);
export type BatesArtifactKind = typeof BatesArtifactKind.Type;

export const BatesEventType = Schema.Literals([
  "card.created",
  "card.updated",
  "card.moved",
  "card.deleted",
  "card.claimed",
  "card.heartbeat",
  "card.progress",
  "card.commented",
  "card.review_requested",
  "card.review_approved",
  "card.review_denied",
  "card.completed",
  "card.released",
  "card.lease_expired",
  "card.dead_lettered",
  "dependency.added",
  "dependency.removed",
  "artifact.created",
  "receipt.verified",
  "decision.proposed",
  "decision.approved",
  "decision.conflict",
  "decision.retired",
  "release.created",
  "release.proposed",
  "release.shipped",
  "department.upserted",
  "agent.upserted",
  "agent.offline",
  "board.updated",
  "board.exported",
  "board.imported",
  "policy.compiled",
  "policy.drift_detected",
  "group.created",
  "group.updated",
  "card.asked",
  "task_note.created",
  "task_note.updated",
  "task_note.deleted",
  "card.proposal_approved",
  "card.proposal_withdrawn",
  "orchestrator.run_started",
  "orchestrator.run_completed",
  "orchestrator.run_failed",
  "orchestrator.attempt_started",
  "orchestrator.attempt_finished",
  "orchestrator.attempt_escalated",
  "orchestrator.verification_recorded",
  "orchestrator.integration_queued",
  "orchestrator.integration_merged",
  "orchestrator.integration_conflict",
]);
export type BatesEventType = typeof BatesEventType.Type;

export const BatesCategorySlug = Schema.Literals([
  "researcher",
  "architect",
  "coder",
  "ui-designer",
  "qa-verifier",
  "unslop-reviewer",
  "docs-release",
]);
export type BatesCategorySlug = typeof BatesCategorySlug.Type;

export const BatesCompressionStyle = Schema.Literals(["off", "caveman", "ponytail", "both"]);
export type BatesCompressionStyle = typeof BatesCompressionStyle.Type;

export const BatesIsolationMode = Schema.Literals(["read_only", "git_worktree", "artifact_only"]);
export type BatesIsolationMode = typeof BatesIsolationMode.Type;

export const BatesModelTier = Schema.Literals(["cheap", "pro"]);
export type BatesModelTier = typeof BatesModelTier.Type;

export const BatesOrchestratorRunStatus = Schema.Literals([
  "planned",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
export type BatesOrchestratorRunStatus = typeof BatesOrchestratorRunStatus.Type;

export const BatesRunAttemptStatus = Schema.Literals([
  "queued",
  "running",
  "verifying",
  "succeeded",
  "failed",
  "cancelled",
  "escalated",
]);
export type BatesRunAttemptStatus = typeof BatesRunAttemptStatus.Type;

export const BatesVerificationOracleKind = Schema.Literals([
  "git_commit",
  "artifact",
  "command_suite",
  "composite",
]);
export type BatesVerificationOracleKind = typeof BatesVerificationOracleKind.Type;

export const BatesVerificationStatus = Schema.Literals(["pending", "passed", "failed", "errored"]);
export type BatesVerificationStatus = typeof BatesVerificationStatus.Type;

export const BatesIntegrationQueueStatus = Schema.Literals([
  "queued",
  "rebasing",
  "verifying",
  "merged",
  "conflict",
  "failed",
  "skipped",
]);
export type BatesIntegrationQueueStatus = typeof BatesIntegrationQueueStatus.Type;

export const BatesActorContext = Schema.Struct({
  actor_type: BatesActorType,
  actor_id: TrimmedNonEmptyString,
  agent_model: Schema.optional(TrimmedNonEmptyString),
  session_id: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  display_name: Schema.optional(BatesAgentDisplayName),
});
export type BatesActorContext = typeof BatesActorContext.Type;

export const BatesCard = Schema.Struct({
  requires_approval: Schema.optional(Schema.Boolean),
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  column: BatesColumn,
  priority: BatesPriority,
  rank: TrimmedNonEmptyString,
  department: Schema.NullOr(TrimmedNonEmptyString),
  category_slug: Schema.optional(Schema.NullOr(BatesCategorySlug)),
  write_scope: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  repo: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktree_path: Schema.NullOr(TrimmedNonEmptyString),
  pr_url: Schema.NullOr(TrimmedNonEmptyString),
  target_release: Schema.NullOr(TrimmedNonEmptyString),
  semver_bump: BatesSemverBump,
  version: PositiveInt,
  reclaim_count: NonNegativeInt,
  max_reclaims: NonNegativeInt,
  tags: Schema.Array(TrimmedNonEmptyString),
  metadata_json: BatesJsonString,
  completion_summary: Schema.optional(Schema.String),
  started_at: Schema.optional(Schema.NullOr(BatesIsoTimestamp)),
  completed_at: Schema.optional(Schema.NullOr(BatesIsoTimestamp)),
  elapsed_ms: Schema.optional(Schema.NullOr(NonNegativeInt)),
  active_work_ms: Schema.optional(NonNegativeInt),
  waiting_ms: Schema.optional(NonNegativeInt),
  group_id: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  display_seq: Schema.optional(Schema.NullOr(PositiveInt)),
  display_id: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  waiting_for_human: Schema.optional(Schema.Boolean),
  question_text: Schema.optional(Schema.NullOr(Schema.String)),
  asked_at: Schema.optional(Schema.NullOr(BatesIsoTimestamp)),
  asked_by: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  started_by: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  manual_order: Schema.optional(Schema.Int),
  yolo_mode: Schema.optional(BatesYoloMode),
  yolo_role: Schema.optional(BatesYoloRole),
  yolo_chain_target_ids: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  derived_blocked: Schema.optional(Schema.Boolean),
  created_at: BatesIsoTimestamp,
  updated_at: BatesIsoTimestamp,
});
export type BatesCard = typeof BatesCard.Type;

export const BatesGroup = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  prefix: BatesGroupPrefix,
  color: Schema.NullOr(TrimmedNonEmptyString),
  position: NonNegativeInt,
  next_seq: PositiveInt,
  created_at: BatesIsoTimestamp,
  updated_at: BatesIsoTimestamp,
});
export type BatesGroup = typeof BatesGroup.Type;

export const BatesTaskNote = Schema.Struct({
  id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  author_type: BatesActorType,
  author_id: TrimmedNonEmptyString,
  kind: BatesTaskNoteKind,
  body: TrimmedNonEmptyString,
  attachment_ids: Schema.Array(TrimmedNonEmptyString),
  created_at: BatesIsoTimestamp,
  edited_at: Schema.NullOr(BatesIsoTimestamp),
});
export type BatesTaskNote = typeof BatesTaskNote.Type;

export const BatesDependency = Schema.Struct({
  card_id: TrimmedNonEmptyString,
  depends_on_id: TrimmedNonEmptyString,
  created_at: BatesIsoTimestamp,
}).check(
  Schema.makeFilter(
    (dep) => dep.card_id !== dep.depends_on_id || "A card cannot depend on itself.",
  ),
);
export type BatesDependency = typeof BatesDependency.Type;

export const BatesLease = Schema.Struct({
  id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: PositiveInt,
  lease_expires_at: BatesIsoTimestamp,
  last_heartbeat_at: BatesIsoTimestamp,
  latest_artifact_id: Schema.NullOr(TrimmedNonEmptyString),
  status: BatesLeaseStatus,
  claimed_card_version: Schema.optional(Schema.NullOr(PositiveInt)),
  acked_card_version: Schema.optional(Schema.NullOr(PositiveInt)),
  claim_seq: Schema.optional(Schema.NullOr(NonNegativeInt)),
  acked_comment_seq: Schema.optional(NonNegativeInt),
  created_at: BatesIsoTimestamp,
});
export type BatesLease = typeof BatesLease.Type;

export const BatesWorkSegment = Schema.Struct({
  id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: NonNegativeInt,
  kind: BatesWorkSegmentKind,
  started_at: BatesIsoTimestamp,
  ended_at: Schema.NullOr(BatesIsoTimestamp),
  note: Schema.String,
});
export type BatesWorkSegment = typeof BatesWorkSegment.Type;

export const BatesDecision = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  rationale: Schema.String,
  scope: BatesDecisionScope,
  scope_target: Schema.NullOr(TrimmedNonEmptyString),
  rule_kind: TrimmedNonEmptyString,
  rule_key: TrimmedNonEmptyString,
  rule_value: Schema.String,
  status: BatesDecisionStatus,
  conflicts_with_id: Schema.NullOr(TrimmedNonEmptyString),
  review_after: Schema.NullOr(BatesIsoTimestamp),
  source_hash: Schema.NullOr(BatesSha256),
  proposed_by_actor_type: BatesActorType,
  proposed_by_actor_id: TrimmedNonEmptyString,
  approved_by: Schema.NullOr(TrimmedNonEmptyString),
  approved_at: Schema.NullOr(BatesIsoTimestamp),
  version: PositiveInt,
  created_at: BatesIsoTimestamp,
  updated_at: BatesIsoTimestamp,
});
export type BatesDecision = typeof BatesDecision.Type;

export const BatesArtifact = Schema.Struct({
  id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  mime_type: TrimmedNonEmptyString,
  sha256: BatesSha256,
  byte_size: NonNegativeInt,
  storage_path: TrimmedNonEmptyString,
  label: Schema.NullOr(TrimmedNonEmptyString),
  created_at: BatesIsoTimestamp,
});
export type BatesArtifact = typeof BatesArtifact.Type;

export const BatesReceiptAttestation = Schema.Struct({
  mode: Schema.Literal("client_attested"),
  branch: TrimmedNonEmptyString,
  commit_shas: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
  diffstat: Schema.String,
  verified_at: BatesIsoTimestamp,
  nonce: TrimmedNonEmptyString,
  signature: TrimmedNonEmptyString,
  signer_id: Schema.optional(TrimmedNonEmptyString),
  repo_fingerprint: Schema.optional(TrimmedNonEmptyString),
  worktree_hint: Schema.optional(TrimmedNonEmptyString),
});
export type BatesReceiptAttestation = typeof BatesReceiptAttestation.Type;

export const BatesReceiptTrustPolicy = Schema.Struct({
  allowed_modes: Schema.Array(BatesVerificationMode).check(Schema.isMinLength(1)),
  require_verified_for_release: Schema.optional(Schema.Boolean),
});
export type BatesReceiptTrustPolicy = typeof BatesReceiptTrustPolicy.Type;

export const BatesReceiptSubmission = Schema.Struct({
  branch: TrimmedNonEmptyString,
  commit_shas: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
  diffstat: Schema.optional(Schema.String),
  test_command: TrimmedNonEmptyString,
  test_exit_code: Schema.Int,
  test_output_tail: Schema.optional(Schema.String),
  artifact_ids: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  repo_path: Schema.optional(TrimmedNonEmptyString),
  worktree_path: Schema.optional(TrimmedNonEmptyString),
  attestation: Schema.optional(BatesReceiptAttestation),
});
export type BatesReceiptSubmission = typeof BatesReceiptSubmission.Type;

/** Canonical Git-backed proof-of-work receipt covering all 4 Git verification tiers. */
export const BatesGitReceipt = Schema.Struct({
  receipt_kind: Schema.optional(Schema.Literal("git")),
  id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  lease_token: PositiveInt,
  branch: TrimmedNonEmptyString,
  commit_shas: Schema.Array(TrimmedNonEmptyString),
  diffstat: Schema.String,
  test_command: TrimmedNonEmptyString,
  test_exit_code: Schema.Int,
  test_output_tail: Schema.String,
  artifact_ids: Schema.Array(TrimmedNonEmptyString),
  verification_mode: BatesVerificationMode,
  verification_details: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  verified_at: Schema.NullOr(BatesIsoTimestamp),
  created_at: BatesIsoTimestamp,
});
export type BatesGitReceipt = typeof BatesGitReceipt.Type;

export const BatesArtifactDigest = Schema.Struct({
  artifact_id: TrimmedNonEmptyString,
  kind: BatesArtifactKind,
  mime_type: TrimmedNonEmptyString,
  sha256: BatesSha256,
  byte_size: NonNegativeInt,
  storage_path: TrimmedNonEmptyString,
  label: Schema.NullOr(TrimmedNonEmptyString),
});
export type BatesArtifactDigest = typeof BatesArtifactDigest.Type;

/** Proof-of-work receipt for non-code, research, review, and documentation deliverables. */
export const BatesArtifactReceipt = Schema.Struct({
  receipt_kind: Schema.Literal("artifact"),
  id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  lease_token: PositiveInt,
  artifact_ids: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
  artifacts: Schema.Array(BatesArtifactDigest).check(Schema.isMinLength(1)),
  oracle_command: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  oracle_exit_code: Schema.optional(Schema.NullOr(Schema.Int)),
  summary: Schema.String,
  verification_mode: Schema.Literals(["verified", "client_attested", "agent_asserted"]),
  verification_details: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  verified_at: Schema.NullOr(BatesIsoTimestamp),
  created_at: BatesIsoTimestamp,
});
export type BatesArtifactReceipt = typeof BatesArtifactReceipt.Type;

export const BatesReceipt = Schema.Union([BatesGitReceipt, BatesArtifactReceipt]);
export type BatesReceipt = typeof BatesReceipt.Type;

export const BatesRelease = Schema.Struct({
  id: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  bump: BatesReleaseBump,
  theme: Schema.String,
  status: BatesReleaseStatus,
  changelog_md: Schema.String,
  confirmed_by: Schema.NullOr(TrimmedNonEmptyString),
  confirmed_at: Schema.NullOr(BatesIsoTimestamp),
  tag_name: Schema.NullOr(TrimmedNonEmptyString),
  created_at: BatesIsoTimestamp,
  updated_at: BatesIsoTimestamp,
});
export type BatesRelease = typeof BatesRelease.Type;

export const BatesEvent = Schema.Struct({
  seq: PositiveInt,
  id: TrimmedNonEmptyString,
  event_type: TrimmedNonEmptyString,
  entity_type: BatesEntityType,
  entity_id: TrimmedNonEmptyString,
  actor_type: BatesActorType,
  actor_id: TrimmedNonEmptyString,
  agent_model: Schema.NullOr(TrimmedNonEmptyString),
  session_id: Schema.NullOr(TrimmedNonEmptyString),
  idempotency_key: Schema.NullOr(TrimmedNonEmptyString),
  before_json: Schema.NullOr(BatesJsonString),
  after_json: Schema.NullOr(BatesJsonString),
  payload_json: BatesJsonString,
  created_at: BatesIsoTimestamp,
});
export type BatesEvent = typeof BatesEvent.Type;

export const BatesAvatarConfig = Schema.Struct({
  skin: Schema.optional(TrimmedNonEmptyString),
  hair: Schema.optional(TrimmedNonEmptyString),
  hair_color: Schema.optional(TrimmedNonEmptyString),
  outfit: Schema.optional(TrimmedNonEmptyString),
  accessory: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  badge: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type BatesAvatarConfig = typeof BatesAvatarConfig.Type;

export const BatesAgentIdentity = Schema.Struct({
  id: TrimmedNonEmptyString,
  display_name: TrimmedNonEmptyString,
  department_id: Schema.NullOr(TrimmedNonEmptyString),
  seat_id: Schema.NullOr(TrimmedNonEmptyString),
  avatar_seed: TrimmedNonEmptyString,
  avatar_config_json: BatesJsonString,
  status: BatesAgentStatus,
  current_card_id: Schema.NullOr(TrimmedNonEmptyString),
  latest_artifact_id: Schema.NullOr(TrimmedNonEmptyString),
  last_seen_at: BatesIsoTimestamp,
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
});
export type BatesAgentIdentity = typeof BatesAgentIdentity.Type;

export const BatesModelPolicy = Schema.Struct({
  allowed_models: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  default_model: Schema.optional(TrimmedNonEmptyString),
  preferred_tier: Schema.optional(Schema.Literals(["cheap", "neon", "pro"])),
  require_tests_before_done: Schema.optional(Schema.Boolean),
});
export type BatesModelPolicy = typeof BatesModelPolicy.Type;

export const BatesRoomZone = Schema.Struct({
  x: NonNegativeInt,
  y: NonNegativeInt,
  width: PositiveInt,
  height: PositiveInt,
  floor_style: Schema.optional(TrimmedNonEmptyString),
  sign_label: Schema.optional(TrimmedNonEmptyString),
});
export type BatesRoomZone = typeof BatesRoomZone.Type;

export const BatesDepartment = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  hue: TrimmedNonEmptyString,
  wip_limit: NonNegativeInt,
  model_policy_json: BatesJsonString,
  budget_cap_usd: Schema.NullOr(NonNegativeNumber),
  room_zone_json: BatesJsonString,
  category_config_json: Schema.optional(BatesJsonString),
  created_at: BatesIsoTimestamp,
});
export type BatesDepartment = typeof BatesDepartment.Type;

export const BatesBoardMeta = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  config_json: BatesJsonString,
  created_at: BatesIsoTimestamp,
  updated_at: BatesIsoTimestamp,
});
export type BatesBoardMeta = typeof BatesBoardMeta.Type;

export const BatesExportHashRecord = Schema.Struct({
  rel_path: TrimmedNonEmptyString,
  sha256: BatesSha256,
  entity_type: Schema.NullOr(BatesEntityType),
  entity_id: Schema.NullOr(TrimmedNonEmptyString),
  updated_at: BatesIsoTimestamp,
});
export type BatesExportHashRecord = typeof BatesExportHashRecord.Type;

export const BatesIdempotencyRecord = Schema.Struct({
  idempotency_key: TrimmedNonEmptyString,
  tool_name: TrimmedNonEmptyString,
  actor_id: TrimmedNonEmptyString,
  request_hash: Schema.NullOr(BatesSha256),
  response_json: BatesJsonString,
  created_at: BatesIsoTimestamp,
});
export type BatesIdempotencyRecord = typeof BatesIdempotencyRecord.Type;

export const BatesColumnCounts = Schema.Struct({
  backlog: NonNegativeInt,
  ready: NonNegativeInt,
  in_progress: NonNegativeInt,
  review: NonNegativeInt,
  blocked: NonNegativeInt,
  done: NonNegativeInt,
  archived: NonNegativeInt,
});
export type BatesColumnCounts = typeof BatesColumnCounts.Type;

export const BatesCardComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  author_type: BatesActorType,
  author_id: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString,
  kind: BatesCommentKind,
  event_seq: PositiveInt,
  created_at: BatesIsoTimestamp,
});
export type BatesCardComment = typeof BatesCardComment.Type;

export const BatesReviewDecision = Schema.Struct({
  verdict: BatesReviewVerdict,
  reviewer_id: TrimmedNonEmptyString,
  note: Schema.NullOr(Schema.String),
  decided_at: BatesIsoTimestamp,
  event_seq: PositiveInt,
});
export type BatesReviewDecision = typeof BatesReviewDecision.Type;

export const BatesAgentInbox = Schema.Struct({
  card_version: PositiveInt,
  card_edited_since_claim: Schema.Boolean,
  updated_title: Schema.optional(TrimmedNonEmptyString),
  updated_description: Schema.optional(Schema.String),
  unread_human_comments: Schema.Array(BatesCardComment),
  review_decision: Schema.optional(BatesReviewDecision),
  latest_feedback_seq: NonNegativeInt,
});
export type BatesAgentInbox = typeof BatesAgentInbox.Type;

export const BatesPendingFeedbackCard = Schema.Struct({
  card_id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  column: BatesColumn,
  version: PositiveInt,
  unread_comment_count: NonNegativeInt,
  last_human_comment: Schema.NullOr(Schema.String),
  needs_agent_sync: Schema.Boolean,
  review_verdict: Schema.optional(BatesReviewVerdict),
});
export type BatesPendingFeedbackCard = typeof BatesPendingFeedbackCard.Type;

export const BatesPendingDecisionSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  version: Schema.optional(PositiveInt),
  title: TrimmedNonEmptyString,
  scope: BatesDecisionScope,
  scope_target: Schema.NullOr(TrimmedNonEmptyString),
  status: BatesDecisionStatus,
  rule_kind: TrimmedNonEmptyString,
  rule_key: TrimmedNonEmptyString,
});
export type BatesPendingDecisionSummary = typeof BatesPendingDecisionSummary.Type;

export const BatesCardWorkMetrics = Schema.Struct({
  card_id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  column: BatesColumn,
  department: Schema.NullOr(TrimmedNonEmptyString),
  repo: Schema.NullOr(TrimmedNonEmptyString),
  started_at: Schema.NullOr(BatesIsoTimestamp),
  completed_at: Schema.NullOr(BatesIsoTimestamp),
  elapsed_ms: Schema.NullOr(NonNegativeInt),
  active_work_ms: NonNegativeInt,
  waiting_ms: NonNegativeInt,
  blocked_ms: NonNegativeInt,
  review_ms: NonNegativeInt,
  waiting_input_ms: NonNegativeInt,
  segments: Schema.Array(BatesWorkSegment),
});
export type BatesCardWorkMetrics = typeof BatesCardWorkMetrics.Type;

export const BatesWorkMetricsOutput = Schema.Struct({
  cards: Schema.Array(BatesCardWorkMetrics),
  totals: Schema.Struct({
    card_count: NonNegativeInt,
    completed_count: NonNegativeInt,
    elapsed_ms: NonNegativeInt,
    active_work_ms: NonNegativeInt,
    waiting_ms: NonNegativeInt,
    avg_elapsed_ms: Schema.NullOr(NonNegativeInt),
    avg_active_work_ms: Schema.NullOr(NonNegativeInt),
  }),
});
export type BatesWorkMetricsOutput = typeof BatesWorkMetricsOutput.Type;

export const BatesVerificationOracle = Schema.Struct({
  kind: Schema.Literals(["git_receipt", "artifact_receipt", "command", "review_only"]),
  commands: Schema.Array(TrimmedNonEmptyString),
  require_fresh_verifier: Schema.Boolean,
  required_artifacts: Schema.optional(Schema.Array(BatesArtifactKind)),
});
export type BatesVerificationOracle = typeof BatesVerificationOracle.Type;

/** Unifies BatesDepartment with typed category orchestration capabilities. */
export const BatesCategoryProfile = Schema.Struct({
  slug: BatesCategorySlug,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  hue: TrimmedNonEmptyString,
  pstack_skills: Schema.Array(TrimmedNonEmptyString),
  compression_style: BatesCompressionStyle,
  isolation_mode: BatesIsolationMode,
  verification_oracle: BatesVerificationOracle,
  default_model_tier: BatesModelTier,
  model_policy: Schema.optional(BatesModelPolicy),
  wip_limit: NonNegativeInt,
  budget_cap_usd: Schema.NullOr(NonNegativeNumber),
  room_zone: BatesRoomZone,
  system_prompt_prefix: Schema.optional(Schema.String),
});
export type BatesCategoryProfile = typeof BatesCategoryProfile.Type;

export const BatesOrchestratorRun = Schema.Struct({
  id: TrimmedNonEmptyString,
  thread_id: Schema.NullOr(TrimmedNonEmptyString),
  plan_title: TrimmedNonEmptyString,
  goal: Schema.String,
  status: BatesOrchestratorRunStatus,
  integration_branch: Schema.NullOr(TrimmedNonEmptyString),
  base_branch: Schema.NullOr(TrimmedNonEmptyString),
  max_concurrency: PositiveInt,
  budget_cap_usd: Schema.NullOr(NonNegativeNumber),
  spent_usd: NonNegativeNumber,
  metadata_json: BatesJsonString,
  started_at: Schema.NullOr(BatesIsoTimestamp),
  ended_at: Schema.NullOr(BatesIsoTimestamp),
  created_at: BatesIsoTimestamp,
  updated_at: BatesIsoTimestamp,
});
export type BatesOrchestratorRun = typeof BatesOrchestratorRun.Type;

export const BatesRunAttempt = Schema.Struct({
  id: TrimmedNonEmptyString,
  run_id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  attempt_number: PositiveInt,
  category_slug: BatesCategorySlug,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: Schema.NullOr(PositiveInt),
  provider_kind: Schema.NullOr(TrimmedNonEmptyString),
  model_tier: BatesModelTier,
  model_id: Schema.NullOr(TrimmedNonEmptyString),
  isolation_mode: BatesIsolationMode,
  worktree_path: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  status: BatesRunAttemptStatus,
  error_message: Schema.NullOr(Schema.String),
  failure_trace: Schema.NullOr(Schema.String),
  cost_usd: NonNegativeNumber,
  input_tokens: NonNegativeInt,
  output_tokens: NonNegativeInt,
  started_at: BatesIsoTimestamp,
  ended_at: Schema.NullOr(BatesIsoTimestamp),
  created_at: BatesIsoTimestamp,
});
export type BatesRunAttempt = typeof BatesRunAttempt.Type;

export const BatesVerificationRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  run_id: Schema.NullOr(TrimmedNonEmptyString),
  attempt_id: Schema.NullOr(TrimmedNonEmptyString),
  card_id: TrimmedNonEmptyString,
  receipt_id: Schema.NullOr(TrimmedNonEmptyString),
  verifier_agent_id: TrimmedNonEmptyString,
  verifier_session_id: TrimmedNonEmptyString,
  verifier_category: BatesCategorySlug,
  oracle_kind: BatesVerificationOracleKind,
  status: BatesVerificationStatus,
  command: Schema.NullOr(TrimmedNonEmptyString),
  exit_code: Schema.NullOr(Schema.Int),
  summary: Schema.String,
  failure_trace: Schema.NullOr(Schema.String),
  checked_artifacts: Schema.Array(TrimmedNonEmptyString),
  verified_at: Schema.NullOr(BatesIsoTimestamp),
  created_at: BatesIsoTimestamp,
});
export type BatesVerificationRecord = typeof BatesVerificationRecord.Type;

export const BatesIntegrationQueueEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  run_id: TrimmedNonEmptyString,
  card_id: TrimmedNonEmptyString,
  attempt_id: Schema.NullOr(TrimmedNonEmptyString),
  source_branch: TrimmedNonEmptyString,
  target_branch: TrimmedNonEmptyString,
  commit_sha: TrimmedNonEmptyString,
  queue_position: NonNegativeInt,
  status: BatesIntegrationQueueStatus,
  merged_sha: Schema.NullOr(TrimmedNonEmptyString),
  conflict_files: Schema.Array(TrimmedNonEmptyString),
  error_message: Schema.NullOr(Schema.String),
  enqueued_at: BatesIsoTimestamp,
  updated_at: BatesIsoTimestamp,
  merged_at: Schema.NullOr(BatesIsoTimestamp),
});
export type BatesIntegrationQueueEntry = typeof BatesIntegrationQueueEntry.Type;

export const BatesCardView = Schema.Struct({
  ...BatesCard.fields,
  kanvas_state: BatesWorkflowState,
  blocked_by: Schema.Array(TrimmedNonEmptyString),
  blocks: Schema.Array(TrimmedNonEmptyString),
  active_lease: Schema.NullOr(BatesLease),
  latest_receipt: Schema.optional(Schema.NullOr(BatesReceipt)),
  notes_count: NonNegativeInt,
  latest_attempt: Schema.optional(Schema.NullOr(BatesRunAttempt)),
  latest_verification: Schema.optional(Schema.NullOr(BatesVerificationRecord)),
  unread_human_comments: Schema.optional(NonNegativeInt),
  work_metrics: Schema.optional(Schema.NullOr(BatesCardWorkMetrics)),
});
export type BatesCardView = typeof BatesCardView.Type;

export const BatesBoardSnapshot = Schema.Struct({
  project_path: Schema.optional(TrimmedNonEmptyString),
  board_meta: Schema.NullOr(BatesBoardMeta),
  counts: BatesColumnCounts,
  groups: Schema.Array(BatesGroup),
  cards: Schema.Array(BatesCardView),
  dependencies: Schema.Array(BatesDependency),
  departments: Schema.Array(BatesDepartment),
  categories: Schema.Array(BatesCategoryProfile),
  agents: Schema.Array(BatesAgentIdentity),
  decisions: Schema.Array(BatesDecision),
  releases: Schema.Array(BatesRelease),
  active_runs: Schema.Array(BatesOrchestratorRun),
  integration_queue: Schema.Array(BatesIntegrationQueueEntry),
  pending_feedback_cards: Schema.optional(Schema.Array(BatesPendingFeedbackCard)),
  pending_decisions: Schema.optional(Schema.Array(BatesPendingDecisionSummary)),
  ready_count: NonNegativeInt,
  latest_event_seq: NonNegativeInt,
  snapshot_at: BatesIsoTimestamp,
});
export type BatesBoardSnapshot = typeof BatesBoardSnapshot.Type;

export const BatesRpcEvent = Schema.Union([
  Schema.TaggedStruct("board.snapshot", {
    snapshot: BatesBoardSnapshot,
  }),
  Schema.TaggedStruct("board.event", {
    event: BatesEvent,
  }),
  Schema.TaggedStruct("card.upserted", {
    card: BatesCardView,
  }),
  Schema.TaggedStruct("card.deleted", {
    card_id: TrimmedNonEmptyString,
    event_seq: NonNegativeInt,
  }),
  Schema.TaggedStruct("agent.updated", {
    agent: BatesAgentIdentity,
  }),
  Schema.TaggedStruct("decision.updated", {
    decision: BatesDecision,
  }),
  Schema.TaggedStruct("release.updated", {
    release: BatesRelease,
  }),
  Schema.TaggedStruct("orchestrator.run_updated", {
    run: BatesOrchestratorRun,
  }),
  Schema.TaggedStruct("orchestrator.attempt_updated", {
    attempt: BatesRunAttempt,
  }),
  Schema.TaggedStruct("orchestrator.verification_updated", {
    verification: BatesVerificationRecord,
  }),
  Schema.TaggedStruct("orchestrator.integration_updated", {
    entry: BatesIntegrationQueueEntry,
  }),
  Schema.TaggedStruct("orchestrator.worker_output", {
    run_id: TrimmedNonEmptyString,
    attempt_id: TrimmedNonEmptyString,
    card_id: TrimmedNonEmptyString,
    stream: Schema.Literals(["stdout", "stderr", "telemetry"]),
    chunk: Schema.String,
    emitted_at: BatesIsoTimestamp,
  }),
]);
export type BatesRpcEvent = typeof BatesRpcEvent.Type;
