import {
  BatesActorContext,
  BatesSemverBump,
  type BatesCard,
  type BatesEvent,
  type BatesReceipt,
  type BatesRelease,
  type BatesReleaseBump,
} from "@t3tools/contracts/bates";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { compareAscii, generateReceiptChangelog, selectAuthoritativeReceipt } from "./changelog.ts";
import {
  releaseNotFoundError,
  releasePolicyDeniedError,
  releaseValidationError,
  releaseVersionConflictError,
  type ReleaseStore,
} from "./types.ts";

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const decodeActorExit = Schema.decodeUnknownExit(BatesActorContext);
const decodeSemverBumpExit = Schema.decodeUnknownExit(BatesSemverBump);

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | null;
  readonly build: string | null;
}

export interface BumpSemverOptions {
  readonly preOneZero?: boolean | undefined;
  readonly allowMajorOneZero?: boolean | undefined;
  readonly preserveDev?: boolean | undefined;
}

export interface ProposeSemverReleaseInput {
  readonly targetRelease: string;
  readonly currentVersion: string;
  readonly theme?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly preOneZero?: boolean | undefined;
  readonly allowMajorOneZero?: boolean | undefined;
  readonly preserveDev?: boolean | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface ReleaseProposalRationale {
  readonly totalCards: number;
  readonly breakingCount: number;
  readonly featureCount: number;
  readonly fixCount: number;
  readonly noneCount: number;
  readonly unverifiedCount: number;
  readonly preOneZeroApplied: boolean;
  readonly requiresMajorConfirmation: boolean;
}

export interface ProposeSemverReleaseResult {
  readonly release: BatesRelease;
  readonly event: BatesEvent;
  readonly proposedBump: BatesReleaseBump;
  readonly nextVersion: string;
  readonly rationale: ReleaseProposalRationale;
  readonly changelogMd: string;
  readonly cards: ReadonlyArray<BatesCard>;
}

export interface ConfirmAndShipOptions {
  readonly tagName?: string | undefined;
  readonly confirmedAt?: string | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface ConfirmAndShipResult {
  readonly release: BatesRelease;
  readonly event: BatesEvent;
}

export function parseSemver(version: string): ParsedSemver {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) {
    throw releaseValidationError(`Invalid SemVer version: '${version}'`, { version });
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
    build: match[5] ?? null,
  };
}

export function formatSemver(
  parsed: Pick<ParsedSemver, "major" | "minor" | "patch" | "prerelease">,
): string {
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease ? `${base}-${parsed.prerelease}` : base;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return compareAscii(pa.prerelease, pb.prerelease);
}

/**
 * Apply Smart SemVer 2.0.0 bump rules.
 * Under 0.x policy (major === 0), major intents bump minor unless allowMajorOneZero is true
 * or preOneZero is explicitly false. Strips '-dev' by default unless preserveDev is true.
 */
export function bumpSemver(
  currentVersion: string,
  bump: BatesSemverBump | BatesReleaseBump,
  options: BumpSemverOptions = {},
): string {
  const bumpExit = decodeSemverBumpExit(bump);
  if (!Exit.isSuccess(bumpExit)) {
    throw releaseValidationError(`Invalid SemVer bump intent: '${String(bump)}'`, { bump });
  }

  const parsed = parseSemver(currentVersion);
  let { major, minor, patch } = parsed;

  const usePreOneZero =
    major === 0 && (options.allowMajorOneZero === true ? false : (options.preOneZero ?? true));

  switch (bumpExit.value) {
    case "major":
      if (usePreOneZero) {
        minor += 1;
        patch = 0;
      } else {
        major += 1;
        minor = 0;
        patch = 0;
      }
      break;
    case "minor":
      minor += 1;
      patch = 0;
      break;
    case "patch":
      patch += 1;
      break;
    case "none":
      break;
  }

  const prerelease = options.preserveDev === true && parsed.prerelease === "dev" ? "dev" : null;
  return formatSemver({ major, minor, patch, prerelease });
}

function validateActorContext(actor: BatesActorContext): BatesActorContext {
  const exit = decodeActorExit(actor);
  if (!Exit.isSuccess(exit)) {
    throw releaseValidationError("Invalid actor context", { actor });
  }
  return exit.value;
}

function groupReceiptsByCardId(
  cards: ReadonlyArray<BatesCard>,
  receipts: ReadonlyArray<BatesReceipt>,
): Map<string, BatesReceipt[]> {
  const cardIdSet = new Set(cards.map((card) => card.id));
  const grouped = new Map<string, BatesReceipt[]>();
  for (const receipt of receipts) {
    if (!cardIdSet.has(receipt.card_id)) continue;
    const existing = grouped.get(receipt.card_id);
    if (existing) {
      existing.push(receipt);
    } else {
      grouped.set(receipt.card_id, [receipt]);
    }
  }
  return grouped;
}

export async function proposeSemverRelease(
  store: ReleaseStore,
  input: ProposeSemverReleaseInput,
  actor: BatesActorContext,
): Promise<ProposeSemverReleaseResult> {
  const validActor = validateActorContext(actor);
  const targetRelease = input.targetRelease.trim();
  if (targetRelease.length === 0) {
    throw releaseValidationError("targetRelease must be a non-empty string", {
      targetRelease: input.targetRelease,
    });
  }

  const parsedCurrent = parseSemver(input.currentVersion);
  const rawCards = await store.listCards({ target_release: targetRelease });
  const cards = [...rawCards].sort((a, b) => compareAscii(a.id, b.id));

  const allReceipts = await store.listReceipts();
  const receiptsByCardId = groupReceiptsByCardId(cards, allReceipts);

  let breakingCount = 0;
  let featureCount = 0;
  let fixCount = 0;
  let noneCount = 0;
  let unverifiedCount = 0;

  for (const card of cards) {
    switch (card.semver_bump) {
      case "major":
        breakingCount += 1;
        break;
      case "minor":
        featureCount += 1;
        break;
      case "patch":
        fixCount += 1;
        break;
      case "none":
        noneCount += 1;
        break;
    }

    const authoritative = selectAuthoritativeReceipt(receiptsByCardId.get(card.id));
    const isVerifiedMode =
      authoritative !== null &&
      (authoritative.verification_mode === "verified" ||
        authoritative.verification_mode === "verified_remote");
    if (!isVerifiedMode) {
      unverifiedCount += 1;
    }
  }

  const proposedBump: BatesReleaseBump =
    breakingCount > 0 ? "major" : featureCount > 0 ? "minor" : "patch";

  const preOneZeroApplied =
    parsedCurrent.major === 0 &&
    proposedBump === "major" &&
    input.allowMajorOneZero !== true &&
    (input.preOneZero ?? true);

  const requiresMajorConfirmation =
    parsedCurrent.major === 0 && breakingCount > 0 && input.allowMajorOneZero !== true;

  const nextVersion = bumpSemver(input.currentVersion, proposedBump, {
    preOneZero: input.preOneZero,
    allowMajorOneZero: input.allowMajorOneZero,
    preserveDev: input.preserveDev,
  });

  const changelogMd = generateReceiptChangelog(nextVersion, cards, receiptsByCardId);

  const existingById = input.releaseId ? await store.getRelease(input.releaseId) : null;
  const existingReleases = existingById ? [] : await store.listReleases();
  const existingByVersion =
    existingById ?? existingReleases.find((release) => release.version === nextVersion) ?? null;

  let persisted: { readonly release: BatesRelease; readonly event: BatesEvent };
  if (existingByVersion) {
    if (existingByVersion.status === "shipped") {
      throw releaseVersionConflictError(
        `Release '${existingByVersion.id}' for version '${nextVersion}' is already shipped`,
        { release_id: existingByVersion.id, version: nextVersion },
      );
    }
    persisted = await store.updateRelease(
      {
        id: existingByVersion.id,
        version: nextVersion,
        bump: proposedBump,
        ...(input.theme !== undefined ? { theme: input.theme } : {}),
        status: "proposed",
        changelog_md: changelogMd,
        ...(input.idempotencyKey !== undefined ? { idempotency_key: input.idempotencyKey } : {}),
      },
      validActor,
    );
  } else {
    persisted = await store.createRelease(
      {
        ...(input.releaseId !== undefined ? { id: input.releaseId } : {}),
        version: nextVersion,
        bump: proposedBump,
        theme: input.theme ?? "",
        status: "proposed",
        changelog_md: changelogMd,
        ...(input.idempotencyKey !== undefined ? { idempotency_key: input.idempotencyKey } : {}),
      },
      validActor,
    );
  }

  return {
    release: persisted.release,
    event: persisted.event,
    proposedBump,
    nextVersion,
    rationale: {
      totalCards: cards.length,
      breakingCount,
      featureCount,
      fixCount,
      noneCount,
      unverifiedCount,
      preOneZeroApplied,
      requiresMajorConfirmation,
    },
    changelogMd,
    cards,
  };
}

/**
 * Confirm and ship a proposed/planned release.
 * Enforces a fail-closed human operator gate: only actor_type === 'user' is permitted.
 */
export async function confirmAndShipRelease(
  store: ReleaseStore,
  releaseId: string,
  actor: BatesActorContext,
  options: ConfirmAndShipOptions = {},
): Promise<ConfirmAndShipResult> {
  const validActor = validateActorContext(actor);
  if (validActor.actor_type !== "user") {
    throw releasePolicyDeniedError(
      `Human operator gate: actor_type '${validActor.actor_type}' cannot confirm or ship releases`,
      {
        release_id: releaseId,
        actor_type: validActor.actor_type,
        actor_id: validActor.actor_id,
      },
    );
  }

  const trimmedId = releaseId.trim();
  if (trimmedId.length === 0) {
    throw releaseValidationError("releaseId must be a non-empty string", { releaseId });
  }

  const existing = await store.getRelease(trimmedId);
  if (!existing) {
    throw releaseNotFoundError(`Release not found: ${trimmedId}`, { release_id: trimmedId });
  }

  if (existing.status === "shipped" && options.idempotencyKey === undefined) {
    throw releaseVersionConflictError(
      `Release '${trimmedId}' (${existing.version}) is already shipped`,
      { release_id: trimmedId, version: existing.version },
    );
  }

  const defaultTag = existing.version.startsWith("v") ? existing.version : `v${existing.version}`;
  const tagName = (options.tagName ?? defaultTag).trim();
  if (tagName.length === 0) {
    throw releaseValidationError("tagName must be a non-empty string", {
      tagName: options.tagName,
    });
  }

  const confirmedAt = options.confirmedAt ?? DateTime.formatIso(DateTime.nowUnsafe());

  return store.updateRelease(
    {
      id: trimmedId,
      status: "shipped",
      confirmed_by: validActor.actor_id,
      confirmed_at: confirmedAt,
      tag_name: tagName,
      ...(options.idempotencyKey !== undefined ? { idempotency_key: options.idempotencyKey } : {}),
    },
    validActor,
  );
}
