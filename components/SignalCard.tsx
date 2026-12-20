'use client';

import { useState } from 'react';
import { utc } from '@/lib/engine.ts';
import type { ItemState, Priority, Signal } from '@/lib/types.ts';
import Icon from '@/components/Icon.tsx';

const TYPE_LABEL: Record<Signal['type'], string> = {
  churn: 'Contributor churn',
  bottleneck: 'Maintainer bottleneck',
  regression: 'Post-release regression',
  supply: 'Supply-chain health',
};
const PRIORITY_LABEL: Record<Priority, string> = { high: 'High', medium: 'Medium', low: 'Low' };

interface Props {
  signal: Signal;
  state?: ItemState;
  bucket: string;
  open: boolean;
  onToggle: () => void;
  webhook: string;
  onOpenSettings: () => void;
  onApprove: (s: Signal, draftKey: string, text: string) => Promise<{ ok: boolean; status: number; response: string; target: string }>;
  onSnooze: (days: number) => void;
  onDismiss: (note: string) => void;
  onReprioritize: (p: Priority) => void;
  onReopen: () => void;
  onEdit: (draftKey: string, text: string) => void;
  onSelectDraft: (draftKey: string) => void;
}

export default function SignalCard(p: Props) {
  const { signal: s, state: st, bucket } = p;
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState('');
  const draftKey = st?.selectedDraft && s.drafts.some((d) => d.key === st.selectedDraft) ? st.selectedDraft : s.drafts[0]?.key;
  const draft = s.drafts.find((d) => d.key === draftKey);
  const edited = draftKey ? st?.editedText?.[draftKey] : undefined;
  const isEdited = edited !== undefined && edited !== draft?.text;
  const text = edited ?? draft?.text ?? '';
  const effective = st?.overridePriority ?? s.priority;
  const closed = bucket === 'resolved' || bucket === 'snoozed';
  const bodyId = `body-${s.id.replace(/[^\w-]/g, '_')}`;

  const approve = async () => {
    if (!draftKey) return;
    setSending(true);
    try {
      await p.onApprove(s, draftKey, text);
    } finally {
      setSending(false);
    }
  };

  return (
    <article className={`item ${effective} ${p.open ? 'open' : ''}`}>
      <button className="item-head" onClick={p.onToggle} aria-expanded={p.open} aria-controls={bodyId}>
        <span className="sigicon" title={TYPE_LABEL[s.type]}><Icon name={s.type} size={17} /></span>
        <div style={{ minWidth: 0 }}>
          <div className="tags">
            <span className={`badge ${effective}`}>{PRIORITY_LABEL[effective]}</span>
            {st?.status === 'sent' && <span className="badge ok"><Icon name="check" size={11} />Sent</span>}
            {st?.status === 'dismissed' && <span className="badge low">Dismissed</span>}
            {bucket === 'snoozed' && <span className="badge low"><Icon name="clock" size={11} />Until {utc(st!.snoozeUntil!)}</span>}
            <span className="tag">{TYPE_LABEL[s.type]}</span>
            <span className="tag"><Icon name="repo" size={11} />{s.repo}</span>
            {st?.overridePriority && <span className="tag">overridden from {s.priority}</span>}
            {!s.fired && <span className="tag">rule not fired</span>}
          </div>
          <div className="item-title">{s.title}</div>
          <div className="item-sub">{s.summary}</div>
        </div>
        <div className="score" title="Score (0–100)"><b>{s.score}</b><span>score</span></div>
        <Icon name="chevron" size={16} className="chev" />
      </button>

      {p.open && (
        <div className="item-body" id={bodyId}>
          <div>
            <div className="section">
              <h3><Icon name="listChecks" size={14} />Why this rule {s.fired ? 'fired' : 'did not fire'}</h3>
              <div className="conds">
                {s.conditions.map((c, i) => (
                  <div className="cond" key={i}>
                    <span className={`mark ${c.pass ? 'pass' : 'fail'}`} aria-label={c.pass ? 'Passed' : 'Failed'}><Icon name={c.pass ? 'check' : 'x'} size={11} /></span>
                    <span>{c.text}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="section">
              <h3><Icon name="sigma" size={14} />Score math</h3>
              <div className="math">
                {s.math.map((line, i) => <div key={i} className={i === s.math.length - 1 ? 'total' : ''}>{line}</div>)}
              </div>
            </div>
            <div className="section">
              <h3><Icon name="table" size={14} />Evidence</h3>
              <table className="ev">
                <tbody>
                  {s.evidence.map((e, i) => (
                    <tr key={i}><th scope="row">{e.label}</th><td>{e.value}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            {s.links.length > 0 && (
              <div className="section">
                <h3><Icon name="link" size={14} />Links</h3>
                <div className="links">
                  {s.links.map((l, i) => (
                    <a key={i} href={l.url} target="_blank" rel="noreferrer"><Icon name="link" size={12} />{l.label}</a>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div>
            {s.drafts.length === 0 ? (
              <div className="section">
                <div className="notice info"><Icon name="alert" size={14} />No draft: there is not enough data for an actionable message.</div>
              </div>
            ) : (
              <div className="section">
                <div className="section-head">
                  <h3><Icon name="message" size={14} />Drafted action</h3>
                  <div className="row">
                    {isEdited && <button className="btn quiet sm" onClick={() => p.onEdit(draftKey!, draft!.text)}><Icon name="undo" size={13} />Reset edits</button>}
                    <select className="input" value={draftKey} onChange={(e) => p.onSelectDraft(e.target.value)} aria-label="Draft template">
                      {s.drafts.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
                    </select>
                  </div>
                </div>
                <textarea
                  className="input"
                  rows={Math.min(18, Math.max(7, text.split('\n').length + 1))}
                  value={text}
                  onChange={(e) => p.onEdit(draftKey!, e.target.value)}
                  disabled={st?.status === 'sent'}
                  aria-label="Draft message"
                  spellCheck={false}
                />
                {isEdited && <p className="edited">Edited by operator. Edits persist even if thresholds change.</p>}
              </div>
            )}

            <div className="section">
              <h3><Icon name="userCheck" size={14} />Operator decision</h3>
              {!closed ? (
                <div className="decision">
                  <div className="actions">
                    <button className="btn primary" onClick={approve} disabled={!p.webhook || sending || !text.trim()}>
                      <Icon name="send" size={14} />{sending ? 'Sending…' : 'Approve & Send'}
                    </button>
                    <button className="btn" onClick={() => p.onSnooze(1)}><Icon name="clock" size={14} />Snooze 24h</button>
                    <button className="btn" onClick={() => p.onSnooze(7)}><Icon name="clock" size={14} />Snooze 7d</button>
                  </div>
                  {!p.webhook && (
                    <div className="notice info">
                      <Icon name="alert" size={14} />
                      <span>Add a webhook URL to enable dispatch. <button className="btn quiet sm" style={{ marginLeft: 4 }} onClick={p.onOpenSettings}>Open settings</button></span>
                    </div>
                  )}
                  <div className="override">
                    <div className="row">
                      <span>Override:</span>
                      {(['high', 'medium', 'low'] as Priority[]).filter((x) => x !== effective).map((x) => (
                        <button key={x} className="btn sm" onClick={() => p.onReprioritize(x)}>
                          <Icon name={(['high', 'medium', 'low'] as Priority[]).indexOf(x) < (['high', 'medium', 'low'] as Priority[]).indexOf(effective) ? 'arrowUp' : 'arrowDown'} size={13} />Move to {PRIORITY_LABEL[x]}
                        </button>
                      ))}
                    </div>
                    <div className="row">
                      <input type="text" className="input grow" placeholder="Reason (optional)" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Override reason" />
                      <button className="btn sm danger" onClick={() => p.onDismiss(note.trim())}><Icon name="xCircle" size={13} />Dismiss as false positive</button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="actions">
                  <button className="btn" onClick={p.onReopen}><Icon name="undo" size={14} />Reopen</button>
                  {st?.overrideNote && <span className="muted xs">Note: {st.overrideNote}</span>}
                </div>
              )}
              {st?.dispatch && (
                <div className={`notice ${st.dispatch.ok ? 'ok' : 'bad'}`} style={{ marginTop: 10 }} role="status">
                  <Icon name={st.dispatch.ok ? 'check' : 'alert'} size={14} />
                  <span>
                    {st.dispatch.ok ? 'Delivered' : 'Failed'} to {st.dispatch.target || 'webhook'}: HTTP {st.dispatch.status} at {utc(st.dispatch.at)}
                    {st.dispatch.response ? <> · <span className="mono">{st.dispatch.response.slice(0, 160)}</span></> : null}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </article>
  );
}
