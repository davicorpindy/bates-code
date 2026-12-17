import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  applyBatesMigrationsOnConnection,
  backupBatesDatabaseBeforeMigrations,
  type BatesBackupError,
  type BatesMigration,
  checkBatesPendingMigrations,
} from "./BatesMigrations.ts";

export class BatesProjectDatabaseError extends Schema.TaggedError<BatesProjectDatabaseError>()(
  "BatesProjectDatabaseError",
  {
    dbPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open Bates project database at ${this.dbPath}: ${this.detail}`;
  }
}

export interface OpenBatesDatabaseOptions {
  readonly migrations?: ReadonlyArray<BatesMigration> | undefined;
  readonly readerWorker?: boolean | undefined;
  readonly writerWorker?: boolean | undefined;
}

function isFileDatabasePath(dbPath: string): boolean {
  return dbPath !== ":memory:" && !dbPath.startsWith("file:");
}

export function resolveBatesDatabasePath(path: Path.Path, projectRoot: string): string {
  return path.join(projectRoot, ".bates", "bates.db");
}

const preflightBackup = Effect.fn("BatesProjectDatabase.preflightBackup")(function* (
  dbPath: string,
  migrations?: ReadonlyArray<BatesMigration>,
): Effect.fn.Return<
  void,
  BatesProjectDatabaseError | BatesBackupError | SqlError.SqlError,
  FileSystem.FileSystem | Path.Path
> {
  if (!isFileDatabasePath(dbPath)) {
    return;
  }

  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.stat(dbPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError(
      (cause) =>
        new BatesProjectDatabaseError({
          dbPath,
          detail: "could not inspect existing database file",
          cause,
        }),
    ),
  );
  if (!stat || stat.type !== "File" || ByteSize.toBigInt(stat.size) <= 0n) {
    return;
  }

  const { hasExistingObjects, pendingMigrations } = yield* checkBatesPendingMigrations(
    migrations,
  ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
  if (hasExistingObjects && pendingMigrations.length > 0) {
    yield* backupBatesDatabaseBeforeMigrations(
      dbPath,
      pendingMigrations.map((migration) => migration.id),
    );
  }
});

const makeSetupLayer = (options?: OpenBatesDatabaseOptions) =>
  Layer.effectDiscard(
    applyBatesMigrationsOnConnection(options?.migrations).pipe(
      Effect.withSpan("BatesProjectDatabase.setup"),
    ),
  );

const makeOpenPathLayer = Effect.fn("BatesProjectDatabase.openPathLayer")(function* (
  dbPath: string,
  options?: OpenBatesDatabaseOptions,
): Effect.fn.Return<
  Layer.Layer<SqlClient.SqlClient, BatesBackupError | SqlError.SqlError>,
  BatesProjectDatabaseError | BatesBackupError | SqlError.SqlError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (isFileDatabasePath(dbPath)) {
    yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new BatesProjectDatabaseError({
            dbPath,
            detail: "could not create parent .bates directory",
            cause,
          }),
      ),
    );
    yield* preflightBackup(dbPath, options?.migrations);
  }

  return Layer.provideMerge(
    makeSetupLayer(options),
    NodeSqliteClient.layer({
      filename: dbPath,
      readerWorker: options?.readerWorker ?? true,
      writerWorker: options?.writerWorker ?? true,
      spanAttributes: {
        "db.name": path.basename(dbPath),
        "service.name": "bates-code-project",
      },
    }),
  );
});

export const layerFromPath = (
  dbPath: string,
  options?: OpenBatesDatabaseOptions,
): Layer.Layer<
  SqlClient.SqlClient,
  BatesProjectDatabaseError | BatesBackupError | SqlError.SqlError,
  FileSystem.FileSystem | Path.Path
> => Layer.unwrap(makeOpenPathLayer(dbPath, options));

export const layerFromProjectRoot = (
  projectRoot: string,
  options?: OpenBatesDatabaseOptions,
): Layer.Layer<
  SqlClient.SqlClient,
  BatesProjectDatabaseError | BatesBackupError | SqlError.SqlError,
  FileSystem.FileSystem | Path.Path
> =>
  Layer.unwrap(
    Effect.map(Path.Path, (path) =>
      layerFromPath(resolveBatesDatabasePath(path, projectRoot), options),
    ),
  );

export const layerMemory = (
  options?: OpenBatesDatabaseOptions,
): Layer.Layer<SqlClient.SqlClient, SqlError.SqlError> =>
  Layer.provideMerge(makeSetupLayer(options), NodeSqliteClient.layer({ filename: ":memory:" }));

export class BatesProjectDatabase extends Context.Service<
  BatesProjectDatabase,
  {
    readonly openProject: (
      projectRoot: string,
      options?: OpenBatesDatabaseOptions,
    ) => Layer.Layer<
      SqlClient.SqlClient,
      BatesProjectDatabaseError | BatesBackupError | SqlError.SqlError
    >;
    readonly openPath: (
      dbPath: string,
      options?: OpenBatesDatabaseOptions,
    ) => Layer.Layer<
      SqlClient.SqlClient,
      BatesProjectDatabaseError | BatesBackupError | SqlError.SqlError
    >;
  }
>()("t3/persistence/bates/BatesProjectDatabase") {
  static readonly layer: Layer.Layer<
    BatesProjectDatabase,
    never,
    FileSystem.FileSystem | Path.Path
  > = Layer.effect(
    BatesProjectDatabase,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return BatesProjectDatabase.of({
        openProject: (projectRoot, options) =>
          Layer.unwrap(
            makeOpenPathLayer(resolveBatesDatabasePath(path, projectRoot), options).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
          ),
        openPath: (dbPath, options) =>
          Layer.unwrap(
            makeOpenPathLayer(dbPath, options).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
          ),
      });
    }),
  );
}
