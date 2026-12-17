/**
 * Dynamic hi-bit architectural rooms, textured floor tiles, glass partitions,
 * neon department signs, and multi-source pixel lighting types.
 */

import type { BatesRoomZone } from "@t3tools/contracts/bates";
import {
  STUDIO_PALETTE,
  type StudioDepartmentId,
  type TimeOfDayLighting,
  drawPixelRect,
  getDepartmentRamp,
  hexWithAlpha,
  measurePixelTextWidth,
  renderPixelText,
  sampleBayer4x4,
  type PixelBounds,
  type PixelCanvasContext,
} from "./palette";
import { type PropRenderOptions, type PropType, renderProp } from "./props-catalog";

export const STUDIO_TILE_SIZE = 16;

export const STUDIO_FLOOR_STYLES = [
  "warm_oak_planks",
  "terrazzo_slate",
  "studio_concrete",
  "checker_kitchen",
] as const;

export type StudioFloorStyle = (typeof STUDIO_FLOOR_STYLES)[number];

export interface StudioWindowSpec {
  readonly id: string;
  readonly tileX: number;
  readonly tileY: number;
  readonly widthTiles: number;
  readonly heightTiles: number;
}

export interface StudioRugSpec {
  readonly tileX: number;
  readonly tileY: number;
  readonly widthTiles: number;
  readonly heightTiles: number;
  readonly primaryColor: string;
  readonly borderColor: string;
}

export interface StudioLightSource {
  readonly id: string;
  readonly kind: "pendant" | "monitor" | "fridge" | "neon";
  readonly tileX: number;
  readonly tileY: number;
  readonly radiusPx: number;
  readonly color: string;
}

export interface StudioRoomSuite {
  readonly id: string;
  readonly departmentId: StudioDepartmentId;
  readonly label: string;
  readonly zone: BatesRoomZone;
  readonly floorStyle: StudioFloorStyle;
  readonly secondaryFloorSplit?:
    | {
        readonly splitTileX: number;
        readonly style: StudioFloorStyle;
      }
    | undefined;
  readonly wallHeightTiles: number;
  readonly hasAcousticSlats: boolean;
  readonly glassPartitionRow?:
    | {
        readonly tileY: number;
        readonly doorStartTileX: number;
        readonly doorWidthTiles: number;
      }
    | undefined;
  readonly wallDoorGap?:
    | {
        readonly startTileX: number;
        readonly widthTiles: number;
      }
    | undefined;
  readonly windows: readonly StudioWindowSpec[];
  readonly neonSign?:
    | {
        readonly tileX: number;
        readonly pixelOffsetY: number;
        readonly text: string;
        readonly color: string;
      }
    | undefined;
  readonly rug?: StudioRugSpec | undefined;
  readonly lightSources: readonly StudioLightSource[];
}

export interface StudioPropPlacement {
  readonly id: string;
  readonly propType: PropType;
  readonly tileX: number;
  readonly tileY: number;
  readonly roomId: string;
  readonly interactive: boolean;
  readonly options?: Omit<PropRenderOptions, "bounds"> | undefined;
}

export interface StudioLayout {
  readonly id: string;
  readonly name: string;
  readonly tileSize: number;
  readonly widthTiles: number;
  readonly heightTiles: number;
  readonly corridorZone: BatesRoomZone;
  readonly rooms: readonly StudioRoomSuite[];
  readonly props: readonly StudioPropPlacement[];
}

export interface StudioRenderOptions {
  readonly originX?: number | undefined;
  readonly originY?: number | undefined;
  readonly scale?: number | undefined;
  readonly activePropIds?: ReadonlySet<string> | undefined;
  readonly openFridgeIds?: ReadonlySet<string> | undefined;
}

