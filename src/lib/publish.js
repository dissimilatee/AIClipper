// Загрузка клипа в TikTok / YouTube Shorts из окна приложения.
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
const ClipCaption = require('../shared/caption');

const PAGES = {
  tt: { url: 'https://www.tiktok.com/tiktokstudio/upload', name: 'TikTok', maxDays: 30, minMin: 15 },
  yt: { url: 'https://www.youtube.com/upload', name: 'YouTube Shorts', maxDays: 365, minMin: 5 },
};
// проверка из исходников: страница-макет вместо настоящего TikTok
if (process.env.AICLIPPER_TT_URL && !require('electron').app.isPackaged) PAGES.tt.url = process.env.AICLIPPER_TT_URL;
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
  // страница ведёт себя как окно в фокусе, даже если человек в это время работает в другом окне
  // (иначе «выделить всё» и Enter не срабатывают и новый текст дописывается к старому)
  await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await wc.executeJavaScript(`(() => { const el = ${findJs}; if (el) el.focus(); })()`);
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

const SEL = {
  tt: '.public-DraftEditor-content',
  ytTitle: '#title-textarea #textbox',
  ytDesc: '#description-textarea #textbox',
};
const readText = (wc, sel) => wc.executeJavaScript(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? e.innerText : null; })()`);

// Вписывает подпись и перечитывает её со страницы: на площадку должно уйти ровно то, что в программе.
// Не совпало — стираем и вписываем ещё раз. Возвращает { ok, note }.
// TikTok: хэштег активен (синий, кликабельный), только если выбран из подсказок. Поэтому каждый #тег
// вставляется так: кнопка «Хештег» над полем (ставит # и открывает подсказки) → тег по буквам →
// клик по пункту подсказки, совпадающему с тегом точно (он первый, даже если тега ещё нет в TikTok).
// Если подсказки не появились — тег остаётся простым текстом (как раньше). Обычный текст печатается как раньше.
const HASHTAG_BTN = `document.querySelector('#web-creation-caption-hashtag-button') || [...document.querySelectorAll('[data-e2e=caption_container] button')].find((b) => /хештег|хэштег|hashtag/i.test((b.getAttribute('aria-label') || '') + ' ' + b.textContent))`;
async function typeTikTokCaption(wc, lines) {
  const ed = `document.querySelector(${JSON.stringify(SEL.tt)})`;
  const found = await wc.executeJavaScript(`(() => { const el = ${ed}; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.focus(); return true; })()`);
  if (!found) return { typed: false, tags: 0, active: 0 };
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await sleep(150);
  await press(dbg, 'a', 'KeyA', 65, { modifiers: 4, commands: ['selectAll'] });
  await sleep(120);
  await press(dbg, 'Backspace', 'Backspace', 8);
  await sleep(150);
  const ins = (text) => dbg.sendCommand('Input.insertText', { text });
  let tags = 0;
  let active = 0;
  for (let li = 0; li < lines.length; li++) {
    const tokens = String(lines[li]).split(/\s+/).filter(Boolean);
    let pending = ''; // обычный текст копим и печатаем одним куском
    const flush = async () => {
      if (!pending) return;
      await ins(pending);
      pending = '';
      await sleep(250);
      await press(dbg, 'Escape', 'Escape', 27); // закрыть подсказки упоминаний/хэштегов от обычного текста
    };
    for (let k = 0; k < tokens.length; k++) {
      const tok = tokens[k];
      const m = tok.match(/^#([\p{L}\p{N}_]+)$/u);
      if (!m) {
        pending += tok + (k < tokens.length - 1 ? ' ' : '');
        continue;
      }
      await flush();
      tags++;
      const tag = m[1];
      let ok = false;
      if (await realClick(wc, HASHTAG_BTN)) {
        await sleep(350);
        // кнопка ставит «#»; если по какой-то причине не поставила — допечатаем
        const hasHash = await wc.executeJavaScript(`/#$/.test((${ed} || {}).innerText.replace(/\\s+$/, ''))`);
        if (!hasHash) await ins('#');
        for (const ch of tag) {
          await ins(ch);
          await sleep(90);
        }
        const exact = `[...document.querySelectorAll('.hashtag-suggestion-item')].find((e) => e.offsetParent !== null && (e.querySelector('.hash-tag-topic') || e).textContent.trim().toLowerCase() === ${JSON.stringify('#' + tag.toLowerCase())})`;
        for (let w = 0; w < 40 && !ok; w++) {
          if (await wc.executeJavaScript(`Boolean(${exact})`)) ok = await realClick(wc, exact);
          else await sleep(100);
        }
        if (ok) {
          active++;
          await sleep(300); // TikTok сам ставит пробел после тега
        }
      }
      if (!ok) {
        // подсказки не пришли — оставляем тег текстом
        const typedAlready = await wc.executeJavaScript(`(${ed} || {}).innerText.replace(/\\s+$/, '').endsWith(${JSON.stringify('#' + tag)})`);
        if (!typedAlready) await ins('#' + tag);
        await press(dbg, 'Escape', 'Escape', 27);
        await ins(' ');
      }
    }
    await flush();
    if (li < lines.length - 1) {
      await sleep(120);
      await press(dbg, 'Escape', 'Escape', 27);
      await press(dbg, 'Enter', 'Enter', 13, { text: '\r' });
      await sleep(200);
    }
  }
  return { typed: true, tags, active };
}
const activeTags = (wc) => wc.executeJavaScript(`[...document.querySelectorAll(${JSON.stringify(SEL.tt + ' .mention')})].map((e) => e.textContent.trim().toLowerCase())`).catch(() => []);

