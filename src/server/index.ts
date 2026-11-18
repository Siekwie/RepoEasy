import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { createClassifier } from './bots.ts';
import { config, VERSION } from './config.ts';
import { openDb } from './db.ts';
import { seedDemo } from './demo.ts';
import { fetchViewer, GitHub } from './github.ts';
import { startScheduler } from './scheduler.ts';
import { syncUser } from './sync.ts';
import { upsertUser } from './tokens.ts';
import { mountWebApp } from './web.ts';

const db = openDb(config.dbPath);
let localUserId: number | null = null;
const classify = createClassifier({ url: config.ipclass.url });
const app = createApp(db, { localUserId: () => localUserId, classify });

// The built web app. API, auth and badge routes are registered first and win.
mountWebApp(app, { webDir: config.webDir, db, classify });

if (config.demo) seedDemo(db);

/** Single-user mode: the account behind GITHUB_TOKEN is created at startup. */
async function setupLocalUser(token: string): Promise<void> {
  try {
    const profile = await fetchViewer(new GitHub(token));
    localUserId = upsertUser(db, profile, { accessToken: token, refreshToken: null, expiresAt: null });
    console.log(`[local] single-user mode for @${profile.login}`);
    if (!config.sync.disabled) void syncUser(db, localUserId);
  } catch (err) {
    console.error(`[local] GITHUB_TOKEN could not be used: ${err instanceof Error ? err.message : err}`);
    // GitHub unreachable or token expired: the archive is still worth looking at
    const known = db.prepare('SELECT id FROM users WHERE is_demo = 0').all() as Array<{ id: number }>;
    if (known.length === 1) localUserId = known[0]!.id;
  }
}
if (config.localToken) {
  void setupLocalUser(config.localToken);
  if (config.exposed && !config.appPassword) {
    console.warn('[local] This server is reachable from other machines (HOST or BASE_URL is not local). Sign-in stays disabled until APP_PASSWORD is set.');
  }
} else if (process.env.GITHUB_TOKEN && config.multiUser) {
  console.warn('[local] GITHUB_TOKEN is ignored because GitHub sign-in or billing is configured.');
}

if (config.billing.enabled) {
  const missing = [
    !config.billing.stripeWebhookSecret && 'STRIPE_WEBHOOK_SECRET',
    !config.billing.priceMonthly && 'STRIPE_PRICE_MONTHLY',
    !config.billing.priceYearly && 'STRIPE_PRICE_YEARLY',
  ].filter(Boolean);
  // without the webhook secret a paid checkout never upgrades the account
  if (missing.length) console.warn(`[billing] Stripe is switched on but ${missing.join(', ')} is not set: upgrades will not work.`);
}

const stopScheduler = config.sync.disabled ? () => {} : startScheduler(db);

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`RepoEasy ${VERSION} listening on http://${info.address}:${info.port} (public URL ${config.baseUrl})`);
});

const shutdown = () => {
  stopScheduler();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
