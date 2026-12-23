const $ = (id) => document.getElementById(id);
const DAY = 86_400_000;
const LISTS = { today: '過去 24 小時', all: '全部文章', saved: '稍後閱讀', trash: '垃圾桶' };

let state = null;
let route = { view: 'all', id: 0, article: 0 };
let items = [];
let next = null;
let loading = false;
let query = '';
let unreadOnly = localStorage.unreadOnly !== '0';
let listMaxId = 0; // newest article id when the list was loaded
let cursor = -1; // keyboard position
let listToken = 0;
let listScroll = 0;
const openFolders = new Set(JSON.parse(localStorage.openFolders ?? '[]'));
const manage = { filter: 'all', days: 90 };

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'x-feedhub': '1', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => { throw new Error('連不上伺服器'); });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') {
    showLogin();
    throw new Error('請先登入');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let toastTimer;
function toast(message, action, run) {
  $('toast').replaceChildren(message, ...(action ? [h('button', { type: 'button', onclick: () => { hideToast(); run().catch(fail); } }, action)] : []));
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action ? 7000 : 3500);
}
const hideToast = () => $('toast').classList.remove('show');
const fail = (e) => toast(e.message);
/** Event handler that reports a failed request instead of swallowing it. */
const act = (fn) => (event) => { event?.preventDefault?.(); Promise.resolve(fn(event)).catch(fail); };

function ago(ms) {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return '剛剛';
  if (minutes < 60) return `${minutes} 分鐘前`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} 小時前`;
  if (minutes < 60 * 24 * 7) return `${Math.round(minutes / 1440)} 天前`;
  return new Date(ms).toLocaleDateString('zh-TW');
}

const clock = (ms) => new Date(ms).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/* ---------- state and routing ---------- */

const folderUnread = (id) => state.feeds.filter((f) => (id ? f.folder_ids.includes(id) : !f.folder_ids.length)).reduce((n, f) => n + f.unread, 0);
const feedById = (id) => state.feeds.find((f) => f.id === id);

function readHash() {
  const [view = 'all', ...rest] = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const hasId = view === 'folder' || view === 'feed';
  const at = rest.indexOf('a');
  return { view, id: hasId ? Number(rest[0]) : 0, article: at >= 0 ? Number(rest[at + 1]) : 0 };
}
const hashOf = (view, id) => (view === 'folder' || view === 'feed' ? `#/${view}/${id}` : `#/${view}`);

async function navigate() {
  const before = route;
  route = readHash();
  document.body.classList.remove('menu');
  if (before.view !== route.view || before.id !== route.id || !$('content').childElementCount) {
    query = '';
    await showView();
  }
  if (route.article) await openArticle(route.article);
  else closeReader();
}

async function loadState() {
  state = await api('GET', '/state');
  renderSidebar();
  renderStatus();
}

/* Poll quickly while feeds are being fetched, slowly otherwise. */
let pollTimer;
function poll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    const wasRunning = state.progress.running;
    try {
      await loadState();
      if (route.view === 'feeds') { if (wasRunning && !$('dialog').open) renderManage(); }
      else if (!items.length && wasRunning && state.maxId > listMaxId) await loadList();
    } catch { /* the next poll retries */ }
    poll();
  }, state?.progress.running ? 1500 : 60_000);
}

/* ---------- sidebar ---------- */

function navRow({ view, id = 0, label, count, cls = '', fold }) {
  const on = route.view === view && route.id === id;
  return h('div', { class: `nav ${cls} ${on ? 'on' : ''}` },
    fold,
    h('a', { href: hashOf(view, id), 'aria-current': on && 'page' },
      h('span', { class: 'label', title: label }, label), count ? h('span', { class: 'count' }, String(count)) : null));
}

