/**
 * Style-agent analysis orchestration.
 *
 * Files are sent to the style agent batch API in requests of up to 20
 * documents. The batch report is polled until the batch stops running, then
 * each completed document's result is fetched by workflow id and mapped into
 * our `AnalysisResult` shape.
 */

import { randomUUID } from "node:crypto";
import * as core from "@actions/core";
import {
  appendStyleAgentBatchItems,
  cancelStyleAgentBatch,
  createStyleAgentBatch,
  getStyleAgentBatch,
  getStyleAgentWorkflow,
  isFatalApiError,
  MarkupApiError,
} from "./markup-api-client.js";
import {
  AnalysisIssue,
  AnalysisOptions,
  AnalysisResult,
  BatchCounts,
  BatchItemResponse,
  BatchItemsRequest,
  StyleAgentIssue,
  WorkflowStatusResponse,
} from "../types/index.js";
import { getFileBasename, getLineContextAtIndex } from "../utils/file-utils.js";
import { computeIssueCounts } from "../utils/issue-utils.js";
import { processWithConcurrency } from "../utils/batch-utils.js";
import {
  BATCH_LIMITS,
  BATCH_STALL_TIMEOUT_MS,
  MAX_CONCURRENT_RESULT_FETCHES,
  POLL_INTERVAL_MS,
} from "../constants/index.js";

type ReadFileContent = (filePath: string) => Promise<string | null>;

interface BatchDocument {
  filePath: string;
  content: string;
}

/** A batch this run created. */
interface SubmittedBatch {
  batchId: string;
  itemCount: number;
  /** The API refused an append, so the batch takes no more documents. */
  sealed: boolean;
  /** Not yet seen to stop, and not cancelled by us. */
  running: boolean;
}

interface AnalysisRun {
  apiKey: string;
  options: AnalysisOptions;
  readFileContent: ReadFileContent;
  batches: SubmittedBatch[];
  /** Paths the API accepted. Each is the `document_ref` of its batch item. */
  submitted: Set<string>;
}

function buildAnalysisIssues(
  content: string,
  issues: StyleAgentIssue[] | undefined,
): AnalysisIssue[] {
  if (!issues || issues.length === 0) return [];
  return issues.map((issue) => {
    const startIndex = issue.position?.start;
    if (typeof startIndex !== "number") {
      // No position → can't anchor an inline review comment. Surface with
      // line/column 0 so downstream code skips it for inline comments (which
      // require line > 0) but still counts it in summary totals.
      return { issue, line: 0, column: 0, lineText: "" };
    }
    const { line, column, lineText } = getLineContextAtIndex(content, startIndex);
    return { issue, line, column, lineText };
  });
}

function toAnalysisResult(
  filePath: string,
  content: string,
  response: WorkflowStatusResponse,
): AnalysisResult {
  const issues = buildAnalysisIssues(content, response.result?.issues);
  return {
    filePath,
    workflowId: response.workflow_id,
    status: response.status,
    documentRef: response.document_ref ?? undefined,
    scores: response.result?.quality ?? null,
    analysis: response.result?.analysis ?? null,
    issues,
    issueCounts: computeIssueCounts(issues),
    timestamp: new Date().toISOString(),
  };
}

function exceedsTextLimit(content: string): boolean {
  const limit = BATCH_LIMITS.TEXT_LENGTH;
  // `length` counts UTF-16 code units and the API counts code points. A code
  // point is one or two units, so only the range in between needs counting.
  if (content.length <= limit) return false;
  if (content.length > limit * 2) return true;
  return Array.from(content).length > limit;
}

/**
 * Read one file and check it against the limits of a batch item. One invalid
 * item makes the API reject its whole request, so a file the API cannot take
 * is skipped here with a warning instead of being sent.
 */
