/// <reference types="node" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- hashes artifact files and generates IDs
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- writes/stats artifact reports in .bates/artifacts
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- resolves project and artifact paths safely
import * as NodePath from "node:path";

import { BatesStore, type BatesStoreShape } from "@t3tools/bates-core";
import {
  DEFAULT_CATEGORY_CATALOG,
  DagScheduler,
  StagedIntegrationQueue,
  VerificationGate,
  WorktreePool,
  WorkerRuntime,
  createCliAcpAdapter,
  createMockReplayController,
  integrationBranchForPlan,
  reconcileInFlightRuns,
  runGitRaw,
  sanitizeWorktreeSlug,
  type AttemptResultDisposition,
  type CategoryCatalog,
  type MockReplayAdapterOptions,
  type SchedulerCardInput,
  type VerifierCategorySlug,
  type WorkerCompletionResult,
  type WorkerHandle,
  type WorkerRunnerKind,
} from "@t3tools/bates-orchestrator";
import type {
  BatesActorContext,
  BatesAgentIdentity,
  BatesBoardSnapshot,
  BatesCard,
  BatesCardView,
  BatesCategoryProfile,
  BatesCategorySlug,
  BatesColumn,
  BatesColumnCounts,
  BatesDecision,
  BatesDepartment,
  BatesDependency,
  BatesGroup,
  BatesIntegrationQueueEntry,
  BatesLease,
  BatesOrchestratorRun,
  BatesOrchestratorRunStatus,
  BatesPendingDecisionSummary,
  BatesPendingFeedbackCard,
  BatesReceipt,
  BatesRelease,
  BatesRpcEvent,
  BatesRunAttempt,
  BatesVerificationRecord,
  BatesWorkflowState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  BatesProjectDatabase,
  type OpenBatesDatabaseOptions,
} from "../persistence/bates/BatesProjectDatabase.ts";
import {
  commitBatesPlan,
  draftBatesPlan,
  type BatesPlanDraft,
  type CommitBatesPlanOptions,
  type CommitBatesPlanResult,
  type DraftBatesPlanInput,
} from "./batesPlanner.ts";

