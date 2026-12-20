'use client';

import { useEffect, useState } from 'react';
import { DEFAULT_THRESHOLDS } from '@/lib/engine.ts';
import type { Thresholds } from '@/lib/types.ts';
import Icon from '@/components/Icon.tsx';

type NumKey = { [K in keyof Thresholds]: Thresholds[K] extends number ? K : never }[keyof Thresholds];
type Field = { key: NumKey; label: string; min: number; max: number; step: number; unit?: string };

const GROUPS: { title: string; icon: string; desc: string; open: boolean; fields: Field[] }[] = [
  {
    title: 'Silent contributor churn',
    icon: 'churn',
    desc: 'Repeat contributors waiting on a first maintainer reply.',
    open: true,
    fields: [
      { key: 'slaDays', label: 'Response SLA', min: 2, max: 30, step: 1, unit: 'd' },
      { key: 'minPriorMerged', label: 'Repeat contributor: min merged PRs', min: 1, max: 10, step: 1 },
      { key: 'churnMaxAgeDays', label: 'Ignore items older than', min: 14, max: 120, step: 1, unit: 'd' },
    ],
  },
  {
    title: 'Maintainer bottleneck',
    icon: 'bottleneck',
    desc: 'Recent median time-to-merge against the prior baseline.',
    open: true,
    fields: [
      { key: 'bottleneckRatio', label: 'Fire when recent/baseline median ≥', min: 1.1, max: 4, step: 0.1, unit: '×' },
      { key: 'recentWindowDays', label: 'Recent window', min: 3, max: 30, step: 1, unit: 'd' },
      { key: 'baselineWindowDays', label: 'Baseline window', min: 7, max: 90, step: 1, unit: 'd' },
      { key: 'minSamples', label: 'Min merged PRs per window', min: 2, max: 30, step: 1 },
    ],
  },
  {
    title: 'Post-release regression',
    icon: 'regression',
    desc: 'Bug reports right after a release against the pre-release rate.',
    open: false,
    fields: [
      { key: 'regressionRatio', label: 'Fire when bug rate ≥ baseline ×', min: 1.1, max: 6, step: 0.1, unit: '×' },
      { key: 'regressionWindowHours', label: 'Post-release window', min: 12, max: 168, step: 12, unit: 'h' },
      { key: 'regressionMinIssues', label: 'Min bug issues in window', min: 1, max: 15, step: 1 },
      { key: 'releaseLookbackDays', label: 'Consider releases from last', min: 7, max: 90, step: 1, unit: 'd' },
      { key: 'regressionBaselineDays', label: 'Pre-release baseline', min: 3, max: 30, step: 1, unit: 'd' },
    ],
  },
  {
    title: 'Supply-chain (OpenSSF Scorecard)',
    icon: 'supply',
    desc: 'Weak Scorecard checks reported by deps.dev.',
    open: false,
    fields: [
      { key: 'scorecardWeakBelow', label: 'Check is weak when score <', min: 1, max: 10, step: 1 },
      { key: 'scorecardMinWeak', label: 'Fire when weak checks ≥', min: 1, max: 12, step: 1 },
    ],
  },
  {
    title: 'Routing cutoffs',
    icon: 'route',
    desc: 'Score cutoffs that sort fired rules into queues.',
    open: false,
    fields: [
      { key: 'highCutoff', label: 'High / Needs Review at score ≥', min: 50, max: 100, step: 1 },
      { key: 'mediumCutoff', label: 'Medium / Watchlist at score ≥', min: 10, max: 69, step: 1 },
    ],
  },
];

const decimals = (step: number) => (String(step).split('.')[1] ?? '').length;
const snap = (v: number, f: Field) => {
  const clamped = Math.min(f.max, Math.max(f.min, v));
  return Number((Math.round(clamped / f.step) * f.step).toFixed(decimals(f.step)));
};
const show = (v: number, f: Field) => `${v.toFixed(decimals(f.step))}${f.unit ?? ''}`;

