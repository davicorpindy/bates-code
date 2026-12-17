// oxlint-disable-next-line effecttsgo/node-builtin-import -- git CLI verification runs via execFile
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 and HMAC-SHA256 attestation verification
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- disk stat and artifact SHA-256 verification
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- local repo/worktree and path mapping resolution
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  BatesArtifactDigest,
  BatesArtifactKind,
  type BatesCard,
  type BatesReceiptAttestation,
  BatesReceiptAttestation as BatesReceiptAttestationSchema,
  type BatesReceiptSubmission,
  type BatesReceiptTrustPolicy,
  BatesSha256,
  type BatesVerificationMode,
} from "@t3tools/contracts/bates";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { PolicyViolation } from "./errors.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const GIT_SHA_PATTERN = /^[0-9a-fA-F]{4,64}$/;
const GIT_EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const DEFAULT_ATTESTATION_MAX_SKEW_MS = 15 * 60 * 1000;
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\x00-\x1f\x7f]/;
const SCP_GIT_URL_PATTERN = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+)$/;
const GITHUB_REPO_PATTERN = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export interface PathMapping {
  readonly hostPrefix: string;
  readonly containerPrefix: string;
}

export interface RemoteGitConfig {
  readonly remoteUrl?: string | undefined;
  readonly mirrorsDir?: string | undefined;
  readonly githubRepo?: string | undefined;
  readonly githubToken?: string | undefined;
  readonly projectSlug?: string | undefined;
  readonly allowFileProtocolForTests?: boolean | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly verifyBranchRef?: boolean | undefined;
}

export interface ReceiptVerificationInput {
  readonly card: Pick<BatesCard, "id" | "repo" | "worktree_path">;
  readonly submission: BatesReceiptSubmission;
  readonly repo_path?: string | undefined;
  readonly worktree_path?: string | undefined;
  readonly remote_git?: RemoteGitConfig | undefined;
}

export interface ReceiptVerificationResult {
  readonly valid: boolean;
  readonly verification_mode: BatesVerificationMode;
  readonly branch: string;
  readonly commit_shas: ReadonlyArray<string>;
  readonly diffstat: string;
  readonly verification_details: Record<string, unknown>;
  readonly verified_at: string | null;
  readonly error_message?: string | undefined;
}

export interface ArtifactReceiptSubmission {
  readonly artifact_ids: ReadonlyArray<string>;
  readonly artifacts: ReadonlyArray<BatesArtifactDigest>;
  readonly oracle_command?: string | null | undefined;
  readonly oracle_exit_code?: number | null | undefined;
  readonly summary: string;
  readonly base_dir?: string | undefined;
  readonly require_files_on_disk?: boolean | undefined;
  readonly require_passing_oracle?: boolean | undefined;
  readonly attestation?:
    | {
        readonly verified_at: string;
        readonly nonce: string;
        readonly signature: string;
        readonly signer_id?: string | undefined;
      }
    | undefined;
}

export interface ArtifactReceiptVerificationResult {
  readonly valid: boolean;
  readonly verification_mode: "verified" | "client_attested" | "agent_asserted";
  readonly artifact_ids: ReadonlyArray<string>;
  readonly artifacts: ReadonlyArray<BatesArtifactDigest>;
  readonly summary: string;
  readonly verification_details: Record<string, unknown>;
  readonly verified_at: string | null;
  readonly error_message?: string | undefined;
}

export interface GitReceiptVerifierOptions {
  readonly now?: (() => Date) | undefined;
  readonly attestationSecret?: string | undefined;
  readonly maxAttestationSkewMs?: number | undefined;
  readonly pathMappings?: ReadonlyArray<PathMapping> | undefined;
  readonly remoteGit?: RemoteGitConfig | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

export type ClientAttestationPayload = Omit<BatesReceiptAttestation, "signature" | "mode"> & {
  readonly mode?: "client_attested" | undefined;
};

const decodeAttestation = Schema.decodeUnknownOption(BatesReceiptAttestationSchema);
const decodeArtifactDigest = Schema.decodeUnknownOption(BatesArtifactDigest);
const decodeArtifactKind = Schema.decodeUnknownOption(BatesArtifactKind);
const decodeSha256 = Schema.decodeUnknownOption(BatesSha256);

const defaultNowDate = (): Date => DateTime.toDate(DateTime.nowUnsafe());

function normalizeOpt(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readEnvFallback(
  env: Record<string, string | undefined>,
  primary: string,
  legacy: string,
): string | undefined {
  return normalizeOpt(env[primary]) ?? normalizeOpt(env[legacy]);
}

function normalizeCanonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalizeCanonicalValue);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) sorted[key] = normalizeCanonicalValue(entry);
  }
  return sorted;
}

/** Deterministic sorted-key JSON serialization used for HMAC attestation signatures. */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(normalizeCanonicalValue(value));
}

function buildUnsignedPayload(
  payload: ClientAttestationPayload,
): Omit<BatesReceiptAttestation, "signature"> {
  return {
    mode: "client_attested",
    branch: payload.branch,
    commit_shas: [...payload.commit_shas],
    diffstat: payload.diffstat,
    verified_at: payload.verified_at,
    nonce: payload.nonce,
    ...(payload.signer_id !== undefined ? { signer_id: payload.signer_id } : {}),
    ...(payload.repo_fingerprint !== undefined
      ? { repo_fingerprint: payload.repo_fingerprint }
      : {}),
    ...(payload.worktree_hint !== undefined ? { worktree_hint: payload.worktree_hint } : {}),
  };
}

function computeHmacHex(payload: unknown, secret: string): string {
  return NodeCrypto.createHmac("sha256", secret)
    .update(canonicalJsonStringify(payload), "utf8")
    .digest("hex");
}

