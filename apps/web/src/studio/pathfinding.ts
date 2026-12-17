/**
 * Walkability grid builder, A* shortest-path router, and pixel-locked
 * actor movement interpolation for Bates Pixel Studio.
 */

import type { AvatarDirection } from "./avatar-composer";
import { ISO_PROP_CATALOG } from "./iso-props";
import type { IsoStudioLayout } from "./iso-room";
import { clamp01 } from "./palette";
import { PROP_CATALOG } from "./props-catalog";
import { STUDIO_TILE_SIZE, type StudioLayout, type StudioPropPlacement } from "./room-art";

export type IsoStudioLayoutWithProps = IsoStudioLayout & {
  readonly props?: readonly StudioPropPlacement[] | undefined;
};

export interface GridPoint {
  readonly x: number;
  readonly y: number;
}

export interface WalkableGrid {
  readonly width: number;
  readonly height: number;
  readonly tileSize: number;
  readonly cells: readonly (readonly boolean[])[];
  readonly zones: readonly (readonly (string | null)[])[];
  readonly blockedEdges?: ReadonlySet<string> | undefined;
}

export interface InterpolatedActorPosition {
  readonly tileX: number;
  readonly tileY: number;
  readonly pixelX: number;
  readonly pixelY: number;
  readonly direction: AvatarDirection;
}

const CARDINAL_STEPS: readonly (readonly [number, number])[] = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
];

function normalizeGridPoint(point: GridPoint): GridPoint {
  return {
    x: Number.isFinite(point.x) ? Math.round(point.x) : -1,
    y: Number.isFinite(point.y) ? Math.round(point.y) : -1,
  };
}

export function isInGridBounds(grid: WalkableGrid, x: number, y: number): boolean {
  return (
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    y >= 0 &&
    x < grid.width &&
    y < grid.height
  );
}

export function isTileWalkable(grid: WalkableGrid, x: number, y: number): boolean {
  if (!isInGridBounds(grid, x, y)) {
    return false;
  }
  return grid.cells[y]?.[x] === true;
}

function getTileZone(grid: WalkableGrid, x: number, y: number): string | null {
  if (!isInGridBounds(grid, x, y)) {
    return null;
  }
  return grid.zones[y]?.[x] ?? null;
}

function edgeKey(ax: number, ay: number, bx: number, by: number): string {
  if (ax < bx || (ax === bx && ay <= by)) {
    return `${String(ax)},${String(ay)}|${String(bx)},${String(by)}`;
  }
  return `${String(bx)},${String(by)}|${String(ax)},${String(ay)}`;
}

export function canTraverseStep(grid: WalkableGrid, from: GridPoint, to: GridPoint): boolean {
  if (
    !Number.isInteger(from.x) ||
    !Number.isInteger(from.y) ||
    !Number.isInteger(to.x) ||
    !Number.isInteger(to.y)
  ) {
    return false;
  }
  if (Math.abs(to.x - from.x) + Math.abs(to.y - from.y) !== 1) {
    return false;
  }
  if (!isTileWalkable(grid, from.x, from.y) || !isTileWalkable(grid, to.x, to.y)) {
    return false;
  }
  if (grid.blockedEdges?.has(edgeKey(from.x, from.y, to.x, to.y))) {
    return false;
  }
  const fromZone = getTileZone(grid, from.x, from.y);
  const toZone = getTileZone(grid, to.x, to.y);
  if (fromZone !== toZone && fromZone !== "corridor" && toZone !== "corridor") {
    return false;
  }
  return true;
}

