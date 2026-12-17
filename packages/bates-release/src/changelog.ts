import type {
  BatesArtifactReceipt,
  BatesCard,
  BatesGitReceipt,
  BatesReceipt,
  BatesSemverBump,
} from "@t3tools/contracts/bates";
import { releaseValidationError } from "./types.ts";

interface ChangelogGroupSpec {
  readonly bump: BatesSemverBump;
  readonly heading: string;
}

const CHANGELOG_GROUPS: ReadonlyArray<ChangelogGroupSpec> = [
  { bump: "major", heading: "Breaking" },
  { bump: "minor", heading: "Features" },
  { bump: "patch", heading: "Fixes" },
  { bump: "none", heading: "Other" },
] as const;

export function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function normalizeSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function formatShortShas(commitShas: ReadonlyArray<string>): string {
  if (commitShas.length === 0) {
    return "none";
  }
  return commitShas.map((sha) => sha.trim().slice(0, 7)).join(", ");
}

export type ReceiptChangelogBadge =
  | "[VERIFIED]"
  | "[VERIFIED_REMOTE]"
  | "[CLIENT_ATTESTED]"
  | "[AGENT_ASSERTED]";

const VERIFICATION_TRUST_RANK: Readonly<Record<BatesReceipt["verification_mode"], number>> = {
  verified: 4,
  verified_remote: 3,
  client_attested: 2,
  agent_asserted: 1,
};

export function formatReceiptBadge(
  verificationMode: BatesReceipt["verification_mode"],
): ReceiptChangelogBadge {
  switch (verificationMode) {
    case "verified":
      return "[VERIFIED]";
    case "verified_remote":
      return "[VERIFIED_REMOTE]";
    case "client_attested":
      return "[CLIENT_ATTESTED]";
    case "agent_asserted":
      return "[AGENT_ASSERTED]";
  }
}

export function isArtifactReceipt(receipt: BatesReceipt): receipt is BatesArtifactReceipt {
  return receipt.receipt_kind === "artifact";
}

export function isGitReceipt(receipt: BatesReceipt): receipt is BatesGitReceipt {
  return receipt.receipt_kind !== "artifact";
}

/**
 * Select the most authoritative receipt deterministically:
 * prefers highest trust tier, breaking ties by latest created_at and id.
 */
export function selectAuthoritativeReceipt(
  receipts: ReadonlyArray<BatesReceipt> | undefined,
): BatesReceipt | null {
  if (!receipts || receipts.length === 0) {
    return null;
  }

  const sorted = [...receipts].sort((a, b) => {
    const rankCmp =
      VERIFICATION_TRUST_RANK[a.verification_mode] - VERIFICATION_TRUST_RANK[b.verification_mode];
    if (rankCmp !== 0) {
      return rankCmp;
    }
    const createdCmp = compareAscii(a.created_at, b.created_at);
    return createdCmp !== 0 ? createdCmp : compareAscii(a.id, b.id);
  });

  return sorted[sorted.length - 1] ?? null;
}

function formatArtifactEvidence(receipt: BatesArtifactReceipt): string {
  const badge = formatReceiptBadge(receipt.verification_mode);
  const digests = receipt.artifacts.map((a) => `${a.kind}:${a.sha256.slice(0, 7)}`).join(", ");
  const oracle = receipt.oracle_command
    ? `; oracle: \`${normalizeSingleLine(receipt.oracle_command)}\` (exit ${receipt.oracle_exit_code ?? "n/a"})`
    : "";
  return `${badge} - artifacts: ${digests}${oracle}`;
}

function formatGitEvidence(receipt: BatesGitReceipt): string {
  const badge = formatReceiptBadge(receipt.verification_mode);
  const shortShas = formatShortShas(receipt.commit_shas);
  const diffstat = normalizeSingleLine(receipt.diffstat) || "none";
  const testCommand = normalizeSingleLine(receipt.test_command);
  return `${badge} - commits: ${shortShas}; diffstat: ${diffstat}; test: \`${testCommand}\` (exit ${receipt.test_exit_code})`;
}

function formatCardChangelogLine(card: BatesCard, receipt: BatesReceipt | null): string {
  const title = normalizeSingleLine(card.title);
  if (!receipt) {
    return `- **${card.id}** ${title} [UNVERIFIED - no receipt recorded]`;
  }
  const evidence = isArtifactReceipt(receipt)
    ? formatArtifactEvidence(receipt)
    : formatGitEvidence(receipt);
  return `- **${card.id}** ${title} ${evidence}`;
}

/**
 * Generate a deterministic, receipt-grounded Markdown changelog for a release version.
 * Cites only recorded card identifiers, titles, and receipt evidence.
 */
export function generateReceiptChangelog(
  version: string,
  cards: ReadonlyArray<BatesCard>,
  receiptsByCardId: ReadonlyMap<string, ReadonlyArray<BatesReceipt>>,
): string {
  const trimmedVersion = version.trim();
  if (trimmedVersion.length === 0) {
    throw releaseValidationError("Release version must be a non-empty string", { version });
  }

  const lines: string[] = [`## ${trimmedVersion}`];

  if (cards.length === 0) {
    lines.push("", "_No cards included in this release._", "");
    return lines.join("\n");
  }

  const grouped = new Map<BatesSemverBump, BatesCard[]>();
  for (const spec of CHANGELOG_GROUPS) {
    grouped.set(spec.bump, []);
  }
  for (const card of cards) {
    const bucket = grouped.get(card.semver_bump);
    if (bucket) {
      bucket.push(card);
    }
  }

  for (const spec of CHANGELOG_GROUPS) {
    const groupCards = grouped.get(spec.bump);
    if (!groupCards || groupCards.length === 0) {
      continue;
    }
    groupCards.sort((a, b) => compareAscii(a.id, b.id));
    lines.push("", `### ${spec.heading}`);
    for (const card of groupCards) {
      const receipt = selectAuthoritativeReceipt(receiptsByCardId.get(card.id));
      lines.push(formatCardChangelogLine(card, receipt));
    }
  }

  lines.push("");
  return lines.join("\n");
}