function folderRows(folder) {
  const feeds = state.feeds.filter((f) => (folder.id ? f.folder_ids.includes(folder.id) : !f.folder_ids.length));
  const open = openFolders.has(folder.id);
  const fold = h('button', {
    type: 'button', class: 'fold', 'aria-expanded': String(open), 'aria-label': `展開 ${folder.name}`,
    onclick() {
      if (!openFolders.delete(folder.id)) openFolders.add(folder.id);
      localStorage.openFolders = JSON.stringify([...openFolders]);
      renderSidebar();
    },
  }, '›');
  return [
    navRow({ view: 'folder', id: folder.id, label: folder.name, count: folderUnread(folder.id), fold }),
    ...(open ? feeds.map((f) => navRow({ view: 'feed', id: f.id, label: f.title, count: f.unread, cls: `feed ${f.enabled ? '' : 'off'}` })) : []),
  ];
}

function renderSidebar() {
  const { counts } = state;
  const loose = state.feeds.some((f) => !f.folder_ids.length);
  $('sidebar').replaceChildren(
    h('div', { class: 'brand' }, h('img', { src: '/icon.svg', alt: '' }), 'FeedHub'),
    h('button', { type: 'button', class: 'btn primary add', onclick: addFeedDialog }, '新增來源'),
    navRow({ view: 'today', label: LISTS.today, count: counts.today }),
    navRow({ view: 'all', label: LISTS.all, count: counts.all }),
    navRow({ view: 'saved', label: LISTS.saved, count: counts.saved }),
    navRow({ view: 'trash', label: LISTS.trash, count: counts.trash }),
    h('div', { class: 'section' }, '分類'),
    ...state.folders.flatMap(folderRows),
    ...(loose ? folderRows({ id: 0, name: '未分類' }) : []),
    h('div', { class: 'section' }, '管理'),
    navRow({ view: 'feeds', label: '訂閱來源', count: state.feeds.length }),
    h('div', { class: 'nav' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); importDialog(); } }, '匯入')),
    h('div', { class: 'nav' }, h('a', { href: '/api/export.opml', download: 'feedhub.opml' }, '匯出 OPML')),
  );
}

/* ---------- article list ---------- */

function viewTitle() {
  if (route.view === 'folder') return route.id ? state.folders.find((f) => f.id === route.id)?.name : '未分類';
  if (route.view === 'feed') return feedById(route.id)?.title;
  return route.view === 'feeds' ? '訂閱來源' : LISTS[route.view];
}
const isReading = () => !['saved', 'trash', 'feeds'].includes(route.view);

async function showView() {
  if (!viewTitle()) { location.replace('#/all'); return; }
  document.title = `${viewTitle()} · FeedHub`;
  renderSidebar();
  renderHead();
  $('scroller').scrollTop = 0;
  if (route.view === 'feeds') renderManage();
  else await loadList();
}

function renderHead() {
  const menu = h('button', { id: 'menu', type: 'button', 'aria-label': '開啟選單', onclick: () => document.body.classList.add('menu') }, '☰');
  const title = h('h1', {}, viewTitle(), h('small', { id: 'unread' }));
  if (route.view === 'feeds') {
    $('head').replaceChildren(h('div', { class: 'row' }, menu, title), h('p', { class: 'status', id: 'status' }));
    renderStatus();
    return;
  }
  const folder = route.view === 'folder' && route.id;
  const search = h('input', { type: 'search', placeholder: `在「${viewTitle()}」中搜尋`, 'aria-label': '搜尋', id: 'search' });
  search.value = query;
  let timer;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(act(() => { query = search.value.trim(); return loadList(); }), 250);
  });
  $('head').replaceChildren(
    h('div', { class: 'row' },
      menu, title,
      h('form', { role: 'search', onsubmit: (e) => e.preventDefault() }, search),
      isReading() && h('button', { type: 'button', class: 'btn', 'aria-pressed': String(unreadOnly), onclick: act(toggleUnread) }, '只看未讀'),
      route.view !== 'trash' && h('button', { type: 'button', class: 'btn', onclick: act(markAll) }, '全部標為已讀'),
      h('button', { type: 'button', class: 'btn', onclick: act(refresh) }, '抓取'),
      folder && h('button', { type: 'button', class: 'btn', onclick: () => folderDialog(route.id) }, '編輯分類')),
    h('p', { class: 'status', id: 'status' }),
  );
  renderStatus();
}

