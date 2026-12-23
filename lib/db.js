import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS feeds (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  site_url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  latest_at INTEGER,
  etag TEXT,
  last_modified TEXT,
  last_ok_at INTEGER,
  next_fetch_at INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  error_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS feed_folders (
  feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  PRIMARY KEY (feed_id, folder_id)
);
-- feed_id is NULL for saved or trashed articles without a subscription.
CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_id INTEGER REFERENCES feeds(id) ON DELETE SET NULL,
  guid TEXT NOT NULL,
  url TEXT,
  title TEXT NOT NULL,
  author TEXT,
  summary TEXT,
  content TEXT,
  image TEXT,
  origin_title TEXT,
  published_at INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  read_at INTEGER,
  saved_at INTEGER,
  trashed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS articles_guid ON articles (ifnull(feed_id, 0), guid);
CREATE INDEX IF NOT EXISTS articles_url ON articles (url);
CREATE INDEX IF NOT EXISTS articles_published ON articles (published_at);
CREATE INDEX IF NOT EXISTS articles_unread ON articles (feed_id) WHERE read_at IS NULL AND trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS articles_saved ON articles (saved_at) WHERE saved_at IS NOT NULL;
`;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
  raw.exec(SCHEMA);
  const cache = new Map();
  const stmt = (sql) => {
    if (!cache.has(sql)) cache.set(sql, raw.prepare(sql));
    return cache.get(sql);
  };
  let depth = 0;
  return {
    all: (sql, ...p) => stmt(sql).all(...p),
    get: (sql, ...p) => stmt(sql).get(...p),
    run: (sql, ...p) => stmt(sql).run(...p),
    // Callers must not await inside fn: everything shares one connection.
    tx(fn) {
      if (depth) return fn();
      raw.exec('BEGIN IMMEDIATE');
      depth++;
      try {
        const out = fn();
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      } finally {
        depth--;
      }
    },
    close: () => raw.close(),
  };
}
