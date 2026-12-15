/**
 * Live smoke test against api.markup.ai.
 * Skipped unless MARKUP_AI_LIVE_KEY is set.
 *
 * This is not run in CI; it's for manual verification by maintainers
 * before merging code that touches the API client.
 */

import { describe, it, expect } from "vitest";

import {
  assertStyleAgentEnabled,
  getStyleAgentConfig,
  listStyleGuides,
} from "../src/services/markup-api-client.js";
import { resolveStyleGuide } from "../src/services/style-guide-resolver.js";
import { analyzeFiles } from "../src/services/api-service.js";
import { readFileContent } from "../src/utils/file-utils.js";

const apiKey = process.env.MARKUP_AI_LIVE_KEY;
const liveTest = apiKey ? describe : describe.skip;

// Paths are relative to the repo root, which is where vitest runs.
const SAMPLES = ["testdata/markdown/sample-data-1.md", "testdata/markdown/sample-data-2.md"];

liveTest("live API smoke (gated by MARKUP_AI_LIVE_KEY)", () => {
  it("walks the full action flow against api.markup.ai", { timeout: 300_000 }, async () => {
    const key = apiKey as string;
    const config = await getStyleAgentConfig(key);
    expect(config.style_agent).toMatch(/enabled/);
    assertStyleAgentEnabled(config);

    const styleGuides = await listStyleGuides(key);
    expect(styleGuides.length).toBeGreaterThan(0);
    const styleGuide = styleGuides.find((sg) => sg.is_default) ?? styleGuides[0];
    const resolved = resolveStyleGuide(styleGuide.display_name, styleGuides);
    expect(resolved.id).toBe(styleGuide.id);

    const started = Date.now();
    const results = await analyzeFiles(
      key,
      SAMPLES,
      {
        styleGuideId: resolved.id,
        styleGuideDisplayName: resolved.display_name,
        numericScoringEnabled: config.style_agent_numeric_scoring,
      },
      readFileContent,
    );

    // One result per file, matched back to it through `document_ref`.
    expect(results.map((r) => r.filePath)).toEqual(SAMPLES);
    for (const result of results) {
      expect(result.status).toBe("completed");
      expect(result.workflowId).toMatch(/^agw_/);
      expect(result.documentRef).toBe(result.filePath);
      expect(result.issueCounts.total).toBeGreaterThanOrEqual(0);
    }

    console.log(
      "live smoke result:",
      JSON.stringify(
        {
          numericScoringEnabled: config.style_agent_numeric_scoring,
          seconds: Math.round((Date.now() - started) / 1000),
          files: results.map((r) => ({
            file: r.filePath,
            workflow: r.workflowId,
            counts: r.issueCounts,
            scores: r.scores,
            first_issue: r.issues[0]?.issue.category,
          })),
        },
        null,
        2,
      ),
    );
  });
});
