import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.ts';
import { config } from '../src/server/config.ts';
import { openDb } from '../src/server/db.ts';
import { mountWebApp } from '../src/server/web.ts';
import { LANDING } from '../src/shared/landing.ts';

const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const human = async () => ({ bot: false, category: 'human' as const, name: '' });

// the same shell the build writes: the placeholders are what web.ts fills in per request
const SHELL = `<!doctype html><html><head><title>RepoEasy</title>
<meta property="og:url" content="__PAGE_URL__" />
<link rel="canonical" href="__PAGE_URL__" />
</head><body>app __ORIGIN__<div id="root"></div></body></html>`;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  config.operator.name = null;
  config.operator.address = [];
});

/** An app with the web app mounted from a temporary build, as the server does. */
function webApp() {
  const dir = mkdtempSync(join(tmpdir(), 'repoeasy-seo-'));
  tempDirs.push(dir);
  writeFileSync(join(dir, 'index.html'), SHELL);
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("app");');
  const db = openDb(':memory:');
  const app = createApp(db, { classify: human });
  mountWebApp(app, { webDir: dir, db, classify: human });
  return app;
}

/** Turns the legal pages on for one test, the way OPERATOR_NAME and OPERATOR_ADDRESS do. */
function withOperator() {
  config.operator.name = 'Example Operator';
  config.operator.address = ['1 Example Street', 'Berlin'];
}

const canonicalOf = (html: string) => html.match(/<link rel="canonical" href="([^"]*)"/)?.[1];
const ogUrlOf = (html: string) => html.match(/<meta property="og:url" content="([^"]*)"/)?.[1];

describe('robots.txt', () => {
  it('serves plain text that allows everything except the API and sign-in, and names the sitemap', async () => {
    const res = await webApp().request('/robots.txt', { headers: { 'user-agent': BROWSER } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    const text = await res.text();
    expect(text).not.toContain('<html');
    expect(text).toContain('User-agent: *\nDisallow: /api/\nDisallow: /auth/\n');
    expect(text).toContain(`Sitemap: ${config.baseUrl}/sitemap.xml`);
    expect(text).not.toMatch(/Disallow: \/(\s|$)/m);
  });
});

describe('sitemap.xml', () => {
  it('lists only the start page while no operator is set up', async () => {
    const res = await webApp().request('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/xml/);
    const xml = await res.text();
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(xml.match(/<loc>[^<]*<\/loc>/g)).toEqual([`<loc>${config.baseUrl}/</loc>`]);
  });

  it('lists the legal pages too once the operator is set up', async () => {
    withOperator();
    const xml = await (await webApp().request('/sitemap.xml')).text();
    expect(xml.match(/<loc>[^<]*<\/loc>/g)).toEqual([
      `<loc>${config.baseUrl}/</loc>`,
      `<loc>${config.baseUrl}/imprint</loc>`,
      `<loc>${config.baseUrl}/privacy</loc>`,
      `<loc>${config.baseUrl}/terms</loc>`,
    ]);
  });
});

describe('canonical address', () => {
  it('points the start page and app-only routes at the start page', async () => {
    const app = webApp();
    for (const path of ['/', '/repos', '/repos/7', '/settings', '/following/', '/activity']) {
      const html = await (await app.request(path)).text();
      expect(canonicalOf(html), path).toBe(`${config.baseUrl}/`);
      expect(ogUrlOf(html), path).toBe(`${config.baseUrl}/`);
    }
  });

  it('gives a public share page its own address', async () => {
    const html = await (await webApp().request('/s/alice/lib')).text();
    expect(canonicalOf(html)).toBe(`${config.baseUrl}/s/alice/lib`);
    expect(ogUrlOf(html)).toBe(`${config.baseUrl}/s/alice/lib`);
    // a trailing slash is the same page
    const slash = await (await webApp().request('/s/alice/lib/')).text();
    expect(canonicalOf(slash)).toBe(`${config.baseUrl}/s/alice/lib`);
  });

  it('does not echo odd share paths into the page', async () => {
    const html = await (await webApp().request('/s/%3Cscript%3E/x')).text();
    expect(canonicalOf(html)).toBe(`${config.baseUrl}/`);
    expect(html).not.toContain('<script>/x');
  });

  it('gives the legal pages their own address when the operator is set up, and the start page otherwise', async () => {
    const app = webApp();
    expect(canonicalOf(await (await app.request('/imprint')).text())).toBe(`${config.baseUrl}/`);
    withOperator();
    for (const path of ['/imprint', '/privacy', '/terms']) {
      const html = await (await app.request(path)).text();
      expect(canonicalOf(html), path).toBe(`${config.baseUrl}${path}`);
    }
  });

  it('keeps the placeholders out of the page', async () => {
    // the path is only ever written where the placeholder was, and is not filled in a second time
    const html = await (await webApp().request('/s/__ORIGIN__/x')).text();
    expect(canonicalOf(html)).toBe(`${config.baseUrl}/s/__ORIGIN__/x`);
    expect(html).toContain(`app ${config.baseUrl}`);
  });
});

describe('the start page without JavaScript', () => {
  const EMPTY_ROOT = '<div id="root"></div>';

  it('carries its headline, its text and the feature list in the HTML', async () => {
    const html = await (await webApp().request('/', { headers: { 'user-agent': BROWSER } })).text();
    expect(html).not.toContain(EMPTY_ROOT);
    expect(html).toContain(`<h1>${LANDING.headline}`);
    expect(html).toContain(LANDING.headlineSecond);
    expect(html).toContain('Sign in once and RepoEasy archives');
    for (const f of LANDING.features) expect(html, f.title).toContain(`<dt>${f.title}</dt>`);
    // text only: the quotes and apostrophes of the copy are escaped, nothing of it is markup
    expect(html).toContain('&quot;did that launch actually work?&quot;');
    expect(html).toContain('href="https://github.com/Siekwie/RepoEasy"');
    expect(html).not.toContain('href="/imprint"');
  });

  it('links the legal pages only when the operator is set up', async () => {
    withOperator();
    const html = await (await webApp().request('/')).text();
    expect(html).toContain('<a href="/imprint">Imprint</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a>');
  });

  it('leaves the app root empty on every other page and for someone signed in', async () => {
    const app = webApp();
    for (const path of ['/repos', '/settings', '/s/alice/lib', '/nowhere']) {
      expect(await (await app.request(path)).text(), path).toContain(EMPTY_ROOT);
    }
    const signedIn = await (await app.request('/', { headers: { cookie: 're_session=abc' } })).text();
    expect(signedIn).toContain(EMPTY_ROOT);
    expect(signedIn).not.toContain(LANDING.headline);
  });
});

describe('unknown addresses', () => {
  it('answer 404 with the app shell, so the client can still show its own page', async () => {
    const app = webApp();
    const res = await app.request('/this-page-does-not-exist', { headers: { 'user-agent': BROWSER } });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await res.text()).toContain('<title>RepoEasy</title>');
    expect((await app.request('/assets/missing.js')).status).toBe(404);
  });

  it('keeps every client route at 200', async () => {
    const app = webApp();
    for (const path of ['/', '/repos', '/repos/12', '/following', '/activity', '/settings', '/s/alice/lib', '/imprint', '/privacy', '/terms', '/Repos']) {
      expect((await app.request(path)).status, path).toBe(200);
    }
    expect((await app.request('/assets/app.js')).status).toBe(200);
  });

  it('sends /index.html to the start page, not the template as it is on disk', async () => {
    const res = await webApp().request('/index.html');
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('/');
  });
});
