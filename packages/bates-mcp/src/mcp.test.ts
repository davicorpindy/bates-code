// oxlint-disable effecttsgo/node-builtin-import -- integration tests spawn temp git repos, local HTTP server, and stream transports
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { verifyClientAttestation } from "@t3tools/bates-core/receiptVerifier";
import type { BatesActorContext } from "@t3tools/contracts/bates";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  attachNdjsonMcpTransport,
  attestReceiptArguments,
  BATES_MCP_TOOL_NAMES,
  createBatesMcpServer,
  createRemoteMcpBridge,
  createStatelessHttpMcpHandler,
  openManagedMcpStore,
  runPstackSkillTool,
  verifyAllPstackFiles,
  type ManagedMcpStoreHandle,
} from "./index.ts";

const FIXED_ISO = "2026-12-17T12:00:00.000Z";
const FIXED_NOW = () => DateTime.toDate(DateTime.makeUnsafe(FIXED_ISO));

const USER_ACTOR: BatesActorContext = {
  actor_type: "user",
  actor_id: "walter",
};

const tempDirs: string[] = [];
const handles: ManagedMcpStoreHandle[] = [];
const servers: NodeHttp.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Rhea Test",
      GIT_AUTHOR_EMAIL: "rhea@bates.local",
      GIT_COMMITTER_NAME: "Rhea Test",
      GIT_COMMITTER_EMAIL: "rhea@bates.local",
    },
  }).trim();
}

async function createTempGitRepo(branchName = "feat/mcp-test"): Promise<{
  readonly repoDir: string;
  readonly commitSha: string;
  readonly branch: string;
}> {
  const repoDir = await makeTempDir("bates-mcp-git-");
  runGit(repoDir, ["init", "-b", branchName]);
  NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "bates mcp test\n", "utf8");
  runGit(repoDir, ["add", "README.md"]);
  runGit(repoDir, ["commit", "-m", "initial commit"]);

  NodeFS.writeFileSync(NodePath.join(repoDir, "feature.ts"), "export const ok = true;\n", "utf8");
  runGit(repoDir, ["add", "feature.ts"]);
  runGit(repoDir, ["commit", "-m", "implement feature"]);
  const commitSha = runGit(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, commitSha, branch: branchName };
}

