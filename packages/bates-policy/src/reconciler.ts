import type {
  BatesActorContext,
  BatesDecision,
  BatesDecisionScope,
  BatesDecisionStatus,
  BatesExportHashRecord,
} from "@t3tools/contracts/bates";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  POLICY_FILE_NAMES,
  compilePolicyFiles,
  sha256Hex,
  type PolicyFileName,
} from "./compiler.ts";
import type { ProposeDecisionInput, ProposeDecisionResult } from "./decisions.ts";
import { type BatesPolicyError, isBatesPolicyError, makePolicyError } from "./errors.ts";

export type PolicyDriftReason = "modified_on_disk" | "missing_on_disk" | "stale_on_disk";

export interface PolicyDriftItem {
  readonly relPath: PolicyFileName;
  readonly reason: PolicyDriftReason;
  readonly expectedSha256: string;
  readonly recordedSha256: string | null;
  readonly actualSha256: string | null;
  readonly decisionId: string | null;
}

export interface ReconcilePolicyOptions {
  readonly mode: "write" | "check";
  readonly maxBytes?: number | undefined;
}

export interface ReconcilePolicyResult {
  readonly clean: boolean;
  readonly drifts: PolicyDriftItem[];
  readonly bytesUsed: number;
  readonly budgetBytes: number;
  readonly writtenFiles: PolicyFileName[];
}

export interface ReconcileStore {
  readonly listDecisions: (filter?: {
    readonly status?: BatesDecisionStatus | undefined;
    readonly scope?: BatesDecisionScope | undefined;
    readonly rule_key?: string | undefined;
  }) => Effect.Effect<ReadonlyArray<BatesDecision>, BatesPolicyError>;
  readonly getExportHash: (
    relPath: string,
  ) => Effect.Effect<BatesExportHashRecord | undefined, BatesPolicyError>;
  readonly setExportHash: (record: BatesExportHashRecord) => Effect.Effect<void, BatesPolicyError>;
  readonly proposeDecision: (
    input: ProposeDecisionInput,
    actor: BatesActorContext,
  ) => Effect.Effect<ProposeDecisionResult, BatesPolicyError>;
}

interface FileInspection {
  readonly relPath: PolicyFileName;
  readonly expectedSha256: string;
  readonly recordedSha256: string | null;
  readonly actualSha256: string | null;
  readonly handEdited: boolean;
}

const readDiskSha256 = Effect.fn("BatesPolicy.readDiskSha256")(function* (
  absPath: string,
): Effect.fn.Return<string | null, BatesPolicyError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(absPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
    Effect.mapError((cause) =>
      makePolicyError(
        "VALIDATION_ERROR",
        `Failed to read policy file ${absPath}`,
        { absPath },
        cause,
      ),
    ),
  );
  return bytes === null ? null : sha256Hex(bytes);
});

const ensureDriftDecision = Effect.fn("BatesPolicy.ensureDriftDecision")(function* (
  store: ReconcileStore,
  actor: BatesActorContext,
  relPath: PolicyFileName,
  actualSha256: string,
  recordedSha256: string | null,
  expectedSha256: string,
): Effect.fn.Return<string, BatesPolicyError> {
  const ruleKey = `drift:${relPath}`;
  const existing = yield* store.listDecisions({
    scope: "global",
    rule_key: ruleKey,
  });

  const openMatch = existing.find(
    (decision) =>
      decision.rule_kind === "policy_drift" &&
      (decision.status === "proposed" || decision.status === "conflict") &&
      decision.rule_value === actualSha256,
  );
  if (openMatch !== undefined) {
    return openMatch.id;
  }

  const proposed = yield* store.proposeDecision(
    {
      title: `Policy drift detected: ${relPath}`,
      rationale: `On-disk ${relPath} was hand-edited outside Bates (actual sha256 ${actualSha256}, recorded sha256 ${recordedSha256 ?? "none"}, compiled sha256 ${expectedSha256}). Preserved disk contents; reconcile via Decisions board.`,
      scope: "global",
      scope_target: null,
      rule_kind: "policy_drift",
      rule_key: ruleKey,
      rule_value: actualSha256,
      source_hash: actualSha256,
      idempotency_key: `policy-drift:${relPath}:${actualSha256}`,
    },
    actor,
  );

  return proposed.decision.id;
});

const inspectPolicyFile = Effect.fn("BatesPolicy.inspectPolicyFile")(function* (
  store: ReconcileStore,
  repoDir: string,
  relPath: PolicyFileName,
  expectedSha256: string,
): Effect.fn.Return<FileInspection, BatesPolicyError, FileSystem.FileSystem | Path.Path> {
  const pathService = yield* Path.Path;
  const absPath = pathService.join(repoDir, relPath);
  const [actualSha256, hashRecord] = yield* Effect.all(
    [readDiskSha256(absPath), store.getExportHash(relPath)],
    { concurrency: 2 },
  );
  const recordedSha256 = hashRecord?.sha256 ?? null;

  const handEdited =
    actualSha256 !== null &&
    actualSha256 !== expectedSha256 &&
    (recordedSha256 === null || actualSha256 !== recordedSha256);

  return {
    relPath,
    expectedSha256,
    recordedSha256,
    actualSha256,
    handEdited,
  };
});

