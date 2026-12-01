/**
 * Builds GitHub `suggestion` blocks from style agent replacements.
 *
 * A GitHub suggestion replaces the whole commented line, so two suggestion
 * blocks on the same line conflict: once one is batched, GitHub refuses the
 * other ("Unable to commit due to other pending changes affecting this line").
 * To keep every fix applicable in one click, all replacements on a line are
 * merged into a single combined line.
 */

import type { AnalysisIssue } from "../types/index.js";

export interface LineReplacement {
  start: number;
  end: number;
  text: string;
}

export interface CombinedSuggestion {
  line: string;
  /** Issues whose replacement is part of `line`. */
  applied: Set<AnalysisIssue>;
}

export function pickSuggestion(issue: AnalysisIssue["issue"]): string | null {
  if (issue.suggestion && issue.suggestion.length > 0) return issue.suggestion;
  if (issue.suggestions && issue.suggestions.length > 0) return issue.suggestions[0];
  return null;
}

/**
 * Locate the flagged text on the line and pair it with its replacement.
 * Prefers the reported column; falls back to the first occurrence because
 * columns from the API can drift on lines with multi-byte characters.
 */
export function locateReplacement(
  issue: AnalysisIssue["issue"],
  lineText: string,
  column: number,
): LineReplacement | null {
  const suggestion = pickSuggestion(issue);
  const original = issue.position?.text ?? issue.context_surface ?? "";
  if (!suggestion || !original || !lineText) return null;

  const columnIndex = Math.min(Math.max(column, 0), lineText.length);
  if (lineText.slice(columnIndex).startsWith(original)) {
    return { start: columnIndex, end: columnIndex + original.length, text: suggestion };
  }
  const fallbackIndex = lineText.indexOf(original);
  if (fallbackIndex >= 0) {
    return { start: fallbackIndex, end: fallbackIndex + original.length, text: suggestion };
  }
  return null;
}

/**
 * Merge every non-overlapping replacement on one line into a single line.
 * Overlapping replacements keep the earliest-starting one; the skipped issues
 * are left out of `applied` so callers can show them as text instead.
 * Returns null when no issue on the line has a locatable replacement.
 */
export function buildCombinedSuggestion(issues: AnalysisIssue[]): CombinedSuggestion | null {
  const lineText = issues[0]?.lineText ?? "";
  const located = issues
    .map((entry) => ({
      entry,
      replacement: locateReplacement(entry.issue, lineText, entry.column),
    }))
    .filter(
      (item): item is { entry: AnalysisIssue; replacement: LineReplacement } =>
        item.replacement !== null,
    )
    .sort((a, b) => a.replacement.start - b.replacement.start);

  const accepted: typeof located = [];
  let lastEnd = -1;
  for (const item of located) {
    if (item.replacement.start < lastEnd) continue;
    accepted.push(item);
    lastEnd = item.replacement.end;
  }
  if (accepted.length === 0) return null;

  // Reason: applying right to left keeps the earlier offsets valid, since each
  // splice only shifts the text after it.
  let line = lineText;
  for (const { replacement } of [...accepted].reverse()) {
    line = `${line.slice(0, replacement.start)}${replacement.text}${line.slice(replacement.end)}`;
  }
  return { line, applied: new Set(accepted.map((item) => item.entry)) };
}
