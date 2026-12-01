const { app, BrowserWindow, ipcMain, dialog, shell, Menu, Notification } = require('electron');
// для проверки из исходников: отдельная папка данных, не мешающая установленной программе
if (process.env.AICLIPPER_USERDATA && !app.isPackaged) app.setPath('userData', process.env.AICLIPPER_USERDATA);
const { t: tr, setLang } = require('./shared/i18n');
const path = require('path');
const fs = require('fs');
const settings = require('./lib/settings');
const models = require('./lib/models');
const projects = require('./lib/projects');
const ai = require('./lib/ai');
const exporter = require('./lib/exporter');
const faces = require('./lib/faces');
const publish = require('./lib/publish');
const campaigns = require('./lib/campaigns');
const profiles = require('./lib/profiles');
const stats = require('./lib/stats');
const { bins, cancel, run, findBin } = require('./lib/tools');

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#0e0f13',
    titleBarStyle: 'hiddenInset',
    title: 'AIClipper',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // экспорт рисует субтитры в окне; без этого в свёрнутом/закрытом другими окнами окне Chromium
      // замедляет страницу, и рендер оверлея растягивается в десятки раз
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

const send = (channel, payload) => win && !win.isDestroyed() && win.webContents.send(channel, payload);

// Ошибки возвращаем как { error } — так текст доходит до интерфейса без обёрток Electron.
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      if (!e.cancelled) console.error(`[${channel}]`, e);
      return { ok: false, error: e.message || String(e), cancelled: Boolean(e.cancelled) };
    }
  });
}

function withWords(project) {
  return {
    ...project,
    words: projects.loadWords(project) || [],
    peaks: projects.loadPeaks(project),
    faces: faces.load(project).samples,
    camBoxes: faces.load(project).boxes || [],
    silences: projects.loadSilences(project),
  };
}

handle('deps:check', () => {
  const b = bins();
  return { ...b, brew: findBin('brew'), models: models.list() };
});

function missingFormulas() {
  const b = bins();
  const out = [];
  if (!b.ffmpeg || !b.ffprobe) out.push('ffmpeg');
  if (!b.ytdlp) out.push('yt-dlp');
  if (!b.whisper) out.push('whisper-cpp');
  return out;
}

// Установка ffmpeg / yt-dlp / whisper-cpp. Если Homebrew есть — ставим прямо из приложения
// с выводом прогресса; если нет — открываем Терминал со скриптом (там понадобится пароль).
handle('deps:install', async () => {
  const formulas = missingFormulas();
  if (!formulas.length) return { done: true };
  const brew = findBin('brew');
  if (brew) {
    await run(brew, ['install', ...formulas], {
      key: 'deps',
      onStdout: (s) => send('deps:log', s),
      onStderr: (s) => send('deps:log', s),
    });
    return { done: true };
  }
  const script = path.join(app.getPath('userData'), 'install-dependencies.command');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(
    script,
    `#!/bin/bash
echo "=== ${tr('Установка Homebrew (понадобится пароль от Mac)')} ==="
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || exit 1
if [ -x /opt/homebrew/bin/brew ]; then eval "$(/opt/homebrew/bin/brew shellenv)"; else eval "$(/usr/local/bin/brew shellenv)"; fi
echo "=== ${tr('Установка {list}', { list: formulas.join(', ') })} ==="
brew install ${formulas.join(' ')} && echo && echo "${tr('Готово! Вернитесь в AIClipper и нажмите «Проверить снова».')}"
`,
    { mode: 0o755 }
  );
  await shell.openPath(script);
  return { done: false, terminal: true };
});

// ---------- Подключение Claude по подписке ----------

handle('claude:status', () => ai.claudeStatus());

function writeCommand(name, body) {
  const script = path.join(app.getPath('userData'), name);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `#!/bin/bash\nunset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL\nexport PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"\n${body}\n`, { mode: 0o755 });
  return script;
}

