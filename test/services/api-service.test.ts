import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const mocks = await vi.hoisted(async () => {
  const { createBatchApiMocks } = await import("../test-helpers/fake-batch-api.js");
  return createBatchApiMocks();
});

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

// Only the network functions are replaced; `MarkupApiError` and
// `isFatalApiError` stay real so the error handling is exercised as shipped.
vi.mock("../../src/services/markup-api-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/markup-api-client.js")>()),
  ...mocks,
}));

import * as core from "@actions/core";
import { analyzeFiles } from "../../src/services/api-service.js";
import { MarkupApiError } from "../../src/services/markup-api-client.js";
import {
  BATCH_LIMITS,
  BATCH_STALL_TIMEOUT_MS,
  POLL_INTERVAL_MS,
} from "../../src/constants/index.js";
import type { BatchItemsRequest } from "../../src/types/index.js";
import { installFakeBatchApi, type FakeBatchApi } from "../test-helpers/fake-batch-api.js";
import { buildAnalysisOptions } from "../test-helpers/scores.js";

const options = buildAnalysisOptions();

let api: FakeBatchApi;

function reader() {
  return vi.fn((filePath: string) => Promise.resolve<string | null>(`content of ${filePath}`));
}

function fileNames(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `docs/f${index.toString()}.md`);
}

/** Make create and append reject any request that holds `documentRef`. */
function rejectRequestsHolding(documentRef: string, status: number): void {
  const holdsIt = (body: BatchItemsRequest): boolean =>
    body.items.some((item) => item.document_ref === documentRef);
  const create = mocks.createStyleAgentBatch.getMockImplementation();
  const append = mocks.appendStyleAgentBatchItems.getMockImplementation();
  if (!create || !append) throw new Error("fake batch API is not installed");
  mocks.createStyleAgentBatch.mockImplementation((apiKey, body, key) =>
    holdsIt(body)
      ? Promise.reject(new MarkupApiError("rejected", status))
      : create(apiKey, body, key),
  );
  mocks.appendStyleAgentBatchItems.mockImplementation((apiKey, batchId, body, key) =>
    holdsIt(body)
      ? Promise.reject(new MarkupApiError("rejected", status))
      : append(apiKey, batchId, body, key),
  );
}

