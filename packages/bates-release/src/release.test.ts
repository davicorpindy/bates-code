import { describe, expect, it } from "@effect/vitest";
import type {
  BatesActorContext,
  BatesArtifactReceipt,
  BatesCard,
  BatesEvent,
  BatesGitReceipt,
  BatesReceipt,
  BatesRelease,
  BatesSemverBump,
} from "@t3tools/contracts/bates";
import {
  BATES_RELEASE_VERSION,
  bumpSemver,
  confirmAndShipRelease,
  emitChangesetMarkdown,
  emitReleasePleaseConfig,
  generateReceiptChangelog,
  getChangesetFilename,
  isBatesReleaseError,
  parseSemver,
  proposeSemverRelease,
  type BatesReleaseErrorCode,
  type CreateReleaseInput,
  type ReleaseStore,
  type UpdateReleaseInput,
} from "./index.ts";

const FIXED_ISO = "2026-12-17T16:00:00.000Z";

const USER_ACTOR: BatesActorContext = {
  actor_type: "user",
  actor_id: "operator_1",
};

const AGENT_ACTOR: BatesActorContext = {
  actor_type: "agent",
  actor_id: "agent_release_bot",
  agent_model: "flash",
  session_id: "sess_release_1",
};

const SYSTEM_ACTOR: BatesActorContext = {
  actor_type: "system",
  actor_id: "scheduler",
};

class MemoryReleaseStore implements ReleaseStore {
  private readonly cards = new Map<string, BatesCard>();
  private readonly receipts: BatesReceipt[] = [];
  private readonly releases = new Map<string, BatesRelease>();
  private readonly idempotency = new Map<
    string,
    { readonly release: BatesRelease; readonly event: BatesEvent }
  >();
  private seq = 0;

  addCard(params: {
    id: string;
    title: string;
    description?: string;
    column?: BatesCard["column"];
    target_release?: string | null;
    semver_bump?: BatesSemverBump;
  }): BatesCard {
    const card: BatesCard = {
      id: params.id,
      title: params.title,
      description: params.description ?? "RAW_AGENT_PROSE_SHOULD_NOT_LEAK",
      column: params.column ?? "done",
      priority: "P1",
      rank: "a0",
      department: null,
      repo: null,
      branch: null,
      worktree_path: null,
      pr_url: null,
      target_release: params.target_release ?? null,
      semver_bump: params.semver_bump ?? "none",
      version: 1,
      reclaim_count: 0,
      max_reclaims: 3,
      tags: [],
      metadata_json: "{}",
      created_at: FIXED_ISO,
      updated_at: FIXED_ISO,
    };
    this.cards.set(card.id, card);
    return card;
  }

  addGitReceipt(params: {
    id: string;
    card_id: string;
    branch: string;
    commitSha: string;
    diffstat: string;
    testCommand: string;
    verification_mode: BatesGitReceipt["verification_mode"];
  }): BatesGitReceipt {
    const receipt: BatesGitReceipt = {
      receipt_kind: "git",
      id: params.id,
      card_id: params.card_id,
      agent_id: AGENT_ACTOR.actor_id,
      lease_token: 1,
      branch: params.branch,
      commit_shas: [params.commitSha],
      diffstat: params.diffstat,
      test_command: params.testCommand,
      test_exit_code: 0,
      test_output_tail: "SECRET_TEST_OUTPUT_TAIL_PROSE",
      artifact_ids: [],
      verification_mode: params.verification_mode,
      verification_details: null,
      verified_at: params.verification_mode === "verified" ? FIXED_ISO : null,
      created_at: FIXED_ISO,
    };
    this.receipts.push(receipt);
    return receipt;
  }