/** Sign a client-attested receipt payload with HMAC-SHA256. */
export function signClientAttestation(
  payload: ClientAttestationPayload,
  secret: string,
): BatesReceiptAttestation {
  if (secret.trim().length === 0) {
    throw new PolicyViolation({
      reason: "validation_error",
      detail: "Attestation signing secret must be a non-empty string",
    });
  }
  const unsigned = buildUnsignedPayload(payload);
  const signed = { ...unsigned, signature: computeHmacHex(unsigned, secret) };
  const parsed = decodeAttestation(signed);
  if (parsed._tag === "None") {
    throw new PolicyViolation({
      reason: "validation_error",
      detail: "Invalid client attestation payload",
    });
  }
  return parsed.value;
}

/** Verify a client-attested HMAC-SHA256 signature and clock-skew window (fail-closed). */
export function verifyClientAttestation(
  attestation: unknown,
  secret: string | undefined,
  options?: {
    readonly now?: (() => Date) | Date | number | undefined;
    readonly maxSkewMs?: number | undefined;
  },
):
  | { readonly valid: true; readonly attestation: BatesReceiptAttestation }
  | { readonly valid: false; readonly reason: string; readonly error: string } {
  if (typeof secret !== "string" || secret.trim().length === 0) {
    return {
      valid: false,
      reason: "missing_secret",
      error: "Client attestation secret is not configured",
    };
  }
  const parsed = decodeAttestation(attestation);
  if (parsed._tag === "None") {
    return {
      valid: false,
      reason: "invalid_schema",
      error: "Malformed client attestation payload",
    };
  }
  const data = parsed.value;
  const verifiedMs = Date.parse(data.verified_at);
  if (!Number.isFinite(verifiedMs)) {
    return {
      valid: false,
      reason: "invalid_timestamp",
      error: "Attestation verified_at timestamp is invalid",
    };
  }
  const nowOpt = options?.now;
  const nowMs =
    typeof nowOpt === "function"
      ? nowOpt().getTime()
      : nowOpt instanceof Date
        ? nowOpt.getTime()
        : typeof nowOpt === "number"
          ? nowOpt
          : DateTime.toEpochMillis(DateTime.nowUnsafe());
  const maxSkewMs = options?.maxSkewMs ?? DEFAULT_ATTESTATION_MAX_SKEW_MS;
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxSkewMs) || maxSkewMs < 0) {
    return {
      valid: false,
      reason: "invalid_timestamp",
      error: "Invalid verification clock or skew window",
    };
  }
  const skewMs = Math.abs(nowMs - verifiedMs);
  if (skewMs > maxSkewMs) {
    return {
      valid: false,
      reason: "timestamp_skew_exceeded",
      error: `Attestation timestamp skew (${skewMs} ms) exceeds maximum allowed (${maxSkewMs} ms)`,
    };
  }
  const expectedHex = computeHmacHex(buildUnsignedPayload(data), secret);
  const actualHex = data.signature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(actualHex)) {
    return {
      valid: false,
      reason: "signature_mismatch",
      error: "Client attestation signature format is invalid",
    };
  }
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = Buffer.from(actualHex, "hex");
  if (
    expectedBuf.length !== actualBuf.length ||
    !NodeCrypto.timingSafeEqual(expectedBuf, actualBuf)
  ) {
    return {
      valid: false,
      reason: "signature_mismatch",
      error: "Client attestation HMAC signature verification failed",
    };
  }
  return { valid: true, attestation: data };
}

/** Parse `hostPrefix=containerPrefix` path mappings separated by commas or semicolons. */
export function parsePathMappings(raw?: string): ReadonlyArray<PathMapping> {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const mappings: Array<PathMapping> = [];
  for (const segment of raw.split(/[,;]/)) {
    const entry = segment.trim();
    const eqIndex = entry.indexOf("=");
    if (eqIndex <= 0) continue;
    const hostPrefix = entry.slice(0, eqIndex).trim().replace(/\\/g, "/").replace(/\/+$/, "");
    const containerPrefix = entry
      .slice(eqIndex + 1)
      .trim()
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (hostPrefix.length > 0 && containerPrefix.length > 0) {
      mappings.push({ hostPrefix, containerPrefix });
    }
  }
  return mappings;
}

function translateHostToContainerPath(
  inputPath: string,
  mappings: ReadonlyArray<PathMapping>,
): { readonly translated: string } | null {
  const normalized = inputPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.length === 0 || mappings.length === 0) return null;
  let best: { readonly prefixLen: number; readonly translated: string } | null = null;
  for (const mapping of mappings) {
    const prefix = mapping.hostPrefix.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized === prefix) {
      if (!best || prefix.length > best.prefixLen) {
        best = { prefixLen: prefix.length, translated: mapping.containerPrefix };
      }
    } else if (normalized.startsWith(`${prefix}/`)) {
      const rest = normalized.slice(prefix.length + 1);
      if (!best || prefix.length > best.prefixLen) {
        best = {
          prefixLen: prefix.length,
          translated: NodePath.posix.join(mapping.containerPrefix, rest),
        };
      }
    }
  }
  return best ? { translated: best.translated } : null;
}

export function redactRemoteSecrets(
  text: string,
  secrets: ReadonlyArray<string | undefined> = [],
): string {
  let out = text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, "$1***@")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      out = out.split(secret).join("***");
    }
  }
  return out;
}

function redactValue(value: unknown, secrets: ReadonlyArray<string | undefined>): unknown {
  if (typeof value === "string") return redactRemoteSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, secrets));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, secrets);
    }
    return out;
  }
  return value;
}

