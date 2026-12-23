import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDb } from './lib/db.js';
import { FetchError } from './lib/fetch.js';
import { readImport, summarize } from './lib/importfile.js';
import { buildOpml } from './lib/opml.js';
import { createRefresher, discover } from './lib/refresh.js';
import { createStore, UserError } from './lib/store.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 50 * 1024 * 1024;
const SESSION_DAYS = 90;
const STATIC = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/icon.svg': 'icon.svg' };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const CSP = [
  "default-src 'self'", "img-src * data:", 'media-src *', "style-src 'self'", "object-src 'none'", "base-uri 'none'",
  "frame-ancestors 'none'", 'frame-src https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com',
].join('; ');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function createAuth(password, secret) {
  const sign = (exp) => createHmac('sha256', secret).update(`${exp}.${password}`).digest('hex');
  const same = (a, b) => {
    const [x, y] = [a, b].map((v) => createHash('sha256').update(v).digest());
    return timingSafeEqual(x, y);
  };
  let failures = 0;
  let lockedUntil = 0;
  return {
    check(req) {
      if (!password) return true;
      const [exp, mac] = (/(?:^|;\s*)feedhub=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '').split('.');
      return Boolean(mac) && Number(exp) > Date.now() && same(mac, sign(exp));
    },
    login(attempt, secure) {
      if (Date.now() < lockedUntil) throw new HttpError(429, '嘗試次數過多，請一分鐘後再試');
      if (!same(String(attempt ?? ''), password)) {
        if (++failures >= 5) {
          failures = 0;
          lockedUntil = Date.now() + 60_000;
        }
        throw new HttpError(401, '密碼錯誤');
      }
      failures = 0;
      const exp = Date.now() + SESSION_DAYS * 86_400_000;
      return `feedhub=${exp}.${sign(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86_400}${secure ? '; Secure' : ''}`;
    },
  };
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, '檔案超過 50 MB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } catch {
    throw new HttpError(400, 'JSON 格式不正確');
  }
}

