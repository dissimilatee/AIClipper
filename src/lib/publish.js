// Загрузка клипа в TikTok / YouTube Shorts / Instagram Reels из окна приложения.
// Официальные API для личного использования не подходят: без аудита TikTok публикует только «для себя»,
// а YouTube блокирует такие видео как частные. Поэтому открываем обычную страницу загрузки
// в окне приложения (вход сохраняется), сами прикрепляем файл к полю загрузки, а над страницей
// показываем панель: подпись, время публикации по плану и подсказку, где на площадке «Запланировать».
// Кнопку «Опубликовать»/«Запланировать» человек нажимает сам.
const path = require('path');
const fs = require('fs');
const { BaseWindow, WebContentsView, clipboard, shell, ipcMain } = require('electron');
const { t: tr, getLang } = require('../shared/i18n');
const profiles = require('./profiles');

const PAGES = {
  tt: { url: 'https://www.tiktok.com/tiktokstudio/upload', name: 'TikTok', maxDays: 30, minMin: 15 },
  yt: { url: 'https://www.youtube.com/upload', name: 'YouTube Shorts', maxDays: 365, minMin: 5 },
  // Reels по расписанию с компьютера — через Meta Business Suite (Instagram связан со страницей Facebook)
  ig: { url: 'https://www.instagram.com/', planUrl: 'https://business.facebook.com/latest/', name: 'Instagram Reels', maxDays: 29, minMin: 20 },
};
const BAR = 66;
const sessions = {}; // 'профиль:площадка' → { win, site, bar, clipId, onEvent, reset }

// Прикрепляем файл к первому полю <input type=file>, которое принимает видео (в т.ч. внутри shadow DOM).
async function attachFile(wc, file) {
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  const { root } = await dbg.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
  const found = [];
  const walk = (n) => {
    if (n.nodeName === 'INPUT') {
      const at = {};
      for (let i = 0; i + 1 < (n.attributes || []).length; i += 2) at[n.attributes[i]] = n.attributes[i + 1];
      if ((at.type || '').toLowerCase() === 'file') found.push({ id: n.backendNodeId, accept: at.accept || '' });
    }
    for (const k of [...(n.children || []), ...(n.shadowRoots || []), ...(n.contentDocument ? [n.contentDocument] : [])]) walk(k);
  };
  walk(root);
  const input = found.find((f) => !f.accept || /video|mp4|\*/i.test(f.accept));
  if (!input) return false;
  await dbg.sendCommand('DOM.setFileInputFiles', { files: [file], backendNodeId: input.id });
  return true;
}


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const press = async (dbg, key, code, vk, extra = {}) => {
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, ...extra });
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers: extra.modifiers || 0 });
};

// Вписываем текст в поле страницы так, будто его набрал человек: выделить всё → стереть → ввести.
// findJs — выражение, возвращающее элемент. lines — строки; между ними Enter.
// TikTok: перед Enter жмём Escape, чтобы закрыть подсказки хэштегов/упоминаний (иначе Enter выберет подсказку).
async function typeInto(wc, findJs, lines, { escape = false } = {}) {
  const found = await wc.executeJavaScript(`(() => { const el = ${findJs}; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.focus(); return true; })()`);
  if (!found) return false;
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  await sleep(150);
  await press(dbg, 'a', 'KeyA', 65, { modifiers: 4, commands: ['selectAll'] });
  await sleep(120);
  await press(dbg, 'Backspace', 'Backspace', 8);
  await sleep(150);
  for (let i = 0; i < lines.length; i++) {
    const last = i === lines.length - 1;
    await dbg.sendCommand('Input.insertText', { text: lines[i] + (last || !escape ? '' : ' ') });
    await sleep(400);
    if (escape) await press(dbg, 'Escape', 'Escape', 27);
    if (!last) {
      await sleep(120);
      await press(dbg, 'Enter', 'Enter', 13, { text: '\r' });
      await sleep(200);
    }
  }
  return true;
}

const TIKTOK_FILL = fs.readFileSync(path.join(__dirname, '..', 'publish-bar', 'tiktok-fill.js'), 'utf8');