function renderStatus() {
  if (!$('status')) return;
  const { progress, feeds, counts } = state;
  const last = Math.max(0, ...feeds.map((f) => f.last_ok_at ?? 0));
  const failed = feeds.filter((f) => f.enabled && f.error).length;
  $('status').textContent = progress.running
    ? `正在抓取 ${progress.done} / ${progress.total} 個來源`
    : [last ? `上次抓取：${ago(last)}` : '', feeds.length ? `下次自動抓取：${clock(state.nextRun)}` : '', failed ? `${failed} 個來源抓取失敗` : ''].filter(Boolean).join('，');
  const unread = { all: counts.all, today: counts.today, folder: folderUnread(route.id), feed: feedById(route.id)?.unread }[route.view];
  const total = { saved: counts.saved, trash: counts.trash, feeds: feeds.length }[route.view];
  $('unread').textContent = unread !== undefined ? `${unread} 篇未讀` : total !== undefined ? `${total} ${route.view === 'feeds' ? '個' : '篇'}` : '';
  const hasFresh = isReading() && !query && items.length && state.maxId > listMaxId;
  $('fresh')?.remove();
  if (hasFresh) $('head').append(h('button', { type: 'button', class: 'fresh', id: 'fresh', onclick: act(() => { $('scroller').scrollTop = 0; return loadList(); }) }, '有新文章，點這裡載入'));
}

async function loadList(more = false) {
  if (more && (loading || !next)) return;
  loading = true;
  const token = ++listToken;
  const params = new URLSearchParams({ view: route.view, id: route.id });
  if (query) params.set('q', query);
  else if (unreadOnly && isReading()) params.set('unread', '1');
  if (more) params.set('cursor', next);
  const maxId = state.maxId;
  try {
    const page = await api('GET', `/articles?${params}`);
    if (token !== listToken) return; // a newer list replaced this one
    if (!more) {
      items = [];
      cursor = -1;
      listMaxId = maxId;
      $('content').replaceChildren();
    }
    next = page.next;
    items.push(...page.items);
    $('content').append(...page.items.map(renderItem));
    if (!items.length) renderEmpty();
    renderStatus();
  } finally {
    if (token === listToken) loading = false;
  }
  syncScrollbar();
  // A tall window may not be filled by one page.
  if (next && $('scroller').scrollHeight <= $('scroller').clientHeight + 400) await loadList(true);
}

/** Redraws whatever page is open now; undo buttons outlive the page they came from. */
async function redrawView() {
  if (route.view === 'feeds') renderManage();
  else await loadList();
}

function renderEmpty() {
  const [title, text, button] = !state.feeds.length && route.view !== 'trash' && route.view !== 'saved'
    ? ['還沒有訂閱來源', '匯入 JSON 或 OPML 檔，或貼上網址新增來源。', h('button', { type: 'button', class: 'btn primary', onclick: importDialog }, '匯入訂閱')]
    : query ? [`找不到「${query}」`, '換個關鍵字，或到「全部文章」搜尋。']
      : route.view === 'saved' ? ['沒有稍後閱讀的文章', '在文章上按「稍後閱讀」就會出現在這裡。']
        : route.view === 'trash' ? ['垃圾桶是空的', '移除的文章會放在這裡，可以還原。']
          : unreadOnly ? ['都讀完了', '關掉「只看未讀」可以看到已讀文章。'] : ['沒有文章', ''];
  $('content').replaceChildren(h('div', { class: 'empty' }, h('strong', {}, title), text, h('div', {}, button)));
}

