// Stages 2-4: Detect -> Decide -> Draft. Pure, deterministic functions (no I/O, no LLM).
// The same dataset + thresholds always produce the same signals, scores and drafts.
import { isMaintainer, median } from './normalize.ts';
import type { Draft, NormIssue, NormPR, Priority, RepoDataset, Signal, Thresholds } from './types.ts';

export const DEFAULT_THRESHOLDS: Thresholds = {
  slaDays: 7,
  minPriorMerged: 2,
  countContributorAssociation: true,
  churnMaxAgeDays: 60,
  bottleneckRatio: 1.5,
  recentWindowDays: 14,
  baselineWindowDays: 45,
  minSamples: 5,
  regressionRatio: 2,
  regressionWindowHours: 72,
  regressionMinIssues: 3,
  releaseLookbackDays: 30,
  regressionBaselineDays: 14,
  scorecardWeakBelow: 5,
  scorecardMinWeak: 4,
  highCutoff: 70,
  mediumCutoff: 40,
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------- formatting helpers

export const fmt = (n: number, d = 1) => (Number.isInteger(n) ? String(n) : n.toFixed(d));
export const utc = (iso: string) => iso.slice(0, 16).replace('T', ' ') + ' UTC';
export function humanHours(h: number): string {
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 48) return `${fmt(h)}h`;
  return `${fmt(h / 24)}d`;
}
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Accumulates score terms and renders each step of the math. */
class Score {
  total = 0;
  lines: string[] = [];
  add(label: string, value: number) {
    this.total += value;
    this.lines.push(`${value >= 0 ? '+' : '−'} ${label} = ${value >= 0 ? '+' : '−'}${fmt(Math.abs(value))}`);
    return this;
  }
  base(label: string, value: number) {
    this.total = value;
    this.lines.push(`${label} = ${fmt(value)}`);
    return this;
  }
  multiply(label: string, factor: number) {
    this.total *= factor;
    this.lines.push(`× ${label} = ×${fmt(factor, 2)}`);
    return this;
  }
  finish(fired: boolean, t: Thresholds): { score: number; priority: Priority; math: string[] } {
    const score = Math.max(0, Math.min(100, Math.round(this.total)));
    let priority: Priority;
    let why: string;
    if (!fired) {
      priority = 'low';
      why = 'rule did not fire ⇒ Low / Noise';
    } else if (score >= t.highCutoff) {
      priority = 'high';
      why = `≥ ${t.highCutoff} ⇒ High / Needs Review`;
    } else if (score >= t.mediumCutoff) {
      priority = 'medium';
      why = `≥ ${t.mediumCutoff} ⇒ Medium / Watchlist`;
    } else {
      priority = 'low';
      why = `< ${t.mediumCutoff} ⇒ Low / Noise`;
    }
    const raw = fmt(this.total);
    return { score, priority, math: [...this.lines, `= ${raw}${raw !== String(score) ? ` → clamp/round ${score}` : ''}  (${why})`] };
  }
}

// ---------------------------------------------------------------- rule 1: maintainer bottleneck

