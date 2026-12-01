// Поиск внешних утилит (ffmpeg, yt-dlp, whisper.cpp) и запуск процессов.
const { spawn } = require('child_process');
const { t: tr } = require('../shared/i18n');
const fs = require('fs');
const path = require('path');

// GUI-приложения на macOS не получают PATH из shell, поэтому добавляем пути Homebrew вручную.
const HOME = require('os').homedir();
const EXTRA_PATHS = [
  '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
  path.join(HOME, '.local', 'bin'), path.join(HOME, '.claude', 'local'), path.join(HOME, '.npm-global', 'bin'),
];
const ENV = {
  ...process.env,
  PATH: [...EXTRA_PATHS, ...(process.env.PATH || '').split(':')].filter(Boolean).join(':'),
};

function findBin(...names) {
  const dirs = ENV.PATH.split(':');
  for (const name of names) {
    for (const d of dirs) {
      const p = path.join(d, name);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {}
    }
  }
  return null;
}

const bins = () => ({
  ffmpeg: findBin('ffmpeg'),
  ffprobe: findBin('ffprobe'),
  ytdlp: findBin('yt-dlp'),
  whisper: findBin('whisper-cli', 'whisper-cpp'),
  claude: findBin('claude'),
  // Antigravity CLI из приложения Gemini (вход Google-аккаунтом) — второй способ подключить ИИ
  agy: ['/Applications/Gemini.app/Contents/Helpers/agy', path.join(HOME, 'Applications/Gemini.app/Contents/Helpers/agy')].find((p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) || findBin('agy'),
});

// Запущенные процессы по ключу (id проекта / экспорта) — чтобы их можно было отменить.
const running = new Map();

function run(cmd, args, { key, cwd, env, input, onStdout, onStderr, allowFail, binary } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: env || ENV });
    // ffmpeg, whisper и анализ лиц — фоновая работа: пониженный приоритет, чтобы браузер, музыка и сама
    // программа не подтормаживали. Когда Mac свободен, скорость та же — приоритет решает только при споре за ядра.
    if (child.pid) {
      try {
        require('os').setPriority(child.pid, 10);
      } catch {}
    }
    if (input != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    if (key) {
      if (!running.has(key)) running.set(key, new Set());
      running.get(key).add(child);
    }
    let stdout = '';
    let stderr = '';
    const chunks = binary ? [] : null; // binary: сырые байты вывода (кадры для анализа)
    child.stdout.on('data', (d) => {
      if (chunks) chunks.push(d);
      const s = d.toString();
      stdout += s;
      if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000);
      onStdout && onStdout(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      if (stderr.length > 40_000) stderr = stderr.slice(-20_000);
      onStderr && onStderr(s);
    });
    child.on('error', (err) => {
      if (key) running.get(key)?.delete(child);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (key) running.get(key)?.delete(child);
      // ffmpeg перехватывает SIGTERM и выходит с кодом 255 — поэтому смотрим на нашу пометку
      if (child.cancelled || signal === 'SIGTERM' || signal === 'SIGKILL') {
        const e = new Error(tr('Отменено'));
        e.cancelled = true;
        return reject(e);
      }
      if (code !== 0 && !allowFail) {
        const tail = stderr.trim().split('\n').slice(-8).join('\n');
        return reject(new Error(tr('{cmd} завершился с кодом {code}:\n{tail}', { cmd: path.basename(cmd), code, tail })));
      }
      resolve({ stdout, stderr, code, stdoutBuf: chunks ? Buffer.concat(chunks) : null });
    });
  });
}

function cancel(key) {
  const set = running.get(key);
  if (!set) return false;
  for (const child of set) {
    child.cancelled = true;
    child.kill('SIGTERM');
  }
  return set.size > 0;
}

module.exports = { ENV, findBin, bins, run, cancel };
