export interface OrganizeLane {
  readonly name: string;
  readonly prefix: string;
}

export interface OrganizeTaskInput {
  readonly title: string;
  readonly department?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly group_id?: string | null | undefined;
  readonly group?: string | undefined;
}

export interface OrganizeGroupInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly prefix: string;
  readonly color?: string | null | undefined;
  readonly position?: number | undefined;
  readonly next_seq?: number | undefined;
}

export interface OrganizeBatchInput<T extends OrganizeTaskInput> {
  readonly groups?: ReadonlyArray<OrganizeGroupInput> | undefined;
  readonly tasks: ReadonlyArray<T>;
  readonly idempotency_key?: string | undefined;
}

const DOMAINS: ReadonlyArray<readonly [string, string, RegExp]> = [
  ["Authentication", "AUTH", /\b(auth|authentication|login|logout|oauth|sso|passkeys?)\b/],
  ["Infrastructure", "INFRA", /\b(ci|infrastructure|deployments?|docker|kubernetes|terraform)\b/],
  ["Frontend", "UI", /\b(frontend|ui|css|themes?|typography|stylesheet|react)\b/],
  ["Data", "DATA", /\b(database|sqlite|postgres|sql|migrations?)\b/],
  ["Integration", "INT", /\b(integration|mcp|webhooks?|api)\b/],
  ["Quality", "QA", /\b(qa|quality|tests?|testing|regressions?)\b/],
  ["Documentation", "DOCS", /\b(documentation|docs|readme)\b/],
];

/** Conservative workstream inference for ungrouped proposed tasks. */
export function organizeProposals<T extends OrganizeTaskInput>(
  input: OrganizeBatchInput<T>,
  existing: ReadonlyArray<OrganizeLane>,
  enabled: ReadonlyArray<boolean> = [],
): OrganizeBatchInput<T> {
  const groups: OrganizeGroupInput[] = [...(input.groups ?? [])];
  const lanes: OrganizeLane[] = [...existing, ...groups];

  const tasks = input.tasks.map((task, index) => {
    if (enabled[index] === false) return task;
    if (task.group_id !== undefined || task.group !== undefined) return task;
    const context = [task.title, task.department, ...(task.tags ?? [])]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join(" ")
      .toLowerCase();
    const words = new Set(context.match(/[a-z0-9]+/g) ?? []);
    const direct = lanes.filter((lane) => {
      const nameWords = lane.name.toLowerCase().match(/[a-z0-9]+/g) ?? [];
      return (
        words.has(lane.prefix.toLowerCase()) ||
        (nameWords.length > 0 && nameWords.every((word) => words.has(word)))
      );
    });
    if (direct.length === 1) return { ...task, group: direct[0]!.prefix };
    if (direct.length > 1) return task;

    const domain = DOMAINS.find(([, , pattern]) => pattern.test(context));
    if (!domain) return task;

    const [name, prefix, pattern] = domain;
    const matches = lanes.filter(
      (lane) => pattern.test(lane.name.toLowerCase()) || lane.prefix.toUpperCase() === prefix,
    );
    if (matches.length > 1) return task;
    if (matches.length === 1) return { ...task, group: matches[0]!.prefix };

    groups.push({ name, prefix });
    lanes.push({ name, prefix });
    return { ...task, group: prefix };
  });

  return { ...input, groups, tasks };
}
