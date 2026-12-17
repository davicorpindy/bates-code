import type { BatesBoardStore } from "@t3tools/client-runtime/bates-board-store";
import type {
  BatesBoardSnapshot,
  BatesCardView,
  BatesCategorySlug,
  BatesColumn,
  BatesPriority,
  BatesReceipt,
  BatesSemverBump,
} from "@t3tools/contracts/bates";
import { T, Var, useGT, useMessages } from "gt-react";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  BellDot,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitCommit,
  Globe,
  KeyRound,
  Layers,
  Link2,
  Lock,
  PauseCircle,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Unlink,
  X,
  XCircle,
} from "lucide-react";
import { useState, type FormEvent } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { computeLeaseCountdown } from "~/views/board/opsBoardLogic";
import {
  BATES_CATEGORY_SLUGS,
  BATES_EDITABLE_COLUMNS,
  BATES_PRIORITIES,
  BATES_SEMVER_BUMPS,
  acknowledgeCardFeedback,
  buildCardOccPatchPayload,
  computeWorkSegmentSummary,
  createCardMetadataDraft,
  extractCardReviewDecision,
  formatDurationCompact,
  formatIsoTimestampCompact,
  getBatesColumnLabel,
  getVerificationTierMeta,
  parseWriteScopeInput,
  resolveCardDependencies,
  resolveCardFeedbackInboxState,
  summarizeReceipt,
  validateCardMetadataDraft,
  type CardMetadataDraft,
  type CardOccPatchPayload,
  type ReceiptSummaryView,
} from "./taskLogic";

export interface CardDetailActions {
  readonly onMoveColumn?:
    | ((card: BatesCardView, targetColumn: BatesColumn) => Promise<void> | void)
    | undefined;
  readonly onSavePatch?: ((payload: CardOccPatchPayload) => Promise<void> | void) | undefined;
  readonly onAddDependency?:
    | ((cardId: string, dependsOnId: string) => Promise<void> | void)
    | undefined;
  readonly onRemoveDependency?:
    | ((cardId: string, dependsOnId: string) => Promise<void> | void)
    | undefined;
  readonly onReviewCard?:
    | ((card: BatesCardView, decision: "approve" | "deny", note?: string) => Promise<void> | void)
    | undefined;
  readonly onAckFeedback?:
    | ((input: { readonly cardId: string; readonly ackedVersion: number }) => Promise<void> | void)
    | undefined;
  readonly onReleaseLease?: ((card: BatesCardView) => Promise<void> | void) | undefined;
  readonly onRefreshReceipts?: ((cardId: string) => Promise<void> | void) | undefined;
  readonly onSelectCardId?: ((cardId: string) => void) | undefined;
  readonly onOpenModal?: ((card: BatesCardView) => void) | undefined;
}

export interface CardDetailPanelProps extends CardDetailActions {
  readonly card: BatesCardView;
  readonly snapshot: BatesBoardSnapshot | null;
  readonly store: BatesBoardStore;
  readonly acknowledgedCardVersions: Readonly<Record<string, number>>;
  readonly receipts?: ReadonlyArray<BatesReceipt> | undefined;
  readonly receiptsLoading?: boolean | undefined;
  readonly nowMs: number;
  readonly compactHeader?: boolean | undefined;
}

function priorityBadgeVariant(priority: BatesPriority): "error" | "warning" | "secondary" {
  switch (priority) {
    case "P0":
      return "error";
    case "P1":
      return "warning";
    case "P2":
      return "secondary";
  }
}

