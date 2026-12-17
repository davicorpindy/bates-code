import type {
  BatesCard,
  BatesCardView,
  BatesColumn,
  BatesReceipt,
  BatesRelease,
  BatesReleaseBump,
  BatesSemverBump,
} from "@t3tools/contracts/bates";

import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

import {
  compareAscii,
  formatReceiptBadge,
  formatShortShas,
  generateReceiptChangelog,
  isArtifactReceipt,
  selectAuthoritativeReceipt,
} from "../../../../../packages/bates-release/src/changelog.ts";
import {
  emitChangesetMarkdown,
  emitReleasePleaseConfig,
  getChangesetFilename,
} from "../../../../../packages/bates-release/src/config-emitter.ts";
import { compareSemver } from "../../../../../packages/bates-release/src/release-engine.ts";

export { formatReceiptBadge, formatShortShas, isArtifactReceipt, selectAuthoritativeReceipt };

export type ReleaseCardItem = BatesCard | BatesCardView;

export interface ReleaseExecutionActions {
  readonly write_changelog: boolean;
  readonly bump_package_version: boolean;
  readonly create_git_tag: boolean;
  readonly publish_github_release: boolean;
}

export interface ReleaseExecutionPlanStep {
  readonly id: keyof ReleaseExecutionActions;
  readonly label: string;
  readonly enabled: boolean;
  readonly status: "pending" | "ready" | "blocked";
  readonly detail: string;
}

export interface ReleaseExecutionPlan {
  readonly release_id: string;
  readonly version: string;
  readonly tag_name: string;
  readonly repo_path: string;
  readonly changelog_path: string;
  readonly changelog_entry: string;
  readonly changelog_already_present: boolean;
  readonly package_json_path: string;
  readonly current_package_version: string | null;
  readonly next_package_version: string;
  readonly git_clean: boolean;
  readonly git_head: string | null;
  readonly tag_exists: boolean;
  readonly steps: ReadonlyArray<ReleaseExecutionPlanStep>;
}

export interface ExecutionStepResult {
  readonly step: string;
  readonly status: "ok" | "skipped" | "failed";
  readonly detail: string;
}

export interface MilestoneProgress {
  readonly total: number;
  readonly done: number;
  readonly review: number;
  readonly inProgress: number;
  readonly ready: number;
  readonly blocked: number;
  readonly backlog: number;
  readonly percent: number;
  readonly isComplete: boolean;
}

export interface ReleaseCardPartition {
  readonly orderedReleases: ReadonlyArray<BatesRelease>;
  readonly byReleaseId: Readonly<Record<string, ReadonlyArray<ReleaseCardItem>>>;
  readonly unassigned: ReadonlyArray<ReleaseCardItem>;
}

export interface BumpBadgeMeta {
  readonly bump: BatesSemverBump;
  readonly label: string;
  readonly variant: "error" | "info" | "warning" | "secondary";
}

export const DEFAULT_EXECUTION_ACTIONS: ReleaseExecutionActions = {
  write_changelog: false,
  bump_package_version: false,
  create_git_tag: false,
  publish_github_release: false,
};

const BUMP_RANK: Readonly<Record<BatesSemverBump, number>> = {
  major: 0,
  minor: 1,
  patch: 2,
  none: 3,
};

export const COLUMN_LABELS: Readonly<Record<BatesColumn, string>> = {
  backlog: "backlog",
  ready: "ready",
  in_progress: "in_progress",
  review: "review",
  blocked: "blocked",
  done: "done",
  archived: "archived",
};

function compareVersionsSafe(a: string, b: string): number {
  try {
    return compareSemver(a, b);
  } catch {
    return compareAscii(a, b);
  }
}

function normalizeReleaseKey(version: string): string {
  return version.trim().replace(/^v/, "").replace(/-dev$/, "");
}

/** Sort releases in deterministic ascending SemVer order. */
export function sortReleasesBySemver(releases: ReadonlyArray<BatesRelease>): BatesRelease[] {
  return [...releases].toSorted((a, b) => {
    const versionCmp = compareVersionsSafe(a.version, b.version);
    return versionCmp !== 0 ? versionCmp : compareAscii(a.id, b.id);
  });
}

