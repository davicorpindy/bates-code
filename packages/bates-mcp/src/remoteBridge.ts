// oxlint-disable effecttsgo/node-builtin-import -- remote MCP bridge runs git verification and HMAC-SHA256 attestation over Node child_process/crypto
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { GitReceiptVerifier, signClientAttestation } from "@t3tools/bates-core/receiptVerifier";
import {
  compileHarnessContractMarkdown,
  syncHarnessInstructionFiles,
  type SyncHarnessInstructionResult,
} from "@t3tools/bates-policy/compiler";
import {
  BatesDecision,
  BatesReceiptSubmission,
  type BatesCard,
  type BatesReceiptSubmission as BatesReceiptSubmissionType,
} from "@t3tools/contracts/bates";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { formatBatesErrorPayload, validationFailure } from "./errors.ts";
import { attachNdjsonMcpTransport } from "./stdio.ts";
import type { McpToolResult } from "./tools.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const decodeReceiptSubmission = Schema.decodeUnknownOption(BatesReceiptSubmission);
const RemoteDecisionsResponseSchema = Schema.Struct({
  decisions: Schema.Array(BatesDecision),
});
const decodeRemoteDecisions = Schema.decodeUnknownSync(RemoteDecisionsResponseSchema);

export interface RemoteMcpBridgeOptions {
  readonly remoteUrl: string;
  readonly token?: string | undefined;
  readonly repoPath?: string | undefined;
  readonly project?: string | undefined;
  readonly attestationSecret?: string | undefined;
  readonly requireAttestation?: boolean | undefined;
  readonly allowUnattestedReceipts?: boolean | undefined;
  readonly signerId?: string | undefined;
  readonly syncPolicy?: boolean | undefined;
  readonly harness?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface RemoteMcpBridgeHandle {
  readonly remoteUrl: string;
  readonly handleMessage: (message: unknown) => Promise<unknown>;
  readonly syncPolicy: () => Promise<SyncRemotePolicyResult>;
  readonly close: () => Promise<void>;
}

export interface SyncRemotePolicyOptions {
  readonly remoteUrl: string;
  readonly repoPath: string;
  readonly token?: string | undefined;
  readonly project?: string | undefined;
  readonly harness?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

export interface SyncRemotePolicyResult extends SyncHarnessInstructionResult {
  readonly decisionsCount: number;
  readonly source: "api" | "mcp";
}

function normalizeOpt(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Normalize a remote Bates HTTP(S) base or MCP endpoint URL to `<origin>[/base]/mcp`. */
export function normalizeRemoteMcpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw validationFailure("Remote URL must be a non-empty http(s) URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw validationFailure(`Invalid remote URL "${rawUrl}": expected a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw validationFailure(`Invalid remote URL "${rawUrl}": protocol must be http: or https:`);
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  if (trimmedPath === "" || trimmedPath === "/") {
    parsed.pathname = "/mcp";
  } else if (trimmedPath === "/mcp" || trimmedPath.endsWith("/mcp")) {
    parsed.pathname = trimmedPath;
  } else {
    parsed.pathname = `${trimmedPath}/mcp`;
  }
  parsed.hash = "";
  return parsed.toString();
}

/** Derive `<origin>[/base]/api/decisions?status=active` from a remote MCP/base URL. */
export function resolveRemoteDecisionsApiUrl(remoteUrl: string): string {
  const parsed = new URL(normalizeRemoteMcpUrl(remoteUrl));
  const prefix = parsed.pathname.slice(0, -"/mcp".length);
  parsed.pathname = `${prefix}/api/decisions`;
  parsed.search = "?status=active";
  parsed.hash = "";
  return parsed.toString();
}

function buildRemoteHeaders(
  token: string | undefined,
  project: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const normalizedToken = normalizeOpt(token);
  if (normalizedToken !== undefined) {
    headers["Authorization"] = `Bearer ${normalizedToken}`;
  }
  const normalizedProject = normalizeOpt(project);
  if (normalizedProject !== undefined) {
    headers["X-Bates-Project"] = normalizedProject;
  }
  return headers;
}

function formatBridgeToolError(
  code: string,
  statusCode: number,
  message: string,
  details?: Record<string, unknown>,
): McpToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: {
            code,
            statusCode,
            message,
            ...(details !== undefined ? { details } : {}),
          },
        }),
      },
    ],
  };
}

