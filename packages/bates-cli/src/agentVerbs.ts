// oxlint-disable effecttsgo/node-builtin-import -- CLI agent verbs read/write local files, stdin, and git metadata
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { openManagedMcpStore, type ManagedMcpStoreHandle } from "@t3tools/bates-mcp/storeAdapter";
import {
  BatesGroupPrefix,
  BatesPriority,
  BatesTaskNoteKind,
  type BatesActorContext,
  type BatesCard,
  type BatesGroup,
  type BatesPriority as BatesPriorityType,
  type BatesReceiptSubmission,
  type BatesTaskNoteKind as BatesTaskNoteKindType,
} from "@t3tools/contracts/bates";
import * as Schema from "effect/Schema";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const decodeGroupPrefix = Schema.decodeUnknownSync(BatesGroupPrefix);
const decodePriority = Schema.decodeUnknownSync(BatesPriority);
const decodeTaskNoteKind = Schema.decodeUnknownSync(BatesTaskNoteKind);

export interface AgentVerbIo {
  readonly cwd: string;
  readonly stdout: (line: string) => void;
  readonly stdin?: string | undefined;
}

function createPrefixedId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomBytes(8).toString("hex")}`;
}

function normalizeUtf8Text(raw: string): string {
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  return withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

async function readProcessStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readStdinText(io: AgentVerbIo): Promise<string> {
  if (io.stdin !== undefined) return io.stdin;
  return readProcessStdin();
}

async function resolveOptionalText(
  inlineText: string | undefined,
  stdinFlag: boolean | undefined,
  filePath: string | undefined,
  io: AgentVerbIo,
): Promise<string | undefined> {
  const count =
    (inlineText !== undefined ? 1 : 0) + (stdinFlag ? 1 : 0) + (filePath !== undefined ? 1 : 0);
  if (count > 1) {
    throw new Error("Specify only one text source among inline text, --stdin, and --file");
  }
  if (inlineText !== undefined) return normalizeUtf8Text(inlineText);
  if (stdinFlag) return normalizeUtf8Text(await readStdinText(io));
  if (filePath !== undefined) {
    const resolved = NodePath.resolve(io.cwd, filePath);
    return normalizeUtf8Text(await NodeFSP.readFile(resolved, "utf8"));
  }
  return undefined;
}

export async function resolveWorkspaceDbPath(cwd: string, explicitDb?: string): Promise<string> {
  const candidate = explicitDb ?? process.env["BATES_DB"]?.trim();
  if (candidate && candidate.length > 0) {
    return NodePath.resolve(cwd, candidate);
  }
  let cursor = NodePath.resolve(cwd);
  while (true) {
    const probe = NodePath.join(cursor, ".bates", "bates.db");
    if (NodeFS.existsSync(probe)) return probe;
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return NodePath.join(NodePath.resolve(cwd), ".bates", "bates.db");
}

export async function openCliStore(
  cwd: string,
  explicitDb?: string,
): Promise<ManagedMcpStoreHandle> {
  const dbPath = await resolveWorkspaceDbPath(cwd, explicitDb);
  return openManagedMcpStore(dbPath);
}

function resolveAgentActor(asFlag?: string): BatesActorContext {
  const actorId = asFlag?.trim() || process.env["BATES_AGENT"]?.trim() || "agent";
  if (actorId.length === 0) {
    throw new Error("Agent name (--as) must be non-empty");
  }
  return {
    actor_type: "agent",
    actor_id: actorId,
    role: "subagent",
    harness: "cli",
  };
}

function formatCardLabel(card: Pick<BatesCard, "id" | "display_id">): string {
  return card.display_id ? `${card.display_id} (${card.id})` : card.id;
}

function parseDepsArgs(rawValues: ReadonlyArray<string> | undefined): string[] {
  if (!rawValues || rawValues.length === 0) return [];
  const result: string[] = [];
  for (const item of rawValues) {
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) result.push(trimmed);
    }
  }
  return Array.from(new Set(result));
}

function parseIntegerArg(raw: string, flagName: string, minValue: number): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Option ${flagName} must be an integer (received "${raw}")`);
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < minValue) {
    throw new Error(`Option ${flagName} must be an integer >= ${String(minValue)}`);
  }
  return value;
}