export function validateRemoteGitUrl(
  rawUrl: string,
  allowFileProtocolForTests = false,
):
  | {
      readonly ok: true;
      readonly url: string;
      readonly sanitizedUrl: string;
      readonly secrets: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly error: string } {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0)
    return { ok: false, error: "Remote git URL must be a non-empty string" };
  if (trimmed.startsWith("-"))
    return { ok: false, error: 'Remote git URL must not start with "-"' };
  if (CONTROL_OR_WHITESPACE_PATTERN.test(trimmed)) {
    return { ok: false, error: "Remote git URL must not contain whitespace or control characters" };
  }
  if (trimmed.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: "Remote git URL is malformed" };
    }
    const secrets: Array<string> = [];
    if (parsed.password) secrets.push(parsed.password);
    if (parsed.username && parsed.password) secrets.push(`${parsed.username}:${parsed.password}`);
    const sanitized = new URL(parsed.toString());
    if (sanitized.username || sanitized.password) {
      sanitized.username = "***";
      sanitized.password = "";
    }
    if (parsed.protocol === "file:") {
      if (!allowFileProtocolForTests) {
        return {
          ok: false,
          error:
            "Remote git URL with file:// protocol is disallowed unless allowFileProtocolForTests is true",
        };
      }
      if (!parsed.pathname || parsed.pathname === "/") {
        return { ok: false, error: "file:// remote git URL must specify a repository path" };
      }
      return { ok: true, url: trimmed, sanitizedUrl: sanitized.toString(), secrets };
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") {
      return { ok: false, error: `Unsupported remote git URL protocol "${parsed.protocol}"` };
    }
    if (!parsed.hostname || parsed.hostname.startsWith("-")) {
      return { ok: false, error: "Remote git URL hostname is invalid" };
    }
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
      return { ok: false, error: "Remote git URL path is invalid" };
    }
    return { ok: true, url: trimmed, sanitizedUrl: sanitized.toString(), secrets };
  }
  const scpMatch = SCP_GIT_URL_PATTERN.exec(trimmed);
  if (!scpMatch) {
    return { ok: false, error: "Remote git URL must use https://, ssh://, or git@host:owner/repo" };
  }
  const [, user, host, repoPath] = scpMatch;
  if (!user || !host || !repoPath || user.startsWith("-") || host.startsWith("-")) {
    return { ok: false, error: "Invalid SCP-style remote git URL" };
  }
  const parts = repoPath.split("/");
  if (
    repoPath.startsWith("-") ||
    repoPath.startsWith("/") ||
    parts.some((s) => !s || s === "." || s === "..")
  ) {
    return { ok: false, error: "Invalid repository path in SCP-style remote git URL" };
  }
  return { ok: true, url: trimmed, sanitizedUrl: trimmed, secrets: [] };
}

async function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  secrets: ReadonlyArray<string | undefined> = [],
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return {
      ok: true,
      stdout: stdout.trim(),
      stderr: redactRemoteSecrets(stderr.trim(), secrets),
    };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    const rawStderr =
      typeof e.stderr === "string" && e.stderr.trim().length > 0
        ? e.stderr.trim()
        : typeof e.message === "string"
          ? e.message
          : "git command failed";
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout.trim() : "",
      stderr: redactRemoteSecrets(rawStderr, secrets),
    };
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

function buildFailure(
  mode: BatesVerificationMode,
  branch: string,
  commitShas: ReadonlyArray<string>,
  diffstat: string,
  errorMessage: string,
  details: Record<string, unknown>,
  secrets: ReadonlyArray<string | undefined> = [],
): ReceiptVerificationResult {
  return {
    valid: false,
    verification_mode: mode,
    branch,
    commit_shas: commitShas,
    diffstat,
    verification_details: redactValue(details, secrets) as Record<string, unknown>,
    verified_at: null,
    error_message: redactRemoteSecrets(errorMessage, secrets),
  };
}

function validateSubmissionScalars(
  mode: BatesVerificationMode,
  branch: string,
  commitShas: ReadonlyArray<string>,
  diffstat: string,
  testCommand: string,
  testExitCode: number,
  secrets: ReadonlyArray<string | undefined> = [],
): ReceiptVerificationResult | null {
  if (branch.length === 0) {
    return buildFailure(
      mode,
      branch,
      commitShas,
      diffstat,
      "Receipt branch must be a non-empty string",
      { reason: "missing_branch" },
      secrets,
    );
  }
  if (commitShas.length === 0) {
    return buildFailure(
      mode,
      branch,
      commitShas,
      diffstat,
      "Receipt commit_shas must contain at least one commit SHA",
      { reason: "empty_commit_shas" },
      secrets,
    );
  }
  for (const sha of commitShas) {
    if (!GIT_SHA_PATTERN.test(sha)) {
      return buildFailure(
        mode,
        branch,
        commitShas,
        diffstat,
        `Malformed commit SHA "${sha}"`,
        { reason: "malformed_commit_sha", invalid_sha: sha },
        secrets,
      );
    }
  }
  if (testCommand.trim().length === 0) {
    return buildFailure(
      mode,
      branch,
      commitShas,
      diffstat,
      "Receipt test_command must be a non-empty string",
      { reason: "missing_test_command" },
      secrets,
    );
  }
  if (!Number.isInteger(testExitCode)) {
    return buildFailure(
      mode,
      branch,
      commitShas,
      diffstat,
      "Receipt test_exit_code must be an integer",
      { reason: "invalid_test_exit_code" },
      secrets,
    );
  }
  return null;
}

async function computeGitDiffstat(
  gitDir: string,
  resolvedShas: ReadonlyArray<string>,
): Promise<string> {
  if (resolvedShas.length === 1) {
    const res = await runGit(gitDir, ["show", "--stat", "--format=", resolvedShas[0]!]);
    return res.ok ? res.stdout : "";
  }
  const firstSha = resolvedShas[0]!;
  const lastSha = resolvedShas[resolvedShas.length - 1]!;
  const parent = await runGit(gitDir, ["rev-parse", "--verify", `${firstSha}^`]);
  const baseRef = parent.ok ? parent.stdout : GIT_EMPTY_TREE_SHA;
  const res = await runGit(gitDir, ["diff", "--shortstat", baseRef, lastSha]);
  return res.ok ? res.stdout : "";
}

/** Assert that `mode` is permitted by an optional `BatesReceiptTrustPolicy`. */
export function assertReceiptTrustPolicy(
  cardId: string,
  mode: BatesVerificationMode,
  policy: BatesReceiptTrustPolicy | null | undefined,
): Effect.Effect<void, PolicyViolation> {
  if (!policy || policy.allowed_modes.includes(mode)) {
    return Effect.void;
  }
  return Effect.fail(
    new PolicyViolation({
      reason: "policy_violation",
      cardId,
      detail: `Receipt verification_mode '${mode}' is disallowed by board receipt_policy (allowed_modes: ${policy.allowed_modes.join(", ")})`,
    }),
  );
}

