// oxlint-disable-next-line effecttsgo/node-builtin-import -- computes SHA-256 digests for ArtifactReceipt test
import * as NodeCrypto from "node:crypto";

import type { BatesActorContext } from "@t3tools/contracts/bates";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { BatesStore } from "./batesStore.ts";
import { applyBatesMigrations } from "./migrations.ts";

const USER_ACTOR: BatesActorContext = {
  actor_type: "user",
  actor_id: "walter",
};

const agentActor = (
  id: string,
  sessionId = "sess-1",
  role: "pm" | "subagent" = "subagent",
): BatesActorContext => ({
  actor_type: "agent",
  actor_id: id,
  session_id: sessionId,
  role,
  harness: "antigravity",
  agent_model: "flash",
});

function createStoreLayer(nowRef?: { currentMs: number }) {
  const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrationLayer = Layer.effectDiscard(applyBatesMigrations()).pipe(Layer.provide(sqlLayer));
  const storeLayer = BatesStore.make(
    nowRef
      ? {
          now: () => DateTime.toDate(DateTime.makeUnsafe(nowRef.currentMs)),
        }
      : undefined,
  ).pipe(Layer.provide(sqlLayer));
  return Layer.mergeAll(sqlLayer, migrationLayer, storeLayer);
}

describe("BatesStore", () => {
  it.effect(
    "creates groups with deterministic display IDs and enforces DAG cycles + nextTask frontier",
    () =>
      Effect.gen(function* () {
        const store = yield* BatesStore;
        const { group } = yield* store.createGroup({ name: "Core", prefix: "CORE" }, USER_ACTOR);
        expect(group.prefix).toBe("CORE");

        const { card: c1 } = yield* store.createCard(
          { id: "c1", title: "Root", column: "ready", priority: "P1", group_id: group.id },
          USER_ACTOR,
        );
        expect(c1.display_id).toBe("CORE-01");

        const { card: c2 } = yield* store.createCard(
          {
            id: "c2",
            title: "Child",
            column: "ready",
            priority: "P0",
            group_id: group.id,
            depends_on: ["c1"],
          },
          USER_ACTOR,
        );
        expect(c2.display_id).toBe("CORE-02");

        // Cycle detection rejects c1 -> c2 since c2 -> c1 exists
        const cycleErr = yield* store
          .addDependency({ card_id: "c1", depends_on_id: "c2" }, USER_ACTOR)
          .pipe(Effect.flip);
        expect(cycleErr._tag).toBe("CycleDetected");

        // Frontier excludes c2 while c1 is not done
        const frontier = yield* store.nextTask({ agent_id: "coder-1" });
        expect(frontier.candidates.map((c) => c.id)).toEqual(["c1"]);
      }).pipe(Effect.provide(createStoreLayer())),
  );

  it.effect(
    "enforces atomic CAS claimCard under concurrent races with monotonic lease_token fencing",
    () =>
      Effect.gen(function* () {
        const store = yield* BatesStore;
        yield* store.createCard({ id: "race_card", title: "Race", column: "ready" }, USER_ACTOR);

        const results = yield* Effect.forEach(
          Array.from({ length: 8 }, (_, idx) => idx + 1),
          (n) =>
            Effect.exit(
              store.claimCard(
                { card_id: "race_card", agent_id: `agent-${n}`, session_id: `sess-${n}` },
                agentActor(`agent-${n}`, `sess-${n}`),
              ),
            ),
          { concurrency: "unbounded" },
        );

        const successes = results.filter(Exit.isSuccess);
        const failures = results.filter(Exit.isFailure);
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(7);

        const winner = successes[0]!.value;
        expect(winner.lease_token).toBe(1);
      }).pipe(Effect.provide(createStoreLayer())),
  );

  it.effect(
    "rejects stale lease tokens after expiry + re-claim and dead-letters after max_reclaims",
    () => {
      const clock = { currentMs: Date.parse("2026-12-17T10:00:00.000Z") };
      return Effect.gen(function* () {
        const store = yield* BatesStore;
        yield* store.createCard(
          { id: "dlq_card", title: "Dead letter", column: "ready", max_reclaims: 2 },
          USER_ACTOR,
        );

        const claim1 = yield* store.claimCard(
          { card_id: "dlq_card", agent_id: "agent-a", session_id: "s-a", lease_ttl_seconds: 60 },
          agentActor("agent-a", "s-a"),
        );
        expect(claim1.lease_token).toBe(1);

        // Advance past TTL -> sweeps to ready (reclaim_count = 1)
        clock.currentMs += 120_000;
        const sweep1 = yield* store.sweepExpiredLeases();
        expect(sweep1.requeued_card_ids).toEqual(["dlq_card"]);

        // Agent B claims -> gets lease_token 2
        const claim2 = yield* store.claimCard(
          { card_id: "dlq_card", agent_id: "agent-b", session_id: "s-b", lease_ttl_seconds: 60 },
          agentActor("agent-b", "s-b"),
        );
        expect(claim2.lease_token).toBe(2);

        // Stale agent A token 1 must be rejected as LEASE_SUPERSEDED
        const staleErr = yield* store
          .heartbeat(
            { card_id: "dlq_card", agent_id: "agent-a", session_id: "s-a", lease_token: 1 },
            agentActor("agent-a", "s-a"),
          )
          .pipe(Effect.flip);
        expect(staleErr._tag).toBe("Conflict");
        if (staleErr._tag === "Conflict") {
          expect(staleErr.code).toBe("LEASE_SUPERSEDED");
        }

        // Advance past 2nd TTL -> max_reclaims (2) reached -> dead-lettered to blocked
        clock.currentMs += 120_000;
        const sweep2 = yield* store.sweepExpiredLeases();
        expect(sweep2.dead_lettered_card_ids).toEqual(["dlq_card"]);

        const deadErr = yield* store
          .claimCard(
            { card_id: "dlq_card", agent_id: "agent-c", session_id: "s-c" },
            agentActor("agent-c", "s-c"),
          )
          .pipe(Effect.flip);
        expect(deadErr._tag).toBe("DeadLettered");
        expect(deadErr.code).toBe("DEAD_LETTERED");
      }).pipe(Effect.provide(createStoreLayer(clock)));
    },
  );

  it.effect(
    "enforces two-way inbox CARD_UPDATED_ACK_REQUIRED gate and tracks work segments",
    () => {
      const clock = { currentMs: Date.parse("2026-12-17T10:00:00.000Z") };
      return Effect.gen(function* () {
        const store = yield* BatesStore;
        yield* store.createCard(
          { id: "inbox_card", title: "Initial", column: "ready" },
          USER_ACTOR,
        );

        const claim = yield* store.claimCard(
          { card_id: "inbox_card", agent_id: "coder-1", session_id: "s-1" },
          agentActor("coder-1", "s-1"),
        );

        clock.currentMs += 10_000;
        yield* store.postProgress(
          {
            card_id: "inbox_card",
            agent_id: "coder-1",
            session_id: "s-1",
            lease_token: claim.lease_token,
            summary: "Waiting for clarification",
            work_state: "waiting_for_input",
          },
          agentActor("coder-1", "s-1"),
        );

        // Operator edits card and adds comment while agent holds lease
        clock.currentMs += 5_000;
        const { card: edited } = yield* store.updateCard(
          { id: "inbox_card", expected_version: claim.version, title: "Updated Title" },
          USER_ACTOR,
        );
        const comment = yield* store.commentOnCard(
          { card_id: "inbox_card", body: "Please include error tests", kind: "note" },
          USER_ACTOR,
        );

        // Heartbeat surfaces edit + unread human comment in inbox
        const hb = yield* store.heartbeat(
          {
            card_id: "inbox_card",
            agent_id: "coder-1",
            session_id: "s-1",
            lease_token: claim.lease_token,
            work_state: "working",
          },
          agentActor("coder-1", "s-1"),
        );
        expect(hb.inbox.card_edited_since_claim).toBe(true);
        expect(hb.inbox.updated_title).toBe("Updated Title");
        expect(hb.inbox.unread_human_comments).toHaveLength(1);

        // Submitting for review without ack_card_version fails with CardUpdatedAckRequired
        const ackErr = yield* store
          .requestReview(
            {
              card_id: "inbox_card",
              agent_id: "coder-1",
              session_id: "s-1",
              lease_token: claim.lease_token,
            },
            agentActor("coder-1", "s-1"),
          )
          .pipe(Effect.flip);
        expect(ackErr._tag).toBe("CardUpdatedAckRequired");

        // Submitting with matching ack_card_version + last_seen_seq succeeds
        const rev = yield* store.requestReview(
          {
            card_id: "inbox_card",
            agent_id: "coder-1",
            session_id: "s-1",
            lease_token: claim.lease_token,
            summary: "Ready for review",
            ack_card_version: edited.version,
            last_seen_seq: comment.event_seq,
          },
          agentActor("coder-1", "s-1"),
        );
        expect(rev.column).toBe("review");

        const metrics = yield* store.getWorkMetrics("inbox_card");
        expect(metrics.cards[0]!.active_work_ms).toBe(10_000);
        expect(metrics.cards[0]!.waiting_input_ms).toBe(5_000);
      }).pipe(Effect.provide(createStoreLayer(clock)));
    },
  );

  it.effect(
    "enforces decision gate, department/agent WIP limits, releaseLease, and receipt completion",
    () =>
      Effect.gen(function* () {
        const store = yield* BatesStore;
        yield* store.upsertDepartment({ id: "core", name: "Core", wip_limit: 1 }, USER_ACTOR);
        yield* store.createCard(
          { id: "c_a", title: "A", column: "ready", department: "core", requires_approval: true },
          USER_ACTOR,
        );
        yield* store.createCard(
          { id: "c_b", title: "B", column: "ready", department: "core" },
          USER_ACTOR,
        );

        // Pending global decision blocks claiming
        const dec = yield* store.proposeDecision(
          {
            title: "Require tests",
            scope: "global",
            rule_kind: "policy",
            rule_key: "tests",
            rule_value: "required",
          },
          USER_ACTOR,
        );
        const decErr = yield* store
          .claimCard({ card_id: "c_a", agent_id: "a1", session_id: "s1" }, agentActor("a1", "s1"))
          .pipe(Effect.flip);
        expect(decErr._tag).toBe("DecisionApprovalRequired");

        yield* store.approveDecision(dec.id, USER_ACTOR);

        // Agent a1 claims c_a -> department core now at capacity (1/1)
        const claimA = yield* store.claimCard(
          { card_id: "c_a", agent_id: "a1", session_id: "s1" },
          agentActor("a1", "s1"),
        );
        expect(claimA.lease_token).toBe(1);
        const caps = yield* store.listDepartmentCapacities();
        expect(caps[0]!.active_count).toBe(1);
        expect(caps[0]!.at_capacity).toBe(true);

        // Agent a1 cannot claim a second card (agent WIP limit = 1)
        yield* store.createCard({ id: "c_other", title: "Other", column: "ready" }, USER_ACTOR);
        const agentWipErr = yield* store
          .claimCard(
            { card_id: "c_other", agent_id: "a1", session_id: "s1" },
            agentActor("a1", "s1"),
          )
          .pipe(Effect.flip);
        expect(agentWipErr._tag).toBe("WipLimitExceeded");
        if (agentWipErr._tag === "WipLimitExceeded") {
          expect(agentWipErr.scope).toBe("agent");
        }

        // Agent a2 cannot claim c_b due to department WIP limit
        const deptWipErr = yield* store
          .claimCard({ card_id: "c_b", agent_id: "a2", session_id: "s2" }, agentActor("a2", "s2"))
          .pipe(Effect.flip);
        expect(deptWipErr._tag).toBe("WipLimitExceeded");

        // Non-PM force release is denied; PM force release succeeds
        const nonPmErr = yield* store
          .releaseLease(
            { card_id: "c_a", agent_id: "a2", session_id: "s2", force: true },
            agentActor("a2", "s2", "subagent"),
          )
          .pipe(Effect.flip);
        expect(nonPmErr._tag).toBe("PolicyViolation");

        const released = yield* store.releaseLease(
          { card_id: "c_a", agent_id: "pm", session_id: "spm", force: true },
          agentActor("pm", "spm", "pm"),
        );
        expect(released.column).toBe("ready");

        // Re-claim, requestReview, approve, and complete with ArtifactReceipt
        const claimA2 = yield* store.claimCard(
          { card_id: "c_a", agent_id: "a1", session_id: "s1b" },
          agentActor("a1", "s1b"),
        );
        const rev = yield* store.requestReview(
          {
            card_id: "c_a",
            agent_id: "a1",
            session_id: "s1b",
            lease_token: claimA2.lease_token,
            summary: "Done",
          },
          agentActor("a1", "s1b"),
        );
        yield* store.reviewCard(
          { card_id: "c_a", decision: "approve", note: "LGTM", expected_version: rev.version },
          USER_ACTOR,
        );

        const sha = NodeCrypto.createHash("sha256").update("summary").digest("hex");
        const art = yield* store.createArtifact(
          {
            card_id: "c_a",
            agent_id: "a1",
            kind: "report",
            mime_type: "text/markdown",
            sha256: sha,
            byte_size: 7,
            storage_path: "summary.md",
          },
          agentActor("a1", "s1b"),
        );

        const done = yield* store.completeCard(
          {
            card_id: "c_a",
            agent_id: "a1",
            session_id: "s1b",
            lease_token: claimA2.lease_token,
            ack_card_version: rev.version + 1,
            receipt: {
              artifact_ids: [art.id],
              artifacts: [
                {
                  artifact_id: art.id,
                  kind: "report",
                  mime_type: "text/markdown",
                  sha256: sha,
                  byte_size: 7,
                  storage_path: "summary.md",
                  label: null,
                },
              ],
              summary: "Approved deliverable",
            },
          },
          agentActor("a1", "s1b"),
        );
        expect(done.column).toBe("done");
        expect(done.lease_status).toBe("completed");
      }).pipe(Effect.provide(createStoreLayer())),
  );
});
