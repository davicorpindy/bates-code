/// <reference types="node" />
// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns git CLI in isolated temp repos for real GitReceiptVerifier tests
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- computes SHA-256 digests for temp artifact receipt tests
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- creates and cleans temp verification dirs
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins temp paths
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { describe, expect, it } from "@effect/vitest";
import type { BatesArtifactReceipt, BatesGitReceipt } from "@t3tools/contracts";
import { BatesVerificationRecord } from "@t3tools/contracts/bates";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  createMockReplayController,
  type MockReplayAdapterOptions,
  WorkerRuntime,
} from "../runtime/index.ts";
import {
  filterTerminalCommandOutput,
  SelfCertificationError,
  VerificationGate,
  type VerificationGateRequest,
} from "./index.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const isSelfCertificationError = Schema.is(SelfCertificationError);
const isValidVerificationRecord = Schema.is(BatesVerificationRecord);

const NOW = "2026-12-17T17:30:00.000Z";

async function gitExec(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Bates Test",
      GIT_AUTHOR_EMAIL: "test@bates.local",
      GIT_COMMITTER_NAME: "Bates Test",
      GIT_COMMITTER_EMAIL: "test@bates.local",
    },
  });
  return stdout.trim();
}

async function createTempCodeRepo(
  relFile: string,
  content: string,
): Promise<{
  readonly dir: string;
  readonly branch: string;
  readonly sha: string;
}> {
  const rawDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-ver-code-"));
  const dir = await NodeFSP.realpath(rawDir);
  const branch = "feat/wave3-orch-02";
  await gitExec(dir, ["init", "-b", branch]);
  const fullPath = NodePath.join(dir, relFile);
  await NodeFSP.mkdir(NodePath.dirname(fullPath), { recursive: true });
  await NodeFSP.writeFile(fullPath, content, "utf8");
  await gitExec(dir, ["add", relFile]);
  await gitExec(dir, ["commit", "-m", "feat: add verifier target"]);
  const sha = await gitExec(dir, ["rev-parse", "HEAD"]);
  return { dir, branch, sha };
}

async function createTempArtifactFile(
  relPath: string,
  content: string,
): Promise<{
  readonly dir: string;
  readonly sha256: string;
  readonly byteSize: number;
}> {
  const rawDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-ver-art-"));
  const dir = await NodeFSP.realpath(rawDir);
  const fullPath = NodePath.join(dir, relPath);
  await NodeFSP.mkdir(NodePath.dirname(fullPath), { recursive: true });
  const bytes = Buffer.from(content, "utf8");
  await NodeFSP.writeFile(fullPath, bytes);
  const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  return { dir, sha256, byteSize: bytes.byteLength };
}

function makeGitReceipt(overrides: Partial<BatesGitReceipt> = {}): BatesGitReceipt {
  return {
    receipt_kind: "git",
    id: "rcpt_git_01",
    card_id: "card_code_01",
    agent_id: "coder-orch-02",
    lease_token: 4,
    branch: "feat/wave3-orch-02",
    commit_shas: ["deadbeefdeadbeef"],
    diffstat: "1 file changed, 10 insertions(+)",
    test_command: "vp test run packages/bates-orchestrator/src/verifier",
    test_exit_code: 0,
    test_output_tail: "42/42 passed",
    artifact_ids: [],
    verification_mode: "verified",
    verification_details: null,
    verified_at: NOW,
    created_at: NOW,
    ...overrides,
  };
}

function makeArtifactReceipt(
  sha256: string,
  byteSize: number,
  storagePath = ".bates/artifacts/report.md",
): BatesArtifactReceipt {
  return {
    receipt_kind: "artifact",
    id: "rcpt_art_01",
    card_id: "card_res_01",
    agent_id: "researcher-01",
    lease_token: 2,
    artifact_ids: ["art_report_01"],
    artifacts: [
      {
        artifact_id: "art_report_01",
        kind: "report",
        mime_type: "text/markdown",
        sha256,
        byte_size: byteSize,
        storage_path: storagePath,
        label: "Research Report",
      },
    ],
    oracle_command: "test -s .bates/artifacts/report.md",
    oracle_exit_code: 0,
    summary: "Research report complete with citations.",
    verification_mode: "verified",
    verification_details: null,
    verified_at: NOW,
    created_at: NOW,
  };
}