// Что дописать на странице после того, как видео прикреплено. fill: { lines } | { title, desc }.
// Возвращает текст статуса для панели.
async function autofill(platform, wc, fill, planIso) {
  const notes = [];
  let okAll = true;
  if (platform === 'tt') {
    // TikTok сам вписывает в описание имя файла — ждём его и только потом заменяем
    const ed = '.public-DraftEditor-content';
    for (let t = 0; t < 40; t++) {
      const txt = await wc.executeJavaScript(`(() => { const e = document.querySelector('${ed}'); return e ? e.innerText.trim() : null; })()`);
      if (txt) break;
      await sleep(250);
    }
    await wc.executeJavaScript(`(() => { const b = [...document.querySelectorAll('button')].find((x) => /^(Зрозуміло|Понятно|Got it|OK)$/.test(x.innerText.trim())); if (b) b.click(); })()`);
    const ok = fill && fill.lines && fill.lines.length ? await typeInto(wc, `document.querySelector('${ed}')`, fill.lines, { escape: true }) : false;
    notes.push(ok ? tr('подпись вставлена ✓') : tr('подпись вставьте сами (⌘V)'));
    okAll = okAll && ok;
    if (planIso) {
      const d = new Date(planIso);
      await wc.executeJavaScript(TIKTOK_FILL + '; true');
      const r = await wc.executeJavaScript(`window.__aiclipperSchedule(${d.getFullYear()}, ${d.getMonth() + 1}, ${d.getDate()}, ${d.getHours()}, ${d.getMinutes()})`);
      if (r && r.ok) notes.push(tr('время поставлено: {d} {t} ✓', { d: r.date, t: r.time }));
      else {
        okAll = false;
        notes.push(r && r.error === 'day-disabled' ? tr('TikTok не даёт выбрать эту дату — поставьте время сами') : tr('время поставьте сами (кнопка «Пізніше/Запланировать»)'));
      }
    }
  } else if (platform === 'yt') {
    // окно загрузки YouTube Studio: поля «Название» и «Описание»
    let ok1 = false;
    for (let t = 0; t < 60 && !ok1; t++) {
      ok1 = await wc.executeJavaScript(`!!document.querySelector('#title-textarea #textbox')`);
      if (!ok1) await sleep(500);
    }
    const t1 = ok1 && fill && fill.title ? await typeInto(wc, `document.querySelector('#title-textarea #textbox')`, [fill.title]) : false;
    const t2 = t1 && fill.desc ? await typeInto(wc, `document.querySelector('#description-textarea #textbox')`, fill.desc.split('\n')) : false;
    notes.push(t1 && t2 ? tr('название и описание вставлены ✓') : tr('название и описание вставьте кнопками слева'));
    okAll = t1 && t2;
    if (planIso) notes.push(tr('на шаге «Доступ» выберите «Запланировать» и время с панели'));
  } else if (platform === 'ig') {
    let found = false;
    for (let t = 0; t < 120 && !found; t++) {
      found = await wc.executeJavaScript(`!!document.querySelector('[role=dialog] [contenteditable=true]')`);
      if (!found) await sleep(1000);
    }
    const ok = found && fill && fill.text ? await typeInto(wc, `document.querySelector('[role=dialog] [contenteditable=true]')`, [fill.text.replace(/\n+/g, ' ')]) : false;
    notes.push(ok ? tr('подпись вставлена ✓') : tr('подпись вставьте сами (⌘V)'));
    okAll = ok;
  }
  if (wc.debugger.isAttached()) wc.debugger.detach();
  const tail = platform === 'tt' ? (planIso ? tr('проверьте и нажмите «Запланировать»') : tr('проверьте и нажмите «Опубликовать»')) : '';
  return { text: [tr('видео прикреплено ✓'), ...notes, tail].filter(Boolean).join(' · '), ok: okAll };
}

const LOCALES = { ru: 'ru-RU', uk: 'uk-UA', en: 'en-GB' };

// Время по плану → подписи для панели и предупреждение, если площадка столько вперёд не планирует.
function planInfo(platform, iso, now = new Date()) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const page = PAGES[platform];
  const loc = LOCALES[getLang()] || 'ru-RU';
  const date = d.toLocaleDateString(loc, { day: 'numeric', month: 'long', year: 'numeric' });
  const time = d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit', hour12: false });
  const mins = (d - now) / 60000;
  let warn = '';
  if (mins < page.minMin) warn = tr('время уже прошло или слишком близко — поставьте новое или опубликуйте сразу');
  else if (mins > page.maxDays * 1440) {
    const from = new Date(d.getTime() - page.maxDays * 86400000);
    warn = tr('{p} планирует максимум на {n} дн. вперёд — загрузите этот клип не раньше {d}', {
      p: page.name,
      n: page.maxDays,
      d: from.toLocaleDateString(loc, { day: 'numeric', month: 'long' }),
    });
  }
  return { label: tr('Запланировать на:'), date, time, warn };
}

function hintFor(platform, planned) {
  if (!planned) {
    return {
      tt: tr('Вставьте подпись в поле описания и нажмите «Опубликовать».'),
      yt: tr('Вставьте заголовок, затем описание; на шаге доступа выберите «Открытый доступ».'),
      ig: tr('Нажмите «Создать», выберите видео (прикрепится само), вставьте подпись и опубликуйте.'),
    }[platform];
  }
  return {
    tt: tr('В форме загрузки выберите «Запланировать» и поставьте эту дату и время (нужен аккаунт автора или бизнес-аккаунт).'),
    yt: tr('Заголовок и описание — кнопками слева; на последнем шаге («Доступ») выберите «Запланировать» и поставьте эту дату и время.'),
    ig: tr('Meta Business Suite: «Создать Reels» → видео прикрепится само → подпись → «Запланировать». Instagram должен быть связан со страницей Facebook.'),
  }[platform];
}

