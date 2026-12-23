import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  blocked.addSubnet(net, bits, 'ipv6');
}

export class FetchError extends Error {}

function isPrivate(ip) {
  return blocked.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

// A feed (or a redirect from one) must not make the server read the LAN or cloud metadata.
async function assertPublic(url) {
  if (process.env.ALLOW_PRIVATE_FEEDS === '1') return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      return; // unresolvable here: fetch() fails by itself, or an outbound proxy resolves it
    }
  }
  if (addresses.some(isPrivate)) {
    throw new FetchError('拒絕連線到內部網路位址（要訂閱內網來源請設 ALLOW_PRIVATE_FEEDS=1）');
  }
}

async function readBody(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new FetchError('內容超過 10 MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function request(url, headers, timeout) {
  if (!/^https?:$/.test(url.protocol)) throw new FetchError('只支援 http / https');
  await assertPublic(url);
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; FeedHub/1.0; self-hosted RSS reader)',
        accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, text/html;q=0.8, */*;q=0.5',
        ...headers,
      },
    });
    const location = [301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location');
    if (location) {
      await res.body?.cancel();
      return { redirect: new URL(location, url) };
    }
    if (res.status === 304) return { status: 304, url: url.href, headers: res.headers };
    if (!res.ok) {
      await res.body?.cancel();
      throw new FetchError(`HTTP ${res.status}`);
    }
    return { status: res.status, url: url.href, headers: res.headers, body: await readBody(res) };
  } catch (e) {
    if (e instanceof FetchError) throw e;
    if (e.name === 'TimeoutError') throw new FetchError('連線逾時');
    throw new FetchError(`無法連線（${e.cause?.code || e.cause?.message || e.message}）`);
  }
}

export async function safeFetch(address, headers = {}) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new FetchError('網址格式不正確');
  }
  const visited = new Set();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    // Many older subscriptions still say http:// although the site has moved to https, so try that
    // first, unless https already sent us back here.
    const secure = new URL(url.href.replace(/^http:/, 'https:'));
    if (url.protocol === 'http:' && !url.port && !visited.has(secure.href)) {
      visited.add(secure.href);
      try {
        res = await request(secure, headers, 10_000);
      } catch (secureError) {
        res = await request(url, headers, 15_000).catch(() => { throw secureError; });
      }
    } else {
      visited.add(url.href);
      res = await request(url, headers, 15_000);
    }
    if (!res.redirect) return res;
    url = res.redirect;
  }
  throw new FetchError('重新導向次數過多');
}
