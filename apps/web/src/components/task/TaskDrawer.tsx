import type { BatesBoardStore } from "@t3tools/client-runtime/bates-board-store";
import type { BatesCardView, BatesReceipt } from "@t3tools/contracts/bates";
import { useEffect, useState, useSyncExternalStore } from "react";

import { batesAppBoardStore } from "~/bates/batesShellLogic";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";
import { CardDetailPanel, type CardDetailActions } from "./CardDetailPanel";

export interface TaskDrawerProps extends CardDetailActions {
  readonly open?: boolean | undefined;
  readonly store?: BatesBoardStore | undefined;
  readonly card?: BatesCardView | null | undefined;
  readonly receipts?: ReadonlyArray<BatesReceipt> | undefined;
  readonly receiptsLoading?: boolean | undefined;
  readonly nowMs?: number | undefined;
  readonly onClose: () => void;
}

export function TaskDrawer({
  open,
  store = batesAppBoardStore,
  card: cardProp,
  receipts,
  receiptsLoading = false,
  nowMs: nowMsProp,
  onClose,
  ...actions
}: TaskDrawerProps) {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [tickMs, setTickMs] = useState(() => Date.now());

  const resolvedCard =
    cardProp !== undefined
      ? cardProp
      : state.selectedCardId
        ? (state.snapshot?.cards.find((item) => item.id === state.selectedCardId) ?? null)
        : null;

  const isOpen = open ?? resolvedCard !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1s timer keeps lease TTL and active work-segment duration live while drawer is open
  useEffect(() => {
    if (!isOpen || nowMsProp !== undefined) return;
    const interval = window.setInterval(() => setTickMs(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [isOpen, nowMsProp]);

  const nowMs = nowMsProp ?? tickMs;

  return (
    <Sheet
      open={isOpen && resolvedCard !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <SheetPopup side="right" className="max-w-xl">
        {resolvedCard ? (
          <>
            <SheetHeader>
              <div className="me-8 flex flex-col gap-1 border-b border-border/75 pb-3">
                <SheetTitle>{resolvedCard.title}</SheetTitle>
                <SheetDescription>
                  <span className="font-mono text-2xs">
                    {resolvedCard.display_id ?? resolvedCard.id} · v{String(resolvedCard.version)}
                  </span>
                </SheetDescription>
              </div>
            </SheetHeader>

            <ScrollArea className="min-h-0 flex-1">
              <div className="p-5 pt-2">
                <CardDetailPanel
                  key={resolvedCard.id}
                  card={resolvedCard}
                  snapshot={state.snapshot}
                  store={store}
                  acknowledgedCardVersions={state.acknowledgedCardVersions}
                  receipts={receipts}
                  receiptsLoading={receiptsLoading}
                  nowMs={nowMs}
                  compactHeader
                  onSelectCardId={(cardId) => {
                    if (actions.onSelectCardId) {
                      actions.onSelectCardId(cardId);
                    } else {
                      store.selectCard(cardId);
                    }
                  }}
                  {...actions}
                />
              </div>
            </ScrollArea>
          </>
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}
