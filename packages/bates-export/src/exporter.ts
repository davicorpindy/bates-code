// oxlint-disable effecttsgo/node-builtin-import -- Standalone Promise-based board exporter writes deterministic disk artifacts outside an Effect Layer.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type {
  BatesActorContext,
  BatesBoardMeta,
  BatesCard,
  BatesDecision,
  BatesDepartment,
  BatesDependency,
  BatesExportHashRecord,
  BatesRelease,
} from "@t3tools/contracts/bates";
import * as DateTime from "effect/DateTime";
import { stringify as stringifyToml, type TomlTable } from "smol-toml";
import { stringify as stringifyYaml } from "yaml";
import { importBoard } from "./importer.ts";
import { migrateProjectKanban } from "./project-kanban-migrator.ts";
import type { ExportAdapter, ExportFilesResult, ExportStore, ImportResult } from "./types.ts";

export interface CanonicalBoardSnapshot {
  readonly board_meta: BatesBoardMeta | null;
  readonly departments: BatesDepartment[];
  readonly cards: BatesCard[];
  readonly dependencies: BatesDependency[];
  readonly decisions: BatesDecision[];
  readonly releases: BatesRelease[];
}

export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function sha256Hex(content: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

export function sortKeysDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    const input = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(input).sort(compareStrings);
    for (const key of keys) {
      const prop = input[key];
      if (prop !== undefined) {
        sorted[key] = sortKeysDeep(prop);
      }
    }
    return sorted as T;
  }
  return value;
}

function canonicalizeJsonString(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(sortKeysDeep(parsed));
  } catch {
    return raw;
  }
}

function canonicalizeCard(card: BatesCard): BatesCard {
  const canonical: Record<string, unknown> = {
    id: card.id,
    title: card.title,
    description: normalizeLf(card.description),
    column: card.column,
    priority: card.priority,
    rank: card.rank,
    department: card.department,
    repo: card.repo,
    branch: card.branch,
    worktree_path: card.worktree_path,
    pr_url: card.pr_url,
    target_release: card.target_release,
    semver_bump: card.semver_bump,
    version: card.version,
    reclaim_count: card.reclaim_count,
    max_reclaims: card.max_reclaims,
    tags: card.tags,
    metadata_json: canonicalizeJsonString(card.metadata_json),
    ...(card.requires_approval ? { requires_approval: true } : {}),
    created_at: card.created_at,
    updated_at: card.updated_at,
  };

  if (typeof card.completion_summary === "string" && card.completion_summary.trim().length > 0) {
    canonical.completion_summary = normalizeLf(card.completion_summary);
  }
  if (typeof card.started_at === "string" && card.started_at.length > 0) {
    canonical.started_at = card.started_at;
  }
  if (typeof card.completed_at === "string" && card.completed_at.length > 0) {
    canonical.completed_at = card.completed_at;
  }
  if (typeof card.elapsed_ms === "number" && Number.isFinite(card.elapsed_ms)) {
    canonical.elapsed_ms = card.elapsed_ms;
  }
  if (
    typeof card.active_work_ms === "number" &&
    Number.isFinite(card.active_work_ms) &&
    card.active_work_ms > 0
  ) {
    canonical.active_work_ms = card.active_work_ms;
  }
  if (
    typeof card.waiting_ms === "number" &&
    Number.isFinite(card.waiting_ms) &&
    card.waiting_ms > 0
  ) {
    canonical.waiting_ms = card.waiting_ms;
  }

  return sortKeysDeep(canonical) as unknown as BatesCard;
}

function canonicalizeDecision(decision: BatesDecision): BatesDecision {
  return sortKeysDeep({
    ...decision,
    rationale: normalizeLf(decision.rationale),
  });
}

function canonicalizeDepartment(dept: BatesDepartment): BatesDepartment {
  return sortKeysDeep({
    ...dept,
    model_policy_json: canonicalizeJsonString(dept.model_policy_json),
    room_zone_json: canonicalizeJsonString(dept.room_zone_json),
  });
}

function canonicalizeBoardMeta(meta: BatesBoardMeta | null): BatesBoardMeta | null {
  if (meta === null) {
    return null;
  }
  return sortKeysDeep({
    ...meta,
    description: normalizeLf(meta.description),
    config_json: canonicalizeJsonString(meta.config_json),
  });
}

function canonicalizeRelease(release: BatesRelease): BatesRelease {
  return sortKeysDeep({
    ...release,
    theme: normalizeLf(release.theme),
    changelog_md: normalizeLf(release.changelog_md),
  });
}

function toTomlSafe(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== null && item !== undefined)
      .map((item) => toTomlSafe(item));
  }
  if (value !== null && typeof value === "object") {
    const input = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    const keys = Object.keys(input).sort(compareStrings);
    for (const key of keys) {
      const prop = input[key];
      if (prop !== null && prop !== undefined) {
        result[key] = toTomlSafe(prop);
      }
    }
    return result;
  }
  return value;
}

