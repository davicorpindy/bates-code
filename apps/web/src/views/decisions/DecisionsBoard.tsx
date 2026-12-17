import type { BatesDecision, BatesDecisionScope } from "@t3tools/contracts/bates";
import { useGT } from "gt-react";
import {
  AlertOctagonIcon,
  AlertTriangleIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  FileCode2Icon,
  FileWarningIcon,
  LockIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import {
  canApproveDecision,
  compileAgentsMarkdownPreview,
  computeCodexBudgetMetrics,
  countPendingDecisions,
  countRetiredDecisions,
  DECISION_COLUMNS,
  formatByteCount,
  formatRuleStatement,
  formatTokenCount,
  INSTRUCTION_COMPRESSION_STYLES,
  isDecisionStale,
  partitionDecisionColumns,
  truncateDigest,
  type BudgetSeverity,
  type DecisionColumn,
  type InstructionCompressionStyle,
  type PolicyCompressionTelemetry,
} from "./decisionsLogic";

export interface DecisionsBoardProps {
  readonly decisions: ReadonlyArray<BatesDecision>;
  readonly budgetBytes?: number | undefined;
  readonly bytesUsed?: number | undefined;
  readonly compressionTelemetry?: PolicyCompressionTelemetry | undefined;
  readonly initialPreviewOpen?: boolean | undefined;
  readonly initialPreviewStyle?: InstructionCompressionStyle | undefined;
  readonly nowMs?: number | undefined;
  readonly pendingDecisionId?: string | null | undefined;
  readonly onApproveDecision?: ((decision: BatesDecision) => void | Promise<void>) | undefined;
  readonly onRetireDecision?: ((decision: BatesDecision) => void | Promise<void>) | undefined;
  readonly className?: string | undefined;
}

const STYLE_LABELS: Readonly<Record<InstructionCompressionStyle, string>> = {
  off: "Off",
  caveman: "Caveman",
  ponytail: "Ponytail",
  both: "Both",
};

const SCOPE_FILTERS: ReadonlyArray<BatesDecisionScope | "all"> = [
  "all",
  "global",
  "repo",
  "department",
  "model",
];

function columnMeta(
  col: DecisionColumn,
  gt: ReturnType<typeof useGT>,
): {
  readonly title: string;
  readonly subtitle: string;
  readonly dotClass: string;
} {
  switch (col) {
    case "proposed":
      return {
        title: gt`Proposed`,
        subtitle: gt`Awaiting manual approval`,
        dotClass: "bg-warning",
      };
    case "conflict":
      return {
        title: gt`Conflict`,
        subtitle: gt`Blocked by active contradiction`,
        dotClass: "bg-destructive",
      };
    case "active":
      return {
        title: gt`Active`,
        subtitle: gt`Compiled into AGENTS.md`,
        dotClass: "bg-success",
      };
    case "drift":
      return {
        title: gt`Drift`,
        subtitle: gt`On-disk hash mismatch`,
        dotClass: "bg-info",
      };
  }
}

function severityClasses(severity: BudgetSeverity): {
  readonly border: string;
  readonly text: string;
  readonly bar: string;
} {
  switch (severity) {
    case "exceeded":
      return {
        border: "border-destructive/50",
        text: "text-destructive-foreground",
        bar: "bg-destructive",
      };
    case "warning":
      return {
        border: "border-warning/50",
        text: "text-warning-foreground",
        bar: "bg-warning",
      };
    case "nominal":
      return {
        border: "border-border/80",
        text: "text-success-foreground",
        bar: "bg-success",
      };
  }
}

function formatShortDate(iso: string | null): string {
  if (!iso) return "none";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toISOString().slice(0, 10);
}

export function DecisionsBoard({
  decisions,
  budgetBytes,
  bytesUsed,
  compressionTelemetry,
  initialPreviewOpen = false,
  initialPreviewStyle,
  nowMs,
  pendingDecisionId,
  onApproveDecision,
  onRetireDecision,
  className,
}: DecisionsBoardProps) {
  const gt = useGT();
  const [scopeFilter, setScopeFilter] = useState<BatesDecisionScope | "all">("all");
  const [drawerOpen, setDrawerOpen] = useState<boolean>(initialPreviewOpen);
  const [localPendingId, setLocalPendingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [referenceNowMs] = useState<number>(() => nowMs ?? Date.now());

  const effectiveBudgetBytes = budgetBytes ?? 32 * 1024;
  const effectiveNowMs = nowMs ?? referenceNowMs;

  const preview = compileAgentsMarkdownPreview(decisions, effectiveBudgetBytes);

  const activeCompression = compressionTelemetry ?? preview.telemetry;
  const [selectedStyle, setSelectedStyle] = useState<InstructionCompressionStyle | null>(
    initialPreviewStyle ?? null,
  );
  const previewStyle = selectedStyle ?? activeCompression.style;

  const comparisons =
    activeCompression.comparisons.length > 0
      ? activeCompression.comparisons
      : preview.telemetry.comparisons;
  const selectedComparison =
    comparisons.find((entry) => entry.style === previewStyle) ?? comparisons[0]!;
  const previewMarkdown = preview.markdownByStyle[previewStyle];

  const activeBytesUsed =
    bytesUsed ??
    activeCompression.comparisons.find((entry) => entry.style === activeCompression.style)
      ?.bytesUsed ??
    activeCompression.compressedBytes;

  const budgetMetrics = computeCodexBudgetMetrics(activeBytesUsed, effectiveBudgetBytes);

  const visibleDecisions =
    scopeFilter === "all"
      ? decisions
      : decisions.filter((decision) => decision.scope === scopeFilter);

  const columns = partitionDecisionColumns(visibleDecisions);
  const decisionById = new Map<string, BatesDecision>(
    decisions.map((decision) => [decision.id, decision]),
  );

  const retiredCount = countRetiredDecisions(decisions);
  const pendingCounts = countPendingDecisions(decisions);

  const activeBusyId = pendingDecisionId ?? localPendingId;
  const severity = severityClasses(budgetMetrics.severity);

  const runDecisionAction = async (
    decision: BatesDecision,
    action: "approve" | "retire",
  ): Promise<void> => {
    if (action === "approve") {
      const check = canApproveDecision(decision);
      if (!check.allowed) {
        setActionError(check.reason);
        return;
      }
    }

    const handler = action === "approve" ? onApproveDecision : onRetireDecision;
    if (!handler) {
      return;
    }

    setActionError(null);
    setLocalPendingId(decision.id);
    try {
      await handler(decision);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : gt`Failed to ${action} decision ${decision.id}.`,
      );
    } finally {
      setLocalPendingId((current) => (current === decision.id ? null : current));
    }
  };

  return (
    <div
      data-bates-decisions-board=""
      className={cn("flex h-full min-h-0 flex-1 flex-col bg-background text-foreground", className)}
    >
      <header className="shrink-0 border-b border-border/75 bg-card/60 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-sm font-semibold tracking-wide text-foreground uppercase">
                {gt`Decisions Governance`}
              </h1>
              <Badge size="sm" variant="secondary">
                <span className="font-mono tabular-nums">{gt`${decisions.length} total`}</span>
              </Badge>
              {retiredCount > 0 ? (
                <Badge size="sm" variant="outline">
                  <span className="font-mono tabular-nums">{gt`${retiredCount} retired`}</span>
                </Badge>
              ) : null}
            </div>
            <p className="mt-0.5 font-mono text-2xs text-muted-foreground">
              {gt`Manual policy approval · conflict trapping · 32 KiB Codex budget`}
            </p>
          </div>

          <Button
            size="compact"
            variant="outline"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen((prev) => !prev)}
          >
            <FileCode2Icon className="size-3.5 text-info" />
            <span>{gt`AGENTS.md Preview`}</span>
            {drawerOpen ? (
              <ChevronDownIcon className="size-3.5 text-muted-foreground" />
            ) : (
              <ChevronRightIcon className="size-3.5 text-muted-foreground" />
            )}
          </Button>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-2.5">
          <ToggleGroup
            aria-label={gt`Filter decisions by scope`}
            value={[scopeFilter]}
            onValueChange={(nextValues) => {
              const next = nextValues[nextValues.length - 1];
              if (next && SCOPE_FILTERS.includes(next as BatesDecisionScope | "all")) {
                setScopeFilter(next as BatesDecisionScope | "all");
              }
            }}
          >
            {SCOPE_FILTERS.map((scope) => (
              <ToggleGroupItem key={scope} value={scope}>
                <span className="font-mono uppercase">{scope}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>

          <div
            data-budget-severity={budgetMetrics.severity}
            className={cn(
              "min-w-[280px] flex-1 rounded-lg border bg-background/80 px-3 py-2 sm:max-w-xl",
              severity.border,
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-2xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium tracking-wider text-muted-foreground uppercase">
                  {gt`Codex Budget`}
                </span>
                <Badge size="sm" variant="info" data-compression-style={activeCompression.style}>
                  {gt`Style: ${STYLE_LABELS[activeCompression.style]}`}
                </Badge>
                <Badge size="sm" variant="secondary" data-compression-savings="true">
                  <span className="tabular-nums">
                    {activeCompression.savedTokens >= 0
                      ? gt`${formatTokenCount(activeCompression.savedTokens)} tok saved (${activeCompression.savingsPercent.toFixed(1)}%)`
                      : gt`+${formatTokenCount(Math.abs(activeCompression.savedTokens))} tok (${activeCompression.savingsPercent.toFixed(1)}%)`}
                  </span>
                </Badge>
              </div>
              <span className={cn("font-medium tabular-nums", severity.text)}>
                {budgetMetrics.formattedUsed} / {budgetMetrics.formattedBudget} (
                {budgetMetrics.percentUsed.toFixed(1)}%)
              </span>
            </div>

            <div
              role="progressbar"
              aria-label={gt`Codex AGENTS.md byte budget`}
              aria-valuemin={0}
              aria-valuemax={budgetMetrics.budgetBytes}
              aria-valuenow={budgetMetrics.bytesUsed}
              className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-secondary"
            >
              <div
                className={cn(
                  "h-full motion-safe:transition-all motion-safe:duration-300",
                  severity.bar,
                )}
                style={{ width: `${String(budgetMetrics.barPercent)}%` }}
              />
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-2xs">
              <span className="tracking-wider text-muted-foreground uppercase">
                {gt`Preview Style`}
              </span>
              <ToggleGroup
                aria-label={gt`Preview compression style`}
                value={[previewStyle]}
                onValueChange={(nextValues) => {
                  const next = nextValues[nextValues.length - 1];
                  if (
                    next &&
                    (INSTRUCTION_COMPRESSION_STYLES as readonly string[]).includes(next)
                  ) {
                    setSelectedStyle(next as InstructionCompressionStyle);
                    setDrawerOpen(true);
                  }
                }}
              >
                {INSTRUCTION_COMPRESSION_STYLES.map((styleOption) => (
                  <ToggleGroupItem key={styleOption} value={styleOption}>
                    <span className="font-mono">{STYLE_LABELS[styleOption]}</span>
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>

            {budgetMetrics.severity !== "nominal" ? (
              <div
                className={cn("mt-1.5 flex items-center gap-1.5 font-mono text-2xs", severity.text)}
              >
                <AlertTriangleIcon className="size-3 shrink-0" />
                <span>
                  {budgetMetrics.severity === "exceeded"
                    ? gt`Budget exceeded (>100%): AGENTS.md compile blocked`
                    : gt`Approaching 32 KiB cap (>85%): retire stale rules`}
                </span>
              </div>
            ) : null}
          </div>
        </div>

        {pendingCounts.total > 0 ? (
          <Alert
            size="compact"
            variant={pendingCounts.conflict > 0 ? "error" : "warning"}
            data-governance-gate="blocked"
            data-gate-severity={pendingCounts.conflict > 0 ? "conflict" : "proposed"}
            className="mt-3"
          >
            {pendingCounts.conflict > 0 ? (
              <ShieldAlertIcon className="size-4" />
            ) : (
              <AlertTriangleIcon className="size-4" />
            )}
            <AlertTitle>
              <span className="flex flex-wrap items-center gap-2 text-xs font-semibold tracking-wide uppercase">
                <span>{gt`Pre-Work Governance Gate`}</span>
                <Badge size="sm" variant={pendingCounts.conflict > 0 ? "error" : "warning"}>
                  {gt`${pendingCounts.total} awaiting resolution`}
                </Badge>
                {pendingCounts.globalOrRepoBlockers > 0 ? (
                  <Badge size="sm" variant="outline">
                    <span className="font-mono">
                      {gt`${pendingCounts.globalOrRepoBlockers} global/repo blocker`}
                    </span>
                  </Badge>
                ) : null}
              </span>
            </AlertTitle>
            <AlertDescription>
              <span className="font-mono text-2xs">
                {gt`Unresolved global or matching-repo decisions block claim_task until approved or retired.`}
              </span>
            </AlertDescription>
          </Alert>
        ) : null}

        {actionError ? (
          <Alert size="compact" variant="error" className="mt-3">
            <AlertOctagonIcon className="size-4" />
            <AlertTitle>
              <span className="text-xs font-medium">{actionError}</span>
            </AlertTitle>
            <Button
              size="micro"
              variant="ghost"
              className="ml-auto"
              onClick={() => setActionError(null)}
            >
              {gt`Dismiss`}
            </Button>
          </Alert>
        ) : null}

        {drawerOpen ? (
          <section
            aria-label={gt`Compiled AGENTS.md rule preview`}
            className="mt-3 rounded-lg border border-border/75 bg-background/90 p-3"
          >
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono text-2xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                <span className="tracking-wider text-foreground uppercase">
                  {gt`Compiled AGENTS.md Preview (${columns.active.length} active rules)`}
                </span>
                <Badge size="sm" variant="info">
                  {STYLE_LABELS[previewStyle]}
                </Badge>
              </div>
              <span className="tabular-nums">
                {gt`${formatByteCount(selectedComparison.bytesUsed)} UTF-8 · ${formatTokenCount(selectedComparison.estimatedCompressedTokens)} tok`}
              </span>
            </div>

            <div
              data-compression-comparisons="true"
              className="mb-2.5 grid grid-cols-2 gap-2 font-mono text-2xs sm:grid-cols-4"
            >
              {comparisons.map((entry) => {
                const isSelected = entry.style === previewStyle;
                const isActive = entry.style === activeCompression.style;
                return (
                  <button
                    key={entry.style}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => setSelectedStyle(entry.style)}
                    className={cn(
                      "flex cursor-pointer flex-col items-start rounded-md border px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-safe:transition-colors",
                      isSelected
                        ? "border-info/60 bg-card text-foreground shadow-xs"
                        : "border-border/70 bg-card/40 text-muted-foreground hover:border-border hover:bg-card/70 hover:text-foreground",
                    )}
                  >
                    <div className="flex w-full items-center justify-between gap-1">
                      <span className="font-semibold text-foreground uppercase">
                        {STYLE_LABELS[entry.style]}
                      </span>
                      {isActive ? (
                        <Badge size="sm" variant="success">
                          {gt`Active`}
                        </Badge>
                      ) : null}
                    </div>
                    <span className="mt-1 tabular-nums">
                      {gt`${formatByteCount(entry.compressedBytes)} · ${formatTokenCount(entry.estimatedCompressedTokens)} tok`}
                    </span>
                    <span className="text-muted-foreground tabular-nums">
                      {gt`saved ${formatByteCount(entry.savedBytes)} / ${formatTokenCount(entry.savedTokens)} tok (${entry.savingsPercent.toFixed(1)}%)`}
                    </span>
                  </button>
                );
              })}
            </div>

            <pre className="max-h-56 overflow-auto rounded-md border border-border/70 bg-card/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere]">
              {previewMarkdown}
            </pre>
          </section>
        ) : null}
      </header>

      <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden p-4">
        <div className="grid h-full min-w-[960px] grid-cols-4 gap-3">
          {DECISION_COLUMNS.map((col) => {
            const meta = columnMeta(col, gt);
            const items = columns[col];

            return (
              <section
                key={col}
                aria-label={gt`${meta.title} lane`}
                data-decision-lane={col}
                className="flex h-full min-h-0 flex-col rounded-xl border border-border/75 bg-card/60"
              >
                <header className="flex shrink-0 items-center justify-between border-b border-border/60 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={cn("size-2 shrink-0 rounded-full", meta.dotClass)} />
                      <h2 className="text-xs font-semibold tracking-wider text-foreground uppercase">
                        {meta.title}
                      </h2>
                    </div>
                    <p className="mt-0.5 font-mono text-2xs text-muted-foreground">
                      {meta.subtitle}
                    </p>
                  </div>
                  <Badge size="sm" variant="secondary">
                    <span className="font-mono tabular-nums">{items.length}</span>
                  </Badge>
                </header>

                <ScrollArea className="min-h-0 flex-1">
                  <div className="p-2.5">
                    {items.length === 0 ? (
                      <div className="flex min-h-28 items-center justify-center rounded-lg border border-dashed border-border/70 p-4 text-center font-mono text-2xs text-muted-foreground">
                        {gt`No ${meta.title.toLowerCase()} decisions`}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-2.5">
                        {items.map((decision) => {
                          const isStale = isDecisionStale(decision, effectiveNowMs);
                          const isBusy = activeBusyId === decision.id;
                          const isConflict = decision.status === "conflict";
                          const isDrift = decision.rule_kind === "policy_drift";
                          const conflictTarget = decision.conflicts_with_id
                            ? decisionById.get(decision.conflicts_with_id)
                            : undefined;
                          const approveCheck = canApproveDecision(decision);
                          const showApprove =
                            col === "proposed" || col === "drift" || col === "conflict";

                          return (
                            <article
                              key={decision.id}
                              data-decision-id={decision.id}
                              className={cn(
                                "flex flex-col gap-2 rounded-lg border bg-background/85 p-3 shadow-xs",
                                isConflict
                                  ? "border-destructive/45"
                                  : isDrift
                                    ? "border-info/45"
                                    : isStale
                                      ? "border-warning/50"
                                      : "border-border/75",
                              )}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5 font-mono text-2xs">
                                <div className="flex flex-wrap items-center gap-1">
                                  <Badge size="sm" variant="outline">
                                    <span className="uppercase">
                                      {decision.scope}
                                      {decision.scope_target ? `:${decision.scope_target}` : ""}
                                    </span>
                                  </Badge>
                                  <Badge size="sm" variant="secondary">
                                    {decision.rule_kind}
                                  </Badge>
                                </div>
                                <span className="text-muted-foreground tabular-nums">
                                  v{decision.version}
                                </span>
                              </div>

                              <h3 className="text-xs leading-snug font-semibold text-foreground">
                                {decision.title}
                              </h3>

                              <code className="rounded border border-border/60 bg-card/70 px-2 py-1 font-mono text-2xs break-all text-foreground/90">
                                {formatRuleStatement(decision)}
                              </code>

                              {decision.rationale.trim().length > 0 ? (
                                <p className="text-xs leading-relaxed text-muted-foreground">
                                  {decision.rationale}
                                </p>
                              ) : null}

                              {isConflict ? (
                                <div className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 font-mono text-2xs text-destructive-foreground">
                                  <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                                  <span className="min-w-0 break-words">
                                    {gt`Conflicts with `}
                                    <strong>{decision.conflicts_with_id ?? gt`active rule`}</strong>
                                    {conflictTarget ? ` (${conflictTarget.title})` : ""}
                                  </span>
                                </div>
                              ) : null}

                              {isDrift ? (
                                <div className="flex items-start gap-1.5 rounded-md border border-info/40 bg-info/10 px-2 py-1.5 font-mono text-2xs text-info-foreground">
                                  <FileWarningIcon className="mt-0.5 size-3.5 shrink-0" />
                                  <span className="min-w-0">
                                    {gt`Disk SHA-256: `}
                                    {truncateDigest(decision.source_hash ?? decision.rule_value)}
                                  </span>
                                </div>
                              ) : null}

                              {isStale ? (
                                <div className="flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 font-mono text-2xs text-warning-foreground">
                                  <ClockIcon className="size-3 shrink-0" />
                                  <span>
                                    {gt`Review overdue (${formatShortDate(decision.review_after)})`}
                                  </span>
                                </div>
                              ) : null}

                              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 font-mono text-2xs text-muted-foreground">
                                <span className="inline-flex items-center gap-1">
                                  {decision.proposed_by_actor_type === "agent" ? (
                                    <BotIcon className="size-3 shrink-0" />
                                  ) : (
                                    <UserIcon className="size-3 shrink-0" />
                                  )}
                                  <span>{decision.proposed_by_actor_id}</span>
                                </span>
                                {decision.approved_by ? (
                                  <span className="inline-flex items-center gap-1 text-success-foreground">
                                    <ShieldCheckIcon className="size-3 shrink-0" />
                                    <span>{decision.approved_by}</span>
                                  </span>
                                ) : null}
                              </div>

                              {onApproveDecision || onRetireDecision ? (
                                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                  {showApprove && onApproveDecision ? (
                                    <Button
                                      size="micro"
                                      variant={approveCheck.allowed ? "default" : "outline"}
                                      disabled={isBusy || !approveCheck.allowed}
                                      title={approveCheck.allowed ? undefined : approveCheck.reason}
                                      onClick={() => void runDecisionAction(decision, "approve")}
                                    >
                                      {approveCheck.allowed ? (
                                        <CheckIcon className="size-3" />
                                      ) : (
                                        <LockIcon className="size-3" />
                                      )}
                                      <span>{gt`Approve`}</span>
                                    </Button>
                                  ) : null}
                                  {onRetireDecision ? (
                                    <Button
                                      size="micro"
                                      variant="destructive-outline"
                                      disabled={isBusy}
                                      onClick={() => void runDecisionAction(decision, "retire")}
                                    >
                                      <Trash2Icon className="size-3" />
                                      <span>{gt`Retire`}</span>
                                    </Button>
                                  ) : null}
                                </div>
                              ) : null}
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </ScrollArea>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