function makeTestGateLayer(options: MockReplayAdapterOptions = {}) {
  const controller = createMockReplayController(options);
  const layer = Layer.mergeAll(
    VerificationGate.layer,
    WorkerRuntime.make({ adapters: [controller.adapter] }),
  );
  return { controller, layer };
}

describe("filterTerminalCommandOutput", () => {
  it("compacts verbose passing stdout/stderr to terse test count and duration summary", () => {
    const verboseLines = Array.from({ length: 40 }, (_, i) => ` ✓ test case #${i + 1} passed`).join(
      "\n",
    );
    const stdout = `${verboseLines}\n\n Test Files  1 passed (1)\n      Tests  42 passed (42)\n   Duration  1.4s\n`;
    const filtered = filterTerminalCommandOutput({
      command: "vp test run",
      exitCode: 0,
      stdout,
      stderr: "",
    });

    expect(filtered.ok).toBe(true);
    expect(filtered.exitCode).toBe(0);
    expect(filtered.summary).toBe("PASS (42/42 passed, 0 failed, 1.4s)");
    expect(filtered.output).toBe("PASS (42/42 passed, 0 failed, 1.4s)");
    expect(filtered.output).not.toContain("test case #1 passed");
    expect(filtered.passedCount).toBe(42);
    expect(filtered.failedCount).toBe(0);
    expect(filtered.durationText).toBe("1.4s");
  });

  it("compacts passing output without test counts to exit 0 and exact line count", () => {
    const lines = Array.from({ length: 14 }, (_, i) => `ok line ${i + 1}`).join("\n");
    const filtered = filterTerminalCommandOutput({
      command: "vp check",
      exitCode: 0,
      stdout: `${lines}\n`,
      stderr: "",
    });

    expect(filtered.ok).toBe(true);
    expect(filtered.summary).toBe("PASS (exit 0, 14 lines)");
    expect(filtered.output).toBe("PASS (exit 0, 14 lines)");
    expect(filtered.lineCount).toBe(14);
  });

  it("preserves 100% verbatim assertions, stack traces, diffs, file:line paths, and exit code on failure", () => {
    const failingStdout = [
      "FAIL  packages/bates-orchestrator/src/verifier/verifierGate.test.ts:104:5",
      "AssertionError: expected 'blocked' to deeply equal 'passed'",
      "- Expected",
      "+ Received",
      "- passed",
      "+ blocked",
      "    at packages/bates-orchestrator/src/verifier/verifierGate.ts:218:11",
    ].join("\n");
    const failingStderr =
      "ELIFECYCLE Command failed with exit code 1 (ERR_ASSERTION) at src/verifier/verifierGate.ts:218";

    const filtered = filterTerminalCommandOutput({
      command: "vp test run packages/bates-orchestrator/src/verifier",
      exitCode: 1,
      stdout: failingStdout,
      stderr: failingStderr,
      durationMs: 850,
    });

    expect(filtered.ok).toBe(false);
    expect(filtered.exitCode).toBe(1);
    expect(filtered.summary).toContain("FAIL (exit 1");
    expect(filtered.output).toContain("exit_code: 1");
    expect(filtered.output).toContain(failingStdout);
    expect(filtered.output).toContain(failingStderr);
    expect(filtered.output).toContain("verifierGate.test.ts:104:5");
    expect(filtered.output).toContain("ERR_ASSERTION");
  });
});