function stringifyCanonicalJson(value: unknown): string {
  return `${normalizeLf(JSON.stringify(sortKeysDeep(value), null, 2))}\n`;
}

function stringifyFrontmatter(frontmatter: Record<string, unknown>, body: string): string {
  const sortedFrontmatter = sortKeysDeep(frontmatter);
  const yamlText = normalizeLf(
    stringifyYaml(sortedFrontmatter, {
      sortMapEntries: (a, b) => compareStrings(String(a.key), String(b.key)),
      lineWidth: 0,
    }),
  );
  const normalizedBody = normalizeLf(body);
  if (normalizedBody.length === 0) {
    return `---\n${yamlText}---\n`;
  }
  return `---\n${yamlText}---\n\n${normalizedBody}\n`;
}

export function formatCardMarkdown(card: BatesCard, dependsOn: ReadonlyArray<string>): string {
  const canonical = canonicalizeCard(card);
  const sortedDeps = [...dependsOn].sort(compareStrings);
  const frontmatter: Record<string, unknown> = {
    branch: canonical.branch,
    column: canonical.column,
    created_at: canonical.created_at,
    department: canonical.department,
    depends_on: sortedDeps,
    id: canonical.id,
    max_reclaims: canonical.max_reclaims,
    metadata_json: canonical.metadata_json,
    ...(canonical.requires_approval ? { requires_approval: true } : {}),
    pr_url: canonical.pr_url,
    priority: canonical.priority,
    rank: canonical.rank,
    reclaim_count: canonical.reclaim_count,
    repo: canonical.repo,
    semver_bump: canonical.semver_bump,
    tags: canonical.tags,
    target_release: canonical.target_release,
    title: canonical.title,
    updated_at: canonical.updated_at,
    version: canonical.version,
    worktree_path: canonical.worktree_path,
  };
  if (canonical.completion_summary !== undefined) {
    frontmatter.completion_summary = canonical.completion_summary;
  }
  if (canonical.started_at !== undefined) {
    frontmatter.started_at = canonical.started_at;
  }
  if (canonical.completed_at !== undefined) {
    frontmatter.completed_at = canonical.completed_at;
  }
  if (canonical.elapsed_ms !== undefined) {
    frontmatter.elapsed_ms = canonical.elapsed_ms;
  }
  if (canonical.active_work_ms !== undefined) {
    frontmatter.active_work_ms = canonical.active_work_ms;
  }
  if (canonical.waiting_ms !== undefined) {
    frontmatter.waiting_ms = canonical.waiting_ms;
  }
  return stringifyFrontmatter(frontmatter, canonical.description);
}

export function formatDecisionMarkdown(decision: BatesDecision): string {
  const canonical = canonicalizeDecision(decision);
  const frontmatter: Record<string, unknown> = {
    approved_at: canonical.approved_at,
    approved_by: canonical.approved_by,
    conflicts_with_id: canonical.conflicts_with_id,
    created_at: canonical.created_at,
    id: canonical.id,
    proposed_by_actor_id: canonical.proposed_by_actor_id,
    proposed_by_actor_type: canonical.proposed_by_actor_type,
    review_after: canonical.review_after,
    rule_key: canonical.rule_key,
    rule_kind: canonical.rule_kind,
    rule_value: canonical.rule_value,
    scope: canonical.scope,
    scope_target: canonical.scope_target,
    source_hash: canonical.source_hash,
    status: canonical.status,
    title: canonical.title,
    updated_at: canonical.updated_at,
    version: canonical.version,
  };
  return stringifyFrontmatter(frontmatter, canonical.rationale);
}

async function removeStaleMarkdownFiles(
  dirPath: string,
  expectedFilenames: ReadonlySet<string>,
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await NodeFSP.readdir(dirPath);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries.sort(compareStrings)) {
    if (entry.endsWith(".md") && !expectedFilenames.has(entry)) {
      await NodeFSP.unlink(NodePath.join(dirPath, entry));
      removed.push(entry);
    }
  }
  return removed;
}

