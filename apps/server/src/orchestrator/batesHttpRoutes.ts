import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  BatesRpcEvent,
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { eventStreamResponse } from "../eventStreamResponse.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import { requestUrl } from "../requestUrl.ts";
import {
  BatesOrchestratorService,
  BatesOrchestratorServiceError,
} from "./batesOrchestratorService.ts";
import type { BatesPlanDraft } from "./batesPlanner.ts";

const NO_STORE = { "cache-control": "no-store" } as const;
const MAX_JSON_BODY_BYTES = 512 * 1024;

type BatesRouteError =
  | BatesOrchestratorServiceError
  | EnvironmentAuthInvalidError
  | EnvironmentInternalError
  | EnvironmentScopeRequiredError;

const encodeRpcEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(BatesRpcEvent)),
);

const PlannerDraftPayload = Schema.Struct({
  projectRoot: Schema.optional(Schema.String),
  goal: Schema.String,
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
  planTitle: Schema.optional(Schema.String),
  maxConcurrency: Schema.optional(Schema.Int),
  forceMultiStep: Schema.optional(Schema.Boolean),
});

const PlannerCommitPayload = Schema.Struct({
  projectRoot: Schema.optional(Schema.String),
  draft: Schema.Unknown,
  groupId: Schema.optional(Schema.String),
  column: Schema.optional(Schema.Literals(["backlog", "ready"])),
  integrationBranch: Schema.optional(Schema.String),
  baseBranch: Schema.optional(Schema.String),
});

const OrchestratorStartPayload = Schema.Struct({
  projectRoot: Schema.optional(Schema.String),
  runId: Schema.String,
  runnerKind: Schema.optional(Schema.Literals(["cli_acp", "direct_api", "mock_replay"])),
  provider: Schema.optional(Schema.String),
  baseBranch: Schema.optional(Schema.String),
  awaitCompletion: Schema.optional(Schema.Boolean),
  timeoutMs: Schema.optional(Schema.Int),
});

const OrchestratorPausePayload = Schema.Struct({
  projectRoot: Schema.optional(Schema.String),
  runId: Schema.String,
  cancelActiveWorkers: Schema.optional(Schema.Boolean),
});

const OrchestratorAbortPayload = Schema.Struct({
  projectRoot: Schema.optional(Schema.String),
  cardId: Schema.String,
  reason: Schema.optional(Schema.String),
});

const ReviewDecidePayload = Schema.Struct({
  projectRoot: Schema.optional(Schema.String),
  decision: Schema.Literals(["approve", "deny"]),
  note: Schema.optional(Schema.String),
  releaseLease: Schema.optional(Schema.Boolean),
  expectedVersion: Schema.optional(Schema.Int),
  reviewerId: Schema.optional(Schema.String),
});

const DecisionDecidePayload = Schema.Struct({
  projectRoot: Schema.optional(Schema.String),
  action: Schema.Literals(["approve", "retire"]),
  actorId: Schema.optional(Schema.String),
});

function queryProjectRoot(request: HttpServerRequest.HttpServerRequest): string | undefined {
  const url = requestUrl(request);
  if (Option.isNone(url)) return undefined;
  const raw = url.value.searchParams.get("project");
  return raw && raw.trim().length > 0 ? raw.trim() : undefined;
}

const readJsonBody = <A, I>(schema: Schema.Codec<A, I, never, never>) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const raw = yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_JSON_BODY_BYTES)),
      Effect.mapError(
        (cause) =>
          new BatesOrchestratorServiceError({
            reason: "invalid_request",
            detail: "Invalid or oversized JSON request body",
            cause,
          }),
      ),
    );
    return yield* decode(raw).pipe(
      Effect.mapError(
        (cause) =>
          new BatesOrchestratorServiceError({
            reason: "invalid_request",
            detail: `Request payload validation failed: ${String(cause)}`,
            cause,
          }),
      ),
    );
  });
};

function jsonNoStore(data: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(data, { status, headers: NO_STORE });
}

function mapServiceErrorResponse(error: BatesOrchestratorServiceError) {
  const status =
    error.reason === "not_found"
      ? 404
      : error.reason === "invalid_request"
        ? 400
        : error.reason === "conflict"
          ? 409
          : 500;
  return Effect.succeed(
    jsonNoStore(
      {
        error: error.reason,
        message: error.detail,
      },
      status,
    ),
  );
}

