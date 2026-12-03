/* global api, ClipRender */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const R = ClipRender;
const tr = I18n.t;

const state = {
  settings: null,
  deps: null,
  project: null, // { ...project.json, words }
  clipId: null,
  exporting: false,
};

// ---------- утилиты ----------

function fmtTime(t, withTenths = true) {
  if (!Number.isFinite(t)) t = 0;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${(withTenths ? s.toFixed(1) : Math.floor(s).toString()).padStart(withTenths ? 4 : 2, '0')}`;
}
function fmtDur(t) {
  if (!t) return '';
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  return h ? tr('{h} ч {m} мин', { h, m }) : m ? tr('{m} мин {s} с', { m, s }) : tr('{s} с', { s });
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function toast(msg, kind = '', action) {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.className = 'small';
    b.textContent = action.label;
    b.onclick = () => { action.fn(); el.remove(); };
    el.appendChild(document.createElement('br'));
    el.appendChild(b);
  }
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), action ? 12000 : kind === 'err' ? 9000 : 4000);
}
// ---------- центр задач ----------
// Каждое долгое действие — задача: название, процент (или оценка «≈» по типичному времени), что сейчас
// происходит, сколько прошло, итог. Сбой или зависание (долго нет прогресса) — до 3 попыток сами,
// потом сообщение с причиной и подсказкой. Кнопка в верхней панели — сколько идёт и общий процент.
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
function explainError(msg) {
  const m = String(msg || '');
  const rules = [
    [/Запасной Gemini/i, 'Claude недоступен, и запасной Gemini тоже: подключите любой из них в Настройках.', false],
    [/Gemini не подключ/i, 'Подключите Gemini: Настройки → «Подключить Gemini».', false],
    [/лимит Gemini/i, 'Закончился лимит Gemini — подождите или переключитесь на Claude в Настройках.', false],
    [/приложение Gemini/i, 'Установите приложение Gemini для Mac.', false],
    [/Ошибка Gemini/i, 'Сбой на стороне ИИ — обычно помогает повтор чуть позже.', true],
    [/Claude не подключ|not logged in|\/login|authentication/i, 'Подключите Claude: Настройки → «Подключить Claude».', false],
    [/лимит подписки|usage limit|limit reached|rate limit|429/i, 'Закончился лимит Claude — подождите, пока он обновится, и запустите снова.', false],
    [/Отменено|cancelled/i, '', false],
    [/ENOENT|не найден|not found|No such file/i, 'Нужный файл переместили или удалили. Проверьте папку проекта или экспортируйте заново.', false],
    [/Нет входа|войдите|login/i, 'Войдите в аккаунт: «Профили и аккаунты».', false],
    [/Максимальная длина|должна быть больше/i, '', false],
    [/ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|net::ERR|network|Нет соединения|socket|fetch failed/i, 'Похоже, пропал интернет. Проверьте соединение.', true],
    [/завис|stalled|не отвечает/i, 'Процесс завис — программа перезапускала его.', true],
    [/ffmpeg|whisper|завершился с кодом|exited|signal/i, 'Сбой внешней утилиты. Если повторится — перезапустите программу.', true],
    [/Ошибка Claude|неожиданном формате|обрезан|overloaded|529|5\d\d/i, 'Сбой на стороне ИИ — обычно помогает повтор чуть позже.', true],
  ];
  for (const [re, hint, retry] of rules) if (re.test(m)) return { hint: tr(hint), retry };
  return { hint: '', retry: true };
}
const Tasks = (() => {
  const items = [];
  let seq = 0;
  let tick = null;
  const pctOf = (t) => {
    if (t.state !== 'run') return t.state === 'ok' ? 100 : t.pct;
    if (t.pct != null) return t.pct;
    if (t.est) return Math.min(95, ((Date.now() - t.started) / 1000 / t.est) * 100);
    return null;
  };
  function render() {
    const run = items.filter((t) => t.state === 'run');
    const failed = items.filter((t) => t.state === 'fail' && !t.seen);
    const btn = $('#btn-tasks');
    if (btn) {
      btn.classList.toggle('hidden', !items.length);
      btn.classList.toggle('busy', run.length > 0);
      btn.classList.toggle('bad', failed.length > 0 && !run.length);
      const ps = run.map(pctOf).filter((x) => x != null);
      const avg = ps.length ? Math.round(ps.reduce((a, b) => a + b, 0) / ps.length) : null;
      btn.textContent = run.length ? `⏳ ${run.length}${avg != null ? ' · ' + (run.some((t) => t.pct == null) ? '≈' : '') + avg + '%' : ''}` : failed.length ? `⚠ ${failed.length}` : '✓';
      btn.title = tr('Задачи');
    }
    const panel = $('#tasks-panel');
    if (!panel || panel.classList.contains('hidden')) return;
    for (const t of failed) t.seen = true;
    panel.querySelector('.tp-list').innerHTML = items.length
      ? items
          .map((t) => {
            const p = pctOf(t);
            const el = Math.round(((t.ended || Date.now()) - t.started) / 1000);
            const st = { run: '', ok: '✓', fail: '⚠', cancel: '—' }[t.state];
            return `<div class="tp-item ${t.state}" data-id="${t.id}">
              <div class="row gap"><b class="grow">${st} ${esc(t.title)}</b><span class="small muted">${p != null ? (t.state === 'run' && t.pct == null ? '≈' : '') + Math.round(p) + '%' : ''} · ${fmtTime(el, false)}</span>
                ${t.state === 'run' && t.cancel ? `<button class="ghost tiny" data-cancel>${esc(tr('Отменить'))}</button>` : ''}${t.state !== 'run' ? `<button class="ghost tiny" data-close title="${esc(tr('Убрать'))}">×</button>` : ''}</div>
              ${t.state === 'run' ? `<div class="bar"><i style="width:${p != null ? Math.max(2, p) : 100}%" class="${p == null ? 'indet' : ''}"></i></div>` : ''}
              <div class="small ${t.state === 'fail' ? 'warn' : 'muted'}">${esc(t.msg || '')}${t.attempt > 1 && t.state === 'run' ? ' · ' + esc(tr('попытка {a} из {n}', { a: t.attempt, n: t.retries })) : ''}</div>
              ${t.hint ? `<div class="small tp-hint">${esc(t.hint)}</div>` : ''}
            </div>`;
          })
          .join('')
      : `<div class="small muted">${esc(tr('Сейчас ничего не выполняется.'))}</div>`;
    for (const el of panel.querySelectorAll('.tp-item')) {
      const t = items.find((x) => x.id === Number(el.dataset.id));
      const c = el.querySelector('[data-cancel]');
      if (c) c.onclick = () => t.cancel && t.cancel();
      const x = el.querySelector('[data-close]');
      if (x) x.onclick = () => {
        items.splice(items.indexOf(t), 1);
        render();
      };
    }
  }
  function ensureTick() {
    if (tick) return;
    tick = setInterval(() => {
      if (!items.some((t) => t.state === 'run')) {
        clearInterval(tick);
        tick = null;
      }
      render();
    }, 1000);
  }
  function handle(t) {
    const h = {
      task: t,
      update(pct, msg) {
        if (t.state !== 'run') return h;
        if (pct != null) t.pct = Math.max(0, Math.min(100, pct));
        if (msg != null) t.msg = msg;
        t.last = Date.now();
        render();
        return h;
      },
      done(msg) {
        if (t.state !== 'run') return h;
        t.state = 'ok';
        t.pct = 100;
        t.ended = Date.now();
        if (msg != null) t.msg = msg;
        t.hint = '';
        render();
        // успешные убираем через минуту, чтобы список не разрастался
        setTimeout(() => {
          const i = items.indexOf(t);
          if (i >= 0 && t.state === 'ok') items.splice(i, 1);
          render();
        }, 60000);
        return h;
      },
      fail(err, { silent = false } = {}) {
        if (t.state !== 'run') return h;
        const msg = (err && err.message) || String(err || '');
        if (/Отменено|cancelled/i.test(msg) || (err && err.cancelled)) return h.cancelled();
        t.state = 'fail';
        t.ended = Date.now();
        t.msg = msg.split('\n')[0].slice(0, 300);
        t.hint = explainError(msg).hint;
        render();
        if (!silent)
          toast(`${t.title}: ${t.msg}${t.hint ? '\n' + t.hint : ''}`, 'err', { label: tr('Подробнее'), fn: () => Tasks.open() });
        return h;
      },
      cancelled() {
        if (t.state !== 'run') return h;
        t.state = 'cancel';
        t.ended = Date.now();
        t.msg = tr('Отменено');
        render();
        return h;
      },
    };
    return h;
  }
  function start(title, { est = 0, cancel = null, key = null, msg = '' } = {}) {
    if (key) {
      const old = items.find((x) => x.key === key && x.state === 'run');
      if (old) return handle(old);
    }
    const t = { id: ++seq, key, title, est, cancel, msg, pct: null, state: 'run', started: Date.now(), last: Date.now(), attempt: 1, retries: 1 };
    items.unshift(t);
    while (items.length > 40) items.pop();
    ensureTick();
    render();
    return handle(t);
  }
  // Выполнить действие с автоповтором: сбой или зависание (нет прогресса stallMs) — ещё раз, до retries попыток.
  // fn(h, attempt) должна вызывать h.update(...) по ходу дела, чтобы было видно, что процесс идёт.
  // kill — как прервать зависшее (например, отменить процессы по ключу).
  async function run(title, fn, { est = 0, retries = 3, stallMs = 0, kill = null, key = null, cancel = null } = {}) {
    const h = start(title, { est, key, cancel });
    const t = h.task;
    t.retries = retries;
    for (let attempt = 1; ; attempt++) {
      t.attempt = attempt;
      t.last = Date.now();
      t.stalled = false;
      let watch = null;
      try {
        const work = fn(h, attempt);
        const res = stallMs
          ? await Promise.race([
              work,
              new Promise((_, rej) => {
                watch = setInterval(() => {
                  if (Date.now() - t.last > stallMs) {
                    t.stalled = true;
                    clearInterval(watch);
                    if (kill) kill();
                    rej(new Error(tr('процесс завис — {m} мин без прогресса', { m: Math.round(stallMs / 60000) })));
                  }
                }, 5000);
              }),
            ])
          : await work;
        clearInterval(watch);
        h.done();
        return res;
      } catch (e) {
        clearInterval(watch);
        const msg = (e && e.message) || String(e);
        const cancelled = !t.stalled && ((e && e.cancelled) || /Отменено/.test(msg));
        if (cancelled) {
          h.cancelled();
          throw e;
        }
        const x = explainError(msg);
        if (!x.retry || attempt >= retries) {
          h.fail(e);
          e.reported = true;
          throw e;
        }
        h.update(null, tr('не вышло: {r} — пробую снова ({a} из {n})…', { r: msg.split('\n')[0].slice(0, 120), a: attempt + 1, n: retries }));
        await sleepMs(Math.min(15000, 3000 * attempt));
      }
    }
  }
  function open() {
    $('#tasks-panel').classList.remove('hidden');
    render();
  }
  function get(key) {
    const t = items.find((x) => x.key === key && x.state === 'run');
    return t ? handle(t) : null;
  }
  return { start, run, open, get, render, items };
})();
$('#btn-tasks').onclick = () => ($('#tasks-panel').classList.contains('hidden') ? Tasks.open() : $('#tasks-panel').classList.add('hidden'));
$('#tasks-close').onclick = () => $('#tasks-panel').classList.add('hidden');
$('#tasks-clear').onclick = () => {
  for (let i = Tasks.items.length - 1; i >= 0; i--) if (Tasks.items[i].state !== 'run') Tasks.items.splice(i, 1);
  Tasks.render();
};
// Крестик × в каждом окне программы и закрытие по Esc (окно просто скрывается — запущенное продолжается)
for (const m of document.querySelectorAll('.modal')) {
  const card = m.querySelector('.modal-card');
  if (!card || card.querySelector('.modal-x')) continue;
  const x = document.createElement('button');
  x.className = 'modal-x ghost tiny';
  x.textContent = '×';
  x.title = tr('Закрыть');
  x.onclick = () => m.classList.add('hidden');
  card.prepend(x);
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#tasks-panel').classList.contains('hidden')) return $('#tasks-panel').classList.add('hidden');
  const open = [...document.querySelectorAll('.modal:not(.hidden)')].pop();
  if (open && !(document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName))) open.classList.add('hidden');
});

function show(screen) {
  $$('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + screen));
  if (screen !== 'editor') video.pause();
  else kickFrame();
}
let saveTimer = null;
let pendingSave = null; // { p, extra } — правки, ещё не записанные на диск
let changeVersion = 0; // растёт при любой правке — превью перерисовывается только при изменениях
let frameReq = 0; // запрошен ли кадр превью (см. kickFrame)

// ---------- отмена / повтор ----------
// Снимки клипов и стиля; правки, сделанные подряд за полсекунды, — один шаг отмены.
const undoStack = { past: [], future: [], last: null, timer: null, restoring: false };
const snapshot = () => JSON.stringify({ clips: state.project.clips, style: state.project.style });
function resetHistory() {
  undoStack.past = [];
  undoStack.future = [];
  undoStack.last = state.project ? snapshot() : null;
  updateUndoButtons();
}
function commitHistory() {
  clearTimeout(undoStack.timer);
  undoStack.timer = null;
  if (!state.project || undoStack.restoring) return;
  const now = snapshot();
  if (now === undoStack.last) return;
  undoStack.past.push(undoStack.last);
  if (undoStack.past.length > 100) undoStack.past.shift();
  undoStack.future = [];
  undoStack.last = now;
  updateUndoButtons();
}
function updateUndoButtons() {
  $('#btn-undo').disabled = !undoStack.past.length;
  $('#btn-redo').disabled = !undoStack.future.length;
}
function restore(snap) {
  const p = state.project;
  const data = JSON.parse(snap);
  undoStack.restoring = true;
  // если отмена вернула удалённый клип — выбираем его
  const had = new Set(p.clips.map((c) => c.id));
  const back = data.clips.find((c) => !had.has(c.id));
  if (back) state.clipId = back.id;
  p.clips = data.clips;
  p.style = data.style;
  undoStack.last = snap;
  if (!p.clips.some((c) => c.id === state.clipId)) state.clipId = p.clips[0]?.id || null;
  groupsCache.key = '';
  renderClipList();
  bindStyleForm();
  selectClip(state.clipId);
  scheduleSave();
  undoStack.restoring = false;
  updateUndoButtons();
}
function undo() {
  if (undoStack.timer) commitHistory();
  if (!undoStack.past.length) return;
  undoStack.future.push(undoStack.last);
  restore(undoStack.past.pop());
}
function redo() {
  if (!undoStack.future.length) return;
  undoStack.past.push(undoStack.last);
  restore(undoStack.future.pop());
}
const isEditable = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
api.onMenu((cmd) => {
  // в текстовом поле ⌘Z отменяет ввод, иначе — правку клипа
  if (isEditable(document.activeElement)) return document.execCommand(cmd);
  if (!$('#screen-editor').classList.contains('active')) return;
  if (cmd === 'undo') undo();
  else redo();
});
$('#btn-undo').onclick = undo;
$('#btn-redo').onclick = redo;

function scheduleSave(extra = {}) {
  changeVersion++;
  kickFrame();
  if (!undoStack.restoring && state.project) {
    clearTimeout(undoStack.timer);
    undoStack.timer = setTimeout(commitHistory, 500);
  }
  clearTimeout(saveTimer);
  const p = state.project;
  if (!p) return;
  pendingSave = { p, extra: { ...(pendingSave && pendingSave.p === p ? pendingSave.extra : {}), ...extra } };
  saveTimer = setTimeout(() => flushSave().catch((e) => toast(e.message, 'err')), 400);
  pushTextsSoon();
}
// Сохранить прямо сейчас (перед загрузкой на площадки и при закрытии окна), не дожидаясь паузы в правках
function flushSave() {
  clearTimeout(saveTimer);
  const job = pendingSave;
  pendingSave = null;
  if (!job) return Promise.resolve();
  return api.saveProject(job.p.dir, { clips: job.p.clips, style: job.p.style, ...job.extra });
}
window.addEventListener('beforeunload', () => {
  flushSave().catch(() => {});
});
const curClip = () => state.project?.clips.find((c) => c.id === state.clipId) || null;
const style = () => state.project.style;

// ---------- главный экран ----------

// Какой ИИ работает: провайдер и модель одним списком — на главном экране и в окне «Найти клипы ИИ».
// Значение «провайдер|модель»; выбор сразу сохраняется в настройках.
const CLAUDE_MODELS = [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5']];
function aiChoiceValue(s) {
  if (s.aiProvider === 'gemini') return 'gemini|' + (s.geminiModel || '');
  return `${s.aiProvider === 'api' ? 'api' : 'subscription'}|${s.claudeModel || 'claude-opus-5-5'}`;
}
function fillAiPicker(sel) {
  const s = state.settings || {};
  const g = state.gemini || {};
  const gm = (g.models || []).map((l) => {
    const [id, ...rest] = l.split(/\t+|\s{2,}/);
    return [id, rest.join(' ').trim() || id];
  });
  const opt = (v, label) => `<option value="${esc(v)}">${esc(label)}</option>`;
  const cur = aiChoiceValue(s);
  const geminiOpts = [opt('gemini|', 'Gemini — ' + tr('по умолчанию')), ...gm.map(([id, name]) => opt('gemini|' + id, name))];
  if (cur.startsWith('gemini|') && cur !== 'gemini|' && !gm.some(([id]) => 'gemini|' + id === cur)) geminiOpts.push(opt(cur, cur.slice(7)));
  const gNote = !g.installed ? tr('не установлен') : !g.loggedIn ? tr('не подключён') : '';
  let html = `<optgroup label="${esc(tr('Claude — подписка'))}">${CLAUDE_MODELS.map(([id, n]) => opt('subscription|' + id, n)).join('')}</optgroup>`;
  html += `<optgroup label="${esc('Gemini — ' + tr('Google-аккаунт') + (gNote ? ` (${gNote})` : ''))}">${geminiOpts.join('')}</optgroup>`;
  if (s.hasApiKey || s.aiProvider === 'api') html += `<optgroup label="${esc(tr('Claude — API-ключ (платно)'))}">${CLAUDE_MODELS.map(([id, n]) => opt('api|' + id, n)).join('')}</optgroup>`;
  sel.innerHTML = html;
  sel.value = cur;
  sel.onchange = async () => {
    const [p, m] = sel.value.split('|');
    const patch = p === 'gemini' ? { aiProvider: p, geminiModel: m } : { aiProvider: p, claudeModel: m };
    state.settings = { ...state.settings, ...patch };
    syncAiPickers();
    try {
      await api.setSettings(patch);
    } catch (e) {
      toast(e.message, 'err');
    }
    if (p === 'gemini' && !(state.gemini && state.gemini.loggedIn)) {
      state.gemini = await api.geminiStatus().catch(() => state.gemini);
      if (!(state.gemini && state.gemini.loggedIn)) toast(tr('Gemini не подключён — откройте Настройки → «Подключить Gemini».'), 'err');
    }
    renderDeps();
  };
}
function syncAiPickers() {
  for (const id of ['#home-ai', '#ai-which']) if ($(id) && state.settings) fillAiPicker($(id));
}

async function refreshHome() {
  [state.settings, state.deps, state.claude, state.gemini] = await Promise.all([api.getSettings(), api.checkDeps(), api.claudeStatus(), api.geminiStatus().catch(() => null)]);
  syncAiPickers();
  await loadProfiles();
  loadCampaigns().catch(() => {});
  renderDeps();
  const list = await api.listProjects();
  const el = $('#project-list');
  if (!list.length) {
    el.innerHTML = `<div class="muted small">${tr('Пока нет проектов. Добавьте первое видео.')}</div>`;
    return;
  }
  const label = { ready: tr('готово'), error: tr('ошибка'), processing: tr('не завершён'), new: tr('новый') };
  for (const j of await api.listJobs()) jobs[j.dir] = { ...(jobs[j.dir] || {}), overall: j.overall };
  el.innerHTML = list
    .map(
      (p) => `<div class="proj" data-dir="${esc(p.dir)}">
        <div class="p-main"><div class="p-name">${esc(p.name)}</div>
        <div class="p-meta">${fmtDur(p.duration)}${p.clips ? ' · ' + tr('клипов: {n}', { n: p.clips }) : ''} · ${new Date(p.updatedAt).toLocaleString(I18n.getLang())}</div></div>
        <span class="badge ${jobs[p.dir] ? 'processing' : p.status}">${jobs[p.dir] ? tr('обработка {p}%', { p: Math.round(jobs[p.dir].overall || 0) }) : label[p.status] || p.status}</span>
        ${profInfo ? `<select class="p-move" title="${esc(tr('Перенести в другой профиль'))}"><option value="">${tr('в профиль…')}</option>${profInfo.list.filter((x) => x.id !== profInfo.active).map((x) => `<option value="${x.id}">→ ${esc(x.name)}</option>`).join('')}</select>` : ''}
        <button class="ghost tiny del" title="${tr('Удалить проект')}">✕</button></div>`
    )
    .join('');
  $$('.proj', el).forEach((row) => {
    row.onclick = (e) => {
      if (e.target.closest('.del') || e.target.closest('.p-move')) return;
      openProject(row.dataset.dir);
    };
    const mv = $('.p-move', row);
    if (mv) mv.onchange = async () => {
      if (!mv.value) return;
      try {
        await api.saveProject(row.dataset.dir, { profile: mv.value });
        toast(tr('Проект перенесён в профиль «{n}»', { n: profById(mv.value).name }), 'ok');
        refreshHome();
      } catch (e) { toast(e.message, 'err'); }
    };
    $('.del', row).onclick = async () => {
      try {
        if (await api.deleteProject(row.dataset.dir)) refreshHome();
      } catch (e) { toast(e.message, 'err'); }
    };
  });
}

function renderDeps() {
  const d = state.deps;
  const s = state.settings;
  const out = [];
  const missing = [];
  if (!d.ffmpeg || !d.ffprobe) missing.push('ffmpeg');
  if (!d.ytdlp) missing.push('yt-dlp');
  if (!d.whisper) missing.push('whisper-cpp');
  if (missing.length) {
    out.push(`<div class="warn-box">${tr('Для работы нужны бесплатные утилиты: <b>{list}</b>.', { list: missing.join(', ') })}
      ${d.brew ? '' : '<br>' + tr('Сначала установится Homebrew: откроется Терминал, там нужно будет ввести пароль от Mac.')}
      <div class="row gap"><button class="small primary" id="deps-install">${tr('Установить автоматически')}</button>
      <button class="small" id="deps-recheck">${tr('Проверить снова')}</button></div>
      <pre id="deps-log" class="deps-log hidden"></pre></div>`);
  }
  if (!d.models.some((m) => m.path)) {
    out.push(`<div class="warn-box">${tr('Не скачана модель распознавания речи Whisper.')}<br><button class="small" data-open-settings>${tr('Открыть настройки')}</button></div>`);
  }
  if (s.aiProvider === 'api' && !s.hasApiKey) {
    out.push(`<div class="warn-box">${tr('Не задан API-ключ Anthropic — без него ИИ не сможет искать моменты.')}<br><button class="small" data-open-settings>${tr('Указать ключ')}</button></div>`);
  }
  if (s.aiProvider === 'gemini' && state.gemini && !state.gemini.loggedIn) {
    out.push(`<div class="warn-box">${state.gemini.installed ? tr('Gemini не подключён — без него ИИ не сможет искать моменты.') : tr('Не найдено приложение Gemini для Mac — без него ИИ через Gemini не работает.')}<br><button class="small primary" data-open-settings>${tr('Подключить Gemini')}</button></div>`);
  }
  const geminiBackup = s.aiFallbackGemini && state.gemini && state.gemini.loggedIn;
  if (s.aiProvider !== 'api' && s.aiProvider !== 'gemini' && state.claude && !state.claude.loggedIn && !geminiBackup) {
    out.push(`<div class="warn-box">${tr('Claude не подключён — без него ИИ не сможет искать моменты. Используется ваша подписка Claude Pro, отдельно платить не нужно.')}<br><button class="small primary" data-open-settings>${tr('Подключить Claude')}</button></div>`);
  }
  $('#deps-warn').innerHTML = out.join('');
  $('#deps-recheck') && ($('#deps-recheck').onclick = refreshHome);
  $('#deps-install') && ($('#deps-install').onclick = installDeps);
  $$('[data-open-settings]').forEach((b) => (b.onclick = openSettings));
}

async function installDeps() {
  const btn = $('#deps-install');
  const log = $('#deps-log');
  btn.disabled = true;
  btn.textContent = tr('Устанавливаю… (несколько минут)');
  log.classList.remove('hidden');
  log.textContent = '';
  const dt = Tasks.start(tr('Установка утилит (ffmpeg, yt-dlp, whisper)'), { est: 300 });
  const off = api.onDepsLog((s) => {
    log.textContent = (log.textContent + s).slice(-4000);
    log.scrollTop = log.scrollHeight;
    const line = s.trim().split('\n').pop();
    if (line) dt.update(null, line.slice(0, 140));
  });
  try {
    const r = await api.installDeps();
    dt.done(r.terminal ? tr('установка идёт в Терминале') : tr('готово'));
    if (r.terminal) {
      toast(tr('Открыт Терминал с установкой. Когда там появится «Готово!», нажмите «Проверить снова».'), 'ok');
      btn.textContent = tr('Установка идёт в Терминале');
    } else {
      toast(tr('Утилиты установлены'), 'ok');
      refreshHome();
    }
  } catch (e) {
    dt.fail(e, { silent: true });
    toast(tr('Не удалось установить:\n{msg}', { msg: e.message }), 'err');
    btn.disabled = false;
    btn.textContent = tr('Установить автоматически');
  } finally {
    off();
  }
}

async function startSource(source) {
  try {
    const p = await api.createProject(source);
    runProcessing(p.dir, p.name);
  } catch (e) {
    toast(e.message, 'err');
  }
}

$('#btn-open').onclick = async () => {
  const f = await api.openVideoDialog();
  if (f) startSource(f);
};
$('#btn-url').onclick = () => {
  const v = $('#url-input').value.trim();
  if (!/^https?:\/\//i.test(v)) return toast(tr('Вставьте ссылку, начинающуюся с https://'), 'err');
  $('#url-input').value = '';
  startSource(v);
};
$('#url-input').addEventListener('keydown', (e) => e.key === 'Enter' && $('#btn-url').click());

const dz = $('#dropzone');
['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); }));
dz.addEventListener('drop', (e) => {
  const f = e.dataTransfer.files[0];
  if (f) startSource(api.pathForFile(f));
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

// ---------- обработка ----------

let procDir = null;
const STAGES = ['download', 'probe', 'audio', 'transcribe', 'ai', 'faces'];

const jobs = {}; // dir → последнее состояние фоновой обработки
api.onProgress(({ dir, stage, pct, message, overall, eta, text }) => {
  const tk = Tasks.get('proc:' + dir);
  if (tk) tk.update(overall, (message || '') + (eta ? tr(' · осталось ~{t}', { t: fmtTime(eta, false) }) : ''));
  const job = (jobs[dir] = { ...(jobs[dir] || { text: '' }), stage, overall, eta });
  if (text) job.text = (job.text + ' ' + text).slice(-600);
  // строка проекта в списке
  const row = $(`.proj[data-dir="${CSS.escape(dir)}"] .badge`);
  if (row) row.textContent = tr('обработка {p}%', { p: Math.round(overall || 0) });
  if (dir !== procDir) return;
  const idx = STAGES.indexOf(stage);
  $$('#stages li').forEach((li, i) => {
    if (i < idx) { li.classList.toggle('done', true); li.classList.toggle('active', false); $('.bar i', li).style.width = '100%'; }
  });
  const li = $(`#stages li[data-stage="${stage}"]`);
  // этап загрузки показываем, только когда реально качаем с YouTube
  if (stage === 'download' && pct != null && pct < 100) li.classList.toggle('hidden', false);
  if (pct != null) {
    li.classList.toggle('done', pct >= 100);
    li.classList.toggle('active', pct < 100);
    $('.bar i', li).style.width = Math.max(2, pct) + '%';
  }
  if (message) $('.st-msg', li).textContent = message;
  $('#proc-bar').style.width = (overall || 0) + '%';
  $('#proc-eta').textContent = `${Math.round(overall || 0)}%` + (eta ? tr(' · осталось ~{t}', { t: fmtTime(eta, false) }) : '');
  if (job.text) {
    $('#proc-live').classList.remove('hidden');
    $('#proc-text').textContent = job.text.trim();
  }
});

api.onOpenProject((dir) => openProject(dir));

