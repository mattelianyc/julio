import mongoose from 'mongoose';

import { SCRAPE_PLATFORMS } from './engine-scrape-task.model.js';

// A scrape *target* is an external entity we collect data about (someone else's
// profile, a hashtag, an audience member). This is the dedup + freshness ledger
// that keeps a fleet of workers from re-scraping the same thing and tells the
// scheduler what is actually DUE for a refresh.
//
// NOTE: this is deliberately separate from owned accounts (EngineAccount) and
// from scraped-creator records (e.g. legacy `suno_users`). It tracks "what to
// scrape and when", not "who we own".

export const TARGET_TYPES = ['profile', 'post', 'hashtag', 'audience_member'];

export const TARGET_STATUSES = [
  'pending', // never successfully scraped
  'fresh', // scraped within its interval; not due
  'stale', // due for a refresh
  'claimed', // a task currently owns the right to scrape it
  'dead' // repeatedly unreachable / removed upstream
];

const engineScrapeTargetSchema = new mongoose.Schema(
  {
    platform: { type: String, enum: SCRAPE_PLATFORMS, required: true, index: true },
    targetType: { type: String, enum: TARGET_TYPES, default: 'profile', index: true },

    // Native identity on the platform (e.g. ig_user_id, tiktok_user_id, suno handle).
    externalId: { type: String, trim: true, default: '' },
    handle: { type: String, trim: true, default: '' },
    url: { type: String, trim: true, default: '' },

    nicheKey: { type: String, trim: true, default: '', index: true },

    status: { type: String, enum: TARGET_STATUSES, default: 'pending', index: true },

    // Freshness scheduling.
    firstSeenAt: { type: Date, default: () => new Date() },
    lastScrapedAt: { type: Date, default: null },
    nextDueAt: { type: Date, default: () => new Date(), index: true },
    scrapeIntervalMs: { type: Number, default: 1000 * 60 * 60 * 24 }, // default daily refresh
    timesScraped: { type: Number, default: 0 },

    // Claim (mutual exclusion) so only one in-flight task scrapes a target.
    claimedByTaskId: { type: mongoose.Schema.Types.ObjectId, ref: 'EngineScrapeTask', default: null },
    claimExpiresAt: { type: Date, default: null, index: true },

    // Priority hint for the scheduler (e.g. high-warmth fan, lookalike of a winner).
    priorityScore: { type: Number, default: 0, index: true },

    consecutiveFailures: { type: Number, default: 0 },
    lastError: { type: String, trim: true, default: '' },

    // Provenance: which legacy table / discovery job introduced this target.
    source: { type: String, trim: true, default: '' },
    metadata: { type: mongoose.Schema.Types.Mixed, default: () => ({}) }
  },
  { collection: 'engine_scrape_targets', timestamps: true }
);

// One ledger row per platform entity.
engineScrapeTargetSchema.index(
  { platform: 1, targetType: 1, externalId: 1 },
  // `$gt: ''` selects only non-empty strings ($ne/$not are unsupported here).
  { unique: true, partialFilterExpression: { externalId: { $gt: '' } } }
);
// Fallback uniqueness when only a handle is known.
engineScrapeTargetSchema.index(
  { platform: 1, targetType: 1, handle: 1 },
  { unique: true, partialFilterExpression: { handle: { $gt: '' } } }
);
// Scheduler scan: "what is due, by niche, most important first".
engineScrapeTargetSchema.index({ status: 1, nextDueAt: 1, priorityScore: -1 });

export const EngineScrapeTarget =
  mongoose.models.EngineScrapeTarget ||
  mongoose.model('EngineScrapeTarget', engineScrapeTargetSchema);