export function buildIsoWalkableGrid(
  isoLayout: IsoStudioLayoutWithProps,
  extraProps?: readonly StudioPropPlacement[],
): WalkableGrid {
  const width = Math.max(1, Math.floor(isoLayout.widthTiles));
  const height = Math.max(1, Math.floor(isoLayout.heightTiles));
  const tileSize = Math.max(1, Math.floor(isoLayout.tileH || STUDIO_TILE_SIZE));

  const cells: boolean[][] = Array.from({ length: height }, () =>
    Array.from({ length: width }, () => false),
  );
  const zones: (string | null)[][] = Array.from({ length: height }, () =>
    Array.from({ length: width }, () => null),
  );
  const blockedEdges = new Set<string>();

  const isInsideInterior = (x: number, y: number): boolean =>
    x >= isoLayout.interiorMinGx &&
    x < isoLayout.interiorMaxGx &&
    y >= isoLayout.interiorMinGy &&
    y < isoLayout.interiorMaxGy;

  const setTile = (x: number, y: number, walkable: boolean, zoneId?: string | null) => {
    if (x < 0 || y < 0 || x >= width || y >= height) {
      return;
    }
    if (walkable && !isInsideInterior(x, y)) {
      return;
    }
    const row = cells[y];
    const zoneRow = zones[y];
    if (row) {
      row[x] = walkable;
    }
    if (zoneRow && zoneId !== undefined) {
      zoneRow[x] = zoneId;
    }
  };

  const corridor = isoLayout.corridorZone;
  for (let ty = corridor.y; ty < corridor.y + corridor.height; ty += 1) {
    for (let tx = corridor.x; tx < corridor.x + corridor.width; tx += 1) {
      setTile(tx, ty, true, "corridor");
    }
  }

  const roomsById = new Map(isoLayout.rooms.map((room) => [room.id, room]));
  for (const room of isoLayout.rooms) {
    const endY = room.zone.y + room.zone.height;
    const endX = room.zone.x + room.zone.width;
    for (let ty = room.zone.y; ty < endY; ty += 1) {
      for (let tx = room.zone.x; tx < endX; tx += 1) {
        setTile(tx, ty, true, room.id);
      }
    }
  }

  const propsList = extraProps ?? isoLayout.props ?? [];
  for (const prop of propsList) {
    const spec = ISO_PROP_CATALOG[prop.propType];
    if (spec.walkable) {
      continue;
    }
    for (let dy = 0; dy < spec.footprintD; dy += 1) {
      for (let dx = 0; dx < spec.footprintW; dx += 1) {
        setTile(prop.tileX + dx, prop.tileY + dy, false);
      }
    }
  }

  const isCellWalkable = (x: number, y: number): boolean => cells[y]?.[x] === true;
  const isOpenCorridorDoorway = (
    room: IsoStudioLayout["rooms"][number] | undefined,
    tx: number,
    gy: number,
  ): boolean => {
    if (!room) {
      return false;
    }
    const topZone = zones[gy - 1]?.[tx] ?? null;
    const botZone = zones[gy]?.[tx] ?? null;
    const connectsRoomToCorridor =
      (topZone === room.id && botZone === "corridor") ||
      (topZone === "corridor" && botZone === room.id);
    if (!connectsRoomToCorridor) {
      return false;
    }
    if (!isCellWalkable(tx, gy - 1) || !isCellWalkable(tx, gy)) {
      return false;
    }
    return room.doorways.some(
      (door) => tx >= door.startTile && tx < door.startTile + door.widthTiles,
    );
  };

  const minX = Math.max(0, Math.floor(isoLayout.interiorMinGx));
  const maxX = Math.min(width, Math.ceil(isoLayout.interiorMaxGx));
  const minY = Math.max(0, Math.floor(isoLayout.interiorMinGy));
  const maxY = Math.min(height, Math.ceil(isoLayout.interiorMaxGy));

  for (let ty = minY; ty < maxY; ty += 1) {
    for (let tx = minX; tx < maxX; tx += 1) {
      const zoneHere = zones[ty]?.[tx] ?? null;

      if (tx + 1 < maxX) {
        const zoneRight = zones[ty]?.[tx + 1] ?? null;
        if (zoneHere !== zoneRight) {
          blockedEdges.add(edgeKey(tx, ty, tx + 1, ty));
        }
      }

      if (ty + 1 < maxY) {
        const zoneBelow = zones[ty + 1]?.[tx] ?? null;
        if (zoneHere !== zoneBelow) {
          if (zoneHere !== "corridor" && zoneBelow !== "corridor") {
            blockedEdges.add(edgeKey(tx, ty, tx, ty + 1));
          } else {
            const roomId = zoneHere === "corridor" ? zoneBelow : zoneHere;
            const room = roomId ? roomsById.get(roomId) : undefined;
            if (!isOpenCorridorDoorway(room, tx, ty + 1)) {
              blockedEdges.add(edgeKey(tx, ty, tx, ty + 1));
            }
          }
        }
      }
    }
  }

  for (const seg of isoLayout.partitions) {
    const room = roomsById.get(seg.roomId);
    if (seg.orientation === "NW") {
      const gy = Math.round(seg.gy);
      const startTx = Math.floor(seg.gx);
      const endTx = Math.ceil(seg.gx + seg.lengthTiles);
      for (let tx = startTx; tx < endTx; tx += 1) {
        if (!isOpenCorridorDoorway(room, tx, gy)) {
          blockedEdges.add(edgeKey(tx, gy - 1, tx, gy));
        }
      }
      continue;
    }

    const gx = Math.round(seg.gx);
    const startTy = Math.floor(seg.gy);
    const endTy = Math.ceil(seg.gy + seg.lengthTiles);
    for (let ty = startTy; ty < endTy; ty += 1) {
      blockedEdges.add(edgeKey(gx - 1, ty, gx, ty));
    }
  }

  return {
    width,
    height,
    tileSize,
    cells,
    zones,
    blockedEdges,
  };
}

