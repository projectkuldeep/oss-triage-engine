# Architecture & System Overview

Open-Source Developer Friction & Triage Engine: a closed-loop system that **senses** live repository activity, **detects** friction with explicit rules, **decides** priority with visible math, **drafts** a ready-to-send action, and **waits for a human** before dispatching anything.

All detection, scoring and drafting is deterministic TypeScript. No runtime LLM is used.

## 1. System diagram

```mermaid
flowchart TD
    subgraph UI["Browser: Operator Control Plane (app/page.tsx)"]
        A1["Repo picker<br/>3 preloaded + owner/repo input"]
        A2["Settings<br/>webhook URL · optional GitHub token"]
        A3["Threshold panel<br/>live sliders"]
        Q["Queues<br/>High · Medium · Low/Noise · Snoozed · Resolved"]
        ACT{"Operator action"}
    end

    subgraph SENSE["1 · SENSE: GET /api/analyze (lib/ingest.ts)"]
        S1["GitHub REST<br/>/repos · /pulls?state=all · /issues?state=all · /releases"]
        S1b["GitHub Search (authenticated)<br/>merged PRs in 3 time buckets · bot-excluded issues · exact merged counts"]
        S1c["Reply verification<br/>/issues/:n/comments · /pulls/:n/reviews"]
        S2["deps.dev v3alpha<br/>project (stars, forks, Scorecard)<br/>:packageversions → /systems/:sys/packages/:pkg"]
        S3["Normalize (lib/normalize.ts)<br/>pagination · rate limits · bot filter<br/>PR/issue split · timestamp validation"]
        C[("In-memory cache<br/>10 min, stale-on-error")]
    end

    subgraph ENGINE["2–4 · DETECT → DECIDE → DRAFT (lib/engine.ts, pure, client-side)"]
        D1[Maintainer Bottleneck]
        D2[Silent Contributor Churn]
        D3[Post-Release Regression]
        D4[Supply-chain Health]
        SC["Score 0–100 + routing<br/>math shown line by line"]
        DR["Draft templates<br/>Slack nudge · contributor comment · escalation brief"]
    end

    subgraph DISPATCH["5 · HUMAN-IN-THE-LOOP: POST /api/dispatch"]
        W1["Validate URL: https only, no credentials,<br/>DNS resolves to public IPs only"]
        W2["Webhook target<br/>webhook.site / Slack / any HTTPS endpoint"]
    end

    ST[("Item state + audit log<br/>localStorage, stable item IDs")]

    A1 --> S1 & S2
    A2 -. x-github-token .-> S1
    S1 --> S3
    S1b --> S3
    S1c --> S3
    S2 --> S3
    S3 <--> C
    S3 -- normalized RepoDataset JSON --> D1 & D2 & D3 & D4
    A3 -- thresholds --> D1 & D2 & D3 & D4
    D1 & D2 & D3 & D4 --> SC --> DR --> Q
    Q --> ACT
    ACT -- Edit draft --> Q
    ACT -- "Approve & Send" --> W1 --> W2
    W2 -- HTTP status --> ST
    ACT -- "Snooze 24h / 7d" --> ST
    ACT -- "Override: re-prioritise / dismiss" --> ST
    ST --> Q
```

**Key split:** the server does only I/O (fetch, normalize, cache, relay webhooks). The rule engine is a set of pure functions that run in the browser on the normalized dataset. Moving a threshold slider therefore re-detects, re-scores and re-drafts instantly, with no GitHub calls. The same functions run under `node --test`.

## 2. Data pipeline (Stage 1: Sense)

| Step | Source | Notes |
|---|---|---|
| Resolve repo | `GET /repos/{owner}/{repo}` | Follows renames (e.g. `tiangolo/fastapi` → `fastapi/fastapi`), validates existence (404 → clear error). |
| Pull requests | `GET /pulls?state=all&sort=updated` | Up to 4 pages × 100 with a token, 2 without. |
| Issues | `GET /issues?state=all&sort=created` | Up to 4 pages. Entries with a `pull_request` key are PRs and are removed (their comment counts are kept to save requests later). |
| Releases | `GET /releases` | Drafts skipped; `published_at` falls back to `created_at`. If the repo has no GitHub releases, package versions from deps.dev are used as release events. |
| Time-bucketed samples | `GET /search/issues` | Busy repos (ClickHouse touches ~400 PRs/day) make "newest N" listings cover only hours. With a token we add merged-PR samples for 0–14d, 14–45d and 45–120d, plus an issues-only query that excludes the dominant bot authors. |
| Reply verification | `/issues/:n/comments`, `/pulls/:n/reviews` | For up to 24 open external items (4 without a token), prioritising known contributors. Issues with `comments = 0` are known-unanswered for free. |
| Exact contributor history | `GET /search/issues?q=is:pr is:merged author:X` | `total_count` gives the exact prior-merged count for up to 5 unanswered authors per repo. Falls back to counting merged PRs in the sample (a lower bound, labelled as such in the UI). |
| Project health | deps.dev `/projects/github.com%2F{o}%2F{r}` | Stars, forks, license, OpenSSF Scorecard checks. |
| Package metadata | deps.dev `:packageversions` → `/systems/{sys}/packages/{pkg}` | Chooses the package best matching the repo name; latest version, publish date, release cadence. |