function NumberField({ field, value, onCommit }: { field: Field; value: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const n = Number(draft);
    if (draft.trim() === '' || !Number.isFinite(n)) return setDraft(String(value));
    const v = snap(n, field);
    setDraft(String(v));
    if (v !== value) onCommit(v);
  };
  return (
    <span className="valbox">
      <input
        type="number"
        inputMode="decimal"
        min={field.min}
        max={field.max}
        step={field.step}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        aria-label={`${field.label} value`}
      />
      {field.unit && <span className="unit">{field.unit}</span>}
    </span>
  );
}

export default function ThresholdPanel({ value, onChange }: { value: Thresholds; onChange: (t: Thresholds) => void }) {
  const totalChanged = (Object.keys(DEFAULT_THRESHOLDS) as (keyof Thresholds)[]).filter((k) => value[k] !== DEFAULT_THRESHOLDS[k]).length;
  const set = (k: NumKey, v: number) => onChange({ ...value, [k]: v });

  return (
    <aside className="panel thresholds" aria-label="Detection thresholds">
      <div className="th-head">
        <h2><Icon name="sliders" size={15} />Detection thresholds</h2>
        <button className="btn quiet sm" disabled={!totalChanged} onClick={() => onChange(DEFAULT_THRESHOLDS)} title="Restore all default thresholds">
          {totalChanged ? `Reset (${totalChanged})` : 'Reset'}
        </button>
      </div>
      <p className="th-sub">Queues recompute instantly. No refetch.</p>

      {GROUPS.map((g) => {
        const assocChanged = g.title === 'Silent contributor churn' && value.countContributorAssociation !== DEFAULT_THRESHOLDS.countContributorAssociation;
        const mods = g.fields.filter((f) => value[f.key] !== DEFAULT_THRESHOLDS[f.key]).length + (assocChanged ? 1 : 0);
        return (
          <details key={g.title} open={g.open}>
            <summary>
              <span className="sum-title"><span className={`gicon ${g.icon}`}><Icon name={g.icon} size={13} /></span>{g.title}</span>
              <span className="sum-end">
                {mods > 0 && <span className="mod">{mods} changed</span>}
                <Icon name="chevron" size={14} className="chev" />
              </span>
            </summary>
            <p className="group-desc">{g.desc}</p>
            <div className="fields">
              {g.fields.map((f) => {
                const v = value[f.key];
                const def = DEFAULT_THRESHOLDS[f.key];
                const changed = v !== def;
                const frac = (x: number) => (x - f.min) / (f.max - f.min);
                return (
                  <div className={`slider ${changed ? 'is-changed' : ''}`} key={f.key}>
                    <div className="lbl">
                      <label htmlFor={f.key}>{f.label}</label>
                      <NumberField field={f} value={v} onCommit={(n) => set(f.key, n)} />
                    </div>
                    <div className="track" style={{ ['--p' as string]: frac(v), ['--d' as string]: frac(def) }}>
                      <input
                        id={f.key}
                        className="range"
                        type="range"
                        min={f.min}
                        max={f.max}
                        step={f.step}
                        value={v}
                        onChange={(e) => set(f.key, Number(e.target.value))}
                        aria-valuetext={show(v, f)}
                      />
                      {changed && <span className="def-tick" aria-hidden="true" />}
                    </div>
                    {changed && (
                      <button className="def-reset" onClick={() => set(f.key, def)}>
                        <Icon name="undo" size={11} />Default {show(def, f)}
                      </button>
                    )}
                  </div>
                );
              })}
              {g.title === 'Silent contributor churn' && (
                <label className="switch-row">
                  <span>Treat GitHub &quot;CONTRIBUTOR&quot; association as repeat</span>
                  <input
                    type="checkbox"
                    role="switch"
                    className="switch"
                    checked={value.countContributorAssociation}
                    onChange={(e) => onChange({ ...value, countContributorAssociation: e.target.checked })}
                  />
                </label>
              )}
            </div>
          </details>
        );
      })}
    </aside>
  );
}
