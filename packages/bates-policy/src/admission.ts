import {
  BatesModelPolicy,
  type BatesActorContext,
  type BatesCard,
  type BatesDecision,
  type BatesDecisionScope,
  type BatesDepartment,
  type BatesPendingDecisionSummary,
  type BatesReceipt,
  type BatesReceiptSubmission,
  type BatesReceiptTrustPolicy,
  type BatesVerificationMode,
} from "@t3tools/contracts/bates";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { normalizeRuleKey, normalizeScopeTarget } from "./conflictDetector.ts";
import { findBlockingPendingDecisions } from "./decisions.ts";
import { decisionApprovalRequiredError } from "./errors.ts";
import type { BatesPolicyError } from "./errors.ts";

export type AdmissionAction = "claim_task" | "request_review" | "complete_task" | "create_task";

export type AdmissionRejectionCode =
  | "POLICY_DENIED"
  | "WIP_LIMIT_EXCEEDED"
  | "RECEIPT_REQUIRED"
  | "RECEIPT_INVALID";

export interface ReceiptVerificationSummary {
  readonly valid: boolean;
  readonly verification_mode?: BatesVerificationMode | undefined;
  readonly error_message?: string | undefined;
}

export interface AdmissionContext {
  readonly action: AdmissionAction;
  readonly actor: BatesActorContext;
  readonly card: BatesCard;
  readonly active_decisions: ReadonlyArray<BatesDecision>;
  readonly department?: BatesDepartment | null | undefined;
  readonly department_active_count?: number | undefined;
  readonly agent_active_count?: number | undefined;
  readonly model_tier?: "cheap" | "neon" | "pro" | undefined;
  readonly receipt?: BatesReceiptSubmission | BatesReceipt | undefined;
  readonly verification?: ReceiptVerificationSummary | undefined;
  readonly receipt_trust_policy?: BatesReceiptTrustPolicy | undefined;
}

export interface PolicyAdmissionContext extends AdmissionContext {
  readonly pending_decisions?: ReadonlyArray<BatesPendingDecisionSummary> | undefined;
  readonly enforce_decision_gate?: boolean | undefined;
}

export interface AdmissionDecision {
  readonly allowed: boolean;
  readonly code?: AdmissionRejectionCode | undefined;
  readonly reason?: string | undefined;
  readonly violated_decision_ids: ReadonlyArray<string>;
}

export interface DefaultPolicyEvaluatorOptions {
  readonly defaultAgentWipLimit?: number | undefined;
}

const DEFAULT_AGENT_WIP_LIMIT = 1;

const SCOPE_RANK: Readonly<Record<BatesDecisionScope, number>> = {
  global: 1,
  repo: 2,
  department: 3,
  model: 4,
};

const NEGATIVE_KINDS = new Set([
  "deny",
  "forbid",
  "disallow",
  "disable",
  "prohibit",
  "ban",
  "block",
]);

const POSITIVE_KINDS = new Set(["allow", "permit", "require", "enable", "enforce", "must"]);

const FALSY_VALUES = new Set(["false", "0", "no", "off", "disabled"]);
const BOOLEAN_OR_WILDCARD_VALUES = new Set([
  "",
  "true",
  "false",
  "yes",
  "no",
  "1",
  "0",
  "all",
  "*",
  "any",
  "always",
  "never",
  "off",
  "on",
  "enabled",
  "disabled",
]);

const TARGET_KEY_PREFIXES = new Set([
  "model",
  "model-tier",
  "agent",
  "department",
  "repo",
  "card",
  "tag",
  "action",
  "actions",
]);

interface ResolvedRule {
  readonly decision: BatesDecision;
  readonly subject: string;
  readonly effectiveKind: string;
  readonly normalizedValue: string;
  readonly precedence: number;
}

const decodeModelPolicyJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(BatesModelPolicy) as never,
) as (raw: string) => Option.Option<BatesModelPolicy>;

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)) as never,
) as (raw: string) => Option.Option<Record<string, unknown>>;

const decodeStringArrayJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)) as never,
) as (raw: string) => Option.Option<ReadonlyArray<string>>;

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function doesDecisionMatchContext(
  decision: BatesDecision,
  ctx: AdmissionContext,
  effectiveDepartmentId: string | null,
): boolean {
  if (decision.status !== "active") {
    return false;
  }

  const target = normalizeScopeTarget(decision.scope, decision.scope_target);

  switch (decision.scope) {
    case "global":
      return true;
    case "repo":
      return target === "" || (ctx.card.repo !== null && normalize(ctx.card.repo) === target);
    case "department":
      return (
        target === "" ||
        (effectiveDepartmentId !== null && normalize(effectiveDepartmentId) === target)
      );
    case "model":
      return (
        target === "" ||
        (ctx.actor.agent_model !== undefined && normalize(ctx.actor.agent_model) === target)
      );
  }
}

function parseRule(decision: BatesDecision): ResolvedRule {
  const rawKind = normalize(decision.rule_kind);
  let normalizedKey = normalizeRuleKey(decision.rule_key);
  let effectiveKind = rawKind;

  if (normalizedKey.startsWith("deny:")) {
    normalizedKey = normalizedKey.slice("deny:".length);
    effectiveKind = "deny";
  } else if (normalizedKey.startsWith("forbid:")) {
    normalizedKey = normalizedKey.slice("forbid:".length);
    effectiveKind = "forbid";
  } else if (normalizedKey.startsWith("block:")) {
    normalizedKey = normalizedKey.slice("block:".length);
    effectiveKind = "block";
  } else if (normalizedKey.startsWith("allow:")) {
    normalizedKey = normalizedKey.slice("allow:".length);
    effectiveKind = "allow";
  }

  const normalizedValue = normalize(decision.rule_value);
  const subject =
    TARGET_KEY_PREFIXES.has(normalizedKey) && !BOOLEAN_OR_WILDCARD_VALUES.has(normalizedValue)
      ? `${normalizedKey}:${normalizeRuleKey(normalizedValue)}`
      : normalizedKey;

  const targetBonus = normalizeScopeTarget(decision.scope, decision.scope_target) !== "" ? 0.5 : 0;

  return {
    decision,
    subject,
    effectiveKind,
    normalizedValue,
    precedence: SCOPE_RANK[decision.scope] + targetBonus,
  };
}

function resolveEffectiveRules(
  ctx: AdmissionContext,
  effectiveDepartmentId: string | null,
): ResolvedRule[] {
  const matching = ctx.active_decisions
    .filter((d) => doesDecisionMatchContext(d, ctx, effectiveDepartmentId))
    .map(parseRule);

  const bySubject = new Map<string, ResolvedRule[]>();
  for (const rule of matching) {
    const existing = bySubject.get(rule.subject);
    if (!existing) {
      bySubject.set(rule.subject, [rule]);
      continue;
    }
    const currentMax = existing[0]?.precedence ?? 0;
    if (rule.precedence > currentMax) {
      bySubject.set(rule.subject, [rule]);
    } else if (rule.precedence === currentMax) {
      existing.push(rule);
    }
  }

  const resolved: ResolvedRule[] = [];
  for (const group of bySubject.values()) {
    resolved.push(...group);
  }
  resolved.sort((a, b) => b.precedence - a.precedence);
  return resolved;
}

function isDenyingRule(rule: ResolvedRule): boolean {
  return NEGATIVE_KINDS.has(rule.effectiveKind) && !FALSY_VALUES.has(rule.normalizedValue);
}