// Ставит Claude Code (если его нет) и открывает вход аккаунтом Claude в Терминале.
handle('claude:connect', async () => {
  let st = await ai.claudeStatus();
  if (!st.installed) {
    const npm = findBin('npm');
    if (npm) {
      send('deps:log', tr('Устанавливаю Claude Code…') + '\n');
      await run(npm, ['install', '-g', '@anthropic-ai/claude-code'], {
        key: 'claude-install',
        onStdout: (s) => send('deps:log', s),
        onStderr: (s) => send('deps:log', s),
      });
      st = await ai.claudeStatus();
    }
  }
  if (st.loggedIn) return st;
  const body = st.installed
    ? `echo "=== ${tr('Вход в Claude')} ==="\necho "${tr('Откроется браузер: войдите аккаунтом с подпиской Claude Pro.')}"\nclaude auth login --claudeai && echo && echo "${tr('Готово! Вернитесь в AIClipper.')}"`
    : `echo "=== ${tr('Установка Claude Code')} ==="\ncurl -fsSL https://claude.ai/install.sh | bash || exit 1\necho "=== ${tr('Вход в Claude')} ==="\nclaude auth login --claudeai && echo && echo "${tr('Готово! Вернитесь в AIClipper.')}"`;
  await shell.openPath(writeCommand('connect-claude.command', body));
  return { ...st, terminal: true };
});

// ---------- Подключение Gemini (Antigravity CLI из приложения Gemini) ----------
handle('gemini:status', () => ai.geminiStatus());
// Открывает agy в Терминале: при первом запуске он даёт ссылку/открывает браузер для входа Google-аккаунтом.
handle('gemini:connect', async () => {
  const st = await ai.geminiStatus();
  if (!st.installed || st.loggedIn) return st;
  const body = `echo "=== ${tr('Вход в Gemini')} ==="
echo "${tr('Войдите Google-аккаунтом в открывшемся браузере (или по ссылке ниже). Когда вход завершится, закройте это окно и нажмите «Проверить» в AIClipper.')}"
echo
"${st.path}"`;
  await shell.openPath(writeCommand('connect-gemini.command', body));
  return { ...st, terminal: true };
});

// Исправить ослышки в субтитрах (Claude): scope 'clip' — один клип, 'clips' — все клипы проекта
handle('ai:fixTranscript', async (dir, scope, clipId) => {
  const s = settings.load();
  const p = projects.load(dir);
  const words = projects.loadWords(p);
  if (!words) throw new Error(tr('Нет транскрипта'));
  const clips = scope === 'clip' ? (p.clips || []).filter((c) => c.id === clipId) : p.clips || [];
  if (!clips.length) throw new Error(tr('Нет клипов'));
  const idx = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (String(w.t || '').trim() && clips.some((c) => w.e > c.start - 1 && w.s < c.end + 1)) idx.push(i);
  }
  const prof = (s.profiles || []).find((x) => x && x.id === (p.profile || 'p1'));
  const camp = campaigns.forProject(p);
  const fixes = await ai.fixTranscript({
    project: p, words, indices: idx, settings: s, key: 'ai:' + dir,
    vocab: (prof && prof.vocab) || '', campaignName: (camp && camp.name) || '',
    onProgress: (pct) => send('ai:progress', { dir, pct, phase: 'fix' }),
  });
  for (const f of fixes) words[f.i].t = f.t;
  if (fixes.length) projects.saveWords(p, words);
  return { words, fixes, checked: idx.length };
});
handle('ai:clipAction', async (dir, clip, action) => {
  const s = settings.load();
  const p = projects.load(dir);
  const words = projects.loadWords(p);
  return ai.clipAction({ project: p, words, clip, action, settings: s, key: 'ai:' + dir, campaign: campaigns.forProject(p) });
});

// Лица для отрезка (по требованию из редактора, когда клип сдвинули или добавили).
handle('faces:ensure', async (dir, start, end) => {
  const p = projects.load(dir);
  const data = await faces.ensure(p, [[start - 1, end + 1]], () => {}, 'faces:' + dir);
  return { samples: data.samples, boxes: data.boxes || [] };
});

handle('settings:get', () => settings.load());
handle('settings:set', (patch) => {
  const s = settings.save(patch);
  setLang(s.uiLang);
  buildMenu();
  return s;
});

handle('models:download', (file) =>
  models.download(file, (p) => send('models:progress', { file, ...p }))
);