### API edge cases handled

- **Pagination:** follows the `Link: rel="next"` header with a per-endpoint page cap. Capped endpoints are listed in the Data-health panel.
- **Rate limits:** `403`/`429` with `x-ratelimit-remaining: 0` raises a typed error that includes the reset time. A short `Retry-After` (secondary limit) is honoured once. `5xx` responses and network errors retry with backoff. If a refresh is rate-limited, the last cached dataset is served and marked **STALE**. Rate-limit failures during reply checks leave items *unverified* (never assumed unanswered). Search-API failures degrade to listing samples.
- **Bots:** `type: Bot`, `[bot]` suffix, `-bot`/`robot-` patterns and a known list (dependabot, renovate, github-actions, codecov, pre-commit-ci, ClickHouse CI robots…). Bots are excluded from every metric and never count as maintainer replies. The logins filtered are shown per repo.
- **PR/issue separation:** `/issues` returns PRs too; they are split out by the `pull_request` key.
- **Missing or invalid timestamps:** records are skipped and counted. Merge times below zero are discarded.
- **Maintainers:** `author_association ∈ {OWNER, MEMBER, COLLABORATOR}`. The PR author's own comments never count as a reply.
- **Missing upstream data:** no deps.dev entry, no Scorecard or no releases produce a warning, and that rule reports *insufficient data* instead of firing.
- **Input:** accepts `owner/repo` or a full GitHub URL; anything else returns 400.

## 3. Signal formulas (Stages 2 and 3: Detect and Decide)

Every threshold below is a live slider. Defaults are shown. "Now" is the dataset's `fetchedAt`, so results are reproducible.

### Maintainer Bottleneck (one per repo)

```
recent   = merged human PRs with mergedAt in [now − 14d, now]
baseline = merged human PRs with mergedAt in [now − 59d, now − 14d)
ratio    = median(mergeHours, recent) / median(mergeHours, baseline)
fires if   |recent| ≥ 5 AND |baseline| ≥ 5 AND ratio ≥ 1.5
score    = 40 + min(35, 25·(ratio − 1.5)) + min(15, |recent|) + min(10, open external PRs past SLA)
```

### Silent Contributor Churn (one per open item)

```
candidate = open, non-draft, author not maintainer/bot,
            maintainer reply verified absent (comments + reviews),
            SLA (7d) < waiting days ≤ 60d (older = stale backlog, not churn)
repeat    = priorMerged ≥ 2  OR  association = CONTRIBUTOR (toggle)
fires if    repeat
score     = 40 + 5·min(6, priorMerged) + 4·min(10, days past SLA) + 5 if PR
            × 0.5 if not a repeat contributor (and routed to Low)
```

The assignment's example scores 40 + 5·4 + 4·3 + 5 = **77 → High** (4 prior merged PRs, a PR open 10 days, SLA 7 days). This case is covered by a unit test.

### Post-Release Regression (one per release cluster)

```
releases published within 24h of each other are clustered (e.g. simultaneous backport patches)
window    = [publishedAt, min(publishedAt + 72h, now)]   (skipped if < 6h elapsed)
observed  = bug-like issues created in window
baseline  = bug-like issues/day over the 14d before release (clipped to sample coverage; needs ≥ 2d)
expected  = baselineRate × windowHours/24
ratio     = observed / max(expected, 0.5)
fires if    observed ≥ 3 AND ratio ≥ 2
score     = 40 + min(30, 15·(ratio − 2)) + 4·min(5, observed) + 10 if any issue cites the version
```

*Bug-like* means a label matching bug/regression/crash/defect/…, or a title keyword (crash, error, fails, regression, traceback…) when no feature/docs/question label is present. Issues whose title or body contains the release version are flagged as citing it.

### Supply-chain Health (deps.dev OpenSSF Scorecard)

```
weak     = applicable checks with score < 5
fires if   |weak| ≥ 4
score    = 20 + 5·|weak| + 10 if "Maintained" weak + 5 if "Code-Review" weak
```

