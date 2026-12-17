import { PRIMARY_LOCAL_ENVIRONMENT_ID, type BatesLocalAuthContext } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";

export const BATES_TOKEN_DIR_NAME = ".bates";
export const BATES_TOKEN_FILE_NAME = "auth-token";
export const BATES_TOKEN_ENV_VAR = "BATES_TOKEN";
export const BATES_TOKEN_BYTES = 32;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const BATES_TOKEN_INVALID_CHARS = /[\u0000-\u0020\u007f]/;

export function isValidBatesToken(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !BATES_TOKEN_INVALID_CHARS.test(trimmed);
}

function normalizeCandidateToken(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return isValidBatesToken(trimmed) ? trimmed : null;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTNAMES.has(normalized);
}

export function isLoopbackOrigin(originOrUrl: string): boolean {
  const trimmed = originOrUrl.trim();
  if (trimmed.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  return isLoopbackHostname(parsed.hostname);
}

export function extractCliTokenOverride(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--") break;
    if (arg.startsWith("--token=")) {
      const candidate = normalizeCandidateToken(arg.slice("--token=".length));
      if (candidate !== null) return candidate;
      continue;
    }
    if (arg === "--token") {
      const next = argv[index + 1];
      const candidate = normalizeCandidateToken(next);
      if (candidate !== null) return candidate;
    }
  }
  return undefined;
}

export interface ResolveBatesLocalAuthContextInput {
  readonly baseUrl: string | URL | null | undefined;
  readonly bindHost?: string | null | undefined;
  readonly origin?: string | null | undefined;
  readonly token: string | null | undefined;
}

/**
 * Resolves local auth context fail-closed: non-loopback hosts, wildcard binds (`0.0.0.0`),
 * LAN/external URLs, and untrusted origins suppress the bearer token (`token: null`,
 * `loopbackOnly: false`).
 */
export function resolveBatesLocalAuthContext(
  input: ResolveBatesLocalAuthContextInput,
): BatesLocalAuthContext {
  const rawBaseUrl =
    input.baseUrl instanceof URL ? input.baseUrl.href : (input.baseUrl ?? "").trim();
  if (rawBaseUrl.length === 0) {
    return { token: null, loopbackOnly: false, baseUrl: null };
  }

  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(rawBaseUrl);
  } catch {
    return { token: null, loopbackOnly: false, baseUrl: null };
  }

  if (
    (parsedBaseUrl.protocol !== "http:" && parsedBaseUrl.protocol !== "https:") ||
    parsedBaseUrl.username !== "" ||
    parsedBaseUrl.password !== ""
  ) {
    return { token: null, loopbackOnly: false, baseUrl: null };
  }

  const normalizedBaseUrl = parsedBaseUrl.origin;

  if (!isLoopbackOrigin(normalizedBaseUrl)) {
    return { token: null, loopbackOnly: false, baseUrl: normalizedBaseUrl };
  }

  if (input.bindHost !== undefined && input.bindHost !== null) {
    if (!isLoopbackHostname(input.bindHost)) {
      return { token: null, loopbackOnly: false, baseUrl: normalizedBaseUrl };
    }
  }

  if (input.origin !== undefined && input.origin !== null) {
    if (!isLoopbackOrigin(input.origin)) {
      return { token: null, loopbackOnly: false, baseUrl: normalizedBaseUrl };
    }
  }

  return {
    token: normalizeCandidateToken(input.token),
    loopbackOnly: true,
    baseUrl: normalizedBaseUrl,
  };
}

export class BatesLocalTokenStorageError extends Schema.TaggedError<BatesLocalTokenStorageError>()(
  "BatesLocalTokenStorageError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to access local Bates auth token at ${this.path}.`;
  }
}

export class BatesNonLoopbackHostError extends Schema.TaggedError<BatesNonLoopbackHostError>()(
  "BatesNonLoopbackHostError",
  {
    host: Schema.String,
  },
) {
  override get message(): string {
    return `Refusing to expose local Bates auth token for non-loopback host "${this.host}".`;
  }
}

export interface BatesLocalTokenOptions {
  readonly tokenOverride?: string | undefined;
  readonly tokenPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly argv?: readonly string[] | undefined;
}

export class BatesLocalAuth extends Context.Service<
  BatesLocalAuth,
  {
    readonly tokenPath: string;
    readonly getToken: Effect.Effect<string, BatesLocalTokenStorageError>;
    readonly getLocalAuthContext: (input?: {
      readonly baseUrl?: string | URL | null;
      readonly bindHost?: string | null;
      readonly origin?: string | null;
    }) => Effect.Effect<BatesLocalAuthContext, BatesLocalTokenStorageError>;
  }
>()("@t3tools/desktop/backend/BatesLocalToken/BatesLocalAuth") {}