beforeEach(() => {
  api = installFakeBatchApi(mocks);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("analyzeFiles: submission", () => {
  it("returns [] on an empty file list without calling the API", async () => {
    const results = await analyzeFiles("k", [], options, reader());
    expect(results).toEqual([]);
    expect(mocks.createStyleAgentBatch).not.toHaveBeenCalled();
  });

  it("sends the files as one batch with the style guide as its default", async () => {
    await analyzeFiles("key", ["a.md", "docs/b.md"], options, reader());

    expect(mocks.createStyleAgentBatch).toHaveBeenCalledExactlyOnceWith(
      "key",
      {
        items: [
          { text: "content of a.md", document_name: "a.md", document_ref: "a.md" },
          { text: "content of docs/b.md", document_name: "b.md", document_ref: "docs/b.md" },
        ],
        defaults: { style_guide_id: options.styleGuideId },
      },
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    );
    expect(mocks.appendStyleAgentBatchItems).not.toHaveBeenCalled();
  });

  it("maps each completed document back to its file", async () => {
    api.resultFor = () => ({
      quality: { score: 80 },
      issues: [
        {
          severity: "high",
          explanation: "x",
          category: "grammar",
          position: { start: 5, end: 9, text: "line" },
        },
      ],
    });
    const readFileContent = vi.fn((filePath: string) =>
      Promise.resolve<string | null>(`one\nline two of ${filePath}`),
    );

    const results = await analyzeFiles("k", ["a.md", "b.md"], options, readFileContent);

    expect(results.map((r) => r.filePath)).toEqual(["a.md", "b.md"]);
    expect(results[1]).toMatchObject({
      workflowId: "agw_2",
      status: "completed",
      documentRef: "b.md",
      scores: { score: 80 },
      issueCounts: { total: 1, high: 1, medium: 0, low: 0 },
    });
    expect(results[1].issues[0]).toMatchObject({
      line: 2,
      column: 1,
      lineText: "line two of b.md",
    });
  });

  it("keeps an issue without a position, unanchored at line 0", async () => {
    api.resultFor = () => ({
      issues: [{ severity: "low", explanation: "x", category: "tone" }],
    });
    const [result] = await analyzeFiles("k", ["a.md"], options, reader());
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({ line: 0, column: 0, lineText: "" });
    expect(result.issues[0].issue.category).toBe("tone");
    expect(result.issueCounts.total).toBe(1);
  });

  it("appends requests of 20 to the batch, each with its own idempotency key", async () => {
    const results = await analyzeFiles("k", fileNames(45), options, reader());

    expect(mocks.createStyleAgentBatch).toHaveBeenCalledTimes(1);
    expect(mocks.createStyleAgentBatch.mock.calls[0][1].items).toHaveLength(20);
    const appends = mocks.appendStyleAgentBatchItems.mock.calls;
    expect(appends.map(([, batchId, body]) => [batchId, body.items.length])).toEqual([
      ["agbw_1", 20],
      ["agbw_1", 5],
    ]);
    const keys = [mocks.createStyleAgentBatch.mock.calls[0][2], ...appends.map((call) => call[3])];
    expect(new Set(keys).size).toBe(3);
    expect(results).toHaveLength(45);
  });

  it("skips files the batch API cannot take, with a warning", async () => {
    const limit = BATCH_LIMITS.TEXT_LENGTH;
    const longPath = `${"d/".repeat(300)}f.md`;
    const contents: Record<string, string | null> = {
      "ok.md": "fine",
      "unreadable.md": null,
      "empty.md": "",
      "too-long.md": "a".repeat(limit + 1),
      // 100,000 code points in 200,000 UTF-16 units: within the limit.
      "emoji-at-limit.md": "😀".repeat(limit),
      // One code point over, though under twice the limit in UTF-16 units.
      "emoji-over-limit.md": `${"a".repeat(limit)}😀`,
      "far-too-long.md": "a".repeat(limit * 2 + 1),
      [longPath]: "fine",
    };
    const readFileContent = vi.fn((filePath: string) => Promise.resolve(contents[filePath]));

    const results = await analyzeFiles("k", Object.keys(contents), options, readFileContent);

    expect(api.submittedRefs()).toEqual(["ok.md", "emoji-at-limit.md"]);
    expect(results.map((r) => r.filePath)).toEqual(["ok.md", "emoji-at-limit.md"]);
    expect(core.warning).toHaveBeenCalledWith("Skipping empty.md: the file is empty");
    for (const skipped of ["too-long.md", "emoji-over-limit.md", "far-too-long.md"]) {
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining(`Skipping ${skipped}: it is longer than 100000 characters`),
      );
    }
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("its path is longer than 512 characters"),
    );
  });

  it("submits a repeated path once and returns a result for each entry", async () => {
    const results = await analyzeFiles("k", ["a.md", "a.md"], options, reader());
    expect(api.submittedRefs()).toEqual(["a.md"]);
    expect(results.map((r) => r.filePath)).toEqual(["a.md", "a.md"]);
  });

  it.each([413, 422])(
    "splits a request rejected with %i until only the offending file is dropped",
    async (status) => {
      rejectRequestsHolding("bad.md", status);

      const files = ["a.md", "bad.md", "c.md", "d.md"];
      const results = await analyzeFiles("k", files, options, reader());

      expect(api.submittedRefs()).toEqual(["a.md", "c.md", "d.md"]);
      expect(results.map((r) => r.filePath)).toEqual(["a.md", "c.md", "d.md"]);
      expect(core.error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Failed to submit bad.md"),
      );
    },
  );

  it("drops a request that fails with a non-fatal error and carries on", async () => {
    mocks.createStyleAgentBatch.mockRejectedValueOnce(new Error("network down"));

    const files = fileNames(25);
    const results = await analyzeFiles("k", files, options, reader());

    expect(results.map((r) => r.filePath)).toEqual(files.slice(20));
    expect(core.error).toHaveBeenCalledTimes(20);
  });

  it("starts a new batch when an append finds the batch sealed (409)", async () => {
    mocks.appendStyleAgentBatchItems.mockRejectedValueOnce(new MarkupApiError("sealed", 409));

    const results = await analyzeFiles("k", fileNames(45), options, reader());

    expect(api.batches.map((batch) => batch.items.length)).toEqual([20, 25]);
    // The request after the 409 is appended to the new batch, not the sealed one.
    expect(mocks.appendStyleAgentBatchItems.mock.calls.map((call) => call[1])).toEqual([
      "agbw_1",
      "agbw_2",
    ]);
    expect(results).toHaveLength(45);
  });

  it("starts a new batch once one holds 5,100 documents", async () => {
    const results = await analyzeFiles(
      "k",
      fileNames(BATCH_LIMITS.ITEMS_PER_BATCH + 5),
      options,
      reader(),
    );

    expect(api.batches.map((batch) => batch.items.length)).toEqual([
      BATCH_LIMITS.ITEMS_PER_BATCH,
      5,
    ]);
    expect(results).toHaveLength(BATCH_LIMITS.ITEMS_PER_BATCH + 5);
  });

  it("aborts on a fatal error from create", async () => {
    mocks.createStyleAgentBatch.mockRejectedValueOnce(new MarkupApiError("auth", 401));

    await expect(analyzeFiles("k", fileNames(25), options, reader())).rejects.toThrow("auth");

    expect(mocks.createStyleAgentBatch).toHaveBeenCalledTimes(1);
    expect(mocks.appendStyleAgentBatchItems).not.toHaveBeenCalled();
    expect(mocks.getStyleAgentBatch).not.toHaveBeenCalled();
  });

  it("aborts on a fatal error from append and cancels the batch it created", async () => {
    mocks.appendStyleAgentBatchItems.mockRejectedValueOnce(new MarkupApiError("boom", 500));

    await expect(analyzeFiles("k", fileNames(25), options, reader())).rejects.toThrow("boom");

    expect(mocks.cancelStyleAgentBatch).toHaveBeenCalledExactlyOnceWith("k", "agbw_1");
    expect(mocks.getStyleAgentWorkflow).not.toHaveBeenCalled();
  });
});