async function fillCaption(platform, wc, fill) {
  if (!fill) return { ok: false, note: '' };
  const tries = async (sel, lines, opts) => {
    const want = lines.join('\n');
    for (let i = 0; i < 2; i++) {
      if (!(await typeInto(wc, `document.querySelector(${JSON.stringify(sel)})`, lines, opts))) return false;
      await sleep(300);
      if (ClipCaption.same(await readText(wc, sel), want)) return true;
    }
    return false;
  };
  if (platform === 'tt') {
    if (!fill.lines || !fill.lines.length) return { ok: false, note: '' };
    const want = fill.lines.join('\n');
    const wantTags = (want.match(/#[\p{L}\p{N}_]+/gu) || []).map((t) => t.toLowerCase());
    let textOk = false;
    let tagsOk = false;
    for (let i = 0; i < 2 && !(textOk && tagsOk); i++) {
      const r = await typeTikTokCaption(wc, fill.lines);
      if (!r.typed) break;
      await sleep(400);
      textOk = ClipCaption.same(await readText(wc, SEL.tt), want);
      const act = await activeTags(wc);
      tagsOk = wantTags.every((t) => act.includes(t));
    }
    if (!textOk) return { ok: false, note: tr('⚠ подпись на странице не совпала с программой — поправьте её в поле или нажмите «Вписать подпись ещё раз»') };
    // текст верный, но TikTok не дал подсказки для части тегов — публиковать можно, теги просто не синие
    return { ok: true, note: tagsOk ? tr('подпись вставлена и проверена ✓, хэштеги активны') : tr('подпись вставлена ✓ (часть хэштегов TikTok не подсветил)') };
  }
  if (platform === 'yt') {
    const t1 = fill.title ? await tries(SEL.ytTitle, [fill.title]) : false;
    const t2 = t1 && fill.desc ? await tries(SEL.ytDesc, fill.desc.split('\n')) : false;
    return { ok: t1 && t2, note: t1 && t2 ? tr('название и описание вставлены и проверены ✓') : tr('⚠ название/описание не совпали с программой — вставьте их кнопками слева') };
  }
  return { ok: false, note: '' };
}

// Что дописать на странице после того, как видео прикреплено. fill: { lines } | { title, desc } | { text }.
// Возвращает текст статуса для панели.
async function autofill(platform, wc, fill, planIso) {
  const notes = [];
  let okAll = true;
  if (platform === 'tt') {
    // TikTok сам вписывает в описание имя файла — ждём его и только потом заменяем
    for (let t = 0; t < 40; t++) {
      const txt = await readText(wc, SEL.tt);
      if (txt && txt.trim()) break;
      await sleep(250);
    }
    await wc.executeJavaScript(`(() => { const b = [...document.querySelectorAll('button')].find((x) => /^(Зрозуміло|Понятно|Got it|OK)$/.test(x.innerText.trim())); if (b) b.click(); })()`);
    const r = await fillCaption('tt', wc, fill);
    notes.push(r.note);
    okAll = okAll && r.ok;
    if (planIso) {
      const r2 = await scheduleTikTok(wc, planIso);
      notes.push(r2.note);
      okAll = okAll && r2.ok;
    }
  } else if (platform === 'yt') {
    // окно загрузки YouTube Studio: поля «Название» и «Описание»
    let found = false;
    for (let t = 0; t < 60 && !found; t++) {
      found = await wc.executeJavaScript(`!!document.querySelector('${SEL.ytTitle}')`);
      if (!found) await sleep(500);
    }
    const r = found ? await fillCaption('yt', wc, fill) : { ok: false, note: tr('название и описание вставьте кнопками слева') };
    notes.push(r.note);
    okAll = r.ok;
    if (planIso) notes.push(tr('на шаге «Доступ» выберите «Запланировать» и время с панели'));
  }
  if (wc.debugger.isAttached()) wc.debugger.detach();
  const tail = platform === 'tt' ? (planIso ? tr('проверьте и нажмите «Запланировать»') : tr('проверьте и нажмите «Опубликовать»')) : '';
  return { text: [tr('видео прикреплено ✓'), ...notes, tail].filter(Boolean).join(' · '), ok: okAll };
}

// У TikTok время выбирается с шагом 5 минут: округляем до ближайших 5 минут (с переходом через час и день).
function snapPlan(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return new Date(Math.round(d.getTime() / 300000) * 300000);
}

// Ставит в форме TikTok «Запланировать» и время из плана. Можно вызывать повторно — время перепишется.
// Настоящий клик мышью по элементу страницы (через отладчик): новая форма TikTok не реагирует
// на программные события click, только на «живую» мышь. findJs — выражение, возвращающее элемент.
async function realClick(wc, findJs) {
  const r = await wc.executeJavaScript(`(() => {
    const el = ${findJs};
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0 ? [b.left + b.width / 2, b.top + b.height / 2] : null;
  })()`);
  if (!r) return false;
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await sleep(80);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await dbg.sendCommand('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
  return true;
}
const waitFor = async (wc, expr, ms = 3000) => {
  for (let t = 0; t < ms; t += 100) {
    if (await wc.executeJavaScript(`Boolean(${expr})`)) return true;
    await sleep(100);
  }
  return false;
};

// Новая форма TikTok Studio (с декабря 2026 у части аккаунтов): два поля только для чтения —
// время «HH:MM» и дата «YYYY-MM-DD»; время выбирается в двух списках (часы, минуты по 5),
// дата — в календаре со стрелками месяцев. Всё — настоящими кликами, потом сверка значений в полях.
const NEW_INPUTS = `document.querySelectorAll('.scheduled-picker input.TUXTextInputCore-input')`;
async function scheduleTikTokNew(wc, d) {
  const pad = (n) => String(n).padStart(2, '0');
  const wantDate = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const wantTime = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const values = () => wc.executeJavaScript(`[...${NEW_INPUTS}].map((i) => i.value)`);
  // «Пізніше / Запланировать» — радиокнопка
  const sched = `document.querySelector('input[name="postSchedule"][value="schedule"]')`;
  if (!(await wc.executeJavaScript(`${sched} && ${sched}.checked`))) {
    await realClick(wc, `${sched} && (${sched}.closest('label') || ${sched})`);
    await waitFor(wc, `${NEW_INPUTS}.length >= 2`);
  }
  const close = async () => {
    await wc.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })); 1`);
    await sleep(150);
    // клик по заголовку блока закрывает раскрытые списки
    await realClick(wc, `document.querySelector('[data-e2e=schedule_container] .scheduled-title-container')`);
    await sleep(200);
  };
  let error = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    let [time, date] = await values();
    // ---- дата ----
    if (date !== wantDate) {
      await realClick(wc, `${NEW_INPUTS}[1]`);
      if (!(await waitFor(wc, `(() => { const c = document.querySelector('.calendar-wrapper'); return c && c.getBoundingClientRect().height > 150; })()`))) {
        error = 'no-calendar';
        continue;
      }
      await sleep(150);
      // календарь открывается на месяце выбранной даты — листаем на разницу месяцев
      const [cy, cm] = (date || wantDate).split('-').map(Number);
      let diff = d.getFullYear() * 12 + d.getMonth() - (cy * 12 + cm - 1);
      while (diff !== 0) {
        const arrows = `document.querySelectorAll('.calendar-wrapper .month-header-wrapper .arrow')`;
        if (!(await realClick(wc, `${arrows}[${diff > 0 ? 1 : 0}]`))) break;
        diff += diff > 0 ? -1 : 1;
        await sleep(200);
      }
      // дни показанного месяца — от первой «1» до следующей «1»
      const dayJs = `(() => {
        const days = [...document.querySelectorAll('.calendar-wrapper span.day')];
        const a = days.findIndex((x) => x.textContent.trim() === '1');
        let b = days.findIndex((x, i) => i > a && x.textContent.trim() === '1');
        if (b < 0) b = days.length;
        return days.slice(a, b).find((x) => x.textContent.trim() === '${d.getDate()}');
      })()`;
      const ok = await wc.executeJavaScript(`(() => { const x = ${dayJs}; return x ? (/\\bvalid\\b/.test(x.className) ? 'valid' : 'disabled') : 'none'; })()`);
      if (ok !== 'valid') {
        error = ok === 'disabled' ? 'day-disabled' : 'no-day';
        await close();
        break;
      }
      await realClick(wc, dayJs);
      await sleep(400);
      await close();
      [time, date] = await values();
    }
    // ---- время ----
    if (time !== wantTime) {
      await realClick(wc, `${NEW_INPUTS}[0]`);
      // список раскрывается с анимацией (высота растёт от 0) — кликать можно, только когда он открыт целиком
      if (!(await waitFor(wc, `(() => { const c = document.querySelector('.scheduled-picker .tiktok-timepicker-time-picker-container'); return c && !/invisible/.test(c.className) && c.getBoundingClientRect().height > 150; })()`))) {
        error = 'no-time-list';
        continue;
      }
      await sleep(150);
      const item = (col, txt) => `[...(document.querySelectorAll('.scheduled-picker .tiktok-timepicker-option-list')[${col}] || { children: [] }).children].find((x) => x.textContent.trim() === '${txt}')`;
      const dis = (col, txt) => wc.executeJavaScript(`(() => { const x = ${item(col, txt)}; return !x ? 'none' : /disabled/i.test(x.className + ' ' + (x.firstElementChild ? x.firstElementChild.className : '')) ? 'disabled' : 'ok'; })()`);
      const h = await dis(0, pad(d.getHours()));
      if (h !== 'ok') {
        error = h === 'disabled' ? 'hour-disabled' : 'no-hour';
        await close();
        break;
      }
      await realClick(wc, item(0, pad(d.getHours())));
      await sleep(300);
      const m = await dis(1, pad(d.getMinutes()));
      if (m !== 'ok') {
        error = m === 'disabled' ? 'minute-disabled' : 'no-minute';
        await close();
        break;
      }
      await realClick(wc, item(1, pad(d.getMinutes())));
      await sleep(300);
      await close();
    }
    [time, date] = await values();
    if (time === wantTime && date === wantDate) return { ok: true, date, time };
    error = error || 'verify';
    await sleep(300);
  }
  const [time, date] = await values();
  return { ok: false, date, time, error };
}

async function scheduleTikTok(wc, planIso) {
  const d = snapPlan(planIso);
  if (!d) return { ok: false, note: '' };
  const pad = (n) => String(n).padStart(2, '0');
  const want = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if ((d - Date.now()) / 60000 < PAGES.tt.minMin) {
    return { ok: false, note: tr('время {t} уже прошло или до него меньше {n} мин — TikTok его не примет, поставьте новое', { t: want, n: PAGES.tt.minMin }) };
  }
  if (wc.isDestroyed()) return { ok: false, note: '' };
  let r;
  // У TikTok встречаются два вида формы — определяем по тому, что реально есть на странице:
  //  • списки «Select date» / «Select time» (календарь DatePicker, колёса часов и минут) — tiktok-fill.js;
  //  • два поля «HH:MM» и «YYYY-MM-DD» (.scheduled-picker input) — scheduleTikTokNew.
  // Если «Пізніше» ещё не включено, поля появляются только после него — тогда пробуем оба вида.
  const kind = await wc.executeJavaScript(`(() => {
    if (document.querySelector('[aria-label="Select date"]')) return 'picker';
    if (document.querySelectorAll('.scheduled-picker input.TUXTextInputCore-input').length >= 2) return 'inputs';
    return document.querySelector('[data-e2e=schedule_container]') ? 'unknown' : 'none';
  })()`);
  const viaPicker = async () => {
    await wc.executeJavaScript(TIKTOK_FILL + '; true');
    return wc.executeJavaScript(`window.__aiclipperSchedule(${d.getFullYear()}, ${d.getMonth() + 1}, ${d.getDate()}, ${d.getHours()}, ${d.getMinutes()})`);
  };
  const viaInputs = () => scheduleTikTokNew(wc, d).catch((e) => ({ ok: false, error: e.message }));
  if (kind === 'inputs') r = await viaInputs();
  else r = await viaPicker().catch((e) => ({ ok: false, error: e.message }));
  // «Пізніше» включили только сейчас — мог появиться другой вид формы
  if (!r.ok && r.error !== 'tz' && !/disabled/.test(r.error || '')) {
    const k2 = await wc.executeJavaScript(`document.querySelector('[aria-label="Select date"]') ? 'picker' : document.querySelectorAll('.scheduled-picker input.TUXTextInputCore-input').length >= 2 ? 'inputs' : ''`);
    if (k2 === 'inputs' && kind !== 'inputs') r = await viaInputs();
    else if (k2 === 'picker' && kind === 'inputs') r = await viaPicker().catch((e) => ({ ok: false, error: e.message }));
  }
  if (r && r.ok) return { ok: true, note: tr('время поставлено: {d} {t} ✓', { d: r.date, t: r.time }) };
  if (r && r.error === 'day-disabled') return { ok: false, note: tr('TikTok не даёт выбрать эту дату — поставьте время сами') };
  if (r && r.error === 'tz') return { ok: false, note: tr('в форме TikTok выбран другой часовой пояс ({z}) и переключить на местный не вышло — выберите «Местное время» сами', { z: r.tz || '?' }) };
  if (r && (r.error === 'hour-disabled' || r.error === 'minute-disabled')) return { ok: false, note: tr('TikTok не даёт выбрать {t} в этот день — поставьте время сами', { t: want }) };
  // не получилось: показываем, что сейчас стоит в форме, чтобы старое время не ушло незамеченным
  const now = r && (r.time || r.date) ? ` (${tr('в форме сейчас {t}', { t: [r.date, r.time].filter(Boolean).join(' ') })})` : '';
  return { ok: false, note: tr('⚠ время {t} поставить не удалось — выберите его в форме сами', { t: want }) + now };
}

// Автоматическая постановка в TikTok (пакетная публикация по плану): ждём, пока видео догрузится,
// ещё раз сверяем подпись и время с программой и только тогда нажимаем «Запланировать».
// Если что-то не сходится — ничего не нажимаем и возвращаем причину.
// AICLIPPER_DRYRUN=1 — всё то же самое, но без нажатия (для проверки).
const DONE_TEXT = /^(Post now|Опублікувати зараз|Опубликовать сейчас|Schedule|Запланувати|Запланировать)$/i;
// Проверки TikTok после загрузки: «Перевірка авторських прав на музику» (~30 с) и «Проста перевірка
// контенту» (~10 мин). У каждой несколько заготовленных состояний, видимое — с data-show="true"
// (у проверки музыки — просто видимое). Возвращает { state, text }:
// checking — идёт; ok — всё прошло; warn — «обмежений доступ»; error — «Щось пішло не так»;
// unavailable — лимит проверок / функция недоступна (проверить нельзя).
const CHECKS_JS = `(() => {
  const res = [...document.querySelectorAll('.status-result')].filter((e) => /status-(check|success|ready|error|warn)/.test(e.className));
  const shown = res.filter((e) => e.getAttribute('data-show') === 'true' || (!e.hasAttribute('data-show') && e.offsetParent !== null));
  const items = shown.map((e) => ({ cls: e.className, text: e.innerText.replace(/\\s+/g, ' ').trim() }));
  if (!items.length) return { state: 'none', items };
  const has = (re) => items.find((x) => re.test(x.cls));
  const t = (x) => x.text.slice(0, 140);
  if (has(/status-check/)) return { state: 'checking', text: t(has(/status-check/)), items };
  if (has(/status-warn/)) return { state: 'warn', text: t(has(/status-warn/)), items };
  if (has(/status-error/)) return { state: 'error', text: t(has(/status-error/)), items };
  const ready = items.find((x) => /status-ready/.test(x.cls));
  if (ready && /(ліміт|лимит|limit|недоступн|unavailable|not available)/i.test(ready.text)) return { state: 'unavailable', text: t(ready), items };
  if (ready) return { state: 'checking', text: t(ready), items }; // ещё не началась
  return { state: 'ok', items };
})()`;
async function waitChecks(wc, setState) {
  let retried = false;
  const t0 = Date.now();
  let lastNote = 0;
  while (Date.now() - t0 < 15 * 60000) {
    if (wc.isDestroyed()) return { ok: false, note: tr('окно закрыто') };
    const r = await wc.executeJavaScript(CHECKS_JS).catch(() => ({ state: 'checking' }));
    if (r.state === 'ok' || (r.state === 'none' && Date.now() - t0 > 20000)) return { ok: true };
    if (r.state === 'unavailable') return { ok: true, note: tr('проверка TikTok недоступна ({t}) — планирую без неё', { t: r.text }) };
    if (r.state === 'warn') return { ok: false, note: tr('TikTok предупредил: {t} — не планирую, проверьте ролик', { t: r.text }) };
    if (r.state === 'error') {
      if (retried) return { ok: false, note: tr('проверка TikTok не прошла: {t}', { t: r.text }) };
      retried = true;
      // «Повторити» в блоке с ошибкой
      await wc.executeJavaScript(
        `(() => { const e = [...document.querySelectorAll('.status-result.status-error')].find((x) => x.getAttribute('data-show') === 'true' || x.offsetParent !== null); const b = e && [...e.querySelectorAll('button, a, span')].find((x) => /^(Повторити|Повторить|Retry|Try again)$/i.test(x.textContent.trim())); if (b) b.click(); return Boolean(b); })()`
      );
      await sleep(3000);
      continue;
    }
    if (Date.now() - lastNote > 10000) {
      const mins = Math.floor((Date.now() - t0) / 60000);
      setState(tr('жду проверку TikTok ({m} мин): {t}', { m: mins, t: r.text || '…' }));
      lastNote = Date.now();
    }
    await sleep(3000);
  }
  return { ok: false, note: tr('проверка TikTok не закончилась за 15 минут — не планирую') };
}

// ctx.clicked — нажата ли уже кнопка публикации (у каждого окна свой: очередь идёт в несколько окон)
async function submitTikTok(wc, fill, planIso, setState, ctx = {}) {
  ctx.clicked = false;
  const btnState = () =>
    wc.executeJavaScript(`(() => {
      const b = document.querySelector('[data-e2e=post_video_button]');
      const st = document.querySelector('[data-e2e=upload_status_container]');
      if (!b) return null;
      const off = b.disabled || b.getAttribute('aria-disabled') === 'true' || /disabled|loading/i.test(b.className);
      return { text: b.innerText.trim(), off, status: st ? st.innerText.replace(/\s+/g, ' ') : '' };
    })()`);
  // 1) видео должно догрузиться на сервер (кнопка становится активной, проценты исчезают)
  let b = null;
  for (let t = 0; t < 600; t++) {
    if (wc.isDestroyed()) return { ok: false, note: tr('окно закрыто') };
    b = await btnState();
    if (b && !b.off && !/\d+(\.\d+)?\s*%/.test(b.status)) break;
    if (t % 5 === 0) setState(tr('жду, пока TikTok догрузит видео…') + (b && b.status ? ' ' + b.status.slice(0, 60) : ''));
    await sleep(1000);
  }
  if (!b || b.off) return { ok: false, note: tr('TikTok не дал нажать кнопку публикации (видео не догрузилось за 10 минут)') };
  // 1б) проверки TikTok (авторские права, «Проста перевірка контенту») — дождаться, пока пройдут
  const chk = await waitChecks(wc, setState);
  if (!chk.ok) return chk;
  if (chk.note) setState(chk.note);
  // 2) подпись на странице = подпись в программе
  const want = (fill && fill.lines ? fill.lines : []).join('\n');
  if (!want || !ClipCaption.same(await readText(wc, SEL.tt), want)) {
    const r = await fillCaption('tt', wc, fill);
    if (!r.ok) return { ok: false, note: tr('подпись на странице не совпала с программой — не публикую') };
  }
  // 3) время: ещё раз ставим и проверяем (если уже стоит — ничего не меняется)
  if (planIso) {
    const r = await scheduleTikTok(wc, planIso);
    if (!r.ok) return { ok: false, note: r.note || tr('время поставить не удалось — не публикую') };
  }
  b = await btnState();
  const isSchedule = /Запланувати|Запланировать|Schedule/i.test(b ? b.text : '');
  // время стоит, а кнопка «Опубликовать» — значит, TikTok сбросил «Пізніше»; сразу не публикуем
  if (planIso && !isSchedule) return { ok: false, note: tr('TikTok не включил «Запланировать» — не публикую сразу') };
  if (process.env.AICLIPPER_DRYRUN) return { ok: true, dry: true, note: tr('проверка: всё готово, кнопку «{b}» не нажимаю', { b: b.text }) };
  // 4) нажать и дождаться, что TikTok принял публикацию
  await wc.executeJavaScript(TIKTOK_FILL + '; true');
  ctx.clicked = true;
  // с этого момента публикация могла уйти: ошибки дальше — «проверьте», а не «не получилось»,
  // чтобы повторный запуск не выложил ролик второй раз
  try {
    await wc.executeJavaScript(`window.__aiclipperTap(document.querySelector('[data-e2e=post_video_button]'))`);
  } catch {}
  setState(tr('нажал «{b}», жду ответ TikTok…', { b: b.text }));
  for (let t = 0; t < 120; t++) {
    await sleep(1000);
    if (wc.isDestroyed()) return { ok: false, unsure: true, note: tr('окно закрыли сразу после нажатия — проверьте в TikTok Studio') };
    // TikTok после публикации уходит со страницы загрузки
    if (/\/tiktokstudio\/(content|post)/.test(wc.getURL()) && !/upload/.test(wc.getURL())) return { ok: true, note: tr('TikTok принял ✓') };
    let r = null;
    try {
      r = await wc.executeJavaScript(`(() => {
      if (/\/tiktokstudio\/(content|post)/.test(location.pathname) && !/upload/.test(location.pathname)) return { done: 'url' };
      // TikTok иногда переспрашивает (проверка контента ещё идёт) — подтверждаем ту же публикацию
      const dlg = [...document.querySelectorAll('[role=dialog], .TUXModal, [class*=Modal]')].find((d) => d.offsetParent);
      if (dlg) {
        const btn = [...dlg.querySelectorAll('button')].find((x) => ${DONE_TEXT}.test(x.innerText.trim()));
        if (btn) { btn.click(); return { clicked: btn.innerText.trim() }; }
      }
      const pb = document.querySelector('[data-e2e=post_video_button]');
      if (!pb && !document.querySelector('[data-e2e=caption_container]')) return { done: 'form-gone' };
      const txt = document.body.innerText;
      if (/(запланован|заплановано|scheduled|опубліковано|опубликовано|being uploaded|завантажується)/i.test(txt) && !pb) return { done: 'text' };
      return null;
    })()`);
    } catch {
      continue; // страница как раз перезагружается — посмотрим через секунду
    }
    if (r && r.done) return { ok: true, note: tr('TikTok принял ✓') };
    if (r && r.clicked) setState(tr('подтвердил «{b}»…', { b: r.clicked }));
  }
  return { ok: false, unsure: true, note: tr('TikTok не ответил за 2 минуты — проверьте в TikTok Studio') };
}

const LOCALES = { ru: 'ru-RU', uk: 'uk-UA', en: 'en-GB' };

// Время по плану → подписи для панели и предупреждение, если площадка столько вперёд не планирует.
function planInfo(platform, iso, now = new Date()) {
  const d = platform === 'tt' ? snapPlan(iso) : iso ? new Date(iso) : null;
  if (!d || isNaN(d)) return null;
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
    }[platform];
  }
  return {
    tt: tr('В форме загрузки выберите «Запланировать» и поставьте эту дату и время (нужен аккаунт автора или бизнес-аккаунт).'),
    yt: tr('Заголовок и описание — кнопками слева; на последнем шаге («Доступ») выберите «Запланировать» и поставьте эту дату и время.'),
  }[platform];
}

ipcMain.on('pubbar', (e, action, arg) => {
  const s = Object.values(sessions).find((x) => x.bar.webContents === e.sender);
  if (!s) return;
  if (action === 'copy') clipboard.writeText(String(arg || ''));
  else if (action === 'reattach') s.reset();
  else if (action === 'reschedule') s.reschedule();
  else if (action === 'posted') s.onEvent('posted');
  else if (action === 'refill') s.refill();
});

// opts: { texts: [{ label, text }], plan: ISO | null, clipId, profile }; onEvent(type): 'attached' | 'posted' | 'closed'
function open(platform, file, opts = {}, onEvent = () => {}) {
  const page = PAGES[platform];
  if (!page) throw new Error('unknown platform');
  const texts = opts.texts || [];
  if (texts[0]) clipboard.writeText(texts[0].text);
  const prof = profiles.list().find((x) => x.id === profiles.valid(opts.profile));
  // окно пакетной публикации со сбоем остаётся открытым — следующее его не закрывает
  const key = prof.id + ':' + platform + (opts.auto ? ':auto:' + opts.clipId : '');
  const old = sessions[key];
  if (old && !old.win.isDestroyed()) old.win.close();

  opts = { ...opts };
  const win = new BaseWindow({ show: !opts.auto, width: 1240, height: 900, title: tr('Загрузка в {p}', { p: page.name }) + ' — ' + tr('профиль «{n}»', { n: prof.name }), backgroundColor: '#16161c' });
  const bar = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, '..', 'publish-bar', 'preload.js'), sandbox: true, contextIsolation: true },
  });
  const site = new WebContentsView({ webPreferences: { session: profiles.sessionFor(prof.id), sandbox: true, contextIsolation: true, backgroundThrottling: !opts.auto } });
  if (opts.auto) win.showInactive(); // пакетная публикация: окно видно, но не отбирает фокус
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
  // страница TikTok упала или не загрузилась — в очереди сразу ответ (окно остаётся открытым: видно, что случилось)
  const pageBroken = (why) => {
    if (!opts.auto || autoResult) return;
    autoResult = { ok: false, unsure: Boolean(sess && sess.ctx && sess.ctx.clicked), note: why };
    setState(why);
    onEvent('auto-failed', autoResult);
  };
  wc.on('render-process-gone', (_e, d) => pageBroken(tr('страница TikTok упала ({r}) — откройте её заново', { r: (d && d.reason) || '?' })));
  wc.on('did-fail-load', (_e, code, desc, _url, isMain) => {
    if (isMain && code !== -3) pageBroken(tr('страница TikTok не загрузилась: {d}', { d: desc || code }));
  });

  const setState = (text, ok = false) => {
    if (!bar.webContents.isDestroyed()) bar.webContents.send('pubbar-state', { text, ok });
    try {
      onEvent('state', { text, ok });
    } catch {}
  };
  // панель всегда показывает текущие подпись и время клипа (их можно поменять в программе, пока окно открыто)
  const sendInit = () => {
    if (bar.webContents.isDestroyed()) return;
    const plan = planInfo(platform, opts.plan);
    bar.webContents.send('pubbar-init', {
      name: page.name + ' · ' + tr('профиль «{n}»', { n: prof.name }),
      texts: opts.texts || [],
      plan,
      canReschedule: platform === 'tt' && Boolean(plan),
      hint: hintFor(platform, Boolean(plan)),
      labels: { copied: tr('Скопировано ✓'), refill: tr('Вписать подпись ещё раз'), reattach: tr('Прикрепить видео ещё раз'), reschedule: tr('Поставить время ещё раз'), posted: tr('Готово — отметить «выложено»') },
    });
  };
  bar.webContents.on('did-finish-load', () => {
    sendInit();
    setState(tr('ищу поле загрузки… (войдите в аккаунт, если просит)'));
  });
  bar.webContents.loadFile(path.join(__dirname, '..', 'publish-bar', 'bar.html'));

  // страница загрузки — одностраничное приложение: поле для файла появляется не сразу
  // — поэтому проверяем его периодически
  let done = false;
  let busy = false;
  let scheduling = null;
  let filling = null; // идёт первое заполнение формы (подпись + время)
  let autoResult = null;
  let refilling = null;
  // подпись поменяли в программе — переписываем поле на странице целиком и сверяем
  const refill = async () => {
    if (!done || wc.isDestroyed() || opts.auto) return;
    if (refilling) return (refilling.again = true);
    const job = { again: false };
    refilling = job;
    await Promise.resolve(filling).catch(() => {});
    do {
      job.again = false;
      setState(tr('подпись изменилась в программе — переписываю…'));
      try {
        const r = await fillCaption(platform, wc, opts.fill);
        setState(r.note, r.ok);
      } catch {
        setState(tr('подпись изменилась — вставьте новую кнопкой слева'));
      }
    } while (job.again && !wc.isDestroyed());
    if (!wc.isDestroyed() && wc.debugger.isAttached() && !scheduling) wc.debugger.detach();
    refilling = null;
  };
  // только время (видео уже прикреплено): после смены времени в программе или по кнопке на панели
  const reschedule = async () => {
    if (platform !== 'tt' || !done || wc.isDestroyed()) return;
    if (!opts.plan) return setState(tr('время убрано — в форме выберите «Сейчас» и нажмите «Опубликовать»'));
    if (scheduling) {
      // уже ставим — после этого поставим ещё раз, уже новое время
      scheduling.again = true;
      return scheduling.done;
    }
    const job = { again: false };
    scheduling = job;
    job.done = (async () => {
      await Promise.resolve(filling).catch(() => {});
      do {
        job.again = false;
        setState(tr('ставлю время…'));
        try {
          const r = await scheduleTikTok(wc, opts.plan);
          setState(r.note + (r.ok ? ' · ' + tr('проверьте и нажмите «Запланировать»') : ''), r.ok);
        } catch {
          setState(tr('время поставьте сами (кнопка «Пізніше/Запланировать»)'));
        }
      } while (job.again && !wc.isDestroyed());
      scheduling = null;
    })();
    return job.done;
  };
  const tick = async () => {
    if (done || busy || wc.isDestroyed()) return;
    busy = true;
    try {
      if (await attachFile(wc, sess.file)) {
        done = true;
        setState(tr('видео прикреплено ✓ · вписываю подпись…'), true);
        onEvent('attached');
        const planAtStart = opts.plan;
        filling = autofill(platform, wc, opts.fill, opts.plan);
        try {
          const r = await filling;
          setState(r.text, r.ok);
        } catch (e) {
          setState(tr('видео прикреплено ✓ · подпись и время поставьте сами'), true);
        }
        filling = null;
        if (opts.auto) {
          // пакетная публикация: проверить всё ещё раз, нажать «Запланировать», закрыть окно
          let res;
          const ctx = {};
          sess.ctx = ctx;
          try {
            res = platform === 'tt' ? await submitTikTok(wc, opts.fill, opts.plan, setState, ctx) : { ok: false, note: 'unsupported' };
          } catch (e) {
            res = { ok: false, unsure: ctx.clicked, note: (ctx.clicked ? tr('после нажатия: ') : '') + e.message };
          }
          setState(res.note, res.ok);
          autoResult = res;
          onEvent(res.ok ? 'auto-done' : 'auto-failed', res);
          if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
          // при ошибке окно остаётся открытым: видно, что пошло не так, можно доделать руками
          if (res.ok) setTimeout(() => !win.isDestroyed() && win.close(), 1500);
          busy = false;
          return;
        }
        // время поменяли, пока заполнялась форма — ставим новое
        if (platform === 'tt' && (opts.plan || null) !== (planAtStart || null)) reschedule();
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
    auto: Boolean(opts.auto),
    ctx: null,
    bar,
    site,
    file,
    clipId: opts.clipId,
    onEvent,
    reschedule,
    refill,
    // новые подпись/время/файл из программы
    update: (patch) => {
      patch = { ...patch };
      const mine = patch.byPf && patch.byPf[platform];
      delete patch.byPf;
      const fillChanged = Boolean(mine) && JSON.stringify(mine.fill) !== JSON.stringify(opts.fill);
      if (mine) Object.assign(patch, { texts: mine.texts, fill: mine.fill });
      const planChanged = 'plan' in patch && (patch.plan || null) !== (opts.plan || null);
      Object.assign(opts, patch);
      if (patch.file) sess.file = patch.file;
      if (mine && mine.texts[0]) clipboard.writeText(mine.texts[0].text);
      sendInit();
      if (fillChanged) refill();
      if (planChanged) reschedule();
    },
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
    onEvent('closed', autoResult);
  });
  wc.loadURL(page.url).catch(() => {}); // ошибку загрузки ловит did-fail-load
  return sess;
}

function openInBrowser(platform) {
  const page = PAGES[platform];
  if (page) shell.openExternal(page.url);
}

// Клип поменяли в программе, пока окно загрузки открыто: обновляем панель и (в TikTok) время в форме.
function update(clipId, patch) {
  let n = 0;
  for (const s of Object.values(sessions)) {
    if (s.clipId !== clipId || s.win.isDestroyed()) continue;
    s.update(patch || {});
    n++;
  }
  return n;
}

// «Остановить публикацию»: закрыть окна очереди, где «Запланировать» ещё не нажата (уже нажатые не трогаем)
function stopAuto() {
  let n = 0;
  for (const s of Object.values(sessions)) {
    if (!s.auto || s.win.isDestroyed() || (s.ctx && s.ctx.clicked)) continue;
    s.win.close();
    n++;
  }
  return n;
}

module.exports = { open, update, stopAuto, openInBrowser, attachFile, planInfo, snapPlan, PAGES };
