import { EngineScrapeTask } from '@julio/api/models/engine-scrape-task';
import { EngineAccount } from '@julio/api/models/engine-account';
import { EngineScraperSession } from '@julio/api/models/engine-scraper';
import { publishJson } from '@julio/api/queue/rabbitmq';
import { logger } from '@julio/api/logger';

// Queue the scrape handler already consumes (see engine.worker.js).
export const SCRAPE_QUEUE = 'engine.scrape';

// Default lease (visibility timeout). A claimed task whose lease expires is
// requeued by reapExpiredLeases — at-least-once delivery without losing work.
export const DEFAULT_LEASE_MS = 1000 * 60 * 5;

/**
 * Compute how much scrape budget a worker has spare right now.
 * spare = min(total remaining actions, remaining scrape sub-budget).
 */
export function spareScrapeBudget(worker) {
  const b = worker?.budget || {};
  const totalRemaining = Math.max(0, (b.dailyActionLimit || 0) - (b.actionsToday || 0));
  const scrapeRemaining = Math.max(0, (b.scrapeDailyLimit || 0) - (b.scrapeActionsToday || 0));
  return Math.min(totalRemaining, scrapeRemaining);
}

/**
 * PURE eligibility logic — the heart of the matcher. No DB access, fully unit
 * testable. Returns the highest risk a worker may take and the Mongo filter to
 * claim a task, or { eligible: false } when the worker should take nothing.
 *
 *   burner            -> may take low + high risk work (Tier A)
 *   money + idle + $$ -> may take LOW risk work only (Tier B)
 *   money, busy/broke -> takes nothing
 */
export function buildClaimFilter(worker, now = new Date()) {
  if (!worker || !worker.platform) return { eligible: false };

  const isBurner = worker.riskClass === 'burner';
  const spare = spareScrapeBudget(worker);

  let riskFilter;
  let roleFilter;
  if (isBurner) {
    riskFilter = ['low', 'high'];
    roleFilter = ['burner', 'any'];
  } else if (worker.availability?.idle && spare > 0) {
    // Money account, idle, has budget -> Tier B, low-risk only.
    riskFilter = ['low'];
    roleFilter = ['owner', 'any'];
  } else {
    return { eligible: false, reason: spare <= 0 ? 'no_budget' : 'not_idle' };
  }

  // Burners are gated by their own pool budget elsewhere; money accounts gate
  // here so a single task can never exceed remaining budget.
  const budgetClause = isBurner ? {} : { estimatedActions: { $lte: spare } };

  return {
    eligible: true,
    maxRisk: isBurner ? 'high' : 'low',
    filter: {
      status: 'queued',
      platform: worker.platform,
      requiredRole: { $in: roleFilter },
      riskLevel: { $in: riskFilter },
      availableAt: { $lte: now },
      ...budgetClause
    }
  };
}

/**
 * Atomically claim the next eligible task for a worker. The findOneAndUpdate is
 * the concurrency boundary: N worker processes can run this without ever
 * double-claiming a task.
 */
export async function claimNextTask(worker, { now = new Date(), leaseMs = DEFAULT_LEASE_MS } = {}) {
  const plan = buildClaimFilter(worker, now);
  if (!plan.eligible) return null;

  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  return EngineScrapeTask.findOneAndUpdate(
    plan.filter,
    {
      $set: {
        status: 'claimed',
        claimedAt: now,
        leaseExpiresAt,
        'assignedWorker.workerType': worker.workerType,
        'assignedWorker.workerId': worker.id,
        'assignedWorker.deviceId': worker.deviceId || null,
        'assignedWorker.proxyId': worker.proxyId || null
      }
    },
    { sort: { priority: -1, availableAt: 1 }, new: true }
  ).lean();
}

/**
 * Requeue tasks whose lease expired (worker crashed / soft-blocked mid-run).
 * Exponential-ish backoff via availableAt; deadletter past maxAttempts.
 */
