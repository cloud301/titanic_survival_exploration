import { escapeUTF8 } from 'entities';
import { attr, list, plain, xml } from './parse.js';

/** Flattens an OPML document to [{ url, title, siteUrl, folders: [] }], one row per feed URL. */
export function parseOpml(source) {
  let body;
  try {
    body = xml.parse(source.replace(/^[\uFEFF\s]+/, '')).opml?.body;
  } catch {
    body = null;
  }
  if (body == null) throw new Error('這不是有效的 OPML 檔');
  const feeds = new Map();
  const walk = (nodes, path) => {
    for (const node of list(nodes)) {
      const title = plain(attr(node, 'title') || attr(node, 'text') || '');
      const url = attr(node, 'xmlUrl');
      if (url) {
        if (!/^https?:\/\//i.test(url)) continue;
        const feed = feeds.get(url) ?? { url, title: title || url, siteUrl: attr(node, 'htmlUrl') || null, folders: [] };
        // Same rule as Feedly: nested folders collapse into "A – B".
        const folder = path.join(' – ');
        if (folder && !feed.folders.includes(folder)) feed.folders.push(folder);
        feeds.set(url, feed);
      }
      if (node?.outline) walk(node.outline, url || !title ? path : [...path, title]);
    }
  };
  walk(body?.outline, []);
  return [...feeds.values()];
}

export function buildOpml(folders, feeds) {
  const line = (f, pad) =>
    `${pad}<outline type="rss" text="${escapeUTF8(f.title)}" title="${escapeUTF8(f.title)}" xmlUrl="${escapeUTF8(f.url)}"${f.site_url ? ` htmlUrl="${escapeUTF8(f.site_url)}"` : ''}/>`;
  const out = [];
  for (const folder of folders) {
    const inside = feeds.filter((f) => f.folder_ids.includes(folder.id));
    if (!inside.length) continue;
    const name = escapeUTF8(folder.name);
    out.push(`    <outline text="${name}" title="${name}">`, ...inside.map((f) => line(f, '      ')), '    </outline>');
  }
  out.push(...feeds.filter((f) => !f.folder_ids.length).map((f) => line(f, '    ')));
  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0">
  <head><title>FeedHub subscriptions</title></head>
  <body>
${out.join('\n')}
  </body>
</opml>
`;
}