describe("analyzeFiles: waiting for the batch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("polls the counts until the batch stops running", async () => {
    api.initialStatus = "pending";
    const promise = analyzeFiles("k", ["a.md", "b.md"], options, reader());

    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.getStyleAgentBatch).toHaveBeenCalledExactlyOnceWith("k", "agbw_1", {
      itemLimit: 1,
    });

    api.setStatus("a.md", "completed");
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(core.info).toHaveBeenCalledWith(
      "⏳ Batch agbw_1: 1/2 finished, 0 running, 1 pending, 0 failed",
    );

    api.setStatus("b.md", "completed");
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(await promise).toHaveLength(2);
    expect(mocks.cancelStyleAgentBatch).not.toHaveBeenCalled();
  });

  it("cancels a batch that makes no progress and keeps what it finished", async () => {
    api.initialStatus = "pending";
    api.setStatus("a.md", "completed");
    const promise = analyzeFiles("k", ["a.md", "b.md"], options, reader());

    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS - POLL_INTERVAL_MS);
    expect(mocks.cancelStyleAgentBatch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    const results = await promise;

    expect(mocks.cancelStyleAgentBatch).toHaveBeenCalledExactlyOnceWith("k", "agbw_1");
    expect(results.map((r) => r.filePath)).toEqual(["a.md"]);
    expect(core.error).toHaveBeenCalledWith("b.md was not analyzed: check cancelled");
  });

  it("restarts the no-progress window whenever the counts change", async () => {
    api.initialStatus = "pending";
    const promise = analyzeFiles("k", ["a.md", "b.md"], options, reader());

    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS - POLL_INTERVAL_MS);
    api.setStatus("a.md", "running");
    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS - POLL_INTERVAL_MS);
    expect(mocks.cancelStyleAgentBatch).not.toHaveBeenCalled();

    api.setStatus("a.md", "completed");
    api.setStatus("b.md", "completed");
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(await promise).toHaveLength(2);
  });

  it("retries a poll that fails with a server, rate-limit or network error", async () => {
    mocks.getStyleAgentBatch
      .mockRejectedValueOnce(new MarkupApiError("bad gateway", 502))
      .mockRejectedValueOnce(new MarkupApiError("slow down", 429))
      .mockRejectedValueOnce(new Error("socket hang up"));
    const promise = analyzeFiles("k", ["a.md"], options, reader());

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);

    expect(await promise).toHaveLength(1);
    expect(core.warning).toHaveBeenCalledTimes(3);
    expect(mocks.cancelStyleAgentBatch).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404])(
    "aborts and cancels the batch when a poll fails with %i",
    async (status) => {
      mocks.getStyleAgentBatch.mockRejectedValueOnce(new MarkupApiError("denied", status));

      await expect(analyzeFiles("k", ["a.md"], options, reader())).rejects.toThrow("denied");

      expect(mocks.cancelStyleAgentBatch).toHaveBeenCalledExactlyOnceWith("k", "agbw_1");
      expect(mocks.getStyleAgentWorkflow).not.toHaveBeenCalled();
    },
  );

  it("does not fail the run when the cancel itself fails", async () => {
    api.initialStatus = "pending";
    mocks.cancelStyleAgentBatch.mockRejectedValueOnce(new MarkupApiError("gone", 404));
    const promise = analyzeFiles("k", ["a.md"], options, reader());

    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS + POLL_INTERVAL_MS);

    expect(await promise).toEqual([]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("Could not cancel batch agbw_1"),
    );
  });

  it("treats a 409 from cancel as nothing left to cancel", async () => {
    api.initialStatus = "pending";
    mocks.cancelStyleAgentBatch.mockRejectedValueOnce(new MarkupApiError("finished", 409));
    const promise = analyzeFiles("k", ["a.md"], options, reader());

    await vi.advanceTimersByTimeAsync(BATCH_STALL_TIMEOUT_MS + POLL_INTERVAL_MS);

    expect(await promise).toEqual([]);
    expect(core.warning).not.toHaveBeenCalled();
  });
});

