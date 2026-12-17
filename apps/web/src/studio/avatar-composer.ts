/**
 * Seeded procedural modular paper-doll avatar composer & multi-frame Canvas 2D
 * renderer (6 skins x 10 hairstyles x 9 hair colors x 8 outfits x 8 colorways
 * x 8 accessories x department badges & desk quirks).
 */

import type { BatesAvatarConfig } from "@t3tools/contracts/bates";
import {
  type StudioDepartmentId,
  mapCategoryToStudioDepartment,
  type PixelBounds,
} from "./palette";

export type AvatarConfig = BatesAvatarConfig;

export const SKIN_TONE_IDS = [
  "porcelain",
  "warm_ivory",
  "golden_tan",
  "terracotta",
  "espresso",
  "deep_umbra",
] as const;

export type SkinToneId = (typeof SKIN_TONE_IDS)[number];

export const HAIR_STYLE_IDS = [
  "undercut",
  "bob",
  "curly_fro",
  "ponytail",
  "messy_sweep",
  "buzz",
  "twin_buns",
  "long_wave",
  "mohawk",
  "parted",
] as const;

export type HairStyleId = (typeof HAIR_STYLE_IDS)[number];

export const HAIR_COLOR_IDS = [
  "obsidian",
  "chestnut",
  "auburn",
  "honey_blonde",
  "silver_ash",
  "teal_dye",
  "coral_pink",
  "lavender",
  "midnight_blue",
] as const;

export type HairColorId = (typeof HAIR_COLOR_IDS)[number];

export const OUTFIT_IDS = [
  "tech_hoodie",
  "bomber_jacket",
  "cardigan",
  "studio_apron",
  "mockneck",
  "flannel",
  "crewneck",
  "blazer",
] as const;

export type OutfitId = (typeof OUTFIT_IDS)[number];

export const OUTFIT_COLORWAY_IDS = [
  "slate",
  "forest",
  "terracotta",
  "ochre",
  "cobalt",
  "plum",
  "cream",
  "charcoal",
] as const;

export type OutfitColorwayId = (typeof OUTFIT_COLORWAY_IDS)[number];

export const ACCESSORY_IDS = [
  "none",
  "round_glasses",
  "shades",
  "studio_headphones",
  "beanie",
  "cap",
  "coffee_mug",
  "scarf",
] as const;

export type AccessoryId = (typeof ACCESSORY_IDS)[number];

export const DESK_COMPANION_IDS = [
  "none",
  "pixel_cat",
  "mini_cactus",
  "rubber_duck",
  "vinyl_toy",
  "boba_cup",
] as const;

export type DeskCompanionId = (typeof DESK_COMPANION_IDS)[number];

const AVATAR_STATES = ["idle", "walk", "type", "read", "blocked", "celebrate"] as const;

export type AvatarState = (typeof AVATAR_STATES)[number];

const AVATAR_DIRECTIONS = ["down", "up", "left", "right"] as const;

export type AvatarDirection = (typeof AVATAR_DIRECTIONS)[number];

export interface ResolvedAvatarConfig {
  readonly seed: string;
  readonly skin: SkinToneId;
  readonly hair: HairStyleId;
  readonly hair_color: HairColorId;
  readonly outfit: OutfitId;
  readonly outfit_colorway: OutfitColorwayId;
  readonly accessory: AccessoryId;
  readonly badge: StudioDepartmentId | null;
  readonly quirk: DeskCompanionId;
  readonly eye_color: string;
}

export interface ComposeAvatarOverrides extends Partial<BatesAvatarConfig> {
  readonly outfit_colorway?: string | undefined;
  readonly departmentId?: string | null | undefined;
  readonly quirk?: string | undefined;
}

export interface AvatarRenderOptions {
  readonly bounds?: PixelBounds | undefined;
  readonly monitorGlowColor?: string | undefined;
}

const EYE_COLORS: readonly [string, ...string[]] = [
  "#191e2b",
  "#2d4d48",
  "#4f3728",
  "#2c4678",
  "#523a69",
];

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickFromTuple<T>(items: readonly [T, ...T[]], rng: () => number): T {
  const raw = rng();
  const safeUnit = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999, raw)) : 0;
  const idx = Math.floor(safeUnit * items.length);
  return items[idx] ?? items[0];
}

function matchTupleValue<T extends string>(
  items: readonly T[],
  candidate: string | null | undefined,
): T | null {
  if (!candidate) return null;
  const normalized = candidate.trim().toLowerCase();
  for (const item of items) {
    if (item === normalized) {
      return item;
    }
  }
  return null;
}

function resolveBadge(
  badgeOverride: string | null | undefined,
  departmentId: string | null | undefined,
  rng: () => number,
): StudioDepartmentId | null {
  if (badgeOverride === null) return null;
  if (badgeOverride !== undefined && badgeOverride.trim().length > 0) {
    return mapCategoryToStudioDepartment(badgeOverride);
  }
  if (departmentId !== undefined && departmentId !== null && departmentId.trim().length > 0) {
    return mapCategoryToStudioDepartment(departmentId);
  }
  const defaults: readonly [StudioDepartmentId, ...StudioDepartmentId[]] = [
    "core",
    "qa",
    "art",
    "sound",
    "release",
  ];
  return pickFromTuple(defaults, rng);
}

export function composeAvatarConfig(
  agentId: string,
  overrides: ComposeAvatarOverrides = {},
): ResolvedAvatarConfig {
  const seed = agentId.trim().length > 0 ? agentId.trim() : "bates-agent";
  const rng = createMulberry32(fnv1a32(seed));

  const rolledSkin = pickFromTuple(SKIN_TONE_IDS, rng);
  const rolledHair = pickFromTuple(HAIR_STYLE_IDS, rng);
  const rolledHairColor = pickFromTuple(HAIR_COLOR_IDS, rng);
  const rolledOutfit = pickFromTuple(OUTFIT_IDS, rng);
  const rolledColorway = pickFromTuple(OUTFIT_COLORWAY_IDS, rng);
  const rolledAccessory = pickFromTuple(ACCESSORY_IDS, rng);
  const rolledQuirk = pickFromTuple(DESK_COMPANION_IDS, rng);
  const rolledEye = pickFromTuple(EYE_COLORS, rng);
  const rolledBadge = resolveBadge(overrides.badge, overrides.departmentId, rng);

  return {
    seed,
    skin: matchTupleValue(SKIN_TONE_IDS, overrides.skin) ?? rolledSkin,
    hair: matchTupleValue(HAIR_STYLE_IDS, overrides.hair) ?? rolledHair,
    hair_color: matchTupleValue(HAIR_COLOR_IDS, overrides.hair_color) ?? rolledHairColor,
    outfit: matchTupleValue(OUTFIT_IDS, overrides.outfit) ?? rolledOutfit,
    outfit_colorway:
      matchTupleValue(OUTFIT_COLORWAY_IDS, overrides.outfit_colorway) ?? rolledColorway,
    accessory:
      overrides.accessory === null
        ? "none"
        : (matchTupleValue(ACCESSORY_IDS, overrides.accessory) ?? rolledAccessory),
    badge: rolledBadge,
    quirk: matchTupleValue(DESK_COMPANION_IDS, overrides.quirk) ?? rolledQuirk,
    eye_color: rolledEye,
  };
}
