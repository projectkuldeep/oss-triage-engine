'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { analyze, buildPayload, DEFAULT_THRESHOLDS, utc } from '@/lib/engine.ts';
import type { ItemState, Priority, RepoDataset, Signal, Thresholds } from '@/lib/types.ts';
import ThresholdPanel from '@/components/ThresholdPanel.tsx';
import SignalCard from '@/components/SignalCard.tsx';
import DataHealth from '@/components/DataHealth.tsx';
import Icon from '@/components/Icon.tsx';

const DEFAULT_REPOS = ['ClickHouse/ClickHouse', 'fastapi/fastapi', 'langchain-ai/langchain'];
const LS = {
  repos: 'triage.repos',
  thresholds: 'triage.thresholds',
  states: 'triage.itemStates',
  webhook: 'triage.webhook',
  token: 'triage.token',
  log: 'triage.log',
};

type Load = { status: 'loading' | 'ok' | 'error'; data?: RepoDataset; error?: string };
type Tab = Priority | 'snoozed' | 'resolved';
export type LogEntry = { at: string; text: string; ok: boolean };

function readLS<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeLS(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: state lives for this session only */
  }
}

export default function Home() {
  const [hydrated, setHydrated] = useState(false);
  const [repos, setRepos] = useState<string[]>(DEFAULT_REPOS);
  const [loads, setLoads] = useState<Record<string, Load>>({});
  const [thresholds, setThresholds] = useState<Thresholds>(DEFAULT_THRESHOLDS);
  const [states, setStates] = useState<Record<string, ItemState>>({});
  const [webhook, setWebhook] = useState('');
  const [token, setToken] = useState('');
  const [log, setLog] = useState<LogEntry[]>([]);
  const [tab, setTab] = useState<Tab>('high');
  const [repoFilter, setRepoFilter] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const [newRepo, setNewRepo] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const tokenRef = useRef('');
  tokenRef.current = token;

  // ---- hydrate from localStorage once
  useEffect(() => {
    setRepos(readLS(LS.repos, DEFAULT_REPOS));
    setThresholds({ ...DEFAULT_THRESHOLDS, ...readLS<Partial<Thresholds>>(LS.thresholds, {}) });
    setStates(readLS(LS.states, {}));
    const wh = readLS(LS.webhook, '');
    setWebhook(wh);
    if (!wh) setShowSettings(true);
    const tk = readLS(LS.token, '');
    setToken(tk);
    tokenRef.current = tk;
    setLog(readLS(LS.log, []));
    setHydrated(true);
    const iv = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(iv);
  }, []);

  useEffect(() => { if (hydrated) writeLS(LS.repos, repos); }, [repos, hydrated]);
  useEffect(() => { if (hydrated) writeLS(LS.thresholds, thresholds); }, [thresholds, hydrated]);
  useEffect(() => { if (hydrated) writeLS(LS.states, states); }, [states, hydrated]);
  useEffect(() => { if (hydrated) writeLS(LS.webhook, webhook); }, [webhook, hydrated]);
  useEffect(() => { if (hydrated) writeLS(LS.token, token); }, [token, hydrated]);
  useEffect(() => { if (hydrated) writeLS(LS.log, log.slice(0, 100)); }, [log, hydrated]);

  const [toasts, setToasts] = useState<{ id: number; text: string; ok: boolean }[]>([]);
  const addLog = useCallback((text: string, ok = true) => {
    setLog((l) => [{ at: new Date().toISOString(), text, ok }, ...l].slice(0, 100));
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, ok }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }, []);

  // ---- Stage 1: fetch normalized datasets from the server
  const load = useCallback(async (repo: string, refresh = false) => {
    setLoads((l) => ({ ...l, [repo]: { ...l[repo], status: 'loading' } }));
    try {
      const headers: Record<string, string> = {};
      if (tokenRef.current.trim()) headers['x-github-token'] = tokenRef.current.trim();
      const res = await fetch(`/api/analyze?repo=${encodeURIComponent(repo)}${refresh ? '&refresh=1' : ''}`, { headers });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setLoads((l) => ({ ...l, [repo]: { status: 'ok', data: body as RepoDataset } }));
    } catch (e) {
      setLoads((l) => ({ ...l, [repo]: { ...l[repo], status: 'error', error: (e as Error).message } }));
    }
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    repos.forEach((r) => { if (!loads[r]) load(r); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, repos]);

  const addRepo = () => {
    const r = newRepo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(r)) return;
    if (!repos.some((x) => x.toLowerCase() === r.toLowerCase())) setRepos((rs) => [...rs, r]);
    else load(repos.find((x) => x.toLowerCase() === r.toLowerCase())!, true);
    setRepoFilter(null);
    setNewRepo('');
  };
  const removeRepo = (r: string) => {
    setRepos((rs) => rs.filter((x) => x !== r));
    setLoads((l) => { const n = { ...l }; delete n[r]; return n; });
    if (repoFilter === r) setRepoFilter(null);
  };

  // ---- Stages 2-4: recomputed live on every threshold change (pure, client-side)
  const signals: Signal[] = useMemo(() => {
    const out: Signal[] = [];
    for (const r of repos) {
      const d = loads[r]?.data;
      if (d) out.push(...analyze(d, thresholds));
    }
    return out;
  }, [repos, loads, thresholds]);

  // ---- Stage 5: apply operator state (snooze / override / resolved)
  const view = useMemo(() => {
    return signals.map((s) => {
      const st = states[s.id];
      let bucket: Tab = st?.overridePriority ?? s.priority;
      if (st?.status === 'sent' || st?.status === 'dismissed') bucket = 'resolved';
      else if (st?.status === 'snoozed' && st.snoozeUntil && Date.parse(st.snoozeUntil) > now) bucket = 'snoozed';
      return { s, st, bucket };
    });
  }, [signals, states, now]);

  const repoKey = (s: Signal) => repos.find((r) => loads[r]?.data?.repo === s.repo) ?? s.repo;
  const filtered = view.filter(
    (v) => (!repoFilter || repoKey(v.s) === repoFilter) && (typeFilter === 'all' || v.s.type === typeFilter),
  );
  const counts = (b: Tab) => filtered.filter((v) => v.bucket === b).length;
  const list = filtered
    .filter((v) => v.bucket === tab)
    .sort((a, b) => (tab === 'resolved' ? Date.parse(b.st?.updatedAt ?? '0') - Date.parse(a.st?.updatedAt ?? '0') : b.s.score - a.s.score));

  const setItem = (id: string, patch: Partial<ItemState>) =>
    setStates((m) => ({ ...m, [id]: { ...({ status: 'open' } as ItemState), ...m[id], ...patch, updatedAt: new Date().toISOString() } }));

  async function dispatch(url: string, payload: object) {
    const res = await fetch('/api/dispatch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, payload }) });
    const body = await res.json().catch(() => ({}));
    return { ok: !!body.ok, status: Number(body.status ?? res.status), response: String(body.response ?? body.error ?? ''), target: String(body.target ?? '') };
  }

  const approve = async (s: Signal, draftKey: string, text: string) => {
    const draft = s.drafts.find((d) => d.key === draftKey) ?? s.drafts[0];
    const pri = states[s.id]?.overridePriority ?? s.priority;
    const r = await dispatch(webhook, buildPayload(s, draft, text, pri));
    const record = { at: new Date().toISOString(), status: r.status, ok: r.ok, target: r.target, response: r.response };
    if (r.ok) {
      setItem(s.id, { status: 'sent', dispatch: record, selectedDraft: draftKey });
      addLog(`Approved & sent "${s.title}" → ${r.target} (HTTP ${r.status})`);
    } else {
      setItem(s.id, { dispatch: record });
      addLog(`Dispatch failed for "${s.title}": ${r.response || `HTTP ${r.status}`}`, false);
    }
    return r;
  };

  const sendTest = async () => {
    setTestResult(null);
    const r = await dispatch(webhook, { text: ':white_check_mark: OSS Triage Engine test message: webhook connected.', triage: { test: true, sentAt: new Date().toISOString() } });
    setTestResult({ ok: r.ok, text: r.ok ? `Delivered to ${r.target} (HTTP ${r.status}).` : `Failed: ${r.response || `HTTP ${r.status}`}` });
    addLog(r.ok ? `Test webhook delivered to ${r.target}` : `Test webhook failed: ${r.response}`, r.ok);
  };


  const loadingAny = repos.some((r) => loads[r]?.status === 'loading');
  const loadedAny = repos.some((r) => loads[r]?.data);
  const tabs: { key: Tab; label: string; icon: string }[] = [
    { key: 'high', label: 'High / Needs Review', icon: 'flame' },
    { key: 'medium', label: 'Medium / Watchlist', icon: 'eye' },
    { key: 'low', label: 'Low / Noise', icon: 'minusCircle' },
    { key: 'snoozed', label: 'Snoozed', icon: 'clock' },
    { key: 'resolved', label: 'Resolved', icon: 'checkCircle' },
  ];

  // Closed-loop funnel across all loaded repos (ignores the repo/type filters on purpose).
  const datasets = repos.map((r) => loads[r]?.data).filter((d): d is RepoDataset => !!d);
  const funnel = {
    sensed: datasets.reduce((n, d) => n + d.prs.length + d.issues.length + d.releases.length, 0),
    bots: datasets.reduce((n, d) => n + d.stats.botsFiltered, 0),
    detected: signals.filter((s) => s.fired).length,
    prioritized: view.filter((v) => v.bucket === 'high' || v.bucket === 'medium').length,
    awaiting: view.filter((v) => (v.bucket === 'high' || v.bucket === 'medium') && v.s.drafts.length > 0).length,
    sent: view.filter((v) => v.st?.status === 'sent').length,
  };
  const emptyCopy: Record<Tab, { title: string; body: string }> = {
    high: { title: 'No high-priority items', body: 'Nothing scores at or above the High cutoff for the current thresholds. Lower a threshold on the left to widen detection.' },
    medium: { title: 'Watchlist is clear', body: 'No fired signals fall between the Medium and High cutoffs.' },
    low: { title: 'No low-priority items', body: 'Rules that evaluate but do not fire land here, so you can see what was considered.' },
    snoozed: { title: 'Nothing snoozed', body: 'Snoozed items reappear in their queue when the snooze expires.' },
    resolved: { title: 'Nothing resolved yet', body: 'Items you approve and send, or dismiss as false positives, are kept here with their delivery status.' },
  };
  const fmtN = (n: number) => n.toLocaleString('en-US');

  return (
    <>
      <header className="shell">
        <div className="shell-inner">
          <div className="brand">
            <span className="mark"><Icon name="supply" size={17} /></span>
            <div>
              <h1>OSS Friction &amp; Triage Engine</h1>
              <p>Deterministic rules, no runtime LLM</p>
            </div>
          </div>

          <div className="funnel" aria-label="Closed-loop pipeline">
            <div className="f-step" title={`${fmtN(funnel.bots)} bot events filtered out`}>
              <span className="f-ic"><Icon name="activity" size={15} /></span><div><b>{loadedAny ? fmtN(funnel.sensed) : '–'}</b><span>Sensed · {fmtN(funnel.bots)} bots dropped</span></div>
            </div>
            <div className="f-step"><span className="f-ic"><Icon name="zap" size={15} /></span><div><b>{loadedAny ? funnel.detected : '–'}</b><span>Rules fired</span></div></div>
            <div className="f-step"><span className="f-ic"><Icon name="flag" size={15} /></span><div><b>{loadedAny ? funnel.prioritized : '–'}</b><span>High + Medium</span></div></div>
            <div className="f-step gate"><span className="f-ic"><Icon name="userCheck" size={15} /></span><div><b>{loadedAny ? funnel.awaiting : '–'}</b><span>Awaiting approval</span></div></div>
            <div className="f-step sent"><span className="f-ic"><Icon name="send" size={15} /></span><div><b>{funnel.sent}</b><span>Sent</span></div></div>
          </div>

          <div className="shell-actions">
            <span className={`hook-state ${webhook ? 'on' : ''}`}><span className="led" />{webhook ? 'Webhook set' : 'No webhook'}</span>
            <button className="btn sm" onClick={() => setShowSettings((v) => !v)} aria-expanded={showSettings}>
              <Icon name="settings" size={14} />{showSettings ? 'Hide settings' : 'Settings'}
            </button>
          </div>
        </div>
      </header>

      <div className="wrap">
        {showSettings && (
          <section className="panel settings" aria-label="Settings">
            <div>
              <label className="field-label" htmlFor="wh"><Icon name="link" size={14} />Outbound webhook URL</label>
              <div className="row">
                <input id="wh" type="url" className="input grow" placeholder="https://webhook.site/your-uuid or https://hooks.slack.com/…" value={webhook} onChange={(e) => setWebhook(e.target.value.trim())} />
                <button className="btn" onClick={sendTest} disabled={!webhook}><Icon name="send" size={14} />Send test</button>
              </div>
              <p className="help">
                Get a free test URL at <a href="https://webhook.site" target="_blank" rel="noreferrer">webhook.site</a>. Slack URLs receive <code>{'{text}'}</code>; others receive the full JSON payload with metrics.
              </p>
              {testResult && (
                <div className={`notice ${testResult.ok ? 'ok' : 'bad'}`} style={{ marginTop: 8 }} role="status">
                  <Icon name={testResult.ok ? 'check' : 'alert'} size={14} />{testResult.text}
                </div>
              )}
            </div>
            <div>
              <label className="field-label" htmlFor="tk"><Icon name="key" size={14} />GitHub token (optional)</label>
              <input id="tk" type="password" className="input" style={{ width: '100%' }} placeholder="ghp_… (public read only, no scopes needed)" value={token} onChange={(e) => setToken(e.target.value.trim())} autoComplete="off" />
              <p className="help">Stored only in this browser and sent to this app&apos;s server for GitHub calls. Overrides the server token. Without any token GitHub allows 60 requests/hour.</p>
            </div>
          </section>
        )}

        <section aria-label="Repositories">
          <div className="repos-head">
            <h2><Icon name="repo" size={15} />Repositories</h2>
            <form className="repo-form" onSubmit={(e) => { e.preventDefault(); addRepo(); }}>
              <input type="text" className="input grow" placeholder="owner/repo or GitHub URL" value={newRepo} onChange={(e) => setNewRepo(e.target.value)} aria-label="Repository to analyze" />
              <button type="submit" className="btn primary" disabled={!/^[\w.-]+\/[\w.-]+$/.test(newRepo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, ''))}>
                <Icon name="plus" size={14} />Analyze
              </button>
            </form>
          </div>
          <div className="repos">
            <div className={`repo all ${repoFilter === null ? 'sel' : ''}`}>
              <button className="repo-select" onClick={() => setRepoFilter(null)} aria-pressed={repoFilter === null}>
                <span className="name"><Icon name="database" size={14} />All repos</span>
                <span className="meta"><span><Icon name="repo" size={12} />{repos.length} monitored</span><span><Icon name="zap" size={12} />{funnel.detected} fired</span></span>
              </button>
            </div>
            {repos.map((r) => {
              const l = loads[r];
              const d = l?.data;
              const fired = signals.filter((s) => s.repo === d?.repo && s.fired).length;
              return (
                <div key={r} className={`repo ${repoFilter === r ? 'sel' : ''}`}>
                  <button className="repo-select" onClick={() => setRepoFilter(repoFilter === r ? null : r)} aria-pressed={repoFilter === r}>
                    <span className="name"><span className={`dot ${l?.status ?? ''}`} />{d?.repo ?? r}</span>
                    <span className="meta">
                      {l?.status === 'loading' && !d && <span><Icon name="refresh" size={12} />Fetching live data…</span>}
                      {d && <span><Icon name="star" size={12} />{d.meta.stars?.toLocaleString('en-US') ?? 'n/a'}</span>}
                      {d && <span><Icon name="zap" size={12} />{fired} fired</span>}
                      {d && <span><Icon name="clock" size={12} />{d.cache.stale ? 'stale cache' : l?.status === 'loading' ? 'refreshing…' : `updated ${new Date(d.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}</span>}
                    </span>
                  </button>
                  {l?.status === 'error' && <div className="err-line">{l.error}</div>}
                  <div className="tools">
                    <button className="btn quiet icon" title="Refresh" aria-label={`Refresh ${r}`} onClick={() => load(r, true)} disabled={l?.status === 'loading'}><Icon name="refresh" size={14} /></button>
                    <button className="btn quiet icon" title="Remove" aria-label={`Remove ${r}`} onClick={() => removeRepo(r)}><Icon name="close" size={14} /></button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <div className="layout">
          <ThresholdPanel value={thresholds} onChange={setThresholds} />

          <main>
            <div className="queue-tabs" role="tablist" aria-label="Queues">
              {tabs.map((t) => (
                <button key={t.key} role="tab" aria-selected={tab === t.key} className={`qtab ${tab === t.key ? 'on' : ''}`} onClick={() => setTab(t.key)}>
                  <Icon name={t.icon} size={14} className={`qic ${t.key}`} />{t.label}<span className={`count ${t.key}`}>{counts(t.key)}</span>
                </button>
              ))}
            </div>

            <div className="toolbar">
              <label>
                <Icon name="filter" size={14} />Signal
                <select className="input" value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
                  <option value="all">All signals</option>
                  <option value="churn">Silent contributor churn</option>
                  <option value="bottleneck">Maintainer bottleneck</option>
                  <option value="regression">Post-release regression</option>
                  <option value="supply">Supply-chain health</option>
                </select>
              </label>
              <span className="muted xs" aria-live="polite">{loadingAny ? 'Fetching live data…' : `${signals.length} items evaluated across ${repos.length} repos`}</span>
            </div>

            {list.length === 0 && (loadingAny && !signals.length ? (
              <div aria-busy="true" aria-label="Loading">{[0, 1, 2, 3].map((i) => <div key={i} className="skel" />)}</div>
            ) : (
              <div className="panel empty">
                <div className="ic"><Icon name={tab === 'resolved' ? 'check' : tab === 'snoozed' ? 'clock' : 'sliders'} size={18} /></div>
                <h3>{emptyCopy[tab].title}</h3>
                <p>{emptyCopy[tab].body}</p>
              </div>
            ))}
            {list.map(({ s, st, bucket }) => (
              <SignalCard
                key={s.id}
                signal={s}
                state={st}
                bucket={bucket}
                open={openId === s.id}
                onToggle={() => setOpenId(openId === s.id ? null : s.id)}
                webhook={webhook}
                onOpenSettings={() => setShowSettings(true)}
                onApprove={approve}
                onSnooze={(days) => { setItem(s.id, { status: 'snoozed', snoozeUntil: new Date(Date.now() + days * 86_400_000).toISOString() }); addLog(`Snoozed "${s.title}" for ${days}d`); }}
                onDismiss={(note) => { setItem(s.id, { status: 'dismissed', overrideNote: note }); addLog(`Overrode "${s.title}": dismissed${note ? ` (${note})` : ''}`); }}
                onReprioritize={(p) => { setItem(s.id, { status: 'open', overridePriority: p }); addLog(`Overrode "${s.title}": priority → ${p}`); }}
                onReopen={() => { setItem(s.id, { status: 'open', snoozeUntil: undefined, overridePriority: undefined }); addLog(`Reopened "${s.title}"`); }}
                onEdit={(key, text) => setItem(s.id, { editedText: { ...(st?.editedText ?? {}), [key]: text } })}
                onSelectDraft={(key) => setItem(s.id, { selectedDraft: key })}
              />
            ))}

            <DataHealth repos={repos} loads={loads} />

            <section className="panel health" aria-label="Operator audit log">
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <h2><Icon name="history" size={15} />Operator audit log</h2>
                {log.length > 0 && <button className="btn quiet sm" onClick={() => setLog([])}>Clear</button>}
              </div>
              {log.length === 0 ? (
                <p className="muted xs" style={{ margin: '8px 0 0' }}>No actions yet. Approvals, snoozes, overrides and test sends are recorded here.</p>
              ) : (
                <ul className="log">
                  {log.slice(0, 30).map((e, i) => (
                    <li key={i} className={e.ok ? '' : 'bad'}><span className="muted mono">{utc(e.at)}</span><span>{e.text}</span></li>
                  ))}
                </ul>
              )}
            </section>
          </main>
        </div>
      </div>

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.ok ? '' : 'bad'}`}><Icon name={t.ok ? 'check' : 'alert'} size={14} />{t.text}</div>
        ))}
      </div>
    </>
  );
}