const withAuthAndErrors = <R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, BatesRouteError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  effect.pipe(
    Effect.catchTags({
      BatesOrchestratorServiceError: mapServiceErrorResponse,
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
    Effect.catchCause((cause) =>
      Effect.logError("Unhandled Bates HTTP route failure", { cause }).pipe(
        Effect.andThen(
          Effect.succeed(
            jsonNoStore(
              {
                error: "internal_error",
                message: Cause.pretty(cause),
              },
              500,
            ),
          ),
        ),
      ),
    ),
  );

function isDraftLike(value: unknown): value is BatesPlanDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj["planId"] === "string" &&
    typeof obj["goal"] === "string" &&
    typeof obj["projectRoot"] === "string" &&
    Array.isArray(obj["cards"]) &&
    Array.isArray(obj["waves"])
  );
}

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const service = yield* BatesOrchestratorService;

    yield* router.add(
      "GET",
      "/api/bates/snapshot",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const snapshot = yield* service.getSnapshot(queryProjectRoot(request));
          return jsonNoStore(snapshot);
        }),
      ),
    );

    yield* router.add(
      "GET",
      "/api/bates/graph",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const graph = yield* service.getGraph(queryProjectRoot(request));
          return jsonNoStore(graph);
        }),
      ),
    );

    yield* router.add(
      "GET",
      "/api/bates/decisions",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const decisions = yield* service.listDecisions(queryProjectRoot(request));
          return jsonNoStore({ decisions });
        }),
      ),
    );

    yield* router.add(
      "GET",
      "/api/bates/releases",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const releases = yield* service.listReleases(queryProjectRoot(request));
          return jsonNoStore({ releases });
        }),
      ),
    );

    yield* router.add(
      "GET",
      "/api/bates/events",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = requestUrl(request);
          const mode = Option.getOrUndefined(url)?.searchParams.get("mode");
          if (mode === "poll") {
            const snapshot = yield* service.getSnapshot(queryProjectRoot(request));
            return jsonNoStore({ latest_event_seq: snapshot.latest_event_seq, snapshot });
          }
          return eventStreamResponse(service.subscribeEvents(), encodeRpcEvent);
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/bates/planner/draft",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const payload = yield* readJsonBody(PlannerDraftPayload);
          const draft = yield* service.draftPlan({
            projectRoot: payload.projectRoot ?? "",
            goal: payload.goal,
            threadId: payload.threadId,
            planTitle: payload.planTitle,
            maxConcurrency: payload.maxConcurrency,
            forceMultiStep: payload.forceMultiStep,
          });
          return jsonNoStore(draft);
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/bates/planner/commit",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const payload = yield* readJsonBody(PlannerCommitPayload);
          if (!isDraftLike(payload.draft)) {
            return yield* new BatesOrchestratorServiceError({
              reason: "invalid_request",
              detail: "Invalid BatesPlanDraft payload",
            });
          }
          const result = yield* service.commitPlan({
            projectRoot: payload.projectRoot,
            draft: payload.draft,
            options: {
              groupId: payload.groupId,
              column: payload.column,
              integrationBranch: payload.integrationBranch,
              baseBranch: payload.baseBranch,
            },
          });
          return jsonNoStore(result);
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/bates/orchestrator/start",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const payload = yield* readJsonBody(OrchestratorStartPayload);
          const result = yield* service.startExecution(payload);
          return jsonNoStore(result);
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/bates/orchestrator/pause",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const payload = yield* readJsonBody(OrchestratorPausePayload);
          const run = yield* service.pauseExecution(payload);
          return jsonNoStore({ run });
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/bates/orchestrator/abort",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const payload = yield* readJsonBody(OrchestratorAbortPayload);
          const result = yield* service.abortCard(payload);
          return jsonNoStore(result);
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/bates/reviews/:cardId/decide",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const params = yield* HttpRouter.params;
          const cardId = params["cardId"];
          if (!cardId) {
            return yield* new BatesOrchestratorServiceError({
              reason: "invalid_request",
              detail: "Missing cardId route parameter",
            });
          }
          const payload = yield* readJsonBody(ReviewDecidePayload);
          const result = yield* service.decideReview({
            ...payload,
            cardId,
          });
          return jsonNoStore(result);
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/bates/decisions/:decisionId/decide",
      withAuthAndErrors(
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const params = yield* HttpRouter.params;
          const decisionId = params["decisionId"];
          if (!decisionId) {
            return yield* new BatesOrchestratorServiceError({
              reason: "invalid_request",
              detail: "Missing decisionId route parameter",
            });
          }
          const payload = yield* readJsonBody(DecisionDecidePayload);
          const decision = yield* service.decidePolicy({
            ...payload,
            decisionId,
          });
          return jsonNoStore({ decision });
        }),
      ),
    );
  }),
);
