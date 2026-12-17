import { describe, expect, it } from "vite-plus/test";
import {
  computeBatesColumnCounts,
  createBatesBoardStore,
} from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesArtifactReceipt,
  BatesBoardSnapshot,
  BatesCardView,
  BatesDependency,
  BatesGitReceipt,
} from "@t3tools/contracts/bates";

import {
  acknowledgeCardFeedback,
  buildCardOccPatchPayload,
  computeWorkSegmentSummary,
  createCardMetadataDraft,
  parseWriteScopeInput,
  resolveCardDependencies,
  resolveCardFeedbackInboxState,
  summarizeReceipt,
  validateCardMetadataDraft,
  wouldCreateDependencyCycle,
} from "./taskLogic";

const NOW = "2026-12-17T16:10:00.000Z";
const NOW_MS = Date.parse(NOW);

function makeCard(overrides: Partial<BatesCardView> & { readonly id: string }): BatesCardView {
  return {
    title: `Card ${overrides.id}`,
    description: "Initial description",
    column: "in_progress",
    priority: "P1",
    rank: "000010",
    department: "frontend",
    category_slug: "coder",
    write_scope: ["apps/web/src/views/board/**"],
    repo: "/Users/walter/Projects/bates-code",
    branch: "feat/wave2-ui-03",
    worktree_path: null,
    pr_url: null,
    target_release: "0.3.0",
    semver_bump: "minor",
    version: 3,
    reclaim_count: 0,
    max_reclaims: 3,
    tags: ["ui"],
    metadata_json: "{}",
    created_at: "2026-12-17T15:00:00.000Z",
    updated_at: NOW,
    kanvas_state: "doing",
    blocked_by: [],
    blocks: [],
    active_lease: null,
    notes_count: 0,
    ...overrides,
  };
}

