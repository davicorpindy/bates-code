import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  BatesAgentDisplayName,
  BatesAgentIdentity,
  BatesArtifact,
  BatesArtifactReceipt,
  BatesBoardMeta,
  BatesBoardSnapshot,
  BatesCard,
  BatesCardView,
  BatesCategoryProfile,
  BatesCategorySlug,
  BatesColumn,
  BatesCompressionStyle,
  BatesDecision,
  BatesDepartment,
  BatesDependency,
  BatesEvent,
  BatesGitReceipt,
  BatesGroup,
  BatesIntegrationQueueEntry,
  BatesIsolationMode,
  BatesLease,
  BatesOrchestratorRun,
  BatesPriority,
  BatesReceipt,
  BatesRelease,
  BatesRpcEvent,
  BatesRunAttempt,
  BatesTaskNote,
  BatesVerificationMode,
  BatesVerificationRecord,
  BatesWorkSegment,
} from "./bates.ts";

const NOW = "2026-12-17T16:00:00.000Z";
const SHA256_A = "a".repeat(64);
const SHA256_B = "b".repeat(64);

function roundTrip<S extends Schema.Top>(schema: S, value: S["Encoded"]): S["Type"] {
  const codec = Schema.toCodecJson(schema);
  const decode = Schema.decodeUnknownSync(codec as never) as (raw: unknown) => S["Type"];
  const encode = Schema.encodeUnknownSync(codec as never) as (typed: S["Type"]) => unknown;
  const decoded = decode(value);
  const reencoded = encode(decoded);
  expect(reencoded).toEqual(value);
  return decoded;
}