/**
 * Compute completion progress (`done` cards / total tagged cards) for a release milestone.
 * When `targetRelease` is provided, filters `cards` to that release first.
 */
export function computeMilestoneProgress(
  cards: ReadonlyArray<ReleaseCardItem>,
  targetRelease?: string,
): MilestoneProgress {
  const scoped =
    targetRelease !== undefined
      ? cards.filter((card) => {
          if (!card.target_release) return false;
          if (card.target_release.trim() === targetRelease.trim()) return true;
          return normalizeReleaseKey(card.target_release) === normalizeReleaseKey(targetRelease);
        })
      : cards;

  let done = 0;
  let review = 0;
  let inProgress = 0;
  let ready = 0;
  let blocked = 0;
  let backlog = 0;

  scoped.forEach((card) => {
    switch (card.column) {
      case "done":
        done += 1;
        break;
      case "review":
        review += 1;
        break;
      case "in_progress":
        inProgress += 1;
        break;
      case "ready":
        ready += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
      case "backlog":
      case "archived":
        backlog += 1;
        break;
    }
  });

  const total = scoped.length;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);

  return {
    total,
    done,
    review,
    inProgress,
    ready,
    blocked,
    backlog,
    percent,
    isComplete: total > 0 && done === total,
  };
}

/**
 * Partition cards into ordered release milestones by `target_release`,
 * matching exact versions first and falling back to `-dev`-stripped versions.
 */
export function partitionReleaseCards(
  releases: ReadonlyArray<BatesRelease>,
  cards: ReadonlyArray<ReleaseCardItem>,
): ReleaseCardPartition {
  const orderedReleases = sortReleasesBySemver(releases);
  const byReleaseId: Record<string, ReleaseCardItem[]> = {};
  const exactVersionToReleaseId = new Map<string, string>();
  const normalizedVersionToReleaseId = new Map<string, string>();

  orderedReleases.forEach((release) => {
    byReleaseId[release.id] = [];
    const exactKey = release.version.trim().replace(/^v/, "");
    if (!exactVersionToReleaseId.has(exactKey)) {
      exactVersionToReleaseId.set(exactKey, release.id);
    }
    const normKey = normalizeReleaseKey(release.version);
    if (!normalizedVersionToReleaseId.has(normKey)) {
      normalizedVersionToReleaseId.set(normKey, release.id);
    }
  });

  const unassigned: ReleaseCardItem[] = [];

  cards.forEach((card) => {
    const rawTarget = card.target_release?.trim() ?? "";
    if (rawTarget.length === 0) {
      unassigned.push(card);
      return;
    }

    const stripped = rawTarget.replace(/^v/, "");
    const matchedReleaseId =
      exactVersionToReleaseId.get(stripped) ??
      normalizedVersionToReleaseId.get(normalizeReleaseKey(stripped));

    if (matchedReleaseId !== undefined) {
      const bucket = byReleaseId[matchedReleaseId];
      if (bucket) {
        bucket.push(card);
        return;
      }
    }

    unassigned.push(card);
  });

  orderedReleases.forEach((release) => {
    const bucket = byReleaseId[release.id];
    if (!bucket) return;
    bucket.sort((a, b) => {
      const bumpDiff = BUMP_RANK[a.semver_bump] - BUMP_RANK[b.semver_bump];
      if (bumpDiff !== 0) return bumpDiff;
      return compareAscii(a.id, b.id);
    });
  });

  unassigned.sort((a, b) => compareAscii(a.id, b.id));

  return {
    orderedReleases,
    byReleaseId,
    unassigned,
  };
}

export function formatBumpBadge(bump: BatesSemverBump | BatesReleaseBump): BumpBadgeMeta {
  switch (bump) {
    case "major":
      return { bump: "major", label: "major", variant: "error" };
    case "minor":
      return { bump: "minor", label: "minor", variant: "info" };
    case "patch":
      return { bump: "patch", label: "patch", variant: "warning" };
    case "none":
      return { bump: "none", label: "none", variant: "secondary" };
  }
}

