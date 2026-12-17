<p align="center">
  <img src="./assets/prod/bates-slate-web-icon-192x192.png" width="80" height="80" alt="Bates Code logo" />
</p>

<h1 align="center">Bates Code</h1>

<p align="center">Active agentic orchestrator and local-first workbench for coding agents.</p>

> **Attribution Notice:** Bates Code is an unofficial fork derived from the MIT-licensed T3 Code source code (pingdotgg/t3code, commit 29a6c8a2962a233ea5f69cfb401387dec8bb6d5a). It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

## Overview

Bates Code turns your coding agent sessions into a verifiable, DAG-scheduled local control plane built on Effect-TS and SQLite (`WAL` + `STRICT` tables). It combines conversational agent orchestration with Bates board tracking, isolated Git worktree parallelism, fresh verification gates, and deterministic artifacts.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent installed on your machine.

## Key Capabilities

- **Your existing agent subscriptions.** Drives locally installed coding agents without reselling tokens.
- **DAG-scheduled orchestration.** Plans tasks with explicit dependencies, disjoint `write_scope` worktrees, and staged integration queues.
- **Dual-SQLite state.** Stores global workbench preferences alongside portable per-repository `.bates/bates.db` boards.
- **Desktop and web.** Serves the desktop Electron app and web UI from one local Effect-TS runtime.
- **Built-in Git & diff review.** Inspect changes per worktree, verify receipts, and stage integrations safely under operator gates.

## Development & Building from Source

Follow the [development runbook](./docs/operations/00_development.md#first-checkout) and [architecture overview](./docs/internals/01_architecture.md) to run from source:

```bash
pnpm install
vp run dev
```

To run workspace checks on branch changes:

```bash
vp run check:changed
```

## Documentation

- [Bates Code orchestrator user guide](./docs/user/bates-orchestrator.md)
- [Bates Code architecture internals](./docs/internals/bates-architecture.md)
- [v0.1.0 dry-run release dossier](./docs/releases/v0.1.0-dry-run.md)
- [Install and first run](./docs/user/install.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [All docs](./docs/README.md)

## Licensing and Notices

- Upstream T3 Code source code is licensed under the [MIT License](./LICENSE).
- Bates Code additions and Bates orchestration integrations incorporate Apache-2.0 and MIT third-party components; see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for full license texts and upstream notices.
- See [TRADEMARK.md](./TRADEMARK.md) for brand and attribution policy.
