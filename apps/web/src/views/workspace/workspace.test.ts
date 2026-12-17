import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BatesBoardSnapshot } from "@t3tools/contracts/bates";
import type { DesktopBridge } from "@t3tools/contracts";
import {
  computeBatesColumnCounts,
  createBatesBoardStore,
} from "@t3tools/client-runtime/bates-board-store";

import {
  buildBatesAuthHeaders,
  resolveBatesDesktopLoopbackToken,
  subscribeBatesDesktopNavigation,
} from "./batesWorkspaceClient";

import {
  buildApprovedDraftPayload,
  buildDecisionsBoardPropsFromSnapshot,
  buildReleaseTrainPropsFromSnapshot,
  createInitialWorkspacePlannerState,
  deriveLiveWorkerSummary,
  evaluateBatesViewSlots,
  formatCompactTokenCount,
  formatCostUsd,
  reduceWorkspacePlannerState,
  type WorkspacePlanDraftPreview,
} from "./batesWorkspaceState";

const NOW = "2026-12-17T18:00:00.000Z";

function makeDraftPreview(): WorkspacePlanDraftPreview {
  return {
    planId: "plan_test_1",
    title: "Orchestrator Wave 4",
    goal: "Build orchestrator API and wire workspace UI",
    projectRoot: "/repo",
    threadId: "thread_1",
    intent: {
      mode: "multi_step",
      confidence: 0.92,
      reason: "Multi-layer backend + UI deliverable",
      signals: ["cross_layer_scope"],
    },
    maxConcurrency: 2,
    cards: [
      {
        tempId: "plan_impl_1",
        title: "Server routes",
        description: "Add HTTP routes",
        priority: "P0",
        categorySlug: "coder",
        department: "coder",
        writeScope: ["apps/server/src/orchestrator/**"],
        dependsOn: [],
        verificationOracle: {
          kind: "git_receipt",
          commands: ["vp test run apps/server/src/orchestrator"],
          require_fresh_verifier: true,
        },
        rationale: "Backend routes",
      },
      {
        tempId: "plan_impl_2",
        title: "Web views",
        description: "Wire 5 views in _chat.tsx",
        priority: "P1",
        categorySlug: "ui-designer",
        department: "ui-designer",
        writeScope: ["apps/web/src/views/**"],
        dependsOn: [],
        verificationOracle: {
          kind: "git_receipt",
          commands: ["vp test run apps/web/src/views/workspace"],
          require_fresh_verifier: true,
        },
        rationale: "Frontend wiring",
      },
      {
        tempId: "plan_qa_verifier",
        title: "QA Gate",
        description: "Verify all tests",
        priority: "P0",
        categorySlug: "qa-verifier",
        department: "qa-verifier",
        writeScope: [],
        dependsOn: ["plan_impl_1", "plan_impl_2"],
        verificationOracle: {
          kind: "command",
          commands: ["vp check"],
          require_fresh_verifier: true,
        },
        rationale: "Independent verification",
      },
    ],
    waves: [["plan_impl_1", "plan_impl_2"], ["plan_qa_verifier"]],
    createdAt: NOW,
  };
}