export function proposeNextReleaseBump(cards: ReadonlyArray<ReleaseCardItem>): BatesReleaseBump {
  let hasMajor = false;
  let hasMinor = false;
  cards.forEach((card) => {
    if (card.semver_bump === "major") {
      hasMajor = true;
    } else if (card.semver_bump === "minor") {
      hasMinor = true;
    }
  });
  if (hasMajor) return "major";
  if (hasMinor) return "minor";
  return "patch";
}

function isCardViewWithReceipt(
  card: ReleaseCardItem,
): card is BatesCardView & { readonly latest_receipt: BatesReceipt } {
  return (
    "latest_receipt" in card && card.latest_receipt !== null && card.latest_receipt !== undefined
  );
}

/**
 * Combine `card.latest_receipt` fields (from `BatesCardView`) with any explicit
 * `receiptsByCardId` map, deduplicating by receipt ID.
 */
export function mergeCardReceipts(
  cards: ReadonlyArray<ReleaseCardItem>,
  receiptsByCardId?: ReadonlyMap<string, ReadonlyArray<BatesReceipt>>,
): Map<string, BatesReceipt[]> {
  const merged = new Map<string, BatesReceipt[]>();

  if (receiptsByCardId) {
    receiptsByCardId.forEach((list, cardId) => {
      merged.set(cardId, [...list]);
    });
  }

  cards.forEach((card) => {
    if (!isCardViewWithReceipt(card)) return;
    const existing = merged.get(card.id) ?? [];
    if (!existing.some((item) => item.id === card.latest_receipt.id)) {
      merged.set(card.id, [...existing, card.latest_receipt]);
    }
  });

  return merged;
}

/**
 * Generate a deterministic, receipt-grounded Markdown changelog preview supporting
 * both Git receipts and Artifact receipts.
 */
export function generateReceiptChangelogPreview(
  version: string,
  cards: ReadonlyArray<ReleaseCardItem>,
  receiptsByCardId?: ReadonlyMap<string, ReadonlyArray<BatesReceipt>>,
): string {
  const safeVersion = version.trim() || "0.0.0-dev";
  const mergedReceipts = mergeCardReceipts(cards, receiptsByCardId);
  return generateReceiptChangelog(safeVersion, cards, mergedReceipts);
}

function inferPackageNameForCard(card: ReleaseCardItem): string {
  const repo = card.repo?.trim() ?? "";
  if (repo.startsWith("@")) {
    return repo;
  }
  switch (card.department) {
    case "frontend":
    case "art":
    case "sound":
      return "@t3tools/web";
    case "qa":
      return "@t3tools/bates-release";
    case "release":
      return "@t3tools/bates-policy";
    case "core":
    default:
      return "@t3tools/contracts";
  }
}