export async function reapExpiredLeases({ now = new Date(), backoffMs = 1000 * 60 } = {}) {
  const expired = await EngineScrapeTask.find({
    status: { $in: ['claimed', 'running'] },
    leaseExpiresAt: { $lte: now }
  })
    .select('_id attempts maxAttempts')
    .lean();

  let requeued = 0;
  let deadlettered = 0;
  for (const task of expired) {
    const attempts = (task.attempts || 0) + 1;
    if (attempts >= (task.maxAttempts || 4)) {
      await EngineScrapeTask.updateOne(
        { _id: task._id },
        { $set: { status: 'deadlettered', attempts, finishedAt: now } }
      );
      deadlettered += 1;
    } else {
      await EngineScrapeTask.updateOne(
        { _id: task._id },
        {
          $set: {
            status: 'queued',
            attempts,
            availableAt: new Date(now.getTime() + backoffMs * attempts),
            leaseExpiresAt: null,
            claimedAt: null
          }
        }
      );
      requeued += 1;
    }
  }
  if (requeued || deadlettered) {
    logger.info(`[scrape-scheduler] reaped leases requeued=${requeued} deadlettered=${deadlettered}`);
  }
  return { requeued, deadlettered };
}

/**
 * Normalize the two worker pools into the shape buildClaimFilter expects:
 *   - idle money accounts (Tier B candidates)
 *   - available burner sessions (Tier A)
 * Filters are conservative on purpose; the handler still validates session
 * health before driving the real client.
 */
export async function collectEligibleWorkers({ platforms = null, maxAccounts = 50, maxBurners = 50, now = new Date() } = {}) {
  const platformClause = platforms ? { platform: { $in: platforms } } : {};
  const [accounts, burners] = await Promise.all([
    EngineAccount.find({ status: 'active', 'availability.idle': true, ...platformClause })
      .limit(maxAccounts)
      .lean(),
    EngineScraperSession.find({
      status: { $nin: ['banned', 'retired', 'dead'] },
      $or: [{ cooldownUntil: null }, { cooldownUntil: { $lte: now } }],
      ...platformClause
    })
      .limit(maxBurners)
      .lean()
  ]);

  const workers = [];
  for (const a of accounts) {
    workers.push({
      workerType: 'EngineAccount',
      id: a._id,
      platform: a.platform,
      riskClass: a.riskClass || 'money',
      role: a.role || 'posting',
      availability: a.availability || { idle: true },
      budget: a.budget || {},
      deviceId: a.assignedDeviceId || null,
      proxyId: a.lastSeenProxyId || null
    });
  }
  for (const s of burners) {
    workers.push({
      workerType: 'EngineScraperSession',
      id: s._id,
      platform: s.platform,
      riskClass: 'burner',
      role: 'scraping',
      deviceId: s.deviceId || null
    });
  }
  return workers;
}

/**
 * One dispatch pass: for each eligible worker, atomically claim a task and
 * publish it to the scrape queue with its assigned worker. The handler then
 * drives that worker's authenticated session.
 */
export async function dispatchOnce({ now = new Date(), leaseMs = DEFAULT_LEASE_MS, queue = SCRAPE_QUEUE, ...collectOpts } = {}) {
  const workers = await collectEligibleWorkers({ now, ...collectOpts });
  let dispatched = 0;
  for (const worker of workers) {
    const task = await claimNextTask(worker, { now, leaseMs });
    if (!task) continue;
    await publishJson(queue, {
      taskId: String(task._id),
      kind: task.kind,
      platform: task.platform,
      target: task.target,
      worker: { type: worker.workerType, id: String(worker.id), deviceId: worker.deviceId ? String(worker.deviceId) : null }
    });
    dispatched += 1;
  }
  if (dispatched) logger.info(`[scrape-scheduler] dispatched=${dispatched} workers=${workers.length}`);
  return { dispatched, workers: workers.length };
}

/**
 * Background loop: dispatch eligible work, then reap expired leases. Task->worker
 * assignment is still pull-based per worker (claimNextTask is the atomic boundary),
 * so multiple scheduler instances are safe to run concurrently.
 */
export function startScrapeScheduler({ intervalMs = 1000 * 15, dispatch = true, collectOpts = {} } = {}) {
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (stopped || running) return; // skip overlap if a tick runs long
    running = true;
    try {
      if (dispatch) await dispatchOnce(collectOpts);
      await reapExpiredLeases({});
    } catch (err) {
      logger.error('[scrape-scheduler] tick failed', err);
    } finally {
      running = false;
    }
  };
  const handle = setInterval(tick, intervalMs);
  if (typeof handle.unref === 'function') handle.unref();
  logger.info(`[scrape-scheduler] started (dispatch=${dispatch}, intervalMs=${intervalMs})`);
  return () => {
    stopped = true;
    clearInterval(handle);
  };
}