async function readDocument(
  filePath: string,
  readFileContent: ReadFileContent,
): Promise<BatchDocument | null> {
  if (filePath.length > BATCH_LIMITS.DOCUMENT_REF_LENGTH) {
    core.warning(
      `Skipping ${filePath}: its path is longer than ${BATCH_LIMITS.DOCUMENT_REF_LENGTH.toString()} characters`,
    );
    return null;
  }
  const content = await readFileContent(filePath);
  if (content === null) return null;
  if (content.length === 0) {
    core.warning(`Skipping ${filePath}: the file is empty`);
    return null;
  }
  if (exceedsTextLimit(content)) {
    core.warning(
      `Skipping ${filePath}: it is longer than ${BATCH_LIMITS.TEXT_LENGTH.toString()} characters, the most the style agent checks in one document`,
    );
    return null;
  }
  return { filePath, content };
}

/**
 * Send one request of documents: appended to the newest batch while it takes
 * more, otherwise as a new batch. A batch seals once it holds 5,100
 * documents, once every document in it has finished, or when it is cancelled
 * or expires; an append to a sealed batch is rejected with 409.
 */
async function sendDocuments(run: AnalysisRun, documents: BatchDocument[]): Promise<void> {
  const body: BatchItemsRequest = {
    items: documents.map(({ filePath, content }) => ({
      text: content,
      document_name: getFileBasename(filePath),
      document_ref: filePath,
    })),
    defaults: { style_guide_id: run.options.styleGuideId },
  };

  const current = run.batches.at(-1);
  if (
    current &&
    !current.sealed &&
    current.itemCount + documents.length <= BATCH_LIMITS.ITEMS_PER_BATCH
  ) {
    try {
      await appendStyleAgentBatchItems(run.apiKey, current.batchId, body, randomUUID());
      current.itemCount += documents.length;
      return;
    } catch (error) {
      if (!(error instanceof MarkupApiError && error.status === 409)) throw error;
      current.sealed = true;
      core.info(`Batch ${current.batchId} takes no more documents; starting a new batch`);
    }
  }

  const accepted = await createStyleAgentBatch(run.apiKey, body, randomUUID());
  run.batches.push({
    batchId: accepted.batch_id,
    itemCount: documents.length,
    sealed: false,
    running: true,
  });
  const expiry = accepted.expires_at ? ` (expires ${accepted.expires_at})` : "";
  core.info(`📦 Created batch ${accepted.batch_id}${expiry}`);
}

/**
 * Submit one request of documents. A request the API rejects as too large
 * (413) or as holding an invalid item (422) is split in half and retried,
 * down to a single document, so one bad file costs only itself. Other
 * non-fatal failures drop the request's files; fatal ones (401/403/5xx)
 * abort the run.
 */
async function submitDocuments(run: AnalysisRun, documents: BatchDocument[]): Promise<void> {
  try {
    await sendDocuments(run, documents);
    for (const { filePath } of documents) run.submitted.add(filePath);
  } catch (error) {
    if (isFatalApiError(error)) throw error;
    const rejected =
      error instanceof MarkupApiError && (error.status === 413 || error.status === 422);
    if (rejected && documents.length > 1) {
      const middle = Math.ceil(documents.length / 2);
      await submitDocuments(run, documents.slice(0, middle));
      await submitDocuments(run, documents.slice(middle));
      return;
    }
    for (const { filePath } of documents) {
      core.error(`Failed to submit ${filePath}: ${String(error)}`);
    }
  }
}

/**
 * Read the files and submit them in requests of up to 20. Files are read as
 * their request fills, so at most one request's worth of content is held.
 */
async function submitFiles(run: AnalysisRun, files: string[]): Promise<void> {
  let documents: BatchDocument[] = [];
  for (const filePath of files) {
    const document = await readDocument(filePath, run.readFileContent);
    if (document === null) continue;
    documents.push(document);
    if (documents.length === BATCH_LIMITS.ITEMS_PER_REQUEST) {
      await submitDocuments(run, documents);
      documents = [];
    }
  }
  if (documents.length > 0) await submitDocuments(run, documents);
}

function describeProgress(counts: BatchCounts): string {
  const finished = counts.completed + counts.failed + counts.cancelled;
  return [
    `${finished.toString()}/${counts.total.toString()} finished`,
    `${counts.running.toString()} running`,
    `${counts.pending.toString()} pending`,
    `${counts.failed.toString()} failed`,
  ].join(", ");
}

