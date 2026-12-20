import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, DEFAULT_THRESHOLDS, detectBottleneck, detectChurn, detectRegressions } from '../lib/engine.ts';
import { classifyBug, isBot, normalizeIssues, normalizePull, parseNextLink, median, type NormalizeCounters } from '../lib/normalize.ts';
import type { NormIssue, NormPR, RepoDataset } from '../lib/types.ts';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const counters = (): NormalizeCounters => ({ botsFiltered: 0, botLogins: new Set(), missingTimestamps: 0, prsRemovedFromIssues: 0 });

function pr(n: number, o: Partial<NormPR> = {}): NormPR {
  return {
    number: n, title: `PR ${n}`, url: `https://github.com/o/r/pull/${n}`, author: 'alice', association: 'CONTRIBUTOR',
    state: 'closed', draft: false, merged: false, createdAt: iso(NOW - 30 * DAY), updatedAt: null, mergedAt: null, closedAt: null,
    mergeHours: null, comments: 0, maintainerResponded: null, firstMaintainerResponseAt: null, ...o,
  };
}
function issue(n: number, o: Partial<NormIssue> = {}): NormIssue {
  return {
    number: n, title: `Crash on startup ${n}`, url: `https://github.com/o/r/issues/${n}`, author: 'bob', association: 'NONE',
    state: 'open', createdAt: iso(NOW - DAY), closedAt: null, labels: ['bug'], comments: 0, isBug: true, bugReason: 'label "bug"',
    mentionsReleases: [], maintainerResponded: false, firstMaintainerResponseAt: null, ...o,
  };
}
function dataset(o: Partial<RepoDataset> = {}): RepoDataset {
  return {
    repo: 'o/r', fetchedAt: iso(NOW),
    meta: { fullName: 'o/r', description: null, stars: 1, forks: 1, openIssues: 1, license: 'MIT', scorecard: null, package: null },
    prs: [], issues: [], releases: [], mergedCounts: {}, sampleMergedCounts: {},
    stats: {
      requests: 0, pages: 0, botsFiltered: 0, botLogins: [], prsRemovedFromIssues: 0, missingTimestamps: 0, candidatesChecked: 0,
      searchLookups: 0, prSampleSince: iso(NOW - 120 * DAY), issueSampleSince: iso(NOW - 60 * DAY), truncated: [],
      rateLimit: { limit: null, remaining: null, reset: null }, tokenSource: 'none',
    },
    warnings: [], cache: { hit: false, stale: false, ageSec: 0 }, ...o,
  };
}

test('bot detection', () => {
  assert.equal(isBot({ login: 'dependabot[bot]', type: 'Bot' }), true);
  assert.equal(isBot({ login: 'renovate', type: 'User' }), true);
  assert.equal(isBot({ login: 'robot-clickhouse', type: 'User' }), true);
  assert.equal(isBot({ login: 'alice', type: 'User' }), false);
  assert.equal(isBot(null), true);
});

test('normalizePull drops bots and missing timestamps, computes merge hours', () => {
  const c = counters();
  assert.equal(normalizePull({ user: { login: 'dependabot[bot]', type: 'Bot' }, created_at: iso(NOW) }, c), null);
  assert.equal(normalizePull({ user: { login: 'a' }, created_at: null }, c), null);
  const p = normalizePull({ number: 1, user: { login: 'a' }, created_at: '2026-01-01T00:00:00Z', merged_at: '2026-01-02T12:00:00Z', state: 'closed' }, c)!;
  assert.equal(p.mergeHours, 36);
  assert.equal(c.botsFiltered, 1);
  assert.equal(c.missingTimestamps, 1);
});

