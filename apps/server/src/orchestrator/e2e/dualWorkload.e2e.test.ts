// oxlint-disable-next-line effecttsgo/node-builtin-import -- verifies SHA-256 artifact digests on disk
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads generated artifact report files from disk
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- resolves artifact storage paths
import * as NodePath from "node:path";

import * as NodeCryptoSvc from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CAVEMAN_MICRO_PROMPT,
  DEFAULT_CATEGORY_CATALOG,
  PONYTAIL_LADDER_DIRECTIVE,
} from "@t3tools/bates-orchestrator";
import {
  AuthOrchestrationReadScope,
  type BatesBoardSnapshot,
  type BatesCategorySlug,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { BATES_MIGRATIONS } from "../../persistence/bates/BatesMigrations.ts";
import { BatesProjectDatabase } from "../../persistence/bates/BatesProjectDatabase.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { BatesHttpRoutes, BatesOrchestratorService } from "../index.ts";
import { buildManualPlanDraft, initTempE2ERepo, runGit, writeScopedFile } from "./e2eFixtures.ts";

const BatesGraphResponseSchema = Schema.Struct({
  project_path: Schema.String,
  cards: Schema.Array(Schema.Unknown),
  dependencies: Schema.Array(
    Schema.Struct({
      card_id: Schema.String,
      depends_on_id: Schema.String,
    }),
  ),
  active_runs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
    }),
  ),
});
const decodeGraphResponse = Schema.decodeUnknownEffect(BatesGraphResponseSchema);

const layerHttpDeps = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "bates-e2e-http-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoSvc.layer)),
    ),
  ),
);

