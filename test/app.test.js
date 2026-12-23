import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { readImport } from '../lib/importfile.js';
import { parseFeed } from '../lib/parse.js';
import { nextRun, parseTimes } from '../lib/schedule.js';
import { createApp } from '../server.js';

process.env.ALLOW_PRIVATE_FEEDS = '1';
const date = (daysAgo) => new Date(Date.now() - daysAgo * 86_400_000).toUTCString();
const item = (n, daysAgo = 0, extra = '') =>
  `<item><title>文章 ${n}</title><link>http://site.test/${n}</link><guid>g${n}</guid><pubDate>${date(daysAgo)}</pubDate><description>摘要 ${n}</description>${extra}</item>`;
const rss = (items, title = '測試') => `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>http://site.test/</link>${items}</channel></rss>`;

const pages = {}; // path -> { body, type, status, etag }
let upstream;
let origin;
let app;
let base;

async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}
async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, { method, headers: { 'x-feedhub': '1', ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
}
const ok = async (...args) => {
  const r = await call(...args);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const titles = async (query) => (await ok('GET', `/api/articles?${query}`)).items.map((a) => a.title);

before(async () => {
  upstream = createServer((req, res) => {
    const page = pages[req.url];
    if (!page) return res.writeHead(404).end();
    if (page.etag && req.headers['if-none-match'] === page.etag) {
      page.hits304 = (page.hits304 ?? 0) + 1;
      return res.writeHead(304).end();
    }
    res.writeHead(page.status ?? 200, { 'content-type': page.type ?? 'application/rss+xml', ...(page.etag && { etag: page.etag }), ...page.headers });
    res.end(page.body);
  });
  origin = await listen(upstream);
  app = createApp({ dbPath: ':memory:' });
  base = await listen(app.server);
});
after(() => {
  app.server.close();
  upstream.close();
});

test('fetch, read, save, remove, restore', async () => {
  pages['/a.xml'] = { body: rss(item(1, 0) + item(2, 1) + item(3, 2) + item(4, 60)), etag: '"v1"' };
  const { id: folder } = await ok('POST', '/api/folders', { name: '科技' });
  const { id: feed } = await ok('POST', '/api/feeds', { url: `${origin}/a.xml`, folderIds: [folder] });
  let state = await ok('GET', '/api/state');
  assert.equal(state.feeds[0].title, '測試');
  assert.equal(state.feeds[0].unread, 3, 'articles older than 30 days start as read');
  assert.deepEqual(await titles(`view=folder&id=${folder}`), ['文章 1', '文章 2', '文章 3', '文章 4']);

  const { items } = await ok('GET', `/api/articles?view=feed&id=${feed}&unread=1`);
  const [a1, a2, a3] = items;
  await ok('PATCH', `/api/articles/${a1.id}`, { read: true });
  assert.equal((await ok('GET', '/api/state')).counts.all, 2);

  await ok('PATCH', `/api/articles/${a2.id}`, { saved: true });
  const marked = await ok('POST', '/api/mark-read', { view: 'all' });
  assert.equal(marked.changed, 2);
  assert.deepEqual(await titles('view=saved'), ['文章 2'], 'mark all as read keeps the read-later list');
  await ok('POST', '/api/mark-read/undo', { stamp: marked.stamp });
  assert.equal((await ok('GET', '/api/state')).counts.all, 2, 'undo leaves the article read earlier alone');

  await ok('PATCH', `/api/articles/${a2.id}`, { trashed: true });
  await ok('PATCH', `/api/articles/${a3.id}`, { trashed: true });
  state = await ok('GET', '/api/state');
  assert.deepEqual([state.counts.saved, state.counts.trash, state.counts.all], [0, 2, 0]);
  assert.deepEqual(await titles('view=trash'), ['文章 3', '文章 2']);
  assert.deepEqual(await titles('view=search&q=文章'), ['文章 1', '文章 4']);

  await ok('PATCH', `/api/articles/${a2.id}`, { trashed: false });
  assert.deepEqual(await titles('view=saved'), ['文章 2'], 'restoring puts it back in read later');

  // The trashed article is still listed upstream, and arrives again under a new guid.
  pages['/a.xml'] = { body: rss(item(5) + item(3, 2) + item(3, 2).replace('g3', 'other-guid')), etag: '"v2"' };
  await app.refresher.refreshFeed(feed);
  assert.deepEqual(await titles(`view=feed&id=${feed}&unread=1`), ['文章 5', '文章 2']);
  await app.refresher.refreshFeed(feed);
  assert.equal(pages['/a.xml'].hits304, 1);

  await ok('DELETE', `/api/feeds/${feed}`);
  assert.deepEqual([await titles('view=saved'), await titles('view=trash')], [['文章 2'], ['文章 3']], 'kept after unsubscribing');
  const again = await ok('POST', '/api/feeds', { url: `${origin}/a.xml` });
  assert.deepEqual(await titles(`view=feed&id=${again.id}`), ['文章 5'], 'removed articles stay removed after resubscribing');
  await ok('DELETE', `/api/feeds/${again.id}`);
});

test('disabling a feed stops fetching; failures are reported and retried', async () => {
  pages['/b.xml'] = { body: rss(item(10, 200), '舊站') };
  const { id } = await ok('POST', '/api/feeds', { url: `${origin}/b.xml` });
  let feed = (await ok('GET', '/api/state')).feeds.find((f) => f.id === id);
  assert.ok(feed.latest_at < Date.now() - 199 * 86_400_000);
  await ok('POST', '/api/feeds/enabled', { ids: [id], enabled: false });
  pages['/b.xml'] = { status: 500 };
  await app.refresher.enqueueAll();
  feed = (await ok('GET', '/api/state')).feeds.find((f) => f.id === id);
  assert.deepEqual([feed.enabled, feed.error], [false, null]);
  await ok('POST', '/api/feeds/enabled', { ids: [id], enabled: true });
  await app.refresher.enqueue([]);
  feed = (await ok('GET', '/api/state')).feeds.find((f) => f.id === id);
  assert.equal(feed.error, 'HTTP 500');
  const due = app.db.get('SELECT next_fetch_at AS t FROM feeds WHERE id = ?', id).t;
  assert.ok(due <= Date.now() + 31 * 60_000);
  await ok('DELETE', `/api/feeds/${id}`);
});

test('import: JSON and OPML give the same feeds, twice is a no-op', async () => {
  const json = JSON.stringify([
    { title: 'A & B', xmlUrl: `${origin}/x.xml`, htmlUrl: 'http://a.test', category: '新聞' },
    { title: 'C', xmlUrl: `${origin}/y.xml`, category: '新聞' },
    { title: 'C', xmlUrl: `${origin}/y.xml`, category: '休閒' },
  ]);
  const opml = `<?xml version="1.0"?><opml version="1.0"><body><outline text="新聞" title="新聞">
    <outline type="rss" text="A &amp; B" title="A &amp; B" xmlUrl="${origin}/x.xml" htmlUrl="http://a.test"/>
    <outline type="rss" text="C" xmlUrl="${origin}/y.xml"/></outline>
    <outline text="休閒"><outline type="rss" text="C" xmlUrl="${origin}/y.xml"/></outline></body></opml>`;
  const pickFields = (r) => r.feeds.map((f) => [f.title, f.url, f.folders.toSorted().join()]).toSorted();
  assert.deepEqual(pickFields(readImport(json)), pickFields(readImport(opml)));
  assert.deepEqual((await ok('POST', '/api/import/preview', { text: json })).folders, [{ name: '新聞', count: 2 }, { name: '休閒', count: 1 }]);
  assert.equal((await ok('POST', '/api/import', { text: json })).newFeeds, 2);
  assert.equal((await ok('POST', '/api/import', { text: opml })).newFeeds, 0);
  const exported = await (await fetch(`${base}/api/export.opml`)).text();
  assert.deepEqual(pickFields(readImport(exported)), pickFields(readImport(json)));
  assert.equal((await call('POST', '/api/import', { text: 'hello' })).status, 400);
});

test('import: Chinese keys, enabled state and a read-later list', async () => {
  const text = JSON.stringify({
    訂閱來源: [{ 名稱: '甲', 'RSS 網址': 'http://f.test/1', 分類: '財經', 啟用狀態: '停用' }, { 名稱: '乙', 'RSS 網址': 'http://f.test/2', 分類: '財經', 啟用狀態: '啟用' }],
    稍後閱讀: [{ 標題: '存 1', 網址: 'http://site.test/s1', 來源: '甲' }, { 標題: '存 2', 網址: 'http://site.test/s2' }],
  });
  const { feeds, saved } = readImport(text);
  assert.deepEqual(feeds.map((f) => [f.title, f.enabled, f.folders]), [['甲', false, ['財經']], ['乙', true, ['財經']]]);
  assert.equal(saved.length, 2);
  app.store.importAll({ feeds: [], saved });
  app.store.importAll({ feeds: [], saved });
  assert.deepEqual((await titles('view=saved')).slice(0, 2), ['存 1', '存 2']);
});

test('parser: formats, encodings and hostile markup', async () => {
  const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><link href="/"/><entry><id>1</id><title type="html">a &amp;amp; b</title>
    <link rel="self" href="/self"/><link rel="alternate" href="/p/1"/><updated>2026-01-01T00:00:00Z</updated>
    <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>x <img src="i.png"/></p></div></content></entry></feed>`, 'http://h.test/feed');
  assert.deepEqual([atom.items[0].title, atom.items[0].url, atom.items[0].image], ['a & b', 'http://h.test/p/1', 'http://h.test/p/i.png']);

  const rdf = parseFeed(`<rdf:RDF><channel><title>R</title></channel><item rdf:about="http://r.test/1"><title>r1</title><link>http://r.test/1</link><dc:date>2026-01-01</dc:date></item></rdf:RDF>`, 'http://r.test');
  assert.equal(rdf.items[0].guid, 'http://r.test/1');
  assert.equal(parseFeed('{"version":"https://jsonfeed.org/version/1.1","items":[{"id":7,"content_text":"hi"}]}', 'http://j.test').items[0].guid, '7');
  assert.equal(parseFeed('<html><body>no</body></html>', 'http://h.test'), null);

  const evil = parseFeed(rss(item(1, 0, `<content:encoded><![CDATA[<p onclick="x()">ok<script>bad()</script><a href="javascript:bad()">l</a><code>&lt;div&gt;</code></p>]]></content:encoded>`)), 'http://site.test').items[0];
  assert.doesNotMatch(evil.content, /script|onclick/);
  assert.match(evil.content, /<code>&lt;div&gt;<\/code>/);

  const big5 = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="big5"?><rss><channel><title>'), Buffer.from([0xa4, 0xa4, 0xa4, 0xe5]), Buffer.from('</title></channel></rss>')]);
  pages['/big5'] = { body: big5, type: 'text/xml' };
  const { feeds } = await ok('POST', '/api/discover', { url: `${origin}/big5` });
  assert.equal(feeds[0].title, '中文');
});

test('discovery from a web page', async () => {
  pages['/page'] = { type: 'text/html', body: `<link rel="alternate" type="application/rss+xml" title="主站" href="/a.xml">` };
  assert.deepEqual((await ok('POST', '/api/discover', { url: `${origin}/page` })).feeds, [{ url: `${origin}/a.xml`, title: '主站' }]);
});

test('schedule', () => {
  const at = (h, m, d = 10) => new Date(2026, 0, d, h, m).getTime();
  assert.equal(nextRun(parseTimes('07:30'), at(6, 0)), at(7, 30));
  assert.equal(nextRun(parseTimes('07:30'), at(7, 30)), at(7, 30, 11));
  assert.equal(nextRun(parseTimes('07:30, 19:00'), at(12, 0)), at(19, 0));
  assert.throws(() => parseTimes('25:00'));
  assert.equal(app.refresher.nextRun() > Date.now(), true);
});

test('access control', async () => {
  assert.equal((await call('POST', '/api/refresh', {}, { 'x-feedhub': '' })).status, 403, 'cross-site requests cannot set the header');
  delete process.env.ALLOW_PRIVATE_FEEDS;
  const blocked = await call('POST', '/api/discover', { url: `${origin}/a.xml` });
  process.env.ALLOW_PRIVATE_FEEDS = '1';
  assert.equal(blocked.status, 502);
  assert.match(blocked.data.error, /內部網路/);

  const locked = createApp({ dbPath: ':memory:', password: 'pw' });
  const url = await listen(locked.server);
  const post = (password) => fetch(`${url}/api/login`, { method: 'POST', headers: { 'x-feedhub': '1' }, body: JSON.stringify({ password }) });
  assert.equal((await fetch(`${url}/api/state`)).status, 401);
  assert.equal((await fetch(`${url}/api/export.opml`)).status, 401);
  const cookie = (await post('pw')).headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${url}/api/state`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${url}/api/state`, { headers: { cookie: `${cookie}0` } })).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await post('no')).status, 401);
  assert.equal((await post('pw')).status, 429);
  locked.server.close();
});
