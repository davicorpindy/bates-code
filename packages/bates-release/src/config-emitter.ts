import type {
  BatesCard,
  BatesReceipt,
  BatesRelease,
  BatesReleaseStatus,
} from "@t3tools/contracts/bates";
import {
  compareAscii,
  formatReceiptBadge,
  formatShortShas,
  isArtifactReceipt,
  normalizeSingleLine,
} from "./changelog.ts";
import { compareSemver, formatSemver, parseSemver } from "./release-engine.ts";
import { releaseValidationError } from "./types.ts";

const RELEASE_PLEASE_SCHEMA_URL =
  "https://raw.githubusercontent.com/googleapis/release-please/main/schemas/config.json";

export interface ReleasePackageSpec {
  readonly path: string;
  readonly packageName: string;
  readonly releaseType?: string | undefined;
  readonly version?: string | undefined;
  readonly includeComponentInTag?: boolean | undefined;
}

export type ReleasePackagesInput =
  | ReadonlyArray<ReleasePackageSpec>
  | Readonly<Record<string, string | Omit<ReleasePackageSpec, "path">>>;

export interface ReleasePleasePackageEntry {
  readonly "release-type": string;
  readonly "package-name": string;
  readonly "include-component-in-tag": boolean;
}

export interface ReleasePleaseConfig {
  readonly $schema: string;
  readonly "separate-pull-requests": boolean;
  readonly packages: Record<string, ReleasePleasePackageEntry>;
}

export interface ReleasePleaseConfigOutput {
  readonly configJson: string;
  readonly manifestJson: string;
  readonly config: ReleasePleaseConfig;
  readonly manifest: Record<string, string>;
}

function normalizeManifestVersion(rawVersion: string): string {
  const parsed = parseSemver(rawVersion);
  const prerelease =
    parsed.prerelease !== null && parsed.prerelease !== "dev" ? parsed.prerelease : null;
  return formatSemver({
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
    prerelease,
  });
}

function resolveBaselineVersion(releases: ReadonlyArray<BatesRelease>): string {
  const statusPriority: ReadonlyArray<BatesReleaseStatus> = ["shipped", "proposed", "planned"];

  for (const status of statusPriority) {
    const matching = releases.filter((release) => release.status === status);
    if (matching.length === 0) continue;
    const sorted = [...matching].sort((a, b) => compareSemver(b.version, a.version));
    const highest = sorted[0];
    if (highest) {
      return normalizeManifestVersion(highest.version);
    }
  }

  return "0.0.0";
}

function normalizePackagesInput(packages: ReleasePackagesInput): ReleasePackageSpec[] {
  const specs: ReleasePackageSpec[] = [];

  if (Array.isArray(packages)) {
    for (const entry of packages) {
      specs.push(entry);
    }
  } else {
    const record = packages as Readonly<Record<string, string | Omit<ReleasePackageSpec, "path">>>;
    for (const pkgPath of Object.keys(record).sort(compareAscii)) {
      const value = record[pkgPath];
      if (typeof value === "string") {
        specs.push({ path: pkgPath, packageName: value });
      } else if (value) {
        specs.push({ path: pkgPath, ...value });
      }
    }
  }

  if (specs.length === 0) {
    throw releaseValidationError("At least one package is required to emit release-please config");
  }

  const seenPaths = new Set<string>();
  const normalized: ReleasePackageSpec[] = [];

  for (const spec of specs) {
    const pkgPath = spec.path.trim();
    const packageName = spec.packageName.trim();
    if (pkgPath.length === 0) {
      throw releaseValidationError("Package path must be a non-empty string", { spec });
    }
    if (packageName.length === 0) {
      throw releaseValidationError("Package name must be a non-empty string", { path: pkgPath });
    }
    if (seenPaths.has(pkgPath)) {
      throw releaseValidationError(
        `Duplicate package path in release-please config: '${pkgPath}'`,
        {
          path: pkgPath,
        },
      );
    }
    seenPaths.add(pkgPath);
    normalized.push({
      path: pkgPath,
      packageName,
      releaseType: spec.releaseType?.trim() || "node",
      version: spec.version !== undefined ? normalizeManifestVersion(spec.version) : undefined,
      includeComponentInTag: spec.includeComponentInTag ?? true,
    });
  }

  normalized.sort((a, b) => compareAscii(a.path, b.path));
  return normalized;
}

