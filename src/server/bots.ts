import { BOT_CATEGORY_LABELS, type BotCategory } from '../shared/api.ts';
import { dayOf, type DB } from './db.ts';

// Tells people from programs. A program is anything that is not a browser in a home network:
// search engine crawlers, AI crawlers, link previews, uptime monitors, scanners, scripts and
// data-center addresses. The answer comes from the ipclass service (the IPCLASS_URL setting); when
// that is off, slow or wrong, a check of the user agent decides instead.

/** What the classifier says about one caller. `bot` is true for every kind except `human`. */
export interface Verdict {
  bot: boolean;
  category: BotCategory;
  name: string;
}

/** Asks about one caller, by address and user agent. */
export type Classifier = (address: string, userAgent: string) => Promise<Verdict>;

const CLASSIFY_TIMEOUT_MS = 1500;

/** Distinct names counted per day. Hosting companies are open-ended, so more than this lands in "(other)". */
const MAX_NAMES_PER_DAY = 200;

/** Browsers send "Mozilla/", so anything else, or any name of a tool or crawler, is a program. */
const PROGRAM_AGENT = /bot|crawl|spider|slurp|preview|monitor|uptime|lighthouse|headless|scan|curl|wget|python|go-http|java\/|okhttp|axios|node|fetch|httpclient|libwww/i;

/** The verdict without the service: a user agent that looks like a program is an unclassified crawler. */
export function userAgentVerdict(userAgent: string): Verdict {
  return !userAgent.startsWith('Mozilla/') || PROGRAM_AGENT.test(userAgent)
    ? { bot: true, category: 'crawler', name: 'Unclassified' }
    : { bot: false, category: 'human', name: '' };
}

const isCategory = (value: string): value is BotCategory => Object.hasOwn(BOT_CATEGORY_LABELS, value);

/** Checks the service's answer. Anything unexpected returns null, so the caller falls back. */
function parseVerdict(value: unknown): Verdict | null {
  if (!value || typeof value !== 'object') return null;
  const { bot, category, name } = value as Record<string, unknown>;
  if (typeof bot !== 'boolean' || typeof category !== 'string' || !isCategory(category)) return null;
  // "human" is the only kind that is not a bot, and every other kind is one
  if (bot !== (category !== 'human')) return null;
  return { bot, category, name: typeof name === 'string' ? name.slice(0, 60) : '' };
}

/**
 * A classifier that asks the ipclass service at `url` (no URL: the user agent alone). It never
 * throws: a timeout, an error or an answer it cannot read all fall back to the user agent.
 */
export function createClassifier(options: { url: string | null; fetchFn?: typeof fetch }): Classifier {
  const { url, fetchFn = fetch } = options;
  return async (address, userAgent) => {
    if (!url) return userAgentVerdict(userAgent);
    try {
      const res = await fetchFn(`${url}/classify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ip: address, ua: userAgent }),
        signal: AbortSignal.timeout(CLASSIFY_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const verdict = parseVerdict(await res.json());
      if (verdict) return verdict;
      console.error('[bots] the classifier answered something unexpected; using the user agent');
    } catch (err) {
      console.error('[bots] the classifier did not answer; using the user agent:', err instanceof Error ? err.message : err);
    }
    return userAgentVerdict(userAgent);
  };
}

/** Runs an injected classifier; if it throws, the user agent decides. */
export async function classifyOrFallback(classify: Classifier, address: string, userAgent: string): Promise<Verdict> {
  try {
    return await classify(address, userAgent);
  } catch (err) {
    console.error('[bots] the classifier failed; using the user agent:', err instanceof Error ? err.message : err);
    return userAgentVerdict(userAgent);
  }
}

/** Adds one program request to today's count. The address is used for the verdict only and is not kept. */
export function recordBotHit(db: DB, verdict: Verdict, day = dayOf()): void {
  let name = verdict.name || '(unnamed)';
  if (!db.prepare('SELECT 1 FROM bot_hits WHERE day = ? AND category = ? AND name = ? LIMIT 1').get(day, verdict.category, name)) {
    const { n } = db.prepare('SELECT COUNT(*) n FROM bot_hits WHERE day = ?').get(day) as { n: number };
    if (n >= MAX_NAMES_PER_DAY) name = '(other)';
  }
  db.prepare(
    'INSERT INTO bot_hits (day, category, name, count) VALUES (?, ?, ?, 1) ON CONFLICT(day, category, name) DO UPDATE SET count = count + 1',
  ).run(day, verdict.category, name);
}

/** Counts a page request if the caller is a program. People are not counted here. */
export async function countPageRequest(db: DB, classify: Classifier, address: string, userAgent: string): Promise<void> {
  const verdict = await classifyOrFallback(classify, address, userAgent);
  if (verdict.bot) recordBotHit(db, verdict);
}