export function createDefaultStudioLayout(): StudioLayout {
  const coreRamp = getDepartmentRamp("core");
  const qaRamp = getDepartmentRamp("qa");
  const artRamp = getDepartmentRamp("art");
  const soundRamp = getDepartmentRamp("sound");
  const loungeRamp = getDepartmentRamp("lounge");
  const releaseRamp = getDepartmentRamp("release");

  const rooms: StudioRoomSuite[] = [
    {
      id: "core",
      departmentId: "core",
      label: "CORE",
      zone: { x: 1, y: 1, width: 9, height: 8, floor_style: "warm_oak_planks", sign_label: "CORE" },
      floorStyle: "warm_oak_planks",
      wallHeightTiles: 3,
      hasAcousticSlats: true,
      glassPartitionRow: { tileY: 8, doorStartTileX: 5, doorWidthTiles: 2 },
      windows: [{ id: "win-core", tileX: 2, tileY: 1, widthTiles: 4, heightTiles: 2 }],
      neonSign: { tileX: 7, pixelOffsetY: 10, text: "CORE", color: coreRamp.base },
      rug: {
        tileX: 2,
        tileY: 6,
        widthTiles: 5,
        heightTiles: 2,
        primaryColor: "#1b2b30",
        borderColor: coreRamp.shadow,
      },
      lightSources: [
        { id: "lamp-core-1", kind: "pendant", tileX: 3, tileY: 4, radiusPx: 30, color: "#ffd382" },
        { id: "lamp-core-2", kind: "pendant", tileX: 6, tileY: 4, radiusPx: 30, color: "#ffd382" },
      ],
    },
    {
      id: "qa",
      departmentId: "qa",
      label: "QA",
      zone: { x: 10, y: 1, width: 6, height: 8, floor_style: "terrazzo_slate", sign_label: "QA" },
      floorStyle: "terrazzo_slate",
      wallHeightTiles: 3,
      hasAcousticSlats: false,
      glassPartitionRow: { tileY: 8, doorStartTileX: 12, doorWidthTiles: 2 },
      windows: [{ id: "win-qa", tileX: 11, tileY: 1, widthTiles: 2, heightTiles: 2 }],
      neonSign: { tileX: 14, pixelOffsetY: 10, text: "QA", color: qaRamp.base },
      rug: {
        tileX: 11,
        tileY: 6,
        widthTiles: 4,
        heightTiles: 1,
        primaryColor: "#29241b",
        borderColor: qaRamp.shadow,
      },
      lightSources: [
        { id: "lamp-qa-1", kind: "pendant", tileX: 12, tileY: 4, radiusPx: 28, color: "#ffd382" },
      ],
    },
    {
      id: "art",
      departmentId: "art",
      label: "ART",
      zone: { x: 16, y: 1, width: 7, height: 8, floor_style: "warm_oak_planks", sign_label: "ART" },
      floorStyle: "warm_oak_planks",
      wallHeightTiles: 3,
      hasAcousticSlats: false,
      glassPartitionRow: { tileY: 8, doorStartTileX: 19, doorWidthTiles: 2 },
      windows: [{ id: "win-art", tileX: 17, tileY: 1, widthTiles: 3, heightTiles: 2 }],
      neonSign: { tileX: 21, pixelOffsetY: 10, text: "ART", color: artRamp.base },
      rug: {
        tileX: 17,
        tileY: 6,
        widthTiles: 4,
        heightTiles: 2,
        primaryColor: "#332022",
        borderColor: artRamp.shadow,
      },
      lightSources: [
        { id: "lamp-art-1", kind: "pendant", tileX: 19, tileY: 4, radiusPx: 30, color: "#ffd382" },
      ],
    },
    {
      id: "sound",
      departmentId: "sound",
      label: "SOUND",
      zone: {
        x: 23,
        y: 1,
        width: 6,
        height: 8,
        floor_style: "studio_concrete",
        sign_label: "SOUND",
      },
      floorStyle: "studio_concrete",
      wallHeightTiles: 3,
      hasAcousticSlats: true,
      glassPartitionRow: { tileY: 8, doorStartTileX: 25, doorWidthTiles: 2 },
      windows: [{ id: "win-sound", tileX: 24, tileY: 1, widthTiles: 2, heightTiles: 2 }],
      neonSign: { tileX: 26, pixelOffsetY: 10, text: "SND", color: soundRamp.base },
      rug: {
        tileX: 24,
        tileY: 6,
        widthTiles: 3,
        heightTiles: 2,
        primaryColor: "#232038",
        borderColor: soundRamp.shadow,
      },
      lightSources: [
        {
          id: "lamp-sound-1",
          kind: "pendant",
          tileX: 26,
          tileY: 4,
          radiusPx: 28,
          color: "#ffd382",
        },
      ],
    },
    {
      id: "lounge",
      departmentId: "lounge",
      label: "CAFE",
      zone: {
        x: 1,
        y: 11,
        width: 15,
        height: 6,
        floor_style: "checker_kitchen",
        sign_label: "CAFE",
      },
      floorStyle: "checker_kitchen",
      secondaryFloorSplit: { splitTileX: 9, style: "warm_oak_planks" },
      wallHeightTiles: 2,
      hasAcousticSlats: true,
      glassPartitionRow: { tileY: 10, doorStartTileX: 7, doorWidthTiles: 3 },
      wallDoorGap: { startTileX: 7, widthTiles: 3 },
      windows: [
        { id: "win-lounge-left", tileX: 4, tileY: 11, widthTiles: 2, heightTiles: 2 },
        { id: "win-lounge-right", tileX: 11, tileY: 11, widthTiles: 3, heightTiles: 2 },
      ],
      neonSign: { tileX: 2, pixelOffsetY: 9, text: "CAFE", color: loungeRamp.base },
      rug: {
        tileX: 10,
        tileY: 14,
        widthTiles: 4,
        heightTiles: 2,
        primaryColor: "#2e221d",
        borderColor: loungeRamp.shadow,
      },
      lightSources: [
        { id: "lamp-cafe-1", kind: "pendant", tileX: 4, tileY: 13, radiusPx: 28, color: "#ffc973" },
        {
          id: "lamp-cafe-2",
          kind: "pendant",
          tileX: 11,
          tileY: 13,
          radiusPx: 32,
          color: "#ffd68c",
        },
      ],
    },
    {
      id: "release_hub",
      departmentId: "release",
      label: "OPS",
      zone: {
        x: 16,
        y: 11,
        width: 13,
        height: 6,
        floor_style: "terrazzo_slate",
        sign_label: "OPS",
      },
      floorStyle: "terrazzo_slate",
      wallHeightTiles: 2,
      hasAcousticSlats: false,
      glassPartitionRow: { tileY: 10, doorStartTileX: 17, doorWidthTiles: 2 },
      wallDoorGap: { startTileX: 17, widthTiles: 2 },
      windows: [{ id: "win-ops", tileX: 24, tileY: 11, widthTiles: 3, heightTiles: 2 }],
      neonSign: { tileX: 20, pixelOffsetY: 9, text: "OPS", color: releaseRamp.base },
      rug: {
        tileX: 18,
        tileY: 14,
        widthTiles: 4,
        heightTiles: 2,
        primaryColor: "#1a2433",
        borderColor: releaseRamp.shadow,
      },
      lightSources: [
        { id: "lamp-ops-1", kind: "pendant", tileX: 19, tileY: 13, radiusPx: 28, color: "#ffd382" },
        { id: "lamp-ops-2", kind: "pendant", tileX: 25, tileY: 13, radiusPx: 28, color: "#ffd382" },
      ],
    },
  ];

  const props: StudioPropPlacement[] = [
    {
      id: "core-desk-1",
      propType: "workstation_dual",
      tileX: 2,
      tileY: 4,
      roomId: "core",
      interactive: true,
      options: { accentColor: coreRamp.base, variant: 0 },
    },
    {
      id: "core-desk-2",
      propType: "workstation_dual",
      tileX: 5,
      tileY: 4,
      roomId: "core",
      interactive: true,
      options: { accentColor: coreRamp.base, variant: 1 },
    },
    {
      id: "core-rack",
      propType: "server_rack",
      tileX: 8,
      tileY: 4,
      roomId: "core",
      interactive: true,
      options: { accentColor: coreRamp.base, variant: 0 },
    },
    {
      id: "qa-scope",
      propType: "qa_oscilloscope",
      tileX: 11,
      tileY: 4,
      roomId: "qa",
      interactive: true,
      options: { accentColor: qaRamp.base, variant: 0 },
    },
    {
      id: "qa-desk-1",
      propType: "workstation_dual",
      tileX: 13,
      tileY: 4,
      roomId: "qa",
      interactive: true,
      options: { accentColor: qaRamp.base, variant: 2 },
    },
    {
      id: "art-easel",
      propType: "art_easel",
      tileX: 17,
      tileY: 4,
      roomId: "art",
      interactive: true,
      options: { accentColor: artRamp.base, variant: 0 },
    },
    {
      id: "art-desk-1",
      propType: "workstation_dual",
      tileX: 19,
      tileY: 4,
      roomId: "art",
      interactive: true,
      options: { accentColor: artRamp.base, variant: 3 },
    },
    {
      id: "sound-turntable",
      propType: "sound_turntable",
      tileX: 24,
      tileY: 4,
      roomId: "sound",
      interactive: true,
      options: { accentColor: soundRamp.base, variant: 0 },
    },
    {
      id: "sound-desk-1",
      propType: "workstation_dual",
      tileX: 26,
      tileY: 4,
      roomId: "sound",
      interactive: true,
      options: { accentColor: soundRamp.base, variant: 4 },
    },
    {
      id: "cafe-fridge",
      propType: "refrigerator",
      tileX: 2,
      tileY: 13,
      roomId: "lounge",
      interactive: true,
      options: { variant: 0 },
    },
    {
      id: "cafe-espresso",
      propType: "espresso_machine",
      tileX: 4,
      tileY: 13,
      roomId: "lounge",
      interactive: true,
      options: { accentColor: loungeRamp.base, active: true },
    },
    {
      id: "cafe-cooler",
      propType: "water_cooler",
      tileX: 6,
      tileY: 13,
      roomId: "lounge",
      interactive: true,
      options: { variant: 0 },
    },
    {
      id: "lounge-sofa",
      propType: "lounge_couch",
      tileX: 10,
      tileY: 14,
      roomId: "lounge",
      interactive: true,
      options: { variant: 0 },
    },
    {
      id: "ops-whiteboard",
      propType: "whiteboard_release",
      tileX: 19,
      tileY: 13,
      roomId: "release_hub",
      interactive: true,
      options: { accentColor: releaseRamp.base, variant: 0 },
    },
    {
      id: "ops-desk-1",
      propType: "workstation_dual",
      tileX: 24,
      tileY: 13,
      roomId: "release_hub",
      interactive: true,
      options: { accentColor: releaseRamp.base, variant: 5 },
    },
  ];

  return {
    id: "bates-main-studio",
    name: "Bates Studio HQ",
    tileSize: STUDIO_TILE_SIZE,
    widthTiles: 30,
    heightTiles: 18,
    corridorZone: {
      x: 1,
      y: 9,
      width: 28,
      height: 2,
      floor_style: "terrazzo_slate",
      sign_label: "HALL",
    },
    rooms,
    props,
  };
}

