import {
  selectBatesShellBadges,
  type BatesViewId,
} from "@t3tools/client-runtime/bates-board-store";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { SidebarInset } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { batesTabId, batesTabPanelId, useBatesBoardState } from "./batesShellLogic";

export type BatesSlotViewId = Exclude<BatesViewId, "workspace">;

export type BatesViewSlots = Partial<Record<BatesSlotViewId, ReactNode>>;

export function BatesViewHost({
  activeView,
  children,
  slots,
  className,
}: {
  readonly activeView: BatesViewId;
  readonly children: ReactNode;
  readonly slots?: BatesViewSlots;
  readonly className?: string;
}) {
  if (activeView === "workspace") {
    return (
      <div
        id={batesTabPanelId("workspace")}
        role="tabpanel"
        aria-labelledby={batesTabId("workspace")}
        data-bates-view="workspace"
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden [&>[data-slot=sidebar-inset]]:h-full [&>[data-slot=sidebar-inset]]:min-h-0",
          className,
        )}
      >
        {children}
      </div>
    );
  }

  const slotContent = slots?.[activeView];

  return (
    <SidebarInset
      id={batesTabPanelId(activeView)}
      role="tabpanel"
      aria-labelledby={batesTabId(activeView)}
      data-bates-view={activeView}
      className={cn("min-h-0 flex-1 overflow-hidden overscroll-y-none", className)}
    >
      {slotContent ?? <BatesViewSlotPlaceholder view={activeView} />}
    </SidebarInset>
  );
}

function BatesViewSlotPlaceholder({ view }: { readonly view: BatesSlotViewId }) {
  const gt = useGT();
  const state = useBatesBoardState();
  const badges = selectBatesShellBadges(state);

  const heading = (() => {
    switch (view) {
      case "graph":
        return gt`Task Dependency Graph`;
      case "board":
        return gt`Operations Board`;
      case "decisions":
        return gt`Governance Decisions`;
      case "releases":
        return gt`Release Ledger`;
      case "studio":
        return gt`Pixel Studio`;
    }
  })();

  const description = (() => {
    switch (view) {
      case "graph":
        return gt`Inspect dependency edges, blocked cards, and critical-path execution order.`;
      case "board":
        return gt`Monitor ready, in-progress, review, and blocked cards across active leases.`;
      case "decisions":
        return gt`Review proposed, conflicting, and active architectural invariants.`;
      case "releases":
        return gt`Track planned semver releases, changelogs, and shipping readiness.`;
      case "studio":
        return gt`Observe active agents, rooms, and live runtime telemetry in isometric view.`;
    }
  })();

  const metricLabel = (() => {
    switch (view) {
      case "graph":
        return gt`${badges.blockedCount} blocked`;
      case "board":
        return gt`${badges.activeCardsCount} active cards`;
      case "decisions":
        return gt`${badges.pendingDecisionsCount} pending decisions`;
      case "releases":
        return gt`${badges.pendingReleasesCount} open releases`;
      case "studio":
        return gt`${badges.activeAgentsCount} active agents`;
    }
  })();

  return (
    <section
      data-bates-view-slot={view}
      className="flex h-full min-h-0 w-full flex-col items-center justify-center p-6"
    >
      <div className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-border/75 bg-card/80 p-5 shadow-xs">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">{heading}</h2>
          <Badge size="sm" variant="secondary">
            {metricLabel}
          </Badge>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        <p className="text-2xs text-muted-foreground/80">
          {state.snapshot ? (
            <T>Board snapshot synchronized.</T>
          ) : (
            <T>Waiting for board snapshot stream.</T>
          )}
        </p>
      </div>
    </section>
  );
}
