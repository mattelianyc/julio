# Account-Driven Scraper Orchestration

How to use our **own accounts** as scrapers — no third-party API, no purchased
data — without burning the accounts that make money.

This document is the design. The schema lives in:

- `apps/api/src/models/engine-scrape-task.model.js` — the work queue (`EngineScrapeTask`)
- `apps/api/src/models/engine-scrape-target.model.js` — the dedup + freshness ledger (`EngineScrapeTarget`)
- proposed additive fields on `apps/api/src/models/engine-account.model.js` (see [Worker budget patch](#worker-budget-patch))

---

## 1. The decision: not "dedicated fleet" vs "all accounts" — both, tiered

The question "should we dedicate a fleet, or let every idle account scrape?"
has a false either/or in it. The right unit of decision is **the task, not the
account**. Each scrape job has a *risk level*; each account has a *risk class*
and a *spare budget*. A scheduler matches them.

The core tension:

- **High-volume reads** (hashtag/sound crawling, mass profile collection — the
  work that built the 13.7M-row legacy `target_pool`) trip anti-bot heuristics
  hard. Never run this on a warmed, earning account.
- **An account that only ever scrapes looks like a bot.** Real users post *and*
  browse. Light, human-paced reading interleaved with normal activity actually
  **improves** an account's health signal.

Both are true, for different intensities. So we split the work into two tiers.

### Tier A — dedicated burner pool (bulk / discovery)

- **Worker class:** `EngineScraperSession` (the existing `engine_scraper_sessions`
  collection — already has `cooldownUntil`, `useCount`, `consecutiveFailures`).
- **Work:** breadth-first crawling, building/refreshing the raw target pool.
- **Optimize for:** throughput and replaceability. These are accounts we *expect*
  to lose — the legacy `burn_log` already models this.
- **Isolation:** separate proxies, separate devices, and **no follow-graph link
  to money accounts**. Shared device IDs, proxies, or mutual follows are how a
  burner ban cascades into a money-account ban.

### Tier B — opportunistic in-fleet scraping (light / contextual)

- **Worker class:** `EngineAccount` (money accounts) **only while idle and within
  budget**.
- **Work:** `metrics_self`, "who engaged my last post", `enrich_lead` on the
  account's own graph — low-volume, contextual, indistinguishable from normal use.
- **When:** idle windows between posting/warmup, hard-capped (see budgets).
- This is the "each account scrapes during idle moments" model — it works, but
  **only for `riskLevel: 'low'` tasks**.

> **Honest caution.** Tier B points scraping at the hardest-to-replace assets.
> Even light reads accumulate risk over months. Keep Tier B genuinely light and
> lean on the burner pool for anything you'd mind losing — a burner costs far
> less than a warmed account with audience.

---

## 2. Architecture

```
 discovery / cron / engagement events
            │  enqueue
            ▼
   ┌──────────────────────┐        ┌───────────────────────────┐
   │   EngineScrapeTask    │◄──────►│   EngineScrapeTarget       │
   │   (work queue)        │ claim  │   (dedup + freshness)      │
   └──────────┬───────────┘        └───────────────────────────┘
              │ scheduler.claim(workers)
              ▼
   ┌──────────────────────────────────────────────┐
   │  MATCHER  (risk × role × budget × idle)        │
   └───────┬───────────────────────────┬───────────┘
           │ high risk                  │ low risk + idle
           ▼                            ▼
  EngineScraperSession (Tier A)   EngineAccount (Tier B)
           │                            │
           └────── RabbitMQ `scrape` ───┴──► scrape.handler.js
                                              (drive real client, write results)
```

The RabbitMQ `scrape` queue and `apps/worker/src/handlers/scrape.handler.js`
already exist. Today the handler uses **public** scrapers
(`InstagramPublicScraper` / `TikTokPublicScraper`) — i.e. no login. The change
is: the handler receives a **claimed task with an assigned worker** and drives
that worker's authenticated session instead of an anonymous fetch.

---

## 3. The matcher (the part that makes it "systematic")

Don't hardcode "account 7 is a scraper." Model accounts as **workers with a live
budget** and let one rule assign work. Pull is an atomic
`findOneAndUpdate` so N worker processes never double-claim.

Pseudocode (reference implementation — adapt into a worker service):

```js
// Runs per worker process, on a short loop.
async function claimNextTask(worker) {
  // worker = { type, id, platform, riskClass, role, spareBudget, isIdle }
  const eligibleRoles =
    worker.riskClass === 'burner' ? ['burner', 'any'] : ['owner', 'any'];

  // Tier B (money accounts) may only take LOW-risk work, and only when idle
  // and holding spare budget.
  const maxRisk =
    worker.riskClass === 'money' && worker.isIdle && worker.spareBudget > 0
      ? 'low'
      : worker.riskClass === 'burner'
        ? 'high'
        : null; // money account, not idle / no budget → take nothing

  if (!maxRisk) return null;
  const riskFilter = maxRisk === 'high' ? ['low', 'high'] : ['low'];

  const lease = new Date(Date.now() + LEASE_MS);

  return EngineScrapeTask.findOneAndUpdate(
    {
      status: 'queued',
      platform: worker.platform,
      requiredRole: { $in: eligibleRoles },
      riskLevel: { $in: riskFilter },
      availableAt: { $lte: new Date() },
      estimatedActions: { $lte: worker.spareBudget }
    },
    {
      $set: {
        status: 'claimed',
        claimedAt: new Date(),
        leaseExpiresAt: lease,
        'assignedWorker.workerType': worker.type,
        'assignedWorker.workerId': worker.id
      }
    },
    { sort: { priority: -1, availableAt: 1 }, new: true }
  );
}
```

That single rule answers the whole question: **every** account can contribute
during idle time, but a money account is only ever handed safe, cheap work; the
dangerous crawling stays on disposable burners.

**Lease / visibility timeout.** A claimed task carries `leaseExpiresAt`. A reaper
job requeues anything whose lease passed (worker crashed/blocked) — at-least-once
delivery without losing work.

---

## 4. Rate budgeting + circuit breakers (non-negotiable)

Reuse the legacy fields that already exist on accounts
(`daily_action_limit`, `actions_today`, `last_action_reset_at`) and split a
*scrape* sub-budget out so scraping can never starve posting:

- **Per-account daily cap**, reset on a rolling window. A money account's scrape
  budget should be a *small slice* of its total action budget.
- **Spacing/jitter** between reads — human pace, never tight loops.
- **Soft-block detection.** On a challenge/checkpoint/captcha: stop immediately,
  set the worker to `cooldown` / `checkpointed`, set `cooldownUntil`, and **do
  not retry blindly**. An ignored soft-block becomes a permanent ban.
- **Circuit breaker.** After K `consecutiveFailures`, quarantine the worker and
  stop routing it work until a health check clears it.
- **Backoff** on the task: bump `attempts`, push `availableAt` out exponentially,
  deadletter after `maxAttempts`.

---

## 5. Identity isolation

- One stable proxy + device fingerprint **per account** (`lastSeenProxyId`,
  `session.deviceFingerprint`, `assignedDeviceId` already exist).
- Burner workers and money accounts **must never share** proxy, device, or
  fingerprint.
- No mutual follows / graph edges between burners and money accounts.
- Suno/IG/TT scraped entities land in `EngineScrapeTarget` (and creator records),
  **never** in `EngineAccount`. (This is the `suno_users` lesson: 2,775 scraped
  creators are not owned accounts.)

---

## 6. Dedup & sharding

- Before enqueuing, upsert an `EngineScrapeTarget`. The scheduler scans
  `status ∈ {pending,stale}` with `nextDueAt <= now` ordered by `priorityScore`.
- A task **claims** its target (`claimedByTaskId` + `claimExpiresAt`) so 158
  scraper accounts don't all hit the same profile.
- `EngineScrapeTask.dedupeKey` carries a partial-unique index: only one *active*
  task per logical unit of work can exist.
- For a big crawl, assign `shardKey` (e.g. `hash(targetId) % fleetSize`) so the
  fleet partitions deterministically.

---

## 7. Worker budget patch

Additive fields proposed on `EngineAccount` (`engine_accounts`). All optional /
defaulted, so they don't disturb existing documents:

```js
// --- add to engineAccountSchema ---
role:      { type: String, enum: ['posting', 'scraping', 'engagement', 'hybrid'], default: 'posting', index: true },
riskClass: { type: String, enum: ['money', 'burner'], default: 'money', index: true },

budget: {
  type: new mongoose.Schema(
    {
      dailyActionLimit: { type: Number, default: 0 },
      actionsToday:     { type: Number, default: 0 },
      scrapeDailyLimit: { type: Number, default: 0 }, // sub-cap for scraping
      scrapeActionsToday: { type: Number, default: 0 },
      lastResetAt:      { type: Date, default: null }
    },
    { _id: false }
  ),
  default: () => ({})
},

availability: {
  type: new mongoose.Schema(
    {
      idle:       { type: Boolean, default: true, index: true },
      busyUntil:  { type: Date, default: null },
      lastTaskAt: { type: Date, default: null }
    },
    { _id: false }
  ),
  default: () => ({})
}
```

`spareBudget` used by the matcher = `min(dailyActionLimit - actionsToday,
scrapeDailyLimit - scrapeActionsToday)`.

---

## 8. Legacy → worker mapping

How today's fragmented Postgres tables become workers and targets:

| Legacy table | Role in this design | Worker class |
|---|---|---|
| `accounts` (33) | IG posting fleet → `EngineAccount` role `posting` | money (Tier B, low-risk only) |
| `ig_accounts` (42) / `instagram_accounts` (19, ~15 dup) | IG owned → `EngineAccount` (dedupe on merge) | money |
| `scraper_accounts` (158, IG cookie sessions) | → `EngineScraperSession` burner pool | **burner (Tier A)** |
| `tiktok_accounts` (28) | TT owned → `EngineAccount` | money |
| `yt_sessions` (1) | YT identity (no account table yet) | money (nascent) |
| `suno_accounts` (1) | owned Suno operator → `EngineAccount` | money |
| `suno_users` (2,775) | scraped creators/fans → **`EngineScrapeTarget`** + creator records | n/a (targets, not workers) |

---

## 9. Build order

1. Add the [worker budget patch](#worker-budget-patch); backfill `role` /
   `riskClass` from the legacy-table mapping during `migrate:legacy`.
2. Seed `EngineScrapeTarget` from discovery + `suno_users` (as targets).
3. Implement the matcher loop + lease reaper as a worker service.
4. Point `scrape.handler.js` at the claimed task's **authenticated** worker
   session instead of the public scraper.
5. Wire soft-block → `cooldown` + circuit breaker before scaling the burner pool.
6. Only then raise burner concurrency / enable Tier B on money accounts.

---

## 10. Running tests on the new server

The monorepo uses **Jest** with a root config (`jest.config.js`) that fans out to
per-workspace projects (`apps/worker`, `apps/mobile`, `packages/*`). Tests are
ESM, so they run under `NODE_OPTIONS=--experimental-vm-modules` (already wired
into each workspace's `test` script via `cross-env`).

### Commands

```bash
# from repo root — run the whole suite (all workspaces)
yarn test

# one workspace
yarn workspace @julio/worker test
yarn workspace @julio/api test          # if/when api adds its jest project

# a single file / pattern (fast inner loop)
yarn workspace @julio/worker test scrape-scheduler

# watch mode while developing
yarn workspace @julio/worker test --watch
```

Test files live next to the code as `src/**/*.test.js` (worker `testMatch`).

### Three layers of tests for this orchestrator

1. **Pure unit (no infra).** The matcher's decision logic is a pure function
   (`buildClaimFilter`, `spareScrapeBudget`) precisely so it can be tested with
   zero Mongo/Rabbit. See `apps/worker/src/scrape-scheduler.test.js` — it mocks
   the model + logger with `jest.unstable_mockModule` and asserts the risk/role
   routing (burner takes high+low; idle money takes low-only; busy/broke takes
   nothing). **8/8 green.** This is the layer to grow first — it's where the
   account-safety rules live.

2. **Integration against a real Mongo.** `claimNextTask` / `reapExpiredLeases`
   touch the DB, so test them against the Docker Mongo already running on
   `localhost:27017`:
   - point the test at a throwaway DB, e.g. `MONGODB_URI=mongodb://localhost:27017/julio_test`;
   - use `connectMongo` in `beforeAll`, clear collections in `beforeEach`,
     `disconnectMongo` in `afterAll`;
   - assert two concurrent `claimNextTask` calls never claim the same task
     (the core atomicity guarantee) and that an expired lease requeues with
     backoff, then deadletters past `maxAttempts`.
   - Prefer `mongodb-memory-server` if you want hermetic CI without the
     container; the Docker Mongo is fine for local runs.

3. **Migration verification (real data, read-only-ish).** `migrate:legacy`
   already ends with a `verify.mjs` step. Run it against a **test** Mongo with
   `LEGACY_DATABASE_URL` pointed at the Neon source, then assert the new
   `role`/`riskClass` backfill: every `engine_accounts` doc should be
   `role: 'posting', riskClass: 'money'`, and counts should match the
   legacy-table mapping in §8.

### Suggested next test files

| File | Layer | Covers |
|---|---|---|
| `apps/worker/src/scrape-scheduler.test.js` ✅ | unit | risk/role/budget routing (done) |
| `apps/worker/src/scrape-scheduler.int.test.js` | integration | atomic claim, lease reaper, backoff/deadletter |
| `apps/api/scripts/legacy-migrate/accounts.test.js` | unit | dedupe/merge precedence + role/riskClass backfill |

### CI gate

Wire `yarn lint && yarn test` into the GitHub workflow under `.github/`. Keep
layer-1 unit tests in the required gate (fast, no services); run layer-2
integration in a job that spins up `docker compose up -d mongo` first.
