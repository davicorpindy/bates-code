import type { BatesCard, BatesColumn } from "@t3tools/contracts";

import { matchWriteScope } from "../git/worktreePool.ts";

export interface WriteScopeCardRef {
  readonly id: string;
  readonly write_scope?: ReadonlyArray<string> | undefined;
  readonly column?: BatesColumn | undefined;
}

export interface WriteScopeConflict {
  readonly cardId: string;
  readonly conflictingCardIds: ReadonlyArray<string>;
}

export interface WriteScopeFrontierPartition<T extends WriteScopeCardRef> {
  readonly dispatchable: Array<T>;
  readonly deferred: Array<{
    readonly card: T;
    readonly conflictingCardIds: ReadonlyArray<string>;
  }>;
}

type GlobToken =
  | { readonly kind: "literal"; readonly char: string }
  | { readonly kind: "qmark" }
  | { readonly kind: "char_class"; readonly test: (ch: string) => boolean }
  | { readonly kind: "star" }
  | { readonly kind: "globstar" };

const SAMPLE_CHARS = "az0_-.AZbcdefghijklmnopqrstuvwxyBCDEFGHIJKLMNOPQRSTUVWXY123456789";

function normalizePattern(rawPattern: string): string {
  const trimmed = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  return trimmed.endsWith("/") ? `${trimmed}**` : trimmed;
}

function hasPathTraversal(normalized: string): boolean {
  return normalized.split("/").some((segment) => segment === "..");
}

function expandBraces(pattern: string, limit = 64): ReadonlyArray<string> {
  const openIdx = pattern.indexOf("{");
  if (openIdx === -1) return [pattern];
  const closeIdx = pattern.indexOf("}", openIdx + 1);
  if (closeIdx === -1) return [pattern];

  const prefix = pattern.slice(0, openIdx);
  const options = pattern.slice(openIdx + 1, closeIdx).split(",");
  const suffix = pattern.slice(closeIdx + 1);

  const expanded: Array<string> = [];
  for (const option of options) {
    for (const tail of expandBraces(suffix, limit)) {
      expanded.push(`${prefix}${option}${tail}`);
      if (expanded.length >= limit) return expanded;
    }
  }
  return expanded;
}

function compileCharClassTest(body: string): (ch: string) => boolean {
  const negated = body.startsWith("!") || body.startsWith("^");
  const content = (negated ? body.slice(1) : body).replace(/\\/g, "\\\\");
  try {
    const re = new RegExp(`^[${negated ? "^" : ""}${content}]$`);
    return (ch) => ch !== "/" && re.test(ch);
  } catch {
    return () => false;
  }
}

function tokenizePattern(pattern: string): ReadonlyArray<ReadonlyArray<GlobToken>> {
  let variants: Array<Array<GlobToken>> = [[]];

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const prev = i > 0 ? pattern[i - 1] : undefined;
        const afterDouble = pattern[i + 2];
        if (afterDouble === "/" && (i === 0 || prev === "/")) {
          // `**/` matches either zero directories or one-or-more chars followed by `/`
          const nextVariants: Array<Array<GlobToken>> = [];
          for (const v of variants) {
            nextVariants.push([...v]);
            nextVariants.push([
              ...v,
              { kind: "qmark" },
              { kind: "globstar" },
              { kind: "literal", char: "/" },
            ]);
          }
          variants = nextVariants.slice(0, 16);
          i += 3;
          continue;
        }
        if (i > 0 && prev === "/" && afterDouble === undefined) {
          for (const v of variants) {
            v.push({ kind: "qmark" }, { kind: "globstar" });
          }
          i += 2;
          continue;
        }
        for (const v of variants) {
          v.push({ kind: "globstar" });
        }
        i += 2;
        continue;
      }
      for (const v of variants) {
        v.push({ kind: "star" });
      }
      i += 1;
      continue;
    }

    if (ch === "?") {
      for (const v of variants) {
        v.push({ kind: "qmark" });
      }
      i += 1;
      continue;
    }

    if (ch === "[") {
      const closeIdx = pattern.indexOf("]", i + 1);
      if (closeIdx > i + 1) {
        const test = compileCharClassTest(pattern.slice(i + 1, closeIdx));
        for (const v of variants) {
          v.push({ kind: "char_class", test });
        }
        i = closeIdx + 1;
        continue;
      }
    }

    for (const v of variants) {
      v.push({ kind: "literal", char: ch });
    }
    i += 1;
  }

  return variants;
}

function isTokenNullable(token: GlobToken): boolean {
  return token.kind === "star" || token.kind === "globstar";
}

function matchesChar(token: GlobToken, ch: string): boolean {
  switch (token.kind) {
    case "literal":
      return token.char === ch;
    case "qmark":
      return ch !== "/";
    case "char_class":
      return token.test(ch);
    case "star":
      return ch !== "/";
    case "globstar":
      return true;
  }
}

function candidateCharsForPair(
  tokA: GlobToken,
  tokB: GlobToken,
  filler: string,
): ReadonlyArray<string> {
  if (tokA.kind === "literal") return [tokA.char];
  if (tokB.kind === "literal") return [tokB.char];
  if (tokA.kind === "char_class" || tokB.kind === "char_class") {
    const out: Array<string> = [];
    for (const ch of SAMPLE_CHARS) {
      if (matchesChar(tokA, ch) && matchesChar(tokB, ch)) {
        out.push(ch);
        if (out.length >= 4) break;
      }
    }
    return out;
  }
  const chars: Array<string> = [filler];
  if (tokA.kind === "globstar" && tokB.kind === "globstar") {
    chars.push("/");
  }
  return chars;
}

