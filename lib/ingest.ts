// Server-only: Stage 1 (Sense). Fetches GitHub + deps.dev data and normalizes it into a RepoDataset.
import {
  isBot,
  isMaintainer,
  normalizeIssues,
  normalizePull,
  normalizeRelease,
  parseDate,
  parseNextLink,
  type NormalizeCounters,
} from './normalize.ts';
import type { NormIssue, NormPR, NormRelease, PackageInfo, RepoDataset, RepoMeta, ScorecardCheck } from './types.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const GH = 'https://api.github.com';
const DEPS = 'https://api.deps.dev/v3alpha';
const DAY = 86_400_000;

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public kind: 'rate_limit' | 'not_found' | 'upstream' | 'bad_request',
    public resetAt: number | null = null,
  ) {
    super(message);
  }
}

interface Ctx {
  token: string | null;
  requests: number;
  pages: number;
  rate: { limit: number | null; remaining: number | null; reset: number | null };
  truncated: string[];
  warnings: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ghFetch(ctx: Ctx, url: string): Promise<{ data: any; link: string | null }> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'oss-triage-engine',
  };
  if (ctx.token) headers.Authorization = `Bearer ${ctx.token}`;

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      if (attempt < 2) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      throw new ApiError(`Network error calling GitHub: ${(e as Error).message}`, 502, 'upstream');
    }
    ctx.requests++;
    const num = (h: string) => {
      const v = res.headers.get(h);
      return v === null ? null : Number(v);
    };
    if (!url.includes('/search/')) {
      ctx.rate = { limit: num('x-ratelimit-limit'), remaining: num('x-ratelimit-remaining'), reset: num('x-ratelimit-reset') };
    }

    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      const retryAfter = Number(res.headers.get('retry-after') ?? NaN);
      if (remaining === '0') {
        const reset = num('x-ratelimit-reset');
        const isSearch = url.includes('/search/');
        // The Search API window is one minute: wait for it once instead of degrading the whole dataset.
        const waitMs = reset ? reset * 1000 - Date.now() + 1000 : Infinity;
        if (isSearch && attempt < 1 && waitMs <= 65_000) {
          await sleep(Math.max(0, waitMs));
          continue;
        }
        const when = reset ? new Date(reset * 1000).toISOString() : 'unknown';
        throw new ApiError(
          `GitHub rate limit exhausted (${res.headers.get('x-ratelimit-limit')}/${isSearch ? 'min' : 'hr'}${ctx.token ? '' : ', unauthenticated'}). Resets at ${when}.`,
          429,
          'rate_limit',
          reset ? reset * 1000 : null,
        );
      }
      // Secondary rate limit: honour a short Retry-After once.
      if (Number.isFinite(retryAfter) && retryAfter <= 5 && attempt < 1) {
        await sleep(retryAfter * 1000);
        continue;
      }
      throw new ApiError(`GitHub returned ${res.status} (secondary rate limit or access denied).`, 429, 'rate_limit');
    }
    if (res.status === 404) throw new ApiError(`Not found: ${url.replace(GH, '')}`, 404, 'not_found');
    if (res.status === 401) throw new ApiError('GitHub rejected the token (401). Check or remove it.', 401, 'bad_request');
    if (res.status >= 500 && attempt < 2) {
      await sleep(500 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new ApiError(`GitHub ${res.status} for ${url.replace(GH, '')}`, 502, 'upstream');
    try {
      return { data: await res.json(), link: res.headers.get('link') };
    } catch (e) {
      // Body read can time out or truncate on slow links; retry like a network error.
      if (attempt < 2) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      throw new ApiError(`GitHub response could not be read: ${(e as Error).message}`, 502, 'upstream');
    }
  }
}