function makeSnapshot(): BatesBoardSnapshot {
  const cards = [
    {
      id: "card_1",
      title: "Server routes",
      description: "Build routes",
      column: "in_progress" as const,
      priority: "P0" as const,
      rank: "a0",
      department: "coder",
      category_slug: "coder" as const,
      write_scope: ["apps/server/src/orchestrator/**"],
      repo: "/repo",
      branch: "bates/card_1",
      worktree_path: "/repo/.bates/worktrees/card_1",
      pr_url: null,
      target_release: null,
      semver_bump: "none" as const,
      version: 1,
      reclaim_count: 0,
      max_reclaims: 3,
      tags: [],
      metadata_json: "{}",
      created_at: NOW,
      updated_at: NOW,
      kanvas_state: "doing" as const,
      blocked_by: [],
      blocks: ["card_2"],
      active_lease: null,
      latest_receipt: {
        receipt_kind: "git" as const,
        id: "rec_1",
        card_id: "card_1",
        agent_id: "coder-1",
        lease_token: 1,
        branch: "bates/card_1",
        commit_shas: ["abc1234"],
        diffstat: "1 file changed",
        test_command: "vp test run",
        test_exit_code: 0,
        test_output_tail: "4 passed",
        artifact_ids: [],
        verification_mode: "verified" as const,
        verification_details: null,
        verified_at: NOW,
        created_at: NOW,
      },
      notes_count: 0,
      latest_attempt: {
        id: "att_1",
        run_id: "run_1",
        card_id: "card_1",
        attempt_number: 1,
        category_slug: "coder" as const,
        agent_id: "coder-card1",
        session_id: "sess_1",
        lease_token: 1,
        provider_kind: "codex",
        model_tier: "cheap" as const,
        model_id: "gpt-6-luna",
        isolation_mode: "git_worktree" as const,
        worktree_path: "/repo/.bates/worktrees/card_1",
        branch: "bates/card_1",
        status: "running" as const,
        error_message: null,
        failure_trace: null,
        cost_usd: 0.0042,
        input_tokens: 1200,
        output_tokens: 350,
        started_at: NOW,
        ended_at: null,
        created_at: NOW,
      },
    },
    {
      id: "card_2",
      title: "QA Gate",
      description: "Verify run",
      column: "blocked" as const,
      priority: "P0" as const,
      rank: "a1",
      department: "qa-verifier",
      category_slug: "qa-verifier" as const,
      write_scope: [],
      repo: "/repo",
      branch: null,
      worktree_path: null,
      pr_url: null,
      target_release: null,
      semver_bump: "none" as const,
      version: 1,
      reclaim_count: 0,
      max_reclaims: 3,
      tags: [],
      metadata_json: "{}",
      created_at: NOW,
      updated_at: NOW,
      kanvas_state: "blocked" as const,
      blocked_by: ["card_1"],
      blocks: [],
      active_lease: null,
      notes_count: 0,
      latest_attempt: {
        id: "att_2",
        run_id: "run_1",
        card_id: "card_2",
        attempt_number: 1,
        category_slug: "qa-verifier" as const,
        agent_id: "qa-verifier-2",
        session_id: "sess_2",
        lease_token: 2,
        provider_kind: "codex",
        model_tier: "cheap" as const,
        model_id: "gpt-6-luna",
        isolation_mode: "read_only" as const,
        worktree_path: null,
        branch: null,
        status: "failed" as const,
        error_message: "Typecheck failed",
        failure_trace: "FULL LOSS-FREE TRACE:\nTS2322 at line 42",
        cost_usd: 0.0015,
        input_tokens: 500,
        output_tokens: 150,
        started_at: NOW,
        ended_at: NOW,
        created_at: NOW,
      },
    },
  ];

  return {
    project_path: "/repo",
    board_meta: null,
    counts: computeBatesColumnCounts(cards),
    groups: [],
    cards,
    dependencies: [{ card_id: "card_2", depends_on_id: "card_1", created_at: NOW }],
    departments: [],
    categories: [],
    agents: [],
    decisions: [
      {
        id: "dec_1",
        title: "Keep loops fail-closed",
        rationale: "Safety invariant",
        scope: "global",
        scope_target: null,
        rule_kind: "invariant",
        rule_key: "fail_closed",
        rule_value: "true",
        status: "proposed",
        conflicts_with_id: null,
        review_after: null,
        source_hash: null,
        proposed_by_actor_type: "agent",
        proposed_by_actor_id: "architect",
        approved_by: null,
        approved_at: null,
        version: 1,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    releases: [
      {
        id: "rel_1",
        version: "0.2.0",
        bump: "minor",
        theme: "Wave 4",
        status: "planned",
        changelog_md: "",
        confirmed_by: null,
        confirmed_at: null,
        tag_name: null,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    active_runs: [
      {
        id: "run_1",
        thread_id: "thread_1",
        plan_title: "Orchestrator Wave 4",
        goal: "Build and wire",
        status: "running",
        integration_branch: "bates/integrate/wave-4",
        base_branch: "main",
        max_concurrency: 2,
        budget_cap_usd: null,
        spent_usd: 0.0057,
        metadata_json: "{}",
        started_at: NOW,
        ended_at: null,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    integration_queue: [],
    ready_count: 0,
    latest_event_seq: 10,
    snapshot_at: NOW,
  };
}

describe("Bates workspace state & view slot wiring", () => {
  it("verifies all 6 views are wired with zero placeholder gaps", () => {
    const fullCoverage = evaluateBatesViewSlots({
      graph: "GraphView",
      board: "OpsBoard",
      decisions: "DecisionsBoard",
      releases: "ReleaseTrain",
      studio: "PixelStudio",
    });
    expect(fullCoverage.allWired).toBe(true);
    expect(fullCoverage.totalViews).toBe(6);
    expect(fullCoverage.wiredViews).toEqual([
      "workspace",
      "graph",
      "board",
      "decisions",
      "releases",
      "studio",
    ]);
    expect(fullCoverage.missingSlotViews).toEqual([]);

    const partialCoverage = evaluateBatesViewSlots({
      graph: "GraphView",
      board: "OpsBoard",
    });
    expect(partialCoverage.allWired).toBe(false);
    expect(partialCoverage.missingSlotViews).toEqual(["decisions", "releases", "studio"]);
  });

  it("reduces planner draft state, toggles/removes cards, and prunes dangling dependencies", () => {
    const draft = makeDraftPreview();
    let state = createInitialWorkspacePlannerState();
    state = reduceWorkspacePlannerState(state, { type: "open", initialGoal: draft.goal });
    expect(state.open).toBe(true);
    expect(state.goal).toBe(draft.goal);

    state = reduceWorkspacePlannerState(state, { type: "draft_started" });
    expect(state.status).toBe("drafting");

    state = reduceWorkspacePlannerState(state, { type: "draft_succeeded", draft });
    expect(state.status).toBe("ready");
    expect(state.draft?.cards).toHaveLength(3);

    // Toggle out plan_impl_2 and verify buildApprovedDraftPayload prunes it from QA dependsOn.
    state = reduceWorkspacePlannerState(state, { type: "toggle_card", tempId: "plan_impl_2" });
    const approved = buildApprovedDraftPayload(state.draft!, state.excludedTempIds);
    expect(approved.cards.map((c) => c.tempId)).toEqual(["plan_impl_1", "plan_qa_verifier"]);
    expect(approved.cards[1]?.dependsOn).toEqual(["plan_impl_1"]);
    expect(approved.waves).toEqual([["plan_impl_1"], ["plan_qa_verifier"]]);

    // Remove card directly from draft.
    state = reduceWorkspacePlannerState(state, { type: "remove_card", tempId: "plan_impl_1" });
    expect(state.draft?.cards.map((c) => c.tempId)).toEqual(["plan_impl_2", "plan_qa_verifier"]);

    state = reduceWorkspacePlannerState(state, { type: "commit_started" });
    expect(state.status).toBe("committing");

    state = reduceWorkspacePlannerState(state, { type: "commit_succeeded", runId: "run_abc" });
    expect(state.status).toBe("committed");
    expect(state.lastCommittedRunId).toBe("run_abc");
  });

  it("derives live worker rows, token telemetry, lossless failure logs, and view prop mappings", () => {
    const snapshot = makeSnapshot();
    const summary = deriveLiveWorkerSummary(snapshot, {
      att_1: [
        {
          runId: "run_1",
          attemptId: "att_1",
          cardId: "card_1",
          stream: "stdout",
          chunk: "compiling...\n",
          emittedAt: NOW,
        },
      ],
    });

    expect(summary.activeRun?.id).toBe("run_1");
    expect(summary.activeCount).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(summary.totalInputTokens).toBe(1700);
    expect(summary.totalOutputTokens).toBe(500);
    expect(summary.totalCostUsd).toBeCloseTo(0.0057, 6);
    expect(summary.rows[0]?.attemptId).toBe("att_1");
    expect(summary.rows[0]?.outputChunks).toHaveLength(1);
    expect(summary.rows[1]?.failureTrace).toContain("FULL LOSS-FREE TRACE");

    expect(formatCompactTokenCount(1700)).toBe("1.7k");
    expect(formatCostUsd(0.0057)).toBe("$0.0057");
    expect(formatCostUsd(1.25)).toBe("$1.25");

    const decisionsProps = buildDecisionsBoardPropsFromSnapshot(snapshot);
    expect(decisionsProps.decisions).toHaveLength(1);

    const releaseProps = buildReleaseTrainPropsFromSnapshot(snapshot);
    expect(releaseProps.releases).toHaveLength(1);
    expect(releaseProps.cards).toHaveLength(2);
    expect(releaseProps.receiptsByCardId.get("card_1")).toHaveLength(1);
  });
});

describe("batesWorkspaceClient desktop loopback auth & navigation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the desktop loopback bearer token when loopbackOnly is true and fails closed otherwise", async () => {
    vi.stubGlobal("window", {
      desktopBridge: {
        getBatesLocalAuthContext: vi.fn(async () => ({
          token: "bates-loopback-token",
          loopbackOnly: true,
          baseUrl: "http://127.0.0.1:3773",
        })),
        getLocalEnvironmentBearerToken: vi.fn(async () => "fallback-token"),
      } as unknown as DesktopBridge,
    });

    expect(await resolveBatesDesktopLoopbackToken()).toBe("bates-loopback-token");
    expect(await buildBatesAuthHeaders(true)).toEqual({
      "content-type": "application/json",
      authorization: "Bearer bates-loopback-token",
    });

    // Non-loopback exposure suppresses local token completely.
    vi.stubGlobal("window", {
      desktopBridge: {
        getBatesLocalAuthContext: vi.fn(async () => ({
          token: null,
          loopbackOnly: false,
          baseUrl: "http://192.168.1.5:3773",
        })),
        getLocalEnvironmentBearerToken: vi.fn(async () => "fallback-token"),
      } as unknown as DesktopBridge,
    });

    expect(await resolveBatesDesktopLoopbackToken()).toBeNull();
    expect(await buildBatesAuthHeaders(false)).toEqual({});
  });

  it("preserves browser same-origin behavior without desktopBridge", async () => {
    vi.stubGlobal("window", {});
    expect(await resolveBatesDesktopLoopbackToken()).toBeNull();
    expect(await buildBatesAuthHeaders(true)).toEqual({
      "content-type": "application/json",
    });
  });

  it("subscribes to desktop onBatesNavigateView and updates store activeView", () => {
    const store = createBatesBoardStore();
    let capturedListener:
      | ((view: "workspace" | "graph" | "board" | "decisions" | "releases" | "studio") => void)
      | null = null;
    const unsubscribeSpy = vi.fn();

    vi.stubGlobal("window", {
      desktopBridge: {
        onBatesNavigateView: vi.fn((listener) => {
          capturedListener = listener;
          return unsubscribeSpy;
        }),
      } as unknown as DesktopBridge,
    });

    const unsubscribe = subscribeBatesDesktopNavigation(store);
    expect(capturedListener).not.toBeNull();

    capturedListener!("studio");
    expect(store.getState().activeView).toBe("studio");

    capturedListener!("decisions");
    expect(store.getState().activeView).toBe("decisions");

    unsubscribe();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
  });
});