export function detectBottleneck(ds: RepoDataset, t: Thresholds, now: number): Signal | null {
  const recentStart = now - t.recentWindowDays * DAY;
  const baseStart = recentStart - t.baselineWindowDays * DAY;
  const merged = ds.prs.filter((p) => p.merged && p.mergeHours !== null && p.mergedAt);
  const recent = merged.filter((p) => Date.parse(p.mergedAt!) >= recentStart);
  const baseline = merged.filter((p) => {
    const m = Date.parse(p.mergedAt!);
    return m >= baseStart && m < recentStart;
  });
  const medRecent = median(recent.map((p) => p.mergeHours!));
  const medBase = median(baseline.map((p) => p.mergeHours!));
  const enough = recent.length >= t.minSamples && baseline.length >= t.minSamples;
  const ratio = enough && medRecent !== null && medBase !== null && medBase > 0 ? medRecent / medBase : null;
  const fired = ratio !== null && ratio >= t.bottleneckRatio;

  const openWaiting = ds.prs.filter(
    (p) => p.state === 'open' && !p.draft && !isMaintainer(p.association) && now - Date.parse(p.createdAt) > t.slaDays * DAY,
  );
  const coverage = ds.stats.prSampleSince;
  const partial = coverage !== null && Date.parse(coverage) > baseStart;

  const s = new Score();
  if (ratio === null) {
    s.base(`insufficient samples (recent ${recent.length}, baseline ${baseline.length}; need ≥ ${t.minSamples} each)`, 0);
  } else if (fired) {
    s.base('base (rule fired)', 40);
    s.add(`25 × (ratio ${fmt(ratio, 2)} − threshold ${fmt(t.bottleneckRatio, 2)})`, Math.min(35, 25 * (ratio - t.bottleneckRatio)));
    s.add(`min(15, recent merged sample ${recent.length})`, Math.min(15, recent.length));
    s.add(`min(10, open external PRs past SLA ${openWaiting.length})`, Math.min(10, openWaiting.length));
  } else {
    s.base(`30 × ratio ${fmt(ratio, 2)} / threshold ${fmt(t.bottleneckRatio, 2)}`, (30 * ratio) / t.bottleneckRatio);
  }
  const { score, priority, math } = s.finish(fired, t);

  const slowest = [...recent].sort((a, b) => b.mergeHours! - a.mergeHours!).slice(0, 3);
  const oldestOpen = [...openWaiting].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(0, 3);

  const metrics = {
    medianRecentHours: medRecent === null ? null : +medRecent.toFixed(2),
    medianBaselineHours: medBase === null ? null : +medBase.toFixed(2),
    ratio: ratio === null ? null : +ratio.toFixed(3),
    recentSamples: recent.length,
    baselineSamples: baseline.length,
    openExternalPRsPastSLA: openWaiting.length,
  };

  const title = fired
    ? `Maintainer bottleneck: median merge time ${fmt(ratio!, 2)}× baseline`
    : ratio === null
      ? 'Maintainer bottleneck: insufficient merge data'
      : `Merge turnaround normal (${fmt(ratio, 2)}× baseline)`;
  const summary =
    ratio === null
      ? `Only ${recent.length} recent and ${baseline.length} baseline merged PRs in the sample.`
      : `Median time-to-merge over the last ${t.recentWindowDays}d is ${humanHours(medRecent!)} vs ${humanHours(medBase!)} in the prior ${t.baselineWindowDays}d.`;

  const drafts: Draft[] = [];
  if (ratio !== null) {
    const lines = [
      `:hourglass_flowing_sand: *Review bottleneck: ${ds.repo}*`,
      `Median PR time-to-merge has risen to *${humanHours(medRecent!)}* over the last ${t.recentWindowDays} days (n=${recent.length}), ` +
        `vs *${humanHours(medBase!)}* in the previous ${t.baselineWindowDays} days (n=${baseline.length}), *${fmt(ratio, 2)}×* the baseline (threshold ${fmt(t.bottleneckRatio, 2)}×).`,
      `${plural(openWaiting.length, 'external PR')} ${openWaiting.length === 1 ? 'has' : 'have'} been open longer than ${t.slaDays} days.`,
    ];
    if (oldestOpen.length) {
      lines.push('Oldest waiting:');
      for (const p of oldestOpen)
        lines.push(`• <${p.url}|#${p.number} ${p.title}> by @${p.author}, open ${fmt((now - Date.parse(p.createdAt)) / DAY)}d (since ${utc(p.createdAt)})`);
    }
    lines.push(`Suggested action: rotate a reviewer onto the queue this week. Dashboard snapshot: ${utc(ds.fetchedAt)}.`);
    drafts.push({ key: 'slack', label: 'Maintainer Slack nudge', channel: 'slack', text: lines.join('\n') });
    drafts.push({
      key: 'brief',
      label: 'Weekly triage brief',
      channel: 'escalation',
      text: [
        `## Review throughput: ${ds.repo}`,
        `- Recent window (${t.recentWindowDays}d): median ${humanHours(medRecent!)} across ${recent.length} merged PRs`,
        `- Baseline (${t.baselineWindowDays}d before that): median ${humanHours(medBase!)} across ${baseline.length} merged PRs`,
        `- Ratio: ${fmt(ratio, 2)}× (threshold ${fmt(t.bottleneckRatio, 2)}×)`,
        `- External PRs open > ${t.slaDays}d: ${openWaiting.length}`,
        ...slowest.map((p) => `- Slow merge: [#${p.number}](${p.url}) took ${humanHours(p.mergeHours!)}`),
        '',
        `Generated ${utc(ds.fetchedAt)} from the GitHub REST API sample.`,
      ].join('\n'),
    });
  }

  return {
    id: `${ds.repo}:bottleneck`,
    repo: ds.repo,
    type: 'bottleneck',
    title,
    summary,
    fired,
    score,
    priority,
    math,
    conditions: [
      { text: `recent samples ${recent.length} ≥ ${t.minSamples} and baseline samples ${baseline.length} ≥ ${t.minSamples}`, pass: enough },
      { text: `median ratio ${ratio === null ? 'n/a' : fmt(ratio, 2)} ≥ ${fmt(t.bottleneckRatio, 2)}`, pass: fired },
    ],
    evidence: [
      { label: `Median merge time, last ${t.recentWindowDays}d`, value: medRecent === null ? 'n/a' : `${humanHours(medRecent)} (n=${recent.length})` },
      { label: `Median merge time, prior ${t.baselineWindowDays}d`, value: medBase === null ? 'n/a' : `${humanHours(medBase)} (n=${baseline.length})` },
      { label: 'Ratio', value: ratio === null ? 'n/a' : `${fmt(ratio, 3)}×` },
      { label: `External open PRs > ${t.slaDays}d`, value: String(openWaiting.length) },
      { label: 'Merged-PR sample reaches back to', value: coverage ? utc(coverage) + (partial ? ' (baseline only partly covered)' : '') : 'n/a' },
    ],
    links: [...slowest, ...oldestOpen].map((p) => ({ label: `#${p.number} ${p.title}`, url: p.url })),
    drafts,
    metrics,
  };
}