export function buildWalkableGrid(layout: StudioLayout): WalkableGrid {
  const width = Math.max(1, Math.floor(layout.widthTiles));
  const height = Math.max(1, Math.floor(layout.heightTiles));
  const tileSize = Math.max(1, Math.floor(layout.tileSize || STUDIO_TILE_SIZE));

  const cells: boolean[][] = Array.from({ length: height }, () =>
    Array.from({ length: width }, () => false),
  );
  const zones: (string | null)[][] = Array.from({ length: height }, () =>
    Array.from({ length: width }, () => null),
  );

  const setTile = (x: number, y: number, walkable: boolean, zoneId?: string | null) => {
    if (x < 0 || y < 0 || x >= width || y >= height) {
      return;
    }
    const row = cells[y];
    const zoneRow = zones[y];
    if (row) {
      row[x] = walkable;
    }
    if (zoneRow && zoneId !== undefined) {
      zoneRow[x] = zoneId;
    }
  };

  const corridor = layout.corridorZone;
  for (let ty = corridor.y; ty < corridor.y + corridor.height; ty += 1) {
    for (let tx = corridor.x; tx < corridor.x + corridor.width; tx += 1) {
      setTile(tx, ty, true, "corridor");
    }
  }

  for (const room of layout.rooms) {
    const startY = room.wallDoorGap ? room.zone.y : room.zone.y + room.wallHeightTiles;
    const endY = room.zone.y + room.zone.height;
    const endX = room.zone.x + room.zone.width;

    for (let ty = startY; ty < endY; ty += 1) {
      for (let tx = room.zone.x; tx < endX; tx += 1) {
        if (room.wallDoorGap && ty < room.zone.y + room.wallHeightTiles) {
          const inGap =
            tx >= room.wallDoorGap.startTileX &&
            tx < room.wallDoorGap.startTileX + room.wallDoorGap.widthTiles;
          if (!inGap) {
            continue;
          }
        }
        setTile(tx, ty, true, room.id);
      }
    }
  }

  for (const room of layout.rooms) {
    if (!room.glassPartitionRow) {
      continue;
    }
    const partY = room.glassPartitionRow.tileY;
    const doorStart = room.glassPartitionRow.doorStartTileX;
    const doorEnd = doorStart + room.glassPartitionRow.doorWidthTiles;
    const endX = room.zone.x + room.zone.width;

    for (let tx = room.zone.x; tx < endX; tx += 1) {
      if (tx < doorStart || tx >= doorEnd) {
        setTile(tx, partY, false);
      }
    }
  }

  for (const prop of layout.props) {
    const def = PROP_CATALOG[prop.propType];
    if (def.walkable) {
      continue;
    }
    for (let dy = 0; dy < def.footprintHeightTiles; dy += 1) {
      for (let dx = 0; dx < def.footprintWidthTiles; dx += 1) {
        setTile(prop.tileX + dx, prop.tileY + dy, false);
      }
    }
  }

  return {
    width,
    height,
    tileSize,
    cells,
    zones,
  };
}

