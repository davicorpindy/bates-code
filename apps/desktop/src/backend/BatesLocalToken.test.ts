import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as BatesLocalToken from "./BatesLocalToken.ts";
import * as DesktopNetworkInterfaces from "./DesktopNetworkInterfaces.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";

function makeRealExposureLayer(baseDir: string, mode: "local-only" | "network-accessible") {
  const env = { T3CODE_HOME: baseDir };
  const layerConfig = DesktopConfig.layerTest(env);
  const layerEnv = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerConfig)));

  const layerNetwork = Layer.succeed(DesktopNetworkInterfaces.DesktopNetworkInterfaces, {
    read: Effect.succeed({
      en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
    }),
  });

  const layerSpawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.sync(() =>
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    ),
  );

  return DesktopServerExposure.layer.pipe(
    Layer.provideMerge(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        serverExposureMode: mode,
      }),
    ),
    Layer.provideMerge(DesktopManagedPolicy.layerTest()),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeHttpClient.layerUndici),
    Layer.provideMerge(layerSpawner),
    Layer.provideMerge(layerNetwork),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerEnv),
  );
}

describe("BatesLocalToken", () => {
  it("accepts strictly the 4 loopback hostnames and origins and rejects all others", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]", "::1", "LOCALHOST"]) {
      assert.isTrue(BatesLocalToken.isLoopbackHostname(host), `expected ${host} to be loopback`);
    }
    for (const host of [
      "",
      "0.0.0.0",
      "192.168.1.5",
      "10.0.0.1",
      "127.0.0.2",
      "evil.example",
      "sub.localhost",
      "::",
      "[::]",
    ]) {
      assert.isFalse(BatesLocalToken.isLoopbackHostname(host), `expected ${host} to be rejected`);
    }

    for (const origin of [
      "http://127.0.0.1:3773",
      "http://localhost:5173",
      "https://localhost:8443",
      "http://[::1]:3773",
    ]) {
      assert.isTrue(BatesLocalToken.isLoopbackOrigin(origin), `expected ${origin} to be loopback`);
    }
    for (const origin of [
      "",
      "null",
      "http://0.0.0.0:3773",
      "http://192.168.1.5:3773",
      "https://evil.example",
      "http://user:pass@127.0.0.1:3773",
      "file:///tmp/auth-token",
      "ws://127.0.0.1:3773",
    ]) {
      assert.isFalse(BatesLocalToken.isLoopbackOrigin(origin), `expected ${origin} to be rejected`);
    }
  });

  it("fails closed on non-loopback hosts, wildcard binds, and untrusted origins", () => {
    assert.deepEqual(
      BatesLocalToken.resolveBatesLocalAuthContext({
        baseUrl: "http://127.0.0.1:3773",
        bindHost: "127.0.0.1",
        origin: "http://localhost:5173",
        token: "secret-token",
      }),
      {
        token: "secret-token",
        loopbackOnly: true,
        baseUrl: "http://127.0.0.1:3773",
      },
    );

    assert.deepEqual(
      BatesLocalToken.resolveBatesLocalAuthContext({
        baseUrl: "http://0.0.0.0:3773",
        token: "secret-token",
      }),
      {
        token: null,
        loopbackOnly: false,
        baseUrl: "http://0.0.0.0:3773",
      },
    );

    assert.deepEqual(
      BatesLocalToken.resolveBatesLocalAuthContext({
        baseUrl: "http://127.0.0.1:3773",
        bindHost: "0.0.0.0",
        token: "secret-token",
      }),
      {
        token: null,
        loopbackOnly: false,
        baseUrl: "http://127.0.0.1:3773",
      },
    );

    assert.deepEqual(
      BatesLocalToken.resolveBatesLocalAuthContext({
        baseUrl: "http://192.168.1.5:3773",
        token: "secret-token",
      }),
      {
        token: null,
        loopbackOnly: false,
        baseUrl: "http://192.168.1.5:3773",
      },
    );

    assert.deepEqual(
      BatesLocalToken.resolveBatesLocalAuthContext({
        baseUrl: "https://evil.example",
        token: "secret-token",
      }),
      {
        token: null,
        loopbackOnly: false,
        baseUrl: "https://evil.example",
      },
    );

    assert.deepEqual(
      BatesLocalToken.resolveBatesLocalAuthContext({
        baseUrl: "http://127.0.0.1:3773",
        origin: "https://evil.example",
        token: "secret-token",
      }),
      {
        token: null,
        loopbackOnly: false,
        baseUrl: "http://127.0.0.1:3773",
      },
    );
  });

  it.effect("creates ~/.bates/auth-token with 0o600 and reuses existing valid tokens", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-token-home-" });
      const expectedPath = path.join(homeDir, ".bates", "auth-token");

      const firstToken = yield* Effect.gen(function* () {
        const auth = yield* BatesLocalToken.BatesLocalAuth;
        assert.strictEqual(auth.tokenPath, expectedPath);
        return yield* auth.getToken;
      }).pipe(
        Effect.provide(
          BatesLocalToken.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(HostProcess.HomeDirectory, homeDir),
                Layer.succeed(HostProcess.Environment, {}),
                Layer.succeed(HostProcess.Arguments, ["node", "app"]),
              ),
            ),
          ),
        ),
      );

      assert.match(firstToken, /^[0-9a-f]{64}$/);
      const stat = yield* fs.stat(expectedPath);
      assert.strictEqual(stat.mode & 0o777, 0o600);

      // Fresh service instance must preserve the existing persisted token.
      const secondToken = yield* Effect.gen(function* () {
        const auth = yield* BatesLocalToken.BatesLocalAuth;
        return yield* auth.getToken;
      }).pipe(
        Effect.provide(
          BatesLocalToken.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(HostProcess.HomeDirectory, homeDir),
                Layer.succeed(HostProcess.Environment, {}),
                Layer.succeed(HostProcess.Arguments, ["node", "app"]),
              ),
            ),
          ),
        ),
      );

      assert.strictEqual(secondToken, firstToken);

      // Custom existing valid token written by operator/CLI must be preserved.
      const customTokenPath = path.join(homeDir, ".bates", "custom-auth-token");
      yield* fs.writeFileString(customTokenPath, "  operator-preserved-token \n");
      const preserved = yield* Effect.gen(function* () {
        const auth = yield* BatesLocalToken.BatesLocalAuth;
        return yield* auth.getToken;
      }).pipe(
        Effect.provide(
          BatesLocalToken.layerWith({
            tokenPath: customTokenPath,
            env: {},
            argv: [],
          }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      );
      assert.strictEqual(preserved, "operator-preserved-token");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("applies tokenOverride > --token > BATES_TOKEN precedence over file store", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-token-override-" });
      const batesDir = path.join(homeDir, ".bates");
      const tokenPath = path.join(batesDir, "auth-token");
      yield* fs.makeDirectory(batesDir, { recursive: true });
      yield* fs.writeFileString(tokenPath, "file-token\n");

      const runWith = (options: BatesLocalToken.BatesLocalTokenOptions) =>
        Effect.gen(function* () {
          const auth = yield* BatesLocalToken.BatesLocalAuth;
          return yield* auth.getToken;
        }).pipe(
          Effect.provide(
            BatesLocalToken.layerWith({ ...options, tokenPath }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );

      assert.strictEqual(
        yield* runWith({
          tokenOverride: "explicit-override",
          argv: ["node", "app", "--token", "cli-token"],
          env: { BATES_TOKEN: "env-token" },
        }),
        "explicit-override",
      );

      assert.strictEqual(
        yield* runWith({
          argv: ["node", "app", "--token=cli-equals-token"],
          env: { BATES_TOKEN: "env-token" },
        }),
        "cli-equals-token",
      );

      assert.strictEqual(
        yield* runWith({
          argv: ["node", "app", "--token", "cli-space-token"],
          env: { BATES_TOKEN: "env-token" },
        }),
        "cli-space-token",
      );

      assert.strictEqual(
        yield* runWith({
          argv: ["node", "app"],
          env: { BATES_TOKEN: "env-token" },
        }),
        "env-token",
      );

      assert.strictEqual(
        yield* runWith({
          argv: ["node", "app"],
          env: {},
        }),
        "file-token",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("suppresses token when DesktopServerExposure binds non-loopback 0.0.0.0", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-token-exposure-" });
      const exposureLayer = makeRealExposureLayer(homeDir, "network-accessible");

      const context = yield* Effect.gen(function* () {
        const exposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* exposure.configureFromSettings({ port: 3773 });
        const auth = yield* BatesLocalToken.BatesLocalAuth;
        return yield* auth.getLocalAuthContext();
      }).pipe(
        Effect.provide(
          BatesLocalToken.layer.pipe(
            Layer.provideMerge(exposureLayer),
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(HostProcess.HomeDirectory, homeDir),
                Layer.succeed(HostProcess.Environment, { BATES_TOKEN: "env-secret" }),
                Layer.succeed(HostProcess.Arguments, []),
              ),
            ),
          ),
        ),
      );

      assert.deepEqual(context, {
        token: null,
        loopbackOnly: false,
        baseUrl: "http://127.0.0.1:3773",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
