import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

import {
  MarkupApiError,
  appendStyleAgentBatchItems,
  assertStyleAgentEnabled,
  cancelStyleAgentBatch,
  createStyleAgentBatch,
  getStyleAgentBatch,
  getStyleAgentConfig,
  getStyleAgentWorkflow,
  isFatalApiError,
  listStyleGuides,
} from "../../src/services/markup-api-client.js";
import type {
  BatchItemsRequest,
  OrganizationConfigResponse,
  StyleGuide,
} from "../../src/types/index.js";

type FetchResp = {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  headers: { get: (name: string) => string | null };
};

function makeResp(
  body: unknown,
  init: { ok?: boolean; status?: number; headers?: Record<string, string> } = {},
): FetchResp {
  const status = init.status ?? 200;
  const headerMap = init.headers ?? {};
  return {
    ok: init.ok ?? status < 400,
    status,
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
    headers: {
      get: (name: string): string | null => {
        const lower = name.toLowerCase();
        if (lower in headerMap) return headerMap[lower];
        if (name in headerMap) return headerMap[name];
        return null;
      },
    },
  };
}

const fetchMock = vi.fn();
globalThis.fetch = fetchMock;

beforeEach(() => {
  fetchMock.mockReset();
});

describe("markup-api-client request", () => {
  it("sends auth + integration headers on GET", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResp({
        is_acrolinx_classic: false,
        style_agent: "enabled",
        style_agent_numeric_scoring: true,
      }),
    );
    const config = await getStyleAgentConfig("test-key");
    expect(config.style_agent_numeric_scoring).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.markup.ai/style-agent/config");
    expect(init.method).toBe("GET");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
    expect(headers["x-integration-id"]).toBe("markupai-content-guardian-action");
  });

  it("throws MarkupApiError on 401 with extracted message + request_id", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResp({ detail: "Not authenticated.", request_id: "req-42" }, { ok: false, status: 401 }),
    );
    await expect(getStyleAgentConfig("bad")).rejects.toMatchObject({
      name: "MarkupApiError",
      status: 401,
      requestId: "req-42",
      message: "Not authenticated.",
    });
  });

  it("retries once on 5xx and succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(
        makeResp({ detail: "boom", request_id: "r1" }, { ok: false, status: 502 }),
      )
      .mockResolvedValueOnce(
        makeResp({
          is_acrolinx_classic: false,
          style_agent: "enabled",
          style_agent_numeric_scoring: false,
        }),
      );
    const config = await getStyleAgentConfig("k");
    expect(config.style_agent).toBe("enabled");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry on 4xx", async () => {
    fetchMock.mockResolvedValueOnce(makeResp({ detail: "bad" }, { ok: false, status: 422 }));
    await expect(getStyleAgentConfig("k")).rejects.toBeInstanceOf(MarkupApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries on 429 with backoff and succeeds", async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(
          makeResp(
            { detail: "Rate limited" },
            { ok: false, status: 429, headers: { "retry-after": "0" } },
          ),
        )
        .mockResolvedValueOnce(
          makeResp({
            is_acrolinx_classic: false,
            style_agent: "enabled",
            style_agent_numeric_scoring: false,
          }),
        );
      const promise = getStyleAgentConfig("k");
      // Drain timers so the backoff sleep resolves.
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await promise;
      expect(result.style_agent).toBe("enabled");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors the Retry-After HTTP header on 429 (not just the JSON body)", async () => {
    vi.useFakeTimers();
    try {
      // First response: 429 with Retry-After: 7. Second: success.
      fetchMock
        .mockResolvedValueOnce(
          makeResp(
            { detail: "Rate limited" },
            { ok: false, status: 429, headers: { "retry-after": "7" } },
          ),
        )
        .mockResolvedValueOnce(
          makeResp({
            is_acrolinx_classic: false,
            style_agent: "enabled",
            style_agent_numeric_scoring: false,
          }),
        );
      const promise = getStyleAgentConfig("k");
      // Advance less than 7s — the second request should NOT have been issued.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // Advance past the 7s backoff — now the retry fires.
      await vi.advanceTimersByTimeAsync(3_000);
      const result = await promise;
      expect(result.style_agent).toBe("enabled");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after two 429 retries", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue(
        makeResp(
          { detail: "Rate limited" },
          { ok: false, status: 429, headers: { "retry-after": "0" } },
        ),
      );
      const promise = getStyleAgentConfig("k");
      const assertion = expect(promise).rejects.toMatchObject({ status: 429 });
      await vi.advanceTimersByTimeAsync(60_000);
      await assertion;
      // initial + 2 retries = 3
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("listStyleGuides", () => {
  it("calls the style-guides endpoint and filters to enabled style guides", async () => {
    const styleGuides: StyleGuide[] = [
      { id: "a", display_name: "A", is_default: false, enabled: true },
      { id: "b", display_name: "B", is_default: false, enabled: false },
    ];
    fetchMock.mockResolvedValueOnce(makeResp(styleGuides));
    const result = await listStyleGuides("k");
    expect(result.map((sg) => sg.id)).toEqual(["a"]);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("https://api.markup.ai/style-agent/style-guides");
  });

  it("returns [] when API returns null", async () => {
    fetchMock.mockResolvedValueOnce(makeResp(null));
    expect(await listStyleGuides("k")).toEqual([]);
  });

  it("falls back to the deprecated /targets endpoint on a 404", async () => {
    const styleGuides: StyleGuide[] = [
      { id: "a", display_name: "A", is_default: false, enabled: true },
    ];
    fetchMock
      .mockResolvedValueOnce(makeResp({ detail: "Not found" }, { ok: false, status: 404 }))
      .mockResolvedValueOnce(makeResp(styleGuides));
    const result = await listStyleGuides("k");
    expect(result.map((sg) => sg.id)).toEqual(["a"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [styleGuidesUrl] = fetchMock.mock.calls[0] as [string];
    const [targetsUrl] = fetchMock.mock.calls[1] as [string];
    expect(styleGuidesUrl).toBe("https://api.markup.ai/style-agent/style-guides");
    expect(targetsUrl).toBe("https://api.markup.ai/style-agent/targets");
  });

  it("does not fall back on non-404 errors", async () => {
    fetchMock.mockResolvedValueOnce(makeResp({ detail: "bad" }, { ok: false, status: 422 }));
    await expect(listStyleGuides("k")).rejects.toBeInstanceOf(MarkupApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("assertStyleAgentEnabled", () => {
  const base: OrganizationConfigResponse = {
    is_acrolinx_classic: false,
    style_agent: "disabled",
    style_agent_numeric_scoring: false,
  };

  it("passes for enabled mode", () => {
    expect(() => {
      assertStyleAgentEnabled({ ...base, style_agent: "enabled" });
    }).not.toThrow();
  });

  it("passes for enabled_terminology", () => {
    expect(() => {
      assertStyleAgentEnabled({ ...base, style_agent: "enabled_terminology" });
    }).not.toThrow();
  });

  it("throws for disabled", () => {
    expect(() => {
      assertStyleAgentEnabled(base);
    }).toThrow(/not enabled/);
  });
});

describe("style agent batch endpoints", () => {
  const body: BatchItemsRequest = {
    items: [{ text: "hi", document_name: "a.md", document_ref: "docs/a.md" }],
    defaults: { style_guide_id: "sg_x" },
  };
  const accepted = {
    batch_id: "agbw_1",
    status: "running",
    item_count: 1,
    created_at: "2026-01-01T00:00:00Z",
    items: [{ item_id: "i1", document_ref: "docs/a.md", workflow_id: "agw_1", status: "pending" }],
  };
  const report = {
    batch_id: "agbw_1",
    status: "running",
    sealed: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    item_count: 1,
    counts: { total: 1, pending: 1, running: 0, completed: 0, failed: 0, cancelled: 0 },
    items: [],
  };

  function lastCall(): { url: string; init: RequestInit; headers: Record<string, string> } {
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    return { url, init, headers: init.headers as Record<string, string> };
  }

  it("creates a batch with the documents and an idempotency key", async () => {
    fetchMock.mockResolvedValueOnce(makeResp(accepted, { status: 202 }));
    const resp = await createStyleAgentBatch("k", body, "key-1");
    expect(resp.batch_id).toBe("agbw_1");
    const { url, init, headers } = lastCall();
    expect(url).toBe("https://api.markup.ai/style-agent/batch");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(body);
    expect(headers["Idempotency-Key"]).toBe("key-1");
    expect(headers.Authorization).toBe("Bearer k");
    expect(headers["x-integration-id"]).toBe("markupai-content-guardian-action");
  });

  it("sends the same idempotency key when a create is retried after a 5xx", async () => {
    fetchMock
      .mockResolvedValueOnce(makeResp({ detail: "boom" }, { ok: false, status: 502 }))
      .mockResolvedValueOnce(makeResp(accepted, { status: 202 }));
    await createStyleAgentBatch("k", body, "key-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const keys = fetchMock.mock.calls.map(
      ([, init]) => ((init as RequestInit).headers as Record<string, string>)["Idempotency-Key"],
    );
    expect(keys).toEqual(["key-1", "key-1"]);
  });

  it("appends documents to a batch, URL-encoding its id", async () => {
    fetchMock.mockResolvedValueOnce(makeResp(accepted, { status: 202 }));
    await appendStyleAgentBatchItems("k", "agbw/1", body, "key-2");
    const { url, init, headers } = lastCall();
    expect(url).toBe("https://api.markup.ai/style-agent/batch/agbw%2F1/items");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(body);
    expect(headers["Idempotency-Key"]).toBe("key-2");
  });

  it("surfaces a 409 from append without retrying", async () => {
    fetchMock.mockResolvedValueOnce(makeResp({ detail: "sealed" }, { ok: false, status: 409 }));
    await expect(appendStyleAgentBatchItems("k", "agbw_1", body, "key-3")).rejects.toMatchObject({
      status: 409,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads one page of the batch report", async () => {
    fetchMock.mockResolvedValueOnce(makeResp(report));
    const resp = await getStyleAgentBatch("k", "agbw_1", { itemLimit: 100, itemOffset: 200 });
    expect(resp.counts.pending).toBe(1);
    const { url, init } = lastCall();
    expect(url).toBe(
      "https://api.markup.ai/style-agent/batch/agbw_1?item_limit=100&item_offset=200",
    );
    expect(init.method).toBe("GET");
  });

  it("reads the batch report from the first item by default", async () => {
    fetchMock.mockResolvedValueOnce(makeResp(report));
    await getStyleAgentBatch("k", "agbw_1", { itemLimit: 1 });
    expect(lastCall().url).toBe(
      "https://api.markup.ai/style-agent/batch/agbw_1?item_limit=1&item_offset=0",
    );
  });

  it("cancels a batch", async () => {
    fetchMock.mockResolvedValueOnce(makeResp({ ...report, status: "cancelled" }, { status: 202 }));
    const resp = await cancelStyleAgentBatch("k", "agbw_1");
    expect(resp.status).toBe("cancelled");
    const { url, init } = lastCall();
    expect(url).toBe("https://api.markup.ai/style-agent/batch/agbw_1/cancel?item_limit=1");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
  });

  it("fetches a document's workflow, URL-encoding its id", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResp({ workflow_id: "w/1", status: "completed", started_at: "2026-01-01" }),
    );
    const resp = await getStyleAgentWorkflow("k", "w/1");
    expect(resp.status).toBe("completed");
    expect(lastCall().url).toBe("https://api.markup.ai/style-agent/workflows/w%2F1");
  });
});

describe("isFatalApiError", () => {
  it("treats 401/403/5xx as fatal", () => {
    expect(isFatalApiError(new MarkupApiError("x", 401))).toBe(true);
    expect(isFatalApiError(new MarkupApiError("x", 403))).toBe(true);
    expect(isFatalApiError(new MarkupApiError("x", 503))).toBe(true);
  });
  it("does not treat 4xx (non-auth) as fatal", () => {
    expect(isFatalApiError(new MarkupApiError("x", 404))).toBe(false);
    expect(isFatalApiError(new MarkupApiError("x", 422))).toBe(false);
  });
  it("returns false for non-MarkupApiError", () => {
    expect(isFatalApiError(new Error("nope"))).toBe(false);
  });
});
