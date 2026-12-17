// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node HTTP IncomingMessage/ServerResponse handler adapter
import type * as NodeHttp from "node:http";

import { createBatesMcpServer, type BatesMcpServerOptions } from "./server.ts";
import type { BatesMcpStoreShape, ManagedMcpStoreHandle } from "./storeAdapter.ts";

const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024;

export type StatelessHttpMcpHandler = (
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  parsedBody?: unknown,
) => Promise<void>;

interface HttpBodyReadError {
  readonly _tag: "HttpBodyReadError";
  readonly statusCode: number;
  readonly rpcCode: number;
  readonly message: string;
}

function makeBodyReadError(
  statusCode: number,
  rpcCode: number,
  message: string,
): HttpBodyReadError {
  return { _tag: "HttpBodyReadError", statusCode, rpcCode, message };
}

function isBodyReadError(error: unknown): error is HttpBodyReadError {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "HttpBodyReadError"
  );
}

function isJsonContentType(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return false;
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function sendJsonResponse(res: NodeHttp.ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(Buffer.byteLength(payload, "utf8")));
  res.end(payload);
}

function sendJsonRpcError(
  res: NodeHttp.ServerResponse,
  statusCode: number,
  code: number,
  message: string,
): void {
  sendJsonResponse(res, statusCode, {
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

async function readJsonRequestBody(req: NodeHttp.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_MCP_BODY_BYTES) {
      throw makeBodyReadError(
        413,
        -32000,
        `Request body exceeds ${String(MAX_MCP_BODY_BYTES)} bytes`,
      );
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    throw makeBodyReadError(400, -32700, "Parse error: Empty JSON body");
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw makeBodyReadError(400, -32700, "Parse error: Invalid JSON");
  }
}

/** Create a stateless Streamable HTTP JSON-RPC 2.0 MCP handler for Node HTTP servers. */
export function createStatelessHttpMcpHandler(
  defaultHandle:
    | {
        readonly store: BatesMcpStoreShape;
        readonly run: ManagedMcpStoreHandle["run"];
      }
    | undefined,
  options?: BatesMcpServerOptions,
): StatelessHttpMcpHandler {
  return async (req, res, parsedBody) => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "POST") {
      sendJsonRpcError(res, 405, -32000, `Method ${method} not allowed; expected POST`);
      return;
    }

    const server = createBatesMcpServer(defaultHandle, options);
    try {
      let body = parsedBody;
      if (body === undefined) {
        if (!isJsonContentType(req.headers["content-type"])) {
          throw makeBodyReadError(415, -32000, "Unsupported Media Type: expected application/json");
        }
        body = await readJsonRequestBody(req);
      }

      const response = await server.handleMessage(body);
      if (response === null) {
        res.statusCode = 202;
        res.end();
        return;
      }
      sendJsonResponse(res, 200, response);
    } catch (error) {
      if (isBodyReadError(error)) {
        sendJsonRpcError(res, error.statusCode, error.rpcCode, error.message);
        return;
      }
      sendJsonRpcError(res, 500, -32603, "Internal server error");
    } finally {
      await server.close();
    }
  };
}
