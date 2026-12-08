import { serveStatic } from '@hono/node-server/serve-static';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { LANDING, SOURCE_URL } from '../shared/landing.ts';
import { countPageRequest, type Classifier } from './bots.ts';
import { config, VERSION } from './config.ts';
import type { DB } from './db.ts';
import { clientAddress, SESSION_COOKIE, type Env } from './http.ts';

/** Paths that are not pages, so a request for them is never counted as one. */
const NOT_PAGES = ['/api/', '/auth/', '/badge/'];

/**
 * The client's routes (src/web/App.tsx), matched without regard to case as the router does. A path
 * that matches none of them is a 404.
 */
const APP_ROUTES = [
  /^\/$/,
  /^\/repos(\/[^/]+)?\/?$/i,
  /^\/(following|activity|settings|imprint|privacy|terms)\/?$/i,
  /^\/s\/[^/]+\/[^/]+\/?$/i,
];
const LEGAL_PAGE = /^\/(imprint|privacy|terms)$/i;
/** Only GitHub's own name characters: the path goes into a page, so nothing else may. */
const SHARE_PAGE = /^\/s\/[\w.-]+\/[\w.-]+$/i;

/** The imprint, privacy and terms pages exist only when the operator is set up (the same test as /api/info). */
const legalPagesShown = () => Boolean(config.operator.name && config.operator.address.length);

/**
 * The address a page is indexed under. Public pages (the start page, the legal pages, public share
 * pages) point at themselves; the other app routes point at the start page.
 */
function canonicalPath(path: string): string {
  const clean = path.replace(/\/+$/, '') || '/';
  if (SHARE_PAGE.test(clean)) return clean;
  if (LEGAL_PAGE.test(clean) && legalPagesShown()) return clean.toLowerCase();
  return '/';
}

const isAppRoute = (path: string) => APP_ROUTES.some((route) => route.test(path));

const xmlEscape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Where the web app mounts. On the start page the server fills it with the page's text. */
const APP_ROOT = '<div id="root"></div>';

/**
 * The start page's words as plain HTML, with the class names the web app uses, so it looks the same
 * until the app replaces it. Without this the page a search engine fetches holds no text at all.
 */
function landingText(): string {
  const e = xmlEscape;
  const features = LANDING.features.map((f) => `<div><dt>${e(f.title)}</dt><dd>${e(f.body)}</dd></div>`).join('');
  const legal = legalPagesShown() ? '<a href="/imprint">Imprint</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a>' : '';
  return `<div id="root"><div class="landing">
<header class="land-top"><a href="/" class="brand"><span>RepoEasy</span></a></header>
<main id="main">
<section class="hero"><div class="hero-copy"><h1>${e(LANDING.headline)} <span class="hero-h1-second">${e(LANDING.headlineSecond)}</span></h1>
<p class="hero-lede">${e(LANDING.lede)}</p></div></section>
<section class="land-section"><h2>${e(LANDING.featuresTitle)}</h2><dl class="features">${features}</dl></section>
</main>
<footer class="land-foot"><span>RepoEasy <span class="muted">· ${e(LANDING.notAffiliated)}</span></span>
<nav class="site-links" aria-label="About this site"><a href="${SOURCE_URL}">Source code</a>${legal}</nav></footer>
</div></div>`;
}

/**
 * Serves the built web app (the public site) from `webDir`. Register the API, auth and badge routes
 * first: they win over the app shell. Also counts page requests by programs (see bots.ts).
 */
