/**
 * Procedural hi-bit pixel-art props catalog & 2D Canvas renderer.
 */

import { msg } from "gt-react";
import {
  STUDIO_PALETTE,
  drawPixelRect,
  hexWithAlpha,
  type PixelBounds,
  type PixelCanvasContext,
} from "./palette";

export const PROP_TYPES = [
  "workstation_dual",
  "refrigerator",
  "espresso_machine",
  "server_rack",
  "whiteboard_release",
  "plant_monstera",
  "plant_fiddle",
  "water_cooler",
  "lounge_couch",
  "bookshelf",
  "snack_shelf",
  "pendant_lamp",
  "qa_oscilloscope",
  "art_easel",
  "sound_turntable",
] as const;

export type PropType = (typeof PROP_TYPES)[number];

export type PropFacing = "up" | "down" | "left" | "right";
export type PropInteractionPose = "type" | "read" | "idle";

export interface PropInteractionSlot {
  readonly offsetTilesX: number;
  readonly offsetTilesY: number;
  readonly facing: PropFacing;
  readonly pose: PropInteractionPose;
}

export interface PropDefinition {
  readonly type: PropType;
  readonly label: string;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly footprintWidthTiles: number;
  readonly footprintHeightTiles: number;
  readonly walkable: boolean;
  readonly animated: boolean;
  readonly supportsDoorOpen: boolean;
  readonly interactionSlot: PropInteractionSlot;
}

export interface PropRenderOptions {
  readonly accentColor?: string | undefined;
  readonly doorOpen?: boolean | undefined;
  readonly active?: boolean | undefined;
  readonly variant?: number | undefined;
  readonly bounds?: PixelBounds | undefined;
}

