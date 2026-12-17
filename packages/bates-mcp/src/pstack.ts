// oxlint-disable effecttsgo/node-builtin-import -- synchronous SHA-256 verification of vendored pstack assets
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  getInstructionStyleDirectives,
  resolveInstructionCompressionStyle,
  type InstructionCompressionStyle,
} from "@t3tools/bates-policy/compressor";
import * as Schema from "effect/Schema";

export const PSTACK_SKILLS = ["poteto-mode", "how", "unslop", "principle-prove-it-works"] as const;

export type PstackSkill = (typeof PSTACK_SKILLS)[number];

const PstackLockSchema = Schema.Struct({
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  sha256: Schema.Record(
    Schema.String.check(Schema.isMinLength(1)),
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  ),
});
export type PstackLockManifest = typeof PstackLockSchema.Type;

const DEFAULT_PSTACK_DIR = NodeURL.fileURLToPath(
  new URL("../../../vendor/pstack/", import.meta.url),
);

const decodeLockJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(PstackLockSchema) as never,
) as (raw: string) => PstackLockManifest;

export function isPstackSkill(name: string): name is PstackSkill {
  return (PSTACK_SKILLS as readonly string[]).includes(name);
}

/** Load and validate `vendor/pstack/lock.json`. */
export function loadPstackManifest(vendorDir: string = DEFAULT_PSTACK_DIR): PstackLockManifest {
  const lockPath = NodePath.join(vendorDir, "lock.json");
  const raw = NodeFS.readFileSync(lockPath, "utf8");
  return decodeLockJson(raw);
}

export const PSTACK_REVISION: string = loadPstackManifest().revision;

/** Read and SHA-256 verify a single pinned file from `vendor/pstack/`. */
export function readPinnedPstackFile(
  relPath: string,
  vendorDir: string = DEFAULT_PSTACK_DIR,
): string {
  if (relPath.includes("..") || NodePath.isAbsolute(relPath)) {
    throw new Error(`Invalid pstack relative path: ${relPath}`);
  }
  const manifest = loadPstackManifest(vendorDir);
  const expectedSha = manifest.sha256[relPath];
  if (expectedSha === undefined) {
    throw new Error(`pstack manifest is missing sha256 entry for ${relPath}`);
  }
  const absPath = NodePath.join(vendorDir, relPath);
  const content = NodeFS.readFileSync(absPath);
  const actualSha = NodeCrypto.createHash("sha256").update(content).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(
      `pstack integrity check failed for ${relPath}: expected ${expectedSha}, got ${actualSha}`,
    );
  }
  return content.toString("utf8");
}

/** Verify all entries recorded in `vendor/pstack/lock.json`. */
export function verifyAllPstackFiles(
  vendorDir: string = DEFAULT_PSTACK_DIR,
): Record<string, string> {
  const manifest = loadPstackManifest(vendorDir);
  const verified: Record<string, string> = {};
  for (const relPath of Object.keys(manifest.sha256)) {
    verified[relPath] = readPinnedPstackFile(relPath, vendorDir);
  }
  return verified;
}

/** Return the verified skill markdown, license, and optional `worker.md` for a pstack skill. */
export function skillFiles(
  name: PstackSkill,
  vendorDir: string = DEFAULT_PSTACK_DIR,
): Record<string, string> {
  const files: Record<string, string> = {
    "SKILL.md": readPinnedPstackFile(`skills/${name}/SKILL.md`, vendorDir),
    LICENSE: readPinnedPstackFile("LICENSE", vendorDir),
  };
  if (name === "poteto-mode") {
    files["worker.md"] = readPinnedPstackFile("skills/poteto-mode/worker.md", vendorDir);
  }
  return files;
}

export interface PstackSkillResult {
  readonly revision: string;
  readonly name?: PstackSkill | undefined;
  readonly files?: Record<string, string> | undefined;
  readonly skills?: ReadonlyArray<PstackSkill> | undefined;
}

/** Handle the read-only `pstack_skill` MCP tool call. */
export function runPstackSkillTool(
  args: { readonly name?: string | undefined },
  vendorDir: string = DEFAULT_PSTACK_DIR,
): PstackSkillResult {
  const manifest = loadPstackManifest(vendorDir);
  if (args.name !== undefined) {
    if (!isPstackSkill(args.name)) {
      throw new Error(
        `Unknown pstack skill "${args.name}". Expected one of: ${PSTACK_SKILLS.join(", ")}`,
      );
    }
    return {
      revision: manifest.revision,
      name: args.name,
      files: skillFiles(args.name, vendorDir),
    };
  }
  verifyAllPstackFiles(vendorDir);
  return {
    revision: manifest.revision,
    skills: PSTACK_SKILLS,
  };
}

export interface PotetoAgentPromptOutput {
  readonly description: string;
  readonly messages: ReadonlyArray<{
    readonly role: "user";
    readonly content: {
      readonly type: "text";
      readonly text: string;
    };
  }>;
}

/** Build the `poteto-agent` prompt briefing with verified `worker.md` and compression directives. */
export function buildPotetoAgentPrompt(
  task: string,
  compressionStyle?: InstructionCompressionStyle,
  vendorDir: string = DEFAULT_PSTACK_DIR,
): PotetoAgentPromptOutput {
  const trimmedTask = task.trim();
  if (trimmedTask.length === 0) {
    throw new Error("poteto-agent prompt requires a non-empty task argument");
  }
  const style = resolveInstructionCompressionStyle(undefined, compressionStyle);
  const styleDirectives = getInstructionStyleDirectives(style);
  const workerMd = readPinnedPstackFile("skills/poteto-mode/worker.md", vendorDir);

  return {
    description: "Brief a Bates subagent for one task using the pinned worker instructions.",
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: [
            "You are poteto-agent, a Bates subagent. Follow operator and host constraints first.",
            "Use a distinct stable agent_id per concurrent worker and a fresh session_id each run.",
            "On `claim_task` pass a short first-name `display_name` once; keep it separate from `agent_model`.",
            workerMd,
            "Use pstack_skill with name poteto-mode for the session guide. Report evidence and avoid unrelated edits.",
            "Call `post_progress` (summary + `percent_complete`) at least every ~90 s and at each milestone; heartbeats alone show no progress.",
            ...styleDirectives,
            trimmedTask,
          ].join("\n\n"),
        },
      },
    ],
  };
}

export interface PstackResourceDescriptor {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: "text/markdown";
}

/** Return the 4 `pstack://skills/{name}` MCP resource descriptors. */
export function listPstackResources(): ReadonlyArray<PstackResourceDescriptor> {
  return PSTACK_SKILLS.map((name) => ({
    uri: `pstack://skills/${name}`,
    name,
    description: `Pinned pstack ${name} instructions`,
    mimeType: "text/markdown" as const,
  }));
}

/** Read and verify a `pstack://skills/{name}` resource. */
export function readPstackResource(
  uri: string,
  vendorDir: string = DEFAULT_PSTACK_DIR,
): { readonly uri: string; readonly mimeType: "text/markdown"; readonly text: string } | null {
  const prefix = "pstack://skills/";
  if (!uri.startsWith(prefix)) {
    return null;
  }
  const name = uri.slice(prefix.length);
  if (!isPstackSkill(name)) {
    throw new Error(`Unknown pstack skill resource: ${uri}`);
  }
  return {
    uri,
    mimeType: "text/markdown",
    text: readPinnedPstackFile(`skills/${name}/SKILL.md`, vendorDir),
  };
}
