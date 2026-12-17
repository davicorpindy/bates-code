// oxlint-disable effecttsgo/node-builtin-import -- Standalone Promise-based board importer reads disk artifacts outside an Effect Layer.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  BatesBoardMeta,
  BatesCard,
  BatesDecision,
  BatesDepartment,
  BatesRelease,
  BatesSha256,
  type BatesActorContext,
  type BatesExportHashRecord,
} from "@t3tools/contracts/bates";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";
import { compareStrings, normalizeLf, sha256Hex } from "./exporter.ts";
import type { ExportStore, ImportDriftItem, ImportResult } from "./types.ts";

const HashManifestSchema = Schema.Record(Schema.String, BatesSha256);

const BoardJsonImportSchema = Schema.Struct({
  board_meta: Schema.optional(Schema.NullOr(BatesBoardMeta)),
  departments: Schema.optional(Schema.Array(BatesDepartment)),
  releases: Schema.optional(Schema.Array(BatesRelease)),
});

const NonEmptyStringSchema = Schema.String.check(
  Schema.makeFilter((value: string) => value.trim().length > 0 || "Expected non-empty string"),
);
const DependsOnSchema = Schema.Array(NonEmptyStringSchema);

const decodeHashManifest = Schema.decodeUnknownExit(HashManifestSchema);
const decodeBoardJsonImport = Schema.decodeUnknownExit(BoardJsonImportSchema);
const decodeDependsOn = Schema.decodeUnknownExit(DependsOnSchema);
const decodeCard = Schema.decodeUnknownExit(BatesCard);
const decodeDecision = Schema.decodeUnknownExit(BatesDecision);

interface ParsedMarkdownDocument {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
}

function parseMarkdownFrontmatter(rawText: string): ParsedMarkdownDocument | null {
  const content = normalizeLf(rawText);
  if (!content.startsWith("---\n")) {
    return null;
  }

  const rest = content.slice(4);
  let yamlSlice: string;
  let bodySlice: string;

  if (rest.startsWith("---\n")) {
    yamlSlice = "";
    bodySlice = rest.slice(4);
  } else if (rest === "---") {
    yamlSlice = "";
    bodySlice = "";
  } else {
    const closeNewlineIdx = rest.indexOf("\n---\n");
    if (closeNewlineIdx !== -1) {
      yamlSlice = rest.slice(0, closeNewlineIdx);
      bodySlice = rest.slice(closeNewlineIdx + 5);
    } else if (rest.endsWith("\n---")) {
      yamlSlice = rest.slice(0, rest.length - 4);
      bodySlice = "";
    } else {
      return null;
    }
  }

  let parsedYaml: unknown;
  try {
    parsedYaml = yamlSlice.length === 0 ? {} : parseYaml(yamlSlice);
  } catch {
    return null;
  }

  if (parsedYaml === null) {
    parsedYaml = {};
  }
  if (typeof parsedYaml !== "object" || Array.isArray(parsedYaml)) {
    return null;
  }

  let body = bodySlice;
  if (body.startsWith("\n")) {
    body = body.slice(1);
  }
  if (body.endsWith("\n")) {
    body = body.slice(0, -1);
  }

  return {
    frontmatter: parsedYaml as Record<string, unknown>,
    body,
  };
}

async function readManifestHashes(inputDir: string): Promise<Map<string, string>> {
  let raw: string | undefined;
  for (const filename of [".bates-hashes.json", ".bureauhaus-hashes.json"]) {
    try {
      raw = await NodeFSP.readFile(NodePath.join(inputDir, filename), "utf8");
      break;
    } catch {
      // Try next manifest name
    }
  }
  if (raw === undefined) {
    return new Map();
  }

  try {
    const json: unknown = JSON.parse(raw);
    const exit = decodeHashManifest(json);
    if (!Exit.isSuccess(exit)) {
      return new Map();
    }
    return new Map(Object.entries(exit.value));
  } catch {
    return new Map();
  }
}

async function listSortedMarkdownFiles(dirPath: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await NodeFSP.readdir(dirPath);
  } catch {
    return [];
  }
  return entries.filter((name) => name.endsWith(".md")).sort(compareStrings);
}

