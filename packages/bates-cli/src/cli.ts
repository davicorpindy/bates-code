// oxlint-disable effecttsgo/node-builtin-import -- CLI handles filesystem export paths and process argv/cwd
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  exportBoard,
  exportBoardJsonFile,
  exportHtmlSnapshotFile,
  type ExportStore,
} from "@t3tools/bates-export";
import type { ManagedMcpStoreHandle } from "@t3tools/bates-mcp/storeAdapter";
import { compileHarnessContractMarkdown, compilePolicyFiles } from "@t3tools/bates-policy/compiler";
import {
  INSTRUCTION_COMPRESSION_STYLES,
  resolveInstructionCompressionStyle,
  type InstructionCompressionStyle,
} from "@t3tools/bates-policy/compressor";
import { reconcilePolicyFiles, type ReconcileStore } from "@t3tools/bates-policy/reconciler";
import { makePolicyError } from "@t3tools/bates-policy/errors";
import type {
  BatesActorContext,
  BatesArtifact,
  BatesDepartment,
  BatesEvent,
  BatesExportHashRecord,
  BatesGroup,
  BatesRelease,
} from "@t3tools/contracts/bates";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  openCliStore,
  resolveWorkspaceDbPath,
  runAddGroup,
  runAsk,
  runBatch,
  runDepend,
  runEdit,
  runFinish,
  runNote,
  runPause,
  runPropose,
  runStart,
  runWithdraw,
  type AgentVerbIo,
} from "./agentVerbs.ts";

export const BATES_CLI_VERSION = "0.1.0-dev" as const;

export interface CliIo {
  readonly cwd?: string | undefined;
  readonly stdout?: ((line: string) => void) | undefined;
  readonly stderr?: ((line: string) => void) | undefined;
  readonly stdin?: string | undefined;
}

const LOCAL_OPERATOR_ACTOR: BatesActorContext = {
  actor_type: "user",
  actor_id: "local-operator",
};

const HELP_TEXT = [
  "Usage: bates (or b8s) <command> [options]",
  "",
  "Commands:",
  "  status    Print terse board column counts and active leases",
  "  export    Export board state (--out <dir>, --board [path], --kanvas [path], --html [path])",
  "  policy    Check, write, or preview compiled AGENTS.md / CLAUDE.md / GEMINI.md policy files",
  "  workers   list | set <department|all> <limit|unlimited>  Inspect or set department WIP limits",
  "  add-group <name> [--prefix XX]           Create a task group",
  "  propose   <title> [--group XX] [--deps]  Propose a task in backlog/proposed",
  "  batch     [--file path | --stdin]        Atomically propose groups & tasks from JSON",
  "  edit      <id> [--title] [--desc]        Edit a proposed task",
  "  withdraw  <id...>                        Withdraw proposed task(s)",
  "  depend    <id> <dep_id...>               Add dependency edge(s)",
  "  undepend  <id> <dep_id...>               Remove dependency edge(s)",
  "  start     <id> [--takeover] [-m plan]    Claim and start a ready task",
  "  pause     <id> [-m note]                 Release claim back to ready",
  "  finish    <id> -m <summary> [--commit]   Finish task to review or YOLO done",
  "  ask       <id> <question>                Mark waiting_for_human until reply note",
  "  note      <id> <text> [--kind kind]      Append note (clears waiting_for_human)",
].join("\n");

