// oxlint-disable effecttsgo/node-builtin-import -- project registry JSON persistence and workspace root path resolution
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { BatesActorContext } from "@t3tools/contracts/bates";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { validationFailure } from "./errors.ts";
import {
  openManagedMcpStore,
  type BatesMcpStoreShape,
  type ManagedMcpStoreHandle,
} from "./storeAdapter.ts";

export interface McpProjectIdentity {
  readonly id: string;
  readonly name: string;
  readonly repo_path: string;
  readonly db_path: string;
}

export interface ProjectEntry {
  readonly id: string;
  readonly name: string;
  readonly repo_path: string;
  readonly db_path: string;
  readonly artifacts_dir: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ProjectsRegistry {
  readonly version: number;
  readonly active_project_id: string | null;
  readonly projects: ReadonlyArray<ProjectEntry>;
}

export interface ListProjectsToolOutput {
  readonly active_project_id: string | null;
  readonly session_project: McpProjectIdentity | null;
  readonly projects: ReadonlyArray<
    ProjectEntry & {
      readonly is_active: boolean;
      readonly is_session_bound: boolean;
    }
  >;
}

export interface RegisterProjectToolInput {
  readonly repo_path: string;
  readonly name?: string | undefined;
  readonly db_path?: string | undefined;
  readonly artifacts_dir?: string | undefined;
  readonly activate?: boolean | undefined;
  readonly auto_init?: boolean | undefined;
}

export interface RegisterProjectToolOutput {
  readonly project: ProjectEntry;
  readonly active_project_id: string | null;
  readonly session_project: McpProjectIdentity | null;
  readonly initialized_db: boolean;
}

export interface SelectProjectToolInput {
  readonly project_id?: string | undefined;
  readonly repo_path?: string | undefined;
}

export interface SelectProjectToolOutput {
  readonly active_project_id: string;
  readonly project: ProjectEntry;
  readonly session_project: McpProjectIdentity;
}

export interface ResolvedProjectStore {
  readonly store: BatesMcpStoreShape;
  readonly run: ManagedMcpStoreHandle["run"];
  readonly project?: McpProjectIdentity | undefined;
  readonly artifactsDir?: string | undefined;
}

export interface BatesMcpProjectRouter {
  resolveStore(projectSelector?: string): Promise<ResolvedProjectStore>;
  listProjects(): Promise<ListProjectsToolOutput>;
  registerProject(input: RegisterProjectToolInput): Promise<RegisterProjectToolOutput>;
  selectProject(input: SelectProjectToolInput): Promise<SelectProjectToolOutput>;
  bindWorkspaceRoots?(rootUrisOrPaths: ReadonlyArray<string>): Promise<McpProjectIdentity | null>;
  getSessionProject?(): McpProjectIdentity | null;
  setReadyGate?(promise: Promise<void>): void;
  close?(): Promise<void>;
}

export interface ProjectRouterOptions {
  readonly projectsRegistryPath?: string | undefined;
  readonly workspaceRouting?: boolean | undefined;
  readonly lockProject?: boolean | undefined;
  readonly defaultProject?: McpProjectIdentity | undefined;
  readonly repoPath?: string | undefined;
  readonly artifactsDir?: string | undefined;
  readonly now?: (() => Date) | undefined;
}

const ProjectEntrySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  repo_path: Schema.String,
  db_path: Schema.String,
  artifacts_dir: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
});

const ProjectsRegistrySchema = Schema.Struct({
  version: Schema.Int,
  active_project_id: Schema.NullOr(Schema.String),
  projects: Schema.Array(ProjectEntrySchema),
});

const decodeRegistryJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProjectsRegistrySchema) as never,
) as (raw: string) => ProjectsRegistry;

const ROUTER_ACTOR: BatesActorContext = {
  actor_type: "agent",
  actor_id: "bates-mcp",
};

export function resolveDefaultBatesStateDir(): string {
  const override = process.env["BATES_STATE_DIR"]?.trim();
  if (override) return NodePath.resolve(override);
  return NodePath.join(NodeOS.homedir(), ".bates");
}

