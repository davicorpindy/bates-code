import {
  selectBatesShellBadges,
  type BatesBoardStore,
  type BatesViewId,
} from "@t3tools/client-runtime/bates-board-store";
import { useGT } from "gt-react";
import {
  Building2Icon,
  Columns3Icon,
  GitBranchIcon,
  MessageSquareIcon,
  NetworkIcon,
  ShieldCheckIcon,
  TagIcon,
} from "lucide-react";
import { useRef, type ComponentType, type KeyboardEvent } from "react";

import { Badge } from "~/components/ui/badge";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import {
  BATES_SHELL_TABS,
  badgeCountForBatesView,
  batesAppBoardStore,
  batesTabId,
  batesTabPanelId,
  formatBatesBadgeCount,
  resolveNextBatesTabOnKey,
  useBatesBoardState,
} from "./batesShellLogic";

const TAB_ICONS: Readonly<Record<BatesViewId, ComponentType<{ className?: string }>>> = {
  workspace: MessageSquareIcon,
  graph: NetworkIcon,
  board: Columns3Icon,
  decisions: ShieldCheckIcon,
  releases: TagIcon,
  studio: Building2Icon,
};

function badgeVariantForTab(
  view: BatesViewId,
): "default" | "secondary" | "warning" | "error" | "info" {
  switch (view) {
    case "decisions":
      return "warning";
    case "graph":
      return "error";
    case "studio":
      return "info";
    case "board":
    case "releases":
    case "workspace":
      return "secondary";
  }
}

export function BatesShellBar({
  store = batesAppBoardStore,
  plannerOpen = false,
  onTogglePlanner,
  className,
}: {
  readonly store?: BatesBoardStore;
  readonly plannerOpen?: boolean;
  readonly onTogglePlanner?: (() => void) | undefined;
  readonly className?: string;
}) {
  const gt = useGT();
  const state = useBatesBoardState();
  const activeView = state.activeView;
  const badges = selectBatesShellBadges(state);
  const tabRefs = useRef<Partial<Record<BatesViewId, HTMLButtonElement | null>>>({});

  const tabLabel = (view: BatesViewId): string => {
    switch (view) {
      case "workspace":
        return gt`Workspace`;
      case "graph":
        return gt`Graph`;
      case "board":
        return gt`Board`;
      case "decisions":
        return gt`Decisions`;
      case "releases":
        return gt`Releases`;
      case "studio":
        return gt`Studio`;
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentView: BatesViewId) => {
    const nextView = resolveNextBatesTabOnKey(currentView, event.key);
    if (!nextView) return;
    event.preventDefault();
    event.stopPropagation();
    store.setActiveView(nextView);
    tabRefs.current[nextView]?.focus();
  };

  const summaryBadge = formatBatesBadgeCount(badges.pendingDecisionsCount);

  return (
    <nav
      aria-label={gt`Bates workspace switcher`}
      data-bates-shell-bar=""
      className={cn(
        "flex h-10 min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border/75 bg-background/95 px-3 text-foreground",
        isElectron && "drag-region wco:pr-(--workspace-native-controls-inset)",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        className,
      )}
    >
      <div
        role="tablist"
        aria-label={gt`Bates views`}
        aria-orientation="horizontal"
        className="[-webkit-app-region:no-drag] flex min-w-0 items-center gap-1 overflow-x-auto py-1"
      >
        {BATES_SHELL_TABS.map((tab) => {
          const isSelected = activeView === tab.id;
          const Icon = TAB_ICONS[tab.id];
          const count = badgeCountForBatesView(tab.id, badges);
          const badgeLabel = formatBatesBadgeCount(count);

          return (
            <button
              key={tab.id}
              ref={(node) => {
                tabRefs.current[tab.id] = node;
              }}
              id={batesTabId(tab.id)}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls={batesTabPanelId(tab.id)}
              tabIndex={isSelected ? 0 : -1}
              data-bates-tab={tab.id}
              data-active={isSelected ? "true" : "false"}
              onClick={() => store.setActiveView(tab.id)}
              onKeyDown={(event) => handleKeyDown(event, tab.id)}
              className={cn(
                "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:transition-colors motion-safe:duration-150",
                isSelected
                  ? "bg-card text-foreground ring-1 ring-border/80 shadow-xs"
                  : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
              )}
            >
              <Icon className="size-3.5 shrink-0 opacity-85" />
              <span>{tabLabel(tab.id)}</span>
              {badgeLabel !== null ? (
                <Badge size="sm" variant={badgeVariantForTab(tab.id)} data-bates-tab-badge={tab.id}>
                  {badgeLabel}
                </Badge>
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="[-webkit-app-region:no-drag] hidden shrink-0 items-center gap-2 sm:flex">
        {onTogglePlanner ? (
          <button
            type="button"
            data-bates-planner-toggle=""
            aria-pressed={plannerOpen}
            onClick={onTogglePlanner}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-lg border px-2 text-2xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:transition-colors motion-safe:duration-150",
              plannerOpen
                ? "border-primary/45 bg-primary/15 text-foreground"
                : "border-border/75 bg-card/70 text-muted-foreground hover:bg-accent/55 hover:text-foreground",
            )}
          >
            <GitBranchIcon className="size-3 shrink-0" />
            <span>{gt`Plan DAG`}</span>
          </button>
        ) : null}
        {summaryBadge !== null ? (
          <button
            type="button"
            onClick={() => store.setActiveView("decisions")}
            className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-lg border border-warning/30 bg-warning/10 px-2 text-2xs font-medium text-warning-foreground outline-none hover:bg-warning/15 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:transition-colors motion-safe:duration-150"
          >
            <span>{gt`Pending decisions`}</span>
            <Badge size="sm" variant="warning">
              {summaryBadge}
            </Badge>
          </button>
        ) : state.snapshot ? (
          <span className="text-2xs text-muted-foreground tabular-nums">
            {gt`${badges.inProgressCount} active / ${badges.readyCount} ready`}
          </span>
        ) : null}
      </div>
    </nav>
  );
}