function buildExportStoreAdapter(handle: ManagedMcpStoreHandle): ExportStore {
  return {
    getBoardMeta: () => handle.run(handle.store.bates.getBoardMeta()),
    upsertBoardMeta: async (input, actor) => ({
      board_meta: await handle.run(
        handle.store.bates.upsertBoardMeta(
          {
            name: input.name,
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.config_json !== undefined ? { config_json: input.config_json } : {}),
          },
          actor,
        ),
      ),
    }),
    listDepartments: () => handle.run(handle.store.bates.listDepartmentCapacities()),
    getDepartment: (id) => handle.run(handle.store.bates.getDepartment(id)),
    upsertDepartment: async (input, actor) => ({
      department: await handle.run(handle.store.bates.upsertDepartment(input, actor)),
    }),
    listCards: () => handle.run(handle.store.bates.listCards()),
    getCard: (id) => handle.run(handle.store.bates.getCard(id)),
    getCardOrThrow: async (id) => {
      const c = await handle.run(handle.store.bates.getCard(id));
      if (!c) throw new Error(`Card not found: ${id}`);
      return c;
    },
    createCard: async (input, actor) => ({
      card: (
        await handle.run(
          handle.store.bates.createCard(
            {
              ...input,
              display_seq: input.display_seq ?? undefined,
              display_id: input.display_id ?? undefined,
            },
            actor,
          ),
        )
      ).card,
    }),
    updateCard: async (input, actor) => ({
      card: (await handle.run(handle.store.bates.updateCard(input, actor))).card,
    }),
    listDependencies: () => handle.run(handle.store.bates.listDependencies()),
    addDependency: (edge, actor) => handle.run(handle.store.addDependency(edge, actor)),
    removeDependency: (cardId, depId, actor) =>
      handle.run(handle.store.removeDependency(cardId, depId, actor)),
    listDecisions: () => handle.run(handle.store.listDecisions()),
    getDecision: async (id) => {
      const all = await handle.run(handle.store.listDecisions());
      return all.find((d) => d.id === id) ?? null;
    },
    proposeDecision: async (input, actor) => ({
      decision: (await handle.run(handle.store.proposeDecision(input, actor))).decision,
    }),
    updateDecision: async () => {
      throw new Error("updateDecision is not supported in read-only CLI export adapter");
    },
    listReleases: () =>
      handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<BatesRelease>`SELECT * FROM releases ORDER BY created_at ASC, id ASC`;
        }),
      ),
    getRelease: async (id) => {
      const all = await handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<BatesRelease>`SELECT * FROM releases WHERE id = ${id}`;
        }),
      );
      return all[0] ?? null;
    },
    createRelease: async () => {
      throw new Error("createRelease is not supported in CLI export adapter");
    },
    updateRelease: async () => {
      throw new Error("updateRelease is not supported in CLI export adapter");
    },
    listArtifacts: () =>
      handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<BatesArtifact>`SELECT * FROM artifacts ORDER BY created_at ASC, id ASC`;
        }),
      ),
    getArtifact: async (id) => {
      const rows = await handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<BatesArtifact>`SELECT * FROM artifacts WHERE id = ${id}`;
        }),
      );
      return rows[0] ?? null;
    },
    getActiveLease: (cardId) => handle.run(handle.store.bates.getActiveLease(cardId)),
    listReceipts: async (cardId) => {
      const snap = await handle.run(handle.store.getBoardSnapshot({ include_done: true }));
      const receipts = snap.cards
        .map((c) => c.latest_receipt)
        .filter((r): r is NonNullable<typeof r> => r !== null && r !== undefined);
      return cardId ? receipts.filter((r) => r.card_id === cardId) : receipts;
    },
    listEvents: () =>
      handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<BatesEvent>`SELECT * FROM events ORDER BY seq ASC`;
        }),
      ),
    getExportHash: async (relPath) => {
      const rows = await handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<BatesExportHashRecord>`
            SELECT * FROM export_hashes WHERE rel_path = ${relPath}
          `;
        }),
      );
      return rows[0] ?? null;
    },
    setExportHash: (record) =>
      handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO export_hashes (rel_path, sha256, entity_type, entity_id, updated_at)
            VALUES (${record.rel_path}, ${record.sha256}, ${record.entity_type}, ${record.entity_id}, ${record.updated_at})
            ON CONFLICT(rel_path) DO UPDATE SET
              sha256 = excluded.sha256,
              entity_type = excluded.entity_type,
              entity_id = excluded.entity_id,
              updated_at = excluded.updated_at
          `;
        }),
      ),
    deleteExportHash: (relPath) =>
      handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM export_hashes WHERE rel_path = ${relPath}`;
        }),
      ),
    listGroups: () => handle.run(handle.store.listGroups()),
    getGroup: (id) => handle.run(handle.store.bates.getGroup(id)),
    createGroup: async (input, actor) => ({
      group: (await handle.run(handle.store.createGroup(input, actor))).group,
    }),
    updateGroup: async (input) => {
      const updated = await handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<BatesGroup>`
            UPDATE groups
            SET name = COALESCE(${input.name ?? null}, name),
                color = ${input.color !== undefined ? input.color : null},
                position = COALESCE(${input.position ?? null}, position)
            WHERE id = ${input.id}
            RETURNING *
          `;
          return rows[0];
        }),
      );
      if (!updated) throw new Error(`Group not found: ${input.id}`);
      return { group: updated };
    },
    reorderGroupCards: async (input) => {
      await handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (let i = 0; i < input.card_ids.length; i += 1) {
            yield* sql`
              UPDATE cards SET manual_order = ${i}, group_id = ${input.group_id}
              WHERE id = ${input.card_ids[i]!}
            `;
          }
        }),
      );
    },
    proposeTask: async (input, actor) => ({
      card: (
        await handle.run(
          handle.store.proposeTask(
            {
              ...input,
              department: input.department ?? undefined,
              repo: input.repo ?? undefined,
              branch: input.branch ?? undefined,
              worktree_path: input.worktree_path ?? undefined,
              target_release: input.target_release ?? undefined,
              group_id: input.group_id ?? undefined,
            },
            actor,
          ),
        )
      ).card,
    }),
    listTaskNotes: async (cardId) =>
      (await handle.run(handle.store.getCardDetails(cardId))).task_notes,
    createTaskNote: async (input, actor) => ({
      note: (await handle.run(handle.store.addNote(input, actor))).note,
    }),
    askHuman: async (input, actor) => {
      const res = await handle.run(handle.store.askHuman(input, actor));
      return { note: res.note, card: res.card };
    },
    setYoloMode: async (input) => {
      await handle.run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE cards SET yolo_mode = ${input.yolo_mode} WHERE id = ${input.card_id}`;
        }),
      );
    },
  };
}

function buildReconcileStoreAdapter(handle: ManagedMcpStoreHandle): ReconcileStore {
  return {
    listDecisions: (filter) =>
      Effect.tryPromise({
        try: () => handle.run(handle.store.listDecisions(filter)),
        catch: (cause) =>
          makePolicyError("VALIDATION_ERROR", "Failed to list decisions", undefined, cause),
      }),
    getExportHash: (relPath) =>
      Effect.tryPromise({
        try: async () => {
          const rows = await handle.run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql<BatesExportHashRecord>`
                SELECT * FROM export_hashes WHERE rel_path = ${relPath}
              `;
            }),
          );
          return rows[0];
        },
        catch: (cause) =>
          makePolicyError("VALIDATION_ERROR", "Failed to read export hash", undefined, cause),
      }),
    setExportHash: (record) =>
      Effect.tryPromise({
        try: () =>
          handle.run(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`
                INSERT INTO export_hashes (rel_path, sha256, entity_type, entity_id, updated_at)
                VALUES (${record.rel_path}, ${record.sha256}, ${record.entity_type}, ${record.entity_id}, ${record.updated_at})
                ON CONFLICT(rel_path) DO UPDATE SET
                  sha256 = excluded.sha256,
                  entity_type = excluded.entity_type,
                  entity_id = excluded.entity_id,
                  updated_at = excluded.updated_at
              `;
            }),
          ),
        catch: (cause) =>
          makePolicyError("VALIDATION_ERROR", "Failed to write export hash", undefined, cause),
      }),
    proposeDecision: (input, actor) =>
      Effect.tryPromise({
        try: () => handle.run(handle.store.proposeDecision(input, actor)),
        catch: (cause) =>
          makePolicyError("VALIDATION_ERROR", "Failed to propose drift decision", undefined, cause),
      }),
  };
}

async function runStatus(
  args: string[],
  cwd: string,
  stdout: (line: string) => void,
): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments for status: ${positionals.join(" ")}`);
  }
  const handle = await openCliStore(cwd, values.db);
  try {
    const [meta, snapshot, activeLeases] = await Promise.all([
      handle.run(handle.store.bates.getBoardMeta()),
      handle.run(handle.store.getBoardSnapshot({ include_done: true })),
      handle.run(handle.store.listLeases({ status: "active" })),
    ]);
    if (values.json) {
      stdout(JSON.stringify({ board_meta: meta, snapshot, active_leases: activeLeases }, null, 2));
      return 0;
    }
    const c = snapshot.counts;
    stdout(
      `Board: ${meta?.name ?? "Bates"} (seq: ${String(snapshot.latest_event_seq)}, ready: ${String(snapshot.ready_count)})`,
    );
    stdout(
      `Columns: backlog=${String(c.backlog)} ready=${String(c.ready)} in_progress=${String(c.in_progress)} review=${String(c.review)} blocked=${String(c.blocked)} done=${String(c.done)} archived=${String(c.archived)}`,
    );
    stdout(`Active leases: ${String(activeLeases.length)}`);
    for (const lease of activeLeases) {
      stdout(
        `  - ${lease.card_id} -> ${lease.agent_id} (token=${String(lease.lease_token)}, expires=${lease.lease_expires_at})`,
      );
    }
    return 0;
  } finally {
    await handle.close();
  }
}

