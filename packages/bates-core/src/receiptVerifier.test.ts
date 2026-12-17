// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns git CLI in isolated temp repos
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- computes SHA-256 digests for temp test artifacts
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- manages temp test directories
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins temp paths
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  GitReceiptVerifier,
  assertReceiptTrustPolicy,
  signClientAttestation,
  validateRemoteGitUrl,
  verifyArtifactReceipt,
} from "./receiptVerifier.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const FIXED_NOW = DateTime.toDate(DateTime.makeUnsafe("2026-12-17T12:00:00.000Z"));

async function gitExec(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Bates Test",
      GIT_AUTHOR_EMAIL: "test@bates.local",
      GIT_COMMITTER_NAME: "Bates Test",
      GIT_COMMITTER_EMAIL: "test@bates.local",
    },
  });
  return stdout.trim();
}

async function createTempRepo(): Promise<{
  readonly dir: string;
  readonly sha: string;
  readonly branch: string;
}> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-git-rcpt-"));
  await gitExec(dir, ["init", "-b", "feat/test"]);
  await NodeFSP.writeFile(NodePath.join(dir, "README.md"), "hello bates\n", "utf8");
  await gitExec(dir, ["add", "README.md"]);
  await gitExec(dir, ["commit", "-m", "init"]);
  const sha = await gitExec(dir, ["rev-parse", "HEAD"]);
  return { dir, sha, branch: "feat/test" };
}

