import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminStats } from '../src/server/admin.ts';
import { type Classifier, createClassifier, recordBotHit, userAgentVerdict, type Verdict } from '../src/server/bots.ts';
import { createApp } from '../src/server/app.ts';
import { dayOf, openDb, type DB } from '../src/server/db.ts';
import { mountWebApp } from '../src/server/web.ts';

const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const BOT_AGENT = 'Mozilla/5.0 (compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)';
const ADDRESS = '203.0.113.9';

/** A classifier that always gives the same answer, and records what it was asked. */
function fixed(verdict: Verdict) {
  const asked: Array<[string, string]> = [];
  const classify: Classifier = async (address, ua) => {
    asked.push([address, ua]);
    return verdict;
  };
  return { classify, asked };
}

const botRows = (db: DB) =>
  db.prepare('SELECT day, category, name, count FROM bot_hits ORDER BY category, name').all() as Array<{
    day: string;
    category: string;
    name: string;
    count: number;
  }>;
const visitCounts = (db: DB) =>
  Object.fromEntries(
    (db.prepare('SELECT kind, source, count FROM visits ORDER BY kind, source').all() as Array<{ kind: string; source: string; count: number }>).map((r) => [
      `${r.kind}:${r.source}`,
      r.count,
    ]),
  );

const landing = (app: ReturnType<typeof createApp>, ua: string, body: unknown = { ref: 'dev.to' }) =>
  app.request('/api/hit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': ua },
    body: JSON.stringify(body),
  });

const openDbs: DB[] = [];
const tempDirs: string[] = [];
function newDb(): DB {
  const db = openDb(':memory:');
  openDbs.push(db);
  return db;
}
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('user agent fallback', () => {
  it('lets browsers through and treats tools, crawlers and missing agents as programs', () => {
    expect(userAgentVerdict(BROWSER)).toEqual({ bot: false, category: 'human', name: '' });
    expect(userAgentVerdict('curl/8.5.0')).toEqual({ bot: true, category: 'crawler', name: 'Unclassified' });
    expect(userAgentVerdict(BOT_AGENT).bot).toBe(true);
    expect(userAgentVerdict('python-requests/2.31').bot).toBe(true);
    expect(userAgentVerdict('').bot).toBe(true);
  });
});

describe('classifier client', () => {
  it('uses the user agent alone when no service is configured', async () => {
    const classify = createClassifier({ url: null });
    expect(await classify(ADDRESS, BROWSER)).toEqual({ bot: false, category: 'human', name: '' });
    expect(await classify(ADDRESS, 'curl/8.5.0')).toMatchObject({ bot: true, category: 'crawler' });
  });

  it('asks the service and takes its answer', async () => {
    const sent: unknown[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ bot: true, category: 'datacenter', name: 'Hetzner', by: 'address' });
    }) as typeof fetch;
    const classify = createClassifier({ url: 'http://ipclass:8080', fetchFn });
    expect(await classify('5.9.1.1', BROWSER)).toEqual({ bot: true, category: 'datacenter', name: 'Hetzner' });
    expect(sent).toEqual([{ url: 'http://ipclass:8080/classify', body: { ip: '5.9.1.1', ua: BROWSER } }]);
  });

  it.each([
    ['the connection fails', async () => Promise.reject(new TypeError('fetch failed'))],
    ['it times out', async () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))],
    ['it answers with an error status', async () => new Response('nope', { status: 500 })],
    ['the answer is not JSON', async () => new Response('<html>', { status: 200 })],
    ['the answer contradicts itself', async () => Response.json({ bot: true, category: 'human', name: '' })],
    ['the category is unknown', async () => Response.json({ bot: true, category: 'robot', name: 'X' })],
    ['the answer is a list', async () => Response.json([true])],
  ])('falls back to the user agent when %s', async (_, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchFn = (async () => answer()) as typeof fetch;
    const classify = createClassifier({ url: 'http://ipclass:8080', fetchFn });
    expect(await classify(ADDRESS, BROWSER)).toEqual({ bot: false, category: 'human', name: '' });
    expect(await classify(ADDRESS, BOT_AGENT)).toEqual({ bot: true, category: 'crawler', name: 'Unclassified' });
  });
});

