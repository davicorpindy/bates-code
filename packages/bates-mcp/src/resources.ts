import { isMcpProtocolError, McpProtocolError } from "./errors.ts";
import type { BatesMcpProjectRouter } from "./projects.ts";
import { listPstackResources, readPstackResource } from "./pstack.ts";
import type { GetPolicyOutput } from "./storeAdapter.ts";

export interface McpResourceDescriptor {
  readonly uri: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface McpResourceTemplateDescriptor {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType: string;
  readonly text: string;
}

export const BATES_UI_STUDIO_URI = "ui://bates/studio" as const;

function formatPolicyMarkdown(policy: GetPolicyOutput): string {
  const lines: string[] = [
    "# Bates Active Policy",
    "",
    `source_hash: ${policy.source_hash ?? "none"}`,
  ];
  if (policy.truncated) {
    lines.push("truncated: true");
  }
  lines.push("");

  if (policy.rules.length === 0) {
    lines.push("_No active policy rules._");
    return lines.join("\n");
  }

  for (const rule of policy.rules) {
    const scopeLabel =
      rule.scope_target !== null ? `${rule.scope}:${rule.scope_target}` : rule.scope;
    const reviewSuffix = rule.review_after !== null ? ` (review_after: ${rule.review_after})` : "";
    lines.push(
      `- **[${scopeLabel}] ${rule.rule_kind} \`${rule.rule_key}\`**: ${rule.rule_value} (${rule.title})${reviewSuffix}`,
    );
  }
  return lines.join("\n");
}

function buildStudioPlaceholderHtml(serverUrl = "http://127.0.0.1:8767"): string {
  const escapedUrl = serverUrl
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    `  <meta name="bates-server-url" content="${escapedUrl}">`,
    "  <title>Bates Studio</title>",
    "</head>",
    "<body>",
    '  <main id="bates-studio-app">Bates Studio UI</main>',
    "</body>",
    "</html>",
  ].join("\n");
}

/** List the 8 static Bates + pstack resources plus any dynamic `board://card/{id}` resources. */
export async function listBatesResources(
  router: BatesMcpProjectRouter,
): Promise<ReadonlyArray<McpResourceDescriptor>> {
  const staticResources: McpResourceDescriptor[] = [
    {
      uri: "board://snapshot",
      name: "board-snapshot",
      description: "Compact JSON snapshot of board state, counts, and active agents.",
      mimeType: "application/json",
    },
    {
      uri: "board://cards",
      name: "board-cards",
      description: "JSON list of all cards currently on the Bates board.",
      mimeType: "application/json",
    },
    {
      uri: "policy://agents-md",
      name: "policy-agents-md",
      description: "Concise Markdown compilation of active scoped policy rules.",
      mimeType: "text/markdown",
    },
    {
      uri: BATES_UI_STUDIO_URI,
      name: "bates-studio",
      description: "Bates Studio UI resource descriptor.",
      mimeType: "text/html;profile=mcp-app",
    },
    ...listPstackResources(),
  ];

  try {
    const resolved = await router.resolveStore();
    const cards = await resolved.run(resolved.store.bates.listCards());
    const cardResources: McpResourceDescriptor[] = cards.map((card) => ({
      uri: `board://card/${encodeURIComponent(card.id)}`,
      name: card.title,
      description: `[${card.column}] ${card.priority} (${card.id})`,
      mimeType: "application/json",
    }));
    return [...staticResources, ...cardResources];
  } catch {
    return staticResources;
  }
}

export function listBatesResourceTemplates(): ReadonlyArray<McpResourceTemplateDescriptor> {
  return [
    {
      uriTemplate: "board://card/{id}",
      name: "board-card",
      description:
        "Card details including unresolved dependencies, active lease, receipts, artifacts, and task notes.",
      mimeType: "application/json",
    },
  ];
}

export async function readBatesResource(
  router: BatesMcpProjectRouter,
  uri: string,
  options?: {
    readonly serverUrl?: string | undefined;
    readonly vendorPstackDir?: string | undefined;
  },
): Promise<{ readonly contents: ReadonlyArray<McpResourceContent> }> {
  if (uri.startsWith("pstack://skills/")) {
    try {
      const res = readPstackResource(uri, options?.vendorPstackDir);
      if (!res) {
        throw new McpProtocolError({ rpcCode: -32602, message: `Unknown resource: ${uri}` });
      }
      return { contents: [res] };
    } catch (err) {
      if (isMcpProtocolError(err)) throw err;
      throw new McpProtocolError({
        rpcCode: -32602,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (uri === BATES_UI_STUDIO_URI) {
    return {
      contents: [
        {
          uri,
          mimeType: "text/html;profile=mcp-app",
          text: buildStudioPlaceholderHtml(options?.serverUrl),
        },
      ],
    };
  }

  const resolved = await router.resolveStore();

  if (uri === "board://snapshot") {
    const snapshot = await resolved.run(
      resolved.store.getBoardSnapshot({ include_done: false, max_tokens: 4000 }),
    );
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(snapshot),
        },
      ],
    };
  }

  if (uri === "board://cards") {
    const cards = await resolved.run(resolved.store.bates.listCards());
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify({ cards }),
        },
      ],
    };
  }

  if (uri === "policy://agents-md") {
    const policy = await resolved.run(resolved.store.getPolicy());
    return {
      contents: [
        {
          uri,
          mimeType: "text/markdown",
          text: formatPolicyMarkdown(policy),
        },
      ],
    };
  }

  if (uri.startsWith("board://card/")) {
    const rawId = uri.slice("board://card/".length);
    if (!rawId) {
      throw new McpProtocolError({ rpcCode: -32602, message: "Missing card id in resource URI" });
    }
    const cardId = decodeURIComponent(rawId);
    const details = await resolved.run(resolved.store.getCardDetails(cardId));
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(details),
        },
      ],
    };
  }

  throw new McpProtocolError({ rpcCode: -32602, message: `Unknown resource URI: ${uri}` });
}
