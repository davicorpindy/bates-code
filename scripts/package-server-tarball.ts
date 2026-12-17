#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import { resolveTaggedSourceVersion } from "./lib/tagged-source-version.ts";
import { windowsSystemTar } from "./lib/windows-tar.ts";

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

class ServerTarballCommandFailedError extends Schema.TaggedError<ServerTarballCommandFailedError>()(
  "ServerTarballCommandFailedError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.`;
  }
}

class ServerTarballInputMissingError extends Schema.TaggedError<ServerTarballInputMissingError>()(
  "ServerTarballInputMissingError",
  { path: Schema.String },
) {
  override get message(): string {
    return `Missing required server build output at '${this.path}'.`;
  }
}

const runCommand = Effect.fn("package-server-tarball.runCommand")(function* (
  command: ChildProcess.Command,
  label: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new ServerTarballCommandFailedError({ command: label, exitCode });
  }
});

const packageServerTarball = Effect.fn("packageServerTarball")(function* (input: {
  readonly version: Option.Option<string>;
  readonly outputDir: Option.Option<string>;
  readonly skipBuild: boolean;
  readonly verbose: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const hostPlatform = yield* HostProcess.Platform;

  const env = yield* Config.all({
    version: Config.String("BATES_SERVER_VERSION").pipe(Config.option),
    outputDir: Config.String("BATES_SERVER_OUTPUT_DIR").pipe(Config.option),
  });

  const version =
    Option.getOrUndefined(input.version)?.trim() ||
    Option.getOrUndefined(env.version)?.trim() ||
    resolveTaggedSourceVersion(repoRoot, serverPackageJson.version);

  const outputDir = path.resolve(
    repoRoot,
    Option.getOrUndefined(input.outputDir)?.trim() ||
      Option.getOrUndefined(env.outputDir)?.trim() ||
      "release",
  );

  if (!input.skipBuild) {
    const webBuild = yield* resolveSpawnCommand("vp", ["run", "--filter", "@t3tools/web", "build"]);
    yield* runCommand(
      ChildProcess.make(webBuild.command, webBuild.args, {
        cwd: repoRoot,
        shell: webBuild.shell,
        stdout: input.verbose ? "inherit" : "ignore",
        stderr: "inherit",
      }),
      "vp run --filter @t3tools/web build",
    );

    yield* runCommand(
      ChildProcess.make(
        process.execPath,
        [path.join(repoRoot, "apps/server/scripts/cli.ts"), "build"],
        {
          cwd: repoRoot,
          stdout: input.verbose ? "inherit" : "ignore",
          stderr: "inherit",
        },
      ),
      "node apps/server/scripts/cli.ts build",
    );
  }

  const serverDistDir = path.join(repoRoot, "apps/server/dist");
  const serverEntry = path.join(serverDistDir, "bin.mjs");
  const webEntry = path.join(serverDistDir, "client/index.html");
  for (const requiredPath of [serverEntry, webEntry]) {
    if (!(yield* fs.exists(requiredPath))) {
      return yield* new ServerTarballInputMissingError({ path: requiredPath });
    }
  }

  const archiveStem = `bates-code-server-${version}`;
  const archiveName = `${archiveStem}.tar.gz`;
  const stageRoot = yield* fs.makeTempDirectoryScoped({ prefix: "bates-server-tarball-" });
  const stageTreeDir = path.join(stageRoot, archiveStem);
  yield* fs.makeDirectory(stageTreeDir, { recursive: true });

  yield* fs.copy(serverDistDir, path.join(stageTreeDir, "dist"));
  yield* fs.copyFile(
    path.join(repoRoot, "apps/server/package.json"),
    path.join(stageTreeDir, "package.json"),
  );
  for (const docFile of ["LICENSE", "README.md"] as const) {
    const docPath = path.join(repoRoot, docFile);
    if (yield* fs.exists(docPath)) {
      yield* fs.copyFile(docPath, path.join(stageTreeDir, docFile));
    }
  }

  const stagedArchivePath = path.join(stageRoot, archiveName);
  const tarCommand = hostPlatform === "win32" ? windowsSystemTar() : "tar";
  yield* runCommand(
    ChildProcess.make(tarCommand, ["-czf", archiveName, archiveStem], {
      cwd: stageRoot,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    }),
    `${tarCommand} -czf ${archiveName}`,
  );

  yield* fs.makeDirectory(outputDir, { recursive: true });
  const outputArchivePath = path.join(outputDir, archiveName);
  yield* fs.copyFile(stagedArchivePath, outputArchivePath);
  const stats = yield* fs.stat(outputArchivePath);
  yield* Effect.log(`[server-tarball] Wrote ${outputArchivePath} (${String(stats.size)} bytes).`);
});

const packageServerTarballCli = Command.make("package-server-tarball", {
  version: Flag.String("version").pipe(
    Flag.withDescription("Archive version/tag suffix (env: BATES_SERVER_VERSION)."),
    Flag.optional,
  ),
  outputDir: Flag.String("output-dir").pipe(
    Flag.withDescription("Output directory for the tarball (env: BATES_SERVER_OUTPUT_DIR)."),
    Flag.optional,
  ),
  skipBuild: Flag.Boolean("skip-build").pipe(
    Flag.withDescription("Skip building @t3tools/web and apps/server; package existing dist."),
    Flag.withDefault(false),
  ),
  verbose: Flag.Boolean("verbose").pipe(
    Flag.withDescription("Stream build stdout."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Package Bates Code web + server dist into a standalone .tar.gz archive.",
  ),
  Command.withHandler(packageServerTarball),
);

const cliRuntimeLayer = Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer);

if (import.meta.main) {
  Command.run(packageServerTarballCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(cliRuntimeLayer),
    NodeRuntime.runMain,
  );
}
