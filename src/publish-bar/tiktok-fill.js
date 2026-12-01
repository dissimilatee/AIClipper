// Выполняется внутри страницы TikTok Studio (через webContents.executeJavaScript).
// Ставит «Пізніше/Запланировать» и выбирает дату и время в календаре и часах TikTok.
// Само ничего не публикует: кнопку «Запланувати» нажимает человек, а в пакетной публикации — publish.js
// (только после проверки подписи и времени).
// Вызов: window.__aiclipperSchedule(year, month1, day, hour, minute) → { ok, date, time, error }
// Минуты должны быть кратны 5 (у TikTok шаг 5 минут) — округление делает вызывающий код.
// Нажатие «как мышью» (для кнопки «Запланировать» в пакетной публикации)
window.__aiclipperTap = (el) => {
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  const o = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
  el.dispatchEvent(new PointerEvent('pointerdown', { ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 }));
  el.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }));
  el.dispatchEvent(new PointerEvent('pointerup', { ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  el.dispatchEvent(new MouseEvent('mouseup', o));
  el.dispatchEvent(new MouseEvent('click', o));
  return true;
};
window.__aiclipperSchedule = async (Y, M, D, h, mi) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const pad = (n) => String(n).padStart(2, '0');
  const waitFor = async (fn, ms = 4000) => {
    for (let t = 0; t < ms; t += 100) {
      const v = fn();
      if (v) return v;
      await sleep(100);
    }
    return null;
  };
  // Нажатие «как мышью»: TikTok (React) часто слушает pointerdown/mousedown, а не только click,
  // поэтому простой el.click() иногда ничего не выбирает и остаётся время по умолчанию.
  const tap = async (el) => {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    await sleep(60);
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 }));
    el.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
  };
  // недоступный день/час TikTok помечает по-разному: disabled, aria-disabled, data-disabled или класс
  const isDisabled = (el) =>
    el.disabled ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.getAttribute('data-disabled') === 'true' ||
    /disabled/i.test(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '');
  const closePopups = async () => {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(150);
    if ($('.DatePicker__panel') || $('.TimePicker__panel')) {
      ($('[data-e2e=schedule_container] .scheduled-title-container') || document.body).click();
      await sleep(250);
    }
  };
  const dateText = () => (($('[aria-label="Select date"] .Picker__value') || {}).textContent || '').trim();
  const timeText = () => (($('[aria-label="Select time"] .Picker__value') || {}).textContent || '').trim();
  const wantTime = `${pad(h)}:${pad(mi)}`;
  const timeOk = () => timeText() === wantTime;
  // Месяц из текста даты: «1 груд. 2026», «1 дек. 2026 г.», «Dec 1, 2026», «1 грудня 2026».
  // Названия берём из Intl для языка страницы и ru/uk/en (полные, короткие, в родительном падеже)
  // и сравниваем по началу слова. Нашлось 0 или 2+ месяцев — считаем, что месяц не распознан.
  const normW = (s) => String(s || '').toLowerCase().replace(/[.\s\u00a0’'ʼ]/g, '');
  const monthVariants = (() => {
    const langs = [...new Set([document.documentElement.lang, navigator.language, 'uk', 'ru', 'en'].filter(Boolean))];
    const out = Array.from({ length: 12 }, () => new Set());
    for (const lang of langs) {
      for (let i = 0; i < 12; i++) {
        const d = new Date(2021, i, 15);
        try {
          for (const opt of [{ month: 'long' }, { month: 'short' }]) {
            out[i].add(normW(new Intl.DateTimeFormat(lang, opt).format(d)));
            // в дате с числом — родительный падеж («грудня», «декабря»)
            const parts = new Intl.DateTimeFormat(lang, { day: 'numeric', ...opt }).formatToParts(d);
            const m = parts.find((p) => p.type === 'month');
            if (m) out[i].add(normW(m.value));
          }
        } catch {}
      }
    }
    return out.map((s) => [...s].filter((x) => x && !/^\d+$/.test(x)));
  })();
  const monthOf = (text) => {
    const words = String(text || '').toLowerCase().match(/[\p{L}’'ʼ]+\.?/gu) || [];
    for (const w0 of words) {
      const w = normW(w0);
      if (w.length < 3) continue;
      const hits = monthVariants.map((vs, i) => (vs.some((v) => v.startsWith(w) || w.startsWith(v)) ? i : -1)).filter((i) => i >= 0);
      if (hits.length === 1) return hits[0] + 1;
    }
    return null;
  };
  // дата в поле = нужной: число, месяц и год — все три (не распознали месяц — не «ок»)
  const parseDate = (t) => {
    const iso = String(t || '').match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) return { y: Number(iso[1]), m: Number(iso[2]), d: Number(iso[3]) };
    const nums = (String(t || '').match(/\d+/g) || []).map(Number);
    const y = nums.find((n) => n > 1900);
    const d = nums.find((n) => n >= 1 && n <= 31);
    let m = monthOf(t);
    if (!m && nums.length >= 3) m = nums.find((n, i) => n >= 1 && n <= 12 && i !== nums.indexOf(d));
    return { y, m, d };
  };
  window.__aiclipperParseDate = parseDate; // для проверки
  const dateOk = () => {
    const p = parseDate(dateText());
    return p.y === Y && p.m === M && p.d === D;
  };

  // ---- часовой пояс: время программы — по часам этого Mac, значит в форме должен стоять «Местное время».
  // TikTok запоминает выбранный пояс; если там другой — переключаем на местный (иначе ролик выйдет со сдвигом).
  const tzBox = () => $('[data-e2e=schedule_container] .timezone-select');
  const tzText = () => ((tzBox() && $('input', tzBox())) || {}).value || ((tzBox() || {}).textContent || '').trim();
  const LOCAL_RE = /(Місцев|Местн|Local|Локал)/i;
  const ensureLocalTz = async () => {
    if (!tzBox()) return '';
    if (LOCAL_RE.test(tzText())) return '';
    const trig = $('.Select__trigger', tzBox()) || tzBox();
    await tap(trig);
    const opt = await waitFor(() => $$('[role=option]').find((o) => LOCAL_RE.test(o.textContent)), 2500);
    if (!opt) {
      await closePopups();
      return 'tz';
    }
    await tap(opt);
    await sleep(300);
    await closePopups();
    return LOCAL_RE.test(tzText()) ? '' : 'tz';
  };

  const radio = $('input[name="postSchedule"][value="schedule"]');
  if (!radio) return { ok: false, error: 'no-schedule-radio' };
  if (!radio.checked) await tap(radio.closest('label') || radio);
  const dateBtn = await waitFor(() => $('[aria-label="Select date"]'));
  if (!dateBtn) return { ok: false, error: 'no-date-picker' };

  // ---- дата ----
  const pickDate = async () => {
    await tap(dateBtn);
    if (!(await waitFor(() => $('.DatePicker__panel')))) return 'date-panel';
    const lang = document.documentElement.lang || navigator.language;
    const monthNames = Array.from({ length: 12 }, (_, i) => new Intl.DateTimeFormat(lang, { month: 'long' }).format(new Date(2020, i, 1)).toLowerCase());
    const shown = () => {
      const title = (($('.DatePicker__titleMonth') || {}).textContent || '').trim().toLowerCase();
      const year = Number((($('.DatePicker__titleYear') || {}).textContent || '').replace(/\D/g, ''));
      const m = monthNames.findIndex((n) => n === title);
      return m >= 0 && year ? year * 12 + m : null;
    };
    // дни показанного месяца: без «чужих» (data-outside), иначе — от первой «1» до следующей «1»
    const monthDays = () => {
      const days = $$('.DatePicker__day');
      if (days.some((b) => b.hasAttribute('data-outside'))) return days.filter((b) => b.getAttribute('data-outside') !== 'true');
      const a = days.findIndex((b) => b.textContent.trim() === '1');
      let b = days.findIndex((x, i) => i > a && x.textContent.trim() === '1');
      if (b < 0) b = days.length;
      return a < 0 ? [] : days.slice(a, b);
    };
    const want = Y * 12 + (M - 1);
    let cur = shown();
    if (cur == null) {
      // название месяца не распознали — календарь открывается на выбранной дате (по умолчанию сегодня)
      const now = new Date();
      cur = now.getFullYear() * 12 + now.getMonth();
    }
    for (let i = 0; i < 24 && cur !== want; i++) {
      const nav = $(`.DatePicker__nav[aria-label="${cur < want ? 'Next month' : 'Previous month'}"]`);
      if (!nav) return 'month-nav';
      await tap(nav);
      await sleep(200);
      const s = shown();
      cur = s != null ? s : cur + (cur < want ? 1 : -1);
    }
    const day = monthDays().find((b) => b.textContent.trim() === String(D));
    if (!day) return 'no-day';
    if (isDisabled(day)) return 'day-disabled'; // дата вне окна планирования TikTok
    await tap(day);
    await sleep(300);
    return '';
  };

  // ---- время ----
  const pickTime = async () => {
    const timeBtn = $('[aria-label="Select time"]');
    if (!timeBtn) return 'no-time-picker';
    if (!$('.TimePicker__panel')) await tap(timeBtn);
    if (!(await waitFor(() => $('.TimePicker__panel')))) return 'time-panel';
    const hb = await waitFor(() => $(`.TimePicker__item[aria-label="Hours ${pad(h)}"]`), 1500);
    if (!hb) return 'no-hour';
    if (isDisabled(hb)) return 'hour-disabled'; // это время уже прошло или слишком близко
    await tap(hb);
    await sleep(300);
    // после выбора часа TikTok может закрыть панель — открываем снова
    if (!$('.TimePicker__panel')) {
      await tap(timeBtn);
      await waitFor(() => $('.TimePicker__panel'), 1500);
    }
    const mb = await waitFor(() => $(`.TimePicker__item[aria-label="Minutes ${pad(mi)}"]`), 1500);
    if (!mb) return 'no-minute';
    if (isDisabled(mb)) return 'minute-disabled';
    await tap(mb);
    await sleep(300);
    return '';
  };

  let err = await ensureLocalTz();
  if (err) return { ok: false, date: dateText(), time: timeText(), tz: tzText(), want: wantTime, error: 'tz' };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!dateOk()) {
      err = await pickDate();
      await closePopups();
      if (err === 'day-disabled' || err === 'month-nav') break;
    }
    // время ставим после даты: смена даты может сбросить или ограничить часы
    if (!timeOk()) {
      err = await pickTime();
      await closePopups();
      if (err === 'hour-disabled' || err === 'minute-disabled') break;
    }
    if (dateOk() && timeOk()) {
      err = '';
      break;
    }
    if (!err) err = 'verify';
    await sleep(400);
  }
  // итоговая сверка — всё сразу: дата, время и местный пояс
  const ok = !err && dateOk() && timeOk() && (!tzBox() || LOCAL_RE.test(tzText()));
  return { ok, date: dateText(), time: timeText(), tz: tzText(), want: wantTime, error: ok ? '' : err || 'verify' };
};