function getCanvasMetrics(layout: StudioLayout, options: StudioRenderOptions) {
  const scale =
    options.scale !== undefined && Number.isFinite(options.scale) && options.scale >= 1
      ? Math.round(options.scale)
      : 1;
  const originX =
    options.originX !== undefined && Number.isFinite(options.originX)
      ? Math.round(options.originX)
      : 0;
  const originY =
    options.originY !== undefined && Number.isFinite(options.originY)
      ? Math.round(options.originY)
      : 0;
  const widthPx = layout.widthTiles * layout.tileSize * scale;
  const heightPx = layout.heightTiles * layout.tileSize * scale;
  const bounds: PixelBounds = {
    minX: Math.max(0, originX),
    minY: Math.max(0, originY),
    maxX: Math.max(0, originX + widthPx),
    maxY: Math.max(0, originY + heightPx),
  };

  return { scale, originX, originY, widthPx, heightPx, bounds };
}

function renderFloorTile(
  ctx: PixelCanvasContext,
  style: StudioFloorStyle,
  tileX: number,
  tileY: number,
  pxX: number,
  pxY: number,
  tileSize: number,
  scale: number,
  bounds: PixelBounds,
): void {
  const p = (gx: number, gy: number, gw: number, gh: number, color: string) => {
    drawPixelRect(ctx, pxX + gx * scale, pxY + gy * scale, gw * scale, gh * scale, color, bounds);
  };

  switch (style) {
    case "warm_oak_planks": {
      p(0, 0, tileSize, tileSize, STUDIO_PALETTE.oak.shadow);
      for (let row = 0; row < 4; row += 1) {
        const y = row * 4;
        const tone = (tileX + tileY + row) % 3;
        const plankColor =
          tone === 0
            ? STUDIO_PALETTE.oak.mid
            : tone === 1
              ? STUDIO_PALETTE.oak.warm
              : STUDIO_PALETTE.oak.shadow;
        p(0, y, tileSize, 3, plankColor);
        p(0, y, tileSize, 1, STUDIO_PALETTE.oak.highlight);
        p(0, y + 3, tileSize, 1, STUDIO_PALETTE.oak.deep);
      }
      return;
    }
    case "terrazzo_slate": {
      p(0, 0, tileSize, tileSize, STUDIO_PALETTE.slate.shadow);
      p(0, 0, tileSize - 1, tileSize - 1, STUDIO_PALETTE.slate.mid);
      return;
    }
    case "studio_concrete": {
      const alt = (tileX + tileY) % 2 === 0;
      p(0, 0, tileSize, tileSize, alt ? "#1d212b" : "#1b1f29");
      return;
    }
    case "checker_kitchen": {
      const isLight = (tileX + tileY) % 2 === 0;
      p(0, 0, tileSize, tileSize, isLight ? "#2c3342" : "#1a1f29");
      return;
    }
  }
}

