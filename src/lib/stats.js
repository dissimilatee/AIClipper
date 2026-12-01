// Статистика роликов профиля: открываем в скрытом окне (в сессии профиля) ту же страницу,
// что и человек — TikTok Studio «Публикации» или YouTube Studio «Shorts», — и читаем
// ответы, которыми сайт сам наполняет таблицу (просмотры, лайки, комментарии…).
// Ничего на страницах не нажимаем и не меняем. Результат — userData/stats/<профиль>.json.
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const profiles = require('./profiles');
const { t: tr } = require('../shared/i18n');

const dir = () => path.join(app.getPath('userData'), 'stats');
const file = (id) => path.join(dir(), profiles.valid(id) + '.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function load(id) {
  try {
    return JSON.parse(fs.readFileSync(file(id), 'utf8'));
  } catch {
    return {};
  }
}

function saveAll(id, data) {
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(file(id), JSON.stringify(data, null, 1));
}

// Скрытое окно со страницей площадки; onJson(url, body) — каждый JSON-ответ страницы.
async function withPage(id, url, onJson, fn) {
  const w = new BrowserWindow({
    show: false,
    width: 1400,
    height: 1000,
    webPreferences: { session: profiles.sessionFor(id), sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.setAudioMuted(true);
  const wc = w.webContents;
  try {
    await wc.loadURL('about:blank');
    const dbg = wc.debugger;
    dbg.attach('1.3');
    await dbg.sendCommand('Network.enable');
    const resp = {};
    dbg.on('message', async (_e, method, p) => {
      if (method === 'Network.responseReceived') {
        if (/json/.test(p.response.mimeType) || /\/(api|youtubei)\//.test(p.response.url)) resp[p.requestId] = p.response.url;
      } else if (method === 'Network.loadingFinished' && resp[p.requestId]) {
        const u = resp[p.requestId];
        delete resp[p.requestId];
        try {
          const b = await dbg.sendCommand('Network.getResponseBody', { requestId: p.requestId });
          const text = b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body;
          onJson(u, JSON.parse(text.replace(/^\)\]\}'\s*/, '')));
        } catch {}
      }
    });
    wc.loadURL(url).catch(() => {});
    return await fn(wc);
  } finally {
    if (!w.isDestroyed()) w.destroy();
  }
}

const scrollDown = (wc) =>
  wc
    .executeJavaScript(
      `(() => { window.scrollTo(0, document.body.scrollHeight);
        for (const el of document.querySelectorAll('*')) {
          if (el.scrollHeight > el.clientHeight + 40) { const o = getComputedStyle(el).overflowY; if (o === 'auto' || o === 'scroll') el.scrollTop = el.scrollHeight; }
        } return true; })()`
    )
    .catch(() => false);

const loginError = () => Object.assign(new Error('login'), { code: 'login' });

// ---------- TikTok ----------
async function fetchTikTok(id) {
  const items = new Map();
  let account = null;
  let pages = 0;
  let hasMore = false;
  let lastAt = 0;
  await withPage(
    id,
    'https://www.tiktok.com/tiktokstudio/content',
    (url, j) => {
      if (/\/tiktokstudio\/api\/web\/user/.test(url) && j.userBaseInfo) {
        const b = (j.userBaseInfo.UserProfile || {}).UserBase || {};
        account = { name: b.NickName || '', handle: b.UniqId || '', id: j.userId || '' };
      }
      if (/\/creator\/manage\/item_list\//.test(url) && Array.isArray(j.item_list)) {
        pages++;
        hasMore = Boolean(j.has_more);
        lastAt = Date.now();
        for (const it of j.item_list) items.set(String(it.item_id), it);
      }
    },
    async (wc) => {
      const t0 = Date.now();
      while (Date.now() - t0 < 30000) {
        await sleep(500);
        const href = wc.getURL();
        if (/\/login/.test(href)) throw loginError();
        if (pages && Date.now() - lastAt > 2500) {
          if (!hasMore || items.size >= 300) break;
          await scrollDown(wc);
          lastAt = Date.now();
        }
      }
      if (!pages) {
        if (!(await profiles.status(id)).tt) throw loginError();
        throw new Error('no-data');
      }
    }
  );
  const now = Date.now();
  const out = [...items.values()].map((it) => {
    const sched = it.schedule_time && it.schedule_time * 1000 > now ? it.schedule_time * 1000 : null;
    const cover = Array.isArray(it.cover_url) ? it.cover_url[0] : null;
    return {
      id: String(it.item_id),
      title: String(it.desc || '').trim(),
      created: (it.post_time || it.create_time || 0) * 1000,
      scheduled: sched,
      views: num(it.play_count),
      likes: num(it.like_count),
      comments: num(it.comment_count),
      shares: num(it.share_count),
      saves: num(it.favorite_count),
      duration: it.duration ? Math.round(it.duration / 1000) : null,
      private: it.visibility === 2,
      cover: typeof cover === 'string' ? cover : null,
      url: account && account.handle ? `https://www.tiktok.com/@${account.handle}/video/${it.item_id}` : `https://www.tiktok.com/video/${it.item_id}`,
    };
  });
  return { account, items: out };
}

// ---------- YouTube ----------
// Ответы YouTube Studio (list_creator_videos) разбираем без привязки к точной структуре:
// ищем объекты с videoId и метриками.
function ytVideos(j, acc = []) {
  if (!j || typeof j !== 'object') return acc;
  if (Array.isArray(j)) {
    for (const x of j) ytVideos(x, acc);
    return acc;
  }
  if (typeof j.videoId === 'string' && (j.metrics || j.publicMetrics)) acc.push(j);
  else for (const v of Object.values(j)) if (v && typeof v === 'object') ytVideos(v, acc);
  return acc;
}

const firstSeconds = (o) => {
  if (!o || typeof o !== 'object') return null;
  for (const [k, v] of Object.entries(o)) {
    if (/Seconds$/.test(k) && num(v)) return num(v);
    if (v && typeof v === 'object') {
      const r = firstSeconds(v);
      if (r) return r;
    }
  }
  return null;
};

async function fetchYouTube(id) {
  const items = new Map();
  let channel = null;
  let lists = 0;
  let lastAt = 0;
  await withPage(
    id,
    'https://studio.youtube.com/',
    (url, j) => {
      if (/list_creator_videos/.test(url)) {
        lists++;
        lastAt = Date.now();
        for (const v of ytVideos(j)) items.set(v.videoId, v);
      }
    },
    async (wc) => {
      const t0 = Date.now();
      let moved = false;
      while (Date.now() - t0 < 35000) {
        await sleep(500);
        const href = wc.getURL();
        if (/accounts\.google\.com|\/signin|ServiceLogin/.test(href)) throw loginError();
        const m = href.match(/studio\.youtube\.com\/channel\/(UC[\w-]+)/);
        if (m && !channel) channel = { id: m[1] };
        if (m && !moved) {
          moved = true;
          lists = 0;
          wc.loadURL(`https://studio.youtube.com/channel/${m[1]}/videos/short`).catch(() => {});
          continue;
        }
        if (moved && lists && Date.now() - lastAt > 3000) break;
      }
      if (channel) {
        const name = await wc
          .executeJavaScript(`(() => { const e = document.querySelector('#entity-name, ytcp-entity-name'); return e ? e.textContent.trim() : ''; })()`)
          .catch(() => '');
        channel.name = name;
      }
      if (!moved) {
        if (!(await profiles.status(id)).yt) throw loginError();
        throw new Error('no-channel');
      }
      if (!lists) throw new Error('no-data');
    }
  );
  const now = Date.now();
  const out = [...items.values()].map((v) => {
    const m = v.metrics || {};
    const pm = v.publicMetrics || {};
    const pub = num(v.timePublishedSeconds) || num(v.timeCreatedSeconds) || 0;
    const sched = firstSeconds(v.scheduledPublishingDetails);
    const th = ((v.thumbnailDetails || {}).thumbnails || []).slice(-1)[0];
    return {
      id: v.videoId,
      title: String(v.title || '').trim(),
      created: (sched && sched * 1000 > now ? sched : pub) * 1000,
      scheduled: sched && sched * 1000 > now ? sched * 1000 : null,
      views: num(m.viewCount ?? pm.viewCount),
      likes: num(m.likeCount ?? pm.likeCount),
      comments: num(m.commentCount ?? pm.commentCount),
      shares: null,
      saves: null,
      duration: num(v.lengthSeconds),
      private: /PRIVATE|UNLISTED/.test(String(v.privacy || '')) && !(sched && sched * 1000 > now),
      cover: th && th.url ? th.url : null,
      url: `https://www.youtube.com/shorts/${v.videoId}`,
    };
  });
  return { account: channel, items: out };
}

const FETCH = { tt: fetchTikTok, yt: fetchYouTube };
const running = {};

// Обновить статистику площадки в профиле. Возвращает все данные профиля.
async function refresh(id, pf) {
  id = profiles.valid(id);
  if (!FETCH[pf]) throw new Error('unknown platform');
  const key = id + ':' + pf;
  if (!running[key]) {
    let to = null;
    const limit = new Promise((_, rej) => (to = setTimeout(() => rej(new Error(tr('TikTok/YouTube не ответили за 2 минуты'))), 120000)));
    running[key] = Promise.race([limit, (async () => {
      const { account, items } = await FETCH[pf](id);
      const all = load(id);
      const old = all[pf] || {};
      const before = new Map((old.items || []).map((x) => [x.id, x]));
      const now = Date.now();
      // прирост: с прошлого обновления, если оно было хотя бы 30 минут назад
      const fresh = !old.fetchedAt || now - old.fetchedAt > 30 * 60000;
      for (const it of items) {
        const b = before.get(it.id);
        if (!b) it.gain = null;
        else if (fresh) it.gain = it.views != null && b.views != null ? it.views - b.views : null;
        else it.gain = b.gain ?? null;
      }
      items.sort((a, b) => (b.created || 0) - (a.created || 0));
      const total = items.reduce((s, x) => s + (x.views || 0), 0);
      const history = (old.history || []).filter((h) => now - h.t < 120 * 86400000);
      const last = history[history.length - 1];
      const point = { t: now, views: total, likes: items.reduce((s, x) => s + (x.likes || 0), 0), videos: items.length };
      if (last && now - last.t < 3 * 3600000) history[history.length - 1] = point;
      else history.push(point);
      all[pf] = { account, fetchedAt: now, items, history, prevFetchedAt: fresh ? old.fetchedAt || null : old.prevFetchedAt || null };
      saveAll(id, all);
      return all;
    })()]).finally(() => {
      clearTimeout(to);
      delete running[key];
    });
  }
  return running[key];
}

module.exports = { load, refresh };