export async function exportBoard(
  store: ExportStore,
  outputDir: string,
): Promise<ExportFilesResult> {
  const [boardMeta, departments, cards, dependencies, decisions, releases] = await Promise.all([
    store.getBoardMeta(),
    store.listDepartments(),
    store.listCards(),
    store.listDependencies(),
    store.listDecisions(),
    store.listReleases(),
  ]);

  const sortedDepartments = departments
    .map(canonicalizeDepartment)
    .sort((a, b) => compareStrings(a.id, b.id));
  const sortedCards = cards.map(canonicalizeCard).sort((a, b) => compareStrings(a.id, b.id));
  const sortedDependencies = [...dependencies]
    .map((dep) => sortKeysDeep(dep))
    .sort(
      (a, b) =>
        compareStrings(a.card_id, b.card_id) || compareStrings(a.depends_on_id, b.depends_on_id),
    );
  const sortedDecisions = decisions
    .map(canonicalizeDecision)
    .sort((a, b) => compareStrings(a.id, b.id));
  const sortedReleases = releases
    .map(canonicalizeRelease)
    .sort((a, b) => compareStrings(a.version, b.version) || compareStrings(a.id, b.id));

  const canonicalBoardMeta = canonicalizeBoardMeta(boardMeta);

  const snapshot: CanonicalBoardSnapshot = sortKeysDeep({
    board_meta: canonicalBoardMeta,
    cards: sortedCards,
    decisions: sortedDecisions,
    departments: sortedDepartments,
    dependencies: sortedDependencies,
    releases: sortedReleases,
  });

  const depsByCard = new Map<string, string[]>();
  for (const dep of sortedDependencies) {
    const existing = depsByCard.get(dep.card_id);
    if (existing !== undefined) {
      existing.push(dep.depends_on_id);
    } else {
      depsByCard.set(dep.card_id, [dep.depends_on_id]);
    }
  }

  const cardsDir = NodePath.join(outputDir, "cards");
  const decisionsDir = NodePath.join(outputDir, "decisions");
  await NodeFSP.mkdir(outputDir, { recursive: true });
  await NodeFSP.mkdir(cardsDir, { recursive: true });
  await NodeFSP.mkdir(decisionsDir, { recursive: true });

  const expectedCardFiles = new Set(sortedCards.map((c) => `${c.id}.md`));
  const expectedDecisionFiles = new Set(sortedDecisions.map((d) => `${d.id}.md`));
  const removedCards = await removeStaleMarkdownFiles(cardsDir, expectedCardFiles);
  const removedDecisions = await removeStaleMarkdownFiles(decisionsDir, expectedDecisionFiles);
  for (const file of removedCards) {
    await store.deleteExportHash(`cards/${file}`);
  }
  for (const file of removedDecisions) {
    await store.deleteExportHash(`decisions/${file}`);
  }

  const fileEntries: Array<{
    relPath: string;
    content: string;
    entityType: BatesExportHashRecord["entity_type"];
    entityId: string | null;
  }> = [];

  const boardEntityId = canonicalBoardMeta?.id ?? null;

  fileEntries.push({
    relPath: "board.json",
    content: stringifyCanonicalJson(snapshot),
    entityType: "board",
    entityId: boardEntityId,
  });

  const tomlTable = toTomlSafe(snapshot) as TomlTable;
  fileEntries.push({
    relPath: "board.toml",
    content: normalizeLf(stringifyToml(tomlTable)),
    entityType: "board",
    entityId: boardEntityId,
  });

  for (const card of sortedCards) {
    const cardDeps = depsByCard.get(card.id) ?? [];
    fileEntries.push({
      relPath: `cards/${card.id}.md`,
      content: formatCardMarkdown(card, cardDeps),
      entityType: "card",
      entityId: card.id,
    });
  }

  for (const decision of sortedDecisions) {
    fileEntries.push({
      relPath: `decisions/${decision.id}.md`,
      content: formatDecisionMarkdown(decision),
      entityType: "decision",
      entityId: decision.id,
    });
  }

  fileEntries.sort((a, b) => compareStrings(a.relPath, b.relPath));

  const updatedAt = canonicalBoardMeta?.updated_at ?? DateTime.formatIso(DateTime.nowUnsafe());
  const hashes: BatesExportHashRecord[] = [];
  const hashManifest: Record<string, string> = {};
  const filesWritten: string[] = [];

  for (const entry of fileEntries) {
    const absPath = NodePath.join(outputDir, entry.relPath);
    const bytes = Buffer.from(entry.content, "utf8");
    await NodeFSP.writeFile(absPath, bytes);
    const digest = sha256Hex(bytes);
    const record: BatesExportHashRecord = {
      rel_path: entry.relPath,
      sha256: digest,
      entity_type: entry.entityType,
      entity_id: entry.entityId,
      updated_at: updatedAt,
    };
    await store.setExportHash(record);
    hashes.push(record);
    hashManifest[entry.relPath] = digest;
    filesWritten.push(entry.relPath);
  }

  const hashesRelPath = ".bates-hashes.json";
  const hashesContent = stringifyCanonicalJson(hashManifest);
  await NodeFSP.writeFile(
    NodePath.join(outputDir, hashesRelPath),
    Buffer.from(hashesContent, "utf8"),
  );
  filesWritten.push(hashesRelPath);
  filesWritten.sort(compareStrings);

  return {
    output_dir: outputDir,
    files_written: filesWritten,
    hashes,
  };
}

export class FileExportAdapter implements ExportAdapter {
  async exportBoard(store: ExportStore, outputDir: string): Promise<ExportFilesResult> {
    return exportBoard(store, outputDir);
  }

  async importBoard(
    store: ExportStore,
    inputDir: string,
    actor: BatesActorContext,
  ): Promise<ImportResult> {
    return importBoard(store, inputDir, actor);
  }

  async migrateProjectKanban(
    store: ExportStore,
    boardJsonPath: string,
    actor: BatesActorContext,
  ): Promise<ImportResult> {
    return migrateProjectKanban(store, boardJsonPath, actor);
  }
}