handle('dialog:openVideo', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: tr('Видео'), extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v', 'avi', 'flv', 'ts'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

handle('dialog:chooseFolder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

handle('projects:list', () => {
  const s = settings.load();
  const cur = profiles.active(s).id;
  return projects.listAll(s.outputDir).filter((p) => profiles.valid(p.profile) === cur);
});

handle('project:create', (source) => {
  const s = settings.load();
  if (!projects.isUrl(source) && !fs.existsSync(source)) throw new Error(tr('Файл не найден: {path}', { path: source }));
  const camp = s.activeCampaign && campaigns.get(s.activeCampaign) ? s.activeCampaign : null;
  return projects.create({ source, outputDir: s.outputDir, profile: profiles.active(s).id, campaign: camp, cutMode: s.cutMode });
});

// ---------- фоновая обработка ----------
// Обработка идёт в главном процессе и не зависит от экрана: можно уйти в список проектов.
const jobs = new Map(); // dir → { promise, overall, startedAt }
const WEIGHTS = { download: 15, probe: 1, audio: 4, transcribe: 60, ai: 15, faces: 5 };

function notify(title, body, dir) {
  if (!Notification.isSupported()) return;
  if (win && win.isFocused()) return; // окно перед глазами — хватит сообщения внутри
  const n = new Notification({ title, body, silent: false });
  n.on('click', () => {
    if (!win) return;
    win.show();
    win.focus();
    if (dir) send('open-project', dir);
  });
  n.show();
}

function updateDock() {
  if (!win || win.isDestroyed()) return;
  const active = [...jobs.values()];
  if (exportProgress != null) win.setProgressBar(exportProgress / 100);
  else if (active.length) win.setProgressBar(Math.min(...active.map((j) => j.overall)) / 100);
  else win.setProgressBar(-1);
}
let exportProgress = null;

handle('project:process', (dir) => {
  if (jobs.has(dir)) return jobs.get(dir).promise;
  const s = settings.load();
  const p0 = projects.load(dir);
  const weights = { ...WEIGHTS, download: p0.sourceUrl ? WEIGHTS.download : 0 };
  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  const order = Object.keys(WEIGHTS);
  const job = { overall: 0, startedAt: Date.now(), stagePct: {} };
  const emit = (stage, pct, message, extra = {}) => {
    if (pct != null) job.stagePct[stage] = pct;
    const idx = order.indexOf(stage);
    let done = 0;
    order.forEach((st, i) => {
      if (i < idx) done += weights[st];
      else if (i === idx) done += (weights[st] * (job.stagePct[st] || 0)) / 100;
    });
    job.overall = Math.min(100, (done / total) * 100);
    const elapsed = (Date.now() - job.startedAt) / 1000;
    const eta = job.overall > 4 && elapsed > 5 ? (elapsed * (100 - job.overall)) / job.overall : null;
    send('project:progress', { dir, stage, pct, message, overall: job.overall, eta, ...extra });
    updateDock();
  };
  job.promise = (async () => {
    try {
      const p = await projects.processProject(dir, s, emit);
      notify(tr('Клипы готовы'), tr('{name}: найдено клипов — {n}', { name: p.name, n: p.clips.length }), dir);
      return withWords(p);
    } catch (e) {
      if (!e.cancelled) notify(tr('Ошибка обработки'), `${p0.name}: ${e.message}`, dir);
      throw e;
    } finally {
      jobs.delete(dir);
      updateDock();
    }
  })();
  jobs.set(dir, job);
  return job.promise;
});

handle('jobs:list', () => [...jobs.entries()].map(([dir, j]) => ({ dir, overall: j.overall })));

handle('app:exportProgress', (pct) => {
  exportProgress = pct;
  updateDock();
});
handle('app:notify', ({ title, body, dir }) => notify(title, body, dir));
handle('app:info', () => {
  const pkg = require('../package.json');
  return { version: pkg.version || app.getVersion(), releaseDate: pkg.releaseDate || null };
});

handle('project:cancel', (dir) => cancel(dir));

handle('project:load', (dir) => {
  const p = projects.load(dir);
  // «подписи.md» старых экспортов приводим к текущим правилам (например, без ника стримера)
  try {
    exporter.syncCaptions(p);
  } catch {}
  return withWords(p);
});

handle('project:save', (dir, patch) => {
  const p = projects.load(dir);
  // страховка: если клипы вдруг пропадают целиком, прежний файл проекта сохраняем рядом — их можно вернуть
  if (patch.clips && !patch.clips.length && (p.clips || []).length) {
    try {
      fs.writeFileSync(path.join(dir, `project.backup-${Date.now()}.json`), JSON.stringify(p));
    } catch {}
    console.warn('[project:save] clips became empty, backup written', dir);
  }
  if (patch.clips) p.clips = patch.clips;
  if (patch.style) p.style = patch.style;
  if (patch.name) p.name = patch.name;
  if (patch.profile) p.profile = profiles.valid(patch.profile);
  if ('campaign' in patch) p.campaign = patch.campaign && campaigns.get(patch.campaign) ? patch.campaign : null;
  projects.save(p);
  if (patch.words) projects.saveWords(p, patch.words);
  // «подписи.md» рядом с клипами — всегда как в программе (хэштег стёрли — исчез и там)
  if (patch.clips || patch.style) exporter.syncCaptions(p);
  return true;
});

handle('project:delete', async (dir) => {
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [tr('Переместить в Корзину'), tr('Отмена')],
    defaultId: 1,
    cancelId: 1,
    message: tr('Удалить проект?'),
    detail: tr('Папка проекта (скачанное видео, транскрипт и экспортированные клипы) будет перемещена в Корзину. Исходный файл с вашего диска не удаляется.'),
  });
  if (r.response !== 0) return false;
  await shell.trashItem(dir);
  return true;
});

