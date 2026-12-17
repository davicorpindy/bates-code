import type {
  BatesActorContext,
  BatesArtifact,
  BatesBoardMeta,
  BatesCard,
  BatesColumn,
  BatesDecision,
  BatesDecisionScope,
  BatesDecisionStatus,
  BatesDepartment,
  BatesDependency,
  BatesEntityType,
  BatesEvent,
  BatesExportHashRecord,
  BatesGroup,
  BatesKanvasState,
  BatesLease,
  BatesPriority,
  BatesReceipt,
  BatesRelease,
  BatesReleaseBump,
  BatesReleaseStatus,
  BatesSemverBump,
  BatesTaskNote,
  BatesTaskNoteKind,
  BatesYoloMode,
} from "@t3tools/contracts/bates";
import * as Schema from "effect/Schema";

export const BatesExportErrorCodeSchema = Schema.Literals([
  "VALIDATION_ERROR",
  "DRIFT_DETECTED",
  "NOT_FOUND",
]);
export type BatesExportErrorCode = typeof BatesExportErrorCodeSchema.Type;

export class BatesExportError extends Schema.TaggedError<BatesExportError>()("BatesExportError", {
  code: BatesExportErrorCodeSchema,
  reason: Schema.String,
  details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
}) {
  override get message(): string {
    return this.reason;
  }
}

const isExportError = Schema.is(BatesExportError);

export function isBatesExportError(error: unknown): error is BatesExportError {
  return isExportError(error);
}

export function exportValidationError(
  reason: string,
  details?: Record<string, unknown>,
): BatesExportError {
  return new BatesExportError({
    code: "VALIDATION_ERROR",
    reason,
    ...(details !== undefined ? { details } : {}),
  });
}

export const COLUMN_TO_KANVAS_STATE: Readonly<
  Record<BatesColumn, BatesKanvasState | "blocked" | "archived">
> = {
  backlog: "proposed",
  ready: "todo",
  in_progress: "doing",
  review: "review",
  blocked: "blocked",
  done: "done",
  archived: "archived",
};

export const KANVAS_STATE_TO_COLUMN: Readonly<Record<BatesKanvasState, BatesColumn>> = {
  proposed: "backlog",
  todo: "ready",
  doing: "in_progress",
  review: "review",
  done: "done",
};

export function computeDerivedBlocked(
  column: BatesColumn,
  blockedBy: ReadonlyArray<string>,
): boolean {
  if (column === "done" || column === "archived") {
    return false;
  }
  return column === "blocked" || blockedBy.length > 0;
}

export function formatDisplayId(prefix: string, seq: number): string {
  const padded = String(seq).padStart(2, "0");
  return `${prefix.toUpperCase()}-${padded}`;
}

export type ImportDriftReason = "modified_on_disk" | "missing_on_disk" | "schema_error";

export interface ImportDriftItem {
  readonly rel_path: string;
  readonly entity_type: BatesEntityType;
  readonly entity_id: string | null;
  readonly expected_sha256: string | null;
  readonly actual_sha256: string | null;
  readonly reason: ImportDriftReason;
}

export interface ExportFilesResult {
  readonly output_dir: string;
  readonly files_written: ReadonlyArray<string>;
  readonly hashes: ReadonlyArray<BatesExportHashRecord>;
}

export interface ImportResult {
  readonly imported_cards: number;
  readonly imported_decisions: number;
  readonly imported_releases: number;
  readonly imported_departments: number;
  readonly drifts: ReadonlyArray<ImportDriftItem>;
}

export interface UpsertBoardMetaInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly description?: string | undefined;
  readonly config_json?: string | undefined;
}

export interface UpsertDepartmentInput {
  readonly id: string;
  readonly name: string;
  readonly hue: string;
  readonly wip_limit?: number | undefined;
  readonly model_policy_json?: string | undefined;
  readonly budget_cap_usd?: number | null | undefined;
  readonly room_zone_json?: string | undefined;
}

