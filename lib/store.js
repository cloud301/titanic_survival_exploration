const DAY = 86_400_000;
const PAGE = 40;

const LIST_COLUMNS = `a.id, a.feed_id, a.url, a.title, a.author, a.summary, a.image, a.published_at,
  a.read_at, a.saved_at, a.trashed_at, coalesce(f.title, a.origin_title) AS source`;

export class UserError extends Error {}

export function createStore(db) {
  function cleanName(value) {
    const v = String(value ?? '').trim();
    if (!v) throw new UserError('名稱不可空白');
    return v.slice(0, 200);
  }

  function ensureFolder(value) {
    const name = cleanName(value);
    db.run('INSERT OR IGNORE INTO folders (name) VALUES (?)', name);
    return db.get('SELECT id FROM folders WHERE name = ?', name).id;
  }

  /** An existing subscription keeps its title and enabled state; new folders are added to it. */
  function addFeed({ url, title, siteUrl, folders = [], folderIds, enabled = true }) {
    return db.tx(() => {
      const existing = db.get('SELECT id FROM feeds WHERE url = ?', url);
      const id = existing?.id ?? Number(
        db.run('INSERT INTO feeds (url, title, site_url, enabled, created_at) VALUES (?, ?, ?, ?, ?)',
          url, title || url, siteUrl ?? null, enabled ? 1 : 0, Date.now()).lastInsertRowid,
      );
      for (const folderId of folderIds ?? folders.map(ensureFolder)) {
        db.run('INSERT OR IGNORE INTO feed_folders VALUES (?, ?)', id, folderId);
      }
      return { id, created: !existing };
    });
  }

  function listFeeds() {
    const membership = new Map();
    for (const r of db.all('SELECT feed_id, folder_id FROM feed_folders')) {
      membership.set(r.feed_id, [...(membership.get(r.feed_id) ?? []), r.folder_id]);
    }
    return db
      .all(`SELECT id, url, title, site_url, enabled, error, error_count, last_ok_at, latest_at,
              (SELECT count(*) FROM articles WHERE feed_id = feeds.id AND read_at IS NULL AND trashed_at IS NULL) AS unread
            FROM feeds ORDER BY title COLLATE NOCASE`)
      .map((f) => ({ ...f, enabled: Boolean(f.enabled), folder_ids: membership.get(f.id) ?? [] }));
  }

  const listFolders = () => db.all('SELECT id, name FROM folders ORDER BY name COLLATE NOCASE');

  function state() {
    const count = (where, ...p) => db.get(`SELECT count(*) AS n FROM articles WHERE ${where}`, ...p).n;
    const unread = 'feed_id IS NOT NULL AND read_at IS NULL AND trashed_at IS NULL';
    return {
      folders: listFolders(),
      feeds: listFeeds(),
      counts: {
        all: count(unread),
        today: count(`${unread} AND published_at >= ?`, Date.now() - DAY),
        saved: count('saved_at IS NOT NULL AND trashed_at IS NULL'),
        trash: count('trashed_at IS NOT NULL'),
      },
      maxId: db.get('SELECT ifnull(max(id), 0) AS n FROM articles').n,
    };
  }

  /** SQL condition, parameters and sort column for a sidebar view. Folder 0 is "uncategorised". */
  function scope(view, id) {
    const live = 'a.trashed_at IS NULL AND ';
    switch (view) {
      case 'trash': return { where: 'a.trashed_at IS NOT NULL', params: [], key: 'a.trashed_at' };
      case 'saved': return { where: `${live}a.saved_at IS NOT NULL`, params: [], key: 'a.saved_at' };
      case 'today': return { where: `${live}a.feed_id IS NOT NULL AND a.published_at >= ?`, params: [Date.now() - DAY], key: 'a.published_at' };
      case 'feed': return { where: `${live}a.feed_id = ?`, params: [id], key: 'a.published_at' };
      case 'folder': return id
        ? { where: `${live}a.feed_id IN (SELECT feed_id FROM feed_folders WHERE folder_id = ?)`, params: [id], key: 'a.published_at' }
        : { where: `${live}a.feed_id IN (SELECT id FROM feeds WHERE id NOT IN (SELECT feed_id FROM feed_folders))`, params: [], key: 'a.published_at' };
      case 'search': return { where: `${live}1`, params: [], key: 'a.published_at' }; // also saved articles without a feed
      default: return { where: `${live}a.feed_id IS NOT NULL`, params: [], key: 'a.published_at' };
    }
  }

  function listArticles({ view, id, unread, q, cursor }) {
    const s = scope(view, id);
    const where = [`(${s.where})`];
    const params = [...s.params];
    if (unread) where.push('a.read_at IS NULL');
    for (const word of (q ?? '').split(/\s+/).filter(Boolean)) {
      const like = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
      where.push(`(a.title LIKE ? ESCAPE '\\' OR a.summary LIKE ? ESCAPE '\\' OR coalesce(f.title, a.origin_title) LIKE ? ESCAPE '\\')`);
      params.push(like, like, like);
    }
    if (cursor) {
      const [key, lastId] = cursor.split('_').map(Number);
      where.push(`(${s.key}, a.id) < (?, ?)`);
      params.push(key, lastId);
    }
    const rows = db.all(
      `SELECT ${LIST_COLUMNS}, ${s.key} AS sort_key FROM articles a LEFT JOIN feeds f ON f.id = a.feed_id
       WHERE ${where.join(' AND ')} ORDER BY sort_key DESC, a.id DESC LIMIT ${PAGE + 1}`, ...params);
    const items = rows.slice(0, PAGE);
    const last = items.at(-1);
    return { items, next: rows.length > PAGE ? `${last.sort_key}_${last.id}` : null };
  }

  const getArticle = (id) =>
    db.get(`SELECT ${LIST_COLUMNS}, a.content FROM articles a LEFT JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?`, id);

  /** Trashing leaves read_at and saved_at alone, so restoring puts the article back where it was. */
  function updateArticle(id, changes) {
    for (const [field, column] of [['read', 'read_at'], ['saved', 'saved_at'], ['trashed', 'trashed_at']]) {
      if (changes[field] !== undefined) db.run(`UPDATE articles SET ${column} = ? WHERE id = ?`, changes[field] ? Date.now() : null, id);
    }
  }

  /** Never touches saved_at. maxId keeps articles that arrived after the page was loaded unread. */
  function markRead({ view, id, maxId }) {
    const s = scope(view, id);
    const last = db.get('SELECT ifnull(max(read_at), 0) AS n FROM articles').n;
    const stamp = Math.max(Date.now(), last + 1); // unique, so undo reverts exactly this batch
    const { changes } = db.run(
      `UPDATE articles SET read_at = ? WHERE id IN (SELECT a.id FROM articles a WHERE (${s.where}) AND a.read_at IS NULL AND a.id <= ?)`,
      stamp, ...s.params, maxId ?? Number.MAX_SAFE_INTEGER);
    return { changed: Number(changes), stamp };
  }

  /** Saved and trashed articles outlive their feed; everything else goes with it. */
  function deleteFeed(id) {
    db.tx(() => {
      const feed = db.get('SELECT title FROM feeds WHERE id = ?', id);
      if (!feed) return;
      db.run('DELETE FROM articles WHERE feed_id = ? AND saved_at IS NULL AND trashed_at IS NULL', id);
      // The guid index treats all feedless articles as one group, so make kept guids unique first.
      db.run(`UPDATE articles SET origin_title = ?, guid = 'kept:' || id || ':' || guid, feed_id = NULL WHERE feed_id = ?`, feed.title, id);
      db.run('DELETE FROM feeds WHERE id = ?', id);
    });
  }

  function importSaved(rows) {
    const now = Date.now();
    let created = 0;
    rows.forEach((row, index) => {
      const savedAt = row.saved_at ?? now - index; // keeps the order of the file
      const known = db.get('SELECT id FROM articles WHERE url = ? LIMIT 1', row.url);
      if (known) {
        db.run('UPDATE articles SET saved_at = ifnull(saved_at, ?) WHERE id = ?', savedAt, known.id);
        return;
      }
      db.run(
        `INSERT INTO articles (guid, url, title, author, summary, content, image, origin_title, published_at, fetched_at, saved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `import:${row.url}`, row.url, row.title, row.author, row.summary, row.content, row.image, row.origin_title,
        row.published_at ?? savedAt, now, savedAt);
      created++;
    });
    return created;
  }

  return {
    state, listFeeds, listFolders, addFeed, deleteFeed, listArticles, getArticle, updateArticle, markRead,
    undoMarkRead: (stamp) => db.run('UPDATE articles SET read_at = NULL WHERE read_at = ?', stamp),
    updateFeed(id, { title, folderIds }) {
      db.tx(() => {
        if (title !== undefined) db.run('UPDATE feeds SET title = ? WHERE id = ?', cleanName(title), id);
        if (folderIds) {
          db.run('DELETE FROM feed_folders WHERE feed_id = ?', id);
          for (const folderId of folderIds) db.run('INSERT OR IGNORE INTO feed_folders VALUES (?, ?)', id, folderId);
        }
      });
    },
    setEnabled(ids, enabled) {
      // Re-enabled feeds are due immediately.
      db.tx(() => ids.forEach((id) => db.run('UPDATE feeds SET enabled = ?, next_fetch_at = 0, error_count = 0 WHERE id = ?', enabled ? 1 : 0, id)));
    },
    importAll({ feeds, saved }) {
      return db.tx(() => {
        const newFeeds = feeds.filter((f) => addFeed(f).created).length;
        const newSaved = importSaved(saved);
        return { feeds: feeds.length, newFeeds, saved: saved.length, newSaved };
      });
    },
    createFolder: ensureFolder,
    renameFolder(id, value) {
      const name = cleanName(value);
      const clash = db.get('SELECT id FROM folders WHERE name = ?', name);
      if (clash && clash.id !== id) throw new UserError('已經有同名的分類');
      db.run('UPDATE folders SET name = ? WHERE id = ?', name, id);
    },
    deleteFolder: (id) => db.run('DELETE FROM folders WHERE id = ?', id),
  };
}
