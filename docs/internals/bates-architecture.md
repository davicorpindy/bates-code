# Bates Code Architecture Internals

Bates Code embeds the Bates agentic control plane directly inside the local Effect-TS server and Electron/web workbench while preserving strict module boundaries and fail-closed persistence.

## Dual-SQLite Topology

Bates Code separates workbench state from portable repository board state across two independent SQLite databases:

| Database             | Path                                       | Owner                                                                                        | Contents                                                                                                                                                           |
| -------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Workbench DB**     | `<baseDir>/{userdata\|dev}/statev2.sqlite` | `apps/server/src/persistence/Sqlite.ts` (`deriveServerPaths` in `apps/server/src/config.ts`) | Threads, orchestration v2 event log, settings, environment auth sessions, provider runtime state                                                                   |
| **Project Board DB** | `<projectRoot>/.bates/bates.db`            | [`BatesProjectDatabase`](../../apps/server/src/persistence/bates/BatesProjectDatabase.ts)    | Cards, DAG dependencies, CAS leases, monotonic fencing tokens, decisions, 4-tier receipts, releases, orchestrator runs, attempts, verifications, integration queue |

`BatesProjectDatabase` runs [`BatesMigrations.ts`](../../apps/server/src/persistence/bates/BatesMigrations.ts) migrations `001`–`007` using SQLite `WAL` mode and `STRICT` tables, creating a pre-migration backup whenever pending migrations are detected on a non-empty database.

## Effect v4 Services

Core orchestration and auth responsibilities are modeled as typed Effect `Context.Service` layers:

| Service                    | Identifier / Module                                                                                                                          | Responsibility                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BatesProjectDatabase`     | `t3/persistence/bates/BatesProjectDatabase` ([`BatesProjectDatabase.ts`](../../apps/server/src/persistence/bates/BatesProjectDatabase.ts))   | Opens `<projectRoot>/.bates/bates.db`, runs preflight backup, applies migrations `001`–`007`, provides scoped `SqlClient` layers                                        |
| `BatesStore`               | `@t3tools/bates-core/batesStore` ([`batesStore.ts`](../../packages/bates-core/src/batesStore.ts))                                            | Transactional board state machine: CAS card moves, monotonic lease fencing, DAG cycle rejection, `CARD_UPDATED_ACK_REQUIRED`, 4-tier receipt recording                  |
| `DagScheduler`             | `@t3tools/bates-orchestrator` ([`dagScheduler.ts`](../../packages/bates-orchestrator/src/scheduler/dagScheduler.ts))                         | Resolves ready DAG frontiers, enforces `writeScopeLock` disjoint parallelism, applies 2-strike escalation (`escalation.ts`), reconciles orphaned runs (`reconciler.ts`) |
| `VerificationGate`         | `@t3tools/bates-orchestrator` ([`verifierGate.ts`](../../packages/bates-orchestrator/src/verifier/verifierGate.ts))                          | Enforces non-self-certification (`SelfCertificationError`), `write_scope` compliance, artifact/Git receipt verification, and `lossless-on-failure` log filtering        |
| `WorktreePool`             | `@t3tools/bates-orchestrator` ([`worktreePool.ts`](../../packages/bates-orchestrator/src/git/worktreePool.ts))                               | Provisions, lists, cleans up, and scope-checks isolated Git worktrees under `.bates/worktrees/`                                                                         |
| `StagedIntegrationQueue`   | `@t3tools/bates-orchestrator` ([`stagedIntegrationQueue.ts`](../../packages/bates-orchestrator/src/git/stagedIntegrationQueue.ts))           | Serializes verified commits into `bates/integrate/<plan>` while blocking protected targets (`main`, `master`, `HEAD`, `refs/tags/*`) behind `OperatorGateError`         |
| `BatesOrchestratorService` | `t3/orchestrator/batesOrchestratorService` ([`batesOrchestratorService.ts`](../../apps/server/src/orchestrator/batesOrchestratorService.ts)) | Coordinates planning (`batesPlanner.ts`), run lifecycle, worker execution (`WorkerRuntime`), review/policy decisions, and SSE `PubSub` event streaming                  |
| `BatesHttpRoutes`          | [`batesHttpRoutes.ts`](../../apps/server/src/orchestrator/batesHttpRoutes.ts)                                                                | Exposes scoped `/api/bates/*` HTTP + SSE routes mounted in `apps/server/src/server.ts`                                                                                  |
| `BatesLocalAuth`           | `@t3tools/desktop/backend/BatesLocalToken/BatesLocalAuth` ([`BatesLocalToken.ts`](../../apps/desktop/src/backend/BatesLocalToken.ts))        | Manages `~/.bates/auth-token` (`0o600`) and fail-closed loopback auth context for the Electron desktop shell                                                            |

### HTTP & SSE Surface (`BatesHttpRoutes`)

Read routes require `AuthOrchestrationReadScope`; mutating routes require `AuthOrchestrationOperateScope`:

- `GET /api/bates/snapshot`, `GET /api/bates/graph`, `GET /api/bates/decisions`, `GET /api/bates/releases`
- `GET /api/bates/events` (SSE `BatesRpcEvent` stream, or `?mode=poll` JSON snapshot)
- `POST /api/bates/planner/draft`, `POST /api/bates/planner/commit`
- `POST /api/bates/orchestrator/start`, `POST /api/bates/orchestrator/pause`, `POST /api/bates/orchestrator/abort`
- `POST /api/bates/reviews/:cardId/decide`, `POST /api/bates/decisions/:decisionId/decide`

## `packages/bates-*` Package Boundaries

Each Bates package owns a single layer with acyclic workspace dependencies:

```text
@t3tools/contracts (shared wire schemas & Bates domain types)
   ├── @t3tools/bates-core          (BatesStore, DAG solver, fractional index, 4-tier receipt verifier)
   ├── @t3tools/bates-policy        (admission gates, AGENTS.md compiler, caveman/ponytail compressor, conflict detector)
   ├── @t3tools/bates-graph         (pure DAG layout, transitive reduction, done-stub folding, cubic curves)
   ├── @t3tools/bates-export        (deterministic MD/TOML/JSON export/import, board.json sync, HTML snapshot)
   ├── @t3tools/bates-release       (SemVer bump proposal, receipt-grounded changelog, dry-run/executor + operator gate)
   ├── @t3tools/bates-orchestrator  (7 categories + TOML overrides, WorkerRuntime, DagScheduler, VerificationGate, WorktreePool, StagedIntegrationQueue)
   ├── @t3tools/bates-mcp           (MCP tools/resources, pstack vendor loader, store adapter, project registry)
   └── @t3tools/bates-cli           (`bates` CLI commands and agent lifecycle verbs)
```

- **Shared UI state (`packages/client-runtime/src/bates`):** `BatesBoardStore` and `selectBatesShellBadges` drive the 6-tab shell (`BatesShellBar` / `BatesViewHost` in `apps/web/src/bates/`) and the six views (`apps/web/src/views/{workspace,graph,board,decisions,releases,studio}`) plus `apps/web/src/studio/` and `apps/web/src/components/dither/`.
- **Vendor isolation:** Upstream `vendor/pstack/**` and `vendor/compression/{caveman,ponytail}/**` remain verbatim and digest-verified at runtime by `packages/bates-mcp/src/pstack.ts` and `packages/bates-policy/src/compressionSkills.ts`.

## Related Documentation

- [Bates Code Orchestrator User Guide](../user/bates-orchestrator.md)
- [Base Architecture Overview](./01_architecture.md)
- [Documentation Index](../README.md)