handle('ai:findClips', async (dir, opts) => {
  const s = settings.load();
  const p = projects.load(dir);
  const words = projects.loadWords(p);
  if (!words) throw new Error(tr('Нет транскрипта'));
  const common = { project: p, words, settings: s, key: 'ai:' + dir, peaks: projects.loadPeaks(p), campaign: campaigns.forProject(p), ...opts };
  if (opts && opts.mode === 'whole') {
    // всё видео целиком: клипы подряд заменяют прежние
    p.clips = await ai.segmentVideo({ ...common, onProgress: (pct) => send('ai:progress', { dir, pct }) });
    p.cutMode = 'whole';
  } else {
    p.clips = await ai.findClips(common);
    if (opts && opts.mode === 'moments') p.cutMode = 'moments';
  }
  projects.save(p);
  await projects.frameClips(p, (pct) => send('ai:progress', { dir, pct, phase: 'faces' }), 'ai:' + dir);
  return p.clips;
});

handle('export:clip', async ({ dir, clip, index, frames, key, style }) => {
  const s = settings.load();
  const p = projects.load(dir);
  const camp = p.campaign ? await campaigns.ensureBannerMeta(p.campaign) : null;
  const banner =
    camp && camp.banner && camp.banner.path
      ? { ...camp.banner, cfg: (camp.checklist && camp.checklist.banner) || { position: 'top', widthPct: 60, timing: 'whole' } }
      : null;
  if (style) p.style = style; // свежий стиль из редактора (текст кампании)
  const words = projects.loadWords(p) || [];
  return exporter.exportClip({ project: p, clip, index, frames, settings: s, key, words, peaks: projects.loadPeaks(p), banner }, (pct) =>
    send('export:progress', { key, clipId: clip.id, pct })
  );
});

handle('export:cancel', (key) => cancel(key));
handle('export:dir', (dir, style) => {
  const p = projects.load(dir);
  if (style) p.style = style;
  return exporter.clipsDir(p);
});
handle('export:report', (dir, style, md) => {
  const p = projects.load(dir);
  if (style) p.style = style;
  const d = exporter.clipsDir(p);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, tr('отчёт') + '.md');
  fs.writeFileSync(f, md);
  return f;
});

