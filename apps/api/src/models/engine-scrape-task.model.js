import mongoose from 'mongoose';

// Platforms the orchestrator can route work for. Superset of EngineAccount's
// current ['tiktok','instagram'] because scraping also covers youtube + suno.
export const SCRAPE_PLATFORMS = ['instagram', 'tiktok', 'youtube', 'suno'];

// What a single task is asking a worker to collect.
export const SCRAPE_KINDS = [
  'profile', // pull a target profile + recent posts
  'hashtag', // crawl a hashtag / sound / search feed (breadth-first discovery)
  'audience', // enumerate followers/fans of a target
  'enrich_lead', // deepen one already-known target (depth-first)
  'metrics_self', // read the worker account's OWN metrics/audience
  'url' // scrape a single explicit url
];

// Risk tier of the work. Drives which worker class may run it.
//   low  -> safe contextual reads; an idle money account may run it (Tier B)
//   high -> bulk/high-volume reads; burner workers only (Tier A)
export const SCRAPE_RISK = ['low', 'high'];

// Which worker class is eligible to claim the task.
//   burner -> EngineScraperSession pool only (disposable)
//   owner  -> the specific EngineAccount referenced (e.g. metrics_self)
//   any    -> burner OR an idle low-risk-eligible money account
export const SCRAPE_WORKER_ROLES = ['burner', 'owner', 'any'];

export const SCRAPE_TASK_STATUSES = [
  'queued', // waiting, eligible once availableAt passes
  'claimed', // leased to a worker, not yet executing
  'running', // worker is executing
  'done',
  'failed', // will retry while attempts < maxAttempts
  'deadlettered' // exhausted retries; needs human/automated review
];

const targetRefSchema = new mongoose.Schema(
  {
    targetType: { type: String, trim: true, default: 'profile' },
    handle: { type: String, trim: true, default: '' },
    externalId: { type: String, trim: true, default: '' },
    url: { type: String, trim: true, default: '' },
    // Optional pointer into the dedup ledger (EngineScrapeTarget).
    targetId: { type: mongoose.Schema.Types.ObjectId, ref: 'EngineScrapeTarget', default: null }
  },
  { _id: false }
);

const assignedWorkerSchema = new mongoose.Schema(
  {
    // Either an EngineScraperSession (burner) or an EngineAccount (money/idle).
    workerType: { type: String, enum: ['EngineScraperSession', 'EngineAccount'], default: null },
    workerId: { type: mongoose.Schema.Types.ObjectId, default: null },
    deviceId: { type: mongoose.Schema.Types.ObjectId, ref: 'EngineDevice', default: null },
    proxyId: { type: mongoose.Schema.Types.ObjectId, ref: 'EngineProxy', default: null }
  },
  { _id: false }
);

const engineScrapeTaskSchema = new mongoose.Schema(
  {
    platform: { type: String, enum: SCRAPE_PLATFORMS, required: true, index: true },
    kind: { type: String, enum: SCRAPE_KINDS, required: true },
    riskLevel: { type: String, enum: SCRAPE_RISK, default: 'high', index: true },
    requiredRole: { type: String, enum: SCRAPE_WORKER_ROLES, default: 'burner', index: true },

    status: { type: String, enum: SCRAPE_TASK_STATUSES, default: 'queued', index: true },
    priority: { type: Number, default: 0, index: true }, // higher = sooner

    target: { type: targetRefSchema, default: () => ({}) },
    nicheKey: { type: String, trim: true, default: '', index: true },

    // Dedup / fan-out control. Two queued tasks with the same dedupeKey must not
    // both be active (see partial unique index below).
    dedupeKey: { type: String, trim: true, default: '' },
    // Coarse shard so a fleet of N workers partitions a large crawl deterministically.
    shardKey: { type: String, trim: true, default: '' },

    assignedWorker: { type: assignedWorkerSchema, default: () => ({}) },

    // Scheduling + lease (visibility timeout) control.
    availableAt: { type: Date, default: () => new Date(), index: true }, // delayed start / backoff
    claimedAt: { type: Date, default: null },
    leaseExpiresAt: { type: Date, default: null, index: true }, // reaper requeues if exceeded
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },

    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 4 },

    // How many "actions" this task is expected to spend against a worker budget.
    estimatedActions: { type: Number, default: 1 },

    lastError: { type: String, trim: true, default: '' },
    result: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    metadata: { type: mongoose.Schema.Types.Mixed, default: () => ({}) }
  },
  { collection: 'engine_scrape_tasks', timestamps: true }
);

// Primary scheduler pull: eligible, ready, highest priority first.
engineScrapeTaskSchema.index({ status: 1, requiredRole: 1, platform: 1, availableAt: 1, priority: -1 });
// Reaper: find claimed/running tasks whose lease has expired.
engineScrapeTaskSchema.index({ status: 1, leaseExpiresAt: 1 });
// Prevent two ACTIVE tasks for the same logical unit of work.
engineScrapeTaskSchema.index(
  { platform: 1, kind: 1, dedupeKey: 1 },
  {
    unique: true,
    // NOTE: partialFilterExpression does not support $ne/$not. `$gt: ''` selects
    // only non-empty strings (null/numbers sort below '' in BSON and are excluded).
    partialFilterExpression: {
      dedupeKey: { $gt: '' },
      status: { $in: ['queued', 'claimed', 'running'] }
    }
  }
);

export const EngineScrapeTask =
  mongoose.models.EngineScrapeTask || mongoose.model('EngineScrapeTask', engineScrapeTaskSchema);