function renderRug(
  ctx: PixelCanvasContext,
  rug: StudioRugSpec,
  tileSize: number,
  originX: number,
  originY: number,
  scale: number,
  bounds: PixelBounds,
): void {
  const rx = originX + rug.tileX * tileSize * scale;
  const ry = originY + rug.tileY * tileSize * scale;
  const rw = rug.widthTiles * tileSize;
  const rh = rug.heightTiles * tileSize;
  drawPixelRect(ctx, rx, ry, rw * scale, rh * scale, rug.borderColor, bounds);
  drawPixelRect(
    ctx,
    rx + 2 * scale,
    ry + 2 * scale,
    (rw - 4) * scale,
    (rh - 4) * scale,
    rug.primaryColor,
    bounds,
  );
}

export function renderStudioEnvironment(
  ctx: PixelCanvasContext,
  layout: StudioLayout,
  timeState: TimeOfDayLighting,
  frameTick = 0,
  options: StudioRenderOptions = {},
): void {
  const { scale, originX, originY, widthPx, heightPx, bounds } = getCanvasMetrics(layout, options);
  drawPixelRect(ctx, originX, originY, widthPx, heightPx, STUDIO_PALETTE.shell.dark, bounds);
  drawPixelRect(
    ctx,
    originX + scale,
    originY + scale,
    widthPx - 2 * scale,
    heightPx - 2 * scale,
    STUDIO_PALETTE.shell.frame,
    bounds,
  );

  for (
    let ty = layout.corridorZone.y;
    ty < layout.corridorZone.y + layout.corridorZone.height;
    ty += 1
  ) {
    for (
      let tx = layout.corridorZone.x;
      tx < layout.corridorZone.x + layout.corridorZone.width;
      tx += 1
    ) {
      renderFloorTile(
        ctx,
        "terrazzo_slate",
        tx,
        ty,
        originX + tx * layout.tileSize * scale,
        originY + ty * layout.tileSize * scale,
        layout.tileSize,
        scale,
        bounds,
      );
    }
  }

  for (const room of layout.rooms) {
    const startY = room.wallDoorGap ? room.zone.y : room.zone.y + room.wallHeightTiles;
    const endY = room.zone.y + room.zone.height;
    const endX = room.zone.x + room.zone.width;

    for (let ty = startY; ty < endY; ty += 1) {
      for (let tx = room.zone.x; tx < endX; tx += 1) {
        const style =
          room.secondaryFloorSplit && tx >= room.secondaryFloorSplit.splitTileX
            ? room.secondaryFloorSplit.style
            : room.floorStyle;
        renderFloorTile(
          ctx,
          style,
          tx,
          ty,
          originX + tx * layout.tileSize * scale,
          originY + ty * layout.tileSize * scale,
          layout.tileSize,
          scale,
          bounds,
        );
      }
    }

    if (room.rug) {
      renderRug(ctx, room.rug, layout.tileSize, originX, originY, scale, bounds);
    }

    if (room.neonSign) {
      const signTextW = measurePixelTextWidth(room.neonSign.text);
      const sx = originX + room.neonSign.tileX * layout.tileSize * scale;
      const sy =
        originY + room.zone.y * layout.tileSize * scale + room.neonSign.pixelOffsetY * scale;
      drawPixelRect(
        ctx,
        sx - 2 * scale,
        sy - 2 * scale,
        (signTextW + 4) * scale,
        9 * scale,
        STUDIO_PALETTE.shell.dark,
        bounds,
      );
      drawPixelRect(
        ctx,
        sx - 3 * scale,
        sy - 3 * scale,
        (signTextW + 6) * scale,
        11 * scale,
        hexWithAlpha(room.neonSign.color, 0.24 * timeState.neonGlowStrength),
        bounds,
      );
      renderPixelText(ctx, room.neonSign.text, sx, sy, scale, room.neonSign.color, bounds);
    }
  }
  void frameTick;
}