function actionButtons(a) {
  if (a.trashed_at) return [h('button', { type: 'button', onclick: act(() => setTrashed(a, false)) }, '還原')];
  return [
    h('button', { type: 'button', onclick: act(() => update(a, { read: !a.read_at })) }, a.read_at ? '標為未讀' : '標為已讀'),
    h('button', { type: 'button', class: a.saved_at && 'on', onclick: act(() => toggleSaved(a)) }, a.saved_at ? '已存稍後閱讀' : '稍後閱讀'),
    h('button', { type: 'button', onclick: act(() => setTrashed(a, true)) }, '移除'),
  ];
}

function picture(a) {
  const none = () => h('div', { class: 'pic none', 'aria-hidden': 'true' }, [...(a.source || a.title)][0]);
  if (!a.image) return none();
  const img = h('img', { class: 'pic', src: a.image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  img.addEventListener('error', () => img.replaceWith(none()));
  return img;
}

function renderItem(a) {
  return h('article', { class: `item ${a.read_at ? 'read' : ''}`, 'data-id': a.id },
    picture(a),
    h('div', {},
      h('h2', {}, h('a', { href: `${hashOf(route.view, route.id)}/a/${a.id}` }, a.title)),
      h('p', { class: 'meta' }, h('b', {}, a.source || ''), ` · ${ago(a.published_at)}`),
      a.summary && h('p', { class: 'text' }, a.summary),
      h('div', { class: 'acts' }, actionButtons(a))));
}

const rowOf = (id) => $('content').querySelector(`[data-id="${id}"]`);
function redraw(a) {
  const row = rowOf(a.id);
  if (!row) return;
  row.classList.toggle('read', Boolean(a.read_at));
  row.querySelector('.acts').replaceChildren(...actionButtons(a));
}

/* ---------- article actions ---------- */

async function update(a, change) {
  await api('PATCH', `/articles/${a.id}`, change);
  for (const [field, column] of [['read', 'read_at'], ['saved', 'saved_at'], ['trashed', 'trashed_at']]) {
    if (field in change) for (const x of new Set([a, items.find((i) => i.id === a.id)])) if (x) x[column] = change[field] ? Date.now() : null;
  }
  redraw(a);
  if (route.article === a.id) renderReaderBar(a);
  await loadState();
}

function dropRow(a) {
  items = items.filter((i) => i.id !== a.id);
  rowOf(a.id)?.remove();
  cursor = Math.min(cursor, items.length - 1);
  if (!items.length && !next) renderEmpty();
  syncScrollbar();
}

async function toggleSaved(a) {
  const saved = !a.saved_at;
  await update(a, { saved });
  if (!saved && route.view === 'saved') dropRow(a);
  toast(saved ? '已存到稍後閱讀' : '已從稍後閱讀取消', '復原', async () => { await update(a, { saved: !saved }); if (route.view === 'saved') await redrawView(); });
}

async function setTrashed(a, trashed) {
  await update(a, { trashed });
  if (route.article === a.id) history.back();
  dropRow(a);
  toast(trashed ? '已移到垃圾桶' : '已還原', trashed ? '復原' : '放回垃圾桶', async () => { await update(a, { trashed: !trashed }); await redrawView(); });
}

async function markAll() {
  const { changed, stamp } = await api('POST', '/mark-read', { view: route.view, id: route.id, maxId: listMaxId });
  await loadState();
  await loadList();
  if (!changed) return toast('沒有未讀文章');
  toast(`已將 ${changed} 篇標為已讀，稍後閱讀清單不變`, '復原', async () => {
    await api('POST', '/mark-read/undo', { stamp });
    await loadState();
    await redrawView();
  });
}

function toggleUnread() {
  unreadOnly = !unreadOnly;
  localStorage.unreadOnly = unreadOnly ? '1' : '0';
  renderHead();
  return loadList();
}

async function refresh() {
  await api('POST', '/refresh', route.view === 'feed' ? { feedId: route.id } : {});
  await loadState();
  poll();
}

/* ---------- reader ---------- */

async function openArticle(id) {
  const a = await api('GET', `/articles/${id}`);
  if (route.article !== id) return;
  if ($('reader').hidden) listScroll = $('scroller').scrollTop;
  const body = h('div', { class: 'body' });
  body.innerHTML = a.content; // sanitised by the server (lib/parse.js)
  $('reader').replaceChildren(
    h('div', { class: 'bar' }),
    h('article', {},
      h('h1', {}, a.title),
      h('p', { class: 'meta' }, [a.source, a.author, new Date(a.published_at).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' })].filter(Boolean).join(' · ')),
      a.content ? body : h('p', { class: 'body' }, '這個來源沒有提供內文，請開啟原文閱讀。')));
  renderReaderBar(a);
  $('reader').hidden = false;
  $('reader').scrollTop = 0;
  $('reader').focus();
  cursor = items.findIndex((i) => i.id === id);
  markCursor(false);
  if (!a.read_at && !a.trashed_at) await update(a, { read: true });
}

function renderReaderBar(a) {
  const buttons = actionButtons(a);
  buttons.forEach((b) => b.classList.add('btn'));
  if (a.saved_at && !a.trashed_at) buttons[1].setAttribute('aria-pressed', 'true');
  $('reader').querySelector('.bar')?.replaceChildren(
    h('button', { type: 'button', class: 'btn', onclick: backToList }, '← 返回列表'),
    h('span', { class: 'spacer' }), ...buttons,
    ...(a.url ? [h('a', { class: 'btn primary', href: a.url, target: '_blank', rel: 'noopener noreferrer' }, '開啟原文')] : []));
}

const backToList = () => { location.hash = hashOf(route.view, route.id); };
function closeReader() {
  if ($('reader').hidden) return;
  $('reader').hidden = true;
  $('reader').replaceChildren(); // stops audio and video
  $('scroller').scrollTop = listScroll;
  $('scroller').focus();
}

/* ---------- source management ---------- */

const isStale = (f) => f.enabled && f.latest_at && f.latest_at < Date.now() - manage.days * DAY;
const FILTERS = [
  ['all', '全部', () => true],
  ['stale', '沒更新', isStale],
  ['failed', '抓取失敗', (f) => f.enabled && f.error],
  ['off', '已停用', (f) => !f.enabled],
];

function renderManage() {
  const shown = state.feeds.filter(FILTERS.find(([key]) => key === manage.filter)[2]);
  const bulk = manage.filter === 'stale' || manage.filter === 'failed';
  const days = h('select', { 'aria-label': '沒更新的天數', onchange: (e) => { manage.days = Number(e.target.value); renderManage(); } },
    [30, 90, 180, 365].map((n) => h('option', { value: n, selected: n === manage.days }, `超過 ${n} 天`)));
  $('content').replaceChildren(
    h('div', { class: 'filters' },
      FILTERS.map(([key, label, test]) => h('button', {
        type: 'button', class: 'btn', 'aria-pressed': String(manage.filter === key), onclick: () => { manage.filter = key; renderManage(); },
      }, `${label} ${state.feeds.filter(test).length}`)),
      manage.filter === 'stale' && days,
      bulk && shown.length > 0 && h('button', { type: 'button', class: 'btn danger', onclick: act(() => setEnabled(shown.map((f) => f.id), false)) }, `停用這 ${shown.length} 個`)),
    ...(shown.length ? shown.map(sourceRow) : [h('div', { class: 'empty' }, '沒有符合的來源')]));
  syncScrollbar();
}

function sourceRow(f) {
  const folders = state.folders.filter((x) => f.folder_ids.includes(x.id)).map((x) => x.name).join('、') || '未分類';
  const latest = f.latest_at ? `最新文章：${ago(f.latest_at)}` : f.last_ok_at ? '沒有文章日期' : '尚未抓取';
  return h('div', { class: `src ${f.enabled ? '' : 'off'}`, 'data-feed': f.id },
    h('input', {
      type: 'checkbox', class: 'switch', role: 'switch', checked: f.enabled, 'aria-label': `啟用 ${f.title}`,
      onchange: act((e) => setEnabled([f.id], e.target.checked)),
    }),
    h('div', {},
      h('div', { class: 'name' }, h('a', { href: hashOf('feed', f.id) }, f.title)),
      h('div', { class: 'info' }, `${folders} · ${latest}`, f.enabled && f.error ? h('span', { class: 'bad' }, ` · ${f.error}`) : null),
      h('div', { class: 'info' }, f.url)),
    h('div', { class: 'tools' },
      h('button', { type: 'button', class: 'btn', onclick: () => feedDialog(f) }, '編輯'),
      h('button', { type: 'button', class: 'btn danger', onclick: () => confirmDialog(`取消訂閱「${f.title}」？`, '這個來源的文章會刪除，稍後閱讀和垃圾桶裡的會保留。只是暫時不看，用停用就好。', '取消訂閱', async () => {
        await api('DELETE', `/feeds/${f.id}`);
        await loadState();
        renderManage();
      }) }, '取消訂閱')));
}

async function setEnabled(ids, enabled) {
  await api('POST', '/feeds/enabled', { ids, enabled });
  await loadState();
  await redrawView();
  poll();
  toast(`已${enabled ? '啟用' : '停用'} ${ids.length} 個來源`, '復原', () => setEnabled(ids, !enabled));
}

/* ---------- dialogs ---------- */

function openDialog(title, body, submitLabel, onSubmit, { danger = false, dismissable = true } = {}) {
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { class: `btn ${danger ? 'danger' : 'primary'}` }, submitLabel);
  const form = h('form', {
    async onsubmit(e) {
      e.preventDefault();
      submit.disabled = true;
      error.textContent = '';
      try {
        if ((await onSubmit()) !== false) $('dialog').close();
      } catch (err) {
        error.textContent = err.message;
      }
      submit.disabled = false;
    },
  }, h('h2', {}, title), body, error,
    h('div', { class: 'foot' }, dismissable && h('button', { type: 'button', class: 'btn', onclick: () => $('dialog').close() }, '取消'), submit));
  $('dialog').replaceChildren(form);
  $('dialog').oncancel = (e) => { if (!dismissable) e.preventDefault(); };
  if (!$('dialog').open) $('dialog').showModal();
  return { submit, error };
}

const confirmDialog = (title, text, label, run) => openDialog(title, h('p', {}, text), label, run, { danger: true });

function folderPicker(selected) {
  const boxes = state.folders.map((f) => ({ id: f.id, box: h('input', { type: 'checkbox', checked: selected.includes(f.id) }), name: f.name }));
  const fresh = h('input', { type: 'text', placeholder: '新增分類（可留空）', 'aria-label': '新增分類' });
  return {
    el: h('div', {}, h('label', {}, '分類'), h('div', { class: 'checks' }, boxes.map((b) => h('label', { class: 'check' }, b.box, b.name))), fresh),
    async ids() {
      const ids = boxes.filter((b) => b.box.checked).map((b) => b.id);
      if (fresh.value.trim()) ids.push((await api('POST', '/folders', { name: fresh.value })).id);
      return ids;
    },
  };
}

function addFeedDialog() {
  const url = h('input', { type: 'text', required: true, placeholder: 'https://example.com 或 RSS 網址', id: 'feed-url' });
  const found = h('div', { class: 'checks' });
  const picker = folderPicker(route.view === 'folder' && route.id ? [route.id] : []);
  let choices = null;
  url.addEventListener('input', () => { choices = null; found.replaceChildren(); });
  openDialog('新增來源', h('div', {}, h('label', { for: 'feed-url' }, '網站或 RSS 網址'), url, found, picker.el), '新增', async () => {
    if (!choices) {
      const { feeds } = await api('POST', '/discover', { url: url.value });
      if (!feeds.length) throw new Error('這個網址找不到 RSS 來源');
      choices = feeds.map((f, i) => ({ ...f, box: h('input', { type: 'checkbox', checked: i === 0 }) }));
      if (choices.length > 1) {
        found.replaceChildren(h('p', { class: 'note' }, `找到 ${choices.length} 個來源，勾選後再按一次「新增」：`),
          ...choices.map((c) => h('label', { class: 'check' }, c.box, c.title)));
        return false;
      }
    }
    const picked = choices.filter((c) => c.box.checked);
    if (!picked.length) throw new Error('至少要選一個來源');
    const folderIds = await picker.ids();
    let last;
    for (const c of picked) last = await api('POST', '/feeds', { url: c.url, title: c.title === c.url ? undefined : c.title, siteUrl: c.siteUrl, folderIds });
    await loadState();
    location.hash = hashOf('feed', last.id);
  });
}

function feedDialog(f) {
  const title = h('input', { type: 'text', required: true, id: 'feed-title', value: f.title });
  const picker = folderPicker(f.folder_ids);
  openDialog('編輯來源', h('div', {}, h('label', { for: 'feed-title' }, '名稱'), title, picker.el), '儲存', async () => {
    await api('PATCH', `/feeds/${f.id}`, { title: title.value, folderIds: await picker.ids() });
    await loadState();
    renderManage();
  });
}

function folderDialog(id) {
  const name = h('input', { type: 'text', required: true, id: 'folder-name', value: viewTitle() });
  openDialog('編輯分類', h('div', {},
    h('label', { for: 'folder-name' }, '名稱'), name,
    h('p', {}, h('button', {
      type: 'button', class: 'btn danger',
      onclick: () => confirmDialog(`刪除分類「${viewTitle()}」？`, '裡面的來源不會刪除，會移到「未分類」。', '刪除分類', async () => {
        await api('DELETE', `/folders/${id}`);
        await loadState();
        location.hash = '#/all';
      }),
    }, '刪除分類'))), '儲存', async () => {
    await api('PATCH', `/folders/${id}`, { name: name.value });
    await loadState();
    renderHead();
  });
}

function importDialog() {
  const file = h('input', { type: 'file', accept: '.json,.opml,.xml,application/json', id: 'import-file' });
  const preview = h('div');
  let text = null;
  const ui = openDialog('匯入訂閱', h('div', {},
    h('label', { for: 'import-file' }, 'JSON 或 OPML 檔'), file,
    h('p', { class: 'note' }, '重複匯入不會產生重複的來源，已讀狀態也不會變。'), preview), '匯入', async () => {
    const r = await api('POST', '/import', { text });
    await loadState();
    poll();
    toast(`匯入 ${r.newFeeds} 個新來源、${r.newSaved} 篇稍後閱讀，開始抓取文章`);
    if (route.view === 'feeds') renderManage();
    else { renderHead(); await loadList(); }
  });
  ui.submit.disabled = true;
  file.addEventListener('change', async () => {
    ui.submit.disabled = true;
    ui.error.textContent = '';
    preview.replaceChildren();
    if (!file.files[0]) return;
    try {
      text = await file.files[0].text();
      const s = await api('POST', '/import/preview', { text });
      const rows = [
        ['訂閱來源', `${s.feeds} 個${s.disabled ? `（其中 ${s.disabled} 個停用）` : ''}`],
        ['分類', s.folders.map((f) => `${f.name} ${f.count}`).join('、') || '無'],
        ['稍後閱讀', `${s.saved} 篇`],
        ...s.sampleFeeds.slice(0, 2).map((f) => ['來源範例', `${f.title}（${f.url}）`]),
        ...s.sampleSaved.slice(0, 1).map((a) => ['文章範例', a.title]),
      ];
      preview.replaceChildren(h('dl', {}, rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));
      ui.submit.disabled = false;
    } catch (e) {
      ui.error.textContent = e.message;
    }
  });
}

function showLogin() {
  if ($('dialog').open && $('login-password')) return;
  const password = h('input', { type: 'password', required: true, id: 'login-password', autocomplete: 'current-password' });
  openDialog('登入 FeedHub', h('div', {}, h('label', { for: 'login-password' }, '密碼'), password), '登入', async () => {
    await api('POST', '/login', { password: password.value });
    location.reload();
  }, { dismissable: false });
}

/* ---------- scrollbar, back to top, keyboard ---------- */

const MIN_THUMB = 56;
function syncScrollbar() {
  const { scrollTop, scrollHeight, clientHeight } = $('scroller');
  const track = $('track').clientHeight;
  const size = Math.max(MIN_THUMB, (clientHeight / scrollHeight) * track);
  $('track').hidden = scrollHeight <= clientHeight + 1;
  $('thumb').style.height = `${size}px`;
  $('thumb').style.top = `${(scrollTop / Math.max(1, scrollHeight - clientHeight)) * (track - size)}px`;
  $('top').hidden = scrollTop < 600;
}

let grab = null; // distance between the pointer and the top of the thumb
function dragTo(y) {
  const track = $('track').getBoundingClientRect();
  const size = $('thumb').offsetHeight;
  const ratio = (y - track.top - grab) / (track.height - size);
  $('scroller').scrollTop = Math.min(1, Math.max(0, ratio)) * ($('scroller').scrollHeight - $('scroller').clientHeight);
}
$('track').addEventListener('pointerdown', (e) => {
  const thumb = $('thumb').getBoundingClientRect();
  grab = e.target === $('thumb') ? e.clientY - thumb.top : thumb.height / 2;
  $('track').setPointerCapture(e.pointerId);
  $('track').classList.add('drag');
  dragTo(e.clientY);
  e.preventDefault();
});
$('track').addEventListener('pointermove', (e) => { if (grab !== null) dragTo(e.clientY); });
for (const type of ['pointerup', 'pointercancel']) {
  $('track').addEventListener(type, () => { grab = null; $('track').classList.remove('drag'); });
}
$('track').addEventListener('wheel', (e) => { $('scroller').scrollTop += e.deltaY; }, { passive: true });
$('scroller').addEventListener('scroll', () => {
  syncScrollbar();
  const { scrollTop, scrollHeight, clientHeight } = $('scroller');
  if (next && !loading && scrollTop + clientHeight > scrollHeight - 1200) loadList(true).catch(fail);
}, { passive: true });
new ResizeObserver(syncScrollbar).observe($('content'));
new ResizeObserver(syncScrollbar).observe($('scroller'));
$('top').addEventListener('click', () => {
  $('scroller').scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
});
$('scrim').addEventListener('click', () => document.body.classList.remove('menu'));

function markCursor(scroll = true) {
  $('content').querySelector('.cursor')?.classList.remove('cursor');
  const row = items[cursor] && rowOf(items[cursor].id);
  row?.classList.add('cursor');
  if (scroll) row?.scrollIntoView({ block: 'center' });
}

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || $('dialog').open || e.target.matches('input, select, textarea')) return;
  const reading = !$('reader').hidden;
  const current = items[cursor];
  const keys = {
    j: () => step(1),
    k: () => step(-1),
    m: () => current && update(current, { read: !current.read_at }),
    s: () => current && !current.trashed_at && toggleSaved(current),
    '#': () => current && !current.trashed_at && setTrashed(current, true),
    v: () => current?.url && window.open(current.url, '_blank', 'noopener'),
    Escape: () => reading && backToList(),
    '/': () => !reading && $('search')?.focus(),
  };
  async function step(by) {
    if (route.view === 'feeds' || !items.length) return;
    if (cursor + by >= items.length && next) await loadList(true);
    cursor = Math.min(items.length - 1, Math.max(0, cursor + by));
    if (reading) location.replace(`${hashOf(route.view, route.id)}/a/${items[cursor].id}`);
    else markCursor();
  }
  if (e.key === 'Enter' && !reading && current && e.target === $('scroller')) location.hash = `${hashOf(route.view, route.id)}/a/${current.id}`;
  else if (keys[e.key]) {
    e.preventDefault();
    Promise.resolve(keys[e.key]()).catch(fail);
  }
});

window.addEventListener('hashchange', () => navigate().catch(fail));
try {
  await loadState();
  await navigate();
  poll();
} catch (e) {
  fail(e);
}
