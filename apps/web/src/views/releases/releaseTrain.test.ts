import type {
  BatesArtifactReceipt,
  BatesCardView,
  BatesGitReceipt,
  BatesRelease,
} from "@t3tools/contracts/bates";
import { describe, expect, it } from "vite-plus/test";

import {
  buildChangesetSnippetPreview,
  buildOfflineDryRunPlan,
  buildReleasePleaseConfigPreview,
  computeMilestoneProgress,
  DEFAULT_EXECUTION_ACTIONS,
  formatBumpBadge,
  generateReceiptChangelogPreview,
  partitionReleaseCards,
  proposeNextReleaseBump,
  selectAuthoritativeReceipt,
  sortReleasesBySemver,
} from "./releasesLogic";

const NOW = "2026-12-17T16:00:00.000Z";

function makeRelease(
  overrides: Partial<BatesRelease> & Pick<BatesRelease, "id" | "version" | "status">,
): BatesRelease {
  return {
    id: overrides.id,
    version: overrides.version,
    bump: overrides.bump ?? "minor",
    theme: overrides.theme ?? "Milestone theme",
    status: overrides.status,
    changelog_md: overrides.changelog_md ?? "",
    confirmed_by: overrides.confirmed_by ?? null,
    confirmed_at: overrides.confirmed_at ?? null,
    tag_name: overrides.tag_name ?? null,
    created_at: overrides.created_at ?? NOW,
    updated_at: overrides.updated_at ?? NOW,
  };
}

function makeCard(
  overrides: Partial<BatesCardView> & Pick<BatesCardView, "id" | "title" | "column">,
): BatesCardView {
  return {
    id: overrides.id,
    title: overrides.title,
    description: overrides.description ?? overrides.title,
    column: overrides.column,
    priority: overrides.priority ?? "P1",
    rank: overrides.rank ?? overrides.id,
    department: overrides.department ?? "core",
    repo: overrides.repo ?? "@t3tools/contracts",
    branch: overrides.branch ?? `feat/${overrides.id}`,
    worktree_path: overrides.worktree_path ?? null,
    pr_url: overrides.pr_url ?? null,
    target_release: overrides.target_release === undefined ? "0.2.0-dev" : overrides.target_release,
    semver_bump: overrides.semver_bump ?? "minor",
    version: overrides.version ?? 1,
    reclaim_count: overrides.reclaim_count ?? 0,
    max_reclaims: overrides.max_reclaims ?? 3,
    tags: overrides.tags ?? [],
    metadata_json: overrides.metadata_json ?? "{}",
    created_at: overrides.created_at ?? NOW,
    updated_at: overrides.updated_at ?? NOW,
    kanvas_state: overrides.kanvas_state ?? "done",
    blocked_by: overrides.blocked_by ?? [],
    blocks: overrides.blocks ?? [],
    active_lease: overrides.active_lease ?? null,
    latest_receipt: overrides.latest_receipt ?? null,
    notes_count: overrides.notes_count ?? 0,
  };
}

function makeGitReceipt(
  cardId: string,
  mode: BatesGitReceipt["verification_mode"],
): BatesGitReceipt {
  return {
    receipt_kind: "git",
    id: `rcpt_git_${cardId}_${mode}`,
    card_id: cardId,
    agent_id: "coder-ui-04",
    lease_token: 1,
    branch: `feat/${cardId}`,
    commit_shas: ["a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"],
    diffstat: "2 files changed, 48 insertions(+)",
    test_command: "vp test run",
    test_exit_code: 0,
    test_output_tail: "passed",
    artifact_ids: [],
    verification_mode: mode,
    verification_details: null,
    verified_at: mode === "verified" ? NOW : null,
    created_at: NOW,
  };
}

function makeArtifactReceipt(cardId: string): BatesArtifactReceipt {
  return {
    receipt_kind: "artifact",
    id: `rcpt_art_${cardId}`,
    card_id: cardId,
    agent_id: "research-01",
    lease_token: 2,
    artifact_ids: ["art_1"],
    artifacts: [
      {
        artifact_id: "art_1",
        kind: "report",
        mime_type: "text/markdown",
        sha256: "f".repeat(64),
        byte_size: 1024,
        storage_path: ".bates/artifacts/report.md",
        label: "Audit report",
      },
    ],
    oracle_command: "vp check",
    oracle_exit_code: 0,
    summary: "Audit verified",
    verification_mode: "verified",
    verification_details: null,
    verified_at: NOW,
    created_at: NOW,
  };
}

