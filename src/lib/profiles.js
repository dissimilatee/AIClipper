// Профили: у каждого свои проекты и свой вход в TikTok / YouTube.
// Вход хранится в отдельной сессии браузера (partition) — аккаунт из одного профиля
// никогда не попадёт в загрузку из другого.
const { session, BrowserWindow, app } = require('electron');
const settings = require('./settings');
const { t: tr } = require('../shared/i18n');

// первый профиль пользуется прежней сессией, чтобы не потерять уже выполненный вход
const LEGACY = 'persist:publish';
const DEFAULT_IDS = ['p1', 'p2', 'p3'];
const DEFAULT_NAMES = {
  ru: ['Нарезки игр', 'Подкасты', 'Остальное'],
  uk: ['Нарізки ігор', 'Подкасти', 'Інше'],
  en: ['Game clips', 'Podcasts', 'Other'],
};

// Список профилей: сначала три стандартных; после первого добавления/удаления — ровно то, что сохранено
// (profilesCustom). Id нового профиля — «p» + случайные символы, у каждого своя сессия.
const ID_RE = /^p[a-z0-9]{1,24}$/;
function list(s = settings.load()) {
  const names = DEFAULT_NAMES[s.uiLang] || DEFAULT_NAMES.en;
  const saved = (Array.isArray(s.profiles) ? s.profiles : []).filter((x) => x && ID_RE.test(x.id));
  if (s.profilesCustom && saved.length) {
    return saved.map((p) => {
      const i = DEFAULT_IDS.indexOf(p.id);
      return { id: p.id, name: String(p.name || '').trim() || (i >= 0 ? names[i] : tr('Профиль')), vocab: String(p.vocab || '') };
    });
  }
  return DEFAULT_IDS.map((id, i) => {
    const p = saved.find((x) => x.id === id) || {};
    return { id, name: String(p.name || '').trim() || names[i], vocab: String(p.vocab || '') };
  });
}
const saveList = (l) => settings.save({ profiles: l.map(({ id, name, vocab }) => ({ id, name, vocab: vocab || '' })), profilesCustom: true });

function add(name) {
  const l = list();
  const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  l.push({ id, name: String(name || '').trim().slice(0, 40) || tr('Новый профиль') });
  saveList(l);
  return id;
}

// Удалить профиль: выйти из всех площадок и стереть его сессию. Проекты переносит вызывающий код.
async function remove(id) {
  const l = list();
  if (l.length <= 1) throw new Error(tr('Нельзя удалить единственный профиль'));
  if (!l.some((p) => p.id === id)) return l[0].id;
  const ses = sessionFor(id);
  await ses.clearStorageData().catch(() => {});
  await ses.clearCache().catch(() => {});
  const rest = l.filter((p) => p.id !== id);
  saveList(rest);
  const s = settings.load();
  if (s.activeProfile === id) settings.save({ activeProfile: rest[0].id });
  return rest[0].id;
}

function active(s = settings.load()) {
  const all = list(s);
  return all.find((p) => p.id === s.activeProfile) || all[0];
}

const valid = (id) => {
  const l = list();
  return l.some((p) => p.id === id) ? id : l[0].id;
};
const partition = (id) => {
  const v = valid(id);
  return v === 'p1' ? LEGACY : 'persist:publish-' + v;
};

// Google не пускает войти из «встроенного браузера» с Electron в user agent — даём обычный Chrome
let cleanUa = null;
function sessionFor(id) {
  const ses = session.fromPartition(partition(id));
  if (!ses.__aiclipperReady) {
    ses.__aiclipperReady = true;
    if (!cleanUa) cleanUa = app.userAgentFallback.replace(/\s(AIClipper|Electron)\/\S+/g, '');
    ses.setUserAgent(cleanUa);
  }
  return ses;
}

const PLATFORMS = {
  tt: {
    name: 'TikTok',
    domains: ['tiktok.com'],
    origins: ['https://www.tiktok.com'],
    cookie: 'sessionid',
    login: 'https://www.tiktok.com/login?redirect_url=https%3A%2F%2Fwww.tiktok.com%2Ftiktokstudio',
    studio: 'https://www.tiktok.com/tiktokstudio/content',
    studioName: 'TikTok Studio',
  },
  yt: {
    name: 'YouTube',
    domains: ['youtube.com', 'google.com'],
    origins: ['https://www.youtube.com', 'https://studio.youtube.com', 'https://accounts.google.com'],
    cookie: 'SAPISID',
    cookieDomain: 'youtube.com',
    login: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fstudio.youtube.com%2F',
    studio: 'https://studio.youtube.com/',
    studioName: 'YouTube Studio',
  },
};

// есть ли вход: смотрим только наличие cookie сессии (сами значения не читаем и никуда не отправляем)
async function loggedIn(id, pf) {
  const P = PLATFORMS[pf];
  const cookies = await sessionFor(id).cookies.get({ domain: P.cookieDomain || P.domains[0], name: P.cookie });
  return cookies.some((c) => !c.expirationDate || c.expirationDate * 1000 > Date.now());
}

async function status(id) {
  const out = {};
  for (const pf of Object.keys(PLATFORMS)) out[pf] = await loggedIn(id, pf).catch(() => false);
  return out;
}

const loginWins = {};
function popupHandler(id) {
  return ({ url }) => {
    if (!/^https:\/\//.test(url)) return { action: 'deny' };
    return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, webPreferences: { session: sessionFor(id), sandbox: true } } };
  };
}

// окно входа в аккаунт площадки внутри профиля; onClosed — когда человек его закрыл
// studio = true — то же окно, но сразу на списке роликов аккаунта (TikTok Studio / YouTube Studio):
// там человек сам удаляет или правит публикации этого профиля
function login(id, pf, onClosed = () => {}, studio = false) {
  const P = PLATFORMS[pf];
  if (!P) throw new Error('unknown platform');
  const key = id + ':' + pf + (studio ? ':studio' : '');
  if (loginWins[key] && !loginWins[key].isDestroyed()) {
    loginWins[key].focus();
    return true;
  }
  const prof = list().find((p) => p.id === valid(id));
  const w = new BrowserWindow({
    width: 1000,
    height: 820,
    title: studio ? `${P.studioName} — ${tr('профиль «{n}»', { n: prof.name })}` : tr('Вход в {p} — профиль «{n}»', { p: P.name, n: prof.name }),
    backgroundColor: '#16161c',
    webPreferences: { session: sessionFor(id), sandbox: true, contextIsolation: true },
  });
  w.webContents.setWindowOpenHandler(popupHandler(id));
  w.on('page-title-updated', (e) => e.preventDefault());
  w.on('closed', () => {
    delete loginWins[key];
    onClosed();
  });
  loginWins[key] = w;
  w.loadURL(studio ? P.studio : P.login);
  return true;
}

// выйти: стираем cookie и данные сайтов этой площадки только в сессии этого профиля
async function logout(id, pf) {
  const P = PLATFORMS[pf];
  const ses = sessionFor(id);
  for (const d of P.domains) {
    for (const c of await ses.cookies.get({ domain: d })) {
      const host = c.domain.replace(/^\./, '');
      await ses.cookies.remove(`http${c.secure ? 's' : ''}://${host}${c.path || '/'}`, c.name).catch(() => {});
    }
  }
  for (const origin of P.origins) {
    await ses.clearStorageData({ origin, storages: ['localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] }).catch(() => {});
  }
  return true;
}

module.exports = { list, add, remove, active, valid, partition, sessionFor, status, login, logout, popupHandler, PLATFORMS };
