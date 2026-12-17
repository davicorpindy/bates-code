import type { BatesCategorySlug } from "@t3tools/contracts/bates";
import { useGT } from "gt-react";
import {
  BotIcon,
  CheckCircle2Icon,
  GitBranchIcon,
  LayersIcon,
  PlayIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import {
  buildApprovedDraftPayload,
  type WorkspacePlanDraftPreview,
  type WorkspacePlannerAction,
  type WorkspacePlannerState,
} from "./batesWorkspaceState";

export interface WorkspacePlannerPanelProps {
  readonly state: WorkspacePlannerState;
  readonly dispatch: (action: WorkspacePlannerAction) => void;
  readonly onDraftPlan: (input: {
    readonly goal: string;
    readonly forceMultiStep: boolean;
  }) => Promise<void> | void;
  readonly onCommitPlan: (
    draft: WorkspacePlanDraftPreview,
    startImmediately: boolean,
  ) => Promise<void> | void;
  readonly className?: string | undefined;
}

function categoryBadgeVariant(
  slug: BatesCategorySlug,
): "default" | "secondary" | "info" | "warning" | "success" {
  switch (slug) {
    case "researcher":
    case "architect":
      return "info";
    case "coder":
    case "ui-designer":
      return "default";
    case "qa-verifier":
      return "success";
    case "unslop-reviewer":
      return "warning";
    case "docs-release":
      return "secondary";
  }
}

export function WorkspacePlannerPanel({
  state,
  dispatch,
  onDraftPlan,
  onCommitPlan,
  className,
}: WorkspacePlannerPanelProps) {
  const gt = useGT();
  if (!state.open) return null;

  const isBusy = state.status === "drafting" || state.status === "committing";
  const approvedDraft = state.draft
    ? buildApprovedDraftPayload(state.draft, state.excludedTempIds)
    : null;
  const selectedCardCount = approvedDraft?.cards.length ?? 0;

  return (
    <section
      aria-label={gt`Bates conversational planner`}
      data-bates-planner-panel=""
      className={cn(
        "shrink-0 border-b border-border/75 bg-card/95 px-3 py-2.5 text-foreground shadow-xs",
        className,
      )}
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <BotIcon className="size-3.5 shrink-0 text-primary" />
            <span className="truncate text-xs font-semibold">{gt`Bates DAG Planner`}</span>
            {state.draft ? (
              <Badge
                size="sm"
                variant={state.draft.intent.mode === "multi_step" ? "info" : "secondary"}
              >
                {state.draft.intent.mode === "multi_step" ? gt`Multi-step DAG` : gt`Quick chat`}
              </Badge>
            ) : null}
            {state.lastCommittedRunId ? (
              <Badge size="sm" variant="success">
                {gt`Run ${state.lastCommittedRunId.slice(-6)}`}
              </Badge>
            ) : null}
          </div>

          <button
            type="button"
            aria-label={gt`Close planner`}
            onClick={() => dispatch({ type: "close" })}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <Textarea
            value={state.goal}
            onChange={(event) => dispatch({ type: "set_goal", goal: event.target.value })}
            placeholder={gt`Describe a multi-step goal (e.g. "1. Build server routes 2. Wire web views")`}
            rows={2}
            disabled={isBusy}
            className="min-h-14 flex-1 resize-none"
          />
          <div className="flex shrink-0 flex-col gap-1.5 sm:items-end">
            <label className="flex cursor-pointer items-center gap-1.5 text-2xs text-muted-foreground select-none">
              <Checkbox
                checked={state.forceMultiStep}
                onCheckedChange={(checked) =>
                  dispatch({
                    type: "set_force_multi_step",
                    forceMultiStep: checked === true,
                  })
                }
              />
              <span>{gt`Force multi-step DAG`}</span>
            </label>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isBusy || state.goal.trim().length === 0}
                onClick={() =>
                  void onDraftPlan({
                    goal: state.goal,
                    forceMultiStep: state.forceMultiStep,
                  })
                }
              >
                {state.status === "drafting" ? gt`Drafting…` : gt`Draft DAG`}
              </Button>
              {approvedDraft && selectedCardCount > 0 ? (
                <>
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => void onCommitPlan(approvedDraft, false)}
                  >
                    <CheckCircle2Icon className="size-3" />
                    <span>{gt`Approve (${selectedCardCount})`}</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={isBusy}
                    onClick={() => void onCommitPlan(approvedDraft, true)}
                  >
                    <PlayIcon className="size-3" />
                    <span>{gt`Approve & Run`}</span>
                  </Button>
                </>
              ) : null}
            </div>
          </div>
        </div>

        {state.errorMessage ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive-foreground">
            {state.errorMessage}
          </p>
        ) : null}

        {state.draft ? (
          <div className="flex flex-col gap-1.5 rounded-lg border border-border/75 bg-background/70 p-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
              <span>{state.draft.intent.reason}</span>
              <span className="inline-flex items-center gap-1 tabular-nums">
                <LayersIcon className="size-3" />
                {gt`${state.draft.waves.length} waves · ${selectedCardCount}/${state.draft.cards.length} cards`}
              </span>
            </div>

            <div className="grid max-h-48 grid-cols-1 gap-1.5 overflow-y-auto md:grid-cols-2">
              {state.draft.cards.map((card) => {
                const included = !state.excludedTempIds.includes(card.tempId);
                return (
                  <div
                    key={card.tempId}
                    data-bates-draft-card={card.tempId}
                    className={cn(
                      "flex items-start justify-between gap-2 rounded-md border px-2 py-1.5 text-xs transition-colors",
                      included
                        ? "border-border/80 bg-card/85"
                        : "border-border/40 bg-muted/25 opacity-60",
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <Checkbox
                        checked={included}
                        onCheckedChange={() =>
                          dispatch({ type: "toggle_card", tempId: card.tempId })
                        }
                        className="mt-0.5"
                      />
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge size="sm" variant={categoryBadgeVariant(card.categorySlug)}>
                            {card.categorySlug}
                          </Badge>
                          <Badge size="sm" variant="outline">
                            {card.priority}
                          </Badge>
                          <span className="truncate font-medium text-foreground">{card.title}</span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
                          {card.writeScope.length > 0 ? (
                            card.writeScope.map((glob) => (
                              <code
                                key={glob}
                                className="rounded bg-muted/70 px-1 py-0.5 font-mono text-3xs"
                              >
                                {glob}
                              </code>
                            ))
                          ) : (
                            <span className="italic">{gt`read-only scope`}</span>
                          )}
                          {card.dependsOn.length > 0 ? (
                            <span className="inline-flex items-center gap-0.5">
                              <GitBranchIcon className="size-2.5" />
                              {card.dependsOn.join(", ")}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      aria-label={gt`Remove drafted card`}
                      onClick={() => dispatch({ type: "remove_card", tempId: card.tempId })}
                      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-destructive/15 hover:text-destructive-foreground"
                    >
                      <Trash2Icon className="size-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