export function resolveProjectsRegistryPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return NodePath.resolve(explicitPath.trim());
  }
  const envPath = process.env["BATES_PROJECTS_FILE"]?.trim();
  if (envPath) return NodePath.resolve(envPath);
  return NodePath.join(resolveDefaultBatesStateDir(), "projects.json");
}

export function resolveProjectLocalPaths(repoPath: string): {
  readonly dbPath: string;
  readonly artifactsDir: string;
} {
  const resolved = NodePath.resolve(repoPath);
  return {
    dbPath: NodePath.join(resolved, ".bates", "bates.db"),
    artifactsDir: NodePath.join(resolved, ".bates", "artifacts"),
  };
}

export function inferProjectName(repoPath: string): string {
  const pkgPath = NodePath.join(NodePath.resolve(repoPath), "package.json");
  try {
    const raw = NodeFS.readFileSync(pkgPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "name" in parsed &&
      typeof parsed.name === "string" &&
      parsed.name.trim().length > 0
    ) {
      return parsed.name.trim();
    }
  } catch {
    // Fall back to directory basename.
  }
  return NodePath.basename(NodePath.resolve(repoPath)) || "bates";
}

function makeProjectId(repoPath: string, name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const hash = NodeCrypto.createHash("sha256").update(repoPath, "utf8").digest("hex").slice(0, 8);
  return slug ? `${slug}-${hash}` : `proj-${hash}`;
}

export async function loadProjectsRegistry(registryPath?: string): Promise<ProjectsRegistry> {
  const target = resolveProjectsRegistryPath(registryPath);
  try {
    const raw = await NodeFSP.readFile(target, "utf8");
    return decodeRegistryJson(raw);
  } catch {
    return {
      version: 1,
      active_project_id: null,
      projects: [],
    };
  }
}

async function saveProjectsRegistry(
  registry: ProjectsRegistry,
  registryPath?: string,
): Promise<void> {
  const target = resolveProjectsRegistryPath(registryPath);
  await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
  await NodeFSP.writeFile(target, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
}

function normalizeComparablePath(rawPath: string): string {
  const resolved = NodePath.posix.normalize(NodePath.resolve(rawPath.trim()));
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
}

function canonicalComparablePaths(rawPath: string): string[] {
  const normalized = normalizeComparablePath(rawPath);
  const variants = new Set<string>([normalized]);
  if (NodeFS.existsSync(rawPath)) {
    try {
      variants.add(normalizeComparablePath(NodeFS.realpathSync.native(rawPath)));
    } catch {
      // Ignore realpath failure on transient directories.
    }
  }
  return [...variants];
}

function isNestedSubpath(parentNormalized: string, candidateNormalized: string): boolean {
  if (parentNormalized === candidateNormalized) return true;
  const prefix = parentNormalized.endsWith("/") ? parentNormalized : `${parentNormalized}/`;
  return candidateNormalized.startsWith(prefix);
}

function matchProjectsForPath(
  projects: ReadonlyArray<ProjectEntry>,
  targetPath: string,
): ProjectEntry[] {
  const targetVariants = canonicalComparablePaths(targetPath);
  const exact: ProjectEntry[] = [];
  for (const entry of projects) {
    const entryVariants = canonicalComparablePaths(entry.repo_path);
    if (entryVariants.some((ev) => targetVariants.includes(ev))) {
      exact.push(entry);
    }
  }
  if (exact.length > 0) return exact;

  let bestLength = -1;
  let ancestors: ProjectEntry[] = [];
  for (const entry of projects) {
    for (const ev of canonicalComparablePaths(entry.repo_path)) {
      if (targetVariants.some((tv) => isNestedSubpath(ev, tv))) {
        if (ev.length > bestLength) {
          bestLength = ev.length;
          ancestors = [entry];
        } else if (ev.length === bestLength && !ancestors.includes(entry)) {
          ancestors.push(entry);
        }
      }
    }
  }
  return ancestors;
}

export function fileUriToFsPath(uriOrPath: string): string | null {
  const trimmed = uriOrPath.trim();
  if (trimmed.length === 0) return null;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "file:") return null;
    return decodeURIComponent(parsed.pathname) || "/";
  } catch {
    return null;
  }
}