describe("VerificationGate", () => {
  it.effect(
    "rejects self-certification fail-closed when verifierAgentId or verifierSessionId matches author",
    () => {
      const { controller, layer } = makeTestGateLayer({
        scenario: { steps: [], exitCode: 0, summary: "ok" },
      });

      return Effect.gen(function* () {
        const gate = yield* VerificationGate;

        const baseRequest: VerificationGateRequest = {
          card: {
            id: "card_self_01",
            title: "Self-cert test",
            description: "Reject same agent or session",
          },
          authorAgentId: "coder-orch-01",
          authorSessionId: "sess_author_01",
          verifierAgentId: "coder-orch-01",
          verifierSessionId: "sess_verifier_02",
          runnerKind: "mock_replay",
          cwd: "/tmp/worktree",
          deliverable: {
            kind: "code",
            gitReceipt: makeGitReceipt({ card_id: "card_self_01" }),
          },
        };

        const sameAgentExit = yield* Effect.exit(gate.verify(baseRequest));
        expect(Exit.isFailure(sameAgentExit)).toBe(true);
        if (Exit.isFailure(sameAgentExit)) {
          const err = Cause.squash(sameAgentExit.cause);
          expect(isSelfCertificationError(err)).toBe(true);
          if (isSelfCertificationError(err)) {
            expect(err.reason).toBe("same_agent_id");
          }
        }

        const sameSessionExit = yield* Effect.exit(
          gate.verify({
            ...baseRequest,
            verifierAgentId: "qa-verifier-01",
            verifierSessionId: "sess_author_01",
          }),
        );
        expect(Exit.isFailure(sameSessionExit)).toBe(true);
        if (Exit.isFailure(sameSessionExit)) {
          const err = Cause.squash(sameSessionExit.cause);
          expect(isSelfCertificationError(err)).toBe(true);
          if (isSelfCertificationError(err)) {
            expect(err.reason).toBe("same_session_id");
          }
        }

        expect(controller.recordedContexts).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "verifies code deliverables via fresh qa-verifier worker, GitReceiptVerifier, and write_scope",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() =>
          createTempCodeRepo(
            "packages/bates-orchestrator/src/verifier/sample.ts",
            "export const ok = true;\n",
          ),
        ),
        (repo) => {
          const { controller, layer } = makeTestGateLayer({
            scenario: {
              steps: [
                {
                  _tag: "output",
                  stream: "stdout",
                  chunk: "Tests  12 passed (12)\nDuration  420ms\n",
                },
              ],
              exitCode: 0,
              summary: "All 12 tests passed",
            },
          });

          return Effect.gen(function* () {
            const gate = yield* VerificationGate;
            const result = yield* gate.verify({
              runId: "run_code_01",
              attemptId: "att_code_01",
              card: {
                id: "card_code_01",
                display_id: "ORCH-02",
                title: "Verify code deliverable",
                description: "Run fresh qa-verifier",
                write_scope: ["packages/bates-orchestrator/src/verifier/**"],
                branch: repo.branch,
                worktree_path: repo.dir,
              },
              authorAgentId: "coder-orch-02",
              authorSessionId: "sess_coder_01",
              verifierAgentId: "qa-verifier-01",
              verifierCategory: "qa-verifier",
              runnerKind: "mock_replay",
              cwd: repo.dir,
              deliverable: {
                kind: "code",
                worktreePath: repo.dir,
                gitReceipt: makeGitReceipt({
                  branch: repo.branch,
                  commit_shas: [repo.sha],
                }),
                changedFiles: ["packages/bates-orchestrator/src/verifier/sample.ts"],
              },
            });

            expect(result.disposition).toBe("passed");
            expect(isValidVerificationRecord(result.record)).toBe(true);
            expect(result.record.status).toBe("passed");
            expect(result.record.verifier_agent_id).toBe("qa-verifier-01");
            expect(result.record.verifier_session_id).not.toBe("sess_coder_01");
            expect(result.record.verifier_category).toBe("qa-verifier");
            expect(result.record.oracle_kind).toBe("composite");
            expect(result.record.failure_trace).toBeNull();
            expect(result.filteredOutput?.summary).toBe("PASS (12/12 passed, 0 failed, 420ms)");
            expect(result.gitVerification?.valid).toBe(true);
            expect(result.gitVerification?.verification_mode).toBe("verified");
            expect(result.writeScopeCheckedFiles).toEqual([
              "packages/bates-orchestrator/src/verifier/sample.ts",
            ]);
            expect(controller.recordedContexts).toHaveLength(1);
            expect(controller.recordedContexts[0]?.readOnly).toBe(true);
          }).pipe(Effect.provide(layer));
        },
        (repo) => Effect.promise(() => NodeFSP.rm(repo.dir, { recursive: true, force: true })),
      ),
  );

  it.effect(
    "fails code verification with 100% lossless failure trace on worker failure, bad SHA, and write_scope violation",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() =>
          createTempCodeRepo(
            "packages/bates-orchestrator/src/verifier/sample.ts",
            "export const ok = true;\n",
          ),
        ),
        (repo) => {
          const failureDiff = [
            "FAIL  packages/bates-orchestrator/src/verifier/verifierGate.test.ts:44:9",
            "AssertionError: expected 1 to be 2",
            "- Expected: 2",
            "+ Received: 1",
          ].join("\n");
          const stderrTrace = "ERR_TEST_FAILURE at verifierGate.ts:99";
          const { layer } = makeTestGateLayer({
            scenario: {
              steps: [
                { _tag: "output", stream: "stdout", chunk: failureDiff },
                { _tag: "output", stream: "stderr", chunk: stderrTrace },
              ],
              exitCode: 1,
              summary: "1 test failed",
            },
          });

          return Effect.gen(function* () {
            const gate = yield* VerificationGate;
            const result = yield* gate.verify({
              card: {
                id: "card_code_fail_01",
                title: "Fail code deliverable",
                description: "Verify lossless failure propagation",
                write_scope: ["packages/bates-orchestrator/src/verifier/**"],
                branch: repo.branch,
                worktree_path: repo.dir,
              },
              authorAgentId: "coder-orch-02",
              authorSessionId: "sess_coder_02",
              verifierAgentId: "qa-verifier-01",
              runnerKind: "mock_replay",
              cwd: repo.dir,
              deliverable: {
                kind: "code",
                worktreePath: repo.dir,
                gitReceipt: makeGitReceipt({
                  card_id: "card_code_fail_01",
                  branch: repo.branch,
                  commit_shas: ["0000000000000000"],
                }),
                changedFiles: ["packages/bates-orchestrator/src/index.ts"],
              },
            });

            expect(result.disposition).toBe("failed");
            expect(isValidVerificationRecord(result.record)).toBe(true);
            expect(result.record.status).toBe("failed");
            expect(result.record.exit_code).toBe(1);
            expect(result.record.verified_at).toBeNull();
            expect(result.record.failure_trace).toContain(failureDiff);
            expect(result.record.failure_trace).toContain(stderrTrace);
            expect(result.record.failure_trace).toContain("exit_code: 1");
            expect(result.record.failure_trace).toContain("does not exist in repository");
            expect(result.record.failure_trace).toContain(
              "packages/bates-orchestrator/src/index.ts",
            );
            expect(result.gitVerification?.valid).toBe(false);
          }).pipe(Effect.provide(layer));
        },
        (repo) => Effect.promise(() => NodeFSP.rm(repo.dir, { recursive: true, force: true })),
      ),
  );

  it.effect(
    "verifies non-code ArtifactReceipt research deliverables without Git commit and enforces citations/sections oracle",
    () => {
      const reportBody = [
        "# Research Report",
        "",
        "## Findings",
        "Independent verification reuses GitReceiptVerifier without requiring git commits for research cards.",
        "",
        "## Citations",
        "- packages/bates-core/src/receiptVerifier.ts#L1335-L1574",
        "- packages/bates-orchestrator/src/verifier/verifierGate.ts:12",
      ].join("\n");

      return Effect.acquireUseRelease(
        Effect.promise(() => createTempArtifactFile(".bates/artifacts/report.md", reportBody)),
        (artifact) => {
          const { controller, layer } = makeTestGateLayer({
            scenario: {
              steps: [
                {
                  _tag: "output",
                  stream: "stdout",
                  chunk: "unslop-reviewer: 0 slop findings\n",
                },
              ],
              exitCode: 0,
              summary: "Artifact verified cleanly",
            },
          });

          return Effect.gen(function* () {
            const gate = yield* VerificationGate;
            const passResult = yield* gate.verify({
              runId: "run_res_01",
              attemptId: "att_res_01",
              card: {
                id: "card_res_01",
                display_id: "RES-01",
                title: "Verify research report artifact",
                description: "Non-code research card",
              },
              authorAgentId: "researcher-01",
              authorSessionId: "sess_research_01",
              verifierAgentId: "unslop-reviewer-01",
              verifierCategory: "unslop-reviewer",
              runnerKind: "mock_replay",
              cwd: artifact.dir,
              deliverable: {
                kind: "artifact",
                baseDir: artifact.dir,
                requireFilesOnDisk: true,
                requirePassingOracle: true,
                artifactReceipt: makeArtifactReceipt(artifact.sha256, artifact.byteSize),
                requiredSections: ["## Findings", "## Citations"],
                requiredCitations: ["packages/bates-core/src/receiptVerifier.ts#L1335-L1574"],
                minCitationCount: 2,
              },
            });

            expect(passResult.disposition).toBe("passed");
            expect(isValidVerificationRecord(passResult.record)).toBe(true);
            expect(passResult.record.status).toBe("passed");
            expect(passResult.record.oracle_kind).toBe("artifact");
            expect(passResult.record.verifier_category).toBe("unslop-reviewer");
            expect(passResult.record.checked_artifacts).toEqual(["art_report_01"]);
            expect(passResult.artifactVerification?.valid).toBe(true);
            expect(passResult.artifactVerification?.verification_mode).toBe("verified");
            expect(passResult.filteredOutput?.output).toMatch(/^PASS \(exit 0, 1 line, \d+ms\)$/);
            expect(controller.recordedContexts[0]?.readOnly).toBe(true);

            const failResult = yield* gate.verify({
              card: {
                id: "card_res_01",
                title: "Fail tampered or incomplete artifact",
                description: "Detect SHA mismatch and missing section/citation",
              },
              authorAgentId: "researcher-01",
              authorSessionId: "sess_research_01",
              verifierAgentId: "unslop-reviewer-01",
              verifierCategory: "unslop-reviewer",
              runnerKind: "mock_replay",
              cwd: artifact.dir,
              deliverable: {
                kind: "artifact",
                baseDir: artifact.dir,
                requireFilesOnDisk: true,
                artifactReceipt: makeArtifactReceipt("f".repeat(64), artifact.byteSize),
                requiredSections: ["## Findings", "## Missing Appendix"],
                requiredCitations: ["packages/nonexistent/file.ts:1"],
              },
            });

            expect(failResult.disposition).toBe("failed");
            expect(isValidVerificationRecord(failResult.record)).toBe(true);
            expect(failResult.record.status).toBe("failed");
            expect(failResult.artifactVerification?.valid).toBe(false);
            expect(failResult.record.failure_trace).toContain("SHA-256 mismatch");
            expect(failResult.record.failure_trace).toContain("## Missing Appendix");
            expect(failResult.record.failure_trace).toContain("packages/nonexistent/file.ts:1");
            expect(failResult.missingSections).toEqual(["## Missing Appendix"]);
            expect(failResult.missingCitations).toEqual(["packages/nonexistent/file.ts:1"]);
          }).pipe(Effect.provide(layer));
        },
        (artifact) =>
          Effect.promise(() => NodeFSP.rm(artifact.dir, { recursive: true, force: true })),
      );
    },
  );

  it.effect(
    "emits blocked (errored) BatesVerificationRecord when verifier worker runtime errors",
    () => {
      const { layer } = makeTestGateLayer({
        scenario: {
          steps: [
            { _tag: "output", stream: "stderr", chunk: "spawn ENOENT: verifier binary missing" },
            { _tag: "fail", reason: "spawn_failed", detail: "Verifier binary could not spawn" },
          ],
        },
      });

      return Effect.gen(function* () {
        const gate = yield* VerificationGate;
        const result = yield* gate.verify({
          card: {
            id: "card_blocked_01",
            title: "Blocked verifier test",
            description: "Worker runtime failure becomes blocked record",
          },
          authorAgentId: "coder-orch-02",
          authorSessionId: "sess_author_99",
          verifierAgentId: "qa-verifier-01",
          runnerKind: "mock_replay",
          cwd: "/tmp/worktree",
          deliverable: {
            kind: "code",
            gitReceipt: makeGitReceipt({ card_id: "card_blocked_01" }),
          },
        });

        expect(result.disposition).toBe("blocked");
        expect(isValidVerificationRecord(result.record)).toBe(true);
        expect(result.record.status).toBe("errored");
        expect(result.record.failure_trace).toContain("Verifier binary could not spawn");
        expect(result.record.failure_trace).toContain("spawn ENOENT: verifier binary missing");
      }).pipe(Effect.provide(layer));
    },
  );
});