describe("ReleaseTrain logic", () => {
  it("sorts releases by SemVer and partitions cards with -dev fallback", () => {
    const releases = [
      makeRelease({ id: "r_3", version: "0.3.0-dev", status: "planned" }),
      makeRelease({ id: "r_1", version: "0.1.0-dev", status: "shipped", tag_name: "v0.1.0-dev" }),
      makeRelease({ id: "r_2", version: "0.2.0-dev", status: "proposed" }),
    ];
    expect(sortReleasesBySemver(releases).map((r) => r.version)).toEqual([
      "0.1.0-dev",
      "0.2.0-dev",
      "0.3.0-dev",
    ]);

    const cards = [
      makeCard({
        id: "c_patch",
        title: "Patch fix",
        column: "done",
        target_release: "0.2.0",
        semver_bump: "patch",
      }),
      makeCard({
        id: "c_major",
        title: "Breaking schema",
        column: "done",
        target_release: "0.2.0-dev",
        semver_bump: "major",
      }),
      makeCard({
        id: "c_unassigned",
        title: "Backlog item",
        column: "backlog",
        target_release: null,
        semver_bump: "none",
      }),
    ];

    const partition = partitionReleaseCards(releases, cards);
    expect(partition.byReleaseId.r_2?.map((c) => c.id)).toEqual(["c_major", "c_patch"]);
    expect(partition.unassigned.map((c) => c.id)).toEqual(["c_unassigned"]);
    expect(proposeNextReleaseBump(partition.byReleaseId.r_2 ?? [])).toBe("major");
  });

  it("computes milestone progress and semver bump badge metadata", () => {
    const cards = [
      makeCard({ id: "c_1", title: "One", column: "done", target_release: "0.2.0-dev" }),
      makeCard({ id: "c_2", title: "Two", column: "review", target_release: "0.2.0-dev" }),
      makeCard({ id: "c_3", title: "Three", column: "blocked", target_release: "0.2.0-dev" }),
      makeCard({ id: "c_4", title: "Four", column: "in_progress", target_release: "0.2.0-dev" }),
    ];
    const progress = computeMilestoneProgress(cards, "0.2.0-dev");
    expect(progress).toEqual({
      total: 4,
      done: 1,
      review: 1,
      inProgress: 1,
      ready: 0,
      blocked: 1,
      backlog: 0,
      percent: 25,
      isComplete: false,
    });

    expect(formatBumpBadge("major")).toEqual({ bump: "major", label: "major", variant: "error" });
    expect(formatBumpBadge("minor")).toEqual({ bump: "minor", label: "minor", variant: "info" });
    expect(formatBumpBadge("patch")).toEqual({ bump: "patch", label: "patch", variant: "warning" });
    expect(formatBumpBadge("none")).toEqual({ bump: "none", label: "none", variant: "secondary" });
  });

  it("generates receipt-grounded changelog supporting Git and Artifact receipts", () => {
    const gitReceipt = makeGitReceipt("c_git", "verified");
    const weakReceipt = makeGitReceipt("c_git", "agent_asserted");
    expect(selectAuthoritativeReceipt([weakReceipt, gitReceipt])?.id).toBe(gitReceipt.id);

    const artifactReceipt = makeArtifactReceipt("c_art");
    const cards = [
      makeCard({
        id: "c_git",
        title: "Git feature",
        column: "done",
        semver_bump: "minor",
        latest_receipt: gitReceipt,
      }),
      makeCard({
        id: "c_art",
        title: "Audit artifact",
        column: "done",
        semver_bump: "patch",
        latest_receipt: artifactReceipt,
      }),
      makeCard({
        id: "c_none",
        title: "Missing receipt",
        column: "ready",
        semver_bump: "none",
      }),
    ];

    const changelog = generateReceiptChangelogPreview("0.2.0-dev", cards);
    expect(changelog).toContain("## 0.2.0-dev");
    expect(changelog).toContain("### Features");
    expect(changelog).toContain("**c_git** Git feature [VERIFIED] - commits: a1b2c3d");
    expect(changelog).toContain("### Fixes");
    expect(changelog).toContain("**c_art** Audit artifact [VERIFIED] - artifacts: report:fffffff");
    expect(changelog).toContain("**c_none** Missing receipt [UNVERIFIED - no receipt recorded]");

    const changeset = buildChangesetSnippetPreview(cards[1]!, artifactReceipt);
    expect(changeset.filename).toBe(".changeset/c_art.md");
    expect(changeset.content).toContain("Artifacts: report:fffffff");

    const rpConfig = buildReleasePleaseConfigPreview(
      [makeRelease({ id: "r_2", version: "0.2.0-dev", status: "proposed" })],
      cards,
    );
    expect(rpConfig).toContain("separate-pull-requests");
  });

  it("builds deterministic dry-run execution checklists and blocks tag/publish when cards are incomplete", () => {
    const release = makeRelease({ id: "r_2", version: "0.2.0-dev", status: "proposed" });
    const incompleteCards = [
      makeCard({
        id: "c_1",
        title: "Done",
        column: "done",
        latest_receipt: makeGitReceipt("c_1", "verified"),
      }),
      makeCard({ id: "c_2", title: "In Review", column: "review" }),
    ];

    const defaultPlan = buildOfflineDryRunPlan(release, incompleteCards, DEFAULT_EXECUTION_ACTIONS);
    expect(defaultPlan.steps.every((s) => s.status === "pending" && !s.enabled)).toBe(true);

    const activePlan = buildOfflineDryRunPlan(release, incompleteCards, {
      write_changelog: true,
      bump_package_version: true,
      create_git_tag: true,
      publish_github_release: true,
    });
    expect(activePlan.steps.find((s) => s.id === "write_changelog")?.status).toBe("ready");
    expect(activePlan.steps.find((s) => s.id === "bump_package_version")?.status).toBe("ready");
    expect(activePlan.steps.find((s) => s.id === "create_git_tag")?.status).toBe("blocked");
    expect(activePlan.steps.find((s) => s.id === "publish_github_release")?.status).toBe("blocked");

    const allDonePlan = buildOfflineDryRunPlan(
      release,
      [incompleteCards[0]!],
      {
        write_changelog: true,
        bump_package_version: true,
        create_git_tag: true,
        publish_github_release: true,
      },
      "v0.2.0",
    );
    expect(allDonePlan.tag_name).toBe("v0.2.0");
    expect(allDonePlan.steps.every((s) => s.status === "ready")).toBe(true);
  });
});
