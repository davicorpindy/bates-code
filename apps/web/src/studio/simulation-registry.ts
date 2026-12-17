/**
 * Simulation registry mapping Bates board snapshots and active card leases onto
 * persistent `StudioSimulation` instances keyed by project directory.
 */

import type { BatesBoardSnapshot } from "@t3tools/contracts/bates";
import { createDefaultIsoStudioLayout } from "./iso-room";
import {
  type StudioActorState,
  StudioSimulation,
  type StudioSyncInput,
  createDefaultIsoStudioProps,
} from "./renderer";

export interface StudioSimulationRegistryEntry {
  readonly projectKey: string;
  readonly simulation: StudioSimulation;
  lastSyncedAtMs: number;
}

export class StudioSimulationRegistry {
  private readonly entries = new Map<string, StudioSimulationRegistryEntry>();

  getOrCreate(projectKey = "default"): StudioSimulation {
    const normalized = projectKey.trim() || "default";
    const existing = this.entries.get(normalized);
    if (existing) {
      return existing.simulation;
    }
    const simulation = new StudioSimulation(
      createDefaultIsoStudioLayout(),
      createDefaultIsoStudioProps(),
    );
    this.entries.set(normalized, {
      projectKey: normalized,
      simulation,
      lastSyncedAtMs: 0,
    });
    return simulation;
  }

  sync(
    projectKey: string,
    input: BatesBoardSnapshot | StudioSyncInput,
    nowMs = Date.now(),
  ): StudioSimulation {
    const simulation = this.getOrCreate(projectKey);
    simulation.syncBoardSnapshot({
      ...input,
      nowMs,
    });
    const entry = this.entries.get(projectKey.trim() || "default");
    if (entry) {
      entry.lastSyncedAtMs = nowMs;
    }
    return simulation;
  }

  stepAll(deltaTicks = 1): void {
    for (const entry of this.entries.values()) {
      entry.simulation.step(deltaTicks);
    }
  }

  getActors(projectKey = "default"): readonly StudioActorState[] {
    return this.getOrCreate(projectKey).getActors();
  }

  clear(projectKey?: string): void {
    if (projectKey) {
      this.entries.delete(projectKey.trim() || "default");
      return;
    }
    this.entries.clear();
  }
}

export const defaultStudioSimulationRegistry = new StudioSimulationRegistry();