describe("analyzeFiles: collecting results", () => {
  it("reads the report page by page", async () => {
    const results = await analyzeFiles("k", fileNames(250), options, reader());

    const pages = mocks.getStyleAgentBatch.mock.calls
      .map((call) => call[2])
      .filter((page) => page.itemLimit !== 1);
    expect(pages).toEqual([
      { itemLimit: 100, itemOffset: 0 },
      { itemLimit: 100, itemOffset: 100 },
      { itemLimit: 100, itemOffset: 200 },
    ]);
    expect(results).toHaveLength(250);
  });

  it("leaves out a document whose check failed and logs why", async () => {
    api.setStatus("b.md", "failed", "input");

    const results = await analyzeFiles("k", ["a.md", "b.md", "c.md"], options, reader());

    expect(results.map((r) => r.filePath)).toEqual(["a.md", "c.md"]);
    expect(core.error).toHaveBeenCalledWith("b.md was not analyzed: check failed (input error)");
    expect(mocks.getStyleAgentWorkflow).toHaveBeenCalledTimes(2);
  });

  it("leaves out a document whose workflow did not complete", async () => {
    mocks.getStyleAgentWorkflow.mockResolvedValueOnce({
      workflow_id: "agw_1",
      status: "timed_out",
      started_at: "2026-01-01T00:00:00Z",
    });
    expect(await analyzeFiles("k", ["a.md"], options, reader())).toEqual([]);
  });

  it("leaves out a document whose result cannot be fetched (non-fatal)", async () => {
    mocks.getStyleAgentWorkflow.mockRejectedValueOnce(new MarkupApiError("not found", 404));
    expect(await analyzeFiles("k", ["a.md"], options, reader())).toEqual([]);
  });

  it("leaves out a file that can no longer be read when its result arrives", async () => {
    const readFileContent = vi
      .fn<(filePath: string) => Promise<string | null>>()
      .mockResolvedValueOnce("content")
      .mockResolvedValueOnce(null);
    expect(await analyzeFiles("k", ["a.md"], options, readFileContent)).toEqual([]);
  });

  it("matches report items to files by document_ref", async () => {
    const create = mocks.createStyleAgentBatch.getMockImplementation();
    if (!create) throw new Error("fake batch API is not installed");
    mocks.createStyleAgentBatch.mockImplementationOnce(async (apiKey, body, key) => {
      const accepted = await create(apiKey, body, key);
      api.batches[0].items[1].document_ref = "someone-elses.md";
      return accepted;
    });

    const results = await analyzeFiles("k", ["a.md", "b.md"], options, reader());

    expect(results.map((r) => r.filePath)).toEqual(["a.md"]);
    expect(core.error).toHaveBeenCalledWith(
      "b.md was not analyzed: it is missing from the batch report",
    );
  });

  it("aborts on a fatal error and stops fetching the queued results", async () => {
    mocks.getStyleAgentWorkflow.mockRejectedValue(new MarkupApiError("down", 503));

    await expect(analyzeFiles("k", fileNames(12), options, reader())).rejects.toThrow("down");

    // Only the fetches already in flight reach the API; the queued ones bail.
    expect(mocks.getStyleAgentWorkflow.mock.calls.length).toBeLessThan(12);
  });
});

describe("analyzeFiles: job cancellation", () => {
  it("cancels the running batches and exits when the job is cancelled", async () => {
    vi.useFakeTimers();
    const handlers = new Map<string, (signal: NodeJS.Signals) => void>();
    vi.spyOn(process, "once").mockImplementation(((
      event: string,
      listener: (signal: NodeJS.Signals) => void,
    ) => {
      handlers.set(event, listener);
      return process;
    }) as typeof process.once);
    const off = vi.spyOn(process, "off").mockImplementation(() => process);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    api.initialStatus = "pending";
    const promise = analyzeFiles("k", ["a.md"], options, reader());
    await vi.advanceTimersByTimeAsync(0);

    handlers.get("SIGTERM")?.("SIGTERM");
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(mocks.cancelStyleAgentBatch).toHaveBeenCalledExactlyOnceWith("k", "agbw_1");
    expect(exit).toHaveBeenCalledWith(1);

    await promise;
    expect(off).toHaveBeenCalledWith("SIGINT", handlers.get("SIGINT"));
    expect(off).toHaveBeenCalledWith("SIGTERM", handlers.get("SIGTERM"));
  });

  it("leaves no signal handlers behind after a run", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    await analyzeFiles("k", ["a.md"], options, reader());
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });
});