### Routing

```
rule not fired     → Low / Noise (always, regardless of score)
score ≥ 70         → High / Needs Review
score ≥ 40         → Medium / Watchlist
otherwise          → Low / Noise
```

Each item shows its conditions as ✓/✗, the score math line by line, an evidence table, and source links.

## 4. Drafts (Stage 4)

Templates are filled from the item's metrics. Exact counts, UTC timestamps and GitHub links are inserted, never paraphrased.

| Signal | Drafts |
|---|---|
| Churn | Maintainer Slack nudge (PR link, wait time, prior merges, SLA overrun) · Contributor check-in comment |
| Bottleneck | Maintainer Slack nudge (medians, ratio, oldest waiting PRs) · Weekly triage brief |
| Regression | Bug escalation brief (metrics table and linked reports) · Release-channel Slack alert |
| Supply-chain | Security-owner Slack nudge (weak checks with Scorecard reasons) |

## 5. Workflow & control design (Stage 5)

```mermaid
flowchart LR
    R[Raw events] --> F{Automated filtering}
    F -- "bots, PRs-in-issues, bad timestamps" --> X[Dropped, counted in Data health]
    F -- "unverified reply status" --> U[Never fires]
    F -- "rule not fired" --> N[Low / Noise: visible, explainable]
    F -- "rule fired" --> S[Scored, routed, drafted]
    S --> H{{Mandatory human approval}}
    N --> H
    H -- "Approve & Send" --> W[POST webhook → Resolved: sent]
    H -- Snooze --> Z[Hidden until expiry]
    H -- "Override priority" --> S
    H -- "Dismiss as false positive" --> D[Resolved: dismissed + reason]
```

- **Automated:** ingestion, cleanup, detection, scoring, routing and drafting. None of these touch anything outside the app.
- **Human only:** every outbound action. Nothing is sent without a click on **Approve & Send**, including High items. The operator can edit the draft first. Edits persist per template and survive threshold changes.
- **Dispatch path:** the browser posts to `/api/dispatch`, which:
  - validates the URL (https only, no embedded credentials, every resolved IP must be public, no redirects followed)
  - sends `{text}` to Slack hooks, or `{text, triage:{itemId, repo, signal, score, priority, metrics, math, links, approvedAt}}` to other targets
  - returns the HTTP status

  On a 2xx the item moves to **Resolved: sent**. A failure keeps it open and shows the error.
- **Item identity** is stable (`repo:type:key`), so decisions persist across refreshes and threshold changes.
- **Audit log:** each approve, snooze, override, dismiss and test send is logged with a timestamp.

## 6. Trade-offs made over the weekend

| Decision | Why | Cost |
|---|---|---|
| Rule engine runs client-side | Instant threshold tuning, zero extra API calls, trivially testable | Datasets (~0.5–1 MB) ship to the browser |
| Sampling, not full history | Stays within ~70 requests per repo (5,000/hr budget) | Medians and baselines are sample estimates. ClickHouse files ~75 issues/day, so its regression baseline is often reported as *insufficient* rather than guessed |
| Search API for time buckets and exact counts | Fixes "newest-N covers only hours" on busy repos | 30 req/min search limit. Unauthenticated mode loses this and says so |
| Reply verification capped at 24 items per repo | Request budget | Unverified items are reported but never fire |
| `author_association` for maintainer detection | No extra calls | Members with private org membership can appear as CONTRIBUTOR |
| Keyword/label bug classifier | Deterministic, explainable | Some false positives ("error" in a feature title) and repo-specific labels missed |
| localStorage for decisions and log | No database to provision | Per-browser, not shared across operators |
| In-memory server cache | Simple | Per serverless instance. Cold starts refetch |
| DNS-checked SSRF guard | Blocks private targets | Small DNS-rebinding window between check and fetch |

## 7. Next steps

1. **Shared state:** move item state and the audit log to Postgres or KV with operator identity, so a team works one queue.
2. **Scheduled sensing:** a cron worker that ingests every N minutes, stores history and diffs, and notifies only on *new* firings.
3. **Better baselines:** store daily aggregates, so baselines use full history instead of samples (rolling z-scores, seasonality).
4. **Richer signals:** time-to-first-response, reviewer load concentration (bus factor), first-timer drop-off, CI flakiness.
5. **Per-repo config:** bug labels, maintainer team lists from CODEOWNERS or org teams, SLA per label.
6. **Action adapters:** post the contributor comment via the GitHub API, open escalation issues, and use Slack Block Kit with signed callbacks for in-Slack approval.
7. **Webhook hardening:** HMAC-signed payloads, retries with idempotency keys, and pinning the resolved IP for the request.
