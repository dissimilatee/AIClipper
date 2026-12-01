// Модели распознавания речи whisper.cpp: где лежат и как скачать.
const fs = require('fs');
const { t: tr } = require('../shared/i18n');
const path = require('path');
const os = require('os');
const { app } = require('electron');

const MODELS = [
  { file: 'ggml-large-v3-turbo-q5_0.bin', label: 'Large v3 Turbo (сжатая) — лучшее качество/скорость', sizeMb: 547 },
  { file: 'ggml-large-v3-turbo.bin', label: 'Large v3 Turbo (без сжатия) — немного точнее сжатой', sizeMb: 1620 },
  { file: 'ggml-small.bin', label: 'Small — быстрее, но хуже для русского', sizeMb: 466 },
  { file: 'ggml-base.bin', label: 'Base — самая быстрая, низкое качество', sizeMb: 142 },
];
const BASE_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';

const modelsDir = () => path.join(app.getPath('userData'), 'models');
const searchDirs = () => [modelsDir(), path.join(os.homedir(), 'whisper-models')];

function findModel(file) {
  for (const d of searchDirs()) {
    const p = path.join(d, file);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function list() {
  return MODELS.map((m) => ({ ...m, path: findModel(m.file) }));
}

async function download(file, onProgress) {
  if (!MODELS.some((m) => m.file === file)) throw new Error(tr('Неизвестная модель'));
  fs.mkdirSync(modelsDir(), { recursive: true });
  const dest = path.join(modelsDir(), file);
  const tmp = dest + '.part';
  const res = await fetch(BASE_URL + file);
  if (!res.ok || !res.body) throw new Error(tr('Не удалось скачать модель: HTTP {status}', { status: res.status }));
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(tmp);
  let done = 0;
  let lastEmit = 0;
  try {
    for await (const chunk of res.body) {
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      done += chunk.length;
      const now = Date.now();
      if (now - lastEmit > 250) {
        lastEmit = now;
        onProgress({ done, total, pct: total ? (done / total) * 100 : 0 });
      }
    }
  } catch (e) {
    out.destroy();
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  await new Promise((r, j) => out.end((err) => (err ? j(err) : r())));
  fs.renameSync(tmp, dest);
  onProgress({ done, total, pct: 100 });
  return dest;
}

module.exports = { list, findModel, download, MODELS };
