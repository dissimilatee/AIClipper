const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const settings = require('./lib/settings');
const models = require('./lib/models');
const projects = require('./lib/projects');
const ai = require('./lib/ai');
const exporter = require('./lib/exporter');
const faces = require('./lib/faces');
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
echo "=== Установка Homebrew (понадобится пароль от Mac) ==="
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || exit 1
if [ -x /opt/homebrew/bin/brew ]; then eval "$(/opt/homebrew/bin/brew shellenv)"; else eval "$(/usr/local/bin/brew shellenv)"; fi
echo "=== Установка ${formulas.join(', ')} ==="
brew install ${formulas.join(' ')} && echo && echo "Готово! Вернитесь в AIClipper и нажмите «Проверить снова»."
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
      send('deps:log', 'Устанавливаю Claude Code…\n');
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
    ? `echo "=== Вход в Claude ==="\necho "Откроется браузер: войдите аккаунтом с подпиской Claude Pro."\nclaude auth login --claudeai && echo && echo "Готово! Вернитесь в AIClipper."`
    : `echo "=== Установка Claude Code ==="\ncurl -fsSL https://claude.ai/install.sh | bash || exit 1\necho "=== Вход в Claude ==="\nclaude auth login --claudeai && echo && echo "Готово! Вернитесь в AIClipper."`;
  await shell.openPath(writeCommand('connect-claude.command', body));
  return { ...st, terminal: true };
});

handle('ai:clipAction', async (dir, clip, action) => {
  const s = settings.load();
  const p = projects.load(dir);
  const words = projects.loadWords(p);
  return ai.clipAction({ project: p, words, clip, action, settings: s, key: 'ai:' + dir });
});

// Лица для отрезка (по требованию из редактора, когда клип сдвинули или добавили).
handle('faces:ensure', async (dir, start, end) => {
  const p = projects.load(dir);
  const data = await faces.ensure(p, [[start - 1, end + 1]], () => {}, 'faces:' + dir);
  return data.samples;
});

handle('settings:get', () => settings.load());
handle('settings:set', (patch) => settings.save(patch));

handle('models:download', (file) =>
  models.download(file, (p) => send('models:progress', { file, ...p }))
);

handle('dialog:openVideo', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Видео', extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v', 'avi', 'flv', 'ts'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

handle('dialog:chooseFolder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

handle('projects:list', () => projects.listAll(settings.load().outputDir));

handle('project:create', (source) => {
  const s = settings.load();
  if (!projects.isUrl(source) && !fs.existsSync(source)) throw new Error('Файл не найден: ' + source);
  return projects.create({ source, outputDir: s.outputDir });
});

handle('project:process', async (dir) => {
  const s = settings.load();
  const emit = (stage, pct, message) => send('project:progress', { dir, stage, pct, message });
  const p = await projects.processProject(dir, s, emit);
  return withWords(p);
});

handle('project:cancel', (dir) => cancel(dir));

handle('project:load', (dir) => withWords(projects.load(dir)));

handle('project:save', (dir, patch) => {
  const p = projects.load(dir);
  if (patch.clips) p.clips = patch.clips;
  if (patch.style) p.style = patch.style;
  if (patch.name) p.name = patch.name;
  projects.save(p);
  if (patch.words) projects.saveWords(p, patch.words);
  return true;
});

handle('project:delete', async (dir) => {
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Переместить в Корзину', 'Отмена'],
    defaultId: 1,
    cancelId: 1,
    message: 'Удалить проект?',
    detail: 'Папка проекта (скачанное видео, транскрипт и экспортированные клипы) будет перемещена в Корзину. Исходный файл с вашего диска не удаляется.',
  });
  if (r.response !== 0) return false;
  await shell.trashItem(dir);
  return true;
});

handle('ai:findClips', async (dir, opts) => {
  const s = settings.load();
  const p = projects.load(dir);
  const words = projects.loadWords(p);
  if (!words) throw new Error('Нет транскрипта');
  p.clips = await ai.findClips({ project: p, words, settings: s, key: 'ai:' + dir, ...opts });
  projects.save(p);
  await projects.frameClips(p, () => {}, 'ai:' + dir);
  return p.clips;
});

handle('export:clip', async ({ dir, clip, index, frames, key }) => {
  const s = settings.load();
  const p = projects.load(dir);
  const words = projects.loadWords(p) || [];
  return exporter.exportClip({ project: p, clip, index, frames, settings: s, key, words }, (pct) =>
    send('export:progress', { key, clipId: clip.id, pct })
  );
});

handle('export:cancel', (key) => cancel(key));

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
        label: 'Правка',
        submenu: [
          { label: 'Отменить', accelerator: 'CmdOrCtrl+Z', click: toRenderer('undo') },
          { label: 'Повторить', accelerator: 'Shift+CmdOrCtrl+Z', click: toRenderer('redo') },
          { type: 'separator' },
          { role: 'cut', label: 'Вырезать' },
          { role: 'copy', label: 'Скопировать' },
          { role: 'paste', label: 'Вставить' },
          { role: 'selectAll', label: 'Выбрать всё' },
        ],
      },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ])
  );
}

app.whenReady().then(() => {
  buildMenu();
  createWindow();
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});
app.on('window-all-closed', () => app.quit());
