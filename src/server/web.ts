import { serveStatic } from '@hono/node-server/serve-static';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Hono } from 'hono';
import { countPageRequest, type Classifier } from './bots.ts';
import { config, VERSION } from './config.ts';
import type { DB } from './db.ts';
import { clientAddress, type Env } from './http.ts';

/** Paths that are not pages, so a request for them is never counted as one. */
const NOT_PAGES = ['/api/', '/auth/', '/badge/'];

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
  // BASE_URL is filled in here because link previews (og:image, og:url) need absolute addresses
  const page = () => readFileSync(join(webDir, 'index.html'), 'utf8').replaceAll('__ORIGIN__', config.baseUrl);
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
      c.header('Content-Security-Policy', contentSecurityPolicy(page()));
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
  app.get('/', (c) => c.html(page()));
  app.use('*', serveStatic({ root }));
  // a missing hashed asset must be a 404, never the app shell cached as that asset
  app.get('/assets/*', (c) => c.notFound());
  app.get('*', (c) => c.html(page()));
}