function parseToolJson<T = Record<string, unknown>>(response: unknown): T {
  const rpc = response as {
    readonly result?: {
      readonly isError?: boolean;
      readonly content?: ReadonlyArray<{ readonly type: string; readonly text: string }>;
    };
  };
  const text = rpc.result?.content?.[0]?.text;
  if (typeof text !== "string") {
    throw new Error(`Expected tool text response, got: ${JSON.stringify(response)}`);
  }
  return JSON.parse(text) as T;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (handles.length > 0) {
    const handle = handles.pop();
    if (handle) {
      await handle.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("@t3tools/bates-mcp", () => {
  it.effect(
    "serves initialize, ping, 27 tools, 8 resources, poteto-agent prompt, and pstack SHA-256 checks",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => openManagedMcpStore(":memory:", { now: FIXED_NOW })),
        (handle) =>
          Effect.gen(function* () {
            const mcp = createBatesMcpServer(handle, {
              lockProject: true,
              compressionStyle: "both",
            });

            const initRes = (yield* Effect.promise(() =>
              mcp.handleMessage({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2025-03-26",
                  clientInfo: { name: "antigravity-client", version: "1.0.0" },
                },
              }),
            )) as {
              readonly result: { readonly protocolVersion: string; readonly instructions: string };
            };
            expect(initRes.result.protocolVersion).toBe("2025-03-26");
            expect(initRes.result.instructions).toContain("Bates Agent Operating Contract");
            expect(mcp.getDetectedHarness()).toBe("antigravity");

            const pingRes = (yield* Effect.promise(() =>
              mcp.handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" }),
            )) as { readonly result: Record<string, unknown> };
            expect(pingRes.result).toEqual({});

            const toolsRes = (yield* Effect.promise(() =>
              mcp.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
            )) as { readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> } };
            expect(toolsRes.result.tools).toHaveLength(27);
            expect(toolsRes.result.tools.map((t) => t.name)).toEqual([...BATES_MCP_TOOL_NAMES]);

            const resourcesRes = (yield* Effect.promise(() =>
              mcp.handleMessage({ jsonrpc: "2.0", id: 4, method: "resources/list" }),
            )) as {
              readonly result: { readonly resources: ReadonlyArray<{ readonly uri: string }> };
            };
            expect(resourcesRes.result.resources).toHaveLength(8);
            expect(resourcesRes.result.resources.map((r) => r.uri)).toEqual([
              "board://snapshot",
              "board://cards",
              "policy://agents-md",
              "ui://bates/studio",
              "pstack://skills/poteto-mode",
              "pstack://skills/how",
              "pstack://skills/unslop",
              "pstack://skills/principle-prove-it-works",
            ]);

            const promptsRes = (yield* Effect.promise(() =>
              mcp.handleMessage({ jsonrpc: "2.0", id: 5, method: "prompts/list" }),
            )) as {
              readonly result: { readonly prompts: ReadonlyArray<{ readonly name: string }> };
            };
            expect(promptsRes.result.prompts.map((p) => p.name)).toEqual(["poteto-agent"]);

            const promptGet = (yield* Effect.promise(() =>
              mcp.handleMessage({
                jsonrpc: "2.0",
                id: 6,
                method: "prompts/get",
                params: { name: "poteto-agent", arguments: { task: "Verify MCP-01" } },
              }),
            )) as {
              readonly result: {
                readonly messages: ReadonlyArray<{ readonly content: { readonly text: string } }>;
              };
            };
            expect(promptGet.result.messages[0]?.content.text).toContain("Verify MCP-01");
            expect(promptGet.result.messages[0]?.content.text).toContain("caveman + ponytail");

            const pstackCall = yield* Effect.promise(() =>
              mcp.handleMessage({
                jsonrpc: "2.0",
                id: 7,
                method: "tools/call",
                params: { name: "pstack_skill", arguments: { name: "poteto-mode" } },
              }),
            );
            const pstackBundle = parseToolJson<{
              readonly revision: string;
              readonly name: string;
              readonly files: Record<string, string>;
            }>(pstackCall);
            expect(pstackBundle.name).toBe("poteto-mode");
            expect(pstackBundle.revision).toMatch(/^[a-f0-9]{40}$/);
            expect(Object.keys(pstackBundle.files).sort()).toEqual([
              "LICENSE",
              "SKILL.md",
              "worker.md",
            ]);

            const skillResource = (yield* Effect.promise(() =>
              mcp.handleMessage({
                jsonrpc: "2.0",
                id: 8,
                method: "resources/read",
                params: { uri: "pstack://skills/poteto-mode" },
              }),
            )) as {
              readonly result: { readonly contents: ReadonlyArray<{ readonly text: string }> };
            };
            expect(skillResource.result.contents[0]?.text).toBe(pstackBundle.files["SKILL.md"]);
            yield* Effect.promise(() => mcp.close());
          }),
        (handle) => Effect.promise(() => handle.close()),
      ),
  );

  it("verifies all pinned vendor/pstack files against lock.json and rejects tampering", async () => {
    const verified = verifyAllPstackFiles();
    expect(Object.keys(verified).sort()).toEqual([
      "LICENSE",
      "skills/how/SKILL.md",
      "skills/poteto-mode/SKILL.md",
      "skills/poteto-mode/worker.md",
      "skills/principle-prove-it-works/SKILL.md",
      "skills/unslop/SKILL.md",
    ]);

    const tmpVendor = await makeTempDir("pstack-tamper-");
    const sourceVendor = new URL("../../../vendor/pstack", import.meta.url).pathname;
    await NodeFSP.cp(sourceVendor, tmpVendor, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(tmpVendor, "LICENSE"), "TAMPERED", "utf8");

    expect(() => runPstackSkillTool({ name: "how" }, tmpVendor)).toThrow(
      /pstack integrity check failed/,
    );
  });

  it("executes full claim -> progress -> request_review -> approve -> complete_task lifecycle", async () => {
    const gitRepo = await createTempGitRepo("feat/mcp-lifecycle");
    const artifactsDir = await makeTempDir("bates-mcp-artifacts-");
    const handle = await openManagedMcpStore(":memory:", {
      artifactsDir,
      now: FIXED_NOW,
    });
    handles.push(handle);

    const mcp = createBatesMcpServer(handle, { lockProject: true });

    const grpRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_group",
        arguments: { agent_id: "pm-1", name: "MCP", prefix: "MCP" },
      },
    });
    const grpData = parseToolJson<{ readonly group: { readonly id: string } }>(grpRes);

    const taskRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_task",
        arguments: {
          agent_id: "pm-1",
          id: "card_life_1",
          title: "Lifecycle task",
          column: "ready",
          group_id: grpData.group.id,
          repo: gitRepo.repoDir,
          branch: gitRepo.branch,
          worktree_path: gitRepo.repoDir,
          requires_approval: true,
        },
      },
    });
    const created = parseToolJson<{
      readonly card: { readonly id: string; readonly display_id: string };
    }>(taskRes);
    expect(created.card.display_id).toBe("MCP-01");

    const claimRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "claim_task",
        arguments: {
          card_id: created.card.id,
          agent_id: "coder-1",
          session_id: "sess-life-1",
          display_name: "Rhea",
        },
      },
    });
    const claimed = parseToolJson<{ readonly lease_token: number; readonly column: string }>(
      claimRes,
    );
    expect(claimed.column).toBe("in_progress");
    expect(claimed.lease_token).toBe(1);

    const progRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "post_progress",
        arguments: {
          card_id: created.card.id,
          agent_id: "coder-1",
          session_id: "sess-life-1",
          lease_token: claimed.lease_token,
          summary: "Implemented feature",
          percent_complete: 80,
          work_state: "working",
        },
      },
    });
    const prog = parseToolJson<{ readonly event_seq: number }>(progRes);
    expect(prog.event_seq).toBeGreaterThan(0);

    const reviewRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "request_review",
        arguments: {
          card_id: created.card.id,
          agent_id: "coder-1",
          session_id: "sess-life-1",
          lease_token: claimed.lease_token,
          summary: "Ready for review",
        },
      },
    });
    const reviewed = parseToolJson<{ readonly column: string }>(reviewRes);
    expect(reviewed.column).toBe("review");

    await handle.run(
      handle.store.bates.reviewCard(
        { card_id: created.card.id, decision: "approve", note: "LGTM" },
        USER_ACTOR,
      ),
    );

    const hbRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 55,
      method: "tools/call",
      params: {
        name: "heartbeat",
        arguments: {
          card_id: created.card.id,
          agent_id: "coder-1",
          session_id: "sess-life-1",
          lease_token: claimed.lease_token,
        },
      },
    });
    const hb = parseToolJson<{
      readonly inbox: {
        readonly card_version: number;
        readonly latest_feedback_seq: number;
        readonly review_decision?: { readonly verdict: string };
      };
    }>(hbRes);
    expect(hb.inbox.review_decision?.verdict).toBe("approved");

    const completeRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "complete_task",
        arguments: {
          card_id: created.card.id,
          agent_id: "coder-1",
          session_id: "sess-life-1",
          lease_token: claimed.lease_token,
          summary: "Completed after approval",
          ack_card_version: hb.inbox.card_version,
          last_seen_seq: hb.inbox.latest_feedback_seq,
          receipt: {
            branch: gitRepo.branch,
            commit_shas: [gitRepo.commitSha],
            test_command: "vp test",
            test_exit_code: 0,
            repo_path: gitRepo.repoDir,
          },
        },
      },
    });
    const completed = parseToolJson<{
      readonly column: string;
      readonly receipt: { readonly verification_mode: string };
    }>(completeRes);
    expect(completed.column).toBe("done");
    expect(completed.receipt.verification_mode).toBe("verified");
  });

  it("enforces decision approval gate, kanvas planning, and YOLO finish_task", async () => {
    const gitRepo = await createTempGitRepo("feat/yolo-test");
    const artifactsDir = await makeTempDir("bates-kanvas-artifacts-");
    const handle = await openManagedMcpStore(":memory:", {
      artifactsDir,
      now: FIXED_NOW,
    });
    handles.push(handle);
    const mcp = createBatesMcpServer(handle, { lockProject: true });

    const decRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "propose_decision",
        arguments: {
          agent_id: "pm-1",
          title: "Require tests",
          rationale: "Safety",
          scope: "global",
          rule_kind: "require",
          rule_key: "tests-before-done",
          rule_value: "true",
        },
      },
    });
    const dec = parseToolJson<{
      readonly decision: { readonly id: string; readonly status: string };
    }>(decRes);
    expect(dec.decision.status).toBe("proposed");

    const batchRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "batch_propose",
        arguments: {
          agent_id: "pm-1",
          groups: [{ name: "API", prefix: "API" }],
          tasks: [
            { id: "c_y1", title: "Step 1", group: "API" },
            { id: "c_y2", title: "Step 2", group: "API", depends_on: ["c_y1"], yolo_mode: "yolo" },
          ],
        },
      },
    });
    const batch = parseToolJson<{ readonly cards: ReadonlyArray<{ readonly id: string }> }>(
      batchRes,
    );
    expect(batch.cards).toHaveLength(2);

    const card1 = (await handle.run(handle.store.bates.getCard("c_y1")))!;
    const card2 = (await handle.run(handle.store.bates.getCard("c_y2")))!;
    await handle.run(
      handle.store.bates.updateCard(
        { id: "c_y1", expected_version: card1.version, column: "ready" },
        USER_ACTOR,
      ),
    );
    await handle.run(
      handle.store.bates.updateCard(
        { id: "c_y2", expected_version: card2.version, column: "ready" },
        USER_ACTOR,
      ),
    );

    // Claim blocked by pending decision
    const blockedClaim = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "claim_task",
        arguments: { card_id: "c_y1", agent_id: "coder-1", session_id: "s1" },
      },
    });
    const blockedErr = parseToolJson<{ readonly error: { readonly code: string } }>(blockedClaim);
    expect(blockedErr.error.code).toBe("DECISION_APPROVAL_REQUIRED");

    // Approve decision then claim and YOLO finish intermediate task
    await handle.run(handle.store.bates.approveDecision(dec.decision.id, USER_ACTOR));

    const claimOk = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "claim_task",
        arguments: { card_id: "c_y1", agent_id: "coder-1", session_id: "s1" },
      },
    });
    const lease = parseToolJson<{ readonly lease_token: number }>(claimOk);

    const finishRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "finish_task",
        arguments: {
          card_id: "c_y1",
          agent_id: "coder-1",
          session_id: "s1",
          lease_token: lease.lease_token,
          summary: "Intermediate done",
          receipt: {
            branch: gitRepo.branch,
            commit_shas: [gitRepo.commitSha],
            test_command: "vp test",
            test_exit_code: 0,
            repo_path: gitRepo.repoDir,
          },
        },
      },
    });
    const finished = parseToolJson<{
      readonly column: string;
      readonly yolo_outcome: string;
      readonly yolo_role: string;
    }>(finishRes);
    expect(finished.yolo_role).toBe("intermediate");
    expect(finished.yolo_outcome).toBe("auto_done");
    expect(finished.column).toBe("done");

    const attachRes = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "attach_artifact",
        arguments: {
          agent_id: "coder-1",
          card_id: "c_y2",
          content_base64: Buffer.from("log output", "utf8").toString("base64"),
          mime_type: "text/plain",
          label: "run.log",
          note_body: "Attached log",
        },
      },
    });
    const attached = parseToolJson<{
      readonly artifact: { readonly sha256: string };
      readonly note?: { readonly id: string };
    }>(attachRes);
    expect(attached.artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(attached.note?.id).toBeDefined();
  });

  it("supports stdio NDJSON, stateless HTTP handler, and HMAC-SHA256 remote bridge attestation", async () => {
    const gitRepo = await createTempGitRepo("feat/bridge-hmac");
    const handle = await openManagedMcpStore(":memory:", { now: FIXED_NOW });
    handles.push(handle);

    // 1. stdio NDJSON over PassThrough streams
    const input = new NodeStream.PassThrough();
    const output = new NodeStream.PassThrough();
    const mcpForStdio = createBatesMcpServer(handle, { lockProject: true });
    const ndjson = attachNdjsonMcpTransport(mcpForStdio, input, output);

    const linePromise = new Promise<string>((resolve) => {
      let buf = "";
      output.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\n")) resolve(buf.trim());
      });
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" })}\n`);
    const lineOut = await linePromise;
    await ndjson.close();
    expect(JSON.parse(lineOut)).toEqual({
      jsonrpc: "2.0",
      id: 10,
      result: {},
    });

    // 2. Stateless HTTP MCP handler + remote bridge HMAC-SHA256 client_attested signing
    const httpHandler = createStatelessHttpMcpHandler(handle, { lockProject: true });
    const srv = NodeHttp.createServer((req, res) => {
      void httpHandler(req, res);
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address() as { readonly port: number };
    const remoteUrl = `http://127.0.0.1:${addr.port}/mcp`;

    const secret = "test-attestation-secret-123";
    const attested = await attestReceiptArguments(
      {
        card_id: "c_remote_1",
        agent_id: "remote-coder",
        receipt: {
          branch: gitRepo.branch,
          commit_shas: [gitRepo.commitSha],
          test_command: "vp test",
          test_exit_code: 0,
          repo_path: gitRepo.repoDir,
        },
      },
      {
        bridgeRepoPath: gitRepo.repoDir,
        attestationSecret: secret,
        now: FIXED_NOW,
      },
    );
    expect(attested.ok).toBe(true);
    if (attested.ok) {
      const receipt = attested.arguments["receipt"] as { readonly attestation: unknown };
      const verified = verifyClientAttestation(receipt.attestation, secret, {
        now: FIXED_NOW,
      });
      expect(verified.valid).toBe(true);
    }

    const bridge = await createRemoteMcpBridge({
      remoteUrl,
      repoPath: gitRepo.repoDir,
      attestationSecret: secret,
      now: FIXED_NOW,
    });
    const toolsList = (await bridge.handleMessage({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/list",
    })) as { readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> } };
    expect(toolsList.result.tools).toHaveLength(27);
    await bridge.close();
  });
});
