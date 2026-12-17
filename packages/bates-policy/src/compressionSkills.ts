// oxlint-disable effecttsgo/node-builtin-import -- synchronous offline manifest verification outside Effect
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Schema from "effect/Schema";

import { integrityError, validationError } from "./errors.ts";

export const COMPRESSION_SKILLS = ["caveman", "ponytail"] as const;
export type CompressionSkillName = (typeof COMPRESSION_SKILLS)[number];

const ManifestFileSchema = Schema.Struct({
  source_path: Schema.String.check(Schema.isMinLength(1)),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export const CompressionSkillManifestSchema = Schema.Struct({
  name: Schema.Literals(COMPRESSION_SKILLS),
  upstream_repo: Schema.String.check(Schema.isPattern(/^https?:\/\/.+/)),
  commit_sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  license: Schema.String.check(Schema.isMinLength(1)),
  files: Schema.Record(Schema.String.check(Schema.isMinLength(1)), ManifestFileSchema),
});
export type CompressionSkillManifest = typeof CompressionSkillManifestSchema.Type;

const DEFAULT_VENDOR_BASE_DIR = NodeURL.fileURLToPath(
  new URL("../../../vendor/compression/", import.meta.url),
);

const decodeManifestJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(CompressionSkillManifestSchema) as never,
) as (raw: string) => CompressionSkillManifest;

function resolveSkillDir(name: CompressionSkillName, vendorBaseDir: string): string {
  return NodePath.join(vendorBaseDir, name);
}

/** Check whether `name` is one of the vendored compression skills. */
export function isCompressionSkill(name: string): name is CompressionSkillName {
  return (COMPRESSION_SKILLS as readonly string[]).includes(name);
}

/** Load and schema-validate the pinned `MANIFEST.json` for a compression skill. */
export function getCompressionSkillManifest(
  name: CompressionSkillName,
  vendorBaseDir: string = DEFAULT_VENDOR_BASE_DIR,
): CompressionSkillManifest {
  const manifestPath = NodePath.join(resolveSkillDir(name, vendorBaseDir), "MANIFEST.json");
  let raw: string;
  try {
    raw = NodeFS.readFileSync(manifestPath, "utf8");
  } catch (cause) {
    throw integrityError(
      `Failed to read compression skill manifest at ${manifestPath}`,
      { name },
      cause,
    );
  }

  let parsed: CompressionSkillManifest;
  try {
    parsed = decodeManifestJson(raw);
  } catch (cause) {
    throw validationError(`Invalid compression skill manifest schema for ${name}`, { name }, cause);
  }

  if (parsed.name !== name) {
    throw integrityError(
      `Compression skill manifest name mismatch: expected ${name}, got ${parsed.name}`,
      { expected: name, actual: parsed.name },
    );
  }
  if (!("SKILL.md" in parsed.files)) {
    throw integrityError(`Compression skill manifest for ${name} is missing SKILL.md`, { name });
  }
  return parsed;
}

function readPinnedCompressionFile(
  name: CompressionSkillName,
  relativePath: string,
  expected: { readonly bytes: number; readonly sha256: string },
  vendorBaseDir: string,
): string {
  if (relativePath.includes("..") || NodePath.isAbsolute(relativePath)) {
    throw validationError(`Invalid vendored compression skill path: ${relativePath}`, {
      name,
      relativePath,
    });
  }
  const skillDir = resolveSkillDir(name, vendorBaseDir);
  const absPath = NodePath.join(skillDir, relativePath);
  let content: Buffer;
  try {
    content = NodeFS.readFileSync(absPath);
  } catch (cause) {
    throw integrityError(
      `Missing vendored compression skill file ${name}/${relativePath}`,
      { name, relativePath },
      cause,
    );
  }

  if (content.byteLength !== expected.bytes) {
    throw integrityError(
      `Compression skill integrity check failed for ${name}/${relativePath}: expected ${expected.bytes} bytes, got ${content.byteLength}`,
      { name, relativePath, expectedBytes: expected.bytes, actualBytes: content.byteLength },
    );
  }

  const actualSha = NodeCrypto.createHash("sha256").update(content).digest("hex");
  if (actualSha !== expected.sha256) {
    throw integrityError(`Compression skill sha256 mismatch for ${name}/${relativePath}`, {
      name,
      relativePath,
      expectedSha256: expected.sha256,
      actualSha256: actualSha,
    });
  }

  return content.toString("utf8");
}

/** Load and verify all manifest-pinned files for a vendored compression skill. */
export function loadCompressionSkillFiles(
  name: CompressionSkillName,
  vendorBaseDir: string = DEFAULT_VENDOR_BASE_DIR,
): Record<string, string> {
  const manifest = getCompressionSkillManifest(name, vendorBaseDir);
  const files: Record<string, string> = {};
  for (const [relativePath, meta] of Object.entries(manifest.files)) {
    files[relativePath] = readPinnedCompressionFile(name, relativePath, meta, vendorBaseDir);
  }
  return files;
}

/** Load and verify only the primary `SKILL.md` markdown for a vendored compression skill. */
export function loadCompressionSkillMarkdown(
  name: CompressionSkillName,
  vendorBaseDir: string = DEFAULT_VENDOR_BASE_DIR,
): string {
  const manifest = getCompressionSkillManifest(name, vendorBaseDir);
  const skillMeta = manifest.files["SKILL.md"];
  if (!skillMeta) {
    throw integrityError(`Compression skill manifest for ${name} is missing SKILL.md`, { name });
  }
  return readPinnedCompressionFile(name, "SKILL.md", skillMeta, vendorBaseDir);
}

/** Verify all vendored compression skill manifests and pinned files. */
export function verifyAllCompressionSkills(
  vendorBaseDir: string = DEFAULT_VENDOR_BASE_DIR,
): Record<CompressionSkillName, Record<string, string>> {
  return {
    caveman: loadCompressionSkillFiles("caveman", vendorBaseDir),
    ponytail: loadCompressionSkillFiles("ponytail", vendorBaseDir),
  };
}
