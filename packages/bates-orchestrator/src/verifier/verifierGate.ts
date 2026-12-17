/// <reference types="node" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads research/report artifacts from disk for citation and section checks
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- resolves artifact paths safely within baseDir
import * as NodePath from "node:path";

import type {
  BatesArtifactDigest,
  BatesArtifactReceipt,
  BatesCategorySlug,
  BatesDecision,
  BatesGitReceipt,
  BatesModelTier,
  BatesReceiptSubmission,
  BatesReceiptTrustPolicy,
  BatesVerificationOracleKind,
  BatesVerificationRecord,
  BatesVerificationStatus,
} from "@t3tools/contracts";
import { BatesVerificationRecord as BatesVerificationRecordSchema } from "@t3tools/contracts/bates";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  type ArtifactReceiptSubmission,
  type ArtifactReceiptVerificationResult,
  assertReceiptTrustPolicy,
  GitReceiptVerifier,
  type ReceiptVerificationResult,
  type RemoteGitConfig,
  verifyArtifactReceipt,
} from "../../../bates-core/src/receiptVerifier.ts";
import type { CategoryPromptCardBrief } from "../categories/index.ts";
import { GitWorktreeError, WriteScopeViolationError } from "../git/gitCli.ts";
import { assertWriteScopeCompliance } from "../git/worktreePool.ts";
import {
  type WorkerCompletionResult,
  type WorkerLeaseConfig,
  type WorkerRunnerKind,
  WorkerRuntime,
  type WorkerStreamEvent,
} from "../runtime/workerRuntime.ts";
import { type FilteredTerminalOutput, filterTerminalCommandOutput } from "./logFilter.ts";

export type VerifierCategorySlug = Extract<BatesCategorySlug, "qa-verifier" | "unslop-reviewer">;

export type VerificationDisposition = "passed" | "failed" | "blocked";