function doesDenyRuleTargetContext(
  rule: ResolvedRule,
  ctx: AdmissionContext,
  effectiveDepartmentId: string | null,
): boolean {
  const actionKey = normalizeRuleKey(ctx.action);
  const { subject, normalizedValue, decision } = rule;

  if (
    subject === "*" ||
    subject === "all" ||
    subject === "any" ||
    subject === "freeze" ||
    subject === "lockdown"
  ) {
    return true;
  }

  if (
    subject === actionKey ||
    subject === `action:${actionKey}` ||
    subject === "action:*" ||
    subject === "actions:*"
  ) {
    return true;
  }
  if (
    (subject === "action" || subject === "actions") &&
    (normalizedValue === "*" ||
      normalizedValue === "all" ||
      normalizeRuleKey(normalizedValue) === actionKey)
  ) {
    return true;
  }

  if (
    decision.scope === "model" &&
    decision.scope_target !== null &&
    (subject === "model" || subject === "execution" || subject === "work")
  ) {
    return true;
  }

  const model = ctx.actor.agent_model ? normalize(ctx.actor.agent_model) : null;
  if (model !== null) {
    if (
      subject === `model:${normalizeRuleKey(model)}` ||
      (subject === "model" && (normalizedValue === "*" || normalizedValue === model))
    ) {
      return true;
    }
  }

  if (ctx.model_tier !== undefined) {
    const tierNorm = normalize(ctx.model_tier);
    if (
      subject === `model-tier:${tierNorm}` ||
      (subject === "model-tier" && (normalizedValue === "*" || normalizedValue === tierNorm))
    ) {
      return true;
    }
  }

  const actorId = normalize(ctx.actor.actor_id);
  if (
    subject === `agent:${normalizeRuleKey(actorId)}` ||
    (subject === "agent" && (normalizedValue === "*" || normalizedValue === actorId))
  ) {
    return true;
  }

  if (effectiveDepartmentId !== null) {
    const deptNorm = normalize(effectiveDepartmentId);
    if (
      subject === `department:${normalizeRuleKey(deptNorm)}` ||
      subject === `dept:${normalizeRuleKey(deptNorm)}` ||
      (subject === "department" && (normalizedValue === "*" || normalizedValue === deptNorm))
    ) {
      return true;
    }
  }

  if (ctx.card.repo !== null) {
    const repoNorm = normalize(ctx.card.repo);
    if (
      subject === `repo:${normalizeRuleKey(repoNorm)}` ||
      (subject === "repo" && (normalizedValue === "*" || normalizedValue === repoNorm))
    ) {
      return true;
    }
  }

  const cardIdNorm = normalize(ctx.card.id);
  if (
    subject === `card:${normalizeRuleKey(cardIdNorm)}` ||
    (subject === "card" && (normalizedValue === "*" || normalizedValue === cardIdNorm))
  ) {
    return true;
  }

  const cardTags = new Set(ctx.card.tags.map((t) => normalizeRuleKey(t)));
  if (subject.startsWith("tag:")) {
    const targetTag = subject.slice("tag:".length);
    if (cardTags.has(targetTag)) {
      return true;
    }
  }
  if (subject === "tag" && cardTags.has(normalizeRuleKey(normalizedValue))) {
    return true;
  }

  return false;
}

function parseListValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith("[")) {
    const decoded = decodeStringArrayJson(trimmed);
    return Option.isSome(decoded) ? [...decoded.value] : [];
  }
  return trimmed
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseNonNegativeNumber(raw: string): number | null {
  const num = Number(raw.trim());
  if (!Number.isFinite(num) || num < 0) {
    return null;
  }
  return num;
}

function parseNonNegativeInt(raw: string): number | null {
  const num = Number(raw.trim());
  if (!Number.isInteger(num) || num < 0) {
    return null;
  }
  return num;
}