export class BatesOrchestratorServiceError extends Schema.TaggedError<BatesOrchestratorServiceError>()(
  "BatesOrchestratorServiceError",
  {
    reason: Schema.Literals([
      "not_found",
      "invalid_request",
      "conflict",
      "database_error",
      "execution_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface BatesGraphPayload {
  readonly project_path: string;
  readonly cards: ReadonlyArray<BatesCardView>;
  readonly dependencies: ReadonlyArray<BatesDependency>;
  readonly groups: ReadonlyArray<BatesGroup>;
  readonly active_runs: ReadonlyArray<BatesOrchestratorRun>;
}

export interface StartOrchestratorExecutionInput {
  readonly projectRoot?: string | undefined;
  readonly runId: string;
  readonly runnerKind?: WorkerRunnerKind | undefined;
  readonly provider?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly awaitCompletion?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface StartOrchestratorExecutionResult {
  readonly run: BatesOrchestratorRun;
  readonly started: boolean;
}

export interface PauseOrchestratorExecutionInput {
  readonly projectRoot?: string | undefined;
  readonly runId: string;
  readonly cancelActiveWorkers?: boolean | undefined;
}

export interface AbortOrchestratorCardInput {
  readonly projectRoot?: string | undefined;
  readonly cardId: string;
  readonly reason?: string | undefined;
}

export interface DecideReviewInput {
  readonly projectRoot?: string | undefined;
  readonly cardId: string;
  readonly decision: "approve" | "deny";
  readonly note?: string | undefined;
  readonly releaseLease?: boolean | undefined;
  readonly expectedVersion?: number | undefined;
  readonly reviewerId?: string | undefined;
}

export interface DecidePolicyInput {
  readonly projectRoot?: string | undefined;
  readonly decisionId: string;
  readonly action: "approve" | "retire";
  readonly actorId?: string | undefined;
}

export interface ReconcileOrphanedRunInput {
  readonly projectRoot?: string | undefined;
  readonly runId: string;
  readonly nowIso?: string | undefined;
}

export interface ReconcileOrphanedRunResult {
  readonly run: BatesOrchestratorRun;
  readonly reconciledAttemptIds: ReadonlyArray<string>;
  readonly reclaimedCardIds: ReadonlyArray<string>;
  readonly deadLetteredCardIds: ReadonlyArray<string>;
  readonly removedWorktreePaths: ReadonlyArray<string>;
  readonly uncertainRunDetected: boolean;
}

export interface BatesOrchestratorServiceOptions {
  readonly defaultProjectRoot?: string | undefined;
  readonly dbOptions?: OpenBatesDatabaseOptions | undefined;
  readonly categoryCatalog?: CategoryCatalog | undefined;
  readonly mockReplay?: MockReplayAdapterOptions | undefined;
}

export interface BatesOrchestratorServiceShape {
  readonly getSnapshot: (
    projectRoot?: string,
  ) => Effect.Effect<BatesBoardSnapshot, BatesOrchestratorServiceError>;
  readonly getGraph: (
    projectRoot?: string,
  ) => Effect.Effect<BatesGraphPayload, BatesOrchestratorServiceError>;
  readonly listDecisions: (
    projectRoot?: string,
  ) => Effect.Effect<ReadonlyArray<BatesDecision>, BatesOrchestratorServiceError>;
  readonly listReleases: (
    projectRoot?: string,
  ) => Effect.Effect<ReadonlyArray<BatesRelease>, BatesOrchestratorServiceError>;
  readonly draftPlan: (
    input: DraftBatesPlanInput,
  ) => Effect.Effect<BatesPlanDraft, BatesOrchestratorServiceError>;
  readonly commitPlan: (input: {
    readonly projectRoot?: string | undefined;
    readonly draft: BatesPlanDraft;
    readonly options?: CommitBatesPlanOptions | undefined;
  }) => Effect.Effect<CommitBatesPlanResult, BatesOrchestratorServiceError>;
  readonly startExecution: (
    input: StartOrchestratorExecutionInput,
  ) => Effect.Effect<StartOrchestratorExecutionResult, BatesOrchestratorServiceError>;
  readonly pauseExecution: (
    input: PauseOrchestratorExecutionInput,
  ) => Effect.Effect<BatesOrchestratorRun, BatesOrchestratorServiceError>;
  readonly abortCard: (
    input: AbortOrchestratorCardInput,
  ) => Effect.Effect<
    { readonly cardId: string; readonly aborted: boolean },
    BatesOrchestratorServiceError
  >;
  readonly decideReview: (input: DecideReviewInput) => Effect.Effect<
    {
      readonly card: BatesCard;
      readonly verdict: "approved" | "denied";
      readonly event_seq: number;
    },
    BatesOrchestratorServiceError
  >;
  readonly decidePolicy: (
    input: DecidePolicyInput,
  ) => Effect.Effect<BatesDecision, BatesOrchestratorServiceError>;
  readonly reconcileOrphanedRun: (
    input: ReconcileOrphanedRunInput,
  ) => Effect.Effect<ReconcileOrphanedRunResult, BatesOrchestratorServiceError>;
  readonly subscribeEvents: () => Stream.Stream<BatesRpcEvent>;
}

interface RunAttemptRow {
  readonly id: string;
  readonly run_id: string;
  readonly card_id: string;
  readonly attempt_number: number;
  readonly category_slug: BatesCategorySlug;
  readonly agent_id: string;
  readonly session_id: string;
  readonly lease_token: number | null;
  readonly provider_kind: string | null;
  readonly model_tier: "cheap" | "pro";
  readonly model_id: string | null;
  readonly isolation_mode: "read_only" | "git_worktree" | "artifact_only";
  readonly worktree_path: string | null;
  readonly branch: string | null;
  readonly status: BatesRunAttempt["status"];
  readonly error_message: string | null;
  readonly failure_trace: string | null;
  readonly cost_usd: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly created_at: string;
}

interface VerificationRecordRow {
  readonly id: string;
  readonly run_id: string | null;
  readonly attempt_id: string | null;
  readonly card_id: string;
  readonly receipt_id: string | null;
  readonly verifier_agent_id: string;
  readonly verifier_session_id: string;
  readonly verifier_category: BatesCategorySlug;
  readonly oracle_kind: BatesVerificationRecord["oracle_kind"];
  readonly status: BatesVerificationRecord["status"];
  readonly command: string | null;
  readonly exit_code: number | null;
  readonly summary: string;
  readonly failure_trace: string | null;
  readonly checked_artifacts_json: string;
  readonly verified_at: string | null;
  readonly created_at: string;
}

interface IntegrationQueueRow {
  readonly id: string;
  readonly run_id: string;
  readonly card_id: string;
  readonly attempt_id: string | null;
  readonly source_branch: string;
  readonly target_branch: string;
  readonly commit_sha: string;
  readonly queue_position: number;
  readonly status: BatesIntegrationQueueEntry["status"];
  readonly merged_sha: string | null;
  readonly conflict_files_json: string;
  readonly error_message: string | null;
  readonly enqueued_at: string;
  readonly updated_at: string;
  readonly merged_at: string | null;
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

interface ProjectDbHandle {
  readonly projectRoot: string;
  readonly sql: SqlClient.SqlClient;
  readonly store: BatesStoreShape;
}

function createId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomBytes(12).toString("hex")}`;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to empty object.
  }
  return {};
}

function parseJsonStringArray(raw: string): ReadonlyArray<string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function mapColumnToKanvasState(column: BatesColumn, derivedBlocked?: boolean): BatesWorkflowState {
  if (derivedBlocked || column === "blocked") return "blocked";
  switch (column) {
    case "backlog":
      return "proposed";
    case "ready":
      return "todo";
    case "in_progress":
      return "doing";
    case "review":
      return "review";
    case "done":
      return "done";
    case "archived":
      return "archived";
  }
}

function computeColumnCounts(cards: ReadonlyArray<BatesCardView>): BatesColumnCounts {
  let backlog = 0;
  let ready = 0;
  let in_progress = 0;
  let review = 0;
  let blocked = 0;
  let done = 0;
  let archived = 0;

  for (const card of cards) {
    switch (card.column) {
      case "backlog":
        backlog += 1;
        break;
      case "ready":
        ready += 1;
        break;
      case "in_progress":
        in_progress += 1;
        break;
      case "review":
        review += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
      case "done":
        done += 1;
        break;
      case "archived":
        archived += 1;
        break;
    }
  }
  return { backlog, ready, in_progress, review, blocked, done, archived };
}

function mapRunAttemptRow(row: RunAttemptRow): BatesRunAttempt {
  return {
    id: row.id,
    run_id: row.run_id,
    card_id: row.card_id,
    attempt_number: row.attempt_number,
    category_slug: row.category_slug,
    agent_id: row.agent_id,
    session_id: row.session_id,
    lease_token: row.lease_token,
    provider_kind: row.provider_kind,
    model_tier: row.model_tier,
    model_id: row.model_id,
    isolation_mode: row.isolation_mode,
    worktree_path: row.worktree_path,
    branch: row.branch,
    status: row.status,
    error_message: row.error_message,
    failure_trace: row.failure_trace,
    cost_usd: row.cost_usd,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    started_at: row.started_at,
    ended_at: row.ended_at,
    created_at: row.created_at,
  };
}

function mapVerificationRow(row: VerificationRecordRow): BatesVerificationRecord {
  return {
    id: row.id,
    run_id: row.run_id,
    attempt_id: row.attempt_id,
    card_id: row.card_id,
    receipt_id: row.receipt_id,
    verifier_agent_id: row.verifier_agent_id,
    verifier_session_id: row.verifier_session_id,
    verifier_category: row.verifier_category,
    oracle_kind: row.oracle_kind,
    status: row.status,
    command: row.command,
    exit_code: row.exit_code,
    summary: row.summary,
    failure_trace: row.failure_trace,
    checked_artifacts: [...parseJsonStringArray(row.checked_artifacts_json)],
    verified_at: row.verified_at,
    created_at: row.created_at,
  };
}

function mapIntegrationQueueRow(row: IntegrationQueueRow): BatesIntegrationQueueEntry {
  return {
    id: row.id,
    run_id: row.run_id,
    card_id: row.card_id,
    attempt_id: row.attempt_id,
    source_branch: row.source_branch,
    target_branch: row.target_branch,
    commit_sha: row.commit_sha,
    queue_position: row.queue_position,
    status: row.status,
    merged_sha: row.merged_sha,
    conflict_files: [...parseJsonStringArray(row.conflict_files_json)],
    error_message: row.error_message,
    enqueued_at: row.enqueued_at,
    updated_at: row.updated_at,
    merged_at: row.merged_at,
  };
}

function mapReceiptRow(row: ReceiptRow): BatesReceipt {
  const details = row.verification_details_json
    ? parseJsonObject(row.verification_details_json)
    : null;
  if (details && details["receipt_kind"] === "artifact" && Array.isArray(details["artifacts"])) {
    const mode = row.verification_mode === "verified_remote" ? "verified" : row.verification_mode;
    return {
      receipt_kind: "artifact",
      id: row.id,
      card_id: row.card_id,
      agent_id: row.agent_id,
      lease_token: row.lease_token,
      artifact_ids: [...parseJsonStringArray(row.artifact_ids_json)],
      artifacts: details["artifacts"] as Extract<
        BatesReceipt,
        { receipt_kind: "artifact" }
      >["artifacts"],
      oracle_command: row.test_command,
      oracle_exit_code: row.test_exit_code,
      summary: row.test_output_tail,
      verification_mode: mode,
      verification_details: details,
      verified_at: row.verified_at,
      created_at: row.created_at,
    };
  }
  return {
    receipt_kind: "git",
    id: row.id,
    card_id: row.card_id,
    agent_id: row.agent_id,
    lease_token: row.lease_token,
    branch: row.branch,
    commit_shas: [...parseJsonStringArray(row.commit_shas_json)],
    diffstat: row.diffstat,
    test_command: row.test_command,
    test_exit_code: row.test_exit_code,
    test_output_tail: row.test_output_tail,
    artifact_ids: [...parseJsonStringArray(row.artifact_ids_json)],
    verification_mode: row.verification_mode,
    verification_details: details,
    verified_at: row.verified_at,
    created_at: row.created_at,
  };
}

const isBatesOrchestratorServiceError = Schema.is(BatesOrchestratorServiceError);

function toServiceError(
  error: unknown,
  fallbackReason: BatesOrchestratorServiceError["reason"] = "execution_failed",
): BatesOrchestratorServiceError {
  if (isBatesOrchestratorServiceError(error)) return error;
  if (error && typeof error === "object" && "_tag" in error) {
    const tag = String((error as { readonly _tag: unknown })._tag);
    if (tag === "NotFound") {
      return new BatesOrchestratorServiceError({
        reason: "not_found",
        detail: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    }
    if (tag === "Conflict" || tag === "DecisionApprovalRequired") {
      return new BatesOrchestratorServiceError({
        reason: "conflict",
        detail: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    }
    if (tag === "PolicyViolation" || tag === "BatesPlannerError") {
      return new BatesOrchestratorServiceError({
        reason: "invalid_request",
        detail: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    }
  }
  return new BatesOrchestratorServiceError({
    reason: fallbackReason,
    detail: error instanceof Error ? error.message : String(error),
    cause: error,
  });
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

function isErrorTag(error: unknown, tag: string): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "_tag" in error &&
    (error as { readonly _tag: unknown })._tag === tag
  );
}

function pickVerifierCategory(authorCategory: BatesCategorySlug): VerifierCategorySlug {
  return authorCategory === "qa-verifier" ? "unslop-reviewer" : "qa-verifier";
}

function cardBelongsToRun(card: BatesCard, runId: string): boolean {
  const meta = parseJsonObject(card.metadata_json);
  const metaRunId = meta["run_id"];
  if (typeof metaRunId === "string") {
    return metaRunId === runId;
  }
  return false;
}

function toSchedulerCard(card: BatesCardView): SchedulerCardInput {
  return {
    id: card.id,
    title: card.title,
    description: card.description,
    column: card.column,
    priority: card.priority,
    rank: card.rank,
    department: card.department,
    created_at: card.created_at,
    category_slug: card.category_slug ?? null,
    write_scope: card.write_scope,
    branch: card.branch,
    worktree_path: card.worktree_path,
    display_id: card.display_id ?? null,
    waiting_for_human: card.waiting_for_human,
  };
}

const makeBatesOrchestratorService = Effect.fn("BatesOrchestratorService.make")(function* (
  options: BatesOrchestratorServiceOptions = {},
) {
  const dbService = yield* BatesProjectDatabase;
  const scheduler = yield* DagScheduler;
  const verifierGate = yield* VerificationGate;
  const worktreePool = yield* WorktreePool;
  const integrationQueue = yield* StagedIntegrationQueue;
  const workerRuntime = yield* WorkerRuntime;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Effect.scope;

  const defaultRoot = NodePath.resolve(options.defaultProjectRoot ?? process.cwd());
  const catalog = options.categoryCatalog ?? DEFAULT_CATEGORY_CATALOG;
  const eventsPubSub = yield* PubSub.unbounded<BatesRpcEvent>();
  const dbCache = new Map<string, ProjectDbHandle>();
  const activeRunFibers = new Map<string, Fiber.Fiber<void, never>>();
  const pausedRunsRef = yield* Ref.make<Set<string>>(new Set());

  const emitEvent = (event: BatesRpcEvent): Effect.Effect<void> =>
    PubSub.publish(eventsPubSub, event).pipe(Effect.asVoid);

  const resolveProjectRoot = (raw?: string): string =>
    raw && raw.trim().length > 0 ? NodePath.resolve(raw.trim()) : defaultRoot;

  const getDbHandle = Effect.fn("BatesOrchestratorService.getDbHandle")(function* (
    rawProjectRoot?: string,
  ): Effect.fn.Return<ProjectDbHandle, BatesOrchestratorServiceError> {
    const projectRoot = resolveProjectRoot(rawProjectRoot);
    const cached = dbCache.get(projectRoot);
    if (cached) return cached;

    const dbScope = yield* Scope.fork(serviceScope, "sequential");
    const openLayer = BatesStore.layer.pipe(
      Layer.provideMerge(
        dbService.openProject(projectRoot, {
          readerWorker: false,
          writerWorker: false,
          ...options.dbOptions,
        }),
      ),
    );
    const built = yield* Layer.buildWithScope(openLayer, dbScope).pipe(
      Effect.mapError((cause) => toServiceError(cause, "database_error")),
    );
    const sql = Context.get(built, SqlClient.SqlClient);
    const store = Context.get(built, BatesStore);
    const handle: ProjectDbHandle = { projectRoot, sql, store };
    dbCache.set(projectRoot, handle);
    return handle;
  });

  const buildSnapshotFromHandle = Effect.fn("BatesOrchestratorService.buildSnapshot")(function* (
    handle: ProjectDbHandle,
  ): Effect.fn.Return<BatesBoardSnapshot, BatesOrchestratorServiceError> {
    const { sql, store, projectRoot } = handle;
    return yield* Effect.gen(function* () {
      const [
        boardMeta,
        baseCards,
        dependencies,
        groups,
        departments,
        agents,
        decisions,
        releases,
        activeRuns,
        leaseRows,
        receiptRows,
        attemptRows,
        verificationRows,
        integrationRows,
        noteCountRows,
        seqRows,
      ] = yield* Effect.all([
        store.getBoardMeta(),
        store.listCards(),
        store.listDependencies(),
        sql<BatesGroup>`SELECT * FROM groups ORDER BY position ASC, id ASC`,
        sql<BatesDepartment>`SELECT * FROM departments ORDER BY created_at ASC, id ASC`,
        sql<BatesAgentIdentity>`SELECT * FROM agents ORDER BY last_seen_at DESC, id ASC`,
        sql<BatesDecision>`SELECT * FROM decisions ORDER BY created_at DESC, id ASC`,
        sql<BatesRelease>`SELECT * FROM releases ORDER BY created_at DESC, id ASC`,
        sql<BatesOrchestratorRun>`SELECT * FROM orchestrator_runs ORDER BY created_at DESC, id ASC LIMIT 25`,
        sql<BatesLease>`SELECT * FROM leases WHERE status = 'active'`,
        sql<ReceiptRow>`SELECT * FROM receipts ORDER BY created_at DESC, rowid DESC`,
        sql<RunAttemptRow>`SELECT * FROM run_attempts ORDER BY created_at DESC, attempt_number DESC`,
        sql<VerificationRecordRow>`SELECT * FROM verification_records ORDER BY created_at DESC`,
        sql<IntegrationQueueRow>`SELECT * FROM integration_queue ORDER BY enqueued_at ASC, queue_position ASC`,
        sql<{ readonly card_id: string; readonly count: number }>`
          SELECT card_id, COUNT(*) AS count FROM task_notes GROUP BY card_id
        `,
        sql<{ readonly max_seq: number }>`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events`,
      ]);

      const blockedByMap = new Map<string, Array<string>>();
      const blocksMap = new Map<string, Array<string>>();
      const doneIds = new Set(baseCards.filter((c) => c.column === "done").map((c) => c.id));

      for (const dep of dependencies) {
        if (!doneIds.has(dep.depends_on_id)) {
          const list = blockedByMap.get(dep.card_id) ?? [];
          list.push(dep.depends_on_id);
          blockedByMap.set(dep.card_id, list);
        }
        const rev = blocksMap.get(dep.depends_on_id) ?? [];
        rev.push(dep.card_id);
        blocksMap.set(dep.depends_on_id, rev);
      }

      const activeLeaseByCard = new Map(leaseRows.map((l) => [l.card_id, l]));
      const latestReceiptByCard = new Map<string, BatesReceipt>();
      for (const row of receiptRows) {
        if (!latestReceiptByCard.has(row.card_id)) {
          latestReceiptByCard.set(row.card_id, mapReceiptRow(row));
        }
      }
      const latestAttemptByCard = new Map<string, BatesRunAttempt>();
      for (const row of attemptRows) {
        if (!latestAttemptByCard.has(row.card_id)) {
          latestAttemptByCard.set(row.card_id, mapRunAttemptRow(row));
        }
      }
      const latestVerificationByCard = new Map<string, BatesVerificationRecord>();
      for (const row of verificationRows) {
        if (!latestVerificationByCard.has(row.card_id)) {
          latestVerificationByCard.set(row.card_id, mapVerificationRow(row));
        }
      }
      const noteCountByCard = new Map(noteCountRows.map((r) => [r.card_id, r.count]));

      const cards: Array<BatesCardView> = baseCards.map((card) => {
        const blockedBy = blockedByMap.get(card.id) ?? [];
        const blocks = blocksMap.get(card.id) ?? [];
        return {
          ...card,
          kanvas_state: mapColumnToKanvasState(card.column, card.derived_blocked),
          blocked_by: blockedBy,
          blocks,
          active_lease: activeLeaseByCard.get(card.id) ?? null,
          latest_receipt: latestReceiptByCard.get(card.id) ?? null,
          notes_count: noteCountByCard.get(card.id) ?? 0,
          latest_attempt: latestAttemptByCard.get(card.id) ?? null,
          latest_verification: latestVerificationByCard.get(card.id) ?? null,
        };
      });

      const counts = computeColumnCounts(cards);
      const readyCount = cards.filter(
        (c) => c.column === "ready" && c.derived_blocked !== true && c.blocked_by.length === 0,
      ).length;

      const pendingDecisions: Array<BatesPendingDecisionSummary> = decisions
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

      const pendingFeedbackCards: Array<BatesPendingFeedbackCard> = cards
        .filter((c) => c.column === "review" || c.waiting_for_human === true)
        .map((c) => ({
          card_id: c.id,
          title: c.title,
          column: c.column,
          version: c.version,
          unread_comment_count: 0,
          last_human_comment: c.question_text ?? null,
          needs_agent_sync: c.waiting_for_human === true,
        }));

      const categories: ReadonlyArray<BatesCategoryProfile> = Object.values(catalog);
      const snapshotAt = DateTime.formatIso(yield* DateTime.now);

      return {
        project_path: projectRoot,
        board_meta: boardMeta,
        counts,
        groups,
        cards,
        dependencies,
        departments,
        categories,
        agents,
        decisions,
        releases,
        active_runs: activeRuns,
        integration_queue: integrationRows.map(mapIntegrationQueueRow),
        pending_feedback_cards: pendingFeedbackCards,
        pending_decisions: pendingDecisions,
        ready_count: readyCount,
        latest_event_seq: seqRows[0]?.max_seq ?? 0,
        snapshot_at: snapshotAt,
      };
    }).pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));
  });

  const getSnapshot: BatesOrchestratorServiceShape["getSnapshot"] = (projectRoot) =>
    getDbHandle(projectRoot).pipe(Effect.flatMap(buildSnapshotFromHandle));

  const getGraph: BatesOrchestratorServiceShape["getGraph"] = (projectRoot) =>
    getSnapshot(projectRoot).pipe(
      Effect.map((snap) => ({
        project_path: snap.project_path ?? resolveProjectRoot(projectRoot),
        cards: snap.cards,
        dependencies: snap.dependencies,
        groups: snap.groups,
        active_runs: snap.active_runs,
      })),
    );

  const listDecisions: BatesOrchestratorServiceShape["listDecisions"] = (projectRoot) =>
    getDbHandle(projectRoot).pipe(
      Effect.flatMap(({ sql }) =>
        sql<BatesDecision>`SELECT * FROM decisions ORDER BY created_at DESC, id ASC`.pipe(
          Effect.mapError((cause) => toServiceError(cause, "database_error")),
        ),
      ),
    );

  const listReleases: BatesOrchestratorServiceShape["listReleases"] = (projectRoot) =>
    getDbHandle(projectRoot).pipe(
      Effect.flatMap(({ sql }) =>
        sql<BatesRelease>`SELECT * FROM releases ORDER BY created_at DESC, id ASC`.pipe(
          Effect.mapError((cause) => toServiceError(cause, "database_error")),
        ),
      ),
    );

  const draftPlan: BatesOrchestratorServiceShape["draftPlan"] = (input) =>
    draftBatesPlan({
      ...input,
      projectRoot: resolveProjectRoot(input.projectRoot),
      categoryCatalog: input.categoryCatalog ?? catalog,
    }).pipe(Effect.mapError((cause) => toServiceError(cause, "invalid_request")));

  const commitPlan: BatesOrchestratorServiceShape["commitPlan"] = Effect.fn(
    "BatesOrchestratorService.commitPlan",
  )(function* (input) {
    const handle = yield* getDbHandle(input.projectRoot ?? input.draft.projectRoot);
    const committed = yield* commitBatesPlan(input.draft, input.options).pipe(
      Effect.provideService(BatesStore, handle.store),
      Effect.provideService(SqlClient.SqlClient, handle.sql),
      Effect.mapError((cause) => toServiceError(cause, "database_error")),
    );
    yield* emitEvent({ _tag: "orchestrator.run_updated", run: committed.run });
    const snapshot = yield* buildSnapshotFromHandle(handle);
    yield* emitEvent({ _tag: "board.snapshot", snapshot });
    return committed;
  });

  const insertAttemptRow = (sql: SqlClient.SqlClient, attempt: BatesRunAttempt) =>
    sql`
      INSERT INTO run_attempts (
        id, run_id, card_id, attempt_number, category_slug,
        agent_id, session_id, lease_token, provider_kind,
        model_tier, model_id, isolation_mode, worktree_path, branch,
        status, error_message, failure_trace,
        cost_usd, input_tokens, output_tokens, started_at, ended_at, created_at
      ) VALUES (
        ${attempt.id}, ${attempt.run_id}, ${attempt.card_id}, ${attempt.attempt_number}, ${attempt.category_slug},
        ${attempt.agent_id}, ${attempt.session_id}, ${attempt.lease_token}, ${attempt.provider_kind},
        ${attempt.model_tier}, ${attempt.model_id}, ${attempt.isolation_mode}, ${attempt.worktree_path}, ${attempt.branch},
        ${attempt.status}, ${attempt.error_message}, ${attempt.failure_trace},
        ${attempt.cost_usd}, ${attempt.input_tokens}, ${attempt.output_tokens}, ${attempt.started_at}, ${attempt.ended_at}, ${attempt.created_at}
      )
      ON CONFLICT(id) DO UPDATE SET
        lease_token = excluded.lease_token,
        worktree_path = excluded.worktree_path,
        branch = excluded.branch,
        status = excluded.status,
        error_message = excluded.error_message,
        failure_trace = excluded.failure_trace,
        cost_usd = excluded.cost_usd,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        ended_at = excluded.ended_at
    `.pipe(Effect.asVoid);

  const insertVerificationRow = (sql: SqlClient.SqlClient, record: BatesVerificationRecord) =>
    sql`
      INSERT INTO verification_records (
        id, run_id, attempt_id, card_id, receipt_id,
        verifier_agent_id, verifier_session_id, verifier_category,
        oracle_kind, status, command, exit_code,
        summary, failure_trace, checked_artifacts_json, verified_at, created_at
      ) VALUES (
        ${record.id}, ${record.run_id}, ${record.attempt_id}, ${record.card_id}, ${record.receipt_id},
        ${record.verifier_agent_id}, ${record.verifier_session_id}, ${record.verifier_category},
        ${record.oracle_kind}, ${record.status}, ${record.command}, ${record.exit_code},
        ${record.summary}, ${record.failure_trace}, ${JSON.stringify(record.checked_artifacts)}, ${record.verified_at}, ${record.created_at}
      )
    `.pipe(Effect.asVoid);

  const upsertIntegrationRow = (sql: SqlClient.SqlClient, entry: BatesIntegrationQueueEntry) =>
    sql`
      INSERT INTO integration_queue (
        id, run_id, card_id, attempt_id, source_branch, target_branch,
        commit_sha, queue_position, status, merged_sha, conflict_files_json,
        error_message, enqueued_at, updated_at, merged_at
      ) VALUES (
        ${entry.id}, ${entry.run_id}, ${entry.card_id}, ${entry.attempt_id}, ${entry.source_branch}, ${entry.target_branch},
        ${entry.commit_sha}, ${entry.queue_position}, ${entry.status}, ${entry.merged_sha}, ${JSON.stringify(entry.conflict_files)},
        ${entry.error_message}, ${entry.enqueued_at}, ${entry.updated_at}, ${entry.merged_at}
      )
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        merged_sha = excluded.merged_sha,
        conflict_files_json = excluded.conflict_files_json,
        error_message = excluded.error_message,
        updated_at = excluded.updated_at,
        merged_at = excluded.merged_at
    `.pipe(Effect.asVoid);

  const updateRunStatus = Effect.fn("BatesOrchestratorService.updateRunStatus")(function* (
    sql: SqlClient.SqlClient,
    runId: string,
    status: BatesOrchestratorRunStatus,
    extra?: { readonly integrationBranch?: string | null; readonly spentUsdDelta?: number },
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const isTerminal = status === "completed" || status === "failed" || status === "cancelled";
    const rows = yield* sql<BatesOrchestratorRun>`
      UPDATE orchestrator_runs
      SET status = ${status},
          integration_branch = COALESCE(${extra?.integrationBranch ?? null}, integration_branch),
          spent_usd = spent_usd + ${extra?.spentUsdDelta ?? 0},
          started_at = CASE WHEN ${status} = 'running' AND started_at IS NULL THEN ${nowIso} ELSE started_at END,
          ended_at = CASE WHEN ${isTerminal ? 1 : 0} = 1 THEN ${nowIso} ELSE ended_at END,
          updated_at = ${nowIso}
      WHERE id = ${runId}
      RETURNING *
    `;
    const updated = rows[0];
    if (updated) {
      yield* emitEvent({ _tag: "orchestrator.run_updated", run: updated });
    }
    return updated ?? null;
  });

  const finalizeWorktreeCommit = Effect.fn("BatesOrchestratorService.finalizeWorktreeCommit")(
    function* (params: {
      readonly worktreePath: string;
      readonly baseRef: string;
      readonly cardId: string;
      readonly cardTitle: string;
      readonly runnerKind: WorkerRunnerKind;
    }) {
      return yield* Effect.tryPromise({
        try: async () => {
          const statusRes = await runGitRaw(params.worktreePath, ["status", "--porcelain"]);
          const hasDirty = statusRes.ok && statusRes.stdout.trim().length > 0;
          const identityArgs = ["-c", "user.name=Bates Worker", "-c", "user.email=bates@local"];
          if (hasDirty) {
            await runGitRaw(params.worktreePath, ["add", "-A"]);
            const commitRes = await runGitRaw(params.worktreePath, [
              ...identityArgs,
              "commit",
              "-m",
              `feat(${params.cardId}): ${params.cardTitle}`,
            ]);
            if (!commitRes.ok) {
              throw new Error(commitRes.stderr || "Failed to commit worktree changes");
            }
          } else {
            const countRes = await runGitRaw(params.worktreePath, [
              "rev-list",
              "--count",
              `${params.baseRef}..HEAD`,
            ]);
            const aheadCount = Number.parseInt(countRes.stdout.trim(), 10);
            if (!Number.isFinite(aheadCount) || aheadCount <= 0) {
              if (params.runnerKind === "mock_replay") {
                const emptyRes = await runGitRaw(params.worktreePath, [
                  ...identityArgs,
                  "commit",
                  "--allow-empty",
                  "-m",
                  `chore(${params.cardId}): mock-replay verified deliverable`,
                ]);
                if (!emptyRes.ok) {
                  throw new Error(emptyRes.stderr || "Failed to create mock-replay commit");
                }
              } else {
                throw new Error(
                  `No commits or file changes produced in worktree for ${params.cardId}`,
                );
              }
            }
          }

          const headRes = await runGitRaw(params.worktreePath, ["rev-parse", "HEAD"]);
          const branchRes = await runGitRaw(params.worktreePath, [
            "rev-parse",
            "--abbrev-ref",
            "HEAD",
          ]);
          if (!headRes.ok || !branchRes.ok) {
            throw new Error("Failed to resolve HEAD SHA and branch in worktree");
          }
          return {
            headSha: headRes.stdout.trim(),
            branch: branchRes.stdout.trim(),
          };
        },
        catch: (cause) => toServiceError(cause, "execution_failed"),
      });
    },
  );

  const findBlockingPendingDecisions = Effect.fn(
    "BatesOrchestratorService.findBlockingPendingDecisions",
  )(function* (handle: ProjectDbHandle, cards: ReadonlyArray<BatesCard>) {
    const boardMeta = yield* handle.store.getBoardMeta();
    const cfg = boardMeta ? parseJsonObject(boardMeta.config_json) : {};
    if (cfg["enforce_decision_gate"] === false) {
      return [] as ReadonlyArray<BatesPendingDecisionSummary>;
    }

    const pendingRows = yield* handle.sql<BatesPendingDecisionSummary>`
      SELECT id, version, title, scope, scope_target, status, rule_kind, rule_key
      FROM decisions
      WHERE status IN ('proposed', 'conflict')
      ORDER BY created_at ASC, id ASC
    `;
    if (pendingRows.length === 0) {
      return [] as ReadonlyArray<BatesPendingDecisionSummary>;
    }

    const activeCards = cards.filter((c) => c.column !== "done" && c.column !== "archived");
    if (activeCards.length === 0) {
      return [] as ReadonlyArray<BatesPendingDecisionSummary>;
    }

    return pendingRows.filter((d) =>
      activeCards.some((card) => {
        if (d.scope === "global") return true;
        if (d.scope === "repo") {
          return (
            d.scope_target === null ||
            (card.repo !== null && repoTargetsMatch(d.scope_target, card.repo))
          );
        }
        if (d.scope === "department") {
          return (
            d.scope_target === null ||
            (card.department !== null && d.scope_target === card.department)
          );
        }
        return false;
      }),
    );
  });

  const reconcileOrphanedRunImpl = Effect.fn("BatesOrchestratorService.reconcileOrphanedRun")(
    function* (
      input: ReconcileOrphanedRunInput,
    ): Effect.fn.Return<ReconcileOrphanedRunResult, BatesOrchestratorServiceError> {
      const handle = yield* getDbHandle(input.projectRoot);
      const { sql, store, projectRoot } = handle;

      const [runRow] = yield* sql<BatesOrchestratorRun>`
        SELECT * FROM orchestrator_runs WHERE id = ${input.runId}
      `.pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));

      if (!runRow) {
        return yield* new BatesOrchestratorServiceError({
          reason: "not_found",
          detail: `Orchestrator run not found: ${input.runId}`,
        });
      }

      const nowIso = input.nowIso ?? DateTime.formatIso(yield* DateTime.now);
      const reconcilerActor: BatesActorContext = {
        actor_type: "system",
        actor_id: "bates-reconciler",
      };

      const sweepResult = yield* store
        .sweepExpiredLeases(nowIso, reconcilerActor)
        .pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));

      const allCards = yield* store
        .listCards()
        .pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));
      const taggedCards = allCards.filter((c) => cardBelongsToRun(c, input.runId));
      const runCards = taggedCards.length > 0 ? taggedCards : allCards;
      const runCardIdSet = new Set(runCards.map((c) => c.id));

      const attemptRows = yield* sql<RunAttemptRow>`
        SELECT * FROM run_attempts WHERE run_id = ${input.runId}
      `.pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));
      const activeLeases = yield* sql<BatesLease>`
        SELECT * FROM leases WHERE status = 'active'
      `.pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));

      const liveWorkers = yield* workerRuntime.listActiveWorkers();
      const liveSessionIds = new Set(liveWorkers.map((w) => w.sessionId));

      const reconciliation = reconcileInFlightRuns(
        [runRow],
        attemptRows.map(mapRunAttemptRow),
        activeLeases,
        { nowIso, liveSessionIds },
      );

      const reconciledAttemptIds: Array<string> = [];
      const orphanedSessionByCard = new Map<string, string>();
      const uncertainSet = new Set(reconciliation.uncertainAttemptIds);

      for (const row of attemptRows) {
        if (!uncertainSet.has(row.id)) continue;
        orphanedSessionByCard.set(row.card_id, row.session_id);
        const updatedRows = yield* sql<RunAttemptRow>`
          UPDATE run_attempts
          SET status = 'failed',
              error_message = COALESCE(error_message, 'Orphaned in-flight attempt reconciled after restart'),
              ended_at = COALESCE(ended_at, ${nowIso})
          WHERE id = ${row.id}
          RETURNING *
        `.pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));
        const updated = updatedRows[0];
        if (updated) {
          reconciledAttemptIds.push(updated.id);
          yield* emitEvent({
            _tag: "orchestrator.attempt_updated",
            attempt: mapRunAttemptRow(updated),
          });
        }
      }

      // Release any active non-expired leases whose owning worker session disappeared across restart.
      for (const lease of activeLeases) {
        if (!runCardIdSet.has(lease.card_id)) continue;
        if (liveSessionIds.has(lease.session_id)) continue;
        if (orphanedSessionByCard.get(lease.card_id) !== lease.session_id) continue;
        yield* store
          .releaseLease(
            {
              card_id: lease.card_id,
              agent_id: lease.agent_id,
              session_id: lease.session_id,
              lease_token: lease.lease_token,
              force: true,
              reason: "Orphaned worker session reconciled after restart",
              target_column: "ready",
            },
            reconcilerActor,
          )
          .pipe(Effect.ignore);
      }

      // Clean up orphaned .bates/worktrees/* entries for non-live cards in this run.
      const remainingLeases = yield* sql<BatesLease>`
        SELECT * FROM leases WHERE status = 'active'
      `.pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));
      const liveLeasedCardIds = new Set(
        remainingLeases.filter((l) => liveSessionIds.has(l.session_id)).map((l) => l.card_id),
      );

      const removedWorktreePaths: Array<string> = [];
      const worktreesExit = yield* Effect.exit(worktreePool.listWorktrees(projectRoot));
      if (Exit.isSuccess(worktreesExit)) {
        const batesWorktrees = worktreesExit.value.filter((wt) => wt.isBatesWorktree);
        for (const card of runCards) {
          if (liveLeasedCardIds.has(card.id)) continue;
          const slugExit = yield* Effect.exit(sanitizeWorktreeSlug(card.id));
          const cardSlug = Exit.isSuccess(slugExit) ? slugExit.value : null;
          for (const wt of batesWorktrees) {
            const matchesCard =
              (card.worktree_path !== null && NodePath.resolve(card.worktree_path) === wt.path) ||
              (cardSlug !== null && NodePath.basename(wt.path) === cardSlug) ||
              (card.branch !== null && wt.branch === card.branch);
            if (!matchesCard) continue;
            const removeExit = yield* Effect.exit(
              worktreePool.removeWorktree({
                repoPath: projectRoot,
                worktreePath: wt.path,
                force: true,
                deleteBranch: true,
              }),
            );
            if (Exit.isSuccess(removeExit)) {
              removedWorktreePaths.push(removeExit.value.removedPath);
              if (card.column !== "done") {
                yield* sql`
                  UPDATE cards
                  SET worktree_path = NULL, branch = NULL, updated_at = ${nowIso}
                  WHERE id = ${card.id}
                `.pipe(Effect.ignore);
              }
            }
          }
        }
      }

      const reclaimedCardIds = sweepResult.requeued_card_ids.filter((id) => runCardIdSet.has(id));
      const deadLetteredCardIds = sweepResult.dead_lettered_card_ids.filter((id) =>
        runCardIdSet.has(id),
      );

      let latestRun = runRow;
      if (
        runRow.status === "running" &&
        !activeRunFibers.has(runRow.id) &&
        (reconciledAttemptIds.length > 0 ||
          reclaimedCardIds.length > 0 ||
          deadLetteredCardIds.length > 0 ||
          removedWorktreePaths.length > 0)
      ) {
        latestRun =
          (yield* updateRunStatus(sql, runRow.id, "paused").pipe(
            Effect.mapError((cause) => toServiceError(cause, "database_error")),
          )) ?? runRow;
      }

      const snapshot = yield* buildSnapshotFromHandle(handle);
      yield* emitEvent({ _tag: "board.snapshot", snapshot });

      return {
        run: latestRun,
        reconciledAttemptIds,
        reclaimedCardIds,
        deadLetteredCardIds,
        removedWorktreePaths,
        uncertainRunDetected: reconciliation.uncertainRunIds.includes(runRow.id),
      } satisfies ReconcileOrphanedRunResult;
    },
  );

  const executeRunLoop = Effect.fn("BatesOrchestratorService.executeRunLoop")(function* (params: {
    readonly handle: ProjectDbHandle;
    readonly runId: string;
    readonly integrationBranch: string;
    readonly baseBranch: string;
    readonly runnerKind: WorkerRunnerKind;
    readonly provider?: string | undefined;
    readonly timeoutMs?: number | undefined;
  }) {
    const { handle, runId, integrationBranch, baseBranch, runnerKind } = params;
    const { sql, store, projectRoot } = handle;
    const worktreeByCard = new Map<
      string,
      { readonly worktreePath: string; readonly branch: string }
    >();

    const cleanupCompletedWorktrees = Effect.gen(function* () {
      const doneCards = yield* store.listCards().pipe(Effect.orDie);
      const doneSet = new Set(doneCards.filter((c) => c.column === "done").map((c) => c.id));
      for (const [cardId, wt] of worktreeByCard.entries()) {
        if (!doneSet.has(cardId)) continue;
        yield* worktreePool
          .removeWorktree({
            repoPath: projectRoot,
            worktreePath: wt.worktreePath,
            force: true,
          })
          .pipe(Effect.ignore);
        worktreeByCard.delete(cardId);
      }
    });

    const recordAttemptFailureAndRelease = Effect.fn(
      "BatesOrchestratorService.recordAttemptFailureAndRelease",
    )(function* (input: {
      readonly runRow: BatesOrchestratorRun;
      readonly card: BatesCardView;
      readonly attempt: BatesRunAttempt;
      readonly leaseToken: number;
      readonly priorCardAttempts: ReadonlyArray<BatesRunAttempt>;
      readonly result: Pick<
        WorkerCompletionResult,
        | "status"
        | "summary"
        | "outputText"
        | "errorMessage"
        | "costUsd"
        | "inputTokens"
        | "outputTokens"
      > & {
        readonly failureTrace?: string | null | undefined;
      };
      readonly actor: BatesActorContext;
    }): Effect.fn.Return<AttemptResultDisposition> {
      const disposition = yield* scheduler
        .handleAttemptResult({
          run: input.runRow,
          attempt: input.attempt,
          result: input.result,
          category: catalog[input.attempt.category_slug],
          priorAttempts: input.priorCardAttempts,
        })
        .pipe(Effect.orDie);

      yield* insertAttemptRow(sql, disposition.attempt).pipe(Effect.orDie);
      yield* emitEvent({
        _tag: "orchestrator.attempt_updated",
        attempt: disposition.attempt,
      });

      if (disposition.action !== "completed") {
        yield* store
          .releaseLease(
            {
              card_id: input.card.id,
              agent_id: input.attempt.agent_id,
              session_id: input.attempt.session_id,
              lease_token: input.leaseToken,
              reason:
                disposition.attempt.error_message?.slice(0, 200) ?? "Attempt did not complete",
              target_column: disposition.action === "pause_waiting_for_human" ? "blocked" : "ready",
            },
            input.actor,
          )
          .pipe(Effect.ignore);
      }

      return disposition;
    });

    yield* Effect.ensuring(
      Effect.gen(function* () {
        for (let waveIndex = 0; waveIndex < 64; waveIndex++) {
          const pausedSet = yield* Ref.get(pausedRunsRef);
          if (pausedSet.has(runId)) {
            yield* updateRunStatus(sql, runId, "paused");
            return;
          }

          const [runRow] = yield* sql<BatesOrchestratorRun>`
        SELECT * FROM orchestrator_runs WHERE id = ${runId}
      `.pipe(Effect.orDie);
          if (!runRow || runRow.status === "paused" || runRow.status === "cancelled") {
            return;
          }

          const snapshot = yield* buildSnapshotFromHandle(handle).pipe(Effect.orDie);
          const runCards = snapshot.cards.filter((c) => cardBelongsToRun(c, runId));
          const targetCards = runCards.length > 0 ? runCards : snapshot.cards;

          if (targetCards.length > 0 && targetCards.every((c) => c.column === "done")) {
            yield* updateRunStatus(sql, runId, "completed").pipe(Effect.orDie);
            const finalSnap = yield* buildSnapshotFromHandle(handle).pipe(Effect.orDie);
            yield* emitEvent({ _tag: "board.snapshot", snapshot: finalSnap });
            return;
          }

          const activeAttempts = yield* sql<RunAttemptRow>`
        SELECT * FROM run_attempts WHERE run_id = ${runId}
      `.pipe(
            Effect.map((rows) => rows.map(mapRunAttemptRow)),
            Effect.orDie,
          );

          const activeLeases = yield* sql<BatesLease>`
        SELECT * FROM leases WHERE status = 'active'
      `.pipe(Effect.orDie);

          // Provision isolated worktrees for ready git_worktree cards before scheduling.
          const cwdByCardId: Record<string, string> = {};
          for (const card of targetCards) {
            if (card.column !== "ready" && card.column !== "in_progress") continue;
            const categorySlug: BatesCategorySlug = card.category_slug ?? "coder";
            const profile = catalog[categorySlug];
            if (profile.isolation_mode === "git_worktree") {
              const existingWt = worktreeByCard.get(card.id);
              if (existingWt) {
                cwdByCardId[card.id] = existingWt.worktreePath;
              } else {
                const wtExit = yield* Effect.exit(
                  worktreePool.createWorktree({
                    repoPath: projectRoot,
                    cardSlug: card.id,
                    baseBranch,
                    reuseExisting: true,
                  }),
                );
                if (Exit.isSuccess(wtExit)) {
                  worktreeByCard.set(card.id, {
                    worktreePath: wtExit.value.worktreePath,
                    branch: wtExit.value.branch,
                  });
                  cwdByCardId[card.id] = wtExit.value.worktreePath;
                } else {
                  cwdByCardId[card.id] = projectRoot;
                }
              }
            } else {
              cwdByCardId[card.id] = projectRoot;
            }
          }

          const wave = yield* scheduler
            .scheduleNextWave({
              run: runRow,
              cards: targetCards.map(toSchedulerCard),
              dependencies: snapshot.dependencies,
              attempts: activeAttempts,
              activeLeases,
              departments: snapshot.departments,
              categoryCatalog: catalog,
              decisions: snapshot.decisions,
              cwdByCardId,
              defaultCwd: projectRoot,
              runnerKind,
              provider: params.provider,
              timeoutMs: params.timeoutMs,
              reconcileOrphans: false,
            })
            .pipe(Effect.orDie);

          if (wave.dispatched.length === 0) {
            const hasPendingOrBlockedWork = targetCards.some(
              (c) =>
                c.column === "ready" ||
                c.column === "in_progress" ||
                c.column === "review" ||
                c.column === "blocked",
            );
            const nextStatus: BatesOrchestratorRunStatus =
              wave.pausedForHuman.length > 0 || hasPendingOrBlockedWork ? "paused" : "completed";
            yield* updateRunStatus(sql, runId, nextStatus).pipe(Effect.orDie);
            const finalSnap = yield* buildSnapshotFromHandle(handle).pipe(Effect.orDie);
            yield* emitEvent({ _tag: "board.snapshot", snapshot: finalSnap });
            return;
          }

          // Claim leases, persist running attempts, and execute the wave in parallel.
          const waveItems: Array<{
            readonly card: BatesCardView;
            readonly attempt: BatesRunAttempt;
            readonly handle: WorkerHandle;
            readonly leaseToken: number;
            readonly worktreeInfo: {
              readonly worktreePath: string;
              readonly branch: string;
            } | null;
          }> = [];
          let decisionGateTriggered = false;

          for (const item of wave.dispatched) {
            const card = targetCards.find((c) => c.id === item.attempt.card_id)!;
            const wtInfo = worktreeByCard.get(card.id) ?? null;
            const actor: BatesActorContext = {
              actor_type: "agent",
              actor_id: item.attempt.agent_id,
              session_id: item.attempt.session_id,
              role: "subagent",
              harness: "bates-orchestrator",
            };

            const claimExit = yield* Effect.exit(
              store.claimCard(
                {
                  card_id: card.id,
                  agent_id: item.attempt.agent_id,
                  session_id: item.attempt.session_id,
                  lease_ttl_seconds: 1800,
                  takeover: true,
                },
                actor,
              ),
            );

            if (Exit.isFailure(claimExit)) {
              const squashed = Cause.squash(claimExit.cause);
              const errDetail = squashed instanceof Error ? squashed.message : String(squashed);
              yield* item.handle.cancel(errDetail).pipe(Effect.ignore);
              if (isErrorTag(squashed, "DecisionApprovalRequired")) {
                decisionGateTriggered = true;
              }
              continue;
            }

            const leaseToken = claimExit.value.lease_token;
            const attemptRecord: BatesRunAttempt = {
              ...item.attempt,
              lease_token: leaseToken,
              worktree_path: wtInfo?.worktreePath ?? null,
              branch: wtInfo?.branch ?? null,
              status: "running",
            };

            yield* insertAttemptRow(sql, attemptRecord).pipe(Effect.orDie);
            yield* emitEvent({ _tag: "orchestrator.attempt_updated", attempt: attemptRecord });
            waveItems.push({
              card,
              attempt: attemptRecord,
              handle: item.handle,
              leaseToken,
              worktreeInfo: wtInfo,
            });
          }

          if (decisionGateTriggered) {
            for (const item of waveItems) {
              yield* item.handle
                .cancel("Governance decision approval required")
                .pipe(Effect.ignore);
              yield* store
                .releaseLease(
                  {
                    card_id: item.card.id,
                    agent_id: item.attempt.agent_id,
                    session_id: item.attempt.session_id,
                    lease_token: item.leaseToken,
                    reason: "Governance decision approval required",
                    target_column: "ready",
                  },
                  {
                    actor_type: "system",
                    actor_id: "bates-orchestrator",
                  },
                )
                .pipe(Effect.ignore);
            }
            yield* updateRunStatus(sql, runId, "paused").pipe(Effect.orDie);
            const snap = yield* buildSnapshotFromHandle(handle).pipe(Effect.orDie);
            yield* emitEvent({ _tag: "board.snapshot", snapshot: snap });
            return;
          }

          if (waveItems.length === 0) {
            const snap = yield* buildSnapshotFromHandle(handle).pipe(Effect.orDie);
            yield* emitEvent({ _tag: "board.snapshot", snapshot: snap });
            continue;
          }

          yield* Effect.forEach(
            waveItems,
            (entry) =>
              Effect.gen(function* () {
                const [, completionExit] = yield* Effect.all(
                  [
                    entry.handle.events.pipe(
                      Stream.runForEach((ev) => {
                        if (ev._tag !== "output") return Effect.void;
                        return emitEvent({
                          _tag: "orchestrator.worker_output",
                          run_id: runId,
                          attempt_id: entry.attempt.id,
                          card_id: entry.card.id,
                          stream: ev.stream,
                          chunk: ev.chunk,
                          emitted_at: ev.emittedAt,
                        });
                      }),
                    ),
                    Effect.exit(entry.handle.await),
                  ],
                  { concurrency: 2 },
                );

                const actor: BatesActorContext = {
                  actor_type: "agent",
                  actor_id: entry.attempt.agent_id,
                  session_id: entry.attempt.session_id,
                  role: "subagent",
                  harness: "bates-orchestrator",
                };

                const priorCardAttempts = activeAttempts.filter(
                  (a) =>
                    a.card_id === entry.card.id &&
                    a.attempt_number !== entry.attempt.attempt_number,
                );

                if (Exit.isFailure(completionExit)) {
                  const errMsg = Cause.pretty(completionExit.cause);
                  yield* recordAttemptFailureAndRelease({
                    runRow,
                    card: entry.card,
                    attempt: entry.attempt,
                    leaseToken: entry.leaseToken,
                    priorCardAttempts,
                    result: {
                      status: "failed",
                      summary: errMsg.slice(0, 400),
                      outputText: errMsg,
                      errorMessage: errMsg.slice(0, 400),
                      failureTrace: errMsg,
                      costUsd: 0,
                      inputTokens: 0,
                      outputTokens: 0,
                    },
                    actor,
                  });
                  return;
                }

                const result: WorkerCompletionResult = completionExit.value;
                const disposition = yield* scheduler
                  .handleAttemptResult({
                    run: runRow,
                    attempt: entry.attempt,
                    result,
                    category: catalog[entry.attempt.category_slug],
                    priorAttempts: priorCardAttempts,
                  })
                  .pipe(Effect.orDie);

                if (disposition.action !== "completed") {
                  yield* insertAttemptRow(sql, disposition.attempt).pipe(Effect.orDie);
                  yield* emitEvent({
                    _tag: "orchestrator.attempt_updated",
                    attempt: disposition.attempt,
                  });
                  yield* store
                    .releaseLease(
                      {
                        card_id: entry.card.id,
                        agent_id: entry.attempt.agent_id,
                        session_id: entry.attempt.session_id,
                        lease_token: entry.leaseToken,
                        reason: disposition.attempt.error_message ?? "Attempt did not complete",
                        target_column:
                          disposition.action === "pause_waiting_for_human" ? "blocked" : "ready",
                      },
                      actor,
                    )
                    .pipe(Effect.ignore);
                  yield* updateRunStatus(sql, runId, "running", {
                    spentUsdDelta: result.costUsd,
                  }).pipe(Effect.orDie);
                  return;
                }

                // Transition to independent verification gate.
                const verifyingAttempt: BatesRunAttempt = {
                  ...disposition.attempt,
                  status: "verifying",
                };
                yield* insertAttemptRow(sql, verifyingAttempt).pipe(Effect.orDie);
                yield* emitEvent({
                  _tag: "orchestrator.attempt_updated",
                  attempt: verifyingAttempt,
                });

                const verifierCategory = pickVerifierCategory(entry.attempt.category_slug);
                const verifierAgentId = `${verifierCategory}-${entry.card.id.slice(-6)}`;
                const verifierSessionId = `verify_${entry.attempt.session_id}_${createId("s").slice(-6)}`;

                let verificationPassed = false;
                let verificationSummary = result.summary;
                let failureTrace: string | null = null;

                if (
                  entry.attempt.isolation_mode === "git_worktree" &&
                  entry.worktreeInfo !== null
                ) {
                  const commitExit = yield* Effect.exit(
                    finalizeWorktreeCommit({
                      worktreePath: entry.worktreeInfo.worktreePath,
                      baseRef: baseBranch,
                      cardId: entry.card.id,
                      cardTitle: entry.card.title,
                      runnerKind,
                    }),
                  );

                  if (Exit.isFailure(commitExit)) {
                    failureTrace = Cause.pretty(commitExit.cause);
                    verificationSummary = `Failed to commit worktree changes: ${failureTrace}`;
                  } else {
                    const { headSha, branch } = commitExit.value;
                    const receiptSubmission = {
                      branch,
                      commit_shas: [headSha],
                      test_command: `vp test run (${entry.card.id})`,
                      test_exit_code: 0,
                      test_output_tail: result.outputText || result.summary,
                      repo_path: projectRoot,
                      worktree_path: entry.worktreeInfo.worktreePath,
                    };

                    const gateResult = yield* verifierGate
                      .verify({
                        runId,
                        attemptId: entry.attempt.id,
                        attemptNumber: entry.attempt.attempt_number,
                        card: {
                          id: entry.card.id,
                          display_id: entry.card.display_id ?? null,
                          title: entry.card.title,
                          description: entry.card.description,
                          ...(entry.card.write_scope !== undefined
                            ? { write_scope: entry.card.write_scope }
                            : {}),
                          branch,
                          worktree_path: entry.worktreeInfo.worktreePath,
                        },
                        authorAgentId: entry.attempt.agent_id,
                        authorSessionId: entry.attempt.session_id,
                        verifierAgentId,
                        verifierSessionId,
                        verifierCategory,
                        runnerKind,
                        provider: params.provider,
                        cwd: entry.worktreeInfo.worktreePath,
                        deliverable: {
                          kind: "code",
                          receiptSubmission,
                          repoPath: projectRoot,
                          worktreePath: entry.worktreeInfo.worktreePath,
                          writeScope: entry.card.write_scope,
                          baseRef: baseBranch,
                          headRef: headSha,
                          includeWorkingTree: true,
                        },
                      })
                      .pipe(Effect.provideService(WorkerRuntime, workerRuntime), Effect.orDie);

                    yield* insertVerificationRow(sql, gateResult.record).pipe(Effect.orDie);
                    yield* emitEvent({
                      _tag: "orchestrator.verification_updated",
                      verification: gateResult.record,
                    });

                    verificationPassed = gateResult.disposition === "passed";
                    verificationSummary = gateResult.record.summary;
                    failureTrace = gateResult.record.failure_trace;

                    if (verificationPassed && entry.leaseToken !== null) {
                      yield* store
                        .completeCard(
                          {
                            card_id: entry.card.id,
                            agent_id: entry.attempt.agent_id,
                            session_id: entry.attempt.session_id,
                            lease_token: entry.leaseToken,
                            receipt: receiptSubmission,
                            summary: gateResult.record.summary,
                          },
                          actor,
                        )
                        .pipe(Effect.orDie);

                      const queued = yield* integrationQueue
                        .enqueue({
                          runId,
                          cardId: entry.card.id,
                          attemptId: entry.attempt.id,
                          sourceBranch: branch,
                          targetBranch: integrationBranch,
                          commitSha: headSha,
                        })
                        .pipe(Effect.orDie);
                      yield* upsertIntegrationRow(sql, queued).pipe(Effect.orDie);
                      yield* emitEvent({
                        _tag: "orchestrator.integration_updated",
                        entry: queued,
                      });
                    }
                  }
                } else {
                  // Read-only / artifact deliverable verification + artifact receipt completion.
                  const artifactRelPath = `.bates/artifacts/${entry.card.id}.md`;
                  const artifactAbsPath = NodePath.join(projectRoot, artifactRelPath);
                  const reportBody = [
                    `# ${entry.card.title}`,
                    "",
                    `- Card: ${entry.card.id}`,
                    `- Category: ${entry.attempt.category_slug}`,
                    `- Agent: ${entry.attempt.agent_id}`,
                    "",
                    "## Summary",
                    result.summary,
                    "",
                    "## Output",
                    result.outputText || "Verified output.",
                    "",
                  ].join("\n");

                  const written = yield* Effect.tryPromise({
                    try: async () => {
                      await NodeFSP.mkdir(NodePath.dirname(artifactAbsPath), { recursive: true });
                      await NodeFSP.writeFile(artifactAbsPath, reportBody, "utf8");
                      const buf = Buffer.from(reportBody, "utf8");
                      const sha256 = NodeCrypto.createHash("sha256").update(buf).digest("hex");
                      return { sha256, byteSize: buf.byteLength };
                    },
                    catch: (cause) => toServiceError(cause, "execution_failed"),
                  });

                  const artifact = yield* store
                    .createArtifact(
                      {
                        card_id: entry.card.id,
                        agent_id: entry.attempt.agent_id,
                        kind: "report",
                        mime_type: "text/markdown",
                        sha256: written.sha256,
                        byte_size: written.byteSize,
                        storage_path: artifactRelPath,
                        label: `${entry.attempt.category_slug} report`,
                      },
                      actor,
                    )
                    .pipe(Effect.orDie);

                  const artifactSubmission = {
                    artifact_ids: [artifact.id],
                    artifacts: [
                      {
                        artifact_id: artifact.id,
                        kind: "report" as const,
                        mime_type: "text/markdown",
                        sha256: artifact.sha256,
                        byte_size: artifact.byte_size,
                        storage_path: artifactRelPath,
                        label: artifact.label,
                      },
                    ],
                    oracle_command: `verifier:${verifierCategory}`,
                    oracle_exit_code: 0,
                    summary: result.summary,
                    base_dir: projectRoot,
                    require_files_on_disk: true,
                    require_passing_oracle: true,
                  };

                  const gateResult = yield* verifierGate
                    .verify({
                      runId,
                      attemptId: entry.attempt.id,
                      attemptNumber: entry.attempt.attempt_number,
                      card: {
                        id: entry.card.id,
                        display_id: entry.card.display_id ?? null,
                        title: entry.card.title,
                        description: entry.card.description,
                      },
                      authorAgentId: entry.attempt.agent_id,
                      authorSessionId: entry.attempt.session_id,
                      verifierAgentId,
                      verifierSessionId,
                      verifierCategory,
                      runnerKind,
                      provider: params.provider,
                      cwd: projectRoot,
                      deliverable: {
                        kind: "artifact",
                        artifactSubmission,
                        baseDir: projectRoot,
                        requireFilesOnDisk: true,
                        requirePassingOracle: true,
                      },
                    })
                    .pipe(Effect.provideService(WorkerRuntime, workerRuntime), Effect.orDie);

                  yield* insertVerificationRow(sql, gateResult.record).pipe(Effect.orDie);
                  yield* emitEvent({
                    _tag: "orchestrator.verification_updated",
                    verification: gateResult.record,
                  });

                  verificationPassed = gateResult.disposition === "passed";
                  verificationSummary = gateResult.record.summary;
                  failureTrace = gateResult.record.failure_trace;

                  if (verificationPassed && entry.leaseToken !== null) {
                    yield* store
                      .completeCard(
                        {
                          card_id: entry.card.id,
                          agent_id: entry.attempt.agent_id,
                          session_id: entry.attempt.session_id,
                          lease_token: entry.leaseToken,
                          receipt: artifactSubmission,
                          summary: gateResult.record.summary,
                        },
                        actor,
                      )
                      .pipe(Effect.orDie);
                  }
                }

                if (verificationPassed) {
                  const finalAttempt: BatesRunAttempt = {
                    ...verifyingAttempt,
                    status: "succeeded",
                    error_message: null,
                    failure_trace: null,
                    ended_at: DateTime.formatIso(yield* DateTime.now),
                  };
                  yield* insertAttemptRow(sql, finalAttempt).pipe(Effect.orDie);
                  yield* emitEvent({ _tag: "orchestrator.attempt_updated", attempt: finalAttempt });
                } else {
                  yield* recordAttemptFailureAndRelease({
                    runRow,
                    card: entry.card,
                    attempt: verifyingAttempt,
                    leaseToken: entry.leaseToken,
                    priorCardAttempts,
                    result: {
                      ...result,
                      status: "failed",
                      errorMessage: verificationSummary,
                      failureTrace,
                    },
                    actor,
                  });
                }

                yield* updateRunStatus(sql, runId, "running", {
                  spentUsdDelta: result.costUsd,
                }).pipe(Effect.orDie);
              }),
            { concurrency: "unbounded" },
          );

          // Process any staged commits onto the integration branch `bates/integrate/<plan>` (never main).
          const integratedEntries = yield* integrationQueue
            .processAll({
              repoPath: projectRoot,
              runId,
              targetBranch: integrationBranch,
              baseBranch,
              strategy: "merge",
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Staged integration queue error", { cause }).pipe(Effect.as([])),
              ),
            );

          for (const integrated of integratedEntries) {
            yield* upsertIntegrationRow(sql, integrated).pipe(Effect.orDie);
            yield* emitEvent({ _tag: "orchestrator.integration_updated", entry: integrated });
          }

          const midSnapshot = yield* buildSnapshotFromHandle(handle).pipe(Effect.orDie);
          yield* emitEvent({ _tag: "board.snapshot", snapshot: midSnapshot });
        }
      }),
      cleanupCompletedWorktrees,
    );
  });

  const startExecution: BatesOrchestratorServiceShape["startExecution"] = Effect.fn(
    "BatesOrchestratorService.startExecution",
  )(function* (input) {
    const handle = yield* getDbHandle(input.projectRoot);
    const [initialRunRow] = yield* handle.sql<BatesOrchestratorRun>`
      SELECT * FROM orchestrator_runs WHERE id = ${input.runId}
    `.pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));

    if (!initialRunRow) {
      return yield* new BatesOrchestratorServiceError({
        reason: "not_found",
        detail: `Orchestrator run not found: ${input.runId}`,
      });
    }

    if (activeRunFibers.has(input.runId)) {
      return { run: initialRunRow, started: false };
    }

    let runRow = initialRunRow;
    if (runRow.status === "running") {
      const reconciled = yield* reconcileOrphanedRunImpl({
        projectRoot: handle.projectRoot,
        runId: runRow.id,
      });
      runRow = reconciled.run;
    }

    const allCards = yield* handle.store
      .listCards()
      .pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));
    const taggedCards = allCards.filter((c) => cardBelongsToRun(c, runRow.id));
    const targetCards = taggedCards.length > 0 ? taggedCards : allCards;

    const blockingDecisions = yield* findBlockingPendingDecisions(handle, targetCards).pipe(
      Effect.mapError((cause) => toServiceError(cause, "database_error")),
    );
    if (blockingDecisions.length > 0) {
      return yield* new BatesOrchestratorServiceError({
        reason: "conflict",
        detail: `DECISION_APPROVAL_REQUIRED: Cannot start run '${runRow.id}' while ${blockingDecisions.length} pending decision(s) await approval (${blockingDecisions.map((d) => d.id).join(", ")})`,
      });
    }

    yield* Ref.update(pausedRunsRef, (prev) => {
      const next = new Set(prev);
      next.delete(input.runId);
      return next;
    });

    const integrationBranch =
      runRow.integration_branch ??
      (yield* integrationBranchForPlan(runRow.id).pipe(
        Effect.mapError((cause) => toServiceError(cause, "invalid_request")),
      ));
    const baseBranch = input.baseBranch ?? runRow.base_branch ?? "HEAD";
    const runnerKind: WorkerRunnerKind = input.runnerKind ?? "mock_replay";

    const updatedRun =
      (yield* updateRunStatus(handle.sql, runRow.id, "running", { integrationBranch }).pipe(
        Effect.mapError((cause) => toServiceError(cause, "database_error")),
      )) ?? runRow;

    const fiber = yield* executeRunLoop({
      handle,
      runId: runRow.id,
      integrationBranch,
      baseBranch,
      runnerKind,
      provider: input.provider,
      timeoutMs: input.timeoutMs,
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("BatesOrchestratorService run loop failed", { runId: runRow.id, cause }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          activeRunFibers.delete(runRow.id);
        }),
      ),
      Effect.forkIn(serviceScope),
    );

    activeRunFibers.set(runRow.id, fiber);

    if (input.awaitCompletion) {
      yield* Fiber.await(fiber);
      const [afterRow] = yield* handle.sql<BatesOrchestratorRun>`
        SELECT * FROM orchestrator_runs WHERE id = ${input.runId}
      `.pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));
      return { run: afterRow ?? updatedRun, started: true };
    }

    return { run: updatedRun, started: true };
  });

  const pauseExecution: BatesOrchestratorServiceShape["pauseExecution"] = Effect.fn(
    "BatesOrchestratorService.pauseExecution",
  )(function* (input) {
    const handle = yield* getDbHandle(input.projectRoot);
    yield* Ref.update(pausedRunsRef, (prev) => {
      const next = new Set(prev);
      next.add(input.runId);
      return next;
    });

    if (input.cancelActiveWorkers) {
      const active = yield* workerRuntime.listActiveWorkers();
      for (const worker of active) {
        if (worker.runId === input.runId) {
          yield* workerRuntime
            .cancelWorker(worker.sessionId, "Run paused by operator")
            .pipe(Effect.ignore);
        }
      }
    }

    const updated = yield* updateRunStatus(handle.sql, input.runId, "paused").pipe(
      Effect.mapError((cause) => toServiceError(cause, "database_error")),
    );
    if (!updated) {
      return yield* new BatesOrchestratorServiceError({
        reason: "not_found",
        detail: `Orchestrator run not found: ${input.runId}`,
      });
    }
    return updated;
  });

  const abortCard: BatesOrchestratorServiceShape["abortCard"] = Effect.fn(
    "BatesOrchestratorService.abortCard",
  )(function* (input) {
    const handle = yield* getDbHandle(input.projectRoot);
    const active = yield* workerRuntime.listActiveWorkers();
    let aborted = false;
    for (const worker of active) {
      if (worker.cardId === input.cardId) {
        yield* workerRuntime
          .cancelWorker(worker.sessionId, input.reason ?? "Aborted by operator")
          .pipe(Effect.ignore);
        aborted = true;
      }
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updatedAttempts = yield* handle.sql<RunAttemptRow>`
      UPDATE run_attempts
      SET status = 'cancelled',
          error_message = ${input.reason ?? "Aborted by operator"},
          ended_at = ${nowIso}
      WHERE card_id = ${input.cardId} AND status IN ('queued', 'running', 'verifying')
      RETURNING *
    `.pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));

    for (const row of updatedAttempts) {
      aborted = true;
      yield* emitEvent({
        _tag: "orchestrator.attempt_updated",
        attempt: mapRunAttemptRow(row),
      });
    }

    const lease = yield* handle.store
      .getActiveLease(input.cardId)
      .pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));
    if (lease) {
      yield* handle.store
        .releaseLease(
          {
            card_id: input.cardId,
            agent_id: lease.agent_id,
            session_id: lease.session_id,
            lease_token: lease.lease_token,
            force: true,
            reason: input.reason ?? "Aborted by operator",
            target_column: "blocked",
          },
          { actor_type: "user", actor_id: "operator" },
        )
        .pipe(Effect.ignore);
      aborted = true;
    }

    const snapshot = yield* buildSnapshotFromHandle(handle);
    yield* emitEvent({ _tag: "board.snapshot", snapshot });
    return { cardId: input.cardId, aborted };
  });

  const decideReview: BatesOrchestratorServiceShape["decideReview"] = Effect.fn(
    "BatesOrchestratorService.decideReview",
  )(function* (input) {
    const handle = yield* getDbHandle(input.projectRoot);
    const res = yield* handle.store
      .reviewCard(
        {
          card_id: input.cardId,
          decision: input.decision,
          note: input.note,
          release_lease: input.releaseLease,
          expected_version: input.expectedVersion,
        },
        { actor_type: "user", actor_id: input.reviewerId ?? "operator" },
      )
      .pipe(Effect.mapError((cause) => toServiceError(cause, "conflict")));

    const snapshot = yield* buildSnapshotFromHandle(handle);
    yield* emitEvent({ _tag: "board.snapshot", snapshot });
    return res;
  });

  const decidePolicy: BatesOrchestratorServiceShape["decidePolicy"] = Effect.fn(
    "BatesOrchestratorService.decidePolicy",
  )(function* (input) {
    const handle = yield* getDbHandle(input.projectRoot);
    const actor: BatesActorContext = {
      actor_type: "user",
      actor_id: input.actorId ?? "operator",
    };

    const decision =
      input.action === "approve"
        ? yield* handle.store
            .approveDecision(input.decisionId, actor)
            .pipe(Effect.mapError((cause) => toServiceError(cause, "conflict")))
        : yield* Effect.gen(function* () {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            const rows = yield* handle.sql<BatesDecision>`
              UPDATE decisions
              SET status = 'retired', version = version + 1, updated_at = ${nowIso}
              WHERE id = ${input.decisionId}
              RETURNING *
            `;
            const retired = rows[0];
            if (!retired) {
              return yield* new BatesOrchestratorServiceError({
                reason: "not_found",
                detail: `Decision not found: ${input.decisionId}`,
              });
            }
            return retired;
          }).pipe(Effect.mapError((cause) => toServiceError(cause, "database_error")));

    yield* emitEvent({ _tag: "decision.updated", decision });
    const snapshot = yield* buildSnapshotFromHandle(handle);
    yield* emitEvent({ _tag: "board.snapshot", snapshot });
    return decision;
  });

  const subscribeEvents: BatesOrchestratorServiceShape["subscribeEvents"] = () =>
    Stream.fromPubSub(eventsPubSub);

  // Keep unused fs/path bindings referenced cleanly if needed by future extensions; suppress unused lint via void.
  void fs;
  void path;

  return {
    getSnapshot,
    getGraph,
    listDecisions,
    listReleases,
    draftPlan,
    commitPlan,
    startExecution,
    pauseExecution,
    abortCard,
    decideReview,
    decidePolicy,
    reconcileOrphanedRun: reconcileOrphanedRunImpl,
    subscribeEvents,
  } satisfies BatesOrchestratorServiceShape;
});

export class BatesOrchestratorService extends Context.Service<
  BatesOrchestratorService,
  BatesOrchestratorServiceShape
>()("t3/orchestrator/batesOrchestratorService") {
  static readonly makeLayer = (
    options: BatesOrchestratorServiceOptions = {},
  ): Layer.Layer<BatesOrchestratorService, never, FileSystem.FileSystem | Path.Path> => {
    const mockController = createMockReplayController(options.mockReplay);
    const workerLayer = WorkerRuntime.make({
      adapters: [createCliAcpAdapter(), mockController.adapter],
    });

    return Layer.effect(BatesOrchestratorService, makeBatesOrchestratorService(options)).pipe(
      Layer.provide(BatesProjectDatabase.layer),
      Layer.provide(DagScheduler.make({ defaultCategorySlug: "coder" })),
      Layer.provide(VerificationGate.layer),
      Layer.provide(WorktreePool.layer),
      Layer.provide(StagedIntegrationQueue.layer),
      Layer.provide(workerLayer),
    );
  };

  static readonly layer: Layer.Layer<
    BatesOrchestratorService,
    never,
    FileSystem.FileSystem | Path.Path
  > = BatesOrchestratorService.makeLayer();
}