export function renderLightingLayer(
  ctx: PixelCanvasContext,
  layout: StudioLayout,
  timeState: TimeOfDayLighting,
  frameTick = 0,
  options: StudioRenderOptions = {},
): void {
  const { scale, originX, originY, widthPx, heightPx, bounds } = getCanvasMetrics(layout, options);
  const stepSize = Math.max(2, scale * 2);

  if (timeState.ambientTintAlpha > 0.005) {
    drawPixelRect(
      ctx,
      originX,
      originY,
      widthPx,
      heightPx,
      hexWithAlpha(timeState.ambientTintColor, timeState.ambientTintAlpha),
      bounds,
    );
  }

  for (const room of layout.rooms) {
    for (const light of room.lightSources) {
      if (light.kind === "pendant") {
        const lx = originX + (light.tileX + 0.5) * layout.tileSize * scale;
        const ly = originY + (light.tileY + 0.5) * layout.tileSize * scale;
        const r = light.radiusPx * scale;
        if (sampleBayer4x4(light.tileX, light.tileY) <= timeState.lampGlowStrength + 0.4) {
          drawPixelRect(
            ctx,
            lx - r,
            ly - Math.round(r * 0.65),
            r * 2,
            Math.round(r * 1.3),
            hexWithAlpha(light.color, 0.14 * timeState.lampGlowStrength),
            bounds,
          );
        }
      }
    }
  }
  void stepSize;
  void frameTick;
}

