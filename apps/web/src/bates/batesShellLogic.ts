import {
  BATES_VIEW_IDS,
  createBatesBoardStore,
  type BatesBoardStoreState,
  type BatesShellBadgeCounts,
  type BatesViewId,
} from "@t3tools/client-runtime/bates-board-store";
import { useSyncExternalStore } from "react";

export interface BatesShellTabDefinition {
  readonly id: BatesViewId;
  readonly shortcutNumber: string;
}

export const BATES_SHELL_TABS: readonly BatesShellTabDefinition[] = [
  { id: "workspace", shortcutNumber: "1" },
  { id: "graph", shortcutNumber: "2" },
  { id: "board", shortcutNumber: "3" },
  { id: "decisions", shortcutNumber: "4" },
  { id: "releases", shortcutNumber: "5" },
  { id: "studio", shortcutNumber: "6" },
] as const;

export const batesAppBoardStore = createBatesBoardStore();

export function useBatesBoardState(): BatesBoardStoreState {
  return useSyncExternalStore(
    batesAppBoardStore.subscribe,
    batesAppBoardStore.getState,
    batesAppBoardStore.getState,
  );
}

export function resolveNextBatesTabOnKey(
  currentView: BatesViewId,
  key: string,
): BatesViewId | null {
  const currentIndex = BATES_VIEW_IDS.indexOf(currentView);
  if (currentIndex === -1) return null;

  switch (key) {
    case "ArrowRight":
      return BATES_VIEW_IDS[(currentIndex + 1) % BATES_VIEW_IDS.length] ?? null;
    case "ArrowLeft":
      return (
        BATES_VIEW_IDS[(currentIndex - 1 + BATES_VIEW_IDS.length) % BATES_VIEW_IDS.length] ?? null
      );
    case "Home":
      return BATES_VIEW_IDS[0] ?? null;
    case "End":
      return BATES_VIEW_IDS[BATES_VIEW_IDS.length - 1] ?? null;
    default:
      return null;
  }
}

export function formatBatesBadgeCount(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? "99+" : String(Math.floor(count));
}

export function badgeCountForBatesView(view: BatesViewId, badges: BatesShellBadgeCounts): number {
  switch (view) {
    case "workspace":
      return 0;
    case "graph":
      return badges.blockedCount;
    case "board":
      return badges.activeCardsCount;
    case "decisions":
      return badges.pendingDecisionsCount;
    case "releases":
      return badges.pendingReleasesCount;
    case "studio":
      return badges.activeAgentsCount;
  }
}

export function batesTabId(view: BatesViewId): string {
  return `bates-shell-tab-${view}`;
}

export function batesTabPanelId(view: BatesViewId): string {
  return `bates-shell-panel-${view}`;
}
