/**
 * Procedural hi-bit pixel-art props catalog & interaction slot definitions.
 */

import { msg } from "gt-react";
import type { PixelBounds } from "./palette";

const PROP_TYPES = [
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
