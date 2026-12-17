// oxlint-disable effecttsgo/node-builtin-import -- Standalone Promise-based migrator reads a legacy JSON file from disk outside an Effect Layer.
import * as NodeFSP from "node:fs/promises";
import {
  BatesReleaseBump,
  BatesReleaseStatus,
  BatesSemverBump,
  type BatesActorContext,
  type BatesColumn,
  type BatesPriority,
  type BatesReleaseStatus as BatesReleaseStatusType,
} from "@t3tools/contracts/bates";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { compareStrings, sortKeysDeep } from "./exporter.ts";
import { exportValidationError, type ExportStore, type ImportResult } from "./types.ts";

const PROJECT_KANBAN_COLUMN_MAP = {
  parked: "backlog",
  todo: "ready",
  in_progress: "in_progress",
  blocked: "blocked",
  in_review: "review",
  done: "done",
} as const satisfies Record<string, BatesColumn>;

const ProjectKanbanColumnSchema = Schema.Literals([
  "parked",
  "todo",
  "in_progress",
  "blocked",
  "in_review",
  "done",
]);

const ProjectKanbanPrioritySchema = Schema.Literals(["P0", "P1", "P2"]);
const StringOrStringArraySchema = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const NonEmptyString = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0 || "Expected non-empty string"),
);

const ProjectKanbanCardSchema = Schema.Struct({
  id: NonEmptyString,
  title: NonEmptyString,
  column: ProjectKanbanColumnSchema,
  priority: Schema.optional(ProjectKanbanPrioritySchema),
  track: Schema.optional(Schema.NullOr(Schema.String)),
  owner: Schema.optional(Schema.NullOr(Schema.String)),
  model_tier: Schema.optional(Schema.NullOr(Schema.String)),
  review_status: Schema.optional(Schema.NullOr(Schema.String)),
  operator_decision: Schema.optional(Schema.NullOr(Schema.String)),
  operator_decision_at: Schema.optional(Schema.NullOr(Schema.String)),
  operator_note: Schema.optional(Schema.NullOr(Schema.String)),
  worktree: Schema.optional(Schema.NullOr(Schema.String)),
  commit: Schema.optional(Schema.NullOr(Schema.String)),
  depends_on: Schema.optional(Schema.Array(NonEmptyString)),
  target_version: Schema.optional(Schema.NullOr(Schema.String)),
  semver_bump: Schema.optional(BatesSemverBump),
  parallel_group: Schema.optional(Schema.NullOr(Schema.String)),
  deliverables: Schema.optional(Schema.NullOr(StringOrStringArraySchema)),
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  notes: Schema.optional(Schema.NullOr(StringOrStringArraySchema)),
  acceptance_criteria: Schema.optional(Schema.NullOr(StringOrStringArraySchema)),
  review_comments: Schema.optional(
    Schema.NullOr(Schema.Union([Schema.Array(Schema.Unknown), Schema.String])),
  ),
});

const ReleaseTrainMilestoneSchema = Schema.Struct({
  version: NonEmptyString,
  bump: Schema.optional(BatesReleaseBump),
  theme: Schema.optional(Schema.String),
  status: Schema.optional(BatesReleaseStatus),
  cards: Schema.optional(Schema.Array(Schema.String)),
});

const ProjectKanbanBoardSchema = Schema.Struct({
  project: NonEmptyString,
  snapshot_date: Schema.optional(Schema.String),
  updated_at: Schema.optional(Schema.String),
  decisions: Schema.optional(Schema.Array(Schema.String)),
  agent_policy: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  versioning: Schema.optional(
    Schema.Struct({
      current_main_version: Schema.optional(Schema.String),
      next_active_version: Schema.optional(Schema.String),
      policy: Schema.optional(Schema.String),
      release_train: Schema.optional(Schema.Array(ReleaseTrainMilestoneSchema)),
    }),
  ),
  columns: Schema.optional(Schema.Array(Schema.Unknown)),
  cards: Schema.optional(Schema.Array(ProjectKanbanCardSchema)),
});

