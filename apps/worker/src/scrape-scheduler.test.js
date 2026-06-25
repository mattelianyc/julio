import { jest } from '@jest/globals';

// Mock the package-scoped deps so the pure logic can be tested with zero infra
// (no Mongo, no logger side effects). This mirrors how other worker units test.
jest.unstable_mockModule('@julio/api/models/engine-scrape-task', () => ({
  EngineScrapeTask: {}
}));
jest.unstable_mockModule('@julio/api/models/engine-account', () => ({
  EngineAccount: {}
}));
jest.unstable_mockModule('@julio/api/models/engine-scraper', () => ({
  EngineScraperSession: {}
}));
jest.unstable_mockModule('@julio/api/queue/rabbitmq', () => ({
  publishJson: jest.fn()
}));
jest.unstable_mockModule('@julio/api/logger', () => ({
  logger: { info: () => {}, error: () => {} }
}));

const { buildClaimFilter, spareScrapeBudget } = await import('./scrape-scheduler.js');

const NOW = new Date('2026-06-23T12:00:00Z');

function worker(overrides = {}) {
  return {
    workerType: 'EngineAccount',
    id: 'w1',
    platform: 'instagram',
    riskClass: 'money',
    availability: { idle: true },
    budget: { dailyActionLimit: 100, actionsToday: 0, scrapeDailyLimit: 20, scrapeActionsToday: 0 },
    ...overrides
  };
}

describe('spareScrapeBudget', () => {
  it('is the min of total-remaining and scrape-remaining', () => {
    expect(spareScrapeBudget(worker())).toBe(20); // scrape cap is the tighter bound
    expect(
      spareScrapeBudget(worker({ budget: { dailyActionLimit: 5, actionsToday: 0, scrapeDailyLimit: 20, scrapeActionsToday: 0 } }))
    ).toBe(5); // total cap is the tighter bound
  });

  it('never goes negative', () => {
    expect(
      spareScrapeBudget(worker({ budget: { dailyActionLimit: 100, actionsToday: 200, scrapeDailyLimit: 20, scrapeActionsToday: 0 } }))
    ).toBe(0);
  });
});

describe('buildClaimFilter', () => {
  it('burner takes both low and high risk (Tier A)', () => {
    const plan = buildClaimFilter(worker({ riskClass: 'burner' }), NOW);
    expect(plan.eligible).toBe(true);
    expect(plan.maxRisk).toBe('high');
    expect(plan.filter.riskLevel.$in).toEqual(['low', 'high']);
    expect(plan.filter.requiredRole.$in).toEqual(['burner', 'any']);
    // burners are not budget-gated here
    expect(plan.filter.estimatedActions).toBeUndefined();
  });

  it('idle money account with budget takes LOW risk only (Tier B)', () => {
    const plan = buildClaimFilter(worker(), NOW);
    expect(plan.eligible).toBe(true);
    expect(plan.maxRisk).toBe('low');
    expect(plan.filter.riskLevel.$in).toEqual(['low']);
    expect(plan.filter.requiredRole.$in).toEqual(['owner', 'any']);
    // and it is budget-gated so one task can't exceed remaining budget
    expect(plan.filter.estimatedActions).toEqual({ $lte: 20 });
  });

  it('busy money account takes nothing', () => {
    const plan = buildClaimFilter(worker({ availability: { idle: false } }), NOW);
    expect(plan.eligible).toBe(false);
    expect(plan.reason).toBe('not_idle');
  });

  it('money account with no scrape budget takes nothing', () => {
    const plan = buildClaimFilter(
      worker({ budget: { dailyActionLimit: 100, actionsToday: 0, scrapeDailyLimit: 20, scrapeActionsToday: 20 } }),
      NOW
    );
    expect(plan.eligible).toBe(false);
    expect(plan.reason).toBe('no_budget');
  });

  it('rejects a worker with no platform', () => {
    expect(buildClaimFilter({ riskClass: 'burner' }, NOW).eligible).toBe(false);
  });

  it('only claims tasks that are already available (availableAt <= now)', () => {
    const plan = buildClaimFilter(worker({ riskClass: 'burner' }), NOW);
    expect(plan.filter.availableAt).toEqual({ $lte: NOW });
    expect(plan.filter.status).toBe('queued');
    expect(plan.filter.platform).toBe('instagram');
  });
});