function buildSyntheticCard(
  cardId: unknown,
  localGitDir: string | undefined,
  nowIso: string,
): BatesCard {
  const id = typeof cardId === "string" && cardId.trim().length > 0 ? cardId.trim() : "remote-card";
  return {
    id,
    title: "Remote bridge local git verification",
    description: "",
    column: "in_progress",
    priority: "P1",
    rank: "a0",
    department: null,
    repo: null,
    branch: null,
    worktree_path: localGitDir ?? null,
    pr_url: null,
    target_release: null,
    semver_bump: "none",
    version: 1,
    reclaim_count: 0,
    max_reclaims: 3,
    tags: [],
    metadata_json: "{}",
    created_at: nowIso,
    updated_at: nowIso,
  };
}

async function computeRepoFingerprint(gitDir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-list", "--max-parents=0", "HEAD"], {
      cwd: gitDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024,
    });
    const rootCommit = stdout.trim().split(/\r?\n/)[0]?.trim();
    if (rootCommit) {
      return NodeCrypto.createHash("sha256").update(rootCommit, "utf8").digest("hex").slice(0, 16);
    }
  } catch {
    // Fallback to hashing resolved directory path.
  }
  return NodeCrypto.createHash("sha256")
    .update(NodePath.resolve(gitDir), "utf8")
    .digest("hex")
    .slice(0, 16);
}

