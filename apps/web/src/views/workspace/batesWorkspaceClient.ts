import type { BatesBoardSnapshot, BatesRpcEvent } from "@t3tools/contracts/bates";
import {
  BATES_VIEW_IDS,
  type BatesBoardStore,
  type BatesViewId,
} from "@t3tools/client-runtime/bates-board-store";

import { readDesktopPrimaryBearerToken } from "~/environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";
import type { WorkspacePlanDraftPreview } from "./batesWorkspaceState";

const BATES_VIEW_ID_SET: ReadonlySet<string> = new Set(BATES_VIEW_IDS);

function isBatesViewId(value: unknown): value is BatesViewId {
  return typeof value === "string" && BATES_VIEW_ID_SET.has(value);
}

export async function resolveBatesDesktopLoopbackToken(): Promise<string | null> {
  if (typeof window === "undefined") {
    return null;
  }
  const bridge = window.desktopBridge;
  if (!bridge) {
    return null;
  }

  if (typeof bridge.getBatesLocalAuthContext === "function") {
    const authContext = await bridge.getBatesLocalAuthContext();
    if (!authContext.loopbackOnly) {
      return null;
    }
    if (authContext.token) {
      return authContext.token;
    }
  }

  return await readDesktopPrimaryBearerToken();
}

export async function buildBatesAuthHeaders(hasJsonBody: boolean): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (hasJsonBody) {
    headers["content-type"] = "application/json";
  }
  try {
    const token = await resolveBatesDesktopLoopbackToken();
    if (token) {
      headers["authorization"] = `Bearer ${token}`;
    }
  } catch {
    // Same-origin browser sessions authenticate via HttpOnly cookie.
  }
  return headers;
}

async function fetchBatesJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = resolvePrimaryEnvironmentHttpUrl(path);
  const hasBody = init?.body !== undefined;
  const authHeaders = await buildBatesAuthHeaders(hasBody);
  const headers = new Headers(init?.headers);
  for (const [k, v] of Object.entries(authHeaders)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  const response = await globalThis.fetch(url, {
    ...init,
    credentials: "include",
    headers,
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const payload = (await response.json()) as { readonly message?: string };
      if (payload?.message) message = payload.message;
    } catch {
      // Preserve status fallback.
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export function fetchBatesSnapshot(projectRoot?: string): Promise<BatesBoardSnapshot> {
  const query = projectRoot ? `?project=${encodeURIComponent(projectRoot)}` : "";
  return fetchBatesJson<BatesBoardSnapshot>(`/api/bates/snapshot${query}`);
}

export function draftBatesPlanRequest(input: {
  readonly projectRoot?: string | undefined;
  readonly goal: string;
  readonly threadId?: string | null | undefined;
  readonly forceMultiStep?: boolean | undefined;
}): Promise<WorkspacePlanDraftPreview> {
  return fetchBatesJson<WorkspacePlanDraftPreview>("/api/bates/planner/draft", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function commitBatesPlanRequest(input: {
  readonly projectRoot?: string | undefined;
  readonly draft: WorkspacePlanDraftPreview;
}): Promise<{ readonly run: { readonly id: string } }> {
  return fetchBatesJson<{ readonly run: { readonly id: string } }>("/api/bates/planner/commit", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function startBatesRunRequest(input: {
  readonly projectRoot?: string | undefined;
  readonly runId: string;
  readonly runnerKind?: "cli_acp" | "direct_api" | "mock_replay" | undefined;
}): Promise<{ readonly run: { readonly id: string }; readonly started: boolean }> {
  return fetchBatesJson<{ readonly run: { readonly id: string }; readonly started: boolean }>(
    "/api/bates/orchestrator/start",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function pauseBatesRunRequest(input: {
  readonly projectRoot?: string | undefined;
  readonly runId: string;
  readonly cancelActiveWorkers?: boolean | undefined;
}): Promise<unknown> {
  return fetchBatesJson("/api/bates/orchestrator/pause", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function abortBatesCardRequest(input: {
  readonly projectRoot?: string | undefined;
  readonly cardId: string;
  readonly reason?: string | undefined;
}): Promise<unknown> {
  return fetchBatesJson("/api/bates/orchestrator/abort", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function decideBatesReviewRequest(input: {
  readonly projectRoot?: string | undefined;
  readonly cardId: string;
  readonly decision: "approve" | "deny";
  readonly note?: string | undefined;
}): Promise<unknown> {
  return fetchBatesJson(`/api/bates/reviews/${encodeURIComponent(input.cardId)}/decide`, {
    method: "POST",
    body: JSON.stringify({
      projectRoot: input.projectRoot,
      decision: input.decision,
      note: input.note,
    }),
  });
}

export function decideBatesPolicyRequest(input: {
  readonly projectRoot?: string | undefined;
  readonly decisionId: string;
  readonly action: "approve" | "retire";
}): Promise<unknown> {
  return fetchBatesJson(`/api/bates/decisions/${encodeURIComponent(input.decisionId)}/decide`, {
    method: "POST",
    body: JSON.stringify({
      projectRoot: input.projectRoot,
      action: input.action,
    }),
  });
}

export function subscribeBatesDesktopNavigation(store: BatesBoardStore): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const subscribe = window.desktopBridge?.onBatesNavigateView;
  if (typeof subscribe !== "function") {
    return () => {};
  }
  return subscribe((view) => {
    if (isBatesViewId(view)) {
      store.setActiveView(view);
    }
  });
}

/** Connect batesAppBoardStore to `/api/bates/snapshot` and `/api/bates/events` SSE stream. */
export function connectBatesWorkspaceSync(store: BatesBoardStore): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  let closed = false;
  let eventSource: EventSource | null = null;
  const unsubscribeNavigate = subscribeBatesDesktopNavigation(store);

  void fetchBatesSnapshot()
    .then((snapshot) => {
      if (!closed) {
        store.setSnapshot(snapshot);
      }
    })
    .catch(() => {
      // Server may be authenticating or offline in isolated preview/test environments.
    });

  if (typeof EventSource !== "undefined") {
    try {
      const sseUrl = resolvePrimaryEnvironmentHttpUrl("/api/bates/events");
      eventSource = new EventSource(sseUrl, { withCredentials: true });
      eventSource.onmessage = (message) => {
        if (closed) return;
        try {
          const parsed = JSON.parse(message.data) as BatesRpcEvent;
          store.dispatchEvent(parsed);
        } catch {
          // Ignore malformed event chunks.
        }
      };
    } catch {
      // Ignore EventSource errors in unsupported environments.
    }
  }

  return () => {
    closed = true;
    eventSource?.close();
    unsubscribeNavigate();
  };
}
