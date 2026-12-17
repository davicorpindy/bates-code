import { describe, expect, it, vi } from "vite-plus/test";
import type { BatesBoardSnapshot } from "@t3tools/contracts/bates";
import {
  computeBatesColumnCounts,
  createBatesBoardStore,
  selectBatesShellBadges,
} from "@t3tools/client-runtime/bates-board-store";

import {
  BATES_SHELL_TABS,
  badgeCountForBatesView,
  batesTabId,
  batesTabPanelId,
  formatBatesBadgeCount,
  resolveNextBatesTabOnKey,
} from "./batesShellLogic";

const NOW = "2026-12-17T16:00:00.000Z";

function makeSnapshot(): BatesBoardSnapshot {
  const cards = [
    {
      id: "card_1",
      title: "Shell Bar",
      description: "Build view switcher",
      column: "in_progress" as const,
      priority: "P0" as const,
      rank: "a0",
      department: "frontend",
      repo: "/Users/walter/Projects/bates-code",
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
      kanvas_state: "doing" as const,
      blocked_by: [],
      blocks: [],
      active_lease: null,
      notes_count: 0,
    },
    {
      id: "card_2",
      title: "Graph Canvas",
      description: "Blocked by card_1",
      column: "blocked" as const,
      priority: "P1" as const,
      rank: "a1",
      department: "frontend",
      repo: "/Users/walter/Projects/bates-code",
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
    },
  ];
  return {
    project_path: "/Users/walter/Projects/bates-code",
    board_meta: null,
    counts: computeBatesColumnCounts(cards),
    groups: [],
    cards,
    dependencies: [{ card_id: "card_2", depends_on_id: "card_1", created_at: NOW }],
    departments: [],
    categories: [],
    agents: [
      {
        id: "ui-designer-ui-01",
        display_name: "Jules",
        department_id: "frontend",
        seat_id: null,
        avatar_seed: "jules",
        avatar_config_json: "{}",
        status: "working",
        current_card_id: "card_1",
        latest_artifact_id: null,
        last_seen_at: NOW,
      },
    ],
    decisions: [],
    releases: [
      {
        id: "rel_1",
        version: "0.2.0",
        bump: "minor",
        theme: "Wave 1",
        status: "planned",
        changelog_md: "",
        confirmed_by: null,
        confirmed_at: null,
        tag_name: null,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    active_runs: [],
    integration_queue: [],
    pending_decisions: [
      {
        id: "dec_1",
        version: 1,
        title: "Dark-matte shell",
        scope: "global",
        scope_target: null,
        status: "proposed",
        rule_kind: "policy",
        rule_key: "theme",
      },
    ],
    ready_count: 0,
    latest_event_seq: 5,
    snapshot_at: NOW,
  };
}

describe("BatesShellBar logic", () => {
  it("exposes all six ordered views with distinct tab and panel ARIA IDs", () => {
    expect(BATES_SHELL_TABS.map((tab) => tab.id)).toEqual([
      "workspace",
      "graph",
      "board",
      "decisions",
      "releases",
      "studio",
    ]);
    expect(batesTabId("board")).toBe("bates-shell-tab-board");
    expect(batesTabPanelId("board")).toBe("bates-shell-panel-board");
  });

  it("navigates tabs with ArrowRight, ArrowLeft, Home, and End with wrap-around", () => {
    expect(resolveNextBatesTabOnKey("workspace", "ArrowRight")).toBe("graph");
    expect(resolveNextBatesTabOnKey("studio", "ArrowRight")).toBe("workspace");
    expect(resolveNextBatesTabOnKey("workspace", "ArrowLeft")).toBe("studio");
    expect(resolveNextBatesTabOnKey("board", "ArrowLeft")).toBe("graph");
    expect(resolveNextBatesTabOnKey("board", "Home")).toBe("workspace");
    expect(resolveNextBatesTabOnKey("workspace", "End")).toBe("studio");
    expect(resolveNextBatesTabOnKey("workspace", "Enter")).toBeNull();
  });

  it("formats badge counts and caps values above 99", () => {
    expect(formatBatesBadgeCount(0)).toBeNull();
    expect(formatBatesBadgeCount(-3)).toBeNull();
    expect(formatBatesBadgeCount(7)).toBe("7");
    expect(formatBatesBadgeCount(99)).toBe("99");
    expect(formatBatesBadgeCount(142)).toBe("99+");
  });

  it("maps snapshot badge counts to each shell tab and notifies store listeners", () => {
    const store = createBatesBoardStore();
    const onChange = vi.fn();
    store.subscribe(onChange);

    store.setSnapshot(makeSnapshot());
    const badges = selectBatesShellBadges(store.getState());

    expect(badgeCountForBatesView("workspace", badges)).toBe(0);
    expect(badgeCountForBatesView("graph", badges)).toBe(1);
    expect(badgeCountForBatesView("board", badges)).toBe(2);
    expect(badgeCountForBatesView("decisions", badges)).toBe(1);
    expect(badgeCountForBatesView("releases", badges)).toBe(1);
    expect(badgeCountForBatesView("studio", badges)).toBe(1);

    const nextView = resolveNextBatesTabOnKey(store.getState().activeView, "ArrowRight");
    if (nextView) store.setActiveView(nextView);
    expect(store.getState().activeView).toBe("graph");
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