export interface CreateCardInput {
  readonly id?: string | undefined;
  readonly title: string;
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
  readonly metadata_json?: string | undefined;
  readonly requires_approval?: boolean | undefined;
  readonly group_id?: string | null | undefined;
  readonly display_seq?: number | null | undefined;
  readonly display_id?: string | null | undefined;
  readonly started_by?: string | null | undefined;
  readonly manual_order?: number | undefined;
  readonly yolo_mode?: BatesYoloMode | undefined;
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
  readonly metadata_json?: string | undefined;
  readonly requires_approval?: boolean | undefined;
  readonly group_id?: string | null | undefined;
  readonly started_by?: string | null | undefined;
  readonly manual_order?: number | undefined;
}

export interface ProposeDecisionInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly rationale: string;
  readonly scope: BatesDecisionScope;
  readonly scope_target?: string | null | undefined;
  readonly rule_kind: string;
  readonly rule_key: string;
  readonly rule_value: string;
  readonly review_after?: string | null | undefined;
  readonly source_hash?: string | null | undefined;
}

export interface UpdateDecisionInput {
  readonly id: string;
  readonly expected_version: number;
  readonly title?: string | undefined;
  readonly rationale?: string | undefined;
  readonly status?: BatesDecisionStatus | undefined;
  readonly conflicts_with_id?: string | null | undefined;
  readonly review_after?: string | null | undefined;
  readonly source_hash?: string | null | undefined;
  readonly approved_by?: string | null | undefined;
  readonly approved_at?: string | null | undefined;
}

export interface CreateReleaseInput {
  readonly id?: string | undefined;
  readonly version: string;
  readonly bump: BatesReleaseBump;
  readonly theme?: string | undefined;
  readonly status?: BatesReleaseStatus | undefined;
  readonly changelog_md?: string | undefined;
  readonly confirmed_by?: string | null | undefined;
  readonly confirmed_at?: string | null | undefined;
  readonly tag_name?: string | null | undefined;
}

export interface UpdateReleaseInput {
  readonly id: string;
  readonly version?: string | undefined;
  readonly bump?: BatesReleaseBump | undefined;
  readonly theme?: string | undefined;
  readonly status?: BatesReleaseStatus | undefined;
  readonly changelog_md?: string | undefined;
  readonly confirmed_by?: string | null | undefined;
  readonly confirmed_at?: string | null | undefined;
  readonly tag_name?: string | null | undefined;
}

export interface CreateGroupInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly prefix: string;
  readonly color?: string | null | undefined;
  readonly position?: number | undefined;
}

export interface UpdateGroupInput {
  readonly id: string;
  readonly name?: string | undefined;
  readonly color?: string | null | undefined;
  readonly position?: number | undefined;
}

export interface CreateTaskNoteInput {
  readonly card_id: string;
  readonly kind?: BatesTaskNoteKind | undefined;
  readonly body: string;
  readonly attachment_ids?: ReadonlyArray<string> | undefined;
}

export interface AskHumanInput {
  readonly card_id: string;
  readonly question: string;
  readonly asked_by?: string | undefined;
}

export interface SetYoloModeInput {
  readonly card_id: string;
  readonly yolo_mode: BatesYoloMode;
}

export interface ReorderGroupCardsInput {
  readonly group_id: string;
  readonly card_ids: ReadonlyArray<string>;
}