type ProjectKanbanCard = typeof ProjectKanbanCardSchema.Type;
type ProjectKanbanBoard = typeof ProjectKanbanBoardSchema.Type;

const decodeProjectKanbanBoard = Schema.decodeUnknownExit(ProjectKanbanBoardSchema, {
  onExcessProperty: "ignore",
});

const DEPARTMENT_PALETTE = [
  "#2bb3a3",
  "#3b82f6",
  "#8b5cf6",
  "#f59e0b",
  "#ec4899",
  "#10b981",
  "#06b6d4",
  "#f97316",
  "#ef4444",
  "#6366f1",
] as const;

function deterministicDepartmentHue(track: string): string {
  let hash = 2166136261;
  for (let i = 0; i < track.length; i += 1) {
    hash ^= track.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % DEPARTMENT_PALETTE.length;
  return DEPARTMENT_PALETTE[index] ?? "#2bb3a3";
}

function formatDepartmentName(track: string): string {
  const words = track
    .trim()
    .split(/[-_\s]+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) {
    return track;
  }
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

function formatListSection(
  heading: string,
  value: string | ReadonlyArray<string> | null | undefined,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => item.trim()).filter((item) => item.length > 0);
    if (items.length === 0) {
      return null;
    }
    return `## ${heading}\n${items.map((item) => `- ${item}`).join("\n")}`;
  }
  const trimmed = (value as string).trim();
  if (trimmed.length === 0) {
    return null;
  }
  return `## ${heading}\n${trimmed}`;
}

function buildCardDescription(card: ProjectKanbanCard): string {
  const sections: string[] = [];
  const summary = card.summary?.trim();
  if (summary && summary.length > 0) {
    sections.push(summary);
  }
  const deliverables = formatListSection("Deliverables", card.deliverables);
  if (deliverables !== null) sections.push(deliverables);
  const criteria = formatListSection("Acceptance Criteria", card.acceptance_criteria);
  if (criteria !== null) sections.push(criteria);
  const notes = formatListSection("Notes", card.notes);
  if (notes !== null) sections.push(notes);
  return sections.join("\n\n");
}

function buildCardTags(card: ProjectKanbanCard): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  const addTag = (tag: string | null | undefined) => {
    if (!tag) return;
    const trimmed = tag.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      tags.push(trimmed);
    }
  };

  if (card.model_tier && card.model_tier.trim().length > 0) {
    addTag(`tier:${card.model_tier.trim()}`);
  }
  if (card.parallel_group && card.parallel_group.trim().length > 0) {
    addTag(`wave:${card.parallel_group.trim()}`);
  }
  if (card.operator_decision && card.operator_decision.trim().length > 0) {
    addTag(`gate:${card.operator_decision.trim()}`);
  }
  return tags;
}

function buildCardMetadataJson(card: ProjectKanbanCard): string {
  const metadata = sortKeysDeep({
    acceptance_criteria: card.acceptance_criteria ?? null,
    commit: card.commit ?? null,
    deliverables: card.deliverables ?? null,
    model_tier: card.model_tier ?? null,
    notes: card.notes ?? null,
    operator_decision: card.operator_decision ?? null,
    operator_decision_at: card.operator_decision_at ?? null,
    operator_note: card.operator_note ?? null,
    owner: card.owner ?? null,
    parallel_group: card.parallel_group ?? null,
    review_comments: card.review_comments ?? null,
    review_status: card.review_status ?? null,
    source: "project-kanban",
    worktree: card.worktree ?? null,
  });
  return JSON.stringify(metadata);
}

function deriveDecisionTitle(text: string, index: number): string {
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    return `Project Decision ${index + 1}`;
  }
  if (firstLine.length <= 80) {
    return firstLine;
  }
  return `${firstLine.slice(0, 77).trimEnd()}...`;
}

