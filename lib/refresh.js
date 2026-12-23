import { FetchError, safeFetch } from './fetch.js';
import { decodeBody, findFeedLinks, parseFeed } from './parse.js';
import { nextRun, parseTimes } from './schedule.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
const CONCURRENCY = 8;
const RETRY = 30 * MINUTE;
const READ_ON_FIRST_FETCH = 30 * DAY;

export function createRefresher(db, { fetchTimes = '07:30', retentionDays = 90 } = {}) {
  const times = parseTimes(fetchTimes);
  const progress = { running: false, done: 0, total: 0 };
  let queue = [];
  let workers = null;

  function store(feed, parsed, res) {
    const now = Date.now();
    const first = !feed.last_ok_at;
    const dates = parsed.items.map((a) => a.published_at).filter(Boolean);
    let latest = dates.length ? Math.max(...dates) : null;
    db.tx(() => {
      if (!db.get('SELECT 1 FROM feeds WHERE id = ?', feed.id)) return; // unsubscribed while fetching
      for (const a of parsed.items) {
        const known = db.get('SELECT id FROM articles WHERE feed_id = ? AND guid = ?', feed.id, a.guid);
        if (known) {
          db.run('UPDATE articles SET url = ?, title = ?, author = ?, summary = ?, content = ?, image = ? WHERE id = ?',
            a.url, a.title, a.author, a.summary, a.content, a.image, known.id);
          continue;
        }
        // Removed by the user, possibly through another feed or an earlier subscription.
        if (a.url && db.get('SELECT 1 FROM articles WHERE url = ? AND trashed_at IS NOT NULL', a.url)) continue;
        const published = a.published_at ?? now;
        latest ??= now; // a feed without dates counts as updated when something new shows up
        // Already pruned articles that the feed still lists must not come back as unread.
        if (!first && published < now - retentionDays * DAY) continue;
        db.run(
          `INSERT INTO articles (feed_id, guid, url, title, author, summary, content, image, published_at, fetched_at, read_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          feed.id, a.guid, a.url, a.title, a.author, a.summary, a.content, a.image, published, now,
          first && published < now - READ_ON_FIRST_FETCH ? now : null);
      }
      db.run(
        `UPDATE feeds SET latest_at = ifnull(?, latest_at), etag = ?, last_modified = ?, last_ok_at = ?, next_fetch_at = ?, error = NULL, error_count = 0,
           title = CASE WHEN title = url AND ? <> '' THEN ? ELSE title END, site_url = ifnull(site_url, ?) WHERE id = ?`,
        latest, res.headers.get('etag'), res.headers.get('last-modified'), now, nextRun(times, now),
        parsed.title, parsed.title, parsed.site_url, feed.id);
    });
  }

  async function refreshFeed(id) {
    const feed = db.get('SELECT * FROM feeds WHERE id = ?', id);
    if (!feed) return;
    try {
      const headers = {};
      if (feed.etag) headers['if-none-match'] = feed.etag;
      if (feed.last_modified) headers['if-modified-since'] = feed.last_modified;
      const res = await safeFetch(feed.url, headers);
      if (res.status === 304) {
        db.run('UPDATE feeds SET last_ok_at = ?, next_fetch_at = ?, error = NULL, error_count = 0 WHERE id = ?', Date.now(), nextRun(times, Date.now()), id);
        return;
      }
      const parsed = parseFeed(decodeBody(res.body, res.headers.get('content-type') ?? ''), res.url);
      if (!parsed) throw new FetchError('回應不是 RSS / Atom / JSON Feed');
      store(feed, parsed, res);
    } catch (e) {
      if (!(e instanceof FetchError)) console.error(`feed ${id}:`, e);
      // Retry after 30 min, 1 h, 2 h ... but no later than the next scheduled fetch.
      const retryAt = Math.min(Date.now() + RETRY * 2 ** Math.min(feed.error_count, 10), nextRun(times, Date.now()));
      db.run('UPDATE feeds SET error = ?, error_count = error_count + 1, next_fetch_at = ? WHERE id = ?', e.message, retryAt, id);
    }
  }

  function enqueue(ids) {
    const fresh = ids.filter((id) => !queue.includes(id));
    if (!workers) Object.assign(progress, { running: true, done: 0, total: 0 });
    queue.push(...fresh);
    progress.total += fresh.length;
    workers ??= Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) {
        await refreshFeed(queue.shift());
        progress.done++;
      }
    })).finally(() => {
      workers = null;
      progress.running = false;
    });
    return workers;
  }

  function prune() {
    const cutoff = Date.now() - retentionDays * DAY;
    // Trashed rows stay: they can be restored, and they stop the article from being imported again.
    db.run('DELETE FROM articles WHERE fetched_at < ? AND published_at < ? AND saved_at IS NULL AND trashed_at IS NULL', cutoff, cutoff);
  }

  return {
    progress,
    nextRun: () => nextRun(times, Date.now()),
    refreshFeed,
    enqueue,
    prune,
    enqueueAll: () => enqueue(db.all('SELECT id FROM feeds WHERE enabled = 1').map((f) => f.id)),
    start() {
      const tick = () => {
        const due = db.all('SELECT id FROM feeds WHERE enabled = 1 AND next_fetch_at <= ? ORDER BY next_fetch_at', Date.now()).map((f) => f.id);
        if (due.length) enqueue(due);
      };
      tick();
      prune();
      const timers = [setInterval(tick, MINUTE), setInterval(prune, DAY)];
      return () => timers.forEach(clearInterval);
    },
  };
}

/** Feeds reachable from what the user typed: the URL itself, the page's <link> tags, or common paths. */
export async function discover(input) {
  const address = /^https?:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`;
  const res = await safeFetch(address);
  const body = decodeBody(res.body, res.headers.get('content-type') ?? '');
  const direct = parseFeed(body, res.url);
  if (direct) return [{ url: address, title: direct.title || address, siteUrl: direct.site_url }];
  const links = findFeedLinks(body, res.url);
  if (links.length) return links;
  const guesses = ['feed', 'rss', 'rss.xml', 'atom.xml', 'feed.xml', 'index.xml'].map((p) => new URL(`/${p}`, res.url).href);
  const tried = await Promise.all(guesses.map(async (url) => {
    try {
      const r = await safeFetch(url);
      const feed = parseFeed(decodeBody(r.body, r.headers.get('content-type') ?? ''), r.url);
      return feed && { url, title: feed.title || url, siteUrl: feed.site_url };
    } catch {
      return null;
    }
  }));
  return tried.filter(Boolean).slice(0, 1);
}