function findTokenIntersectionWitness(
  tokensA: ReadonlyArray<GlobToken>,
  tokensB: ReadonlyArray<GlobToken>,
  filler: string,
): string | null {
  const lenA = tokensA.length;
  const lenB = tokensB.length;
  const dead = new Set<number>();

  const dfs = (i: number, j: number): string | null => {
    if (i === lenA && j === lenB) return "";
    const stateKey = i * (lenB + 1) + j;
    if (dead.has(stateKey)) return null;

    if (i < lenA && isTokenNullable(tokensA[i]!)) {
      const rest = dfs(i + 1, j);
      if (rest !== null) return rest;
    }
    if (j < lenB && isTokenNullable(tokensB[j]!)) {
      const rest = dfs(i, j + 1);
      if (rest !== null) return rest;
    }

    if (i < lenA && j < lenB) {
      const tokA = tokensA[i]!;
      const tokB = tokensB[j]!;
      const nextI = tokA.kind === "star" || tokA.kind === "globstar" ? i : i + 1;
      const nextJ = tokB.kind === "star" || tokB.kind === "globstar" ? j : j + 1;

      for (const ch of candidateCharsForPair(tokA, tokB, filler)) {
        if (!matchesChar(tokA, ch) || !matchesChar(tokB, ch)) continue;
        if (nextI === i && nextJ === j) {
          // Both tokens are looping stars; advance past at least one after emitting one char
          const advanceA = dfs(i + 1, j);
          if (advanceA !== null) return ch + advanceA;
          const advanceB = dfs(i, j + 1);
          if (advanceB !== null) return ch + advanceB;
          continue;
        }
        const rest = dfs(nextI, nextJ);
        if (rest !== null) return ch + rest;
      }
    }

    dead.add(stateKey);
    return null;
  };

  return dfs(0, 0);
}

function extractPositivePatterns(globs: ReadonlyArray<string>): ReadonlyArray<string> {
  const positive: Array<string> = [];
  for (const raw of globs) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("!")) continue;
    const normalized = normalizePattern(trimmed);
    if (normalized.length === 0 || hasPathTraversal(normalized)) continue;
    for (const expanded of expandBraces(normalized)) {
      positive.push(expanded);
    }
  }
  return positive;
}

/** Return true if two `write_scope` glob sets can match a common repository file path. */
export function doWriteScopesOverlap(
  globsA: ReadonlyArray<string> | undefined,
  globsB: ReadonlyArray<string> | undefined,
): boolean {
  if (!globsA || !globsB || globsA.length === 0 || globsB.length === 0) {
    return false;
  }

  const posA = extractPositivePatterns(globsA);
  const posB = extractPositivePatterns(globsB);
  if (posA.length === 0 || posB.length === 0) {
    return false;
  }

  const fillers = ["a", "z", "0"];
  for (const patA of posA) {
    const variantsA = tokenizePattern(patA);
    for (const patB of posB) {
      const variantsB = tokenizePattern(patB);
      for (const tokA of variantsA) {
        for (const tokB of variantsB) {
          for (const filler of fillers) {
            const witness = findTokenIntersectionWitness(tokA, tokB, filler);
            if (
              witness !== null &&
              witness.length > 0 &&
              matchWriteScope(witness, globsA) &&
              matchWriteScope(witness, globsB)
            ) {
              return true;
            }
          }
        }
      }
    }
  }

  return false;
}

function isCardActiveInProgress(card: WriteScopeCardRef): boolean {
  return card.column === undefined || card.column === "in_progress";
}

/**
 * Partition ready `candidates` into concurrently dispatchable cards and lock-deferred cards
 * based on `write_scope` overlap with `activeCards` (`in_progress`) and earlier selected cards.
 */
export function partitionWriteScopeFrontier<T extends WriteScopeCardRef>(
  candidates: ReadonlyArray<T>,
  activeCards: ReadonlyArray<WriteScopeCardRef> = [],
): WriteScopeFrontierPartition<T> {
  const activePool = activeCards.filter(isCardActiveInProgress);
  const activeIds = new Set(activePool.map((card) => card.id));
  const lockedHolders: Array<WriteScopeCardRef> = [...activePool];
  const dispatchable: Array<T> = [];
  const deferred: Array<{
    readonly card: T;
    readonly conflictingCardIds: ReadonlyArray<string>;
  }> = [];

  for (const candidate of candidates) {
    if (activeIds.has(candidate.id)) {
      deferred.push({ card: candidate, conflictingCardIds: [candidate.id] });
      continue;
    }

    const scope = candidate.write_scope ?? [];
    if (scope.length === 0) {
      dispatchable.push(candidate);
      continue;
    }

    const conflicts = lockedHolders
      .filter((holder) => doWriteScopesOverlap(scope, holder.write_scope))
      .map((holder) => holder.id);

    if (conflicts.length > 0) {
      deferred.push({ card: candidate, conflictingCardIds: conflicts });
      continue;
    }

    dispatchable.push(candidate);
    lockedHolders.push(candidate);
  }

  return { dispatchable, deferred };
}

/**
 * Select the maximal concurrent wave of `candidates` whose `write_scope` globs are disjoint
 * from all active `in_progress` cards and from each other. Read-only (`write_scope = []`) cards
 * never conflict and always pass through concurrently.
 */
export function selectDispatchableFrontier<T extends WriteScopeCardRef>(
  candidates: ReadonlyArray<T>,
  activeCards: ReadonlyArray<WriteScopeCardRef> = [],
): Array<T> {
  return partitionWriteScopeFrontier(candidates, activeCards).dispatchable;
}

export type SchedulerCardWriteScopeRef = Pick<BatesCard, "id" | "write_scope" | "column">;
