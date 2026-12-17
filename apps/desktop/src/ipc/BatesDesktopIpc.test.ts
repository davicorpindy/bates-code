import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BATES_DESKTOP_VIEW_IDS, type BatesDesktopViewId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as BatesLocalToken from "../backend/BatesLocalToken.ts";
import * as DesktopNetworkInterfaces from "../backend/DesktopNetworkInterfaces.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as IpcChannels from "./channels.ts";
import * as DesktopIpc from "./DesktopIpc.ts";
import { getBatesLocalAuthContext, makeNavigateBatesView } from "./methods/bates.ts";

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

describe("Bates desktop IPC", () => {
  it.effect("gates bates:getLocalAuthContext on loopback host and trusted main-frame sender", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "bates-ipc-auth-" });
      const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      const ipcMain: DesktopIpc.DesktopIpcMain = {
        removeHandler: (channel) => void invoke.delete(channel),
        handle: (channel, listener) => void invoke.set(channel, listener),
        removeAllListeners: () => undefined,
        on: () => undefined,
      };
      const mainFrame = {};
      const trustedSenderGuard: DesktopIpc.DesktopIpcSenderGuard = (event) =>
        Effect.succeed(event.sender.id === 1 && event.senderFrame === mainFrame);

      const installForMode = (mode: "local-only" | "network-accessible") =>
        Effect.gen(function* () {
          const exposure = yield* DesktopServerExposure.DesktopServerExposure;
          yield* exposure.configureFromSettings({ port: 3773 });
          const ipc = yield* DesktopIpc.DesktopIpc;
          yield* ipc.handle(getBatesLocalAuthContext);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(DesktopIpc.DesktopIpc, DesktopIpc.make(ipcMain, trustedSenderGuard)),
              BatesLocalToken.layer.pipe(
                Layer.provideMerge(makeRealExposureLayer(homeDir, mode)),
                Layer.provide(
                  Layer.mergeAll(
                    NodeServices.layer,
                    NodeCrypto.layer,
                    Layer.succeed(HostProcess.HomeDirectory, homeDir),
                    Layer.succeed(HostProcess.Environment, { BATES_TOKEN: "loopback-secret" }),
                    Layer.succeed(HostProcess.Arguments, []),
                  ),
                ),
              ),
            ),
          ),
        );

      yield* installForMode("local-only");
      const handler = invoke.get(IpcChannels.BATES_GET_LOCAL_AUTH_CONTEXT_CHANNEL);
      assert.isDefined(handler);

      const mainSender = { sender: { id: 1 }, senderFrame: mainFrame };
      const untrustedSender = { sender: { id: 2 }, senderFrame: {} };

      const loopbackResult = yield* Effect.promise(() =>
        Promise.resolve(handler!(mainSender, undefined)),
      );
      assert.deepEqual(loopbackResult, {
        token: "loopback-secret",
        loopbackOnly: true,
        baseUrl: "http://127.0.0.1:3773",
      });

      const untrustedOutcome = yield* Effect.promise(() =>
        Promise.resolve(handler!(untrustedSender, undefined)).then(
          () => "allowed",
          () => "rejected",
        ),
      );
      assert.strictEqual(untrustedOutcome, "rejected");

      // Re-bind to network-accessible (0.0.0.0) and verify fail-closed token suppression.
      yield* installForMode("network-accessible");
      const lanHandler = invoke.get(IpcChannels.BATES_GET_LOCAL_AUTH_CONTEXT_CHANNEL);
      const lanResult = yield* Effect.promise(() =>
        Promise.resolve(lanHandler!(mainSender, undefined)),
      );
      assert.deepEqual(lanResult, {
        token: null,
        loopbackOnly: false,
        baseUrl: "http://127.0.0.1:3773",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("validates bates:navigateView across all 6 views and rejects invalid view names", () =>
    Effect.gen(function* () {
      const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      const dispatched: BatesDesktopViewId[] = [];

      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(
          DesktopIpc.layerTest({
            removeHandler: (channel) => void invoke.delete(channel),
            handle: (channel, listener) => void invoke.set(channel, listener),
            removeAllListeners: () => undefined,
            on: () => undefined,
          }),
        ),
      );

      yield* ipc.handle(
        makeNavigateBatesView((view) =>
          Effect.sync(() => {
            dispatched.push(view);
          }),
        ),
      );

      const handler = invoke.get(IpcChannels.BATES_NAVIGATE_VIEW_CHANNEL);
      assert.isDefined(handler);
      const event = { sender: { id: 1 } };

      for (const view of BATES_DESKTOP_VIEW_IDS) {
        const result = yield* Effect.promise(() => Promise.resolve(handler!(event, view)));
        assert.strictEqual(result, view);
      }
      assert.deepEqual(dispatched, [...BATES_DESKTOP_VIEW_IDS]);

      for (const invalid of ["", "settings", "admin", "../board", null, 42]) {
        const outcome = yield* Effect.promise(() =>
          Promise.resolve(handler!(event, invalid)).then(
            () => "accepted",
            () => "rejected",
          ),
        );
        assert.strictEqual(outcome, "rejected", `expected invalid view ${String(invalid)} to fail`);
      }
      assert.lengthOf(dispatched, 6);
    }).pipe(Effect.scoped),
  );
});