test('/issues listing: PRs are separated out', () => {
  const c = counters();
  const { issues, prComments } = normalizeIssues(
    [
      { number: 1, user: { login: 'a' }, created_at: iso(NOW), title: 'Segfault', labels: [], comments: 0 },
      { number: 2, user: { login: 'b' }, created_at: iso(NOW), title: 'x', pull_request: {}, comments: 4 },
    ],
    [],
    c,
  );
  assert.equal(issues.length, 1);
  assert.equal(prComments.get(2), 4);
  assert.equal(c.prsRemovedFromIssues, 1);
  assert.equal(issues[0].isBug, true);
  assert.equal(issues[0].maintainerResponded, false);
});

test('bug classification respects non-bug labels', () => {
  assert.equal(classifyBug('Add error handling docs', ['documentation']).isBug, false);
  assert.equal(classifyBug('Query crashes on empty table', []).isBug, true);
});

test('pagination link parsing and median', () => {
  assert.equal(parseNextLink('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"'), 'https://api.github.com/x?page=2');
  assert.equal(parseNextLink(null), null);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 4]), 2.5);
});

test('churn: repeat contributor unanswered past SLA routes to High (assignment example)', () => {
  const ds = dataset({
    prs: [pr(100, { state: 'open', author: 'carol', createdAt: iso(NOW - 10 * DAY), maintainerResponded: false })],
    mergedCounts: { carol: 4 },
  });
  const [s] = detectChurn(ds, DEFAULT_THRESHOLDS, NOW);
  assert.equal(s.fired, true);
  // 40 + 5*4 + 4*3 + 5 = 77
  assert.equal(s.score, 77);
  assert.equal(s.priority, 'high');
  assert.match(s.drafts[0].text, /pull\/100/);
  assert.match(s.drafts[0].text, /\*10 days ago\*/);
});

test('churn: unverified or maintainer-authored items never fire', () => {
  const ds = dataset({
    prs: [
      pr(1, { state: 'open', createdAt: iso(NOW - 10 * DAY), maintainerResponded: null }),
      pr(2, { state: 'open', createdAt: iso(NOW - 10 * DAY), maintainerResponded: false, association: 'MEMBER' }),
    ],
  });
  assert.equal(detectChurn(ds, DEFAULT_THRESHOLDS, NOW).length, 0);
});

test('bottleneck fires when recent median exceeds baseline by ratio', () => {
  const prs: NormPR[] = [];
  for (let i = 0; i < 6; i++) prs.push(pr(i, { merged: true, mergedAt: iso(NOW - (2 + i) * DAY), mergeHours: 48 }));
  for (let i = 0; i < 6; i++) prs.push(pr(100 + i, { merged: true, mergedAt: iso(NOW - (20 + i) * DAY), mergeHours: 12 }));
  const s = detectBottleneck(dataset({ prs }), DEFAULT_THRESHOLDS, NOW)!;
  assert.equal(s.metrics.ratio, 4);
  assert.equal(s.fired, true);
  const relaxed = detectBottleneck(dataset({ prs }), { ...DEFAULT_THRESHOLDS, bottleneckRatio: 4.5 }, NOW)!;
  assert.equal(relaxed.fired, false);
  assert.equal(relaxed.priority, 'low');
});

test('regression fires on post-release bug spike', () => {
  const pub = NOW - 5 * DAY;
  const issues = [
    ...[1, 2, 3, 4].map((n) => issue(n, { createdAt: iso(pub + n * 3_600_000) })),
    issue(50, { createdAt: iso(pub - 7 * DAY) }),
  ];
  const ds = dataset({ issues, releases: [{ tag: 'v1.2.0', name: 'v1.2.0', url: 'u', publishedAt: iso(pub), prerelease: false, source: 'github' }] });
  const [s] = detectRegressions(ds, DEFAULT_THRESHOLDS, NOW);
  assert.equal(s.metrics.observed, 4);
  assert.equal(s.fired, true);
});

test('analyze is deterministic', () => {
  const ds = dataset({ prs: [pr(100, { state: 'open', createdAt: iso(NOW - 10 * DAY), maintainerResponded: false })], mergedCounts: { alice: 3 } });
  assert.deepEqual(analyze(ds, DEFAULT_THRESHOLDS), analyze(ds, DEFAULT_THRESHOLDS));
});