export interface ExportStore {
  getBoardMeta(): Promise<BatesBoardMeta | null>;
  upsertBoardMeta(
    input: UpsertBoardMetaInput,
    actor: BatesActorContext,
  ): Promise<{ readonly board_meta: BatesBoardMeta }>;
  listDepartments(): Promise<ReadonlyArray<BatesDepartment>>;
  getDepartment(id: string): Promise<BatesDepartment | null>;
  upsertDepartment(
    input: UpsertDepartmentInput,
    actor: BatesActorContext,
  ): Promise<{ readonly department: BatesDepartment }>;
  listCards(filter?: {
    readonly group_id?: string | null | undefined;
  }): Promise<ReadonlyArray<BatesCard>>;
  getCard(id: string): Promise<BatesCard | null>;
  getCardOrThrow(id: string): Promise<BatesCard>;
  createCard(
    input: CreateCardInput,
    actor: BatesActorContext,
  ): Promise<{ readonly card: BatesCard }>;
  updateCard(
    input: UpdateCardInput,
    actor: BatesActorContext,
  ): Promise<{ readonly card: BatesCard }>;
  listDependencies(): Promise<ReadonlyArray<BatesDependency>>;
  addDependency(
    edge: { readonly card_id: string; readonly depends_on_id: string },
    actor: BatesActorContext,
  ): Promise<unknown>;
  removeDependency(
    cardId: string,
    dependsOnId: string,
    actor: BatesActorContext,
  ): Promise<{ readonly removed: boolean }>;
  listDecisions(): Promise<ReadonlyArray<BatesDecision>>;
  getDecision(id: string): Promise<BatesDecision | null>;
  proposeDecision(
    input: ProposeDecisionInput,
    actor: BatesActorContext,
  ): Promise<{ readonly decision: BatesDecision }>;
  updateDecision(
    input: UpdateDecisionInput,
    actor: BatesActorContext,
  ): Promise<{ readonly decision: BatesDecision }>;
  listReleases(): Promise<ReadonlyArray<BatesRelease>>;
  getRelease(id: string): Promise<BatesRelease | null>;
  createRelease(
    input: CreateReleaseInput,
    actor: BatesActorContext,
  ): Promise<{ readonly release: BatesRelease }>;
  updateRelease(
    input: UpdateReleaseInput,
    actor: BatesActorContext,
  ): Promise<{ readonly release: BatesRelease }>;
  listArtifacts(): Promise<ReadonlyArray<BatesArtifact>>;
  getArtifact(id: string): Promise<BatesArtifact | null>;
  getActiveLease(cardId: string): Promise<BatesLease | null>;
  listReceipts(cardId?: string): Promise<ReadonlyArray<BatesReceipt>>;
  listEvents(filter?: {
    readonly entity_type?: BatesEntityType | undefined;
    readonly event_type?: string | undefined;
  }): Promise<ReadonlyArray<BatesEvent>>;
  getExportHash(relPath: string): Promise<BatesExportHashRecord | null>;
  setExportHash(record: BatesExportHashRecord): Promise<void>;
  deleteExportHash(relPath: string): Promise<void>;
  listGroups?(): Promise<ReadonlyArray<BatesGroup>>;
  getGroup?(id: string): Promise<BatesGroup | null>;
  createGroup?(
    input: CreateGroupInput,
    actor: BatesActorContext,
  ): Promise<{ readonly group: BatesGroup }>;
  updateGroup?(
    input: UpdateGroupInput,
    actor: BatesActorContext,
  ): Promise<{ readonly group: BatesGroup }>;
  reorderGroupCards?(input: ReorderGroupCardsInput, actor: BatesActorContext): Promise<unknown>;
  proposeTask?(
    input: CreateCardInput,
    actor: BatesActorContext,
  ): Promise<{ readonly card: BatesCard }>;
  listTaskNotes?(cardId: string): Promise<ReadonlyArray<BatesTaskNote>>;
  createTaskNote?(
    input: CreateTaskNoteInput,
    actor: BatesActorContext,
  ): Promise<{ readonly note: BatesTaskNote }>;
  askHuman?(
    input: AskHumanInput,
    actor: BatesActorContext,
  ): Promise<{ readonly note: BatesTaskNote; readonly card: BatesCard }>;
  setYoloMode?(input: SetYoloModeInput, actor: BatesActorContext): Promise<unknown>;
  preserveImportedCardSummaryAndTiming?(
    card: BatesCard,
    isNewCard: boolean,
    actor: BatesActorContext,
  ): void;
  preserveImportedCardMetadata?(
    cardId: string,
    fields: {
      readonly createdAt?: string | undefined;
      readonly startedAt?: string | null | undefined;
      readonly startedBy?: string | null | undefined;
      readonly waitingForHuman?: boolean | undefined;
      readonly questionText?: string | null | undefined;
      readonly askedAt?: string | null | undefined;
      readonly askedBy?: string | null | undefined;
    },
  ): void;
  preserveImportedNoteMetadata?(
    noteId: string,
    fields: {
      readonly at: string;
      readonly by: string;
      readonly edited?: string | undefined;
    },
  ): void;
  resolveArtifactsDir?(): string | undefined;
}

export interface ExportAdapter {
  exportBoard(store: ExportStore, outputDir: string): Promise<ExportFilesResult>;
  importBoard(
    store: ExportStore,
    inputDir: string,
    actor: BatesActorContext,
  ): Promise<ImportResult>;
  migrateProjectKanban(
    store: ExportStore,
    boardJsonPath: string,
    actor: BatesActorContext,
  ): Promise<ImportResult>;
}
