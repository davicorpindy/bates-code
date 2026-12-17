import type { BatesRunAttemptStatus } from "@t3tools/contracts/bates";
import { T, Var, useGT } from "gt-react";
import {
  AlertOctagonIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CpuIcon,
  PauseIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import {
  formatCompactTokenCount,
  formatCostUsd,
  type LiveWorkerSummary,
} from "./batesWorkspaceState";

export interface LiveWorkerDrawerProps {
  readonly summary: LiveWorkerSummary;
  readonly open: boolean;
  readonly onToggleOpen: () => void;
  readonly onPauseRun?: ((runId: string) => Promise<void> | void) | undefined;
  readonly onAbortCard?: ((cardId: string) => Promise<void> | void) | undefined;
  readonly className?: string | undefined;
}

function statusVariant(
  status: BatesRunAttemptStatus,
): "default" | "secondary" | "info" | "warning" | "success" | "error" {
  switch (status) {
    case "running":
      return "info";
    case "verifying":
      return "warning";
    case "succeeded":
      return "success";
    case "failed":
    case "escalated":
      return "error";
    case "queued":
    case "cancelled":
      return "secondary";
  }
}

export function LiveWorkerDrawer({
  summary,
  open,
  onToggleOpen,
  onPauseRun,
  onAbortCard,
  className,
}: LiveWorkerDrawerProps) {
  const gt = useGT();
  const [expandedAttemptId, setExpandedAttemptId] = useState<string | null>(null);

  if (!summary.activeRun && summary.rows.length === 0) {
    return null;
  }

  return (
    <aside
      aria-label={gt`Live orchestrator workers`}
      data-bates-worker-drawer=""
      className={cn(
        "shrink-0 border-t border-border/75 bg-card/95 px-3 py-1.5 text-foreground",
        className,
      )}
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={onToggleOpen}
            className="flex min-w-0 cursor-pointer items-center gap-2 text-left text-xs font-medium text-foreground hover:text-primary"
          >
            <BotIcon className="size-3.5 shrink-0 text-primary" />
            <span className="truncate">
              {summary.activeRun ? summary.activeRun.plan_title : gt`Ephemeral Workers`}
            </span>
            {summary.activeRun ? (
              <Badge
                size="sm"
                variant={
                  summary.activeRun.status === "running"
                    ? "info"
                    : summary.activeRun.status === "completed"
                      ? "success"
                      : summary.activeRun.status === "failed"
                        ? "error"
                        : "secondary"
                }
              >
                {summary.activeRun.status}
              </Badge>
            ) : null}
            <Badge size="sm" variant="secondary">
              {gt`${summary.activeCount} active · ${summary.rows.length} attempts`}
            </Badge>
            {summary.failedCount > 0 ? (
              <Badge size="sm" variant="error">
                {gt`${summary.failedCount} failed`}
              </Badge>
            ) : null}
            {open ? (
              <ChevronDownIcon className="size-3.5 text-muted-foreground" />
            ) : (
              <ChevronUpIcon className="size-3.5 text-muted-foreground" />
            )}
          </button>

          <div className="flex items-center gap-2 text-2xs text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1">
              <CpuIcon className="size-3" />
              <T>
                <Var>{formatCompactTokenCount(summary.totalInputTokens)}</Var> in /{" "}
                <Var>{formatCompactTokenCount(summary.totalOutputTokens)}</Var> out ·{" "}
                <Var>{formatCostUsd(summary.totalCostUsd)}</Var>
              </T>
            </span>
            {summary.activeRun?.status === "running" && onPauseRun ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void onPauseRun(summary.activeRun!.id)}
              >
                <PauseIcon className="size-3" />
                <span>{gt`Pause`}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {open ? (
          <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto pb-1">
            {summary.rows.map((row) => {
              const isExpanded = expandedAttemptId === row.attemptId;
              const isActive =
                row.status === "running" || row.status === "verifying" || row.status === "queued";
              const hasLogs = row.failureTrace !== null || row.outputChunks.length > 0;

              return (
                <div
                  key={row.attemptId}
                  data-bates-worker-row={row.attemptId}
                  className="flex flex-col gap-1.5 rounded-md border border-border/75 bg-background/80 px-2.5 py-1.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                      <Badge size="sm" variant="info">
                        {row.categorySlug}
                      </Badge>
                      <Badge size="sm" variant={row.modelTier === "pro" ? "warning" : "outline"}>
                        {row.modelTier}
                      </Badge>
                      <Badge size="sm" variant={statusVariant(row.status)}>
                        {row.status}
                      </Badge>
                      <span className="truncate font-medium text-foreground">{row.cardTitle}</span>
                      <span className="truncate font-mono text-3xs text-muted-foreground">
                        {row.agentId}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
                      <span>
                        <T>
                          <Var>{formatCompactTokenCount(row.inputTokens)}</Var>/
                          <Var>{formatCompactTokenCount(row.outputTokens)}</Var> tok ·{" "}
                          <Var>{formatCostUsd(row.costUsd)}</Var>
                        </T>
                      </span>
                      {hasLogs ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => setExpandedAttemptId(isExpanded ? null : row.attemptId)}
                        >
                          <TerminalIcon className="size-3" />
                          <span>{isExpanded ? gt`Hide log` : gt`Logs`}</span>
                        </Button>
                      ) : null}
                      {isActive && onAbortCard ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive"
                          onClick={() => void onAbortCard(row.cardId)}
                        >
                          <SquareIcon className="size-3" />
                          <span>{gt`Abort`}</span>
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {row.errorMessage ? (
                    <div className="flex items-start gap-1.5 text-2xs text-destructive-foreground">
                      <AlertOctagonIcon className="mt-0.5 size-3 shrink-0" />
                      <span className="line-clamp-2">{row.errorMessage}</span>
                    </div>
                  ) : null}

                  {isExpanded && hasLogs ? (
                    <pre
                      data-bates-worker-log={row.attemptId}
                      className="max-h-36 overflow-auto rounded border border-border/60 bg-black/75 p-2 font-mono text-2xs leading-snug whitespace-pre-wrap text-foreground"
                    >
                      {row.failureTrace
                        ? row.failureTrace
                        : row.outputChunks.map((chunk) => chunk.chunk).join("")}
                    </pre>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </aside>
  );
}
