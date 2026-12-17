import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import {
  applyBatesMigrations,
  backupBatesDatabaseBeforeMigrations,
  BATES_MIGRATIONS,
  type BatesMigration,
  splitSqlStatements,
} from "./BatesMigrations.ts";
import {
  BatesProjectDatabase,
  BatesProjectDatabaseError,
  layerFromPath,
  layerFromProjectRoot,
  layerMemory,
  resolveBatesDatabasePath,
} from "./BatesProjectDatabase.ts";

const EXPECTED_DOMAIN_TABLES = [
  "agents",
  "artifacts",
  "board_meta",
  "card_dependencies",
  "card_work_segments",
  "cards",
  "counters",
  "decisions",
  "departments",
  "events",
  "export_hashes",
  "groups",
  "idempotency_keys",
  "integration_queue",
  "leases",
  "orchestrator_runs",
  "receipts",
  "releases",
  "run_attempts",
  "task_notes",
  "verification_records",
] as const;

const NOW = "2026-12-17T16:00:00.000Z";

describe("BatesMigrations & BatesProjectDatabase", () => {
  it("splits multi-statement SQL scripts without breaking string literals or comments", () => {
    const statements = splitSqlStatements(`
      -- leading ; comment
      CREATE TABLE example (
        id TEXT PRIMARY KEY,
        note TEXT NOT NULL DEFAULT 'a;b''c;d',
        "col;name" INTEGER NOT NULL
      ) STRICT;
      /* block ; comment */
      INSERT INTO example (id, "col;name") VALUES ('1', 42);
      -- trailing comment without SQL
    `);

    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("DEFAULT 'a;b''c;d'");
    expect(statements[0]).toContain('"col;name"');
    expect(statements[1]).toContain("INSERT INTO example (id, \"col;name\") VALUES ('1', 42)");
  });

  it.effect(
    "creates all 21 STRICT domain tables + schema_migrations and enforces STRICT/CHECK/FK rules on fresh DB",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "bates-proj-fresh-" });
        const expectedDbPath = resolveBatesDatabasePath(path, projectRoot);
        expect(expectedDbPath).toBe(path.join(projectRoot, ".bates", "bates.db"));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          const journalMode = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
          const foreignKeys = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
          const busyTimeout = yield* sql<{ readonly timeout: number }>`PRAGMA busy_timeout`;
          expect(journalMode[0]?.journal_mode.toLowerCase()).toBe("wal");
          expect(foreignKeys[0]?.foreign_keys).toBe(1);
          expect(busyTimeout[0]?.timeout).toBe(5000);

          const tableList = yield* sql<{
            readonly name: string;
            readonly type: string;
            readonly strict: number;
          }>`
            SELECT name, type, strict FROM pragma_table_list
            WHERE schema = 'main' AND name NOT LIKE 'sqlite_%'
            ORDER BY name
          `;
          const tableNames = tableList.filter((t) => t.type === "table").map((t) => t.name);
          expect(tableNames).toEqual([...EXPECTED_DOMAIN_TABLES, "schema_migrations"].sort());
          expect(tableList.filter((t) => t.type === "table").every((t) => t.strict === 1)).toBe(
            true,
          );

          const applied = yield* sql<{ readonly id: string }>`
            SELECT id FROM schema_migrations ORDER BY id
          `;
          expect(applied.map((row) => row.id)).toEqual(BATES_MIGRATIONS.map((m) => m.id));

          const counters = yield* sql<{ readonly name: string; readonly value: number }>`
            SELECT name, value FROM counters
          `;
          expect(counters).toEqual([{ name: "lease_token", value: 0 }]);

          // STRICT type enforcement rejects wrong storage class on INTEGER column
          const strictExit = yield* Effect.exit(
            sql`
              INSERT INTO orchestrator_runs (
                id, plan_title, max_concurrency, created_at, updated_at
              ) VALUES ('run_bad', 'Bad', 'not-an-integer', ${NOW}, ${NOW})
            `,
          );
          assert.isTrue(Exit.isFailure(strictExit));

          // CHECK constraint rejects unknown category_slug
          const checkExit = yield* Effect.exit(
            sql`
              INSERT INTO cards (
                id, title, category_slug, created_at, updated_at
              ) VALUES ('card_bad_cat', 'Bad category', 'wizard', ${NOW}, ${NOW})
            `,
          );
          assert.isTrue(Exit.isFailure(checkExit));

          // Valid 007 inserts work with FK integrity across orchestrator tables
          yield* sql`
            INSERT INTO cards (
              id, title, category_slug, write_scope_json, created_at, updated_at
            ) VALUES (
              'card_01',
              'Contracts',
              'architect',
              '["packages/contracts/**"]',
              ${NOW},
              ${NOW}
            )
          `;
          yield* sql`
            INSERT INTO orchestrator_runs (
              id, thread_id, plan_title, goal, status, integration_branch, base_branch,
              max_concurrency, budget_cap_usd, spent_usd, started_at, created_at, updated_at
            ) VALUES (
              'run_01', 'thread_01', 'Wave 1', 'Foundation', 'running',
              'bates/integrate/wave-1', 'main', 3, 25.0, 0.5, ${NOW}, ${NOW}, ${NOW}
            )
          `;
          yield* sql`
            INSERT INTO run_attempts (
              id, run_id, card_id, attempt_number, category_slug, agent_id, session_id,
              lease_token, provider_kind, model_tier, model_id, isolation_mode,
              status, cost_usd, input_tokens, output_tokens, started_at, created_at
            ) VALUES (
              'att_01', 'run_01', 'card_01', 1, 'architect', 'architect-found-02', 'sess_01',
              1, 'codex', 'pro', 'gpt-5', 'git_worktree', 'running', 0.5, 100, 50, ${NOW}, ${NOW}
            )
          `;
          yield* sql`
            INSERT INTO verification_records (
              id, run_id, attempt_id, card_id, verifier_agent_id, verifier_session_id,
              verifier_category, oracle_kind, status, summary, checked_artifacts_json, created_at
            ) VALUES (
              'ver_01', 'run_01', 'att_01', 'card_01', 'qa-verifier-01', 'sess_ver_01',
              'qa-verifier', 'git_commit', 'passed', 'Green', '[]', ${NOW}
            )
          `;
          yield* sql`
            INSERT INTO integration_queue (
              id, run_id, card_id, attempt_id, source_branch, target_branch, commit_sha,
              queue_position, status, enqueued_at, updated_at
            ) VALUES (
              'iq_01', 'run_01', 'card_01', 'att_01', 'feat/found-02', 'bates/integrate/wave-1',
              'abc1234', 0, 'queued', ${NOW}, ${NOW}
            )
          `;

          // Foreign key rejects run_attempts pointing at nonexistent card
          const fkExit = yield* Effect.exit(
            sql`
              INSERT INTO run_attempts (
                id, run_id, card_id, attempt_number, category_slug, agent_id, session_id,
                model_tier, isolation_mode, started_at, created_at
              ) VALUES (
                'att_bad_fk', 'run_01', 'missing_card', 2, 'coder', 'coder-01', 'sess_02',
                'cheap', 'git_worktree', ${NOW}, ${NOW}
              )
            `,
          );
          assert.isTrue(Exit.isFailure(fkExit));
        }).pipe(Effect.provide(layerFromProjectRoot(projectRoot)));

        // No pre-migration backup is created for a brand new empty database
        expect(yield* fs.exists(expectedDbPath)).toBe(true);
        expect(yield* fs.exists(path.join(projectRoot, ".bates", "backups"))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "backs up an existing v1.3.1 (006-era) DB including WAL data before applying 007 without data loss, and stays idempotent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "bates-proj-upgrade-" });
        const batesDir = path.join(projectRoot, ".bates");
        const dbPath = resolveBatesDatabasePath(path, projectRoot);
        const backupsDir = path.join(batesDir, "backups");
        const pre007Migrations = BATES_MIGRATIONS.slice(0, 6);

        // Seed a 006-era database without 007
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO groups (id, name, prefix, color, position, next_seq, created_at, updated_at)
            VALUES ('grp_found', 'Foundation', 'FOUND', '#60a5fa', 0, 3, ${NOW}, ${NOW})
          `;
          yield* sql`
            INSERT INTO departments (id, name, hue, wip_limit, model_policy_json, room_zone_json, created_at)
            VALUES ('dept_core', 'Core', '#38bdf8', 2, '{}', '{}', ${NOW})
          `;
          yield* sql`
            INSERT INTO cards (
              id, title, description, "column", priority, rank, department, group_id, display_seq, display_id,
              created_at, updated_at
            ) VALUES (
              'card_pre_007', 'Existing v1.3.1 card', 'Preserve across upgrade', 'in_progress', 'P0', 'a0',
              'dept_core', 'grp_found', 1, 'FOUND-01', ${NOW}, ${NOW}
            )
          `;
          yield* sql`
            INSERT INTO task_notes (
              id, card_id, author_type, author_id, kind, body, created_at
            ) VALUES (
              'note_pre_007', 'card_pre_007', 'user', 'walter', 'note', 'Keep this note', ${NOW}
            )
          `;
        }).pipe(Effect.provide(layerFromPath(dbPath, { migrations: pre007Migrations })));

        expect(yield* fs.exists(backupsDir)).toBe(false);

        // Simulate a dirty WAL write sitting in bates.db-wal before upgrading to 007.
        // We copy the un-checkpointed main + WAL files into place to guarantee WAL replay on backup.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`
            INSERT INTO cards (
              id, title, "column", rank, created_at, updated_at
            ) VALUES (
              'card_in_wal', 'WAL card before 007', 'ready', 'a1', ${NOW}, ${NOW}
            )
          `;
          const mainBytes = yield* fs.readFile(dbPath);
          const walExists = yield* fs.exists(`${dbPath}-wal`);
          const walBytes = walExists ? yield* fs.readFile(`${dbPath}-wal`) : undefined;
          // Persist the captured main + WAL snapshot after this connection closes below.
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* fs.writeFile(dbPath, mainBytes);
              if (walBytes && walBytes.byteLength > 0) {
                yield* fs.writeFile(`${dbPath}-wal`, walBytes);
              }
            }).pipe(Effect.ignore),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        // Now open with full 001..007 via BatesProjectDatabase service
        yield* Effect.gen(function* () {
          const dbService = yield* BatesProjectDatabase;
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const applied = yield* sql<{ readonly id: string }>`
              SELECT id FROM schema_migrations ORDER BY id
            `;
            expect(applied.map((row) => row.id)).toEqual(BATES_MIGRATIONS.map((m) => m.id));

            const cards = yield* sql<{
              readonly id: string;
              readonly title: string;
              readonly write_scope_json: string;
              readonly category_slug: string | null;
            }>`
              SELECT id, title, write_scope_json, category_slug FROM cards ORDER BY id
            `;
            expect(cards).toEqual([
              {
                id: "card_in_wal",
                title: "WAL card before 007",
                write_scope_json: "[]",
                category_slug: null,
              },
              {
                id: "card_pre_007",
                title: "Existing v1.3.1 card",
                write_scope_json: "[]",
                category_slug: null,
              },
            ]);

            const departments = yield* sql<{
              readonly id: string;
              readonly category_config_json: string;
            }>`SELECT id, category_config_json FROM departments`;
            expect(departments).toEqual([{ id: "dept_core", category_config_json: "{}" }]);

            const notes = yield* sql<{ readonly body: string }>`
              SELECT body FROM task_notes WHERE id = 'note_pre_007'
            `;
            expect(notes).toEqual([{ body: "Keep this note" }]);

            // Re-running applyBatesMigrations must be a pure no-op
            expect(yield* applyBatesMigrations({ dbPath })).toEqual([]);
          }).pipe(Effect.provide(dbService.openProject(projectRoot)));
        }).pipe(Effect.provide(BatesProjectDatabase.layer));

        // Verify pre-migration backup exists in <project>/.bates/backups/ and captured pre-007 state
        const backups = yield* fs.readDirectory(backupsDir);
        expect(backups).toHaveLength(1);
        expect(backups[0]).toMatch(/^bates-pre-007_categories_and_orchestrator-\d{8}T\d{6}Z\.db$/);

        const backupPath = path.join(backupsDir, backups[0]!);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const backupMigrations = yield* sql<{ readonly id: string }>`
            SELECT id FROM schema_migrations ORDER BY id
          `;
          expect(backupMigrations.map((row) => row.id)).toEqual(pre007Migrations.map((m) => m.id));

          const backupCardIds = yield* sql<{ readonly id: string }>`
            SELECT id FROM cards ORDER BY id
          `;
          expect(backupCardIds.map((row) => row.id)).toEqual(["card_in_wal", "card_pre_007"]);

          const post007Table = yield* sql`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_runs'
          `;
          expect(post007Table).toEqual([]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: backupPath, readonly: true })));

        // Re-opening an already-migrated 007 DB must NOT create a second backup
        yield* Effect.gen(function* () {
          const dbService = yield* BatesProjectDatabase;
          yield* Effect.void.pipe(Effect.provide(dbService.openPath(dbPath)));
        }).pipe(Effect.provide(BatesProjectDatabase.layer));
        const dbBackups = (yield* fs.readDirectory(backupsDir)).filter((name) =>
          name.endsWith(".db"),
        );
        expect(dbBackups).toEqual([backups[0]!]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips backups for :memory:, missing files, 0-byte files, and empty pending migration lists",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-backup-skip-" });
        const missingPath = path.join(dir, "missing.db");
        const emptyPath = path.join(dir, "empty.db");
        const realPath = path.join(dir, "real.db");
        yield* fs.writeFileString(emptyPath, "");
        yield* fs.writeFileString(realPath, "sqlite-placeholder");

        expect(yield* backupBatesDatabaseBeforeMigrations(":memory:", ["007_x"])).toBeNull();
        expect(
          yield* backupBatesDatabaseBeforeMigrations("file:test?mode=memory", ["007_x"]),
        ).toBeNull();
        expect(yield* backupBatesDatabaseBeforeMigrations(missingPath, ["007_x"])).toBeNull();
        expect(yield* backupBatesDatabaseBeforeMigrations(emptyPath, ["007_x"])).toBeNull();
        expect(yield* backupBatesDatabaseBeforeMigrations(realPath, [])).toBeNull();
        expect(yield* fs.exists(path.join(dir, "backups"))).toBe(false);

        // In-memory layer applies all 001..007 cleanly and re-runs idempotently
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'integration_queue'
          `;
          expect(tables).toHaveLength(1);
          expect(yield* applyBatesMigrations()).toEqual([]);

          const extra: ReadonlyArray<BatesMigration> = [
            ...BATES_MIGRATIONS,
            {
              id: "008_test_only",
              description: "Custom test migration",
              sql: "CREATE TABLE test_extra (id TEXT PRIMARY KEY) STRICT;",
            },
          ];
          expect(yield* applyBatesMigrations({ dbPath: ":memory:", migrations: extra })).toEqual([
            "008_test_only",
          ]);
        }).pipe(Effect.provide(layerMemory()));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("surfaces BatesProjectDatabaseError when parent .bates path is blocked by a file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-err-" });
      const blocker = path.join(dir, ".bates");
      yield* fs.writeFileString(blocker, "not-a-directory");

      const failure = yield* Effect.void.pipe(
        Effect.provide(layerFromProjectRoot(dir)),
        Effect.flip,
      );
      expect(failure).toBeInstanceOf(BatesProjectDatabaseError);
      expect(failure.message).toContain(path.join(dir, ".bates", "bates.db"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