async function runExport(
  args: string[],
  cwd: string,
  stdout: (line: string) => void,
): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: "string" },
      db: { type: "string" },
      board: { type: "boolean", default: false },
      kanvas: { type: "boolean", default: false },
      html: { type: "boolean", default: false },
      "artifacts-dir": { type: "string" },
      artifacts: { type: "string" },
      title: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  const handle = await openCliStore(cwd, values.db);
  const exportStore = buildExportStoreAdapter(handle);
  try {
    if (values.html) {
      const dbPath = await resolveWorkspaceDbPath(cwd, values.db);
      const rawArtifacts = values["artifacts-dir"] ?? values.artifacts;
      const artifactsDir = rawArtifacts
        ? NodePath.resolve(cwd, rawArtifacts)
        : NodePath.join(NodePath.dirname(dbPath), "artifacts");
      const outPath = NodePath.resolve(cwd, positionals[0] ?? values.out ?? "bates-snapshot.html");
      const res = await exportHtmlSnapshotFile(exportStore, outPath, {
        artifactsDir,
        ...(values.title ? { title: values.title.trim() } : {}),
      });
      stdout(
        values.json
          ? JSON.stringify(res, null, 2)
          : `Exported HTML snapshot (${String(res.task_count)} tasks) to ${res.file_path}`,
      );
      return 0;
    }

    if (values.board || values.kanvas) {
      const format = values.kanvas ? "kanvas" : "bates";
      const defaultName = format === "kanvas" ? "kanvas.json" : "bates-board.json";
      const outPath = NodePath.resolve(cwd, positionals[0] ?? values.out ?? defaultName);
      const res = await exportBoardJsonFile(exportStore, outPath, { format });
      stdout(
        values.json
          ? JSON.stringify(res, null, 2)
          : `Exported ${String(res.task_count)} tasks (${String(res.group_count)} groups) to ${res.file_path}`,
      );
      return 0;
    }

    if (!values.out || values.out.trim().length === 0) {
      throw new Error("Missing required option: --out <dir> (or --board / --kanvas / --html)");
    }
    const res = await exportBoard(exportStore, NodePath.resolve(cwd, values.out));
    stdout(
      values.json
        ? JSON.stringify(res, null, 2)
        : `Exported ${String(res.files_written.length)} files to ${res.output_dir}`,
    );
    return 0;
  } finally {
    await handle.close();
  }
}

