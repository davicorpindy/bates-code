import { describe, expect, it, vi } from "vite-plus/test";
import {
  computeBatesColumnCounts,
  createBatesBoardStore,
} from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesArtifactReceipt,
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategoryProfile,
  BatesDepartment,
  BatesGitReceipt,
} from "@t3tools/contracts/bates";

import {
  OPS_BOARD_COLUMNS,
  collectOpsBoardFilterOptions,
  computeBatchSelectionSummary,
  computeCategoryWipBadges,
  computeDepartmentWipBadges,
  computeLeaseCountdown,
  computeNextRankForColumn,
  executeOccBoardMove,
  filterOpsBoardCards,
  formatBoardReceiptSummary,
  getOpsBoardColumnCards,
  getWaitingCapacityForCard,
  groupCardsForOpsBoard,
  toggleMultiSelectCardIds,
} from "./opsBoardLogic";

const NOW = "2026-12-17T16:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function makeCard(overrides: Partial<BatesCardView> & { readonly id: string }): BatesCardView {
  return {
    title: `Card ${overrides.id}`,
    description: "Task description",
    column: "ready",
    priority: "P1",
    rank: "000010",
    department: "frontend",
    category_slug: "coder",
    write_scope: ["apps/web/src/views/board/**"],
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

function makeDepartment(
  overrides: Partial<BatesDepartment> & { readonly id: string },
): BatesDepartment {
  return {
    name: overrides.id.toUpperCase(),
    hue: "#2bb3a3",
    wip_limit: 2,
    model_policy_json: "{}",
    budget_cap_usd: null,
    room_zone_json: '{"x":0,"y":0,"width":4,"height":4}',
    created_at: NOW,
    ...overrides,
  };
}

function makeCategory(
  overrides: Partial<BatesCategoryProfile> & { readonly slug: BatesCategoryProfile["slug"] },
): BatesCategoryProfile {
  return {
    name: overrides.slug,
    description: "Category profile",
    hue: "#6fa8dc",
    pstack_skills: [],
    compression_style: "ponytail",
    isolation_mode: "git_worktree",
    verification_oracle: {
      kind: "git_receipt",
      commands: ["vp test run"],
      require_fresh_verifier: false,
    },
    default_model_tier: "cheap",
    wip_limit: 1,
    budget_cap_usd: null,
    room_zone: { x: 0, y: 0, width: 4, height: 4 },
    ...overrides,
  };
}

function makeSnapshot(cards: ReadonlyArray<BatesCardView>): BatesBoardSnapshot {
  return {
    project_path: "/Users/walter/Projects/bates-code",
    board_meta: null,
    counts: computeBatesColumnCounts(cards),
    groups: [
      {
        id: "grp_ui",
        name: "UI",
        prefix: "UI",
        color: null,
        position: 0,
        next_seq: 4,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    cards,
    dependencies: [],
    departments: [makeDepartment({ id: "frontend", name: "Frontend", wip_limit: 2 })],
    categories: [makeCategory({ slug: "coder", name: "Coder", wip_limit: 1 })],
    agents: [],
    decisions: [],
    releases: [],
    active_runs: [],
    integration_queue: [],
    pending_feedback_cards: [
      {
        card_id: "card_feedback",
        title: "Needs feedback",
        column: "review",
        version: 2,
        unread_comment_count: 1,
        last_human_comment: "Check spacing",
        needs_agent_sync: true,
      },
    ],
    ready_count: 1,
    latest_event_seq: 10,
    snapshot_at: NOW,
  };
}

describe("opsBoardLogic", () => {
  it("groups cards across 5 Kanban columns, combines blocked into ready, and keeps archived separate", () => {
    const cards = [
      makeCard({ id: "c_done", column: "done", rank: "000010" }),
      makeCard({ id: "c_arch", column: "archived", rank: "000010" }),
      makeCard({ id: "c_blk", column: "blocked", rank: "000005", blocked_by: ["c_prog"] }),
      makeCard({ id: "c_r2", column: "ready", rank: "000020", manual_order: 2 }),
      makeCard({ id: "c_r1", column: "ready", rank: "000030", manual_order: 1 }),
      makeCard({ id: "c_prop", column: "backlog", rank: "000010" }),
      makeCard({ id: "c_prog", column: "in_progress", rank: "000010" }),
      makeCard({ id: "c_rev", column: "review", rank: "000010" }),
    ];

    expect(OPS_BOARD_COLUMNS).toEqual(["backlog", "ready", "in_progress", "review", "done"]);
    const grouped = groupCardsForOpsBoard(cards);

    expect(getOpsBoardColumnCards(grouped, "backlog").map((c) => c.id)).toEqual(["c_prop"]);
    expect(getOpsBoardColumnCards(grouped, "ready").map((c) => c.id)).toEqual([
      "c_r1",
      "c_r2",
      "c_blk",
    ]);
    expect(getOpsBoardColumnCards(grouped, "in_progress").map((c) => c.id)).toEqual(["c_prog"]);
    expect(getOpsBoardColumnCards(grouped, "review").map((c) => c.id)).toEqual(["c_rev"]);
    expect(getOpsBoardColumnCards(grouped, "done").map((c) => c.id)).toEqual(["c_done"]);
    expect(grouped.archived.map((c) => c.id)).toEqual(["c_arch"]);
  });

  it("computes deterministic insertion ranks", () => {
    const col = [makeCard({ id: "a", rank: "000010" }), makeCard({ id: "b", rank: "000030" })];
    expect(computeNextRankForColumn([], 0)).toBe("000010");
    expect(computeNextRankForColumn(col, 0)).toBe("000005");
    expect(computeNextRankForColumn(col, 1)).toBe("000020");
    expect(computeNextRankForColumn(col, 2)).toBe("000040");
  });

  it("performs OCC optimistic moves via BatesBoardStore and rolls back on failure", async () => {
    const card = makeCard({ id: "card_1", column: "ready", version: 4 });
    const store = createBatesBoardStore({ snapshot: makeSnapshot([card]) });

    const commitSpy = vi.fn(async () => {});
    const okResult = await executeOccBoardMove({
      store,
      card,
      targetColumn: "in_progress",
      targetRank: "000020",
      onCommitMove: commitSpy,
    });

    expect(okResult).toEqual({
      ok: true,
      moved: true,
      payload: {
        cardId: "card_1",
        expectedVersion: 4,
        targetColumn: "in_progress",
        targetRank: "000020",
      },
    });
    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(store.getState().snapshot?.cards[0]?.column).toBe("in_progress");
    expect(store.getState().pendingCardTransitions).toEqual({});

    // Simulate OCC conflict on next move
    const movedCard = store.getState().snapshot!.cards[0]!;
    const failResult = await executeOccBoardMove({
      store,
      card: movedCard,
      targetColumn: "done",
      onCommitMove: async () => {
        throw new Error("VERSION_CONFLICT (412)");
      },
    });

    expect(failResult).toEqual({
      ok: false,
      error: "VERSION_CONFLICT (412)",
      rolledBack: true,
    });
    expect(store.getState().snapshot?.cards[0]?.column).toBe("in_progress");
    expect(store.getState().pendingCardTransitions).toEqual({});
  });

  it("handles multi-select additive/range toggling and batch action summary", () => {
    const ordered = ["c1", "c2", "c3", "c4"];
    const first = toggleMultiSelectCardIds(new Set(), ordered, "c2", { additive: true });
    expect(Array.from(first.selectedIds)).toEqual(["c2"]);

    const ranged = toggleMultiSelectCardIds(first.selectedIds, ordered, "c4", {
      range: true,
      anchorId: first.anchorId,
    });
    expect(Array.from(ranged.selectedIds)).toEqual(["c2", "c3", "c4"]);

    const summary = computeBatchSelectionSummary([
      makeCard({ id: "c1", column: "backlog" }),
      makeCard({ id: "c2", column: "ready" }),
      makeCard({ id: "c3", column: "done" }),
      makeCard({ id: "c4", column: "archived" }),
    ]);
    expect(summary).toEqual({
      total: 4,
      backlogCount: 1,
      markDoneCount: 2,
      archivableCount: 3,
    });
  });

  it("formats lease countdowns with urgent threshold and expiration", () => {
    expect(computeLeaseCountdown("2026-12-17T16:05:30.000Z", NOW_MS)).toEqual({
      remainingMs: 330_000,
      expired: false,
      urgent: false,
      label: "05:30",
    });
    expect(computeLeaseCountdown("2026-12-17T16:01:45.000Z", NOW_MS)).toEqual({
      remainingMs: 105_000,
      expired: false,
      urgent: true,
      label: "01:45",
    });
    expect(computeLeaseCountdown("2026-12-17T17:02:05.000Z", NOW_MS)).toEqual({
      remainingMs: 3_725_000,
      expired: false,
      urgent: false,
      label: "1:02:05",
    });
    expect(computeLeaseCountdown("2026-12-17T15:59:00.000Z", NOW_MS)).toEqual({
      remainingMs: 0,
      expired: true,
      urgent: true,
      label: "EXPIRED",
    });
    expect(computeLeaseCountdown("not-a-date", NOW_MS).expired).toBe(true);
  });

  it("computes department and category WIP capacity badges and waiting capacity", () => {
    const departments = [
      makeDepartment({ id: "frontend", name: "Frontend", wip_limit: 2 }),
      makeDepartment({ id: "core", name: "Core", wip_limit: 1 }),
    ];
    const categories = [
      makeCategory({ slug: "coder", name: "Coder", wip_limit: 1 }),
      makeCategory({ slug: "ui-designer", name: "UI Designer", wip_limit: 2 }),
    ];
    const cards = [
      makeCard({ id: "c1", column: "in_progress", department: "frontend", category_slug: "coder" }),
      makeCard({ id: "c2", column: "ready", department: "frontend", category_slug: "coder" }),
      makeCard({ id: "c3", column: "ready", department: "core", category_slug: "ui-designer" }),
    ];

    const deptWip = computeDepartmentWipBadges(departments, cards);
    expect(deptWip[0]).toMatchObject({ id: "frontend", active: 1, limit: 2, atCapacity: false });
    expect(deptWip[1]).toMatchObject({ id: "core", active: 0, limit: 1, atCapacity: false });

    const catWip = computeCategoryWipBadges(categories, cards);
    expect(catWip[0]).toMatchObject({ id: "coder", active: 1, limit: 1, atCapacity: true });

    const waiting = getWaitingCapacityForCard(cards[1]!, departments, categories, cards);
    expect(waiting).toMatchObject({ kind: "category", id: "coder", active: 1, limit: 1 });
    expect(getWaitingCapacityForCard(cards[2]!, departments, categories, cards)).toBeNull();
  });

  it("filters cards by search, category_slug, blockedOnly, and needsFeedbackOnly", () => {
    const cards = [
      makeCard({ id: "c1", display_id: "UI-01", category_slug: "ui-designer", priority: "P0" }),
      makeCard({
        id: "card_feedback",
        display_id: "UI-02",
        column: "review",
        category_slug: "coder",
        unread_human_comments: 0,
      }),
      makeCard({
        id: "c3",
        display_id: "UI-03",
        column: "ready",
        blocked_by: ["c1"],
        derived_blocked: true,
      }),
    ];
    const snapshot = makeSnapshot(cards);
    const options = collectOpsBoardFilterOptions(snapshot);
    expect(options.categories).toEqual(["coder", "ui-designer"]);
    expect(options.departments).toEqual(["frontend"]);

    const byCategory = filterOpsBoardCards(
      cards,
      {
        search: "",
        columns: [],
        priorities: [],
        department: null,
        groupId: null,
        blockedOnly: false,
        needsFeedbackOnly: false,
      },
      { categorySlug: "ui-designer" },
      snapshot.pending_feedback_cards,
    );
    expect(byCategory.map((c) => c.id)).toEqual(["c1"]);

    const byFeedback = filterOpsBoardCards(
      cards,
      {
        search: "",
        columns: [],
        priorities: [],
        department: null,
        groupId: null,
        blockedOnly: false,
        needsFeedbackOnly: true,
      },
      { categorySlug: null },
      snapshot.pending_feedback_cards,
    );
    expect(byFeedback.map((c) => c.id)).toEqual(["card_feedback"]);
  });

  it("formats both git and artifact receipts for board card surfaces", () => {
    const gitReceipt: BatesGitReceipt = {
      receipt_kind: "git",
      id: "rec_git",
      card_id: "c1",
      agent_id: "coder-ui-03",
      lease_token: 3,
      branch: "feat/wave2-ui-03",
      commit_shas: ["abcdef123456"],
      diffstat: "2 files changed, 140 insertions(+), 12 deletions(-)",
      test_command: "vp test run",
      test_exit_code: 0,
      test_output_tail: "ok",
      artifact_ids: [],
      verification_mode: "verified",
      verification_details: null,
      verified_at: NOW,
      created_at: NOW,
    };

    const artifactReceipt: BatesArtifactReceipt = {
      receipt_kind: "artifact",
      id: "rec_art",
      card_id: "c2",
      agent_id: "researcher-01",
      lease_token: 5,
      artifact_ids: ["art_1"],
      artifacts: [
        {
          artifact_id: "art_1",
          kind: "report",
          mime_type: "text/markdown",
          sha256: "a".repeat(64),
          byte_size: 2048,
          storage_path: "reports/audit.md",
          label: "Audit Report",
        },
      ],
      oracle_command: null,
      oracle_exit_code: null,
      summary: "Audit complete",
      verification_mode: "client_attested",
      verification_details: null,
      verified_at: NOW,
      created_at: NOW,
    };

    expect(formatBoardReceiptSummary(gitReceipt)).toEqual({
      kind: "git",
      label: "VERIFIED",
      verificationMode: "verified",
      passing: true,
      detail: "1c · +140/-12",
    });

    expect(formatBoardReceiptSummary(artifactReceipt)).toEqual({
      kind: "artifact",
      label: "CLIENT_ATTESTED",
      verificationMode: "client_attested",
      passing: true,
      detail: "1 artifact",
    });
  });
});
