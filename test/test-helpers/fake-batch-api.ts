/**
 * In-memory stand-in for the style agent batch endpoints, installed on the
 * mocked functions of `markup-api-client`. Documents complete as soon as they
 * are submitted unless a test stages something else.
 */

import { vi, type Mock } from "vitest";
import type * as client from "../../src/services/markup-api-client.js";
import type {
  BatchAcceptedResponse,
  BatchCounts,
  BatchItemErrorCategory,
  BatchItemResponse,
  BatchItemStatus,
  BatchItemsRequest,
  BatchReportResponse,
  StyleAgentResult,
} from "../../src/types/index.js";

export interface BatchApiMocks {
  createStyleAgentBatch: Mock<typeof client.createStyleAgentBatch>;
  appendStyleAgentBatchItems: Mock<typeof client.appendStyleAgentBatchItems>;
  getStyleAgentBatch: Mock<typeof client.getStyleAgentBatch>;
  cancelStyleAgentBatch: Mock<typeof client.cancelStyleAgentBatch>;
  getStyleAgentWorkflow: Mock<typeof client.getStyleAgentWorkflow>;
}

export function createBatchApiMocks(): BatchApiMocks {
  return {
    createStyleAgentBatch: vi.fn<typeof client.createStyleAgentBatch>(),
    appendStyleAgentBatchItems: vi.fn<typeof client.appendStyleAgentBatchItems>(),
    getStyleAgentBatch: vi.fn<typeof client.getStyleAgentBatch>(),
    cancelStyleAgentBatch: vi.fn<typeof client.cancelStyleAgentBatch>(),
    getStyleAgentWorkflow: vi.fn<typeof client.getStyleAgentWorkflow>(),
  };
}

export interface FakeBatch {
  batchId: string;
  items: BatchItemResponse[];
  cancelled: boolean;
}

export interface FakeBatchApi {
  batches: FakeBatch[];
  /** Status given to each newly submitted document. */
  initialStatus: BatchItemStatus;
  /** Result returned for a completed document's workflow. */
  resultFor: (documentRef: string) => StyleAgentResult;
  /** Set the status of the document with this `document_ref`, whether it has
   * been submitted already or is submitted later. */
  setStatus: (
    documentRef: string,
    status: BatchItemStatus,
    errorCategory?: BatchItemErrorCategory,
  ) => void;
  /** Every `document_ref` submitted so far, in submission order. */
  submittedRefs: () => string[];
}

const TIMESTAMP = "2026-01-01T00:00:00Z";
const TERMINAL: ReadonlySet<BatchItemStatus> = new Set(["completed", "failed", "cancelled"]);

function countItems(items: BatchItemResponse[]): BatchCounts {
  const counts: BatchCounts = {
    total: items.length,
    pending: 0,
    running: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

/**
 * Reset the mocks and give them the fake's behavior. Call it in `beforeEach`
 * so every test starts from an empty API.
 */
export function installFakeBatchApi(mocks: BatchApiMocks): FakeBatchApi {
  let nextId = 1;
  const staged = new Map<
    string,
    { status: BatchItemStatus; error_category: BatchItemErrorCategory | null }
  >();
  const api: FakeBatchApi = {
    batches: [],
    initialStatus: "completed",
    resultFor: () => ({ issues: [] }),
    setStatus(documentRef, status, errorCategory) {
      const outcome = { status, error_category: errorCategory ?? null };
      staged.set(documentRef, outcome);
      for (const batch of api.batches) {
        for (const item of batch.items) {
          if (item.document_ref === documentRef) Object.assign(item, outcome);
        }
      }
    },
    submittedRefs: () =>
      api.batches.flatMap((batch) => batch.items.map((item) => item.document_ref ?? "")),
  };

  const findBatch = (batchId: string): FakeBatch => {
    const batch = api.batches.find((candidate) => candidate.batchId === batchId);
    if (!batch) throw new Error(`fake batch API: unknown batch ${batchId}`);
    return batch;
  };

  const addItems = (batch: FakeBatch, body: BatchItemsRequest): BatchAcceptedResponse => {
    const added = body.items.map((item): BatchItemResponse => {
      const id = nextId++;
      return {
        item_id: `item_${id.toString()}`,
        document_ref: item.document_ref ?? null,
        workflow_id: `agw_${id.toString()}`,
        status: api.initialStatus,
        ...staged.get(item.document_ref ?? ""),
      };
    });
    batch.items.push(...added);
    return {
      batch_id: batch.batchId,
      status: "running",
      item_count: batch.items.length,
      created_at: TIMESTAMP,
      expires_at: "2026-01-02T00:00:00Z",
      items: added,
    };
  };

  const report = (batch: FakeBatch, itemLimit: number, itemOffset: number): BatchReportResponse => {
    const running = batch.items.some((item) => !TERMINAL.has(item.status));
    let status: BatchReportResponse["status"] = running ? "running" : "completed";
    if (batch.cancelled) status = "cancelled";
    return {
      batch_id: batch.batchId,
      status,
      sealed: status !== "running",
      created_at: TIMESTAMP,
      updated_at: TIMESTAMP,
      cancel_reason: batch.cancelled ? "user" : null,
      item_count: batch.items.length,
      counts: countItems(batch.items),
      items: batch.items.slice(itemOffset, itemOffset + itemLimit),
    };
  };

  for (const mock of Object.values(mocks) as Mock[]) mock.mockReset();

  mocks.createStyleAgentBatch.mockImplementation((_apiKey, body) => {
    const batch: FakeBatch = {
      batchId: `agbw_${(api.batches.length + 1).toString()}`,
      items: [],
      cancelled: false,
    };
    api.batches.push(batch);
    return Promise.resolve(addItems(batch, body));
  });

  mocks.appendStyleAgentBatchItems.mockImplementation((_apiKey, batchId, body) =>
    Promise.resolve(addItems(findBatch(batchId), body)),
  );

  mocks.getStyleAgentBatch.mockImplementation((_apiKey, batchId, { itemLimit, itemOffset = 0 }) =>
    Promise.resolve(report(findBatch(batchId), itemLimit, itemOffset)),
  );

  mocks.cancelStyleAgentBatch.mockImplementation((_apiKey, batchId) => {
    const batch = findBatch(batchId);
    batch.cancelled = true;
    for (const item of batch.items) {
      if (!TERMINAL.has(item.status)) item.status = "cancelled";
    }
    return Promise.resolve(report(batch, 1, 0));
  });

  mocks.getStyleAgentWorkflow.mockImplementation((_apiKey, workflowId) => {
    const item = api.batches
      .flatMap((batch) => batch.items)
      .find((candidate) => candidate.workflow_id === workflowId);
    if (!item) throw new Error(`fake batch API: unknown workflow ${workflowId}`);
    return Promise.resolve({
      workflow_id: workflowId,
      status: "completed",
      document_ref: item.document_ref,
      started_at: TIMESTAMP,
      completed_at: TIMESTAMP,
      result: api.resultFor(item.document_ref ?? ""),
    });
  });

  return api;
}