async function runPolicy(
  args: string[],
  cwd: string,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === "preview") {
    const { values } = NodeUtil.parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: {
        style: { type: "string" },
        db: { type: "string" },
        repo: { type: "string", default: "." },
        json: { type: "boolean", default: false },
      },
    });
    let explicitStyle: InstructionCompressionStyle | undefined;
    if (values.style !== undefined) {
      const norm = values.style.trim().toLowerCase();
      if (!(INSTRUCTION_COMPRESSION_STYLES as readonly string[]).includes(norm)) {
        throw new Error(`Invalid compression style "${values.style}"`);
      }
      explicitStyle = norm as InstructionCompressionStyle;
    }
    const handle = await openCliStore(cwd, values.db);
    try {
      const [meta, activeDecisions] = await Promise.all([
        handle.run(handle.store.bates.getBoardMeta()),
        handle.run(handle.store.listDecisions({ status: "active" })),
      ]);
      const selectedStyle = resolveInstructionCompressionStyle(activeDecisions, explicitStyle);
      const compiled = compilePolicyFiles(activeDecisions, {
        boardName: meta?.name,
        compressionStyle: selectedStyle,
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
      const harnessMd = compileHarnessContractMarkdown(activeDecisions, {
        compressionStyle: selectedStyle,
      });
      if (values.json) {
        stdout(
          JSON.stringify(
            {
              style: selectedStyle,
              bytes_used: compiled.bytesUsed,
              budget_bytes: compiled.budgetBytes,
              agents_md: compiled.files["AGENTS.md"],
              harness_contract_md: harnessMd,
            },
            null,
            2,
          ),
        );
      } else {
        stdout(`Policy preview (style: ${selectedStyle}, ${String(compiled.bytesUsed)} bytes)`);
        stdout(compiled.files["AGENTS.md"].trimEnd());
      }
      return 0;
    } finally {
      await handle.close();
    }
  }

  if (subcommand !== "check" && subcommand !== "write") {
    throw new Error(
      "Usage: b8s policy <check|write|preview> [--repo <dir>] [--db <path>] [--style <off|caveman|ponytail|both>] [--json]",
    );
  }

  const { values } = NodeUtil.parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
      repo: { type: "string", default: "." },
      db: { type: "string" },
    },
  });
  const repoDir = NodePath.resolve(cwd, values.repo);
  const handle = await openCliStore(cwd, values.db);
  try {
    const reconcileStore = buildReconcileStoreAdapter(handle);
    const result = await Effect.runPromise(
      reconcilePolicyFiles(reconcileStore, repoDir, LOCAL_OPERATOR_ACTOR, {
        mode: subcommand,
      }).pipe(Effect.provide(NodeServices.layer)),
    );
    if (result.clean) {
      stdout(
        subcommand === "check"
          ? `Policy check passed (${String(result.bytesUsed)}/${String(result.budgetBytes)} bytes)`
          : `Reconciled policy files (${String(result.writtenFiles.length)} written)`,
      );
      return 0;
    }
    stderr(`Policy ${subcommand} failed with ${String(result.drifts.length)} drift(s)`);
    for (const drift of result.drifts) {
      stderr(`  drift: ${drift.relPath} [${drift.reason}]`);
    }
    return 1;
  } finally {
    await handle.close();
  }
}

