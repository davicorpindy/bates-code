import type {
  BatesActorContext,
  BatesCard,
  BatesEvent,
  BatesReceipt,
  BatesRelease,
  BatesReleaseBump,
  BatesReleaseStatus,
} from "@t3tools/contracts/bates";
import * as Schema from "effect/Schema";

export const BatesReleaseErrorCodeSchema = Schema.Literals([
  "VALIDATION_ERROR",
  "VERSION_CONFLICT",
  "POLICY_DENIED",
  "NOT_FOUND",
]);
export type BatesReleaseErrorCode = typeof BatesReleaseErrorCodeSchema.Type;

export class BatesReleaseError extends Schema.TaggedError<BatesReleaseError>()(
  "BatesReleaseError",
  {
    code: BatesReleaseErrorCodeSchema,
    reason: Schema.String,
    details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const isReleaseError = Schema.is(BatesReleaseError);

export function isBatesReleaseError(error: unknown): error is BatesReleaseError {
  return isReleaseError(error);
}

export function releaseValidationError(
  reason: string,
  details?: Record<string, unknown>,
): BatesReleaseError {
  return new BatesReleaseError({
    code: "VALIDATION_ERROR",
    reason,
    ...(details !== undefined ? { details } : {}),
  });
}

export function releaseVersionConflictError(
  reason: string,
  details?: Record<string, unknown>,
): BatesReleaseError {
  return new BatesReleaseError({
    code: "VERSION_CONFLICT",
    reason,
    ...(details !== undefined ? { details } : {}),
  });
}

export function releasePolicyDeniedError(
  reason: string,
  details?: Record<string, unknown>,
): BatesReleaseError {
  return new BatesReleaseError({
    code: "POLICY_DENIED",
    reason,
    ...(details !== undefined ? { details } : {}),
  });
}

export function releaseNotFoundError(
  reason: string,
  details?: Record<string, unknown>,
): BatesReleaseError {
  return new BatesReleaseError({
    code: "NOT_FOUND",
    reason,
    ...(details !== undefined ? { details } : {}),
  });
}

export interface CreateReleaseInput {
  readonly id?: string | undefined;
  readonly version: string;
  readonly bump: BatesReleaseBump;
  readonly theme?: string | undefined;
  readonly status?: BatesReleaseStatus | undefined;
  readonly changelog_md?: string | undefined;
  readonly confirmed_by?: string | null | undefined;
  readonly confirmed_at?: string | null | undefined;
  readonly tag_name?: string | null | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface UpdateReleaseInput {
  readonly id: string;
  readonly version?: string | undefined;
  readonly bump?: BatesReleaseBump | undefined;
  readonly theme?: string | undefined;
  readonly status?: BatesReleaseStatus | undefined;
  readonly changelog_md?: string | undefined;
  readonly confirmed_by?: string | null | undefined;
  readonly confirmed_at?: string | null | undefined;
  readonly tag_name?: string | null | undefined;
  readonly idempotency_key?: string | undefined;
}

export interface ReleaseStore {
  listCards(filter?: {
    readonly target_release?: string | null | undefined;
  }): Promise<ReadonlyArray<BatesCard>>;
  listReceipts(cardId?: string): Promise<ReadonlyArray<BatesReceipt>>;
  getRelease(id: string): Promise<BatesRelease | null>;
  listReleases(): Promise<ReadonlyArray<BatesRelease>>;
  createRelease(
    input: CreateReleaseInput,
    actor: BatesActorContext,
  ): Promise<{ readonly release: BatesRelease; readonly event: BatesEvent }>;
  updateRelease(
    input: UpdateReleaseInput,
    actor: BatesActorContext,
  ): Promise<{ readonly release: BatesRelease; readonly event: BatesEvent }>;
}