ipcMain.on('pubbar', (e, action, arg) => {
  const s = Object.values(sessions).find((x) => x.bar.webContents === e.sender);
  if (!s) return;
  if (action === 'copy') clipboard.writeText(String(arg || ''));
  else if (action === 'reattach') s.reset();
  else if (action === 'posted') s.onEvent('posted');
});

// opts: { texts: [{ label, text }], plan: ISO | null, clipId, profile }; onEvent(type): 'attached' | 'posted' | 'closed'
function open(platform, file, opts = {}, onEvent = () => {}) {
  const page = PAGES[platform];
  if (!page) throw new Error('unknown platform');
  const texts = opts.texts || [];
  if (texts[0]) clipboard.writeText(texts[0].text);
  const prof = profiles.list().find((x) => x.id === profiles.valid(opts.profile));
  const key = prof.id + ':' + platform;
  const old = sessions[key];
  if (old && !old.win.isDestroyed()) old.win.close();

  const plan = planInfo(platform, opts.plan);
  const win = new BaseWindow({ width: 1240, height: 900, title: tr('Загрузка в {p}', { p: page.name }) + ' — ' + tr('профиль «{n}»', { n: prof.name }), backgroundColor: '#16161c' });
  const bar = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, '..', 'publish-bar', 'preload.js'), sandbox: true, contextIsolation: true },
  });
  const site = new WebContentsView({ webPreferences: { session: profiles.sessionFor(prof.id), sandbox: true, contextIsolation: true } });
  win.contentView.addChildView(bar);
  win.contentView.addChildView(site);
  const layout = () => {
    const [w, h] = win.getContentSize();
    bar.setBounds({ x: 0, y: 0, width: w, height: BAR });
    site.setBounds({ x: 0, y: BAR, width: w, height: Math.max(0, h - BAR) });
  };
  layout();
  win.on('resize', layout);

  const wc = site.webContents;
  // окна входа (Google, Apple, Facebook…) открываем рядом в той же сессии
  wc.setWindowOpenHandler(profiles.popupHandler(prof.id));

  const setState = (text, ok = false) => !bar.webContents.isDestroyed() && bar.webContents.send('pubbar-state', { text, ok });
  bar.webContents.on('did-finish-load', () => {
    bar.webContents.send('pubbar-init', {
      name: page.name + ' · ' + tr('профиль «{n}»', { n: prof.name }),
      texts,
      plan,
      hint: hintFor(platform, Boolean(plan)),
      labels: { copied: tr('Скопировано ✓'), reattach: tr('Прикрепить видео ещё раз'), posted: tr('Готово — отметить «выложено»') },
    });
    setState(tr('ищу поле загрузки… (войдите в аккаунт, если просит)'));
  });
  bar.webContents.loadFile(path.join(__dirname, '..', 'publish-bar', 'bar.html'));

  // страница загрузки — одностраничное приложение: поле для файла появляется не сразу
  // (а в Instagram — только после нажатия «Создать»), поэтому проверяем его периодически
  let done = false;
  let busy = false;
  const tick = async () => {
    if (done || busy || wc.isDestroyed()) return;
    busy = true;
    try {
      if (await attachFile(wc, file)) {
        done = true;
        setState(tr('видео прикреплено ✓ · вписываю подпись…'), true);
        onEvent('attached');
        try {
          const r = await autofill(platform, wc, opts.fill, opts.plan);
          setState(r.text, r.ok);
        } catch (e) {
          setState(tr('видео прикреплено ✓ · подпись и время поставьте сами'), true);
        }
        if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
      }
    } catch {
      // страница ещё грузится или ушла на вход — попробуем позже
    }
    busy = false;
  };
  const timer = setInterval(tick, 1500);
  const sess = {
    win,
    bar,
    site,
    onEvent,
    reset: () => {
      done = false;
      setState(tr('ищу поле загрузки…'));
      tick();
    },
  };
  sessions[key] = sess;
  win.on('closed', () => {
    clearInterval(timer);
    if (sessions[key] === sess) delete sessions[key];
    for (const v of [bar, site]) if (!v.webContents.isDestroyed()) v.webContents.close();
    onEvent('closed');
  });
  wc.loadURL(plan && page.planUrl ? page.planUrl : page.url);
  return true;
}

function openInBrowser(platform, planned = false) {
  const page = PAGES[platform];
  if (page) shell.openExternal(planned && page.planUrl ? page.planUrl : page.url);
}

module.exports = { open, openInBrowser, attachFile, planInfo, PAGES };