export const PROP_CATALOG: Readonly<Record<PropType, PropDefinition>> = {
  workstation_dual: {
    type: "workstation_dual",
    label: msg("Dual-Ultrawide Workstation"),
    pixelWidth: 32,
    pixelHeight: 32,
    footprintWidthTiles: 2,
    footprintHeightTiles: 2,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0.5,
      offsetTilesY: 1,
      facing: "up",
      pose: "type",
    },
  },
  refrigerator: {
    type: "refrigerator",
    label: msg("Glass-Lit Office Refrigerator"),
    pixelWidth: 20,
    pixelHeight: 34,
    footprintWidthTiles: 1,
    footprintHeightTiles: 2,
    walkable: false,
    animated: true,
    supportsDoorOpen: true,
    interactionSlot: {
      offsetTilesX: 0,
      offsetTilesY: 2,
      facing: "up",
      pose: "idle",
    },
  },
  espresso_machine: {
    type: "espresso_machine",
    label: msg("Steaming Espresso Bar"),
    pixelWidth: 18,
    pixelHeight: 24,
    footprintWidthTiles: 1,
    footprintHeightTiles: 1,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0,
      offsetTilesY: 1,
      facing: "up",
      pose: "idle",
    },
  },
  server_rack: {
    type: "server_rack",
    label: msg("Telemetry Server Rack"),
    pixelWidth: 18,
    pixelHeight: 34,
    footprintWidthTiles: 1,
    footprintHeightTiles: 2,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0,
      offsetTilesY: 2,
      facing: "up",
      pose: "read",
    },
  },
  whiteboard_release: {
    type: "whiteboard_release",
    label: msg("Release Train Whiteboard"),
    pixelWidth: 32,
    pixelHeight: 26,
    footprintWidthTiles: 2,
    footprintHeightTiles: 1,
    walkable: false,
    animated: false,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0.5,
      offsetTilesY: 1,
      facing: "up",
      pose: "read",
    },
  },
  plant_monstera: {
    type: "plant_monstera",
    label: msg("Monstera Planter"),
    pixelWidth: 16,
    pixelHeight: 24,
    footprintWidthTiles: 1,
    footprintHeightTiles: 1,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0,
      offsetTilesY: 1,
      facing: "up",
      pose: "idle",
    },
  },
  plant_fiddle: {
    type: "plant_fiddle",
    label: msg("Fiddle-Leaf Fig Planter"),
    pixelWidth: 16,
    pixelHeight: 26,
    footprintWidthTiles: 1,
    footprintHeightTiles: 1,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0,
      offsetTilesY: 1,
      facing: "up",
      pose: "idle",
    },
  },
  water_cooler: {
    type: "water_cooler",
    label: msg("Bubbling Water Cooler"),
    pixelWidth: 14,
    pixelHeight: 28,
    footprintWidthTiles: 1,
    footprintHeightTiles: 1,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0,
      offsetTilesY: 1,
      facing: "up",
      pose: "idle",
    },
  },
  lounge_couch: {
    type: "lounge_couch",
    label: msg("Mid-Century Lounge Sofa"),
    pixelWidth: 34,
    pixelHeight: 22,
    footprintWidthTiles: 2,
    footprintHeightTiles: 1,
    walkable: false,
    animated: false,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0.5,
      offsetTilesY: 1,
      facing: "down",
      pose: "idle",
    },
  },
  bookshelf: {
    type: "bookshelf",
    label: msg("Studio Library Shelf"),
    pixelWidth: 26,
    pixelHeight: 32,
    footprintWidthTiles: 2,
    footprintHeightTiles: 1,
    walkable: false,
    animated: false,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0.5,
      offsetTilesY: 1,
      facing: "up",
      pose: "read",
    },
  },
  snack_shelf: {
    type: "snack_shelf",
    label: msg("Breakroom Snack Shelf"),
    pixelWidth: 24,
    pixelHeight: 30,
    footprintWidthTiles: 2,
    footprintHeightTiles: 1,
    walkable: false,
    animated: false,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0.5,
      offsetTilesY: 1,
      facing: "up",
      pose: "idle",
    },
  },
  pendant_lamp: {
    type: "pendant_lamp",
    label: msg("Warm Brass Pendant Lamp"),
    pixelWidth: 16,
    pixelHeight: 20,
    footprintWidthTiles: 1,
    footprintHeightTiles: 1,
    walkable: true,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0,
      offsetTilesY: 0,
      facing: "down",
      pose: "idle",
    },
  },
  qa_oscilloscope: {
    type: "qa_oscilloscope",
    label: msg("QA Oscilloscope Test Bench"),
    pixelWidth: 28,
    pixelHeight: 28,
    footprintWidthTiles: 2,
    footprintHeightTiles: 1,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0.5,
      offsetTilesY: 1,
      facing: "up",
      pose: "read",
    },
  },
  art_easel: {
    type: "art_easel",
    label: msg("Digital Studio Easel"),
    pixelWidth: 24,
    pixelHeight: 30,
    footprintWidthTiles: 1,
    footprintHeightTiles: 2,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0,
      offsetTilesY: 2,
      facing: "up",
      pose: "type",
    },
  },
  sound_turntable: {
    type: "sound_turntable",
    label: msg("Vinyl Synth & EQ Console"),
    pixelWidth: 28,
    pixelHeight: 26,
    footprintWidthTiles: 2,
    footprintHeightTiles: 1,
    walkable: false,
    animated: true,
    supportsDoorOpen: false,
    interactionSlot: {
      offsetTilesX: 0.5,
      offsetTilesY: 1,
      facing: "up",
      pose: "type",
    },
  },
};

export function isPropType(value: string): value is PropType {
  return (PROP_TYPES as readonly string[]).includes(value);
}

export function getPropDefinition(propType: PropType): PropDefinition {
  return PROP_CATALOG[propType];
}

interface PainterHelpers {
  px: (gx: number, gy: number, gw: number, gh: number, color: string) => void;
  def: PropDefinition;
  tick: number;
  accent: string;
  variant: number;
  active: boolean;
  doorOpen: boolean;
}

