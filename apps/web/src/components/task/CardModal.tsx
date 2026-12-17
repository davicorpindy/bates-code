import type { BatesBoardStore } from "@t3tools/client-runtime/bates-board-store";
import type { BatesCardView, BatesReceipt } from "@t3tools/contracts/bates";
import { T, useMessages } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { batesAppBoardStore } from "~/bates/batesShellLogic";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { CardDetailPanel, type CardDetailActions } from "./CardDetailPanel";
import { getBatesColumnLabel } from "./taskLogic";

export interface CardModalProps extends CardDetailActions {
  readonly open: boolean;
  readonly store?: BatesBoardStore | undefined;
  readonly card?: BatesCardView | null | undefined;
  readonly receipts?: ReadonlyArray<BatesReceipt> | undefined;
  readonly receiptsLoading?: boolean | undefined;
  readonly nowMs?: number | undefined;
  readonly onClose: () => void;
}

export function CardModal({
  open,
  store = batesAppBoardStore,
  card: cardProp,
  receipts,
  receiptsLoading = false,
  nowMs: nowMsProp,
  onClose,
  ...actions
}: CardModalProps) {
  const m = useMessages();
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [tickMs, setTickMs] = useState(() => Date.now());

  const resolvedCard =
    cardProp !== undefined
      ? cardProp
      : state.selectedCardId
        ? (state.snapshot?.cards.find((item) => item.id === state.selectedCardId) ?? null)
        : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1s timer keeps lease TTL and active work-segment duration live while modal is open
  useEffect(() => {
    if (!open || nowMsProp !== undefined) return;
    const interval = window.setInterval(() => setTickMs(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [open, nowMsProp]);

  const nowMs = nowMsProp ?? tickMs;

  return (
    <Dialog
      open={open && resolvedCard !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        {resolvedCard ? (
          <>
            <DialogHeader>
              <div className="me-8 flex flex-col gap-1 border-b border-border/75 pb-3">
                <DialogTitle>{resolvedCard.title}</DialogTitle>
                <DialogDescription>
                  <span className="font-mono text-2xs">
                    {resolvedCard.display_id ?? resolvedCard.id} · v{String(resolvedCard.version)} ·{" "}
                    {getBatesColumnLabel(resolvedCard.column, m)}
                  </span>
                </DialogDescription>
              </div>
            </DialogHeader>

            <DialogPanel>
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
            </DialogPanel>

            <DialogFooter>
              <Button size="xs" variant="outline" onClick={onClose}>
                <T>Close</T>
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
