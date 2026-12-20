# Priority Scoring

This document explains how the OSS Friction & Triage Engine calculates a score and a priority for each signal. It uses Simplified Technical English (ASD-STE100) style: short sentences, active voice and one word for one meaning.

All scoring code is in `lib/engine.ts`. The scoring is deterministic TypeScript. It uses no LLM. The same dataset and the same thresholds always give the same scores.

Related documents:

- `ARCHITECTURE.md`: the full design and the formulas in short form.
- `hld.html`: the high-level design diagram.
- `README.md`: setup and use.

---

## 1. Summary

1. Four rules look at the data for each repository.
2. Each rule makes one or more **signals**. A signal is one possible problem.
3. Each signal gets a **score** from 0 to 100.
4. The engine uses the score to put the signal in a **priority** queue: High, Medium or Low.
5. The operator reads the signal and can change its priority.

---

## 2. Terms

| Term | Meaning |
|---|---|
| Signal | One possible problem that one rule found. For example, one unanswered PR. |
| Fire | A rule fires when all its conditions are true. |
| Score | A number from 0 to 100. A higher score shows a larger problem. |
| Priority | The queue for the signal: High, Medium or Low. |
| Threshold | A value that controls a rule. The operator can change each threshold with a slider. |
| SLA | The number of days a contributor waits for a reply before the engine counts the wait as too long. The default is 7 days. |
| Maintainer | A GitHub user with the role `OWNER`, `MEMBER` or `COLLABORATOR`. |
| External contributor | A GitHub user who is not a maintainer. |
| Median | The middle value of a sorted list. |

---

## 3. How the engine sets the priority

The `Score` class (`lib/engine.ts:41`) adds the score parts and records each step of the math. Its `finish` method (`lib/engine.ts:59`) sets the priority.

The engine does these steps in this order:

1. It adds all the parts of the score.
2. It rounds the total to the nearest whole number.
3. It keeps the total between 0 and 100. A total above 100 becomes 100. A total below 0 becomes 0.
4. It sets the priority with this table:

| Condition | Priority | Queue label |
|---|---|---|
| The rule did not fire | **Low** | Noise |
| The rule fired and the score is 70 or more | **High** | Needs Review |
| The rule fired and the score is 40 to 69 | **Medium** | Watchlist |
| The rule fired and the score is less than 40 | **Low** | Noise |

Important: if the rule did not fire, the priority is always Low. The score has no effect on it. The score still shows how near the signal was to firing.

The operator can change the cutoffs. `highCutoff` has a default of 70. `mediumCutoff` has a default of 40.

Each signal card shows:

- Each condition, with a pass or fail mark.
- Each line of the score math.
- The final total, and the reason for the priority.

---

## 4. The four rules

### 4.1 Maintainer bottleneck

**Problem:** Maintainers take longer than usual to merge pull requests.

**Code:** `detectBottleneck`, `lib/engine.ts:83`.

**Data the rule uses:**

- **Recent period:** the PRs that merged in the last 14 days (`recentWindowDays`).
- **Baseline period:** the PRs that merged in the 45 days before the recent period (`baselineWindowDays`).
- The time to merge of each PR, in hours.
- Open external PRs that are not drafts and are older than the SLA (7 days).

**Calculation:**

1. Find the median time to merge in the recent period.
2. Find the median time to merge in the baseline period.
3. Divide the recent median by the baseline median. The result is the **ratio**.

**The rule fires when both conditions are true:**

- Each period has at least 5 merged PRs (`minSamples`).
- The ratio is 1.5 or more (`bottleneckRatio`).

**Score when the rule fires:**

| Part | Formula | Maximum |
|---|---|---|
| Base | 40 | 40 |
| Ratio above the threshold | 25 × (ratio − 1.5) | 35 |
| Recent merged PRs | 1 point for each PR | 15 |
| Open external PRs older than the SLA | 1 point for each PR | 10 |

The maximum total is 100.

**Score when the rule does not fire:** 30 × ratio ÷ 1.5. The ratio is less than 1.5, so this score is always less than 30.

**Score when there is not enough data:** 0. This happens when one period has fewer than 5 merged PRs, or when the baseline median is 0.

**Example:**

- Recent median: 30 hours. Baseline median: 12 hours. Ratio: 2.5.
- Recent merged PRs: 8.
- Open external PRs older than 7 days: 3.

| Part | Points |
|---|---|
| Base | 40 |
| 25 × (2.5 − 1.5) | 25 |
| Recent merged PRs | 8 |
| Open external PRs older than the SLA | 3 |
| **Total** | **76 → High** |

### 4.2 Contributor churn