/** Verify a receipt against local git and attach an HMAC-SHA256 `client_attested` signature. */
export async function attestReceiptArguments(
  rawArguments: Record<string, unknown>,
  options: {
    readonly bridgeRepoPath?: string | undefined;
    readonly attestationSecret?: string | undefined;
    readonly allowUnattestedReceipts?: boolean | undefined;
    readonly signerId?: string | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<
  | { readonly ok: true; readonly arguments: Record<string, unknown> }
  | { readonly ok: false; readonly errorResult: McpToolResult }
> {
  const parsed = decodeReceiptSubmission(rawArguments["receipt"]);
  if (parsed._tag === "None") {
    return {
      ok: false,
      errorResult: formatBridgeToolError("VALIDATION_ERROR", 400, "Invalid receipt submission"),
    };
  }
  const submission = parsed.value;
  const localGitDir =
    normalizeOpt(submission.worktree_path) ??
    normalizeOpt(submission.repo_path) ??
    normalizeOpt(options.bridgeRepoPath);

  if (localGitDir === undefined) {
    return {
      ok: false,
      errorResult: formatBridgeToolError(
        "RECEIPT_INVALID",
        400,
        "Local git verification failed: no repo_path, worktree_path, or --repo configured",
        { reason: "missing_local_git_path" },
      ),
    };
  }

  const nowFn = options.now ?? (() => DateTime.toDate(DateTime.nowUnsafe()));
  const nowIso = nowFn().toISOString();
  const verifier = new GitReceiptVerifier({ now: nowFn });
  const syntheticCard = buildSyntheticCard(rawArguments["card_id"], localGitDir, nowIso);

  const verification = await verifier.verify({
    card: syntheticCard,
    submission,
    worktree_path: submission.worktree_path,
    repo_path: submission.repo_path ?? options.bridgeRepoPath,
  });

  if (!verification.valid || verification.verification_mode !== "verified") {
    return {
      ok: false,
      errorResult: formatBridgeToolError(
        "RECEIPT_INVALID",
        400,
        verification.error_message ??
          `Local git receipt verification failed (mode: ${verification.verification_mode})`,
        {
          verification_mode: verification.verification_mode,
          verification_details: verification.verification_details,
        },
      ),
    };
  }

  const { repo_path: _rp, worktree_path: _wp, ...restReceipt } = submission;

  if (options.attestationSecret === undefined) {
    if (options.allowUnattestedReceipts === true) {
      const verifiedReceipt: BatesReceiptSubmissionType = {
        ...restReceipt,
        branch: verification.branch,
        commit_shas: [...verification.commit_shas],
        diffstat: verification.diffstat,
      };
      return {
        ok: true,
        arguments: { ...rawArguments, receipt: verifiedReceipt },
      };
    }
    return {
      ok: false,
      errorResult: formatBridgeToolError(
        "CLIENT_ATTESTATION_SECRET_REQUIRED",
        400,
        "Remote attestation secret is not configured",
        { reason: "missing_attestation_secret" },
      ),
    };
  }

  const resolvedGitDir =
    typeof verification.verification_details["git_dir"] === "string"
      ? verification.verification_details["git_dir"]
      : NodePath.resolve(localGitDir);
  const signerId =
    normalizeOpt(options.signerId) ??
    (typeof rawArguments["agent_id"] === "string"
      ? normalizeOpt(rawArguments["agent_id"])
      : undefined);
  const repoFingerprint = await computeRepoFingerprint(resolvedGitDir);

  const attestation = signClientAttestation(
    {
      branch: verification.branch,
      commit_shas: [...verification.commit_shas],
      diffstat: verification.diffstat,
      verified_at: verification.verified_at ?? nowIso,
      nonce: NodeCrypto.randomUUID(),
      ...(signerId !== undefined ? { signer_id: signerId } : {}),
      repo_fingerprint: repoFingerprint,
      worktree_hint: resolvedGitDir,
    },
    options.attestationSecret,
  );

  const enrichedReceipt: BatesReceiptSubmissionType = {
    ...restReceipt,
    branch: verification.branch,
    commit_shas: [...verification.commit_shas],
    diffstat: verification.diffstat,
    attestation,
  };

  return {
    ok: true,
    arguments: {
      ...rawArguments,
      receipt: enrichedReceipt,
    },
  };
}

async function postJsonRpc(
  remoteUrl: string,
  headers: Record<string, string>,
  payload: unknown,
  fetchFn: typeof globalThis.fetch,
): Promise<unknown> {
  const response = await fetchFn(remoteUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (response.status === 202) {
    return null;
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw validationFailure(`Remote MCP HTTP ${response.status}: ${text || response.statusText}`);
  }
  return response.json();
}

/** Sync active decisions from a remote Bates server into local harness instruction files. */
export async function syncRemotePolicyToLocalRepo(
  options: SyncRemotePolicyOptions,
): Promise<SyncRemotePolicyResult> {
  const repoPath = normalizeOpt(options.repoPath);
  if (repoPath === undefined) {
    throw validationFailure("repoPath must be a non-empty directory path");
  }
  const fetchFn = options.fetch ?? globalThis.fetch;
  const decisionsUrl = resolveRemoteDecisionsApiUrl(options.remoteUrl);
  const headers = buildRemoteHeaders(options.token, options.project);

  const res = await fetchFn(decisionsUrl, { method: "GET", headers });
  if (!res.ok) {
    throw validationFailure(`Failed to fetch remote decisions (${res.status})`);
  }
  const parsed = decodeRemoteDecisions(await res.json());
  const active = parsed.decisions.filter((d) => d.status === "active");
  const syncResult = syncHarnessInstructionFiles(NodePath.resolve(repoPath), active, {
    harness: options.harness,
    maxBytes: options.maxBytes,
  });
  return {
    ...syncResult,
    decisionsCount: active.length,
    source: "api",
  };
}

/** Create a local JSON-RPC 2.0 MCP bridge forwarding to a remote HTTP Bates server with HMAC receipt attestation. */
export async function createRemoteMcpBridge(
  options: RemoteMcpBridgeOptions,
): Promise<RemoteMcpBridgeHandle> {
  const remoteUrl = normalizeRemoteMcpUrl(options.remoteUrl);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const headers = buildRemoteHeaders(options.token, options.project);
  const bridgeRepoPath = normalizeOpt(options.repoPath)
    ? NodePath.resolve(normalizeOpt(options.repoPath)!)
    : undefined;
  const attestationSecret =
    normalizeOpt(options.attestationSecret) ??
    normalizeOpt(process.env["BATES_ATTESTATION_SECRET"]);

  if (options.requireAttestation === true && attestationSecret === undefined) {
    throw validationFailure("Attestation secret is required when remote attestation is enabled");
  }

  const syncPolicy = async (): Promise<SyncRemotePolicyResult> => {
    if (!bridgeRepoPath) {
      throw validationFailure("Cannot sync remote policy: repoPath must be configured");
    }
    return syncRemotePolicyToLocalRepo({
      remoteUrl,
      repoPath: bridgeRepoPath,
      token: options.token,
      project: options.project,
      harness: options.harness,
      fetch: fetchFn,
    });
  };

  if (options.syncPolicy === true) {
    await syncPolicy();
  }

  const handleMessage = async (raw: unknown): Promise<unknown> => {
    if (
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      "method" in raw &&
      raw.method === "tools/call" &&
      "params" in raw &&
      typeof raw.params === "object" &&
      raw.params !== null
    ) {
      const params = raw.params as Record<string, unknown>;
      const toolName = params["name"];
      const rawArgs =
        typeof params["arguments"] === "object" && params["arguments"] !== null
          ? (params["arguments"] as Record<string, unknown>)
          : {};

      if (
        (toolName === "complete_task" ||
          toolName === "request_review" ||
          toolName === "finish_task") &&
        rawArgs["receipt"] !== undefined
      ) {
        const attested = await attestReceiptArguments(rawArgs, {
          bridgeRepoPath,
          attestationSecret,
          allowUnattestedReceipts: options.allowUnattestedReceipts,
          signerId: options.signerId,
          now: options.now,
        });
        if (!attested.ok) {
          const id = "id" in raw ? raw.id : null;
          return { jsonrpc: "2.0", id, result: attested.errorResult };
        }
        return postJsonRpc(
          remoteUrl,
          headers,
          {
            ...raw,
            params: { ...params, arguments: attested.arguments },
          },
          fetchFn,
        );
      }
    }

    try {
      const forwarded = await postJsonRpc(remoteUrl, headers, raw, fetchFn);
      if (
        typeof raw === "object" &&
        raw !== null &&
        "method" in raw &&
        raw.method === "initialize" &&
        typeof forwarded === "object" &&
        forwarded !== null &&
        "result" in forwarded &&
        typeof forwarded.result === "object" &&
        forwarded.result !== null &&
        !("instructions" in forwarded.result)
      ) {
        return {
          ...forwarded,
          result: {
            ...forwarded.result,
            instructions: compileHarnessContractMarkdown(),
          },
        };
      }
      return forwarded;
    } catch (err) {
      const id = typeof raw === "object" && raw !== null && "id" in raw ? raw.id : null;
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: formatBatesErrorPayload(err).error.message,
        },
      };
    }
  };

  return {
    remoteUrl,
    handleMessage,
    syncPolicy,
    close: async () => undefined,
  };
}

/** Start a remote MCP bridge attached to stdio NDJSON streams. */
export async function startRemoteMcpStdioBridge(
  options: RemoteMcpBridgeOptions & {
    readonly input?: NodeJS.ReadableStream | undefined;
    readonly output?: NodeJS.WritableStream | undefined;
  },
): Promise<{
  readonly bridge: RemoteMcpBridgeHandle;
  readonly close: () => Promise<void>;
}> {
  const bridge = await createRemoteMcpBridge(options);
  const transport = attachNdjsonMcpTransport(
    {
      handleMessage: async (msg) => (await bridge.handleMessage(msg)) as never,
      getDetectedHarness: () => options.harness ?? "unknown",
      close: bridge.close,
    },
    options.input ?? process.stdin,
    options.output ?? process.stdout,
  );
  return {
    bridge,
    close: transport.close,
  };
}