function suggestGroupPrefix(name: string, usedUpperPrefixes: ReadonlySet<string>): string {
  const tokens = name.match(/[A-Za-z0-9]+/g) ?? [];
  let base = "";
  if (tokens.length >= 2) {
    base = tokens
      .slice(0, 4)
      .map((t) => t[0] ?? "")
      .join("")
      .toUpperCase();
  } else if (tokens.length === 1) {
    base = tokens[0]!.slice(0, 2).toUpperCase();
  }
  if (!/^[A-Z]/.test(base)) base = `G${base}`;
  base = base.replace(/[^A-Z0-9]/g, "").slice(0, 6) || "GRP";
  if (!usedUpperPrefixes.has(base)) return base;
  for (let n = 2; n <= 99; n += 1) {
    const suffix = String(n);
    const candidate = `${base.slice(0, 6 - suffix.length)}${suffix}`;
    if (!usedUpperPrefixes.has(candidate)) return candidate;
  }
  throw new Error(`Unable to derive unique group prefix for "${name}"`);
}

async function isDirectoryOnDisk(targetPath: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function runGitCommand(
  cwd: string,
  args: ReadonlyArray<string>,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export async function runAddGroup(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      prefix: { type: "string" },
      color: { type: "string" },
      position: { type: "string" },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    throw new Error(
      "Usage: b8s add-group <name> [--prefix <PREFIX>] [--color <color>] [--position <n>] [--as <name>] [--db <path>] [--json]",
    );
  }

  const name = positionals[0].trim();
  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const existingGroups = await handle.run(handle.store.listGroups());
    const existingByName = existingGroups.find((g) => g.name.toLowerCase() === name.toLowerCase());
    if (existingByName) {
      if (
        values.prefix !== undefined &&
        values.prefix.trim().toUpperCase() !== existingByName.prefix.toUpperCase()
      ) {
        throw new Error(
          `Group "${existingByName.name}" already exists with prefix ${existingByName.prefix}`,
        );
      }
      io.stdout(
        values.json
          ? JSON.stringify({ group: existingByName, created: false }, null, 2)
          : `${existingByName.prefix} (${existingByName.id}): ${existingByName.name}`,
      );
      return 0;
    }

    const usedPrefixes = new Set(existingGroups.map((g) => g.prefix.toUpperCase()));
    const rawPrefix = values.prefix?.trim().toUpperCase();
    const prefix = rawPrefix
      ? decodeGroupPrefix(rawPrefix)
      : suggestGroupPrefix(name, usedPrefixes);
    const position =
      values.position !== undefined ? parseIntegerArg(values.position, "--position", 0) : undefined;

    const { group } = await handle.run(
      handle.store.createGroup(
        {
          name,
          prefix,
          ...(values.color !== undefined ? { color: values.color.trim() || null } : {}),
          ...(position !== undefined ? { position } : {}),
        },
        actor,
      ),
    );

    io.stdout(
      values.json
        ? JSON.stringify({ group, created: true }, null, 2)
        : `${group.prefix} (${group.id}): ${group.name}`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runPropose(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      group: { type: "string" },
      desc: { type: "string" },
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      depends: { type: "string", multiple: true },
      deps: { type: "string", multiple: true },
      priority: { type: "string" },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    throw new Error(
      "Usage: b8s propose <title> [--group <PREFIX>] [--desc <text> | --stdin | --file <path>] [--deps <id...>] [--priority P0|P1|P2] [--as <name>] [--db <path>] [--json]",
    );
  }

  const title = positionals[0].trim();
  const description = await resolveOptionalText(values.desc, values.stdin, values.file, io);
  const priority: BatesPriorityType | undefined =
    values.priority !== undefined
      ? decodePriority(values.priority.trim().toUpperCase())
      : undefined;
  const depRefs = parseDepsArgs([...(values.depends ?? []), ...(values.deps ?? [])]);
  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    let groupId: string | undefined;
    if (values.group !== undefined) {
      const trimmedGroup = values.group.trim();
      if (trimmedGroup.length > 0 && trimmedGroup !== "-") {
        const group = await handle.run(handle.store.resolveGroupRef(trimmedGroup));
        if (!group) throw new Error(`Group not found: ${trimmedGroup}`);
        groupId = group.id;
      }
    }

    const dependsOn: string[] = [];
    for (const depRef of depRefs) {
      const depCard = await handle.run(handle.store.resolveCardRef(depRef));
      dependsOn.push(depCard.id);
    }

    const result = await handle.run(
      handle.store.proposeTask(
        {
          title,
          description: description ?? "",
          ...(groupId !== undefined ? { group_id: groupId } : { auto_group: false }),
          ...(dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
          ...(priority !== undefined ? { priority } : {}),
        },
        actor,
      ),
    );

    io.stdout(
      values.json
        ? JSON.stringify(result, null, 2)
        : `${formatCardLabel(result.card)} proposed: ${result.card.title}`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}

interface RawBatchGroupInput {
  readonly name: string;
  readonly prefix?: string | undefined;
  readonly color?: string | null | undefined;
  readonly position?: number | undefined;
}

interface RawBatchTaskInput {
  readonly title: string;
  readonly description?: string | undefined;
  readonly desc?: string | undefined;
  readonly group?: string | undefined;
  readonly group_id?: string | undefined;
  readonly deps?: string[] | undefined;
  readonly depends_on?: string[] | undefined;
  readonly priority?: string | undefined;
  readonly department?: string | undefined;
  readonly repo?: string | undefined;
  readonly tags?: string[] | undefined;
}

function normalizeBatchPayload(parsed: unknown): {
  readonly groups: RawBatchGroupInput[];
  readonly tasks: RawBatchTaskInput[];
} {
  let rawGroups: unknown[] = [];
  let rawTasks: unknown[];

  if (Array.isArray(parsed)) {
    rawTasks = parsed;
  } else if (typeof parsed === "object" && parsed !== null) {
    const obj = parsed as Record<string, unknown>;
    if (obj["groups"] !== undefined) {
      if (!Array.isArray(obj["groups"])) {
        throw new Error('Batch JSON "groups" field must be an array');
      }
      rawGroups = obj["groups"];
    }
    if (!Array.isArray(obj["tasks"])) {
      throw new Error('Batch JSON must include a "tasks" array');
    }
    rawTasks = obj["tasks"];
  } else {
    throw new Error("Batch payload must be a JSON object { groups?, tasks } or task array");
  }

  const groups: RawBatchGroupInput[] = rawGroups.map((entry, idx) => {
    if (typeof entry === "string" && entry.trim().length > 0) {
      return { name: entry.trim() };
    }
    if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const g = entry as Record<string, unknown>;
      if (typeof g["name"] !== "string" || g["name"].trim().length === 0) {
        throw new Error(`Batch group at index ${String(idx)} requires a non-empty "name"`);
      }
      return {
        name: g["name"].trim(),
        prefix: typeof g["prefix"] === "string" ? g["prefix"].trim().toUpperCase() : undefined,
        color: typeof g["color"] === "string" ? g["color"] : null,
        position: typeof g["position"] === "number" ? g["position"] : undefined,
      };
    }
    throw new Error(`Invalid batch group entry at index ${String(idx)}`);
  });

  const tasks: RawBatchTaskInput[] = rawTasks.map((entry, idx) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`Batch task at index ${String(idx)} must be an object`);
    }
    const t = entry as Record<string, unknown>;
    if (typeof t["title"] !== "string" || t["title"].trim().length === 0) {
      throw new Error(`Batch task at index ${String(idx)} requires a non-empty "title"`);
    }
    const optStr = (k: string) => (typeof t[k] === "string" ? (t[k] as string) : undefined);
    const optArr = (k: string) =>
      Array.isArray(t[k]) && t[k].every((v) => typeof v === "string")
        ? (t[k] as string[])
        : undefined;
    return {
      title: t["title"].trim(),
      description: optStr("description"),
      desc: optStr("desc"),
      group: optStr("group"),
      group_id: optStr("group_id"),
      deps: optArr("deps"),
      depends_on: optArr("depends_on"),
      priority: optStr("priority"),
      department: optStr("department"),
      repo: optStr("repo"),
      tags: optArr("tags"),
    };
  });

  return { groups, tasks };
}