function reconstructPath(
  width: number,
  parent: Int32Array,
  startIdx: number,
  targetIdx: number,
): GridPoint[] {
  const reversed: GridPoint[] = [];
  let cursor = targetIdx;
  while (cursor !== -1) {
    reversed.push({
      x: cursor % width,
      y: Math.floor(cursor / width),
    });
    if (cursor === startIdx) {
      break;
    }
    cursor = parent[cursor] ?? -1;
  }
  reversed.reverse();
  return reversed;
}

/**
 * Computes the shortest 4-directional A* path (Manhattan heuristic) from
 * `startTile` to `goalTile`. If `goalTile` itself is blocked (e.g. a desk or
 * wall tile), routes to the nearest reachable walkable neighbor of `goalTile`.
 */
export function findGridPathAStar(
  grid: WalkableGrid,
  startTile: GridPoint,
  goalTile: GridPoint,
): GridPoint[] {
  const start = normalizeGridPoint(startTile);
  const goal = normalizeGridPoint(goalTile);

  if (!isInGridBounds(grid, start.x, start.y) || !isInGridBounds(grid, goal.x, goal.y)) {
    return [];
  }

  if (!isTileWalkable(grid, start.x, start.y)) {
    return [];
  }

  if (start.x === goal.x && start.y === goal.y) {
    return [start];
  }

  const width = grid.width;
  const total = width * grid.height;
  const closed = new Uint8Array(total);
  const inOpen = new Uint8Array(total);
  const gScore = new Int32Array(total);
  const fScore = new Int32Array(total);
  const parent = new Int32Array(total);
  gScore.fill(0x3fffffff);
  fScore.fill(0x3fffffff);
  parent.fill(-1);

  const startIdx = start.y * width + start.x;
  const goalIdx = goal.y * width + goal.x;
  const goalIsWalkable = isTileWalkable(grid, goal.x, goal.y);

  const heuristic = (idx: number): number => {
    const px = idx % width;
    const py = Math.floor(idx / width);
    return Math.abs(px - goal.x) + Math.abs(py - goal.y);
  };

  gScore[startIdx] = 0;
  fScore[startIdx] = heuristic(startIdx);
  const openList: number[] = [startIdx];
  inOpen[startIdx] = 1;
  const explored: number[] = [startIdx];

  while (openList.length > 0) {
    let bestOpenPos = 0;
    let bestIdx = openList[0]!;
    let bestF = fScore[bestIdx] ?? 0x3fffffff;
    for (let i = 1; i < openList.length; i += 1) {
      const idx = openList[i]!;
      const f = fScore[idx] ?? 0x3fffffff;
      if (f < bestF) {
        bestF = f;
        bestIdx = idx;
        bestOpenPos = i;
      }
    }

    openList.splice(bestOpenPos, 1);
    inOpen[bestIdx] = 0;

    if (goalIsWalkable && bestIdx === goalIdx) {
      return reconstructPath(width, parent, startIdx, goalIdx);
    }

    closed[bestIdx] = 1;
    const cx = bestIdx % width;
    const cy = Math.floor(bestIdx / width);
    const currPoint: GridPoint = { x: cx, y: cy };
    const nextG = (gScore[bestIdx] ?? 0) + 1;

    for (const [dx, dy] of CARDINAL_STEPS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (!isInGridBounds(grid, nx, ny)) {
        continue;
      }
      const nextIdx = ny * width + nx;
      if (closed[nextIdx] === 1) {
        continue;
      }
      if (!canTraverseStep(grid, currPoint, { x: nx, y: ny })) {
        continue;
      }

      if (nextG < (gScore[nextIdx] ?? 0x3fffffff)) {
        parent[nextIdx] = bestIdx;
        gScore[nextIdx] = nextG;
        fScore[nextIdx] = nextG + heuristic(nextIdx);
        if (inOpen[nextIdx] === 0) {
          inOpen[nextIdx] = 1;
          openList.push(nextIdx);
          explored.push(nextIdx);
        }
      }
    }
  }

  if (goalIsWalkable) {
    return [];
  }

  const goalZone = getTileZone(grid, goal.x, goal.y);
  const pickBestReachable = (requireGoalZone: boolean): number => {
    let bestIdx = -1;
    let bestManhattan = Number.POSITIVE_INFINITY;
    let bestEuclideanSq = Number.POSITIVE_INFINITY;

    for (const idx of explored) {
      const px = idx % width;
      const py = Math.floor(idx / width);
      if (requireGoalZone && goalZone !== null && getTileZone(grid, px, py) !== goalZone) {
        continue;
      }
      const dx = px - goal.x;
      const dy = py - goal.y;
      const manhattan = Math.abs(dx) + Math.abs(dy);
      const euclideanSq = dx * dx + dy * dy;

      if (
        manhattan < bestManhattan ||
        (manhattan === bestManhattan && euclideanSq < bestEuclideanSq)
      ) {
        bestManhattan = manhattan;
        bestEuclideanSq = euclideanSq;
        bestIdx = idx;
      }
    }
    return bestIdx;
  };

  const bestIdx =
    goalZone !== null
      ? (() => {
          const sameZoneIdx = pickBestReachable(true);
          return sameZoneIdx !== -1 ? sameZoneIdx : pickBestReachable(false);
        })()
      : pickBestReachable(false);

  if (bestIdx === -1) {
    return [];
  }

  return reconstructPath(width, parent, startIdx, bestIdx);
}

