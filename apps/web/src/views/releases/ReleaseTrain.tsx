import type { BatesReceipt, BatesRelease, BatesReleaseStatus } from "@t3tools/contracts/bates";
import { useGT, useMessages } from "gt-react";
import {
  AlertOctagonIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
  CheckIcon,
  ClipboardCopyIcon,
  EyeIcon,
  FileCode2Icon,
  GitCommitIcon,
  LockIcon,
  PackageCheckIcon,
  RocketIcon,
  ShieldCheckIcon,
  TagIcon,
} from "lucide-react";
import { useState } from "react";

import { Alert, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import {
  buildChangesetSnippetPreview,
  buildOfflineDryRunPlan,
  buildReleasePleaseConfigPreview,
  COLUMN_LABELS,
  computeMilestoneProgress,
  DEFAULT_EXECUTION_ACTIONS,
  formatBumpBadge,
  formatReceiptBadge,
  formatShortShas,
  formatShortTimestamp,
  generateReceiptChangelogPreview,
  isArtifactReceipt,
  mergeCardReceipts,
  partitionReleaseCards,
  proposeNextReleaseBump,
  selectAuthoritativeReceipt,
  type ExecutionStepResult,
  type ReleaseCardItem,
  type ReleaseExecutionActions,
  type ReleaseExecutionPlan,
} from "./releasesLogic";

export interface ReleaseTrainProps {
  readonly releases: ReadonlyArray<BatesRelease>;
  readonly cards: ReadonlyArray<ReleaseCardItem>;
  readonly receiptsByCardId?: ReadonlyMap<string, ReadonlyArray<BatesReceipt>> | undefined;
  readonly busyReleaseId?: string | null | undefined;
  readonly executionResultsByReleaseId?:
    | Readonly<Record<string, ReadonlyArray<ExecutionStepResult>>>
    | undefined;
  readonly onProposeBump?: ((release: BatesRelease) => void | Promise<void>) | undefined;
  readonly onRunDryRun?:
    | ((
        release: BatesRelease,
        actions: ReleaseExecutionActions,
        tagName: string,
      ) => ReleaseExecutionPlan | Promise<ReleaseExecutionPlan>)
    | undefined;
  readonly onConfirmShip?:
    | ((input: {
        readonly release: BatesRelease;
        readonly tagName: string;
        readonly actions: ReleaseExecutionActions;
      }) => void | Promise<void>)
    | undefined;
  readonly className?: string | undefined;
}

type SnippetTab = "release-please" | "changeset";

function statusBadgeVariant(status: BatesReleaseStatus): "success" | "warning" | "secondary" {
  switch (status) {
    case "shipped":
      return "success";
    case "proposed":
      return "warning";
    case "planned":
      return "secondary";
  }
}

function receiptTrustVariant(
  mode: BatesReceipt["verification_mode"],
): "success" | "info" | "warning" | "secondary" {
  switch (mode) {
    case "verified":
      return "success";
    case "verified_remote":
      return "info";
    case "client_attested":
      return "warning";
    case "agent_asserted":
      return "secondary";
  }
}

export function ReleaseTrain({
  releases,
  cards,
  receiptsByCardId,
  busyReleaseId,
  executionResultsByReleaseId,
  onProposeBump,
  onRunDryRun,
  onConfirmShip,
  className,
}: ReleaseTrainProps) {
  const gt = useGT();
  const m = useMessages();
  const [localBusyId, setLocalBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingReleaseId, setConfirmingReleaseId] = useState<string | null>(null);
  const [tagDraftByReleaseId, setTagDraftByReleaseId] = useState<Record<string, string>>({});
  const [actionsByReleaseId, setActionsByReleaseId] = useState<
    Record<string, ReleaseExecutionActions>
  >({});
  const [dryRunPlanByReleaseId, setDryRunPlanByReleaseId] = useState<
    Record<string, ReleaseExecutionPlan>
  >({});
  const [dryRunBusyId, setDryRunBusyId] = useState<string | null>(null);
  const [snippetTabByReleaseId, setSnippetTabByReleaseId] = useState<Record<string, SnippetTab>>(
    {},
  );
  const [selectedCardByReleaseId, setSelectedCardByReleaseId] = useState<Record<string, string>>(
    {},
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mergedReceipts = mergeCardReceipts(cards, receiptsByCardId);
  const partition = partitionReleaseCards(releases, cards);

  const shippedCount = releases.filter((release) => release.status === "shipped").length;
  const proposedCount = releases.filter((release) => release.status === "proposed").length;

  const activeBusyId = busyReleaseId ?? localBusyId;

  const updateActionFlag = (
    releaseId: string,
    key: keyof ReleaseExecutionActions,
    checked: boolean,
  ): void => {
    setActionsByReleaseId((prev) => {
      const current = prev[releaseId] ?? DEFAULT_EXECUTION_ACTIONS;
      return {
        ...prev,
        [releaseId]: {
          ...current,
          [key]: checked,
        },
      };
    });
  };

  const handleCopyText = async (key: string, value: string): Promise<void> => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      }
      setCopiedKey(key);
    } catch {
      setActionError(gt`Clipboard copy unavailable in this browser context.`);
    }
  };

  const handlePropose = async (release: BatesRelease): Promise<void> => {
    if (!onProposeBump || release.status === "shipped") return;
    setActionError(null);
    setLocalBusyId(release.id);
    try {
      await onProposeBump(release);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : gt`Failed to propose ${release.version}.`,
      );
    } finally {
      setLocalBusyId((current) => (current === release.id ? null : current));
    }
  };

  const handleDryRun = async (
    release: BatesRelease,
    releaseCards: ReadonlyArray<ReleaseCardItem>,
  ): Promise<void> => {
    setActionError(null);
    const selectedActions = actionsByReleaseId[release.id] ?? DEFAULT_EXECUTION_ACTIONS;
    const defaultTag = release.version.startsWith("v") ? release.version : `v${release.version}`;
    const tagName = tagDraftByReleaseId[release.id]?.trim() || release.tag_name || defaultTag;

    if (!onRunDryRun) {
      const plan = buildOfflineDryRunPlan(
        release,
        releaseCards,
        selectedActions,
        tagName,
        mergedReceipts,
        m,
      );
      setDryRunPlanByReleaseId((prev) => ({ ...prev, [release.id]: plan }));
      return;
    }

    setDryRunBusyId(release.id);
    try {
      const plan = await onRunDryRun(release, selectedActions, tagName);
      setDryRunPlanByReleaseId((prev) => ({ ...prev, [release.id]: plan }));
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : gt`Dry-run failed for ${release.version}.`,
      );
    } finally {
      setDryRunBusyId((current) => (current === release.id ? null : current));
    }
  };

  const handleShip = async (release: BatesRelease): Promise<void> => {
    if (!onConfirmShip || release.status === "shipped") return;
    setActionError(null);
    const selectedActions = actionsByReleaseId[release.id] ?? DEFAULT_EXECUTION_ACTIONS;
    const defaultTag = release.version.startsWith("v") ? release.version : `v${release.version}`;
    const tagName = tagDraftByReleaseId[release.id]?.trim() || release.tag_name || defaultTag;

    setLocalBusyId(release.id);
    try {
      await onConfirmShip({ release, tagName, actions: selectedActions });
      setConfirmingReleaseId(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : gt`Failed to ship ${release.version}.`);
    } finally {
      setLocalBusyId((current) => (current === release.id ? null : current));
    }
  };

  return (
    <div
      data-bates-release-train=""
      className={cn("flex h-full min-h-0 flex-1 flex-col bg-background text-foreground", className)}
    >
      <header className="shrink-0 border-b border-border/75 bg-card/60 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-sm font-semibold tracking-wide text-foreground uppercase">
                {gt`Release Train`}
              </h1>
              <Badge size="sm" variant="secondary">
                <span className="font-mono tabular-nums">
                  {gt`${partition.orderedReleases.length} milestones`}
                </span>
              </Badge>
              {shippedCount > 0 ? (
                <Badge size="sm" variant="success">
                  <span className="font-mono tabular-nums">{gt`${shippedCount} shipped`}</span>
                </Badge>
              ) : null}
              {proposedCount > 0 ? (
                <Badge size="sm" variant="warning">
                  <span className="font-mono tabular-nums">{gt`${proposedCount} proposed`}</span>
                </Badge>
              ) : null}
              {partition.unassigned.length > 0 ? (
                <Badge size="sm" variant="outline">
                  <span className="font-mono tabular-nums">
                    {gt`${partition.unassigned.length} unassigned`}
                  </span>
                </Badge>
              ) : null}
            </div>
            <p className="mt-0.5 font-mono text-2xs text-muted-foreground">
              {gt`SemVer bump intents · Git + Artifact receipt changelogs · Dry-run release checklist`}
            </p>
          </div>
        </div>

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
      </header>

      <ScrollArea className="min-h-0 flex-1">
        <div className="p-4">
          {partition.orderedReleases.length === 0 ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>{gt`No release milestones planned`}</EmptyTitle>
                <EmptyDescription>
                  {gt`Create or tag cards with a target release to populate the release train.`}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="mx-auto flex max-w-6xl flex-col gap-4 pb-6">
              {partition.orderedReleases.map((release) => {
                const releaseCards = partition.byReleaseId[release.id] ?? [];
                const progress = computeMilestoneProgress(releaseCards);
                const bumpMeta = formatBumpBadge(release.bump);
                const inferredBumpMeta = formatBumpBadge(proposeNextReleaseBump(releaseCards));
                const actions = actionsByReleaseId[release.id] ?? DEFAULT_EXECUTION_ACTIONS;
                const dryRunPlan = dryRunPlanByReleaseId[release.id];
                const execResults = executionResultsByReleaseId?.[release.id];
                const isBusy = activeBusyId === release.id;
                const isDryRunBusy = dryRunBusyId === release.id;
                const isConfirming = confirmingReleaseId === release.id;
                const defaultTag = release.version.startsWith("v")
                  ? release.version
                  : `v${release.version}`;
                const tagDraft = tagDraftByReleaseId[release.id] ?? release.tag_name ?? defaultTag;

                const changelogMarkdown =
                  release.changelog_md.trim().length > 0
                    ? release.changelog_md
                    : generateReceiptChangelogPreview(
                        release.version,
                        releaseCards,
                        mergedReceipts,
                      );

                const activeSnippetTab = snippetTabByReleaseId[release.id] ?? "release-please";
                const selectedCardId =
                  selectedCardByReleaseId[release.id] ?? releaseCards[0]?.id ?? "";
                const selectedCard =
                  releaseCards.find((card) => card.id === selectedCardId) ?? releaseCards[0];
                const selectedReceipt = selectedCard
                  ? selectAuthoritativeReceipt(mergedReceipts.get(selectedCard.id))
                  : null;

                const snippetData =
                  activeSnippetTab === "release-please"
                    ? {
                        label: "release-please-config.json",
                        content: buildReleasePleaseConfigPreview(
                          partition.orderedReleases,
                          releaseCards,
                        ),
                      }
                    : selectedCard
                      ? (() => {
                          const cs = buildChangesetSnippetPreview(selectedCard, selectedReceipt);
                          return { label: cs.filename, content: cs.content };
                        })()
                      : {
                          label: ".changeset/none.md",
                          content: gt`_No cards tagged in this milestone._`,
                        };

                return (
                  <section
                    key={release.id}
                    data-release-id={release.id}
                    aria-label={gt`Release ${release.version}`}
                    className="flex flex-col gap-3 rounded-xl border border-border/75 bg-card/65 p-4 shadow-xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <TagIcon className="size-4 shrink-0 text-info" />
                          <h2 className="font-mono text-sm font-semibold text-foreground">
                            {release.version}
                          </h2>
                          <Badge size="sm" variant={statusBadgeVariant(release.status)}>
                            <span className="uppercase">{release.status}</span>
                          </Badge>
                          <Badge
                            size="sm"
                            variant={bumpMeta.variant}
                            data-bump-badge={bumpMeta.bump}
                          >
                            <span className="font-mono uppercase">{gt`bump: ${bumpMeta.label}`}</span>
                          </Badge>
                          {release.status !== "shipped" &&
                          releaseCards.length > 0 &&
                          inferredBumpMeta.bump !== bumpMeta.bump ? (
                            <Badge size="sm" variant="outline">
                              <span className="font-mono">
                                {gt`suggested: ${inferredBumpMeta.label}`}
                              </span>
                            </Badge>
                          ) : null}
                          {release.tag_name ? (
                            <Badge size="sm" variant="outline">
                              <span className="font-mono">{release.tag_name}</span>
                            </Badge>
                          ) : null}
                        </div>
                        {release.theme.trim().length > 0 ? (
                          <p className="mt-1 text-xs text-muted-foreground">{release.theme}</p>
                        ) : null}
                        <div className="mt-1.5 flex flex-wrap items-center gap-3 font-mono text-2xs text-muted-foreground">
                          <span>
                            {gt`${progress.done}/${progress.total} done (${progress.percent}%)`}
                          </span>
                          {release.confirmed_by ? (
                            <span className="inline-flex items-center gap-1 text-success-foreground">
                              <ShieldCheckIcon className="size-3" />
                              <span>
                                {gt`Shipped by ${release.confirmed_by} · ${formatShortTimestamp(release.confirmed_at)}`}
                              </span>
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {release.status !== "shipped" && onProposeBump ? (
                          <Button
                            size="compact"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => void handlePropose(release)}
                          >
                            <PackageCheckIcon className="size-3.5" />
                            <span>{gt`Propose Bump`}</span>
                          </Button>
                        ) : null}
                        {release.status !== "shipped" && onConfirmShip ? (
                          <Button
                            size="compact"
                            variant={isConfirming ? "secondary" : "default"}
                            disabled={isBusy}
                            onClick={() =>
                              setConfirmingReleaseId((current) =>
                                current === release.id ? null : release.id,
                              )
                            }
                          >
                            <RocketIcon className="size-3.5" />
                            <span>{isConfirming ? gt`Cancel` : gt`Confirm & Ship`}</span>
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    <div>
                      <div
                        role="progressbar"
                        aria-label={gt`${release.version} completion`}
                        aria-valuemin={0}
                        aria-valuemax={Math.max(1, progress.total)}
                        aria-valuenow={progress.done}
                        className="h-1.5 w-full overflow-hidden rounded-full bg-secondary"
                      >
                        <div
                          className={cn(
                            "h-full motion-safe:transition-all motion-safe:duration-300",
                            progress.isComplete ? "bg-success" : "bg-info",
                          )}
                          style={{ width: `${String(progress.percent)}%` }}
                        />
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-2xs text-muted-foreground tabular-nums">
                        <span>{gt`done: ${progress.done}`}</span>
                        <span>{gt`review: ${progress.review}`}</span>
                        <span>{gt`in_progress: ${progress.inProgress}`}</span>
                        <span>{gt`ready: ${progress.ready}`}</span>
                        {progress.blocked > 0 ? (
                          <span className="text-destructive-foreground">
                            {gt`blocked: ${progress.blocked}`}
                          </span>
                        ) : null}
                        <span>{gt`backlog: ${progress.backlog}`}</span>
                      </div>
                    </div>

                    {isConfirming && release.status !== "shipped" && onConfirmShip ? (
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/45 bg-warning/10 p-3">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                          <LockIcon className="size-4 shrink-0 text-warning-foreground" />
                          <span className="text-xs font-medium text-warning-foreground">
                            {gt`Operator gate: confirm tag name and ship ${release.version}`}
                          </span>
                          <Input
                            size="compact"
                            font="mono"
                            aria-label={gt`Release tag name`}
                            value={tagDraft}
                            onChange={(event) =>
                              setTagDraftByReleaseId((prev) => ({
                                ...prev,
                                [release.id]: event.target.value,
                              }))
                            }
                            className="w-40"
                          />
                        </div>
                        <Button
                          size="compact"
                          variant="default"
                          disabled={isBusy}
                          onClick={() => void handleShip(release)}
                        >
                          <CheckCircle2Icon className="size-3.5" />
                          <span>{gt`Ship ${tagDraft}`}</span>
                        </Button>
                      </div>
                    ) : null}

                    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                      <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background/80 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
                            {gt`Milestone Cards (${releaseCards.length})`}
                          </span>
                        </div>

                        {releaseCards.length === 0 ? (
                          <p className="font-mono text-2xs text-muted-foreground">
                            {gt`No cards tagged for ${release.version}.`}
                          </p>
                        ) : (
                          <div className="flex max-h-64 flex-col gap-1.5 overflow-y-auto pr-1">
                            {releaseCards.map((card) => {
                              const cardBump = formatBumpBadge(card.semver_bump);
                              const receipt = selectAuthoritativeReceipt(
                                mergedReceipts.get(card.id),
                              );

                              return (
                                <div
                                  key={card.id}
                                  data-release-card-id={card.id}
                                  className="flex flex-col gap-1 rounded-md border border-border/60 bg-card/55 px-2.5 py-2"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <span className="font-mono text-2xs font-semibold text-foreground">
                                        {card.display_id ?? card.id}
                                      </span>
                                      <span className="truncate text-xs text-foreground">
                                        {card.title}
                                      </span>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                      <Badge size="sm" variant={cardBump.variant}>
                                        <span className="font-mono">{cardBump.label}</span>
                                      </Badge>
                                      <Badge size="sm" variant="outline">
                                        <span className="font-mono">
                                          {COLUMN_LABELS[card.column]}
                                        </span>
                                      </Badge>
                                    </div>
                                  </div>

                                  {receipt ? (
                                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-2xs text-muted-foreground">
                                      <Badge
                                        size="sm"
                                        variant={receiptTrustVariant(receipt.verification_mode)}
                                      >
                                        {formatReceiptBadge(receipt.verification_mode)}
                                      </Badge>
                                      {isArtifactReceipt(receipt) ? (
                                        <span>
                                          {gt`${receipt.artifacts.length} artifact(s): `}
                                          {receipt.artifacts
                                            .map((a) => `${a.kind}:${a.sha256.slice(0, 7)}`)
                                            .join(", ")}
                                        </span>
                                      ) : (
                                        <span className="inline-flex items-center gap-1">
                                          <GitCommitIcon className="size-3" />
                                          <span>{formatShortShas(receipt.commit_shas)}</span>
                                          <span>{gt`· exit ${receipt.test_exit_code}`}</span>
                                        </span>
                                      )}
                                    </div>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 font-mono text-2xs text-warning-foreground">
                                      <AlertTriangleIcon className="size-3" />
                                      <span>{gt`No verification receipt recorded`}</span>
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background/80 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
                            {gt`Receipt-Grounded Changelog`}
                          </span>
                          <Button
                            size="micro"
                            variant="ghost"
                            onClick={() =>
                              void handleCopyText(`changelog:${release.id}`, changelogMarkdown)
                            }
                          >
                            {copiedKey === `changelog:${release.id}` ? (
                              <CheckIcon className="size-3 text-success" />
                            ) : (
                              <ClipboardCopyIcon className="size-3" />
                            )}
                            <span>
                              {copiedKey === `changelog:${release.id}` ? gt`Copied` : gt`Copy`}
                            </span>
                          </Button>
                        </div>

                        <pre
                          data-release-changelog={release.id}
                          className="max-h-48 overflow-auto rounded-md border border-border/60 bg-card/55 p-2.5 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere]"
                        >
                          {changelogMarkdown}
                        </pre>

                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2">
                          <div className="flex items-center gap-1">
                            <Button
                              size="micro"
                              variant={
                                activeSnippetTab === "release-please" ? "secondary" : "ghost"
                              }
                              onClick={() =>
                                setSnippetTabByReleaseId((prev) => ({
                                  ...prev,
                                  [release.id]: "release-please",
                                }))
                              }
                            >
                              <FileCode2Icon className="size-3" />
                              <span>release-please</span>
                            </Button>
                            <Button
                              size="micro"
                              variant={activeSnippetTab === "changeset" ? "secondary" : "ghost"}
                              onClick={() =>
                                setSnippetTabByReleaseId((prev) => ({
                                  ...prev,
                                  [release.id]: "changeset",
                                }))
                              }
                            >
                              <FileCode2Icon className="size-3" />
                              <span>changeset</span>
                            </Button>
                          </div>
                          {activeSnippetTab === "changeset" && releaseCards.length > 0 ? (
                            <select
                              aria-label={gt`Select card for changeset preview`}
                              value={selectedCardId}
                              onChange={(event) =>
                                setSelectedCardByReleaseId((prev) => ({
                                  ...prev,
                                  [release.id]: event.target.value,
                                }))
                              }
                              className="h-6 rounded border border-border bg-card px-1.5 font-mono text-2xs text-foreground"
                            >
                              {releaseCards.map((card) => (
                                <option key={card.id} value={card.id}>
                                  {card.display_id ?? card.id}
                                </option>
                              ))}
                            </select>
                          ) : null}
                        </div>

                        <div className="rounded-md border border-border/60 bg-card/45 p-2">
                          <div className="mb-1 flex items-center justify-between font-mono text-2xs text-muted-foreground">
                            <span>{snippetData.label}</span>
                            <Button
                              size="micro"
                              variant="ghost"
                              onClick={() =>
                                void handleCopyText(`snippet:${release.id}`, snippetData.content)
                              }
                            >
                              {copiedKey === `snippet:${release.id}` ? gt`Copied` : gt`Copy`}
                            </Button>
                          </div>
                          <pre className="max-h-28 overflow-auto font-mono text-2xs whitespace-pre-wrap text-foreground/85 [overflow-wrap:anywhere]">
                            {snippetData.content}
                          </pre>
                        </div>
                      </div>
                    </div>

                    <div
                      data-release-dry-run={release.id}
                      className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-background/80 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
                          {gt`Dry-Run Execution Checklist`}
                        </span>
                        <Button
                          size="micro"
                          variant="outline"
                          disabled={isDryRunBusy}
                          onClick={() => void handleDryRun(release, releaseCards)}
                        >
                          <EyeIcon className="size-3" />
                          <span>{isDryRunBusy ? gt`Planning…` : gt`Run Dry-Run`}</span>
                        </Button>
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                        {(
                          [
                            ["write_changelog", gt`Write CHANGELOG.md`],
                            ["bump_package_version", gt`Bump package.json`],
                            ["create_git_tag", gt`Create Git tag (${tagDraft})`],
                            ["publish_github_release", gt`Publish GitHub Release`],
                          ] as const
                        ).map(([key, label]) => (
                          <label
                            key={key}
                            className="flex cursor-pointer items-center gap-2 rounded-md border border-border/60 bg-card/45 px-2.5 py-1.5 text-xs text-foreground"
                          >
                            <Checkbox
                              checked={actions[key]}
                              onCheckedChange={(checked) =>
                                updateActionFlag(release.id, key, checked === true)
                              }
                            />
                            <span className="truncate">{label}</span>
                          </label>
                        ))}
                      </div>

                      {dryRunPlan ? (
                        <div className="flex flex-col gap-1.5 rounded-md border border-border/60 bg-card/55 p-2.5 font-mono text-2xs">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                            <span>
                              {gt`Plan for ${dryRunPlan.tag_name} (${dryRunPlan.next_package_version})`}
                            </span>
                            <span>{dryRunPlan.repo_path}</span>
                          </div>
                          {dryRunPlan.steps.map((step) => (
                            <div
                              key={step.id}
                              data-dry-run-step={step.id}
                              data-step-status={step.status}
                              className="flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-1"
                            >
                              <div className="flex items-center gap-2">
                                <Badge
                                  size="sm"
                                  variant={
                                    step.status === "ready"
                                      ? "success"
                                      : step.status === "blocked"
                                        ? "error"
                                        : "secondary"
                                  }
                                >
                                  <span className="uppercase">{step.status}</span>
                                </Badge>
                                <span className="text-foreground">{step.label}</span>
                              </div>
                              <span className="text-muted-foreground">{step.detail}</span>
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {execResults && execResults.length > 0 ? (
                        <div className="flex flex-col gap-1 rounded-md border border-border/60 bg-card/55 p-2.5 font-mono text-2xs">
                          {execResults.map((res) => (
                            <div key={res.step} className="flex items-center justify-between gap-2">
                              <span className="font-medium text-foreground">{res.step}</span>
                              <Badge
                                size="sm"
                                variant={
                                  res.status === "ok"
                                    ? "success"
                                    : res.status === "failed"
                                      ? "error"
                                      : "secondary"
                                }
                              >
                                {res.status}
                              </Badge>
                              <span className="text-muted-foreground">{res.detail}</span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
