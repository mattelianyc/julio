import mongoose from 'mongoose';

const PLATFORMS = ['tiktok', 'instagram'];
const ACCOUNT_STATUSES = [
  'new',
  'logging_in',
  'active',
  'checkpointed',
  'banned',
  'cooldown',
  'retired'
];

const credentialsSchema = new mongoose.Schema(
  {
    username: { type: String, trim: true, default: '' },
    password: { type: String, trim: true, default: '' },
    email: { type: String, trim: true, lowercase: true, default: '' },
    emailPassword: { type: String, trim: true, default: '' },
    immutableUserId: { type: String, trim: true, default: '' }
  },
  { _id: false }
);

const profileSchema = new mongoose.Schema(
  {
    displayName: { type: String, trim: true, default: '' },
    bio: { type: String, trim: true, default: '' },
    link: { type: String, trim: true, default: '' },
    avatarUrl: { type: String, trim: true, default: '' },
    nicheKey: { type: String, trim: true, default: '' },
    personaKey: { type: String, trim: true, default: '' }
  },
  { _id: false }
);

const healthSchema = new mongoose.Schema(
  {
    lastLoginCheckAt: { type: Date, default: null },
    lastHealthyAt: { type: Date, default: null },
    lastFailureReason: { type: String, trim: true, default: '' },
    consecutiveFailures: { type: Number, default: 0 },
    warmupConfig: { type: mongoose.Schema.Types.Mixed, default: () => ({}) }
  },
  { _id: false }
);

// Worker role: separates the 4 IG sub-fleets and lets the scheduler route by
// what an account is FOR. 'scraping'/'engagement' are higher-detection-risk roles.
const ACCOUNT_ROLES = ['posting', 'scraping', 'engagement', 'hybrid'];
// Risk class drives blast-radius rules: 'money' = warmed/earning (Tier B, low-risk
// scraping only); 'burner' = disposable (Tier A bulk crawling).
const ACCOUNT_RISK_CLASSES = ['money', 'burner'];

// Daily action budget. Reuses the legacy daily_action_limit / actions_today idea
// and carves out a scrape sub-cap so scraping can never starve posting.
const budgetSchema = new mongoose.Schema(
  {
    dailyActionLimit: { type: Number, default: 0 },
    actionsToday: { type: Number, default: 0 },
    scrapeDailyLimit: { type: Number, default: 0 },
    scrapeActionsToday: { type: Number, default: 0 },
    lastResetAt: { type: Date, default: null }
  },
  { _id: false }
);

// Idle/availability signal the matcher reads when offering Tier B work.
const availabilitySchema = new mongoose.Schema(
  {
    idle: { type: Boolean, default: true },
    busyUntil: { type: Date, default: null },
    lastTaskAt: { type: Date, default: null }
  },
  { _id: false }
);

const sessionSchema = new mongoose.Schema(
  {
    cookies: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    tokens: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    deviceFingerprint: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    twoFactorState: { type: String, trim: true, default: '' },
    challengeReason: { type: String, trim: true, default: '' },
    lastLoginDeviceId: { type: mongoose.Schema.Types.ObjectId, ref: 'EngineDevice', default: null },
    capturedAt: { type: Date, default: null }
  },
  { _id: false }
);

const engineAccountSchema = new mongoose.Schema(
  {
    platform: { type: String, enum: PLATFORMS, required: true, index: true },
    status: { type: String, enum: ACCOUNT_STATUSES, default: 'new', index: true },
    role: { type: String, enum: ACCOUNT_ROLES, default: 'posting', index: true },
    riskClass: { type: String, enum: ACCOUNT_RISK_CLASSES, default: 'money', index: true },
    budget: { type: budgetSchema, default: () => ({}) },
    availability: { type: availabilitySchema, default: () => ({}) },
    credentials: { type: credentialsSchema, default: () => ({}) },
    profile: { type: profileSchema, default: () => ({}) },
    assignedDeviceId: { type: mongoose.Schema.Types.ObjectId, ref: 'EngineDevice', default: null, index: true },
    lastSeenProxyId: { type: mongoose.Schema.Types.ObjectId, ref: 'EngineProxy', default: null },
    session: { type: sessionSchema, default: () => ({}) },
    health: { type: healthSchema, default: () => ({}) },
    tags: [{ type: String, trim: true }],
    retiredAt: { type: Date, default: null }
  },
  { collection: 'engine_accounts', timestamps: true }
);

engineAccountSchema.index({ platform: 1, 'credentials.username': 1 }, { unique: true, sparse: true });
engineAccountSchema.index({ platform: 1, status: 1, assignedDeviceId: 1 });
engineAccountSchema.index({ 'profile.nicheKey': 1, platform: 1 });
// Matcher: find idle, eligible Tier-B workers for low-risk scrape tasks.
engineAccountSchema.index({ platform: 1, riskClass: 1, status: 1, 'availability.idle': 1 });

export const EngineAccount =
  mongoose.models.EngineAccount || mongoose.model('EngineAccount', engineAccountSchema);
