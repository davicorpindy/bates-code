import { describe, expect, it } from "@effect/vitest";
import type { BatesLease, BatesOrchestratorRun, BatesRunAttempt } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DEFAULT_CATEGORY_CATALOG } from "../categories/index.ts";
import {
  createMockReplayController,
  type MockReplayAdapterOptions,
  WorkerRuntime,
} from "../runtime/index.ts";
import {
  DagScheduler,
  doWriteScopesOverlap,
  partitionWriteScopeFrontier,
  planNextAttempt,
  reconcileInFlightRuns,
  type SchedulerCardInput,
  type SchedulerDepartmentInput,
  selectDispatchableFrontier,
} from "./index.ts";

const NOW = "2026-12-17T17:00:00.000Z";
const PAST = "2026-12-17T16:00:00.000Z";
const FUTURE = "2026-12-17T18:00:00.000Z";

function makeCard(
  overrides: Partial<SchedulerCardInput> & Pick<SchedulerCardInput, "id">,
): SchedulerCardInput {
  return {
    id: overrides.id,
    title: overrides.title ?? `Card ${overrides.id}`,
    description: overrides.description ?? `Implement ${overrides.id}`,
    column: overrides.column ?? "ready",
    priority: overrides.priority ?? "P1",
    rank: overrides.rank ?? "0001",
    department: overrides.department ?? null,
    category_slug: overrides.category_slug ?? "coder",
    write_scope: overrides.write_scope ?? [],
    branch: overrides.branch ?? `feat/${overrides.id}`,
    worktree_path: overrides.worktree_path ?? `/tmp/wt/${overrides.id}`,
    display_id: overrides.display_id ?? overrides.id.toUpperCase(),
    waiting_for_human: overrides.waiting_for_human ?? false,
    created_at: overrides.created_at ?? NOW,
  };
}

