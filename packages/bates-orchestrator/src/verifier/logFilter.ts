export interface TerminalCommandOutputInput {
  readonly command?: string | undefined;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs?: number | undefined;
}

export interface FilteredTerminalOutput {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly summary: string;
  readonly output: string;
  readonly passedCount: number | null;
  readonly failedCount: number | null;
  readonly skippedCount: number | null;
  readonly totalCount: number | null;
  readonly durationText: string | null;
  readonly lineCount: number;
}

interface ParsedTestCounts {
  readonly passedCount: number | null;
  readonly failedCount: number | null;
  readonly skippedCount: number | null;
  readonly totalCount: number | null;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.split(/\r?\n/);
  const adjusted = text.endsWith("\n") ? parts.length - 1 : parts.length;
  return Math.max(1, adjusted);
}

function formatDurationMs(durationMs: number | undefined): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${Number((durationMs / 1000).toFixed(2)).toString()}s`;
}

function extractDurationText(combined: string, durationMs: number | undefined): string | null {
  const patterns: ReadonlyArray<RegExp> = [
    /\bDuration\s+([\d.]+\s*(?:ms|s|m))\b/i,
    /\(([\d.]+\s*(?:ms|s))\b[^)]*\)/i,
    /\bin\s+([\d.]+\s*(?:ms|s))\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(combined);
    if (match?.[1]) {
      return match[1].replace(/\s+/g, "");
    }
  }
  return formatDurationMs(durationMs);
}

function parseIntOpt(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function extractTestCounts(combined: string): ParsedTestCounts {
  const ratioMatch = /\b(\d+)\s*\/\s*(\d+)\s+passed\b/i.exec(combined);
  if (ratioMatch) {
    const passed = parseIntOpt(ratioMatch[1]);
    const total = parseIntOpt(ratioMatch[2]);
    const explicitFailed = parseIntOpt(/\b(\d+)\s+failed\b/i.exec(combined)?.[1]);
    const skipped = parseIntOpt(/\b(\d+)\s+skipped\b/i.exec(combined)?.[1]);
    const failed =
      explicitFailed ?? (passed !== null && total !== null ? Math.max(0, total - passed) : null);
    return {
      passedCount: passed,
      failedCount: failed,
      skippedCount: skipped,
      totalCount: total,
    };
  }

  const vitestTestsLine =
    /\bTests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed(?:\s*\|\s*(\d+)\s+skipped)?(?:\s*\((\d+)\))?/i.exec(
      combined,
    );
  if (vitestTestsLine) {
    const failed = parseIntOpt(vitestTestsLine[1]) ?? 0;
    const passed = parseIntOpt(vitestTestsLine[2]);
    const skipped = parseIntOpt(vitestTestsLine[3]);
    const total =
      parseIntOpt(vitestTestsLine[4]) ??
      (passed !== null ? passed + failed + (skipped ?? 0) : null);
    return {
      passedCount: passed,
      failedCount: failed,
      skippedCount: skipped,
      totalCount: total,
    };
  }

  const passed =
    parseIntOpt(/\b(\d+)\s+passed\b/i.exec(combined)?.[1]) ??
    parseIntOpt(/\bpass\s+(\d+)\b/i.exec(combined)?.[1]);
  const failed =
    parseIntOpt(/\b(\d+)\s+failed\b/i.exec(combined)?.[1]) ??
    parseIntOpt(/\bfail\s+(\d+)\b/i.exec(combined)?.[1]);
  const skipped =
    parseIntOpt(/\b(\d+)\s+skipped\b/i.exec(combined)?.[1]) ??
    parseIntOpt(/\bskip\s+(\d+)\b/i.exec(combined)?.[1]);

  if (passed === null && failed === null) {
    return {
      passedCount: null,
      failedCount: null,
      skippedCount: skipped,
      totalCount: null,
    };
  }

  const total =
    passed !== null || failed !== null ? (passed ?? 0) + (failed ?? 0) + (skipped ?? 0) : null;
  return {
    passedCount: passed,
    failedCount: failed ?? 0,
    skippedCount: skipped,
    totalCount: total,
  };
}

/**
 * Lossless-on-failure terminal output filter.
 * Compacts verbose passing logs to a terse count/duration summary; preserves 100% verbatim stdout/stderr on non-zero exit.
 */
export function filterTerminalCommandOutput(
  input: TerminalCommandOutputInput,
): FilteredTerminalOutput {
  const combined = [input.stdout, input.stderr].filter((part) => part.length > 0).join("\n");
  const lineCount = countLines(input.stdout) + countLines(input.stderr);
  const counts = extractTestCounts(combined);
  const durationText = extractDurationText(combined, input.durationMs);

  if (input.exitCode === 0) {
    const parts: Array<string> = [];
    if (counts.passedCount !== null) {
      const total =
        counts.totalCount ??
        counts.passedCount + (counts.failedCount ?? 0) + (counts.skippedCount ?? 0);
      parts.push(`${counts.passedCount}/${total} passed`);
      parts.push(`${counts.failedCount ?? 0} failed`);
      if (counts.skippedCount !== null && counts.skippedCount > 0) {
        parts.push(`${counts.skippedCount} skipped`);
      }
    } else {
      parts.push("exit 0");
      parts.push(`${lineCount} ${lineCount === 1 ? "line" : "lines"}`);
    }
    if (durationText !== null) {
      parts.push(durationText);
    }

    const summary = `PASS (${parts.join(", ")})`;
    return {
      ok: true,
      exitCode: 0,
      summary,
      output: summary,
      passedCount: counts.passedCount,
      failedCount: counts.failedCount,
      skippedCount: counts.skippedCount,
      totalCount: counts.totalCount,
      durationText,
      lineCount,
    };
  }

  const exitLabel = input.exitCode === null ? "null" : String(input.exitCode);
  const headerParts: Array<string> = [`exit ${exitLabel}`];
  if (counts.failedCount !== null && counts.failedCount > 0) {
    headerParts.push(`${counts.failedCount} failed`);
  }
  headerParts.push(`${lineCount} ${lineCount === 1 ? "line" : "lines"}`);
  if (durationText !== null) {
    headerParts.push(durationText);
  }
  const summary = `FAIL (${headerParts.join(", ")})`;

  const sections: Array<string> = [];
  if (input.command && input.command.trim().length > 0) {
    sections.push(`command: ${input.command.trim()}`);
  }
  sections.push(`exit_code: ${exitLabel}`);
  if (input.stdout.length > 0) {
    sections.push(`stdout:\n${input.stdout}`);
  }
  if (input.stderr.length > 0) {
    sections.push(`stderr:\n${input.stderr}`);
  }

  return {
    ok: false,
    exitCode: input.exitCode,
    summary,
    output: sections.join("\n"),
    passedCount: counts.passedCount,
    failedCount: counts.failedCount,
    skippedCount: counts.skippedCount,
    totalCount: counts.totalCount,
    durationText,
    lineCount,
  };
}
