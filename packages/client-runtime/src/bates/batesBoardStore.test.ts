import { describe, expect, it, vi } from "vite-plus/test";
import type {
  BatesAgentIdentity,
  BatesBoardSnapshot,
  BatesCardView,
  BatesDecision,
  BatesEvent,
  BatesIntegrationQueueEntry,
  BatesOrchestratorRun,
  BatesRelease,
  BatesRunAttempt,
  BatesVerificationRecord,
} from "@t3tools/contracts/bates";

import {
  applyBatesRpcEvent,
  computeBatesColumnCounts,
  createBatesBoardStore,
  createInitialBatesBoardStoreState,
  selectBatesShellBadges,
  selectFilteredBatesCards,
} from "./batesBoardStore.ts";

const NOW = "2026-12-17T16:00:00.000Z";

function makeCard(overrides: Partial<BatesCardView> & { readonly id: string }): BatesCardView {
  return {
    title: `Card ${overrides.id}`,
    description: "Implement deliverable",
    column: "ready",
    priority: "P1",
    rank: "a0",
    department: "frontend",
    category_slug: "ui-designer",
    repo: "/Users/walter/Projects/bates-code",
    branch: null,
    worktree_path: null,
    pr_url: null,
    target_release: null,
    semver_bump: "none",
    version: 1,
    reclaim_count: 0,
    max_reclaims: 3,
    tags: [],
    metadata_json: "{}",
    created_at: NOW,
    updated_at: NOW,
    kanvas_state: "todo",
    blocked_by: [],
    blocks: [],
    active_lease: null,
    notes_count: 0,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<BatesDecision> & { readonly id: string }): BatesDecision {
  return {
    title: `Decision ${overrides.id}`,
    rationale: "Keep architecture clean",
    scope: "global",
    scope_target: null,
    rule_kind: "policy",
    rule_key: "key",
    rule_value: "value",
    status: "proposed",
    conflicts_with_id: null,
    review_after: null,
    source_hash: null,
    proposed_by_actor_type: "agent",
    proposed_by_actor_id: "architect-01",
    approved_by: null,
    approved_at: null,
    version: 1,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeSnapshot(overrides?: Partial<BatesBoardSnapshot>): BatesBoardSnapshot {
  const cards = overrides?.cards ?? [
    makeCard({ id: "card_1", display_id: "UI-01", column: "ready", priority: "P0" }),
    makeCard({
      id: "card_2",
      display_id: "UI-02",
      column: "in_progress",
      priority: "P1",
      department: "backend",
      unread_human_comments: 2,
    }),
    makeCard({
      id: "card_3",
      display_id: "UI-03",
      column: "blocked",
      priority: "P2",
      blocked_by: ["card_1"],
      derived_blocked: true,
    }),
  ];
  const decisions = overrides?.decisions ?? [makeDecision({ id: "dec_1", status: "proposed" })];
  const releases = overrides?.releases ?? [
    {
      id: "rel_1",
      version: "0.2.0",
      bump: "minor",
      theme: "Bates UI",
      status: "planned",
      changelog_md: "",
      confirmed_by: null,
      confirmed_at: null,
      tag_name: null,
      created_at: NOW,
      updated_at: NOW,
    } satisfies BatesRelease,
  ];
  const agents = overrides?.agents ?? [
    {
      id: "ui-designer-ui-01",
      display_name: "Jules",
      department_id: "frontend",
      seat_id: null,
      avatar_seed: "jules",
      avatar_config_json: "{}",
      status: "working",
      current_card_id: "card_2",
      latest_artifact_id: null,
      last_seen_at: NOW,
    } satisfies BatesAgentIdentity,
  ];
  return {
    project_path: "/Users/walter/Projects/bates-code",
    board_meta: null,
    counts: computeBatesColumnCounts(cards),
    groups: [],
    cards,
    dependencies: [{ card_id: "card_3", depends_on_id: "card_1", created_at: NOW }],
    departments: [],
    categories: [],
    agents,
    decisions,
    releases,
    active_runs: [],
    integration_queue: [],
    pending_feedback_cards: [
      {
        card_id: "card_2",
        title: "Card card_2",
        column: "in_progress",
        version: 1,
        unread_comment_count: 2,
        last_human_comment: "Check focus states",
        needs_agent_sync: true,
      },
    ],
    pending_decisions: [
      {
        id: "dec_1",
        version: 1,
        title: "Decision dec_1",
        scope: "global",
        scope_target: null,
        status: "proposed",
        rule_kind: "policy",
        rule_key: "key",
      },
    ],
    ready_count: 1,
    latest_event_seq: 12,
    snapshot_at: NOW,
    ...overrides,
  };
}

describe("batesBoardStore", () => {
  it("hydrates from board.snapshot and computes shell badge counts", () => {
    const store = createBatesBoardStore();
    expect(store.getState().activeView).toBe("workspace");
    expect(selectBatesShellBadges(store.getState()).activeCardsCount).toBe(0);

    const snapshot = makeSnapshot();
    store.setSnapshot(snapshot);

    expect(store.getState().snapshot).toEqual(snapshot);
    expect(store.getState().lastEventSeq).toBe(12);
    expect(selectBatesShellBadges(store.getState())).toEqual({
      activeCardsCount: 3,
      readyCount: 1,
      inProgressCount: 1,
      reviewCount: 0,
      blockedCount: 1,
      pendingDecisionsCount: 1,
      pendingReleasesCount: 1,
      activeAgentsCount: 1,
      pendingFeedbackCount: 1,
    });
  });

  it("reduces card.upserted, card.deleted, board.event, agent.updated, decision.updated, and release.updated", () => {
    const initial = applyBatesRpcEvent(createInitialBatesBoardStoreState(), {
      _tag: "board.snapshot",
      snapshot: makeSnapshot(),
    });

    const upsertedCard = makeCard({
      id: "card_4",
      display_id: "UI-04",
      column: "review",
      priority: "P0",
    });
    const afterUpsert = applyBatesRpcEvent(initial, {
      _tag: "card.upserted",
      card: upsertedCard,
    });
    expect(afterUpsert.snapshot?.cards).toHaveLength(4);
    expect(afterUpsert.snapshot?.counts.review).toBe(1);

    const afterDecision = applyBatesRpcEvent(afterUpsert, {
      _tag: "decision.updated",
      decision: makeDecision({ id: "dec_1", status: "active", version: 2 }),
    });
    expect(afterDecision.snapshot?.pending_decisions).toEqual([]);

    const afterAgent = applyBatesRpcEvent(afterDecision, {
      _tag: "agent.updated",
      agent: {
        id: "ui-designer-ui-01",
        display_name: "Jules",
        department_id: "frontend",
        seat_id: null,
        avatar_seed: "jules",
        avatar_config_json: "{}",
        status: "idle",
        current_card_id: null,
        latest_artifact_id: null,
        last_seen_at: NOW,
      },
    });
    expect(afterAgent.snapshot?.agents[0]?.status).toBe("idle");

    const afterRelease = applyBatesRpcEvent(afterAgent, {
      _tag: "release.updated",
      release: {
        id: "rel_1",
        version: "0.2.0",
        bump: "minor",
        theme: "Bates UI",
        status: "shipped",
        changelog_md: "## Notes",
        confirmed_by: "walter",
        confirmed_at: NOW,
        tag_name: "v0.2.0",
        created_at: NOW,
        updated_at: NOW,
      },
    });
    expect(selectBatesShellBadges(afterRelease).pendingReleasesCount).toBe(0);

    const event: BatesEvent = {
      seq: 19,
      id: "evt_19",
      event_type: "card.moved",
      entity_type: "card",
      entity_id: "card_4",
      actor_type: "agent",
      actor_id: "ui-designer-ui-01",
      agent_model: "flash",
      session_id: "s1",
      idempotency_key: null,
      before_json: null,
      after_json: null,
      payload_json: "{}",
      created_at: NOW,
    };
    const afterBoardEvent = applyBatesRpcEvent(afterRelease, {
      _tag: "board.event",
      event,
    });
    expect(afterBoardEvent.lastEventSeq).toBe(19);
    expect(afterBoardEvent.recentEvents).toHaveLength(1);

    const afterDelete = applyBatesRpcEvent(
      { ...afterBoardEvent, selectedCardId: "card_3" },
      { _tag: "card.deleted", card_id: "card_3", event_seq: 20 },
    );
    expect(afterDelete.selectedCardId).toBeNull();
    expect(afterDelete.snapshot?.cards.some((card) => card.id === "card_3")).toBe(false);
    expect(afterDelete.snapshot?.dependencies).toEqual([]);
    expect(afterDelete.lastEventSeq).toBe(20);
  });

  it("reduces orchestrator run, attempt, verification, integration, and worker output events", () => {
    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot());

    const run: BatesOrchestratorRun = {
      id: "run_1",
      thread_id: "thr_1",
      plan_title: "Wave 1",
      goal: "Ship shell",
      status: "running",
      integration_branch: "bates/integrate/wave-1",
      base_branch: "main",
      max_concurrency: 2,
      budget_cap_usd: 10,
      spent_usd: 1.5,
      metadata_json: "{}",
      started_at: NOW,
      ended_at: null,
      created_at: NOW,
      updated_at: NOW,
    };
    store.dispatchEvent({ _tag: "orchestrator.run_updated", run });
    expect(store.getState().snapshot?.active_runs).toHaveLength(1);

    const attempt: BatesRunAttempt = {
      id: "att_1",
      run_id: "run_1",
      card_id: "card_1",
      attempt_number: 1,
      category_slug: "ui-designer",
      agent_id: "ui-designer-ui-01",
      session_id: "sess_1",
      lease_token: 1,
      provider_kind: "codex",
      model_tier: "cheap",
      model_id: "flash",
      isolation_mode: "git_worktree",
      worktree_path: "/tmp/wt",
      branch: "feat/ui-01",
      status: "running",
      error_message: null,
      failure_trace: null,
      cost_usd: 0.1,
      input_tokens: 100,
      output_tokens: 200,
      started_at: NOW,
      ended_at: null,
      created_at: NOW,
    };
    store.dispatchEvent({ _tag: "orchestrator.attempt_updated", attempt });
    expect(store.getState().snapshot?.cards[0]?.latest_attempt?.id).toBe("att_1");

    const verification: BatesVerificationRecord = {
      id: "ver_1",
      run_id: "run_1",
      attempt_id: "att_1",
      card_id: "card_1",
      receipt_id: null,
      verifier_agent_id: "qa-01",
      verifier_session_id: "sess_qa",
      verifier_category: "qa-verifier",
      oracle_kind: "command_suite",
      status: "passed",
      command: "vp test run",
      exit_code: 0,
      summary: "All green",
      failure_trace: null,
      checked_artifacts: [],
      verified_at: NOW,
      created_at: NOW,
    };
    store.dispatchEvent({ _tag: "orchestrator.verification_updated", verification });
    expect(store.getState().snapshot?.cards[0]?.latest_verification?.status).toBe("passed");

    const entry: BatesIntegrationQueueEntry = {
      id: "int_1",
      run_id: "run_1",
      card_id: "card_1",
      attempt_id: "att_1",
      source_branch: "feat/ui-01",
      target_branch: "bates/integrate/wave-1",
      commit_sha: "abc123",
      queue_position: 0,
      status: "queued",
      merged_sha: null,
      conflict_files: [],
      error_message: null,
      enqueued_at: NOW,
      updated_at: NOW,
      merged_at: null,
    };
    store.dispatchEvent({ _tag: "orchestrator.integration_updated", entry });
    expect(store.getState().snapshot?.integration_queue).toHaveLength(1);

    store.dispatchEvent({
      _tag: "orchestrator.worker_output",
      run_id: "run_1",
      attempt_id: "att_1",
      card_id: "card_1",
      stream: "stdout",
      chunk: "vp test run passed",
      emitted_at: NOW,
    });
    expect(store.getState().workerOutputByAttemptId["att_1"]).toHaveLength(1);
  });

  it("supports optimistic card moves, rollback, confirmation, and server reconciliation", () => {
    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot());

    store.optimisticMoveCard("card_1", "in_progress");
    expect(store.getState().snapshot?.cards[0]?.column).toBe("in_progress");
    expect(store.getState().snapshot?.counts.ready).toBe(0);
    expect(store.getState().snapshot?.counts.in_progress).toBe(2);
    expect(store.getState().pendingCardTransitions["card_1"]?.previousColumn).toBe("ready");

    store.rollbackCardMove("card_1");
    expect(store.getState().snapshot?.cards[0]?.column).toBe("ready");
    expect(store.getState().snapshot?.counts.ready).toBe(1);
    expect(store.getState().pendingCardTransitions["card_1"]).toBeUndefined();

    store.optimisticMoveCard("card_1", "review");
    store.dispatchEvent({
      _tag: "card.upserted",
      card: makeCard({
        id: "card_1",
        display_id: "UI-01",
        column: "review",
        priority: "P0",
        version: 2,
      }),
    });
    expect(store.getState().pendingCardTransitions["card_1"]).toBeUndefined();
    expect(store.getState().snapshot?.cards[0]?.column).toBe("review");

    store.optimisticMoveCard("card_1", "done");
    store.confirmCardMove("card_1");
    expect(store.getState().pendingCardTransitions["card_1"]).toBeUndefined();
    expect(store.getState().snapshot?.cards[0]?.column).toBe("done");
  });

  it("supports optimistic card ack and rollback", () => {
    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot());

    store.optimisticAckCard("card_2", 1);
    expect(store.getState().acknowledgedCardVersions["card_2"]).toBe(1);
    expect(store.getState().snapshot?.cards[1]?.unread_human_comments).toBe(0);
    expect(store.getState().snapshot?.pending_feedback_cards?.[0]?.needs_agent_sync).toBe(false);

    store.rollbackCardAck("card_2");
    expect(store.getState().acknowledgedCardVersions["card_2"]).toBeUndefined();
    expect(store.getState().snapshot?.cards[1]?.unread_human_comments).toBe(2);
    expect(store.getState().snapshot?.pending_feedback_cards?.[0]?.needs_agent_sync).toBe(true);
  });

  it("filters cards by search, column, priority, department, blocked, and feedback flags", () => {
    const store = createBatesBoardStore();
    store.setSnapshot(makeSnapshot());

    store.setFilters({ search: "UI-02" });
    expect(selectFilteredBatesCards(store.getState()).map((card) => card.id)).toEqual(["card_2"]);

    store.resetFilters();
    store.setFilters({ priorities: ["P0"], columns: ["ready"] });
    expect(selectFilteredBatesCards(store.getState()).map((card) => card.id)).toEqual(["card_1"]);

    store.resetFilters();
    store.setFilters({ blockedOnly: true });
    expect(selectFilteredBatesCards(store.getState()).map((card) => card.id)).toEqual(["card_3"]);

    store.resetFilters();
    store.setFilters({ needsFeedbackOnly: true, department: "backend" });
    expect(selectFilteredBatesCards(store.getState()).map((card) => card.id)).toEqual(["card_2"]);
  });

  it("notifies subscribers on state changes, skips no-op transitions, and unsubscribes", () => {
    const store = createBatesBoardStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.setActiveView("workspace");
    expect(listener).not.toHaveBeenCalled();

    store.setActiveView("board");
    store.selectCard("card_1");
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.getState().activeView).toBe("board");
    expect(store.getState().selectedCardId).toBe("card_1");

    unsubscribe();
    store.setActiveView("studio");
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