async function recordDriftDecision(
  store: ExportStore,
  actor: BatesActorContext,
  drift: ImportDriftItem,
): Promise<void> {
  const summaryReason =
    drift.reason === "modified_on_disk"
      ? `Disk file ${drift.rel_path} was modified outside Bates (expected sha256 ${drift.expected_sha256}, actual sha256 ${drift.actual_sha256}).`
      : `Disk file ${drift.rel_path} failed schema validation (${drift.reason}).`;

  await store.proposeDecision(
    {
      title: `Import drift detected: ${drift.rel_path}`,
      rationale: `${summaryReason} Import aborted for this entity to avoid silently clobbering state.`,
      scope: "repo",
      scope_target: drift.rel_path,
      rule_kind: "import_drift",
      rule_key: `import_drift:${drift.rel_path}`,
      rule_value: JSON.stringify({
        rel_path: drift.rel_path,
        entity_type: drift.entity_type,
        entity_id: drift.entity_id,
        expected_sha256: drift.expected_sha256,
        actual_sha256: drift.actual_sha256,
        reason: drift.reason,
      }),
      source_hash: drift.actual_sha256,
    },
    actor,
  );
}

function stemFromMarkdownFilename(fileName: string): string {
  return fileName.endsWith(".md") ? fileName.slice(0, -3) : fileName;
}

function extractEntityId(parsed: ParsedMarkdownDocument | null, fallbackId: string): string {
  const idVal = parsed?.frontmatter.id;
  if (typeof idVal === "string" && idVal.length > 0) {
    return idVal;
  }
  return fallbackId;
}

async function resolveExpectedHash(
  store: ExportStore,
  manifestHashes: ReadonlyMap<string, string>,
  relPath: string,
): Promise<string | null> {
  const dbHash = await store.getExportHash(relPath);
  if (dbHash !== null) {
    return dbHash.sha256;
  }
  return manifestHashes.get(relPath) ?? null;
}

