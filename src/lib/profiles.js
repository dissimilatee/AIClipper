// Профили: у каждого свои проекты и свой вход в TikTok / YouTube / Instagram.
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

function list(s = settings.load()) {
  const names = DEFAULT_NAMES[s.uiLang] || DEFAULT_NAMES.en;
  const saved = Array.isArray(s.profiles) ? s.profiles : [];
  return DEFAULT_IDS.map((id, i) => {
    const p = saved.find((x) => x && x.id === id) || {};
    return { id, name: String(p.name || '').trim() || names[i] };
  });
}

function active(s = settings.load()) {
  const all = list(s);
  return all.find((p) => p.id === s.activeProfile) || all[0];
}

const valid = (id) => (DEFAULT_IDS.includes(id) ? id : DEFAULT_IDS[0]);
const partition = (id) => (valid(id) === 'p1' ? LEGACY : 'persist:publish-' + valid(id));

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
  },
  yt: {
    name: 'YouTube',
    domains: ['youtube.com', 'google.com'],
    origins: ['https://www.youtube.com', 'https://studio.youtube.com', 'https://accounts.google.com'],
    cookie: 'SAPISID',
    cookieDomain: 'youtube.com',
    login: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fstudio.youtube.com%2F',
  },
  ig: {
    name: 'Instagram',
    domains: ['instagram.com', 'facebook.com'],
    origins: ['https://www.instagram.com', 'https://www.facebook.com', 'https://business.facebook.com'],
    cookie: 'sessionid',
    cookieDomain: 'instagram.com',
    login: 'https://www.instagram.com/accounts/login/',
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
function login(id, pf, onClosed = () => {}) {
  const P = PLATFORMS[pf];
  if (!P) throw new Error('unknown platform');
  const key = id + ':' + pf;
  if (loginWins[key] && !loginWins[key].isDestroyed()) {
    loginWins[key].focus();
    return true;
  }
  const prof = list().find((p) => p.id === valid(id));
  const w = new BrowserWindow({
    width: 1000,
    height: 820,
    title: tr('Вход в {p} — профиль «{n}»', { p: P.name, n: prof.name }),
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
  w.loadURL(P.login);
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

module.exports = { list, active, valid, partition, sessionFor, status, login, logout, popupHandler, PLATFORMS };
