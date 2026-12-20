// Pure normalization helpers: bot detection, timestamps, PR/issue separation, bug classification.
import type { NormIssue, NormPR, NormRelease } from './types.ts';

export const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

const KNOWN_BOTS = new Set([
  'dependabot',
  'dependabot-preview',
  'renovate',
  'renovate-bot',
  'github-actions',
  'codecov',
  'codecov-commenter',
  'pre-commit-ci',
  'allcontributors',
  'netlify',
  'vercel',
  'mergify',
  'stale',
  'copilot',
  'copilot-swe-agent',
  'sonarcloud',
  'snyk-bot',
  'greenkeeper',
  'imgbot',
  'robot-clickhouse',
  'clickhouse-ci',
  'robot-ch-test-poll',
  'cla-assistant',
  'claassistantio',
  'coderabbitai',
  'codspeed-hq',
  'changeset-bot',
]);

interface GhUser {
  login?: string;
  type?: string;
}

export function isBot(user: GhUser | null | undefined): boolean {
  if (!user || !user.login) return true; // ghost / deleted accounts carry no signal
  if (user.type === 'Bot') return true;
  const login = user.login.toLowerCase();
  if (login.endsWith('[bot]')) return true;
  if (/-bot$|^bot-|^robot-/.test(login)) return true;
  return KNOWN_BOTS.has(login.replace(/\[bot\]$/, ''));
}

export function isMaintainer(association: string | null | undefined): boolean {
  return !!association && MAINTAINER_ASSOCIATIONS.has(association);
}

/** Returns a canonical ISO string, or null when missing/unparseable. */
export function parseDate(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function hoursBetween(a: string, b: string): number {
  return (Date.parse(b) - Date.parse(a)) / 3_600_000;
}

const BUG_LABEL = /(^|[\s:/_-])(bug|regression|crash|defect|broken|potential bug|fuzz|flaky)([\s:/_-]|$)/i;
const BUG_TITLE =
  /\b(bug|regression|crash(es|ed|ing)?|segfault|broken|breaks?|error|exception|fails?|failing|failure|panic|traceback|not working|doesn'?t work|incorrect|wrong result)\b/i;
const NOT_BUG_LABEL = /(feature|enhancement|question|documentation|docs|proposal|discussion|rfc)/i;

export function classifyBug(title: string, labels: string[]): { isBug: boolean; reason: string | null } {
  const bugLabel = labels.find((l) => BUG_LABEL.test(l));
  if (bugLabel) return { isBug: true, reason: `label "${bugLabel}"` };
  if (labels.some((l) => NOT_BUG_LABEL.test(l))) return { isBug: false, reason: null };
  const m = title.match(BUG_TITLE);
  if (m) return { isBug: true, reason: `title keyword "${m[0]}"` };
  return { isBug: false, reason: null };
}

/** Extracts a matchable version from a tag, e.g. "v25.3.2.1-stable" -> "25.3.2.1". */
export function versionOf(tag: string): string | null {
  const m = tag.match(/\d+\.\d+(\.\d+)*/);
  return m ? m[0] : null;
}

export function mentionedReleases(text: string, releases: NormRelease[]): string[] {
  const out: string[] = [];
  for (const r of releases) {
    const v = versionOf(r.tag);
    if (!v || v.split('.').length < 2) continue;
    const re = new RegExp(`(^|[^\\d.])v?${v.replace(/\./g, '\\.')}(?![\\d])`);
    if (re.test(text)) out.push(r.tag);
  }
  return out;
}

export function parseNextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(',')) {
    const m = part.match(/<([^>]+)>;\s*rel="next"/);
    if (m) return m[1];
  }
  return null;
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface NormalizeCounters {
  botsFiltered: number;
  botLogins: Set<string>;
  missingTimestamps: number;
  prsRemovedFromIssues: number;
}

export function normalizePull(raw: any, c: NormalizeCounters): NormPR | null {
  if (isBot(raw.user)) {
    c.botsFiltered++;
    if (raw.user?.login) c.botLogins.add(raw.user.login);
    return null;
  }
  const createdAt = parseDate(raw.created_at);
  if (!createdAt) {
    c.missingTimestamps++;
    return null;
  }
  const mergedAt = parseDate(raw.merged_at);
  if (raw.merged_at && !mergedAt) c.missingTimestamps++;
  const mergeHours = mergedAt ? hoursBetween(createdAt, mergedAt) : null;
  return {
    number: raw.number,
    title: String(raw.title ?? ''),
    url: raw.html_url,
    author: raw.user.login,
    association: raw.author_association ?? 'NONE',
    state: raw.state === 'open' ? 'open' : 'closed',
    draft: !!raw.draft,
    merged: !!mergedAt,
    createdAt,
    updatedAt: parseDate(raw.updated_at),
    mergedAt,
    closedAt: parseDate(raw.closed_at),
    mergeHours: mergeHours !== null && mergeHours >= 0 ? mergeHours : null,
    comments: null,
    maintainerResponded: null,
    firstMaintainerResponseAt: null,
  };
}

/**
 * Splits the /issues listing: PR entries (which carry a `pull_request` key) are removed,
 * but their comment counts are returned so open PRs can skip a comments request.
 */
export function normalizeIssues(
  raws: any[],
  releases: NormRelease[],
  c: NormalizeCounters,
): { issues: NormIssue[]; prComments: Map<number, number> } {
  const issues: NormIssue[] = [];
  const prComments = new Map<number, number>();
  for (const raw of raws) {
    if (raw.pull_request) {
      c.prsRemovedFromIssues++;
      prComments.set(raw.number, Number(raw.comments) || 0);
      continue;
    }
    if (isBot(raw.user)) {
      c.botsFiltered++;
      if (raw.user?.login) c.botLogins.add(raw.user.login);
      continue;
    }
    const createdAt = parseDate(raw.created_at);
    if (!createdAt) {
      c.missingTimestamps++;
      continue;
    }
    const labels: string[] = (raw.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l?.name)).filter(Boolean);
    const title = String(raw.title ?? '');
    const { isBug, reason } = classifyBug(title, labels);
    const comments = Number(raw.comments) || 0;
    const body = typeof raw.body === 'string' ? raw.body.slice(0, 4000) : '';
    issues.push({
      number: raw.number,
      title,
      url: raw.html_url,
      author: raw.user.login,
      association: raw.author_association ?? 'NONE',
      state: raw.state === 'open' ? 'open' : 'closed',
      createdAt,
      closedAt: parseDate(raw.closed_at),
      labels,
      comments,
      isBug,
      bugReason: reason,
      mentionsReleases: isBug ? mentionedReleases(`${title}\n${body}`, releases) : [],
      // Zero comments means no maintainer reply, which is known without an extra request.
      maintainerResponded: comments === 0 ? false : null,
      firstMaintainerResponseAt: null,
    });
  }
  return { issues, prComments };
}

export function normalizeRelease(raw: any, c: NormalizeCounters): NormRelease | null {
  if (raw.draft) return null;
  const publishedAt = parseDate(raw.published_at) ?? parseDate(raw.created_at);
  if (!publishedAt) {
    c.missingTimestamps++;
    return null;
  }
  return {
    tag: String(raw.tag_name ?? raw.name ?? 'untagged'),
    name: String(raw.name || raw.tag_name || ''),
    url: raw.html_url,
    publishedAt,
    prerelease: !!raw.prerelease,
    source: 'github',
  };
}