function createPainterHelpers(
  ctx: PixelCanvasContext,
  def: PropDefinition,
  x: number,
  y: number,
  scale: number,
  frameTick: number,
  options: PropRenderOptions,
): PainterHelpers {
  const safeScale = Number.isFinite(scale) && scale >= 1 ? Math.round(scale) : 1;
  const safeX = Number.isFinite(x) ? Math.round(x) : 0;
  const safeY = Number.isFinite(y) ? Math.round(y) : 0;
  const tick = Number.isFinite(frameTick) ? Math.max(0, Math.floor(frameTick)) : 0;

  const spriteBounds: PixelBounds = {
    minX: Math.max(options.bounds?.minX ?? Number.NEGATIVE_INFINITY, safeX),
    minY: Math.max(options.bounds?.minY ?? Number.NEGATIVE_INFINITY, safeY),
    maxX: Math.min(
      options.bounds?.maxX ?? Number.POSITIVE_INFINITY,
      safeX + def.pixelWidth * safeScale,
    ),
    maxY: Math.min(
      options.bounds?.maxY ?? Number.POSITIVE_INFINITY,
      safeY + def.pixelHeight * safeScale,
    ),
  };

  return {
    def,
    tick,
    accent: options.accentColor ?? STUDIO_PALETTE.screen.teal,
    variant: Math.abs(Math.floor(options.variant ?? 0)),
    active: options.active ?? true,
    doorOpen: options.doorOpen ?? false,
    px(gx, gy, gw, gh, color) {
      drawPixelRect(
        ctx,
        safeX + gx * safeScale,
        safeY + gy * safeScale,
        gw * safeScale,
        gh * safeScale,
        color,
        spriteBounds,
      );
    },
  };
}

function paintWorkstationDual(p: PainterHelpers): void {
  const { px, tick, accent, variant } = p;
  const mugColors = ["#e6decb", "#2bb3a3", "#e07a63", "#e0a63e"] as const;
  const mugColor = mugColors[variant % mugColors.length] ?? "#e6decb";

  px(2, 23, 28, 3, "rgba(6, 7, 12, 0.38)");
  px(9, 29, 14, 2, "rgba(6, 7, 12, 0.45)");
  px(3, 19, 2, 7, STUDIO_PALETTE.steel.shadow);
  px(4, 19, 1, 6, STUDIO_PALETTE.steel.mid);
  px(27, 19, 2, 7, STUDIO_PALETTE.steel.shadow);
  px(27, 19, 1, 6, STUDIO_PALETTE.steel.mid);
  px(1, 10, 30, 10, STUDIO_PALETTE.shell.outline);
  px(2, 11, 28, 7, STUDIO_PALETTE.walnut.mid);
  px(2, 11, 28, 1, STUDIO_PALETTE.walnut.glint);
  px(2, 12, 28, 2, STUDIO_PALETTE.walnut.warm);
  px(2, 18, 28, 2, STUDIO_PALETTE.walnut.deep);
  px(14, 9, 4, 4, STUDIO_PALETTE.steel.shadow);
  px(15, 9, 2, 3, STUDIO_PALETTE.steel.light);
  px(12, 12, 8, 1, STUDIO_PALETTE.steel.mid);

  const drawMonitor = (mx: number, phaseOffset: number) => {
    px(mx, 1, 13, 10, STUDIO_PALETTE.shell.outline);
    px(mx + 1, 2, 11, 8, STUDIO_PALETTE.screen.bezel);
    px(mx + 1, 2, 11, 1, STUDIO_PALETTE.steel.mid);
    px(mx + 2, 3, 9, 6, STUDIO_PALETTE.screen.bg);

    const scroll = Math.floor((tick + phaseOffset) / 8) % 4;
    const codeColors = [
      accent,
      STUDIO_PALETTE.screen.amber,
      STUDIO_PALETTE.screen.cyan,
      STUDIO_PALETTE.screen.violet,
    ];
    for (let line = 0; line < 4; line += 1) {
      const ly = 4 + line;
      const lineIdx = (line + scroll + variant) % 4;
      const barWidth = 3 + ((line * 2 + variant + phaseOffset) % 5);
      const col = codeColors[lineIdx] ?? STUDIO_PALETTE.screen.cyan;
      px(mx + 3, ly, Math.min(7, barWidth), 1, col);
    }
    if (Math.floor(tick / 10) % 2 === 0) {
      px(mx + 9, 7, 1, 1, STUDIO_PALETTE.cream.bright);
    }
    px(mx + 6, 9, 1, 1, accent);
    px(mx + 2, 11, 8, 1, hexWithAlpha(accent, 0.35));
  };

  drawMonitor(2, 0);
  drawMonitor(17, 3);

  px(8, 14, 12, 3, STUDIO_PALETTE.slate.deep);
  px(9, 15, 10, 1, STUDIO_PALETTE.steel.light);
  px(9 + (tick % 8), 15, 2, 1, accent);
  px(26, 13, 3, 3, mugColor);
  px(27, 13, 1, 1, STUDIO_PALETTE.coffee.roast);
  px(10, 19, 12, 9, STUDIO_PALETTE.shell.outline);
  px(11, 18, 10, 6, STUDIO_PALETTE.slate.mid);
  px(11, 24, 10, 3, STUDIO_PALETTE.slate.shadow);
}