export async function runBatch(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      file: { type: "string" },
      stdin: { type: "boolean", default: false },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments for batch: ${positionals.join(" ")}`);
  }
  if (values.file !== undefined && values.stdin) {
    throw new Error("Specify either --file or --stdin for batch, not both");
  }

  const rawPayload =
    values.file !== undefined
      ? await NodeFSP.readFile(NodePath.resolve(io.cwd, values.file), "utf8")
      : await readStdinText(io);
  const trimmed = normalizeUtf8Text(rawPayload);
  if (trimmed.length === 0) {
    throw new Error("Batch JSON input is empty; pass --file <path> or pipe JSON via --stdin");
  }

  const normalized = normalizeBatchPayload(JSON.parse(trimmed));
  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const existingGroups = await handle.run(handle.store.listGroups());
    const usedPrefixes = new Set(existingGroups.map((g) => g.prefix.toUpperCase()));
    const groupByKey = new Map<string, BatesGroup>();
    for (const g of existingGroups) {
      groupByKey.set(g.id, g);
      groupByKey.set(`prefix:${g.prefix.toUpperCase()}`, g);
      groupByKey.set(`name:${g.name.toLowerCase()}`, g);
    }

    const groupsToCreate: Array<{
      readonly id: string;
      readonly name: string;
      readonly prefix: string;
      readonly color?: string | null | undefined;
      readonly position?: number | undefined;
    }> = [];

    for (const g of normalized.groups) {
      if (
        groupByKey.has(`name:${g.name.toLowerCase()}`) ||
        (g.prefix && groupByKey.has(`prefix:${g.prefix.toUpperCase()}`))
      ) {
        continue;
      }
      const prefix = g.prefix
        ? decodeGroupPrefix(g.prefix)
        : suggestGroupPrefix(g.name, usedPrefixes);
      usedPrefixes.add(prefix.toUpperCase());
      const id = createPrefixedId("grp");
      const synthetic = {
        id,
        name: g.name,
        prefix,
        color: g.color ?? null,
        position: g.position ?? 0,
        next_seq: 1,
        created_at: "",
        updated_at: "",
      };
      groupByKey.set(id, synthetic);
      groupByKey.set(`prefix:${prefix.toUpperCase()}`, synthetic);
      groupByKey.set(`name:${g.name.toLowerCase()}`, synthetic);
      groupsToCreate.push({
        id,
        name: g.name,
        prefix,
        ...(g.color !== undefined ? { color: g.color } : {}),
        ...(g.position !== undefined ? { position: g.position } : {}),
      });
    }

    const existingCards = await handle.run(handle.store.bates.listCards());
    const existingCardByRef = new Map<string, string>();
    for (const c of existingCards) {
      existingCardByRef.set(c.id, c.id);
      if (c.display_id) existingCardByRef.set(c.display_id.toUpperCase(), c.id);
    }

    const titleToId = new Map<string, string>();
    const tasks = normalized.tasks.map((task) => {
      const cardId = createPrefixedId("card");
      const rawGroup = task.group_id ?? task.group;
      let resolvedGroupId: string | undefined;
      if (rawGroup && rawGroup.trim() !== "-") {
        const key = rawGroup.trim();
        const found =
          groupByKey.get(key) ??
          groupByKey.get(`prefix:${key.toUpperCase()}`) ??
          groupByKey.get(`name:${key.toLowerCase()}`);
        if (!found) throw new Error(`Unknown group "${key}" on batch task "${task.title}"`);
        resolvedGroupId = found.id;
      }

      const rawDeps = task.depends_on ?? task.deps ?? [];
      const dependsOn: string[] = [];
      for (const depRef of rawDeps) {
        const trimmedDep = depRef.trim();
        if (!trimmedDep) continue;
        const resolved =
          titleToId.get(trimmedDep) ??
          existingCardByRef.get(trimmedDep) ??
          existingCardByRef.get(trimmedDep.toUpperCase());
        if (!resolved) {
          throw new Error(`Unknown dependency "${trimmedDep}" on batch task "${task.title}"`);
        }
        dependsOn.push(resolved);
      }

      titleToId.set(task.title, cardId);
      const priority =
        task.priority !== undefined
          ? decodePriority(task.priority.trim().toUpperCase())
          : undefined;

      return {
        id: cardId,
        title: task.title,
        description: task.description ?? task.desc ?? "",
        ...(resolvedGroupId !== undefined ? { group_id: resolvedGroupId } : { auto_group: false }),
        ...(dependsOn.length > 0 ? { depends_on: Array.from(new Set(dependsOn)) } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(task.department !== undefined ? { department: task.department } : {}),
        ...(task.repo !== undefined ? { repo: task.repo } : {}),
        ...(task.tags !== undefined ? { tags: task.tags } : {}),
      };
    });

    const result = await handle.run(
      handle.store.batchPropose(
        {
          ...(groupsToCreate.length > 0 ? { groups: groupsToCreate } : {}),
          tasks,
        },
        actor,
      ),
    );

    if (values.json) {
      io.stdout(JSON.stringify(result, null, 2));
    } else {
      io.stdout(
        `Proposed ${String(result.cards.length)} task(s) in ${String(result.groups.length)} new group(s)`,
      );
      for (const card of result.cards) {
        io.stdout(`  ${formatCardLabel(card)}: ${card.title}`);
      }
    }
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runEdit(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      title: { type: "string" },
      desc: { type: "string" },
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      group: { type: "string" },
      note: { type: "string", short: "m" },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    throw new Error(
      "Usage: b8s edit <id> [--title <title>] [--desc <text> | --stdin | --file <path>] [--group <prefix>] [-m/--note <text>] [--as <name>] [--db <path>] [--json]",
    );
  }

  const description = await resolveOptionalText(values.desc, values.stdin, values.file, io);
  const hasFieldChange =
    values.title !== undefined || description !== undefined || values.group !== undefined;
  if (!hasFieldChange && values.note === undefined) {
    throw new Error(
      "Nothing to edit; provide at least one of --title, --desc/--stdin/--file, --group, or -m",
    );
  }

  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const card = await handle.run(handle.store.resolveCardRef(positionals[0]));
    let nextGroupId: string | null | undefined;
    if (values.group !== undefined) {
      const trimmedGroup = values.group.trim();
      if (trimmedGroup.length === 0 || trimmedGroup === "-") {
        nextGroupId = null;
      } else {
        const group = await handle.run(handle.store.resolveGroupRef(trimmedGroup));
        if (!group) throw new Error(`Group not found: ${trimmedGroup}`);
        nextGroupId = group.id;
      }
    }

    let updatedCard = card;
    if (hasFieldChange) {
      const updated = await handle.run(
        handle.store.bates.updateCard(
          {
            id: card.id,
            expected_version: card.version,
            ...(values.title !== undefined ? { title: values.title.trim() } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(nextGroupId !== undefined ? { group_id: nextGroupId } : {}),
          },
          actor,
        ),
      );
      updatedCard = updated.card;
    }

    if (values.note !== undefined && values.note.trim().length > 0) {
      const noteResult = await handle.run(
        handle.store.addNote(
          { card_id: updatedCard.id, kind: "note", body: values.note.trim() },
          actor,
        ),
      );
      updatedCard = noteResult.card;
    }

    io.stdout(
      values.json
        ? JSON.stringify({ card: updatedCard }, null, 2)
        : `Updated ${formatCardLabel(updatedCard)} (v${String(updatedCard.version)})`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runWithdraw(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length === 0) {
    throw new Error("Usage: b8s withdraw <id...> [--as <name>] [--db <path>] [--json]");
  }

  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const cardsToWithdraw: BatesCard[] = [];
    for (const ref of positionals) {
      cardsToWithdraw.push(await handle.run(handle.store.resolveCardRef(ref)));
    }
    const results: Array<{ readonly card_id: string; readonly display_id: string | null }> = [];
    for (const card of cardsToWithdraw) {
      await handle.run(
        handle.store.withdrawProposal({ card_id: card.id, expected_version: card.version }, actor),
      );
      results.push({ card_id: card.id, display_id: card.display_id ?? null });
    }

    if (values.json) {
      io.stdout(JSON.stringify({ withdrawn: results }, null, 2));
    } else {
      for (const item of results) {
        const label = item.display_id ? `${item.display_id} (${item.card_id})` : item.card_id;
        io.stdout(`Withdrew ${label}`);
      }
    }
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runDepend(
  mode: "depend" | "undepend",
  args: string[],
  io: AgentVerbIo,
): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length < 2) {
    throw new Error(
      `Usage: b8s ${mode} <card_id> <dep_id...> [--as <name>] [--db <path>] [--json]`,
    );
  }

  const [cardRef, ...depRefs] = positionals;
  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const card = await handle.run(handle.store.resolveCardRef(cardRef!));
    const deps: BatesCard[] = [];
    for (const ref of depRefs) {
      deps.push(await handle.run(handle.store.resolveCardRef(ref)));
    }

    const updated: Array<{
      readonly card_id: string;
      readonly depends_on_id: string;
      readonly changed: boolean;
    }> = [];
    for (const dep of deps) {
      if (mode === "depend") {
        await handle.run(
          handle.store.addDependency({ card_id: card.id, depends_on_id: dep.id }, actor),
        );
        updated.push({ card_id: card.id, depends_on_id: dep.id, changed: true });
      } else {
        const res = await handle.run(handle.store.removeDependency(card.id, dep.id, actor));
        updated.push({ card_id: card.id, depends_on_id: dep.id, changed: res.removed });
      }
    }

    if (values.json) {
      io.stdout(JSON.stringify({ mode, dependencies: updated }, null, 2));
    } else {
      for (const dep of deps) {
        io.stdout(
          mode === "depend"
            ? `${formatCardLabel(card)} now depends on ${formatCardLabel(dep)}`
            : `Removed dependency ${formatCardLabel(dep)} from ${formatCardLabel(card)}`,
        );
      }
    }
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runStart(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      takeover: { type: "boolean", default: false },
      note: { type: "string", short: "m" },
      message: { type: "string" },
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      ttl: { type: "string" },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    throw new Error(
      "Usage: b8s start <id> [--takeover] [-m <plan> | --stdin | --file <path>] [--ttl <seconds>] [--as <name>] [--db <path>] [--json]",
    );
  }
  if (values.note !== undefined && values.message !== undefined) {
    throw new Error("Specify either -m/--note or --message, not both");
  }

  const planNote = await resolveOptionalText(
    values.note ?? values.message,
    values.stdin,
    values.file,
    io,
  );
  const leaseTtlSeconds =
    values.ttl !== undefined ? parseIntegerArg(values.ttl, "--ttl", 30) : undefined;
  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const card = await handle.run(handle.store.resolveCardRef(positionals[0]));
    const sessionId = createPrefixedId("cli");
    const claim = await handle.run(
      handle.store.claimTask(
        {
          card_id: card.id,
          agent_id: actor.actor_id,
          session_id: sessionId,
          ...(values.takeover ? { takeover: true } : {}),
          ...(leaseTtlSeconds !== undefined ? { lease_ttl_seconds: leaseTtlSeconds } : {}),
        },
        actor,
      ),
    );

    if (planNote !== undefined && planNote.length > 0) {
      await handle.run(
        handle.store.addNote({ card_id: card.id, kind: "plan", body: planNote }, actor),
      );
    }

    io.stdout(
      values.json
        ? JSON.stringify(claim, null, 2)
        : `Started ${formatCardLabel(card)} as ${actor.actor_id} (lease_token=${String(claim.lease_token)}, column=${claim.column})`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runPause(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      note: { type: "string", short: "m" },
      message: { type: "string" },
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    throw new Error(
      "Usage: b8s pause <id> [-m <note> | --stdin | --file <path>] [--as <name>] [--db <path>] [--json]",
    );
  }
  if (values.note !== undefined && values.message !== undefined) {
    throw new Error("Specify either -m/--note or --message, not both");
  }

  const noteText = await resolveOptionalText(
    values.note ?? values.message,
    values.stdin,
    values.file,
    io,
  );
  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const card = await handle.run(handle.store.resolveCardRef(positionals[0]));
    const activeLease = await handle.run(handle.store.bates.getActiveLease(card.id));
    if (!activeLease) {
      throw new Error(`Card '${formatCardLabel(card)}' has no active lease`);
    }
    if (activeLease.agent_id !== actor.actor_id) {
      throw new Error(
        `Card '${formatCardLabel(card)}' is claimed by '${activeLease.agent_id}', not '${actor.actor_id}'`,
      );
    }

    const released = await handle.run(
      handle.store.releaseTask(
        {
          card_id: card.id,
          agent_id: actor.actor_id,
          session_id: activeLease.session_id,
          lease_token: activeLease.lease_token,
          target_column: "ready",
          ...(noteText && noteText.length > 0 ? { reason: noteText } : {}),
        },
        actor,
      ),
    );

    if (noteText !== undefined && noteText.length > 0) {
      await handle.run(
        handle.store.addNote({ card_id: card.id, kind: "note", body: noteText }, actor),
      );
    }

    io.stdout(
      values.json
        ? JSON.stringify(released, null, 2)
        : `Paused ${formatCardLabel(card)} -> ${released.column}`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runFinish(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      summary: { type: "string", short: "m" },
      message: { type: "string" },
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      commit: { type: "string" },
      branch: { type: "string" },
      repo: { type: "string" },
      "test-command": { type: "string" },
      "test-exit-code": { type: "string" },
      ack: { type: "boolean", default: false },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    throw new Error(
      "Usage: b8s finish <id> -m <summary> | --stdin | --file <path> [--commit <sha>] [--branch <branch>] [--repo <dir>] [--ack] [--as <name>] [--db <path>] [--json]",
    );
  }
  if (values.summary !== undefined && values.message !== undefined) {
    throw new Error("Specify either -m/--summary or --message, not both");
  }

  const summary = await resolveOptionalText(
    values.summary ?? values.message,
    values.stdin,
    values.file,
    io,
  );
  if (!summary || summary.length === 0) {
    throw new Error("finish requires a non-empty summary (-m/--summary, --stdin, or --file)");
  }

  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const card = await handle.run(handle.store.resolveCardRef(positionals[0]));
    const activeLease = await handle.run(handle.store.bates.getActiveLease(card.id));
    if (!activeLease) {
      throw new Error(
        `Card '${formatCardLabel(card)}' has no active lease; run 'b8s start ${card.display_id ?? card.id}' first`,
      );
    }
    if (activeLease.agent_id !== actor.actor_id) {
      throw new Error(
        `Card '${formatCardLabel(card)}' is claimed by '${activeLease.agent_id}', not '${actor.actor_id}'`,
      );
    }

    let receipt: BatesReceiptSubmission | undefined;
    if (values.commit !== undefined || values.branch !== undefined) {
      const candidateDirs = [
        ...(values.repo ? [NodePath.resolve(io.cwd, values.repo)] : []),
        ...(card.worktree_path ? [card.worktree_path] : []),
        ...(card.repo && NodePath.isAbsolute(card.repo) ? [card.repo] : []),
        io.cwd,
      ];
      let resolvedRepoDir: string | undefined;
      for (const dir of candidateDirs) {
        if (await isDirectoryOnDisk(dir)) {
          resolvedRepoDir = dir;
          break;
        }
      }

      const rawCommits = parseDepsArgs(values.commit !== undefined ? [values.commit] : []);
      const commitShas =
        rawCommits.length > 0
          ? rawCommits
          : resolvedRepoDir
            ? await (async () => {
                const head = await runGitCommand(resolvedRepoDir, ["rev-parse", "HEAD"]);
                return head ? [head] : [];
              })()
            : [];
      if (commitShas.length === 0) {
        throw new Error("Option --commit requires at least one commit SHA (or a git repo HEAD)");
      }

      const branch =
        values.branch?.trim() ||
        card.branch?.trim() ||
        (resolvedRepoDir
          ? await runGitCommand(resolvedRepoDir, ["rev-parse", "--abbrev-ref", "HEAD"])
          : undefined);
      if (!branch) {
        throw new Error("Option --branch is required when current git branch cannot be detected");
      }

      const testExitCode =
        values["test-exit-code"] !== undefined
          ? parseIntegerArg(values["test-exit-code"], "--test-exit-code", 0)
          : 0;

      receipt = {
        branch,
        commit_shas: commitShas,
        test_command: values["test-command"]?.trim() || "b8s finish",
        test_exit_code: testExitCode,
        ...(resolvedRepoDir ? { repo_path: resolvedRepoDir } : {}),
      };
    }

    const result = await handle.run(
      handle.store.finishTask(
        {
          card_id: card.id,
          agent_id: actor.actor_id,
          session_id: activeLease.session_id,
          lease_token: activeLease.lease_token,
          summary,
          ...(receipt ? { receipt } : {}),
          ...(values.ack ? { ack_card_version: card.version } : {}),
        },
        actor,
      ),
    );

    io.stdout(
      values.json
        ? JSON.stringify(result, null, 2)
        : `Finished ${formatCardLabel(card)} -> ${result.column} (yolo: ${result.yolo_outcome})`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runAsk(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length < 1 || !positionals[0]?.trim()) {
    throw new Error(
      "Usage: b8s ask <id> [<question> | --stdin | --file <path>] [--as <name>] [--db <path>] [--json]",
    );
  }

  const [cardRef, ...questionParts] = positionals;
  const inlineQuestion = questionParts.length > 0 ? questionParts.join(" ") : undefined;
  let question = await resolveOptionalText(inlineQuestion, values.stdin, values.file, io);
  if (question) question = question.replace(/^question:\s*/i, "").trim();
  if (!question || question.length === 0) {
    throw new Error("ask requires a non-empty question");
  }

  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const card = await handle.run(handle.store.resolveCardRef(cardRef!));
    const activeLease = await handle.run(handle.store.bates.getActiveLease(card.id));
    const result = await handle.run(
      handle.store.askHuman(
        {
          card_id: card.id,
          question,
          asked_by: actor.actor_id,
          ...(activeLease && activeLease.agent_id === actor.actor_id
            ? { lease_token: activeLease.lease_token }
            : {}),
        },
        actor,
      ),
    );

    io.stdout(
      values.json
        ? JSON.stringify(result, null, 2)
        : `Waiting for you on ${formatCardLabel(result.card)}: ${result.note.body} (note=${result.note.id})`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}

export async function runNote(args: string[], io: AgentVerbIo): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      kind: { type: "string", default: "note" },
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      as: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (positionals.length < 1 || !positionals[0]?.trim()) {
    throw new Error(
      "Usage: b8s note <id> [<text> | --stdin | --file <path>] [--kind note|question|change_request|plan|summary|system] [--as <name>] [--db <path>] [--json]",
    );
  }

  const kind: BatesTaskNoteKindType = decodeTaskNoteKind(values.kind.trim());
  const [cardRef, ...textParts] = positionals;
  const inlineText = textParts.length > 0 ? textParts.join(" ") : undefined;
  const body = await resolveOptionalText(inlineText, values.stdin, values.file, io);
  if (!body || body.length === 0) {
    throw new Error("note requires non-empty text");
  }

  const actor = resolveAgentActor(values.as);
  const handle = await openCliStore(io.cwd, values.db);

  try {
    const card = await handle.run(handle.store.resolveCardRef(cardRef!));
    const wasWaiting = card.waiting_for_human === true;
    const result = await handle.run(handle.store.addNote({ card_id: card.id, kind, body }, actor));
    const clearedWaiting = wasWaiting && result.card.waiting_for_human === false;

    io.stdout(
      values.json
        ? JSON.stringify({ ...result, cleared_waiting_for_human: clearedWaiting }, null, 2)
        : `Added ${result.note.kind} note ${result.note.id} to ${formatCardLabel(result.card)}${clearedWaiting ? " (cleared waiting_for_human)" : ""}`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}