function readNumericField(
  obj: Record<string, unknown> | null,
  keys: ReadonlyArray<string>,
): number | null {
  if (!obj) {
    return null;
  }
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

function evaluateDenyRules(
  effectiveRules: ReadonlyArray<ResolvedRule>,
  ctx: AdmissionContext,
  effectiveDepartmentId: string | null,
): AdmissionDecision | null {
  const matchingDenials = effectiveRules.filter(
    (rule) => isDenyingRule(rule) && doesDenyRuleTargetContext(rule, ctx, effectiveDepartmentId),
  );
  if (matchingDenials.length === 0) {
    return null;
  }
  const primary = matchingDenials[0];
  return {
    allowed: false,
    code: "POLICY_DENIED",
    reason: `Action '${ctx.action}' denied by active decision '${primary?.decision.id}' (${primary?.decision.title})`,
    violated_decision_ids: matchingDenials.map((rule) => rule.decision.id),
  };
}

function parseDepartmentModelPolicy(
  ctx: AdmissionContext,
): { readonly policy: BatesModelPolicy | null } | { readonly denied: AdmissionDecision } {
  if (!ctx.department) {
    return { policy: null };
  }
  const parsed = decodeModelPolicyJson(ctx.department.model_policy_json);
  if (Option.isNone(parsed)) {
    return {
      denied: {
        allowed: false,
        code: "POLICY_DENIED",
        reason: `Department '${ctx.department.id}' has malformed or invalid model_policy_json`,
        violated_decision_ids: [],
      },
    };
  }
  return { policy: parsed.value };
}

function evaluateModelRouting(
  ctx: AdmissionContext,
  effectiveRules: ReadonlyArray<ResolvedRule>,
  modelPolicy: BatesModelPolicy | null,
): AdmissionDecision | null {
  if (ctx.actor.actor_type !== "agent") {
    return null;
  }

  const agentModel = ctx.actor.agent_model;
  const allowedModels = modelPolicy?.allowed_models;
  if (allowedModels && allowedModels.length > 0) {
    if (agentModel !== undefined) {
      if (!allowedModels.includes(agentModel)) {
        return {
          allowed: false,
          code: "POLICY_DENIED",
          reason: `Agent model '${agentModel}' is not permitted by department '${ctx.department?.id}' model_policy_json (allowed: ${allowedModels.join(", ")})`,
          violated_decision_ids: [],
        };
      }
    } else if (ctx.action === "claim_task") {
      return {
        allowed: false,
        code: "POLICY_DENIED",
        reason: `Department '${ctx.department?.id}' requires agent_model to be in [${allowedModels.join(", ")}]`,
        violated_decision_ids: [],
      };
    }
  }

  const allowedModelsRule = effectiveRules.find(
    (rule) => rule.subject === "allowed-models" && !NEGATIVE_KINDS.has(rule.effectiveKind),
  );
  if (allowedModelsRule) {
    const ruleAllowed = parseListValue(allowedModelsRule.decision.rule_value);
    if (ruleAllowed.length > 0) {
      if (agentModel !== undefined && !ruleAllowed.includes(agentModel)) {
        return {
          allowed: false,
          code: "POLICY_DENIED",
          reason: `Agent model '${agentModel}' is not permitted by decision '${allowedModelsRule.decision.id}' (allowed: ${ruleAllowed.join(", ")})`,
          violated_decision_ids: [allowedModelsRule.decision.id],
        };
      }
      if (agentModel === undefined && ctx.action === "claim_task") {
        return {
          allowed: false,
          code: "POLICY_DENIED",
          reason: `Decision '${allowedModelsRule.decision.id}' requires agent_model in [${ruleAllowed.join(", ")}]`,
          violated_decision_ids: [allowedModelsRule.decision.id],
        };
      }
    }
  }

  const allowedTiersRule = effectiveRules.find(
    (rule) =>
      (rule.subject === "allowed-model-tiers" ||
        rule.subject === "model-tier" ||
        rule.subject.startsWith("model-tier:")) &&
      POSITIVE_KINDS.has(rule.effectiveKind),
  );
  if (allowedTiersRule && ctx.model_tier !== undefined) {
    const allowedTiers = parseListValue(allowedTiersRule.decision.rule_value).map(normalize);
    if (allowedTiers.length > 0 && !allowedTiers.includes(normalize(ctx.model_tier))) {
      return {
        allowed: false,
        code: "POLICY_DENIED",
        reason: `Model tier '${ctx.model_tier}' is not permitted by decision '${allowedTiersRule.decision.id}' (allowed: ${allowedTiers.join(", ")})`,
        violated_decision_ids: [allowedTiersRule.decision.id],
      };
    }
  }

  return null;
}

function evaluateBudgetCap(
  ctx: AdmissionContext,
  effectiveRules: ReadonlyArray<ResolvedRule>,
): AdmissionDecision | null {
  const capRule = effectiveRules.find((rule) => rule.subject === "budget-cap-usd");
  const ruleCap = capRule ? parseNonNegativeNumber(capRule.decision.rule_value) : null;
  const deptCap = ctx.department?.budget_cap_usd ?? null;

  let effectiveCap: number | null = null;
  const violatedIds: string[] = [];

  if (deptCap !== null && ruleCap !== null) {
    effectiveCap = Math.min(deptCap, ruleCap);
    if (ruleCap <= deptCap && capRule) {
      violatedIds.push(capRule.decision.id);
    }
  } else if (deptCap !== null) {
    effectiveCap = deptCap;
  } else if (ruleCap !== null && capRule) {
    effectiveCap = ruleCap;
    violatedIds.push(capRule.decision.id);
  }

  if (effectiveCap === null) {
    return null;
  }

  const cardMeta = Option.getOrNull(decodeJsonRecord(ctx.card.metadata_json));
  const recordedSpend = readNumericField(cardMeta, ["department_spend_usd", "spent_usd"]);
  const estimatedCost = readNumericField(cardMeta, ["estimated_cost_usd", "cost_usd"]);

  if (
    ctx.actor.actor_type === "agent" &&
    effectiveCap <= 0 &&
    (ctx.action === "claim_task" || ctx.action === "create_task")
  ) {
    return {
      allowed: false,
      code: "POLICY_DENIED",
      reason: `Department budget cap (${effectiveCap} USD) blocks agent '${ctx.actor.actor_id}' on '${ctx.action}'`,
      violated_decision_ids: violatedIds,
    };
  }

  if (recordedSpend !== null && recordedSpend >= effectiveCap) {
    return {
      allowed: false,
      code: "POLICY_DENIED",
      reason: `Department spend (${recordedSpend} USD) reached budget cap (${effectiveCap} USD)`,
      violated_decision_ids: violatedIds,
    };
  }

  if (estimatedCost !== null && (recordedSpend ?? 0) + estimatedCost > effectiveCap) {
    return {
      allowed: false,
      code: "POLICY_DENIED",
      reason: `Card estimated cost (${estimatedCost} USD) exceeds remaining budget cap (${effectiveCap} USD)`,
      violated_decision_ids: violatedIds,
    };
  }

  return null;
}

function evaluateWipLimits(
  ctx: AdmissionContext,
  effectiveRules: ReadonlyArray<ResolvedRule>,
  defaultAgentWipLimit: number,
): AdmissionDecision | null {
  const agentWipRule = effectiveRules.find((rule) => rule.subject === "agent-wip-limit");
  const parsedAgentLimit = agentWipRule
    ? parseNonNegativeInt(agentWipRule.decision.rule_value)
    : null;
  const effectiveAgentLimit = parsedAgentLimit ?? defaultAgentWipLimit;

  if (
    ctx.agent_active_count !== undefined &&
    effectiveAgentLimit > 0 &&
    ctx.agent_active_count >= effectiveAgentLimit
  ) {
    return {
      allowed: false,
      code: "WIP_LIMIT_EXCEEDED",
      reason: `Agent '${ctx.actor.actor_id}' reached active WIP limit (${ctx.agent_active_count}/${effectiveAgentLimit})`,
      violated_decision_ids:
        parsedAgentLimit !== null && agentWipRule ? [agentWipRule.decision.id] : [],
    };
  }

  const deptWipRule = effectiveRules.find(
    (rule) => rule.subject === "wip-limit" || rule.subject === "department-wip-limit",
  );
  const parsedDeptRuleLimit = deptWipRule
    ? parseNonNegativeInt(deptWipRule.decision.rule_value)
    : null;

  let effectiveDeptLimit: number | null = ctx.department?.wip_limit ?? null;
  const deptRuleViolatedIds: string[] = [];

  if (parsedDeptRuleLimit !== null && deptWipRule) {
    const ruleIsStricter =
      effectiveDeptLimit === null ||
      effectiveDeptLimit === 0 ||
      (parsedDeptRuleLimit > 0 && parsedDeptRuleLimit <= effectiveDeptLimit);
    if (ruleIsStricter) {
      effectiveDeptLimit = parsedDeptRuleLimit;
      deptRuleViolatedIds.push(deptWipRule.decision.id);
    }
  }

  if (
    ctx.department_active_count !== undefined &&
    effectiveDeptLimit !== null &&
    effectiveDeptLimit > 0 &&
    ctx.department_active_count >= effectiveDeptLimit
  ) {
    const deptLabel = ctx.department?.id ?? ctx.card.department ?? "board";
    return {
      allowed: false,
      code: "WIP_LIMIT_EXCEEDED",
      reason: `Department '${deptLabel}' reached WIP limit (${ctx.department_active_count}/${effectiveDeptLimit})`,
      violated_decision_ids: deptRuleViolatedIds,
    };
  }

  return null;
}

function getReceiptExitCode(receipt: BatesReceiptSubmission | BatesReceipt): number | null {
  if ("test_exit_code" in receipt) {
    return receipt.test_exit_code;
  }
  return receipt.oracle_exit_code ?? null;
}

function getReceiptMode(ctx: AdmissionContext): BatesVerificationMode | undefined {
  if (ctx.verification?.verification_mode !== undefined) {
    return ctx.verification.verification_mode;
  }
  if (ctx.receipt && "verification_mode" in ctx.receipt) {
    return ctx.receipt.verification_mode;
  }
  return undefined;
}

function evaluateReceiptRequirements(
  ctx: AdmissionContext,
  effectiveRules: ReadonlyArray<ResolvedRule>,
  modelPolicy: BatesModelPolicy | null,
): AdmissionDecision | null {
  const testsRules = effectiveRules.filter((rule) => rule.subject === "tests-before-done");

  let requireTests = false;
  let explicitlyDisabled = false;
  const violatedIds: string[] = [];

  for (const rule of testsRules) {
    if (NEGATIVE_KINDS.has(rule.effectiveKind) || FALSY_VALUES.has(rule.normalizedValue)) {
      explicitlyDisabled = true;
      requireTests = false;
      break;
    }
    if (
      POSITIVE_KINDS.has(rule.effectiveKind) ||
      rule.normalizedValue === "true" ||
      rule.normalizedValue === "required" ||
      rule.normalizedValue === "yes" ||
      rule.normalizedValue === "1"
    ) {
      requireTests = true;
      violatedIds.push(rule.decision.id);
    }
  }

  if (!explicitlyDisabled && modelPolicy?.require_tests_before_done === true) {
    requireTests = true;
  }

  if (ctx.action === "complete_task" && requireTests) {
    if (!ctx.receipt) {
      return {
        allowed: false,
        code: "RECEIPT_REQUIRED",
        reason: `Card '${ctx.card.id}' requires a proof-of-work receipt before completion (tests-before-done)`,
        violated_decision_ids: violatedIds,
      };
    }
    const exitCode = getReceiptExitCode(ctx.receipt);
    if (exitCode !== null && exitCode !== 0) {
      return {
        allowed: false,
        code: "RECEIPT_INVALID",
        reason: `Card '${ctx.card.id}' test receipt exited with non-zero code ${exitCode} (tests-before-done)`,
        violated_decision_ids: violatedIds,
      };
    }
  }

  if (
    (ctx.action === "complete_task" || ctx.action === "request_review") &&
    ctx.verification &&
    !ctx.verification.valid
  ) {
    return {
      allowed: false,
      code: "RECEIPT_INVALID",
      reason:
        ctx.verification.error_message ??
        `Receipt verification failed on '${ctx.action}' for card '${ctx.card.id}'`,
      violated_decision_ids: violatedIds,
    };
  }

  if (ctx.action === "complete_task" || ctx.action === "request_review") {
    const modeRule = effectiveRules.find(
      (rule) =>
        (rule.subject === "allowed-receipt-modes" || rule.subject === "receipt-modes") &&
        !NEGATIVE_KINDS.has(rule.effectiveKind),
    );
    const allowedModes = ctx.receipt_trust_policy?.allowed_modes
      ? ctx.receipt_trust_policy.allowed_modes.map(normalize)
      : modeRule
        ? parseListValue(modeRule.decision.rule_value).map(normalize)
        : undefined;
    const mode = getReceiptMode(ctx);
    if (
      allowedModes &&
      allowedModes.length > 0 &&
      mode !== undefined &&
      !allowedModes.includes(mode)
    ) {
      return {
        allowed: false,
        code: "RECEIPT_INVALID",
        reason: `Receipt verification mode '${mode}' is not permitted by receipt trust policy (allowed: ${allowedModes.join(", ")})`,
        violated_decision_ids: modeRule ? [...violatedIds, modeRule.decision.id] : violatedIds,
      };
    }
  }

  return null;
}

/** Evaluate admission policy for a task lifecycle action, failing with `DECISION_APPROVAL_REQUIRED` if pending decisions block `claim_task`. */
export const evaluatePolicyAdmission = Effect.fn("BatesPolicy.evaluateAdmission")(function* (
  ctx: PolicyAdmissionContext,
  options: DefaultPolicyEvaluatorOptions = {},
): Effect.fn.Return<AdmissionDecision, BatesPolicyError> {
  const effectiveDepartmentId = ctx.department?.id ?? ctx.card.department;
  const defaultAgentWipLimit = options.defaultAgentWipLimit ?? DEFAULT_AGENT_WIP_LIMIT;

  if (
    ctx.action === "claim_task" &&
    ctx.enforce_decision_gate !== false &&
    ctx.pending_decisions &&
    ctx.pending_decisions.length > 0
  ) {
    const blockingPending = findBlockingPendingDecisions(ctx.pending_decisions, ctx.card, {
      department: effectiveDepartmentId,
    });
    if (blockingPending.length > 0) {
      return yield* decisionApprovalRequiredError(
        `Cannot claim card '${ctx.card.id}' while ${blockingPending.length} matching decision(s) await approval`,
        {
          card_id: ctx.card.id,
          pending_decision_ids: blockingPending.map((d) => d.id),
          pending_decisions: blockingPending,
        },
      );
    }
  }

  const effectiveRules = resolveEffectiveRules(ctx, effectiveDepartmentId);

  const denialDecision = evaluateDenyRules(effectiveRules, ctx, effectiveDepartmentId);
  if (denialDecision) {
    return denialDecision;
  }

  const modelPolicyResult = parseDepartmentModelPolicy(ctx);
  if ("denied" in modelPolicyResult) {
    return modelPolicyResult.denied;
  }
  const modelPolicy = modelPolicyResult.policy;

  const modelRoutingDecision = evaluateModelRouting(ctx, effectiveRules, modelPolicy);
  if (modelRoutingDecision) {
    return modelRoutingDecision;
  }

  const budgetDecision = evaluateBudgetCap(ctx, effectiveRules);
  if (budgetDecision) {
    return budgetDecision;
  }

  if (ctx.action === "claim_task") {
    const wipDecision = evaluateWipLimits(ctx, effectiveRules, defaultAgentWipLimit);
    if (wipDecision) {
      return wipDecision;
    }
  }

  const receiptDecision = evaluateReceiptRequirements(ctx, effectiveRules, modelPolicy);
  if (receiptDecision) {
    return receiptDecision;
  }

  return {
    allowed: true,
    violated_decision_ids: [],
  };
});

/** Policy-as-code admission evaluator enforcing scoped Decisions, WIP limits, model routing, budget caps, and receipt policies. */
export class DefaultPolicyEvaluator {
  private readonly options: DefaultPolicyEvaluatorOptions;

  constructor(options: DefaultPolicyEvaluatorOptions = {}) {
    this.options = options;
  }

  evaluate(ctx: PolicyAdmissionContext): Effect.Effect<AdmissionDecision, BatesPolicyError> {
    return evaluatePolicyAdmission(ctx, this.options);
  }
}

export { findBlockingPendingDecisions };