**Problem:** An external contributor waits too long for a reply. The contributor can stop contributing.

**Code:** `detectChurn`, `lib/engine.ts:200`.

**Items the rule checks:** each open issue and each open PR that is not a draft. The rule makes one signal for each item that passes all these filters:

1. A maintainer did not open the item.
2. No maintainer replied to the item. The engine checks this with the comments and reviews.
3. The item is more than 7 days old (`slaDays`).
4. The item is not more than 60 days old (`churnMaxAgeDays`).

**Repeat contributor:** the engine counts the author as a repeat contributor when one of these is true:

- The author has 2 or more merged PRs in the repository (`minPriorMerged`).
- The author has the GitHub role `CONTRIBUTOR`. The operator can turn off this check (`countContributorAssociation`).

The number of merged PRs comes from GitHub Search when possible. This count is exact. If GitHub Search returns no count, the engine counts the merged PRs in the fetched PR sample. That count can be lower than the real count.

**The rule fires when** the author is a repeat contributor.

**Score:**

| Part | Formula | Maximum |
|---|---|---|
| Base | 40 | 40 |
| Prior merged PRs | 5 × merged PRs | 30 (6 PRs) |
| Days past the SLA | 4 × days past the SLA | 40 (10 days) |
| The item is a PR | +5 | 5 |
| The author is not a repeat contributor | × 0.5 | n/a |

The maximum before the limit is 115. The engine reduces it to 100.

The × 0.5 part applies only when the author is not a repeat contributor. In that case the rule does not fire, so the priority is always Low.

**Example:**

- A contributor with 3 merged PRs opened a PR 12 days ago.
- The SLA is 7 days, so the PR is 5 days past the SLA.

| Part | Points |
|---|---|
| Base | 40 |
| 5 × 3 merged PRs | 15 |
| 4 × 5 days past the SLA | 20 |
| The item is a PR | 5 |
| **Total** | **80 → High** |

**Unit test example** (`tests/engine.test.ts`): a contributor with 4 merged PRs opened a PR 10 days ago. 40 + 20 + 12 + 5 = **77 → High**.

### 4.3 Post-release regression

**Problem:** The number of bug reports increases after a release.

**Code:** `detectRegressions`, `lib/engine.ts:307`.

**Releases the rule checks:** the releases from the last 30 days (`releaseLookbackDays`).

- The engine groups releases that are less than 24 hours apart. It scores each group as one release. For example, it scores two patch releases on the same day as one release.
- The engine waits until 6 hours after a release before it scores that release.

**Bug issues:** an issue is a bug when it has a bug label, or when its title has a bug keyword. An issue with a "not a bug" label is not a bug, even when its title has a bug keyword. Code: `classifyBug`, `lib/normalize.ts:70`.

**Calculation:**

1. **Observed bugs:** count the bug issues that people opened in the 72 hours after the release (`regressionWindowHours`). If 72 hours have not passed yet, count up to now.
2. **Normal rate:** count the bug issues in the 14 days before the release (`regressionBaselineDays`). Divide by the number of days. The result is the number of bugs each day. The baseline starts no earlier than the oldest issue in the fetched sample.
3. **Expected bugs:** multiply the normal rate by the number of days in the observed window.
4. **Ratio:** divide the observed bugs by the expected bugs. If the expected value is less than 0.5, the engine uses 0.5. This stops a very small baseline from making a very large ratio.

**The rule fires when both conditions are true:**

- There are at least 3 observed bugs (`regressionMinIssues`).
- The ratio is 2 or more (`regressionRatio`).

**Score when the rule fires:**

| Part | Formula | Maximum |
|---|---|---|
| Base | 40 | 40 |
| Ratio above the threshold | 15 × (ratio − 2) | 30 |
| Observed bugs | 4 × observed bugs | 20 (5 bugs) |
| At least one bug names the release version | +10 | 10 |

The maximum total is 100.

**Score when the rule does not fire:** 15 × ratio, with a maximum of 35. The rule did not fire, so the priority is Low.

**Score when there is not enough data:** 0. This happens when the issue sample covers less than 2 days before the release.

**Example:**

- Normal rate: 1 bug each day. Window: 72 hours (3 days). Expected bugs: 3.
- Observed bugs: 12. Ratio: 12 ÷ 3 = 4.
- One bug names the release version.

| Part | Points |
|---|---|
| Base | 40 |
| 15 × (4 − 2) | 30 |
| 4 × 5 (maximum) | 20 |
| A bug names the version | 10 |
| **Total** | **100 → High** |

### 4.4 Supply-chain health

**Problem:** The project has weak security practices.

**Code:** `detectSupplyChain`, `lib/engine.ts:460`.