async function runProcessing(dir, name) {
  procDir = dir;
  show('process');
  $('#proc-title').textContent = name || tr('Обработка');
  $$('#stages li').forEach((li) => { li.className = ''; $('.bar i', li).style.width = '0'; $('.st-msg', li).textContent = ''; });
  $('#stages li[data-stage="download"]').classList.toggle('hidden', true);
  $('#proc-error').classList.add('hidden');
  $('#proc-live').classList.add('hidden');
  $('#proc-bar').style.width = '0';
  $('#proc-eta').textContent = '';
  $('#btn-proc-retry').classList.add('hidden');
  $('#btn-proc-home').classList.add('hidden');
  $('#btn-proc-cancel').classList.remove('hidden');
  $('#btn-proc-bg').classList.remove('hidden');
  try {
    // сбой или зависание (8 минут без прогресса) — продолжить с того же этапа, до 3 попыток
    const p = await Tasks.run(tr('Обработка «{n}»', { n: name || tr('видео') }), (h, attempt) => {
      if (attempt > 1) toast(tr('Обработка «{n}»: пробую снова ({a} из 3)…', { n: name || '', a: attempt }), 'err');
      return api.processProject(dir);
    }, { key: 'proc:' + dir, stallMs: 8 * 60000, kill: () => api.cancelProject(dir), cancel: () => api.cancelProject(dir) });
    delete jobs[dir];
    if (procDir !== dir || !$('#screen-process').classList.contains('active')) {
      // пользователь ушёл с экрана обработки — сообщаем и предлагаем открыть
      if ($('#screen-home').classList.contains('active')) refreshHome();
      toast(tr('Готово: «{name}», клипов — {n}', { name: p.name, n: p.clips.length }), 'ok', { label: tr('Открыть'), fn: () => openProject(dir) });
      return;
    }
    openEditor(p);
  } catch (e) {
    delete jobs[dir];
    if ($('#screen-home').classList.contains('active')) refreshHome();
    if (procDir !== dir || !$('#screen-process').classList.contains('active')) {
      if (!e.cancelled && !e.reported) toast(tr('Ошибка обработки «{name}»:\n{msg}', { name, msg: e.message }), 'err');
      return;
    }
    $('#proc-error').textContent = e.cancelled ? tr('Обработка отменена.') : e.message;
    $('#proc-error').classList.remove('hidden');
    $('#btn-proc-retry').classList.remove('hidden');
    $('#btn-proc-home').classList.remove('hidden');
    $('#btn-proc-cancel').classList.add('hidden');
    $('#btn-proc-bg').classList.add('hidden');
  }
}
$('#btn-proc-bg').onclick = () => {
  procDir = null;
  show('home');
  refreshHome();
  toast(tr('Обработка продолжается в фоне. Когда закончится — придёт уведомление.'), 'ok');
};
$('#btn-proc-cancel').onclick = () => procDir && api.cancelProject(procDir);
$('#btn-proc-retry').onclick = async () => {
  const p = await api.loadProject(procDir);
  runProcessing(procDir, p.name);
};
$('#btn-proc-home').onclick = () => { procDir = null; show('home'); refreshHome(); };

async function openProject(dir) {
  try {
    const p = await api.loadProject(dir);
    if (p.status === 'ready' && !jobs[dir]) openEditor(p);
    else runProcessing(dir, p.name); // уже идущая обработка просто подхватывается
  } catch (e) {
    toast(e.message, 'err');
  }
}

// ---------- редактор ----------

const video = $('#video');
// «Игра снизу»: фоновое видео с геймплеем (без звука), идёт синхронно с клипом
const fillerVideo = document.createElement('video');
fillerVideo.muted = true;
fillerVideo.loop = true;
fillerVideo.preload = 'auto';
function loadFiller() {
  const fp = state.settings?.fillerPath || '';
  if (fillerVideo.dataset.src === fp) return;
  fillerVideo.dataset.src = fp;
  if (fp) fillerVideo.src = api.fileUrl(fp);
  else fillerVideo.removeAttribute('src');
}
// держим фоновое видео на том же месте, что и экспорт: смещение клипа + время от начала клипа
function syncFiller(c, outT) {
  const d = fillerVideo.duration;
  if (!Number.isFinite(d) || d <= 0) return;
  const want = (ClipLayout.fillerOffset(c, d, getTimeline(c).duration) + Math.max(0, outT)) % d;
  if (video.paused) {
    if (!fillerVideo.paused) fillerVideo.pause();
    if (Math.abs(fillerVideo.currentTime - want) > 0.04) fillerVideo.currentTime = want;
  } else {
    if (fillerVideo.paused) fillerVideo.play().catch(() => {});
    if (Math.abs(fillerVideo.currentTime - want) > 0.3) fillerVideo.currentTime = want;
  }
}
const canvas = $('#preview');
const ctx = canvas.getContext('2d');
let groupsCache = { key: '', groups: [] };

function openEditor(p) {
  procDir = null;
  p.style = { ...R.DEFAULT_STYLE, ...(p.style || {}) };
  state.project = p;
  syncPostedView(p);
  state.clipId = p.clips[0]?.id || null;
  $('#ed-name').textContent = p.name;
  if (profInfo) renderProfileBar(); // вверху — профиль ЭТОГО проекта: в его аккаунты грузятся клипы
  video.src = api.fileUrl(p.sourcePath);
  loadFiller();
  show('editor');
  renderClipList();
  bindStyleForm();
  selectClip(state.clipId);
  resetHistory();
  syncPostedFromStats();
  state.campaign = null;
  loadProjectCampaign().catch((e) => toast(e.message, 'err'));
  // видео распознано, клипов ещё нет — сразу предлагаем нарезку: режим, сколько клипов, какой длины
  if (!p.clips.length && p.status === 'ready') setTimeout(() => state.project === p && !p.clips.length && $('#btn-ai').click(), 500);
  else if (state.settings && !state.settings.tourDone) setTimeout(startTour, 700);
}

// Хук из пика в превью: сначала играет кусок хука, потом клип с начала — как в готовом файле.
const hookPlay = { active: false, clipId: null };

// Монтаж клипа (какие куски остаются после вырезания пауз) — кэшируется по параметрам клипа.
let tlCache = { key: '', tl: null };
function getTimeline(clip) {
  const key = `${clip.id}|${clip.start}|${clip.end}|${clip.cutPauses}|${clip.cutLevel}|${clip.cutFillers}|${JSON.stringify(clip.wordCuts || {})}|${JSON.stringify(clip.hook || null)}|${state.wordsVersion || 0}`;
  if (tlCache.key !== key) tlCache = { key, tl: ClipCuts.timeline(clip, state.project.words) };
  return tlCache.tl;
}

function getGroups(clip) {
  const st = style();
  const tl = getTimeline(clip);
  const key = `${tlCache.key}|${st.wordsPerLine}`;
  if (groupsCache.key !== key) {
    groupsCache = { key, groups: R.captionGroups(R.clipWords(state.project.words, clip, tl), st) };
  }
  return groupsCache.groups;
}

function renderClipList() {
  const el = $('#clip-list');
  const clips = state.project.clips;
  if (!clips.length) {
    el.innerHTML = `<div class="empty-list">${tr('Клипов нет.<br>Нажмите «Найти клипы ИИ» или «Клип вручную».')}</div>`;
    return;
  }
  el.innerHTML = clips
    .map(
      (c, i) => `<div class="clip ${c.id === state.clipId ? 'sel' : ''}" data-id="${c.id}">
      <canvas class="c-thumb" width="108" height="192"></canvas><div class="c-info">
      <div class="c-top"><input type="checkbox" class="c-sel" ${c.selected ? 'checked' : ''} title="${tr('Включить в экспорт')}">
      <span class="muted small">#${i + 1}</span>${c.score ? `<span class="score ${c.score >= 80 ? 'hi' : ''}" title="${esc(tr('Оценка 1–10'))}">${(c.score / 10).toFixed(1)}</span>` : ''}
      ${c.exportedPath ? `<span class="c-done">${tr('✓ экспорт')}</span>` : ''}${c.posted ? `<span class="c-posted">${['tt', 'yt'].filter((k) => c.posted[k]).map((k) => ({ yt: 'YT', tt: 'TT' })[k]).join(' ')}</span>` : ''}${c.plan ? `<span class="c-plan" title="${esc(tr('Запланировано'))}">📅 ${esc(fmtPlan(c.plan))}</span>` : ''}${c.targets && PLATFORMS.some((k) => !targetsOf(c)[k]) ? `<span class="c-targets" title="${esc(tr('Куда грузить'))}">→ ${PLATFORMS.filter((k) => targetsOf(c)[k]).map((k) => PF_SHORT[k]).join(' ') || '—'}</span>` : ''}${clipViewsBadge(c)}</div>
      <div class="c-title">${esc(c.title || tr('Без названия'))}</div>
      <div class="c-meta"><span class="mono">${fmtTime(c.start, false)}–${fmtTime(c.end, false)}</span><span>${tr('{s} с', { s: Math.round(getTimeline(c).duration) })}</span></div>
      <div class="c-prog hidden"><i></i></div></div></div>`
    )
    .join('');
  $$('.clip', el).forEach((row) => {
    const c = clips.find((x) => x.id === row.dataset.id);
    paintThumb(row, c);
    row.onmouseenter = () => startThumbPreview(row, c);
    row.onmouseleave = () => stopThumbPreview(row, c);
    row.onclick = (e) => {
      if (e.target.classList.contains('c-sel')) return;
      selectClip(row.dataset.id);
    };
    $('.c-sel', row).onchange = (e) => {
      const c = clips.find((x) => x.id === row.dataset.id);
      c.selected = e.target.checked;
      scheduleSave();
      updateExportButton();
    };
  });
  updateExportButton();
}

// ---------- миниатюры клипов ----------
// Отдельное скрытое видео: по очереди перематываем на кадр каждого клипа и рисуем его в кадрировании 9:16.
const thumbVideo = $('#thumb-video');
const thumbCache = new Map(); // key → ImageBitmap
const thumbQueue = [];
let thumbBusy = false;
let hoverThumb = null;
const thumbKey = (c) => `${c.id}|${c.start}|${c.mode}|${c.cropX}|${c.cropY}|${c.zoom}|${c.splitSwap}|${JSON.stringify(c.split || '')}|${JSON.stringify(c.stream || '')}|${c.filler ? c.fillerShare ?? 0.5 : ''}`;

function paintThumb(row, c) {
  const cv = $('.c-thumb', row);
  const bmp = thumbCache.get(thumbKey(c));
  const x = cv.getContext('2d');
  if (bmp) x.drawImage(bmp, 0, 0, cv.width, cv.height);
  else {
    x.fillStyle = '#111';
    x.fillRect(0, 0, cv.width, cv.height);
    if (!thumbQueue.some((q) => q.id === c.id)) thumbQueue.push(c);
    pumpThumbs();
  }
}

function seekThumb(t) {
  return new Promise((resolve) => {
    const done = () => { thumbVideo.removeEventListener('seeked', done); resolve(); };
    thumbVideo.addEventListener('seeked', done);
    thumbVideo.currentTime = t;
    setTimeout(done, 3000);
  });
}

async function pumpThumbs() {
  if (thumbBusy || hoverThumb || !state.project) return;
  const c = thumbQueue.shift();
  if (!c) return;
  thumbBusy = true;
  try {
    if (thumbVideo.dataset.src !== state.project.sourcePath) {
      thumbVideo.dataset.src = state.project.sourcePath;
      thumbVideo.src = api.fileUrl(state.project.sourcePath);
      await new Promise((r) => { thumbVideo.onloadeddata = r; setTimeout(r, 4000); });
    }
    const t = Math.min(c.end - 0.1, c.start + Math.min(1.5, (c.end - c.start) / 3));
    await seekThumb(t);
    const off = new OffscreenCanvas(108, 192);
    R.drawVideo(off.getContext('2d'), 108, 192, thumbVideo, state.project, c, t - c.start);
    thumbCache.set(thumbKey(c), await createImageBitmap(off));
    const row = $(`.clip[data-id="${c.id}"]`);
    if (row) paintThumb(row, c);
  } catch {}
  thumbBusy = false;
  pumpThumbs();
}

// при наведении миниатюра «оживает»: проигрываем клип без звука прямо в ней
function startThumbPreview(row, c) {
  if (!state.project || thumbBusy) return;
  hoverThumb = { row, c, raf: 0 };
  const cv = $('.c-thumb', row);
  const x = cv.getContext('2d');
  thumbVideo.currentTime = c.start;
  thumbVideo.playbackRate = 1.5;
  thumbVideo.play().catch(() => {});
  const loop = () => {
    if (!hoverThumb || hoverThumb.c !== c) return;
    if (thumbVideo.currentTime >= c.end) thumbVideo.currentTime = c.start;
    if (thumbVideo.readyState >= 2) R.drawVideo(x, cv.width, cv.height, thumbVideo, state.project, c, thumbVideo.currentTime - c.start);
    hoverThumb.raf = requestAnimationFrame(loop);
  };
  loop();
}
function stopThumbPreview(row, c) {
  if (!hoverThumb) return;
  cancelAnimationFrame(hoverThumb.raf);
  hoverThumb = null;
  thumbVideo.pause();
  paintThumb(row, c);
  pumpThumbs();
}

function updateExportButton() {
  const n = state.project.clips.filter((c) => c.selected).length;
  $('#btn-export-all').textContent = tr('Экспорт выбранных ({n})', { n });
  $('#btn-export-all').disabled = !n || state.exporting;
}

function selectClip(id) {
  state.clipId = id;
  $$('#clip-list .clip').forEach((r) => r.classList.toggle('sel', r.dataset.id === id));
  const c = curClip();
  $('#no-clip').classList.toggle('hidden', Boolean(c));
  $('#clip-form').classList.toggle('hidden', !c);
  if (!c) return;
  video.pause();
  seek(c.start);
  fillClipForm();
  renderTranscript();
  // клипы из версий до 1.4: вебка подбиралась без рамки — пересчитываем по-новому
  if (c.mode === 'stream' && c.stream && c.stream.auto !== false && !('camBox' in c.stream)) scheduleReframe(c, 0);
}

function seek(t) {
  hookPlay.active = false; // перемотка вручную — хук больше не играет
  if (Number.isFinite(t)) video.currentTime = Math.max(0, Math.min(t, state.project.duration || t));
}

function fillClipForm() {
  const c = curClip();
  $('#f-title').value = c.title || '';
  renderTitleOptions(c);
  $('#f-show-title').checked = c.showTitle !== false;
  $('#f-start').value = c.start.toFixed(2);
  $('#f-end').value = c.end.toFixed(2);
  const tl = getTimeline(c);
  const raw = c.end - c.start;
  const body = tl.duration - tl.hookDuration;
  $('#f-duration').textContent = (c.cutPauses && body < raw - 0.05
    ? tr('Длительность: {a} с → после вырезания пауз {b} с', { a: raw.toFixed(1), b: body.toFixed(1) })
    : tr('Длительность: {a} с', { a: raw.toFixed(1) })) +
    (tl.hookDuration ? ' ' + tr('+ хук {h} с = {d} с', { h: tl.hookDuration.toFixed(1), d: tl.duration.toFixed(1) }) : '');
  fillHookForm(c, tl);
  $('#f-cut').checked = Boolean(c.cutPauses);
  $('#f-fillers').checked = c.cutFillers !== false;
  $$('#f-cutlevel button').forEach((b) => b.classList.toggle('on', b.dataset.v === (c.cutLevel || 'normal')));
  $('#f-cutlevel').classList.toggle('hidden', !c.cutPauses);
  $('#f-fillers').closest('label').classList.toggle('hidden', !c.cutPauses);
  $$('#f-mode button').forEach((b) => b.classList.toggle('on', b.dataset.v === (c.mode || 'crop')));
  $('#f-mode-note').textContent = modeNote(c);
  const showXY = c.mode === 'crop' || c.mode === 'blur';
  $('#f-cropx').closest('label').classList.toggle('hidden', !showXY);
  $('#f-cropy').closest('label').classList.toggle('hidden', !showXY);
  $('#f-zoom').closest('label').classList.toggle('hidden', c.mode === 'split' || c.mode === 'stream');
  $('#f-swap').classList.toggle('hidden', c.mode !== 'split');
  $('#f-stream').classList.toggle('hidden', c.mode !== 'stream');
  const fillerOk = ['track', 'crop', 'blur'].includes(c.mode);
  $('#f-filler-box').classList.toggle('hidden', !fillerOk);
  $('#f-filler').checked = Boolean(c.filler);
  $('#f-filler-opts').classList.toggle('hidden', !c.filler);
  $('#f-fillershare').value = Number.isFinite(c.fillerShare) ? c.fillerShare : 0.5;
  const fp = state.settings?.fillerPath || '';
  $('#f-filler-name').textContent = fp ? fp.split('/').pop() : tr('видео не выбрано');
  $('#f-filler-pick').textContent = fp ? tr('Заменить видео игры…') : tr('Выбрать видео игры…');
  if (c.mode === 'stream') {
    const sv = { ...ClipLayout.STREAM_DEFAULTS, ...(c.stream || {}) };
    $('#f-camshare').value = sv.camShare;
    $('#f-camzoom').value = sv.camZoom;
    $('#f-gamezoom').value = ClipLayout.compute(state.project.width, state.project.height, c, 0).game.dw / ClipLayout.OUT_W;
    $('#f-stream-swap').textContent = c.splitSwap ? tr('⇅ Вебка сверху') : tr('⇅ Вебка снизу');
  }
  $('#f-pos-reset').disabled = !Number.isFinite(c.capY) && !Number.isFinite(c.titleY);
  $('#f-cropx').value = c.cropX ?? 0.5;
  $('#f-cropy').value = c.cropY ?? 0.5;
  $('#f-zoom').value = c.zoom ?? 1;
  $('#f-caption').value = c.caption || '';
  showShortCaption(c.caption);
  if (document.activeElement !== $('#f-tags')) $('#f-tags').value = ClipCaption.cleanTags(c.hashtags || []).map((h) => '#' + h).join(' ');
  tagsNote(c);
  const sc = c.scores;
  $('#f-reason').innerHTML = [
    c.about ? `<b>${esc(tr('О чём:'))}</b> ${esc(c.about)}` : '',
    c.reason ? `<b>${esc(tr('Почему залетит:'))}</b> ${esc(c.reason)}` : '',
    sc ? `<b>${esc(tr('Оценка:'))}</b> ${esc(tr('эмоция {a} · без контекста {b} · досмотр {c} · переслать {d}', { a: sc.emotion, b: sc.context, c: sc.watch, d: sc.share }))}` : '',
  ].filter(Boolean).join('<br>');
  $('#f-exported').innerHTML = c.exportedPath ? `${tr('Экспортирован:')} <a id="lnk-exp">${tr('показать файл')}</a>` : '';
  $('#lnk-exp') && ($('#lnk-exp').onclick = () => api.showInFolder(c.exportedPath));
  fillPublish(c);
}

function updateClip(patch, { list = false, form = false } = {}) {
  const c = curClip();
  if (!c) return;
  Object.assign(c, patch);
  if (['start', 'end', 'title', 'mode', 'cropX', 'cropY', 'zoom', 'showTitle', 'stream', 'splitSwap', 'capY', 'titleY', 'filler', 'fillerShare', 'hook'].some((k) => k in patch)) {
    c.exportedPath = null; // клип изменён — старый экспорт уже не соответствует
  }
  if (list) renderClipList();
  if (form) fillClipForm();
  scheduleSave();
}

// ---------- кадрирование по лицам ----------

function modeNote(c) {
  if (c.mode === 'auto') return tr('Подбираю кадр…');
  const p = state.project;
  const a = ClipTracking.analyze(p.faces || [], c, p.width, p.height, p.camBoxes);
  if (c.mode === 'track' && a.kind === 'none') return tr('Лиц в этом отрезке не найдено — кадр стоит по центру. Попробуйте «Размытый фон».');
  if (c.mode === 'track' && c.wantSplit) return tr('Двух собеседников рядом не найдено — включено слежение за лицом.');
  if (c.mode === 'stream' && c.stream && c.stream.auto && !c.stream.camFound) return tr('Вебку не нашёл — перетащите её на превью в нужное место.');
  if (c.mode === 'stream' && c.stream && c.stream.auto && c.stream.camFallback) return tr('В этом отрезке лицо в вебке не видно — взял место вебки из остального стрима. Проверьте превью.');
  if (c.mode === 'stream' && c.stream && c.stream.auto && c.stream.camBox) return tr('Рамка вебки найдена — вебка видна целиком. Её и игру можно двигать мышью на превью.');
  if (c.mode === 'stream' && c.stream && c.stream.auto) return tr('Вебка найдена по лицу. Её и игру можно двигать мышью на превью.');
  if (c.autoMode && c.mode === c.autoMode) return tr('Выбрано автоматически.');
  return '';
}

let reframeTimer = null;
function scheduleReframe(c, delay = 250) {
  clearTimeout(reframeTimer);
  reframeTimer = setTimeout(() => reframe(c), delay);
}
async function reframe(c) {
  const p = state.project;
  if (!c || !['auto', 'track', 'split', 'stream'].includes(c.mode)) return;
  try {
    const r = await api.ensureFaces(p.dir, c.start, c.end);
    p.faces = r.samples;
    p.camBoxes = r.boxes;
  } catch (e) {
    toast(tr('Не удалось проанализировать лица: {msg}', { msg: e.message }), 'err');
  }
  const wanted = c.mode;
  ClipTracking.applyToClip(c, p.faces || [], p.width, p.height, p.camBoxes);
  if (c.mode === 'auto') c.mode = 'crop';
  c.wantSplit = wanted === 'split' && c.mode !== 'split';
  if (c.id === state.clipId) fillClipForm();
  scheduleSave();
}

function setBounds(start, end) {
  const c = curClip();
  const dur = state.project.duration;
  start = Math.max(0, Math.min(start, dur - 0.5));
  end = Math.max(start + 0.5, Math.min(end, dur));
  updateClip({ start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100 }, { list: true, form: true });
  renderTranscript();
  scheduleReframe(c);
  return c;
}

$('#f-title').oninput = (e) => {
  updateClip({ title: e.target.value });
  const row = $(`.clip[data-id="${state.clipId}"] .c-title`);
  if (row) row.textContent = e.target.value || tr('Без названия');
};
$('#f-show-title').onchange = (e) => updateClip({ showTitle: e.target.checked });

function renderTitleOptions(c) {
  const el = $('#f-title-opts');
  const opts = (c.titleOptions || []).filter(Boolean);
  // варианты ИИ — только подсказки: заголовок ставится, лишь когда человек нажмёт на вариант или впишет свой
  el.innerHTML = opts.length
    ? `<span class="small muted">${esc(tr('Варианты ИИ — нажмите, чтобы взять:'))}</span>` + opts.map((t, i) => `<button class="${t === c.title ? 'on' : ''}" data-i="${i}">${esc(t)}</button>`).join('')
    : '';
  $$('button', el).forEach((b) => (b.onclick = () => {
    const t = opts[Number(b.dataset.i)];
    updateClip({ title: t }, { form: true, list: true });
  }));
}

// ИИ-действия для одного клипа: новые заголовки / сократить / сильнее начало.
$$('.ai-row button').forEach((b) => (b.onclick = async () => {
  const c = curClip();
  if (!c) return;
  const action = b.dataset.ai;
  $$('.ai-row button').forEach((x) => (x.disabled = true));
  b.classList.add('busy');
  try {
    clearTimeout(saveTimer);
    pendingSave = null;
    await api.saveProject(state.project.dir, { clips: state.project.clips, style: state.project.style });
    const r = await Tasks.run({ titles: tr('Новые заголовки (ИИ)'), shorten: tr('Сократить клип (ИИ)') }[action] || tr('Сильнее начало (ИИ)'), () => api.clipAction(state.project.dir, c, action), {
      est: 35,
      stallMs: 5 * 60000,
      kill: () => api.cancelKey('ai:' + state.project.dir),
    });
    if (action === 'titles') {
      const opts = r.titleOptions;
      updateClip({ titleOptions: opts }, { form: true, list: true });
      toast(tr('Готово: 3 новых варианта заголовка — нажмите на нужный, чтобы взять'), 'ok');
    } else {
      setBounds(r.start, r.end);
      toast(r.note || tr('Границы клипа обновлены'), 'ok');
    }
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    b.classList.remove('busy');
    $$('.ai-row button').forEach((x) => (x.disabled = false));
  }
}));
$('#f-start').onchange = (e) => setBounds(Number(e.target.value), curClip().end);
$('#f-end').onchange = (e) => setBounds(curClip().start, Number(e.target.value));
$('#f-start-now').onclick = () => setBounds(video.currentTime, curClip().end);
$('#f-end-now').onclick = () => setBounds(curClip().start, video.currentTime);
$$('#f-mode button').forEach((b) => (b.onclick = () => {
  updateClip({ mode: b.dataset.v, wantSplit: false }, { form: true });
  scheduleReframe(curClip(), 0);
}));
$('#f-swap').onclick = () => {
  const c = curClip();
  updateClip({ splitSwap: !c.splitSwap });
  scheduleReframe(c, 0);
};
// Режим кадрирования текущего клипа — всем клипам (или только отмеченным, если отмечены не все).
// «Вручную» / «Размытый фон» — копируем и положение кадра с зумом, чтобы во всех клипах было одинаково;
// «Слежение» / «Два спикера» / «Стрим» — для каждого клипа заново ищем лица/вебку в его отрезке.
const MODE_NAMES = { track: 'Слежение', split: 'Два спикера', crop: 'Вручную', blur: 'Размытый фон', stream: 'Стрим' };
$('#f-mode-all').onclick = async () => {
  const c = curClip();
  const p = state.project;
  if (!c || !p) return;
  const mode = c.mode === 'auto' ? 'crop' : c.mode;
  const sel = p.clips.filter((x) => x.selected);
  const pool = sel.length && sel.length < p.clips.length ? sel : p.clips;
  const targets = pool.filter((x) => x.id !== c.id);
  if (!targets.length) return toast(tr('Других клипов нет.'), 'err');
  const name = tr(MODE_NAMES[mode] || mode);
  if (!confirm(tr('Поставить режим «{m}» для {n} клип(ов){s}? Уже экспортированные клипы нужно будет экспортировать заново.', { m: name, n: targets.length, s: pool === sel ? tr(' (только отмеченные галочкой)') : '' }))) return;
  const task = Tasks.start(tr('Режим «{m}» для {n} клипов', { m: name, n: targets.length }));
  const needsFaces = ['track', 'split', 'stream'].includes(mode);
  for (const x of targets) {
    x.mode = mode;
    x.wantSplit = false;
    x.exportedPath = null;
    if (mode === 'crop' || mode === 'blur') Object.assign(x, { cropX: c.cropX ?? 0.5, cropY: c.cropY ?? 0.5, zoom: c.zoom ?? 1 });
    if (mode === 'track') x.zoom = c.zoom ?? 1;
    if (mode === 'split') x.splitSwap = Boolean(c.splitSwap);
    if (mode === 'stream') {
      // пропорции и зум как здесь, а место вебки — найти заново в каждом клипе
      const sv = { ...ClipLayout.STREAM_DEFAULTS, ...(c.stream || {}) };
      x.stream = { ...ClipLayout.STREAM_DEFAULTS, camShare: sv.camShare, camZoom: sv.camZoom, auto: true };
      x.splitSwap = Boolean(c.splitSwap);
    }
    if (['track', 'crop', 'blur'].includes(mode)) Object.assign(x, { filler: Boolean(c.filler), fillerShare: Number.isFinite(c.fillerShare) ? c.fillerShare : 0.5 });
    else x.filler = false;
  }
  changeVersion++;
  renderClipList();
  scheduleSave();
  if (needsFaces) {
    for (let i = 0; i < targets.length; i++) {
      task.update((i / targets.length) * 100, tr('ищу лица и вебку: клип {i} из {n}', { i: i + 1, n: targets.length }));
      try {
        await reframe(targets[i]);
      } catch {}
    }
  }
  renderClipList();
  if (curClip()) fillClipForm();
  scheduleSave();
  task.done(tr('готово: {n} клипов', { n: targets.length }));
  toast(tr('Режим «{m}» поставлен для {n} клип(ов).', { m: name, n: targets.length }), 'ok');
};
// ---------- режим «Стрим» ----------
function patchStream(patch, { auto = false } = {}) {
  const c = curClip();
  if (!c) return;
  updateClip({ stream: { ...ClipLayout.STREAM_DEFAULTS, ...(c.stream || {}), ...patch, auto } });
}
$('#f-camshare').oninput = (e) => {
  const c = curClip();
  const p = state.project;
  const auto = c.stream?.auto !== false;
  patchStream({ camShare: Number(e.target.value), shareSet: true }, { auto });
  // вебка в авто-режиме подстраивается под новую высоту полосы, чтобы оставаться целиком в кадре
  if (auto) ClipTracking.applyToClip(c, p.faces || [], p.width, p.height, p.camBoxes);
};
$('#f-camzoom').oninput = (e) => patchStream({ camZoom: Number(e.target.value) });
$('#f-gamezoom').oninput = (e) => patchStream({ gameZoom: Number(e.target.value) });
$('#f-stream-swap').onclick = () => updateClip({ splitSwap: !curClip().splitSwap }, { form: true });
$('#f-cam-find').onclick = () => {
  const c = curClip();
  c.stream = { ...(c.stream || {}), auto: true, shareSet: false };
  reframe(c).then(() => toast(c.stream.camFound ? tr('Вебка найдена') : tr('Лицо не найдено — поставьте вебку вручную'), c.stream.camFound ? 'ok' : 'err'));
};