// Публикация: страница загрузки площадки в окне приложения, файл прикрепляется сам.
handle('publish:open', (platform, file, opts) => {
  if (!file || !fs.existsSync(file)) throw new Error(tr('Файл клипа не найден — экспортируйте его заново'));
  const clipId = opts && opts.clipId;
  publish.open(platform, file, opts, (type, data) => win && !win.isDestroyed() && win.webContents.send('publish-event', { platform, type, clipId, text: data && data.text, ok: data && data.ok }));
  return true;
});
// Пакетная публикация: окно загрузки само проверяет подпись и время и нажимает «Запланировать».
// Ответ — когда TikTok принял публикацию или когда что-то не сошлось (тогда окно остаётся открытым).
handle('publish:auto', (platform, file, opts) => {
  if (!file || !fs.existsSync(file)) throw new Error(tr('Файл клипа не найден — экспортируйте его заново'));
  if (platform !== 'tt') throw new Error('unsupported');
  // Ответ приходит всегда: результат окна, закрытие окна (любым путём), сбой открытия или общий предел
  // 35 минут (загрузка ≤10 + проверки TikTok ≤15 + нажатие ≤2 + запас). Если «Запланировать» уже нажата —
  // ответ «проверьте» (unsure), чтобы очередь не повторила клип и ролик не ушёл дважды.
  return new Promise((resolve) => {
    let settled = false;
    let sess = null;
    let timer = null;
    const fin = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    try {
      sess = publish.open(platform, file, { ...opts, auto: true }, (type, data) => {
        // что сейчас делает окно — в программу (строка очереди, центр задач)
        if (type === 'state') send('publish-event', { platform, type, clipId: opts && opts.clipId, text: data && data.text, auto: true });
        if (type === 'auto-done' || type === 'auto-failed') fin(data);
        else if (type === 'closed') fin(data || { ok: false, unsure: Boolean(sess && sess.ctx && sess.ctx.clicked), note: tr('окно загрузки закрыли раньше, чем всё закончилось') });
      });
    } catch (e) {
      return fin({ ok: false, note: e.message });
    }
    if (sess && sess.win) sess.win.once('closed', () => setTimeout(() => fin({ ok: false, unsure: Boolean(sess.ctx && sess.ctx.clicked), note: tr('окно загрузки закрылось') }), 0));
    timer = setTimeout(() => {
      const clicked = Boolean(sess && sess.ctx && sess.ctx.clicked);
      if (!clicked && sess && sess.win && !sess.win.isDestroyed()) sess.win.close();
      fin({ ok: false, unsure: clicked, note: clicked ? tr('TikTok не ответил за 35 минут после нажатия — проверьте в TikTok Studio') : tr('за 35 минут не получилось — окно закрыто, клип не опубликован') });
    }, 35 * 60000);
  });
});
// Профили: свои проекты и свой вход в площадки
async function profilesInfo() {
  const s = settings.load();
  const list = profiles.list(s);
  const out = [];
  for (const pr of list) {
    const st = stats.load(pr.id);
    const accounts = {};
    for (const pf of ['tt', 'yt']) if (st[pf] && st[pf].account) accounts[pf] = st[pf].account;
    out.push({ ...pr, login: await profiles.status(pr.id), accounts });
  }
  return { list: out, active: profiles.active(s).id };
}
handle('profiles:get', profilesInfo);
handle('profiles:setActive', (id) => {
  settings.save({ activeProfile: profiles.valid(id) });
  return profilesInfo();
});
handle('profiles:rename', (id, name) => {
  const s = settings.load();
  const list = profiles.list(s).map((p) => (p.id === id ? { ...p, name: String(name || '').trim().slice(0, 40) } : p));
  settings.save({ profiles: list.map(({ id: i, name: n, vocab: v }) => ({ id: i, name: n, vocab: v || '' })), profilesCustom: Boolean(s.profilesCustom) });
  return profilesInfo();
});
// словарь профиля для распознавания речи: имена, игровые и тематические слова
handle('profiles:setVocab', (id, vocab) => {
  const s = settings.load();
  const list = profiles.list(s).map((p) => (p.id === id ? { ...p, vocab: String(vocab || '').slice(0, 600) } : p));
  settings.save({ profiles: list.map(({ id: i, name: n, vocab: v }) => ({ id: i, name: n, vocab: v || '' })), profilesCustom: Boolean(s.profilesCustom) });
  return profilesInfo();
});
// Распознать речь заново (лучше качество): новый транскрипт; вырезанные вручную слова сбрасываются (их номера меняются)
handle('project:retranscribe', async (dir) => {
  const s = settings.load();
  const p = projects.load(dir);
  const emit = (stage, pct, message, extra = {}) => send('project:progress', { dir, stage, pct, message, overall: pct == null ? undefined : pct, ...extra });
  const words = await projects.transcribe(p, s, emit);
  for (const c of p.clips || []) delete c.wordCuts;
  projects.save(p);
  return { words: projects.loadWords(p), clips: p.clips };
});
handle('profiles:add', (name) => {
  const id = profiles.add(name);
  settings.save({ activeProfile: id });
  return profilesInfo();
});
// Удалить профиль: спросить, выйти из его аккаунтов, перенести его проекты в другой профиль
handle('profiles:remove', async (id) => {
  const s = settings.load();
  const all = profiles.list(s);
  const pr = all.find((p) => p.id === id);
  if (!pr) return profilesInfo();
  if (all.length <= 1) throw new Error(tr('Нельзя удалить единственный профиль'));
  const target = all.find((p) => p.id !== id);
  const mine = projects.listAll(s.outputDir).filter((p) => profiles.valid(p.profile) === id);
  // AICLIPPER_TEST_YES — только для проверки из исходников: ответить «Удалить» без окна
  const r = process.env.AICLIPPER_TEST_YES && !app.isPackaged ? { response: 0 } : await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [tr('Удалить'), tr('Отмена')],
    defaultId: 1,
    cancelId: 1,
    message: tr('Удалить профиль «{n}»?', { n: pr.name }),
    detail:
      tr('Вход в TikTok и YouTube в этом профиле будет стёрт.') +
      (mine.length ? '\n' + tr('Его проекты ({k}) перейдут в профиль «{t}» — сами проекты и клипы не удаляются.', { k: mine.length, t: target.name }) : ''),
  });
  if (r.response !== 0) return profilesInfo();
  for (const it of mine) {
    try {
      const p = projects.load(it.dir);
      p.profile = target.id;
      projects.save(p);
    } catch {}
  }
  await profiles.remove(id);
  try {
    fs.rmSync(path.join(app.getPath('userData'), 'stats', id + '.json'), { force: true });
  } catch {}
  return profilesInfo();
});
handle('profiles:login', (id, pf) => profiles.login(id, pf, () => send('profiles-changed', { id, pf })));
handle('profiles:studio', (id, pf) => profiles.login(id, pf, () => {}, true));
handle('profiles:logout', async (id, pf) => {
  await profiles.logout(id, pf);
  return profilesInfo();
});
// ---------- кампании ----------
handle('campaigns:list', () => ({ list: campaigns.list(), active: settings.load().activeCampaign || null }));
handle('campaigns:get', (id) => campaigns.ensureBannerMeta(id));
handle('campaigns:create', (name) => campaigns.create(name));
handle('campaigns:update', (id, patch) => campaigns.update(id, patch));
handle('campaigns:setActive', (id) => {
  settings.save({ activeCampaign: id && campaigns.get(id) ? id : null });
  return true;
});
handle('campaigns:delete', async (id) => {
  const c = campaigns.get(id);
  if (!c) return false;
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [tr('Удалить'), tr('Отмена')],
    defaultId: 1,
    cancelId: 1,
    message: tr('Удалить кампанию «{n}»?', { n: c.name }),
    detail: tr('Удалятся её правила и баннер в программе. Проекты и готовые клипы останутся.'),
  });
  if (r.response !== 0) return false;
  campaigns.remove(id);
  if (settings.load().activeCampaign === id) settings.save({ activeCampaign: null });
  return true;
});
handle('campaigns:pickRules', async (id) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: tr('Правила кампании'), extensions: campaigns.RULE_EXT }] });
  return r.canceled ? null : campaigns.setRulesFile(id, r.filePaths[0]);
});
handle('campaigns:pickBanner', async (id) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: tr('Баннер'), extensions: [...campaigns.IMAGE_EXT, ...campaigns.VIDEO_EXT] }] });
  return r.canceled ? null : campaigns.setBannerFile(id, r.filePaths[0]);
});
handle('campaigns:setRulesFile', (id, file) => campaigns.setRulesFile(id, file));
handle('campaigns:setBannerFile', (id, file) => campaigns.setBannerFile(id, file));
handle('campaigns:bannerOptions', (id, patch) => campaigns.setBannerOptions(id, patch));
// ИИ разбирает правила в чек-лист; утверждает его человек
handle('campaigns:parse', async (id) => {
  const c = campaigns.get(id);
  if (!c) throw new Error(tr('Кампания не найдена'));
  const checklist = await ai.parseCampaign({ campaign: c, settings: settings.load(), key: 'campaign:' + id });
  return campaigns.update(id, { checklist, approved: false });
});

