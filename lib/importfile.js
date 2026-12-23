import { parseOpml } from './opml.js';
import { makeArticle } from './parse.js';

// The JSON layout is not a fixed standard, so fields are matched by any of these names
// (compared lower-case, without spaces, "_" and "-").
const KEYS = {
  feedUrl: ['rssurl', 'rss', 'feedurl', 'feed', 'xmlurl', 'rss網址', 'rss連結', 'rss位址'],
  url: ['url', 'link', 'href', 'canonicalurl', '網址', '連結', '文章網址', '文章連結'],
  title: ['title', 'name', 'feedname', '名稱', '標題', '來源名稱', '文章標題'],
  site: ['siteurl', 'htmlurl', 'website', 'homepage', '網站', '網站網址'],
  category: ['category', 'categories', 'folder', 'folders', 'group', 'categoryid', 'folderid', 'tag', '分類', '類別', '資料夾'],
  enabled: ['enabled', 'active', 'isenabled', 'isactive', 'status', 'state', '啟用', '啟用狀態', '狀態'],
  disabled: ['disabled', 'isdisabled', '停用', '已停用'],
  source: ['source', 'sourcename', 'feedtitle', 'origin', '來源'],
  summary: ['summary', 'description', 'excerpt', 'content', '摘要', '描述'],
  image: ['image', 'thumbnail', 'imageurl', 'img', '縮圖', '圖片'],
  author: ['author', '作者'],
  published: ['published', 'publishedat', 'pubdate', 'date', '發布時間', '發佈時間', '日期', '時間'],
  savedAt: ['savedat', 'addedat', 'saveddate', 'actiontimestamp', '儲存時間', '加入時間'],
};
const SAVED_LIST = /sav|later|bookmark|readinglist|稍後|待讀|收藏/;
const CONTAINER = /^(feeds?|subscriptions?|sources?|data|items|list|categories|folders|groups|rss|opml|訂閱.*|來源.*|分類|資料夾)$/;
const OFF = /^(false|0|no|n|off|disabled?|inactive|paused|stopped|停用.*|已停用|否|未啟用|關閉)$/i;

const norm = (key) => String(key).toLowerCase().replace(/[\s_-]/g, '');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function pick(row, field) {
  for (const [key, value] of Object.entries(row)) {
    if (value != null && value !== '' && KEYS[field].includes(norm(key))) return value;
  }
  return undefined;
}

const str = (v) => (isObject(v) ? str(pick(v, 'title') ?? v.content ?? '') : v == null ? '' : String(v).trim());

function webUrl(value) {
  const url = str(value).replace(/^feed\//, '');
  return /^https?:\/\/\S+$/i.test(url) ? url : null;
}

function toIso(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return new Date(n < 1e11 ? n * 1000 : n).toISOString();
}

function toSaved(row) {
  const url = webUrl(pick(row, 'url')) ?? webUrl(row.canonical?.[0]?.href) ?? webUrl(row.alternate?.[0]?.href) ?? webUrl(row.originId);
  if (!url) return null;
  const article = makeArticle({
    url, title: str(pick(row, 'title')) || url, author: str(pick(row, 'author')), html: str(pick(row, 'summary')),
    image: str(pick(row, 'image')), date: toIso(pick(row, 'published')),
  });
  const savedAt = Date.parse(toIso(pick(row, 'savedAt')) ?? '');
  return {
    ...article,
    origin_title: str(pick(row, 'source')) || new URL(url).hostname.replace(/^www\./, ''),
    saved_at: Number.isNaN(savedAt) ? null : savedAt,
  };
}

function readJson(data) {
  const feeds = [];
  const saved = [];
  const categoryNames = new Map(); // id -> name, when feeds refer to categories by id

  function readRow(row, inSaved, category) {
    if (typeof row === 'string') row = { url: row };
    if (!isObject(row)) return;
    if (inSaved) {
      const article = toSaved(row);
      if (article) saved.push(article);
      return;
    }
    const url = webUrl(pick(row, 'feedUrl')) ?? webUrl(pick(row, 'url')) ?? webUrl(row.id);
    const title = str(pick(row, 'title'));
    if (!url) {
      if (row.id != null && title) categoryNames.set(String(row.id), title);
      for (const [key, value] of Object.entries(row)) {
        if (Array.isArray(value)) walk(value, key, title || category);
      }
      return;
    }
    const own = pick(row, 'category');
    const folders = (Array.isArray(own) ? own : [own ?? category]).map(str).filter(Boolean);
    const off = OFF.test(str(pick(row, 'enabled'))) || (pick(row, 'disabled') !== undefined && !OFF.test(str(pick(row, 'disabled'))));
    feeds.push({ url, title: title || url, siteUrl: webUrl(pick(row, 'site')), folders, enabled: !off });
  }

  function walk(value, key, category) {
    const name = norm(key);
    if (Array.isArray(value)) {
      for (const row of value) readRow(row, SAVED_LIST.test(name), category);
    } else if (isObject(value)) {
      for (const [childKey, child] of Object.entries(value)) {
        if (typeof child !== 'object') continue;
        const childName = norm(childKey);
        const isLabel = Array.isArray(child) && !CONTAINER.test(childName) && !SAVED_LIST.test(childName);
        walk(child, SAVED_LIST.test(name) ? key : childKey, isLabel && category === undefined ? childKey : category);
      }
    }
  }
  walk(data, 'feeds', undefined);
  for (const feed of feeds) feed.folders = feed.folders.map((f) => categoryNames.get(f) ?? f);
  return { feeds, saved };
}

/** The same feed may be listed once per category; keep every category. */
function mergeByUrl(rows) {
  const byUrl = new Map();
  for (const row of rows) {
    const known = byUrl.get(row.url);
    if (known?.folders) known.folders = [...new Set([...known.folders, ...row.folders])];
    else if (!known) byUrl.set(row.url, row);
  }
  return [...byUrl.values()];
}

/** Reads the JSON export or an OPML file. Returns { feeds, saved }. Throws with a user-facing message. */
export function readImport(source) {
  const src = source.replace(/^[\uFEFF\s]+/, '');
  let result;
  if (/^[[{]/.test(src)) {
    let data;
    try {
      data = JSON.parse(src);
    } catch (e) {
      throw new Error(`JSON 格式不正確：${e.message}`);
    }
    result = readJson(data);
  } else {
    result = { feeds: parseOpml(src), saved: [] };
  }
  const out = { feeds: mergeByUrl(result.feeds), saved: mergeByUrl(result.saved) };
  if (!out.feeds.length && !out.saved.length) throw new Error('檔案裡找不到任何訂閱來源或稍後閱讀文章');
  return out;
}

export function summarize({ feeds, saved }) {
  const folders = new Map();
  for (const f of feeds) for (const name of f.folders.length ? f.folders : ['未分類']) folders.set(name, (folders.get(name) ?? 0) + 1);
  return {
    feeds: feeds.length,
    disabled: feeds.filter((f) => f.enabled === false).length,
    saved: saved.length,
    folders: [...folders].map(([name, count]) => ({ name, count })),
    sampleFeeds: feeds.slice(0, 3).map(({ title, url }) => ({ title, url })),
    sampleSaved: saved.slice(0, 3).map(({ title, url }) => ({ title, url })),
  };
}
