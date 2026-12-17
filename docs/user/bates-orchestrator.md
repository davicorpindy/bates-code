# Bates Code Orchestrator User Guide

Bates Code pairs conversational coding sessions with a DAG-scheduled local control plane. You plan work in natural language, review the generated task graph, and run verified parallel workers across isolated Git worktrees while keeping `main` protected behind explicit operator gates.

## Conversational Workspace Planning

Open **Plan DAG** in the top bar (or switch to the **Workspace** tab) to use `WorkspacePlannerPanel`:

1. **Draft a plan (`POST /api/bates/planner/draft`):** Enter a goal in the planner prompt. The server inspects repository package inventory and classifies intent as either `quick_chat` or `multi_step` (toggle **Force multi-step** to decompose any goal into a DAG).
2. **Review waves and scope:** Inspect each drafted card's category, dependencies, `write_scope`, and verification oracle. Toggle individual cards in or out before committing.
3. **Commit & start (`POST /api/bates/planner/commit`, `POST /api/bates/orchestrator/start`):** Commit cards into `.bates/bates.db` and start execution immediately or stage them on the board.
4. **Monitor live workers:** Open `LiveWorkerDrawer` in **Workspace** to stream attempt progress, pause an active run (`POST /api/bates/orchestrator/pause`), or abort an individual card (`POST /api/bates/orchestrator/abort`).

## 7-Category Catalog and `.bates/categories.toml`

Every card runs under one of seven built-in category profiles defined in [`catalog.ts`](../../packages/bates-orchestrator/src/categories/catalog.ts):

| Slug              | Isolation      | Default Tier | Compression | `wip_limit` | Budget Cap (USD) | Studio Zone |
| ----------------- | -------------- | ------------ | ----------- | ----------- | ---------------- | ----------- |
| `researcher`      | `read_only`    | `cheap`      | `caveman`   | `0`         | `$5`             | `RESEARCH`  |
| `architect`       | `read_only`    | `pro`        | `caveman`   | `2`         | `$25`            | `ARCHITECT` |
| `coder`           | `git_worktree` | `cheap`      | `both`      | `4`         | `$15`            | `CODER`     |
| `ui-designer`     | `git_worktree` | `pro`        | `both`      | `2`         | `$25`            | `UI STUDIO` |
| `qa-verifier`     | `read_only`    | `cheap`      | `caveman`   | `6`         | `$10`            | `QA LAB`    |
| `unslop-reviewer` | `read_only`    | `cheap`      | `both`      | `6`         | `$8`             | `UNSLOP`    |
| `docs-release`    | `git_worktree` | `cheap`      | `caveman`   | `1`         | `$8`             | `RELEASE`   |

### Project Overrides (`.bates/categories.toml`)

Customize category settings per repository in `<projectRoot>/.bates/categories.toml` using either top-level tables (`[coder]`) or nested tables (`[categories.coder]`), never both for the same slug. [`loadProjectCategoryOverrides`](../../packages/bates-orchestrator/src/categories/overrides.ts) parses and validates overrides fail-closed against `CategoryProfileOverride` (`CategoryOverridesError` on syntax, unknown fields, or duplicate slug definitions).

```toml
[coder]
wip_limit = 2
budget_cap_usd = 20

[coder.verification_oracle]
commands = ["vp check", "vp test run packages/bates-core"]
require_fresh_verifier = true
```

## Prompt Compression (`caveman-micro` & Code-Only `ponytail`)

[`compileCategoryPrompt`](../../packages/bates-orchestrator/src/categories/promptCompiler.ts) compiles every worker prompt into a cache-warm static prefix and a dynamic card suffix separated by `<!-- bates:dynamic-card-brief -->`:

1. **Category System Prompt** (role, summary, isolation, default tier, mandate)
2. **Active Decisions** (deterministically sorted active rules from `.bates/bates.db`)
3. **Pinned Methodology & Compression** (`pstack` skills, terminal policy, compression directives)
4. **Dynamic Card Brief** (task ID, `write_scope`, branch/worktree, dependency summary, verification oracle)

Compression follows strict role separation:

- **`caveman-micro`** applies when `compression_style` is `"caveman"` or `"both"` (all 7 categories): terse answer-first prose that keeps numbers, paths, commands, symbols, errors, and negations (`not`, `never`, `no`, `only`, `except`) verbatim, while reverting to plain prose for security warnings, irreversible confirmations, code, comments, and commits.
- **`ponytail` (7-rung minimalism ladder)** applies **only** to code-producing and code-reviewing categories (`compression_style: "both"`: `coder`, `ui-designer`, `unslop-reviewer`), never to `researcher`, `architect`, `qa-verifier`, or `docs-release`.

## Disjoint `write_scope` Worktree Parallelism

- Cards in `git_worktree` categories receive isolated Git worktrees under `.bates/worktrees/<cardSlug>` managed by [`WorktreePool`](../../packages/bates-orchestrator/src/git/worktreePool.ts).
- Before dispatching a frontier wave, [`writeScopeLock.ts`](../../packages/bates-orchestrator/src/scheduler/writeScopeLock.ts) partitions ready cards so only cards with disjoint `write_scope` globs run concurrently; overlapping scopes are deferred until active leases settle.
- At verification time, `assertWriteScopeCompliance` checks changed files (and working-tree diffs when enabled) against the card's declared `write_scope`, failing closed with `WriteScopeViolationError` if any out-of-scope path was modified.

