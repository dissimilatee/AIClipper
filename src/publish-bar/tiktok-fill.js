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
  const isDisabled = (el) =>
    el.disabled || el.getAttribute('aria-disabled') === 'true' || /disabled/i.test(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '');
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
  const dateOk = () => {
    const t = dateText();
    const nums = (t.match(/\d+/g) || []).map(Number);
    // «1 грудня 2026», «Dec 1, 2026» или «2026-12-01»: если в дате три числа, месяц тоже сверяем
    return nums.includes(D) && nums.includes(Y) && (nums.length < 3 || nums.includes(M));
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
    // дни показанного месяца: от первой «1» до следующей «1»
    const monthDays = () => {
      const days = $$('.DatePicker__day');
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

  let err = '';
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
  const ok = !err && dateOk() && timeOk();
  return { ok, date: dateText(), time: timeText(), want: wantTime, error: ok ? '' : err || 'verify' };
};