function toProjectIdentity(entry: ProjectEntry): McpProjectIdentity {
  return {
    id: entry.id,
    name: entry.name,
    repo_path: entry.repo_path,
    db_path: entry.db_path,
  };
}

function notFoundFailure(message: string, details?: Record<string, unknown>) {
  return {
    code: "NOT_FOUND",
    statusCode: 404,
    message,
    ...(details !== undefined ? { details } : {}),
  };
}

/** Create a session-aware project router backed by `projects.json` and cached `BatesMcpStore` handles. */
export function createRegistryProjectRouter(
  defaultHandle:
    | {
        readonly store: BatesMcpStoreShape;
        readonly run: ManagedMcpStoreHandle["run"];
      }
    | undefined,
  options?: ProjectRouterOptions,
): BatesMcpProjectRouter {
  const registryPath = options?.projectsRegistryPath
    ? resolveProjectsRegistryPath(options.projectsRegistryPath)
    : undefined;
  const lockProject = options?.lockProject === true;
  const strictWorkspaceRouting =
    defaultHandle === undefined ||
    options?.workspaceRouting === true ||
    (options?.workspaceRouting !== false && registryPath !== undefined && !lockProject);

  const ownedHandles = new Map<string, ManagedMcpStoreHandle>();
  let sessionProject: McpProjectIdentity | null = options?.defaultProject ?? null;
  let unmatchedRoots: string[] = [];
  let readyGate: Promise<void> | null = null;
  let closed = false;

  const waitForReady = async () => {
    if (readyGate !== null) await readyGate;
  };

  const nowIso = () =>
    options?.now ? options.now().toISOString() : DateTime.formatIso(DateTime.nowUnsafe());

  const getOrOpenHandle = async (entry: ProjectEntry): Promise<ResolvedProjectStore> => {
    if (
      defaultHandle &&
      options?.defaultProject &&
      (options.defaultProject.id === entry.id ||
        normalizeComparablePath(options.defaultProject.db_path) ===
          normalizeComparablePath(entry.db_path))
    ) {
      return {
        store: defaultHandle.store,
        run: defaultHandle.run,
        project: toProjectIdentity(entry),
        artifactsDir: NodePath.resolve(entry.artifacts_dir),
      };
    }

    const dbPath = NodePath.resolve(entry.db_path);
    const cached = ownedHandles.get(dbPath);
    if (cached) {
      return {
        store: cached.store,
        run: cached.run,
        project: toProjectIdentity(entry),
        artifactsDir: NodePath.resolve(entry.artifacts_dir),
      };
    }

    if (closed) {
      throw validationFailure("MCP project router is closed");
    }

    const handle = await openManagedMcpStore(dbPath, {
      artifactsDir: entry.artifacts_dir,
      now: options?.now,
    });
    ownedHandles.set(dbPath, handle);
    return {
      store: handle.store,
      run: handle.run,
      project: toProjectIdentity(entry),
      artifactsDir: NodePath.resolve(entry.artifacts_dir),
    };
  };

  return {
    setReadyGate(promise) {
      readyGate = promise;
    },

    getSessionProject() {
      return sessionProject;
    },

    async bindWorkspaceRoots(rootUrisOrPaths) {
      if (lockProject) return sessionProject;
      const rootPaths = rootUrisOrPaths.map(fileUriToFsPath).filter((v): v is string => v !== null);
      unmatchedRoots = [];
      if (rootPaths.length === 0) return null;

      const registry = await loadProjectsRegistry(registryPath);
      const matchedMap = new Map<string, ProjectEntry>();
      for (const root of rootPaths) {
        for (const entry of matchProjectsForPath(registry.projects, root)) {
          matchedMap.set(entry.id, entry);
        }
      }
      const matched = [...matchedMap.values()];
      if (matched.length === 1) {
        sessionProject = toProjectIdentity(matched[0]!);
        return sessionProject;
      }
      sessionProject = null;
      unmatchedRoots = rootPaths;
      return null;
    },

    async resolveStore(projectSelector) {
      await waitForReady();
      const selector = projectSelector?.trim();
      if (projectSelector !== undefined && (!selector || selector.length === 0)) {
        throw validationFailure('Parameter "project" must be a non-empty string');
      }

      if (selector === undefined && lockProject && defaultHandle) {
        return {
          store: defaultHandle.store,
          run: defaultHandle.run,
          project: sessionProject ?? options?.defaultProject,
          artifactsDir: options?.artifactsDir,
        };
      }

      const registry = await loadProjectsRegistry(registryPath);

      if (selector !== undefined) {
        const byId = registry.projects.find((p) => p.id === selector);
        const byPath = byId ? [byId] : matchProjectsForPath(registry.projects, selector);
        const entry = byId ?? (byPath.length === 1 ? byPath[0] : undefined);
        if (entry) {
          return getOrOpenHandle(entry);
        }

        if (
          defaultHandle &&
          options?.defaultProject &&
          (options.defaultProject.id === selector ||
            canonicalComparablePaths(options.defaultProject.repo_path).some((p) =>
              canonicalComparablePaths(selector).includes(p),
            ))
        ) {
          return {
            store: defaultHandle.store,
            run: defaultHandle.run,
            project: options.defaultProject,
            artifactsDir: options.artifactsDir,
          };
        }

        throw notFoundFailure(`Project "${selector}" is not registered.`, {
          project: selector,
          registered_projects: registry.projects.map((p) => ({
            id: p.id,
            name: p.name,
            repo_path: p.repo_path,
          })),
        });
      }

      if (sessionProject !== null) {
        const entry = registry.projects.find((p) => p.id === sessionProject!.id);
        if (entry) return getOrOpenHandle(entry);
        if (defaultHandle && options?.defaultProject?.id === sessionProject.id) {
          return {
            store: defaultHandle.store,
            run: defaultHandle.run,
            project: options.defaultProject,
            artifactsDir: options.artifactsDir,
          };
        }
      }

      if (unmatchedRoots.length > 0 && strictWorkspaceRouting) {
        throw notFoundFailure(
          `No registered Bates project matches workspace root(s): ${unmatchedRoots.join(", ")}`,
          { workspace_roots: unmatchedRoots },
        );
      }

      if (
        (strictWorkspaceRouting || registryPath !== undefined) &&
        registry.active_project_id !== null
      ) {
        const active = registry.projects.find((p) => p.id === registry.active_project_id);
        if (active) return getOrOpenHandle(active);
      }

      if (defaultHandle) {
        return {
          store: defaultHandle.store,
          run: defaultHandle.run,
          project: options?.defaultProject,
          artifactsDir: options?.artifactsDir,
        };
      }

      throw notFoundFailure("No active Bates project is bound to this session.");
    },

    async listProjects() {
      await waitForReady();
      const registry = await loadProjectsRegistry(registryPath);
      return {
        active_project_id: registry.active_project_id,
        session_project: sessionProject,
        projects: registry.projects.map((entry) => ({
          ...entry,
          is_active: entry.id === registry.active_project_id,
          is_session_bound: sessionProject !== null && entry.id === sessionProject.id,
        })),
      };
    },

    async registerProject(input) {
      await waitForReady();
      const rawRepoPath = input.repo_path.trim();
      if (rawRepoPath.length === 0) {
        throw validationFailure("repo_path must be a non-empty path");
      }
      const resolvedRepoPath = NodePath.resolve(rawRepoPath);
      let repoStat: NodeFS.Stats;
      try {
        repoStat = await NodeFSP.stat(resolvedRepoPath);
      } catch {
        throw validationFailure(`Repository path does not exist: "${resolvedRepoPath}"`, {
          repo_path: resolvedRepoPath,
        });
      }
      if (!repoStat.isDirectory()) {
        throw validationFailure(`Repository path is not a directory: "${resolvedRepoPath}"`, {
          repo_path: resolvedRepoPath,
        });
      }

      const defaultPaths = resolveProjectLocalPaths(resolvedRepoPath);
      const dbPath = input.db_path?.trim()
        ? NodePath.resolve(input.db_path.trim())
        : defaultPaths.dbPath;
      const artifactsDir = input.artifacts_dir?.trim()
        ? NodePath.resolve(input.artifacts_dir.trim())
        : defaultPaths.artifactsDir;

      const dbExists = NodeFS.existsSync(dbPath);
      if (!dbExists && input.auto_init === false) {
        throw validationFailure(
          `Bates database does not exist at "${dbPath}" and auto_init is false`,
          {
            db_path: dbPath,
          },
        );
      }

      const name = input.name?.trim() || inferProjectName(resolvedRepoPath);
      let initializedDb = false;

      if (input.auto_init !== false) {
        await NodeFSP.mkdir(NodePath.dirname(dbPath), { recursive: true });
        await NodeFSP.mkdir(artifactsDir, { recursive: true });
        let handle = ownedHandles.get(dbPath);
        if (!handle) {
          handle = await openManagedMcpStore(dbPath, { artifactsDir, now: options?.now });
          ownedHandles.set(dbPath, handle);
        }
        const existingMeta = await handle.run(handle.store.bates.getBoardMeta());
        if (existingMeta === null) {
          await handle.run(
            handle.store.bates.upsertBoardMeta({ id: "default", name }, ROUTER_ACTOR),
          );
          initializedDb = true;
        } else if (!dbExists) {
          initializedDb = true;
        }
      }

      const registry = await loadProjectsRegistry(registryPath);
      const ts = nowIso();
      const existing = registry.projects.find(
        (p) =>
          normalizeComparablePath(p.repo_path) === normalizeComparablePath(resolvedRepoPath) ||
          normalizeComparablePath(p.db_path) === normalizeComparablePath(dbPath),
      );
      const project: ProjectEntry = existing
        ? {
            ...existing,
            name: input.name?.trim() || existing.name,
            repo_path: resolvedRepoPath,
            db_path: dbPath,
            artifacts_dir: artifactsDir,
            updated_at: ts,
          }
        : {
            id: makeProjectId(resolvedRepoPath, name),
            name,
            repo_path: resolvedRepoPath,
            db_path: dbPath,
            artifacts_dir: artifactsDir,
            created_at: ts,
            updated_at: ts,
          };

      const nextProjects = existing
        ? registry.projects.map((p) => (p.id === existing.id ? project : p))
        : [...registry.projects, project];
      const nextActiveId =
        input.activate === true || (input.activate !== false && registry.active_project_id === null)
          ? project.id
          : registry.active_project_id;
      const nextRegistry: ProjectsRegistry = {
        version: 1,
        active_project_id: nextActiveId,
        projects: nextProjects,
      };
      await saveProjectsRegistry(nextRegistry, registryPath);

      const identity = toProjectIdentity(project);
      if (input.activate !== false && (sessionProject === null || nextActiveId === project.id)) {
        sessionProject = identity;
        unmatchedRoots = [];
      }

      return {
        project,
        active_project_id: nextRegistry.active_project_id,
        session_project: sessionProject,
        initialized_db: initializedDb,
      };
    },

    async selectProject(input) {
      await waitForReady();
      const projectId = input.project_id?.trim();
      const repoPath = input.repo_path?.trim();
      if (!projectId && !repoPath) {
        throw validationFailure(
          "Either project_id or repo_path must be provided to select_project",
        );
      }
      const registry = await loadProjectsRegistry(registryPath);
      let matched: ProjectEntry | undefined;
      if (projectId) {
        matched = registry.projects.find((p) => p.id === projectId);
        if (matched && repoPath && matchProjectsForPath([matched], repoPath).length === 0) {
          throw validationFailure(
            `project_id "${projectId}" does not match repo_path "${repoPath}"`,
          );
        }
      } else if (repoPath) {
        const matches = matchProjectsForPath(registry.projects, repoPath);
        matched = matches.length === 1 ? matches[0] : undefined;
      }

      if (!matched) {
        throw notFoundFailure(`Project "${projectId ?? repoPath}" is not registered.`);
      }

      const nextRegistry: ProjectsRegistry = {
        ...registry,
        active_project_id: matched.id,
      };
      await saveProjectsRegistry(nextRegistry, registryPath);
      const identity = toProjectIdentity(matched);
      sessionProject = identity;
      unmatchedRoots = [];

      return {
        active_project_id: matched.id,
        project: matched,
        session_project: identity,
      };
    },

    async close() {
      closed = true;
      const handles = [...ownedHandles.values()];
      ownedHandles.clear();
      await Promise.allSettled(handles.map((h) => h.close()));
    },
  };
}