function paintRefrigerator(p: PainterHelpers): void {
  const { px, tick, doorOpen, variant } = p;
  px(2, 29, 16, 4, "rgba(6, 7, 12, 0.45)");
  px(3, 2, 14, 28, STUDIO_PALETTE.shell.outline);
  px(4, 3, 12, 26, STUDIO_PALETTE.slate.mid);

  if (doorOpen) {
    px(5, 5, 10, 22, STUDIO_PALETTE.fridgeGlow.deep);
    px(6, 6, 8, 20, STUDIO_PALETTE.fridgeGlow.mid);
    px(7, 6, 6, 3, STUDIO_PALETTE.fridgeGlow.core);
    for (const sy of [11, 17, 22]) {
      px(6, sy, 8, 1, STUDIO_PALETTE.fridgeGlow.core);
    }
    const pulse = 0.28 + 0.08 * Math.sin(tick * 0.25);
    px(2, 29, 16, 4, hexWithAlpha(STUDIO_PALETTE.fridgeGlow.light, pulse));
    return;
  }

  px(5, 4, 10, 14, STUDIO_PALETTE.steel.shadow);
  px(5, 19, 10, 9, STUDIO_PALETTE.slate.light);
  px(13, 8, 1, 7, STUDIO_PALETTE.steel.glint);
  const magnets = ["#2bb3a3", "#e07a63", "#e0a63e", "#a394e8"] as const;
  px(9, 6, 1, 1, magnets[variant % magnets.length] ?? "#e07a63");
}

function paintEspressoMachine(p: PainterHelpers): void {
  const { px, tick, accent, active } = p;
  px(1, 20, 16, 3, "rgba(6, 7, 12, 0.42)");
  px(1, 15, 16, 7, STUDIO_PALETTE.shell.outline);
  px(2, 16, 14, 5, STUDIO_PALETTE.walnut.mid);
  px(3, 6, 12, 10, STUDIO_PALETTE.shell.outline);
  px(4, 7, 10, 8, STUDIO_PALETTE.steel.light);
  px(5, 8, 8, 2, STUDIO_PALETTE.brass.light);
  px(10, 10, 1, 1, active && tick % 12 < 8 ? "#e07a63" : accent);
  px(7, 13, 3, 2, STUDIO_PALETTE.cream.light);
}

function paintServerRack(p: PainterHelpers): void {
  const { px, tick, active, variant } = p;
  px(2, 30, 14, 3, "rgba(6, 7, 12, 0.5)");
  px(2, 2, 14, 30, STUDIO_PALETTE.shell.outline);
  px(3, 3, 12, 28, STUDIO_PALETTE.slate.deep);
  px(4, 6, 10, 23, STUDIO_PALETTE.glass.deep);
  const ledColors = [
    STUDIO_PALETTE.screen.teal,
    STUDIO_PALETTE.screen.mint,
    STUDIO_PALETTE.screen.amber,
    STUDIO_PALETTE.screen.cyan,
  ] as const;
  for (let bay = 0; bay < 4; bay += 1) {
    const by = 7 + bay * 5;
    px(5, by, 8, 4, STUDIO_PALETTE.slate.mid);
    const speed = active ? 3 : 9;
    const phase = Math.floor(tick / speed) + bay + variant;
    const ledA = phase % 3 === 0 ? ledColors[bay % 4] : STUDIO_PALETTE.steel.shadow;
    if (ledA) px(10, by + 1, 1, 1, ledA);
  }
}

