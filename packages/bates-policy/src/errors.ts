import * as Schema from "effect/Schema";

export const BatesPolicyErrorCode = Schema.Literals([
  "NOT_FOUND",
  "POLICY_DENIED",
  "DECISION_APPROVAL_REQUIRED",
  "WIP_LIMIT_EXCEEDED",
  "RECEIPT_REQUIRED",
  "RECEIPT_INVALID",
  "VALIDATION_ERROR",
  "INTEGRITY_ERROR",
]);
export type BatesPolicyErrorCode = typeof BatesPolicyErrorCode.Type;

export const BATES_POLICY_ERROR_STATUS: Readonly<Record<BatesPolicyErrorCode, number>> = {
  NOT_FOUND: 404,
  POLICY_DENIED: 403,
  DECISION_APPROVAL_REQUIRED: 412,
  WIP_LIMIT_EXCEEDED: 409,
  RECEIPT_REQUIRED: 422,
  RECEIPT_INVALID: 422,
  VALIDATION_ERROR: 400,
  INTEGRITY_ERROR: 422,
};

/** Typed policy-engine error for admission, decision lifecycle, compilation, and manifest checks. */
export class BatesPolicyError extends Schema.TaggedError<BatesPolicyError>()("BatesPolicyError", {
  code: BatesPolicyErrorCode,
  detail: Schema.String,
  statusCode: Schema.Int,
  details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export const isBatesPolicyError = Schema.is(BatesPolicyError);

export function makePolicyError(
  code: BatesPolicyErrorCode,
  detail: string,
  details?: Record<string, unknown>,
  cause?: unknown,
): BatesPolicyError {
  return new BatesPolicyError({
    code,
    detail,
    statusCode: BATES_POLICY_ERROR_STATUS[code],
    ...(details !== undefined ? { details } : {}),
    ...(cause !== undefined ? { cause } : {}),
  });
}

export const policyDeniedError = (detail: string, details?: Record<string, unknown>) =>
  makePolicyError("POLICY_DENIED", detail, details);

export const decisionApprovalRequiredError = (detail: string, details?: Record<string, unknown>) =>
  makePolicyError("DECISION_APPROVAL_REQUIRED", detail, details);

export const notFoundError = (detail: string, details?: Record<string, unknown>) =>
  makePolicyError("NOT_FOUND", detail, details);

export const validationError = (
  detail: string,
  details?: Record<string, unknown>,
  cause?: unknown,
) => makePolicyError("VALIDATION_ERROR", detail, details, cause);

export const integrityError = (
  detail: string,
  details?: Record<string, unknown>,
  cause?: unknown,
) => makePolicyError("INTEGRITY_ERROR", detail, details, cause);