// ---------------------------------------------------------------- rule 2: silent contributor churn

export function detectChurn(ds: RepoDataset, t: Thresholds, now: number): Signal[] {
  const out: Signal[] = [];
  const items: ({ kind: 'PR'; item: NormPR } | { kind: 'issue'; item: NormIssue })[] = [
    ...ds.prs.filter((p) => p.state === 'open' && !p.draft).map((item) => ({ kind: 'PR' as const, item })),
    ...ds.issues.filter((i) => i.state === 'open').map((item) => ({ kind: 'issue' as const, item })),
  ];
  for (const { kind, item } of items) {
    if (isMaintainer(item.association)) continue;
    if (item.maintainerResponded !== false) continue; // only verified-unanswered items
    const waitingDays = (now - Date.parse(item.createdAt)) / DAY;
    if (waitingDays <= t.slaDays || waitingDays > t.churnMaxAgeDays) continue;

    const exact = ds.mergedCounts[item.author];
    const priorMerged = exact ?? ds.sampleMergedCounts[item.author] ?? 0;
    const countSource = exact !== undefined ? 'GitHub Search (exact)' : 'fetched PR sample (lower bound)';
    const byCount = priorMerged >= t.minPriorMerged;
    const byAssoc = t.countContributorAssociation && item.association === 'CONTRIBUTOR';
    const repeat = byCount || byAssoc;
    const overSla = waitingDays - t.slaDays;

    const s = new Score().base('base (unanswered past SLA)', 40);
    s.add(`5 × min(6, prior merged PRs ${priorMerged})`, 5 * Math.min(6, priorMerged));
    s.add(`4 × min(10, days past SLA ${fmt(overSla)})`, 4 * Math.min(10, overSla));
    if (kind === 'PR') s.add('pull request (code contribution at risk)', 5);
    if (!repeat) s.multiply('0.5 (not a repeat contributor)', 0.5);
    const { score, priority, math } = s.finish(repeat, t);

    const ref = `${kind} #${item.number}`;
    const created = utc(item.createdAt);
    const days = fmt(waitingDays);
    const mergedPhrase = priorMerged > 0 ? `${plural(priorMerged, 'prior merged PR')}` : `GitHub association ${item.association}`;

    const drafts: Draft[] = [
      {
        key: 'slack',
        label: 'Maintainer Slack nudge',
        channel: 'slack',
        text: [
          `:rotating_light: *${priority === 'high' ? 'High-priority c' : 'C'}ontributor churn risk: ${ds.repo}*`,
          `@${item.author} (${mergedPhrase}) opened <${item.url}|${ref}: ${item.title}> *${days} days ago* (${created}) and has had *no maintainer reply*. SLA is ${t.slaDays} days, so it is ${fmt(overSla)} days overdue.`,
          `Link: ${item.url}`,
          `Suggested action: assign a reviewer and leave a first response today so we don't lose a repeat contributor.`,
        ].join('\n'),
      },
      {
        key: 'comment',
        label: 'Contributor check-in comment',
        channel: 'github-comment',
        text: [
          `Hi @${item.author} 👋 thank you for this ${kind === 'PR' ? 'pull request' : 'report'}${priorMerged > 0 ? ` and for your ${plural(priorMerged, 'previous merged contribution')} to ${ds.repo}` : ''}.`,
          ``,
          `Sorry it has been waiting ${days} days without a response. It has now been flagged for maintainer review and someone will follow up shortly.`,
        ].join('\n'),
      },
    ];

    out.push({
      id: `${ds.repo}:churn:${kind}#${item.number}`,
      repo: ds.repo,
      type: 'churn',
      title: `${repeat ? 'Contributor churn risk' : 'Unanswered external ' + kind}: ${ref} by @${item.author}`,
      summary: `"${item.title}" waiting ${days}d with no maintainer reply; author has ${mergedPhrase}.`,
      fired: repeat,
      score,
      priority,
      math,
      conditions: [
        { text: `author is external (association ${item.association})`, pass: true },
        { text: `no maintainer comment or review (verified)`, pass: true },
        { text: `waiting ${days}d > SLA ${t.slaDays}d (and ≤ ${t.churnMaxAgeDays}d stale cutoff)`, pass: true },
        {
          text: `repeat contributor: prior merged ${priorMerged} ≥ ${t.minPriorMerged}${t.countContributorAssociation ? ` OR association = CONTRIBUTOR (${item.association})` : ''}`,
          pass: repeat,
        },
      ],
      evidence: [
        { label: 'Item', value: `${ref}: ${item.title}` },
        { label: 'Author', value: `@${item.author} (${item.association})` },
        { label: 'Prior merged PRs', value: `${priorMerged} via ${countSource}` },
        { label: 'Opened', value: `${created} (${days} days ago)` },
        { label: 'Comments on thread', value: String(item.comments ?? 'n/a') },
        { label: 'Maintainer replies', value: '0' },
      ],
      links: [
        { label: `${ref} on GitHub`, url: item.url },
        { label: `@${item.author}'s merged PRs`, url: `https://github.com/${ds.repo}/pulls?q=is%3Apr+is%3Amerged+author%3A${encodeURIComponent(item.author)}` },
      ],
      drafts,
      metrics: {
        kind,
        number: item.number,
        author: item.author,
        association: item.association,
        priorMerged,
        priorMergedSource: countSource,
        waitingDays: +waitingDays.toFixed(2),
        slaDays: t.slaDays,
        createdAt: item.createdAt,
        url: item.url,
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------- rule 3: post-release regression

export function detectRegressions(ds: RepoDataset, t: Thresholds, now: number): Signal[] {
  const lookbackStart = now - t.releaseLookbackDays * DAY;
  const recent = ds.releases
    .filter((r) => Date.parse(r.publishedAt) >= lookbackStart && Date.parse(r.publishedAt) <= now)
    .sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));

  // Cluster releases published within 24h of each other (e.g. simultaneous backport patch releases).
  const clusters: (typeof recent)[] = [];
  for (const r of recent) {
    const last = clusters[clusters.length - 1];
    if (last && Date.parse(r.publishedAt) - Date.parse(last[0].publishedAt) < DAY) last.push(r);
    else clusters.push([r]);
  }

  const bugs = ds.issues.filter((i) => i.isBug);
  const coverageStart = ds.stats.issueSampleSince ? Date.parse(ds.stats.issueSampleSince) : now;
  const out: Signal[] = [];

  for (const cluster of clusters) {
    const rel = cluster[0];
    const pub = Date.parse(rel.publishedAt);
    const windowEnd = Math.min(pub + t.regressionWindowHours * HOUR, now);
    const elapsedH = (windowEnd - pub) / HOUR;
    if (elapsedH < 6) continue; // too early to judge
    const tags = cluster.map((r) => r.tag);

    const observed = bugs.filter((i) => {
      const c = Date.parse(i.createdAt);
      return c >= pub && c < windowEnd;
    });
    const baseFrom = Math.max(pub - t.regressionBaselineDays * DAY, coverageStart);
    const baseDays = (pub - baseFrom) / DAY;
    const baseCount = bugs.filter((i) => {
      const c = Date.parse(i.createdAt);
      return c >= baseFrom && c < pub;
    }).length;
    const mentions = observed.filter((i) => i.mentionsReleases.some((m) => tags.includes(m)));

    let ratio: number | null = null;
    let expected = 0;
    if (baseDays >= 2) {
      const rate = baseCount / baseDays;
      expected = rate * (elapsedH / 24);
      ratio = observed.length / Math.max(expected, 0.5);
    }
    const fired = ratio !== null && observed.length >= t.regressionMinIssues && ratio >= t.regressionRatio;

    const s = new Score();
    if (ratio === null) {
      s.base(`insufficient baseline (issue sample covers only ${fmt(Math.max(0, baseDays))}d before release; need ≥ 2d)`, 0);
    } else if (fired) {
      s.base('base (rule fired)', 40);
      s.add(`15 × (ratio ${fmt(ratio, 2)} − threshold ${fmt(t.regressionRatio, 2)}), max 30`, Math.min(30, 15 * (ratio - t.regressionRatio)));
      s.add(`4 × min(5, bug issues in window ${observed.length})`, 4 * Math.min(5, observed.length));
      if (mentions.length) s.add(`${plural(mentions.length, 'issue')} cite the release version`, 10);
    } else {
      s.base(`min(35, 15 × ratio ${fmt(ratio, 2)})`, Math.min(35, 15 * ratio));
    }
    const { score, priority, math } = s.finish(fired, t);

    const label = tags.length > 1 ? `${tags[0]} (+${tags.length - 1} same-day)` : tags[0];
    const windowText = `${fmt(elapsedH)}h${elapsedH < t.regressionWindowHours ? ` of ${t.regressionWindowHours}h (window still open)` : ''}`;

    const issueLines = observed
      .slice(0, 8)
      .map((i) => `- [#${i.number}](${i.url}) ${i.title} (opened ${utc(i.createdAt)}, ${i.bugReason}${i.mentionsReleases.length ? `, cites ${i.mentionsReleases.join(', ')}` : ''})`);

    const drafts: Draft[] =
      ratio === null
        ? []
        : [
            {
              key: 'brief',
              label: 'Bug escalation brief',
              channel: 'escalation',
              text: [
                `## Possible post-release regression: ${ds.repo} ${label}`,
                `Release: [${rel.tag}](${rel.url}) published ${utc(rel.publishedAt)}${tags.length > 1 ? ` alongside ${tags.slice(1).join(', ')}` : ''}.`,
                '',
                `| Metric | Value |`,
                `|---|---|`,
                `| Bug-like issues in first ${windowText} | ${observed.length} |`,
                `| Baseline rate (${fmt(baseDays)}d before release) | ${fmt(baseCount / baseDays, 2)}/day (${baseCount} issues) |`,
                `| Expected in window | ${fmt(expected, 2)} |`,
                `| Spike ratio | ${fmt(ratio, 2)}× (threshold ${fmt(t.regressionRatio, 2)}×) |`,
                `| Issues citing this version | ${mentions.length} |`,
                '',
                '### Reports',
                ...(issueLines.length ? issueLines : ['- none']),
                '',
                'Requested: release owner to triage, confirm/deny regression, and decide on a patch release.',
              ].join('\n'),
            },
            {
              key: 'slack',
              label: 'Release-channel Slack alert',
              channel: 'slack',
              text: [
                `:bug: *Post-release bug spike: ${ds.repo} ${label}*`,
                `${observed.length} bug-like issues opened in the first ${windowText} after <${rel.url}|${rel.tag}> (published ${utc(rel.publishedAt)}): *${fmt(ratio, 2)}×* the pre-release baseline of ${fmt(baseCount / baseDays, 2)}/day.`,
                ...observed.slice(0, 5).map((i) => `• <${i.url}|#${i.number}> ${i.title}`),
                mentions.length ? `${plural(mentions.length, 'report')} explicitly cite the version.` : '',
              ]
                .filter(Boolean)
                .join('\n'),
            },
          ];

    out.push({
      id: `${ds.repo}:regression:${rel.tag}`,
      repo: ds.repo,
      type: 'regression',
      title: fired
        ? `Post-release regression: ${observed.length} bug reports after ${label} (${fmt(ratio!, 2)}×)`
        : `Release ${label}: ${ratio === null ? 'insufficient baseline' : `no bug spike (${fmt(ratio, 2)}×)`}`,
      summary: `${observed.length} bug-like issues in ${windowText} after release; baseline ${baseCount} in ${fmt(Math.max(baseDays, 0))}d.`,
      fired,
      score,
      priority,
      math,
      conditions: [
        { text: `baseline coverage ${fmt(Math.max(0, baseDays))}d ≥ 2d`, pass: ratio !== null },
        { text: `bug issues in window ${observed.length} ≥ ${t.regressionMinIssues}`, pass: observed.length >= t.regressionMinIssues },
        { text: `spike ratio ${ratio === null ? 'n/a' : fmt(ratio, 2)} ≥ ${fmt(t.regressionRatio, 2)}`, pass: ratio !== null && ratio >= t.regressionRatio },
      ],
      evidence: [
        { label: 'Release', value: `${tags.join(', ')} · ${utc(rel.publishedAt)} · source ${rel.source}` },
        { label: 'Window observed', value: windowText },
        { label: 'Bug issues in window', value: String(observed.length) },
        { label: 'Baseline', value: baseDays >= 2 ? `${baseCount} bug issues / ${fmt(baseDays)}d = ${fmt(baseCount / baseDays, 2)}/day` : 'insufficient' },
        { label: 'Expected in window', value: ratio === null ? 'n/a' : `${fmt(expected, 2)} (floored at 0.5 for ratio)` },
        { label: 'Issues citing version', value: String(mentions.length) },
      ],
      links: [{ label: `Release ${rel.tag}`, url: rel.url }, ...observed.slice(0, 6).map((i) => ({ label: `#${i.number} ${i.title}`, url: i.url }))],
      drafts,
      metrics: {
        release: rel.tag,
        publishedAt: rel.publishedAt,
        observed: observed.length,
        baselineCount: baseCount,
        baselineDays: +baseDays.toFixed(2),
        expected: +expected.toFixed(3),
        ratio: ratio === null ? null : +ratio.toFixed(3),
        windowHours: +elapsedH.toFixed(1),
        versionMentions: mentions.length,
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------- rule 4: supply-chain health (deps.dev Scorecard)

export function detectSupplyChain(ds: RepoDataset, t: Thresholds): Signal | null {
  const sc = ds.meta.scorecard;
  if (!sc) return null;
  const applicable = sc.checks.filter((c) => c.score >= 0);
  const weak = applicable.filter((c) => c.score < t.scorecardWeakBelow).sort((a, b) => a.score - b.score);
  const maintained = sc.checks.find((c) => c.name === 'Maintained');
  const codeReview = sc.checks.find((c) => c.name === 'Code-Review');
  const fired = weak.length >= t.scorecardMinWeak;

  const s = new Score().base('base', 20);
  s.add(`5 × weak checks ${weak.length}`, 5 * weak.length);
  if (maintained && maintained.score >= 0 && maintained.score < t.scorecardWeakBelow) s.add('"Maintained" check weak', 10);
  if (codeReview && codeReview.score >= 0 && codeReview.score < t.scorecardWeakBelow) s.add('"Code-Review" check weak', 5);
  const { score, priority, math } = s.finish(fired, t);

  const pkg = ds.meta.package;
  return {
    id: `${ds.repo}:supply`,
    repo: ds.repo,
    type: 'supply',
    title: fired ? `Supply-chain health: ${weak.length} weak OpenSSF Scorecard checks` : `Scorecard ${sc.overall ?? 'n/a'}/10: ${weak.length} weak checks`,
    summary: `OpenSSF Scorecard ${sc.overall ?? 'n/a'}/10 (${sc.date ? sc.date.slice(0, 10) : 'undated'}). Weak (< ${t.scorecardWeakBelow}): ${weak.map((c) => c.name).join(', ') || 'none'}.`,
    fired,
    score,
    priority,
    math,
    conditions: [{ text: `weak checks ${weak.length} ≥ ${t.scorecardMinWeak}`, pass: fired }],
    evidence: [
      { label: 'Overall score', value: `${sc.overall ?? 'n/a'} / 10` },
      ...weak.map((c) => ({ label: c.name, value: `${c.score}/10: ${c.reason}` })),
      ...(pkg
        ? [{ label: 'Primary package', value: `${pkg.system} ${pkg.name} · latest ${pkg.latestVersion ?? 'n/a'} (${pkg.latestPublishedAt ? utc(pkg.latestPublishedAt) : 'n/a'}) · ${pkg.versionsLast90d} versions in 90d` }]
        : []),
    ],
    links: [
      { label: 'deps.dev project', url: `https://deps.dev/project/github/${encodeURIComponent(ds.repo)}` },
      ...(pkg ? [{ label: `deps.dev ${pkg.name}`, url: pkg.url }] : []),
      ...weak.filter((c) => c.url).slice(0, 4).map((c) => ({ label: `Scorecard: ${c.name}`, url: c.url! })),
    ],
    drafts: [
      {
        key: 'slack',
        label: 'Security-owner Slack nudge',
        channel: 'slack',
        text: [
          `:shield: *Supply-chain hygiene: ${ds.repo}*`,
          `OpenSSF Scorecard (via deps.dev, ${sc.date ? sc.date.slice(0, 10) : 'undated'}): *${sc.overall ?? 'n/a'}/10*, with ${weak.length} checks below ${t.scorecardWeakBelow}:`,
          ...weak.map((c) => `• ${c.name}: ${c.score}/10 (${c.reason})`),
          `Suggested action: pick the top 2 checks and open tracking issues.`,
        ].join('\n'),
      },
    ],
    metrics: { overall: sc.overall, weakChecks: weak.length, weakNames: weak.map((c) => c.name).join(',') },
  };
}

// ---------------------------------------------------------------- aggregate

export function analyze(ds: RepoDataset, t: Thresholds): Signal[] {
  const now = Date.parse(ds.fetchedAt); // evaluate relative to fetch time for reproducibility
  const out: Signal[] = [];
  const b = detectBottleneck(ds, t, now);
  if (b) out.push(b);
  out.push(...detectChurn(ds, t, now));
  out.push(...detectRegressions(ds, t, now));
  const s = detectSupplyChain(ds, t);
  if (s) out.push(s);
  return out.sort((a, b) => b.score - a.score);
}

/** Builds the outbound webhook payload. Slack-compatible `text` plus structured triage metadata. */
export function buildPayload(sig: Signal, draft: Draft, text: string, operatorPriority: Priority) {
  return {
    text,
    triage: {
      itemId: sig.id,
      repo: sig.repo,
      signal: sig.type,
      title: sig.title,
      score: sig.score,
      priority: operatorPriority,
      template: draft.key,
      channel: draft.channel,
      metrics: sig.metrics,
      math: sig.math,
      links: sig.links,
      approvedAt: new Date().toISOString(),
      source: 'oss-triage-engine',
    },
  };
}