function paintWhiteboardRelease(p: PainterHelpers): void {
  const { px, variant } = p;
  px(2, 21, 28, 3, "rgba(6, 7, 12, 0.38)");
  px(1, 2, 30, 19, STUDIO_PALETTE.steel.shadow);
  px(2, 3, 28, 16, "#c7d3df");
  px(3, 4, 26, 14, "#dce6ef");
  const cardColors = ["#2bb3a3", "#e0a63e", "#e07a63", "#a394e8", "#6fa8dc"] as const;
  px(4, 9, 5, 2, cardColors[variant % 5] ?? "#2bb3a3");
  px(13, 9, 5, 2, cardColors[(variant + 2) % 5] ?? "#e07a63");
  px(22, 9, 5, 2, "#2bb3a3");
}

function paintPlantMonstera(p: PainterHelpers): void {
  const { px, tick, variant } = p;
  const sway = Math.floor((tick + variant * 5) / 14) % 4 === 1 ? 1 : 0;
  px(3, 20, 10, 3, "rgba(6, 7, 12, 0.36)");
  px(4, 14, 8, 7, STUDIO_PALETTE.shell.outline);
  px(5, 15, 6, 5, STUDIO_PALETTE.terracotta.mid);
  px(2 + sway, 6, 5, 4, STUDIO_PALETTE.foliage.mid);
  px(8 + sway, 4, 6, 5, STUDIO_PALETTE.foliage.light);
  px(5 + sway, 2, 5, 4, STUDIO_PALETTE.foliage.mid);
}

function paintPlantFiddle(p: PainterHelpers): void {
  const { px, tick, variant } = p;
  const sway = Math.floor((tick + variant * 3) / 18) % 3 === 1 ? 1 : 0;
  px(3, 22, 10, 3, "rgba(6, 7, 12, 0.36)");
  px(4, 16, 8, 6, STUDIO_PALETTE.cream.mid);
  px(7, 7, 2, 10, STUDIO_PALETTE.walnut.warm);
  px(3 + sway, 9, 4, 4, STUDIO_PALETTE.foliage.mid);
  px(9 + sway, 8, 4, 4, STUDIO_PALETTE.foliage.light);
}

function paintWaterCooler(p: PainterHelpers): void {
  const { px, tick } = p;
  px(2, 24, 10, 3, "rgba(6, 7, 12, 0.38)");
  px(2, 11, 10, 14, STUDIO_PALETTE.shell.outline);
  px(3, 12, 8, 12, STUDIO_PALETTE.cream.mid);
  px(3, 2, 8, 9, STUDIO_PALETTE.glass.edge);
  px(4, 3, 6, 7, STUDIO_PALETTE.fridgeGlow.mid);
  const bubbleY = 8 - (Math.floor(tick / 5) % 5);
  px(7, bubbleY, 1, 1, STUDIO_PALETTE.fridgeGlow.core);
}

function paintLoungeCouch(p: PainterHelpers): void {
  const { px } = p;
  px(2, 18, 30, 3, "rgba(6, 7, 12, 0.42)");
  px(1, 3, 32, 13, STUDIO_PALETTE.shell.outline);
  px(2, 4, 30, 7, "#345751");
  px(6, 10, 10, 6, "#4d7a71");
  px(18, 10, 10, 6, "#4d7a71");
}

function paintBookshelf(p: PainterHelpers): void {
  const { px, variant } = p;
  const bookColors = ["#2bb3a3", "#e07a63", "#e0a63e", "#a394e8", "#6fa8dc", "#ebe2d3"] as const;
  px(2, 28, 22, 3, "rgba(6, 7, 12, 0.42)");
  px(1, 2, 24, 27, STUDIO_PALETTE.shell.outline);
  px(2, 3, 22, 25, STUDIO_PALETTE.walnut.mid);
  for (let b = 0; b < 5; b += 1) {
    const col = bookColors[(b + variant) % bookColors.length] ?? "#2bb3a3";
    px(5 + b * 2, 7, 2, 4, col);
  }
}