const writeTokenAtomically = Effect.fn("desktop.batesLocalAuth.writeTokenAtomically")(function* (
  tokenPath: string,
  token: string,
): Effect.fn.Return<
  void,
  BatesLocalTokenStorageError,
  FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secureRandom = yield* SecureRandom.SecureRandom;

  yield* Effect.gen(function* () {
    const tokenDir = pathService.dirname(tokenPath);
    yield* fileSystem.makeDirectory(tokenDir, { recursive: true, mode: 0o700 });
    yield* fileSystem.chmod(tokenDir, 0o700).pipe(Effect.ignore);

    const suffix = Hex.encode(yield* secureRandom.randomBytes(6));
    const tempPath = `${tokenPath}.${suffix}.tmp`;
    yield* fileSystem.writeFileString(tempPath, `${token}\n`, { mode: 0o600 }).pipe(
      Effect.andThen(fileSystem.chmod(tempPath, 0o600)),
      Effect.andThen(fileSystem.rename(tempPath, tokenPath)),
      Effect.andThen(fileSystem.chmod(tokenPath, 0o600)),
      Effect.onError(() => fileSystem.remove(tempPath).pipe(Effect.ignore)),
    );
  }).pipe(Effect.mapError((cause) => new BatesLocalTokenStorageError({ path: tokenPath, cause })));
});

/** @public */
export const make = Effect.fn("desktop.batesLocalAuth.make")(function* (
  options: BatesLocalTokenOptions = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const processEnv = options.env ?? (yield* HostProcess.Environment);
  const processArgv = options.argv ?? (yield* HostProcess.Arguments);
  const serverExposure = yield* Effect.serviceOption(DesktopServerExposure.DesktopServerExposure);
  const backendPool = yield* Effect.serviceOption(DesktopBackendPool.DesktopBackendPool);

  const tokenPath =
    options.tokenPath ??
    pathService.join(homeDirectory, BATES_TOKEN_DIR_NAME, BATES_TOKEN_FILE_NAME);
  const mutex = yield* Semaphore.make(1);

  const resolveTokenOverride = (): string | null =>
    normalizeCandidateToken(options.tokenOverride) ??
    normalizeCandidateToken(extractCliTokenOverride(processArgv)) ??
    normalizeCandidateToken(processEnv[BATES_TOKEN_ENV_VAR]);

  const getToken: Effect.Effect<string, BatesLocalTokenStorageError> = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        const override = resolveTokenOverride();
        if (override !== null) {
          return override;
        }

        const existing = yield* fileSystem.readFileString(tokenPath).pipe(
          Effect.map((raw) => normalizeCandidateToken(raw)),
          Effect.catchTags({
            PlatformError: (cause) =>
              cause.reason._tag === "NotFound"
                ? Effect.succeed(null)
                : Effect.fail(new BatesLocalTokenStorageError({ path: tokenPath, cause })),
          }),
        );
        if (existing !== null) {
          return existing;
        }

        const generated = Hex.encode(yield* secureRandom.randomBytes(BATES_TOKEN_BYTES));
        yield* writeTokenAtomically(tokenPath, generated).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.provideService(SecureRandom.SecureRandom, secureRandom),
        );
        return generated;
      }),
    )
    .pipe(Effect.withSpan("desktop.batesLocalAuth.getToken"));

  const resolveDefaultServerTarget = Effect.gen(function* () {
    let baseUrl: string | URL | null = null;
    let bindHost: string | null = null;

    if (Option.isSome(serverExposure)) {
      const exposureConfig = yield* serverExposure.value.backendConfig;
      bindHost = exposureConfig.bindHost;
      if (exposureConfig.port > 0) {
        baseUrl = exposureConfig.httpBaseUrl;
      }
    }

    if (Option.isSome(backendPool)) {
      const instances = yield* backendPool.value.list;
      const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
      if (primary !== undefined) {
        const primaryConfig = yield* primary.currentConfig;
        if (Option.isSome(primaryConfig)) {
          baseUrl = primaryConfig.value.httpBaseUrl;
          bindHost = bindHost ?? primaryConfig.value.bootstrap.host ?? null;
        }
      }
    }

    return { baseUrl, bindHost };
  });

  const getLocalAuthContext: BatesLocalAuth["Service"]["getLocalAuthContext"] = Effect.fn(
    "desktop.batesLocalAuth.getLocalAuthContext",
  )(function* (input?: {
    readonly baseUrl?: string | URL | null;
    readonly bindHost?: string | null;
    readonly origin?: string | null;
  }) {
    const target =
      input?.baseUrl !== undefined
        ? { baseUrl: input.baseUrl, bindHost: input.bindHost }
        : yield* resolveDefaultServerTarget;

    // Fail closed before reading or creating any token if the target is not loopback.
    const preflight = resolveBatesLocalAuthContext({
      baseUrl: target.baseUrl,
      bindHost: input?.bindHost ?? target.bindHost,
      origin: input?.origin,
      token: null,
    });
    if (!preflight.loopbackOnly) {
      return preflight;
    }

    const token = yield* getToken;
    return resolveBatesLocalAuthContext({
      baseUrl: target.baseUrl,
      bindHost: input?.bindHost ?? target.bindHost,
      origin: input?.origin,
      token,
    });
  });

  return BatesLocalAuth.of({
    tokenPath,
    getToken,
    getLocalAuthContext,
  });
});

export const layer = Layer.effect(BatesLocalAuth, make());

export const layerWith = (options: BatesLocalTokenOptions) =>
  Layer.effect(BatesLocalAuth, make(options));
