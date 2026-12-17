import {
  compileHarnessContractMarkdown,
  type CompileHarnessContractOptions,
} from "@t3tools/bates-policy/compiler";
import {
  resolveInstructionCompressionStyle,
  type InstructionCompressionStyle,
} from "@t3tools/bates-policy/compressor";
import type { BatesDecision, BatesEvent } from "@t3tools/contracts/bates";
import { isMcpProtocolError, McpProtocolError } from "./errors.ts";
import {
  createRegistryProjectRouter,
  type BatesMcpProjectRouter,
  type ProjectRouterOptions,
} from "./projects.ts";
import { buildPotetoAgentPrompt } from "./pstack.ts";
import { listBatesResources, listBatesResourceTemplates, readBatesResource } from "./resources.ts";
import type { BatesMcpStoreShape, ManagedMcpStoreHandle } from "./storeAdapter.ts";
import { callBatesTool, listBatesTools } from "./tools.ts";

export const BATES_MCP_VERSION = "0.1.0-dev" as const;
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null | undefined;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface BatesMcpServerOptions extends ProjectRouterOptions {
  readonly projectRouter?: BatesMcpProjectRouter | undefined;
  readonly onEvent?: ((event: BatesEvent) => void) | undefined;
  readonly compressionStyle?: InstructionCompressionStyle | undefined;
  readonly decisions?: ReadonlyArray<BatesDecision> | undefined;
  readonly vendorPstackDir?: string | undefined;
  readonly serverUrl?: string | undefined;
}

const KNOWN_HARNESSES = ["antigravity", "claude", "codex", "gemini", "cursor"] as const;