**Data the rule uses:** the OpenSSF Scorecard from deps.dev. Each Scorecard check has a score from 0 to 10. A score of −1 means the check does not apply. The engine ignores those checks.

A check is **weak** when its score is less than 5 (`scorecardWeakBelow`).

**The rule fires when** 4 or more checks are weak (`scorecardMinWeak`).

**Score:**

| Part | Formula | Maximum |
|---|---|---|
| Base | 20 | 20 |
| Weak checks | 5 × weak checks | none |
| The "Maintained" check is weak | +10 | 10 |
| The "Code-Review" check is weak | +5 | 5 |

**Results to know:**

- With the minimum of 4 weak checks, the score is at least 20 + 20 = 40. Thus, when this rule fires, the priority is always Medium or High.
- To get High (70 or more) without the extra points, the project needs 10 weak checks.
- With "Maintained" and "Code-Review" both weak, the project needs 7 weak checks for High: 20 + 35 + 10 + 5 = 70.

If deps.dev has no Scorecard for the project, the rule makes no signal.

---

## 5. Summary of the scores

| Rule | Fires when | Base | Maximum | Score when the rule does not fire |
|---|---|---|---|---|
| Maintainer bottleneck | Merge-time ratio ≥ 1.5, with ≥ 5 PRs in each period | 40 | 100 | Less than 30 |
| Contributor churn | Repeat contributor waits past the SLA with no reply | 40 | 100 (limit) | × 0.5 |
| Post-release regression | ≥ 3 bugs and bug ratio ≥ 2 | 40 | 100 | 35 or less |
| Supply-chain health | ≥ 4 weak Scorecard checks | 20 | 100 (limit) | Same formula |

In all rules, a signal from a rule that did not fire goes to Low.

---

## 6. Default thresholds

The operator can change each value with a slider. The defaults are in `DEFAULT_THRESHOLDS`, `lib/engine.ts:6`.

| Threshold | Default | Rule | Meaning |
|---|---|---|---|
| `slaDays` | 7 | Churn, Bottleneck | Days a contributor waits before the wait is too long |
| `minPriorMerged` | 2 | Churn | Merged PRs that make an author a repeat contributor |
| `countContributorAssociation` | true | Churn | Count the GitHub role `CONTRIBUTOR` as a repeat contributor |
| `churnMaxAgeDays` | 60 | Churn | Ignore items older than this |
| `bottleneckRatio` | 1.5 | Bottleneck | Minimum merge-time ratio to fire |
| `recentWindowDays` | 14 | Bottleneck | Length of the recent period |
| `baselineWindowDays` | 45 | Bottleneck | Length of the baseline period |
| `minSamples` | 5 | Bottleneck | Minimum merged PRs in each period |
| `regressionRatio` | 2 | Regression | Minimum bug ratio to fire |
| `regressionWindowHours` | 72 | Regression | Hours after a release to count bugs |
| `regressionMinIssues` | 3 | Regression | Minimum observed bugs to fire |
| `releaseLookbackDays` | 30 | Regression | Check releases from this many days |
| `regressionBaselineDays` | 14 | Regression | Days before a release for the normal rate |
| `scorecardWeakBelow` | 5 | Supply chain | A check with a score below this is weak |
| `scorecardMinWeak` | 4 | Supply chain | Minimum weak checks to fire |
| `highCutoff` | 70 | All | Minimum score for High |
| `mediumCutoff` | 40 | All | Minimum score for Medium |

When the operator moves a slider, the browser runs the rules again immediately. It does not fetch new data from GitHub.

---

## 7. What the operator can do

The engine calculates the priority. The operator makes the last decision.

- **Move:** the operator can move a signal to High, Medium or Low. The app keeps the operator's priority in `overridePriority` (`app/page.tsx:367`).
- **Webhook message:** the message uses the operator's priority, not the calculated priority (`buildPayload`, `lib/engine.ts:531`).
- **Reopen:** this removes the operator's priority. The signal goes back to its calculated priority.
- **Audit log:** the app records each change of priority in the audit log.

Each signal has a stable ID (`repo:type:key`). Thus, an operator decision stays after a page refresh or a threshold change.

---

## 8. Order in the list

The engine sorts all signals by score, highest first (`analyze`, `lib/engine.ts:518`).

The engine calculates all times from the time of the data fetch, not the current time. Thus, the same fetched data always gives the same result.

---

## 9. Document history

- **2026-12-16:** first version. The scoring logic comes from `lib/engine.ts`. The text follows the ASD-STE100 skill (`asd-ste100`) in STE-flavored mode. On the same day, `hld.html` got the same rewrite. The original HLD is in `hld.pre-ste.html`.