// ---------- «Игра снизу» ----------
async function pickFiller() {
  const fp = await api.openVideoDialog();
  if (!fp) return false;
  state.settings = await api.setSettings({ fillerPath: fp });
  loadFiller();
  // все экспорты с игрой устарели — в них другое видео
  for (const x of state.project?.clips || []) if (x.filler) x.exportedPath = null;
  changeVersion++;
  kickFrame();
  scheduleSave();
  return true;
}
// окно подкаста меняет пропорции — слежение за лицом нужно пересчитать
const refitFiller = (c) => { if (c.mode === 'track') scheduleReframe(c, 0); };
$('#f-filler').onchange = async (e) => {
  const on = e.target.checked;
  if (on && !state.settings?.fillerPath && !(await pickFiller())) {
    e.target.checked = false;
    return;
  }
  updateClip({ filler: on }, { form: true });
  refitFiller(curClip());
};
$('#f-filler-pick').onclick = async () => { if (await pickFiller()) fillClipForm(); };
$('#f-fillershare').oninput = (e) => updateClip({ fillerShare: Number(e.target.value) });
$('#f-fillershare').onchange = () => refitFiller(curClip());
$('#f-filler-all').onclick = () => {
  const c = curClip();
  let n = 0;
  for (const x of state.project.clips) {
    if (!['track', 'crop', 'blur'].includes(x.mode)) continue;
    const changed = !x.filler || x.fillerShare !== c.fillerShare;
    x.filler = true;
    x.fillerShare = c.fillerShare;
    if (changed && x !== c) {
      x.exportedPath = null;
      refitClip(x);
    }
    n++;
  }
  changeVersion++;
  kickFrame();
  scheduleSave();
  renderClipList();
  toast(tr('«Игра снизу» включена в клипах: {n}', { n }), 'ok');
};
// пересчёт слежения для клипа, который сейчас не открыт (лица уже проанализированы)
function refitClip(x) {
  const p = state.project;
  if (x.mode === 'track' && p.faces) ClipTracking.applyToClip(x, p.faces, p.width, p.height, p.camBoxes);
}

// ---------- положение субтитров и заголовка ----------
$('#f-pos-all').onclick = () => {
  const c = curClip();
  const pos = R.overlayPos(c, style(), state.project);
  for (const x of state.project.clips) {
    x.capY = pos.capY;
    x.titleY = pos.titleY;
    x.exportedPath = x.exportedPath && x === c ? x.exportedPath : null;
  }
  scheduleSave();
  fillClipForm();
  toast(tr('Положение текста применено ко всем клипам'), 'ok');
};
$('#f-pos-reset').onclick = () => {
  updateClip({ capY: undefined, titleY: undefined }, { form: true });
};

$('#f-cropx').oninput = (e) => updateClip({ cropX: Number(e.target.value) });
$('#f-cropy').oninput = (e) => updateClip({ cropY: Number(e.target.value) });
$('#f-zoom').oninput = (e) => {
  updateClip({ zoom: Number(e.target.value) });
  if (curClip().mode === 'track') scheduleReframe(curClip());
};
// в пост всегда уходит короткое описание (src/shared/caption.js) — показываем, какое именно
function showShortCaption(text) {
  const full = String(text || '').replace(/\s+/g, ' ').trim();
  const short = ClipCaption.shortDesc(full);
  $('#f-caption-short').textContent = short && short !== full ? tr('В пост уйдёт коротко: «{t}»', { t: short }) : '';
}
$('#f-caption').oninput = (e) => {
  updateClip({ caption: e.target.value });
  showShortCaption(e.target.value);
};
$('#f-cut').onchange = (e) => { updateClip({ cutPauses: e.target.checked }, { form: true, list: true }); renderTranscript(); };
$('#f-fillers').onchange = (e) => { updateClip({ cutFillers: e.target.checked }, { form: true, list: true }); renderTranscript(); };
$$('#f-cutlevel button').forEach((b) => (b.onclick = () => { updateClip({ cutLevel: b.dataset.v }, { form: true, list: true }); renderTranscript(); }));
// ---- хук из пика ----
function fillHookForm(c, tl) {
  const h = c.hook;
  $('#f-hook').checked = Boolean(h && h.on);
  $('#f-hook-opts').classList.toggle('hidden', !(h && h.on));
  const info = $('#f-hook-info');
  if (!h || !h.on) return (info.textContent = '');
  if (!tl.hookSegs.length) return (info.textContent = tr('Хук вне клипа — нажмите «Подобрать заново».'));
  const said = (state.project.words || [])
    .filter((w) => w.s >= h.start - 0.05 && w.e <= h.end + 0.05)
    .map((w) => w.t)
    .join(' ');
  info.textContent = tr('Хук {a}–{b} ({d} с): «{t}». Оранжевая полоса на таймлайне.', {
    a: fmtTime(h.start - c.start), b: fmtTime(h.end - c.start), d: tl.hookDuration.toFixed(1), t: said || '…',
  });
}
function pickHook(c) {
  const p = state.project;
  const h = ClipCuts.suggestHook(c, p.words || [], p.peaks);
  if (!h) {
    toast(tr('Не нашёл момента ярче начала — клип уже начинается с пика.'));
    return null;
  }
  return { on: true, ...h };
}
$('#f-hook').onchange = (e) => {
  const c = curClip();
  if (!c) return;
  if (!e.target.checked) return updateClip({ hook: c.hook ? { ...c.hook, on: false } : null }, { form: true, list: true });
  // уже подобранный хук внутри клипа — просто включаем, иначе подбираем
  const old = c.hook && ClipCuts.hookRange({ ...c, hook: { ...c.hook, on: true } }) ? { ...c.hook, on: true } : pickHook(c);
  if (!old) return (e.target.checked = false);
  updateClip({ hook: old }, { form: true, list: true });
};
$('#f-hook-auto').onclick = () => {
  const c = curClip();
  const h = c && pickHook(c);
  if (h) updateClip({ hook: h }, { form: true, list: true });
};
// хук с позиции плейхеда: от ближайшего начала слова, той же длины (по границе слова)
$('#f-hook-here').onclick = () => {
  const c = curClip();
  if (!c || !c.hook) return;
  const words = state.project.words || [];
  const len = Math.max(ClipCuts.HOOK.min, Math.min(ClipCuts.HOOK.max, (c.hook.end || 0) - (c.hook.start || 0) || ClipCuts.HOOK.target));
  let a = video.currentTime;
  if (a < c.start || a >= c.end - ClipCuts.HOOK.min) return toast(tr('Поставьте плейхед внутрь клипа, где должен начаться хук.'));
  const w0 = words.find((w) => w.e > a && w.s < c.end);
  if (w0 && w0.s - a < 1) a = Math.max(c.start, w0.s - 0.08);
  let b = Math.min(c.end, a + len);
  const w1 = words.filter((w) => w.e <= b + 0.4 && w.s >= a).pop();
  if (w1 && w1.e - a >= ClipCuts.HOOK.min) b = Math.min(c.end, w1.e + 0.15);
  updateClip({ hook: { on: true, start: +a.toFixed(3), end: +b.toFixed(3) } }, { form: true, list: true });
};
// Хэштеги: в клип сразу идёт очищенный список — что стёрли в поле, того нет и в подписи
function tagsNote(c) {
  const all = ClipCaption.cleanTags(c.hashtags || []);
  const note = $('#f-tags-note');
  const extra = all.length - ClipCaption.MAX_TAGS;
  note.textContent = extra > 0 ? tr('В подпись пойдут первые {n}: {t} (лишние: {x})', { n: ClipCaption.MAX_TAGS, t: all.slice(0, ClipCaption.MAX_TAGS).map((h) => '#' + h).join(' '), x: all.slice(ClipCaption.MAX_TAGS).map((h) => '#' + h).join(' ') }) : '';
  note.classList.toggle('hidden', extra <= 0);
}
$('#f-tags').oninput = (e) => {
  updateClip({ hashtags: ClipCaption.cleanTags(e.target.value) });
  tagsNote(curClip());
};
$('#f-tags').onchange = (e) => {
  const c = curClip();
  if (!c) return;
  e.target.value = (c.hashtags || []).map((h) => '#' + h).join(' ');
};
$('#btn-delete-clip').onclick = () => {
  const p = state.project;
  const i = p.clips.findIndex((c) => c.id === state.clipId);
  if (i < 0) return;
  p.clips.splice(i, 1);
  scheduleSave();
  renderClipList();
  selectClip(p.clips[Math.min(i, p.clips.length - 1)]?.id || null);
};
$('#btn-add-clip').onclick = () => {
  const p = state.project;
  const t = video.currentTime;
  const c = {
    id: Math.random().toString(36).slice(2, 10),
    start: Math.round(t * 100) / 100,
    end: Math.round(Math.min(p.duration, t + 30) * 100) / 100,
    title: '', caption: '', hashtags: [], score: 0, reason: '',
    mode: 'auto', cropX: 0.5, cropY: 0.5, zoom: 1, showTitle: true, selected: true,
    cutPauses: true, cutLevel: 'normal',
  };
  p.clips.push(c);
  scheduleSave();
  renderClipList();
  selectClip(c.id);
  reframe(c);
};

// вкладки инспектора
$$('.tab').forEach((t) => (t.onclick = () => {
  $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
  $$('.tab-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === t.dataset.tab));
  if (t.dataset.tab === 'text') renderTranscript();
}));

// ---------- стиль ----------

const STYLE_FIELDS = [
  ['#s-subtitles', 'subtitles', 'check'], ['#s-font', 'font'], ['#s-size', 'fontSize', 'num'], ['#s-wpl', 'wordsPerLine', 'num'],
  ['#s-posy', 'posY', 'num'], ['#s-upper', 'uppercase', 'check'], ['#s-color', 'textColor'], ['#s-stroke', 'strokeColor'],
  ['#s-strokew', 'strokeWidth', 'num'], ['#s-hl', 'highlight', 'check'], ['#s-hlcolor', 'highlightColor'], ['#s-boxcolor', 'boxColor'],
  ['#s-kind', 'captionStyle'], ['#s-anim', 'animate'], ['#s-kw', 'keywords', 'check'], ['#s-kwcolor', 'keywordColor'],
  ['#s-emoji', 'emojis', 'check'], ['#s-tmode', 'titleMode'], ['#s-tsec', 'titleSeconds', 'num'],
  ['#s-tsize', 'titleSize', 'num'], ['#s-ty', 'titleY', 'num'], ['#s-tcolor', 'titleColor'], ['#s-tbg', 'titleBg'], ['#s-safe', 'safeZones', 'check'],
  ['#s-tupper', 'titleUpper', 'check'], ['#s-campaign', 'campaign'],
];
// Поля, которые меняют только «тонкая настройка» — после правки шаблон считается изменённым.
const PRESET_KEYS = new Set(Object.keys(R.PRESETS.classic));

function bindStyleForm() {
  const st = style();
  for (const [sel, key, kind] of STYLE_FIELDS) {
    const el = $(sel);
    if (kind === 'check') el.checked = Boolean(st[key]);
    else el.value = st[key];
    el.oninput = el.onchange = () => {
      st[key] = kind === 'check' ? el.checked : kind === 'num' ? Number(el.value) : el.value;
      if (PRESET_KEYS.has(key)) st.preset = null;
      groupsCache.key = '';
      renderPresets();
      scheduleSave();
    };
  }
  renderPresets();
}

const PRESET_NAMES = () => ({ stream: tr('Стрим'), classic: tr('Классика'), karaoke: tr('Караоке'), minimal: tr('Минимал'), neon: tr('Неон'), podcast: tr('Подкаст'), pulse: tr('Пульс') });
const sampleWords = () => tr('Как заработать первый миллион').split(' ');

// Миниатюра шаблона: те же функции отрисовки, что и в превью/экспорте.
// Рисуем обычный кадр 9:16 и показываем его середину.
const thumbFrame = document.createElement('canvas');
thumbFrame.width = 216;
thumbFrame.height = 384;
function presetThumb(canvasEl, preset) {
  const f = thumbFrame.getContext('2d');
  const W = 216;
  const H = 384;
  const g = f.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#41507a');
  g.addColorStop(1, '#171a24');
  f.fillStyle = g;
  f.fillRect(0, 0, W, H);
  const st = { ...style(), ...preset, posY: 0.55, emojis: true, keywords: true };
  const sample = sampleWords();
  const words = sample.map((t, i) => ({ t, s: i * 0.3, e: i * 0.3 + 0.28 }));
  const kw = R.normWord(sample[sample.length - 1]);
  const groups = R.captionGroups(words, { ...st, wordsPerLine: 4 });
  const clip = { keywords: [kw], emojis: [{ word: kw, emoji: '💰' }], mode: 'crop' };
  R.drawOverlay(f, W, H, { clip, groups, style: st, state: { gi: 0, wi: 3, titleOn: false, t: 9 } });
  canvasEl.width = 270;
  canvasEl.height = 300;
  canvasEl.getContext('2d').drawImage(thumbFrame, 0, 72, 216, 240, 0, 0, 270, 300);
}

async function renderPresets() {
  const st = style();
  const el = $('#presets');
  el.innerHTML = '';
  for (const [key, preset] of Object.entries(R.PRESETS)) {
    const b = document.createElement('button');
    b.className = 'preset' + (st.preset === key ? ' on' : '');
    b.innerHTML = `<canvas></canvas><span>${PRESET_NAMES()[key]}</span>`;
    presetThumb($('canvas', b), preset);
    b.onclick = () => applyPreset({ ...preset, preset: key });
    el.appendChild(b);
  }
  const mine = state.settings?.customStyles || [];
  const my = $('#my-presets');
  my.innerHTML = '';
  mine.forEach((item, i) => {
    const b = document.createElement('button');
    b.className = 'preset' + (st.preset === 'my:' + item.name ? ' on' : '');
    b.innerHTML = `<canvas></canvas><span>${esc(item.name)}</span><button class="del" title="${tr('Удалить шаблон')}">✕</button>`;
    presetThumb($('canvas', b), item.style);
    b.onclick = (e) => {
      if (e.target.closest('.del')) return;
      applyPreset({ ...item.style, preset: 'my:' + item.name });
    };
    $('.del', b).onclick = async () => {
      const list = mine.filter((_, j) => j !== i);
      state.settings = await api.setSettings({ customStyles: list });
      renderPresets();
    };
    my.appendChild(b);
  });
}

function applyPreset(values) {
  Object.assign(style(), values);
  groupsCache.key = '';
  bindStyleForm();
  scheduleSave();
}

$('#s-preset-save').onclick = async () => {
  const name = $('#s-preset-name').value.trim();
  if (!name) return toast(tr('Введите название шаблона'), 'err');
  const st = style();
  const picked = {};
  for (const k of [...PRESET_KEYS, 'boxColor', 'keywords', 'emojis', 'titleColor', 'titleBg', 'titleSize']) picked[k] = st[k];
  const list = [...(state.settings.customStyles || []).filter((x) => x.name !== name), { name, style: picked }];
  state.settings = await api.setSettings({ customStyles: list });
  st.preset = 'my:' + name;
  $('#s-preset-name').value = '';
  renderPresets();
  scheduleSave();
  toast(tr('Шаблон сохранён'), 'ok');
};

// ---------- транскрипт ----------

// ---- редактор субтитров: строка = группа слов, как она показывается на экране ----
function renderSubs() {
  const c = curClip();
  const el = $('#sub-list');
  if (!el) return;
  if (!c || !state.project.words) {
    el.innerHTML = '';
    return;
  }
  // поле, которое сейчас редактируют, не перерисовываем
  if (el.contains(document.activeElement)) return;
  const groups = getGroups(c);
  el.innerHTML = groups.length
    ? groups
        .map((g, gi) => (g.words[0].h ? '' : `<div class="sub-row" data-g="${gi}"><span class="sub-t">${fmtTime(g.start)}</span><input type="text" value="${esc(g.words.map((w) => w.t).join(' '))}" data-orig="${esc(g.words.map((w) => w.t).join(' '))}"></div>`))
        .join('')
    : `<span class="muted small">${esc(tr('В этом отрезке нет речи'))}</span>`;
  for (const row of $$('.sub-row', el)) {
    const g = groups[Number(row.dataset.g)];
    const inp = $('input', row);
    inp.onfocus = () => {
      video.pause();
      seek(state.project.words[g.words[0].i].s + 0.01);
    };
    inp.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        inp.blur();
        const next = row.nextElementSibling && $('input', row.nextElementSibling);
        if (next) next.focus();
      } else if (e.key === 'Escape') {
        inp.value = inp.dataset.orig;
        inp.blur();
      }
    };
    inp.onchange = () => applySubEdit(g, inp.value);
  }
}
// Новый текст строки → слова транскрипта. Число слов в транскрипте не меняется (на их номера опираются
// вырезанные слова клипов): лишние слова дописываются к соседним, недостающие становятся пустыми
// (пропадают из субтитров, звук остаётся). Время показа строки на экране не меняется.
function applySubEdit(g, text) {
  const W = state.project.words;
  const idx = g.words.map((w) => w.i);
  const toks = String(text || '').trim().split(/\s+/).filter(Boolean);
  const n = idx.length;
  const parts = [];
  if (toks.length <= n) for (let k = 0; k < n; k++) parts.push(toks[k] || '');
  else {
    // токенов больше, чем слов: делим поровну, по порядку
    let pos = 0;
    for (let k = 0; k < n; k++) {
      const take = Math.round(((k + 1) * toks.length) / n) - pos;
      parts.push(toks.slice(pos, pos + take).join(' '));
      pos += take;
    }
  }
  let changed = false;
  idx.forEach((wi, k) => {
    if (W[wi].t !== parts[k]) {
      W[wi].t = parts[k];
      changed = true;
    }
  });
  if (!changed) return;
  state.wordsVersion = (state.wordsVersion || 0) + 1;
  groupsCache.key = '';
  // старые файлы клипов с этими словами больше не совпадают с субтитрами
  const a = W[idx[0]].s;
  const b = W[idx[n - 1]].e;
  for (const c of state.project.clips) if (c.exportedPath && c.start < b && c.end > a) c.exportedPath = null;
  changeVersion++;
  kickFrame();
  renderClipList();
  if (curClip()) fillPublish(curClip());
  api.saveProject(state.project.dir, { words: W, clips: state.project.clips }).catch((er) => toast(er.message, 'err'));
  renderTranscript();
  toast(tr('Субтитр исправлен'), 'ok');
}

// Распознать речь заново: очищенный звук + подсказка (название видео, словарь профиля, кампания)
async function retranscribe() {
  const p = state.project;
  if (!p) return;
  if (!confirm(tr('Распознать речь заново? Текст субтитров заменится новым, ваши правки в субтитрах и вырезанные вручную слова сбросятся. Длится примерно как первое распознавание.'))) return;
  await flushSave();
  const btn = $('#btn-retranscribe');
  btn.disabled = true;
  try {
    const r = await Tasks.run(tr('Распознавание речи «{n}»', { n: p.name }), () => api.retranscribe(p.dir), {
      key: 'proc:' + p.dir,
      stallMs: 8 * 60000,
      kill: () => api.cancelProject(p.dir),
      cancel: () => api.cancelProject(p.dir),
    });
    if (state.project !== p) return;
    p.words = r.words;
    for (const c of p.clips) {
      const fresh = r.clips.find((x) => x.id === c.id);
      if (fresh) delete c.wordCuts;
    }
    state.wordsVersion = (state.wordsVersion || 0) + 1;
    groupsCache.key = '';
    changeVersion++;
    kickFrame();
    renderTranscript();
    toast(tr('Речь распознана заново: слов — {n}.', { n: r.words.length }), 'ok');
  } catch (e) {
    if (!e.reported && !e.cancelled) toast(e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}
$('#btn-retranscribe').onclick = retranscribe;

// Исправить ослышки (Claude): только явные ошибки распознавания, по номерам слов — тайминги не меняются.
// Можно вернуть как было (последние исправления помним до закрытия проекта).
let fixUndo = null;
async function fixTranscriptAI(scope) {
  const p = state.project;
  const c = curClip();
  if (!p || (scope === 'clip' && !c)) return;
  await flushSave();
  const before = p.words.map((w) => w.t);
  const btns = [$('#btn-fix-clip'), $('#btn-fix-all')];
  btns.forEach((b) => (b.disabled = true));
  $('#fix-result').textContent = '';
  try {
    const r = await Tasks.run(
      scope === 'clip' ? tr('Исправление ослышек: «{t}»', { t: c.title || '' }) : tr('Исправление ослышек: все клипы ({n})', { n: p.clips.length }),
      () => api.fixTranscript(p.dir, scope, c && c.id),
      { key: 'fix:' + p.dir, est: scope === 'clip' ? 30 : 30 + p.clips.length * 8, stallMs: 6 * 60000, kill: () => api.cancelKey('ai:' + p.dir), cancel: () => api.cancelKey('ai:' + p.dir) }
    );
    if (state.project !== p) return;
    if (!r.fixes.length) {
      $('#fix-result').textContent = tr('Проверено слов: {n}. Ослышек не найдено.', { n: r.checked });
      toast(tr('Ослышек не найдено'), 'ok');
      return;
    }
    fixUndo = { dir: p.dir, before };
    p.words = r.words;
    // файлы клипов с исправленными словами больше не совпадают с субтитрами
    for (const f of r.fixes) {
      const w = p.words[f.i];
      for (const cl of p.clips) if (cl.exportedPath && w && w.e > cl.start && w.s < cl.end) cl.exportedPath = null;
    }
    state.wordsVersion = (state.wordsVersion || 0) + 1;
    groupsCache.key = '';
    changeVersion++;
    kickFrame();
    renderTranscript();
    renderClipList();
    scheduleSave();
    const ex = r.fixes.slice(0, 6).map((f) => `«${f.from}» → «${f.t || '∅'}»`).join(', ');
    $('#fix-result').innerHTML = `${esc(tr('Исправлено слов: {n} из {m}.', { n: r.fixes.length, m: r.checked }))} ${esc(ex)}${r.fixes.length > 6 ? ' …' : ''} <button id="fix-undo" class="ghost tiny">${esc(tr('Вернуть как было'))}</button>`;
    $('#fix-undo').onclick = undoFixes;
    toast(tr('Исправлено ослышек: {n}', { n: r.fixes.length }), 'ok', { label: tr('Вернуть как было'), fn: undoFixes });
  } catch (e) {
    if (!e.reported && !e.cancelled) toast(e.message, 'err');
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}
function undoFixes() {
  const p = state.project;
  if (!fixUndo || !p || fixUndo.dir !== p.dir) return;
  fixUndo.before.forEach((t, i) => {
    if (p.words[i]) p.words[i].t = t;
  });
  fixUndo = null;
  state.wordsVersion = (state.wordsVersion || 0) + 1;
  groupsCache.key = '';
  changeVersion++;
  kickFrame();
  renderTranscript();
  api.saveProject(p.dir, { words: p.words, clips: p.clips }).catch((er) => toast(er.message, 'err'));
  $('#fix-result').textContent = tr('Исправления отменены — текст как был.');
}
$('#btn-fix-clip').onclick = () => fixTranscriptAI('clip');
$('#btn-fix-all').onclick = () => fixTranscriptAI('clips');

function renderTranscript() {
  renderSubs();
  const c = curClip();
  const el = $('#transcript');
  if (!c) { el.innerHTML = ''; return; }
  const words = state.project.words;
  const html = [];
  const tl = getTimeline(c);
  words.forEach((w, i) => {
    if (w.e <= c.start || w.s >= c.end) return;
    const kw = (c.keywords || []).includes(R.normWord(w.t));
    html.push(`<span data-i="${i}" class="${tl.cut.has(i) ? 'cut' : ''}${kw ? ' kw' : ''}${w.t ? '' : ' gone'}">${w.t ? esc(w.t) : '·'}</span>`);
  });
  el.innerHTML = html.join(' ') || `<span class="muted">${tr('В этом отрезке нет речи')}</span>`;
}
$('#transcript').addEventListener('click', (e) => {
  const sp = e.target.closest('span[data-i]');
  if (!sp || sp.isContentEditable) return;
  if (e.shiftKey) {
    // ⇧-клик: отметить слово ключевым или снять отметку
    const c = curClip();
    const n = R.normWord(state.project.words[Number(sp.dataset.i)].t);
    const set = new Set(c.keywords || []);
    if (set.has(n)) set.delete(n);
    else set.add(n);
    updateClip({ keywords: [...set] });
    renderTranscript();
    return;
  }
  if (e.altKey) {
    // ⌥-клик: вырезать слово или вернуть его
    const c = curClip();
    const i = Number(sp.dataset.i);
    const isCut = getTimeline(c).cut.has(i);
    const wordCuts = { ...(c.wordCuts || {}), [i]: isCut ? 'keep' : 'cut' };
    updateClip({ wordCuts, cutPauses: true }, { form: true });
    renderTranscript();
    return;
  }
  seek(state.project.words[Number(sp.dataset.i)].s);
});
$('#transcript').addEventListener('dblclick', (e) => {
  const sp = e.target.closest('span[data-i]');
  if (!sp) return;
  sp.contentEditable = 'true';
  sp.focus();
  document.getSelection().selectAllChildren(sp);
  const finish = (commit) => {
    sp.contentEditable = 'false';
    const i = Number(sp.dataset.i);
    const w = state.project.words[i];
    const v = sp.textContent.trim();
    if (commit && v && v !== w.t) {
      w.t = v;
      state.wordsVersion = (state.wordsVersion || 0) + 1;
      changeVersion++;
      kickFrame();
      api.saveProject(state.project.dir, { words: state.project.words }).catch((er) => toast(er.message, 'err'));
    } else sp.textContent = w.t;
  };
  sp.onkeydown = (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); sp.blur(); }
    if (ev.key === 'Escape') { sp.textContent = state.project.words[Number(sp.dataset.i)].t; sp.blur(); }
    ev.stopPropagation();
  };
  sp.onblur = () => finish(true);
});

// ---------- плеер и таймлайн ----------

$('#btn-play').onclick = togglePlay;
function togglePlay() {
  const c = curClip();
  if (!c) return;
  if (video.paused) {
    const tl = getTimeline(c);
    const atStart = video.currentTime < c.start - 0.05 || video.currentTime >= c.end - 0.05 || video.currentTime <= tl.bodySegs[0][0] + 0.05;
    if (hookPlay.active && hookPlay.clipId === c.id) {
      // продолжаем хук с того места, где поставили на паузу
    } else if (atStart) playFromStart(c, tl);
    video.play().catch(() => {});
  } else video.pause();
}
function playFromStart(c, tl) {
  if (tl.hookSegs.length) {
    video.currentTime = tl.hookSegs[0][0];
    hookPlay.active = true;
    hookPlay.clipId = c.id;
  } else seek(c.start);
}
// время в готовом клипе для текущего кадра превью
function outTime(c, tl) {
  if (hookPlay.active && hookPlay.clipId === c.id) {
    const h = tl.hookToOut(video.currentTime);
    if (h != null) return h;
  }
  return tl.toOut(video.currentTime, true);
}
video.addEventListener('play', () => ($('#btn-play').textContent = '❚❚'));
video.addEventListener('pause', () => ($('#btn-play').textContent = '▶︎'));
video.addEventListener('error', () => {
  if (state.project) toast(tr('Не удаётся воспроизвести исходник в превью (кодек не поддерживается). Экспорт при этом работает.'), 'err');
});

function tlWindow(c) {
  const dur = state.project.duration;
  const pad = Math.max(5, (c.end - c.start) * 0.35);
  const from = Math.max(0, c.start - pad);
  const to = Math.min(dur, c.end + pad);
  return { from, to };
}

const tlCanvas = $('#tl-canvas');
let tlKey = '';
function drawTimelineCanvas(c, from, to) {
  const r = tlCanvas.getBoundingClientRect();
  const W = Math.round(r.width * devicePixelRatio);
  const H = Math.round(r.height * devicePixelRatio);
  const tl = getTimeline(c);
  const key = `${W}x${H}|${from}|${to}|${tlCache.key}|${state.wordsVersion || 0}`;
  if (key === tlKey || !W) return;
  tlKey = key;
  tlCanvas.width = W;
  tlCanvas.height = H;
  const x = tlCanvas.getContext('2d');
  const p = state.project;
  const span = to - from || 1;
  const X = (t) => ((t - from) / span) * W;
  x.clearRect(0, 0, W, H);
  // волна громкости
  const peaks = p.peaks;
  if (peaks && peaks.length) {
    const mid = H * 0.58;
    x.fillStyle = 'rgba(160,170,190,0.55)';
    for (let px = 0; px < W; px++) {
      const a = Math.floor((from + (px / W) * span) * 50);
      const b = Math.max(a + 1, Math.floor((from + ((px + 1) / W) * span) * 50));
      let m = 0;
      for (let i = a; i < b && i < peaks.length; i++) if (peaks[i] > m) m = peaks[i];
      const h = (m / 255) * H * 0.4;
      x.fillRect(px, mid - h, 1, h * 2);
    }
  }
  // вырезанные паузы и слова — штриховка
  if (c.cutPauses) {
    x.fillStyle = 'rgba(0,0,0,0.55)';
    let prev = c.start;
    for (const [a, b] of tl.bodySegs) {
      if (a > prev) x.fillRect(X(prev), 0, X(a) - X(prev), H);
      prev = b;
    }
    if (c.end > prev) x.fillRect(X(prev), 0, X(c.end) - X(prev), H);
  }
  // хук из пика — оранжевая полоса снизу: этот кусок ещё раз звучит в начале клипа
  if (tl.hookSegs.length) {
    x.fillStyle = 'rgba(255,149,0,0.9)';
    for (const [a, b] of tl.hookSegs) x.fillRect(X(a), H - 5 * devicePixelRatio, Math.max(1, X(b) - X(a)), 5 * devicePixelRatio);
  }
  // слова над волной
  x.font = `${Math.round(10 * devicePixelRatio)}px -apple-system, sans-serif`;
  x.textBaseline = 'top';
  let lastRight = -Infinity;
  for (let i = 0; i < p.words.length; i++) {
    const w = p.words[i];
    if (w.e < from || w.s > to) continue;
    const px = X(w.s);
    x.fillStyle = 'rgba(255,255,255,0.12)';
    x.fillRect(px, H * 0.22, 1, H * 0.78);
    const tw = x.measureText(w.t).width;
    if (px > lastRight + 4 * devicePixelRatio) {
      x.fillStyle = tl.cut.has(i) ? 'rgba(255,120,120,0.7)' : 'rgba(230,235,245,0.85)';
      x.fillText(w.t, px + 2, 3 * devicePixelRatio);
      lastRight = px + tw + 2;
    }
  }
}

function drawTimeline() {
  const c = curClip();
  if (!c) return;
  const { from, to } = tlWindow(c);
  const span = to - from || 1;
  drawTimelineCanvas(c, from, to);
  const reg = $('.tl-region');
  reg.style.left = ((c.start - from) / span) * 100 + '%';
  reg.style.width = ((c.end - c.start) / span) * 100 + '%';
  $('.tl-playhead').style.left = ((video.currentTime - from) / span) * 100 + '%';
  $('#tl-from').textContent = fmtTime(from, false);
  $('#tl-to').textContent = fmtTime(to, false);
}

(function bindTimeline() {
  const track = $('.tl-track');
  let drag = null;
  const timeAt = (clientX, win) => {
    const r = track.getBoundingClientRect();
    return win.from + ((clientX - r.left) / r.width) * (win.to - win.from);
  };
  track.addEventListener('pointerdown', (e) => {
    const c = curClip();
    if (!c) return;
    const win = tlWindow(c); // фиксируем окно на время перетаскивания
    if (e.target.classList.contains('tl-handle')) {
      drag = { side: e.target.classList.contains('left') ? 'start' : 'end', win };
      track.setPointerCapture(e.pointerId);
    } else {
      seek(timeAt(e.clientX, win));
    }
  });
  // прилипание края клипа к началу/концу ближайшего слова (в пределах 8 пикселей)
  const snapTime = (t, side, win, alt) => {
    if (alt) return t;
    const r = track.getBoundingClientRect();
    const tol = (8 / r.width) * (win.to - win.from);
    let best = t;
    let bestD = tol;
    for (const w of state.project.words) {
      if (w.e < win.from || w.s > win.to) continue;
      const cand = side === 'start' ? Math.max(0, w.s - 0.08) : w.e + 0.15;
      const d = Math.abs(cand - t);
      if (d < bestD) { bestD = d; best = cand; }
    }
    return best;
  };
  track.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const c = curClip();
    const t = snapTime(timeAt(e.clientX, drag.win), drag.side, drag.win, e.altKey);
    if (drag.side === 'start') c.start = Math.max(0, Math.min(t, c.end - 0.5));
    else c.end = Math.min(state.project.duration, Math.max(t, c.start + 0.5));
    seek(drag.side === 'start' ? c.start : c.end);
  });
  track.addEventListener('pointerup', () => {
    if (!drag) return;
    drag = null;
    const c = curClip();
    setBounds(c.start, c.end);
  });
})();

