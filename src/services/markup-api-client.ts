/**
 * Direct client for the Markup AI API.
 *
 * Replaces `@markupai/toolkit`. Calls `https://api.markup.ai/` via `fetch`:
 * the style agent's config and style guides, its batch endpoints
 * (`/style-agent/batch`), and the per-document workflow result.
 */

import * as core from "@actions/core";
import { API_BASE_URL, INTEGRATION_ID, ERROR_MESSAGES } from "../constants/index.js";
import type {
  BatchAcceptedResponse,
  BatchItemsRequest,
  BatchReportResponse,
  OrganizationConfigResponse,
  StyleGuide,
  WorkflowStatusResponse,
} from "../types/index.js";

export class MarkupApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly requestId?: string,
    public readonly body?: unknown,
    /** Parsed `Retry-After` HTTP header value, in seconds, when present. */
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "MarkupApiError";
  }
}

interface RequestOptions {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Extra request headers, e.g. `Idempotency-Key`. */
  headers?: Record<string, string>;
}

function buildUrl(path: string, query?: RequestOptions["query"]): string {
  const url = new URL(path.replace(/^\//, ""), API_BASE_URL);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

function extractMessage(body: unknown, fallback: string): { message: string; requestId?: string } {
  if (body && typeof body === "object") {
    const obj = body as Record<string, unknown>;
    const detail = typeof obj.detail === "string" ? obj.detail : undefined;
    const message = typeof obj.message === "string" ? obj.message : undefined;
    const errorField = typeof obj.error === "string" ? obj.error : undefined;
    const requestId = typeof obj.request_id === "string" ? obj.request_id : undefined;
    return { message: detail ?? message ?? errorField ?? fallback, requestId };
  }
  return { message: fallback };
}

interface RequestResult<T> {
  body: T;
  retryAfterSeconds?: number;
}

async function request<T>(apiKey: string, options: RequestOptions): Promise<RequestResult<T>> {
  const url = buildUrl(options.path, options.query);
  const headers: Record<string, string> = {
    ...options.headers,
    Authorization: `Bearer ${apiKey}`,
    "x-integration-id": INTEGRATION_ID,
    Accept: "application/json",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(url, {
    method: options.method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  const text = await response.text();
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  // Capture Retry-After on every response — it's almost always set on 429,
  // sometimes on 503, and occasionally on 2xx (advisory). Threaded through
  // both the error path and the success path so waitForRateLimit can honor it.
  const retryAfterHeader = response.headers.get("retry-after");
  const retryAfterRaw = retryAfterHeader === null ? NaN : Number(retryAfterHeader);
  const retryAfterSeconds = Number.isFinite(retryAfterRaw) ? retryAfterRaw : undefined;

  if (!response.ok) {
    const { message, requestId } = extractMessage(
      parsed,
      `${options.method} ${options.path} failed with ${response.status.toString()}`,
    );
    throw new MarkupApiError(message, response.status, requestId, parsed, retryAfterSeconds);
  }

  return { body: parsed as T, retryAfterSeconds };
}

const DEFAULT_RATE_LIMIT_BACKOFF_MS = 6_500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickNumber(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function parseRetryAfter(error: MarkupApiError): number | undefined {
  // HTTP Retry-After header (in seconds) takes priority over body fields.
  if (typeof error.retryAfterSeconds === "number") {
    return error.retryAfterSeconds * 1000;
  }
  const body = error.body;
  if (!body || typeof body !== "object") return undefined;
  const seconds = pickNumber(body as Record<string, unknown>, "retry_after", "retry_after_seconds");
  return seconds === undefined ? undefined : seconds * 1000;
}

const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_TRANSIENT_RETRIES = 1;

function isRateLimit(error: unknown): error is MarkupApiError {
  return error instanceof MarkupApiError && error.status === 429;
}

function isRetryableTransient(error: unknown): boolean {
  if (error instanceof MarkupApiError) {
    return error.status >= 500;
  }
  return error instanceof Error;
}

async function waitForRateLimit(
  error: MarkupApiError,
  attempt: number,
  options: RequestOptions,
): Promise<void> {
  const backoff = parseRetryAfter(error) ?? DEFAULT_RATE_LIMIT_BACKOFF_MS * (attempt + 1);
  core.warning(
    `Rate limited on ${options.method} ${options.path}; waiting ${Math.round(backoff).toString()}ms before retry ${(attempt + 1).toString()}/${MAX_RATE_LIMIT_RETRIES.toString()}`,
  );
  await sleep(backoff);
}

/**
 * Wraps `request` with:
 * - up to MAX_TRANSIENT_RETRIES retries on 5xx / network errors
 * - up to MAX_RATE_LIMIT_RETRIES retries on 429 (rate limit) with backoff
 *   honoring the `Retry-After` header (and `retry_after` body fields as a
 *   fallback)
 *
 * Both retries flow through the same loop so a transient → 429 (or vice
 * versa) cascade is handled correctly — a retry that itself throws is caught
 * by the next iteration's try block.
 */
async function requestWithRetry<T>(apiKey: string, options: RequestOptions): Promise<T> {
  let rateLimitAttempts = 0;
  let transientAttempts = 0;

  for (;;) {
    try {
      const result = await request<T>(apiKey, options);
      return result.body;
    } catch (error) {
      if (isRateLimit(error)) {
        if (rateLimitAttempts >= MAX_RATE_LIMIT_RETRIES) throw error;
        await waitForRateLimit(error, rateLimitAttempts, options);
        rateLimitAttempts++;
        continue;
      }
      if (isRetryableTransient(error)) {
        if (transientAttempts >= MAX_TRANSIENT_RETRIES) throw error;
        core.warning(`Retrying ${options.method} ${options.path}: ${String(error)}`);
        transientAttempts++;
        continue;
      }
      throw error;
    }
  }
}

export async function getStyleAgentConfig(apiKey: string): Promise<OrganizationConfigResponse> {
  return requestWithRetry<OrganizationConfigResponse>(apiKey, {
    method: "GET",
    path: "style-agent/config",
  });
}

export function assertStyleAgentEnabled(config: OrganizationConfigResponse): void {
  if (config.style_agent !== "enabled" && config.style_agent !== "enabled_terminology") {
    throw new Error(ERROR_MESSAGES.STYLE_AGENT_DISABLED);
  }
}

export async function listStyleGuides(apiKey: string): Promise<StyleGuide[]> {
  let styleGuides: StyleGuide[] | null;
  try {
    styleGuides = await requestWithRetry<StyleGuide[] | null>(apiKey, {
      method: "GET",
      path: "style-agent/style-guides",
    });
  } catch (error) {
    // Defensive fallback for any environment still on the deprecated route.
    // Prod has migrated to /style-guides; this only fires on a 404 from an
    // older deployment and is otherwise a no-op.
    if (error instanceof MarkupApiError && error.status === 404) {
      styleGuides = await requestWithRetry<StyleGuide[] | null>(apiKey, {
        method: "GET",
        path: "style-agent/targets",
      });
    } else {
      throw error;
    }
  }
  if (!Array.isArray(styleGuides)) {
    return [];
  }
  return styleGuides.filter((sg) => sg.enabled);
}

/**
 * Create a batch from up to 20 documents and start checking them. The
 * `Idempotency-Key` makes the retry in `requestWithRetry` safe: the same key
 * and payload replay the original 202 instead of creating a second batch.
 */
export async function createStyleAgentBatch(
  apiKey: string,
  body: BatchItemsRequest,
  idempotencyKey: string,
): Promise<BatchAcceptedResponse> {
  return requestWithRetry<BatchAcceptedResponse>(apiKey, {
    method: "POST",
    path: "style-agent/batch",
    headers: { "Idempotency-Key": idempotencyKey },
    body,
  });
}

/**
 * Append up to 20 more documents to a batch that is still processing.
 * Rejected with 409 once the batch is sealed.
 */
export async function appendStyleAgentBatchItems(
  apiKey: string,
  batchId: string,
  body: BatchItemsRequest,
  idempotencyKey: string,
): Promise<BatchAcceptedResponse> {
  return requestWithRetry<BatchAcceptedResponse>(apiKey, {
    method: "POST",
    path: `style-agent/batch/${encodeURIComponent(batchId)}/items`,
    headers: { "Idempotency-Key": idempotencyKey },
    body,
  });
}

export interface BatchReportPage {
  /** Items to return, 1–100. */
  itemLimit: number;
  itemOffset?: number;
}

/** Live report of a batch: status, counts, and one page of its items. */
export async function getStyleAgentBatch(
  apiKey: string,
  batchId: string,
  { itemLimit, itemOffset = 0 }: BatchReportPage,
): Promise<BatchReportResponse> {
  return requestWithRetry<BatchReportResponse>(apiKey, {
    method: "GET",
    path: `style-agent/batch/${encodeURIComponent(batchId)}`,
    query: { item_limit: itemLimit, item_offset: itemOffset },
  });
}

/**
 * Cancel a batch. Documents that already finished keep their results.
 * Rejected with 409 when every document has already finished.
 */
export async function cancelStyleAgentBatch(
  apiKey: string,
  batchId: string,
): Promise<BatchReportResponse> {
  return requestWithRetry<BatchReportResponse>(apiKey, {
    method: "POST",
    path: `style-agent/batch/${encodeURIComponent(batchId)}/cancel`,
    query: { item_limit: 1 },
  });
}

/** Status and result of one document's check. */
export async function getStyleAgentWorkflow(
  apiKey: string,
  workflowId: string,
): Promise<WorkflowStatusResponse> {
  return requestWithRetry<WorkflowStatusResponse>(apiKey, {
    method: "GET",
    path: `style-agent/workflows/${encodeURIComponent(workflowId)}`,
  });
}

export function isFatalApiError(error: unknown): error is MarkupApiError {
  if (!(error instanceof MarkupApiError)) {
    return false;
  }
  return error.status === 401 || error.status === 403 || error.status >= 500;
}