export function mountWebApp(app: Hono<Env>, options: { webDir: string; db: DB; classify: Classifier }): void {
  const { webDir, db, classify } = options;
  if (!existsSync(join(webDir, 'index.html'))) {
    app.get('*', (c) =>
      c.text(`RepoEasy API ${VERSION} is running, but the web app is not built.\nRun "npm run build" (or "npm run dev" and open http://localhost:5173).`),
    );
    return;
  }

  const root = relative(process.cwd(), webDir) || '.';
  app.use('/assets/*', async (c, next) => {
    await next();
    if (c.res.status === 200) c.header('Cache-Control', 'public, max-age=31536000, immutable');
  });
  // index.html is read per request so a rebuilt web app is picked up without a restart
  // BASE_URL is filled in here because link previews (og:image, og:url) and search engines need absolute addresses
  // __ORIGIN__ goes first, so that nothing from the request path can ever be read as a placeholder
  const page = (path: string, withText = false) =>
    readFileSync(join(webDir, 'index.html'), 'utf8')
      .replaceAll('__ORIGIN__', config.baseUrl)
      .replaceAll('__PAGE_URL__', `${config.baseUrl}${canonicalPath(path)}`)
      .replace(APP_ROOT, () => (withText ? landingText() : APP_ROOT));
  const contentSecurityPolicy = (html: string) => {
    // the page's own inline scripts (theme bootstrap) are allowed by hash, nothing else inline is
    // browsers turn CRLF into LF before hashing, and a Windows checkout ships CRLF
    const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
      (m) => `'sha256-${createHash('sha256').update(m[1]!.replace(/\r\n?/g, '\n')).digest('base64')}'`,
    );
    return [
      `default-src 'self'`,
      `script-src 'self' ${inline.join(' ')}`.trim(),
      `style-src 'self' 'unsafe-inline'`,
      `img-src 'self' data: ${new URL(config.baseUrl).origin} https://avatars.githubusercontent.com https://*.githubusercontent.com https://codeberg.org`,
      `connect-src 'self'`,
      `frame-ancestors 'none'`,
      `base-uri 'self'`,
      `form-action 'self'`,
    ].join('; ');
  };
  app.use('*', async (c, next) => {
    await next();
    if (c.res.headers.get('content-type')?.startsWith('text/html')) {
      c.header('Content-Security-Policy', contentSecurityPolicy(page(c.req.path)));
    }
  });
  // A program that gets a page counts as a page request. Only answers that are pages count, and the
  // count starts after the response is made, so it never delays or breaks the page.
  app.use('*', async (c, next) => {
    await next();
    const path = c.req.path;
    const isPage =
      c.req.method === 'GET' &&
      c.res.status === 200 &&
      !!c.res.headers.get('content-type')?.startsWith('text/html') &&
      !NOT_PAGES.some((prefix) => path.startsWith(prefix));
    if (isPage) {
      void countPageRequest(db, classify, clientAddress(c), c.req.header('user-agent') ?? '').catch((err) =>
        console.error('[bots] could not count a page request:', err),
      );
    }
  });
  // "/" is answered here, not by the static handler, which would send index.html as it is on disk
  // with the start page's text in it, except for someone signed in: they get their overview, not the start page
  app.get('/', (c) => c.html(page(c.req.path, !getCookie(c, SESSION_COOKIE))));
  // the same page under its file name: one address for it, and never the template with its placeholders unfilled
  app.get('/index.html', (c) => c.redirect('/', 301));
  // what crawlers ask for first: robots.txt keeps them out of the API and sign-in, sitemap.xml names the
  // pages anyone can reach without signing in
  app.get('/robots.txt', (c) =>
    c.text(`User-agent: *\nDisallow: /api/\nDisallow: /auth/\n\nSitemap: ${config.baseUrl}/sitemap.xml\n`),
  );
  app.get('/sitemap.xml', (c) => {
    const paths = ['/', ...(legalPagesShown() ? ['/imprint', '/privacy', '/terms'] : [])];
    const urls = paths.map((path) => `  <url><loc>${xmlEscape(`${config.baseUrl}${path}`)}</loc></url>`).join('\n');
    return c.body(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`, 200, {
      'Content-Type': 'application/xml; charset=utf-8',
    });
  });
  app.use('*', serveStatic({ root }));
  // a missing hashed asset must be a 404, never the app shell cached as that asset
  app.get('/assets/*', (c) => c.notFound());
  // any other address gets the app shell, so the client can take over, but a path no client route matches is a 404
  app.get('*', (c) => c.html(page(c.req.path), isAppRoute(c.req.path) ? 200 : 404));
}
