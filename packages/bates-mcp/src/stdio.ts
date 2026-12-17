import * as NodeReadline from "node:readline";

import { createBatesMcpServer, type BatesMcpServer, type BatesMcpServerOptions } from "./server.ts";
import type { BatesMcpStoreShape, ManagedMcpStoreHandle } from "./storeAdapter.ts";

export interface StdioMcpServerHandle {
  readonly server: BatesMcpServer;
  readonly close: () => Promise<void>;
}

/** Attach an NDJSON JSON-RPC 2.0 loop to arbitrary input/output streams. */
export function attachNdjsonMcpTransport(
  server: BatesMcpServer,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): { readonly close: () => Promise<void> } {
  const rl = NodeReadline.createInterface({
    input,
    crlfDelay: Infinity,
  });

  let closed = false;

  const writeLine = (payload: unknown): void => {
    if (closed) return;
    output.write(`${JSON.stringify(payload)}\n`);
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeLine({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: Invalid JSON" },
      });
      return;
    }

    void server.handleMessage(parsed).then((response) => {
      if (response !== null) {
        writeLine(response);
      }
    });
  });

  return {
    close: async () => {
      if (closed) return;
      closed = true;
      rl.close();
      await server.close();
    },
  };
}

/** Start a Bates MCP server over `process.stdin` / `process.stdout` using NDJSON framing. */
export async function startStdioMcpServer(
  defaultHandle:
    | {
        readonly store: BatesMcpStoreShape;
        readonly run: ManagedMcpStoreHandle["run"];
      }
    | undefined,
  options?: BatesMcpServerOptions & {
    readonly input?: NodeJS.ReadableStream | undefined;
    readonly output?: NodeJS.WritableStream | undefined;
  },
): Promise<StdioMcpServerHandle> {
  const server = createBatesMcpServer(defaultHandle, options);
  const transport = attachNdjsonMcpTransport(
    server,
    options?.input ?? process.stdin,
    options?.output ?? process.stdout,
  );
  return {
    server,
    close: transport.close,
  };
}