describe("Bates contracts Effect v4 schemas", () => {
  it("round-trips canonical BatesCard, BatesGroup, BatesTaskNote, and BatesDependency", () => {
    const cardInput: typeof BatesCard.Encoded = {
      requires_approval: false,
      id: "card_01",
      title: "Implement contracts",
      description: "Define Effect schemas",
      column: "in_progress",
      priority: "P1",
      rank: "a0",
      department: "architecture",
      category_slug: "architect",
      write_scope: ["packages/contracts/**", "apps/server/src/persistence/**"],
      repo: "/Users/walter/Projects/bates-code",
      branch: "feat/found-02",
      worktree_path: null,
      pr_url: null,
      target_release: "v0.1.0",
      semver_bump: "minor",
      version: 3,
      reclaim_count: 0,
      max_reclaims: 3,
      tags: ["foundation", "effect"],
      metadata_json: '{"ticket":"FOUND-02"}',
      completion_summary: "",
      started_at: NOW,
      completed_at: null,
      group_id: "grp_found",
      display_seq: 2,
      display_id: "FOUND-02",
      waiting_for_human: false,
      question_text: null,
      asked_at: null,
      asked_by: null,
      started_by: "architect-found-02",
      manual_order: 1,
      yolo_mode: "off",
      yolo_role: "none",
      yolo_chain_target_ids: [],
      derived_blocked: false,
      created_at: NOW,
      updated_at: NOW,
    };
    roundTrip(BatesCard, cardInput);

    // 006-era card without new 007 optional columns also decodes cleanly.
    const legacyCard: typeof BatesCard.Encoded = {
      id: "card_legacy",
      title: "Legacy card",
      description: "",
      column: "ready",
      priority: "P0",
      rank: "a0",
      department: null,
      repo: null,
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
    };
    roundTrip(BatesCard, legacyCard);

    const groupDecode = Schema.decodeUnknownSync(BatesGroup);
    const normalizedGroup = groupDecode({
      id: "grp_1",
      name: "Foundation",
      prefix: " found ",
      color: "#60a5fa",
      position: 0,
      next_seq: 3,
      created_at: NOW,
      updated_at: NOW,
    });
    expect(normalizedGroup.prefix).toBe("FOUND");

    roundTrip(BatesTaskNote, {
      id: "note_1",
      card_id: "card_01",
      author_type: "agent",
      author_id: "architect-found-02",
      kind: "plan",
      body: "Plan recorded.",
      attachment_ids: ["art_1"],
      created_at: NOW,
      edited_at: null,
    });

    roundTrip(BatesDependency, {
      card_id: "card_02",
      depends_on_id: "card_01",
      created_at: NOW,
    });
  });

  it("round-trips BatesLease, BatesWorkSegment, BatesDecision, BatesRelease, BatesEvent, BatesAgentIdentity, and BatesDepartment", () => {
    roundTrip(BatesLease, {
      id: "lease_1",
      card_id: "card_01",
      agent_id: "architect-found-02",
      session_id: "found-02-run-001",
      lease_token: 4,
      lease_expires_at: NOW,
      last_heartbeat_at: NOW,
      latest_artifact_id: null,
      status: "active",
      claimed_card_version: 3,
      acked_card_version: 3,
      claim_seq: 86,
      acked_comment_seq: 0,
      created_at: NOW,
    });

    roundTrip(BatesWorkSegment, {
      id: "seg_1",
      card_id: "card_01",
      agent_id: "architect-found-02",
      session_id: "found-02-run-001",
      lease_token: 4,
      kind: "working",
      started_at: NOW,
      ended_at: null,
      note: "Active work",
    });

    roundTrip(BatesDecision, {
      id: "dec_1",
      title: "Dual SQLite topology",
      rationale: "Keep global workbench isolated from per-project board",
      scope: "global",
      scope_target: null,
      rule_kind: "architecture",
      rule_key: "persistence.dual_sqlite",
      rule_value: "enabled",
      status: "active",
      conflicts_with_id: null,
      review_after: null,
      source_hash: SHA256_A,
      proposed_by_actor_type: "agent",
      proposed_by_actor_id: "architect-found-02",
      approved_by: "walter",
      approved_at: NOW,
      version: 1,
      created_at: NOW,
      updated_at: NOW,
    });

    roundTrip(BatesRelease, {
      id: "rel_1",
      version: "0.1.0",
      bump: "minor",
      theme: "Initial Bates Code release",
      status: "planned",
      changelog_md: "## Added\n- Effect contracts",
      confirmed_by: null,
      confirmed_at: null,
      tag_name: null,
      created_at: NOW,
      updated_at: NOW,
    });

    roundTrip(BatesEvent, {
      seq: 87,
      id: "evt_1",
      event_type: "card.progress",
      entity_type: "card",
      entity_id: "card_01",
      actor_type: "agent",
      actor_id: "architect-found-02",
      agent_model: "pro",
      session_id: "found-02-run-001",
      idempotency_key: "idem_1",
      before_json: null,
      after_json: '{"version":3}',
      payload_json: '{"percent_complete":50}',
      created_at: NOW,
    });

    roundTrip(BatesAgentIdentity, {
      id: "architect-found-02",
      display_name: "Soren",
      department_id: "architect",
      seat_id: "seat_1",
      avatar_seed: "soren-seed",
      avatar_config_json: '{"outfit":"coat"}',
      status: "working",
      current_card_id: "card_01",
      latest_artifact_id: null,
      last_seen_at: NOW,
      role: "subagent",
      harness: "antigravity",
    });

    roundTrip(BatesDepartment, {
      id: "architect",
      name: "Architect",
      hue: "#60a5fa",
      wip_limit: 2,
      model_policy_json: '{"preferred_tier":"pro"}',
      budget_cap_usd: 25,
      room_zone_json: '{"x":0,"y":0,"width":4,"height":4}',
      category_config_json: '{"isolation_mode":"git_worktree"}',
      created_at: NOW,
    });
  });

  it("validates all 4 Git receipt tiers and ArtifactReceipt deliverables", () => {
    for (const mode of BatesVerificationMode.literals) {
      const gitReceipt: typeof BatesGitReceipt.Encoded = {
        id: `rcpt_${mode}`,
        card_id: "card_01",
        agent_id: "coder-01",
        lease_token: 1,
        branch: "feat/found-02",
        commit_shas: ["deadbeef"],
        diffstat: "2 files changed",
        test_command: "vp test run",
        test_exit_code: 0,
        test_output_tail: "2 passed",
        artifact_ids: [],
        verification_mode: mode,
        verification_details: { mode, checked: true },
        verified_at: mode === "agent_asserted" ? null : NOW,
        created_at: NOW,
      };
      roundTrip(BatesReceipt, gitReceipt);
    }

    const artifact: typeof BatesArtifact.Encoded = {
      id: "art_research_1",
      card_id: "card_research",
      agent_id: "researcher-01",
      kind: "report",
      mime_type: "text/markdown",
      sha256: SHA256_B,
      byte_size: 4096,
      storage_path: ".bates/artifacts/card_research/findings.md",
      label: "Research findings",
      created_at: NOW,
    };
    roundTrip(BatesArtifact, artifact);

    const artifactReceipt: typeof BatesArtifactReceipt.Encoded = {
      receipt_kind: "artifact",
      id: "rcpt_art_1",
      card_id: "card_research",
      agent_id: "researcher-01",
      lease_token: 2,
      artifact_ids: ["art_research_1"],
      artifacts: [
        {
          artifact_id: "art_research_1",
          kind: "report",
          mime_type: "text/markdown",
          sha256: SHA256_B,
          byte_size: 4096,
          storage_path: ".bates/artifacts/card_research/findings.md",
          label: "Research findings",
        },
      ],
      oracle_command: "test -s .bates/artifacts/card_research/findings.md",
      oracle_exit_code: 0,
      summary: "Verified research artifact digest and citations.",
      verification_mode: "verified",
      verification_details: { verified_files: 1 },
      verified_at: NOW,
      created_at: NOW,
    };
    roundTrip(BatesReceipt, artifactReceipt);
  });

  it("round-trips Wave 1 category profiles, orchestrator entities, board snapshot, and RPC events", () => {
    const categories: Array<typeof BatesCategoryProfile.Encoded> = BatesCategorySlug.literals.map(
      (slug, index) => ({
        slug,
        name: slug,
        description: `${slug} category profile`,
        hue: "#38bdf8",
        pstack_skills: ["how", "prove-it-works"],
        compression_style:
          BatesCompressionStyle.literals[index % BatesCompressionStyle.literals.length]!,
        isolation_mode: BatesIsolationMode.literals[index % BatesIsolationMode.literals.length]!,
        verification_oracle: {
          kind:
            slug === "researcher"
              ? "artifact_receipt"
              : slug === "unslop-reviewer"
                ? "review_only"
                : "git_receipt",
          commands: ["vp check"],
          require_fresh_verifier: true,
        },
        default_model_tier: slug === "architect" || slug === "ui-designer" ? "pro" : "cheap",
        wip_limit: 2,
        budget_cap_usd: 15,
        room_zone: { x: index * 4, y: 0, width: 4, height: 4 },
      }),
    );

    for (const category of categories) {
      roundTrip(BatesCategoryProfile, category);
    }

    const run: typeof BatesOrchestratorRun.Encoded = {
      id: "run_1",
      thread_id: "thread_1",
      plan_title: "Wave 1",
      goal: "Build Wave 1 packages",
      status: "running",
      integration_branch: "bates/integrate/wave-1",
      base_branch: "main",
      max_concurrency: 4,
      budget_cap_usd: 50,
      spent_usd: 1.25,
      metadata_json: "{}",
      started_at: NOW,
      ended_at: null,
      created_at: NOW,
      updated_at: NOW,
    };
    roundTrip(BatesOrchestratorRun, run);

    const attempt: typeof BatesRunAttempt.Encoded = {
      id: "att_1",
      run_id: "run_1",
      card_id: "card_01",
      attempt_number: 1,
      category_slug: "coder",
      agent_id: "coder-01",
      session_id: "sess_1",
      lease_token: 4,
      provider_kind: "codex",
      model_tier: "cheap",
      model_id: "gpt-5-mini",
      isolation_mode: "git_worktree",
      worktree_path: "/tmp/wt-1",
      branch: "feat/core-01",
      status: "running",
      error_message: null,
      failure_trace: null,
      cost_usd: 0.42,
      input_tokens: 1200,
      output_tokens: 450,
      started_at: NOW,
      ended_at: null,
      created_at: NOW,
    };
    roundTrip(BatesRunAttempt, attempt);

    const verification: typeof BatesVerificationRecord.Encoded = {
      id: "ver_1",
      run_id: "run_1",
      attempt_id: "att_1",
      card_id: "card_01",
      receipt_id: "rcpt_verified",
      verifier_agent_id: "qa-verifier-01",
      verifier_session_id: "sess_ver_1",
      verifier_category: "qa-verifier",
      oracle_kind: "git_commit",
      status: "passed",
      command: "vp test run",
      exit_code: 0,
      summary: "All tests passed.",
      failure_trace: null,
      checked_artifacts: [],
      verified_at: NOW,
      created_at: NOW,
    };
    roundTrip(BatesVerificationRecord, verification);

    const queueEntry: typeof BatesIntegrationQueueEntry.Encoded = {
      id: "iq_1",
      run_id: "run_1",
      card_id: "card_01",
      attempt_id: "att_1",
      source_branch: "feat/core-01",
      target_branch: "bates/integrate/wave-1",
      commit_sha: "abc1234",
      queue_position: 0,
      status: "queued",
      merged_sha: null,
      conflict_files: [],
      error_message: null,
      enqueued_at: NOW,
      updated_at: NOW,
      merged_at: null,
    };
    roundTrip(BatesIntegrationQueueEntry, queueEntry);

    const cardView: typeof BatesCardView.Encoded = {
      id: "card_01",
      title: "Core DAG",
      description: "Port DAG",
      column: "in_progress",
      priority: "P1",
      rank: "a0",
      department: "coder",
      category_slug: "coder",
      write_scope: ["packages/bates-core/**"],
      repo: "/Users/walter/Projects/bates-code",
      branch: "feat/core-01",
      worktree_path: "/tmp/wt-1",
      pr_url: null,
      target_release: null,
      semver_bump: "none",
      version: 2,
      reclaim_count: 0,
      max_reclaims: 3,
      tags: [],
      metadata_json: "{}",
      created_at: NOW,
      updated_at: NOW,
      kanvas_state: "doing",
      blocked_by: [],
      blocks: ["card_02"],
      active_lease: null,
      latest_receipt: null,
      notes_count: 1,
      latest_attempt: attempt,
      latest_verification: verification,
      unread_human_comments: 0,
      work_metrics: null,
    };
    roundTrip(BatesCardView, cardView);

    const boardMeta: typeof BatesBoardMeta.Encoded = {
      id: "board_1",
      name: "Bates Code",
      description: "Primary board",
      config_json: "{}",
      created_at: NOW,
      updated_at: NOW,
    };

    const snapshot: typeof BatesBoardSnapshot.Encoded = {
      project_path: "/Users/walter/Projects/bates-code",
      board_meta: boardMeta,
      counts: {
        backlog: 0,
        ready: 1,
        in_progress: 1,
        review: 0,
        blocked: 0,
        done: 0,
        archived: 0,
      },
      groups: [],
      cards: [cardView],
      dependencies: [],
      departments: [],
      categories,
      agents: [],
      decisions: [],
      releases: [],
      active_runs: [run],
      integration_queue: [queueEntry],
      pending_feedback_cards: [],
      pending_decisions: [],
      ready_count: 1,
      latest_event_seq: 87,
      snapshot_at: NOW,
    };
    roundTrip(BatesBoardSnapshot, snapshot);

    const events: ReadonlyArray<typeof BatesRpcEvent.Encoded> = [
      { _tag: "board.snapshot", snapshot },
      { _tag: "card.deleted", card_id: "card_old", event_seq: 88 },
      { _tag: "orchestrator.run_updated", run },
      { _tag: "orchestrator.attempt_updated", attempt },
      { _tag: "orchestrator.verification_updated", verification },
      { _tag: "orchestrator.integration_updated", entry: queueEntry },
      {
        _tag: "orchestrator.worker_output",
        run_id: "run_1",
        attempt_id: "att_1",
        card_id: "card_01",
        stream: "stdout",
        chunk: "all tests passed",
        emitted_at: NOW,
      },
    ];
    for (const evt of events) {
      roundTrip(BatesRpcEvent, evt);
    }
  });

  it("enforces validation boundaries on timestamps, digests, self-dependencies, display names, and artifact receipts", () => {
    const decodeCard = Schema.decodeUnknownSync(BatesCard);
    const decodeDep = Schema.decodeUnknownSync(BatesDependency);
    const decodeArtifactReceipt = Schema.decodeUnknownSync(BatesArtifactReceipt);
    const decodeDisplayName = Schema.decodeUnknownSync(BatesAgentDisplayName);
    const decodeColumn = Schema.decodeUnknownSync(BatesColumn);
    const decodePriority = Schema.decodeUnknownSync(BatesPriority);
    const decodeCategory = Schema.decodeUnknownSync(BatesCategorySlug);
    const decodeGroup = Schema.decodeUnknownSync(BatesGroup);

    // Invalid column / priority / category
    expect(() => decodeColumn("unknown_col")).toThrow();
    expect(() => decodePriority("P9")).toThrow();
    expect(() => decodeCategory("wizard")).toThrow();

    // Invalid timestamps (no offset, impossible calendar date)
    expect(() =>
      decodeCard({
        id: "c1",
        title: "Bad date",
        description: "",
        column: "backlog",
        priority: "P1",
        rank: "a0",
        department: null,
        repo: null,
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
        created_at: "2026-02-30T12:00:00Z",
        updated_at: NOW,
      }),
    ).toThrow();
    expect(() =>
      decodeCard({
        id: "c1",
        title: "Missing offset",
        description: "",
        column: "backlog",
        priority: "P1",
        rank: "a0",
        department: null,
        repo: null,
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
        created_at: "2026-12-17T12:00:00",
        updated_at: NOW,
      }),
    ).toThrow();

    // Invalid JSON string
    expect(() =>
      decodeCard({
        id: "c1",
        title: "Bad json",
        description: "",
        column: "backlog",
        priority: "P1",
        rank: "a0",
        department: null,
        repo: null,
        branch: null,
        worktree_path: null,
        pr_url: null,
        target_release: null,
        semver_bump: "none",
        version: 1,
        reclaim_count: 0,
        max_reclaims: 3,
        tags: [],
        metadata_json: "{not-json",
        created_at: NOW,
        updated_at: NOW,
      }),
    ).toThrow();

    // Self-dependency rejected
    expect(() =>
      decodeDep({
        card_id: "card_1",
        depends_on_id: "card_1",
        created_at: NOW,
      }),
    ).toThrow();

    // Invalid group prefix (> 6 chars or symbols)
    expect(() =>
      decodeGroup({
        id: "g1",
        name: "Too Long",
        prefix: "TOOLONG",
        color: null,
        position: 0,
        next_seq: 1,
        created_at: NOW,
        updated_at: NOW,
      }),
    ).toThrow();

    // Display name boundaries
    expect(decodeDisplayName("  Soren  ")).toBe("Soren");
    expect(() => decodeDisplayName("12345")).toThrow();
    expect(() => decodeDisplayName("bad/name")).toThrow();
    expect(() => decodeDisplayName("a".repeat(29))).toThrow();
    expect(() => decodeDisplayName("bad\u0007name")).toThrow();

    // Empty artifact receipt rejected
    expect(() =>
      decodeArtifactReceipt({
        receipt_kind: "artifact",
        id: "rcpt_empty",
        card_id: "card_1",
        agent_id: "researcher-01",
        lease_token: 1,
        artifact_ids: [],
        artifacts: [],
        summary: "Empty",
        verification_mode: "verified",
        verification_details: null,
        verified_at: NOW,
        created_at: NOW,
      }),
    ).toThrow();
  });
});
