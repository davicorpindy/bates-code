import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

export interface BatesMigration {
  readonly id: string;
  readonly description: string;
  readonly sql: string;
}

export const BATES_MIGRATIONS: ReadonlyArray<BatesMigration> = [
  {
    id: "001_init",
    description: "Initial Bates STRICT WAL schema, indexes, and counters",
    sql: `
      CREATE TABLE IF NOT EXISTS counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL CHECK (value >= 0)
      ) STRICT;

      INSERT OR IGNORE INTO counters (name, value) VALUES ('lease_token', 0);

      CREATE TABLE IF NOT EXISTS board_meta (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS departments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        hue TEXT NOT NULL,
        wip_limit INTEGER NOT NULL DEFAULT 1 CHECK (wip_limit >= 0),
        model_policy_json TEXT NOT NULL DEFAULT '{}',
        budget_cap_usd REAL CHECK (budget_cap_usd IS NULL OR budget_cap_usd >= 0),
        room_zone_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS releases (
        id TEXT PRIMARY KEY,
        version TEXT NOT NULL UNIQUE,
        bump TEXT NOT NULL CHECK (bump IN ('patch', 'minor', 'major')),
        theme TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'proposed', 'shipped')),
        changelog_md TEXT NOT NULL DEFAULT '',
        confirmed_by TEXT,
        confirmed_at TEXT,
        tag_name TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        "column" TEXT NOT NULL DEFAULT 'backlog' CHECK ("column" IN ('backlog', 'ready', 'in_progress', 'review', 'blocked', 'done', 'archived')),
        priority TEXT NOT NULL DEFAULT 'P1' CHECK (priority IN ('P0', 'P1', 'P2')),
        rank TEXT NOT NULL DEFAULT 'a0',
        department TEXT,
        repo TEXT,
        branch TEXT,
        worktree_path TEXT,
        pr_url TEXT,
        target_release TEXT,
        semver_bump TEXT NOT NULL DEFAULT 'none' CHECK (semver_bump IN ('none', 'patch', 'minor', 'major')),
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        reclaim_count INTEGER NOT NULL DEFAULT 0 CHECK (reclaim_count >= 0),
        max_reclaims INTEGER NOT NULL DEFAULT 3 CHECK (max_reclaims >= 0),
        tags_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_cards_column_rank ON cards("column", rank);
      CREATE INDEX IF NOT EXISTS idx_cards_department ON cards(department);
      CREATE INDEX IF NOT EXISTS idx_cards_target_release ON cards(target_release);

      CREATE TABLE IF NOT EXISTS card_dependencies (
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        depends_on_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (card_id, depends_on_id),
        CHECK (card_id <> depends_on_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_card_dependencies_depends_on ON card_dependencies(depends_on_id);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
        storage_path TEXT NOT NULL,
        label TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_artifacts_card_id ON artifacts(card_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_artifacts_sha256 ON artifacts(sha256);

      CREATE TABLE IF NOT EXISTS leases (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        lease_token INTEGER NOT NULL UNIQUE CHECK (lease_token >= 1),
        lease_expires_at TEXT NOT NULL,
        last_heartbeat_at TEXT NOT NULL,
        latest_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'expired', 'completed')),
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_leases_expires_at ON leases(lease_expires_at);
      CREATE INDEX IF NOT EXISTS idx_leases_card_status ON leases(card_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_leases_one_active_per_card ON leases(card_id) WHERE status = 'active';

      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        lease_token INTEGER NOT NULL CHECK (lease_token >= 1),
        branch TEXT NOT NULL,
        commit_shas_json TEXT NOT NULL DEFAULT '[]',
        diffstat TEXT NOT NULL DEFAULT '',
        test_command TEXT NOT NULL,
        test_exit_code INTEGER NOT NULL,
        test_output_tail TEXT NOT NULL DEFAULT '',
        artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        verification_mode TEXT NOT NULL CHECK (verification_mode IN ('verified', 'agent_asserted')),
        verification_details_json TEXT,
        verified_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_receipts_card_id ON receipts(card_id, created_at);

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
        actor_id TEXT NOT NULL,
        agent_model TEXT,
        session_id TEXT,
        idempotency_key TEXT,
        before_json TEXT,
        after_json TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_events_seq ON events(seq);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_events_idempotency_key ON events(idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_events_entity ON events(entity_type, entity_id, seq);

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        idempotency_key TEXT PRIMARY KEY,
        tool_name TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        request_hash TEXT,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL CHECK (scope IN ('global', 'repo', 'department', 'model')),
        scope_target TEXT,
        rule_kind TEXT NOT NULL,
        rule_key TEXT NOT NULL,
        rule_value TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'conflict', 'active', 'retired')),
        conflicts_with_id TEXT REFERENCES decisions(id) ON DELETE SET NULL,
        review_after TEXT,
        source_hash TEXT,
        proposed_by_actor_type TEXT NOT NULL CHECK (proposed_by_actor_type IN ('user', 'agent', 'system')),
        proposed_by_actor_id TEXT NOT NULL,
        approved_by TEXT,
        approved_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_decisions_status_scope ON decisions(status, scope, scope_target);
      CREATE INDEX IF NOT EXISTS idx_decisions_rule_key ON decisions(rule_key);

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        department_id TEXT,
        seat_id TEXT,
        avatar_seed TEXT NOT NULL,
        avatar_config_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'working', 'blocked', 'offline')),
        current_card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
        latest_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
        last_seen_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_agents_department ON agents(department_id);

      CREATE TABLE IF NOT EXISTS export_hashes (
        rel_path TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        entity_type TEXT,
        entity_id TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    id: "002_two_way_inbox",
    description:
      "Add lease version/seq tracking and card human-edit sync flags for two-way agent inbox",
    sql: `
      ALTER TABLE cards ADD COLUMN needs_agent_sync INTEGER NOT NULL DEFAULT 0 CHECK (needs_agent_sync IN (0, 1));
      ALTER TABLE cards ADD COLUMN last_human_edit_version INTEGER NOT NULL DEFAULT 0 CHECK (last_human_edit_version >= 0);
      ALTER TABLE cards ADD COLUMN last_human_edit_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_human_edit_seq >= 0);
      ALTER TABLE cards ADD COLUMN last_agent_sync_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_agent_sync_seq >= 0);

      ALTER TABLE leases ADD COLUMN claimed_card_version INTEGER;
      ALTER TABLE leases ADD COLUMN acked_card_version INTEGER;
      ALTER TABLE leases ADD COLUMN claim_seq INTEGER;
      ALTER TABLE leases ADD COLUMN acked_comment_seq INTEGER NOT NULL DEFAULT 0;

      CREATE INDEX IF NOT EXISTS idx_cards_needs_agent_sync ON cards(needs_agent_sync, "column");
    `,
  },
  {
    id: "003_agent_role_harness",
    description: "Add optional role and harness columns to agents table",
    sql: `
      ALTER TABLE agents ADD COLUMN role TEXT CHECK (role IS NULL OR role IN ('pm', 'subagent'));
      ALTER TABLE agents ADD COLUMN harness TEXT;
    `,
  },
  {
    id: "004_timing_summary_gate",
    description:
      "Add card timing/completion_summary columns and card_work_segments table with conservative backfill",
    sql: `
      ALTER TABLE cards ADD COLUMN completion_summary TEXT NOT NULL DEFAULT '';
      ALTER TABLE cards ADD COLUMN started_at TEXT;
      ALTER TABLE cards ADD COLUMN completed_at TEXT;

      CREATE TABLE IF NOT EXISTS card_work_segments (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        lease_token INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('working', 'waiting_input', 'blocked', 'review')),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        note TEXT NOT NULL DEFAULT ''
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_card_work_segments_card ON card_work_segments(card_id, started_at);

      UPDATE cards
      SET started_at = (
        SELECT MIN(l.created_at)
        FROM leases l
        WHERE l.card_id = cards.id
      )
      WHERE "column" IN ('in_progress', 'review', 'blocked', 'done')
        AND started_at IS NULL;

      UPDATE cards
      SET completed_at = COALESCE(
        (SELECT MAX(r.created_at) FROM receipts r WHERE r.card_id = cards.id),
        updated_at
      )
      WHERE "column" = 'done'
        AND completed_at IS NULL;

      INSERT INTO card_work_segments (
        id, card_id, agent_id, session_id, lease_token, kind, started_at, ended_at, note
      )
      SELECT
        'seg_backfill_' || l.id,
        l.card_id,
        l.agent_id,
        l.session_id,
        l.lease_token,
        CASE WHEN c."column" = 'review' THEN 'review' ELSE 'working' END,
        l.created_at,
        NULL,
        'backfilled from active lease'
      FROM leases l
      JOIN cards c ON c.id = l.card_id
      WHERE l.status = 'active'
        AND c."column" IN ('in_progress', 'review');
    `,
  },
  {
    id: "005_receipt_verification_tiers",
    description: "Rebuild receipts table with 4-tier verification_mode CHECK constraint",
    sql: `
      CREATE TABLE receipts_new (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        lease_token INTEGER NOT NULL CHECK (lease_token >= 1),
        branch TEXT NOT NULL,
        commit_shas_json TEXT NOT NULL DEFAULT '[]',
        diffstat TEXT NOT NULL DEFAULT '',
        test_command TEXT NOT NULL,
        test_exit_code INTEGER NOT NULL,
        test_output_tail TEXT NOT NULL DEFAULT '',
        artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        verification_mode TEXT NOT NULL CHECK (verification_mode IN ('verified', 'verified_remote', 'client_attested', 'agent_asserted')),
        verification_details_json TEXT,
        verified_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      INSERT INTO receipts_new (
        id, card_id, agent_id, lease_token, branch,
        commit_shas_json, diffstat, test_command, test_exit_code, test_output_tail,
        artifact_ids_json, verification_mode, verification_details_json, verified_at, created_at
      )
      SELECT
        id, card_id, agent_id, lease_token, branch,
        commit_shas_json, diffstat, test_command, test_exit_code, test_output_tail,
        artifact_ids_json, verification_mode, verification_details_json, verified_at, created_at
      FROM receipts;

      DROP TABLE receipts;
      ALTER TABLE receipts_new RENAME TO receipts;
      CREATE INDEX IF NOT EXISTS idx_receipts_card_id ON receipts(card_id, created_at);
    `,
  },
  {
    id: "006_bates_kanvas_workflow",
    description:
      "Add groups, deterministic display IDs, Kanvas ask interrupt columns, started_by, manual_order, yolo_mode, and task_notes",
    sql: `
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL UNIQUE CHECK (length(prefix) >= 1 AND length(prefix) <= 6),
        color TEXT,
        position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
        next_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_groups_position ON groups(position, id);

      ALTER TABLE cards ADD COLUMN group_id TEXT REFERENCES groups(id) ON DELETE SET NULL;
      ALTER TABLE cards ADD COLUMN display_seq INTEGER CHECK (display_seq IS NULL OR display_seq >= 1);
      ALTER TABLE cards ADD COLUMN display_id TEXT;
      ALTER TABLE cards ADD COLUMN waiting_for_human INTEGER NOT NULL DEFAULT 0 CHECK (waiting_for_human IN (0, 1));
      ALTER TABLE cards ADD COLUMN question_text TEXT;
      ALTER TABLE cards ADD COLUMN asked_at TEXT;
      ALTER TABLE cards ADD COLUMN asked_by TEXT;
      ALTER TABLE cards ADD COLUMN started_by TEXT;
      ALTER TABLE cards ADD COLUMN manual_order INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE cards ADD COLUMN yolo_mode TEXT NOT NULL DEFAULT 'off' CHECK (yolo_mode IN ('off', 'yolo', 'yolo_before'));

      CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_display_id ON cards(display_id) WHERE display_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_cards_group_seq ON cards(group_id, display_seq);
      CREATE INDEX IF NOT EXISTS idx_cards_waiting_human ON cards(waiting_for_human, "column");
      CREATE INDEX IF NOT EXISTS idx_cards_manual_order ON cards(manual_order, id);

      CREATE TABLE IF NOT EXISTS task_notes (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        author_type TEXT NOT NULL CHECK (author_type IN ('user', 'agent', 'system')),
        author_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'question', 'change_request', 'plan', 'summary', 'system')),
        body TEXT NOT NULL,
        attachment_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        edited_at TEXT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_task_notes_card_created ON task_notes(card_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_task_notes_kind ON task_notes(card_id, kind);
    `,
  },
  {
    id: "007_categories_and_orchestrator",
    description:
      "Add card write_scope/category_slug, department category_config_json, and STRICT orchestrator tables",
    sql: `
      ALTER TABLE cards ADD COLUMN write_scope_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE cards ADD COLUMN category_slug TEXT CHECK (
        category_slug IS NULL OR category_slug IN (
          'researcher',
          'architect',
          'coder',
          'ui-designer',
          'qa-verifier',
          'unslop-reviewer',
          'docs-release'
        )
      );
      ALTER TABLE departments ADD COLUMN category_config_json TEXT NOT NULL DEFAULT '{}';

      CREATE INDEX IF NOT EXISTS idx_cards_category_slug ON cards(category_slug);

      CREATE TABLE IF NOT EXISTS orchestrator_runs (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        plan_title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'planned' CHECK (
          status IN ('planned', 'running', 'paused', 'completed', 'failed', 'cancelled')
        ),
        integration_branch TEXT,
        base_branch TEXT,
        max_concurrency INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrency >= 1),
        budget_cap_usd REAL CHECK (budget_cap_usd IS NULL OR budget_cap_usd >= 0),
        spent_usd REAL NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
        metadata_json TEXT NOT NULL DEFAULT '{}',
        started_at TEXT,
        ended_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_orchestrator_runs_status ON orchestrator_runs(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_orchestrator_runs_thread ON orchestrator_runs(thread_id);

      CREATE TABLE IF NOT EXISTS run_attempts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES orchestrator_runs(id) ON DELETE CASCADE,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
        category_slug TEXT NOT NULL CHECK (
          category_slug IN (
            'researcher',
            'architect',
            'coder',
            'ui-designer',
            'qa-verifier',
            'unslop-reviewer',
            'docs-release'
          )
        ),
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        lease_token INTEGER CHECK (lease_token IS NULL OR lease_token >= 1),
        provider_kind TEXT,
        model_tier TEXT NOT NULL CHECK (model_tier IN ('cheap', 'pro')),
        model_id TEXT,
        isolation_mode TEXT NOT NULL CHECK (isolation_mode IN ('read_only', 'git_worktree', 'artifact_only')),
        worktree_path TEXT,
        branch TEXT,
        status TEXT NOT NULL DEFAULT 'queued' CHECK (
          status IN ('queued', 'running', 'verifying', 'succeeded', 'failed', 'cancelled', 'escalated')
        ),
        error_message TEXT,
        failure_trace TEXT,
        cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
        input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_run_attempts_run_card_num ON run_attempts(run_id, card_id, attempt_number);
      CREATE INDEX IF NOT EXISTS idx_run_attempts_card_status ON run_attempts(card_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_run_attempts_run_status ON run_attempts(run_id, status);

      CREATE TABLE IF NOT EXISTS verification_records (
        id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES orchestrator_runs(id) ON DELETE SET NULL,
        attempt_id TEXT REFERENCES run_attempts(id) ON DELETE SET NULL,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        receipt_id TEXT REFERENCES receipts(id) ON DELETE SET NULL,
        verifier_agent_id TEXT NOT NULL,
        verifier_session_id TEXT NOT NULL,
        verifier_category TEXT NOT NULL CHECK (
          verifier_category IN (
            'researcher',
            'architect',
            'coder',
            'ui-designer',
            'qa-verifier',
            'unslop-reviewer',
            'docs-release'
          )
        ),
        oracle_kind TEXT NOT NULL CHECK (oracle_kind IN ('git_commit', 'artifact', 'command_suite', 'composite')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'passed', 'failed', 'errored')),
        command TEXT,
        exit_code INTEGER,
        summary TEXT NOT NULL DEFAULT '',
        failure_trace TEXT,
        checked_artifacts_json TEXT NOT NULL DEFAULT '[]',
        verified_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_verification_records_card ON verification_records(card_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_verification_records_attempt ON verification_records(attempt_id);
      CREATE INDEX IF NOT EXISTS idx_verification_records_status ON verification_records(status, created_at);

      CREATE TABLE IF NOT EXISTS integration_queue (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES orchestrator_runs(id) ON DELETE CASCADE,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        attempt_id TEXT REFERENCES run_attempts(id) ON DELETE SET NULL,
        source_branch TEXT NOT NULL,
        target_branch TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        queue_position INTEGER NOT NULL CHECK (queue_position >= 0),
        status TEXT NOT NULL DEFAULT 'queued' CHECK (
          status IN ('queued', 'rebasing', 'verifying', 'merged', 'conflict', 'failed', 'skipped')
        ),
        merged_sha TEXT,
        conflict_files_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        enqueued_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        merged_at TEXT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_queue_run_pos ON integration_queue(run_id, queue_position);
      CREATE INDEX IF NOT EXISTS idx_integration_queue_run_status ON integration_queue(run_id, status, queue_position);
      CREATE INDEX IF NOT EXISTS idx_integration_queue_card ON integration_queue(card_id, enqueued_at);
    `,
  },
];

export class BatesBackupError extends Schema.TaggedError<BatesBackupError>()("BatesBackupError", {
  dbPath: Schema.String,
  backupPath: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.backupPath === undefined
      ? `Failed to create pre-migration backup for ${this.dbPath}`
      : `Failed to write pre-migration backup at ${this.backupPath} for ${this.dbPath}`;
  }
}

export interface ApplyBatesMigrationsOptions {
  readonly dbPath?: string | undefined;
  readonly migrations?: ReadonlyArray<BatesMigration> | undefined;
  readonly skipBackup?: boolean | undefined;
}

export interface BatesPendingMigrationCheck {
  readonly hasExistingObjects: boolean;
  readonly appliedIds: ReadonlySet<string>;
  readonly pendingMigrations: ReadonlyArray<BatesMigration>;
}

function hasSqlTokens(statement: string): boolean {
  let i = 0;
  while (i < statement.length) {
    const ch = statement[i]!;
    const next = statement[i + 1];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      const nl = statement.indexOf("\n", i + 2);
      if (nl === -1) return false;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = statement.indexOf("*/", i + 2);
      if (close === -1) return false;
      i = close + 2;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Split multi-statement SQL scripts into single prepared statements while
 * preserving semicolons inside string literals, quoted identifiers, and comments.
 */
export function splitSqlStatements(sql: string): ReadonlyArray<string> {
  const statements: Array<string> = [];
  let start = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingleQuote) {
      if (ch === "'" && next === "'") {
        i++;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (inDoubleQuote) {
      if (ch === '"' && next === '"') {
        i++;
      } else if (ch === '"') {
        inDoubleQuote = false;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i++;
    } else if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
    } else if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === '"') {
      inDoubleQuote = true;
    } else if (ch === ";") {
      const statement = sql.slice(start, i).trim();
      if (hasSqlTokens(statement)) statements.push(statement);
      start = i + 1;
    }
  }

  const tail = sql.slice(start).trim();
  if (hasSqlTokens(tail)) statements.push(tail);
  return statements;
}

function formatSafeUtcTimestamp(now: DateTime.Utc): string {
  return DateTime.formatIso(now)
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

function sanitizeFilenameSegment(segment: string): string {
  const sanitized = segment.replace(/[^A-Za-z0-9_.-]/g, "_");
  return sanitized.length > 0 ? sanitized : "migration";
}

function isFileDatabasePath(dbPath: string | undefined): dbPath is string {
  return dbPath !== undefined && dbPath !== ":memory:" && !dbPath.startsWith("file:");
}

const configureBatesSqliteConnection = Effect.fn("BatesMigrations.configureSqliteConnection")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
  },
);

export const checkBatesPendingMigrations = Effect.fn("BatesMigrations.checkPendingMigrations")(
  function* (
    migrations: ReadonlyArray<BatesMigration> = BATES_MIGRATIONS,
  ): Effect.fn.Return<BatesPendingMigrationCheck, SqlError.SqlError, SqlClient.SqlClient> {
    const sql = yield* SqlClient.SqlClient;
    const objects = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM sqlite_master
    `;
    const hasExistingObjects = (objects[0]?.count ?? 0) > 0;

    const ledgerTable = yield* sql<{ readonly present: number }>`
      SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'
    `;
    if (ledgerTable[0]?.present !== 1) {
      return {
        hasExistingObjects,
        appliedIds: new Set<string>(),
        pendingMigrations: [...migrations],
      };
    }

    const appliedRows = yield* sql<{ readonly id: string }>`
      SELECT id FROM schema_migrations
    `;
    const appliedIds = new Set(appliedRows.map((row) => row.id));
    return {
      hasExistingObjects,
      appliedIds,
      pendingMigrations: migrations.filter((migration) => !appliedIds.has(migration.id)),
    };
  },
);

const checkpointWalForBackup = Effect.fn("BatesMigrations.checkpointWalForBackup")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const walInfo = yield* fs.stat(`${dbPath}-wal`).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  if (!walInfo || walInfo.type !== "File" || ByteSize.toBigInt(walInfo.size) <= 0n) {
    return;
  }
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 500;`;
    yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })), Effect.ignore);
});

/**
 * Copy an existing non-empty SQLite database file to `<dirname(dbPath)>/backups/`
 * before pending migrations run. Returns the backup path, or `null` when skipped.
 */
export const backupBatesDatabaseBeforeMigrations = Effect.fn(
  "BatesMigrations.backupBeforeMigrations",
)(function* (
  dbPath: string,
  pendingIds: ReadonlyArray<string>,
): Effect.fn.Return<string | null, BatesBackupError, FileSystem.FileSystem | Path.Path> {
  if (!isFileDatabasePath(dbPath) || pendingIds.length === 0) {
    return null;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const stat = yield* fs.stat(dbPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError((cause) => new BatesBackupError({ dbPath, cause })),
  );
  if (!stat || stat.type !== "File" || ByteSize.toBigInt(stat.size) <= 0n) {
    return null;
  }

  yield* checkpointWalForBackup(dbPath).pipe(
    Effect.mapError((cause) => new BatesBackupError({ dbPath, cause })),
  );

  const backupsDir = path.join(path.dirname(dbPath), "backups");
  yield* fs
    .makeDirectory(backupsDir, { recursive: true })
    .pipe(Effect.mapError((cause) => new BatesBackupError({ dbPath, cause })));

  const ext = path.extname(dbPath);
  const baseName = path.basename(dbPath, ext);
  const firstPendingId = sanitizeFilenameSegment(pendingIds[0] ?? "migration");
  const timestamp = formatSafeUtcTimestamp(yield* DateTime.now);
  const prefix = `${baseName}-pre-${firstPendingId}-${timestamp}`;

  for (let attempt = 0; attempt <= 100; attempt++) {
    const suffix = attempt === 0 ? "" : `-${String(attempt)}`;
    const backupPath = path.join(backupsDir, `${prefix}${suffix}.db`);
    const written = yield* fs.stream(dbPath).pipe(
      Stream.run(fs.sink(backupPath, { flag: "wx" })),
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists" && attempt < 100,
        () => Effect.succeed(false),
      ),
      Effect.mapError((cause) => new BatesBackupError({ dbPath, backupPath, cause })),
    );
    if (written) {
      return backupPath;
    }
  }

  return yield* new BatesBackupError({ dbPath });
});

/**
 * Apply pending Bates SQLite migrations against the active `SqlClient` without
 * performing disk backup (used internally after `BatesProjectDatabase` preflight).
 */
export const applyBatesMigrationsOnConnection = Effect.fn("BatesMigrations.applyOnConnection")(
  function* (
    migrations: ReadonlyArray<BatesMigration> = BATES_MIGRATIONS,
  ): Effect.fn.Return<ReadonlyArray<string>, SqlError.SqlError, SqlClient.SqlClient> {
    const sql = yield* SqlClient.SqlClient;
    yield* configureBatesSqliteConnection();

    yield* sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT;
    `;

    const applied: Array<string> = [];
    for (const migration of migrations) {
      const existing = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present FROM schema_migrations WHERE id = ${migration.id}
      `;
      if (existing[0]?.present === 1) {
        continue;
      }

      const statements = splitSqlStatements(migration.sql);
      const appliedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const statement of statements) {
            yield* sql.unsafe(statement);
          }
          yield* sql`
            INSERT INTO schema_migrations (id, applied_at) VALUES (${migration.id}, ${appliedAt})
          `;
        }),
      );
      applied.push(migration.id);
    }

    return applied;
  },
);

/**
 * Apply all pending Bates SQLite schema migrations idempotently, creating a
 * pre-migration backup snapshot first when `options.dbPath` points to an
 * existing non-empty database with pending migrations.
 */
export const applyBatesMigrations = Effect.fn("BatesMigrations.apply")(function* (
  options?: ApplyBatesMigrationsOptions,
): Effect.fn.Return<
  ReadonlyArray<string>,
  SqlError.SqlError | BatesBackupError,
  SqlClient.SqlClient | FileSystem.FileSystem | Path.Path
> {
  const sql = yield* SqlClient.SqlClient;
  const migrations = options?.migrations ?? BATES_MIGRATIONS;
  const dbPath = options?.dbPath;

  const { hasExistingObjects, pendingMigrations } = yield* checkBatesPendingMigrations(migrations);
  if (
    !options?.skipBackup &&
    isFileDatabasePath(dbPath) &&
    pendingMigrations.length > 0 &&
    hasExistingObjects
  ) {
    yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`.pipe(Effect.ignore);
    yield* backupBatesDatabaseBeforeMigrations(
      dbPath,
      pendingMigrations.map((migration) => migration.id),
    );
  }

  return yield* applyBatesMigrationsOnConnection(migrations);
});