async function runWorkers(
  args: string[],
  cwd: string,
  stdout: (line: string) => void,
): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  const subcommand = positionals[0] ?? "list";
  const handle = await openCliStore(cwd, values.db);

  try {
    if (subcommand === "list") {
      const capacities = await handle.run(handle.store.bates.listDepartmentCapacities());
      if (values.json) {
        stdout(JSON.stringify({ departments: capacities }, null, 2));
      } else if (capacities.length === 0) {
        stdout("No departments configured.");
      } else {
        for (const dept of capacities) {
          const limitLabel = dept.wip_limit === 0 ? "unlimited" : String(dept.wip_limit);
          stdout(
            `${dept.id} (${dept.name}): active=${String(dept.active_count)} limit=${limitLabel}`,
          );
        }
      }
      return 0;
    }

    if (subcommand === "set") {
      const target = positionals[1]?.trim();
      const rawLimit = positionals[2]?.trim();
      if (!target || !rawLimit) {
        throw new Error("Usage: b8s workers set <department|all> <limit|unlimited> [--db <path>]");
      }
      const nextLimit = rawLimit.toLowerCase() === "unlimited" ? 0 : Number(rawLimit);
      if (!Number.isInteger(nextLimit) || nextLimit < 0) {
        throw new Error(`Invalid WIP limit "${rawLimit}": expected integer >= 0 or "unlimited"`);
      }

      const existing = await handle.run(handle.store.bates.listDepartmentCapacities());
      const targets: BatesDepartment[] =
        target === "all"
          ? [...existing]
          : (() => {
              const found = existing.find((d) => d.id === target);
              if (found) return [found];
              return [
                {
                  id: target,
                  name: target,
                  hue: "#64748b",
                  wip_limit: nextLimit,
                  model_policy_json: "{}",
                  budget_cap_usd: null,
                  room_zone_json: "{}",
                  created_at: "",
                },
              ];
            })();

      const updated: BatesDepartment[] = [];
      for (const dept of targets) {
        const res = await handle.run(
          handle.store.bates.upsertDepartment(
            {
              id: dept.id,
              name: dept.name,
              hue: dept.hue,
              wip_limit: nextLimit,
              model_policy_json: dept.model_policy_json,
              budget_cap_usd: dept.budget_cap_usd,
              room_zone_json: dept.room_zone_json,
            },
            LOCAL_OPERATOR_ACTOR,
          ),
        );
        updated.push(res);
      }

      stdout(
        values.json
          ? JSON.stringify({ updated }, null, 2)
          : `Updated ${String(updated.length)} department(s) to wip_limit=${nextLimit === 0 ? "unlimited" : String(nextLimit)}`,
      );
      return 0;
    }

    throw new Error(
      "Usage: b8s workers <list|set <department|all> <limit|unlimited>> [--db <path>] [--json]",
    );
  } finally {
    await handle.close();
  }
}