## Fresh Independent `qa-verifier` Gate & Lossless Failure Logs

Cards requiring independent verification pass through [`VerificationGate`](../../packages/bates-orchestrator/src/verifier/verifierGate.ts):

- **No self-certification:** The verifier's `agent_id` and `session_id` must differ from the authoring worker's `agent_id` and `session_id`; matching or missing identities fail closed with `SelfCertificationError`.
- **Lossless-on-failure terminal policy:** [`filterTerminalCommandOutput`](../../packages/bates-orchestrator/src/verifier/logFilter.ts) compacts passing checks (`exitCode === 0`) to a concise `PASS (...)` summary, while preserving 100% verbatim `stdout` and `stderr` on non-zero exits for `coder`, `ui-designer`, `qa-verifier`, and `docs-release`.

## 2-Strike Escalation Ladder

[`planNextAttempt`](../../packages/bates-orchestrator/src/scheduler/escalation.ts) governs retries on failed attempts:

- **`cheap`-default categories (`researcher`, `coder`, `qa-verifier`, `unslop-reviewer`, `docs-release`):**
  1. Attempt 1 runs on `cheap`.
  2. On failure, Attempt 2 retries on `cheap` with the verbatim `failureTrace` injected.
  3. On a second failure, Attempt 3 escalates once to `pro` with the verbatim `failureTrace`.
  4. Further failure transitions to `pause_waiting_for_human` (`escalation_exhausted`).
- **`pro`-default categories (`architect`, `ui-designer`):** Attempt 1 runs on `pro`, Attempt 2 retries once on `pro` with the verbatim `failureTrace`, and a subsequent failure pauses for human intervention.
- Exhausted category budgets (`budgetRemainingUsd <= 0`) pause immediately with `budget_exhausted`.

## Staged Integration Queue & Protected `main` Gate

Verified worktree commits are merged onto a staged integration branch (`bates/integrate/<plan>`) via [`StagedIntegrationQueue`](../../packages/bates-orchestrator/src/git/stagedIntegrationQueue.ts) rather than landing directly on `main`:

- [`gitCli.ts`](../../packages/bates-orchestrator/src/git/gitCli.ts) blocks automated `integrate`, `worktree`, `push`, or `tag` operations targeting `main`, `master`, `refs/heads/main`, `refs/heads/master`, `origin/main`, `origin/master`, `HEAD`, or `refs/tags/*` with `OperatorGateError` unless explicit operator authorization is supplied.
- Merging `bates/integrate/<plan>` into `main`, creating Git tags, pushing remotes, and publishing releases remain manual operator-gated steps.

## Desktop Loopback Authentication

In the Electron desktop app, [`BatesLocalAuth`](../../apps/desktop/src/backend/BatesLocalToken.ts) manages a local bearer token stored at `~/.bates/auth-token` (`0o600` file permissions inside a `0o700` `~/.bates` directory):

- **Precedence:** Explicit `tokenOverride` > `--token` CLI flag > `BATES_TOKEN` environment variable > persisted `~/.bates/auth-token` (auto-generated as 32 random hex-encoded bytes when absent).
- **Fail-closed loopback guard:** `resolveBatesLocalAuthContext` returns `{ token: null, loopbackOnly: false }` for any non-loopback URL, wildcard bind host (`0.0.0.0`), or non-loopback origin. Tokens are exposed only to loopback hosts (`127.0.0.1`, `localhost`, `[::1]`, `::1`).

## The 6 Unified Views

Switch between all six views from `BatesShellBar` (or Electron **View → Bates** menu):

1. **Workspace (`workspace`):** Conversational coding threads paired with `WorkspacePlannerPanel` and `LiveWorkerDrawer`.
2. **Graph (`graph`):** `GraphView` interactive DAG canvas with transitive-reduced edges, track-sharing swimlanes, `"N done"` stub folding, zoom/fit controls, and blocked-card badges.
3. **Board (`board`):** `OpsBoard` 5-column Kanban (`ready`, `in_progress`, `review`, `blocked`, `done`) with lease countdowns, department/category WIP badges, `TaskDrawer`, `CardModal`, and OCC drag-and-drop moves.
4. **Decisions (`decisions`):** `DecisionsBoard` governance board (`proposed`, `conflict`, `active`, `retired`), scope filters, `caveman`/`ponytail` compression toggles, and compiled `AGENTS.md` preview.
5. **Releases (`releases`):** `ReleaseTrain` SemVer release proposals, receipt-grounded changelogs, offline dry-run execution plans, and operator-gated ship confirmation.
6. **Studio (`studio`):** `PixelStudio` 2:1 isometric diorama of the seven category zones with time-of-day lighting, procedural avatars, active-agent badges, and Bayer ordered-dither transitions (`DitherTransition`) triggered on milestone completion, decision approval, and release shipping.

## Related Documentation

- [Bates Architecture Internals](../internals/bates-architecture.md)
- [T3/Bates Documentation Index](../README.md)
- [Brand & Trademark Policy](../../TRADEMARK.md)
- [Third-Party Notices](../../THIRD_PARTY_NOTICES.md)
