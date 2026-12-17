// oxlint-disable effecttsgo/node-builtin-import -- manifest tamper tests create isolated temp directories
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  COMPRESSION_SKILLS,
  getCompressionSkillManifest,
  isCompressionSkill,
  loadCompressionSkillFiles,
  loadCompressionSkillMarkdown,
  verifyAllCompressionSkills,
} from "./compressionSkills.ts";
import { isBatesPolicyError } from "./errors.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "bates-policy-skills-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0, tempDirs.length)
      .map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("compressionSkills", () => {
  it("verifies vendored caveman and ponytail manifests, byte lengths, and SHA-256 digests", () => {
    expect(COMPRESSION_SKILLS).toEqual(["caveman", "ponytail"]);
    expect(isCompressionSkill("caveman")).toBe(true);
    expect(isCompressionSkill("ponytail")).toBe(true);
    expect(isCompressionSkill("other")).toBe(false);

    const cavemanManifest = getCompressionSkillManifest("caveman");
    expect(cavemanManifest.name).toBe("caveman");
    expect("SKILL.md" in cavemanManifest.files).toBe(true);

    const ponytailManifest = getCompressionSkillManifest("ponytail");
    expect(ponytailManifest.name).toBe("ponytail");
    expect("SKILL.md" in ponytailManifest.files).toBe(true);

    const cavemanSkillMd = loadCompressionSkillMarkdown("caveman");
    expect(cavemanSkillMd).toContain("# caveman");

    const ponytailSkillMd = loadCompressionSkillMarkdown("ponytail");
    expect(ponytailSkillMd).toContain("# Ponytail");

    const all = verifyAllCompressionSkills();
    expect(Object.keys(all.caveman).sort()).toEqual(["LICENSE", "NOTICE", "README.md", "SKILL.md"]);
    expect(Object.keys(all.ponytail).sort()).toEqual(["LICENSE", "SKILL.md"]);
  });

  it("rejects tampered files and path traversal in manifest entries", async () => {
    const dir = await makeTempDir();
    const skillDir = NodePath.join(dir, "ponytail");
    await NodeFSP.mkdir(skillDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(skillDir, "SKILL.md"), "tampered", "utf8");
    await NodeFSP.writeFile(
      NodePath.join(skillDir, "MANIFEST.json"),
      JSON.stringify({
        name: "ponytail",
        upstream_repo: "https://example.com/ponytail",
        commit_sha: "a".repeat(40),
        license: "MIT",
        files: {
          "SKILL.md": {
            source_path: "SKILL.md",
            bytes: 8,
            sha256: "0".repeat(64),
          },
        },
      }),
      "utf8",
    );

    let shaError: unknown;
    try {
      loadCompressionSkillFiles("ponytail", dir);
    } catch (error) {
      shaError = error;
    }
    expect(isBatesPolicyError(shaError)).toBe(true);
    if (isBatesPolicyError(shaError)) {
      expect(shaError.code).toBe("INTEGRITY_ERROR");
    }

    const tamperedSha = NodeCrypto.createHash("sha256").update("tampered", "utf8").digest("hex");
    await NodeFSP.writeFile(
      NodePath.join(skillDir, "MANIFEST.json"),
      JSON.stringify({
        name: "ponytail",
        upstream_repo: "https://example.com/ponytail",
        commit_sha: "a".repeat(40),
        license: "MIT",
        files: {
          "SKILL.md": { source_path: "SKILL.md", bytes: 8, sha256: tamperedSha },
          "../escape.md": { source_path: "../escape.md", bytes: 1, sha256: "0".repeat(64) },
        },
      }),
      "utf8",
    );

    let traversalError: unknown;
    try {
      loadCompressionSkillFiles("ponytail", dir);
    } catch (error) {
      traversalError = error;
    }
    expect(isBatesPolicyError(traversalError)).toBe(true);
    if (isBatesPolicyError(traversalError)) {
      expect(traversalError.code).toBe("VALIDATION_ERROR");
    }
  });
});