function paintSnackShelf(p: PainterHelpers): void {
  const { px } = p;
  px(2, 26, 20, 3, "rgba(6, 7, 12, 0.38)");
  px(1, 2, 22, 25, STUDIO_PALETTE.shell.outline);
  px(2, 3, 20, 23, STUDIO_PALETTE.slate.deep);
}

function paintPendantLamp(p: PainterHelpers): void {
  const { px, tick } = p;
  const pulse = tick % 30 < 15;
  px(7, 0, 2, 7, STUDIO_PALETTE.steel.shadow);
  px(2, 11, 12, 3, STUDIO_PALETTE.slate.mid);
  px(6, 14, 4, 2, pulse ? "#fff5cf" : "#ffdfa0");
}

function paintQaOscilloscope(p: PainterHelpers): void {
  const { px, tick } = p;
  px(2, 24, 24, 3, "rgba(6, 7, 12, 0.42)");
  px(2, 14, 24, 11, STUDIO_PALETTE.shell.outline);
  px(3, 4, 15, 11, STUDIO_PALETTE.shell.outline);
  px(5, 6, 8, 6, "#061914");
  for (let wx = 0; wx < 8; wx += 1) {
    const waveY = 8 + Math.round(Math.sin((wx + tick * 0.5) * 0.9) * 1.4);
    px(5 + wx, waveY, 1, 1, "#5effa8");
  }
}

function paintArtEasel(p: PainterHelpers): void {
  const { px, tick, variant } = p;
  px(3, 26, 18, 3, "rgba(6, 7, 12, 0.38)");
  px(3, 4, 18, 14, STUDIO_PALETTE.shell.outline);
  px(5, 6, 14, 3, "#3b285c");
  px(5, 9, 14, 3, "#c45162");
  px(5, 12, 14, 2, "#f2a154");
  const penX = 7 + ((Math.floor(tick / 6) + variant) % 9);
  px(penX, 10, 1, 3, STUDIO_PALETTE.cream.bright);
}

function paintSoundTurntable(p: PainterHelpers): void {
  const { px, tick } = p;
  px(2, 22, 24, 3, "rgba(6, 7, 12, 0.42)");
  px(2, 12, 24, 11, STUDIO_PALETTE.shell.outline);
  px(5, 8, 7, 6, STUDIO_PALETTE.shell.dark);
  px(7, 10, 3, 2, "#a394e8");
  for (let band = 0; band < 4; band += 1) {
    const height = 2 + ((Math.floor(tick / 4) + band * 2) % 5);
    const col = band % 2 === 0 ? "#a394e8" : "#2bb3a3";
    px(17 + band * 2, 14 - height, 1, height, col);
  }
}

export function renderProp(
  ctx: PixelCanvasContext,
  propType: PropType,
  x: number,
  y: number,
  scale = 1,
  frameTick = 0,
  options: PropRenderOptions = {},
): void {
  const def = PROP_CATALOG[propType];
  const p = createPainterHelpers(ctx, def, x, y, scale, frameTick, options);

  switch (propType) {
    case "workstation_dual":
      paintWorkstationDual(p);
      return;
    case "refrigerator":
      paintRefrigerator(p);
      return;
    case "espresso_machine":
      paintEspressoMachine(p);
      return;
    case "server_rack":
      paintServerRack(p);
      return;
    case "whiteboard_release":
      paintWhiteboardRelease(p);
      return;
    case "plant_monstera":
      paintPlantMonstera(p);
      return;
    case "plant_fiddle":
      paintPlantFiddle(p);
      return;
    case "water_cooler":
      paintWaterCooler(p);
      return;
    case "lounge_couch":
      paintLoungeCouch(p);
      return;
    case "bookshelf":
      paintBookshelf(p);
      return;
    case "snack_shelf":
      paintSnackShelf(p);
      return;
    case "pendant_lamp":
      paintPendantLamp(p);
      return;
    case "qa_oscilloscope":
      paintQaOscilloscope(p);
      return;
    case "art_easel":
      paintArtEasel(p);
      return;
    case "sound_turntable":
      paintSoundTurntable(p);
      return;
  }
}