export async function importBoard(
  store: ExportStore,
  inputDir: string,
  actor: BatesActorContext,
): Promise<ImportResult> {
  const manifestHashes = await readManifestHashes(inputDir);
  const drifts: ImportDriftItem[] = [];
  let importedCards = 0;
  let importedDecisions = 0;
  let importedReleases = 0;
  let importedDepartments = 0;

  const boardJsonRelPath = "board.json";
  const boardJsonAbsPath = NodePath.join(inputDir, boardJsonRelPath);
  let boardJsonBytes: Buffer | null = null;
  try {
    boardJsonBytes = await NodeFSP.readFile(boardJsonAbsPath);
  } catch {
    boardJsonBytes = null;
  }

  if (boardJsonBytes !== null) {
    const actualSha256 = sha256Hex(boardJsonBytes);
    const expectedSha256 = await resolveExpectedHash(store, manifestHashes, boardJsonRelPath);

    if (expectedSha256 !== null && actualSha256 !== expectedSha256) {
      const drift: ImportDriftItem = {
        rel_path: boardJsonRelPath,
        entity_type: "board",
        entity_id: null,
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256,
        reason: "modified_on_disk",
      };
      drifts.push(drift);
      await recordDriftDecision(store, actor, drift);
    } else {
      let parsedJson: unknown = null;
      let validBoardJson = false;
      try {
        parsedJson = JSON.parse(boardJsonBytes.toString("utf8"));
        validBoardJson = true;
      } catch {
        validBoardJson = false;
      }

      const validated = validBoardJson ? decodeBoardJsonImport(parsedJson) : null;

      if (validated === null || !Exit.isSuccess(validated)) {
        const drift: ImportDriftItem = {
          rel_path: boardJsonRelPath,
          entity_type: "board",
          entity_id: null,
          expected_sha256: expectedSha256,
          actual_sha256: actualSha256,
          reason: "schema_error",
        };
        drifts.push(drift);
        await recordDriftDecision(store, actor, drift);
      } else {
        const data = validated.value;
        if (data.board_meta !== undefined && data.board_meta !== null) {
          const existingMeta = await store.getBoardMeta();
          if (existingMeta === null || expectedSha256 === null) {
            await store.upsertBoardMeta(
              {
                id: data.board_meta.id,
                name: data.board_meta.name,
                description: data.board_meta.description,
                config_json: data.board_meta.config_json,
              },
              actor,
            );
          }
        }

        const departments = [...(data.departments ?? [])].sort((a, b) =>
          compareStrings(a.id, b.id),
        );
        for (const dept of departments) {
          const existingDept = await store.getDepartment(dept.id);
          if (existingDept === null || expectedSha256 === null) {
            await store.upsertDepartment(
              {
                id: dept.id,
                name: dept.name,
                hue: dept.hue,
                wip_limit: dept.wip_limit,
                model_policy_json: dept.model_policy_json,
                budget_cap_usd: dept.budget_cap_usd,
                room_zone_json: dept.room_zone_json,
              },
              actor,
            );
            importedDepartments += 1;
          }
        }

        const releases = [...(data.releases ?? [])].sort(
          (a, b) => compareStrings(a.version, b.version) || compareStrings(a.id, b.id),
        );
        for (const release of releases) {
          const existingRelease = await store.getRelease(release.id);
          if (existingRelease === null) {
            await store.createRelease(
              {
                id: release.id,
                version: release.version,
                bump: release.bump,
                theme: release.theme,
                status: release.status,
                changelog_md: release.changelog_md,
                confirmed_by: release.confirmed_by,
                confirmed_at: release.confirmed_at,
                tag_name: release.tag_name,
              },
              actor,
            );
            importedReleases += 1;
          } else if (expectedSha256 === null) {
            await store.updateRelease(
              {
                id: release.id,
                version: release.version,
                bump: release.bump,
                theme: release.theme,
                status: release.status,
                changelog_md: release.changelog_md,
                confirmed_by: release.confirmed_by,
                confirmed_at: release.confirmed_at,
                tag_name: release.tag_name,
              },
              actor,
            );
            importedReleases += 1;
          }
        }

        const hashRecord: BatesExportHashRecord = {
          rel_path: boardJsonRelPath,
          sha256: actualSha256,
          entity_type: "board",
          entity_id: data.board_meta?.id ?? null,
          updated_at: data.board_meta?.updated_at ?? DateTime.formatIso(DateTime.nowUnsafe()),
        };
        await store.setExportHash(hashRecord);
      }
    }
  }

  const cardsDir = NodePath.join(inputDir, "cards");
  const cardFiles = await listSortedMarkdownFiles(cardsDir);
  const pendingDependencies: Array<{ card_id: string; depends_on_id: string }> = [];

  for (const fileName of cardFiles) {
    const relPath = `cards/${fileName}`;
    const absPath = NodePath.join(cardsDir, fileName);
    const rawBytes = await NodeFSP.readFile(absPath);
    const actualSha256 = sha256Hex(rawBytes);
    const expectedSha256 = await resolveExpectedHash(store, manifestHashes, relPath);
    const parsedDoc = parseMarkdownFrontmatter(rawBytes.toString("utf8"));
    const fallbackId = stemFromMarkdownFilename(fileName);
    const entityId = extractEntityId(parsedDoc, fallbackId);

    if (expectedSha256 !== null && actualSha256 !== expectedSha256) {
      const drift: ImportDriftItem = {
        rel_path: relPath,
        entity_type: "card",
        entity_id: entityId,
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256,
        reason: "modified_on_disk",
      };
      drifts.push(drift);
      await recordDriftDecision(store, actor, drift);
      continue;
    }

    if (parsedDoc === null) {
      const drift: ImportDriftItem = {
        rel_path: relPath,
        entity_type: "card",
        entity_id: entityId,
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256,
        reason: "schema_error",
      };
      drifts.push(drift);
      await recordDriftDecision(store, actor, drift);
      continue;
    }

    const { depends_on: rawDependsOn, ...cardFields } = parsedDoc.frontmatter;
    const depsExit = rawDependsOn === undefined ? null : decodeDependsOn(rawDependsOn);
    const depsOk = depsExit === null || Exit.isSuccess(depsExit);
    const depsList = depsExit !== null && Exit.isSuccess(depsExit) ? depsExit.value : [];

    const cardExit = decodeCard({
      ...cardFields,
      description: parsedDoc.body,
    });

    if (!depsOk || !Exit.isSuccess(cardExit)) {
      const drift: ImportDriftItem = {
        rel_path: relPath,
        entity_type: "card",
        entity_id: entityId,
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256,
        reason: "schema_error",
      };
      drifts.push(drift);
      await recordDriftDecision(store, actor, drift);
      continue;
    }

    const card = cardExit.value;
    const dependsOn = [...depsList].sort(compareStrings);
    const existingCard = await store.getCard(card.id);

    if (existingCard === null) {
      await store.createCard(
        {
          id: card.id,
          title: card.title,
          description: card.description,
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
          max_reclaims: card.max_reclaims,
          tags: card.tags,
          metadata_json: card.metadata_json,
          ...(card.requires_approval && card.column !== "done" ? { requires_approval: true } : {}),
        },
        actor,
      );
      store.preserveImportedCardSummaryAndTiming?.(card, true, actor);
      importedCards += 1;
    } else if (expectedSha256 === null) {
      await store.updateCard(
        {
          id: card.id,
          expected_version: existingCard.version,
          title: card.title,
          description: card.description,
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
          max_reclaims: card.max_reclaims,
          tags: card.tags,
          metadata_json: card.metadata_json,
          ...(card.requires_approval ? { requires_approval: true } : {}),
        },
        actor,
      );
      store.preserveImportedCardSummaryAndTiming?.(card, false, actor);
      importedCards += 1;
    }

    for (const depId of dependsOn) {
      pendingDependencies.push({ card_id: card.id, depends_on_id: depId });
    }

    await store.setExportHash({
      rel_path: relPath,
      sha256: actualSha256,
      entity_type: "card",
      entity_id: card.id,
      updated_at: card.updated_at,
    });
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

  const decisionsDir = NodePath.join(inputDir, "decisions");
  const decisionFiles = await listSortedMarkdownFiles(decisionsDir);

  for (const fileName of decisionFiles) {
    const relPath = `decisions/${fileName}`;
    const absPath = NodePath.join(decisionsDir, fileName);
    const rawBytes = await NodeFSP.readFile(absPath);
    const actualSha256 = sha256Hex(rawBytes);
    const expectedSha256 = await resolveExpectedHash(store, manifestHashes, relPath);
    const parsedDoc = parseMarkdownFrontmatter(rawBytes.toString("utf8"));
    const fallbackId = stemFromMarkdownFilename(fileName);
    const entityId = extractEntityId(parsedDoc, fallbackId);

    if (expectedSha256 !== null && actualSha256 !== expectedSha256) {
      const drift: ImportDriftItem = {
        rel_path: relPath,
        entity_type: "decision",
        entity_id: entityId,
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256,
        reason: "modified_on_disk",
      };
      drifts.push(drift);
      await recordDriftDecision(store, actor, drift);
      continue;
    }

    if (parsedDoc === null) {
      const drift: ImportDriftItem = {
        rel_path: relPath,
        entity_type: "decision",
        entity_id: entityId,
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256,
        reason: "schema_error",
      };
      drifts.push(drift);
      await recordDriftDecision(store, actor, drift);
      continue;
    }

    const decisionExit = decodeDecision({
      ...parsedDoc.frontmatter,
      rationale: parsedDoc.body,
    });

    if (!Exit.isSuccess(decisionExit)) {
      const drift: ImportDriftItem = {
        rel_path: relPath,
        entity_type: "decision",
        entity_id: entityId,
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256,
        reason: "schema_error",
      };
      drifts.push(drift);
      await recordDriftDecision(store, actor, drift);
      continue;
    }

    const decision = decisionExit.value;
    const existingDecision = await store.getDecision(decision.id);

    if (existingDecision === null) {
      const proposeActor: BatesActorContext = {
        actor_type: decision.proposed_by_actor_type,
        actor_id: decision.proposed_by_actor_id,
      };
      const proposed = await store.proposeDecision(
        {
          id: decision.id,
          title: decision.title,
          rationale: decision.rationale,
          scope: decision.scope,
          scope_target: decision.scope_target,
          rule_kind: decision.rule_kind,
          rule_key: decision.rule_key,
          rule_value: decision.rule_value,
          review_after: decision.review_after,
          source_hash: decision.source_hash,
        },
        proposeActor,
      );

      if (
        decision.status !== proposed.decision.status ||
        decision.approved_by !== proposed.decision.approved_by ||
        decision.approved_at !== proposed.decision.approved_at ||
        decision.conflicts_with_id !== proposed.decision.conflicts_with_id
      ) {
        await store.updateDecision(
          {
            id: decision.id,
            expected_version: proposed.decision.version,
            status: decision.status,
            conflicts_with_id: decision.conflicts_with_id,
            review_after: decision.review_after,
            source_hash: decision.source_hash,
            approved_by: decision.approved_by,
            approved_at: decision.approved_at,
          },
          actor,
        );
      }
      importedDecisions += 1;
    } else if (expectedSha256 === null) {
      await store.updateDecision(
        {
          id: decision.id,
          expected_version: existingDecision.version,
          title: decision.title,
          rationale: decision.rationale,
          status: decision.status,
          conflicts_with_id: decision.conflicts_with_id,
          review_after: decision.review_after,
          source_hash: decision.source_hash,
          approved_by: decision.approved_by,
          approved_at: decision.approved_at,
        },
        actor,
      );
      importedDecisions += 1;
    }

    await store.setExportHash({
      rel_path: relPath,
      sha256: actualSha256,
      entity_type: "decision",
      entity_id: decision.id,
      updated_at: decision.updated_at,
    });
  }

  return {
    imported_cards: importedCards,
    imported_decisions: importedDecisions,
    imported_releases: importedReleases,
    imported_departments: importedDepartments,
    drifts,
  };
}