/**
 * 4-tier Git proof-of-work verifier (`verified`, `client_attested`, `verified_remote`, `agent_asserted`).
 */
export class GitReceiptVerifier {
  private readonly now: () => Date;
  private readonly hasExplicitSecret: boolean;
  private readonly explicitSecret: string | undefined;
  private readonly maxAttestationSkewMs: number | undefined;
  private readonly pathMappings: ReadonlyArray<PathMapping> | undefined;
  private readonly remoteGit: RemoteGitConfig | undefined;
  private readonly env: Record<string, string | undefined>;

  constructor(options?: GitReceiptVerifierOptions) {
    this.now = options?.now ?? defaultNowDate;
    this.hasExplicitSecret = typeof options?.attestationSecret === "string";
    this.explicitSecret = normalizeOpt(options?.attestationSecret);
    this.maxAttestationSkewMs = options?.maxAttestationSkewMs;
    this.pathMappings = options?.pathMappings;
    this.remoteGit = options?.remoteGit;
    this.env = options?.env ?? process.env;
  }

  private resolveSecret(): string | undefined {
    return this.hasExplicitSecret
      ? this.explicitSecret
      : readEnvFallback(this.env, "BATES_ATTESTATION_SECRET", "BUREAUHAUS_ATTESTATION_SECRET");
  }

  private resolveRemoteConfig(input: ReceiptVerificationInput): RemoteGitConfig | undefined {
    const base = this.remoteGit;
    const ov = input.remote_git;
    const remoteUrl = normalizeOpt(ov?.remoteUrl) ?? normalizeOpt(base?.remoteUrl);
    const githubRepo = normalizeOpt(ov?.githubRepo) ?? normalizeOpt(base?.githubRepo);
    if (!remoteUrl && !githubRepo) return undefined;
    return {
      remoteUrl,
      mirrorsDir:
        normalizeOpt(ov?.mirrorsDir) ??
        normalizeOpt(base?.mirrorsDir) ??
        readEnvFallback(this.env, "BATES_MIRRORS_DIR", "BUREAUHAUS_MIRRORS_DIR"),
      githubRepo,
      githubToken:
        normalizeOpt(ov?.githubToken) ??
        normalizeOpt(base?.githubToken) ??
        readEnvFallback(this.env, "BATES_GITHUB_TOKEN", "BUREAUHAUS_GITHUB_TOKEN") ??
        normalizeOpt(this.env["GITHUB_TOKEN"]),
      projectSlug:
        normalizeOpt(ov?.projectSlug) ??
        normalizeOpt(base?.projectSlug) ??
        normalizeOpt(input.card.repo),
      allowFileProtocolForTests: ov?.allowFileProtocolForTests ?? base?.allowFileProtocolForTests,
      fetchFn: ov?.fetchFn ?? base?.fetchFn,
      timeoutMs: ov?.timeoutMs ?? base?.timeoutMs,
      verifyBranchRef: ov?.verifyBranchRef ?? base?.verifyBranchRef,
    };
  }

  private async resolveGitDir(
    rawGitDir: string,
  ): Promise<{ readonly gitDir: string; readonly translatedFrom?: string }> {
    const mappings =
      this.pathMappings ??
      parsePathMappings(
        readEnvFallback(this.env, "BATES_PATH_MAPPINGS", "BUREAUHAUS_PATH_MAPPINGS"),
      );
    const mapped = translateHostToContainerPath(rawGitDir, mappings);
    if (!mapped) return { gitDir: rawGitDir };
    const [rawOk, mappedOk] = await Promise.all([
      isDirectory(NodePath.resolve(rawGitDir)),
      isDirectory(NodePath.resolve(mapped.translated)),
    ]);
    return !rawOk || mappedOk
      ? { gitDir: mapped.translated, translatedFrom: rawGitDir }
      : { gitDir: rawGitDir };
  }

  async verify(input: ReceiptVerificationInput): Promise<ReceiptVerificationResult> {
    const { card, submission } = input;
    const rawShas = submission.commit_shas.map((s) => s.trim());
    const branch = normalizeOpt(submission.branch) ?? "";
    const hasDiffstat = typeof submission.diffstat === "string";
    const diffstat = hasDiffstat ? submission.diffstat!.trim() : "";

    const rawGitDir =
      normalizeOpt(input.worktree_path) ??
      normalizeOpt(submission.worktree_path) ??
      normalizeOpt(card.worktree_path) ??
      normalizeOpt(input.repo_path) ??
      normalizeOpt(submission.repo_path);

    const remoteConfig = this.resolveRemoteConfig(input);

    if (rawGitDir) {
      const resolved = await this.resolveGitDir(rawGitDir);
      if (await isDirectory(NodePath.resolve(resolved.gitDir))) {
        return this.verifyLocalGit(
          resolved.gitDir,
          resolved.translatedFrom,
          branch,
          rawShas,
          diffstat,
          submission.test_command,
          submission.test_exit_code,
        );
      }
      if (submission.attestation === undefined && remoteConfig === undefined) {
        return this.verifyLocalGit(
          resolved.gitDir,
          resolved.translatedFrom,
          branch,
          rawShas,
          diffstat,
          submission.test_command,
          submission.test_exit_code,
        );
      }
    }

    if (submission.attestation !== undefined) {
      return this.verifyAttested(
        submission.attestation,
        branch,
        rawShas,
        hasDiffstat,
        diffstat,
        submission.test_command,
        submission.test_exit_code,
      );
    }

    if (remoteConfig !== undefined) {
      return this.verifyRemote(
        branch,
        rawShas,
        diffstat,
        submission.test_command,
        submission.test_exit_code,
        remoteConfig,
      );
    }

    const scalarErr = validateSubmissionScalars(
      "agent_asserted",
      branch,
      rawShas,
      diffstat,
      submission.test_command,
      submission.test_exit_code,
    );
    if (scalarErr) return scalarErr;

    return {
      valid: true,
      verification_mode: "agent_asserted",
      branch,
      commit_shas: rawShas,
      diffstat,
      verification_details: {
        reason: "no_local_git_path",
        test_command: submission.test_command.trim(),
        test_exit_code: submission.test_exit_code,
      },
      verified_at: null,
    };
  }

