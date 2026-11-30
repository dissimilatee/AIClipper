// Выполняется внутри страницы TikTok Studio (через webContents.executeJavaScript).
// Ставит «Пізніше/Запланировать» и выбирает дату и время в календаре и часах TikTok.
// Ничего не публикует: кнопки «Опублікувати/Запланувати» нажимает человек.
// Вызов: window.__aiclipperSchedule(year, month1, day, hour, minute) → { ok, date, time, error }
window.__aiclipperSchedule = async (Y, M, D, h, mi) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const waitFor = async (fn, ms = 4000) => {
    for (let t = 0; t < ms; t += 100) {
      const v = fn();
      if (v) return v;
      await sleep(100);
    }
    return null;
  };
  const closePopups = async () => {
    document.activeElement && document.activeElement.blur && document.activeElement.blur();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(150);
    if ($('.DatePicker__panel') || $('.TimePicker__panel')) {
      (($('[data-e2e=schedule_container] .scheduled-title-container')) || document.body).click();
      await sleep(250);
    }
  };
  const radio = $('input[name="postSchedule"][value="schedule"]');
  if (!radio) return { ok: false, error: 'no-schedule-radio' };
  if (!radio.checked) (radio.closest('label') || radio).click();
  const dateBtn = await waitFor(() => $('[aria-label="Select date"]'));
  if (!dateBtn) return { ok: false, error: 'no-date-picker' };

  // ---- дата ----
  dateBtn.click();
  if (!(await waitFor(() => $('.DatePicker__panel')))) return { ok: false, error: 'date-panel' };
  const lang = document.documentElement.lang || navigator.language;
  const monthNames = Array.from({ length: 12 }, (_, i) => new Intl.DateTimeFormat(lang, { month: 'long' }).format(new Date(2020, i, 1)).toLowerCase());
  const shown = () => {
    const title = ($('.DatePicker__titleMonth') || {}).textContent || '';
    const year = Number((($('.DatePicker__titleYear') || {}).textContent || '').replace(/\D/g, ''));
    const m = monthNames.findIndex((n) => n === title.trim().toLowerCase());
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
    if (!nav) return { ok: false, error: 'month-nav' };
    nav.click();
    await sleep(200);
    const s = shown();
    cur = s != null ? s : cur + (cur < want ? 1 : -1);
  }
  const day = monthDays().find((b) => b.textContent.trim() === String(D));
  if (!day) return { ok: false, error: 'no-day' };
  if (day.disabled) {
    await closePopups();
    return { ok: false, error: 'day-disabled' }; // дата вне окна планирования TikTok
  }
  day.click();
  await sleep(300);
  await closePopups();

  // ---- время (минуты шагом 5) ----
  const mm = Math.min(55, Math.round(mi / 5) * 5);
  const pad = (n) => String(n).padStart(2, '0');
  const timeBtn = $('[aria-label="Select time"]');
  if (!timeBtn) return { ok: false, error: 'no-time-picker' };
  timeBtn.click();
  if (!(await waitFor(() => $('.TimePicker__panel')))) return { ok: false, error: 'time-panel' };
  const hb = $(`.TimePicker__item[aria-label="Hours ${pad(h)}"]`);
  if (!hb) return { ok: false, error: 'no-hour' };
  hb.click();
  await sleep(250);
  const mb = $(`.TimePicker__item[aria-label="Minutes ${pad(mm)}"]`);
  if (!mb) return { ok: false, error: 'no-minute' };
  mb.click();
  await sleep(300);
  await closePopups();

  const dateText = (($('[aria-label="Select date"] .Picker__value') || {}).textContent || '').trim();
  const timeText = (($('[aria-label="Select time"] .Picker__value') || {}).textContent || '').trim();
  const ok = timeText === `${pad(h)}:${pad(mm)}` && dateText.includes(String(D)) && dateText.includes(String(Y));
  return { ok, date: dateText, time: timeText, error: ok ? '' : 'verify' };
};