function makeRun(overrides: Partial<BatesOrchestratorRun> = {}): BatesOrchestratorRun {
  return {
    id: "run_001",
    thread_id: "thread_001",
    plan_title: "Wave 3 Scheduler Plan",
    goal: "Execute ready cards",
    status: "running",
    integration_branch: "bates/integrate/wave3",
    base_branch: "main",
    max_concurrency: 10,
    budget_cap_usd: 50,
    spent_usd: 0,
    metadata_json: "{}",
    started_at: NOW,
    ended_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeAttempt(
  overrides: Partial<BatesRunAttempt> & Pick<BatesRunAttempt, "id" | "card_id" | "attempt_number">,
): BatesRunAttempt {
  return {
    id: overrides.id,
    run_id: overrides.run_id ?? "run_001",
    card_id: overrides.card_id,
    attempt_number: overrides.attempt_number,
    category_slug: overrides.category_slug ?? "coder",
    agent_id: overrides.agent_id ?? `coder-${overrides.card_id}`,
    session_id: overrides.session_id ?? `sess_${overrides.id}`,
    lease_token: overrides.lease_token ?? 1,
    provider_kind: overrides.provider_kind ?? "mock_replay",
    model_tier: overrides.model_tier ?? "cheap",
    model_id: overrides.model_id ?? "mock-cheap",
    isolation_mode: overrides.isolation_mode ?? "git_worktree",
    worktree_path: overrides.worktree_path ?? `/tmp/wt/${overrides.card_id}`,
    branch: overrides.branch ?? `feat/${overrides.card_id}`,
    status: overrides.status ?? "running",
    error_message: overrides.error_message ?? null,
    failure_trace: overrides.failure_trace ?? null,
    cost_usd: overrides.cost_usd ?? 0,
    input_tokens: overrides.input_tokens ?? 0,
    output_tokens: overrides.output_tokens ?? 0,
    started_at: overrides.started_at ?? NOW,
    ended_at: overrides.ended_at ?? null,
    created_at: overrides.created_at ?? NOW,
  };
}

function makeLease(
  overrides: Partial<BatesLease> & Pick<BatesLease, "id" | "card_id">,
): BatesLease {
  return {
    id: overrides.id,
    card_id: overrides.card_id,
    agent_id: overrides.agent_id ?? `coder-${overrides.card_id}`,
    session_id: overrides.session_id ?? `sess_${overrides.card_id}`,
    lease_token: overrides.lease_token ?? 1,
    lease_expires_at: overrides.lease_expires_at ?? FUTURE,
    last_heartbeat_at: overrides.last_heartbeat_at ?? NOW,
    latest_artifact_id: overrides.latest_artifact_id ?? null,
    status: overrides.status ?? "active",
    created_at: overrides.created_at ?? NOW,
  };
}

function makeTestLayer(mockOptions: MockReplayAdapterOptions = {}) {
  const controller = createMockReplayController(mockOptions);
  const runtimeLayer = WorkerRuntime.make({ adapters: [controller.adapter] });
  const schedulerLayer = DagScheduler.layer.pipe(Layer.provide(runtimeLayer));
  return {
    controller,
    layer: Layer.mergeAll(runtimeLayer, schedulerLayer),
  };
}

describe("writeScopeLock", () => {
  it("detects glob intersections and disjointness accurately", () => {
    expect(doWriteScopesOverlap(["packages/a/**"], ["packages/b/**"])).toBe(false);
    expect(doWriteScopesOverlap(["packages/a/**"], ["packages/a/src/index.ts"])).toBe(true);
    expect(doWriteScopesOverlap(["packages/a/*.ts"], ["packages/a/foo.*"])).toBe(true);
    expect(doWriteScopesOverlap(["packages/a/{x,y}.ts"], ["packages/a/y.ts"])).toBe(true);
    expect(doWriteScopesOverlap(["packages/a/{x,y}.ts"], ["packages/a/z.ts"])).toBe(false);
    expect(doWriteScopesOverlap(["packages/**", "!packages/b/**"], ["packages/b/**"])).toBe(false);
    expect(doWriteScopesOverlap([], ["packages/a/**"])).toBe(false);
    expect(doWriteScopesOverlap([], [])).toBe(false);
  });

  it("dispatches disjoint mutating and read-only cards concurrently while serializing overlaps", () => {
    const active = [
      makeCard({
        id: "active_1",
        column: "in_progress",
        write_scope: ["packages/core/src/**"],
      }),
    ];

    const candidates = [
      makeCard({ id: "ro_1", write_scope: [] }),
      makeCard({ id: "mut_overlap_active", write_scope: ["packages/core/src/dag.ts"] }),
      makeCard({ id: "mut_disjoint_1", write_scope: ["packages/web/src/**"] }),
      makeCard({ id: "mut_overlap_wave", write_scope: ["packages/web/src/App.tsx"] }),
      makeCard({ id: "ro_2", write_scope: [] }),
      makeCard({ id: "mut_disjoint_2", write_scope: ["packages/cli/src/**"] }),
    ];

    const selected = selectDispatchableFrontier(candidates, active);
    expect(selected.map((c) => c.id)).toEqual(["ro_1", "mut_disjoint_1", "ro_2", "mut_disjoint_2"]);

    const partition = partitionWriteScopeFrontier(candidates, active);
    expect(partition.deferred).toEqual([
      { card: candidates[1]!, conflictingCardIds: ["active_1"] },
      { card: candidates[3]!, conflictingCardIds: ["mut_disjoint_1"] },
    ]);
  });
});

describe("escalation (2-strike ladder)", () => {
  it("enforces cheap -> cheap (verbatim trace) -> pro -> pause_waiting_for_human", () => {
    const trace1 =
      "FAIL packages/foo.test.ts\n  AssertionError: expected 1 to equal 2\n  at line 42\n";
    const trace2 = "FAIL packages/foo.test.ts\n  TypeError: still broken\n  raw stderr preserved";

    const step1 = planNextAttempt({
      category: "coder",
      priorAttempts: [],
      budgetRemainingUsd: 10,
    });
    expect(step1).toEqual({
      action: "dispatch",
      attemptNumber: 1,
      modelTier: "cheap",
      failureTrace: null,
      escalated: false,
    });

    const step2 = planNextAttempt({
      category: "coder",
      priorAttempts: [
        { attempt_number: 1, model_tier: "cheap", status: "failed", failure_trace: trace1 },
      ],
      lastFailureTrace: trace1,
      budgetRemainingUsd: 9.5,
    });
    expect(step2).toEqual({
      action: "dispatch",
      attemptNumber: 2,
      modelTier: "cheap",
      failureTrace: trace1,
      escalated: false,
    });

    const step3 = planNextAttempt({
      category: "coder",
      priorAttempts: [
        { attempt_number: 1, model_tier: "cheap", status: "failed", failure_trace: trace1 },
        { attempt_number: 2, model_tier: "cheap", status: "failed", failure_trace: trace2 },
      ],
      lastFailureTrace: trace2,
      budgetRemainingUsd: 9,
    });
    expect(step3).toEqual({
      action: "dispatch",
      attemptNumber: 3,
      modelTier: "pro",
      failureTrace: trace2,
      escalated: true,
    });

    const step4 = planNextAttempt({
      category: "coder",
      priorAttempts: [
        { attempt_number: 1, model_tier: "cheap", status: "failed", failure_trace: trace1 },
        { attempt_number: 2, model_tier: "cheap", status: "escalated", failure_trace: trace2 },
        { attempt_number: 3, model_tier: "pro", status: "failed", failure_trace: "pro failed" },
      ],
      lastFailureTrace: "pro failed",
      budgetRemainingUsd: 5,
    });
    expect(step4.action).toBe("pause_waiting_for_human");
    if (step4.action === "pause_waiting_for_human") {
      expect(step4.reasonCode).toBe("escalation_exhausted");
    }
  });

  it("pauses for human immediately on budget exhaustion", () => {
    const plan = planNextAttempt({
      category: "coder",
      priorAttempts: [],
      budgetRemainingUsd: 0,
    });
    expect(plan.action).toBe("pause_waiting_for_human");
    if (plan.action === "pause_waiting_for_human") {
      expect(plan.reasonCode).toBe("budget_exhausted");
    }
  });
});

describe("reconciler", () => {
  it("marks orphaned in-flight attempts/runs as uncertain and releases expired leases", () => {
    const runOrphaned = makeRun({ id: "run_orphan", status: "running" });
    const runHealthy = makeRun({ id: "run_healthy", status: "running" });

    const attOrphan = makeAttempt({
      id: "att_orphan",
      run_id: "run_orphan",
      card_id: "c_orphan",
      attempt_number: 1,
      session_id: "sess_dead",
      status: "running",
    });
    const attLive = makeAttempt({
      id: "att_live",
      run_id: "run_healthy",
      card_id: "c_live",
      attempt_number: 1,
      session_id: "sess_alive",
      status: "running",
    });

    const expiredLease = makeLease({
      id: "lease_expired",
      card_id: "c_orphan",
      session_id: "sess_dead",
      lease_token: 4,
      lease_expires_at: PAST,
    });
    const activeLease = makeLease({
      id: "lease_live",
      card_id: "c_live",
      session_id: "sess_alive",
      lease_token: 5,
      lease_expires_at: FUTURE,
    });

    const report = reconcileInFlightRuns(
      [runOrphaned, runHealthy],
      [attOrphan, attLive],
      [expiredLease, activeLease],
      { nowIso: NOW, liveSessionIds: new Set(["sess_alive"]) },
    );

    expect(report.uncertainRunIds).toEqual(["run_orphan"]);
    expect(report.uncertainAttemptIds).toEqual(["att_orphan"]);
    expect(report.uncertainCardIds).toEqual(["c_orphan"]);
    expect(report.runs.find((r) => r.id === "run_orphan")?.status).toBe("uncertain");
    expect(report.runs.find((r) => r.id === "run_healthy")?.status).toBe("running");
    expect(report.attempts.find((a) => a.id === "att_orphan")?.status).toBe("uncertain");
    expect(report.attempts.find((a) => a.id === "att_live")?.status).toBe("running");
    expect(report.releasedLeases).toHaveLength(1);
    expect(report.releasedLeases[0]?.leaseId).toBe("lease_expired");
    expect(report.leases.find((l) => l.id === "lease_expired")?.status).toBe("released");
    expect(report.leases.find((l) => l.id === "lease_live")?.status).toBe("active");
    expect(report.blockedCardIds.has("c_orphan")).toBe(true);
    expect(report.blockedCardIds.has("c_live")).toBe(true);
  });
});

describe("DagScheduler", () => {
  it.effect(
    "fans out disjoint write_scope cards concurrently and auto-serializes overlapping scopes",
    () => {
      const { layer } = makeTestLayer();
      return Effect.gen(function* () {
        const scheduler = yield* DagScheduler;

        const cards = [
          makeCard({
            id: "c_done",
            column: "done",
            write_scope: ["packages/contracts/**"],
          }),
          makeCard({
            id: "c_a",
            priority: "P0",
            rank: "0001",
            write_scope: ["packages/orchestrator/src/scheduler/**"],
          }),
          makeCard({
            id: "c_b_overlap",
            priority: "P0",
            rank: "0002",
            write_scope: ["packages/orchestrator/src/scheduler/dagScheduler.ts"],
          }),
          makeCard({
            id: "c_c_disjoint",
            priority: "P1",
            rank: "0003",
            write_scope: ["packages/web/src/**"],
          }),
          makeCard({
            id: "c_d_dep_blocked",
            priority: "P0",
            rank: "0004",
            write_scope: ["packages/cli/src/**"],
          }),
        ];

        const wave = yield* scheduler.scheduleNextWave({
          run: makeRun({ max_concurrency: 8 }),
          cards,
          dependencies: [
            { card_id: "c_a", depends_on_id: "c_done" },
            { card_id: "c_d_dep_blocked", depends_on_id: "c_c_disjoint" },
          ],
          defaultCwd: "/tmp/wt",
          runnerKind: "mock_replay",
        });

        expect(wave.dispatched.map((d) => d.attempt.card_id)).toEqual(["c_a", "c_c_disjoint"]);
        expect(wave.skipped).toEqual([
          {
            cardId: "c_b_overlap",
            reason: "write_scope_overlap",
            detail: "Card 'c_b_overlap' write_scope overlaps an active or already-scheduled card",
          },
        ]);

        const results = yield* Effect.forEach(wave.dispatched, (d) => d.handle.await);
        expect(results.every((r) => r.status === "succeeded")).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "allows unlimited read-only fan-out (wip_limit = 0) and enforces department/category WIP & budget caps",
    () => {
      const { layer } = makeTestLayer();
      return Effect.gen(function* () {
        const scheduler = yield* DagScheduler;

        const roCards = Array.from({ length: 6 }, (_, idx) =>
          makeCard({
            id: `ro_${idx + 1}`,
            category_slug: "researcher",
            department: "dept_research",
            write_scope: [],
          }),
        );
        const roDepts: ReadonlyArray<SchedulerDepartmentInput> = [
          { id: "dept_research", wip_limit: 0, budget_cap_usd: 20 },
        ];

        const roWave = yield* scheduler.scheduleNextWave({
          run: makeRun({ max_concurrency: 10 }),
          cards: roCards,
          dependencies: [],
          departments: roDepts,
          defaultCwd: "/tmp/wt",
          runnerKind: "mock_replay",
        });
        expect(roWave.dispatched).toHaveLength(6);
        yield* Effect.forEach(roWave.dispatched, (d) => d.handle.await);

        // Now enforce department wip_limit = 2 and budget cap exhaustion
        const engDepts: ReadonlyArray<SchedulerDepartmentInput> = [
          { id: "dept_eng", wip_limit: 2, budget_cap_usd: 5 },
          { id: "dept_broke", wip_limit: 4, budget_cap_usd: 1 },
        ];
        const engCards = [
          makeCard({
            id: "eng_1",
            department: "dept_eng",
            write_scope: ["packages/p1/**"],
          }),
          makeCard({
            id: "eng_2",
            department: "dept_eng",
            write_scope: ["packages/p2/**"],
          }),
          makeCard({
            id: "eng_3",
            department: "dept_eng",
            write_scope: ["packages/p3/**"],
          }),
          makeCard({
            id: "broke_1",
            department: "dept_broke",
            write_scope: ["packages/p4/**"],
          }),
        ];

        const priorSpentAttempt = makeAttempt({
          id: "att_prior_broke",
          card_id: "broke_1",
          attempt_number: 1,
          status: "failed",
          cost_usd: 1.25,
        });

        const engWave = yield* scheduler.scheduleNextWave({
          run: makeRun({ max_concurrency: 10 }),
          cards: engCards,
          dependencies: [],
          attempts: [priorSpentAttempt],
          departments: engDepts,
          defaultCwd: "/tmp/wt",
          runnerKind: "mock_replay",
        });

        expect(engWave.dispatched.map((d) => d.attempt.card_id)).toEqual(["eng_1", "eng_2"]);
        expect(engWave.skipped).toContainEqual({
          cardId: "eng_3",
          reason: "department_wip_limit",
          detail: "Department 'dept_eng' WIP limit (2) reached",
        });
        expect(engWave.pausedForHuman).toHaveLength(1);
        expect(engWave.pausedForHuman[0]?.cardId).toBe("broke_1");
        expect(engWave.pausedForHuman[0]?.reasonCode).toBe("budget_exhausted");

        yield* Effect.forEach(engWave.dispatched, (d) => d.handle.await);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "executes full 2-strike escalation ladder (cheap -> cheap + verbatim trace -> pro -> waiting_for_human)",
    () => {
      const verbatimErr = "ERROR: Typecheck failed at src/foo.ts:12\n  exact stderr output";
      const capturedPrompts: Array<string> = [];
      const { layer } = makeTestLayer({
        scenario: (ctx) => {
          capturedPrompts.push(ctx.compiledPrompt.fullPrompt);
          return {
            steps: [{ _tag: "output", stream: "stdout", chunk: verbatimErr }],
            exitCode: 1,
            summary: `failed attempt ${ctx.attemptNumber}`,
            outputText: verbatimErr,
            costUsd: 0.5,
          };
        },
      });

      return Effect.gen(function* () {
        const scheduler = yield* DagScheduler;
        const card = makeCard({
          id: "c_escalate",
          category_slug: "coder",
          write_scope: ["packages/escalate/**"],
        });
        let run = makeRun({ budget_cap_usd: 20, spent_usd: 0 });
        const attempts: Array<BatesRunAttempt> = [];

        // Attempt 1 (cheap)
        const wave1 = yield* scheduler.scheduleNextWave({
          run,
          cards: [card],
          dependencies: [],
          attempts,
          defaultCwd: "/tmp/wt",
          runnerKind: "mock_replay",
        });
        expect(wave1.dispatched).toHaveLength(1);
        const d1 = wave1.dispatched[0]!;
        expect(d1.attempt.model_tier).toBe("cheap");
        const res1 = yield* d1.handle.await;
        const disp1 = yield* scheduler.handleAttemptResult({
          run,
          attempt: d1.attempt,
          result: res1,
          priorAttempts: attempts,
        });
        expect(disp1.action).toBe("retry");
        if (disp1.action === "retry") {
          expect(disp1.nextPlan.attemptNumber).toBe(2);
          expect(disp1.nextPlan.modelTier).toBe("cheap");
          expect(disp1.nextPlan.failureTrace).toBe(verbatimErr);
          expect(disp1.nextPlan.escalated).toBe(false);
        }
        attempts.push(disp1.attempt);
        run = disp1.run;

        // Attempt 2 (cheap retry with verbatim failure trace)
        const wave2 = yield* scheduler.scheduleNextWave({
          run,
          cards: [card],
          dependencies: [],
          attempts,
          defaultCwd: "/tmp/wt",
          runnerKind: "mock_replay",
        });
        expect(wave2.dispatched).toHaveLength(1);
        const d2 = wave2.dispatched[0]!;
        expect(d2.attempt.attempt_number).toBe(2);
        expect(d2.attempt.model_tier).toBe("cheap");
        expect(d2.attempt.failure_trace).toBe(verbatimErr);

        const res2 = yield* d2.handle.await;
        expect(capturedPrompts[1]).toContain(verbatimErr);
        const disp2 = yield* scheduler.handleAttemptResult({
          run,
          attempt: d2.attempt,
          result: res2,
          priorAttempts: attempts,
        });
        expect(disp2.action).toBe("retry");
        if (disp2.action === "retry") {
          expect(disp2.nextPlan.attemptNumber).toBe(3);
          expect(disp2.nextPlan.modelTier).toBe("pro");
          expect(disp2.nextPlan.escalated).toBe(true);
          expect(disp2.attempt.status).toBe("escalated");
        }
        attempts.push(disp2.attempt);
        run = disp2.run;

        // Attempt 3 (pro escalation)
        const wave3 = yield* scheduler.scheduleNextWave({
          run,
          cards: [card],
          dependencies: [],
          attempts,
          defaultCwd: "/tmp/wt",
          runnerKind: "mock_replay",
        });
        expect(wave3.dispatched).toHaveLength(1);
        const d3 = wave3.dispatched[0]!;
        expect(d3.attempt.attempt_number).toBe(3);
        expect(d3.attempt.model_tier).toBe("pro");

        const res3 = yield* d3.handle.await;
        const disp3 = yield* scheduler.handleAttemptResult({
          run,
          attempt: d3.attempt,
          result: res3,
          priorAttempts: attempts,
        });
        expect(disp3.action).toBe("pause_waiting_for_human");
        if (disp3.action === "pause_waiting_for_human") {
          expect(disp3.reasonCode).toBe("escalation_exhausted");
        }
        attempts.push(disp3.attempt);
        run = disp3.run;

        // Subsequent wave refuses to dispatch and emits pause_waiting_for_human
        const wave4 = yield* scheduler.scheduleNextWave({
          run,
          cards: [card],
          dependencies: [],
          attempts,
          defaultCwd: "/tmp/wt",
          runnerKind: "mock_replay",
        });
        expect(wave4.dispatched).toHaveLength(0);
        expect(wave4.pausedForHuman).toHaveLength(1);
        expect(wave4.pausedForHuman[0]?.reasonCode).toBe("escalation_exhausted");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "reconciles orphaned attempts on server restart without launching duplicate workers",
    () => {
      const { controller, layer } = makeTestLayer();
      return Effect.gen(function* () {
        const scheduler = yield* DagScheduler;

        const orphanCard = makeCard({
          id: "c_crash",
          column: "ready",
          write_scope: ["packages/crash/**"],
        });
        const otherReadyCard = makeCard({
          id: "c_other",
          column: "ready",
          write_scope: ["packages/other/**"],
        });

        const orphanAttempt = makeAttempt({
          id: "att_crash_1",
          card_id: "c_crash",
          attempt_number: 1,
          session_id: "sess_dead_worker",
          status: "running",
        });
        const expiredLease = makeLease({
          id: "lease_crash",
          card_id: "c_crash",
          session_id: "sess_dead_worker",
          lease_expires_at: PAST,
        });

        const wave = yield* scheduler.scheduleNextWave({
          run: makeRun({ status: "running" }),
          cards: [orphanCard, otherReadyCard],
          dependencies: [],
          attempts: [orphanAttempt],
          activeLeases: [expiredLease],
          categoryCatalog: DEFAULT_CATEGORY_CATALOG,
          defaultCwd: "/tmp/wt",
          runnerKind: "mock_replay",
          nowIso: NOW,
        });

        expect(wave.dispatched).toHaveLength(0);
        expect(controller.recordedContexts).toHaveLength(0);
        expect(wave.reconciliation.uncertainAttemptIds).toEqual(["att_crash_1"]);
        expect(wave.reconciliation.uncertainRunIds).toEqual(["run_001"]);
        expect(wave.reconciliation.releasedLeases).toHaveLength(1);
        expect(wave.reconciliation.blockedCardIds.has("c_crash")).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );
});