  addArtifactReceipt(params: {
    id: string;
    card_id: string;
    sha256: string;
    oracle_command?: string;
    verification_mode: BatesArtifactReceipt["verification_mode"];
  }): BatesArtifactReceipt {
    const receipt: BatesArtifactReceipt = {
      receipt_kind: "artifact",
      id: params.id,
      card_id: params.card_id,
      agent_id: AGENT_ACTOR.actor_id,
      lease_token: 1,
      artifact_ids: [`art_${params.id}`],
      artifacts: [
        {
          artifact_id: `art_${params.id}`,
          kind: "report",
          mime_type: "text/markdown",
          sha256: params.sha256,
          byte_size: 128,
          storage_path: `${params.id}.md`,
          label: "report.md",
        },
      ],
      oracle_command: params.oracle_command ?? null,
      oracle_exit_code: params.oracle_command ? 0 : null,
      summary: "Artifact verified",
      verification_mode: params.verification_mode,
      verification_details: null,
      verified_at: params.verification_mode === "verified" ? FIXED_ISO : null,
      created_at: FIXED_ISO,
    };
    this.receipts.push(receipt);
    return receipt;
  }

  async listCards(filter?: {
    readonly target_release?: string | null | undefined;
  }): Promise<ReadonlyArray<BatesCard>> {
    const all = [...this.cards.values()];
    if (filter?.target_release !== undefined) {
      return all.filter((c) => c.target_release === filter.target_release);
    }
    return all;
  }

  async listReceipts(cardId?: string): Promise<ReadonlyArray<BatesReceipt>> {
    if (cardId !== undefined) {
      return this.receipts.filter((r) => r.card_id === cardId);
    }
    return [...this.receipts];
  }

  async getRelease(id: string): Promise<BatesRelease | null> {
    return this.releases.get(id) ?? null;
  }

  async listReleases(): Promise<ReadonlyArray<BatesRelease>> {
    return [...this.releases.values()];
  }

  private makeEvent(
    eventType: BatesEvent["event_type"],
    release: BatesRelease,
    actor: BatesActorContext,
  ): BatesEvent {
    this.seq += 1;
    return {
      seq: this.seq,
      id: `evt_${String(this.seq)}`,
      event_type: eventType,
      entity_type: "release",
      entity_id: release.id,
      actor_type: actor.actor_type,
      actor_id: actor.actor_id,
      agent_model: actor.agent_model ?? null,
      session_id: actor.session_id ?? null,
      idempotency_key: null,
      before_json: null,
      after_json: JSON.stringify(release),
      payload_json: JSON.stringify(release),
      created_at: FIXED_ISO,
    };
  }

  async createRelease(
    input: CreateReleaseInput,
    actor: BatesActorContext,
  ): Promise<{ readonly release: BatesRelease; readonly event: BatesEvent }> {
    if (input.idempotency_key) {
      const hit = this.idempotency.get(`create:${input.idempotency_key}`);
      if (hit) return hit;
    }
    const id = input.id ?? `rel_${String(this.releases.size + 1)}`;
    const release: BatesRelease = {
      id,
      version: input.version,
      bump: input.bump,
      theme: input.theme ?? "",
      status: input.status ?? "planned",
      changelog_md: input.changelog_md ?? "",
      confirmed_by: input.confirmed_by ?? null,
      confirmed_at: input.confirmed_at ?? null,
      tag_name: input.tag_name ?? null,
      created_at: FIXED_ISO,
      updated_at: FIXED_ISO,
    };
    this.releases.set(id, release);
    const result = {
      release,
      event: this.makeEvent("release.created", release, actor),
    };
    if (input.idempotency_key) {
      this.idempotency.set(`create:${input.idempotency_key}`, result);
    }
    return result;
  }

  async updateRelease(
    input: UpdateReleaseInput,
    actor: BatesActorContext,
  ): Promise<{ readonly release: BatesRelease; readonly event: BatesEvent }> {
    if (input.idempotency_key) {
      const hit = this.idempotency.get(`update:${input.idempotency_key}`);
      if (hit) return hit;
    }
    const prev = this.releases.get(input.id);
    if (!prev) {
      throw new Error(`Missing release ${input.id}`);
    }
    const release: BatesRelease = {
      ...prev,
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.bump !== undefined ? { bump: input.bump } : {}),
      ...(input.theme !== undefined ? { theme: input.theme } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.changelog_md !== undefined ? { changelog_md: input.changelog_md } : {}),
      ...(input.confirmed_by !== undefined ? { confirmed_by: input.confirmed_by } : {}),
      ...(input.confirmed_at !== undefined ? { confirmed_at: input.confirmed_at } : {}),
      ...(input.tag_name !== undefined ? { tag_name: input.tag_name } : {}),
      updated_at: FIXED_ISO,
    };
    this.releases.set(release.id, release);
    const eventType = release.status === "shipped" ? "release.shipped" : "release.proposed";
    const result = {
      release,
      event: this.makeEvent(eventType, release, actor),
    };
    if (input.idempotency_key) {
      this.idempotency.set(`update:${input.idempotency_key}`, result);
    }
    return result;
  }
}