function toCheckDriftItem(item: FileInspection): PolicyDriftItem | null {
  if (item.actualSha256 === null) {
    return {
      relPath: item.relPath,
      reason: "missing_on_disk",
      expectedSha256: item.expectedSha256,
      recordedSha256: item.recordedSha256,
      actualSha256: null,
      decisionId: null,
    };
  }
  if (item.actualSha256 !== item.expectedSha256) {
    return {
      relPath: item.relPath,
      reason: "stale_on_disk",
      expectedSha256: item.expectedSha256,
      recordedSha256: item.recordedSha256,
      actualSha256: item.actualSha256,
      decisionId: null,
    };
  }
  return null;
}

/**
 * Reconcile compiled `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` against `repoDir`
 * with level-triggered SHA-256 drift protection. Hand-edited files are never overwritten.
 */
export const reconcilePolicyFiles = Effect.fn("BatesPolicy.reconcilePolicyFiles")(function* (
  store: ReconcileStore,
  repoDir: string,
  actor: BatesActorContext,
  options: ReconcilePolicyOptions,
): Effect.fn.Return<ReconcilePolicyResult, BatesPolicyError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const activeDecisions = yield* store.listDecisions({ status: "active" });
  const compiled = yield* Effect.try({
    try: () =>
      compilePolicyFiles(
        activeDecisions,
        options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {},
      ),
    catch: (cause) =>
      isBatesPolicyError(cause)
        ? cause
        : makePolicyError("VALIDATION_ERROR", "Policy compilation failed", undefined, cause),
  });

  const inspections = yield* Effect.all(
    POLICY_FILE_NAMES.map((relPath) =>
      inspectPolicyFile(store, repoDir, relPath, compiled.hashes[relPath]),
    ),
    { concurrency: 3 },
  );

  const handEditedFiles = inspections.filter((item) => item.handEdited);
  if (handEditedFiles.length > 0) {
    const drifts: PolicyDriftItem[] = [];
    for (const item of inspections) {
      if (item.handEdited && item.actualSha256 !== null) {
        const decisionId = yield* ensureDriftDecision(
          store,
          actor,
          item.relPath,
          item.actualSha256,
          item.recordedSha256,
          item.expectedSha256,
        );
        drifts.push({
          relPath: item.relPath,
          reason: "modified_on_disk",
          expectedSha256: item.expectedSha256,
          recordedSha256: item.recordedSha256,
          actualSha256: item.actualSha256,
          decisionId,
        });
      } else if (options.mode === "check") {
        const nonEditDrift = toCheckDriftItem(item);
        if (nonEditDrift !== null) {
          drifts.push(nonEditDrift);
        }
      }
    }

    return {
      clean: false,
      drifts,
      bytesUsed: compiled.bytesUsed,
      budgetBytes: compiled.budgetBytes,
      writtenFiles: [],
    };
  }

  if (options.mode === "check") {
    const drifts = inspections
      .map(toCheckDriftItem)
      .filter((item): item is PolicyDriftItem => item !== null);

    return {
      clean: drifts.length === 0,
      drifts,
      bytesUsed: compiled.bytesUsed,
      budgetBytes: compiled.budgetBytes,
      writtenFiles: [],
    };
  }

  yield* fs
    .makeDirectory(repoDir, { recursive: true })
    .pipe(
      Effect.mapError((cause) =>
        makePolicyError("VALIDATION_ERROR", `Failed to create ${repoDir}`, { repoDir }, cause),
      ),
    );

  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const writtenFiles: PolicyFileName[] = [];

  for (const item of inspections) {
    if (item.actualSha256 !== item.expectedSha256) {
      const absPath = pathService.join(repoDir, item.relPath);
      yield* fs
        .writeFileString(absPath, compiled.files[item.relPath])
        .pipe(
          Effect.mapError((cause) =>
            makePolicyError("VALIDATION_ERROR", `Failed to write ${absPath}`, { absPath }, cause),
          ),
        );
      writtenFiles.push(item.relPath);
    }
    if (item.recordedSha256 !== item.expectedSha256 || item.actualSha256 !== item.expectedSha256) {
      yield* store.setExportHash({
        rel_path: item.relPath,
        sha256: item.expectedSha256,
        entity_type: "policy",
        entity_id: item.relPath,
        updated_at: nowIso,
      });
    }
  }

  return {
    clean: true,
    drifts: [],
    bytesUsed: compiled.bytesUsed,
    budgetBytes: compiled.budgetBytes,
    writtenFiles,
  };
});
