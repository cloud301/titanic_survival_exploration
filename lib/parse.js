import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import sanitizeHtml from 'sanitize-html';
import { decodeHTML, decodeXML } from 'entities';

// Entities are decoded here rather than by the parser: CDATA must stay undecoded
// (otherwise "&lt;div&gt;" in a code sample turns into markup), and DOCTYPE entities are never expanded.
export const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  textNodeName: '#text',
  cdataPropName: '#cdata',
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
});

export const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
export const attr = (node, name) => {
  const v = node?.[`@${name}`];
  return v == null ? undefined : decodeXML(String(v)).trim();
};

function text(node) {
  if (node == null) return '';
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node !== 'object') return decodeXML(String(node)).trim();
  return (decodeXML(list(node['#text']).join('')) + list(node['#cdata']).join('')).trim();
}

export function decodeBody(buffer, contentType = '') {
  const head = buffer.subarray(0, 1024).toString('latin1');
  const charset =
    /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ||
    /<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(head)?.[1] ||
    /<meta[^>]*charset=["']?([\w-]+)/i.exec(head)?.[1] ||
    'utf-8';
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder().decode(buffer);
  }
}

export function resolveUrl(href, base) {
  if (!href) return null;
  try {
    const u = new URL(href.trim(), base || undefined);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

const INLINE_TAGS = /<\/?(?:a|b|i|u|em|strong|span|font|br|p|code|sub|sup|img|small|mark)\b[^>]*>/gi;
export const plain = (html) => decodeHTML(html.replace(INLINE_TAGS, '')).replace(/\s+/g, ' ').trim();

const EMBEDS = ['www.youtube.com', 'www.youtube-nocookie.com', 'player.vimeo.com'];

export function cleanHtml(html, base) {
  if (!html) return '';
  return sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'iframe', 'video', 'audio', 'source', 'del', 'ins', 'picture']),
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'title', 'width', 'height', 'loading', 'referrerpolicy'],
      iframe: ['src', 'allowfullscreen', 'loading'],
      video: ['src', 'poster', 'controls'],
      audio: ['src', 'controls'],
      source: ['src', 'type'],
      td: ['colspan', 'rowspan'],
      th: ['colspan', 'rowspan'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedIframeHostnames: EMBEDS,
    transformTags: {
      a: (tagName, a) => ({
        tagName,
        attribs: {
          ...(a.href && { href: a.href.startsWith('mailto:') ? a.href : resolveUrl(a.href, base) ?? '' }),
          target: '_blank',
          rel: 'noopener noreferrer',
        },
      }),
      img: (tagName, a) => ({
        tagName,
        attribs: {
          ...a,
          src: resolveUrl(a['data-src'] || a['data-original'] || a.src, base) ?? '',
          loading: 'lazy',
          referrerpolicy: 'no-referrer',
        },
      }),
      video: (tagName, a) => ({ tagName, attribs: { ...a, src: resolveUrl(a.src, base) ?? '', controls: '' } }),
      audio: (tagName, a) => ({ tagName, attribs: { ...a, src: resolveUrl(a.src, base) ?? '', controls: '' } }),
      source: (tagName, a) => ({ tagName, attribs: { ...a, src: resolveUrl(a.src, base) ?? '' } }),
    },
    // Tracking pixels and images whose source could not be resolved.
    exclusiveFilter: (f) => f.tag === 'img' && (!f.attribs.src || f.attribs.width === '1' || f.attribs.height === '1'),
  });
}

function toText(html) {
  const spaced = html.replace(/<(?:br|\/p|\/div|\/li|\/h\d|\/td)\b[^>]*>/gi, ' $&');
  return decodeHTML(sanitizeHtml(spaced, { allowedTags: [], allowedAttributes: {} })).replace(/\s+/g, ' ').trim();
}

function parseDate(value) {
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : Math.min(t, Date.now());
}

export function makeArticle({ guid, url, title, author, html, summaryHtml, image, date, base }) {
  const link = resolveUrl(url, base);
  const content = cleanHtml(html || summaryHtml, link || base);
  const summary = toText(summaryHtml || html || '').slice(0, 400);
  const firstImage = /<img[^>]+src="([^"]+)"/.exec(content)?.[1];
  return {
    guid: guid || link || createHash('sha1').update(`${title}|${date}|${summary}`).digest('hex'),
    url: link,
    title: plain(title || '') || summary.slice(0, 80) || '（無標題）',
    author: plain(author || '') || null,
    summary,
    content,
    image: resolveUrl(image, link || base) || (firstImage ? decodeXML(firstImage) : null),
    published_at: parseDate(date),
  };
}

function mediaImage(item) {
  const group = list(item['media:group'])[0] ?? {};
  for (const node of [
    ...list(item['media:thumbnail']), ...list(group['media:thumbnail']),
    ...list(item['media:content']), ...list(group['media:content']), ...list(item.enclosure),
  ]) {
    const url = attr(node, 'url');
    const type = attr(node, 'type') || attr(node, 'medium') || '';
    if (url && (type.startsWith('image') || (!type && /\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(url)))) return url;
  }
  const thumb = list(item['media:thumbnail'])[0] ?? list(group['media:thumbnail'])[0];
  return attr(thumb, 'url') || attr(item['itunes:image'], 'href');
}