  verifyEffect = Effect.fn("GitReceiptVerifier.verify")((input: ReceiptVerificationInput) =>
    Effect.promise(() => this.verify(input)),
  );

  private async verifyLocalGit(
    gitDirInput: string,
    translatedFrom: string | undefined,
    submittedBranch: string,
    commitShas: ReadonlyArray<string>,
    submittedDiffstat: string,
    testCommand: string,
    testExitCode: number,
  ): Promise<ReceiptVerificationResult> {
    const gitDir = NodePath.resolve(gitDirInput);
    const mapping = translatedFrom
      ? { translated_from: translatedFrom, resolved_git_dir: gitDir }
      : {};
    if (!(await isDirectory(gitDir))) {
      return buildFailure(
        "verified",
        submittedBranch,
        commitShas,
        submittedDiffstat,
        `Git directory does not exist: ${gitDir}`,
        { git_dir: gitDir, ...mapping, reason: "missing_directory" },
      );
    }
    const repoCheck = await runGit(gitDir, ["rev-parse", "--git-dir"]);
    if (!repoCheck.ok) {
      return buildFailure(
        "verified",
        submittedBranch,
        commitShas,
        submittedDiffstat,
        `Path is not a git repository: ${gitDir}`,
        { git_dir: gitDir, ...mapping, reason: "not_a_git_repo", git_error: repoCheck.stderr },
      );
    }
    if (commitShas.length === 0) {
      return buildFailure(
        "verified",
        submittedBranch,
        commitShas,
        submittedDiffstat,
        "Receipt commit_shas must be non-empty",
        { git_dir: gitDir, ...mapping, reason: "empty_commit_shas" },
      );
    }

    const resolvedShas: Array<string> = [];
    for (const sha of commitShas) {
      if (!GIT_SHA_PATTERN.test(sha)) {
        return buildFailure(
          "verified",
          submittedBranch,
          commitShas,
          submittedDiffstat,
          `Malformed commit SHA "${sha}"`,
          { git_dir: gitDir, ...mapping, reason: "malformed_commit_sha", invalid_sha: sha },
        );
      }
      const res = await runGit(gitDir, ["rev-parse", "--verify", `${sha}^{commit}`]);
      if (!res.ok || res.stdout.length === 0) {
        return buildFailure(
          "verified",
          submittedBranch,
          commitShas,
          submittedDiffstat,
          `Commit SHA "${sha}" does not exist in repository ${gitDir}`,
          {
            git_dir: gitDir,
            ...mapping,
            reason: "commit_not_found",
            invalid_sha: sha,
            git_error: res.stderr,
          },
        );
      }
      resolvedShas.push(res.stdout);
    }

    const headRes = await runGit(gitDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const headBranch = headRes.ok ? headRes.stdout : "";
    const branch = submittedBranch.length > 0 ? submittedBranch : headBranch;
    const scalarErr = validateSubmissionScalars(
      "verified",
      branch,
      resolvedShas,
      submittedDiffstat,
      testCommand,
      testExitCode,
    );
    if (scalarErr) return scalarErr;

    const computedDiffstat = await computeGitDiffstat(gitDir, resolvedShas);
    return {
      valid: true,
      verification_mode: "verified",
      branch,
      commit_shas: resolvedShas,
      diffstat: computedDiffstat.length > 0 ? computedDiffstat : submittedDiffstat,
      verification_details: {
        git_dir: gitDir,
        ...mapping,
        head_branch: headBranch || null,
        submitted_branch: submittedBranch || null,
        resolved_shas: resolvedShas,
        computed_diffstat: computedDiffstat,
        test_command: testCommand.trim(),
        test_exit_code: testExitCode,
      },
      verified_at: this.now().toISOString(),
    };
  }

  private verifyAttested(
    attestation: BatesReceiptAttestation,
    branch: string,
    commitShas: ReadonlyArray<string>,
    hasSubmittedDiffstat: boolean,
    submittedDiffstat: string,
    testCommand: string,
    testExitCode: number,
  ): ReceiptVerificationResult {
    const scalarErr = validateSubmissionScalars(
      "client_attested",
      branch,
      commitShas,
      submittedDiffstat,
      testCommand,
      testExitCode,
    );
    if (scalarErr) return scalarErr;

    const verified = verifyClientAttestation(attestation, this.resolveSecret(), {
      now: this.now,
      maxSkewMs: this.maxAttestationSkewMs,
    });
    if (!verified.valid) {
      return buildFailure(
        "client_attested",
        branch,
        commitShas,
        submittedDiffstat,
        verified.error,
        { reason: verified.reason },
      );
    }
    const att = verified.attestation;
    if (att.branch.trim() !== branch) {
      return buildFailure(
        "client_attested",
        branch,
        commitShas,
        submittedDiffstat,
        `Attestation branch "${att.branch}" does not match "${branch}"`,
        { reason: "attestation_branch_mismatch" },
      );
    }
    const attShas = att.commit_shas.map((s) => s.trim());
    if (attShas.length !== commitShas.length || !attShas.every((s, idx) => s === commitShas[idx])) {
      return buildFailure(
        "client_attested",
        branch,
        commitShas,
        submittedDiffstat,
        "Attestation commit_shas do not match submission commit_shas",
        { reason: "attestation_commit_shas_mismatch" },
      );
    }
    const attDiff = att.diffstat.trim();
    if (hasSubmittedDiffstat && attDiff !== submittedDiffstat) {
      return buildFailure(
        "client_attested",
        branch,
        commitShas,
        submittedDiffstat,
        "Attestation diffstat does not match submission diffstat",
        { reason: "attestation_diffstat_mismatch" },
      );
    }

    return {
      valid: true,
      verification_mode: "client_attested",
      branch,
      commit_shas: commitShas,
      diffstat: attDiff,
      verification_details: {
        attestation_mode: att.mode,
        signer_id: att.signer_id ?? null,
        nonce: att.nonce,
        attestation_verified_at: att.verified_at,
        test_command: testCommand.trim(),
        test_exit_code: testExitCode,
      },
      verified_at: this.now().toISOString(),
    };
  }

  private async verifyRemote(
    branch: string,
    commitShas: ReadonlyArray<string>,
    submittedDiffstat: string,
    testCommand: string,
    testExitCode: number,
    config: RemoteGitConfig,
  ): Promise<ReceiptVerificationResult> {
    const secrets = [config.githubToken];
    const scalarErr = validateSubmissionScalars(
      "verified_remote",
      branch,
      commitShas,
      submittedDiffstat,
      testCommand,
      testExitCode,
      secrets,
    );
    if (scalarErr) return scalarErr;

    const remoteUrl = normalizeOpt(config.remoteUrl);
    if (remoteUrl) {
      return this.verifyRemoteMirror(
        branch,
        commitShas,
        submittedDiffstat,
        testCommand,
        testExitCode,
        remoteUrl,
        config,
        secrets,
      );
    }
    if (normalizeOpt(config.githubRepo)) {
      return this.verifyRemoteGithub(
        branch,
        commitShas,
        submittedDiffstat,
        testCommand,
        testExitCode,
        config,
        secrets,
      );
    }
    return buildFailure(
      "verified_remote",
      branch,
      commitShas,
      submittedDiffstat,
      "Remote git verification requires remoteUrl + mirrorsDir or githubRepo",
      { reason: "missing_remote_git_config" },
      secrets,
    );
  }

  private async verifyRemoteMirror(
    branch: string,
    commitShas: ReadonlyArray<string>,
    submittedDiffstat: string,
    testCommand: string,
    testExitCode: number,
    rawRemoteUrl: string,
    config: RemoteGitConfig,
    baseSecrets: ReadonlyArray<string | undefined>,
  ): Promise<ReceiptVerificationResult> {
    const urlCheck = validateRemoteGitUrl(rawRemoteUrl, config.allowFileProtocolForTests === true);
    if (!urlCheck.ok) {
      return buildFailure(
        "verified_remote",
        branch,
        commitShas,
        submittedDiffstat,
        urlCheck.error,
        { remote_source: "git_mirror", reason: "invalid_remote_url" },
        [...baseSecrets, rawRemoteUrl],
      );
    }
    const allSecrets = [...baseSecrets, ...urlCheck.secrets];
    const rawMirrorsDir = normalizeOpt(config.mirrorsDir);
    if (!rawMirrorsDir) {
      return buildFailure(
        "verified_remote",
        branch,
        commitShas,
        submittedDiffstat,
        "Remote git mirror verification requires mirrorsDir",
        { remote_source: "git_mirror", reason: "missing_mirrors_dir" },
        allSecrets,
      );
    }
    const resolvedMirrors = NodePath.resolve(rawMirrorsDir);
    const slugBase =
      normalizeOpt(config.projectSlug) ??
      NodeCrypto.createHash("sha256").update(urlCheck.sanitizedUrl).digest("hex").slice(0, 12);
    const safeSlug =
      slugBase.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "") || "mirror";
    const mirrorDir = NodePath.resolve(resolvedMirrors, `${safeSlug}.git`);
    const timeoutMs = config.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    await NodeFSP.mkdir(resolvedMirrors, { recursive: true });

    if (!(await isDirectory(mirrorDir))) {
      const cloneRes = await runGit(
        resolvedMirrors,
        ["clone", "--mirror", "--", urlCheck.url, mirrorDir],
        timeoutMs,
        allSecrets,
      );
      if (!cloneRes.ok) {
        return buildFailure(
          "verified_remote",
          branch,
          commitShas,
          submittedDiffstat,
          `Failed to clone remote mirror for ${urlCheck.sanitizedUrl}`,
          {
            remote_source: "git_mirror",
            reason: "mirror_clone_failed",
            git_error: cloneRes.stderr,
          },
          allSecrets,
        );
      }
    } else {
      const setUrl = await runGit(
        mirrorDir,
        ["remote", "set-url", "origin", "--", urlCheck.url],
        timeoutMs,
        allSecrets,
      );
      if (!setUrl.ok) {
        return buildFailure(
          "verified_remote",
          branch,
          commitShas,
          submittedDiffstat,
          `Failed to update remote URL on mirror ${mirrorDir}`,
          {
            remote_source: "git_mirror",
            reason: "mirror_remote_set_url_failed",
            git_error: setUrl.stderr,
          },
          allSecrets,
        );
      }
      const fetchRes = await runGit(
        mirrorDir,
        ["fetch", "--prune", "origin"],
        timeoutMs,
        allSecrets,
      );
      if (!fetchRes.ok) {
        return buildFailure(
          "verified_remote",
          branch,
          commitShas,
          submittedDiffstat,
          `Failed to fetch remote mirror from ${urlCheck.sanitizedUrl}`,
          {
            remote_source: "git_mirror",
            reason: "mirror_fetch_failed",
            git_error: fetchRes.stderr,
          },
          allSecrets,
        );
      }
    }

    const resolvedShas: Array<string> = [];
    for (const sha of commitShas) {
      const rev = await runGit(
        mirrorDir,
        ["rev-parse", "--verify", `${sha}^{commit}`],
        timeoutMs,
        allSecrets,
      );
      if (!rev.ok || rev.stdout.length === 0) {
        return buildFailure(
          "verified_remote",
          branch,
          commitShas,
          submittedDiffstat,
          `Commit SHA "${sha}" does not exist in remote mirror ${urlCheck.sanitizedUrl}`,
          { remote_source: "git_mirror", reason: "commit_not_found", invalid_sha: sha },
          allSecrets,
        );
      }
      resolvedShas.push(rev.stdout);
    }

    let resolvedRef: string | null = null;
    for (const candidate of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
      if (
        (
          await runGit(
            mirrorDir,
            ["show-ref", "--verify", "--quiet", candidate],
            timeoutMs,
            allSecrets,
          )
        ).ok
      ) {
        resolvedRef = candidate;
        break;
      }
    }
    if (resolvedRef !== null) {
      for (const sha of resolvedShas) {
        const anc = await runGit(
          mirrorDir,
          ["merge-base", "--is-ancestor", sha, resolvedRef],
          timeoutMs,
          allSecrets,
        );
        if (!anc.ok) {
          return buildFailure(
            "verified_remote",
            branch,
            resolvedShas,
            submittedDiffstat,
            `Commit SHA "${sha}" is not an ancestor of branch "${branch}"`,
            { remote_source: "git_mirror", reason: "commit_not_on_branch", invalid_sha: sha },
            allSecrets,
          );
        }
      }
    } else if (config.verifyBranchRef === true) {
      return buildFailure(
        "verified_remote",
        branch,
        resolvedShas,
        submittedDiffstat,
        `Branch ref "${branch}" was not found in remote mirror`,
        { remote_source: "git_mirror", reason: "branch_not_found" },
        allSecrets,
      );
    }

    const computedDiffstat = await computeGitDiffstat(mirrorDir, resolvedShas);
    return {
      valid: true,
      verification_mode: "verified_remote",
      branch,
      commit_shas: resolvedShas,
      diffstat: computedDiffstat.length > 0 ? computedDiffstat : submittedDiffstat,
      verification_details: redactValue(
        {
          remote_source: "git_mirror",
          remote_url: urlCheck.sanitizedUrl,
          resolved_branch_ref: resolvedRef,
          resolved_shas: resolvedShas,
          test_command: testCommand.trim(),
          test_exit_code: testExitCode,
        },
        allSecrets,
      ) as Record<string, unknown>,
      verified_at: this.now().toISOString(),
    };
  }