function buildDepartmentPolicyJson(board: ProjectKanbanBoard): string {
  if (!board.agent_policy) {
    return "{}";
  }
  return JSON.stringify(sortKeysDeep(board.agent_policy));
}

export async function migrateProjectKanbanData(
  store: ExportStore,
  boardData: unknown,
  actor: BatesActorContext,
): Promise<ImportResult> {
  const parsed = decodeProjectKanbanBoard(boardData);
  if (!Exit.isSuccess(parsed)) {
    throw exportValidationError("Invalid /project-kanban board.json payload");
  }

  const board = parsed.value;
  const boardCards = board.cards ?? [];
  const boardDecisions = board.decisions ?? [];
  let importedCards = 0;
  let importedDecisions = 0;
  let importedReleases = 0;
  let importedDepartments = 0;

  await store.upsertBoardMeta(
    {
      id: "default",
      name: board.project,
      description: `Migrated from /project-kanban (${board.project})`,
      config_json: JSON.stringify(
        sortKeysDeep({
          agent_policy: board.agent_policy ?? {},
          snapshot_date: board.snapshot_date ?? null,
          source: "project-kanban",
          updated_at: board.updated_at ?? null,
          versioning: board.versioning ?? {},
        }),
      ),
    },
    actor,
  );

  const trackSet = new Set<string>();
  for (const card of boardCards) {
    const track = card.track?.trim();
    if (track && track.length > 0) {
      trackSet.add(track);
    }
  }
  const distinctTracks = [...trackSet].sort(compareStrings);
  const deptPolicyJson = buildDepartmentPolicyJson(board);
  const defaultWipLimit =
    typeof board.agent_policy?.wip_limit === "number" &&
    Number.isInteger(board.agent_policy.wip_limit) &&
    board.agent_policy.wip_limit >= 0
      ? board.agent_policy.wip_limit
      : 4;

  for (let idx = 0; idx < distinctTracks.length; idx += 1) {
    const track = distinctTracks[idx];
    if (!track) continue;
    const roomZone = sortKeysDeep({
      floor_style: "studio_concrete",
      height: 8,
      sign_label: track.toUpperCase(),
      width: 10,
      x: (idx % 4) * 10,
      y: Math.floor(idx / 4) * 8,
    });

    await store.upsertDepartment(
      {
        id: track,
        name: formatDepartmentName(track),
        hue: deterministicDepartmentHue(track),
        wip_limit: defaultWipLimit,
        model_policy_json: deptPolicyJson,
        budget_cap_usd: null,
        room_zone_json: JSON.stringify(roomZone),
      },
      actor,
    );
    importedDepartments += 1;
  }

  const releaseTrain = board.versioning?.release_train ?? [];
  for (const milestone of releaseTrain) {
    const releaseId = `rel_${milestone.version}`;
    const status: BatesReleaseStatusType = milestone.status ?? "planned";
    const cardsList = milestone.cards ?? [];
    const changelogMd =
      cardsList.length > 0 ? cardsList.map((cardId) => `- ${cardId}`).join("\n") : "";
    const bump = milestone.bump ?? "patch";
    const theme = milestone.theme ?? "";

    const existingRelease = await store.getRelease(releaseId);
    if (existingRelease === null) {
      await store.createRelease(
        {
          id: releaseId,
          version: milestone.version,
          bump,
          theme,
          status,
          changelog_md: changelogMd,
          confirmed_by: status === "shipped" ? actor.actor_id : null,
          confirmed_at: null,
          tag_name: status === "shipped" ? `v${milestone.version}` : null,
        },
        actor,
      );
    } else {
      await store.updateRelease(
        {
          id: releaseId,
          version: milestone.version,
          bump,
          theme,
          status,
          changelog_md: changelogMd,
        },
        actor,
      );
    }
    importedReleases += 1;
  }

  for (let idx = 0; idx < boardDecisions.length; idx += 1) {
    const rawDecision = boardDecisions[idx];
    if (rawDecision === undefined) continue;
    const text = rawDecision.trim();
    if (text.length === 0) continue;

    const seqLabel = String(idx + 1).padStart(3, "0");
    const decisionId = `pk_dec_${seqLabel}`;
    const existingDecision = await store.getDecision(decisionId);
    if (existingDecision === null) {
      const proposed = await store.proposeDecision(
        {
          id: decisionId,
          title: deriveDecisionTitle(text, idx),
          rationale: text,
          scope: "global",
          scope_target: null,
          rule_kind: "project_decision",
          rule_key: `project-kanban:decision:${seqLabel}`,
          rule_value: text,
        },
        actor,
      );
      await store.updateDecision(
        {
          id: proposed.decision.id,
          expected_version: proposed.decision.version,
          status: "active",
          approved_by: actor.actor_id,
          approved_at: proposed.decision.created_at,
        },
        actor,
      );
      importedDecisions += 1;
    }
  }

  const pendingDependencies: Array<{ card_id: string; depends_on_id: string }> = [];

  for (let idx = 0; idx < boardCards.length; idx += 1) {
    const pkCard = boardCards[idx];
    if (!pkCard) continue;
    const column: BatesColumn = PROJECT_KANBAN_COLUMN_MAP[pkCard.column];
    const priority: BatesPriority = pkCard.priority ?? "P1";
    const rank = `a${String(idx).padStart(4, "0")}`;
    const department = pkCard.track && pkCard.track.trim().length > 0 ? pkCard.track.trim() : null;
    const targetRelease =
      pkCard.target_version && pkCard.target_version.trim().length > 0
        ? pkCard.target_version.trim()
        : null;
    const description = buildCardDescription(pkCard);
    const tags = buildCardTags(pkCard);
    const metadataJson = buildCardMetadataJson(pkCard);

    const existingCard = await store.getCard(pkCard.id);
    if (existingCard === null) {
      await store.createCard(
        {
          id: pkCard.id,
          title: pkCard.title,
          description,
          column,
          priority,
          rank,
          department,
          repo: null,
          branch: null,
          worktree_path: pkCard.worktree ?? null,
          pr_url: null,
          target_release: targetRelease,
          semver_bump: pkCard.semver_bump ?? "none",
          tags,
          metadata_json: metadataJson,
        },
        actor,
      );
      importedCards += 1;
    }

    for (const depId of pkCard.depends_on ?? []) {
      pendingDependencies.push({ card_id: pkCard.id, depends_on_id: depId });
    }
  }

  pendingDependencies.sort(
    (a, b) =>
      compareStrings(a.card_id, b.card_id) || compareStrings(a.depends_on_id, b.depends_on_id),
  );
  const existingDeps = await store.listDependencies();
  const existingDepKeys = new Set(
    existingDeps.map((dep) => `${dep.card_id}\0${dep.depends_on_id}`),
  );
  for (const edge of pendingDependencies) {
    const key = `${edge.card_id}\0${edge.depends_on_id}`;
    if (!existingDepKeys.has(key)) {
      await store.addDependency(edge, actor);
      existingDepKeys.add(key);
    }
  }

  return {
    imported_cards: importedCards,
    imported_decisions: importedDecisions,
    imported_releases: importedReleases,
    imported_departments: importedDepartments,
    drifts: [],
  };
}

export async function migrateProjectKanban(
  store: ExportStore,
  boardJsonPath: string,
  actor: BatesActorContext,
): Promise<ImportResult> {
  const raw = await NodeFSP.readFile(boardJsonPath, "utf8");
  let boardData: unknown;
  try {
    boardData = JSON.parse(raw);
  } catch (error) {
    throw exportValidationError(`Failed to parse JSON from ${boardJsonPath}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  return migrateProjectKanbanData(store, boardData, actor);
}