function columnBadgeVariant(
  column: BatesColumn,
  isBlocked: boolean,
): "error" | "warning" | "info" | "success" | "secondary" {
  if (isBlocked || column === "blocked") return "error";
  switch (column) {
    case "backlog":
    case "archived":
      return "secondary";
    case "ready":
      return "info";
    case "in_progress":
    case "done":
      return "success";
    case "review":
      return "warning";
  }
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function CardDetailPanel({
  card,
  snapshot,
  store,
  acknowledgedCardVersions,
  receipts,
  receiptsLoading = false,
  nowMs,
  compactHeader = false,
  onMoveColumn,
  onSavePatch,
  onAddDependency,
  onRemoveDependency,
  onReviewCard,
  onAckFeedback,
  onReleaseLease,
  onRefreshReceipts,
  onSelectCardId,
  onOpenModal,
}: CardDetailPanelProps) {
  const gt = useGT();
  const m = useMessages();

  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState<CardMetadataDraft>(() => createCardMetadataDraft(card));
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [selectedDepId, setSelectedDepId] = useState<string>("");
  const [depBusy, setDepBusy] = useState(false);
  const [depError, setDepError] = useState<string | null>(null);

  const [reviewNote, setReviewNote] = useState("");
  const [reviewBusy, setReviewBusy] = useState<"approve" | "deny" | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);

  const [ackBusy, setAckBusy] = useState(false);
  const [ackError, setAckError] = useState<string | null>(null);
  const [releaseBusy, setReleaseBusy] = useState(false);

  const allCards = snapshot?.cards ?? [card];
  const allDependencies = snapshot?.dependencies ?? [];
  const deps = resolveCardDependencies(card, allCards, allDependencies);

  const agentNameById = new Map<string, string>();
  for (const agent of snapshot?.agents ?? []) {
    agentNameById.set(agent.id, agent.display_name);
  }

  const workSummary = computeWorkSegmentSummary(card, nowMs);
  const feedbackInbox = resolveCardFeedbackInboxState(card, snapshot, acknowledgedCardVersions, m);
  const reviewDecision = extractCardReviewDecision(card);
  const leaseCountdown = card.active_lease
    ? computeLeaseCountdown(card.active_lease.lease_expires_at, nowMs)
    : null;

  const resolvedReceipts: ReadonlyArray<BatesReceipt> =
    receipts && receipts.length > 0 ? receipts : card.latest_receipt ? [card.latest_receipt] : [];

  const isBlocked =
    card.column === "blocked" || card.derived_blocked === true || deps.blockedBy.length > 0;
  const writeScopeList = card.write_scope ?? [];
  const deadLettered = card.max_reclaims > 0 && card.reclaim_count >= card.max_reclaims;

  const toggleEditMode = () => {
    if (isEditing) {
      setIsEditing(false);
      setEditError(null);
    } else {
      setDraft(createCardMetadataDraft(card));
      setEditError(null);
      setIsEditing(true);
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validationError = validateCardMetadataDraft(card, draft, m);
    if (validationError) {
      setEditError(validationError);
      return;
    }
    const patchPayload = buildCardOccPatchPayload(card, draft);
    if (!patchPayload) {
      setIsEditing(false);
      return;
    }
    setSaving(true);
    setEditError(null);
    try {
      if (onSavePatch) {
        await onSavePatch(patchPayload);
      } else {
        const nextCard: BatesCardView = {
          ...card,
          ...(patchPayload.patch.title !== undefined ? { title: patchPayload.patch.title } : {}),
          ...(patchPayload.patch.description !== undefined
            ? { description: patchPayload.patch.description }
            : {}),
          ...(patchPayload.patch.priority !== undefined
            ? { priority: patchPayload.patch.priority }
            : {}),
          ...(patchPayload.patch.column !== undefined ? { column: patchPayload.patch.column } : {}),
          ...(patchPayload.patch.department !== undefined
            ? { department: patchPayload.patch.department }
            : {}),
          ...(patchPayload.patch.category_slug !== undefined
            ? { category_slug: patchPayload.patch.category_slug }
            : {}),
          ...(patchPayload.patch.write_scope !== undefined
            ? { write_scope: patchPayload.patch.write_scope }
            : {}),
          ...(patchPayload.patch.target_release !== undefined
            ? { target_release: patchPayload.patch.target_release }
            : {}),
          ...(patchPayload.patch.semver_bump !== undefined
            ? { semver_bump: patchPayload.patch.semver_bump }
            : {}),
          ...(patchPayload.patch.tags !== undefined ? { tags: patchPayload.patch.tags } : {}),
          ...(patchPayload.patch.requires_approval !== undefined
            ? { requires_approval: patchPayload.patch.requires_approval }
            : {}),
          version: card.version + 1,
          updated_at: new Date(nowMs).toISOString(),
        };
        store.dispatchEvent({ _tag: "card.upserted", card: nextCard });
      }
      setIsEditing(false);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : gt`Failed to save card metadata`);
    } finally {
      setSaving(false);
    }
  };

  const handleAck = async () => {
    setAckBusy(true);
    setAckError(null);
    const result = await acknowledgeCardFeedback({
      store,
      card,
      onAcknowledge: onAckFeedback,
      resolve: m,
    });
    if (!result.ok) {
      setAckError(result.error);
    }
    setAckBusy(false);
  };

  const handleAddDep = async () => {
    if (!selectedDepId) return;
    setDepBusy(true);
    setDepError(null);
    try {
      await onAddDependency?.(card.id, selectedDepId);
      setSelectedDepId("");
    } catch (err) {
      setDepError(err instanceof Error ? err.message : gt`Failed to add dependency`);
    } finally {
      setDepBusy(false);
    }
  };

  const handleRemoveDep = async (dependsOnId: string) => {
    setDepBusy(true);
    setDepError(null);
    try {
      await onRemoveDependency?.(card.id, dependsOnId);
    } catch (err) {
      setDepError(err instanceof Error ? err.message : gt`Failed to remove dependency`);
    } finally {
      setDepBusy(false);
    }
  };

  const handleReview = async (decision: "approve" | "deny") => {
    if (!onReviewCard || reviewBusy !== null) return;
    setReviewBusy(decision);
    setReviewError(null);
    try {
      const trimmed = reviewNote.trim();
      await onReviewCard(card, decision, trimmed.length > 0 ? trimmed : undefined);
      setReviewNote("");
    } catch (err) {
      setReviewError(err instanceof Error ? err.message : gt`Failed to submit review`);
    } finally {
      setReviewBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-4 text-xs text-foreground">
      {/* Top identity & action bar */}
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/75 pb-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-2xs tabular-nums">
            <Badge size="sm" variant="outline">
              {card.display_id ?? card.id}
            </Badge>
            <Badge size="sm" variant="secondary">
              v{String(card.version)}
            </Badge>
            <Badge size="sm" variant={priorityBadgeVariant(card.priority)}>
              {card.priority}
            </Badge>
            <Badge size="sm" variant={columnBadgeVariant(card.column, isBlocked)}>
              {isBlocked && card.column !== "blocked" ? (
                <T>
                  Blocked (<Var>{getBatesColumnLabel(card.column, m)}</Var>)
                </T>
              ) : (
                getBatesColumnLabel(card.column, m)
              )}
            </Badge>
            {card.category_slug ? (
              <Badge size="sm" variant="info">
                {card.category_slug}
              </Badge>
            ) : null}
            {card.department ? (
              <Badge size="sm" variant="outline">
                {card.department.toUpperCase()}
              </Badge>
            ) : null}
            {card.requires_approval ? (
              <Badge size="sm" variant="warning">
                <ShieldCheck className="size-3" />
                <T>Approval gate</T>
              </Badge>
            ) : null}
          </div>
          {!compactHeader ? (
            <h2 className="text-base font-semibold leading-snug text-foreground">{card.title}</h2>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {onOpenModal ? (
            <Button size="xs" variant="outline" onClick={() => onOpenModal(card)}>
              <ExternalLink className="size-3" />
              <T>Expand</T>
            </Button>
          ) : null}
          <Button size="xs" variant={isEditing ? "secondary" : "outline"} onClick={toggleEditMode}>
            {isEditing ? (
              <>
                <X className="size-3" />
                <T>Cancel</T>
              </>
            ) : (
              <>
                <Pencil className="size-3" />
                <T>Edit</T>
              </>
            )}
          </Button>
        </div>
      </div>

      {/* Two-way human feedback inbox banner (needs_agent_sync) */}
      {(feedbackInbox.needsAgentSync ||
        feedbackInbox.waitingForHuman ||
        feedbackInbox.unreadCommentCount > 0 ||
        feedbackInbox.reviewVerdict !== null) && (
        <section
          aria-label={gt`Feedback inbox status`}
          data-testid="card-feedback-inbox-indicator"
          data-needs-agent-sync={feedbackInbox.needsAgentSync ? "true" : "false"}
          className="flex flex-col gap-2 rounded-lg border border-warning/35 bg-warning/8 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-mono text-2xs font-medium text-warning-foreground">
              <BellDot className="size-3.5 shrink-0" />
              <span>{feedbackInbox.statusLabel}</span>
              {feedbackInbox.needsAgentSync ? (
                <Badge size="sm" variant="warning">
                  needs_agent_sync
                </Badge>
              ) : null}
            </div>

            {feedbackInbox.needsAgentSync ? (
              <Button size="xs" variant="warning-outline" disabled={ackBusy} onClick={handleAck}>
                <Check className="size-3" />
                {ackBusy ? (
                  <T>Syncing...</T>
                ) : (
                  <T>
                    Ack v<Var>{String(card.version)}</Var>
                  </T>
                )}
              </Button>
            ) : null}
          </div>

          {card.waiting_for_human && card.question_text ? (
            <p className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs text-foreground">
              {card.question_text}
            </p>
          ) : null}

          {feedbackInbox.lastHumanComment ? (
            <p className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs text-muted-foreground">
              <T>
                Latest comment:{" "}
                <span className="text-foreground">
                  <Var>{feedbackInbox.lastHumanComment}</Var>
                </span>
              </T>
            </p>
          ) : null}

          {ackError ? (
            <p role="alert" className="text-2xs text-destructive-foreground">
              {ackError}
            </p>
          ) : null}
        </section>
      )}

      {/* Active work-segment timing badge & breakdown */}
      <WorkSegmentPanel summary={workSummary} />

      {/* Edit Form OR Description & Column switcher */}
      {isEditing ? (
        <form
          onSubmit={handleSave}
          data-testid="card-metadata-edit-form"
          className="flex flex-col gap-3 rounded-lg border border-border/80 bg-card/60 p-3.5"
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`card-title-${card.id}`}>
              <T>Title</T>
            </Label>
            <Input
              id={`card-title-${card.id}`}
              size="compact"
              value={draft.title}
              onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`card-desc-${card.id}`}>
              <T>Description</T>
            </Label>
            <Textarea
              id={`card-desc-${card.id}`}
              size="sm"
              rows={4}
              value={draft.description}
              onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
            />
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <Label>
                <T>Priority</T>
              </Label>
              <Select
                value={draft.priority}
                onValueChange={(value) => {
                  if (value) setDraft((prev) => ({ ...prev, priority: value }));
                }}
              >
                <SelectTrigger size="compact">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {BATES_PRIORITIES.map((priority) => (
                    <SelectItem key={priority} value={priority}>
                      {priority}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label>
                <T>Column</T>
              </Label>
              <Select
                value={draft.column}
                onValueChange={(value) => {
                  if (value) setDraft((prev) => ({ ...prev, column: value }));
                }}
              >
                <SelectTrigger size="compact">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {BATES_EDITABLE_COLUMNS.map((col) => (
                    <SelectItem key={col} value={col}>
                      {getBatesColumnLabel(col, m)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label>
                <T>Category Slug</T>
              </Label>
              <Select
                value={draft.category_slug || "__none__"}
                onValueChange={(value) => {
                  setDraft((prev) => ({
                    ...prev,
                    category_slug:
                      value === "__none__" || value === null ? "" : (value as BatesCategorySlug),
                  }));
                }}
              >
                <SelectTrigger size="compact">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="__none__">
                    <T>Unassigned</T>
                  </SelectItem>
                  {BATES_CATEGORY_SLUGS.map((slug) => (
                    <SelectItem key={slug} value={slug}>
                      {slug}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <Label htmlFor={`card-dept-${card.id}`}>
                <T>Department</T>
              </Label>
              <Input
                id={`card-dept-${card.id}`}
                size="compact"
                placeholder={gt`frontend, core...`}
                value={draft.department}
                onChange={(e) => setDraft((prev) => ({ ...prev, department: e.target.value }))}
              />
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor={`card-rel-${card.id}`}>
                <T>Target Release</T>
              </Label>
              <Input
                id={`card-rel-${card.id}`}
                size="compact"
                placeholder="0.3.0"
                value={draft.target_release}
                onChange={(e) => setDraft((prev) => ({ ...prev, target_release: e.target.value }))}
              />
            </div>

            <div className="flex flex-col gap-1">
              <Label>
                <T>Semver Bump</T>
              </Label>
              <Select
                value={draft.semver_bump}
                onValueChange={(value) => {
                  if (value)
                    setDraft((prev) => ({ ...prev, semver_bump: value as BatesSemverBump }));
                }}
              >
                <SelectTrigger size="compact">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {BATES_SEMVER_BUMPS.map((bump) => (
                    <SelectItem key={bump} value={bump}>
                      {bump}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor={`card-scope-${card.id}`}>
              <T>Write Scope Globs (one per line or comma-separated)</T>
            </Label>
            <div className="font-mono">
              <Textarea
                id={`card-scope-${card.id}`}
                size="sm"
                rows={3}
                placeholder="apps/web/src/views/board/**"
                value={draft.write_scope_raw}
                onChange={(e) => setDraft((prev) => ({ ...prev, write_scope_raw: e.target.value }))}
              />
            </div>
            <span className="text-2xs text-muted-foreground">
              <T>
                <Var>{String(parseWriteScopeInput(draft.write_scope_raw).length)}</Var> scope
                glob(s)
              </T>
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor={`card-tags-${card.id}`}>
              <T>Tags (comma-separated)</T>
            </Label>
            <Input
              id={`card-tags-${card.id}`}
              size="compact"
              placeholder={gt`ui, wave2`}
              value={draft.tags_raw}
              onChange={(e) => setDraft((prev) => ({ ...prev, tags_raw: e.target.value }))}
            />
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
            <Checkbox
              checked={draft.requires_approval}
              onCheckedChange={(checked) =>
                setDraft((prev) => ({ ...prev, requires_approval: checked === true }))
              }
            />
            <span>
              <T>Require human approval before marking Done</T>
            </span>
          </label>

          {editError ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive-foreground"
            >
              {editError}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setDraft(createCardMetadataDraft(card));
                setIsEditing(false);
                setEditError(null);
              }}
            >
              <T>Discard</T>
            </Button>
            <Button type="submit" size="xs" disabled={saving}>
              <Check className="size-3" />
              {saving ? (
                <T>Saving...</T>
              ) : (
                <T>
                  Save (OCC v<Var>{String(card.version)}</Var>)
                </T>
              )}
            </Button>
          </div>
        </form>
      ) : (
        <>
          {/* Quick column transition bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/75 bg-card/50 px-3 py-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-2xs uppercase tracking-wider text-muted-foreground">
              <Layers className="size-3" />
              <T>Move column</T>
            </span>
            <div className="flex flex-wrap gap-1">
              {(["backlog", "ready", "in_progress", "review", "done"] as const).map((col) => {
                const active = card.column === col;
                return (
                  <Button
                    key={col}
                    size="micro"
                    variant={active ? "default" : "outline"}
                    disabled={active}
                    onClick={() => void onMoveColumn?.(card, col)}
                  >
                    {getBatesColumnLabel(col, m)}
                  </Button>
                );
              })}
            </div>
          </div>

          {/* Description */}
          <section className="flex flex-col gap-1.5">
            <h3 className="font-mono text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              <T>Description</T>
            </h3>
            <div className="rounded-lg border border-border/70 bg-card/40 p-3 text-xs leading-relaxed whitespace-pre-wrap text-foreground">
              {card.description.trim().length > 0 ? (
                card.description
              ) : (
                <T>No description provided.</T>
              )}
            </div>
          </section>

          {/* Write Scope Globs & Tags */}
          <section className="grid grid-cols-1 gap-3 rounded-lg border border-border/75 bg-card/50 p-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <span className="font-mono text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                <T>Write Scope Globs</T>
              </span>
              {writeScopeList.length > 0 ? (
                <div className="flex flex-wrap gap-1 font-mono">
                  {writeScopeList.map((glob) => (
                    <Badge key={glob} size="sm" variant="outline">
                      {glob}
                    </Badge>
                  ))}
                </div>
              ) : (
                <span className="text-2xs text-muted-foreground">
                  <T>Unrestricted / not specified</T>
                </span>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="font-mono text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                <T>Tags &amp; Release</T>
              </span>
              <div className="flex flex-wrap items-center gap-1 font-mono">
                {card.target_release ? (
                  <Badge size="sm" variant="info">
                    {card.target_release} ({card.semver_bump})
                  </Badge>
                ) : (
                  <Badge size="sm" variant="secondary">
                    <T>
                      bump: <Var>{card.semver_bump}</Var>
                    </T>
                  </Badge>
                )}
                {card.tags.map((tag) => (
                  <Badge key={tag} size="sm" variant="outline">
                    #{tag}
                  </Badge>
                ))}
              </div>
            </div>
          </section>
        </>
      )}

      {/* Human Review Panel */}
      {(card.column === "review" || reviewDecision !== null) && (
        <section
          aria-label={gt`Human review`}
          data-testid="card-human-review-panel"
          className="flex flex-col gap-2.5 rounded-lg border border-border/75 bg-card/50 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              <T>Human Review Gate</T>
            </span>
            {reviewDecision ? (
              <Badge
                size="sm"
                variant={reviewDecision.verdict === "approved" ? "success" : "error"}
              >
                {reviewDecision.verdict === "approved" ? (
                  <CheckCircle2 className="size-3" />
                ) : (
                  <XCircle className="size-3" />
                )}
                <T>
                  <Var>{reviewDecision.verdict.toUpperCase()}</Var> by{" "}
                  <Var>{reviewDecision.reviewer_id}</Var>
                </T>
              </Badge>
            ) : (
              <Badge size="sm" variant="warning">
                <T>Awaiting Review</T>
              </Badge>
            )}
          </div>

          {reviewDecision?.note ? (
            <p className="rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs text-foreground">
              {reviewDecision.note}
            </p>
          ) : null}

          {card.column === "review" && onReviewCard ? (
            <div className="flex flex-col gap-2">
              <Textarea
                rows={2}
                size="sm"
                placeholder={gt`Optional review note or denial reason...`}
                value={reviewNote}
                disabled={reviewBusy !== null}
                onChange={(e) => setReviewNote(e.target.value)}
              />
              {reviewError ? (
                <p role="alert" className="text-2xs text-destructive-foreground">
                  {reviewError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2">
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={reviewBusy !== null}
                  onClick={() => void handleReview("deny")}
                >
                  <XCircle className="size-3" />
                  {reviewBusy === "deny" ? <T>Denying...</T> : <T>Deny</T>}
                </Button>
                <Button
                  size="xs"
                  variant="default"
                  disabled={reviewBusy !== null}
                  onClick={() => void handleReview("approve")}
                >
                  <CheckCircle2 className="size-3" />
                  {reviewBusy === "approve" ? <T>Approving...</T> : <T>Approve</T>}
                </Button>
              </div>
            </div>
          ) : null}
        </section>
      )}

      {/* Workspace, Lease & Reclaim Budget */}
      <section className="grid grid-cols-1 gap-3 rounded-lg border border-border/75 bg-card/50 p-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5 font-mono text-2xs">
          <span className="uppercase tracking-wider text-muted-foreground">
            <T>Workspace &amp; Branch</T>
          </span>
          <div className="flex items-center gap-1.5 text-foreground">
            <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{card.branch ?? gt`unassigned`}</span>
          </div>
          {card.worktree_path ? (
            <span className="truncate text-muted-foreground">wt: {card.worktree_path}</span>
          ) : null}
          {card.pr_url ? (
            <a
              href={card.pr_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-info-foreground hover:underline"
            >
              <T>Open PR</T> <ExternalLink className="size-3" />
            </a>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5 font-mono text-2xs">
          <div className="flex items-center justify-between gap-2">
            <span className="uppercase tracking-wider text-muted-foreground">
              <T>Lease &amp; Reclaim Budget</T>
            </span>
            {card.active_lease && onReleaseLease ? (
              <Button
                size="micro"
                variant="warning-outline"
                disabled={releaseBusy}
                onClick={async () => {
                  setReleaseBusy(true);
                  try {
                    await onReleaseLease(card);
                  } finally {
                    setReleaseBusy(false);
                  }
                }}
              >
                <RotateCcw className="size-3" />
                <T>Release</T>
              </Button>
            ) : null}
          </div>

          {card.active_lease && leaseCountdown ? (
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                <KeyRound className="size-3 text-primary" />
                <span className="font-medium text-foreground">
                  {agentNameById.get(card.active_lease.agent_id) ?? card.active_lease.agent_id}
                </span>
                <Badge size="sm" variant="outline">
                  <T>
                    fence #<Var>{String(card.active_lease.lease_token)}</Var>
                  </T>
                </Badge>
                <Badge size="sm" variant={leaseCountdown.urgent ? "error" : "info"}>
                  <Clock className="size-3" />
                  {leaseCountdown.expired ? (
                    <T>EXPIRED</T>
                  ) : (
                    <T>
                      TTL <Var>{leaseCountdown.label}</Var>
                    </T>
                  )}
                </Badge>
              </div>
              <span className="text-muted-foreground">
                <T>
                  session: <Var>{card.active_lease.session_id}</Var>
                </T>
              </span>
            </div>
          ) : (
            <span className="text-muted-foreground">
              <T>No active lease</T>
            </span>
          )}

          <div className="flex items-center gap-2 text-muted-foreground tabular-nums">
            <AlertOctagon className="size-3" />
            <span>
              <T>
                reclaims <Var>{String(card.reclaim_count)}</Var>/
                <Var>{String(card.max_reclaims)}</Var>
              </T>
            </span>
            {deadLettered ? (
              <Badge size="sm" variant="error">
                <T>DEAD-LETTERED</T>
              </Badge>
            ) : null}
          </div>
        </div>
      </section>

      {/* Dependencies & Blockers */}
      <section
        aria-label={gt`Dependencies and blockers`}
        data-testid="card-dependencies-panel"
        className="flex flex-col gap-2.5 rounded-lg border border-border/75 bg-card/50 p-3"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            <Link2 className="size-3.5" />
            <T>Dependencies &amp; Blockers</T>
          </span>
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            <T>
              <Var>{String(deps.blockedBy.length)}</Var> upstream ·{" "}
              <Var>{String(deps.blocks.length)}</Var> downstream
            </T>
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <span className="font-mono text-3xs uppercase text-muted-foreground">
              <T>Blocked By</T>
            </span>
            {deps.blockedBy.length === 0 ? (
              <span className="text-2xs text-muted-foreground">
                <T>No upstream blockers</T>
              </span>
            ) : (
              <div className="flex flex-col gap-1">
                {deps.blockedBy.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background/60 px-2 py-1"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectCardId?.(item.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left hover:text-primary"
                    >
                      {item.isDone ? (
                        <CheckCircle2 className="size-3 shrink-0 text-success-foreground" />
                      ) : (
                        <Lock className="size-3 shrink-0 text-destructive-foreground" />
                      )}
                      <span className="font-mono text-2xs font-medium">{item.displayLabel}</span>
                      <span className="truncate text-2xs text-muted-foreground">{item.title}</span>
                    </button>
                    {onRemoveDependency ? (
                      <Button
                        size="icon-tiny"
                        variant="ghost-muted"
                        disabled={depBusy}
                        aria-label={gt`Remove dependency ${item.displayLabel}`}
                        onClick={() => void handleRemoveDep(item.id)}
                      >
                        <Unlink className="size-3" />
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="font-mono text-3xs uppercase text-muted-foreground">
              <T>Blocks</T>
            </span>
            {deps.blocks.length === 0 ? (
              <span className="text-2xs text-muted-foreground">
                <T>Does not block other cards</T>
              </span>
            ) : (
              <div className="flex flex-col gap-1">
                {deps.blocks.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectCardId?.(item.id)}
                    className="flex cursor-pointer items-center gap-1.5 rounded-md border border-border/70 bg-background/60 px-2 py-1 text-left hover:border-primary/50"
                  >
                    <span className="font-mono text-2xs font-medium">{item.displayLabel}</span>
                    <span className="truncate text-2xs text-muted-foreground">{item.title}</span>
                    <span className="ms-auto">
                      <Badge size="sm" variant="secondary">
                        {getBatesColumnLabel(item.column, m)}
                      </Badge>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {onAddDependency && deps.availableCandidates.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
            <Select
              value={selectedDepId || "__pick__"}
              onValueChange={(value) => {
                setSelectedDepId(value === "__pick__" || value === null ? "" : value);
              }}
            >
              <SelectTrigger size="compact" className="min-w-0 flex-1">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="__pick__">
                  <T>Select blocker card...</T>
                </SelectItem>
                {deps.availableCandidates.map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id}>
                    {candidate.displayLabel} · {candidate.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Button
              size="xs"
              variant="outline"
              disabled={!selectedDepId || depBusy}
              onClick={() => void handleAddDep()}
            >
              <Plus className="size-3" />
              <T>Add Blocker</T>
            </Button>
          </div>
        ) : null}

        {depError ? (
          <p role="alert" className="text-2xs text-destructive-foreground">
            {depError}
          </p>
        ) : null}
      </section>

      {/* Git & Artifact Receipt Inspector */}
      <ReceiptInspectorSection
        receipts={resolvedReceipts}
        loading={receiptsLoading}
        onRefresh={onRefreshReceipts ? () => void onRefreshReceipts(card.id) : undefined}
      />
    </div>
  );
}

function WorkSegmentPanel({
  summary,
}: {
  readonly summary: ReturnType<typeof computeWorkSegmentSummary>;
}) {
  const gt = useGT();
  const activeSeg = summary.activeSegment;
  return (
    <section
      aria-label={gt`Work segment timing`}
      data-testid="card-work-segment-badge"
      className="flex flex-col gap-2 rounded-lg border border-border/75 bg-card/50 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-mono text-2xs font-medium uppercase tracking-wider text-muted-foreground">
          <Activity className="size-3.5 text-primary" />
          <T>Work-Segment Timing</T>
        </span>

        <span className="font-mono tabular-nums">
          {activeSeg ? (
            <Badge size="sm" variant="info">
              <Cpu className="size-3" />
              <T>
                LIVE <Var>{activeSeg.kind}</Var> ·{" "}
                <Var>{formatDurationCompact(activeSeg.liveDurationMs)}</Var>
              </T>
            </Badge>
          ) : (
            <Badge size="sm" variant="secondary">
              <T>
                <Var>{String(summary.segmentCount)}</Var>{" "}
                <Var>{summary.segmentCount === 1 ? "segment" : "segments"}</Var>
              </T>
            </Badge>
          )}
        </span>
      </div>

      <dl className="grid grid-cols-2 gap-2 font-mono text-2xs tabular-nums sm:grid-cols-5">
        <div className="rounded-md border border-border/60 bg-background/60 px-2 py-1.5">
          <dt className="text-3xs uppercase text-muted-foreground">
            <T>Active Work</T>
          </dt>
          <dd className="mt-0.5 font-medium text-foreground">
            {formatDurationCompact(summary.activeWorkMs)}
          </dd>
        </div>
        <div className="rounded-md border border-border/60 bg-background/60 px-2 py-1.5">
          <dt className="text-3xs uppercase text-muted-foreground">
            <T>Waiting</T>
          </dt>
          <dd className="mt-0.5 flex items-center gap-1 text-warning-foreground">
            <PauseCircle className="size-3" />
            {formatDurationCompact(summary.waitingMs)}
          </dd>
        </div>
        <div className="rounded-md border border-border/60 bg-background/60 px-2 py-1.5">
          <dt className="text-3xs uppercase text-muted-foreground">
            <T>Review</T>
          </dt>
          <dd className="mt-0.5 text-foreground">{formatDurationCompact(summary.reviewMs)}</dd>
        </div>
        <div className="rounded-md border border-border/60 bg-background/60 px-2 py-1.5">
          <dt className="text-3xs uppercase text-muted-foreground">
            <T>Elapsed</T>
          </dt>
          <dd className="mt-0.5 text-foreground">{formatDurationCompact(summary.elapsedMs)}</dd>
        </div>
        <div className="rounded-md border border-border/60 bg-background/60 px-2 py-1.5">
          <dt className="text-3xs uppercase text-muted-foreground">
            <T>Started</T>
          </dt>
          <dd className="mt-0.5 truncate text-muted-foreground">
            {formatIsoTimestampCompact(summary.startedAt)}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function ReceiptInspectorSection({
  receipts,
  loading,
  onRefresh,
}: {
  readonly receipts: ReadonlyArray<BatesReceipt>;
  readonly loading: boolean;
  readonly onRefresh?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [copiedSha, setCopiedSha] = useState<string | null>(null);

  const safeIndex = selectedIndex < receipts.length ? selectedIndex : 0;
  const activeReceipt = receipts[safeIndex] ?? null;
  const summary: ReceiptSummaryView | null = activeReceipt ? summarizeReceipt(activeReceipt) : null;

  const handleCopySha = (sha: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(sha);
    }
    setCopiedSha(sha);
    window.setTimeout(() => {
      setCopiedSha((prev) => (prev === sha ? null : prev));
    }, 1500);
  };

  return (
    <section
      aria-label={gt`Receipt inspector`}
      data-testid="card-receipt-inspector"
      className="flex flex-col overflow-hidden rounded-lg border border-border/75 bg-card/50"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/75 bg-muted/40 px-3 py-2">
        <div className="flex items-center gap-2 font-mono text-2xs tabular-nums">
          <Terminal className="size-3.5 text-primary" />
          <span className="font-medium uppercase tracking-wider text-foreground">
            <T>Git &amp; Artifact Receipt Inspector</T>
          </span>
          <Badge size="sm" variant="secondary">
            {String(receipts.length)}
          </Badge>
        </div>

        {onRefresh ? (
          <Button size="micro" variant="outline" disabled={loading} onClick={onRefresh}>
            <RefreshCw className={`size-3 ${loading ? "animate-spin" : ""}`} />
            <T>Refresh</T>
          </Button>
        ) : null}
      </div>

      {receipts.length > 1 ? (
        <div className="flex flex-wrap gap-1 border-b border-border/60 px-3 py-1.5 font-mono tabular-nums">
          {receipts.map((receipt, index) => {
            const tier = getVerificationTierMeta(receipt.verification_mode, m);
            const selected = index === safeIndex;
            return (
              <Button
                key={receipt.id}
                size="micro"
                variant={selected ? "default" : "outline"}
                onClick={() => setSelectedIndex(index)}
              >
                <T>
                  #<Var>{String(receipts.length - index)}</Var> · fence{" "}
                  <Var>{String(receipt.lease_token)}</Var> · <Var>{tier.shortLabel}</Var>
                </T>
              </Button>
            );
          })}
        </div>
      ) : null}

      {!summary ? (
        <div className="px-3 py-5 text-center font-mono text-2xs text-muted-foreground">
          {loading ? (
            <T>Loading proof-of-work receipts...</T>
          ) : (
            <T>No Git or artifact receipt recorded yet.</T>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3 p-3 font-mono text-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
              <Badge
                size="sm"
                variant={getVerificationTierMeta(summary.verificationMode, m).tone}
                title={getVerificationTierMeta(summary.verificationMode, m).description}
              >
                {summary.verificationMode === "verified" ? (
                  <ShieldCheck className="size-3" />
                ) : summary.verificationMode === "verified_remote" ? (
                  <Globe className="size-3" />
                ) : summary.verificationMode === "client_attested" ? (
                  <KeyRound className="size-3" />
                ) : (
                  <AlertTriangle className="size-3" />
                )}
                {getVerificationTierMeta(summary.verificationMode, m).label}
              </Badge>

              <Badge size="sm" variant={summary.passing ? "success" : "error"}>
                {summary.kind === "git" ? (
                  <T>
                    exit <Var>{String(summary.testExitCode)}</Var>
                  </T>
                ) : summary.oracleExitCode !== null ? (
                  <T>
                    oracle exit <Var>{String(summary.oracleExitCode)}</Var>
                  </T>
                ) : (
                  <T>artifact attested</T>
                )}
              </Badge>

              <Badge size="sm" variant="outline">
                <T>
                  fence #<Var>{String(summary.leaseToken)}</Var>
                </T>
              </Badge>
            </div>

            <span className="text-muted-foreground tabular-nums">
              {summary.verifiedAt ? (
                <T>
                  verified <Var>{formatIsoTimestampCompact(summary.verifiedAt)}</Var>
                </T>
              ) : (
                <T>
                  recorded <Var>{formatIsoTimestampCompact(summary.createdAt)}</Var>
                </T>
              )}
            </span>
          </div>

          {summary.kind === "git" ? (
            <>
              <div className="grid grid-cols-1 gap-2 rounded-md border border-border/60 bg-background/60 p-2 sm:grid-cols-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <GitBranch className="size-3 shrink-0 text-muted-foreground" />
                  <span className="text-muted-foreground">
                    <T>branch</T>
                  </span>
                  <span className="truncate text-foreground">{summary.branch}</span>
                </div>
                <div className="flex min-w-0 items-center gap-1.5">
                  <Bot className="size-3 shrink-0 text-muted-foreground" />
                  <span className="text-muted-foreground">
                    <T>agent</T>
                  </span>
                  <span className="truncate text-foreground">{summary.agentId}</span>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-muted-foreground">
                  <span className="inline-flex items-center gap-1 uppercase">
                    <GitCommit className="size-3" />
                    <T>
                      Commits (<Var>{String(summary.commitShas.length)}</Var>)
                    </T>
                  </span>
                  <span className="tabular-nums">{summary.diffCompact}</span>
                </div>
                <div className="flex flex-wrap gap-1 tabular-nums">
                  {summary.commitShas.map((sha) => (
                    <Button
                      key={sha}
                      size="micro"
                      variant="outline"
                      onClick={() => handleCopySha(sha)}
                    >
                      <span>{sha.slice(0, 10)}</span>
                      {copiedSha === sha ? (
                        <Check className="size-3 text-success-foreground" />
                      ) : (
                        <Copy className="size-3 text-muted-foreground" />
                      )}
                    </Button>
                  ))}
                </div>
                {summary.diffstat ? (
                  <div className="rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-muted-foreground">
                    {summary.diffstat}
                  </div>
                ) : null}
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-3xs uppercase text-muted-foreground">
                  <T>Test Execution</T>
                </span>
                <div className="rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-foreground">
                  <span className="text-muted-foreground">$ </span>
                  {summary.testCommand}
                </div>
                <pre className="max-h-40 overflow-auto rounded-md border border-border/60 bg-background/60 p-2 text-2xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
                  {summary.testOutputTail.trim().length > 0 ? (
                    summary.testOutputTail
                  ) : (
                    <T>(no output tail captured)</T>
                  )}
                </pre>
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-2">
              {summary.summary.trim().length > 0 ? (
                <p className="rounded-md border border-border/60 bg-background/60 px-2.5 py-2 font-sans text-xs text-foreground">
                  {summary.summary}
                </p>
              ) : null}
              {summary.oracleCommand ? (
                <div className="rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-foreground">
                  <span className="text-muted-foreground">$ </span>
                  {summary.oracleCommand}
                </div>
              ) : null}
              <div className="flex flex-col gap-1">
                {summary.artifacts.map((artifact) => (
                  <div
                    key={artifact.artifact_id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <FileCode2 className="size-3.5 shrink-0 text-primary" />
                      <span className="truncate text-foreground">
                        {artifact.label ?? artifact.storage_path}
                      </span>
                      <Badge size="sm" variant="secondary">
                        {artifact.kind}
                      </Badge>
                    </div>
                    <span className="text-muted-foreground tabular-nums">
                      {formatByteSize(artifact.byte_size)} · {artifact.sha256.slice(0, 10)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