let lastDrawKey = '';
let overlayBoxes = { title: null, caption: null };
let drag = null;

// ---------- перетаскивание на превью ----------
// Субтитры и заголовок — двигаются по вертикали. Видео — двигается окно кадра
// (в «Вручную» и «Размытый фон»; в «Стрим» — отдельно вебка и игра). Колесо — масштаб.
function canvasPoint(e) {
  const r = canvas.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * canvas.width, y: ((e.clientY - r.top) / r.height) * canvas.height, r };
}
const inBox = (b, pt) => b && pt.x >= b.x && pt.x <= b.x + b.w && pt.y >= b.y && pt.y <= b.y + b.h;
function hitTest(pt) {
  const c = curClip();
  if (!c) return null;
  const st = style();
  if (c.showTitle !== false && inBox(overlayBoxes.title, pt)) return 'title';
  if (st.subtitles && inBox(overlayBoxes.caption, pt)) return 'caption';
  // в полосе «Игры снизу» двигать нечего
  if (ClipTracking.hasFiller(c) && pt.y / canvas.height >= ClipTracking.podHeight(c) / ClipLayout.OUT_H) return null;
  if (c.mode === 'crop' || c.mode === 'blur') return 'pan';
  if (c.mode === 'stream') return 'pan';
  return null;
}
function streamPart(c, ptY) {
  const L = ClipLayout.compute(state.project.width, state.project.height, c, 0);
  const y = (ptY / canvas.height) * ClipLayout.OUT_H;
  return y >= L.camY0 && y < L.camY0 + L.ch ? 'cam' : 'game';
}
canvas.addEventListener('pointermove', (e) => {
  if (drag) return;
  const k = hitTest(canvasPoint(e));
  canvas.classList.toggle('ns', k === 'title' || k === 'caption');
  canvas.classList.toggle('grab', k === 'pan');
});
canvas.addEventListener('pointerdown', (e) => {
  const c = curClip();
  if (!c || e.button !== 0) return;
  const pt = canvasPoint(e);
  const kind = hitTest(pt);
  if (!kind) return;
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  const pos = R.overlayPos(c, style(), state.project);
  drag = {
    kind,
    x0: pt.x,
    y0: pt.y,
    capY: pos.capY,
    titleY: pos.titleY,
    part: c.mode === 'stream' ? streamPart(c, pt.y) : null,
    clip: { cropX: c.cropX ?? 0.5, cropY: c.cropY ?? 0.5, stream: { ...ClipLayout.STREAM_DEFAULTS, ...(c.stream || {}) } },
  };
  canvas.classList.add('dragging');
});
canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const c = curClip();
  const p = state.project;
  const pt = canvasPoint(e);
  const kx = ClipLayout.OUT_W / canvas.width;
  const dx = (pt.x - drag.x0) * kx; // смещение в пикселях готового кадра 1080×1920
  const dy = (pt.y - drag.y0) * kx;
  const cl = (v) => Math.max(0, Math.min(1, v));
  if (drag.kind === 'caption') updateClip({ capY: +Math.max(0.08, Math.min(0.94, drag.capY + dy / ClipLayout.OUT_H)).toFixed(4) });
  else if (drag.kind === 'title') updateClip({ titleY: +Math.max(0.05, Math.min(0.94, drag.titleY + dy / ClipLayout.OUT_H)).toFixed(4) });
  else if (c.mode === 'crop') {
    const L = ClipLayout.cropRect(p.width, p.height, c.zoom || 1, 0.5, 0.5, ClipTracking.podAspect(c));
    const kSrc = L.sw / ClipLayout.OUT_W; // пикселей исходника на пиксель кадра
    updateClip({
      cropX: p.width > L.sw ? cl(drag.clip.cropX - (dx * kSrc) / (p.width - L.sw)) : 0.5,
      cropY: p.height > L.sh ? cl(drag.clip.cropY - (dy * kSrc) / (p.height - L.sh)) : 0.5,
    });
  } else if (c.mode === 'blur') {
    const L = ClipLayout.compute(p.width, p.height, { ...c, cropX: 0.5, cropY: 0.5 }, 0);
    const fx = ClipLayout.OUT_W - L.fw;
    const fy = L.podH - L.fh;
    updateClip({ cropX: fx ? cl(drag.clip.cropX + dx / fx) : 0.5, cropY: fy ? cl(drag.clip.cropY + dy / fy) : 0.5 });
  } else if (c.mode === 'stream') {
    const s0 = drag.clip.stream;
    const L = ClipLayout.compute(p.width, p.height, { ...c, stream: s0 }, 0);
    if (drag.part === 'cam') {
      const kSrc = L.cam.sw / ClipLayout.OUT_W;
      patchStream({ camX: cl(s0.camX - (dx * kSrc) / p.width), camY: cl(s0.camY - (dy * kSrc) / p.height) });
    } else {
      const fx = ClipLayout.OUT_W - L.game.dw;
      const fy = L.gh - L.game.dh;
      patchStream({ gameX: fx ? cl(s0.gameX + dx / fx) : 0.5, gameY: fy ? cl(s0.gameY + dy / fy) : 0.5 });
    }
  }
});
const endDrag = () => {
  if (!drag) return;
  drag = null;
  canvas.classList.remove('dragging');
  changeVersion++;
  kickFrame();
  fillClipForm();
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('wheel', (e) => {
  const c = curClip();
  if (!c || !['crop', 'blur', 'stream'].includes(c.mode)) return;
  e.preventDefault();
  const f = Math.exp(-e.deltaY * 0.002);
  if (c.mode === 'stream') {
    const s0 = { ...ClipLayout.STREAM_DEFAULTS, ...(c.stream || {}) };
    if (streamPart(c, canvasPoint(e).y) === 'cam') patchStream({ camZoom: +Math.max(1, Math.min(10, s0.camZoom * f)).toFixed(3) });
    else {
      const cur = ClipLayout.compute(state.project.width, state.project.height, c, 0).game.dw / ClipLayout.OUT_W;
      patchStream({ gameZoom: +Math.max(1, Math.min(3, cur * f)).toFixed(3) });
    }
  } else updateClip({ zoom: +Math.max(1, Math.min(3, (c.zoom || 1) * f)).toFixed(3) });
  clearTimeout(canvas._wheelT);
  canvas._wheelT = setTimeout(fillClipForm, 150);
}, { passive: false });

// Превью рисуется только когда нужно: идёт видео, что-то тянут мышью или что-то поменялось.
// Раньше цикл крутился 60 раз в секунду всегда, даже на главном экране и на паузе, и грел процессор.
function kickFrame() {
  if (!frameReq) frameReq = requestAnimationFrame(frame);
}
function frame() {
  frameReq = 0;
  if (!$('#screen-editor').classList.contains('active') || !state.project) return;
  if (!video.paused || drag || bannerPlay.active) kickFrame();
  const c = curClip();
  const p = state.project;
  const W = canvas.width;
  const H = canvas.height;
  if (!c) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    return;
  }
  // перерисовываем, только если что-то изменилось (экономит процессор, в том числе во время экспорта)
  const withFiller = ClipTracking.hasFiller(c);
  const drawKey = `${video.currentTime}|${video.paused}|${video.readyState}|${changeVersion}|${W}x${H}|${c.id}|${bannerPlay.active ? performance.now() : ''}` +
    (withFiller ? `|${fillerVideo.currentTime}|${fillerVideo.readyState}` : '');
  if (drawKey === lastDrawKey) return;
  lastDrawKey = drawKey;
  const tl = getTimeline(c);
  checkBannerInsert(c, tl);
  if (hookPlay.active && (hookPlay.clipId !== c.id || !tl.hookSegs.length)) hookPlay.active = false;
  if (!video.paused && hookPlay.active) {
    // хук: его куски по порядку, потом — начало клипа
    const next = tl.hookNext(video.currentTime);
    if (next === null) {
      hookPlay.active = false;
      video.currentTime = tl.bodySegs[0][0];
    } else if (next > video.currentTime + 0.03) video.currentTime = next;
  } else if (!video.paused) {
    // перескакиваем вырезанные паузы, как в готовом клипе
    const next = tl.nextKept(video.currentTime);
    if (next === null || video.currentTime >= c.end) {
      if ($('#chk-loop').checked) playFromStart(c, tl);
      else { video.pause(); seek(c.end); }
    } else if (next > video.currentTime + 0.03) seek(next);
  }
  const srcT = video.currentTime - c.start;
  // кадр ещё не готов (перемотка) — оставляем прежний, иначе текст наложится на старую картинку
  if (video.readyState < 2) { lastDrawKey = ''; return; }
  const t = outTime(c, tl);
  if (withFiller) syncFiller(c, t);
  else if (!fillerVideo.paused) fillerVideo.pause();
  R.drawVideo(ctx, W, H, video, p, c, srcT, withFiller ? fillerVideo : null);
  const groups = getGroups(c);
  const st = style();
  overlayBoxes = { title: null, caption: null };
  if (srcT >= 0 && srcT <= c.end - c.start && !bannerPlay.active) {
    const ov = R.stateAt(groups, c, st, t, tl.duration);
    overlayBoxes = R.drawOverlay(ctx, W, H, { clip: c, groups, style: st, state: ov, project: p });
    // на паузе между фразами показываем ближайшую фразу полупрозрачной — чтобы было что перетаскивать
    if ((video.paused || drag) && ov.gi < 0 && st.subtitles && groups.length) {
      let gi = groups.findIndex((g) => g.start >= t);
      if (gi < 0) gi = groups.length - 1;
      ctx.save();
      ctx.globalAlpha = 0.45;
      overlayBoxes.caption = R.drawOverlay(ctx, W, H, { clip: c, groups, style: st, state: { gi, wi: -1, titleOn: false, t }, project: p }).caption;
      ctx.restore();
    }
  }
  if (drag && drag.kind !== 'pan') {
    const b = overlayBoxes[drag.kind];
    if (b) {
      ctx.save();
      ctx.strokeStyle = 'rgba(124,58,237,0.95)';
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 2;
      ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.restore();
    }
  }
  drawBanner(ctx, W, H, t, tl.duration);
  if (st.safeZones) R.drawSafeZones(ctx, W, H);
  $('#time').textContent = `${fmtTime(Math.max(0, t))} / ${fmtTime(tl.duration)}`;
  drawTimeline();
  highlightTranscript();
}
kickFrame();
for (const v of [video, fillerVideo]) for (const ev of ['play', 'pause', 'seeking', 'seeked', 'loadeddata', 'canplay', 'timeupdate', 'ratechange']) v.addEventListener(ev, kickFrame);
for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) canvas.addEventListener(ev, kickFrame, { passive: true });
window.addEventListener('resize', kickFrame);
// подстраховка на случай правки, о которой превью не узнало: дешёвая проверка дважды в секунду
setInterval(() => {
  if (!document.hidden && $('#screen-editor').classList.contains('active')) kickFrame();
}, 500);

let lastCur = null;
function highlightTranscript() {
  const t = video.currentTime;
  const words = state.project.words;
  let idx = -1;
  // бинарный поиск слова под курсором
  let lo = 0, hi = words.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].s <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (idx === lastCur) return;
  lastCur = idx;
  $$('#transcript span.cur').forEach((s) => s.classList.remove('cur'));
  const sp = $(`#transcript span[data-i="${idx}"]`);
  if (sp) sp.classList.add('cur');
}

// превью рисуем в разрешении, близком к экранному
new ResizeObserver(() => {
  const r = canvas.getBoundingClientRect();
  const h = Math.round(Math.min(1920, Math.max(480, r.height * devicePixelRatio)));
  const w = Math.round((h * 9) / 16);
  if (canvas.height !== h) { canvas.height = h; canvas.width = w; }
}).observe(canvas);

document.addEventListener('keydown', (e) => {
  if (e.key === '?' && $('#screen-editor').classList.contains('active') && !isEditable(document.activeElement)) {
    e.preventDefault();
    return showKeys();
  }
  if (e.key === 'Escape') $('#modal-keys').classList.add('hidden');
  if (!$('#screen-editor').classList.contains('active')) return;
  if (e.target.closest('input, textarea, select, [contenteditable=true]')) return;
  if (!$('#modal-settings').classList.contains('hidden') || !$('#modal-ai').classList.contains('hidden')) return;
  const c = curClip();
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowLeft') { e.preventDefault(); seek(video.currentTime - (e.shiftKey ? 0.1 : 1)); }
  else if (e.code === 'ArrowRight') { e.preventDefault(); seek(video.currentTime + (e.shiftKey ? 0.1 : 1)); }
  else if (e.code === 'KeyI' && c) setBounds(video.currentTime, c.end);
  else if (e.code === 'KeyO' && c) setBounds(c.start, video.currentTime);
});

$('#btn-back').onclick = () => {
  clearTimeout(saveTimer);
  pendingSave = null;
  const p = state.project;
  if (p) api.saveProject(p.dir, { clips: p.clips, style: p.style });
  video.pause();
  video.removeAttribute('src');
  video.load();
  state.project = null;
  show('home');
  if (profInfo) renderProfileBar();
  refreshHome();
};
$('#btn-open-folder').onclick = async () => {
  const d = await api.clipsDir(state.project.dir, state.project.style).catch(() => state.project.dir);
  api.openPath(d).catch(() => api.openPath(state.project.dir));
};

// ---------- экспорт ----------

// Очередь экспорта: по одному клипу, с прогрессом, оставшимся временем и отменой.
const exportQueue = { cancelled: false };
// ---------- проверка перед экспортом: субтитры не на лице ----------
// Переводим лица из исходника в координаты готового кадра и смотрим, не попадает ли на них строка субтитров.
function facesInFrame(c) {
  const p = state.project;
  const out = [];
  const ss = (p.faces || []).filter((s) => s.t >= c.start && s.t <= c.end);
  for (const s of ss) {
    const L = ClipLayout.compute(p.width, p.height, c, s.t - c.start);
    for (const f of s.f) {
      if (f[3] < 0.05) continue;
      const fx = f[0] * p.width, fy = f[1] * p.height, fw = f[2] * p.width, fh = f[3] * p.height;
      let r = null;
      if (L.mode === 'crop') {
        const ph = L.podH / ClipLayout.OUT_H; // с «Игрой снизу» подкаст занимает только верх кадра
        r = [(fx - L.sx) / L.sw, ((fy - L.sy) / L.sh) * ph, fw / L.sw, (fh / L.sh) * ph];
      }
      else if (L.mode === 'stream') {
        const cm = L.cam;
        const y0 = L.camY0 / ClipLayout.OUT_H, hh = L.ch / ClipLayout.OUT_H;
        r = [(fx - cm.sx) / cm.sw, y0 + ((fy - cm.sy) / cm.sh) * hh, fw / cm.sw, (fh / cm.sh) * hh];
      } else if (L.mode === 'blur') {
        r = [(L.fx + (fx / p.width) * L.fw) / ClipLayout.OUT_W, (L.fy + (fy / p.height) * L.fh) / ClipLayout.OUT_H, (fw / p.width) * L.fw / ClipLayout.OUT_W, (fh / p.height) * L.fh / ClipLayout.OUT_H];
      } else if (L.mode === 'split') {
        for (const [win, y0] of [[L.top, 0], [L.bottom, 0.5]]) {
          const q = [(fx - win.sx) / win.sw, y0 + ((fy - win.sy) / win.sh) * 0.5, fw / win.sw, (fh / win.sh) * 0.5];
          if (q[0] + q[2] > 0 && q[0] < 1 && q[1] >= y0 - q[3] / 2 && q[1] + q[3] <= y0 + 0.5 + q[3] / 2) out.push(q);
        }
        continue;
      }
      // лицо должно быть в кадре (а в «Стриме» — внутри окна вебки)
      if (!r || r[0] + r[2] < 0.05 || r[0] > 0.95) continue;
      if (L.mode === 'stream') {
        const y0 = L.camY0 / ClipLayout.OUT_H, hh = L.ch / ClipLayout.OUT_H;
        if (r[1] + r[3] / 2 < y0 || r[1] + r[3] / 2 > y0 + hh) continue;
      } else if (r[1] + r[3] < 0 || r[1] > 1) continue;
      out.push(r);
    }
  }
  return { boxes: out, samples: ss.length };
}
async function captionsOffFace(c) {
  const p = state.project;
  const st = style();
  if (!st.subtitles) return null;
  try {
    const r = await api.ensureFaces(p.dir, c.start, c.end);
    p.faces = r.samples;
    p.camBoxes = r.boxes;
  } catch {}
  const { boxes, samples } = facesInFrame(c);
  if (!samples || !boxes.length) return null;
  const half = st.fontSize * 0.75; // половина высоты строки в долях кадра
  const hits = (y) => boxes.filter((b) => y + half > b[1] && y - half < b[1] + b[3]).length / samples;
  const pos = R.overlayPos(c, st, p);
  if (hits(pos.capY) < 0.15) return null;
  // ищем ближайшее свободное место: сначала ниже лица, потом выше
  let best = null;
  for (let d = 0.01; d < 0.6 && best == null; d += 0.01) {
    for (const y of [pos.capY + d, pos.capY - d]) {
      if (y < 0.12 || y > 0.76) continue;
      if (hits(y) < 0.05) { best = y; break; }
    }
  }
  if (best == null) return null;
  c.capY = +best.toFixed(3);
  return tr('субтитры заходили на лицо — перенёс с {a}% на {b}% высоты', { a: Math.round(pos.capY * 100), b: Math.round(best * 100) });
}

const exportReport = { rows: [], seconds: 0 };
function showReport() {
  const rows = exportReport.rows;
  if (!rows.length) return;
  const head = [tr('№'), tr('Файл'), tr('Время в стриме'), tr('Длина'), tr('Оценка'), tr('Хук'), tr('Проверка')];
  $('#report-table').innerHTML =
    `<tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>` +
    rows.map((r) => {
      const notes = [...r.fixed.map((x) => '✓ ' + x), ...r.issues.map((x) => '⚠ ' + x)];
      return `<tr><td>${r.n}</td><td>${esc(r.file)}</td><td>${esc(r.at)}</td><td>${esc(r.len)}</td><td>${esc(r.score)}</td><td>${esc(r.hook)}</td><td class="${r.issues.length ? 'warn' : 'ok'}">${notes.length ? notes.map(esc).join('<br>') : esc(tr('всё в порядке'))}</td></tr>`;
    }).join('');
  $('#report-sum').textContent = tr('Клипов: {n} · заняло {t}', { n: rows.length, t: fmtTime(exportReport.seconds, false) });
  $('#modal-report').classList.remove('hidden');
}
function reportMarkdown() {
  const rows = exportReport.rows;
  const head = [tr('№'), tr('Файл'), tr('Время в стриме'), tr('Длина'), tr('Оценка'), tr('Хук'), tr('Проверка')];
  const md = [`# ${tr('Отчёт')}: ${state.project.name}`, '', `| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`];
  for (const r of rows) {
    const notes = [...r.fixed.map((x) => '✓ ' + x), ...r.issues.map((x) => '⚠ ' + x)].join('<br>') || tr('всё в порядке');
    md.push(`| ${r.n} | ${r.file} | ${r.at} | ${r.len} | ${r.score} | ${r.hook.replace(/\|/g, '/')} | ${notes.replace(/\|/g, '/')} |`);
  }
  md.push('', tr('Заняло: {t}', { t: fmtTime(exportReport.seconds, false) }));
  return md.join('\n');
}
$('#report-close').onclick = () => $('#modal-report').classList.add('hidden');
$('#report-folder').onclick = () => $('#btn-open-folder').onclick();

async function exportClips(clips) {
  if (state.exporting || !clips.length) return;
  state.exporting = true;
  exportQueue.cancelled = false;
  updateExportButton();
  $('#btn-export-one').disabled = true;
  const p = state.project;
  const ids = clips.map((c) => c.id);
  const lens = clips.map((c) => getTimeline(c).duration);
  const total = lens.reduce((a, b) => a + b, 0);
  let doneSec = 0;
  let curIdx = 0;
  let curPct = 0;
  const t0 = performance.now();
  let done = 0;
  let lastPath = null;
  exportReport.rows = [];
  const bar = $('#export-bar');
  bar.classList.remove('hidden');
  const paint = () => {
    const processed = doneSec + (lens[curIdx] || 0) * (curPct / 100);
    const el = (performance.now() - t0) / 1000;
    const pct = total ? (processed / total) * 100 : 0;
    $('#eb-bar').style.width = pct + '%';
    let eta = '';
    if (processed > 1 && el > 2) {
      const left = Math.max(0, ((total - processed) * el) / processed);
      eta = tr(' · осталось ~{t}', { t: fmtTime(left, false) });
    }
    $('#eb-meta').textContent = tr('Клип {i} из {n} · {p}%{eta}', { i: Math.min(curIdx + 1, clips.length), n: clips.length, p: Math.round(pct), eta });
    task.update(pct, tr('Клип {i} из {n}', { i: Math.min(curIdx + 1, clips.length), n: clips.length }) + eta);
    api.setExportProgress(pct);
  };
  const task = Tasks.start(clips.length > 1 ? tr('Экспорт клипов: {n}', { n: clips.length }) : tr('Экспорт клипа'), { key: 'export:' + p.dir, cancel: () => $('#eb-cancel').click() });
  let lastExportTick = Date.now();
  const off = api.onExportProgress(({ clipId, pct }) => {
    lastExportTick = Date.now();
    curPct = pct;
    const row = $(`.clip[data-id="${clipId}"] .c-prog`);
    if (row) { row.classList.remove('hidden'); $('i', row).style.width = pct + '%'; }
    paint();
  });
  try {
    // Конвейер: пока ffmpeg кодирует клип, программа уже рисует субтитры следующего (1–5 с на клип).
    // Если следующий клип успели поправить, его субтитры рисуются заново — в файл всегда идёт текущее.
    const overlaySig = (c) =>
      JSON.stringify([{ ...c, exportedPath: 0, posted: 0, plan: 0, targets: 0, selected: 0, ttId: 0 }, p.style, p.bannerZone || null, campaignKey(), (p.words || []).filter((w) => w.s < c.end + 1 && w.e > c.start - 1)]);
    const prepare = async (id) => {
      const c = id && p.clips.find((x) => x.id === id);
      if (!c) return null;
      const fix = await captionsOffFace(c);
      if (fix) groupsCache.key = '';
      const sig = overlaySig(c);
      const frames = await R.renderOverlayFrames(c, p.words, p.style, p);
      return { id, fix, sig, frames: await withBannerGap(frames, insertsFor(getTimeline(c).duration)) };
    };
    let prep = prepare(ids[0]).catch(() => null);
    for (curIdx = 0; curIdx < ids.length; curIdx++) {
      if (exportQueue.cancelled) break;
      // клип берём заново по id: его могли поправить (или отменить правку), пока шёл экспорт
      const c = p.clips.find((x) => x.id === ids[curIdx]);
      let ready = await prep;
      if (!c) {
        prep = prepare(ids[curIdx + 1]).catch(() => null);
        continue;
      }
      curPct = 0;
      $('#eb-title').textContent = c.title || tr('Без названия');
      paint();
      if (!ready || ready.id !== c.id || ready.sig !== overlaySig(c)) {
        const again = await prepare(c.id);
        ready = { ...again, fix: again.fix || (ready && ready.id === c.id ? ready.fix : null) };
      }
      const fixed = ready.fix ? [ready.fix] : [];
      const frames = ready.frames;
      if (exportQueue.cancelled) break;
      prep = prepare(ids[curIdx + 1]).catch(() => null);
      // сбой ffmpeg или зависание (3 минуты без прогресса) — ещё раз, до 3 попыток
      let res;
      for (let attempt = 1; ; attempt++) {
        lastExportTick = Date.now();
        let stalled = false;
        const watch = setInterval(() => {
          if (Date.now() - lastExportTick > 3 * 60000) {
            stalled = true;
            api.cancelExport('export:' + p.dir);
          }
        }, 5000);
        try {
          res = await api.exportClip({ dir: p.dir, clip: c, index: p.clips.indexOf(c), frames, key: 'export:' + p.dir, style: p.style });
          clearInterval(watch);
          break;
        } catch (e) {
          clearInterval(watch);
          if (exportQueue.cancelled || ((e.cancelled || /Отменено/.test(e.message)) && !stalled)) throw e;
          if (attempt >= 3 || !explainError(e.message).retry) throw e;
          task.update(null, tr('клип «{t}»: {e} — пробую снова ({a} из 3)…', { t: c.title || '', e: stalled ? tr('завис') : e.message.split('\n')[0].slice(0, 100), a: attempt + 1 }));
          await sleepMs(3000);
        }
      }
      const out = res.path;
      const cur = p.clips.find((x) => x.id === ids[curIdx]);
      if (cur) {
        cur.exportedPath = out;
        cur.bannerKey = campaignKey(); // с каким баннером кампании сделан файл
      }
      lastPath = out;
      const issues = [...(res.check?.issues || []), ...campaignIssues(c)];
      exportReport.rows.push({
        n: p.clips.indexOf(c) + 1,
        file: out.split('/').pop(),
        at: `${fmtTime(c.start, false)}–${fmtTime(c.end, false)}`,
        len: `${Math.round(lens[curIdx])} ${tr('с')}`,
        score: c.score ? (c.score / 10).toFixed(1) : '—',
        hook: (c.showTitle !== false && c.title) ? (p.style.titleUpper ? c.title.toLocaleUpperCase() : c.title) : '—',
        fixed,
        issues,
      });
      done++;
      doneSec += lens[curIdx];
      scheduleSave();
      renderClipList();
      if (c.id === state.clipId) fillClipForm();
    }
    exportReport.seconds = (performance.now() - t0) / 1000;
    if (exportReport.rows.length) {
      api.writeReport(p.dir, p.style, reportMarkdown()).catch(() => {});
      if (!exportQueue.cancelled) showReport();
    }
    if (exportQueue.cancelled) {
      task.cancelled();
      toast(tr('Экспорт остановлен. Готово клипов: {n}', { n: done }), 'err');
    } else {
      task.done(tr('готово клипов: {n}', { n: done }));
      toast(tr('Готово: экспортировано клипов — {n}', { n: done }), 'ok', { label: tr('Показать в Finder'), fn: () => api.showInFolder(lastPath) });
      api.notify({ title: tr('Экспорт готов'), body: tr('{name}: клипов — {n}', { name: p.name, n: done }), dir: p.dir });
    }
  } catch (e) {
    if (e.cancelled || exportQueue.cancelled) {
      task.cancelled();
      toast(tr('Экспорт остановлен. Готово клипов: {n}', { n: done }), 'err');
    } else task.fail(e);
  } finally {
    off();
    api.setExportProgress(null);
    state.exporting = false;
    bar.classList.add('hidden');
    $('#btn-export-one').disabled = false;
    if (state.project) renderClipList();
  }
}
$('#eb-cancel').onclick = () => {
  exportQueue.cancelled = true;
  api.cancelExport('export:' + state.project.dir);
};
$('#btn-export-all').onclick = () => exportClips(state.project.clips.filter((c) => c.selected));
$('#btn-export-one').onclick = () => curClip() && exportClips([curClip()]);

