import * as Schema from "effect/Schema";

export class McpProtocolError extends Schema.TaggedError<McpProtocolError>()("McpProtocolError", {
  rpcCode: Schema.Int,
  message: Schema.String,
  data: Schema.optional(Schema.Unknown),
}) {}

export const isMcpProtocolError = Schema.is(McpProtocolError);

export interface BatesToolErrorPayload {
  readonly error: {
    readonly code: string;
    readonly statusCode: number;
    readonly message: string;
    readonly details?: Record<string, unknown> | undefined;
  };
}

interface CodedErrorLike {
  readonly code: string;
  readonly statusCode?: number | undefined;
  readonly message: string;
  readonly details?: Record<string, unknown> | undefined;
}

function isCodedErrorLike(err: unknown): err is CodedErrorLike {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof err.code === "string" &&
    "message" in err &&
    typeof err.message === "string"
  );
}

export function formatBatesErrorPayload(err: unknown): BatesToolErrorPayload {
  if (Schema.isSchemaError(err)) {
    return {
      error: {
        code: "VALIDATION_ERROR",
        statusCode: 400,
        message: err.message,
      },
    };
  }
  if (isCodedErrorLike(err)) {
    return {
      error: {
        code: err.code,
        statusCode: typeof err.statusCode === "number" ? err.statusCode : 400,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    };
  }
  return {
    error: {
      code: "INTERNAL_ERROR",
      statusCode: 500,
      message: err instanceof Error ? err.message : String(err),
    },
  };
}

export function validationFailure(
  message: string,
  details?: Record<string, unknown>,
): {
  readonly code: "VALIDATION_ERROR";
  readonly statusCode: 400;
  readonly message: string;
  readonly details?: Record<string, unknown>;
} {
  return {
    code: "VALIDATION_ERROR",
    statusCode: 400,
    message,
    ...(details !== undefined ? { details } : {}),
  };
}