export class SelfCertificationError extends Schema.TaggedError<SelfCertificationError>()(
  "SelfCertificationError",
  {
    cardId: Schema.String,
    authorAgentId: Schema.String,
    verifierAgentId: Schema.String,
    authorSessionId: Schema.String,
    verifierSessionId: Schema.String,
    reason: Schema.Literals(["same_agent_id", "same_session_id", "missing_identity"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class VerificationGateError extends Schema.TaggedError<VerificationGateError>()(
  "VerificationGateError",
  {
    reason: Schema.Literals(["invalid_request", "invalid_verifier_category", "internal_error"]),
    cardId: Schema.optional(Schema.String),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface VerifierCommandResultInput {
  readonly command: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs?: number | undefined;
}

export interface CodeDeliverableInput {
  readonly kind: "code";
  readonly gitReceipt?: BatesGitReceipt | undefined;
  readonly receiptSubmission?: BatesReceiptSubmission | undefined;
  readonly repoPath?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly remoteGit?: RemoteGitConfig | undefined;
  readonly receiptTrustPolicy?: BatesReceiptTrustPolicy | undefined;
  readonly requirePassingReceiptTests?: boolean | undefined;
  readonly writeScope?: ReadonlyArray<string> | undefined;
  readonly changedFiles?: ReadonlyArray<string> | undefined;
  readonly baseRef?: string | undefined;
  readonly headRef?: string | undefined;
  readonly includeWorkingTree?: boolean | undefined;
  readonly commandResults?: ReadonlyArray<VerifierCommandResultInput> | undefined;
}

export interface ArtifactDeliverableInput {
  readonly kind: "artifact";
  readonly artifactReceipt?: BatesArtifactReceipt | undefined;
  readonly artifactSubmission?: ArtifactReceiptSubmission | undefined;
  readonly baseDir?: string | undefined;
  readonly requireFilesOnDisk?: boolean | undefined;
  readonly requirePassingOracle?: boolean | undefined;
  readonly requiredSections?: ReadonlyArray<string> | undefined;
  readonly requiredCitations?: ReadonlyArray<string | RegExp> | undefined;
  readonly minCitationCount?: number | undefined;
  readonly artifactContents?: Readonly<Record<string, string>> | undefined;
  readonly commandResults?: ReadonlyArray<VerifierCommandResultInput> | undefined;
}

export type VerificationDeliverable = CodeDeliverableInput | ArtifactDeliverableInput;

export interface VerificationGateRequest {
  readonly runId?: string | null | undefined;
  readonly attemptId?: string | null | undefined;
  readonly attemptNumber?: number | undefined;
  readonly card: CategoryPromptCardBrief;
  readonly authorAgentId: string;
  readonly authorSessionId: string;
  readonly verifierAgentId: string;
  readonly verifierSessionId?: string | undefined;
  readonly verifierCategory?: VerifierCategorySlug | undefined;
  readonly decisions?: ReadonlyArray<BatesDecision> | undefined;
  readonly runnerKind?: WorkerRunnerKind | undefined;
  readonly provider?: string | undefined;
  readonly modelTier?: BatesModelTier | undefined;
  readonly modelId?: string | undefined;
  readonly cwd: string;
  readonly timeoutMs?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly lease?: WorkerLeaseConfig | undefined;
  readonly deliverable: VerificationDeliverable;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface VerificationGateResult {
  readonly disposition: VerificationDisposition;
  readonly record: BatesVerificationRecord;
  readonly filteredOutput: FilteredTerminalOutput | null;
  readonly commandOutputs: ReadonlyArray<FilteredTerminalOutput>;
  readonly gitVerification?: ReceiptVerificationResult | undefined;
  readonly artifactVerification?: ArtifactReceiptVerificationResult | undefined;
  readonly writeScopeCheckedFiles?: ReadonlyArray<string> | undefined;
  readonly missingSections?: ReadonlyArray<string> | undefined;
  readonly missingCitations?: ReadonlyArray<string> | undefined;
}

export interface VerificationGateOptions {
  readonly gitReceiptVerifier?: GitReceiptVerifier | undefined;
  readonly attestationSecret?: string | undefined;
}

export interface VerificationGateShape {
  readonly verify: (
    request: VerificationGateRequest,
  ) => Effect.Effect<
    VerificationGateResult,
    SelfCertificationError | VerificationGateError,
    WorkerRuntime
  >;
}

const CITATION_PATTERN =
  /[A-Za-z0-9_./-]+\.[A-Za-z0-9]+(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)|file:\/\/[^\s)]+/g;
const isWriteScopeViolationError = Schema.is(WriteScopeViolationError);
const isGitWorktreeError = Schema.is(GitWorktreeError);
const decodeVerificationRecord = Schema.decodeUnknownSync(BatesVerificationRecordSchema);

function normalizeOpt(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isoFromMillis(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function assertNonSelfCertification(
  request: VerificationGateRequest,
): Effect.Effect<void, SelfCertificationError> {
  const authorAgentId = request.authorAgentId.trim();
  const verifierAgentId = request.verifierAgentId.trim();
  const authorSessionId = request.authorSessionId.trim();
  const verifierSessionId = request.verifierSessionId?.trim() ?? "";

  if (authorAgentId.length === 0 || verifierAgentId.length === 0 || authorSessionId.length === 0) {
    return Effect.fail(
      new SelfCertificationError({
        cardId: request.card.id,
        authorAgentId,
        verifierAgentId,
        authorSessionId,
        verifierSessionId,
        reason: "missing_identity",
        detail:
          "authorAgentId, authorSessionId, and verifierAgentId must be non-empty for independent verification",
      }),
    );
  }

  if (verifierAgentId === authorAgentId) {
    return Effect.fail(
      new SelfCertificationError({
        cardId: request.card.id,
        authorAgentId,
        verifierAgentId,
        authorSessionId,
        verifierSessionId,
        reason: "same_agent_id",
        detail: `Self-certification rejected for card '${request.card.id}': verifierAgentId '${verifierAgentId}' matches authorAgentId`,
      }),
    );
  }

  if (verifierSessionId.length > 0 && verifierSessionId === authorSessionId) {
    return Effect.fail(
      new SelfCertificationError({
        cardId: request.card.id,
        authorAgentId,
        verifierAgentId,
        authorSessionId,
        verifierSessionId,
        reason: "same_session_id",
        detail: `Self-certification rejected for card '${request.card.id}': verifierSessionId '${verifierSessionId}' matches authorSessionId`,
      }),
    );
  }

  return Effect.void;
}

function collectWorkerStreams(
  events: ReadonlyArray<WorkerStreamEvent>,
  fallbackStdout: string,
): { readonly stdout: string; readonly stderr: string } {
  const stdoutChunks: Array<string> = [];
  const stderrChunks: Array<string> = [];

  for (const event of events) {
    if (event._tag === "output") {
      if (event.stream === "stdout") {
        stdoutChunks.push(event.chunk);
      } else if (event.stream === "stderr") {
        stderrChunks.push(event.chunk);
      }
    }
  }

  const stdout = stdoutChunks.length > 0 ? stdoutChunks.join("") : fallbackStdout;
  const stderr = stderrChunks.join("");
  return { stdout, stderr };
}

function toReceiptSubmission(deliverable: CodeDeliverableInput): BatesReceiptSubmission | null {
  if (deliverable.receiptSubmission !== undefined) {
    return deliverable.receiptSubmission;
  }
  const receipt = deliverable.gitReceipt;
  if (receipt === undefined) return null;
  return {
    branch: receipt.branch,
    commit_shas: receipt.commit_shas,
    diffstat: receipt.diffstat,
    test_command: receipt.test_command,
    test_exit_code: receipt.test_exit_code,
    test_output_tail: receipt.test_output_tail,
    artifact_ids: receipt.artifact_ids,
    ...(deliverable.repoPath !== undefined ? { repo_path: deliverable.repoPath } : {}),
    ...(deliverable.worktreePath !== undefined ? { worktree_path: deliverable.worktreePath } : {}),
  };
}

function toArtifactSubmission(
  deliverable: ArtifactDeliverableInput,
  defaultBaseDir: string,
): ArtifactReceiptSubmission | null {
  if (deliverable.artifactSubmission !== undefined) {
    return {
      ...deliverable.artifactSubmission,
      base_dir: deliverable.artifactSubmission.base_dir ?? deliverable.baseDir ?? defaultBaseDir,
      require_files_on_disk:
        deliverable.artifactSubmission.require_files_on_disk ?? deliverable.requireFilesOnDisk,
      require_passing_oracle:
        deliverable.artifactSubmission.require_passing_oracle ?? deliverable.requirePassingOracle,
    };
  }
  const receipt = deliverable.artifactReceipt;
  if (receipt === undefined) return null;
  return {
    artifact_ids: receipt.artifact_ids,
    artifacts: receipt.artifacts,
    oracle_command: receipt.oracle_command,
    oracle_exit_code: receipt.oracle_exit_code,
    summary: receipt.summary,
    base_dir: deliverable.baseDir ?? defaultBaseDir,
    require_files_on_disk: deliverable.requireFilesOnDisk ?? true,
    require_passing_oracle: deliverable.requirePassingOracle ?? false,
  };
}

async function readArtifactTexts(
  artifacts: ReadonlyArray<BatesArtifactDigest>,
  baseDir: string,
  inlineContents?: Readonly<Record<string, string>>,
): Promise<string> {
  const parts: Array<string> = [];
  const resolvedBase = NodePath.resolve(baseDir);

  for (const artifact of artifacts) {
    const inline =
      inlineContents?.[artifact.artifact_id] ?? inlineContents?.[artifact.storage_path];
    if (inline !== undefined) {
      parts.push(inline);
      continue;
    }

    const targetPath = NodePath.isAbsolute(artifact.storage_path)
      ? NodePath.resolve(artifact.storage_path)
      : NodePath.resolve(resolvedBase, artifact.storage_path);
    const rel = NodePath.relative(resolvedBase, targetPath);
    if (rel.startsWith("..") || NodePath.isAbsolute(rel)) {
      continue;
    }
    try {
      const content = await NodeFSP.readFile(targetPath, "utf8");
      parts.push(content);
    } catch {
      // Missing files are handled fail-closed by verifyArtifactReceipt.
    }
  }

  return parts.join("\n\n");
}

function evaluateCitationsAndSections(
  combinedText: string,
  deliverable: ArtifactDeliverableInput,
): {
  readonly missingSections: ReadonlyArray<string>;
  readonly missingCitations: ReadonlyArray<string>;
  readonly citationCount: number;
  readonly citationFailures: ReadonlyArray<string>;
} {
  const missingSections: Array<string> = [];
  const lowerText = combinedText.toLowerCase();
  for (const section of deliverable.requiredSections ?? []) {
    const trimmed = section.trim();
    if (trimmed.length > 0 && !lowerText.includes(trimmed.toLowerCase())) {
      missingSections.push(trimmed);
    }
  }

  const missingCitations: Array<string> = [];
  for (const citation of deliverable.requiredCitations ?? []) {
    if (typeof citation === "string") {
      if (!combinedText.includes(citation)) {
        missingCitations.push(citation);
      }
    } else {
      const safeFlags = citation.flags.replace(/g/g, "");
      const pattern = new RegExp(citation.source, safeFlags);
      if (!pattern.test(combinedText)) {
        missingCitations.push(citation.toString());
      }
    }
  }

  const matches = new Set(combinedText.match(CITATION_PATTERN) ?? []);
  const citationCount = matches.size;
  const citationFailures: Array<string> = [];
  if (missingSections.length > 0) {
    citationFailures.push(`Missing required sections: ${missingSections.join(", ")}`);
  }
  if (missingCitations.length > 0) {
    citationFailures.push(`Missing required citations: ${missingCitations.join(", ")}`);
  }
  if (deliverable.minCitationCount !== undefined && citationCount < deliverable.minCitationCount) {
    citationFailures.push(
      `Insufficient citations: found ${citationCount}, required at least ${deliverable.minCitationCount}`,
    );
  }

  return {
    missingSections,
    missingCitations,
    citationCount,
    citationFailures,
  };
}

function mapDispositionToRecordStatus(
  disposition: VerificationDisposition,
): BatesVerificationStatus {
  switch (disposition) {
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "blocked":
      return "errored";
  }
}

const makeVerificationGate = Effect.fn("makeVerificationGate")(function* (
  options: VerificationGateOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const gitVerifier = options.gitReceiptVerifier ?? new GitReceiptVerifier();

  const verify: VerificationGateShape["verify"] = Effect.fn("VerificationGate.verify")(function* (
    request: VerificationGateRequest,
  ) {
    yield* assertNonSelfCertification(request);

    const verifierCategory: VerifierCategorySlug = request.verifierCategory ?? "qa-verifier";
    if (verifierCategory !== "qa-verifier" && verifierCategory !== "unslop-reviewer") {
      return yield* new VerificationGateError({
        reason: "invalid_verifier_category",
        cardId: request.card.id,
        detail: `Verifier category must be 'qa-verifier' or 'unslop-reviewer', received '${String(verifierCategory)}'`,
      });
    }

    const runtime = yield* WorkerRuntime;
    const uuid = yield* random.uuidV4();
    const suffix = uuid.replaceAll("-", "").slice(0, 12);
    const verificationId = `ver_${suffix}`;
    const runId = normalizeOpt(request.runId) ?? `verify_${request.card.id}_${suffix}`;
    const attemptId = normalizeOpt(request.attemptId) ?? `att_verify_${suffix}`;
    const attemptNumber = request.attemptNumber ?? 1;

    const spawnExit = yield* Effect.exit(
      runtime.spawnWorker({
        runId,
        attemptId,
        attemptNumber,
        card: request.card,
        categorySlug: verifierCategory,
        ...(request.decisions !== undefined ? { decisions: request.decisions } : {}),
        agentId: request.verifierAgentId.trim(),
        ...(request.verifierSessionId !== undefined
          ? { sessionId: request.verifierSessionId.trim() }
          : {}),
        ...(request.runnerKind !== undefined ? { runnerKind: request.runnerKind } : {}),
        ...(request.provider !== undefined ? { provider: request.provider } : {}),
        ...(request.modelTier !== undefined ? { modelTier: request.modelTier } : {}),
        ...(request.modelId !== undefined ? { modelId: request.modelId } : {}),
        cwd: request.cwd,
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.env !== undefined ? { env: request.env } : {}),
        ...(request.lease !== undefined ? { lease: request.lease } : {}),
        metadata: {
          ...request.metadata,
          verification_gate_id: verificationId,
          author_agent_id: request.authorAgentId.trim(),
          author_session_id: request.authorSessionId.trim(),
          deliverable_kind: request.deliverable.kind,
        },
      }),
    );

    if (Exit.isFailure(spawnExit)) {
      const nowIso = isoFromMillis(yield* Clock.currentTimeMillis);
      const squashed = Cause.squash(spawnExit.cause);
      const failureDetail = squashed instanceof Error ? squashed.message : String(squashed);
      const record = decodeVerificationRecord({
        id: verificationId,
        run_id: normalizeOpt(request.runId),
        attempt_id: normalizeOpt(request.attemptId),
        card_id: request.card.id,
        receipt_id:
          request.deliverable.kind === "code"
            ? (request.deliverable.gitReceipt?.id ?? null)
            : (request.deliverable.artifactReceipt?.id ?? null),
        verifier_agent_id: request.verifierAgentId.trim(),
        verifier_session_id:
          normalizeOpt(request.verifierSessionId) ?? `unstarted_${verificationId}`,
        verifier_category: verifierCategory,
        oracle_kind: request.deliverable.kind === "code" ? "composite" : "artifact",
        status: "errored",
        command: null,
        exit_code: null,
        summary: `BLOCKED: verifier worker failed to start (${verifierCategory})`,
        failure_trace: failureDetail,
        checked_artifacts: [],
        verified_at: null,
        created_at: nowIso,
      });
      return {
        disposition: "blocked",
        record,
        filteredOutput: null,
        commandOutputs: [],
      } satisfies VerificationGateResult;
    }

    const handle = spawnExit.value;
    if (handle.sessionId === request.authorSessionId.trim()) {
      yield* handle.cancel("Self-certification session collision").pipe(Effect.ignore);
      return yield* new SelfCertificationError({
        cardId: request.card.id,
        authorAgentId: request.authorAgentId.trim(),
        verifierAgentId: request.verifierAgentId.trim(),
        authorSessionId: request.authorSessionId.trim(),
        verifierSessionId: handle.sessionId,
        reason: "same_session_id",
        detail: `Self-certification rejected for card '${request.card.id}': generated verifier session '${handle.sessionId}' matches authorSessionId`,
      });
    }

    const [collectedEvents, workerExit] = yield* Effect.all(
      [Stream.runCollect(handle.events), Effect.exit(handle.await)],
      { concurrency: 2 },
    );

    let workerResult: WorkerCompletionResult | null = null;
    let workerBlockedDetail: string | null = null;
    if (Exit.isFailure(workerExit)) {
      const squashed = Cause.squash(workerExit.cause);
      const msg = squashed instanceof Error ? squashed.message : String(squashed);
      workerBlockedDetail = `Verifier worker error: ${msg}`;
    } else {
      workerResult = workerExit.value;
      if (workerResult.status === "cancelled" || workerResult.status === "timed_out") {
        workerBlockedDetail = workerResult.errorMessage ?? workerResult.summary;
      }
    }

    const streams = collectWorkerStreams(collectedEvents, workerResult?.outputText ?? "");
    const workerCommandLabel =
      request.deliverable.kind === "code"
        ? (request.deliverable.gitReceipt?.test_command ??
          request.deliverable.receiptSubmission?.test_command ??
          `verifier:${verifierCategory}`)
        : (request.deliverable.artifactReceipt?.oracle_command ??
          request.deliverable.artifactSubmission?.oracle_command ??
          `verifier:${verifierCategory}`);

    const filteredWorkerOutput = filterTerminalCommandOutput({
      command: workerCommandLabel,
      exitCode: workerResult ? workerResult.exitCode : 1,
      stdout: streams.stdout,
      stderr: streams.stderr,
      durationMs: workerResult?.durationMs,
    });

    const commandOutputs: Array<FilteredTerminalOutput> = [filteredWorkerOutput];
    const failureTraces: Array<string> = [];
    if (workerBlockedDetail !== null) {
      failureTraces.push(workerBlockedDetail);
      if (streams.stdout.length > 0 || streams.stderr.length > 0) {
        failureTraces.push(filteredWorkerOutput.output);
      }
    } else if (!filteredWorkerOutput.ok) {
      failureTraces.push(filteredWorkerOutput.output);
    }

    for (const cmdResult of request.deliverable.commandResults ?? []) {
      const filtered = filterTerminalCommandOutput(cmdResult);
      commandOutputs.push(filtered);
      if (!filtered.ok) {
        failureTraces.push(filtered.output);
      }
    }

    const checkedArtifacts: Array<string> = [];
    let receiptId: string | null = null;
    let oracleKind: BatesVerificationOracleKind =
      request.deliverable.kind === "code" ? "composite" : "artifact";
    let gitVerification: ReceiptVerificationResult | undefined;
    let artifactVerification: ArtifactReceiptVerificationResult | undefined;
    let writeScopeCheckedFiles: ReadonlyArray<string> | undefined;
    let missingSections: ReadonlyArray<string> | undefined;
    let missingCitations: ReadonlyArray<string> | undefined;
    let blockedByInfra = workerBlockedDetail !== null;

    if (request.deliverable.kind === "code") {
      const deliverable = request.deliverable;
      receiptId = deliverable.gitReceipt?.id ?? null;
      const submission = toReceiptSubmission(deliverable);
      if (submission === null) {
        oracleKind = "command_suite";
        failureTraces.push(
          "Missing Git receipt or receiptSubmission for code deliverable verification",
        );
      } else {
        const gitResult = yield* gitVerifier.verifyEffect({
          card: {
            id: request.card.id,
            repo: null,
            worktree_path: deliverable.worktreePath ?? request.card.worktree_path ?? null,
          },
          submission,
          repo_path: deliverable.repoPath,
          worktree_path: deliverable.worktreePath ?? request.card.worktree_path ?? undefined,
          remote_git: deliverable.remoteGit,
        });
        gitVerification = gitResult;
        checkedArtifacts.push(...(submission.artifact_ids ?? []), ...gitResult.commit_shas);

        if (!gitResult.valid) {
          failureTraces.push(
            `Git receipt verification failed (${gitResult.verification_mode}): ${gitResult.error_message ?? "invalid git receipt"}`,
          );
        }

        if (deliverable.receiptTrustPolicy !== undefined) {
          const policyExit = yield* Effect.exit(
            assertReceiptTrustPolicy(
              request.card.id,
              gitResult.verification_mode,
              deliverable.receiptTrustPolicy,
            ),
          );
          if (Exit.isFailure(policyExit)) {
            const squashed = Cause.squash(policyExit.cause);
            failureTraces.push(squashed instanceof Error ? squashed.message : String(squashed));
          }
        }

        if (deliverable.requirePassingReceiptTests !== false && submission.test_exit_code !== 0) {
          const tail = submission.test_output_tail ? `\n${submission.test_output_tail}` : "";
          failureTraces.push(
            `Receipt test command '${submission.test_command}' exited with code ${submission.test_exit_code}${tail}`,
          );
        }
      }

      const writeScope = deliverable.writeScope ?? request.card.write_scope ?? [];
      const targetWorktree = deliverable.worktreePath ?? request.card.worktree_path ?? undefined;
      if (
        writeScope.length > 0 &&
        (deliverable.changedFiles !== undefined || targetWorktree !== undefined)
      ) {
        const scopeExit = yield* Effect.exit(
          assertWriteScopeCompliance({
            writeScope,
            ...(deliverable.changedFiles !== undefined
              ? { changedFiles: deliverable.changedFiles }
              : {
                  ...(targetWorktree !== undefined ? { worktreePath: targetWorktree } : {}),
                  ...(deliverable.baseRef !== undefined ? { baseRef: deliverable.baseRef } : {}),
                  headRef: deliverable.headRef ?? "HEAD",
                  includeWorkingTree: deliverable.includeWorkingTree ?? true,
                }),
            cardId: request.card.id,
          }),
        );
        if (Exit.isSuccess(scopeExit)) {
          writeScopeCheckedFiles = scopeExit.value.checkedFiles;
        } else {
          const squashed = Cause.squash(scopeExit.cause);
          const errMsg = squashed instanceof Error ? squashed.message : String(squashed);
          if (isWriteScopeViolationError(squashed)) {
            failureTraces.push(errMsg);
          } else if (isGitWorktreeError(squashed)) {
            blockedByInfra = true;
            failureTraces.push(errMsg);
          } else {
            failureTraces.push(errMsg);
          }
        }
      }
    } else {
      const deliverable = request.deliverable;
      oracleKind = "artifact";
      receiptId = deliverable.artifactReceipt?.id ?? null;
      const baseDir = deliverable.baseDir ?? request.cwd;
      const submission = toArtifactSubmission(deliverable, baseDir);

      if (submission === null) {
        failureTraces.push(
          "Missing ArtifactReceipt or artifactSubmission for non-code deliverable verification",
        );
      } else {
        const artifactResult = yield* Effect.promise(() =>
          verifyArtifactReceipt(submission, {
            attestationSecret: options.attestationSecret,
          }),
        );
        artifactVerification = artifactResult;
        checkedArtifacts.push(...artifactResult.artifact_ids);

        if (!artifactResult.valid) {
          failureTraces.push(
            `Artifact receipt verification failed: ${artifactResult.error_message ?? "invalid artifact receipt"}`,
          );
        }

        const hasOracleChecks =
          (deliverable.requiredSections?.length ?? 0) > 0 ||
          (deliverable.requiredCitations?.length ?? 0) > 0 ||
          (deliverable.minCitationCount ?? 0) > 0;

        if (hasOracleChecks) {
          const diskText = yield* Effect.promise(() =>
            readArtifactTexts(
              artifactResult.artifacts,
              submission.base_dir ?? baseDir,
              deliverable.artifactContents,
            ),
          );
          const combinedText = diskText.length > 0 ? diskText : submission.summary;
          const oracleCheck = evaluateCitationsAndSections(combinedText, deliverable);
          missingSections = oracleCheck.missingSections;
          missingCitations = oracleCheck.missingCitations;
          for (const msg of oracleCheck.citationFailures) {
            failureTraces.push(msg);
          }
        }
      }
    }

    const disposition: VerificationDisposition = blockedByInfra
      ? "blocked"
      : failureTraces.length > 0
        ? "failed"
        : "passed";
    const status = mapDispositionToRecordStatus(disposition);
    const nowIso = isoFromMillis(yield* Clock.currentTimeMillis);

    const summary =
      disposition === "passed"
        ? `VERIFIED (${verifierCategory}): ${filteredWorkerOutput.summary}`
        : disposition === "blocked"
          ? `BLOCKED (${verifierCategory}): ${workerBlockedDetail ?? failureTraces[0] ?? "verifier blocked"}`
          : `FAILED (${verifierCategory}): ${filteredWorkerOutput.ok ? (failureTraces[0] ?? "deliverable check failed") : filteredWorkerOutput.summary}`;

    const record = decodeVerificationRecord({
      id: verificationId,
      run_id: normalizeOpt(request.runId),
      attempt_id: normalizeOpt(request.attemptId),
      card_id: request.card.id,
      receipt_id: receiptId,
      verifier_agent_id: request.verifierAgentId.trim(),
      verifier_session_id: handle.sessionId,
      verifier_category: verifierCategory,
      oracle_kind: oracleKind,
      status,
      command: workerCommandLabel,
      exit_code: workerResult?.exitCode ?? null,
      summary,
      failure_trace: failureTraces.length > 0 ? failureTraces.join("\n\n") : null,
      checked_artifacts: [...new Set(checkedArtifacts)],
      verified_at: status === "passed" ? nowIso : null,
      created_at: nowIso,
    });

    return {
      disposition,
      record,
      filteredOutput: filteredWorkerOutput,
      commandOutputs,
      ...(gitVerification !== undefined ? { gitVerification } : {}),
      ...(artifactVerification !== undefined ? { artifactVerification } : {}),
      ...(writeScopeCheckedFiles !== undefined ? { writeScopeCheckedFiles } : {}),
      ...(missingSections !== undefined ? { missingSections } : {}),
      ...(missingCitations !== undefined ? { missingCitations } : {}),
    } satisfies VerificationGateResult;
  });

  return { verify } satisfies VerificationGateShape;
});

export class VerificationGate extends Context.Service<VerificationGate, VerificationGateShape>()(
  "@t3tools/bates-orchestrator/verifier/verifierGate/VerificationGate",
) {
  static readonly make = (options?: VerificationGateOptions): Layer.Layer<VerificationGate> =>
    Layer.effect(VerificationGate, makeVerificationGate(options)).pipe(
      Layer.provide(SecureRandom.layerWebCrypto),
    );

  static readonly layer: Layer.Layer<VerificationGate> = VerificationGate.make();
}