handle('stats:get', (id) => stats.load(id));
handle('stats:refresh', async (id, pf) => {
  try {
    return await stats.refresh(id, pf);
  } catch (e) {
    if (e.code === 'login') throw new Error(tr('Нет входа в {p} в этом профиле — нажмите «Войти»', { p: profiles.PLATFORMS[pf].name }));
    throw new Error(tr('Не удалось прочитать статистику {p}: {e}', { p: profiles.PLATFORMS[pf].name, e: e.message }));
  }
});

// клип поменяли, пока окно загрузки открыто (время, подпись) — окно подхватывает новое
handle('publish:update', (clipId, patch) => publish.update(clipId, patch));
handle('publish:stopAuto', () => publish.stopAuto());
handle('publish:browser', (platform, file, text, planned) => {
  if (text) require('electron').clipboard.writeText(text);
  publish.openInBrowser(platform, planned);
  if (file && fs.existsSync(file)) shell.showItemInFolder(file);
});

handle('shell:show', (p) => shell.showItemInFolder(p));
handle('shell:open', (p) => shell.openPath(fs.existsSync(p) ? p : path.dirname(p)));
handle('shell:openExternal', (url) => {
  if (/^https:\/\//.test(url)) return shell.openExternal(url);
});

// Меню: «Отменить/Повторить» отдаём в окно — там решается, отменять ввод текста или правку клипа.
function buildMenu() {
  const toRenderer = (cmd) => () => win && win.webContents.send('menu', cmd);
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: tr('Правка'),
        submenu: [
          { label: tr('Отменить'), accelerator: 'CmdOrCtrl+Z', click: toRenderer('undo') },
          { label: tr('Повторить'), accelerator: 'Shift+CmdOrCtrl+Z', click: toRenderer('redo') },
          { type: 'separator' },
          { role: 'cut', label: tr('Вырезать') },
          { role: 'copy', label: tr('Скопировать') },
          { role: 'paste', label: tr('Вставить') },
          { role: 'selectAll', label: tr('Выбрать всё') },
        ],
      },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ])
  );
}

// Проверка обновлений: смотрим последний релиз на GitHub (никаких данных о пользователе не отправляется).
async function checkUpdates() {
  if (!settings.load().checkUpdates) return;
  try {
    const res = await fetch('https://api.github.com/repos/dissimilatee/AIClipper/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AIClipper' },
    });
    if (!res.ok) return;
    const rel = await res.json();
    const latest = String(rel.tag_name || '').replace(/^v/, '');
    const cmp = (a, b) => {
      const x = a.split('.').map(Number);
      const y = b.split('.').map(Number);
      for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
      return 0;
    };
    if (!latest || cmp(latest, app.getVersion()) <= 0) return;
    const dmg = (rel.assets || []).find((a) => /arm64\.dmg$/.test(a.name));
    send('update-available', { version: latest, notes: rel.body || '', url: rel.html_url, download: dmg ? dmg.browser_download_url : rel.html_url });
  } catch {}
}

app.whenReady().then(() => {
  setLang(settings.load().uiLang);
  buildMenu();
  createWindow();
  win.webContents.once('did-finish-load', () => setTimeout(checkUpdates, 3000));
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});
app.on('window-all-closed', () => app.quit());
