import type { BatesCategoryProfile, BatesCategorySlug } from "@t3tools/contracts";

export type CategoryCatalog = Readonly<Record<BatesCategorySlug, BatesCategoryProfile>>;

export interface CategoryTerminalPolicy {
  readonly lossless_on_failure: boolean;
}

export const CATEGORY_SLUGS: ReadonlyArray<BatesCategorySlug> = [
  "researcher",
  "architect",
  "coder",
  "ui-designer",
  "qa-verifier",
  "unslop-reviewer",
  "docs-release",
];

export const CATEGORY_TERMINAL_POLICIES: Readonly<
  Record<BatesCategorySlug, CategoryTerminalPolicy>
> = {
  researcher: { lossless_on_failure: false },
  architect: { lossless_on_failure: false },
  coder: { lossless_on_failure: true },
  "ui-designer": { lossless_on_failure: true },
  "qa-verifier": { lossless_on_failure: true },
  "unslop-reviewer": { lossless_on_failure: false },
  "docs-release": { lossless_on_failure: true },
};

export const DEFAULT_CATEGORY_CATALOG: CategoryCatalog = {
  researcher: {
    slug: "researcher",
    name: "Researcher",
    description:
      "Read-only codebase and reference explorer. Produces verified artifact reports with exact file paths, line ranges, and citations.",
    hue: "#38bdf8",
    pstack_skills: ["how"],
    compression_style: "caveman",
    isolation_mode: "read_only",
    verification_oracle: {
      kind: "artifact_receipt",
      commands: ["test -s .bates/artifacts/report.md"],
      require_fresh_verifier: true,
      required_artifacts: ["report"],
    },
    default_model_tier: "cheap",
    model_policy: {
      preferred_tier: "cheap",
      require_tests_before_done: false,
    },
    wip_limit: 0,
    budget_cap_usd: 5,
    room_zone: {
      x: 0,
      y: 0,
      width: 4,
      height: 4,
      floor_style: "slate_grid",
      sign_label: "RESEARCH",
    },
    system_prompt_prefix:
      "Operate strictly read-only. Cite exact file paths, symbol names, and line ranges observed in tool output. Deliver findings as a verified artifact report.",
  },
  architect: {
    slug: "architect",
    name: "Architect",
    description:
      "Read-only system designer and contract reviewer. Validates DAG dependencies, package boundaries, and schema invariants before implementation.",
    hue: "#a78bfa",
    pstack_skills: ["how", "poteto-mode"],
    compression_style: "caveman",
    isolation_mode: "read_only",
    verification_oracle: {
      kind: "review_only",
      commands: ["vp exec effect-tsgo vp check --no-fmt"],
      require_fresh_verifier: true,
      required_artifacts: ["report"],
    },
    default_model_tier: "pro",
    model_policy: {
      preferred_tier: "pro",
      require_tests_before_done: false,
    },
    wip_limit: 2,
    budget_cap_usd: 25,
    room_zone: {
      x: 4,
      y: 0,
      width: 4,
      height: 4,
      floor_style: "blueprint_grid",
      sign_label: "ARCHITECT",
    },
    system_prompt_prefix:
      "Validate DAG acyclicity, strict Effect v4 schema contracts, and module boundaries before approving or writing design specs.",
  },
  coder: {
    slug: "coder",
    name: "Coder",
    description:
      "Isolated worktree implementer. Ships minimal, strictly typed Effect v4 and TypeScript changes backed by build, typecheck, test, and Git receipts.",
    hue: "#4ade80",
    pstack_skills: ["worker", "how", "principle-prove-it-works"],
    compression_style: "both",
    isolation_mode: "git_worktree",
    verification_oracle: {
      kind: "git_receipt",
      commands: ["vp check", "vp test run"],
      require_fresh_verifier: true,
    },
    default_model_tier: "cheap",
    model_policy: {
      preferred_tier: "cheap",
      require_tests_before_done: true,
    },
    wip_limit: 4,
    budget_cap_usd: 15,
    room_zone: {
      x: 8,
      y: 0,
      width: 6,
      height: 4,
      floor_style: "workbench_wood",
      sign_label: "CODER",
    },
    system_prompt_prefix:
      "Edit only files inside the assigned write_scope on the isolated worktree branch. Run build, typecheck, and tests after the final edit and commit cleanly.",
  },
  "ui-designer": {
    slug: "ui-designer",
    name: "UI Designer",
    description:
      "Visual and isometric studio builder in an isolated worktree. Verifies web builds, DOM state transitions, and reduced-motion accessibility.",
    hue: "#f472b6",
    pstack_skills: ["worker", "principle-prove-it-works"],
    compression_style: "both",
    isolation_mode: "git_worktree",
    verification_oracle: {
      kind: "git_receipt",
      commands: ["vp check", "vp test run", "vp build"],
      require_fresh_verifier: true,
      required_artifacts: ["screenshot"],
    },
    default_model_tier: "pro",
    model_policy: {
      preferred_tier: "pro",
      require_tests_before_done: true,
    },
    wip_limit: 2,
    budget_cap_usd: 25,
    room_zone: {
      x: 0,
      y: 4,
      width: 4,
      height: 4,
      floor_style: "studio_matte",
      sign_label: "UI STUDIO",
    },
    system_prompt_prefix:
      "Maintain dark-matte legibility, crisp integer pixel scaling, DOM accessibility, and instant reduced-motion fallbacks. Verify web build and UI checks.",
  },
  "qa-verifier": {
    slug: "qa-verifier",
    name: "QA Verifier",
    description:
      "Fresh read-only verification runner. Executes clean runtime checks and emits lossless failure logs and verified receipts.",
    hue: "#fbbf24",
    pstack_skills: ["principle-prove-it-works"],
    compression_style: "caveman",
    isolation_mode: "read_only",
    verification_oracle: {
      kind: "command",
      commands: ["vp test run", "vp check"],
      require_fresh_verifier: true,
      required_artifacts: ["log"],
    },
    default_model_tier: "cheap",
    model_policy: {
      preferred_tier: "cheap",
      require_tests_before_done: true,
    },
    wip_limit: 6,
    budget_cap_usd: 10,
    room_zone: {
      x: 4,
      y: 4,
      width: 4,
      height: 4,
      floor_style: "lab_tile",
      sign_label: "QA LAB",
    },
    system_prompt_prefix:
      "Run verification commands fresh against the target worktree. Terminal output uses lossless-on-failure: preserve full failing stdout and stderr verbatim on non-zero exit.",
  },
  "unslop-reviewer": {
    slug: "unslop-reviewer",
    name: "Unslop Reviewer",
    description:
      "Read-only diff hygiene and simplicity auditor. Enforces unslop prose rules and ponytail-audit minimal-code standards.",
    hue: "#fb7185",
    pstack_skills: ["unslop"],
    compression_style: "both",
    isolation_mode: "read_only",
    verification_oracle: {
      kind: "review_only",
      commands: ["git diff --stat", "vp check"],
      require_fresh_verifier: false,
      required_artifacts: ["diff", "report"],
    },
    default_model_tier: "cheap",
    model_policy: {
      preferred_tier: "cheap",
      require_tests_before_done: false,
    },
    wip_limit: 6,
    budget_cap_usd: 8,
    room_zone: {
      x: 8,
      y: 4,
      width: 3,
      height: 4,
      floor_style: "review_carpet",
      sign_label: "UNSLOP",
    },
    system_prompt_prefix:
      "Audit diffs with unslop and ponytail-audit. Flag dead code, speculative abstractions, unused exports, AI prose tells, and scope drift.",
  },
  "docs-release": {
    slug: "docs-release",
    name: "Docs & Release",
    description:
      "Isolated worktree maintainer for release dry-runs, changelogs, and third-party license/notice audits without unapproved publishes.",
    hue: "#2dd4bf",
    pstack_skills: ["unslop"],
    compression_style: "caveman",
    isolation_mode: "git_worktree",
    verification_oracle: {
      kind: "git_receipt",
      commands: ["vp check", "vp fmt --check"],
      require_fresh_verifier: true,
      required_artifacts: ["report"],
    },
    default_model_tier: "cheap",
    model_policy: {
      preferred_tier: "cheap",
      require_tests_before_done: false,
    },
    wip_limit: 1,
    budget_cap_usd: 8,
    room_zone: {
      x: 11,
      y: 4,
      width: 3,
      height: 4,
      floor_style: "archive_oak",
      sign_label: "RELEASE",
    },
    system_prompt_prefix:
      "Verify changelog accuracy, license notices, formatting, and dry-run release artifacts. Never tag, merge to main, or publish without explicit operator approval.",
  },
};

export function getDefaultCategoryProfile(slug: BatesCategorySlug): BatesCategoryProfile {
  return DEFAULT_CATEGORY_CATALOG[slug];
}

export function listDefaultCategoryProfiles(): ReadonlyArray<BatesCategoryProfile> {
  return CATEGORY_SLUGS.map((slug) => DEFAULT_CATEGORY_CATALOG[slug]);
}
