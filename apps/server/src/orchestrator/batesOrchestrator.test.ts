// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns git CLI in isolated temp test repositories
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- creates temp repo fixtures for planner/git tests
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins temp repo paths
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { BatesStore } from "@t3tools/bates-core";
import { doWriteScopesOverlap } from "@t3tools/bates-orchestrator";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type BatesRpcEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { describe } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { BatesProjectDatabase } from "../persistence/bates/BatesProjectDatabase.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  BatesHttpRoutes,
  BatesOrchestratorService,
  classifyPlannerIntent,
  commitBatesPlan,
  draftBatesPlan,
  inspectRepoScope,
} from "./index.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

async function runGit(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

async function initTempWorkspaceRepo(
  baseDir: string,
  options?: { readonly withGit?: boolean },
): Promise<{ readonly repoRoot: string; readonly mainSha: string }> {
  const repoRoot = NodePath.join(baseDir, "workspace");
  await NodeFSP.mkdir(NodePath.join(repoRoot, "apps", "server", "src", "orchestrator"), {
    recursive: true,
  });
  await NodeFSP.mkdir(NodePath.join(repoRoot, "apps", "web", "src", "views"), {
    recursive: true,
  });
  await NodeFSP.mkdir(NodePath.join(repoRoot, "packages", "core", "src"), {
    recursive: true,
  });

  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "package.json"),
    JSON.stringify({ name: "temp-bates-repo", private: true }),
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "apps", "server", "package.json"),
    JSON.stringify({ name: "@temp/server", scripts: { test: "vp test run", build: "vp pack" } }),
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "apps", "web", "package.json"),
    JSON.stringify({ name: "@temp/web", scripts: { test: "vp test run", build: "vp build" } }),
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "packages", "core", "package.json"),
    JSON.stringify({ name: "@temp/core", scripts: { test: "vp test run" } }),
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "apps", "server", "src", "orchestrator", "service.ts"),
    "export const version = 1;\n",
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "apps", "web", "src", "views", "Board.tsx"),
    "export const Board = () => null;\n",
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(repoRoot, "packages", "core", "src", "index.ts"),
    "export const ok = true;\n",
    "utf8",
  );

  let mainSha = "";
  if (options?.withGit !== false) {
    await runGit(repoRoot, ["init", "-b", "main"]);
    await runGit(repoRoot, ["config", "user.name", "Test User"]);
    await runGit(repoRoot, ["config", "user.email", "test@local"]);
    await runGit(repoRoot, ["add", "-A"]);
    await runGit(repoRoot, ["commit", "-m", "init"]);
    mainSha = await runGit(repoRoot, ["rev-parse", "main"]);
  }

  return { repoRoot, mainSha };
}

