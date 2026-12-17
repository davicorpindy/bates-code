import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useReducer, useState } from "react";

import { BatesShellBar } from "../bates/BatesShellBar";
import { BatesViewHost } from "../bates/BatesViewHost";
import { batesAppBoardStore, useBatesBoardState } from "../bates/batesShellLogic";
import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { OpsBoard } from "../views/board";
import { DecisionsBoard } from "../views/decisions";
import { GraphView } from "../views/graph";
import { ReleaseTrain } from "../views/releases";
import { PixelStudio } from "../views/studio";
import {
  LiveWorkerDrawer,
  WorkspacePlannerPanel,
  abortBatesCardRequest,
  buildDecisionsBoardPropsFromSnapshot,
  buildReleaseTrainPropsFromSnapshot,
  commitBatesPlanRequest,
  connectBatesWorkspaceSync,
  createInitialWorkspacePlannerState,
  decideBatesPolicyRequest,
  decideBatesReviewRequest,
  deriveLiveWorkerSummary,
  draftBatesPlanRequest,
  fetchBatesSnapshot,
  pauseBatesRunRequest,
  reduceWorkspacePlannerState,
  startBatesRunRequest,
  type WorkspacePlanDraftPreview,
} from "../views/workspace";

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const boardState = useBatesBoardState();
  const { activeView, snapshot, selectedCardId, workerOutputByAttemptId } = boardState;

  const [plannerState, dispatchPlanner] = useReducer(reduceWorkspacePlannerState, undefined, () =>
    createInitialWorkspacePlannerState(),
  );
  const [workerDrawerOpen, setWorkerDrawerOpen] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes batesAppBoardStore to server snapshot and SSE event stream while mounted
  useEffect(() => {
    return connectBatesWorkspaceSync(batesAppBoardStore);
  }, []);

  const threadId = shownTarget?.kind === "server" ? shownTarget.threadRef.threadId : null;
  const projectRoot = snapshot?.project_path;

  const refreshSnapshot = async () => {
    try {
      const latest = await fetchBatesSnapshot(projectRoot);
      batesAppBoardStore.setSnapshot(latest);
    } catch {
      // Event stream or offline fallback will reconcile when connected.
    }
  };

  const handleDraftPlan = async (input: {
    readonly goal: string;
    readonly forceMultiStep: boolean;
  }) => {
    dispatchPlanner({ type: "draft_started" });
    try {
      const draft = await draftBatesPlanRequest({
        projectRoot,
        goal: input.goal,
        threadId,
        forceMultiStep: input.forceMultiStep,
      });
      dispatchPlanner({ type: "draft_succeeded", draft });
    } catch (error) {
      dispatchPlanner({
        type: "draft_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleCommitPlan = async (draft: WorkspacePlanDraftPreview, startImmediately: boolean) => {
    dispatchPlanner({ type: "commit_started" });
    try {
      const committed = await commitBatesPlanRequest({ projectRoot, draft });
      dispatchPlanner({ type: "commit_succeeded", runId: committed.run.id });
      if (startImmediately) {
        await startBatesRunRequest({
          projectRoot,
          runId: committed.run.id,
          runnerKind: "cli_acp",
        });
        setWorkerDrawerOpen(true);
      }
      await refreshSnapshot();
    } catch (error) {
      dispatchPlanner({
        type: "commit_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const workerSummary = deriveLiveWorkerSummary(snapshot, workerOutputByAttemptId);
  const decisionsProps = buildDecisionsBoardPropsFromSnapshot(snapshot);
  const releaseTrainProps = buildReleaseTrainPropsFromSnapshot(snapshot);

  const slots = {
    graph: (
      <GraphView
        store={batesAppBoardStore}
        selectedCardId={selectedCardId}
        onSelectCard={(card) => batesAppBoardStore.selectCard(card.id)}
      />
    ),
    board: (
      <OpsBoard
        store={batesAppBoardStore}
        receiptsByCardId={Object.fromEntries(releaseTrainProps.receiptsByCardId)}
        onSelectCard={(card) => batesAppBoardStore.selectCard(card.id)}
        onReviewCard={async (card, decision, note) => {
          await decideBatesReviewRequest({
            projectRoot,
            cardId: card.id,
            decision,
            note,
          });
          await refreshSnapshot();
        }}
      />
    ),
    decisions: (
      <DecisionsBoard
        decisions={decisionsProps.decisions}
        onApproveDecision={async (decision) => {
          await decideBatesPolicyRequest({
            projectRoot,
            decisionId: decision.id,
            action: "approve",
          });
          await refreshSnapshot();
        }}
        onRetireDecision={async (decision) => {
          await decideBatesPolicyRequest({
            projectRoot,
            decisionId: decision.id,
            action: "retire",
          });
          await refreshSnapshot();
        }}
      />
    ),
    releases: (
      <ReleaseTrain
        releases={releaseTrainProps.releases}
        cards={releaseTrainProps.cards}
        receiptsByCardId={releaseTrainProps.receiptsByCardId}
      />
    ),
    studio: (
      <PixelStudio
        store={batesAppBoardStore}
        onSelectCard={(cardId) => batesAppBoardStore.selectCard(cardId)}
      />
    ),
  };

  return (
    <div className="flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <BatesShellBar
        plannerOpen={plannerState.open}
        onTogglePlanner={() => {
          if (activeView !== "workspace") {
            batesAppBoardStore.setActiveView("workspace");
          }
          dispatchPlanner({ type: plannerState.open ? "close" : "open" });
        }}
      />
      <BatesViewHost activeView={activeView} slots={slots}>
        <WorkspacePlannerPanel
          state={plannerState}
          dispatch={dispatchPlanner}
          onDraftPlan={handleDraftPlan}
          onCommitPlan={handleCommitPlan}
        />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden [&>[data-slot=sidebar-inset]]:h-full [&>[data-slot=sidebar-inset]]:min-h-0">
          {shownTarget?.kind === "server" && !modalOpen ? (
            <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
          ) : null}
          {shownTarget ? (
            <ThreadRouteView target={shownTarget} background={modalOpen} />
          ) : modalOpen ? (
            <SidebarInset className="h-dvh" />
          ) : (
            <Outlet />
          )}
        </div>
        <LiveWorkerDrawer
          summary={workerSummary}
          open={workerDrawerOpen}
          onToggleOpen={() => setWorkerDrawerOpen((prev) => !prev)}
          onPauseRun={async (runId) => {
            await pauseBatesRunRequest({ projectRoot, runId, cancelActiveWorkers: true });
            await refreshSnapshot();
          }}
          onAbortCard={async (cardId) => {
            await abortBatesCardRequest({ projectRoot, cardId });
            await refreshSnapshot();
          }}
        />
      </BatesViewHost>
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </div>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
