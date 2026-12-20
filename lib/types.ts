// Shared types between the server (ingestion) and client (rule engine + UI).

export type Association =
  | 'OWNER'
  | 'MEMBER'
  | 'COLLABORATOR'
  | 'CONTRIBUTOR'
  | 'FIRST_TIME_CONTRIBUTOR'
  | 'FIRST_TIMER'
  | 'MANNEQUIN'
  | 'NONE'
  | string;

export interface NormPR {
  number: number;
  title: string;
  url: string;
  author: string;
  association: Association;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  createdAt: string;
  updatedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  /** Hours from creation to merge; null when not merged or timestamps are missing. */
  mergeHours: number | null;
  /** Comment count taken from the /issues listing (PRs appear there too). */
  comments: number | null;
  /** null = not checked (not a churn candidate); true/false = verified via comments + reviews. */
  maintainerResponded: boolean | null;
  firstMaintainerResponseAt: string | null;
}

export interface NormIssue {
  number: number;
  title: string;
  url: string;
  author: string;
  association: Association;
  state: 'open' | 'closed';
  createdAt: string;
  closedAt: string | null;
  labels: string[];
  comments: number;
  isBug: boolean;
  /** Why the issue was classified as a bug (label or title keyword). */
  bugReason: string | null;
  /** Release tags whose version string appears in the issue title/body. */
  mentionsReleases: string[];
  maintainerResponded: boolean | null;
  firstMaintainerResponseAt: string | null;
}

export interface NormRelease {
  tag: string;
  name: string;
  url: string;
  publishedAt: string;
  prerelease: boolean;
  source: 'github' | 'deps.dev';
}

export interface ScorecardCheck {
  name: string;
  score: number; // -1 = not applicable
  reason: string;
  url: string | null;
}

export interface PackageInfo {
  system: string;
  name: string;
  latestVersion: string | null;
  latestPublishedAt: string | null;
  versionCount: number;
  versionsLast90d: number;
  url: string;
}

export interface RepoMeta {
  fullName: string;
  description: string | null;
  stars: number | null;
  forks: number | null;
  openIssues: number | null;
  license: string | null;
  scorecard: { date: string | null; overall: number | null; checks: ScorecardCheck[] } | null;
  package: PackageInfo | null;
}

export interface IngestStats {
  requests: number;
  pages: number;
  botsFiltered: number;
  botLogins: string[];
  prsRemovedFromIssues: number;
  missingTimestamps: number;
  candidatesChecked: number;
  searchLookups: number;
  prSampleSince: string | null;
  issueSampleSince: string | null;
  truncated: string[];
  rateLimit: { limit: number | null; remaining: number | null; reset: number | null };
  tokenSource: 'user' | 'server' | 'none';
}

export interface RepoDataset {
  repo: string;
  fetchedAt: string;
  meta: RepoMeta;
  prs: NormPR[];
  issues: NormIssue[];
  releases: NormRelease[];
  /** Exact merged-PR counts per author from the GitHub Search API (candidates only). */
  mergedCounts: Record<string, number>;
  /** Merged-PR counts per author within the fetched PR sample (fallback). */
  sampleMergedCounts: Record<string, number>;
  stats: IngestStats;
  warnings: string[];
  cache: { hit: boolean; stale: boolean; ageSec: number };
}

export interface Thresholds {
  // Silent contributor churn
  slaDays: number;
  minPriorMerged: number;
  countContributorAssociation: boolean;
  churnMaxAgeDays: number;
  // Maintainer bottleneck
  bottleneckRatio: number;
  recentWindowDays: number;
  baselineWindowDays: number;
  minSamples: number;
  // Post-release regression
  regressionRatio: number;
  regressionWindowHours: number;
  regressionMinIssues: number;
  releaseLookbackDays: number;
  regressionBaselineDays: number;
  // Supply-chain health (deps.dev Scorecard)
  scorecardWeakBelow: number;
  scorecardMinWeak: number;
  // Routing
  highCutoff: number;
  mediumCutoff: number;
}

export type SignalType = 'bottleneck' | 'churn' | 'regression' | 'supply';
export type Priority = 'high' | 'medium' | 'low';

export interface Evidence {
  label: string;
  value: string;
}

export interface Draft {
  key: string;
  label: string;
  channel: 'slack' | 'github-comment' | 'escalation';
  text: string;
}

export interface Signal {
  id: string;
  repo: string;
  type: SignalType;
  title: string;
  summary: string;
  fired: boolean;
  score: number;
  priority: Priority;
  /** Human-readable, line-by-line score calculation. */
  math: string[];
  /** The rule condition(s) evaluated, with pass/fail. */
  conditions: { text: string; pass: boolean }[];
  evidence: Evidence[];
  links: { label: string; url: string }[];
  drafts: Draft[];
  /** Raw metrics, included in the webhook payload. */
  metrics: Record<string, number | string | boolean | null>;
}

export type ItemStatus = 'open' | 'sent' | 'snoozed' | 'dismissed';

export interface ItemState {
  status: ItemStatus;
  updatedAt: string;
  snoozeUntil?: string;
  overridePriority?: Priority;
  overrideNote?: string;
  editedText?: Record<string, string>;
  selectedDraft?: string;
  dispatch?: { at: string; status: number; ok: boolean; target: string; response: string };
}
