# OSS Friction & Triage Engine

A live triage system for open-source repositories. It pulls real data from the **GitHub REST API** and **deps.dev**, detects friction with deterministic rules, scores and routes each signal with visible math, drafts a ready-to-send message, and sends nothing until an operator clicks **Approve & Send**.

- **Sense:** paginated, rate-limit-aware ingestion with bot filtering, PR/issue separation and timestamp validation
- **Detect:** Maintainer Bottleneck · Silent Contributor Churn · Post-Release Regression · Supply-chain Health (OpenSSF Scorecard)
- **Decide:** 0–100 score → High / Medium / Low queues, with the full formula shown on every item
- **Draft:** Slack nudges, contributor check-in comments and bug escalation briefs, filled with exact metrics, UTC timestamps and links
- **Human-in-the-loop:** inspect, tune thresholds live, edit, then **Approve & Send** (real webhook) / **Snooze** / **Override**

**Live app:** https://assin-delta.vercel.app · **Repo:** https://github.com/projectkuldeep/oss-triage-engine

No runtime LLM is used. Everything is plain TypeScript in [`lib/engine.ts`](lib/engine.ts).

See **[ARCHITECTURE.md](ARCHITECTURE.md)** for the system diagram, pipeline, signal formulas, edge cases, control design, trade-offs and next steps.

## Quick start (local)

Requires Node.js 20+.

```bash
npm install
cp .env.example .env.local     # then set GITHUB_TOKEN (recommended)
npm run dev                    # http://localhost:3000
```

The app preloads `ClickHouse/ClickHouse`, `fastapi/fastapi` and `langchain-ai/langchain`. First load takes about 15–25s per repo, then results are cached for 10 minutes.

**GitHub token:** create a [fine-grained or classic PAT](https://github.com/settings/tokens) with *no scopes* (public read only). Without a token, GitHub allows 60 requests/hour, which is enough for roughly one repo in reduced mode. Users can also paste their own token in **Settings**. It is stored in their browser and overrides the server token.

**Webhook:** open **Settings**, paste a URL from [webhook.site](https://webhook.site) (or a Slack incoming-webhook URL), and click **Send test**. Then open any queue item and click **Approve & Send**.

### Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Development server |
| `npm run build && npm start` | Production build and server |
| `npm test` | Unit tests for normalization and rule engine (`node --test`, no extra deps) |
| `npm run typecheck` | TypeScript check |

## Deploy

**Vercel (recommended):** import the repo at vercel.com/new (the framework is auto-detected as Next.js), add the environment variable `GITHUB_TOKEN`, and deploy. Or use the CLI: `npx vercel --prod`, then set `GITHUB_TOKEN` in the project settings and redeploy.

**Netlify:** import the repo. `netlify.toml` is included and the Next.js runtime is applied automatically. Set `GITHUB_TOKEN` under Site settings → Environment variables.

## Using it

1. **Queues:** the stat tiles switch between High / Medium / Low / Snoozed / Resolved. Filter by repo (chips) or signal type.
2. **Inspect:** expand an item to see:
   - which conditions passed or failed
   - the line-by-line score math
   - the evidence table
   - GitHub and deps.dev links
3. **Tune:** move any threshold slider. Detection, scoring, routing and drafts recompute instantly without refetching.
4. **Act:**
   - edit the draft, or switch templates
   - **Approve & Send** POSTs the draft to your webhook and moves the item to *Resolved: sent*
   - **Snooze** 24h / 7d
   - **Override:** move to another priority, or dismiss as a false positive with a reason
   - **Reopen** undoes any of these
5. **Analyze another repo:** type `owner/repo` or a GitHub URL and click **Analyze**.
6. **Data health:** per-repo panel at the bottom with requests used, rate-limit remaining, bots filtered, PRs removed from `/issues`, skipped timestamps, sample coverage and warnings.

### Webhook payload

Slack URLs (`hooks.slack.com`) receive `{ "text": "…" }`. Any other HTTPS URL receives:

```json
{
  "text": "…drafted / edited message…",
  "triage": {
    "itemId": "ClickHouse/ClickHouse:churn:PR#134480",
    "repo": "ClickHouse/ClickHouse",
    "signal": "churn",
    "title": "Contributor churn risk: PR #134480 by @UberDever",
    "score": 100,
    "priority": "high",
    "template": "slack",
    "channel": "slack",
    "metrics": { "priorMerged": 6, "waitingDays": 20.01, "slaDays": 7, "url": "https://github.com/…" },
    "math": ["base (unanswered past SLA) = 40", "…"],
    "links": [{ "label": "PR #134480 on GitHub", "url": "…" }],
    "approvedAt": "2026-12-15T14:33:00.000Z",
    "source": "oss-triage-engine"
  }
}
```

## Project layout

```
app/
  page.tsx                 Control plane UI (queues, actions, settings, audit log)
  api/analyze/route.ts     GET  /api/analyze?repo=owner/name  → normalized RepoDataset
  api/dispatch/route.ts    POST /api/dispatch {url, payload}  → validated webhook relay
components/                SignalCard, ThresholdPanel, DataHealth
lib/
  ingest.ts                GitHub + deps.dev clients, pagination, rate limits, cache (server)
  normalize.ts             Bot filter, PR/issue split, timestamps, bug classifier (pure)
  engine.ts                Rules, scoring, routing, draft templates (pure)
  dispatch.ts              Webhook URL validation / SSRF guard (server)
  types.ts                 Shared types
tests/engine.test.ts       Unit tests
```