  private async verifyRemoteGithub(
    branch: string,
    commitShas: ReadonlyArray<string>,
    submittedDiffstat: string,
    testCommand: string,
    testExitCode: number,
    config: RemoteGitConfig,
    secrets: ReadonlyArray<string | undefined>,
  ): Promise<ReceiptVerificationResult> {
    const rawRepo = normalizeOpt(config.githubRepo) ?? "";
    const match = GITHUB_REPO_PATTERN.exec(rawRepo);
    if (!match || rawRepo.startsWith("-")) {
      return buildFailure(
        "verified_remote",
        branch,
        commitShas,
        submittedDiffstat,
        'githubRepo must match "<owner>/<repo>"',
        { remote_source: "github_api", reason: "invalid_github_repo" },
        secrets,
      );
    }
    const [, owner, repo] = match;
    const fetchFn = config.fetchFn ?? fetch;
    const timeoutMs = config.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "bates-receipt-verifier",
      ...(config.githubToken ? { Authorization: `Bearer ${config.githubToken}` } : {}),
    };

    const resolvedShas: Array<string> = [];
    for (const sha of commitShas) {
      const url = `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`;
      try {
        const res = await fetchFn(url, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          return buildFailure(
            "verified_remote",
            branch,
            commitShas,
            submittedDiffstat,
            `Commit SHA "${sha}" lookup failed with HTTP ${res.status}`,
            {
              remote_source: "github_api",
              reason: res.status === 404 ? "commit_not_found" : "github_api_http_error",
              http_status: res.status,
            },
            secrets,
          );
        }
        const data = (await res.json()) as { sha?: unknown };
        if (typeof data.sha !== "string" || !GIT_SHA_PATTERN.test(data.sha.trim())) {
          return buildFailure(
            "verified_remote",
            branch,
            commitShas,
            submittedDiffstat,
            `Malformed commit payload for "${sha}"`,
            { remote_source: "github_api", reason: "github_api_invalid_payload" },
            secrets,
          );
        }
        resolvedShas.push(data.sha.trim());
      } catch (err) {
        return buildFailure(
          "verified_remote",
          branch,
          commitShas,
          submittedDiffstat,
          `GitHub API request failed: ${err instanceof Error ? err.message : String(err)}`,
          { remote_source: "github_api", reason: "github_api_network_error" },
          secrets,
        );
      }
    }