describe("taskLogic", () => {
  it("parses write_scope globs and builds sparse OCC patch payloads", () => {
    expect(
      parseWriteScopeInput(
        "apps/web/src/views/board/**, apps/web/src/components/task/**\napps/web/src/views/board/**",
      ),
    ).toEqual(["apps/web/src/views/board/**", "apps/web/src/components/task/**"]);

    const card = makeCard({ id: "c1", version: 5, requires_approval: false });
    const draft = createCardMetadataDraft(card);

    expect(buildCardOccPatchPayload(card, draft)).toBeNull();

    const updated = {
      ...draft,
      title: "  Ops Board & Drawer  ",
      category_slug: "ui-designer" as const,
      write_scope_raw: "apps/web/src/views/board/**\napps/web/src/components/task/**",
      requires_approval: true,
    };
    expect(buildCardOccPatchPayload(card, updated)).toEqual({
      card_id: "c1",
      expected_version: 5,
      patch: {
        title: "Ops Board & Drawer",
        category_slug: "ui-designer",
        write_scope: ["apps/web/src/views/board/**", "apps/web/src/components/task/**"],
        requires_approval: true,
      },
    });

    expect(
      validateCardMetadataDraft(card, { ...draft, column: "done", requires_approval: true }),
    ).toContain("human approval");
  });

  it("resolves dependencies and prevents dependency cycles", () => {
    const cards = [
      makeCard({ id: "c1", display_id: "UI-01", column: "done", blocked_by: [], blocks: ["c2"] }),
      makeCard({
        id: "c2",
        display_id: "UI-02",
        column: "in_progress",
        blocked_by: ["c1"],
        blocks: ["c3"],
      }),
      makeCard({ id: "c3", display_id: "UI-03", column: "ready", blocked_by: ["c2"], blocks: [] }),
      makeCard({ id: "c4", display_id: "UI-04", column: "ready", blocked_by: [], blocks: [] }),
    ];
    const dependencies: BatesDependency[] = [
      { card_id: "c2", depends_on_id: "c1", created_at: NOW },
      { card_id: "c3", depends_on_id: "c2", created_at: NOW },
    ];

    expect(wouldCreateDependencyCycle("c1", "c3", dependencies)).toBe(true);
    expect(wouldCreateDependencyCycle("c1", "c4", dependencies)).toBe(false);

    const resolved = resolveCardDependencies(cards[0]!, cards, dependencies);
    expect(resolved.blockedBy).toEqual([]);
    expect(resolved.blocks.map((b) => b.id)).toEqual(["c2"]);
    // c1 cannot depend on c2 or c3 (cycle) nor itself, so only c4 is valid
    expect(resolved.availableCandidates.map((c) => c.id)).toEqual(["c4"]);
  });

  it("summarizes Git and Artifact receipts uniformly", () => {
    const git: BatesGitReceipt = {
      id: "rec_1",
      card_id: "c1",
      agent_id: "coder-ui-03",
      lease_token: 4,
      branch: "feat/wave2-ui-03",
      commit_shas: ["1234567890abcdef"],
      diffstat: "3 files changed, 80 insertions(+), 10 deletions(-)",
      test_command: "vp test run",
      test_exit_code: 0,
      test_output_tail: "12 passed",
      artifact_ids: [],
      verification_mode: "verified",
      verification_details: null,
      verified_at: NOW,
      created_at: NOW,
    };

    const gitSummary = summarizeReceipt(git);
    expect(gitSummary.kind).toBe("git");
    if (gitSummary.kind === "git") {
      expect(gitSummary.diffCompact).toBe("+80/-10");
      expect(gitSummary.passing).toBe(true);
    }

    const artifact: BatesArtifactReceipt = {
      receipt_kind: "artifact",
      id: "rec_2",
      card_id: "c2",
      agent_id: "qa-01",
      lease_token: 7,
      artifact_ids: ["art_1"],
      artifacts: [
        {
          artifact_id: "art_1",
          kind: "report",
          mime_type: "text/markdown",
          sha256: "b".repeat(64),
          byte_size: 1024,
          storage_path: "qa/report.md",
          label: "QA Verification",
        },
      ],
      oracle_command: "vp check",
      oracle_exit_code: 1,
      summary: "Typecheck failed",
      verification_mode: "agent_asserted",
      verification_details: null,
      verified_at: null,
      created_at: NOW,
    };

    const artSummary = summarizeReceipt(artifact);
    expect(artSummary.kind).toBe("artifact");
    if (artSummary.kind === "artifact") {
      expect(artSummary.passing).toBe(false);
      expect(artSummary.artifacts).toHaveLength(1);
    }
  });

  it("computes live active work-segment timing deltas", () => {
    const card = makeCard({
      id: "c1",
      started_at: "2026-12-17T16:00:00.000Z",
      active_work_ms: 120_000,
      waiting_ms: 30_000,
      work_metrics: {
        card_id: "c1",
        title: "Card c1",
        column: "in_progress",
        department: "frontend",
        repo: "/Users/walter/Projects/bates-code",
        started_at: "2026-12-17T16:00:00.000Z",
        completed_at: null,
        elapsed_ms: null,
        active_work_ms: 120_000,
        waiting_ms: 30_000,
        blocked_ms: 0,
        review_ms: 0,
        waiting_input_ms: 0,
        segments: [
          {
            id: "seg_1",
            card_id: "c1",
            agent_id: "coder-ui-03",
            session_id: "s1",
            lease_token: 1,
            kind: "working",
            started_at: "2026-12-17T16:08:00.000Z",
            ended_at: null,
            note: "Implementing views",
          },
        ],
      },
    });

    const summary = computeWorkSegmentSummary(card, NOW_MS);
    expect(summary.activeSegment).toMatchObject({
      kind: "working",
      agentId: "coder-ui-03",
      liveDurationMs: 120_000,
    });
    expect(summary.activeWorkMs).toBe(240_000);
    expect(summary.elapsedMs).toBe(600_000);
    expect(summary.segmentCount).toBe(1);
  });

  it("tracks two-way feedback inbox sync state and supports optimistic ack + rollback", async () => {
    const card = makeCard({
      id: "c1",
      version: 3,
      unread_human_comments: 2,
    });
    const snapshot: BatesBoardSnapshot = {
      project_path: "/Users/walter/Projects/bates-code",
      board_meta: null,
      counts: computeBatesColumnCounts([card]),
      groups: [],
      cards: [card],
      dependencies: [],
      departments: [],
      categories: [],
      agents: [],
      decisions: [],
      releases: [],
      active_runs: [],
      integration_queue: [],
      pending_feedback_cards: [
        {
          card_id: "c1",
          title: card.title,
          column: card.column,
          version: 3,
          unread_comment_count: 2,
          last_human_comment: "Please verify WIP math",
          needs_agent_sync: true,
        },
      ],
      ready_count: 0,
      latest_event_seq: 1,
      snapshot_at: NOW,
    };

    const store = createBatesBoardStore({ snapshot });
    const initialInbox = resolveCardFeedbackInboxState(
      card,
      store.getState().snapshot,
      store.getState().acknowledgedCardVersions,
    );
    expect(initialInbox.needsAgentSync).toBe(true);
    expect(initialInbox.unreadCommentCount).toBe(2);
    expect(initialInbox.lastHumanComment).toBe("Please verify WIP math");

    // Failed ack rolls back
    const failedAck = await acknowledgeCardFeedback({
      store,
      card,
      onAcknowledge: async () => {
        throw new Error("Network failure");
      },
    });
    expect(failedAck).toEqual({ ok: false, error: "Network failure" });
    expect(store.getState().snapshot?.cards[0]?.unread_human_comments).toBe(2);

    // Successful ack marks synced
    const okAck = await acknowledgeCardFeedback({
      store,
      card,
      onAcknowledge: async () => {},
    });
    expect(okAck).toEqual({ ok: true });
    const syncedInbox = resolveCardFeedbackInboxState(
      store.getState().snapshot!.cards[0]!,
      store.getState().snapshot,
      store.getState().acknowledgedCardVersions,
    );
    expect(syncedInbox.needsAgentSync).toBe(false);
    expect(syncedInbox.ackedVersion).toBe(3);
  });
});