/** A failed poll worth another try: a server error, a rate limit, or a
 * network error. */
function isTransientPollError(error: unknown): boolean {
  if (error instanceof MarkupApiError) return error.status >= 500 || error.status === 429;
  return true;
}

/** Cancel a batch, best effort: a failure to cancel is logged, never thrown. */
async function cancelBatch(apiKey: string, batch: SubmittedBatch): Promise<void> {
  batch.running = false;
  try {
    await cancelStyleAgentBatch(apiKey, batch.batchId);
    core.info(`🛑 Cancelled batch ${batch.batchId}`);
  } catch (error) {
    // 409: every document had already finished, so there was nothing to cancel.
    if (error instanceof MarkupApiError && error.status === 409) return;
    core.warning(`Could not cancel batch ${batch.batchId}: ${String(error)}`);
  }
}

async function cancelRunningBatches(run: AnalysisRun): Promise<void> {
  await Promise.all(
    run.batches.filter((batch) => batch.running).map((batch) => cancelBatch(run.apiKey, batch)),
  );
}

/**
 * Poll the batch report until the batch stops running. Only the counts are
 * read (one item per page), so a poll is one request whatever the size of the
 * batch. A batch whose counts stop changing for `BATCH_STALL_TIMEOUT_MS` is
 * cancelled; what it finished is still collected. Transient poll failures are
 * retried inside that same window, so one blip does not discard the batch.
 */
