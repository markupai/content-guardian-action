/**
 * Core type definitions for the GitHub Action
 */

export interface CommitInfo {
  sha: string;
  message: string;
  author: string;
  date: string;
  changes: FileChange[];
}

export interface FileChange {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

/** Markup AI agent / workflow types */

export type WorkflowStatus = "running" | "completed" | "failed" | "timed_out" | "cancelled";
export type IssueSeverity = "high" | "medium" | "low";
export type RiskLevel = "high" | "medium" | "low" | "none";
export type StyleAgentMode = "enabled" | "enabled_terminology" | "disabled";

/** Style agent batch types (`/style-agent/batch`) */

export type BatchStatus = "running" | "completed" | "cancelled";
export type BatchItemStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type BatchItemErrorCategory = "input" | "processing";
export type BatchCancelReason = "user" | "expired";

export interface BatchItemRequest {
  text: string;
  document_name?: string;
  document_ref?: string;
  style_guide_id?: string;
}

/** Body of both the create and the append request. */
export interface BatchItemsRequest {
  items: BatchItemRequest[];
  defaults?: { style_guide_id?: string };
}

export interface BatchItemResponse {
  item_id: string;
  document_ref?: string | null;
  workflow_id: string;
  status: BatchItemStatus;
  error_category?: BatchItemErrorCategory | null;
}

/** 202 body of the create and the append request. */
export interface BatchAcceptedResponse {
  batch_id: string;
  status: BatchStatus;
  item_count: number;
  created_at: string;
  expires_at?: string | null;
  items: BatchItemResponse[];
}

export interface BatchCounts {
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
}

/** Live report of a batch. `items` is one page; results are not included and
 * are fetched per document by `workflow_id`. */
export interface BatchReportResponse {
  batch_id: string;
  status: BatchStatus;
  sealed: boolean;
  created_at: string;
  updated_at: string;
  expires_at?: string | null;
  cancel_reason?: BatchCancelReason | null;
  item_count: number;
  counts: BatchCounts;
  items: BatchItemResponse[];
}

/** Status and result of one document's check
 * (`GET /style-agent/workflows/{workflow_id}`). */
export interface WorkflowStatusResponse {
  workflow_id: string;
  status: WorkflowStatus;
  document_ref?: string | null;
  batch_id?: string | null;
  result?: StyleAgentResult | null;
  started_at: string;
  completed_at?: string | null;
}

export interface StyleAgentResult {
  issues?: StyleAgentIssue[];
  quality?: StyleScores | null;
  analysis?: StyleAnalysis | null;
  warnings?: unknown[];
}

export interface StyleAgentIssue {
  id?: string;
  agent?: string;
  confidence?: number;
  severity: IssueSeverity;
  explanation: string;
  position?: { start: number; end: number; text: string };
  category: string;
  suggestion?: string | null;
  suggestions?: string[];
  guideline_name?: string;
  context_surface?: string;
  read_only?: boolean;
}

export interface StyleScores {
  score: number;
  status?: string;
  scoresByGoal?: ScoreByGoal[];
}

export interface ScoreByGoal {
  id: string;
  displayName: string;
  score: number;
  count: number;
}

export interface StyleAnalysis {
  styleGuideId?: string;
  styleGuideDisplayName?: string;
  /** @deprecated The style agent API now returns `styleGuideId`. Retained as a
   * read fallback for older/cached responses; prefer `styleGuideId`. */
  targetId?: string;
  /** @deprecated The style agent API now returns `styleGuideDisplayName`.
   * Retained as a read fallback; prefer `styleGuideDisplayName`. */
  targetDisplayName?: string;
  contentProfileId?: string;
  contentProfileDisplayName?: string;
  words?: number;
  sentences?: number;
  clarityIndex?: number;
  informalityIndex?: number;
  livelinessIndex?: number;
  fleschReadingEase?: number;
}

export interface OrganizationConfigResponse {
  is_acrolinx_classic: boolean;
  style_agent: StyleAgentMode;
  style_agent_numeric_scoring: boolean;
}

export interface StyleGuide {
  id: string;
  display_name: string;
  is_default: boolean;
  enabled: boolean;
}

/** Per-file analysis result surfaced to the rest of the action */

export interface AnalysisIssue {
  issue: StyleAgentIssue;
  line: number;
  column: number;
  lineText: string;
}

export interface IssueCounts {
  total: number;
  high: number;
  medium: number;
  low: number;
}

export interface AnalysisResult {
  filePath: string;
  workflowId: string;
  status: WorkflowStatus;
  documentRef?: string;
  scores: StyleScores | null;
  analysis: StyleAnalysis | null;
  issues: AnalysisIssue[];
  issueCounts: IssueCounts;
  timestamp: string;
}

export interface EventInfo {
  eventType: string;
  description: string;
  filesCount: number;
  additionalInfo?: Record<string, unknown>;
}

export interface FileDiscoveryStrategy {
  getFilesToAnalyze(): Promise<string[]>;
  getEventInfo(): EventInfo;
}

export interface ActionConfig {
  apiToken: string;
  githubToken: string;
  styleGuide: string;
  /** Optional whitelist of repo-relative paths. When non-empty, the
   * discovered file set is intersected with this list before analysis.
   * Empty array means "no filtering — analyze everything discovered". */
  paths: string[];
  addCommitStatus: boolean;
  addReviewComments: boolean;
  strictMode: boolean;
  /** When true, the action performs the full analysis (config fetch,
   * style guide resolution, batch submission, polling) and produces the same outputs JSON,
   * but skips every write to GitHub: no PR comments, no inline reviews,
   * no commit status, no job summary. The rendered markdown is still
   * emitted to the run log so the result is observable. Useful for
   * self-testing the action without polluting a PR. */
  dryRun: boolean;
}

export interface AnalysisOptions {
  styleGuideId: string;
  styleGuideDisplayName: string;
  numericScoringEnabled: boolean;
}