export function findGridPath(
  grid: WalkableGrid,
  startTile: GridPoint,
  goalTile: GridPoint,
): GridPoint[] {
  return findGridPathAStar(grid, startTile, goalTile);
}

export function resolvePropApproachTile(
  grid: WalkableGrid,
  prop: StudioPropPlacement,
): GridPoint | null {
  const def = PROP_CATALOG[prop.propType];
  const rawX = Math.floor(prop.tileX + def.interactionSlot.offsetTilesX);
  const rawY = Math.floor(prop.tileY + def.interactionSlot.offsetTilesY);

  if (isTileWalkable(grid, rawX, rawY)) {
    return { x: rawX, y: rawY };
  }

  for (let radius = 1; radius <= 3; radius += 1) {
    for (let dy = radius; dy >= -radius; dy -= 1) {
      for (let dx = -radius; dx <= radius; dx += 1) {
        if (Math.abs(dx) + Math.abs(dy) !== radius) {
          continue;
        }
        const cx = rawX + dx;
        const cy = rawY + dy;
        if (isTileWalkable(grid, cx, cy)) {
          return { x: cx, y: cy };
        }
      }
    }
  }

  return null;
}

export function resolveIsoPropApproachTile(
  grid: WalkableGrid,
  prop: StudioPropPlacement,
): GridPoint | null {
  const spec = ISO_PROP_CATALOG[prop.propType];
  const def = PROP_CATALOG[prop.propType];
  const w = Math.max(1, Math.round(spec.footprintW));
  const d = Math.max(1, Math.round(spec.footprintD));

  const candidates: GridPoint[] = [];
  const preferredOffsetX = Math.max(
    0,
    Math.min(w - 1, Math.round(def.interactionSlot.offsetTilesX)),
  );

  const frontY = prop.tileY + d;
  candidates.push({ x: prop.tileX + preferredOffsetX, y: frontY });
  for (let dx = 0; dx < w; dx += 1) {
    if (dx !== preferredOffsetX) {
      candidates.push({ x: prop.tileX + dx, y: frontY });
    }
  }

  for (let dy = d - 1; dy >= 0; dy -= 1) {
    candidates.push({ x: prop.tileX + w, y: prop.tileY + dy });
  }
  for (let dy = d - 1; dy >= 0; dy -= 1) {
    candidates.push({ x: prop.tileX - 1, y: prop.tileY + dy });
  }

  for (let dx = 0; dx < w; dx += 1) {
    candidates.push({ x: prop.tileX + dx, y: prop.tileY - 1 });
  }

  const isPropSideClear = (pt: GridPoint): boolean => {
    if (pt.y === frontY) {
      return !grid.blockedEdges?.has(edgeKey(pt.x, frontY - 1, pt.x, pt.y));
    }
    if (pt.y === prop.tileY - 1) {
      return !grid.blockedEdges?.has(edgeKey(pt.x, prop.tileY, pt.x, pt.y));
    }
    if (pt.x === prop.tileX + w) {
      return !grid.blockedEdges?.has(edgeKey(prop.tileX + w - 1, pt.y, pt.x, pt.y));
    }
    if (pt.x === prop.tileX - 1) {
      return !grid.blockedEdges?.has(edgeKey(prop.tileX, pt.y, pt.x, pt.y));
    }
    return true;
  };

  for (const pt of candidates) {
    if (!isTileWalkable(grid, pt.x, pt.y)) continue;
    if (getTileZone(grid, pt.x, pt.y) !== prop.roomId) continue;
    if (isPropSideClear(pt)) return pt;
  }

  for (const pt of candidates) {
    if (!isTileWalkable(grid, pt.x, pt.y)) continue;
    const ptZone = getTileZone(grid, pt.x, pt.y);
    if (ptZone !== prop.roomId && ptZone !== "corridor") continue;
    if (isPropSideClear(pt)) return pt;
  }

  for (const allowedZone of [prop.roomId, "corridor"] as const) {
    for (let radius = 1; radius <= 3; radius += 1) {
      for (let dy = radius; dy >= -radius; dy -= 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          if (Math.abs(dx) + Math.abs(dy) !== radius) continue;
          const cx = prop.tileX + dx;
          const cy = prop.tileY + dy;
          if (isTileWalkable(grid, cx, cy) && getTileZone(grid, cx, cy) === allowedZone) {
            return { x: cx, y: cy };
          }
        }
      }
    }
  }

  return null;
}

export function computeDirection(
  from: GridPoint,
  to: GridPoint,
  fallback: AvatarDirection = "down",
): AvatarDirection {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) {
    return fallback;
  }
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx > 0 ? "right" : "left";
  }
  return dy > 0 ? "down" : "up";
}

export function interpolateActorPosition(
  fromTile: GridPoint,
  toTile: GridPoint,
  progress: number,
  tileSize: number = STUDIO_TILE_SIZE,
  scale = 1,
  fallbackDirection: AvatarDirection = "down",
): InterpolatedActorPosition {
  const t = clamp01(progress);
  const safeTileSize =
    Number.isFinite(tileSize) && tileSize >= 1 ? Math.round(tileSize) : STUDIO_TILE_SIZE;
  const safeScale = Number.isFinite(scale) && scale >= 1 ? Math.round(scale) : 1;

  const tileX = fromTile.x + (toTile.x - fromTile.x) * t;
  const tileY = fromTile.y + (toTile.y - fromTile.y) * t;

  return {
    tileX,
    tileY,
    pixelX: Math.round(tileX * safeTileSize) * safeScale,
    pixelY: Math.round(tileY * safeTileSize) * safeScale,
    direction: computeDirection(fromTile, toTile, fallbackDirection),
  };
}