describe('landing views', () => {
  it('does not count a view when the caller is a program, and counts a person', async () => {
    const db = newDb();
    const bot = fixed({ bot: true, category: 'datacenter', name: 'Hetzner' });
    const app = createApp(db, { classify: bot.classify });
    const res = await landing(app, BROWSER, { ref: 'dev.to' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ source: 'dev.to' });
    expect(bot.asked).toEqual([['unknown', BROWSER]]);
    expect(visitCounts(db)).toEqual({});

    const human = fixed({ bot: false, category: 'human', name: '' });
    const app2 = createApp(db, { classify: human.classify });
    expect(await (await landing(app2, BROWSER, { ref: 'dev.to' })).json()).toEqual({ source: 'dev.to' });
    expect(visitCounts(db)).toEqual({ 'landing:dev.to': 1 });
  });

  it('counts with the user agent when the classifier throws', async () => {
    const db = newDb();
    const app = createApp(db, {
      classify: async () => {
        throw new Error('boom');
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await landing(app, BROWSER, { ref: 'dev.to' })).status).toBe(200);
    expect((await landing(app, 'curl/8.5.0', { ref: 'dev.to' })).status).toBe(200);
    expect(visitCounts(db)).toEqual({ 'landing:dev.to': 1 });
  });
});

describe('page requests', () => {
  /** An app with the web app mounted from a temporary build, as the server does. */
  function webApp(classify: Classifier) {
    const dir = mkdtempSync(join(tmpdir(), 'repoeasy-web-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><head><title>RepoEasy</title></head><body>app __ORIGIN__</body></html>');
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("app");');
    const db = newDb();
    const app = createApp(db, { classify });
    mountWebApp(app, { webDir: dir, db, classify });
    return { app, db };
  }
  /** The count is made after the response, so wait for it to land. */
  const settled = (db: DB, expected: number) => vi.waitFor(() => expect(botRows(db).reduce((n, r) => n + r.count, 0)).toBe(expected));

  it('counts a program that gets the page, and leaves people and other answers out', async () => {
    const bot = fixed({ bot: true, category: 'monitor', name: 'UptimeRobot' });
    const { app, db } = webApp(bot.classify);

    const page = await app.request('/', { headers: { 'user-agent': BOT_AGENT } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('app http://localhost:8787');
    await settled(db, 1);
    expect(botRows(db)).toEqual([{ day: dayOf(), category: 'monitor', name: 'UptimeRobot', count: 1 }]);

    // a single-page route of the app is a page too
    await app.request('/repos/alice/lib', { headers: { 'user-agent': BOT_AGENT } });
    await settled(db, 2);

    // assets, the API and unknown API paths are not pages
    await app.request('/assets/app.js', { headers: { 'user-agent': BOT_AGENT } });
    expect((await app.request('/api/me', { headers: { 'user-agent': BOT_AGENT } })).status).toBe(401);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(botRows(db)[0]?.count).toBe(2);
  });

  it('does not count people', async () => {
    const human = fixed({ bot: false, category: 'human', name: '' });
    const { app, db } = webApp(human.classify);
    expect((await app.request('/', { headers: { 'user-agent': BROWSER } })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(human.asked).toHaveLength(1);
    expect(botRows(db)).toEqual([]);
  });

  it('still counts, with the user agent, when the classifier throws, and never changes the page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { app, db } = webApp(async () => {
      throw new Error('boom');
    });
    const page = await app.request('/', { headers: { 'user-agent': 'curl/8.5.0' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<title>RepoEasy</title>');
    await settled(db, 1);
    expect(botRows(db)).toEqual([{ day: dayOf(), category: 'crawler', name: 'Unclassified', count: 1 }]);
  });
});

describe('bot counts', () => {
  it('caps the distinct names per day and groups the rest as (other)', () => {
    const db = newDb();
    for (let i = 0; i < 205; i++) recordBotHit(db, { bot: true, category: 'datacenter', name: `Host ${i}` });
    recordBotHit(db, { bot: true, category: 'datacenter', name: 'Host 0' });
    const rows = botRows(db);
    expect(rows).toHaveLength(201);
    expect(rows.find((r) => r.name === '(other)')?.count).toBe(5);
    expect(rows.find((r) => r.name === 'Host 0')?.count).toBe(2);
  });

  it('reports the last 30 days in the admin stats, and nothing for an empty table', () => {
    const db = newDb();
    expect(adminStats(db).bots).toMatchObject({ total: 0, byCategory: [], byName: [] });
    expect(adminStats(db).bots.daily).toHaveLength(30);

    recordBotHit(db, { bot: true, category: 'ai', name: 'OpenAI' });
    recordBotHit(db, { bot: true, category: 'ai', name: 'OpenAI' });
    recordBotHit(db, { bot: true, category: 'datacenter', name: 'Hetzner' });
    for (let i = 0; i < 3; i++) recordBotHit(db, { bot: true, category: 'datacenter', name: 'Hetzner' });
    // older than the period: stored, but not reported
    db.prepare("INSERT INTO bot_hits (day, category, name, count) VALUES ('2000-01-01', 'ai', 'Old', 9)").run();

    const bots = adminStats(db).bots;
    expect(bots.total).toBe(6);
    expect(bots.daily.at(-1)).toEqual({ day: dayOf(), hits: 6 });
    expect(bots.daily.filter((d) => d.hits > 0)).toHaveLength(1);
    expect(bots.byCategory).toEqual([
      { category: 'datacenter', hits: 4 },
      { category: 'ai', hits: 2 },
    ]);
    expect(bots.byName).toEqual([
      { category: 'datacenter', name: 'Hetzner', hits: 4 },
      { category: 'ai', name: 'OpenAI', hits: 2 },
    ]);
  });

  it('adds the bot table without touching the existing ones', () => {
    const db = newDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('visits', 'bot_hits')").all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name).sort()).toEqual(['bot_hits', 'visits']);
  });
});