    return {
      valid: true,
      verification_mode: "verified_remote",
      branch,
      commit_shas: resolvedShas,
      diffstat: submittedDiffstat,
      verification_details: redactValue(
        {
          remote_source: "github_api",
          github_repo: `${owner}/${repo}`,
          resolved_shas: resolvedShas,
          test_command: testCommand.trim(),
          test_exit_code: testExitCode,
        },
        secrets,
      ) as Record<string, unknown>,
      verified_at: this.now().toISOString(),
    };
  }
}

/** Validate a non-code `ArtifactReceipt` submission with optional disk SHA-256 verification. */
export async function verifyArtifactReceipt(
  submission: ArtifactReceiptSubmission,
  options?: {
    readonly now?: (() => Date) | undefined;
    readonly attestationSecret?: string | undefined;
  },
): Promise<ArtifactReceiptVerificationResult> {
  const now = options?.now ?? defaultNowDate;
  const artifactIds = submission.artifact_ids.map((id) => id.trim()).filter((id) => id.length > 0);
  if (artifactIds.length === 0) {
    return {
      valid: false,
      verification_mode: "agent_asserted",
      artifact_ids: [],
      artifacts: [],
      summary: submission.summary,
      verification_details: { reason: "empty_artifact_ids" },
      verified_at: null,
      error_message: "Artifact receipt must reference at least one artifact_id",
    };
  }

  if (submission.artifacts.length !== artifactIds.length) {
    return {
      valid: false,
      verification_mode: "agent_asserted",
      artifact_ids: artifactIds,
      artifacts: submission.artifacts,
      summary: submission.summary,
      verification_details: { reason: "artifact_digest_count_mismatch" },
      verified_at: null,
      error_message: "Artifact receipt artifacts array must match artifact_ids",
    };
  }

  const validArtifacts: Array<BatesArtifactDigest> = [];
  for (let i = 0; i < submission.artifacts.length; i += 1) {
    const raw = submission.artifacts[i]!;
    const decoded = decodeArtifactDigest(raw);
    if (
      decoded._tag === "None" ||
      decodeArtifactKind(raw.kind)._tag === "None" ||
      decodeSha256(raw.sha256)._tag === "None"
    ) {
      return {
        valid: false,
        verification_mode: "agent_asserted",
        artifact_ids: artifactIds,
        artifacts: submission.artifacts,
        summary: submission.summary,
        verification_details: { reason: "invalid_artifact_digest", index: i },
        verified_at: null,
        error_message: `Invalid artifact digest at index ${i}`,
      };
    }
    if (decoded.value.artifact_id !== artifactIds[i]) {
      return {
        valid: false,
        verification_mode: "agent_asserted",
        artifact_ids: artifactIds,
        artifacts: submission.artifacts,
        summary: submission.summary,
        verification_details: { reason: "artifact_id_mismatch", index: i },
        verified_at: null,
        error_message: `Artifact digest at index ${i} does not match artifact_id "${artifactIds[i]}"`,
      };
    }
    validArtifacts.push(decoded.value);
  }

  if (
    submission.require_passing_oracle &&
    (submission.oracle_exit_code === undefined ||
      submission.oracle_exit_code === null ||
      submission.oracle_exit_code !== 0)
  ) {
    return {
      valid: false,
      verification_mode: "agent_asserted",
      artifact_ids: artifactIds,
      artifacts: validArtifacts,
      summary: submission.summary,
      verification_details: {
        reason: "oracle_failed",
        oracle_exit_code: submission.oracle_exit_code ?? null,
      },
      verified_at: null,
      error_message: `Artifact oracle failed with exit code ${String(submission.oracle_exit_code ?? "null")}`,
    };
  }

  if (submission.base_dir !== undefined) {
    const resolvedBase = NodePath.resolve(submission.base_dir);
    let verifiedCount = 0;
    for (const artifact of validArtifacts) {
      const targetPath = NodePath.isAbsolute(artifact.storage_path)
        ? NodePath.resolve(artifact.storage_path)
        : NodePath.resolve(resolvedBase, artifact.storage_path);
      const rel = NodePath.relative(resolvedBase, targetPath);
      if (rel.startsWith("..") || NodePath.isAbsolute(rel)) {
        return {
          valid: false,
          verification_mode: "verified",
          artifact_ids: artifactIds,
          artifacts: validArtifacts,
          summary: submission.summary,
          verification_details: { reason: "path_traversal", artifact_id: artifact.artifact_id },
          verified_at: null,
          error_message: `Artifact path escapes base_dir: ${artifact.storage_path}`,
        };
      }
      try {
        const bytes = await NodeFSP.readFile(targetPath);
        const actualSha = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        if (actualSha !== artifact.sha256.toLowerCase()) {
          return {
            valid: false,
            verification_mode: "verified",
            artifact_ids: artifactIds,
            artifacts: validArtifacts,
            summary: submission.summary,
            verification_details: {
              reason: "sha256_mismatch",
              artifact_id: artifact.artifact_id,
              expected_sha256: artifact.sha256,
              actual_sha256: actualSha,
            },
            verified_at: null,
            error_message: `Artifact "${artifact.artifact_id}" SHA-256 mismatch`,
          };
        }
        if (bytes.byteLength !== artifact.byte_size) {
          return {
            valid: false,
            verification_mode: "verified",
            artifact_ids: artifactIds,
            artifacts: validArtifacts,
            summary: submission.summary,
            verification_details: {
              reason: "byte_size_mismatch",
              artifact_id: artifact.artifact_id,
              expected_byte_size: artifact.byte_size,
              actual_byte_size: bytes.byteLength,
            },
            verified_at: null,
            error_message: `Artifact "${artifact.artifact_id}" byte_size mismatch`,
          };
        }
        verifiedCount += 1;
      } catch {
        if (submission.require_files_on_disk !== false) {
          return {
            valid: false,
            verification_mode: "verified",
            artifact_ids: artifactIds,
            artifacts: validArtifacts,
            summary: submission.summary,
            verification_details: {
              reason: "artifact_file_missing",
              artifact_id: artifact.artifact_id,
            },
            verified_at: null,
            error_message: `Artifact file missing on disk: ${artifact.storage_path}`,
          };
        }
      }
    }
    if (verifiedCount === validArtifacts.length) {
      return {
        valid: true,
        verification_mode: "verified",
        artifact_ids: artifactIds,
        artifacts: validArtifacts,
        summary: submission.summary,
        verification_details: { verified_artifact_count: verifiedCount },
        verified_at: now().toISOString(),
      };
    }
  }

  if (submission.attestation !== undefined) {
    const secret = options?.attestationSecret;
    if (!secret || secret.trim().length === 0) {
      return {
        valid: false,
        verification_mode: "client_attested",
        artifact_ids: artifactIds,
        artifacts: validArtifacts,
        summary: submission.summary,
        verification_details: { reason: "missing_secret" },
        verified_at: null,
        error_message: "Client attestation secret is not configured",
      };
    }
    const expected = computeHmacHex(
      {
        artifact_ids: artifactIds,
        sha256s: validArtifacts.map((a) => a.sha256),
        verified_at: submission.attestation.verified_at,
        nonce: submission.attestation.nonce,
      },
      secret,
    );
    const actual = submission.attestation.signature.trim().toLowerCase();
    if (
      !/^[0-9a-f]{64}$/.test(actual) ||
      !NodeCrypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"))
    ) {
      return {
        valid: false,
        verification_mode: "client_attested",
        artifact_ids: artifactIds,
        artifacts: validArtifacts,
        summary: submission.summary,
        verification_details: { reason: "signature_mismatch" },
        verified_at: null,
        error_message: "Artifact attestation HMAC signature mismatch",
      };
    }
    return {
      valid: true,
      verification_mode: "client_attested",
      artifact_ids: artifactIds,
      artifacts: validArtifacts,
      summary: submission.summary,
      verification_details: { nonce: submission.attestation.nonce },
      verified_at: now().toISOString(),
    };
  }

  return {
    valid: true,
    verification_mode: "agent_asserted",
    artifact_ids: artifactIds,
    artifacts: validArtifacts,
    summary: submission.summary,
    verification_details: { reason: "structural_validation_only" },
    verified_at: null,
  };
}
