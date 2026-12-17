import {
  compressInstructionMarkdown,
  resolveInstructionCompressionStyle,
  type InstructionCompressionStyle,
} from "@t3tools/bates-policy/compressor";
import {
  BatesAgentRole,
  BatesArtifactKind,
  BatesColumn,
  BatesDecisionScope,
  BatesEvent,
  BatesGroupPrefix,
  BatesPriority,
  BatesReceiptSubmission,
  BatesSemverBump,
  BatesTaskNoteKind,
  BatesWorkState,
  BatesYoloMode,
  type BatesActorContext,
  type BatesAgentRole as BatesAgentRoleType,
} from "@t3tools/contracts/bates";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { formatBatesErrorPayload } from "./errors.ts";
import { type BatesMcpProjectRouter, type McpProjectIdentity } from "./projects.ts";
import { PSTACK_SKILLS, runPstackSkillTool } from "./pstack.ts";
import type { BatesMcpStoreShape } from "./storeAdapter.ts";

export const BATES_MCP_TOOL_NAMES = [
  "board_snapshot",
  "next_task",
  "claim_task",
  "heartbeat",
  "post_progress",
  "comment",
  "request_review",
  "complete_task",
  "release_task",
  "create_task",
  "propose_decision",
  "get_policy",
  "list_projects",
  "register_project",
  "select_project",
  "propose_task",
  "batch_propose",
  "edit_proposal",
  "withdraw_proposal",
  "add_dependency",
  "remove_dependency",
  "ask_human",
  "attach_artifact",
  "finish_task",
  "create_group",
  "add_note",
  "pstack_skill",
] as const;

export type BatesMcpToolName = (typeof BATES_MCP_TOOL_NAMES)[number];

export interface McpToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly structuredContent?: Record<string, unknown> | undefined;
  readonly isError?: boolean | undefined;
}

export interface McpToolDefinition {
  readonly name: BatesMcpToolName;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly openWorldHint?: boolean | undefined;
  };
}

export interface BatesMcpToolsContext {
  readonly router: BatesMcpProjectRouter;
  readonly getDetectedHarness?: (() => string) | undefined;
  readonly onEvent?: ((event: BatesEvent) => void) | undefined;
  readonly compressionStyle?: InstructionCompressionStyle | undefined;
  readonly vendorPstackDir?: string | undefined;
}

const ActorFields = {
  agent_id: TrimmedNonEmptyString,
  session_id: Schema.optional(TrimmedNonEmptyString),
  agent_model: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  display_name: Schema.optional(TrimmedNonEmptyString),
};

const ProjectOpt = { project: Schema.optional(TrimmedNonEmptyString) };

const BoardSnapshotInputSchema = Schema.Struct({
  ...ProjectOpt,
  columns: Schema.optional(Schema.Array(BatesColumn)),
  department: Schema.optional(TrimmedNonEmptyString),
  repo: Schema.optional(TrimmedNonEmptyString),
  target_release: Schema.optional(TrimmedNonEmptyString),
  include_done: Schema.optional(Schema.Boolean),
  limit: Schema.optional(PositiveInt),
  max_tokens: Schema.optional(PositiveInt),
  notes_card_id: Schema.optional(TrimmedNonEmptyString),
});

const NextTaskInputSchema = Schema.Struct({
  ...ProjectOpt,
  agent_id: TrimmedNonEmptyString,
  department: Schema.optional(TrimmedNonEmptyString),
  repo: Schema.optional(TrimmedNonEmptyString),
  target_release: Schema.optional(TrimmedNonEmptyString),
  priority: Schema.optional(BatesPriority),
  limit: Schema.optional(PositiveInt),
});