/** Derive a normalized harness identifier from MCP Initialize `clientInfo`. */
export function detectHarnessFromClientInfo(
  clientInfo?: { readonly name?: string | undefined; readonly version?: string | undefined } | null,
): string {
  const rawName = clientInfo?.name?.trim().toLowerCase() ?? "";
  if (rawName.length === 0) return "unknown";
  for (const known of KNOWN_HARNESSES) {
    if (rawName.includes(known)) return known;
  }
  const normalized = rawName.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : "unknown";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

export interface BatesMcpServer {
  readonly handleMessage: (message: unknown) => Promise<JsonRpcResponse | JsonRpcResponse[] | null>;
  readonly getDetectedHarness: () => string;
  readonly close: () => Promise<void>;
}

/** Create a zero-dependency JSON-RPC 2.0 Bates MCP server supporting protocol 2024-11-05 and 2025-03-26. */
export function createBatesMcpServer(
  defaultHandle:
    | {
        readonly store: BatesMcpStoreShape;
        readonly run: ManagedMcpStoreHandle["run"];
      }
    | undefined,
  options?: BatesMcpServerOptions,
): BatesMcpServer {
  const ownedRouter = options?.projectRouter
    ? undefined
    : createRegistryProjectRouter(defaultHandle, options);
  const router = options?.projectRouter ?? ownedRouter!;

  let detectedHarness = "unknown";
  const compressionStyle = resolveInstructionCompressionStyle(
    options?.decisions,
    options?.compressionStyle,
  );

  const compileOpts: Omit<CompileHarnessContractOptions, "decisions"> = {
    compressionStyle,
  };
  const instructions = compileHarnessContractMarkdown(options?.decisions ?? [], compileOpts);

  const handleSingleRequest = async (raw: unknown): Promise<JsonRpcResponse | null> => {
    if (!isObjectRecord(raw) || raw["jsonrpc"] !== "2.0" || typeof raw["method"] !== "string") {
      return formatRpcError(null, -32600, "Invalid Request");
    }

    const hasId = "id" in raw && raw["id"] !== undefined;
    const id = hasId
      ? typeof raw["id"] === "string" || typeof raw["id"] === "number" || raw["id"] === null
        ? raw["id"]
        : null
      : null;
    const method = raw["method"];
    const params = isObjectRecord(raw["params"]) ? raw["params"] : {};

    try {
      let result: unknown;

      switch (method) {
        case "initialize": {
          const clientInfo = isObjectRecord(params["clientInfo"])
            ? {
                name:
                  typeof params["clientInfo"]["name"] === "string"
                    ? params["clientInfo"]["name"]
                    : undefined,
                version:
                  typeof params["clientInfo"]["version"] === "string"
                    ? params["clientInfo"]["version"]
                    : undefined,
              }
            : null;
          detectedHarness = detectHarnessFromClientInfo(clientInfo);
          const requestedVersion =
            typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : undefined;
          const protocolVersion =
            requestedVersion !== undefined &&
            (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
              ? requestedVersion
              : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

          result = {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: {
              name: "bates",
              version: BATES_MCP_VERSION,
            },
            instructions,
          };
          break;
        }

        case "notifications/initialized":
          return null;

        case "notifications/roots/list_changed":
          if (Array.isArray(params["roots"]) && router.bindWorkspaceRoots) {
            const uris = params["roots"]
              .map((r) => (isObjectRecord(r) && typeof r["uri"] === "string" ? r["uri"] : null))
              .filter((u): u is string => u !== null);
            await router.bindWorkspaceRoots(uris);
          }
          return null;

        case "ping":
          result = {};
          break;

        case "tools/list":
          result = {
            tools: listBatesTools(compressionStyle),
          };
          break;

        case "tools/call": {
          const name = params["name"];
          if (typeof name !== "string" || name.trim().length === 0) {
            throw new McpProtocolError({ rpcCode: -32602, message: "Missing tool name" });
          }
          result = await callBatesTool(
            {
              router,
              getDetectedHarness: () => detectedHarness,
              onEvent: options?.onEvent,
              compressionStyle,
              vendorPstackDir: options?.vendorPstackDir,
            },
            name,
            params["arguments"],
          );
          break;
        }

        case "resources/list":
          result = {
            resources: await listBatesResources(router),
          };
          break;

        case "resources/templates/list":
          result = {
            resourceTemplates: listBatesResourceTemplates(),
          };
          break;

        case "resources/read": {
          const uri = params["uri"];
          if (typeof uri !== "string" || uri.trim().length === 0) {
            throw new McpProtocolError({ rpcCode: -32602, message: "Missing resource uri" });
          }
          result = await readBatesResource(router, uri, {
            serverUrl: options?.serverUrl,
            vendorPstackDir: options?.vendorPstackDir,
          });
          break;
        }

        case "prompts/list":
          result = {
            prompts: [
              {
                name: "poteto-agent",
                description:
                  "Brief a Bates subagent for one task using the pinned worker instructions.",
                arguments: [
                  {
                    name: "task",
                    description: "Task brief for the subagent.",
                    required: true,
                  },
                ],
              },
            ],
          };
          break;

        case "prompts/get": {
          const name = params["name"];
          if (name !== "poteto-agent") {
            throw new McpProtocolError({
              rpcCode: -32602,
              message: `Unknown prompt: ${String(name)}`,
            });
          }
          const promptArgs = isObjectRecord(params["arguments"]) ? params["arguments"] : {};
          const task = typeof promptArgs["task"] === "string" ? promptArgs["task"] : "";
          result = buildPotetoAgentPrompt(task, compressionStyle, options?.vendorPstackDir);
          break;
        }

        default:
          if (!hasId) return null;
          return formatRpcError(id, -32601, `Method not found: ${method}`);
      }

      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        result,
      };
    } catch (err) {
      if (!hasId) return null;
      if (isMcpProtocolError(err)) {
        return formatRpcError(id, err.rpcCode, err.message, err.data);
      }
      return formatRpcError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  };

  return {
    async handleMessage(message) {
      if (Array.isArray(message)) {
        if (message.length === 0) {
          return formatRpcError(null, -32600, "Invalid Request: empty batch");
        }
        const responses: JsonRpcResponse[] = [];
        for (const item of message) {
          const res = await handleSingleRequest(item);
          if (res !== null) responses.push(res);
        }
        return responses.length > 0 ? responses : null;
      }
      return handleSingleRequest(message);
    },
    getDetectedHarness: () => detectedHarness,
    async close() {
      await ownedRouter?.close?.();
    },
  };
}
