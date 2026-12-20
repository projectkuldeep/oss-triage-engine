'use client';

import { utc } from '@/lib/engine.ts';
import type { RepoDataset } from '@/lib/types.ts';
import Icon from '@/components/Icon.tsx';

type Load = { status: 'loading' | 'ok' | 'error'; data?: RepoDataset; error?: string };

export default function DataHealth({ repos, loads }: { repos: string[]; loads: Record<string, Load> }) {
  const loaded = repos.filter((r) => loads[r]?.data);
  return (
    <section className="panel health" aria-label="Ingestion and data health">
      <h2><Icon name="database" size={15} />Ingestion &amp; data health</h2>
      {loaded.length === 0 && <p className="muted xs" style={{ margin: '8px 0 0' }}>Per-repo request counts, filters and warnings appear here once data loads.</p>}
      {loaded.map((r) => {
        const d = loads[r].data!;
        const st = d.stats;
        const open = d.prs.filter((p) => p.state === 'open').length;
        const merged = d.prs.filter((p) => p.merged).length;
        const items: [string, string][] = [
          ['Stars / forks', `${d.meta.stars?.toLocaleString('en-US') ?? 'n/a'} / ${d.meta.forks?.toLocaleString('en-US') ?? 'n/a'}`],
          ['License', d.meta.license ?? 'n/a'],
          ['Scorecard', d.meta.scorecard?.overall != null ? `${d.meta.scorecard.overall}/10` : 'n/a'],
          ['Package', d.meta.package ? `${d.meta.package.system.toLowerCase()}/${d.meta.package.name}@${d.meta.package.latestVersion}` : 'n/a'],
          ['PRs (human)', `${d.prs.length} (${open} open, ${merged} merged)`],
          ['Issues (human)', `${d.issues.length} (${d.issues.filter((i) => i.isBug).length} bug-like)`],
          ['Releases', String(d.releases.length)],
          ['Bots filtered', String(st.botsFiltered)],
          ['PRs removed from /issues', String(st.prsRemovedFromIssues)],
          ['Missing timestamps', String(st.missingTimestamps)],
          ['Reply checks', String(st.candidatesChecked)],
          ['Search lookups', String(st.searchLookups)],
          ['Requests / pages', `${st.requests} / ${st.pages}`],
          ['Rate limit left', `${st.rateLimit.remaining ?? '?'} / ${st.rateLimit.limit ?? '?'}`],
          ['Token', st.tokenSource],
          ['Merged PRs since', st.prSampleSince ? utc(st.prSampleSince) : 'n/a'],
          ['Issue sample since', st.issueSampleSince ? utc(st.issueSampleSince) : 'n/a'],
        ];
        return (
          <details key={r}>
            <summary>
              <Icon name="repo" size={13} />{d.repo}{' '}
              <span className="muted xs" style={{ fontWeight: 400 }}>
                · fetched {utc(d.fetchedAt)}{d.cache.hit ? ` · cache ${d.cache.stale ? 'STALE ' : ''}${d.cache.ageSec}s old` : ''}
              </span>
            </summary>
            <dl className="kv">
              {items.map(([k, v]) => (
                <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
              ))}
            </dl>
            {st.botLogins.length > 0 && <p className="muted xs" style={{ margin: '8px 0 0' }}>Bots seen: {st.botLogins.join(', ')}</p>}
            {(d.warnings.length > 0 || st.truncated.length > 0) && (
              <ul>
                {st.truncated.map((t) => <li key={t}>Pagination capped: {t}</li>)}
                {d.warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            )}
          </details>
        );
      })}
    </section>
  );
}