async function expectErrorCode(
  fn: () => Promise<unknown>,
  expectedCode: BatesReleaseErrorCode,
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(isBatesReleaseError(caught)).toBe(true);
  if (isBatesReleaseError(caught)) {
    expect(caught.code).toBe(expectedCode);
  }
}

describe("@t3tools/bates-release", () => {
  it("exports package version aligned with core", () => {
    expect(BATES_RELEASE_VERSION).toBe("0.1.0-dev");
  });

  describe("parseSemver & bumpSemver (Smart SemVer 2.0.0)", () => {
    it("parses valid SemVer strings and rejects malformed versions", () => {
      expect(parseSemver("0.1.0-dev")).toEqual({
        major: 0,
        minor: 1,
        patch: 0,
        prerelease: "dev",
        build: null,
      });
      expect(parseSemver("v2.3.4-alpha.1+build.9")).toEqual({
        major: 2,
        minor: 3,
        patch: 4,
        prerelease: "alpha.1",
        build: "build.9",
      });

      expect(() => parseSemver("1.2")).toThrow();
      expect(() => parseSemver("01.2.3")).toThrow();
    });

    it("enforces 0.x policy: major intents bump minor unless allowMajorOneZero or preOneZero=false", () => {
      expect(bumpSemver("0.1.4", "major")).toBe("0.2.0");
      expect(bumpSemver("0.1.4", "major", { preOneZero: true })).toBe("0.2.0");
      expect(bumpSemver("0.1.4", "major", { allowMajorOneZero: true })).toBe("1.0.0");
      expect(bumpSemver("0.1.4", "major", { preOneZero: false })).toBe("1.0.0");
    });

    it("bumps minor and patch cleanly and strips or preserves -dev", () => {
      expect(bumpSemver("0.1.4-dev", "minor")).toBe("0.2.0");
      expect(bumpSemver("0.1.4-dev", "patch")).toBe("0.1.5");
      expect(bumpSemver("0.1.4-dev", "patch", { preserveDev: true })).toBe("0.1.5-dev");
      expect(bumpSemver("1.2.3", "major")).toBe("2.0.0");
      expect(bumpSemver("1.2.3", "minor")).toBe("1.3.0");
      expect(bumpSemver("1.2.3", "patch")).toBe("1.2.4");
      expect(bumpSemver("0.1.0-dev", "none")).toBe("0.1.0");
      expect(bumpSemver("0.1.0-dev", "none", { preserveDev: true })).toBe("0.1.0-dev");
    });
  });

  describe("proposeSemverRelease & generateReceiptChangelog", () => {
    it("computes Smart SemVer bump, rationale counts, and receipt-grounded changelog without raw agent prose", async () => {
      const store = new MemoryReleaseStore();

      store.addCard({
        id: "t_fix",
        title: "Fix SQLite lock retry",
        description: "DO_NOT_LEAK_FIX_DESCRIPTION",
        target_release: "train-1",
        semver_bump: "patch",
      });
      store.addGitReceipt({
        id: "rec_fix",
        card_id: "t_fix",
        branch: "verified/fix-lock",
        commitSha: "aaaa111122223333444455556666777788889999",
        diffstat: "1 file changed, 12 insertions(+)",
        testCommand: "vp test run -- lock.test.ts",
        verification_mode: "verified",
      });

      store.addCard({
        id: "t_feat",
        title: "Add Release Train engine",
        description: "DO_NOT_LEAK_FEAT_DESCRIPTION",
        target_release: "train-1",
        semver_bump: "minor",
      });
      store.addGitReceipt({
        id: "rec_feat",
        card_id: "t_feat",
        branch: "agent/feat-release",
        commitSha: "bbbb111122223333444455556666777788889999",
        diffstat: "4 files changed, 240 insertions(+)",
        testCommand: "vp test run -- release.test.ts",
        verification_mode: "agent_asserted",
      });

      store.addCard({
        id: "t_docs",
        title: "Audit docs artifact",
        description: "DO_NOT_LEAK_DOCS_DESCRIPTION",
        target_release: "train-1",
        semver_bump: "none",
      });
      store.addArtifactReceipt({
        id: "rec_docs",
        card_id: "t_docs",
        sha256: "c".repeat(64),
        oracle_command: "vp fmt --check",
        verification_mode: "verified",
      });

      store.addCard({
        id: "t_unverified",
        title: "Pending docs card",
        description: "DO_NOT_LEAK_UNVERIFIED_DESCRIPTION",
        column: "review",
        target_release: "train-1",
        semver_bump: "none",
      });

      const proposal = await proposeSemverRelease(
        store,
        {
          targetRelease: "train-1",
          currentVersion: "0.1.0-dev",
          theme: "Wave 3 Release Train",
        },
        AGENT_ACTOR,
      );

      expect(proposal.proposedBump).toBe("minor");
      expect(proposal.nextVersion).toBe("0.2.0");
      expect(proposal.rationale).toEqual({
        totalCards: 4,
        breakingCount: 0,
        featureCount: 1,
        fixCount: 1,
        noneCount: 2,
        unverifiedCount: 2,
        preOneZeroApplied: false,
        requiresMajorConfirmation: false,
      });

      expect(proposal.release.status).toBe("proposed");
      expect(proposal.release.version).toBe("0.2.0");
      expect(proposal.release.bump).toBe("minor");
      expect(proposal.release.theme).toBe("Wave 3 Release Train");
      expect(proposal.release.changelog_md).toBe(proposal.changelogMd);

      expect(proposal.changelogMd).toContain("## 0.2.0");
      expect(proposal.changelogMd).toContain("### Features");
      expect(proposal.changelogMd).toContain("### Fixes");
      expect(proposal.changelogMd).toContain("### Other");
      expect(proposal.changelogMd).toContain("[VERIFIED]");
      expect(proposal.changelogMd).toContain("[AGENT_ASSERTED]");
      expect(proposal.changelogMd).toContain("[UNVERIFIED - no receipt recorded]");
      expect(proposal.changelogMd).toContain("aaaa111");
      expect(proposal.changelogMd).toContain("bbbb111");
      expect(proposal.changelogMd).toContain("report:ccccccc");
      expect(proposal.changelogMd).toContain("4 files changed, 240 insertions(+)");
      expect(proposal.changelogMd).toContain("`vp test run -- release.test.ts` (exit 0)");
      expect(proposal.changelogMd).not.toContain("DO_NOT_LEAK");
    });

    it("defaults bump to patch when all cards have semver_bump=none and applies 0.x major->minor guard", async () => {
      const store = new MemoryReleaseStore();

      store.addCard({
        id: "t_none_only",
        title: "Internal cleanup",
        column: "done",
        target_release: "train-none",
        semver_bump: "none",
      });

      const noneProposal = await proposeSemverRelease(
        store,
        { targetRelease: "train-none", currentVersion: "0.1.0-dev" },
        USER_ACTOR,
      );
      expect(noneProposal.proposedBump).toBe("patch");
      expect(noneProposal.nextVersion).toBe("0.1.1");

      store.addCard({
        id: "t_breaking",
        title: "Breaking schema change",
        column: "done",
        target_release: "train-breaking",
        semver_bump: "major",
      });

      const preOneZeroProposal = await proposeSemverRelease(
        store,
        { targetRelease: "train-breaking", currentVersion: "0.2.0" },
        USER_ACTOR,
      );
      expect(preOneZeroProposal.proposedBump).toBe("major");
      expect(preOneZeroProposal.nextVersion).toBe("0.3.0");
      expect(preOneZeroProposal.rationale.preOneZeroApplied).toBe(true);
      expect(preOneZeroProposal.rationale.requiresMajorConfirmation).toBe(true);

      const oneZeroProposal = await proposeSemverRelease(
        store,
        {
          targetRelease: "train-breaking",
          currentVersion: "0.2.0",
          allowMajorOneZero: true,
        },
        USER_ACTOR,
      );
      expect(oneZeroProposal.nextVersion).toBe("1.0.0");
      expect(oneZeroProposal.rationale.preOneZeroApplied).toBe(false);
      expect(oneZeroProposal.rationale.requiresMajorConfirmation).toBe(false);

      const updated = await proposeSemverRelease(
        store,
        {
          targetRelease: "train-breaking",
          currentVersion: "0.2.0",
          allowMajorOneZero: true,
          theme: "Updated 1.0 theme",
        },
        USER_ACTOR,
      );
      expect(updated.release.id).toBe(oneZeroProposal.release.id);
      expect(updated.release.theme).toBe("Updated 1.0 theme");
    });

    it("produces identical changelog output regardless of input card/receipt order", async () => {
      const store = new MemoryReleaseStore();
      store.addCard({
        id: "c_b",
        title: "Card B",
        target_release: "train-det",
        semver_bump: "minor",
      });
      store.addGitReceipt({
        id: "rec_b",
        card_id: "c_b",
        branch: "verified/b",
        commitSha: "1234567890abcdef",
        diffstat: "1 file changed, 5 insertions(+)",
        testCommand: "vp test",
        verification_mode: "verified",
      });
      store.addCard({
        id: "c_a",
        title: "Card A",
        target_release: "train-det",
        semver_bump: "minor",
      });
      store.addGitReceipt({
        id: "rec_a",
        card_id: "c_a",
        branch: "verified/a",
        commitSha: "fedcba0987654321",
        diffstat: "2 files changed, 8 insertions(+)",
        testCommand: "vp test",
        verification_mode: "verified",
      });

      const cards = await store.listCards({ target_release: "train-det" });
      const receipts = await store.listReceipts();
      const mapForward = new Map(
        cards.map((card) => [card.id, receipts.filter((r) => r.card_id === card.id)]),
      );
      const mapReverse = new Map(
        [...cards]
          .reverse()
          .map((card) => [card.id, receipts.filter((r) => r.card_id === card.id).reverse()]),
      );

      const md1 = generateReceiptChangelog("0.2.0", cards, mapForward);
      const md2 = generateReceiptChangelog("0.2.0", [...cards].reverse(), mapReverse);
      expect(md1).toBe(md2);
    });
  });

  describe("confirmAndShipRelease (human operator gate)", () => {
    it("rejects agent and system actors with POLICY_DENIED and does not mutate release", async () => {
      const store = new MemoryReleaseStore();
      store.addCard({
        id: "t_gate",
        title: "Operator gated feature",
        column: "done",
        target_release: "train-gate",
        semver_bump: "minor",
      });

      const proposal = await proposeSemverRelease(
        store,
        { targetRelease: "train-gate", currentVersion: "0.1.0-dev" },
        AGENT_ACTOR,
      );

      await expectErrorCode(
        () => confirmAndShipRelease(store, proposal.release.id, AGENT_ACTOR),
        "POLICY_DENIED",
      );
      await expectErrorCode(
        () => confirmAndShipRelease(store, proposal.release.id, SYSTEM_ACTOR),
        "POLICY_DENIED",
      );

      const unchanged = await store.getRelease(proposal.release.id);
      expect(unchanged?.status).toBe("proposed");
      expect(unchanged?.confirmed_by).toBeNull();
      expect(unchanged?.tag_name).toBeNull();
    });

    it("ships release for user actor, stamps tag_name and confirmed_by, and rejects duplicate ships", async () => {
      const store = new MemoryReleaseStore();
      store.addCard({
        id: "t_ship",
        title: "Shippable feature",
        column: "done",
        target_release: "train-ship",
        semver_bump: "minor",
      });

      const proposal = await proposeSemverRelease(
        store,
        { targetRelease: "train-ship", currentVersion: "0.1.0" },
        USER_ACTOR,
      );

      const shipped = await confirmAndShipRelease(store, proposal.release.id, USER_ACTOR, {
        confirmedAt: FIXED_ISO,
        idempotencyKey: "ship-key-1",
      });

      expect(shipped.release.status).toBe("shipped");
      expect(shipped.release.confirmed_by).toBe(USER_ACTOR.actor_id);
      expect(shipped.release.confirmed_at).toBe(FIXED_ISO);
      expect(shipped.release.tag_name).toBe("v0.2.0");
      expect(shipped.event.event_type).toBe("release.shipped");

      const replayed = await confirmAndShipRelease(store, proposal.release.id, USER_ACTOR, {
        confirmedAt: FIXED_ISO,
        idempotencyKey: "ship-key-1",
      });
      expect(replayed.release.tag_name).toBe("v0.2.0");

      await expectErrorCode(
        () =>
          confirmAndShipRelease(store, proposal.release.id, USER_ACTOR, { confirmedAt: FIXED_ISO }),
        "VERSION_CONFLICT",
      );
    });
  });

  describe("config emitters (release-please & changesets)", () => {
    it("emits deterministic, valid release-please-config.json and .release-please-manifest.json", async () => {
      const store = new MemoryReleaseStore();
      const r1 = await store.createRelease(
        { version: "0.1.0", bump: "minor", status: "shipped", tag_name: "v0.1.0" },
        USER_ACTOR,
      );
      const r2 = await store.createRelease(
        { version: "0.2.0", bump: "minor", status: "shipped", tag_name: "v0.2.0" },
        USER_ACTOR,
      );
      const r3 = await store.createRelease(
        { version: "0.3.0", bump: "minor", status: "proposed" },
        USER_ACTOR,
      );

      const pkgListA = [
        { path: "packages/bates-release", packageName: "@t3tools/bates-release" },
        { path: "packages/contracts", packageName: "@t3tools/contracts" },
      ];
      const pkgListB = [...pkgListA].reverse();

      const out1 = emitReleasePleaseConfig([r3.release, r1.release, r2.release], pkgListA);
      const out2 = emitReleasePleaseConfig([r1.release, r2.release, r3.release], pkgListB);

      expect(out1.configJson).toBe(out2.configJson);
      expect(out1.manifestJson).toBe(out2.manifestJson);

      const parsedConfig = JSON.parse(out1.configJson) as {
        $schema: string;
        packages: Record<string, { "package-name": string; "release-type": string }>;
      };
      const parsedManifest = JSON.parse(out1.manifestJson) as Record<string, string>;

      expect(Object.keys(parsedConfig.packages)).toEqual([
        "packages/bates-release",
        "packages/contracts",
      ]);
      expect(parsedConfig.packages["packages/bates-release"]?.["package-name"]).toBe(
        "@t3tools/bates-release",
      );
      expect(parsedManifest).toEqual({
        "packages/bates-release": "0.2.0",
        "packages/contracts": "0.2.0",
      });
    });

    it("emits deterministic .changeset/<card.id>.md frontmatter and receipt summary", async () => {
      const store = new MemoryReleaseStore();
      const card = store.addCard({
        id: "t_019",
        title: "Implement Release Train engine",
        description: "RAW_PROSE_EXCLUDED",
        target_release: "v0.2.0",
        semver_bump: "minor",
      });
      const receipt = store.addGitReceipt({
        id: "rec_019",
        card_id: "t_019",
        branch: "verified/t019-release",
        commitSha: "deadbeef1234567890",
        diffstat: "4 files changed, 420 insertions(+)",
        testCommand: "vp test run -- release.test.ts",
        verification_mode: "verified",
      });

      expect(getChangesetFilename(card.id)).toBe(".changeset/t_019.md");

      const md1 = emitChangesetMarkdown(card, receipt, "@t3tools/bates-release");
      const md2 = emitChangesetMarkdown(card, receipt, "@t3tools/bates-release");
      expect(md1).toBe(md2);
      expect(md1).toContain('---\n"@t3tools/bates-release": minor\n---');
      expect(md1).toContain("t_019: Implement Release Train engine");
      expect(md1).toContain("[VERIFIED]");
      expect(md1).toContain("deadbee");
      expect(md1).toContain("4 files changed, 420 insertions(+)");
      expect(md1).toContain("`vp test run -- release.test.ts` (exit 0)");
      expect(md1).not.toContain("RAW_PROSE_EXCLUDED");
      expect(md1).not.toContain("SECRET_TEST_OUTPUT_TAIL_PROSE");

      const noneCard = { ...card, semver_bump: "none" as const };
      const noneMd = emitChangesetMarkdown(noneCard, null, "@t3tools/bates-release");
      expect(noneMd).toContain("---\n---");
      expect(noneMd).toContain("[UNVERIFIED - no receipt recorded]");
    });
  });
});