describe("BatesPlanner & BatesOrchestratorService", () => {
  it("classifies quick chat vs multi-step orchestration goals deterministically", () => {
    const q1 = classifyPlannerIntent("What does DagScheduler do in packages/bates-orchestrator?");
    expect(q1.mode).toBe("quick_chat");

    const q2 = classifyPlannerIntent("explain how leases expire");
    expect(q2.mode).toBe("quick_chat");

    const m1 = classifyPlannerIntent(
      "/plan implement server orchestrator endpoints and wire the web views with QA verification",
    );
    expect(m1.mode).toBe("multi_step");
    expect(m1.signals).toContain("explicit_plan_command");

    const m2 = classifyPlannerIntent(
      "Build the server HTTP routes for planner and wire the React studio and board panels in web",
    );
    expect(m2.mode).toBe("multi_step");
    expect(m2.signals).toContain("cross_layer_scope");
  });

  it.effect(
    "inspects repo scope, drafts a disjoint parallel DAG, and commits atomically to .bates/bates.db",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-planner-" });
        const { repoRoot } = yield* Effect.promise(() =>
          initTempWorkspaceRepo(tmpDir, { withGit: false }),
        );

        const inventory = yield* inspectRepoScope(repoRoot);
        expect(inventory.packages.map((p) => p.relPath)).toEqual([
          "apps/server",
          "apps/web",
          "packages/core",
        ]);

        const draft = yield* draftBatesPlan({
          projectRoot: repoRoot,
          goal: "1. Implement server orchestrator API routes\n2. Build web workspace planner UI\n3. Update docs and release changelog",
          threadId: "thread_planner_1",
          inventory,
        });

        expect(draft.cards.length).toBeGreaterThanOrEqual(5);
        const implCards = draft.cards.filter(
          (c) => c.categorySlug === "coder" || c.categorySlug === "ui-designer",
        );
        expect(implCards.length).toBe(2);
        // Parallel implementation cards must have disjoint write_scope globs.
        expect(doWriteScopesOverlap(implCards[0]!.writeScope, implCards[1]!.writeScope)).toBe(
          false,
        );
        expect(draft.cards.some((c) => c.categorySlug === "qa-verifier")).toBe(true);
        expect(draft.cards.some((c) => c.categorySlug === "docs-release")).toBe(true);

        const commitLayer = BatesStore.layer.pipe(
          Layer.provideMerge(BatesProjectDatabase.layer.pipe(Layer.provide(NodeServices.layer))),
        );
        void commitLayer;

        const dbSvc = yield* BatesProjectDatabase;
        const committed = yield* commitBatesPlan(draft).pipe(
          Effect.provide(
            BatesStore.layer.pipe(
              Layer.provideMerge(
                dbSvc.openProject(repoRoot, { readerWorker: false, writerWorker: false }),
              ),
            ),
          ),
        );

        expect(committed.run.status).toBe("planned");
        expect(committed.run.thread_id).toBe("thread_planner_1");
        expect(committed.cards).toHaveLength(draft.cards.length);
        const qaCard = committed.cards.find((c) => c.category_slug === "qa-verifier");
        expect(qaCard).toBeDefined();
        const implIds = implCards.map((c) => committed.tempIdToCardId[c.tempId]);
        expect(qaCard?.id).toBeDefined();
        for (const id of implIds) {
          expect(id).toBeDefined();
        }
      }).pipe(
        Effect.provide(BatesProjectDatabase.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  it.effect(
    "executes full orchestration run via mockReplayRuntime -> independent qa-verifier -> staged integration branch without touching main",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-orch-run-" });
        const { repoRoot, mainSha } = yield* Effect.promise(() => initTempWorkspaceRepo(tmpDir));

        const serviceLayer = BatesOrchestratorService.makeLayer({
          defaultProjectRoot: repoRoot,
          dbOptions: { readerWorker: false, writerWorker: false },
          mockReplay: {
            scenario: (ctx) => {
              if (ctx.profile.slug === "coder" || ctx.profile.slug === "ui-designer") {
                return {
                  steps: [
                    { _tag: "output", stream: "telemetry", chunk: `starting ${ctx.card.id}` },
                    { _tag: "output", stream: "stdout", chunk: `built ${ctx.card.title}\n` },
                    { _tag: "usage", inputTokens: 150, outputTokens: 60, costUsd: 0.002 },
                  ],
                  exitCode: 0,
                  summary: `Implemented ${ctx.card.title}`,
                };
              }
              return {
                steps: [
                  {
                    _tag: "output",
                    stream: "stdout",
                    chunk: "Tests  4 passed (4)\nDuration 12ms\n",
                  },
                  { _tag: "usage", inputTokens: 80, outputTokens: 30, costUsd: 0.001 },
                ],
                exitCode: 0,
                summary: `Verified ${ctx.card.title}`,
              };
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const svc = yield* BatesOrchestratorService;
          const capturedEvents: Array<BatesRpcEvent> = [];
          const eventFiber = yield* svc.subscribeEvents().pipe(
            Stream.tap((ev) =>
              Effect.sync(() => {
                capturedEvents.push(ev);
              }),
            ),
            Stream.runDrain,
            Effect.forkChild,
          );

          const draft = yield* svc.draftPlan({
            projectRoot: repoRoot,
            goal: "1. Build server orchestrator handler\n2. Build web view wiring",
            threadId: "thread_run_1",
            forceMultiStep: true,
          });
          const committed = yield* svc.commitPlan({ projectRoot: repoRoot, draft });

          const execResult = yield* svc.startExecution({
            projectRoot: repoRoot,
            runId: committed.run.id,
            runnerKind: "mock_replay",
            baseBranch: "main",
            awaitCompletion: true,
          });

          expect(execResult.started).toBe(true);
          expect(execResult.run.status).toBe("completed");
          expect(execResult.run.integration_branch).toMatch(/^bates\/integrate\//);

          const snapshot = yield* svc.getSnapshot(repoRoot);
          expect(snapshot.counts.done).toBe(draft.cards.length);
          expect(snapshot.cards.every((c) => c.column === "done")).toBe(true);
          expect(snapshot.cards.every((c) => c.latest_verification?.status === "passed")).toBe(
            true,
          );
          expect(snapshot.integration_queue.length).toBeGreaterThanOrEqual(1);
          expect(snapshot.integration_queue.every((e) => e.status === "merged")).toBe(true);
          expect(capturedEvents.some((e) => e._tag === "orchestrator.worker_output")).toBe(true);
          expect(capturedEvents.some((e) => e._tag === "orchestrator.verification_updated")).toBe(
            true,
          );
          expect(capturedEvents.some((e) => e._tag === "orchestrator.integration_updated")).toBe(
            true,
          );

          // Assert main branch was NEVER mutated.
          const afterMainSha = yield* Effect.promise(() => runGit(repoRoot, ["rev-parse", "main"]));
          expect(afterMainSha).toBe(mainSha);

          // Assert the staged integration branch exists with merged commits.
          const integrationBranch = execResult.run.integration_branch!;
          const integrationSha = yield* Effect.promise(() =>
            runGit(repoRoot, ["rev-parse", integrationBranch]),
          );
          expect(integrationSha).not.toBe(mainSha);

          yield* Fiber.interrupt(eventFiber).pipe(Effect.ignore);
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const layerHttpTestDeps = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "bates-http-test-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

it.layer(layerHttpTestDeps)("BatesHttpRoutes contract", (it) => {
  it.effect("enforces auth scopes and handles read + mutating /api/bates/* round-trips", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-http-repo-" });
      const { repoRoot } = yield* Effect.promise(() => initTempWorkspaceRepo(tmpDir));

      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const config = yield* ServerConfig.ServerConfig;
      const readSession = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
      const operateSession = yield* auth.issueSession({
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });

      const routeLayer = BatesHttpRoutes.layer.pipe(
        Layer.provide(
          BatesOrchestratorService.makeLayer({
            defaultProjectRoot: repoRoot,
            dbOptions: { readerWorker: false, writerWorker: false },
          }).pipe(Layer.provide(NodeServices.layer)),
        ),
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
      );

      const services = yield* Layer.build(
        HttpRouter.serve(routeLayer, {
          disableListenLog: true,
          disableLogger: false,
        }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
      );

      const client = Context.get(services, HttpClient.HttpClient);

      // 1. Unauthenticated requests are rejected (401).
      const unauthRes = yield* client.execute(HttpClientRequest.get("/api/bates/snapshot"));
      expect(unauthRes.status).toBe(401);

      // 2. Read-only token cannot call mutating planner/commit (403).
      const forbiddenRes = yield* client.execute(
        HttpClientRequest.post("/api/bates/planner/draft", {
          headers: {
            authorization: `Bearer ${readSession.token}`,
            "content-type": "application/json",
          },
          body: HttpBody.text(JSON.stringify({ goal: "Build api" }), "application/json"),
        }),
      );
      expect(forbiddenRes.status).toBe(403);

      // 3. Operate token can draft + commit + inspect snapshot/graph/events/decisions/releases.
      const draftRes = yield* client.execute(
        HttpClientRequest.post("/api/bates/planner/draft", {
          headers: {
            authorization: `Bearer ${operateSession.token}`,
            "content-type": "application/json",
          },
          body: HttpBody.text(
            JSON.stringify({
              projectRoot: repoRoot,
              goal: "1. Build server orchestrator endpoint\n2. Wire workspace UI",
              forceMultiStep: true,
            }),
            "application/json",
          ),
        }),
      );
      const draftBody = yield* draftRes.text;
      expect(draftRes.status, `draftRes failed: ${draftBody}`).toBe(200);
      const draftJson = JSON.parse(draftBody) as unknown;

      const commitRes = yield* client.execute(
        HttpClientRequest.post("/api/bates/planner/commit", {
          headers: {
            authorization: `Bearer ${operateSession.token}`,
            "content-type": "application/json",
          },
          body: HttpBody.text(
            JSON.stringify({ projectRoot: repoRoot, draft: draftJson }),
            "application/json",
          ),
        }),
      );
      expect(commitRes.status).toBe(200);
      const commitJson = (yield* commitRes.json) as {
        readonly run: { readonly id: string };
        readonly cards: ReadonlyArray<{ readonly id: string }>;
      };
      expect(commitJson.cards.length).toBeGreaterThanOrEqual(4);

      const snapRes = yield* client.execute(
        HttpClientRequest.get(`/api/bates/snapshot?project=${encodeURIComponent(repoRoot)}`, {
          headers: { authorization: `Bearer ${readSession.token}` },
        }),
      );
      expect(snapRes.status).toBe(200);

      const graphRes = yield* client.execute(
        HttpClientRequest.get(`/api/bates/graph?project=${encodeURIComponent(repoRoot)}`, {
          headers: { authorization: `Bearer ${readSession.token}` },
        }),
      );
      expect(graphRes.status).toBe(200);

      const pollEventsRes = yield* client.execute(
        HttpClientRequest.get(
          `/api/bates/events?mode=poll&project=${encodeURIComponent(repoRoot)}`,
          {
            headers: { authorization: `Bearer ${readSession.token}` },
          },
        ),
      );
      expect(pollEventsRes.status).toBe(200);

      const decisionsRes = yield* client.execute(
        HttpClientRequest.get(`/api/bates/decisions?project=${encodeURIComponent(repoRoot)}`, {
          headers: { authorization: `Bearer ${readSession.token}` },
        }),
      );
      expect(decisionsRes.status).toBe(200);

      const releasesRes = yield* client.execute(
        HttpClientRequest.get(`/api/bates/releases?project=${encodeURIComponent(repoRoot)}`, {
          headers: { authorization: `Bearer ${readSession.token}` },
        }),
      );
      expect(releasesRes.status).toBe(200);

      // 4. Pause + abort endpoints round-trip cleanly.
      const pauseRes = yield* client.execute(
        HttpClientRequest.post("/api/bates/orchestrator/pause", {
          headers: {
            authorization: `Bearer ${operateSession.token}`,
            "content-type": "application/json",
          },
          body: HttpBody.text(
            JSON.stringify({ projectRoot: repoRoot, runId: commitJson.run.id }),
            "application/json",
          ),
        }),
      );
      expect(pauseRes.status).toBe(200);

      const abortRes = yield* client.execute(
        HttpClientRequest.post("/api/bates/orchestrator/abort", {
          headers: {
            authorization: `Bearer ${operateSession.token}`,
            "content-type": "application/json",
          },
          body: HttpBody.text(
            JSON.stringify({ projectRoot: repoRoot, cardId: commitJson.cards[0]!.id }),
            "application/json",
          ),
        }),
      );
      expect(abortRes.status).toBe(200);

      // 5. Missing decision returns 404.
      const missingDecRes = yield* client.execute(
        HttpClientRequest.post("/api/bates/decisions/dec_missing/decide", {
          headers: {
            authorization: `Bearer ${operateSession.token}`,
            "content-type": "application/json",
          },
          body: HttpBody.text(
            JSON.stringify({ projectRoot: repoRoot, action: "retire" }),
            "application/json",
          ),
        }),
      );
      expect(missingDecRes.status).toBe(404);
    }),
  );
});
