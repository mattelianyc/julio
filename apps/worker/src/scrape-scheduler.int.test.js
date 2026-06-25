/**
 * Integration test for the scrape scheduler against a REAL Mongo.
 *
 * Run against the Docker Mongo on localhost:27017 (use a throwaway DB):
 *   MONGODB_URI=mongodb://localhost:27017/julio_test \
 *     yarn workspace @julio/worker test scrape-scheduler.int
 *
 * It is skipped automatically unless MONGODB_URI is set, so it never breaks the
 * default `yarn test` run on a machine without Mongo.
 *
 * NOTE: this file imports the scheduler's DB-touching functions directly. To
 * avoid pulling the rabbitmq/account/session deps, we only exercise
 * claimNextTask + reapExpiredLeases here (no dispatchOnce, which publishes).
 */
import { jest } from '@jest/globals';

const MONGODB_URI = process.env.MONGODB_URI;
const describeIfMongo = MONGODB_URI ? describe : describe.skip;

// Keep the dispatcher's external deps inert; we test the queue/lease core only.
jest.unstable_mockModule('@julio/api/queue/rabbitmq', () => ({ publishJson: jest.fn() }));
jest.unstable_mockModule('@julio/api/logger', () => ({
  logger: { info: () => {}, error: () => {} }
}));

const mongoose = (await import('mongoose')).default;
const { EngineScrapeTask } = await import('@julio/api/models/engine-scrape-task');
const { claimNextTask, reapExpiredLeases } = await import('./scrape-scheduler.js');

const burner = { workerType: 'EngineScraperSession', id: new mongoose.Types.ObjectId(), platform: 'instagram', riskClass: 'burner' };

function moneyWorker() {
  return {
    workerType: 'EngineAccount',
    id: new mongoose.Types.ObjectId(),
    platform: 'instagram',
    riskClass: 'money',
    availability: { idle: true },
    budget: { dailyActionLimit: 100, actionsToday: 0, scrapeDailyLimit: 20, scrapeActionsToday: 0 }
  };
}

async function seedTask(overrides = {}) {
  return EngineScrapeTask.create({
    platform: 'instagram',
    kind: 'profile',
    riskLevel: 'high',
    requiredRole: 'burner',
    status: 'queued',
    availableAt: new Date(Date.now() - 1000),
    ...overrides
  });
}

describeIfMongo('scrape-scheduler integration', () => {
  beforeAll(async () => {
    await mongoose.connect(MONGODB_URI);
    // Force index build so the partial-unique dedupe index is in place before
    // we assert on it (Mongoose builds indexes asynchronously by default).
    await EngineScrapeTask.init();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await EngineScrapeTask.deleteMany({});
  });

  it('claims a queued task and leases it to the worker', async () => {
    const task = await seedTask();
    const claimed = await claimNextTask(burner);
    expect(String(claimed._id)).toBe(String(task._id));
    expect(claimed.status).toBe('claimed');
    expect(claimed.assignedWorker.workerType).toBe('EngineScraperSession');
    expect(claimed.leaseExpiresAt).toBeTruthy();
  });

  it('never lets two concurrent claims grab the same single task', async () => {
    await seedTask();
    const w2 = { ...burner, id: new mongoose.Types.ObjectId() };
    const [a, b] = await Promise.all([claimNextTask(burner), claimNextTask(w2)]);
    const winners = [a, b].filter(Boolean);
    expect(winners).toHaveLength(1); // exactly one wins; the other gets null
  });

  it('a money account cannot claim a high-risk task', async () => {
    await seedTask({ riskLevel: 'high', requiredRole: 'burner' });
    const claimed = await claimNextTask(moneyWorker());
    expect(claimed).toBeNull();
  });

  it('a money account claims a low-risk "any" task within budget', async () => {
    await seedTask({ riskLevel: 'low', requiredRole: 'any', estimatedActions: 5 });
    const claimed = await claimNextTask(moneyWorker());
    expect(claimed).not.toBeNull();
    expect(claimed.riskLevel).toBe('low');
  });

  it('requeues an expired lease with backoff', async () => {
    const task = await seedTask({
      status: 'claimed',
      leaseExpiresAt: new Date(Date.now() - 1000),
      attempts: 0
    });
    const res = await reapExpiredLeases({});
    expect(res.requeued).toBe(1);
    const after = await EngineScrapeTask.findById(task._id).lean();
    expect(after.status).toBe('queued');
    expect(after.attempts).toBe(1);
    expect(after.availableAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('deadletters an expired lease past maxAttempts', async () => {
    const task = await seedTask({
      status: 'running',
      leaseExpiresAt: new Date(Date.now() - 1000),
      attempts: 3,
      maxAttempts: 4
    });
    const res = await reapExpiredLeases({});
    expect(res.deadlettered).toBe(1);
    const after = await EngineScrapeTask.findById(task._id).lean();
    expect(after.status).toBe('deadlettered');
  });

  it('respects the dedupe partial-unique index (one active task per unit)', async () => {
    await seedTask({ dedupeKey: 'ig:profile:@foo' });
    await expect(seedTask({ dedupeKey: 'ig:profile:@foo' })).rejects.toThrow();
  });
});