describe("receiptVerifier", () => {
  it("verifies local git repo commits (tier 1: verified) and rejects missing SHAs", async () => {
    const repo = await createTempRepo();
    try {
      const verifier = new GitReceiptVerifier({ now: () => FIXED_NOW });
      const ok = await verifier.verify({
        card: { id: "card_1", repo: null, worktree_path: repo.dir },
        submission: {
          branch: repo.branch,
          commit_shas: [repo.sha],
          test_command: "vp test",
          test_exit_code: 0,
        },
      });
      expect(ok.valid).toBe(true);
      expect(ok.verification_mode).toBe("verified");
      expect(ok.commit_shas).toEqual([repo.sha]);
      expect(ok.diffstat).toContain("README.md");

      const bad = await verifier.verify({
        card: { id: "card_1", repo: null, worktree_path: repo.dir },
        submission: {
          branch: repo.branch,
          commit_shas: ["deadbeefdeadbeef"],
          test_command: "vp test",
          test_exit_code: 0,
        },
      });
      expect(bad.valid).toBe(false);
      expect(bad.verification_mode).toBe("verified");
    } finally {
      await NodeFSP.rm(repo.dir, { recursive: true, force: true });
    }
  });

  it("verifies HMAC-signed client_attested (tier 2) and rejects tampered or stale attestations", async () => {
    const secret = "test-attestation-secret-123";
    const verifier = new GitReceiptVerifier({ now: () => FIXED_NOW, attestationSecret: secret });
    const attestation = signClientAttestation(
      {
        branch: "feat/x",
        commit_shas: ["abc1234"],
        diffstat: "1 file changed",
        verified_at: FIXED_NOW.toISOString(),
        nonce: "nonce-1",
      },
      secret,
    );

    const ok = await verifier.verify({
      card: { id: "card_2", repo: null, worktree_path: null },
      submission: {
        branch: "feat/x",
        commit_shas: ["abc1234"],
        diffstat: "1 file changed",
        test_command: "vp test",
        test_exit_code: 0,
        attestation,
      },
    });
    expect(ok.valid).toBe(true);
    expect(ok.verification_mode).toBe("client_attested");

    const tampered = await verifier.verify({
      card: { id: "card_2", repo: null, worktree_path: null },
      submission: {
        branch: "feat/other",
        commit_shas: ["abc1234"],
        diffstat: "1 file changed",
        test_command: "vp test",
        test_exit_code: 0,
        attestation,
      },
    });
    expect(tampered.valid).toBe(false);

    const staleAttestation = signClientAttestation(
      {
        branch: "feat/x",
        commit_shas: ["abc1234"],
        diffstat: "1 file changed",
        verified_at: "2026-12-17T10:00:00.000Z",
        nonce: "nonce-2",
      },
      secret,
    );
    const stale = await verifier.verify({
      card: { id: "card_2", repo: null, worktree_path: null },
      submission: {
        branch: "feat/x",
        commit_shas: ["abc1234"],
        diffstat: "1 file changed",
        test_command: "vp test",
        test_exit_code: 0,
        attestation: staleAttestation,
      },
    });
    expect(stale.valid).toBe(false);
  });

  it("verifies remote git mirror and GitHub API (tier 3: verified_remote) + agent_asserted fallback (tier 4)", async () => {
    const repo = await createTempRepo();
    const mirrorsDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-mirrors-"));
    try {
      expect(validateRemoteGitUrl("-upload-pack=evil").ok).toBe(false);
      expect(validateRemoteGitUrl("https://github.com/org/repo.git").ok).toBe(true);

      const verifier = new GitReceiptVerifier({ now: () => FIXED_NOW });
      const remoteRes = await verifier.verify({
        card: { id: "card_3", repo: "test-repo", worktree_path: null },
        submission: {
          branch: repo.branch,
          commit_shas: [repo.sha],
          test_command: "vp test",
          test_exit_code: 0,
        },
        remote_git: {
          remoteUrl: `file://${repo.dir}`,
          mirrorsDir,
          allowFileProtocolForTests: true,
          verifyBranchRef: true,
        },
      });
      expect(remoteRes.valid).toBe(true);
      expect(remoteRes.verification_mode).toBe("verified_remote");

      const ghRes = await verifier.verify({
        card: { id: "card_3", repo: null, worktree_path: null },
        submission: {
          branch: "main",
          commit_shas: [repo.sha],
          test_command: "vp test",
          test_exit_code: 0,
        },
        remote_git: {
          githubRepo: "acme/bates",
          fetchFn: async () =>
            new Response(JSON.stringify({ sha: repo.sha }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        },
      });
      expect(ghRes.valid).toBe(true);
      expect(ghRes.verification_mode).toBe("verified_remote");

      const assertedRes = await verifier.verify({
        card: { id: "card_4", repo: null, worktree_path: null },
        submission: {
          branch: "main",
          commit_shas: ["abc1234"],
          test_command: "vp test",
          test_exit_code: 0,
        },
      });
      expect(assertedRes.valid).toBe(true);
      expect(assertedRes.verification_mode).toBe("agent_asserted");
      expect(assertedRes.verified_at).toBeNull();
    } finally {
      await NodeFSP.rm(repo.dir, { recursive: true, force: true });
      await NodeFSP.rm(mirrorsDir, { recursive: true, force: true });
    }
  });

  it("validates non-code ArtifactReceipt on disk (SHA-256 + byte_size) and fails closed on tampering", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-art-"));
    try {
      const content = Buffer.from("# Architecture Notes\nVerified deliverable.\n", "utf8");
      const sha256 = NodeCrypto.createHash("sha256").update(content).digest("hex");
      await NodeFSP.writeFile(NodePath.join(dir, "report.md"), content);

      const ok = await verifyArtifactReceipt(
        {
          artifact_ids: ["art_1"],
          artifacts: [
            {
              artifact_id: "art_1",
              kind: "report",
              mime_type: "text/markdown",
              sha256,
              byte_size: content.byteLength,
              storage_path: "report.md",
              label: "Design Report",
            },
          ],
          oracle_command: "markdownlint report.md",
          oracle_exit_code: 0,
          summary: "Report generated",
          base_dir: dir,
          require_passing_oracle: true,
        },
        { now: () => FIXED_NOW },
      );
      expect(ok.valid).toBe(true);
      expect(ok.verification_mode).toBe("verified");

      const tampered = await verifyArtifactReceipt({
        artifact_ids: ["art_1"],
        artifacts: [
          {
            artifact_id: "art_1",
            kind: "report",
            mime_type: "text/markdown",
            sha256: "0".repeat(64),
            byte_size: content.byteLength,
            storage_path: "report.md",
            label: null,
          },
        ],
        summary: "Tampered",
        base_dir: dir,
      });
      expect(tampered.valid).toBe(false);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it.effect("assertReceiptTrustPolicy rejects disallowed verification modes", () =>
    Effect.gen(function* () {
      const err = yield* assertReceiptTrustPolicy("card_1", "agent_asserted", {
        allowed_modes: ["verified", "client_attested"],
      }).pipe(Effect.flip);
      expect(err._tag).toBe("PolicyViolation");
      expect(err.code).toBe("POLICY_VIOLATION");
    }),
  );
});