/** Execute a `b8s` CLI command against `.bates/bates.db`. */
export async function runCli(args: string[], io: CliIo = {}): Promise<number> {
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const verbIo: AgentVerbIo = { cwd, stdout, stdin: io.stdin };

  const [command, ...rest] = args;
  if (!command || command === "-h" || command === "--help" || command === "help") {
    stdout(HELP_TEXT);
    return 0;
  }
  if (command === "-v" || command === "--version") {
    stdout(BATES_CLI_VERSION);
    return 0;
  }

  try {
    switch (command) {
      case "status":
        return await runStatus(rest, cwd, stdout);
      case "export":
        return await runExport(rest, cwd, stdout);
      case "policy":
        return await runPolicy(rest, cwd, stdout, stderr);
      case "workers":
        return await runWorkers(rest, cwd, stdout);
      case "add-group":
        return await runAddGroup(rest, verbIo);
      case "propose":
        return await runPropose(rest, verbIo);
      case "batch":
        return await runBatch(rest, verbIo);
      case "edit":
        return await runEdit(rest, verbIo);
      case "withdraw":
        return await runWithdraw(rest, verbIo);
      case "depend":
        return await runDepend("depend", rest, verbIo);
      case "undepend":
        return await runDepend("undepend", rest, verbIo);
      case "start":
        return await runStart(rest, verbIo);
      case "pause":
        return await runPause(rest, verbIo);
      case "finish":
        return await runFinish(rest, verbIo);
      case "ask":
        return await runAsk(rest, verbIo);
      case "note":
        return await runNote(rest, verbIo);
      default:
        stderr(`Unknown command: ${command}`);
        stderr(HELP_TEXT);
        return 1;
    }
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** Effect wrapper around {@link runCli} for Effect-based test suites and orchestrators. */
export const runCliEffect = Effect.fn("BatesCli.run")(function* (args: string[], io: CliIo = {}) {
  return yield* Effect.promise(() => runCli(args, io));
});
