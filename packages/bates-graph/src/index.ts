/**
 * Copyright (c) 2026 XMihura (adapted from XMihura/Kanvas v0.5.0, MIT License)
 * Copyright (c) 2026 DaviCorp (Bates modifications, Apache-2.0)
 *
 * SPDX-License-Identifier: Apache-2.0 AND MIT
 *
 * See root THIRD_PARTY_NOTICES.md for the full MIT license text.
 */

export { GRAPH_CONSTANTS, GROUP_COLORS, UNGROUPED_COLOR } from "./constants.ts";
export type {
  CubicSegment,
  DoneStubInput,
  FoldDoneResult,
  GraphFocusSummary,
  GraphGroupInput,
  GraphLayoutMetrics,
  GraphLayoutMetricsDetail,
  GraphLayoutOptions,
  GraphLayoutResult,
  GraphOrientation,
  GraphTaskInput,
  GraphTaskState,
  GraphYoloMode,
  GraphYoloSummary,
  PlacedEdge,
  PlacedLane,
  PlacedStub,
  Point,
  ReadableViewResult,
  ViewportRect,
} from "./types.ts";
export {
  buildDepsMap,
  buildIdResolver,
  chainDepths,
  computeLineage,
  findCycles,
  impliedEdges,
  solveYoloLineage,
} from "./analysis.ts";
export { foldDone } from "./fold.ts";
export { curvePath, edgeCurve, edgePath, inPort, outPort, sampleCurve } from "./curve.ts";
export { layoutGraph, readableView } from "./layout.ts";
export { computeLayoutMetrics } from "./metrics.ts";