function audioPlayer(item) {
  const audio = list(item.enclosure).find((e) => attr(e, 'url') && attr(e, 'type')?.startsWith('audio'));
  return audio ? `<audio src="${attr(audio, 'url').replace(/"/g, '%22')}"></audio>` : '';
}

function parseRss(channel, items, base) {
  const site = resolveUrl(list(channel.link).map(text).find(Boolean), base);
  return {
    title: plain(text(channel.title)),
    site_url: site,
    items: items.map((i) => {
      const guid = text(i.guid) || attr(i, 'rdf:about');
      const permalink = attr(list(i.guid)[0], 'isPermaLink') !== 'false' && /^https?:/.test(guid) ? guid : '';
      const summaryHtml = text(i.description);
      return makeArticle({
        guid,
        url: list(i.link).map(text).find(Boolean) || permalink,
        title: text(i.title),
        author: text(i['dc:creator']) || text(i.author),
        html: audioPlayer(i) + (text(i['content:encoded']) || summaryHtml),
        summaryHtml,
        image: mediaImage(i),
        date: text(i.pubDate) || text(i['dc:date']) || text(i.published),
        base: site || base,
      });
    }),
  };
}

function atomLink(node) {
  const links = list(node.link);
  return attr(links.find((l) => (attr(l, 'rel') ?? 'alternate') === 'alternate') ?? links[0], 'href');
}

function parseAtom(feed, base) {
  const site = resolveUrl(atomLink(feed), base);
  return {
    title: plain(text(feed.title)),
    site_url: site,
    items: list(feed.entry).map((e) => {
      const group = list(e['media:group'])[0];
      const description = text(group?.['media:description']).replace(/</g, '&lt;').replace(/\n/g, '<br>');
      const video = text(e['yt:videoId']);
      const player = video ? `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(video)}" allowfullscreen></iframe>` : '';
      return makeArticle({
        guid: text(e.id),
        url: atomLink(e),
        title: text(e.title),
        author: list(e.author).map((a) => text(a.name)).filter(Boolean).join(', '),
        html: player + (text(e.content) || text(e.summary) || description),
        summaryHtml: text(e.summary) || text(e.content) || description,
        image: mediaImage(e),
        date: text(e.published) || text(e.updated),
        base: site || base,
      });
    }),
  };
}

function parseJsonFeed(feed, base) {
  const site = resolveUrl(feed.home_page_url, base);
  return {
    title: feed.title || '',
    site_url: site,
    items: list(feed.items).map((i) =>
      makeArticle({
        guid: i.id != null ? String(i.id) : '',
        url: i.url || i.external_url,
        title: i.title,
        author: list(i.authors ?? i.author).map((a) => a?.name).filter(Boolean).join(', '),
        html: i.content_html || (i.content_text || '').replace(/</g, '&lt;'),
        summaryHtml: i.summary || i.content_html || i.content_text,
        image: i.image || i.banner_image,
        date: i.date_published,
        base: site || base,
      })),
  };
}

/** Returns { title, site_url, items } or null when the document is not a feed. */
export function parseFeed(source, base) {
  const src = source.replace(/^[\uFEFF\s]+/, '');
  if (src.startsWith('{')) {
    try {
      const json = JSON.parse(src);
      return /jsonfeed\.org/.test(json.version) ? parseJsonFeed(json, base) : null;
    } catch {
      return null;
    }
  }
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(src.slice(0, 5000))) return null;
  // Atom xhtml bodies are nested elements; turn them into text before parsing.
  const flat = src.replace(
    /<(content|summary|title)\b([^>]*\btype=["']xhtml["'][^>]*)>([\s\S]*?)<\/\1>/g,
    (_, tag, attrs, body) => `<${tag}${attrs}><![CDATA[${body.replaceAll(']]>', '')}]]></${tag}>`,
  );
  let doc;
  try {
    doc = xml.parse(flat);
  } catch {
    return null;
  }
  if (doc.rss?.channel) {
    const channel = list(doc.rss.channel)[0];
    return parseRss(channel, list(channel.item), base);
  }
  if (doc['rdf:RDF']) return parseRss(doc['rdf:RDF'].channel ?? {}, list(doc['rdf:RDF'].item), base);
  if (doc.feed) return parseAtom(doc.feed, base);
  return null;
}

/** Feed links advertised by an HTML page. */
export function findFeedLinks(html, base) {
  const found = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const get = (n) => {
      const m = new RegExp(`\\b${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
      return m ? decodeHTML(m[1] ?? m[2] ?? m[3]) : '';
    };
    if (!/\balternate\b/i.test(get('rel')) || !/(rss|atom|feed)\+(xml|json)/i.test(get('type'))) continue;
    const url = resolveUrl(get('href'), base);
    if (url && !found.some((f) => f.url === url)) found.push({ url, title: get('title') || url });
  }
  return found;
}
