/**
 * Dynamic hi-bit architectural rooms, textured floor tiles, glass partitions,
 * neon department signs, and multi-source pixel lighting types.
 */

import type { BatesRoomZone } from "@t3tools/contracts/bates";
import type { StudioDepartmentId } from "./palette";
import type { PropRenderOptions, PropType } from "./props-catalog";

export const STUDIO_TILE_SIZE = 16;

const STUDIO_FLOOR_STYLES = [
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
