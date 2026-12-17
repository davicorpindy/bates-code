#!/usr/bin/env node
// oxlint-disable-next-line effecttsgo/node-builtin-import -- CLI entry check resolves process.argv[1] symlink synchronously
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { runCli } from "./cli.ts";

export * from "./agentVerbs.ts";
export * from "./cli.ts";

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      NodeFS.realpathSync(entry) === NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