async function waitForBatch(run: AnalysisRun, batch: SubmittedBatch): Promise<void> {
  let lastProgress = "";
  let lastProgressAt = Date.now();

  for (;;) {
    try {
      const report = await getStyleAgentBatch(run.apiKey, batch.batchId, { itemLimit: 1 });
      const progress = describeProgress(report.counts);
      if (report.status !== "running") {
        batch.running = false;
        const reason = report.cancel_reason ? ` (${report.cancel_reason})` : "";
        core.info(`Batch ${batch.batchId} ${report.status}${reason}: ${progress}`);
        return;
      }
      if (progress !== lastProgress) {
        lastProgress = progress;
        lastProgressAt = Date.now();
        core.info(`⏳ Batch ${batch.batchId}: ${progress}`);
      }
    } catch (error) {
      if (!isTransientPollError(error)) throw error;
      core.warning(`Could not read batch ${batch.batchId}; retrying: ${String(error)}`);
    }

    if (Date.now() - lastProgressAt >= BATCH_STALL_TIMEOUT_MS) {
      const minutes = Math.round(BATCH_STALL_TIMEOUT_MS / 60_000);
      core.error(
        `Batch ${batch.batchId} made no progress for ${minutes.toString()} minutes; cancelling it`,
      );
      await cancelBatch(run.apiKey, batch);
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/** Every item of a batch, read from the report page by page. */
async function listBatchItems(apiKey: string, batchId: string): Promise<BatchItemResponse[]> {
  const items: BatchItemResponse[] = [];
  for (;;) {
    const report = await getStyleAgentBatch(apiKey, batchId, {
      itemLimit: BATCH_LIMITS.REPORT_PAGE_SIZE,
      itemOffset: items.length,
    });
    items.push(...report.items);
    if (report.items.length === 0 || items.length >= report.item_count) return items;
  }
}

/**
 * Turn one batch item into an `AnalysisResult`. Returns `null` when the
 * document was not analyzed (it failed, was cancelled, or its result could
 * not be read) and throws on fatal API errors (401/403/5xx).
 */
async function fetchResult(
  run: AnalysisRun,
  item: BatchItemResponse,
  filePath: string,
): Promise<AnalysisResult | null> {
  if (item.status !== "completed") {
    const category = item.error_category ? ` (${item.error_category} error)` : "";
    core.error(`${filePath} was not analyzed: check ${item.status}${category}`);
    return null;
  }
  try {
    const workflow = await getStyleAgentWorkflow(run.apiKey, item.workflow_id);
    if (workflow.status !== "completed") {
      core.error(
        `Workflow ${item.workflow_id} for ${filePath} ended with status: ${workflow.status}`,
      );
      return null;
    }
    // Read again rather than kept from submission: holding every document of
    // a large batch in memory is not worth saving one local read.
    const content = await run.readFileContent(filePath);
    if (content === null) return null;
    return toAnalysisResult(filePath, content, workflow);
  } catch (error) {
    core.error(`Failed to read the result for ${filePath}: ${String(error)}`);
    if (isFatalApiError(error)) throw error;
    return null;
  }
}

/**
 * Read every batch's items and fetch the result of each completed document.
 * Items are matched to files by `document_ref`, which we set to the path.
 *
 * Note: `processWithConcurrency` uses `Promise.allSettled` internally, which
 * would swallow a raw `throw` from the processor. The first fatal error is
 * kept, queued fetches bail without calling the API, and it is rethrown once
 * everything has settled.
 */
async function collectResults(run: AnalysisRun): Promise<Map<string, AnalysisResult>> {
  const documents: { item: BatchItemResponse; filePath: string }[] = [];
  const reported = new Set<string>();
  for (const batch of run.batches) {
    for (const item of await listBatchItems(run.apiKey, batch.batchId)) {
      const filePath = item.document_ref;
      if (!filePath || !run.submitted.has(filePath) || reported.has(filePath)) continue;
      reported.add(filePath);
      documents.push({ item, filePath });
    }
  }
  for (const filePath of run.submitted) {
    if (!reported.has(filePath)) {
      core.error(`${filePath} was not analyzed: it is missing from the batch report`);
    }
  }

  const fatal: { error?: MarkupApiError } = {};
  const fetched = await processWithConcurrency(
    documents,
    async ({ item, filePath }) => {
      if (fatal.error) return null;
      try {
        return await fetchResult(run, item, filePath);
      } catch (error) {
        // First fatal error wins; later ones are ignored.
        if (isFatalApiError(error)) fatal.error ??= error;
        return null;
      }
    },
    MAX_CONCURRENT_RESULT_FETCHES,
  );
  if (fatal.error) throw fatal.error;

  const results = new Map<string, AnalysisResult>();
  for (const result of fetched) {
    if (result !== null) results.set(result.filePath, result);
  }
  return results;
}

/**
 * Cancel this run's batches when the job itself is cancelled, for example
 * when a newer commit supersedes it under `cancel-in-progress`. Otherwise the
 * documents of a dead job would stay queued against the organization's batch
 * capacity. Returns a function that removes the handlers again.
 */
function cancelBatchesOnSignal(run: AnalysisRun): () => void {
  const onSignal = (signal: NodeJS.Signals): void => {
    core.warning(`Received ${signal}; cancelling the running batches`);
    void cancelRunningBatches(run).finally(() => process.exit(1));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

/**
 * Analyze files through the style agent batch API. Returns one result per
 * analyzed file, in the order of `files`.
 *
 * Fatal API errors (401/403/5xx) abort the whole run: the batches still
 * running are cancelled and the error is rethrown so the action surfaces it
 * as a top-level failure. A file that cannot be sent, or whose check does not
 * complete, is logged and left out of the result list.
 */
export async function analyzeFiles(
  apiKey: string,
  files: string[],
  options: AnalysisOptions,
  readFileContent: ReadFileContent,
): Promise<AnalysisResult[]> {
  if (files.length === 0) return [];

  core.info(`🚀 Analyzing ${files.length.toString()} file(s) through the style agent batch API`);

  const run: AnalysisRun = {
    apiKey,
    options,
    readFileContent,
    batches: [],
    submitted: new Set(),
  };
  const removeSignalHandlers = cancelBatchesOnSignal(run);
  try {
    await submitFiles(run, [...new Set(files)]);
    for (const batch of run.batches) {
      await waitForBatch(run, batch);
    }
    const results = await collectResults(run);
    return files.flatMap((filePath) => results.get(filePath) ?? []);
  } catch (error) {
    await cancelRunningBatches(run);
    throw error;
  } finally {
    removeSignalHandlers();
  }
}
