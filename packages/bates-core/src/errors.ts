import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  entityType: Schema.String,
  entityId: Schema.String,
  detail: Schema.String,
}) {
  readonly code = "NOT_FOUND" as const;
  readonly statusCode = 404 as const;
  override get message(): string {
    return this.detail;
  }
}

export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", {
  reason: Schema.Literals([
    "version_conflict",
    "already_claimed",
    "lease_superseded",
    "duplicate_prefix",
    "conflict",
  ]),
  cardId: Schema.optional(Schema.String),
  expectedVersion: Schema.optional(Schema.Int),
  actualVersion: Schema.optional(Schema.Int),
  leaseToken: Schema.optional(Schema.Int),
  activeLeaseToken: Schema.optional(Schema.Int),
  detail: Schema.String,
}) {
  get code(): "VERSION_CONFLICT" | "ALREADY_CLAIMED" | "LEASE_SUPERSEDED" | "CONFLICT" {
    switch (this.reason) {
      case "version_conflict":
        return "VERSION_CONFLICT";
      case "already_claimed":
        return "ALREADY_CLAIMED";
      case "lease_superseded":
        return "LEASE_SUPERSEDED";
      default:
        return "CONFLICT";
    }
  }
  get statusCode(): 409 | 412 {
    return this.reason === "version_conflict" ? 412 : 409;
  }
  override get message(): string {
    return this.detail;
  }
}

export class LeaseExpired extends Schema.TaggedError<LeaseExpired>()("LeaseExpired", {
  cardId: Schema.String,
  leaseToken: Schema.Int,
  expiredAt: Schema.optional(Schema.String),
  detail: Schema.String,
}) {
  readonly code = "LEASE_EXPIRED" as const;
  readonly statusCode = 409 as const;
  override get message(): string {
    return this.detail;
  }
}

export class DeadLettered extends Schema.TaggedError<DeadLettered>()("DeadLettered", {
  cardId: Schema.String,
  reclaimCount: Schema.Int,
  maxReclaims: Schema.Int,
  detail: Schema.String,
}) {
  readonly code = "DEAD_LETTERED" as const;
  readonly statusCode = 409 as const;
  override get message(): string {
    return this.detail;
  }
}

export class CycleDetected extends Schema.TaggedError<CycleDetected>()("CycleDetected", {
  cardId: Schema.String,
  dependsOnId: Schema.optional(Schema.String),
  cycleNodes: Schema.optional(Schema.Array(Schema.String)),
  detail: Schema.String,
}) {
  readonly code = "DAG_CYCLE" as const;
  readonly statusCode = 422 as const;
  override get message(): string {
    return this.detail;
  }
}

export class CardUpdatedAckRequired extends Schema.TaggedError<CardUpdatedAckRequired>()(
  "CardUpdatedAckRequired",
  {
    cardId: Schema.String,
    cardVersion: Schema.Int,
    unreadCommentCount: Schema.Int,
    detail: Schema.String,
  },
) {
  readonly code = "CARD_UPDATED_ACK_REQUIRED" as const;
  readonly statusCode = 412 as const;
  override get message(): string {
    return this.detail;
  }
}

export class DecisionApprovalRequired extends Schema.TaggedError<DecisionApprovalRequired>()(
  "DecisionApprovalRequired",
  {
    cardId: Schema.String,
    pendingDecisionIds: Schema.Array(Schema.String),
    detail: Schema.String,
  },
) {
  readonly code = "DECISION_APPROVAL_REQUIRED" as const;
  readonly statusCode = 412 as const;
  override get message(): string {
    return this.detail;
  }
}

export class WipLimitExceeded extends Schema.TaggedError<WipLimitExceeded>()("WipLimitExceeded", {
  scope: Schema.Literals(["agent", "department"]),
  targetId: Schema.String,
  current: Schema.Int,
  limit: Schema.Int,
  detail: Schema.String,
}) {
  readonly code = "WIP_LIMIT_EXCEEDED" as const;
  readonly statusCode = 409 as const;
  override get message(): string {
    return this.detail;
  }
}

export class PolicyViolation extends Schema.TaggedError<PolicyViolation>()("PolicyViolation", {
  reason: Schema.Literals([
    "policy_denied",
    "policy_violation",
    "receipt_required",
    "receipt_invalid",
    "validation_error",
  ]),
  cardId: Schema.optional(Schema.String),
  detail: Schema.String,
}) {
  get code():
    | "POLICY_DENIED"
    | "POLICY_VIOLATION"
    | "RECEIPT_REQUIRED"
    | "RECEIPT_INVALID"
    | "VALIDATION_ERROR" {
    switch (this.reason) {
      case "policy_denied":
        return "POLICY_DENIED";
      case "policy_violation":
        return "POLICY_VIOLATION";
      case "receipt_required":
        return "RECEIPT_REQUIRED";
      case "receipt_invalid":
        return "RECEIPT_INVALID";
      case "validation_error":
        return "VALIDATION_ERROR";
    }
  }
  get statusCode(): 400 | 403 | 422 {
    switch (this.reason) {
      case "validation_error":
        return 400;
      case "policy_denied":
      case "policy_violation":
        return 403;
      case "receipt_required":
      case "receipt_invalid":
        return 422;
    }
  }
  override get message(): string {
    return this.detail;
  }
}

export class BatesSqlError extends Schema.TaggedError<BatesSqlError>()("BatesSqlError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  readonly code = "SQL_ERROR" as const;
  readonly statusCode = 500 as const;
  override get message(): string {
    return this.detail === undefined
      ? `SQL error in ${this.operation}`
      : `SQL error in ${this.operation}: ${this.detail}`;
  }
}

export type BatesDomainError =
  | NotFound
  | Conflict
  | LeaseExpired
  | DeadLettered
  | CycleDetected
  | CardUpdatedAckRequired
  | DecisionApprovalRequired
  | WipLimitExceeded
  | PolicyViolation;

export type BatesError = BatesDomainError | BatesSqlError;

function extractSqliteDetail(cause: unknown): string | undefined {
  let cursor = cause;
  for (let depth = 0; depth < 4 && Predicate.isObject(cursor); depth += 1) {
    if ("errcode" in cursor && typeof cursor.errcode === "number" && "errstr" in cursor) {
      return `SQLITE(${cursor.errcode}) ${String(cursor.errstr)}`;
    }
    if ("message" in cursor && typeof cursor.message === "string" && depth === 0) {
      return cursor.message;
    }
    cursor = "cause" in cursor ? cursor.cause : undefined;
  }
  return undefined;
}

export function toBatesSqlError(operation: string) {
  return (cause: unknown): BatesSqlError => {
    const detail = extractSqliteDetail(cause);
    return new BatesSqlError({
      operation,
      ...(detail === undefined ? {} : { detail }),
      cause,
    });
  };
}