const ClaimTaskInputSchema = Schema.Struct({
  ...ProjectOpt,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  agent_model: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  display_name: Schema.optional(TrimmedNonEmptyString),
  department: Schema.optional(TrimmedNonEmptyString),
  expected_version: Schema.optional(PositiveInt),
  lease_ttl_seconds: Schema.optional(PositiveInt),
  takeover: Schema.optional(Schema.Boolean),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const HeartbeatInputSchema = Schema.Struct({
  ...ProjectOpt,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: PositiveInt,
  agent_model: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  extend_seconds: Schema.optional(PositiveInt),
  latest_artifact_id: Schema.optional(TrimmedNonEmptyString),
  work_state: Schema.optional(BatesWorkState),
  progress_note: Schema.optional(Schema.String),
  ack_card_version: Schema.optional(PositiveInt),
  last_seen_seq: Schema.optional(NonNegativeInt),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const PostProgressInputSchema = Schema.Struct({
  ...ProjectOpt,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: PositiveInt,
  summary: Schema.String,
  percent_complete: Schema.optional(Schema.Number),
  work_state: Schema.optional(BatesWorkState),
  artifact_ids: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  ack_card_version: Schema.optional(PositiveInt),
  last_seen_seq: Schema.optional(NonNegativeInt),
  agent_model: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const CommentInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  card_id: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString,
  kind: Schema.optional(Schema.Literals(["note", "question", "blocker", "review_note"])),
});

const RequestReviewInputSchema = Schema.Struct({
  ...ProjectOpt,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: PositiveInt,
  summary: Schema.optional(Schema.String),
  pr_url: Schema.optional(TrimmedNonEmptyString),
  receipt: Schema.optional(BatesReceiptSubmission),
  artifact_ids: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  expected_version: Schema.optional(PositiveInt),
  ack_card_version: Schema.optional(PositiveInt),
  last_seen_seq: Schema.optional(NonNegativeInt),
  agent_model: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const CompleteTaskInputSchema = Schema.Struct({
  ...ProjectOpt,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: PositiveInt,
  receipt: BatesReceiptSubmission,
  summary: Schema.optional(Schema.String),
  pr_url: Schema.optional(TrimmedNonEmptyString),
  expected_version: Schema.optional(PositiveInt),
  ack_card_version: Schema.optional(PositiveInt),
  last_seen_seq: Schema.optional(NonNegativeInt),
  agent_model: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const ReleaseTaskInputSchema = Schema.Struct({
  ...ProjectOpt,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: Schema.optional(PositiveInt),
  force: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String),
  target_column: Schema.optional(BatesColumn),
  expected_version: Schema.optional(PositiveInt),
  agent_model: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const CreateTaskInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  id: Schema.optional(TrimmedNonEmptyString),
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  column: Schema.optional(BatesColumn),
  priority: Schema.optional(BatesPriority),
  department: Schema.optional(TrimmedNonEmptyString),
  repo: Schema.optional(TrimmedNonEmptyString),
  branch: Schema.optional(TrimmedNonEmptyString),
  worktree_path: Schema.optional(TrimmedNonEmptyString),
  target_release: Schema.optional(TrimmedNonEmptyString),
  semver_bump: Schema.optional(BatesSemverBump),
  depends_on: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  group: Schema.optional(TrimmedNonEmptyString),
  group_id: Schema.optional(TrimmedNonEmptyString),
  auto_group: Schema.optional(Schema.Boolean),
  requires_approval: Schema.optional(Schema.Boolean),
  tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  max_reclaims: Schema.optional(NonNegativeInt),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const ProposeDecisionInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  title: TrimmedNonEmptyString,
  rationale: Schema.String,
  scope: BatesDecisionScope,
  scope_target: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  rule_kind: TrimmedNonEmptyString,
  rule_key: TrimmedNonEmptyString,
  rule_value: Schema.String,
  review_after: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const GetPolicyInputSchema = Schema.Struct({
  ...ProjectOpt,
  agent_id: Schema.optional(TrimmedNonEmptyString),
  department: Schema.optional(TrimmedNonEmptyString),
  repo: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  card_id: Schema.optional(TrimmedNonEmptyString),
  max_tokens: Schema.optional(PositiveInt),
});

const ListProjectsInputSchema = Schema.Struct({});

const RegisterProjectInputSchema = Schema.Struct({
  repo_path: TrimmedNonEmptyString,
  name: Schema.optional(TrimmedNonEmptyString),
  db_path: Schema.optional(TrimmedNonEmptyString),
  artifacts_dir: Schema.optional(TrimmedNonEmptyString),
  activate: Schema.optional(Schema.Boolean),
  auto_init: Schema.optional(Schema.Boolean),
});

const SelectProjectInputSchema = Schema.Struct({
  project_id: Schema.optional(TrimmedNonEmptyString),
  repo_path: Schema.optional(TrimmedNonEmptyString),
});

const ProposeTaskFields = {
  id: Schema.optional(TrimmedNonEmptyString),
  auto_group: Schema.optional(Schema.Boolean),
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  priority: Schema.optional(BatesPriority),
  department: Schema.optional(TrimmedNonEmptyString),
  repo: Schema.optional(TrimmedNonEmptyString),
  branch: Schema.optional(TrimmedNonEmptyString),
  worktree_path: Schema.optional(TrimmedNonEmptyString),
  target_release: Schema.optional(TrimmedNonEmptyString),
  semver_bump: Schema.optional(BatesSemverBump),
  depends_on: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  group: Schema.optional(TrimmedNonEmptyString),
  group_id: Schema.optional(TrimmedNonEmptyString),
  group_prefix: Schema.optional(TrimmedNonEmptyString),
  manual_order: Schema.optional(Schema.Int),
  requires_approval: Schema.optional(Schema.Boolean),
  tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  max_reclaims: Schema.optional(NonNegativeInt),
  yolo_mode: Schema.optional(BatesYoloMode),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
};

const ProposeTaskInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  ...ProposeTaskFields,
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const BatchGroupSchema = Schema.Struct({
  id: Schema.optional(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  prefix: BatesGroupPrefix,
  color: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  position: Schema.optional(NonNegativeInt),
  next_seq: Schema.optional(PositiveInt),
});

const BatchTaskItemSchema = Schema.Struct(ProposeTaskFields);

const BatchProposeInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  groups: Schema.optional(Schema.Array(BatchGroupSchema)),
  tasks: Schema.Array(BatchTaskItemSchema).check(Schema.isMinLength(1)),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const EditProposalInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  card_id: TrimmedNonEmptyString,
  expected_version: Schema.optional(PositiveInt),
  title: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.String),
  priority: Schema.optional(BatesPriority),
  department: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  repo: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktree_path: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  target_release: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  semver_bump: Schema.optional(BatesSemverBump),
  group_id: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  group_prefix: Schema.optional(TrimmedNonEmptyString),
  requires_approval: Schema.optional(Schema.Boolean),
  tags: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  max_reclaims: Schema.optional(NonNegativeInt),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const WithdrawProposalInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  card_id: TrimmedNonEmptyString,
  expected_version: Schema.optional(PositiveInt),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const AddDependencyInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  card_id: TrimmedNonEmptyString,
  depends_on_id: TrimmedNonEmptyString,
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const RemoveDependencyInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  card_id: TrimmedNonEmptyString,
  depends_on_id: TrimmedNonEmptyString,
});

const AskHumanInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  card_id: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  asked_by: Schema.optional(TrimmedNonEmptyString),
  expected_version: Schema.optional(PositiveInt),
  lease_token: Schema.optional(PositiveInt),
  attachment_ids: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const AttachArtifactInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  card_id: TrimmedNonEmptyString,
  content_base64: TrimmedNonEmptyString,
  mime_type: TrimmedNonEmptyString,
  kind: Schema.optional(BatesArtifactKind),
  label: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  note_id: Schema.optional(TrimmedNonEmptyString),
  note_body: Schema.optional(TrimmedNonEmptyString),
  note_kind: Schema.optional(BatesTaskNoteKind),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const FinishTaskInputSchema = Schema.Struct({
  ...ProjectOpt,
  card_id: TrimmedNonEmptyString,
  agent_id: TrimmedNonEmptyString,
  session_id: TrimmedNonEmptyString,
  lease_token: PositiveInt,
  agent_model: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(BatesAgentRole),
  harness: Schema.optional(TrimmedNonEmptyString),
  expected_version: Schema.optional(PositiveInt),
  summary: TrimmedNonEmptyString,
  pr_url: Schema.optional(TrimmedNonEmptyString),
  receipt: Schema.optional(BatesReceiptSubmission),
  artifact_ids: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  last_seen_seq: Schema.optional(NonNegativeInt),
  ack_card_version: Schema.optional(PositiveInt),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const CreateGroupInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  id: Schema.optional(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  prefix: BatesGroupPrefix,
  color: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  position: Schema.optional(NonNegativeInt),
  next_seq: Schema.optional(PositiveInt),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const AddNoteInputSchema = Schema.Struct({
  ...ProjectOpt,
  ...ActorFields,
  id: Schema.optional(TrimmedNonEmptyString),
  card_id: TrimmedNonEmptyString,
  kind: Schema.optional(BatesTaskNoteKind),
  body: TrimmedNonEmptyString,
  attachment_ids: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  ack_note_id: Schema.optional(TrimmedNonEmptyString),
  ack_revision: Schema.optional(TrimmedNonEmptyString),
  idempotency_key: Schema.optional(TrimmedNonEmptyString),
});

const PstackSkillInputSchema = Schema.Struct({
  name: Schema.optional(Schema.Literals(PSTACK_SKILLS)),
});

const decodeBoardSnapshot = Schema.decodeUnknownSync(BoardSnapshotInputSchema);
const decodeNextTask = Schema.decodeUnknownSync(NextTaskInputSchema);
const decodeClaimTask = Schema.decodeUnknownSync(ClaimTaskInputSchema);
const decodeHeartbeat = Schema.decodeUnknownSync(HeartbeatInputSchema);
const decodePostProgress = Schema.decodeUnknownSync(PostProgressInputSchema);
const decodeComment = Schema.decodeUnknownSync(CommentInputSchema);
const decodeRequestReview = Schema.decodeUnknownSync(RequestReviewInputSchema);
const decodeCompleteTask = Schema.decodeUnknownSync(CompleteTaskInputSchema);
const decodeReleaseTask = Schema.decodeUnknownSync(ReleaseTaskInputSchema);
const decodeCreateTask = Schema.decodeUnknownSync(CreateTaskInputSchema);
const decodeProposeDecision = Schema.decodeUnknownSync(ProposeDecisionInputSchema);
const decodeGetPolicy = Schema.decodeUnknownSync(GetPolicyInputSchema);
const decodeListProjects = Schema.decodeUnknownSync(ListProjectsInputSchema);
const decodeRegisterProject = Schema.decodeUnknownSync(RegisterProjectInputSchema);
const decodeSelectProject = Schema.decodeUnknownSync(SelectProjectInputSchema);
const decodeProposeTask = Schema.decodeUnknownSync(ProposeTaskInputSchema);
const decodeBatchPropose = Schema.decodeUnknownSync(BatchProposeInputSchema);
const decodeEditProposal = Schema.decodeUnknownSync(EditProposalInputSchema);
const decodeWithdrawProposal = Schema.decodeUnknownSync(WithdrawProposalInputSchema);
const decodeAddDependency = Schema.decodeUnknownSync(AddDependencyInputSchema);
const decodeRemoveDependency = Schema.decodeUnknownSync(RemoveDependencyInputSchema);
const decodeAskHuman = Schema.decodeUnknownSync(AskHumanInputSchema);
const decodeAttachArtifact = Schema.decodeUnknownSync(AttachArtifactInputSchema);
const decodeFinishTask = Schema.decodeUnknownSync(FinishTaskInputSchema);
const decodeCreateGroup = Schema.decodeUnknownSync(CreateGroupInputSchema);
const decodeAddNote = Schema.decodeUnknownSync(AddNoteInputSchema);
const decodePstackSkill = Schema.decodeUnknownSync(PstackSkillInputSchema);

function objSchema(
  properties: Record<string, Record<string, unknown>>,
  required: ReadonlyArray<string> = [],
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

const projectProp = {
  project: { type: "string", minLength: 1, description: "Optional project id or repo_path." },
};

const actorProps = {
  agent_id: { type: "string", minLength: 1 },
  session_id: { type: "string", minLength: 1 },
  agent_model: { type: "string", minLength: 1 },
  role: { type: "string", enum: ["pm", "subagent"] },
  harness: { type: "string", minLength: 1 },
  display_name: { type: "string", minLength: 1 },
};

export function listBatesTools(
  compressionStyle?: InstructionCompressionStyle,
): ReadonlyArray<McpToolDefinition> {
  const style = resolveInstructionCompressionStyle(undefined, compressionStyle);
  const hint = (text: string) =>
    compressInstructionMarkdown(text, style, { appendDirectives: false }).markdown;

  return [
    {
      name: "board_snapshot",
      description: hint(
        "Return a token-budgeted summary of board counts, groups, cards, agents, pending_feedback_cards, pending_decisions, and latest event sequence.",
      ),
      inputSchema: objSchema({
        ...projectProp,
        columns: { type: "array", items: { type: "string" } },
        department: { type: "string" },
        repo: { type: "string" },
        target_release: { type: "string" },
        include_done: { type: "boolean" },
        limit: { type: "integer", minimum: 1 },
        max_tokens: { type: "integer", minimum: 1 },
        notes_card_id: { type: "string" },
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "next_task",
      description: hint(
        "Return unblocked ready cards in priority/rank order along with WIP status, pending_feedback_cards, and pending_decisions.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          agent_id: { type: "string", minLength: 1 },
          department: { type: "string" },
          repo: { type: "string" },
          target_release: { type: "string" },
          priority: { type: "string", enum: ["P0", "P1", "P2"] },
          limit: { type: "integer", minimum: 1 },
        },
        ["agent_id"],
      ),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "claim_task",
      description: hint(
        "Atomically claim a ready/backlog card with CAS version checking and receive a monotonic fencing lease token.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          session_id: { type: "string", minLength: 1 },
          department: { type: "string" },
          expected_version: { type: "integer", minimum: 1 },
          lease_ttl_seconds: { type: "integer", minimum: 30 },
          takeover: { type: "boolean" },
          idempotency_key: { type: "string" },
        },
        ["card_id", "agent_id", "session_id"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "heartbeat",
      description: hint(
        "Renew an active claim lease, update work_state, check inbox for operator edits/comments, and acknowledge edits.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          session_id: { type: "string", minLength: 1 },
          lease_token: { type: "integer", minimum: 1 },
          extend_seconds: { type: "integer", minimum: 30 },
          latest_artifact_id: { type: "string" },
          work_state: { type: "string", enum: ["working", "waiting_for_input"] },
          progress_note: { type: "string" },
          ack_card_version: { type: "integer", minimum: 1 },
          last_seen_seq: { type: "integer", minimum: 0 },
          idempotency_key: { type: "string" },
        },
        ["card_id", "agent_id", "session_id", "lease_token"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "post_progress",
      description: hint(
        "Append a lease-fenced progress update with optional work_state and receive inbox feedback.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          session_id: { type: "string", minLength: 1 },
          lease_token: { type: "integer", minimum: 1 },
          summary: { type: "string" },
          percent_complete: { type: "number", minimum: 0, maximum: 100 },
          work_state: { type: "string", enum: ["working", "waiting_for_input"] },
          artifact_ids: { type: "array", items: { type: "string" } },
          metadata: { type: "object" },
          ack_card_version: { type: "integer", minimum: 1 },
          last_seen_seq: { type: "integer", minimum: 0 },
          idempotency_key: { type: "string" },
        },
        ["card_id", "agent_id", "session_id", "lease_token", "summary"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "comment",
      description: hint("Append an agent comment to a card."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          body: { type: "string", minLength: 1 },
          kind: { type: "string", enum: ["note", "question", "blocker", "review_note"] },
        },
        ["card_id", "agent_id", "body"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "request_review",
      description: hint("Move a claimed card into review with summary and optional receipt."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          session_id: { type: "string", minLength: 1 },
          lease_token: { type: "integer", minimum: 1 },
          summary: { type: "string" },
          pr_url: { type: "string" },
          receipt: { type: "object" },
          artifact_ids: { type: "array", items: { type: "string" } },
          expected_version: { type: "integer", minimum: 1 },
          ack_card_version: { type: "integer", minimum: 1 },
          last_seen_seq: { type: "integer", minimum: 0 },
          idempotency_key: { type: "string" },
        },
        ["card_id", "agent_id", "session_id", "lease_token"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "complete_task",
      description: hint("Complete a claimed card with a proof-of-work receipt and summary."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          session_id: { type: "string", minLength: 1 },
          lease_token: { type: "integer", minimum: 1 },
          receipt: { type: "object" },
          summary: { type: "string" },
          pr_url: { type: "string" },
          expected_version: { type: "integer", minimum: 1 },
          ack_card_version: { type: "integer", minimum: 1 },
          last_seen_seq: { type: "integer", minimum: 0 },
          idempotency_key: { type: "string" },
        },
        ["card_id", "agent_id", "session_id", "lease_token", "receipt"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "release_task",
      description: hint("Release an active claim lease back to ready, backlog, or blocked."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          session_id: { type: "string", minLength: 1 },
          lease_token: { type: "integer", minimum: 1 },
          force: { type: "boolean" },
          reason: { type: "string" },
          target_column: { type: "string" },
          expected_version: { type: "integer", minimum: 1 },
          idempotency_key: { type: "string" },
        },
        ["card_id", "agent_id", "session_id"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "create_task",
      description: hint(
        "Create a new card with optional dependencies, group, department, and repo.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          id: { type: "string" },
          title: { type: "string", minLength: 1 },
          description: { type: "string" },
          column: { type: "string" },
          priority: { type: "string", enum: ["P0", "P1", "P2"] },
          department: { type: "string" },
          repo: { type: "string" },
          branch: { type: "string" },
          worktree_path: { type: "string" },
          target_release: { type: "string" },
          semver_bump: { type: "string", enum: ["none", "patch", "minor", "major"] },
          depends_on: { type: "array", items: { type: "string" } },
          group: { type: "string" },
          group_id: { type: "string" },
          auto_group: { type: "boolean" },
          requires_approval: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
          max_reclaims: { type: "integer", minimum: 0 },
          metadata: { type: "object" },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "title"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "propose_decision",
      description: hint(
        "Propose a scoped policy rule and detect contradictions against active rules.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          title: { type: "string", minLength: 1 },
          rationale: { type: "string" },
          scope: { type: "string", enum: ["global", "repo", "department", "model"] },
          scope_target: { type: ["string", "null"] },
          rule_kind: { type: "string", minLength: 1 },
          rule_key: { type: "string", minLength: 1 },
          rule_value: { type: "string" },
          review_after: { type: ["string", "null"] },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "title", "rationale", "scope", "rule_kind", "rule_key", "rule_value"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "get_policy",
      description: hint("Return token-budgeted active policy rules applicable to the caller."),
      inputSchema: objSchema({
        ...projectProp,
        agent_id: { type: "string" },
        department: { type: "string" },
        repo: { type: "string" },
        model: { type: "string" },
        card_id: { type: "string" },
        max_tokens: { type: "integer", minimum: 1 },
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "list_projects",
      description: hint("List registered Bates projects and active session binding."),
      inputSchema: objSchema({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "register_project",
      description: hint(
        "Register a project directory in projects.json and initialize .bates/bates.db.",
      ),
      inputSchema: objSchema(
        {
          repo_path: { type: "string", minLength: 1 },
          name: { type: "string" },
          db_path: { type: "string" },
          artifacts_dir: { type: "string" },
          activate: { type: "boolean" },
          auto_init: { type: "boolean" },
        },
        ["repo_path"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "select_project",
      description: hint("Switch the active project in projects.json and bind this session."),
      inputSchema: objSchema({
        project_id: { type: "string" },
        repo_path: { type: "string" },
      }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "propose_task",
      description: hint("Propose a new task in backlog/proposed state for human approval."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          id: { type: "string" },
          title: { type: "string", minLength: 1 },
          description: { type: "string" },
          priority: { type: "string", enum: ["P0", "P1", "P2"] },
          department: { type: "string" },
          repo: { type: "string" },
          branch: { type: "string" },
          worktree_path: { type: "string" },
          target_release: { type: "string" },
          semver_bump: { type: "string" },
          depends_on: { type: "array", items: { type: "string" } },
          group: { type: "string" },
          group_id: { type: "string" },
          group_prefix: { type: "string" },
          auto_group: { type: "boolean" },
          manual_order: { type: "integer" },
          requires_approval: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
          max_reclaims: { type: "integer", minimum: 0 },
          yolo_mode: { type: "string", enum: ["off", "yolo", "yolo_before"] },
          metadata: { type: "object" },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "title"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "batch_propose",
      description: hint("Atomically propose groups and tasks in a single transaction."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          groups: { type: "array", items: { type: "object" } },
          tasks: { type: "array", minItems: 1, items: { type: "object" } },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "tasks"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "edit_proposal",
      description: hint(
        "Edit a backlog proposal; rejects agent title/description edits once approved.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          expected_version: { type: "integer", minimum: 1 },
          title: { type: "string" },
          description: { type: "string" },
          priority: { type: "string", enum: ["P0", "P1", "P2"] },
          department: { type: ["string", "null"] },
          repo: { type: ["string", "null"] },
          branch: { type: ["string", "null"] },
          worktree_path: { type: ["string", "null"] },
          target_release: { type: ["string", "null"] },
          semver_bump: { type: "string" },
          group_id: { type: ["string", "null"] },
          group_prefix: { type: "string" },
          requires_approval: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
          max_reclaims: { type: "integer", minimum: 0 },
          metadata: { type: "object" },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "card_id"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "withdraw_proposal",
      description: hint("Withdraw an unapproved backlog proposal."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          expected_version: { type: "integer", minimum: 1 },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "card_id"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "add_dependency",
      description: hint("Link a DAG prerequisite dependency with cycle detection."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...(ActorFields && actorProps),
          card_id: { type: "string", minLength: 1 },
          depends_on_id: { type: "string", minLength: 1 },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "card_id", "depends_on_id"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "remove_dependency",
      description: hint("Remove an existing DAG prerequisite dependency."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          depends_on_id: { type: "string", minLength: 1 },
        },
        ["agent_id", "card_id", "depends_on_id"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "ask_human",
      description: hint("Raise a waiting_for_human interrupt and question note on a card."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          question: { type: "string", minLength: 1 },
          asked_by: { type: "string" },
          expected_version: { type: "integer", minimum: 1 },
          lease_token: { type: "integer", minimum: 1 },
          attachment_ids: { type: "array", items: { type: "string" } },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "card_id", "question"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "attach_artifact",
      description: hint(
        "Store base64 content in content-addressed artifact storage and attach to a card.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          content_base64: { type: "string", minLength: 1 },
          mime_type: { type: "string", minLength: 1 },
          kind: { type: "string", enum: ["screenshot", "log", "diff", "report", "image", "file"] },
          label: { type: ["string", "null"] },
          note_id: { type: "string" },
          note_body: { type: "string" },
          note_kind: { type: "string" },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "card_id", "content_base64", "mime_type"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "finish_task",
      description: hint(
        "Finish a claimed task honoring Verified YOLO auto-done vs review escalation.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          card_id: { type: "string", minLength: 1 },
          session_id: { type: "string", minLength: 1 },
          lease_token: { type: "integer", minimum: 1 },
          summary: { type: "string", minLength: 1 },
          pr_url: { type: "string" },
          receipt: { type: "object" },
          artifact_ids: { type: "array", items: { type: "string" } },
          expected_version: { type: "integer", minimum: 1 },
          last_seen_seq: { type: "integer", minimum: 0 },
          ack_card_version: { type: "integer", minimum: 1 },
          idempotency_key: { type: "string" },
        },
        ["card_id", "agent_id", "session_id", "lease_token", "summary"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "create_group",
      description: hint("Create a workstream group with a 1-6 char uppercase prefix."),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          id: { type: "string" },
          name: { type: "string", minLength: 1 },
          prefix: { type: "string", minLength: 1, maxLength: 6 },
          color: { type: ["string", "null"] },
          position: { type: "integer", minimum: 0 },
          next_seq: { type: "integer", minimum: 1 },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "name", "prefix"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "add_note",
      description: hint(
        "Append a structured task note to a card and optionally acknowledge an operator reply.",
      ),
      inputSchema: objSchema(
        {
          ...projectProp,
          ...actorProps,
          id: { type: "string" },
          card_id: { type: "string", minLength: 1 },
          kind: {
            type: "string",
            enum: ["note", "question", "change_request", "plan", "summary", "system"],
          },
          body: { type: "string", minLength: 1 },
          attachment_ids: { type: "array", items: { type: "string" } },
          ack_note_id: { type: "string" },
          ack_revision: { type: "string" },
          idempotency_key: { type: "string" },
        },
        ["agent_id", "card_id", "body"],
      ),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "pstack_skill",
      description: hint(
        "List bundled pstack skills or supply name to load the verified skill, license, and worker instructions offline.",
      ),
      inputSchema: objSchema({
        name: { type: "string", enum: [...PSTACK_SKILLS] },
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
  ];
}

function buildAgentActor(
  args: {
    readonly agent_id: string;
    readonly session_id?: string | undefined;
    readonly agent_model?: string | undefined;
    readonly role?: BatesAgentRoleType | undefined;
    readonly harness?: string | undefined;
    readonly display_name?: string | undefined;
  },
  getDetectedHarness?: () => string,
): BatesActorContext {
  const detected = getDetectedHarness?.();
  const resolvedHarness =
    args.harness ?? (detected !== undefined && detected.length > 0 ? detected : undefined);
  return {
    actor_type: "agent",
    actor_id: args.agent_id,
    ...(args.session_id !== undefined ? { session_id: args.session_id } : {}),
    ...(args.agent_model !== undefined ? { agent_model: args.agent_model } : {}),
    ...(args.role !== undefined ? { role: args.role } : {}),
    ...(resolvedHarness !== undefined ? { harness: resolvedHarness } : {}),
    ...(args.display_name !== undefined ? { display_name: args.display_name } : {}),
  };
}

function okResult(payload: unknown): McpToolResult {
  const structured =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? ({ ...payload } as Record<string, unknown>)
      : undefined;
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(structured !== undefined ? { structuredContent: structured } : {}),
  };
}

function errResult(err: unknown): McpToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(formatBatesErrorPayload(err)) }],
  };
}

function attachProjectMeta<T extends object>(
  payload: T,
  project: McpProjectIdentity | undefined,
): T & { readonly _project?: McpProjectIdentity } {
  return project !== undefined ? { ...payload, _project: project } : payload;
}

async function emitNewEvents(
  run: <A, E>(eff: Effect.Effect<A, E, never>) => Promise<A>,
  store: BatesMcpStoreShape,
  seqBefore: number,
  eventSeq: number,
  onEvent: ((event: BatesEvent) => void) | undefined,
): Promise<void> {
  if (!onEvent || eventSeq <= seqBefore) return;
  const events = await run(store.listEventsSince(seqBefore));
  for (const evt of events) {
    if (evt.seq <= eventSeq) onEvent(evt);
  }
}

async function runMutation<T extends object>(
  ctx: BatesMcpToolsContext,
  projectSelector: string | undefined,
  fn: (
    store: BatesMcpStoreShape,
    run: <A, E>(eff: Effect.Effect<A, E, never>) => Promise<A>,
  ) => Promise<{ readonly output: T; readonly event_seq: number }>,
): Promise<McpToolResult> {
  const resolved = await ctx.router.resolveStore(projectSelector);
  const runScoped = resolved.run as <A, E>(eff: Effect.Effect<A, E, never>) => Promise<A>;
  const seqBefore = ctx.onEvent ? await runScoped(resolved.store.getLatestEventSeq()) : 0;
  const { output, event_seq } = await fn(resolved.store, runScoped);
  await emitNewEvents(runScoped, resolved.store, seqBefore, event_seq, ctx.onEvent);
  return okResult(output);
}

/** Dispatch any of the 27 Bates MCP tools against the routed project store. */
export async function callBatesTool(
  ctx: BatesMcpToolsContext,
  toolName: string,
  rawArgs: unknown,
): Promise<McpToolResult> {
  try {
    const argsObj = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
    switch (toolName) {
      case "board_snapshot": {
        const input = decodeBoardSnapshot(argsObj);
        const resolved = await ctx.router.resolveStore(input.project);
        const snapshot = await resolved.run(resolved.store.getBoardSnapshot(input));
        return okResult(attachProjectMeta(snapshot, resolved.project));
      }

      case "next_task": {
        const input = decodeNextTask(argsObj);
        const resolved = await ctx.router.resolveStore(input.project);
        const result = await resolved.run(resolved.store.nextTask(input));
        return okResult(attachProjectMeta(result, resolved.project));
      }

      case "claim_task": {
        const input = decodeClaimTask(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.claimTask(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "heartbeat": {
        const input = decodeHeartbeat(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.heartbeat(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "post_progress": {
        const input = decodePostProgress(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.postProgress(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "comment": {
        const input = decodeComment(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.comment(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "request_review": {
        const input = decodeRequestReview(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.requestReview(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "complete_task": {
        const input = decodeCompleteTask(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.completeTask(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "release_task": {
        const input = decodeReleaseTask(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.releaseTask(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "create_task": {
        const input = decodeCreateTask(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.createTask(
              {
                ...input,
                ...(input.metadata !== undefined
                  ? { metadata_json: JSON.stringify(input.metadata) }
                  : {}),
              },
              buildAgentActor(input, ctx.getDetectedHarness),
            ),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "propose_decision": {
        const input = decodeProposeDecision(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.proposeDecision(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "get_policy": {
        const input = decodeGetPolicy(argsObj);
        const resolved = await ctx.router.resolveStore(input.project);
        const query =
          input.repo === undefined && resolved.project?.repo_path !== undefined
            ? { ...input, repo: resolved.project.repo_path }
            : input;
        const output = await resolved.run(resolved.store.getPolicy(query));
        return okResult(output);
      }

      case "list_projects": {
        decodeListProjects(argsObj);
        return okResult(await ctx.router.listProjects());
      }

      case "register_project": {
        const input = decodeRegisterProject(argsObj);
        return okResult(await ctx.router.registerProject(input));
      }

      case "select_project": {
        const input = decodeSelectProject(argsObj);
        return okResult(await ctx.router.selectProject(input));
      }

      case "propose_task": {
        const input = decodeProposeTask(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.proposeTask(
              {
                ...input,
                ...(input.metadata !== undefined
                  ? { metadata_json: JSON.stringify(input.metadata) }
                  : {}),
              },
              buildAgentActor(input, ctx.getDetectedHarness),
            ),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "batch_propose": {
        const input = decodeBatchPropose(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.batchPropose(
              {
                ...(input.groups ? { groups: input.groups } : {}),
                tasks: input.tasks.map((t) => ({
                  ...t,
                  ...(t.metadata !== undefined
                    ? { metadata_json: JSON.stringify(t.metadata) }
                    : {}),
                })),
                ...(input.idempotency_key ? { idempotency_key: input.idempotency_key } : {}),
              },
              buildAgentActor(input, ctx.getDetectedHarness),
            ),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "edit_proposal": {
        const input = decodeEditProposal(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.editProposal(
              {
                id: input.card_id,
                expected_version: input.expected_version,
                title: input.title,
                description: input.description,
                priority: input.priority,
                department: input.department,
                repo: input.repo,
                branch: input.branch,
                worktree_path: input.worktree_path,
                target_release: input.target_release,
                semver_bump: input.semver_bump,
                group_prefix: input.group_prefix,
                requires_approval: input.requires_approval,
                tags: input.tags,
                max_reclaims: input.max_reclaims,
                ...(input.metadata !== undefined
                  ? { metadata_json: JSON.stringify(input.metadata) }
                  : {}),
                idempotency_key: input.idempotency_key,
              },
              buildAgentActor(input, ctx.getDetectedHarness),
            ),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "withdraw_proposal": {
        const input = decodeWithdrawProposal(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.withdrawProposal(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "add_dependency": {
        const input = decodeAddDependency(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.addDependency(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "remove_dependency": {
        const input = decodeRemoveDependency(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.removeDependency(
              input.card_id,
              input.depends_on_id,
              buildAgentActor(input, ctx.getDetectedHarness),
            ),
          );
          return { output, event_seq: output.event_seq ?? 0 };
        });
      }

      case "ask_human": {
        const input = decodeAskHuman(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.askHuman(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "attach_artifact": {
        const input = decodeAttachArtifact(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.attachArtifact(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "finish_task": {
        const input = decodeFinishTask(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.finishTask(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "create_group": {
        const input = decodeCreateGroup(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.createGroup(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "add_note": {
        const input = decodeAddNote(argsObj);
        return await runMutation(ctx, input.project, async (store, run) => {
          const output = await run(
            store.addNote(input, buildAgentActor(input, ctx.getDetectedHarness)),
          );
          return { output, event_seq: output.event_seq };
        });
      }

      case "pstack_skill": {
        const input = decodePstackSkill(argsObj);
        return okResult(runPstackSkillTool(input, ctx.vendorPstackDir));
      }

      default:
        return errResult({
          code: "METHOD_NOT_FOUND",
          statusCode: 404,
          message: `Unknown MCP tool: ${toolName}`,
        });
    }
  } catch (err) {
    return errResult(err);
  }
}