export function buildReleasePleaseConfigPreview(
  releases: ReadonlyArray<BatesRelease>,
  cards: ReadonlyArray<ReleaseCardItem>,
): string {
  const pkgPaths: Record<string, string> = {
    "packages/contracts": "@t3tools/contracts",
    "apps/web": "@t3tools/web",
  };

  cards.forEach((card) => {
    const pkgName = inferPackageNameForCard(card);
    const shortName = pkgName.replace(/^@[^/]+\//, "");
    const pkgPath = pkgName === "@t3tools/web" ? "apps/web" : `packages/${shortName}`;
    pkgPaths[pkgPath] = pkgName;
  });

  return emitReleasePleaseConfig(releases, pkgPaths).configJson;
}

export function buildChangesetSnippetPreview(
  card: ReleaseCardItem,
  receipt: BatesReceipt | null,
): { readonly filename: string; readonly content: string } {
  const pkgName = inferPackageNameForCard(card);
  return {
    filename: getChangesetFilename(card.id),
    content: emitChangesetMarkdown(card, receipt, pkgName),
  };
}

/**
 * Build a deterministic dry-run execution plan for a release milestone and checklist.
 * Marks enabled steps `blocked` if the release is already shipped or has unverified cards
 * when tagging/publishing is requested; otherwise `ready` when enabled and `pending` when off.
 */
export function buildOfflineDryRunPlan(
  release: BatesRelease,
  cards: ReadonlyArray<ReleaseCardItem>,
  actions: ReleaseExecutionActions,
  tagDraft?: string,
  receiptsByCardId?: ReadonlyMap<string, ReadonlyArray<BatesReceipt>>,
  resolve: MessageResolver = mSource,
): ReleaseExecutionPlan {
  const cleanVersion = release.version.trim().replace(/^v/, "") || "0.0.0-dev";
  const tagName =
    tagDraft?.trim() ||
    release.tag_name?.trim() ||
    (release.version.trim().startsWith("v") ? release.version.trim() : `v${cleanVersion}`);

  const mergedReceipts = mergeCardReceipts(cards, receiptsByCardId);
  const changelogEntry =
    release.changelog_md.trim().length > 0
      ? release.changelog_md
      : generateReceiptChangelogPreview(release.version, cards, mergedReceipts);

  const unverifiedCount = cards.filter(
    (card) => selectAuthoritativeReceipt(mergedReceipts.get(card.id)) === null,
  ).length;
  const incompleteCount = cards.filter((card) => card.column !== "done").length;
  const tagAlreadyShipped = release.status === "shipped" && Boolean(release.tag_name);

  const resolveStepStatus = (
    enabled: boolean,
    blocksOnIncomplete: boolean,
  ): "pending" | "ready" | "blocked" => {
    if (!enabled) return "pending";
    if (tagAlreadyShipped) return "blocked";
    if (blocksOnIncomplete && incompleteCount > 0) return "blocked";
    return "ready";
  };

  const disabledDetail = resolve(msg("Opt-in disabled"));

  const steps: ReleaseExecutionPlanStep[] = [
    {
      id: "write_changelog",
      label: resolve(msg("Update CHANGELOG.md")),
      enabled: actions.write_changelog,
      status: resolveStepStatus(actions.write_changelog, false),
      detail: !actions.write_changelog
        ? disabledDetail
        : unverifiedCount > 0
          ? resolve(msg`Will prepend ## ${cleanVersion} (${unverifiedCount} unverified card note)`)
          : resolve(msg`Will prepend ## ${cleanVersion} to CHANGELOG.md (dry-run)`),
    },
    {
      id: "bump_package_version",
      label: resolve(msg("Bump package.json version")),
      enabled: actions.bump_package_version,
      status: resolveStepStatus(actions.bump_package_version, false),
      detail: actions.bump_package_version
        ? resolve(msg`Will set package.json version to ${cleanVersion} (dry-run)`)
        : disabledDetail,
    },
    {
      id: "create_git_tag",
      label: resolve(msg`Commit & create annotated Git tag (${tagName})`),
      enabled: actions.create_git_tag,
      status: resolveStepStatus(actions.create_git_tag, true),
      detail: !actions.create_git_tag
        ? disabledDetail
        : tagAlreadyShipped
          ? resolve(msg`Tag ${tagName} already shipped`)
          : incompleteCount > 0
            ? resolve(msg`Blocked: ${incompleteCount} card(s) not yet in done`)
            : resolve(msg`Will create annotated tag ${tagName} (dry-run)`),
    },
    {
      id: "publish_github_release",
      label: resolve(msg("Publish GitHub Release (gh release create)")),
      enabled: actions.publish_github_release,
      status: resolveStepStatus(actions.publish_github_release, true),
      detail: !actions.publish_github_release
        ? disabledDetail
        : tagAlreadyShipped
          ? resolve(msg`Release ${tagName} already shipped`)
          : incompleteCount > 0
            ? resolve(msg`Blocked: ${incompleteCount} card(s) not yet in done`)
            : resolve(msg`Will run gh release create ${tagName} (dry-run)`),
    },
  ];

  return {
    release_id: release.id,
    version: cleanVersion,
    tag_name: tagName,
    repo_path: "(dry-run preview)",
    changelog_path: "CHANGELOG.md",
    changelog_entry: changelogEntry,
    changelog_already_present: false,
    package_json_path: "package.json",
    current_package_version: null,
    next_package_version: cleanVersion,
    git_clean: true,
    git_head: null,
    tag_exists: tagAlreadyShipped,
    steps,
  };
}

export function formatShortTimestamp(iso: string | null): string {
  if (!iso) return "pending";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return `${new Date(parsed).toISOString().slice(0, 16).replace("T", " ")}Z`;
}