export function renderStudioScene(
  ctx: PixelCanvasContext,
  layout: StudioLayout,
  timeState: TimeOfDayLighting,
  frameTick = 0,
  options: StudioRenderOptions = {},
): void {
  const { scale, originX, originY, bounds } = getCanvasMetrics(layout, options);
  const tick = Number.isFinite(frameTick) ? Math.max(0, Math.floor(frameTick)) : 0;

  renderStudioEnvironment(ctx, layout, timeState, tick, options);

  const sortedProps = [...layout.props].sort((a, b) => {
    const aCeiling = a.propType === "pendant_lamp" ? 1 : 0;
    const bCeiling = b.propType === "pendant_lamp" ? 1 : 0;
    if (aCeiling !== bCeiling) return aCeiling - bCeiling;
    return a.tileY - b.tileY || a.tileX - b.tileX;
  });
  for (const placement of sortedProps) {
    const doorOpen =
      options.openFridgeIds?.has(placement.id) ?? placement.options?.doorOpen ?? false;
    const active = options.activePropIds?.has(placement.id) ?? placement.options?.active ?? true;

    renderProp(
      ctx,
      placement.propType,
      originX + placement.tileX * layout.tileSize * scale,
      originY + placement.tileY * layout.tileSize * scale,
      scale,
      tick,
      {
        ...placement.options,
        doorOpen,
        active,
        bounds,
      },
    );
  }

  renderLightingLayer(ctx, layout, timeState, tick, options);
}
