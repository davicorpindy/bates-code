import type { BatesGroup } from "@t3tools/contracts/bates";
import { msg } from "gt-react";

import {
  GROUP_COLORS,
  foldDone,
  type DoneStubInput,
  type GraphGroupInput,
  type GraphTaskInput,
} from "../../../../../packages/bates-graph/src/index.ts";

export type GraphGroupFilter = string | null | "all";

export interface ProjectLanesOptions {
  readonly groupFilter?: GraphGroupFilter | undefined;
  readonly expandedDoneGroups?: ReadonlySet<string> | undefined;
  readonly showDone?: boolean | undefined;
  readonly keepTaskId?: string | null | undefined;
}

export interface ProjectedLanesResult {
  readonly visible: readonly GraphTaskInput[];
  readonly stubs: readonly DoneStubInput[];
  readonly allTasks: readonly GraphTaskInput[];
  readonly filteredGroups: readonly GraphGroupInput[];
}

export interface LaneSuggestion {
  readonly group: GraphGroupInput;
  readonly reason: string;
}

/**
 * Sorts board groups canonically by `position` then `id`, optionally applying a
 * manual lane order override while preserving canonical group colors.
 */
export function sortGraphGroups(
  groups: readonly BatesGroup[],
  manualOrder?: readonly string[] | undefined,
): GraphGroupInput[] {
  const canonical = [...groups].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const colored: GraphGroupInput[] = canonical.map((group, index) => ({
    id: group.id,
    name: group.name,
    color: group.color ?? GROUP_COLORS[index % GROUP_COLORS.length],
  }));

  if (!manualOrder || manualOrder.length === 0) {
    return colored;
  }

  const orderIndex = new Map(manualOrder.map((id, index) => [id, index]));
  return [...colored].sort((a, b) => {
    const ai = orderIndex.get(a.id);
    const bi = orderIndex.get(b.id);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (ai !== undefined) return -1;
    if (bi !== undefined) return 1;
    return 0;
  });
}

export function normalizeTaskGroupId(
  groupId: string | null,
  knownGroupIds: ReadonlySet<string>,
): string | null {
  return groupId !== null && knownGroupIds.has(groupId) ? groupId : null;
}

export function doneStubGroupKey(groupId: string | null): string {
  return groupId ?? "";
}

export function toggleDoneStubGroup(
  expanded: ReadonlySet<string>,
  groupId: string | null,
): Set<string> {
  const key = doneStubGroupKey(groupId);
  const next = new Set(expanded);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  return next;
}

/**
 * Projects tasks and groups for the current lane filter, done-visibility setting,
 * and expanded done-stub set, delegating done folding to `@t3tools/bates-graph`'s `foldDone`.
 */
export function projectLanes(
  tasks: readonly GraphTaskInput[],
  groups: readonly GraphGroupInput[],
  options: ProjectLanesOptions = {},
): ProjectedLanesResult {
  const {
    groupFilter = "all",
    expandedDoneGroups = new Set<string>(),
    showDone = true,
    keepTaskId = null,
  } = options;

  const knownGroupIds = new Set(groups.map((g) => g.id));
  const normalizedTasks: GraphTaskInput[] = tasks.map((task) => {
    const resolvedGroupId = normalizeTaskGroupId(task.groupId, knownGroupIds);
    return resolvedGroupId === task.groupId ? task : { ...task, groupId: resolvedGroupId };
  });

  const allTasks =
    groupFilter === "all"
      ? normalizedTasks
      : normalizedTasks.filter((task) => task.groupId === groupFilter);

  const filteredGroups =
    groupFilter === "all"
      ? groups
      : groupFilter === null
        ? []
        : groups.filter((group) => group.id === groupFilter);

  if (!showDone) {
    return {
      visible: allTasks.filter((task) => task.state !== "done"),
      stubs: [],
      allTasks,
      filteredGroups,
    };
  }

  const folded = foldDone(allTasks, filteredGroups, expandedDoneGroups, keepTaskId);
  return {
    visible: folded.tasks,
    stubs: folded.stubs,
    allTasks,
    filteredGroups,
  };
}

/**
 * Computes non-mutating advisory lane assignments for ungrouped active tasks
 * based on shared prerequisite group or group-name match in the task title.
 */
export function suggestLanes(
  tasks: readonly GraphTaskInput[],
  groups: readonly GraphGroupInput[],
): Map<string, LaneSuggestion> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const byGroup = new Map(groups.map((group) => [group.id, group]));
  const matches = new Map<string, LaneSuggestion>();

  for (const task of tasks) {
    if (task.groupId !== null || task.state === "done") continue;

    const linkedGroups = new Set(
      task.deps
        .map((depId) => byId.get(depId)?.groupId ?? null)
        .filter((id): id is string => id !== null && byGroup.has(id)),
    );

    const words = ` ${task.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
    const namedGroups = groups.filter((group) => {
      const normalized = group.name
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
      return normalized.length >= 3 && words.includes(` ${normalized} `);
    });

    const candidateIds = new Set([...linkedGroups, ...namedGroups.map((group) => group.id)]);
    if (candidateIds.size !== 1) continue;

    const [onlyId] = candidateIds;
    const group = onlyId !== undefined ? byGroup.get(onlyId) : undefined;
    if (!group) continue;

    matches.set(task.id, {
      group,
      reason: namedGroups.length > 0 ? msg("Title matches lane") : msg("Shared prerequisite lane"),
    });
  }

  return matches;
}
