import { describe, it, expect } from "vitest";
import {
  buildCombinedSuggestion,
  locateReplacement,
  pickSuggestion,
} from "../../src/utils/suggestion-utils.js";
import { buildAnalysisIssue, buildIssue } from "../test-helpers/scores.js";

const LINE =
  "In order to utilize the new T-Rex 3000, users should basically leverage the robust and seamless dashboard in a timely manner, its really easy and super awesome for alot of operators.";

function issueAt(text: string, suggestion: string | null, column = LINE.indexOf(text)) {
  return buildAnalysisIssue({
    line: 23,
    column,
    lineText: LINE,
    issue: buildIssue({ position: { start: column, end: column + text.length, text }, suggestion }),
  });
}

describe("pickSuggestion", () => {
  it("prefers suggestion, then the first of suggestions, else null", () => {
    expect(pickSuggestion(buildIssue({ suggestion: "a", suggestions: ["b"] }))).toBe("a");
    expect(pickSuggestion(buildIssue({ suggestion: null, suggestions: ["b", "c"] }))).toBe("b");
    expect(pickSuggestion(buildIssue({ suggestion: null, suggestions: [] }))).toBeNull();
  });
});

describe("locateReplacement", () => {
  it("uses the reported column when the text matches there", () => {
    const { issue, column } = issueAt("its", "it's");
    expect(locateReplacement(issue, LINE, column)).toEqual({
      start: LINE.indexOf("its"),
      end: LINE.indexOf("its") + 3,
      text: "it's",
    });
  });

  it("falls back to the first occurrence when the column drifted", () => {
    const { issue } = issueAt("its", "it's", 0);
    expect(locateReplacement(issue, LINE, 0)?.start).toBe(LINE.indexOf("its"));
  });

  it("returns null without a suggestion or when the text is not on the line", () => {
    expect(locateReplacement(issueAt("its", null).issue, LINE, 0)).toBeNull();
    expect(locateReplacement(issueAt("missing", "x", 0).issue, LINE, 0)).toBeNull();
  });
});

describe("buildCombinedSuggestion", () => {
  it("merges two non-overlapping fixes into one line", () => {
    const first = issueAt("In order to", "To");
    const second = issueAt("its", "it's");
    const result = buildCombinedSuggestion([first, second]);
    expect(result?.line).toBe(
      "To utilize the new T-Rex 3000, users should basically leverage the robust and seamless dashboard in a timely manner, it's really easy and super awesome for alot of operators.",
    );
    expect(result?.applied).toEqual(new Set([first, second]));
  });

  it("applies fixes regardless of issue order", () => {
    const result = buildCombinedSuggestion([
      issueAt("alot", "a lot"),
      issueAt("its", "it's"),
      issueAt("In order to", "To"),
    ]);
    expect(result?.line).toContain("To utilize");
    expect(result?.line).toContain("it's really");
    expect(result?.line).toContain("for a lot of operators.");
  });

  it("skips a fix that overlaps an earlier one", () => {
    const outer = issueAt("really easy", "easy");
    const inner = issueAt("easy", "simple");
    const result = buildCombinedSuggestion([outer, inner]);
    expect(result?.line).toContain("its easy and super");
    expect(result?.applied).toEqual(new Set([outer]));
  });

  it("ignores explanation-only issues and returns null when none have fixes", () => {
    const fix = issueAt("its", "it's");
    const explanationOnly = issueAt("leverage", null);
    expect(buildCombinedSuggestion([explanationOnly, fix])?.applied).toEqual(new Set([fix]));
    expect(buildCombinedSuggestion([explanationOnly])).toBeNull();
    expect(buildCombinedSuggestion([])).toBeNull();
  });
});
