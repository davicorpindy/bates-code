import type {
  BatesActorContext,
  BatesArtifact,
  BatesBoardMeta,
  BatesCard,
  BatesDecision,
  BatesDepartment,
  BatesDependency,
  BatesEntityType,
  BatesEvent,
  BatesExportHashRecord,
  BatesGroup,
  BatesLease,
  BatesReceipt,
  BatesRelease,
  BatesTaskNote,
} from "@t3tools/contracts/bates";
import {
  formatDisplayId,
  type AskHumanInput,
  type CreateCardInput,
  type CreateGroupInput,
  type CreateReleaseInput,
  type CreateTaskNoteInput,
  type ExportStore,
  type ProposeDecisionInput,
  type ReorderGroupCardsInput,
  type SetYoloModeInput,
  type UpdateCardInput,
  type UpdateDecisionInput,
  type UpdateGroupInput,
  type UpdateReleaseInput,
  type UpsertBoardMetaInput,
  type UpsertDepartmentInput,
} from "./types.ts";

const FIXED_ISO = "2026-12-17T16:00:00.000Z";

export class MemoryExportStore implements ExportStore {
  private boardMeta: BatesBoardMeta | null = null;
  private readonly departments = new Map<string, BatesDepartment>();
  private readonly cards = new Map<string, BatesCard>();
  private readonly dependencies: BatesDependency[] = [];
  private readonly decisions = new Map<string, BatesDecision>();
  private readonly releases = new Map<string, BatesRelease>();
  private readonly artifacts = new Map<string, BatesArtifact>();
  private readonly artifactBytes = new Map<string, Uint8Array>();
  private readonly leases = new Map<string, BatesLease>();
  private readonly receipts: BatesReceipt[] = [];
  private readonly events: BatesEvent[] = [];
  private readonly exportHashes = new Map<string, BatesExportHashRecord>();
  private readonly groups = new Map<string, BatesGroup>();
  private readonly taskNotes = new Map<string, BatesTaskNote[]>();
  private seq = 0;

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(4, "0")}`;
  }

  private recordEvent(
    eventType: BatesEvent["event_type"],
    entityType: BatesEntityType,
    entityId: string,
    actor: BatesActorContext,
    payload: unknown,
  ): void {
    this.seq += 1;
    this.events.push({
      seq: this.seq,
      id: `evt_${String(this.seq)}`,
      event_type: eventType,
      entity_type: entityType,
      entity_id: entityId,
      actor_type: actor.actor_type,
      actor_id: actor.actor_id,
      agent_model: actor.agent_model ?? null,
      session_id: actor.session_id ?? null,
      idempotency_key: null,
      before_json: null,
      after_json: JSON.stringify(payload),
      payload_json: JSON.stringify(payload),
      created_at: FIXED_ISO,
    });
  }

  addArtifactWithData(artifact: BatesArtifact, bytes: Uint8Array): void {
    this.artifacts.set(artifact.id, artifact);
    this.artifactBytes.set(artifact.id, bytes);
  }

  async readArtifactBytes(artifact: BatesArtifact): Promise<Uint8Array | null> {
    return this.artifactBytes.get(artifact.id) ?? null;
  }

  setActiveLease(lease: BatesLease): void {
    this.leases.set(lease.card_id, lease);
  }

  addReceipt(receipt: BatesReceipt): void {
    this.receipts.push(receipt);
  }

  async getBoardMeta(): Promise<BatesBoardMeta | null> {
    return this.boardMeta;
  }

  async upsertBoardMeta(
    input: UpsertBoardMetaInput,
    actor: BatesActorContext,
  ): Promise<{ readonly board_meta: BatesBoardMeta }> {
    const meta: BatesBoardMeta = {
      id: input.id ?? "default",
      name: input.name,
      description: input.description ?? "",
      config_json: input.config_json ?? "{}",
      created_at: this.boardMeta?.created_at ?? FIXED_ISO,
      updated_at: FIXED_ISO,
    };
    this.boardMeta = meta;
    this.recordEvent("board.updated", "board", meta.id, actor, meta);
    return { board_meta: meta };
  }

  async listDepartments(): Promise<ReadonlyArray<BatesDepartment>> {
    return [...this.departments.values()];
  }

  async getDepartment(id: string): Promise<BatesDepartment | null> {
    return this.departments.get(id) ?? null;
  }

  async upsertDepartment(
    input: UpsertDepartmentInput,
    actor: BatesActorContext,
  ): Promise<{ readonly department: BatesDepartment }> {
    const prev = this.departments.get(input.id);
    const department: BatesDepartment = {
      id: input.id,
      name: input.name,
      hue: input.hue,
      wip_limit: input.wip_limit ?? prev?.wip_limit ?? 1,
      model_policy_json: input.model_policy_json ?? prev?.model_policy_json ?? "{}",
      budget_cap_usd: input.budget_cap_usd ?? prev?.budget_cap_usd ?? null,
      room_zone_json: input.room_zone_json ?? prev?.room_zone_json ?? "{}",
      created_at: prev?.created_at ?? FIXED_ISO,
    };
    this.departments.set(department.id, department);
    this.recordEvent("department.upserted", "department", department.id, actor, department);
    return { department };
  }

  async listCards(filter?: {
    readonly group_id?: string | null | undefined;
  }): Promise<ReadonlyArray<BatesCard>> {
    const all = [...this.cards.values()];
    if (filter?.group_id !== undefined) {
      return all.filter((c) => c.group_id === filter.group_id);
    }
    return all;
  }

  async getCard(id: string): Promise<BatesCard | null> {
    return this.cards.get(id) ?? null;
  }

  async getCardOrThrow(id: string): Promise<BatesCard> {
    const card = this.cards.get(id);
    if (!card) throw new Error(`Card not found: ${id}`);
    return card;
  }

  async createCard(
    input: CreateCardInput,
    actor: BatesActorContext,
  ): Promise<{ readonly card: BatesCard }> {
    const id = input.id ?? this.nextId("card");
    let displaySeq = input.display_seq ?? null;
    let displayId = input.display_id ?? null;
    if (input.group_id) {
      const grp = this.groups.get(input.group_id);
      if (grp) {
        if (displaySeq === null) {
          displaySeq = grp.next_seq;
        }
        if (displayId === null) {
          displayId = formatDisplayId(grp.prefix, displaySeq);
        }
        const nextSeq = Math.max(grp.next_seq, displaySeq + 1);
        this.groups.set(grp.id, { ...grp, next_seq: nextSeq, updated_at: FIXED_ISO });
      }
    }

    const column = input.column ?? "backlog";
    const card: BatesCard = {
      id,
      title: input.title,
      description: input.description ?? "",
      column,
      priority: input.priority ?? "P2",
      rank: input.rank ?? "a0",
      department: input.department ?? null,
      repo: input.repo ?? null,
      branch: input.branch ?? null,
      worktree_path: input.worktree_path ?? null,
      pr_url: input.pr_url ?? null,
      target_release: input.target_release ?? null,
      semver_bump: input.semver_bump ?? "none",
      version: 1,
      reclaim_count: 0,
      max_reclaims: input.max_reclaims ?? 3,
      tags: [...(input.tags ?? [])],
      metadata_json: input.metadata_json ?? "{}",
      ...(input.requires_approval !== undefined
        ? { requires_approval: input.requires_approval }
        : {}),
      ...(input.group_id !== undefined ? { group_id: input.group_id } : {}),
      ...(displaySeq !== null ? { display_seq: displaySeq } : {}),
      ...(displayId !== null ? { display_id: displayId } : {}),
      ...(input.started_by !== undefined ? { started_by: input.started_by } : {}),
      ...(input.manual_order !== undefined ? { manual_order: input.manual_order } : {}),
      ...(input.yolo_mode !== undefined ? { yolo_mode: input.yolo_mode } : {}),
      created_at: FIXED_ISO,
      updated_at: FIXED_ISO,
    };
    this.cards.set(card.id, card);
    this.recordEvent("card.created", "card", card.id, actor, card);
    return { card };
  }

  async proposeTask(
    input: CreateCardInput,
    actor: BatesActorContext,
  ): Promise<{ readonly card: BatesCard }> {
    return this.createCard({ ...input, column: "backlog" }, actor);
  }

  async updateCard(
    input: UpdateCardInput,
    actor: BatesActorContext,
  ): Promise<{ readonly card: BatesCard }> {
    const prev = await this.getCardOrThrow(input.id);
    if (prev.version !== input.expected_version) {
      throw new Error(`Version conflict for ${input.id}`);
    }
    const card: BatesCard = {
      ...prev,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.column !== undefined ? { column: input.column } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.rank !== undefined ? { rank: input.rank } : {}),
      ...(input.department !== undefined ? { department: input.department } : {}),
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      ...(input.worktree_path !== undefined ? { worktree_path: input.worktree_path } : {}),
      ...(input.pr_url !== undefined ? { pr_url: input.pr_url } : {}),
      ...(input.target_release !== undefined ? { target_release: input.target_release } : {}),
      ...(input.semver_bump !== undefined ? { semver_bump: input.semver_bump } : {}),
      ...(input.max_reclaims !== undefined ? { max_reclaims: input.max_reclaims } : {}),
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
      ...(input.metadata_json !== undefined ? { metadata_json: input.metadata_json } : {}),
      ...(input.requires_approval !== undefined
        ? { requires_approval: input.requires_approval }
        : {}),
      ...(input.group_id !== undefined ? { group_id: input.group_id } : {}),
      ...(input.started_by !== undefined ? { started_by: input.started_by } : {}),
      ...(input.manual_order !== undefined ? { manual_order: input.manual_order } : {}),
      version: prev.version + 1,
      updated_at: FIXED_ISO,
    };
    this.cards.set(card.id, card);
    this.recordEvent("card.updated", "card", card.id, actor, card);
    return { card };
  }

  async listDependencies(): Promise<ReadonlyArray<BatesDependency>> {
    return [...this.dependencies];
  }

  async addDependency(
    edge: { readonly card_id: string; readonly depends_on_id: string },
    actor: BatesActorContext,
  ): Promise<BatesDependency> {
    const dep: BatesDependency = {
      card_id: edge.card_id,
      depends_on_id: edge.depends_on_id,
      created_at: FIXED_ISO,
    };
    this.dependencies.push(dep);
    this.recordEvent("dependency.added", "dependency", edge.card_id, actor, dep);
    return dep;
  }

  async removeDependency(
    cardId: string,
    dependsOnId: string,
    actor: BatesActorContext,
  ): Promise<{ readonly removed: boolean }> {
    const idx = this.dependencies.findIndex(
      (d) => d.card_id === cardId && d.depends_on_id === dependsOnId,
    );
    if (idx === -1) return { removed: false };
    this.dependencies.splice(idx, 1);
    this.recordEvent("dependency.removed", "dependency", cardId, actor, {
      card_id: cardId,
      depends_on_id: dependsOnId,
    });
    return { removed: true };
  }

  async listDecisions(): Promise<ReadonlyArray<BatesDecision>> {
    return [...this.decisions.values()];
  }

  async getDecision(id: string): Promise<BatesDecision | null> {
    return this.decisions.get(id) ?? null;
  }

  async proposeDecision(
    input: ProposeDecisionInput,
    actor: BatesActorContext,
  ): Promise<{ readonly decision: BatesDecision }> {
    const id = input.id ?? this.nextId("dec");
    const decision: BatesDecision = {
      id,
      title: input.title,
      rationale: input.rationale,
      scope: input.scope,
      scope_target: input.scope_target ?? null,
      rule_kind: input.rule_kind,
      rule_key: input.rule_key,
      rule_value: input.rule_value,
      status: "proposed",
      conflicts_with_id: null,
      review_after: input.review_after ?? null,
      source_hash: input.source_hash ?? null,
      proposed_by_actor_type: actor.actor_type,
      proposed_by_actor_id: actor.actor_id,
      approved_by: null,
      approved_at: null,
      version: 1,
      created_at: FIXED_ISO,
      updated_at: FIXED_ISO,
    };
    this.decisions.set(decision.id, decision);
    this.recordEvent("decision.proposed", "decision", decision.id, actor, decision);
    return { decision };
  }

  async updateDecision(
    input: UpdateDecisionInput,
    actor: BatesActorContext,
  ): Promise<{ readonly decision: BatesDecision }> {
    const prev = this.decisions.get(input.id);
    if (!prev) throw new Error(`Decision not found: ${input.id}`);
    const decision: BatesDecision = {
      ...prev,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.conflicts_with_id !== undefined
        ? { conflicts_with_id: input.conflicts_with_id }
        : {}),
      ...(input.review_after !== undefined ? { review_after: input.review_after } : {}),
      ...(input.source_hash !== undefined ? { source_hash: input.source_hash } : {}),
      ...(input.approved_by !== undefined ? { approved_by: input.approved_by } : {}),
      ...(input.approved_at !== undefined ? { approved_at: input.approved_at } : {}),
      version: prev.version + 1,
      updated_at: FIXED_ISO,
    };
    this.decisions.set(decision.id, decision);
    this.recordEvent("decision.approved", "decision", decision.id, actor, decision);
    return { decision };
  }

  async listReleases(): Promise<ReadonlyArray<BatesRelease>> {
    return [...this.releases.values()];
  }

  async getRelease(id: string): Promise<BatesRelease | null> {
    return this.releases.get(id) ?? null;
  }

  async createRelease(
    input: CreateReleaseInput,
    actor: BatesActorContext,
  ): Promise<{ readonly release: BatesRelease }> {
    const id = input.id ?? this.nextId("rel");
    const release: BatesRelease = {
      id,
      version: input.version,
      bump: input.bump,
      theme: input.theme ?? "",
      status: input.status ?? "planned",
      changelog_md: input.changelog_md ?? "",
      confirmed_by: input.confirmed_by ?? null,
      confirmed_at: input.confirmed_at ?? null,
      tag_name: input.tag_name ?? null,
      created_at: FIXED_ISO,
      updated_at: FIXED_ISO,
    };
    this.releases.set(release.id, release);
    this.recordEvent("release.created", "release", release.id, actor, release);
    return { release };
  }

  async updateRelease(
    input: UpdateReleaseInput,
    actor: BatesActorContext,
  ): Promise<{ readonly release: BatesRelease }> {
    const prev = this.releases.get(input.id);
    if (!prev) throw new Error(`Release not found: ${input.id}`);
    const release: BatesRelease = {
      ...prev,
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.bump !== undefined ? { bump: input.bump } : {}),
      ...(input.theme !== undefined ? { theme: input.theme } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.changelog_md !== undefined ? { changelog_md: input.changelog_md } : {}),
      ...(input.confirmed_by !== undefined ? { confirmed_by: input.confirmed_by } : {}),
      ...(input.confirmed_at !== undefined ? { confirmed_at: input.confirmed_at } : {}),
      ...(input.tag_name !== undefined ? { tag_name: input.tag_name } : {}),
      updated_at: FIXED_ISO,
    };
    this.releases.set(release.id, release);
    this.recordEvent("release.proposed", "release", release.id, actor, release);
    return { release };
  }

  async listArtifacts(): Promise<ReadonlyArray<BatesArtifact>> {
    return [...this.artifacts.values()];
  }

  async getArtifact(id: string): Promise<BatesArtifact | null> {
    return this.artifacts.get(id) ?? null;
  }

  async getActiveLease(cardId: string): Promise<BatesLease | null> {
    return this.leases.get(cardId) ?? null;
  }

  async listReceipts(cardId?: string): Promise<ReadonlyArray<BatesReceipt>> {
    if (cardId !== undefined) {
      return this.receipts.filter((r) => r.card_id === cardId);
    }
    return [...this.receipts];
  }

  async listEvents(filter?: {
    readonly entity_type?: BatesEntityType | undefined;
    readonly event_type?: string | undefined;
  }): Promise<ReadonlyArray<BatesEvent>> {
    return this.events.filter((e) => {
      if (filter?.entity_type && e.entity_type !== filter.entity_type) return false;
      if (filter?.event_type && e.event_type !== filter.event_type) return false;
      return true;
    });
  }

  async getExportHash(relPath: string): Promise<BatesExportHashRecord | null> {
    return this.exportHashes.get(relPath) ?? null;
  }

  async setExportHash(record: BatesExportHashRecord): Promise<void> {
    this.exportHashes.set(record.rel_path, record);
  }

  async deleteExportHash(relPath: string): Promise<void> {
    this.exportHashes.delete(relPath);
  }

  async listGroups(): Promise<ReadonlyArray<BatesGroup>> {
    return [...this.groups.values()];
  }

  async getGroup(id: string): Promise<BatesGroup | null> {
    return this.groups.get(id) ?? null;
  }

  async createGroup(
    input: CreateGroupInput,
    actor: BatesActorContext,
  ): Promise<{ readonly group: BatesGroup }> {
    const id = input.id ?? this.nextId("grp");
    const group: BatesGroup = {
      id,
      name: input.name,
      prefix: input.prefix.toUpperCase(),
      color: input.color ?? null,
      position: input.position ?? this.groups.size,
      next_seq: 1,
      created_at: FIXED_ISO,
      updated_at: FIXED_ISO,
    };
    this.groups.set(group.id, group);
    this.recordEvent("group.created", "group", group.id, actor, group);
    return { group };
  }

  async updateGroup(
    input: UpdateGroupInput,
    actor: BatesActorContext,
  ): Promise<{ readonly group: BatesGroup }> {
    const prev = this.groups.get(input.id);
    if (!prev) throw new Error(`Group not found: ${input.id}`);
    const group: BatesGroup = {
      ...prev,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.position !== undefined ? { position: input.position } : {}),
      updated_at: FIXED_ISO,
    };
    this.groups.set(group.id, group);
    this.recordEvent("group.updated", "group", group.id, actor, group);
    return { group };
  }

  async reorderGroupCards(input: ReorderGroupCardsInput): Promise<void> {
    input.card_ids.forEach((cardId, idx) => {
      const card = this.cards.get(cardId);
      if (card) {
        this.cards.set(cardId, { ...card, manual_order: idx });
      }
    });
  }

  async listTaskNotes(cardId: string): Promise<ReadonlyArray<BatesTaskNote>> {
    return [...(this.taskNotes.get(cardId) ?? [])];
  }

  async createTaskNote(
    input: CreateTaskNoteInput,
    actor: BatesActorContext,
  ): Promise<{ readonly note: BatesTaskNote }> {
    const note: BatesTaskNote = {
      id: this.nextId("note"),
      card_id: input.card_id,
      author_type: actor.actor_type,
      author_id: actor.actor_id,
      kind: input.kind ?? "note",
      body: input.body,
      attachment_ids: [...(input.attachment_ids ?? [])],
      created_at: FIXED_ISO,
      edited_at: null,
    };
    const list = this.taskNotes.get(input.card_id) ?? [];
    list.push(note);
    this.taskNotes.set(input.card_id, list);
    this.recordEvent("task_note.created", "task_note", note.id, actor, note);
    return { note };
  }

  async askHuman(
    input: AskHumanInput,
    actor: BatesActorContext,
  ): Promise<{ readonly note: BatesTaskNote; readonly card: BatesCard }> {
    const created = await this.createTaskNote(
      { card_id: input.card_id, kind: "question", body: input.question },
      actor,
    );
    const prev = await this.getCardOrThrow(input.card_id);
    const card: BatesCard = {
      ...prev,
      waiting_for_human: true,
      question_text: input.question,
      asked_at: FIXED_ISO,
      asked_by: input.asked_by ?? actor.actor_id,
    };
    this.cards.set(card.id, card);
    return { note: created.note, card };
  }

  async setYoloMode(input: SetYoloModeInput): Promise<void> {
    const prev = await this.getCardOrThrow(input.card_id);
    this.cards.set(prev.id, { ...prev, yolo_mode: input.yolo_mode });
  }

  preserveImportedCardMetadata(
    cardId: string,
    fields: {
      readonly createdAt?: string | undefined;
      readonly startedAt?: string | null | undefined;
      readonly startedBy?: string | null | undefined;
      readonly waitingForHuman?: boolean | undefined;
      readonly questionText?: string | null | undefined;
      readonly askedAt?: string | null | undefined;
      readonly askedBy?: string | null | undefined;
    },
  ): void {
    const prev = this.cards.get(cardId);
    if (!prev) return;
    this.cards.set(cardId, {
      ...prev,
      ...(fields.createdAt !== undefined ? { created_at: fields.createdAt } : {}),
      ...(fields.startedAt !== undefined ? { started_at: fields.startedAt } : {}),
      ...(fields.startedBy !== undefined ? { started_by: fields.startedBy } : {}),
      ...(fields.waitingForHuman !== undefined
        ? { waiting_for_human: fields.waitingForHuman }
        : {}),
      ...(fields.questionText !== undefined ? { question_text: fields.questionText } : {}),
      ...(fields.askedAt !== undefined ? { asked_at: fields.askedAt } : {}),
      ...(fields.askedBy !== undefined ? { asked_by: fields.askedBy } : {}),
    });
  }

  preserveImportedNoteMetadata(
    noteId: string,
    fields: { readonly at: string; readonly by: string; readonly edited?: string | undefined },
  ): void {
    for (const [cardId, notes] of this.taskNotes.entries()) {
      const idx = notes.findIndex((n) => n.id === noteId);
      if (idx !== -1) {
        const prev = notes[idx]!;
        notes[idx] = {
          ...prev,
          author_type: fields.by === "human" || fields.by === "operator" ? "user" : "agent",
          author_id: fields.by,
          created_at: fields.at,
          edited_at: fields.edited ?? null,
        };
        this.taskNotes.set(cardId, notes);
        break;
      }
    }
  }
}
