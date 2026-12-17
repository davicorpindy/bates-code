import {
  BatesArtifactKind,
  BatesCategoryProfile,
  type BatesCategorySlug,
  BatesCompressionStyle,
  BatesIsolationMode,
  BatesModelPolicy,
  BatesModelTier,
  BatesVerificationOracle,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

import { CATEGORY_SLUGS, type CategoryCatalog, DEFAULT_CATEGORY_CATALOG } from "./catalog.ts";

const NonNegativeNumber = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

export class CategoryOverridesError extends Schema.TaggedError<CategoryOverridesError>()(
  "CategoryOverridesError",
  {
    path: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Invalid category overrides at ${this.path}: ${this.reason}`;
  }
}

export const CategoryVerificationOracleOverride = Schema.Struct({
  kind: Schema.optional(BatesVerificationOracle.fields.kind),
  commands: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  require_fresh_verifier: Schema.optional(Schema.Boolean),
  required_artifacts: Schema.optional(Schema.Array(BatesArtifactKind)),
});
export type CategoryVerificationOracleOverride = typeof CategoryVerificationOracleOverride.Type;

export const CategoryRoomZoneOverride = Schema.Struct({
  x: Schema.optional(NonNegativeInt),
  y: Schema.optional(NonNegativeInt),
  width: Schema.optional(PositiveInt),
  height: Schema.optional(PositiveInt),
  floor_style: Schema.optional(TrimmedNonEmptyString),
  sign_label: Schema.optional(TrimmedNonEmptyString),
});
export type CategoryRoomZoneOverride = typeof CategoryRoomZoneOverride.Type;

export const CategoryProfileOverride = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.String),
  hue: Schema.optional(TrimmedNonEmptyString),
  pstack_skills: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  compression_style: Schema.optional(BatesCompressionStyle),
  isolation_mode: Schema.optional(BatesIsolationMode),
  verification_oracle: Schema.optional(CategoryVerificationOracleOverride),
  default_model_tier: Schema.optional(BatesModelTier),
  model_policy: Schema.optional(BatesModelPolicy),
  wip_limit: Schema.optional(NonNegativeInt),
  budget_cap_usd: Schema.optional(Schema.NullOr(NonNegativeNumber)),
  room_zone: Schema.optional(CategoryRoomZoneOverride),
  system_prompt_prefix: Schema.optional(Schema.String),
});
export type CategoryProfileOverride = typeof CategoryProfileOverride.Type;

const CategoryOverridesBySlugSchema = Schema.Struct({
  researcher: Schema.optional(CategoryProfileOverride),
  architect: Schema.optional(CategoryProfileOverride),
  coder: Schema.optional(CategoryProfileOverride),
  "ui-designer": Schema.optional(CategoryProfileOverride),
  "qa-verifier": Schema.optional(CategoryProfileOverride),
  "unslop-reviewer": Schema.optional(CategoryProfileOverride),
  "docs-release": Schema.optional(CategoryProfileOverride),
});

const CategoryOverridesFileSchema = Schema.Struct({
  researcher: Schema.optional(CategoryProfileOverride),
  architect: Schema.optional(CategoryProfileOverride),
  coder: Schema.optional(CategoryProfileOverride),
  "ui-designer": Schema.optional(CategoryProfileOverride),
  "qa-verifier": Schema.optional(CategoryProfileOverride),
  "unslop-reviewer": Schema.optional(CategoryProfileOverride),
  "docs-release": Schema.optional(CategoryProfileOverride),
  categories: Schema.optional(CategoryOverridesBySlugSchema),
});

export type CategoryOverridesMap = Partial<Record<BatesCategorySlug, CategoryProfileOverride>>;

const decodeOverridesFileExit = Schema.decodeUnknownExit(CategoryOverridesFileSchema, {
  onExcessProperty: "error",
});

const decodeCategoryProfileSync = Schema.decodeUnknownSync(BatesCategoryProfile, {
  onExcessProperty: "error",
});

function formatSchemaCause(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return Schema.isSchemaError(error) ? error.message.replace(/\s*\n\s*/g, " ") : String(error);
}

/** Parse and validate raw `.bates/categories.toml` text fail-closed. */
export const parseCategoryOverridesToml = Effect.fn("parseCategoryOverridesToml")(function* (
  tomlText: string,
  sourcePath = ".bates/categories.toml",
) {
  const rawParsed = yield* Effect.try({
    try: () => parseToml(tomlText) as unknown,
    catch: (cause) =>
      new CategoryOverridesError({
        path: sourcePath,
        reason: "failed to parse TOML syntax",
        cause,
      }),
  });

  const decoded = decodeOverridesFileExit(rawParsed);
  if (Exit.isFailure(decoded)) {
    return yield* new CategoryOverridesError({
      path: sourcePath,
      reason: formatSchemaCause(decoded.cause),
      cause: decoded.cause,
    });
  }

  const doc = decoded.value;
  const merged: Record<string, CategoryProfileOverride> = {};
  for (const slug of CATEGORY_SLUGS) {
    const topLevel = doc[slug];
    const nested = doc.categories?.[slug];
    if (topLevel !== undefined && nested !== undefined) {
      return yield* new CategoryOverridesError({
        path: sourcePath,
        reason: `duplicate override for category '${slug}' in top-level and [categories.${slug}]`,
      });
    }
    const entry = topLevel ?? nested;
    if (entry !== undefined) {
      merged[slug] = entry;
    }
  }

  return merged as CategoryOverridesMap;
});

/** Load and validate `<projectRoot>/.bates/categories.toml`. Missing file returns `{}`. */
export const loadProjectCategoryOverrides = Effect.fn("loadProjectCategoryOverrides")(function* (
  projectRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configPath = path.join(projectRoot, ".bates", "categories.toml");

  const exists = yield* fs.exists(configPath).pipe(
    Effect.mapError(
      (cause) =>
        new CategoryOverridesError({
          path: configPath,
          reason: "could not check categories.toml existence",
          cause,
        }),
    ),
  );
  if (!exists) {
    return {} as CategoryOverridesMap;
  }

  const rawText = yield* fs.readFileString(configPath).pipe(
    Effect.mapError(
      (cause) =>
        new CategoryOverridesError({
          path: configPath,
          reason: "could not read categories.toml",
          cause,
        }),
    ),
  );

  return yield* parseCategoryOverridesToml(rawText, configPath);
});

function mergeModelPolicy(
  base: BatesCategoryProfile["model_policy"],
  override: CategoryProfileOverride["model_policy"],
): BatesCategoryProfile["model_policy"] {
  if (override === undefined) return base;
  if (base === undefined) return override;
  const allowed_models = override.allowed_models ?? base.allowed_models;
  const default_model = override.default_model ?? base.default_model;
  const preferred_tier = override.preferred_tier ?? base.preferred_tier;
  const require_tests_before_done =
    override.require_tests_before_done ?? base.require_tests_before_done;
  return {
    ...(allowed_models !== undefined ? { allowed_models } : {}),
    ...(default_model !== undefined ? { default_model } : {}),
    ...(preferred_tier !== undefined ? { preferred_tier } : {}),
    ...(require_tests_before_done !== undefined ? { require_tests_before_done } : {}),
  };
}

function mergeVerificationOracle(
  base: BatesCategoryProfile["verification_oracle"],
  override: CategoryProfileOverride["verification_oracle"],
): BatesCategoryProfile["verification_oracle"] {
  if (override === undefined) return base;
  const required_artifacts = override.required_artifacts ?? base.required_artifacts;
  return {
    kind: override.kind ?? base.kind,
    commands: override.commands ?? base.commands,
    require_fresh_verifier: override.require_fresh_verifier ?? base.require_fresh_verifier,
    ...(required_artifacts !== undefined ? { required_artifacts } : {}),
  };
}

function mergeRoomZone(
  base: BatesCategoryProfile["room_zone"],
  override: CategoryProfileOverride["room_zone"],
): BatesCategoryProfile["room_zone"] {
  if (override === undefined) return base;
  const floor_style = override.floor_style ?? base.floor_style;
  const sign_label = override.sign_label ?? base.sign_label;
  return {
    x: override.x ?? base.x,
    y: override.y ?? base.y,
    width: override.width ?? base.width,
    height: override.height ?? base.height,
    ...(floor_style !== undefined ? { floor_style } : {}),
    ...(sign_label !== undefined ? { sign_label } : {}),
  };
}

/** Merge a validated override onto the default category profile and re-validate the result. */
export function resolveCategoryProfile(
  slug: BatesCategorySlug,
  overrides?: CategoryOverridesMap,
  baseCatalog: CategoryCatalog = DEFAULT_CATEGORY_CATALOG,
): BatesCategoryProfile {
  const base = baseCatalog[slug];
  const override = overrides?.[slug];
  if (override === undefined) {
    return base;
  }

  const mergedModelPolicy = mergeModelPolicy(base.model_policy, override.model_policy);
  const mergedPromptPrefix = override.system_prompt_prefix ?? base.system_prompt_prefix;

  const candidate: BatesCategoryProfile = {
    slug: base.slug,
    name: override.name ?? base.name,
    description: override.description ?? base.description,
    hue: override.hue ?? base.hue,
    pstack_skills: override.pstack_skills ?? base.pstack_skills,
    compression_style: override.compression_style ?? base.compression_style,
    isolation_mode: override.isolation_mode ?? base.isolation_mode,
    verification_oracle: mergeVerificationOracle(
      base.verification_oracle,
      override.verification_oracle,
    ),
    default_model_tier: override.default_model_tier ?? base.default_model_tier,
    wip_limit: override.wip_limit ?? base.wip_limit,
    budget_cap_usd:
      override.budget_cap_usd !== undefined ? override.budget_cap_usd : base.budget_cap_usd,
    room_zone: mergeRoomZone(base.room_zone, override.room_zone),
    ...(mergedModelPolicy !== undefined ? { model_policy: mergedModelPolicy } : {}),
    ...(mergedPromptPrefix !== undefined ? { system_prompt_prefix: mergedPromptPrefix } : {}),
  };

  return decodeCategoryProfileSync(candidate);
}

export function resolveCategoryCatalog(
  overrides?: CategoryOverridesMap,
  baseCatalog: CategoryCatalog = DEFAULT_CATEGORY_CATALOG,
): CategoryCatalog {
  return {
    researcher: resolveCategoryProfile("researcher", overrides, baseCatalog),
    architect: resolveCategoryProfile("architect", overrides, baseCatalog),
    coder: resolveCategoryProfile("coder", overrides, baseCatalog),
    "ui-designer": resolveCategoryProfile("ui-designer", overrides, baseCatalog),
    "qa-verifier": resolveCategoryProfile("qa-verifier", overrides, baseCatalog),
    "unslop-reviewer": resolveCategoryProfile("unslop-reviewer", overrides, baseCatalog),
    "docs-release": resolveCategoryProfile("docs-release", overrides, baseCatalog),
  };
}