// ---------- ИИ ----------

$('#btn-ai').onclick = () => {
  const s = state.settings;
  $('#ai-count').value = s.clipCount;
  const cr = (state.campaign && state.campaign.checklist && state.campaign.checklist.clip) || {};
  // свои настройки; правила кампании только ограничивают (минимум не ниже, максимум не выше)
  $('#ai-min').value = Math.max(s.minDuration || 20, cr.minSec || 0);
  $('#ai-max').value = cr.maxSec ? Math.min(s.maxDuration || 45, cr.maxSec) : s.maxDuration;
  $('#ai-camp-note').textContent = cr.minSec || cr.maxSec ? tr('Правила кампании: длина {a}–{b} с.', { a: cr.minSec || '…', b: cr.maxSec || '…' }) : '';
  $('#ai-status').textContent = '';
  $('#ai-run').disabled = false;
  $('#ai-append').checked = state.project.clips.length > 0;
  setAiMode(state.project.cutMode || (state.settings && state.settings.cutMode) || 'moments');
  syncAiPickers();
  $('#modal-ai').classList.remove('hidden');
};
let aiMode = 'moments';
function setAiMode(m) {
  aiMode = m === 'whole' ? 'whole' : 'moments';
  $$('#ai-mode button').forEach((b) => b.classList.toggle('on', b.dataset.v === aiMode));
  const whole = aiMode === 'whole';
  $('#ai-append-box').classList.toggle('hidden', whole);
  $('#ai-run').textContent = whole ? tr('Нарезать всё видео') : tr('Найти');
  $('#ai-mode-note').textContent = whole
    ? tr('Видео режется подряд с начала на указанное число клипов нужной длины. ИИ ставит границы по смыслу: клип начинается с начала фразы и заканчивается, когда фраза договорена. Если видео короче, клипов будет меньше. Текущие клипы заменятся.')
    : tr('ИИ выбирает указанное число самых ярких моментов нужной длины: реакции, смешное, неожиданное.');
}
$$('#ai-mode button').forEach((b) => (b.onclick = () => setAiMode(b.dataset.v)));
api.onAiProgress(({ dir, pct, phase }) => {
  const msg =
    phase === 'faces'
      ? tr('подбираю кадр 9:16 (лица)… {p}%', { p: Math.round(pct) })
      : phase === 'fix'
        ? tr('Claude проверяет субтитры… {p}%', { p: Math.round(pct) })
        : tr('ИИ нарезает всё видео на законченные куски… {p}%', { p: Math.round(pct) });
  if (phase === 'fix') {
    const tf = Tasks.get('fix:' + dir);
    if (tf) tf.update(pct, msg);
    return;
  }
  const tk = Tasks.get('ai:' + dir);
  // лица — последние 10% задачи
  if (tk) tk.update(phase === 'faces' ? 90 + pct / 10 : Math.min(90, pct * 0.9), msg);
  if (state.project && state.project.dir === dir && !$('#modal-ai').classList.contains('hidden')) $('#ai-status').textContent = msg;
});
$('#ai-cancel').onclick = () => $('#modal-ai').classList.add('hidden');
$('#ai-run').onclick = async () => {
  const p = state.project;
  $('#ai-run').disabled = true;
  $('#ai-status').textContent = tr('ИИ читает транскрипт… обычно это занимает 30–90 секунд.');
  clearTimeout(saveTimer);
  pendingSave = null;
  try {
    await api.saveProject(p.dir, { clips: p.clips, style: p.style });
    const minD = Number($('#ai-min').value);
    const maxD = Math.min(180, Number($('#ai-max').value));
    if (!(maxD > minD)) throw new Error(tr('Максимальная длина должна быть больше минимальной'));
    if (aiMode === 'whole' && p.clips.length && !confirm(tr('Нарезать всё видео заново? Текущие клипы ({n}) заменятся.', { n: p.clips.length }))) {
      $('#ai-run').disabled = false;
      $('#ai-status').textContent = '';
      return;
    }
    const nWant = Number($('#ai-count').value);
    const clips = await Tasks.run(
      aiMode === 'whole' ? tr('Нарезка всего видео: {n} клипов', { n: nWant }) : tr('Поиск {n} моментов (ИИ)', { n: nWant }),
      (h, attempt) => {
        h.update(null, attempt > 1 ? tr('пробую снова…') : tr('ИИ читает транскрипт…'));
        return api.findClips(p.dir, {
          mode: aiMode,
          count: nWant,
          minDuration: minD,
          maxDuration: maxD,
          hint: $('#ai-hint').value.trim(),
          append: aiMode === 'whole' ? false : $('#ai-append').checked,
        });
      },
      { key: 'ai:' + p.dir, est: aiMode === 'whole' ? 50 * Math.max(1, Math.ceil((p.duration || 600) / 480)) : 50 + nWant * 4, stallMs: 8 * 60000, kill: () => api.cancelKey('ai:' + p.dir), cancel: () => api.cancelKey('ai:' + p.dir) }
    );
    p.cutMode = aiMode;
    // запомнить выбор для следующих раз
    const want = Number($('#ai-count').value);
    state.settings = { ...state.settings, clipCount: want, minDuration: minD, maxDuration: maxD, cutMode: aiMode };
    api.setSettings({ clipCount: want, minDuration: minD, maxDuration: maxD, cutMode: aiMode }).catch(() => {});
    const before = new Set(p.clips.map((c) => c.id));
    p.clips = clips;
    const fresh = clips.find((c) => !before.has(c.id));
    renderClipList();
    selectClip(fresh?.id || clips[0]?.id || null);
    $('#modal-ai').classList.add('hidden');
    const got = clips.filter((c) => !before.has(c.id)).length;
    if (got < want) toast(tr('Нарезано клипов: {n} из {m} — {why}', { n: got, m: want, why: aiMode === 'whole' ? tr('видео закончилось раньше') : tr('в видео не нашлось столько отдельных моментов такой длины') }), 'err');
    else toast(tr('Нарезано клипов: {n}', { n: got }), 'ok');
  } catch (e) {
    $('#ai-status').textContent = e.message;
    $('#ai-run').disabled = false;
  }
};

// ---------- настройки ----------

let selectedWhisper = null;
let selectedProvider = 'subscription';
let claudePoll = null;

function renderProvider() {
  $$('#set-provider button').forEach((b) => b.classList.toggle('on', b.dataset.v === selectedProvider));
  $('#set-sub-box').classList.toggle('hidden', selectedProvider !== 'subscription');
  $('#set-key-box').classList.toggle('hidden', selectedProvider !== 'api');
  $('#set-gem-box').classList.toggle('hidden', selectedProvider !== 'gemini');
  $('#set-model-box').classList.toggle('hidden', selectedProvider === 'gemini');
  if (selectedProvider === 'gemini' || (selectedProvider === 'subscription' && $('#set-fallback').checked)) refreshGeminiStatus();
}
$('#set-fallback').onchange = renderProvider;

// Gemini: статус входа (agy models) и подключение (agy в Терминале → вход Google-аккаунтом в браузере)
let geminiPoll = null;
async function refreshGeminiStatus() {
  const el = $('#set-gem-state');
  const fb = $('#set-fallback-state');
  const st = await api.geminiStatus();
  state.gemini = st;
  const btn = $('#set-gem-connect');
  let text;
  if (!st.installed) {
    text = `<span class="err-text">${tr('Не найдено приложение Gemini для Mac.')}</span> ${tr('Установите его (в нём есть Antigravity CLI) и нажмите «Проверить».')}`;
  } else if (st.loggedIn) {
    text = `<span class="ok-text">${tr('✓ Gemini подключён')}</span>`;
    clearInterval(geminiPoll);
    geminiPoll = null;
  } else {
    text = `<span class="err-text">${tr('Не подключено.')}</span> ${tr('Нажмите кнопку — откроется вход Google-аккаунтом.')}`;
  }
  el.innerHTML = text;
  fb.innerHTML = $('#set-fallback').checked ? `Gemini: ${text}` : '';
  btn.disabled = !st.installed;
  btn.textContent = st.loggedIn ? tr('Переподключить') : tr('Подключить Gemini');
  btn.classList.toggle('primary', !st.loggedIn);
  $('#set-gem-models').innerHTML = (st.models || []).map((m) => `<option value="${esc(m.split(/\s+/)[0])}">${esc(m)}</option>`).join('');
  return st;
}
$('#set-gem-refresh').onclick = refreshGeminiStatus;
$('#set-gem-connect').onclick = async () => {
  const btn = $('#set-gem-connect');
  btn.disabled = true;
  try {
    const st = await api.connectGemini();
    if (st.terminal) {
      toast(tr('Открыт Терминал: войдите в Google-аккаунт в браузере. Статус обновится сам.'), 'ok');
      clearInterval(geminiPoll);
      let n = 0;
      geminiPoll = setInterval(async () => {
        const s2 = await refreshGeminiStatus();
        if (s2.loggedIn || ++n > 100 || $('#modal-settings').classList.contains('hidden')) { clearInterval(geminiPoll); geminiPoll = null; }
      }, 3000);
    }
    await refreshGeminiStatus();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
  }
};
$$('#set-provider button').forEach((b) => (b.onclick = () => { selectedProvider = b.dataset.v; renderProvider(); }));

async function refreshClaudeStatus() {
  const el = $('#set-sub-state');
  const st = await api.claudeStatus();
  state.claude = st;
  const btn = $('#set-sub-connect');
  if (st.loggedIn) {
    const plan = st.plan ? `Claude ${st.plan.charAt(0).toUpperCase() + st.plan.slice(1)}` : tr('аккаунт Claude');
    const viaApi = st.authMethod && st.authMethod !== 'claude.ai';
    el.innerHTML = viaApi
      ? `<span class="err-text">${tr('⚠︎ Claude Code вошёл через API-аккаунт (оплата за токены), а не по подписке.')}</span> ${tr('Нажмите «Переподключить» и войдите аккаунтом с подпиской.')}`
      : `<span class="ok-text">${tr('✓ Подключено:')}</span> ${esc(plan)}${st.email ? ' · ' + esc(st.email) : ''}`;
    btn.textContent = tr('Переподключить');
    btn.classList.remove('primary');
    clearInterval(claudePoll);
    claudePoll = null;
  } else {
    el.innerHTML = st.installed
      ? `<span class="err-text">${tr('Не подключено.')}</span> ${tr('Нажмите кнопку — откроется вход в Claude в браузере.')}`
      : `<span class="err-text">${tr('Не подключено.')}</span> ${tr('Нажмите кнопку — установится Claude Code и откроется вход.')}`;
    btn.textContent = tr('Подключить Claude');
    btn.classList.add('primary');
  }
  return st;
}

$('#set-sub-refresh').onclick = refreshClaudeStatus;
$('#set-sub-connect').onclick = async () => {
  const btn = $('#set-sub-connect');
  const log = $('#set-sub-log');
  btn.disabled = true;
  log.textContent = '';
  const off = api.onDepsLog((t) => { log.classList.remove('hidden'); log.textContent = (log.textContent + t).slice(-3000); });
  try {
    const st = await api.connectClaude();
    if (st.terminal) {
      toast(tr('Открыт Терминал: войдите в Claude в браузере. Статус обновится сам.'), 'ok');
      clearInterval(claudePoll);
      let n = 0;
      claudePoll = setInterval(async () => {
        const s2 = await refreshClaudeStatus();
        if (s2.loggedIn || ++n > 100 || $('#modal-settings').classList.contains('hidden')) { clearInterval(claudePoll); claudePoll = null; }
      }, 3000);
    }
    await refreshClaudeStatus();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    off();
    btn.disabled = false;
  }
};
async function openSettings() {
  [state.settings, state.deps] = await Promise.all([api.getSettings(), api.checkDeps()]);
  const s = state.settings;
  selectedProvider = s.aiProvider || 'subscription';
  $('#set-fallback').checked = Boolean(s.aiFallbackGemini);
  $('#set-gem-model').value = s.geminiModel || '';
  $('#set-fallback-state').innerHTML = '';
  renderProvider();
  refreshClaudeStatus();
  $('#set-key').value = '';
  $('#set-key-state').textContent = s.hasApiKey
    ? s.apiKeyFromEnv ? tr('Используется ключ из переменной ANTHROPIC_API_KEY.') : tr('Ключ сохранён в Связке ключей macOS. Оставьте поле пустым, чтобы не менять.')
    : tr('Ключ не задан. Создайте его на console.anthropic.com → API Keys. Оплата за токены отдельно от подписки.');
  $('#set-uilang').value = s.uiLanguage || 'auto';
  $('#set-model').value = s.claudeModel;
  $('#set-ailang').value = s.aiTextLanguage || 'auto';
  $('#set-lang').value = s.language;
  $('#set-count').value = s.clipCount;
  $('#set-min').value = s.minDuration;
  $('#set-max').value = s.maxDuration;
  $('#set-loudnorm').checked = s.loudnorm;
  $('#set-updates').checked = s.checkUpdates !== false;
  $('#set-dir').value = s.outputDir;
  selectedWhisper = s.whisperModel;
  renderWhisperList();
  $('#modal-settings').classList.remove('hidden');
}
function renderWhisperList() {
  const el = $('#set-whisper');
  el.innerHTML = state.deps.models
    .map(
      (m) => `<div class="wm ${m.file === selectedWhisper ? 'on' : ''}" data-file="${m.file}">
      <input type="radio" name="wm" ${m.file === selectedWhisper ? 'checked' : ''}>
      <div class="wm-main">${esc(tr(m.label))}<div class="wm-sub">${m.path ? tr('скачана') : tr('не скачана · {mb} МБ', { mb: m.sizeMb })}</div></div>
      ${m.path ? '' : `<button class="small dl">${tr('Скачать')}</button><div class="bar hidden"><i></i></div>`}</div>`
    )
    .join('');
  $$('.wm', el).forEach((row) => {
    row.onclick = (e) => {
      if (e.target.closest('.dl')) return;
      selectedWhisper = row.dataset.file;
      renderWhisperList();
    };
    const dl = $('.dl', row);
    if (dl) dl.onclick = async () => {
      dl.disabled = true;
      dl.textContent = '…';
      $('.bar', row).classList.remove('hidden');
      try {
        await Tasks.run(tr('Скачивание модели {m}', { m: row.dataset.file }), () => api.downloadModel(row.dataset.file), { key: 'model:' + row.dataset.file, stallMs: 3 * 60000 });
        state.deps = await api.checkDeps();
        selectedWhisper = row.dataset.file;
        renderWhisperList();
        toast(tr('Модель скачана'), 'ok');
      } catch (er) {
        toast(er.message, 'err');
        dl.disabled = false;
        dl.textContent = tr('Скачать');
      }
    };
  });
}
api.onModelProgress(({ file, pct }) => {
  const tk = Tasks.get('model:' + file);
  if (tk) tk.update(pct, tr('скачано {p}%', { p: Math.round(pct) }));
  const bar = $(`.wm[data-file="${file}"] .bar i`);
  if (bar) bar.style.width = pct + '%';
});
$('#btn-settings').onclick = openSettings;
$('#set-cancel').onclick = () => $('#modal-settings').classList.add('hidden');
$('#set-dir-btn').onclick = async () => {
  const d = await api.chooseFolder();
  if (d) $('#set-dir').value = d;
};
$('#set-save').onclick = async () => {
  const patch = {
    uiLanguage: $('#set-uilang').value,
    aiProvider: selectedProvider,
    aiFallbackGemini: $('#set-fallback').checked,
    geminiModel: $('#set-gem-model').value.trim(),
    aiTextLanguage: $('#set-ailang').value,
    claudeModel: $('#set-model').value,
    whisperModel: selectedWhisper,
    language: $('#set-lang').value,
    clipCount: Math.max(1, Math.min(30, Number($('#set-count').value) || 10)),
    minDuration: Math.max(5, Math.min(58, Number($('#set-min').value) || 20)),
    maxDuration: Math.max(6, Math.min(180, Number($('#set-max').value) || 45)),
    loudnorm: $('#set-loudnorm').checked,
    checkUpdates: $('#set-updates').checked,
    outputDir: $('#set-dir').value,
  };
  if (patch.maxDuration <= patch.minDuration) return toast(tr('Максимальная длина должна быть больше минимальной'), 'err');
  const key = $('#set-key').value.trim();
  if (key) patch.apiKey = key;
  try {
    const prevLang = state.settings.uiLang;
    state.settings = await api.setSettings(patch);
    $('#modal-settings').classList.add('hidden');
    if (state.settings.uiLang !== prevLang) {
      // язык сменился: сохраняем открытый проект и перезагружаем окно на новом языке
      if (state.project) {
        clearTimeout(saveTimer);
        pendingSave = null;
        await api.saveProject(state.project.dir, { clips: state.project.clips, style: state.project.style });
        sessionStorage.setItem('reopen', state.project.dir);
      }
      location.reload();
      return;
    }
    toast(tr('Настройки сохранены'), 'ok');
    syncAiPickers();
    if ($('#screen-home').classList.contains('active')) refreshHome();
  } catch (e) {
    toast(e.message, 'err');
  }
};

// ---------- подсказки «?» ----------
const HELP = {
  framing: 'Как вертикальный кадр 9:16 получается из горизонтального видео. «Слежение» — окно само едет за лицом. «Два спикера» — двое собеседников один над другим. «Вручную» — неподвижное окно. «Размытый фон» — всё видео целиком, сверху и снизу размытая копия. «Стрим» — вебка на одной полосе, игра на другой; обе можно двигать мышью на превью.',
  filler: 'Для подкастов и разговорных видео: подкаст сверху, снизу без звука идёт геймплей (паркур, раннер и т. п.) — так зритель дольше смотрит. Видео выбирается один раз и используется во всех клипах, каждый клип начинается с нового места.',
  overlaypos: 'Потяните субтитры или заголовок мышью на превью — положение запомнится для этого клипа. Если субтитров сейчас не видно, на паузе показывается ближайшая фраза.',
  pacing: 'Паузы длиннее заданной и слова-паразиты вырезаются, получаются быстрые склейки. «Мягко» оставляет естественные паузы, «Сильно» — максимально плотный темп. Слова и паузы не теряются из исходника — это только монтаж.',
  keywords: 'ИИ отмечает в каждом клипе слова со смыслом: цифры, имена, эмоции. В субтитрах они выделяются цветом, а эмодзи всплывает, когда звучит слово.',
  safe: 'Красные зоны — места, где TikTok и Shorts рисуют свои кнопки, описание и ник. Субтитры и заголовок туда лучше не ставить.',
  provider: '«Подписка» — запросы идут через Claude Code в лимиты вашей подписки Claude Pro, бесплатно сверх неё. «API-ключ» — оплата за каждый запрос отдельно. «Gemini» — через приложение Gemini для Mac и ваш Google-аккаунт; его же можно включить запасным, когда у Claude кончился лимит.',
  whisper: 'Whisper распознаёт речь прямо на вашем Mac, без интернета. Large v3 Turbo лучше всего понимает русский и украинский; меньшие модели быстрее, но ошибаются чаще.',
};
function installHelp() {
  const tip = $('#help-tip');
  for (const el of $$('[data-help]')) {
    const q = document.createElement('span');
    q.className = 'help-q';
    q.textContent = '?';
    // значок ставим сразу после первого текстового узла (подписи), а не в конец блока
    const label = [...el.childNodes].find((n) => n.nodeType === 3 && n.nodeValue.trim());
    if (label && el.classList.contains('field')) {
      // в колонке .field подпись и «?» держим в одной строке
      const wrap = document.createElement('span');
      wrap.className = 'lbl';
      label.replaceWith(wrap);
      wrap.append(label, q);
    } else if (label) label.after(q);
    else el.appendChild(q);
    q.addEventListener('mouseenter', () => {
      tip.textContent = tr(HELP[el.dataset.help]);
      tip.classList.remove('hidden');
      const r = q.getBoundingClientRect();
      const left = Math.min(window.innerWidth - 316, Math.max(8, r.left - 140));
      tip.style.left = left + 'px';
      tip.style.top = r.bottom + 8 + 'px';
      const tr2 = tip.getBoundingClientRect();
      if (tr2.bottom > window.innerHeight - 8) tip.style.top = r.top - tr2.height - 8 + 'px';
    });
    q.addEventListener('mouseleave', () => tip.classList.add('hidden'));
  }
}

// ---------- тур по редактору (один раз) ----------
const TOUR = [
  { sel: '#clip-list', title: 'Клипы', text: 'Здесь клипы, которые нашёл ИИ. Число — оценка вирусности. Галочка — включить в экспорт. Наведите на миниатюру, чтобы посмотреть клип.' },
  { sel: '.preview-wrap', title: 'Превью', text: 'Так клип будет выглядеть в ленте: кадр 9:16, заголовок и субтитры. Пробел — пуск и пауза.' },
  { sel: '#timeline', title: 'Таймлайн', text: 'Тяните края розовой области, чтобы изменить начало и конец. Края липнут к словам, тёмные места — вырезанные паузы.' },
  { sel: '#inspector', title: 'Настройки клипа', text: 'Заголовок, кадрирование, темп и ИИ-кнопки — во вкладке «Клип». Вид субтитров — во вкладке «Стиль».' },
  { sel: '#btn-export-all', title: 'Экспорт', text: 'Готовые MP4 1080×1920 сохраняются в папку проекта вместе с текстом для публикации.' },
];
let tourStep = -1;
function startTour() {
  tourStep = 0;
  $('#tour').classList.remove('hidden');
  showTourStep();
}
function showTourStep() {
  const step = TOUR[tourStep];
  const el = $(step.sel);
  const r = el.getBoundingClientRect();
  const pad = 6;
  Object.assign($('.tour-hole').style, { left: r.left - pad + 'px', top: r.top - pad + 'px', width: r.width + pad * 2 + 'px', height: r.height + pad * 2 + 'px' });
  $('#tour-title').textContent = tr(step.title);
  $('#tour-text').textContent = tr(step.text);
  $('#tour-step').textContent = `${tourStep + 1} / ${TOUR.length}`;
  $('#tour-next').textContent = tourStep === TOUR.length - 1 ? tr('Понятно') : tr('Далее');
  const card = $('.tour-card');
  // карточку ставим рядом с подсвеченным элементом, где хватает места
  let left = r.right + 16;
  let top = r.top;
  if (left + 330 > window.innerWidth) left = r.left - 336;
  if (left < 8) { left = Math.min(window.innerWidth - 336, Math.max(8, r.left)); top = r.bottom + 16; }
  if (top + 200 > window.innerHeight) top = Math.max(8, r.top - 210);
  Object.assign(card.style, { left: left + 'px', top: top + 'px' });
}
async function endTour() {
  $('#tour').classList.add('hidden');
  tourStep = -1;
  state.settings = await api.setSettings({ tourDone: true });
}
$('#tour-next').onclick = () => {
  if (tourStep >= TOUR.length - 1) return endTour();
  tourStep++;
  showTourStep();
};
$('#tour-skip').onclick = endTour;
$('#set-tour').onclick = async () => {
  state.settings = await api.setSettings({ tourDone: false });
  toast(tr('Подсказки покажутся при следующем открытии проекта'), 'ok');
};

// ---------- шпаргалка клавиш ----------
function showKeys() {
  const rows = [
    ['Пробел', 'Пуск / пауза'], ['← →', 'Перемотка на 1 с (с ⇧ — на 0,1 с)'], ['I', 'Начало клипа в позиции курсора'],
    ['O', 'Конец клипа в позиции курсора'], ['⌘Z  ⌘⇧Z', 'Отменить / повторить правку'], ['⌥ + клик', 'Вырезать / вернуть слово (вкладка «Текст»)'],
    ['⇧ + клик', 'Ключевое слово (вкладка «Текст»)'], ['?', 'Эта шпаргалка'],
  ];
  $('#keys-table').innerHTML = rows.map(([k, d]) => `<tr><td>${k.split('  ').map((x) => `<kbd>${esc(tr(x))}</kbd>`).join(' ')}</td><td>${esc(tr(d))}</td></tr>`).join('');
  $('#modal-keys').classList.remove('hidden');
}
$('#keys-close').onclick = () => $('#modal-keys').classList.add('hidden');

// ---------- версия ----------
async function showAppVersion() {
  try {
    const info = await api.appInfo();
    const d = info.releaseDate ? new Date(info.releaseDate + 'T12:00:00') : null;
    const date = d && !isNaN(d) ? new Intl.DateTimeFormat(I18n.getLang(), { day: 'numeric', month: 'long', year: 'numeric' }).format(d) : '';
    const el = $('#app-ver');
    el.textContent = date ? tr('v{v} · обновлено {date}', { v: info.version, date }) : 'v' + info.version;
    el.title = tr('Что нового в этой версии');
    el.onclick = () => api.openExternal(`https://github.com/dissimilatee/AIClipper/releases/tag/v${info.version}`);
  } catch {}
}

// ---------- обновления ----------
api.onUpdate(({ version, notes, url, download }) => {
  $('#ub-text').textContent = tr('Доступна новая версия {v}', { v: version });
  $('#ub-notes').onclick = () => api.openExternal(url);
  $('#ub-dl').onclick = () => api.openExternal(download);
  $('#ub-close').onclick = () => $('#update-bar').classList.add('hidden');
  $('#update-bar').title = notes.slice(0, 600);
  $('#update-bar').classList.remove('hidden');
});

// ---------- помощник публикации ----------
// Подпись: хук / описание / 3–5 хэштегов / текст кампании (src/shared/caption.js). Стримера не подписываем.
// Всегда собирается из того, что сейчас в клипе и в стиле проекта — без копий и кэшей.
const captionOpts = () => ClipCaption.campaignOpts(style(), state.campaign);
const publishText = (c, kind) => ClipCaption.build(c, captionOpts(), kind);
// Что программа сама впишет на странице площадки
function publishFill(c, pf) {
  if (pf === 'yt') return { title: publishText(c, 'title'), desc: publishText(c, 'desc') };
  if (pf === 'tt') return { lines: publishText(c, 'lines') };
  return { text: publishText(c, 'text') };
}
// Что показать на панели окна загрузки: кнопки копирования (первая уже в буфере)
function publishTexts(c, pf) {
  if (pf === 'yt') return [{ label: tr('Заголовок'), text: publishText(c, 'title') }, { label: tr('Описание'), text: publishText(c, 'desc') }];
  return [{ label: tr('Подпись'), text: publishText(c, 'text') }];
}
// Подпись поменяли (хук, описание, хэштеги, кампания), пока окно загрузки открыто:
// окно получает новый текст и переписывает поле на странице целиком (старые хэштеги не остаются)
const openedText = new Map(); // clipId → подпись, с которой окно открыто/обновлено последний раз
let pushTextsTimer = null;
function pushTextsSoon() {
  clearTimeout(pushTextsTimer);
  pushTextsTimer = setTimeout(pushTexts, 700);
}
function pushTexts() {
  if (!state.project || !openedText.size) return;
  for (const c of state.project.clips) {
    if (!openedText.has(c.id)) continue;
    const sig = textSig(c);
    if (openedText.get(c.id) === sig) continue;
    openedText.set(c.id, sig);
    api.publishUpdate(c.id, { byPf: JSON.parse(sig) }).catch(() => {});
  }
}
const textSig = (c) => {
  const byPf = {};
  for (const pf of PLATFORMS) byPf[pf] = { texts: publishTexts(c, pf), fill: publishFill(c, pf) };
  return JSON.stringify(byPf);
};