export function emitReleasePleaseConfig(
  releases: ReadonlyArray<BatesRelease>,
  packages: ReleasePackagesInput,
): ReleasePleaseConfigOutput {
  const normalizedPackages = normalizePackagesInput(packages);
  const baselineVersion = resolveBaselineVersion(releases);

  const packageEntries: Record<string, ReleasePleasePackageEntry> = {};
  const manifest: Record<string, string> = {};

  for (const pkg of normalizedPackages) {
    packageEntries[pkg.path] = {
      "release-type": pkg.releaseType ?? "node",
      "package-name": pkg.packageName,
      "include-component-in-tag": pkg.includeComponentInTag ?? true,
    };
    manifest[pkg.path] = pkg.version ?? baselineVersion;
  }

  const config: ReleasePleaseConfig = {
    $schema: RELEASE_PLEASE_SCHEMA_URL,
    "separate-pull-requests": true,
    packages: packageEntries,
  };

  return {
    configJson: `${JSON.stringify(config, null, 2)}\n`,
    manifestJson: `${JSON.stringify(manifest, null, 2)}\n`,
    config,
    manifest,
  };
}

export function getChangesetFilename(cardId: string): string {
  const trimmed = cardId.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    throw releaseValidationError(`Invalid card ID for changeset filename: '${cardId}'`, { cardId });
  }
  return `.changeset/${trimmed}.md`;
}

export function emitChangesetMarkdown(
  card: BatesCard,
  receipt: BatesReceipt | null | undefined,
  packageName: string,
): string {
  const trimmedCardId = card.id.trim();
  if (trimmedCardId.length === 0) {
    throw releaseValidationError("Card ID must be a non-empty string", { cardId: card.id });
  }
  const trimmedPackage = packageName.trim();
  if (trimmedPackage.length === 0) {
    throw releaseValidationError("packageName must be a non-empty string", { packageName });
  }

  const frontmatterLines =
    card.semver_bump === "none"
      ? ["---", "---"]
      : ["---", `${JSON.stringify(trimmedPackage)}: ${card.semver_bump}`, "---"];

  const title = normalizeSingleLine(card.title);
  const bodyLines: string[] = [`${trimmedCardId}: ${title}`, ""];

  if (receipt) {
    const badge = formatReceiptBadge(receipt.verification_mode);
    bodyLines.push(`- Verification: ${badge}`);
    if (isArtifactReceipt(receipt)) {
      const digests = receipt.artifacts.map((a) => `${a.kind}:${a.sha256.slice(0, 7)}`).join(", ");
      bodyLines.push(`- Artifacts: ${digests}`);
      if (receipt.oracle_command) {
        bodyLines.push(
          `- Oracle: \`${normalizeSingleLine(receipt.oracle_command)}\` (exit ${receipt.oracle_exit_code ?? "n/a"})`,
        );
      }
    } else {
      const shortShas = formatShortShas(receipt.commit_shas);
      const diffstat = normalizeSingleLine(receipt.diffstat) || "none";
      const branch = normalizeSingleLine(receipt.branch);
      const testCommand = normalizeSingleLine(receipt.test_command);
      bodyLines.push(`- Branch: \`${branch}\``);
      bodyLines.push(`- Commits: ${shortShas}`);
      bodyLines.push(`- Diffstat: ${diffstat}`);
      bodyLines.push(`- Test: \`${testCommand}\` (exit ${receipt.test_exit_code})`);
    }
  } else {
    bodyLines.push("- Verification: [UNVERIFIED - no receipt recorded]");
  }

  return `${frontmatterLines.join("\n")}\n\n${bodyLines.join("\n")}\n`;
}