async function ghPaginate(ctx: Ctx, path: string, maxPages: number): Promise<any[]> {
  let url: string | null = GH + path;
  const out: any[] = [];
  let pages = 0;
  while (url && pages < maxPages) {
    const { data, link } = await ghFetch(ctx, url);
    pages++;
    ctx.pages++;
    if (Array.isArray(data)) out.push(...data);
    url = parseNextLink(link);
  }
  if (url) ctx.truncated.push(`${path.split('?')[0]} (capped at ${maxPages} page${maxPages > 1 ? 's' : ''})`);
  return out;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

// ---------------------------------------------------------------- deps.dev

async function depsGet(path: string): Promise<any | null> {
  try {
    const res = await fetch(DEPS + path, { cache: 'no-store', signal: AbortSignal.timeout(12_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`deps.dev ${res.status}`);
    return await res.json();
  } catch (e) {
    throw new Error(`deps.dev request failed for ${path}: ${(e as Error).message}`);
  }
}

async function fetchDepsDev(fullName: string, warnings: string[]): Promise<Pick<RepoMeta, 'stars' | 'forks' | 'openIssues' | 'license' | 'scorecard' | 'package'> | null> {
  const key = encodeURIComponent(`github.com/${fullName}`);
  let project: any;
  try {
    project = await depsGet(`/projects/${key}`);
  } catch (e) {
    warnings.push((e as Error).message);
    return null;
  }
  if (!project) {
    warnings.push('deps.dev has no project entry for this repo; Scorecard and package metadata are unavailable.');
    return null;
  }
  const sc = project.scorecard;
  const scorecard = sc
    ? {
        date: parseDate(sc.date),
        overall: typeof sc.overallScore === 'number' ? sc.overallScore : null,
        checks: (sc.checks ?? []).map(
          (c: any): ScorecardCheck => ({
            name: c.name,
            score: typeof c.score === 'number' ? c.score : -1,
            reason: c.reason ?? '',
            url: c.documentation?.url ?? null,
          }),
        ),
      }
    : null;
  if (!scorecard) warnings.push('deps.dev has no OpenSSF Scorecard for this repo.');

  let pkg: PackageInfo | null = null;
  try {
    pkg = await fetchPrimaryPackage(key, fullName.split('/')[1]);
  } catch (e) {
    warnings.push((e as Error).message);
  }

  return {
    stars: project.starsCount ?? null,
    forks: project.forksCount ?? null,
    openIssues: project.openIssuesCount ?? null,
    license: project.license ?? null,
    scorecard,
    package: pkg,
  };
}

/** Picks the package published from this repo that best matches the repo name and loads its version history. */
async function fetchPrimaryPackage(projectKey: string, repoName: string): Promise<PackageInfo | null> {
  const pv = await depsGet(`/projects/${projectKey}:packageversions`);
  const counts = new Map<string, { system: string; name: string; n: number }>();
  for (const v of pv?.versions ?? []) {
    const { system, name } = v.versionKey ?? {};
    if (!system || !name) continue;
    const k = `${system}|${name}`;
    const e = counts.get(k) ?? { system, name, n: 0 };
    e.n++;
    counts.set(k, e);
  }
  if (!counts.size) return null;
  const rn = repoName.toLowerCase();
  const rank = (p: { system: string; name: string; n: number }) =>
    (p.name.toLowerCase() === rn ? 1000 : 0) + (p.system !== 'GO' ? 500 : 0) + (p.name.toLowerCase().includes(rn) ? 100 : 0) + Math.min(p.n, 99);
  const best = [...counts.values()].sort((a, b) => rank(b) - rank(a))[0];

  const pkg = await depsGet(`/systems/${best.system.toLowerCase()}/packages/${encodeURIComponent(best.name)}`);
  const versions: { version: string; publishedAt: string | null }[] = (pkg?.versions ?? []).map((v: any) => ({
    version: v.versionKey?.version,
    publishedAt: parseDate(v.publishedAt),
  }));
  const dated = versions.filter((v) => v.publishedAt).sort((a, b) => Date.parse(b.publishedAt!) - Date.parse(a.publishedAt!));
  const cutoff = Date.now() - 90 * DAY;
  return {
    system: best.system,
    name: best.name,
    latestVersion: dated[0]?.version ?? null,
    latestPublishedAt: dated[0]?.publishedAt ?? null,
    versionCount: versions.length,
    versionsLast90d: dated.filter((v) => Date.parse(v.publishedAt!) >= cutoff).length,
    url: `https://deps.dev/${best.system.toLowerCase()}/${encodeURIComponent(best.name)}`,
  };
}

async function packageReleasesFallback(pkg: PackageInfo): Promise<NormRelease[]> {
  const data = await depsGet(`/systems/${pkg.system.toLowerCase()}/packages/${encodeURIComponent(pkg.name)}`);
  const cutoff = Date.now() - 120 * DAY;
  return (data?.versions ?? [])
    .map((v: any) => ({ version: v.versionKey?.version as string, publishedAt: parseDate(v.publishedAt) }))
    .filter((v: { publishedAt: string | null }) => v.publishedAt && Date.parse(v.publishedAt) >= cutoff)
    .map(
      (v: { version: string; publishedAt: string }): NormRelease => ({
        tag: v.version,
        name: `${pkg.name} ${v.version}`,
        url: `${pkg.url}/${encodeURIComponent(v.version)}`,
        publishedAt: v.publishedAt,
        prerelease: /(a|b|rc|dev|alpha|beta|pre)\d*$/i.test(v.version),
        source: 'deps.dev',
      }),
    );
}

// ---------------------------------------------------------------- orchestration

/** Search qualifiers excluding the bots that dominate a repo's issue stream (e.g. CI-failure reporters). */
function botExclusions(issuesRaw: any[]): string {
  const counts = new Map<string, number>();
  for (const i of issuesRaw) if (!i.pull_request && isBot(i.user) && i.user?.login) counts.set(i.user.login, (counts.get(i.user.login) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([login]) => (login.endsWith('[bot]') ? `-author:app/${login.slice(0, -5)}` : `-author:${login}`))
    .join(' ');
}

export async function ingestRepo(repoInput: string, token: string | null, tokenSource: 'user' | 'server' | 'none'): Promise<RepoDataset> {
  const ctx: Ctx = { token, requests: 0, pages: 0, rate: { limit: null, remaining: null, reset: null }, truncated: [], warnings: [] };
  const authed = !!token;
  const pagesPR = authed ? 4 : 2;
  const pagesIssues = authed ? 4 : 2;

  // Resolves renames/redirects (e.g. tiangolo/fastapi -> fastapi/fastapi) and validates the repo exists.
  const { data: repo } = await ghFetch(ctx, `${GH}/repos/${repoInput}`);
  const fullName: string = repo.full_name;
  if (fullName.toLowerCase() !== repoInput.toLowerCase()) ctx.warnings.push(`${repoInput} redirects to ${fullName}.`);

  const counters: NormalizeCounters = { botsFiltered: 0, botLogins: new Set(), missingTimestamps: 0, prsRemovedFromIssues: 0 };

  const [pullsRaw, issuesRaw, releasesRaw, deps] = await Promise.all([
    ghPaginate(ctx, `/repos/${fullName}/pulls?state=all&sort=updated&direction=desc&per_page=100`, pagesPR),
    ghPaginate(ctx, `/repos/${fullName}/issues?state=all&sort=created&direction=desc&per_page=100`, pagesIssues),
    ghPaginate(ctx, `/repos/${fullName}/releases?per_page=50`, 1),
    fetchDepsDev(fullName, ctx.warnings),
  ]);

  // Busy repos (e.g. ClickHouse) churn hundreds of PRs/day, so "newest N" listings cover only hours.
  // The Search API gives time-bucketed samples: merged PRs per window (for turnaround medians) and
  // issues-only results (no PR noise) for a longer bug-report baseline. Authenticated only (30 req/min).
  let searchLookups = 0;
  const searchMerged: any[] = [];
  const searchIssues: any[] = [];
  if (authed) {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const now0 = Date.now();
    const buckets = [
      [now0 - 14 * DAY, now0],
      [now0 - 45 * DAY, now0 - 14 * DAY],
      [now0 - 120 * DAY, now0 - 45 * DAY],
    ];
    const queries = [
      ...buckets.map(([a, b]) => ({ q: `repo:${fullName} is:pr is:merged merged:${day(a)}..${day(b)}`, into: searchMerged })),
      { q: `repo:${fullName} is:issue created:>=${day(now0 - 60 * DAY)} ${botExclusions(issuesRaw)}`.trim(), into: searchIssues, sort: '&sort=created&order=desc' },
    ];
    for (const { q, into, sort } of queries as { q: string; into: any[]; sort?: string }[]) {
      try {
        const { data } = await ghFetch(ctx, `${GH}/search/issues?q=${encodeURIComponent(q)}&per_page=100${sort ?? ''}`);
        searchLookups++;
        into.push(...(data.items ?? []));
        if (data.incomplete_results) ctx.warnings.push(`Search results incomplete for "${q}".`);
      } catch (e) {
        ctx.warnings.push(`Search API unavailable (${(e as Error).message}); using listing samples only.`);
        break;
      }
    }
  }

  let releases = releasesRaw.map((r) => normalizeRelease(r, counters)).filter((r): r is NormRelease => !!r);
  if (!releases.length && deps?.package) {
    try {
      releases = await packageReleasesFallback(deps.package);
      if (releases.length) ctx.warnings.push(`No GitHub releases; using ${releases.length} ${deps.package.system} versions from deps.dev as release events.`);
    } catch (e) {
      ctx.warnings.push((e as Error).message);
    }
  }
  if (!releases.length) ctx.warnings.push('No releases found; the post-release regression rule cannot run.');

  const prs = pullsRaw.map((p) => normalizePull(p, counters)).filter((p): p is NormPR => !!p);
  // Search items carry merged_at under `pull_request`; merge them in, deduped by PR number.
  const seenPR = new Set(prs.map((p) => p.number));
  for (const it of searchMerged) {
    if (seenPR.has(it.number)) continue;
    const pr = normalizePull({ ...it, merged_at: it.pull_request?.merged_at ?? null, draft: false }, counters);
    if (pr) {
      prs.push(pr);
      seenPR.add(pr.number);
    }
  }
  const seenIssue = new Set<number>();
  const issueInputs = [...issuesRaw, ...searchIssues].filter((i) => (seenIssue.has(i.number) ? false : (seenIssue.add(i.number), true)));
  const { issues, prComments } = normalizeIssues(issueInputs, releases, counters);
  for (const pr of prs) if (prComments.has(pr.number)) pr.comments = prComments.get(pr.number)!;

  // Open issues older than what the "created desc" sample reaches are invisible to us;
  // GitHub's /issues?state=open would catch them but costs more pages. Documented trade-off.
  const sampleMergedCounts: Record<string, number> = {};
  for (const p of prs) if (p.merged) sampleMergedCounts[p.author] = (sampleMergedCounts[p.author] ?? 0) + 1;

  // ---- Churn candidates: external, non-draft, open, older than 2 days. Verify maintainer replies.
  const now = Date.now();
  type Cand = { kind: 'pr'; item: NormPR } | { kind: 'issue'; item: NormIssue };
  const cands: Cand[] = [
    ...prs.filter((p) => p.state === 'open' && !p.draft).map((item) => ({ kind: 'pr' as const, item })),
    ...issues.filter((i) => i.state === 'open').map((item) => ({ kind: 'issue' as const, item })),
  ].filter(({ item }) => !isMaintainer(item.association) && now - Date.parse(item.createdAt) > 2 * DAY && now - Date.parse(item.createdAt) < 120 * DAY);

  const known = (a: string, assoc: string) => (sampleMergedCounts[a] ?? 0) > 0 || assoc === 'CONTRIBUTOR';
  cands.sort((a, b) => {
    const ka = known(a.item.author, a.item.association) ? 1 : 0;
    const kb = known(b.item.author, b.item.association) ? 1 : 0;
    if (ka !== kb) return kb - ka;
    if (a.kind !== b.kind) return a.kind === 'pr' ? -1 : 1;
    return Date.parse(a.item.createdAt) - Date.parse(b.item.createdAt);
  });
  const maxCands = authed ? 24 : 4;
  const chosen = cands.filter((c) => !(c.kind === 'issue' && c.item.comments === 0)).slice(0, maxCands);
  let rateLimited = false;

  await mapLimit(chosen, 6, async (c) => {
    if (rateLimited) return;
    try {
      const responses: string[] = [];
      const commentCount = c.kind === 'pr' ? (c.item as NormPR).comments : (c.item as NormIssue).comments;
      if (commentCount === null || commentCount > 0) {
        const comments = await ghPaginate(ctx, `/repos/${fullName}/issues/${c.item.number}/comments?per_page=100`, 1);
        for (const cm of comments)
          if (!isBot(cm.user) && cm.user?.login !== c.item.author && isMaintainer(cm.author_association)) {
            const t = parseDate(cm.created_at);
            if (t) responses.push(t);
          }
      }
      if (c.kind === 'pr') {
        const reviews = await ghPaginate(ctx, `/repos/${fullName}/pulls/${c.item.number}/reviews?per_page=100`, 1);
        for (const rv of reviews)
          if (!isBot(rv.user) && rv.user?.login !== c.item.author && isMaintainer(rv.author_association)) {
            const t = parseDate(rv.submitted_at);
            if (t) responses.push(t);
          }
      }
      responses.sort();
      c.item.maintainerResponded = responses.length > 0;
      c.item.firstMaintainerResponseAt = responses[0] ?? null;
    } catch (e) {
      if (e instanceof ApiError && e.kind === 'rate_limit') rateLimited = true;
      // Leave maintainerResponded as null (unknown); the rule engine will not fire on unknowns.
    }
  });
  if (rateLimited) ctx.warnings.push('Hit the rate limit while verifying maintainer replies; some candidates remain unverified.');
  if (cands.length > chosen.length) {
    const unverified = cands.filter((c) => c.item.maintainerResponded === null).length;
    if (unverified) ctx.warnings.push(`${unverified} open external items not verified for maintainer replies (request budget cap ${maxCands}).`);
  }

  // ---- Exact merged-PR counts for unanswered candidates via the Search API (authenticated only).
  const mergedCounts: Record<string, number> = {};
  if (authed && !rateLimited) {
    const authors = [...new Set(chosen.filter((c) => c.item.maintainerResponded === false).map((c) => c.item.author))].slice(0, 5);
    for (const author of authors) {
      try {
        const q = encodeURIComponent(`repo:${fullName} is:pr is:merged author:${author}`);
        const { data } = await ghFetch(ctx, `${GH}/search/issues?q=${q}&per_page=1`);
        mergedCounts[author] = Number(data.total_count) || 0;
        searchLookups++;
      } catch {
        break; // search limit (30/min) hit; fall back to sample counts
      }
    }
  }

  const oldest = (dates: (string | null)[]) => dates.filter(Boolean).sort()[0] ?? null;

  if (!authed) ctx.warnings.push('No GitHub token: using 60 req/hr unauthenticated budget with reduced page caps and no Search API lookups.');
  if (counters.missingTimestamps) ctx.warnings.push(`${counters.missingTimestamps} records skipped due to missing or invalid timestamps.`);

  return {
    repo: fullName,
    fetchedAt: new Date().toISOString(),
    meta: {
      fullName,
      description: repo.description ?? null,
      stars: deps?.stars ?? repo.stargazers_count ?? null,
      forks: deps?.forks ?? repo.forks_count ?? null,
      openIssues: deps?.openIssues ?? repo.open_issues_count ?? null,
      license: deps?.license ?? repo.license?.spdx_id ?? null,
      scorecard: deps?.scorecard ?? null,
      package: deps?.package ?? null,
    },
    prs,
    issues,
    releases,
    mergedCounts,
    sampleMergedCounts,
    stats: {
      requests: ctx.requests,
      pages: ctx.pages,
      botsFiltered: counters.botsFiltered,
      botLogins: [...counters.botLogins].slice(0, 20),
      prsRemovedFromIssues: counters.prsRemovedFromIssues,
      missingTimestamps: counters.missingTimestamps,
      candidatesChecked: chosen.length,
      searchLookups,
      prSampleSince: oldest(prs.map((p) => p.mergedAt)),
      issueSampleSince: [oldest(issuesRaw.map((i: any) => parseDate(i.created_at))), oldest(searchIssues.map((i: any) => parseDate(i.created_at)))]
        .filter(Boolean).sort()[0] ?? null,
      truncated: ctx.truncated,
      rateLimit: ctx.rate,
      tokenSource,
    },
    warnings: ctx.warnings,
    cache: { hit: false, stale: false, ageSec: 0 },
  };
}

// ---------------------------------------------------------------- cache

const TTL_MS = 10 * 60_000;
const cache = new Map<string, { at: number; data: RepoDataset }>();

export async function getRepoDataset(
  repo: string,
  token: string | null,
  tokenSource: 'user' | 'server' | 'none',
  force = false,
): Promise<RepoDataset> {
  const key = repo.toLowerCase();
  const hit = cache.get(key);
  if (hit && !force && Date.now() - hit.at < TTL_MS) {
    return { ...hit.data, cache: { hit: true, stale: false, ageSec: Math.round((Date.now() - hit.at) / 1000) } };
  }
  try {
    const data = await ingestRepo(repo, token, tokenSource);
    cache.set(key, { at: Date.now(), data });
    cache.set(data.repo.toLowerCase(), { at: Date.now(), data });
    return data;
  } catch (e) {
    // Serve stale data rather than nothing when GitHub is rate-limiting or down.
    if (hit && e instanceof ApiError && (e.kind === 'rate_limit' || e.kind === 'upstream')) {
      return {
        ...hit.data,
        warnings: [`Serving cached data: ${e.message}`, ...hit.data.warnings],
        cache: { hit: true, stale: true, ageSec: Math.round((Date.now() - hit.at) / 1000) },
      };
    }
    throw e;
  }
}