it.layer(layerHttpDeps)("Dual-Workload & SQLite/HTTP E2E", (it) => {
  it.effect(
    "executes mixed code + research/docs DAG, enforces ponytail only on code categories, verifies SHA-256 artifact and Git commit receipts, passes PRAGMA integrity_check + migrations 001-007, and serves accurate HTTP snapshot/graph",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-e2e-dual-" });
        const { repoRoot, mainSha } = yield* Effect.promise(() => initTempE2ERepo(tmpDir));

        const promptsByCategory = new Map<BatesCategorySlug, string>();
        let tempIdMap: Record<string, string> = {};

        const orchestratorLayer = BatesOrchestratorService.makeLayer({
          defaultProjectRoot: repoRoot,
          dbOptions: { readerWorker: false, writerWorker: false },
          mockReplay: {
            scenario: (ctx) => {
              promptsByCategory.set(ctx.profile.slug, ctx.compiledPrompt.fullPrompt);

              if (ctx.profile.slug === "qa-verifier" || ctx.profile.slug === "unslop-reviewer") {
                return {
                  steps: [
                    {
                      _tag: "output",
                      stream: "stdout",
                      chunk: "Tests  5 passed (5)\nDuration 14ms\n",
                    },
                  ],
                  exitCode: 0,
                  summary: `Verified ${ctx.card.id}`,
                };
              }

              if (ctx.profile.slug === "researcher") {
                return {
                  steps: [
                    {
                      _tag: "output",
                      stream: "stdout",
                      chunk:
                        "Grounded findings:\n- packages/a/src/index.ts#L1\n- packages/b/src/index.ts#L1\n",
                    },
                  ],
                  exitCode: 0,
                  summary: "Read-only architecture grounding report",
                };
              }

              return Effect.gen(function* () {
                const relPath =
                  ctx.profile.slug === "coder" ? "packages/a/src/feature.ts" : "docs/RELEASE.md";
                yield* Effect.promise(() =>
                  writeScopedFile(ctx.cwd, relPath, `// deliverable by ${ctx.profile.slug}\n`),
                );
                return {
                  steps: [{ _tag: "output", stream: "stdout", chunk: `wrote ${relPath}\n` }],
                  exitCode: 0,
                  summary: `Delivered ${relPath}`,
                };
              });
            },
          },
        }).pipe(Layer.provide(NodeServices.layer));

        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const config = yield* ServerConfig.ServerConfig;
        const readSession = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });

        const routeLayer = BatesHttpRoutes.layer.pipe(
          Layer.provide(orchestratorLayer),
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
        );

        const httpServices = yield* Layer.build(
          HttpRouter.serve(routeLayer, {
            disableListenLog: true,
            disableLogger: false,
          }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        );

        const services = yield* Layer.build(orchestratorLayer);
        const svc = Context.get(services, BatesOrchestratorService);
        const client = Context.get(httpServices, HttpClient.HttpClient);

        const draft = buildManualPlanDraft({
          planId: "plan_dual_workload",
          title: "Dual Workload Research Code Docs",
          goal: "Run researcher -> coder -> docs-release DAG with distinct prompt/receipt contracts",
          projectRoot: repoRoot,
          maxConcurrency: 2,
          cards: [
            {
              tempId: "card_research",
              title: "Research module layout",
              description: "Inspect packages/a and packages/b read-only",
              priority: "P0",
              categorySlug: "researcher",
              department: "researcher",
              writeScope: [],
              dependsOn: [],
              verificationOracle: DEFAULT_CATEGORY_CATALOG.researcher.verification_oracle,
              rationale: "Non-code read-only research artifact",
            },
            {
              tempId: "card_code",
              title: "Implement feature in package A",
              description: "Create packages/a/src/feature.ts",
              priority: "P0",
              categorySlug: "coder",
              department: "coder",
              writeScope: ["packages/a/**"],
              dependsOn: ["card_research"],
              verificationOracle: DEFAULT_CATEGORY_CATALOG.coder.verification_oracle,
              rationale: "Code deliverable with Git receipt",
            },
            {
              tempId: "card_docs",
              title: "Update release notes",
              description: "Write docs/RELEASE.md",
              priority: "P1",
              categorySlug: "docs-release",
              department: "docs-release",
              writeScope: ["docs/**"],
              dependsOn: ["card_code"],
              verificationOracle: DEFAULT_CATEGORY_CATALOG["docs-release"].verification_oracle,
              rationale: "Non-code docs/release deliverable",
            },
          ],
        });

        const committed = yield* svc.commitPlan({
          projectRoot: repoRoot,
          draft,
          options: { baseBranch: "main" },
        });
        tempIdMap = committed.tempIdToCardId;

        const execResult = yield* svc.startExecution({
          projectRoot: repoRoot,
          runId: committed.run.id,
          runnerKind: "mock_replay",
          baseBranch: "main",
          awaitCompletion: true,
        });
        expect(execResult.started).toBe(true);
        expect(execResult.run.status).toBe("completed");

        const researchId = tempIdMap["card_research"]!;
        const codeId = tempIdMap["card_code"]!;
        const docsId = tempIdMap["card_docs"]!;

        // 1. Assert compiled prompt compression & ponytail injection rules.
        const coderPrompt = promptsByCategory.get("coder")!;
        const researcherPrompt = promptsByCategory.get("researcher")!;
        const docsPrompt = promptsByCategory.get("docs-release")!;

        expect(coderPrompt).toContain(CAVEMAN_MICRO_PROMPT);
        expect(coderPrompt).toContain(PONYTAIL_LADDER_DIRECTIVE);

        expect(researcherPrompt).toContain(CAVEMAN_MICRO_PROMPT);
        expect(researcherPrompt).not.toContain(PONYTAIL_LADDER_DIRECTIVE);
        expect(researcherPrompt.toLowerCase()).not.toContain("ponytail");

        expect(docsPrompt).toContain(CAVEMAN_MICRO_PROMPT);
        expect(docsPrompt).not.toContain(PONYTAIL_LADDER_DIRECTIVE);
        expect(docsPrompt.toLowerCase()).not.toContain("ponytail");

        // 2. Assert artifact receipt on researcher (disk file + SHA-256) and Git receipt on coder.
        const snap = yield* svc.getSnapshot(repoRoot);
        const cardsById = new Map(snap.cards.map((c) => [c.id, c]));

        const researchCard = cardsById.get(researchId)!;
        expect(researchCard.column).toBe("done");
        expect(researchCard.latest_verification?.oracle_kind).toBe("artifact");
        expect(researchCard.latest_verification?.status).toBe("passed");
        expect(researchCard.latest_receipt?.receipt_kind).toBe("artifact");
        if (researchCard.latest_receipt?.receipt_kind === "artifact") {
          const artDigest = researchCard.latest_receipt.artifacts[0]!;
          const diskBytes = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(repoRoot, artDigest.storage_path)),
          );
          const actualSha = NodeCrypto.createHash("sha256").update(diskBytes).digest("hex");
          expect(artDigest.sha256).toBe(actualSha);
          expect(artDigest.byte_size).toBe(diskBytes.byteLength);
        }
        // Researcher did not create an integration_queue entry (no Git code diff required).
        expect(snap.integration_queue.some((e) => e.card_id === researchId)).toBe(false);

        const codeCard = cardsById.get(codeId)!;
        expect(codeCard.column).toBe("done");
        expect(codeCard.latest_verification?.oracle_kind).toBe("composite");
        expect(codeCard.latest_receipt?.receipt_kind).toBe("git");
        if (codeCard.latest_receipt?.receipt_kind === "git") {
          const commitSha = codeCard.latest_receipt.commit_shas[0]!;
          const commitFiles = yield* Effect.promise(() =>
            runGit(repoRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", commitSha]),
          );
          expect(commitFiles).toContain("packages/a/src/feature.ts");
        }

        const docsCard = cardsById.get(docsId)!;
        expect(docsCard.column).toBe("done");

        const afterMainSha = yield* Effect.promise(() => runGit(repoRoot, ["rev-parse", "main"]));
        expect(afterMainSha).toBe(mainSha);

        // 3. Verify SQLite integrity & migrations 001-007 on the produced .bates/bates.db.
        const dbLayer = BatesProjectDatabase.layer.pipe(Layer.provide(NodeServices.layer));
        yield* Effect.gen(function* () {
          const dbSvc = yield* BatesProjectDatabase;
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const integrityRows = yield* sql<{ readonly integrity_check: string }>`
              PRAGMA integrity_check
            `;
            expect(integrityRows).toEqual([{ integrity_check: "ok" }]);

            const migrationRows = yield* sql<{ readonly id: string }>`
              SELECT id FROM schema_migrations ORDER BY id ASC
            `;
            expect(migrationRows.map((r) => r.id)).toEqual(BATES_MIGRATIONS.map((m) => m.id));
            expect(migrationRows.map((r) => r.id)).toHaveLength(7);
          }).pipe(
            Effect.provide(
              dbSvc.openProject(repoRoot, { readerWorker: false, writerWorker: false }),
            ),
          );
        }).pipe(Effect.provide(dbLayer));

        // 4. Verify BatesHttpRoutes GET /api/bates/snapshot and GET /api/bates/graph.
        const snapRes = yield* client.execute(
          HttpClientRequest.get(`/api/bates/snapshot?project=${encodeURIComponent(repoRoot)}`, {
            headers: { authorization: `Bearer ${readSession.token}` },
          }),
        );
        expect(snapRes.status).toBe(200);
        const httpSnapshot = (yield* snapRes.json) as BatesBoardSnapshot;
        expect(httpSnapshot.counts.done).toBe(3);
        expect(httpSnapshot.cards).toHaveLength(3);
        expect(
          httpSnapshot.active_runs.some(
            (r) => r.id === committed.run.id && r.status === "completed",
          ),
        ).toBe(true);

        const graphRes = yield* client.execute(
          HttpClientRequest.get(`/api/bates/graph?project=${encodeURIComponent(repoRoot)}`, {
            headers: { authorization: `Bearer ${readSession.token}` },
          }),
        );
        expect(graphRes.status).toBe(200);
        const httpGraph = yield* decodeGraphResponse(yield* graphRes.json);
        expect(httpGraph.cards).toHaveLength(3);
        expect(httpGraph.dependencies).toHaveLength(2);
        expect(httpGraph.dependencies).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ card_id: codeId, depends_on_id: researchId }),
            expect.objectContaining({ card_id: docsId, depends_on_id: codeId }),
          ]),
        );
        expect(
          httpGraph.active_runs.some((r) => r.id === committed.run.id && r.status === "completed"),
        ).toBe(true);
      }),
  );
});