function createRoutes(store, refresher) {
  const viewOf = (q) => ({ view: q.view, id: Number(q.id) || 0 });
  const readFileText = (body) => {
    try {
      return readImport(String(body.text ?? ''));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  };
  return [
    ['GET', '/api/state', () => ({ ...store.state(), progress: refresher.progress, nextRun: refresher.nextRun() })],
    ['GET', '/api/articles', ({ query }) => store.listArticles({
      ...viewOf(query), unread: query.unread === '1', q: query.q, cursor: query.cursor,
    })],
    ['GET', '/api/articles/:id', ({ id }) => {
      const article = store.getArticle(id);
      if (!article) throw new HttpError(404, '找不到文章');
      return article;
    }],
    ['PATCH', '/api/articles/:id', ({ id, body }) => store.updateArticle(id, body)],
    ['POST', '/api/mark-read', ({ body }) => store.markRead({ ...viewOf(body), maxId: body.maxId })],
    ['POST', '/api/mark-read/undo', ({ body }) => void store.undoMarkRead(Number(body.stamp))],
    ['POST', '/api/refresh', ({ body }) => {
      if (body.feedId) refresher.enqueue([Number(body.feedId)]);
      else refresher.enqueueAll();
    }],

    ['POST', '/api/discover', async ({ body }) => ({ feeds: await discover(String(body.url ?? '')) })],
    ['POST', '/api/feeds', async ({ body }) => {
      if (!/^https?:\/\//i.test(body.url ?? '')) throw new HttpError(400, '網址格式不正確');
      const feed = store.addFeed({ url: body.url, title: body.title, siteUrl: body.siteUrl, folderIds: body.folderIds ?? [] });
      await refresher.refreshFeed(feed.id);
      return feed;
    }],
    ['POST', '/api/feeds/enabled', ({ body }) => {
      const ids = (body.ids ?? []).map(Number);
      store.setEnabled(ids, Boolean(body.enabled));
      if (body.enabled) refresher.enqueue(ids);
    }],
    ['PATCH', '/api/feeds/:id', ({ id, body }) => store.updateFeed(id, body)],
    ['DELETE', '/api/feeds/:id', ({ id }) => store.deleteFeed(id)],

    ['POST', '/api/folders', ({ body }) => ({ id: store.createFolder(body.name) })],
    ['PATCH', '/api/folders/:id', ({ id, body }) => store.renameFolder(id, body.name)],
    ['DELETE', '/api/folders/:id', ({ id }) => void store.deleteFolder(id)],

    ['POST', '/api/import/preview', ({ body }) => summarize(readFileText(body))],
    ['POST', '/api/import', ({ body }) => {
      const result = store.importAll(readFileText(body));
      refresher.enqueueAll();
      return result;
    }],
  ].map(([method, path, handler]) => ({
    method, handler, pattern: new RegExp(`^${path.replace(':id', '(\\d+)')}$`),
  }));
}

export function createApp({ dbPath, password = '', secret = randomBytes(32), fetchTimes, retentionDays }) {
  const db = openDb(dbPath);
  const store = createStore(db);
  const refresher = createRefresher(db, { fetchTimes, retentionDays });
  const auth = createAuth(password, secret);
  const routes = createRoutes(store, refresher);

  const json = (res, status, data, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(data ?? { ok: true }));
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('content-security-policy', CSP);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');

    if (req.method === 'GET' && STATIC[url.pathname]) {
      const file = join(ROOT, 'public', STATIC[url.pathname]);
      res.writeHead(200, { 'content-type': `${TYPES[extname(file)]}; charset=utf-8`, 'cache-control': 'no-cache' });
      return res.end(await readFile(file));
    }
    // A custom header cannot be sent cross-origin without a CORS preflight, which is never granted.
    if (req.method !== 'GET' && req.headers['x-feedhub'] !== '1') throw new HttpError(403, '缺少 x-feedhub 標頭');
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const { password: attempt } = await readJson(req);
      return json(res, 200, null, { 'set-cookie': auth.login(attempt, req.headers['x-forwarded-proto'] === 'https') });
    }
    if (!auth.check(req)) throw new HttpError(401, '請先登入');
    if (req.method === 'GET' && url.pathname === '/api/export.opml') {
      res.writeHead(200, { 'content-type': 'text/x-opml; charset=utf-8', 'content-disposition': 'attachment; filename="feedhub.opml"' });
      return res.end(buildOpml(store.listFolders(), store.listFeeds()));
    }
    for (const route of routes) {
      const match = route.method === req.method && route.pattern.exec(url.pathname);
      if (!match) continue;
      const body = req.method === 'GET' ? {} : await readJson(req);
      return json(res, 200, await route.handler({ id: Number(match[1]), body, query: Object.fromEntries(url.searchParams) }));
    }
    throw new HttpError(404, '找不到');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      const status = e.status ?? (e instanceof UserError ? 400 : e instanceof FetchError ? 502 : 500);
      if (status === 500) console.error(e);
      if (res.headersSent) res.destroy();
      else json(res, status, { error: status === 500 ? '伺服器錯誤' : e.message });
    });
  });
  return { server, db, store, refresher };
}

/** Kept next to the database so logins survive restarts. */
function loadSecret(dataDir) {
  const file = join(dataDir, 'session.key');
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, randomBytes(32), { mode: 0o600 });
  }
  return readFileSync(file);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { HOST = '127.0.0.1', PORT = '3000', APP_PASSWORD = '', DATA_DIR = join(ROOT, 'data'), FETCH_TIMES = '07:30', RETENTION_DAYS = '90' } = process.env;
  if (!['127.0.0.1', '::1', 'localhost'].includes(HOST) && !APP_PASSWORD) {
    console.error('HOST 對外開放時必須設定 APP_PASSWORD。');
    process.exit(1);
  }
  const app = createApp({
    dbPath: join(DATA_DIR, 'feedhub.sqlite'), password: APP_PASSWORD, secret: loadSecret(DATA_DIR),
    fetchTimes: FETCH_TIMES, retentionDays: Math.max(1, Number(RETENTION_DAYS) || 90),
  });
  const stop = app.refresher.start();
  app.server.listen(Number(PORT), HOST, () => console.log(`FeedHub: http://${HOST}:${PORT}`));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      stop();
      app.db.close();
      process.exit(0);
    });
  }
}