// ---------- план публикаций ----------
const pad2 = (n) => String(n).padStart(2, '0');
const localIso = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
function fmtPlan(iso, long = false) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const loc = { ru: 'ru-RU', uk: 'uk-UA', en: 'en-GB' }[I18n.getLang()] || 'ru-RU';
  const day = long ? d.toLocaleDateString(loc, { weekday: 'short', day: 'numeric', month: 'long' }) : `${d.getDate()}.${pad2(d.getMonth() + 1)}`;
  return `${day} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function parseTimes(str) {
  const out = [];
  for (const m of String(str || '').matchAll(/(\d{1,2})[:.](\d{2})/g)) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h < 24 && mi < 60) out.push(`${pad2(h)}:${pad2(mi)}`);
  }
  return [...new Set(out)].sort();
}
// Куда грузить клип: по умолчанию во все три площадки, но можно выключить любую.
const PLATFORMS = ['tt', 'yt'];
const PF_SHORT = { tt: 'TT', yt: 'YT' };
// только TikTok и YouTube Shorts (старые отметки Instagram в проектах просто не учитываются)
const targetsOf = (c) => {
  const t = c.targets || {};
  return { tt: t.tt !== false, yt: t.yt !== false };
};
// «Выложено» — отдельно для каждого профиля (у каждого свои аккаунты): клип, выложенный из одного
// профиля, можно выложить и из другого. c.postedIn = { [id профиля]: { tt, yt } }; c.posted — отметки
// текущего профиля проекта (по ним работает всё остальное).
const projProfId = () => (profInfo ? profById(projProfile()).id : projProfile());
function syncPostedView(p) {
  const pid = profInfo ? profById(p.profile || 'p1').id : p.profile || 'p1';
  for (const c of p.clips || []) {
    if (!c.postedIn) c.postedIn = c.posted && Object.values(c.posted).some(Boolean) ? { [pid]: { ...c.posted } } : {};
    c.posted = { ...(c.postedIn[pid] || {}) };
  }
}
function markPosted(c, pf, on) {
  const pid = projProfId();
  const mine = { ...((c.postedIn || {})[pid] || {}), [pf]: Boolean(on) };
  c.postedIn = { ...(c.postedIn || {}), [pid]: mine };
  c.posted = { ...mine };
}
// где ещё выложен клип (другие профили): «Дота 2: TT»
function postedElsewhere(c) {
  const pid = projProfId();
  return Object.entries(c.postedIn || {})
    .filter(([id, m]) => id !== pid && m && PLATFORMS.some((k) => m[k]))
    .map(([id, m]) => `${(profInfo && profInfo.list.find((x) => x.id === id) || { name: id }).name}: ${PLATFORMS.filter((k) => m[k]).map((k) => PF_SHORT[k]).join(' ')}`);
}
const isPosted = (c) => Boolean(c.posted && PLATFORMS.some((k) => c.posted[k] && targetsOf(c)[k]));

// Предупреждения по окну планирования TikTok (30 дней) — только если клип грузится в TikTok
function planWarn(iso, c) {
  const d = new Date(iso);
  const days = (d - Date.now()) / 86400000;
  if (days < 0.01) return tr('время уже прошло');
  const t = c ? targetsOf(c) : { tt: true };
  const notes = [];
  if (t.tt && days > 30) notes.push(tr('в TikTok загрузить не раньше {d}', { d: fmtPlan(localIso(new Date(d - 30 * 86400000))).split(' ')[0] }));
  return notes.join('; ');
}

// Окно плана: каждый клип — строка. Галочка слева — участвует ли в «Распределить»,
// TT/YT/IG — куда грузить, время можно поставить руками.
const planPick = new Set();
function planRows() {
  const onlyExp = $('#plan-only-exp').checked;
  return state.project.clips
    .filter((c) => !onlyExp || c.exportedPath || c.plan)
    .sort((a, b) => (a.plan || '9').localeCompare(b.plan || '9') || (b.score || 0) - (a.score || 0) || a.start - b.start);
}
function renderPlanTable() {
  const rows = planRows();
  const head = `<tr><th><input type="checkbox" id="pl-all" title="${esc(tr('Выбрать все'))}"></th><th>${esc(tr('Хук'))}</th><th>${esc(tr('Оценка'))}</th>${PLATFORMS.map(
    (k) => `<th class="pl-pf"><label title="${esc(tr('Включить/выключить у выбранных'))}"><input type="checkbox" data-pf-all="${k}"> ${PF_SHORT[k]}</label></th>`
  ).join('')}<th>${esc(tr('Когда'))}</th><th>${esc(tr('Заметки'))}</th></tr>`;
  $('#plan-table').innerHTML = rows.length
    ? head +
      rows
        .map((c) => {
          const t = targetsOf(c);
          const posted = PLATFORMS.filter((k) => c.posted && c.posted[k]).map((k) => PF_SHORT[k]);
          const elsewhere = postedElsewhere(c);
          const note = [c.plan ? planWarn(c.plan, c) : '', c.exportedPath ? '' : tr('не экспортирован'), posted.length ? tr('выложено: {p}', { p: posted.join(' ') }) : '', elsewhere.length ? tr('в другом профиле — {p}', { p: elsewhere.join(', ') }) : '']
            .filter(Boolean)
            .join('; ');
          return `<tr data-id="${c.id}" class="${planPick.has(c.id) ? 'pick' : ''}"><td><input type="checkbox" class="pl-sel" ${planPick.has(c.id) ? 'checked' : ''}></td>
          <td class="pl-hook">${esc(c.title || tr('Без названия'))}</td><td>${c.score ? (c.score / 10).toFixed(1) : ''}</td>
          ${PLATFORMS.map((k) => `<td class="pl-pf"><input type="checkbox" data-pf="${k}" ${t[k] ? 'checked' : ''}${c.posted && c.posted[k] ? ' disabled' : ''}></td>`).join('')}
          <td><span class="row gap"><input type="datetime-local" class="pl-when" step="300" value="${c.plan || ''}"><button class="ghost tiny pl-now" title="${esc(tr('Убрать время — публикация сразу'))}">×</button></span></td>
          <td class="${note && c.plan && planWarn(c.plan, c) ? 'warn' : 'muted'} small">${esc(note)}</td></tr>`;
        })
        .join('')
    : `<tr><td class="muted">${esc(tr('Нет клипов — сначала экспортируйте их или снимите «только экспортированные».'))}</td></tr>`;
  const allBox = $('#pl-all');
  if (allBox) {
    allBox.checked = rows.length > 0 && rows.every((c) => planPick.has(c.id));
    allBox.onchange = () => {
      for (const c of rows) allBox.checked ? planPick.add(c.id) : planPick.delete(c.id);
      renderPlanTable();
    };
  }
  for (const b of $$('#plan-table [data-pf-all]')) {
    const k = b.dataset.pfAll;
    const sel = rows.filter((c) => planPick.has(c.id));
    b.checked = sel.length > 0 && sel.every((c) => targetsOf(c)[k]);
    b.onchange = () => {
      if (!sel.length) {
        b.checked = !b.checked;
        return toast(tr('Сначала отметьте клипы галочкой слева'), 'err');
      }
      for (const c of sel) c.targets = { ...targetsOf(c), [k]: b.checked };
      planChanged();
    };
  }
  for (const r of $$('#plan-table tr[data-id]')) {
    const c = state.project.clips.find((x) => x.id === r.dataset.id);
    $('.pl-sel', r).onchange = (e) => {
      e.target.checked ? planPick.add(c.id) : planPick.delete(c.id);
      renderPlanTable();
    };
    for (const b of $$('[data-pf]', r)) {
      b.onchange = () => {
        c.targets = { ...targetsOf(c), [b.dataset.pf]: b.checked };
        planChanged();
      };
    }
    // пока время в строке редактируют, таблицу не перерисовываем (иначе строка уезжает при сортировке
    // и фокус теряется посреди ввода — часы менялись, а минуты нет); перерисовка — когда поле отпустили
    const when = $('.pl-when', r);
    when.oninput = when.onchange = () => {
      const v = when.value || null;
      if ((c.plan || null) === v) return;
      c.plan = v;
      scheduleSave();
      pushPlans();
      renderClipList();
      if (curClip() === c) fillPublish(c);
      const note = $('td:last-child', r);
      if (note) note.textContent = [c.plan ? planWarn(c.plan, c) : '', c.exportedPath ? '' : tr('не экспортирован')].filter(Boolean).join('; ');
    };
    when.onblur = () => setTimeout(() => {
      const a = document.activeElement;
      if (!$('#modal-plan').classList.contains('hidden') && !(a && a.classList.contains('pl-when'))) renderPlanTable();
    }, 0);
    $('.pl-now', r).onclick = () => {
      c.plan = null;
      planChanged();
    };
    $('.pl-hook', r).onclick = () => {
      $('#modal-plan').classList.add('hidden');
      selectClip(c.id);
    };
  }
  const n = planPick.size;
  $('#plan-make').textContent = n ? tr('Распределить выбранные ({n})', { n }) : tr('Распределить выбранные');
  $('#plan-clear').textContent = n ? tr('Убрать время у выбранных ({n})', { n }) : tr('Убрать время у выбранных');
  const nt = state.project.clips.filter((c) => planPick.has(c.id) && targetsOf(c).tt).length;
  $('#plan-auto').textContent = nt ? tr('🚀 Выложить по плану в TikTok ({n})', { n: nt }) : tr('🚀 Выложить по плану в TikTok');
  renderAutoRun();
}
// Время клипа поменялось: открытые окна загрузки этого клипа сразу получают новое время
// (раньше TikTok оставался со старым временем, пока окно не открыть заново).
// openedPlan: clipId → время, с которым окно загрузки открыто/обновлено последний раз.
const openedPlan = new Map();
function pushPlans() {
  if (!state.project) return;
  for (const c of state.project.clips) {
    if (!openedPlan.has(c.id)) continue;
    const plan = c.plan || null;
    if (openedPlan.get(c.id) === plan) continue;
    openedPlan.set(c.id, plan);
    api.publishUpdate(c.id, { plan }).catch(() => {});
  }
}
function planChanged() {
  scheduleSave();
  pushPlans();
  renderClipList();
  if (curClip()) fillPublish(curClip());
  renderPlanTable();
}
function openPlan() {
  if (!state.project) return;
  {
    const pr = profById(projProfile());
    $('#plan-profile').innerHTML = pr ? `${esc(tr('Загрузка в профиль «{n}»', { n: pr.name }))} — TikTok: ${accountText(pr, 'tt')}${pr.login.tt ? ` <button class="ghost tiny" id="plan-studio">${esc(tr('Открыть TikTok Studio'))}</button>` : ''}` : '';
    if ($('#plan-studio')) $('#plan-studio').onclick = () => api.profileStudio(pr.id, 'tt').catch((e) => toast(e.message, 'err'));
  }
  const t = new Date(Date.now() + 86400000);
  $('#plan-start').value = `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}`;
  $('#plan-times').value = (state.settings && state.settings.planTimes) || '12:00, 16:00, 20:00';
  const rnd = (state.settings && state.settings.planRandom) || {};
  if (rnd.from) $('#plan-rnd-from').value = rnd.from;
  if (rnd.to) $('#plan-rnd-to').value = rnd.to;
  if (rnd.gap != null) $('#plan-rnd-gap').value = rnd.gap;
  $('#plan-rnd-unit').value = rnd.unit === 'min' ? 'min' : 'h';
  // по умолчанию отмечены готовые и ещё не выложенные клипы — без времени или с временем в будущем,
  // чтобы после смены времени в «Во сколько выкладывать» «Распределить» сразу переставило и их
  // (раньше клипы с уже поставленным временем не отмечались и оставались на старом времени)
  planPick.clear();
  const soon = Date.now() + 20 * 60000;
  for (const c of state.project.clips) if (c.exportedPath && !isPosted(c) && (!c.plan || new Date(c.plan) > soon)) planPick.add(c.id);
  renderPlanTable();
  $('#modal-plan').classList.remove('hidden');
}
function makePlan() {
  const times = parseTimes($('#plan-times').value);
  if (!times.length) return toast(tr('Укажите время, например 12:00, 16:00, 20:00'), 'err');
  if (times.length > 5) toast(tr('Больше 5 клипов в день на аккаунт — риск, что площадка урежет охваты.'), 'err');
  const clips = state.project.clips.filter((c) => planPick.has(c.id)).sort((a, b) => (b.score || 0) - (a.score || 0) || a.start - b.start);
  if (!clips.length) return toast(tr('Отметьте галочкой клипы, которые нужно распределить.'), 'err');
  // время, уже занятое другими клипами плана, не трогаем
  const busy = new Set(state.project.clips.filter((c) => c.plan && !planPick.has(c.id)).map((c) => c.plan));
  const [y, m, d] = $('#plan-start').value.split('-').map(Number);
  let day = new Date(y, (m || 1) - 1, d || 1);
  let slot = 0;
  const now = Date.now() + 20 * 60000; // если первый день сегодня — пропускаем уже прошедшее время
  const slotDate = () => {
    const [hh, mm] = times[slot].split(':').map(Number);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm);
  };
  const next = () => {
    slot++;
    if (slot >= times.length) {
      slot = 0;
      day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
    }
  };
  for (const c of clips) {
    while (slotDate() < now || busy.has(localIso(slotDate()))) next();
    c.plan = localIso(slotDate());
    next();
  }
  state.settings = { ...(state.settings || {}), planTimes: times.join(', ') };
  api.setSettings({ planTimes: times.join(', ') }).catch(() => {});
  planChanged();
  toast(tr('Запланировано клипов: {n}', { n: clips.length }), 'ok');
}
// Случайное время: все выбранные клипы — строго на выбранную дату («Первый день»), в окне «Время с … по …»,
// между любыми двумя публикациями (и с уже запланированными клипами) — не меньше заданного интервала (любой).
// Время кратно 5 минутам (шаг TikTok); если дата сегодня — не раньше «сейчас + 20 минут».
// Не помещается — сообщение, на другие дни ничего не переносится.
function randomPlan() {
  const clips = state.project.clips.filter((c) => planPick.has(c.id)).sort((a, b) => (b.score || 0) - (a.score || 0) || a.start - b.start);
  if (!clips.length) return toast(tr('Отметьте галочкой клипы, которым нужно случайное время.'), 'err');
  const toMin = (v) => {
    const m = String(v || '').match(/^(\d{1,2}):(\d{2})/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const from = toMin($('#plan-rnd-from').value);
  const to = toMin($('#plan-rnd-to').value);
  // интервал — в часах или минутах (переключатель рядом с полем)
  const unit = $('#plan-rnd-unit').value === 'min' ? 'min' : 'h';
  const gapVal = Math.max(0, Number(String($('#plan-rnd-gap').value).replace(',', '.')) || 0);
  const gapMin = unit === 'min' ? gapVal : gapVal * 60;
  const gapH = gapMin / 60;
  const gap = Math.max(5, Math.round(gapMin / 5) * 5); // минуты, кратно 5 (не меньше 5 — шаг TikTok)
  if (from == null || to == null || to - from < 5) return toast(tr('Укажите окно времени, например с 09:00 до 23:00.'), 'err');
  const rnd = { from: $('#plan-rnd-from').value, to: $('#plan-rnd-to').value, gap: gapVal, unit };
  state.settings = { ...(state.settings || {}), planRandom: rnd };
  api.setSettings({ planRandom: rnd }).catch(() => {});
  const [y, m, d] = $('#plan-start').value.split('-').map(Number);
  if (!y || !m || !d) return toast(tr('Выберите дату («Первый день»).'), 'err');
  const base = new Date(y, m - 1, d).getTime();
  const dateLabel = new Date(base).toLocaleDateString(I18n.getLang(), { day: 'numeric', month: 'long' });
  // окно на эту дату; если это сегодня — не раньше «сейчас + 20 минут» (с округлением вверх до 5 минут)
  const soon = Date.now() + 20 * 60000;
  let a = from;
  if (base + a * 60000 < soon) a = Math.ceil((soon - base) / 300000) * 5;
  if (a > to) return toast(tr('На {d} в окне {f}–{t} время уже прошло — выберите другую дату или окно.', { d: dateLabel, f: rnd.from, t: rnd.to }), 'err');
  const k = clips.length;
  const fits = Math.floor((to - a) / gap) + 1;
  if (k > fits) {
    return toast(
      tr('На {d} в окне {f}–{t} помещается {n} клип(ов) с интервалом {g} — уменьшите интервал, расширьте окно или выберите меньше клипов.', {
        d: dateLabel,
        f: rnd.from,
        t: rnd.to,
        n: fits,
        g: unit === 'h' ? tr('{h} ч', { h: Math.round(gapH * 100) / 100 }) : tr('{m} мин', { m: gap }),
      }),
      'err'
    );
  }
  // время, уже занятое другими (не выбранными) клипами, — от него тоже держим интервал
  const busy = state.project.clips.filter((c) => c.plan && !planPick.has(c.id)).map((c) => new Date(c.plan).getTime());
  const slack = to - a - (k - 1) * gap;
  let placed = null;
  for (let tryN = 0; tryN < 300 && !placed; tryN++) {
    // k случайных точек с шагом не меньше gap: сортированные случайные сдвиги в «запасе» + i×gap
    const offs = Array.from({ length: k }, () => Math.floor((Math.random() * (slack + 1)) / 5) * 5).sort((p, q) => p - q);
    const times = offs.map((o, i) => base + (a + o + i * gap) * 60000);
    if (times.every((t) => busy.every((b) => Math.abs(t - b) >= gap * 60000))) placed = times;
  }
  if (!placed) return toast(tr('На {d} не получается развести клипы с уже запланированными на интервал {g} — уменьшите интервал или уберите время у других клипов.', { d: dateLabel, g: unit === 'h' ? tr('{h} ч', { h: Math.round(gapH * 100) / 100 }) : tr('{m} мин', { m: gap }) }), 'err');
  // лучшие клипы — раньше
  clips.forEach((c, i) => (c.plan = localIso(new Date(placed[i]))));
  planChanged();
  toast(tr('Случайное время на {d}: клипов — {n}, интервал не меньше {g}', { d: dateLabel, n: k, g: unit === 'h' ? tr('{h} ч', { h: Math.round(gapH * 100) / 100 }) : tr('{m} мин', { m: gap }) }), 'ok');
}
$('#plan-rnd').onclick = randomPlan;

// время за день запоминаем сразу, а не только по «Распределить» (иначе при следующем открытии возвращалось старое)
$('#plan-times').onchange = () => {
  const times = parseTimes($('#plan-times').value);
  if (!times.length) return;
  state.settings = { ...(state.settings || {}), planTimes: times.join(', ') };
  api.setSettings({ planTimes: times.join(', ') }).catch(() => {});
};
// ---------- пакетная публикация по плану (TikTok) ----------
// Выбранные клипы по очереди: окно загрузки → подпись (сверяется) → время (сверяется) → «Запланировать»
// → проверка в TikTok Studio, что ролик появился с этим временем. Подпись и время берутся из клипа
// прямо перед его загрузкой, поэтому правки, сделанные во время очереди, тоже попадают.
let autoRun = null;
const TT_MAX_CAPTION = 4000;
function autoProblem(c) {
  if (!c.exportedPath) return tr('не экспортирован');
  if (c.posted && c.posted.tt) return tr('уже отмечен «выложено» в TikTok');
  if (!String(c.title || '').trim()) return tr('нет заголовка — впишите его в клипе');
  if (!c.plan) return tr('нет времени публикации');
  const mins = (new Date(c.plan) - Date.now()) / 60000;
  if (!(mins >= 20)) return tr('время уже прошло или до него меньше 20 минут');
  if (mins > 30 * 1440) return tr('TikTok планирует максимум на 30 дней вперёд');
  if (publishText(c, 'lines').join('\n').length > TT_MAX_CAPTION) return tr('подпись длиннее {n} символов', { n: TT_MAX_CAPTION });
  const ci = campaignIssues(c, { forPost: true });
  if (ci.length) return ci[0];
  return '';
}
function renderAutoRun() {
  const r = autoRun;
  $('#plan-run').classList.toggle('hidden', !r);
  if (!r) return;
  const n = r.rows.filter((x) => x.state === 'ok').length;
  if (r.task && r.running) {
    const all = r.rows.filter((x) => x.state !== 'skip' || x.note === tr('остановлено')).length;
    const fin = r.rows.filter((x) => ['ok', 'fail', 'unsure'].includes(x.state)).length;
    const cur = r.rows.filter((x) => x.state === 'run').map((x) => '«' + (x.clip.title || '') + '»: ' + (x.note || '')).join(' · ');
    r.task.update((fin / Math.max(1, all)) * 100, tr('готово {n} из {m}', { n: fin, m: all }) + (cur ? ' — ' + cur.slice(0, 160) : ''));
  }
  $('#plan-run-title').textContent = r.running ? tr('Выкладываю по плану: {n} из {m}', { n, m: r.rows.filter((x) => x.state !== 'skip').length }) : tr('Готово: запланировано {n}', { n });
  $('#plan-run-stop').classList.toggle('hidden', !r.running);
  $('#plan-run-stopnow').classList.toggle('hidden', !r.running);
  const icon = { wait: '⏳', run: '▶️', ok: '✅', fail: '⚠️', skip: '—', unsure: '❔' };
  $('#plan-run-table').innerHTML = r.rows
    .map((x) => `<tr class="${x.state === 'fail' ? 'warn' : ''}"><td>${icon[x.state] || ''}</td><td>${esc(x.clip.plan ? fmtPlan(x.clip.plan) : '')}</td><td class="pl-hook">${esc(x.clip.title || '')}</td><td class="small ${x.state === 'fail' ? 'warn' : 'muted'}">${esc(x.note || '')}</td></tr>`)
    .join('');
}
$('#plan-run-stop').onclick = () => {
  if (!autoRun) return;
  autoRun.stop = true;
  $('#plan-run-stop').disabled = true;
  toast(tr('Остановлю после текущего клипа'), 'ok');
};
// Остановить сразу: закрыть окна очереди, где «Запланировать» ещё не нажата; уже отправленное остаётся
async function stopAutoNow() {
  if (!autoRun || !autoRun.running) return;
  autoRun.stop = true;
  $('#plan-run-stop').disabled = true;
  const n = await api.stopAutoPublish().catch(() => 0);
  // клипы, от которых так и не пришёл ответ (окно уже закрыто или зависло), отпускаем через пару секунд
  setTimeout(() => {
    for (const r of autoRun.rows) if (r.state === 'run' && r.abort) r.abort();
  }, 2500);
  toast(tr('Публикация остановлена. Закрыто окон загрузки: {n}. Уже запланированное в TikTok остаётся.', { n }), 'ok');
}
$('#plan-run-stopnow').onclick = stopAutoNow;
async function startAutoPlan() {
  if (autoRun && autoRun.running) return toast(tr('Очередь уже идёт'), 'err');
  const p = state.project;
  const prof = projProfile();
  const picked = p.clips.filter((c) => planPick.has(c.id) && targetsOf(c).tt);
  if (!picked.length) return toast(tr('Отметьте галочкой клипы с включённым TT.'), 'err');
  await flushSave();
  // вход в TikTok именно в профиле этого проекта
  profInfo = await api.getProfiles();
  const pr = profById(prof);
  if (!pr || !pr.login.tt) {
    toast(tr('В профиле «{n}» нет входа в TikTok — войдите в «Профили и аккаунты».', { n: pr ? pr.name : prof }), 'err');
    return $('#btn-profiles').click();
  }
  $('#plan-auto').disabled = true;
  $('#plan-auto').textContent = tr('Проверяю TikTok…');
  // свежий список роликов аккаунта: что уже есть, повторно не выкладываем
  let account = '';
  try {
    statsCache[prof] = await api.refreshStats(prof, 'tt');
    const a = statsCache[prof].tt && statsCache[prof].tt.account;
    account = a ? [a.name, a.handle ? '@' + a.handle : ''].filter(Boolean).join(' ') : '';
  } catch (e) {
    toast(e.message, 'err');
    $('#plan-auto').disabled = false;
    return renderPlanTable();
  }
  renderPlanTable();
  const sorted = [...picked].sort((a, b) => (a.plan || '9').localeCompare(b.plan || '9'));
  const times = new Map();
  const rows = sorted.map((c) => {
    let note = autoProblem(c);
    const on = clipStats(c).tt;
    if (!note && on) note = tr('такой ролик уже есть в TikTok ({d})', { d: on.scheduled ? tr('запланирован на {t}', { t: fmtPlan(localIso(new Date(on.scheduled))) }) : fmtAgo(on.created) });
    if (!note && times.has(c.plan)) note = tr('то же время, что у «{h}»', { h: times.get(c.plan) });
    if (!note) times.set(c.plan, c.title);
    return { clip: c, state: note ? 'skip' : 'wait', note };
  });
  const go = rows.filter((x) => x.state === 'wait');
  if (!go.length) {
    autoRun = { rows, running: false };
    renderAutoRun();
    return toast(tr('Нечего выкладывать — причины в списке.'), 'err');
  }
  const lines = go.map((x) => `• ${fmtPlan(x.clip.plan)} — ${x.clip.title}`).join('\n');
  const skipped = rows.length - go.length;
  const ok = confirm(
    tr('Аккаунт TikTok: {a} (профиль «{n}»)', { a: account || tr('вход выполнен'), n: pr.name }) +
      '\n\n' +
      tr('Программа сама загрузит и запланирует {k} клип(ов):', { k: go.length }) +
      '\n' +
      lines +
      (skipped ? '\n\n' + tr('Пропущено: {k} (причины будут в списке)', { k: skipped }) : '') +
      '\n\n' +
      (state.campaign && state.campaign.checklist && state.campaign.checklist.caption && state.campaign.checklist.caption.disclosure
        ? tr('⚠ Правила кампании требуют пометку рекламы: программа пока не ставит её в TikTok сама — включите «Позначка про тип контенту» в TikTok Studio у этих роликов.') + '\n\n'
        : '') +
      tr('Перед каждым нажатием «Запланировать» подпись и время сверяются с программой. Начать?')
  );
  if (!ok) return;
  autoRun = { rows, running: true, stop: false };
  $('#plan-run-stop').disabled = false;
  renderAutoRun();
  const qTask = Tasks.start(tr('Публикация по плану в TikTok: {n}', { n: go.length }), { key: 'autoq', cancel: () => stopAutoNow() });
  autoRun.task = qTask;
  let fails = 0;
  // до 3 клипов одновременно: каждый ждёт проверку контента TikTok (~10 минут)
  const queue = [...go];
  const worker = async () => {
   while (queue.length) {
    const row = queue.shift();
    if (autoRun.stop) {
      row.state = 'skip';
      row.note = tr('остановлено');
      renderAutoRun();
      continue;
    }
    // клип могли поправить, пока шла очередь: берём текущее состояние и проверяем заново
    const c = state.project === p ? p.clips.find((x) => x.id === row.clip.id) : null;
    const problem = c ? autoProblem(c) : tr('проект закрыт');
    if (problem) {
      row.state = 'fail';
      row.note = problem;
      renderAutoRun();
      continue;
    }
    row.clip = c;
    row.state = 'run';
    row.note = tr('загружаю в TikTok…');
    renderAutoRun();
    await flushSave();
    // сбой до нажатия «Запланировать» — ещё раз, до 3 попыток (после нажатия не повторяем: ролик мог уйти)
    let res;
    const ck = Tasks.start(tr('TikTok: «{t}»', { t: c.title || '' }), { key: 'auto:tt:' + c.id, msg: tr('загружаю…') });
    for (let attempt = 1; attempt <= 3; attempt++) {
      // ответ ждём не дольше 40 минут; «Остановить сейчас» отпускает клип сразу (row.abort).
      // Без ответа — «проверьте» (unsure): «Запланировать» могла успеть сработать, повторять нельзя.
      res = await new Promise((resolve) => {
        const to = setTimeout(() => resolve({ ok: false, unsure: true, aborted: true, note: tr('нет ответа 40 минут — проверьте в TikTok Studio') }), 40 * 60000);
        row.abort = () => {
          clearTimeout(to);
          resolve({ ok: false, unsure: true, aborted: true, note: tr('остановлено — если «Запланировать» успела сработать, ролик есть в TikTok Studio') });
        };
        api.publishAuto('tt', c.exportedPath, { texts: publishTexts(c, 'tt'), fill: publishFill(c, 'tt'), plan: c.plan, clipId: c.id, profile: prof }).then(
          (r) => {
            clearTimeout(to);
            resolve(r);
          },
          (e) => {
            clearTimeout(to);
            resolve({ ok: false, note: e.message });
          }
        );
      });
      row.abort = null;
      if (res.ok || res.unsure || autoRun.stop) break;
      // предупреждение TikTok, прошедшее время, несовпадение подписи — повтор не поможет
      if (/предупредил|попередив|прошло|минул|меньше 20|менше 20|не совпала|не збігся|закрыли|закрили|warned/i.test(res.note || '')) break;
      if (attempt < 3) {
        row.note = tr('не вышло: {r} — пробую снова ({a} из 3)…', { r: (res.note || '').slice(0, 100), a: attempt + 1 });
        ck.update(null, row.note);
        renderAutoRun();
        await sleepMs(5000);
      }
    }
    if (res.ok) ck.done(res.dry ? res.note : tr('TikTok принял — проверяю'));
    else if (res.unsure) ck.update(null, res.note);
    else ck.fail(new Error(res.note || tr('не получилось')), { silent: true });
    if (res.aborted) {
      row.state = 'unsure';
      row.note = res.note;
      ck.fail(new Error(res.note), { silent: true });
      renderAutoRun();
      continue;
    }
    if (!res.ok && !res.unsure) {
      row.state = 'fail';
      row.note = res.note || tr('не получилось');
      renderAutoRun();
      if (++fails >= 2) {
        autoRun.stop = true;
        toast(tr('Два сбоя подряд — очередь остановлена. Окна с ошибкой оставлены открытыми.'), 'err');
      }
      continue;
    }
    fails = 0;
    if (res.dry) {
      row.state = 'ok';
      row.note = res.note;
      renderAutoRun();
      continue;
    }
    // проверка в TikTok Studio: ролик есть и стоит на нужное время
    row.note = tr('проверяю в TikTok Studio…');
    renderAutoRun();
    let hit = null;
    for (let i = 0; i < 3 && !hit; i++) {
      await new Promise((r) => setTimeout(r, i ? 8000 : 4000));
      try {
        statsCache[prof] = await api.refreshStats(prof, 'tt');
        hit = clipStats(c).tt || null;
      } catch {}
    }
    const want = new Date(c.plan).getTime();
    if (hit) {
      markPosted(c, 'tt', true);
      c.ttId = hit.id;
      scheduleSave();
      const sameTime = hit.scheduled && Math.abs(hit.scheduled - want) < 6 * 60000;
      row.state = sameTime ? 'ok' : 'unsure';
      row.note = sameTime ? tr('запланировано на {t}, проверено в TikTok Studio ✓', { t: fmtPlan(localIso(new Date(hit.scheduled))) }) : hit.scheduled ? tr('в TikTok стоит другое время: {t} — проверьте', { t: fmtPlan(localIso(new Date(hit.scheduled))) }) : tr('TikTok уже опубликовал ролик (не запланировал) — проверьте');
    } else {
      row.state = 'unsure';
      row.note = tr('нажато, но в TikTok Studio ролик пока не виден — проверьте там, прежде чем запускать ещё раз');
    }
    renderAutoRun();
    renderClipList();
    if (ck.task.state === 'run') (row.state === 'ok' ? ck.done(row.note) : ck.fail(new Error(row.note), { silent: true }));
   }
  };
  await Promise.all([worker(), worker(), worker()]);

  autoRun.running = false;
  renderAutoRun();
  renderPlanTable();
  renderClipList();
  {
    const okN = rows.filter((x) => x.state === 'ok').length;
    const bad = rows.filter((x) => x.state === 'fail' || x.state === 'unsure');
    if (autoRun.stop && okN < go.length) qTask.cancelled();
    else if (bad.length) qTask.fail(new Error(tr('запланировано {n} из {m}; не вышло: {b}', { n: okN, m: go.length, b: bad.map((x) => '«' + (x.clip.title || '') + '» — ' + (x.note || '')).join('; ').slice(0, 400) })));
    else qTask.done(tr('запланировано {n}', { n: okN }));
  }
  if (curClip()) fillPublish(curClip());
  const done = rows.filter((x) => x.state === 'ok').length;
  toast(tr('Пакетная публикация: запланировано {n} из {m}', { n: done, m: go.length }), done === go.length ? 'ok' : 'err');
}
$('#plan-auto').onclick = () =>
  startAutoPlan()
    .catch((e) => toast(e.message, 'err'))
    .finally(() => {
      $('#plan-auto').disabled = false;
      renderPlanTable();
    });
$('#btn-plan').onclick = openPlan;
$('#plan-make').onclick = makePlan;
$('#plan-close').onclick = () => $('#modal-plan').classList.add('hidden');
$('#plan-only-exp').onchange = renderPlanTable;
$('#plan-clear').onclick = () => {
  if (!planPick.size) return toast(tr('Отметьте галочкой клипы слева.'), 'err');
  for (const c of state.project.clips) if (planPick.has(c.id)) c.plan = null;
  planChanged();
};
// «input», а не только «change»: время, исправленное прямо перед нажатием «Загрузить»,
// должно сразу попасть в клип
const setPlanFromInput = (e) => {
  const v = e.target.value || null;
  if ((curClip().plan || null) === v) return;
  updateClip({ plan: v }, { list: true });
  fillPublishNote(curClip());
  pushPlans();
};
$('#f-plan').oninput = setPlanFromInput;
$('#f-plan').onchange = setPlanFromInput;
$('#f-plan-clear').onclick = () => {
  updateClip({ plan: null }, { list: true });
  fillPublish(curClip());
  pushPlans();
};
// Обновляет подсказку и кнопки, не трогая само поле времени (иначе оно сбрасывается во время ввода).
function fillPublishNote(c) {
  $('#f-plan-note').textContent = c.plan ? planWarn(c.plan, c) || tr('На площадке нажмите «Запланировать» — время будет на панели окна загрузки.') : tr('Без времени — публикация сразу.');
  for (const row of $$('#publish .pub-row')) $('[data-upload]', row).textContent = c.plan ? tr('Загрузить и запланировать') : tr('Загрузить');
}

function fillPublish(c) {
  const box = $('#publish');
  box.classList.toggle('hidden', !c.exportedPath);
  const t = targetsOf(c);
  // поле, которое сейчас редактируют, не перезаписываем
  if (document.activeElement !== $('#f-plan')) $('#f-plan').value = c.plan || '';
  fillPublishNote(c);
  for (const row of $$('.pub-row', box)) {
    const pf = row.dataset.p;
    $('[data-posted]', row).checked = Boolean(c.posted && c.posted[pf]);
    $('[data-target]', row).checked = t[pf];
    row.classList.toggle('off', !t[pf]);
  }
  const pr = profById(projProfile());
  if (pr) {
    const acc = ['tt', 'yt'].filter((pf) => t[pf]).map((pf) => `${PF_NAME[pf]}: ${accountText(pr, pf)}`).join(' · ');
    $('#pub-profile').innerHTML = `${tr('Профиль «{n}»', { n: esc(pr.name) })} — ${acc || '—'} <button class="ghost tiny" id="pub-accounts">${tr('аккаунты')}</button>`;
    $('#pub-accounts').onclick = () => $('#btn-profiles').click();
  }
}
function publishReady() {
  const c = curClip();
  if (!c || !c.exportedPath) {
    toast(tr('Сначала экспортируйте клип'), 'err');
    return null;
  }
  return c;
}
for (const row of $$('#publish .pub-row')) {
  const pf = row.dataset.p;
  for (const b of $$('[data-copy]', row)) {
    b.onclick = async () => {
      await navigator.clipboard.writeText(publishText(curClip(), b.dataset.copy));
      toast(tr('Скопировано'), 'ok');
    };
  }
  $('[data-upload]', row).onclick = async () => {
    const c = publishReady();
    if (!c) return;
    if (!targetsOf(c)[pf]) updateClip({ targets: { ...targetsOf(c), [pf]: true } }, { list: true });
    // время могли исправить в поле, но событие ещё не пришло — берём то, что видно на экране
    const shown = $('#f-plan').value || null;
    if ((c.plan || null) !== shown) updateClip({ plan: shown }, { list: true });
    try {
      await flushSave();
      await api.publishOpen(pf, c.exportedPath, { texts: publishTexts(c, pf), fill: publishFill(c, pf), plan: c.plan || null, clipId: c.id, profile: projProfile() });
      Tasks.start(tr('Загрузка в {p}: «{t}»', { p: PF_NAME[pf], t: c.title || '' }), { key: 'pub:' + pf + ':' + c.id, msg: tr('открываю страницу загрузки…') });
      openedPlan.set(c.id, c.plan || null);
      openedText.set(c.id, textSig(c));
      toast(tr('Окно загрузки открыто. Если нужно — войдите в аккаунт, видео прикрепится само.'), 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  };
  $('[data-open]', row).onclick = async () => {
    const c = publishReady();
    if (!c) return;
    await api.publishBrowser(pf, c.exportedPath, publishTexts(c, pf)[0].text, Boolean(c.plan));
    toast(tr('Открыта страница загрузки, файл показан в Finder — перетащите его в браузер. Подпись в буфере.'), 'ok');
  };
  $('[data-posted]', row).onchange = (e) => {
    const c = curClip();
    markPosted(c, pf, e.target.checked);
    updateClip({}, { list: true });
  };
  $('[data-target]', row).onchange = (e) => {
    const c = curClip();
    updateClip({ targets: { ...targetsOf(c), [pf]: e.target.checked } }, { list: true });
    fillPublish(c);
  };
}
api.onPublish(({ platform, type, clipId, text, auto }) => {
  const name = { tt: 'TikTok', yt: 'YouTube Shorts' }[platform];
  const c = state.project && state.project.clips.find((x) => x.id === clipId);
  // что сейчас происходит в окне загрузки — в центр задач и в строку очереди
  const tk = Tasks.get((auto ? 'auto:' : 'pub:') + platform + ':' + clipId);
  if (type === 'state' && text) {
    if (tk) tk.update(null, text);
    if (auto && autoRun) {
      const row = autoRun.rows.find((r) => r.clip.id === clipId && r.state === 'run');
      if (row) {
        row.note = text;
        renderAutoRun();
      }
    }
    return;
  }
  if (tk && type === 'attached') tk.update(null, tr('видео прикреплено'));
  if (tk && type === 'posted') tk.done(tr('отмечено «выложено»'));
  if (tk && type === 'closed' && !auto) tk.done(tr('окно закрыто'));
  if (type === 'attached') toast(tr('{p}: видео прикреплено.', { p: name }), 'ok');
  if (type === 'posted' && c) {
    markPosted(c, platform, true);
    scheduleSave();
    renderClipList();
    if (curClip() === c) fillPublish(c);
    toast(tr('{p}: отмечено как выложенное.', { p: name }), 'ok');
  }
});

// ---------- кампании ----------
// Кампания = правила рекламодателя + баннер. Проект привязан к одной кампании: ИИ режет по её правилам,
// баннер встаёт туда и тогда, где требуют правила, подпись получает обязательные тексты и хэштеги.
let campList = { list: [], active: null };
async function loadCampaigns() {
  campList = await api.listCampaigns();
  const mode = $('#home-mode');
  mode.value = (state.settings && state.settings.cutMode) || 'moments';
  mode.onchange = () => {
    state.settings = { ...(state.settings || {}), cutMode: mode.value };
    api.setSettings({ cutMode: mode.value }).catch(() => {});
  };
  const sel = $('#home-camp');
  sel.innerHTML = `<option value="">${esc(tr('— без кампании —'))}</option>` + campList.list.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  sel.value = campList.list.some((c) => c.id === campList.active) ? campList.active : '';
  sel.onchange = () => api.setActiveCampaign(sel.value || null).then(() => (campList.active = sel.value || null));
}
const bannerMedia = { key: '', el: null, ready: false, bbox: null };
// Где в файле баннера сама реклама (без прозрачных/зелёных полей) — доли кадра файла. Смотрим кадр из
// середины ролика: в начале бывает пустое появление. Нужен, чтобы показать, сколько экрана реально занято.
function measureBanner(el, key) {
  const scan = () => {
    if (bannerMedia.key !== key) return;
    try {
      const w = 192;
      const h = Math.max(1, Math.round((w * (el.videoHeight || el.naturalHeight)) / (el.videoWidth || el.naturalWidth)));
      const cv = new OffscreenCanvas(w, h);
      const g = cv.getContext('2d', { willReadFrequently: true });
      g.drawImage(el, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      let x0 = w, y0 = h, x1 = -1, y1 = -1;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          if (d[(y * w + x) * 4 + 3] > 40) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
      bannerMedia.bbox = x1 < 0 ? null : { x0: x0 / w, y0: y0 / h, x1: (x1 + 1) / w, y1: (y1 + 1) / h };
    } catch {
      bannerMedia.bbox = null;
    }
    updateBannerVis();
    applyBannerZone();
  };
  if (el.tagName !== 'VIDEO') return scan();
  const back = () => {
    el.removeEventListener('seeked', onSeek);
    el.currentTime = 0;
  };
  const onSeek = () => {
    scan();
    back();
  };
  el.addEventListener('seeked', onSeek);
  el.currentTime = Math.min(2, (el.duration || 4) / 2);
}
// Видимая часть баннера в кадре 1080×1920 (поля файла и то, что ушло за край, не считаются)
function bannerVisible(box) {
  const bb = bannerMedia.bbox || { x0: 0, y0: 0, x1: 1, y1: 1 };
  const x0 = Math.max(0, box.x + bb.x0 * box.w);
  const x1 = Math.min(ClipLayout.OUT_W, box.x + bb.x1 * box.w);
  const y0 = Math.max(0, box.y + bb.y0 * box.h);
  const y1 = Math.min(ClipLayout.OUT_H, box.y + bb.y1 * box.h);
  return x1 > x0 && y1 > y0 ? { x0, x1, y0, y1, cut: x0 > box.x + bb.x0 * box.w + 1 || x1 < box.x + bb.x1 * box.w - 1 } : null;
}
function applyBannerZone() {
  const p = state.project;
  const b = state.campaign && state.campaign.banner;
  if (!p || !b) return;
  const vb = bannerVisible(ClipLayout.bannerBox(bannerCfg(), b.w, b.h));
  p.bannerZone = vb ? { y0: vb.y0 / ClipLayout.OUT_H, y1: vb.y1 / ClipLayout.OUT_H } : null;
  groupsCache.key = '';
  changeVersion++;
  kickFrame();
}
// «Сколько экрана занимает баннер» — под полем ширины: правила часто требуют «не меньше N% экрана/ширины»
function updateBannerVis() {
  const el = $('#cp-banner-vis');
  const b = state.campaign && state.campaign.banner;
  if (!el) return;
  if (!b) return (el.textContent = '');
  const vb = bannerVisible(ClipLayout.bannerBox(bannerCfg(), b.w, b.h));
  if (!vb) return (el.textContent = '');
  const W = ClipLayout.OUT_W;
  const H = ClipLayout.OUT_H;
  const wp = Math.round(((vb.x1 - vb.x0) / W) * 100);
  const ap = Math.round((((vb.x1 - vb.x0) * (vb.y1 - vb.y0)) / (W * H)) * 100);
  el.innerHTML = esc(tr('Сейчас реклама занимает: {w}% ширины экрана, {a}% площади экрана.', { w: wp, a: ap })) +
    (vb.cut ? ` <span class="err-text">${esc(tr('Края рекламы обрезаны краем кадра — уменьшите ширину.'))}</span>` : '') +
    (bannerMedia.bbox ? '' : ' ' + esc(tr('(по размеру файла)')));
}
async function loadProjectCampaign() {
  const p = state.project;
  if (!campList.list.length) campList = await api.listCampaigns().catch(() => campList);
  state.campaign = p && p.campaign ? await api.getCampaign(p.campaign) : null;
  if (p && p.campaign && !state.campaign) p.campaign = null; // кампанию удалили
  applyCampaign();
}
// Применить кампанию: баннер на превью, зона баннера для субтитров, подписи в открытых окнах загрузки
function applyCampaign() {
  const p = state.project;
  if (!p) return;
  const c = state.campaign;
  const b = c && c.banner;
  const box = b && ClipLayout.bannerBox(bannerCfg(), b.w, b.h);
  const vb = box && bannerVisible(box);
  p.bannerZone = vb ? { y0: vb.y0 / ClipLayout.OUT_H, y1: vb.y1 / ClipLayout.OUT_H } : null;
  const key = b ? b.path + '|' + (c.updated || '') : '';
  if (bannerMedia.key !== key) {
    if (bannerMedia.el && bannerMedia.el.tagName === 'VIDEO') bannerMedia.el.pause();
    bannerMedia.key = key;
    bannerMedia.ready = false;
    bannerMedia.el = null;
    bannerMedia.bbox = null;
    if (b) {
      const el = b.kind === 'video' ? Object.assign(document.createElement('video'), { muted: true, loop: true, playsInline: true }) : new Image();
      el.addEventListener(b.kind === 'video' ? 'loadeddata' : 'load', () => {
        bannerMedia.ready = true;
        measureBanner(el, key);
        kickFrame();
      });
      el.src = api.fileUrl(b.previewPath || b.path) + '?v=' + encodeURIComponent(c.updated || '');
      bannerMedia.el = el;
    }
  }
  groupsCache.key = '';
  changeVersion++;
  kickFrame();
  pushTextsSoon();
  if (curClip()) fillPublish(curClip());
  renderCampaignTab();
}
const bannerCfg = () => (state.campaign && state.campaign.checklist && state.campaign.checklist.banner) || { position: 'top', widthPct: 60, timing: 'whole' };
function drawBanner(ctx, W, H, t, duration) {
  const c = state.campaign;
  if (!c || !c.banner || !bannerMedia.ready || !bannerMedia.el) return;
  const cfg = bannerCfg();
  const el = bannerMedia.el;
  if (ClipLayout.bannerInserts(cfg, c.banner, duration).length) {
    if (!bannerPlay.active) return;
    const box = ClipLayout.bannerBox(cfg, c.banner.w, c.banner.h);
    ctx.drawImage(el, (box.x * W) / ClipLayout.OUT_W, (box.y * H) / ClipLayout.OUT_H, (box.w * W) / ClipLayout.OUT_W, (box.h * H) / ClipLayout.OUT_H);
    return;
  }
  const win = ClipLayout.bannerWindow(cfg, duration);
  if (!win || t < win[0] || t > win[1]) {
    if (el.tagName === 'VIDEO' && !el.paused) el.pause();
    return;
  }
  const box = ClipLayout.bannerBox(cfg, c.banner.w, c.banner.h);
  if (el.tagName === 'VIDEO') {
    const want = (t - win[0]) % (el.duration || 1);
    if (video.paused) {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - want) > 0.1) el.currentTime = want;
    } else if (el.paused) {
      el.currentTime = want;
      el.play().catch(() => {});
    }
  }
  const kx = W / ClipLayout.OUT_W;
  const ky = H / ClipLayout.OUT_H;
  ctx.drawImage(el, box.x * kx, box.y * ky, box.w * kx, box.h * ky);
}
// ---- видеобаннер «Пауза» в превью: клип замирает, баннер играет со звуком, потом клип продолжается ----
// Вставок может быть несколько (расписание «по длине ролика»): каждая играет один раз за проход.
const bannerPlay = { active: false, clipId: null, done: new Set(), at: 0 };
const insertsFor = (duration) => {
  const b = state.campaign && state.campaign.banner;
  return b ? ClipLayout.bannerInserts(bannerCfg(), b, duration) : [];
};
function checkBannerInsert(c, tl) {
  const list = insertsFor(tl.duration);
  const el = bannerMedia.el;
  if (!list.length || !bannerMedia.ready || !el || el.tagName !== 'VIDEO') return;
  const t = outTime(c, tl);
  if (bannerPlay.clipId !== c.id) {
    if (bannerPlay.active) stopBannerPlay(true);
    bannerPlay.clipId = c.id;
    bannerPlay.done = new Set();
  }
  // перемотали назад — реклама на этих отметках покажется снова
  for (const x of list) if (t < x.at - 0.3) bannerPlay.done.delete(x.at);
  if (bannerPlay.active) {
    if (!video.paused) stopBannerPlay(true); // снова нажали «пуск» — реклама прерывается
    return;
  }
  if (video.paused) return;
  const next = list.find((x) => !bannerPlay.done.has(x.at) && t >= x.at - 0.04 && t < x.at + 1);
  if (next) startBannerPlay(next);
}
function startBannerPlay(ins) {
  const el = bannerMedia.el;
  video.pause();
  bannerPlay.active = true;
  bannerPlay.at = ins.at;
  el.loop = false;
  el.muted = false;
  el.currentTime = 0;
  el.onended = () => stopBannerPlay(false);
  el.play().catch(() => stopBannerPlay(false));
  kickFrame();
}
function stopBannerPlay(interrupted) {
  const el = bannerMedia.el;
  bannerPlay.active = false;
  bannerPlay.done.add(bannerPlay.at);
  if (el) {
    el.onended = null;
    el.pause();
    el.muted = true;
  }
  if (!interrupted) video.play().catch(() => {});
  kickFrame();
}
// Субтитры при экспорте: на время каждой рекламы — пустой кадр, остальное сдвигается на её длину
let blankPngP = null;
const blankPng = () => {
  if (!blankPngP) {
    const cv = new OffscreenCanvas(ClipLayout.OUT_W, ClipLayout.OUT_H);
    cv.getContext('2d'); // без контекста рисования convertToBlob не работает
    blankPngP = cv.convertToBlob({ type: 'image/png' }).then((b) => b.arrayBuffer());
    blankPngP.catch(() => (blankPngP = null));
  }
  return blankPngP;
};
async function withBannerGap(frames, list) {
  if (!list || !list.length || !frames.length) return frames;
  const blank = await blankPng();
  const pts = list.map((x) => x.at);
  const out = [];
  let acc = 0;
  let k = 0;
  for (const f of frames) {
    let pos = acc;
    let rest = f.dur;
    while (k < pts.length && pts[k] < pos + rest - 1e-6) {
      const a = Math.max(0, pts[k] - pos);
      if (a > 0.001) out.push({ png: f.png, dur: a });
      out.push({ png: blank, dur: list[k].len });
      pos += a;
      rest -= a;
      k++;
    }
    if (rest > 0.001) out.push({ png: f.png, dur: rest });
    acc += f.dur;
  }
  for (; k < pts.length; k++) out.push({ png: blank, dur: list[k].len });
  return out;
}

// Нарушения правил кампании для клипа (для отчёта экспорта и пакетной публикации)
function campaignIssues(c, { forPost = false } = {}) {
  const camp = state.campaign;
  if (!camp) return [];
  const out = [];
  if (!camp.checklist) out.push(tr('правила кампании «{n}» ещё не разобраны', { n: camp.name }));
  else if (!camp.approved) out.push(tr('правила кампании «{n}» не утверждены', { n: camp.name }));
  if (!camp.banner) out.push(tr('у кампании нет баннера'));
  const k = camp.checklist && camp.checklist.clip;
  const baseLen = getTimeline(c).duration;
  const len = baseLen + insertsFor(baseLen).reduce((n, x) => n + x.len, 0);
  if (k && k.minSec && len < k.minSec - 0.5) out.push(tr('клип короче, чем требует кампания ({a} с < {b} с)', { a: Math.round(len), b: k.minSec }));
  if (k && k.maxSec && len > k.maxSec + 0.5) out.push(tr('клип длиннее, чем разрешает кампания ({a} с > {b} с)', { a: Math.round(len), b: k.maxSec }));
  const pfs = (camp.checklist && camp.checklist.platforms) || [];
  if (forPost && pfs.length && !pfs.some((x) => /tik\s*tok/i.test(x))) out.push(tr('кампания не разрешает TikTok'));
  if (forPost && camp.banner && c.exportedPath && c.bannerKey !== campaignKey()) out.push(tr('клип экспортирован без текущего баннера кампании — экспортируйте заново'));
  return out;
}
// отпечаток баннера и его настроек: если они поменялись после экспорта, файл клипа устарел
const campaignKey = () => {
  const c = state.campaign;
  return c && c.banner ? JSON.stringify([c.id, c.banner.file, c.banner.w, c.banner.h, c.banner.mode, c.banner.insertAt, c.banner.chroma, bannerCfg()]) : '';
};

// ---- вкладка «Кампания» ----
const CP_POS = { top: 'вверху', center: 'по центру', bottom: 'внизу', 'top-left': 'вверху слева', 'top-right': 'вверху справа', 'bottom-left': 'внизу слева', 'bottom-right': 'внизу справа' };
const CP_TIMING = { whole: 'весь клип', range: 'с … по … секунду', last: 'последние … секунд', byLength: 'по длине ролика: в конце / посередине / каждую минуту' };
function renderCampaignTab() {
  const p = state.project;
  if (!p) return;
  const c = state.campaign;
  const sel = $('#cp-select');
  sel.innerHTML = `<option value="">${esc(tr('— без кампании —'))}</option>` + campList.list.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
  sel.value = c ? c.id : '';
  $('#cp-body').classList.toggle('hidden', !c);
  $('#cp-delete').classList.toggle('hidden', !c);
  if (!c) return;
  if (document.activeElement !== $('#cp-name')) $('#cp-name').value = c.name;
  const r = c.rules;
  $('#cp-rules-info').textContent = r && r.text
    ? (r.name ? tr('Файл: {f}', { f: r.name }) + ' · ' : tr('Текст вставлен вручную') + ' · ') + tr('{n} символов', { n: r.text.length }) + (r.cut ? ' · ' + tr('слишком длинный — взято начало') : '')
    : tr('Правил пока нет.');
  if (document.activeElement !== $('#cp-rules-text')) $('#cp-rules-text').value = (r && r.text) || '';
  const b = c.banner;
  $('#cp-banner-info').innerHTML = b
    ? `${b.kind === 'video' ? `<video src="${esc(api.fileUrl(b.previewPath || b.path))}" muted loop autoplay playsinline></video>` : `<img src="${esc(api.fileUrl(b.previewPath || b.path))}?v=${esc(String(c.updated || ''))}" alt="">`}<span class="small muted">${esc(b.name)} · ${b.w}×${b.h}${b.duration ? ' · ' + Math.round(b.duration) + ' ' + tr('с') : ''}${b.kind !== 'image' ? ' · ' + (b.alpha ? tr('с прозрачностью') : tr('без прозрачности')) : ''}</span>`
    : `<span class="small muted">${esc(tr('Баннер не выбран.'))}</span>`;
  $('#cp-banner-file').textContent = b ? tr('Заменить баннер…') : tr('Выбрать баннер…');
  renderBannerOpts();
  renderChecklist();
}
function renderBannerOpts() {
  const c = state.campaign;
  const b = c && c.banner;
  const el = $('#cp-banner-opts');
  if (!b) {
    el.innerHTML = '';
    return;
  }
  const ch = b.chroma || { on: false };
  const ins = b.kind === 'video' ? ClipLayout.bannerInsert(bannerCfg(), { ...b, insertAt: null }, 30) : null;
  el.innerHTML = `
    ${b.alpha ? '' : `<label class="chk small"><input type="checkbox" id="bo-chroma" ${ch.on ? 'checked' : ''}> ${esc(tr('Убрать зелёный фон (хромакей)'))}${ch.on && ch.auto ? ` <span class="muted">— ${esc(tr('найден зелёный фон'))}</span>` : ''}</label>
    ${ch.on ? `<label class="field small">${esc(tr('Сила вырезания'))} <input type="range" id="bo-sim" min="0.05" max="0.45" step="0.01" value="${Number(ch.similarity) || 0.22}"></label>` : ''}`}
    ${b.kind === 'video' ? `<label class="field small">${esc(tr('Как показывать видеобаннер'))} <select id="bo-mode">
      <option value="insert" ${b.mode !== 'overlay' ? 'selected' : ''}>${esc(tr('Пауза: клип замирает, баннер играет со звуком'))}</option>
      <option value="overlay" ${b.mode === 'overlay' ? 'selected' : ''}>${esc(tr('Поверх клипа: без звука, по кругу'))}</option></select></label>
      ${b.mode !== 'overlay' ? `<label class="field small">${esc(tr('На какой секунде клипа вставить'))} <input type="number" id="bo-at" min="0" step="0.5" value="${b.insertAt ?? ''}" placeholder="${esc(bannerCfg().timing === 'byLength' ? tr('по длине ролика (по правилам)') : tr('по правилам: {s} с', { s: ins ? (ins.at >= 30 ? tr('в конце') : ins.at) : 3 }))}"></label>
      <p class="small muted">${esc(tr('Ролик станет длиннее на {s} с. Субтитры на время рекламы скрываются.', { s: Math.round(b.duration * 10) / 10 }))}${b.hasAudio ? '' : ' ' + esc(tr('У баннера нет звука.'))}</p>` : ''}` : ''}`;
  const save = async (patch) => {
    try {
      state.campaign = await api.setBannerOptions(c.id, patch);
      applyCampaign();
    } catch (e) {
      toast(e.message, 'err');
    }
  };
  if ($('#bo-chroma')) $('#bo-chroma').onchange = (e) => save({ chroma: { on: e.target.checked } });
  if ($('#bo-sim')) $('#bo-sim').onchange = (e) => save({ chroma: { on: true, similarity: Number(e.target.value) } });
  if ($('#bo-mode')) $('#bo-mode').onchange = (e) => save({ mode: e.target.value });
  if ($('#bo-at')) $('#bo-at').onchange = (e) => save({ insertAt: e.target.value === '' ? null : Number(e.target.value) });
}
const getK = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
function setK(o, path, v) {
  const ks = path.split('.');
  let cur = o;
  for (const k of ks.slice(0, -1)) cur = cur[k] = { ...(cur[k] || {}) };
  cur[ks[ks.length - 1]] = v;
}
function renderChecklist() {
  const c = state.campaign;
  const k = c.checklist;
  $('#cp-approve-row').classList.toggle('hidden', !k);
  if (!k) {
    $('#cp-check').innerHTML = `<p class="small muted">${esc(tr('Загрузите правила и нажмите «Разобрать правила ИИ» — программа выпишет, что требует кампания: длину клипов, где и когда показывать баннер, что писать в описании. Всё можно поправить руками.'))}</p>`;
    return;
  }
  const num = (key, label, attrs = '') => `<label class="field small">${esc(tr(label))} <input type="number" data-k="${key}" data-t="num" ${attrs} value="${getK(k, key) ?? ''}"></label>`;
  const lines = (key, label) => `<label class="field small">${esc(tr(label))} <textarea rows="2" data-k="${key}" data-t="lines">${esc((getK(k, key) || []).join('\n'))}</textarea></label>`;
  const opts = (map, v) => Object.entries(map).map(([val, l]) => `<option value="${val}" ${val === v ? 'selected' : ''}>${esc(tr(l))}</option>`).join('');
  const bn = k.banner || {};
  $('#cp-check').innerHTML = `
    ${k.summary ? `<p class="small cp-sum">${esc(k.summary)}</p>` : ''}
    <div class="cp-sec"><b>${esc(tr('Клипы'))}</b>
      <div class="row gap">${num('clip.minSec', 'Длина от, с', 'min="1" max="600"')}${num('clip.maxSec', 'до, с', 'min="1" max="600"')}</div>
      ${lines('clip.look', 'Что нарезать (по строке)')}${lines('clip.forbidden', 'Что запрещено (по строке)')}</div>
    <div class="cp-sec"><b>${esc(tr('Баннер'))}</b>
      <div class="row gap"><label class="field small">${esc(tr('Где'))} <select data-k="banner.position" data-t="str">${opts(CP_POS, bn.position || 'top')}</select></label>
      ${num('banner.widthPct', 'Ширина, % кадра', 'min="10" max="300" step="5" placeholder="60"')}${num('banner.yPct', 'Высота центра, % (необяз.)', 'min="0" max="100"')}</div>
      <div class="row gap"><label class="field small">${esc(tr('Когда'))} <select data-k="banner.timing" data-t="str">${opts(CP_TIMING, bn.timing || 'whole')}</select></label>
      ${bn.timing === 'range' ? num('banner.from', 'с, с', 'min="0"') + num('banner.to', 'по, с', 'min="0"') : ''}${bn.timing === 'last' ? num('banner.lastSec', 'последние, с', 'min="1"') : ''}${bn.timing === 'byLength' ? num('banner.shortUnder', 'В конце, если ролик короче, с', 'min="1" placeholder="30"') + num('banner.midUnder', 'Посередине, если не длиннее, с', 'min="1" placeholder="60"') + num('banner.firstAt', 'Иначе первый на, с', 'min="0" placeholder="30"') + num('banner.every', 'и дальше каждые, с', 'min="10" placeholder="60"') : ''}
      ${num('banner.minSeconds', 'Минимум на экране, с', 'min="0"')}</div>
      <p id="cp-banner-vis" class="small muted"></p>
      ${lines('banner.notes', 'Другие требования к баннеру')}</div>
    <div class="cp-sec"><b>${esc(tr('Описание поста'))}</b>
      ${lines('caption.mustInclude', 'Обязательно в описании (текст, ссылки, промокоды — по строке)')}
      <label class="field small">${esc(tr('Обязательные хэштеги'))} <input type="text" data-k="caption.hashtags" data-t="tags" value="${esc((getK(k, 'caption.hashtags') || []).map((h) => '#' + h).join(' '))}"></label>
      <label class="chk small"><input type="checkbox" data-k="caption.disclosure" data-t="bool" ${getK(k, 'caption.disclosure') ? 'checked' : ''}> ${esc(tr('Нужна пометка «реклама» на площадке'))}</label>
      ${lines('caption.notes', 'Другие требования к описанию')}</div>
    <div class="cp-sec"><b>${esc(tr('Оплата'))}</b>
      <div class="row gap">${num('payout.perThousand', 'За 1000 просмотров', 'min="0" step="0.01"')}<label class="field small">${esc(tr('Валюта'))} <input type="text" data-k="payout.currency" data-t="str" value="${esc(getK(k, 'payout.currency') || '')}"></label>${num('payout.minViews', 'Мин. просмотров', 'min="0"')}</div>
      ${k.payout && k.payout.notes ? `<p class="small muted">${esc(k.payout.notes)}</p>` : ''}</div>
    ${lines('other', 'Другие правила')}
    ${(k.platforms || []).length ? `<p class="small muted">${esc(tr('Площадки: {p}', { p: k.platforms.join(', ') }))}</p>` : ''}
    ${(k.quotes || []).length ? `<details class="small"><summary>${esc(tr('Откуда это в правилах ({n})', { n: k.quotes.length }))}</summary>${k.quotes.map((q) => `<p><b>${esc(q.rule)}:</b> «${esc(q.quote)}»</p>`).join('')}</details>` : ''}`;
  for (const el of $$('#cp-check [data-k]')) {
    el.onchange = () => {
      const next = JSON.parse(JSON.stringify(state.campaign.checklist));
      const t = el.dataset.t;
      let v;
      if (t === 'num') v = el.value === '' ? null : Number(el.value);
      else if (t === 'lines') v = el.value.split('\n').map((x) => x.trim()).filter(Boolean);
      else if (t === 'tags') v = ClipCaption.cleanTags(el.value);
      else if (t === 'bool') v = el.checked;
      else v = el.value || null;
      setK(next, el.dataset.k, v);
      saveChecklist(next, el.dataset.k === 'banner.timing');
    };
  }
  updateBannerVis();
  $('#cp-approved').innerHTML = c.approved
    ? `<span class="ok-text">${esc(tr('✓ Правила утверждены — по ним режутся и проверяются клипы'))}</span>`
    : `<span class="warn">${esc(tr('Не утверждены: проверьте пункты выше и нажмите «Утвердить»'))}</span>`;
  $('#cp-approve').classList.toggle('hidden', Boolean(c.approved));
}
let cpSaveTimer = null;
function saveChecklist(next, rerender) {
  state.campaign = { ...state.campaign, checklist: next };
  applyCampaign();
  if (!rerender) renderChecklist();
  clearTimeout(cpSaveTimer);
  const id = state.campaign.id;
  cpSaveTimer = setTimeout(() => {
    api.updateCampaign(id, { checklist: next }).then((c) => {
      if (state.campaign && state.campaign.id === id) state.campaign = { ...state.campaign, updated: c.updated };
    }).catch((e) => toast(e.message, 'err'));
  }, 400);
}
async function setProjectCampaign(id) {
  const p = state.project;
  p.campaign = id || null;
  await api.saveProject(p.dir, { campaign: p.campaign });
  await loadProjectCampaign();
}
$('#cp-select').onchange = () => setProjectCampaign($('#cp-select').value).catch((e) => toast(e.message, 'err'));
$('#cp-new').onclick = async () => {
  const c = await api.createCampaign(tr('Новая кампания'));
  campList = await api.listCampaigns();
  await setProjectCampaign(c.id);
  // новые видео тоже пойдут в эту кампанию
  await api.setActiveCampaign(c.id);
  campList.active = c.id;
  $('#cp-name').focus();
  $('#cp-name').select();
};
$('#cp-delete').onclick = async () => {
  const c = state.campaign;
  if (!c || !(await api.deleteCampaign(c.id))) return;
  campList = await api.listCampaigns();
  await setProjectCampaign(null);
};
$('#cp-name').onchange = async () => {
  const c = state.campaign;
  if (!c) return;
  state.campaign = await api.updateCampaign(c.id, { name: $('#cp-name').value });
  campList = await api.listCampaigns();
  renderCampaignTab();
};
$('#cp-rules-file').onclick = async () => {
  try {
    const c = await api.pickCampaignRules(state.campaign.id);
    if (c) {
      state.campaign = c;
      applyCampaign();
      toast(tr('Правила загружены. Теперь нажмите «Разобрать правила ИИ».'), 'ok');
    }
  } catch (e) {
    toast(e.message, 'err');
  }
};
let cpRulesTimer = null;
$('#cp-rules-text').oninput = () => {
  clearTimeout(cpRulesTimer);
  const id = state.campaign.id;
  cpRulesTimer = setTimeout(async () => {
    state.campaign = await api.updateCampaign(id, { rulesText: $('#cp-rules-text').value });
    renderCampaignTab();
  }, 800);
};
$('#cp-banner-file').onclick = async () => {
  try {
    const id = state.campaign.id;
    const c = await api.pickCampaignBanner(id).then((r) => r);
    if (c) {
      state.campaign = c;
      applyCampaign();
    }
  } catch (e) {
    toast(e.message, 'err');
  }
};
$('#cp-parse').onclick = async () => {
  const c = state.campaign;
  clearTimeout(cpRulesTimer);
  if ($('#cp-rules-text').value.trim() && $('#cp-rules-text').value !== ((c.rules && c.rules.text) || '')) {
    state.campaign = await api.updateCampaign(c.id, { rulesText: $('#cp-rules-text').value });
  }
  if (c.checklist && !confirm(tr('Разобрать правила заново? Ваши правки в пунктах ниже заменятся.'))) return;
  $('#cp-parse').disabled = true;
  $('#cp-parse-status').textContent = tr('ИИ читает правила… обычно 20–60 секунд.');
  try {
    state.campaign = await Tasks.run(tr('Разбор правил «{n}» (ИИ)', { n: c.name }), () => api.parseCampaign(c.id), { est: 40, stallMs: 5 * 60000, kill: () => api.cancelKey('campaign:' + c.id) });
    applyCampaign();
    $('#cp-parse-status').textContent = tr('Готово. Проверьте пункты и нажмите «Утвердить правила».');
  } catch (e) {
    $('#cp-parse-status').textContent = e.message;
  }
  $('#cp-parse').disabled = false;
};
$('#cp-approve').onclick = async () => {
  clearTimeout(cpSaveTimer);
  const c = state.campaign;
  state.campaign = await api.updateCampaign(c.id, { checklist: c.checklist, approved: true });
  applyCampaign();
  toast(tr('Правила утверждены. Новые клипы режутся по ним, баннер вставляется при экспорте.'), 'ok');
};
$('#cp-recut').onclick = () => {
  if (state.campaign && !state.campaign.approved) toast(tr('Правила кампании ещё не утверждены — ИИ возьмёт их как есть.'), 'err');
  $('#btn-ai').click();
};

// ---------- профили ----------
// У каждого профиля свои проекты и свой вход в площадки. Клип грузится в аккаунт профиля своего проекта.
let profInfo = null;
const PF_NAME = { tt: 'TikTok', yt: 'YouTube' };
const profById = (id) => (profInfo && profInfo.list.find((p) => p.id === id)) || (profInfo && profInfo.list[0]) || null;
const curProfile = () => profInfo && profById(profInfo.active);
const projProfile = () => (state.project && state.project.profile) || 'p1';

async function loadProfiles() {
  profInfo = await api.getProfiles();
  renderProfileBar();
  if (!$('#modal-profiles').classList.contains('hidden')) renderProfiles();
  return profInfo;
}

// Вверху всегда видно, куда пойдут загрузки: в редакторе — профиль открытого проекта
// (клипы грузятся в его аккаунты), на главном — профиль, чьи проекты показаны.
const editorOpen = () => Boolean(state.project);
function renderProfileBar() {
  const sel = $('#prof-select');
  sel.innerHTML = profInfo.list.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  sel.value = editorOpen() ? profById(projProfile()).id : profInfo.active;
  sel.title = editorOpen() ? tr('Профиль этого проекта — клипы загружаются в его аккаунты TikTok и YouTube') : '';
  $('#projects-title').textContent = tr('Проекты — {n}', { n: curProfile().name });
}

$('#prof-select').onchange = async (e) => {
  const id = e.target.value;
  if (editorOpen()) {
    // в открытом проекте выбор профиля = куда грузить его клипы: переносим проект в этот профиль
    const p = state.project;
    const from = profById(projProfile());
    const to = profById(id);
    if (!to || to.id === from.id) return renderProfileBar();
    if ((autoRun && autoRun.running) || state.exporting) {
      toast(tr('Сейчас идёт экспорт или публикация — дождитесь конца или остановите, потом меняйте профиль.'), 'err');
      return renderProfileBar();
    }
    if (!confirm(tr('Перенести проект «{p}» из профиля «{a}» в «{b}»?\n\nКлипы этого проекта будут загружаться в аккаунты профиля «{b}».', { p: p.name, a: from.name, b: to.name }))) return renderProfileBar();
    try {
      await api.saveProject(p.dir, { profile: to.id });
      p.profile = to.id;
      profInfo = await api.setActiveProfile(to.id);
      syncPostedView(p); // отметки «выложено» — уже нового профиля; прежние остаются за старым
      scheduleSave();
      renderClipList();
      renderProfileBar();
      if (curClip()) fillPublish(curClip());
      toast(tr('Проект перенесён в профиль «{n}» — клипы будут грузиться туда.', { n: to.name }), 'ok');
    } catch (er) {
      toast(er.message, 'err');
      renderProfileBar();
    }
    return;
  }
  profInfo = await api.setActiveProfile(id);
  renderProfileBar();
  refreshHome();
  toast(tr('Профиль «{n}»', { n: curProfile().name }), 'ok');
};

function accountText(pr, pf) {
  const a = pr.accounts && pr.accounts[pf];
  if (!pr.login[pf]) return `<span class="muted">${tr('вход не выполнен')}</span>`;
  const who = a ? [a.name, a.handle ? '@' + a.handle : ''].filter(Boolean).join(' ') : '';
  return `<span class="ok-text">${tr('вход выполнен')}</span>${who ? ' · ' + esc(who) : ''}`;
}

function renderProfiles() {
  $('#prof-cards').innerHTML = profInfo.list
    .map(
      (pr) => `<div class="prof-card ${pr.id === profInfo.active ? 'cur' : ''}" data-id="${pr.id}">
      <div class="row gap prof-head"><input class="prof-name" type="text" maxlength="40" value="${esc(pr.name)}" />
        ${pr.id === profInfo.active ? `<span class="badge ready">${tr('текущий')}</span>` : `<button class="ghost tiny" data-use>${tr('Перейти')}</button>`}
        ${profInfo.list.length > 1 ? `<button class="ghost tiny danger" data-remove title="${esc(tr('Удалить профиль'))}">${tr('Удалить')}</button>` : ''}</div>
      ${['tt', 'yt']
        .map(
          (pf) => `<div class="prof-acc" data-pf="${pf}"><b>${PF_NAME[pf]}</b><span class="small">${accountText(pr, pf)}</span>
          <span class="row gap"><button class="${pr.login[pf] ? 'ghost' : 'primary'} tiny" data-login>${pr.login[pf] ? tr('Сменить аккаунт') : tr('Войти')}</button>
          ${pr.login[pf] ? `<button class="ghost tiny" data-studio title="${esc(tr('Ролики этого аккаунта: удалить, изменить, проверить запланированные'))}">Studio</button><button class="ghost tiny danger" data-logout>${tr('Выйти')}</button>` : ''}</span></div>`
        )
        .join('')}
      <label class="field small prof-vocab">${tr('Словарь для распознавания речи — имена, игровые и тематические слова через запятую')}
        <textarea rows="2" data-vocab placeholder="${esc(tr('например: Dota 2, керри, саппорт, рампага, Рошан, Мэсси'))}">${esc(pr.vocab || '')}</textarea></label>
    </div>`
    )
    .join('');
  for (const card of $$('#prof-cards .prof-card')) {
    const id = card.dataset.id;
    const inp = $('.prof-name', card);
    inp.onchange = async () => {
      if (!inp.value.trim()) inp.value = profById(id).name;
      profInfo = await api.renameProfile(id, inp.value);
      renderProfileBar();
    };
    const voc = $('[data-vocab]', card);
    if (voc) voc.onchange = async () => {
      profInfo = await api.setProfileVocab(id, voc.value);
      toast(tr('Словарь сохранён — он поможет при следующем распознавании речи в этом профиле.'), 'ok');
    };
    const rm = $('[data-remove]', card);
    if (rm) rm.onclick = async () => {
      // подтверждение и перенос проектов — в главном процессе (там видно, сколько проектов затронет)
      try {
        const wasCur = profInfo.active;
        profInfo = await api.removeProfile(id);
        renderProfileBar();
        renderProfiles();
        if (wasCur !== profInfo.active && !$('#screen-editor').classList.contains('active')) refreshHome();
      } catch (e) {
        toast(e.message, 'err');
      }
    };
    const use = $('[data-use]', card);
    if (use) use.onclick = async () => {
      $('#prof-select').value = id;
      await $('#prof-select').onchange({ target: { value: id } });
      renderProfiles();
    };
    for (const row of $$('.prof-acc', card)) {
      const pf = row.dataset.pf;
      $('[data-login]', row).onclick = async () => {
        try {
          // «Сменить аккаунт» = выйти и войти заново, чтобы площадка не подставила прежний
          if (profById(id).login[pf]) {
            if (!confirm(tr('Выйти из {p} в профиле «{n}» и войти в другой аккаунт?', { p: PF_NAME[pf], n: profById(id).name }))) return;
            await api.profileLogout(id, pf);
          }
          await api.profileLogin(id, pf);
          toast(tr('Войдите в аккаунт в открывшемся окне и закройте его.'), 'ok');
        } catch (e) {
          toast(e.message, 'err');
        }
      };
      const st = $('[data-studio]', row);
      if (st) st.onclick = () => api.profileStudio(id, pf).catch((e) => toast(e.message, 'err'));
      const out = $('[data-logout]', row);
      if (out) out.onclick = async () => {
        if (!confirm(tr('Выйти из {p} в профиле «{n}»?', { p: PF_NAME[pf], n: profById(id).name }))) return;
        profInfo = await api.profileLogout(id, pf);
        renderProfiles();
      };
    }
  }
}

$('#prof-add').onclick = async () => {
  try {
    profInfo = await api.addProfile(tr('Новый профиль'));
    renderProfileBar();
    renderProfiles();
    if (!$('#screen-editor').classList.contains('active')) refreshHome();
    // сразу дать переименовать новый (он стал текущим и стоит последним)
    const inputs = $$('#prof-cards .prof-name');
    const last = inputs[inputs.length - 1];
    if (last) {
      last.focus();
      last.select();
    }
    toast(tr('Профиль добавлен. Назовите его и войдите в TikTok / YouTube.'), 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
};
$('#btn-profiles').onclick = async () => {
  await loadProfiles();
  renderProfiles();
  $('#modal-profiles').classList.remove('hidden');
};
$('#prof-close').onclick = () => $('#modal-profiles').classList.add('hidden');

// окно входа закрыли: обновляем статус и сразу читаем имя аккаунта (и статистику)
api.onProfilesChanged(async ({ id, pf }) => {
  await loadProfiles();
  if (profById(id).login[pf] && (pf === 'tt' || pf === 'yt')) {
    try {
      await api.refreshStats(id, pf);
      await loadProfiles();
      statsCache[id] = null;
      if (!$('#modal-stats').classList.contains('hidden')) openStats(false);
    } catch {}
  }
});

// ---------- статистика ----------
const statsCache = {}; // профиль → данные
let statsPf = 'tt';
let statsSort = 'date';

async function statsFor(id) {
  if (!statsCache[id]) statsCache[id] = await api.getStats(id);
  return statsCache[id];
}

const fmtNum = (n) => (n == null ? '—' : Number(n).toLocaleString(I18n.getLang()));
function fmtAgo(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return tr('только что');
  if (m < 60) return tr('{n} мин назад', { n: m });
  const h = Math.round(m / 60);
  if (h < 48) return tr('{n} ч назад', { n: h });
  return new Date(t).toLocaleDateString(I18n.getLang());
}
const er = (x) => (x.views ? ((x.likes || 0) + (x.comments || 0) + (x.shares || 0)) / x.views : null);
const fmtPct = (v) => (v == null ? '—' : (v * 100).toFixed(1) + '%');

async function openStats(auto = true) {
  const id = profInfo.active;
  $('#stats-title').textContent = tr('Статистика — профиль «{n}»', { n: curProfile().name });
  $('#modal-stats').classList.remove('hidden');
  const data = await statsFor(id);
  renderStats(data);
  // данные старше часа — обновляем сами (если есть вход)
  const d = data[statsPf];
  if (auto && curProfile().login[statsPf] && (!d || Date.now() - d.fetchedAt > 3600000)) refreshStats();
}

async function refreshStats() {
  const id = profInfo.active;
  const pf = statsPf;
  const btn = $('#stats-refresh');
  btn.disabled = true;
  btn.textContent = tr('Обновляю…');
  try {
    statsCache[id] = await Tasks.run(tr('Статистика {p}', { p: PF_NAME[pf] }), () => api.refreshStats(id, pf), { est: 20, key: 'stats:' + id + pf });
    await loadProfiles();
    if (profInfo.active === id) renderStats(statsCache[id]);
  } catch (e) {
    if (!e.reported) toast(e.message, 'err');
  }
  btn.disabled = false;
  btn.textContent = tr('Обновить');
}

function renderStats(data) {
  for (const b of $$('#stats-tabs button')) b.classList.toggle('on', b.dataset.pf === statsPf);
  const pr = curProfile();
  const d = data[statsPf];
  const head = $('#stats-acc');
  if (!pr.login[statsPf] && !d) {
    head.innerHTML = `${tr('В этом профиле нет входа в {p}.', { p: PF_NAME[statsPf] })} <button class="primary tiny" id="stats-login">${tr('Войти')}</button>`;
    $('#stats-login').onclick = () => api.profileLogin(pr.id, statsPf);
    $('#stats-sum').innerHTML = '';
    $('#stats-table').innerHTML = '';
    return;
  }
  const a = d && d.account;
  head.innerHTML = [
    a ? `<b>${esc([a.name, a.handle ? '@' + a.handle : ''].filter(Boolean).join(' '))}</b>` : '',
    d ? tr('обновлено {t}', { t: fmtAgo(d.fetchedAt) }) : tr('ещё не обновлялось'),
    pr.login[statsPf] ? '' : `<span class="err-text">${tr('вход не выполнен')}</span>`,
  ]
    .filter(Boolean)
    .join(' · ');
  if (!d) {
    $('#stats-sum').innerHTML = '';
    $('#stats-table').innerHTML = `<tr><td class="muted">${tr('Нажмите «Обновить».')}</td></tr>`;
    return;
  }
  const items = d.items || [];
  const live = items.filter((x) => !x.scheduled);
  const sum = (k, arr = live) => arr.reduce((s, x) => s + (x[k] || 0), 0);
  const week = live.filter((x) => Date.now() - x.created < 7 * 86400000);
  const gained = live.reduce((s, x) => s + (x.gain > 0 ? x.gain : 0), 0);
  const card = (label, value, sub = '') => `<div class="st-card"><div class="st-v">${value}</div><div class="st-l">${label}</div>${sub ? `<div class="st-s">${sub}</div>` : ''}</div>`;
  $('#stats-sum').innerHTML = [
    card(tr('роликов'), fmtNum(live.length), items.length > live.length ? tr('+{n} запланировано', { n: items.length - live.length }) : ''),
    card(tr('просмотров'), fmtNum(sum('views')), gained && d.prevFetchedAt ? tr('+{n} с {t}', { n: fmtNum(gained), t: fmtAgo(d.prevFetchedAt) }) : ''),
    card(tr('в среднем на ролик'), fmtNum(live.length ? Math.round(sum('views') / live.length) : 0)),
    card(tr('лайков'), fmtNum(sum('likes'))),
    card(tr('комментариев'), fmtNum(sum('comments'))),
    card(tr('вовлечённость'), fmtPct(sum('views') ? (sum('likes') + sum('comments') + sum('shares')) / sum('views') : null)).replace('class="st-card"', `class="st-card" title="${esc(tr('(лайки+комм.+репосты) / просмотры'))}"`),
    card(tr('за 7 дней'), fmtNum(sum('views', week)), tr('{n} роликов', { n: week.length })),
  ].join('');
  const sorted = [...items].sort((x, y) =>
    statsSort === 'views' ? (y.views || 0) - (x.views || 0) : statsSort === 'er' ? (er(y) || 0) - (er(x) || 0) : (y.scheduled || y.created || 0) - (x.scheduled || x.created || 0)
  );
  const best = Math.max(1, ...live.map((x) => x.views || 0));
  const dt = (t) => new Date(t).toLocaleString(I18n.getLang(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  $('#stats-table').innerHTML =
    `<tr><th></th><th>${tr('Ролик')}</th><th>${tr('Дата')}</th><th class="num">${tr('Просмотры')}</th><th class="num">${tr('Лайки')}</th><th class="num">${tr('Комм.')}</th>${statsPf === 'tt' ? `<th class="num">${tr('Репосты')}</th>` : ''}<th class="num">${tr('Вовлеч.')}</th></tr>` +
    sorted
      .map(
        (x) => `<tr class="st-row" data-url="${esc(x.url)}">
        <td class="st-cover">${x.cover ? `<img src="${esc(x.cover)}" loading="lazy" referrerpolicy="no-referrer" />` : ''}</td>
        <td class="st-title">${esc(x.title || tr('Без названия'))}${x.private ? ` <span class="muted small">🔒 ${tr('только я')}</span>` : ''}</td>
        <td class="small">${x.scheduled ? `📅 ${dt(x.scheduled)}` : dt(x.created)}</td>
        <td class="num"><div class="st-bar"><i style="width:${x.scheduled ? 0 : Math.round(((x.views || 0) / best) * 100)}%"></i></div>${x.scheduled ? '—' : fmtNum(x.views)}${x.gain > 0 ? ` <span class="ok-text small">+${fmtNum(x.gain)}</span>` : ''}</td>
        <td class="num">${x.scheduled ? '—' : fmtNum(x.likes)}</td><td class="num">${x.scheduled ? '—' : fmtNum(x.comments)}</td>
        ${statsPf === 'tt' ? `<td class="num">${x.scheduled ? '—' : fmtNum(x.shares)}</td>` : ''}<td class="num">${x.scheduled ? '—' : fmtPct(er(x))}</td></tr>`
      )
      .join('');
  for (const row of $$('#stats-table .st-row')) row.onclick = () => api.openExternal(row.dataset.url);
  // подписанные ссылки на обложки TikTok со временем истекают — тогда просто без картинки
  for (const img of $$('#stats-table .st-cover img')) img.addEventListener('error', () => img.replaceWith(Object.assign(document.createElement('div'), { className: 'st-nocover' })));
}

$('#btn-stats').onclick = () => openStats(true);
$('#stats-close').onclick = () => $('#modal-stats').classList.add('hidden');
$('#stats-refresh').onclick = refreshStats;
$('#stats-sort').onchange = (e) => {
  statsSort = e.target.value;
  statsFor(profInfo.active).then(renderStats);
};
for (const b of $$('#stats-tabs button')) {
  b.onclick = () => {
    statsPf = b.dataset.pf;
    openStats(true);
  };
}

// клип ↔ ролик на площадке: по заголовку-хуку в начале описания
const normT = (s) => String(s || '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function clipStats(c) {
  const data = statsCache[projProfile()];
  if (!data || !c.title) return {};
  const key = normT(c.title);
  if (key.length < 6) return {};
  const out = {};
  for (const pf of ['tt', 'yt']) {
    const items = (data[pf] && data[pf].items) || [];
    const hit = items.find((x) => normT(x.title).startsWith(key));
    if (hit) out[pf] = hit;
  }
  return out;
}
function clipViewsBadge(c) {
  const s = clipStats(c);
  const parts = ['tt', 'yt'].filter((pf) => s[pf]).map((pf) => `${PF_SHORT[pf]} ${s[pf].scheduled ? '📅' : '👁 ' + fmtNum(s[pf].views)}`);
  return parts.length ? `<span class="c-views" title="${esc(tr('Статистика с площадки'))}">${parts.join(' · ')}</span>` : '';
}
// после загрузки статистики: найденные на площадке клипы отмечаем «выложено»
async function syncPostedFromStats() {
  const p = state.project;
  if (!p) return;
  await statsFor(projProfile()).catch(() => null);
  let changed = false;
  for (const c of p.clips) {
    const s = clipStats(c);
    for (const pf of ['tt', 'yt']) {
      if (s[pf] && !(c.posted && c.posted[pf])) {
        markPosted(c, pf, true);
        changed = true;
      }
    }
  }
  if (changed) scheduleSave();
  renderClipList();
  const c = curClip();
  if (c) fillPublish(c);
}

// Запуск: язык интерфейса → перевод разметки → главный экран (или проект, открытый до смены языка).
(async () => {
  try {
    const s = await api.getSettings();
    I18n.setLang(s.uiLang);
    document.documentElement.lang = s.uiLang;
    I18n.translateDom(document.body);
    installHelp();
    showAppVersion();
    await refreshHome();
    const reopen = sessionStorage.getItem('reopen');
    sessionStorage.removeItem('reopen');
    if (reopen) openProject(reopen);
  } catch (e) {
    toast(e.message, 'err');
  }
})();
