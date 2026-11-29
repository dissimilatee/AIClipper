// Проекты: создание, загрузка видео, извлечение аудио, распознавание речи, поиск клипов ИИ.
const fs = require('fs');
const path = require('path');
const { bins, run } = require('./tools');
const models = require('./models');
const ai = require('./ai');
const faces = require('./faces');
const Tracking = require('../shared/tracking');

const PROJECT_FILE = 'project.json';

function slug(s) {
  return (
    String(s)
      .replace(/[\\/:*?"<>|#%&{}$!'@`=+]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || 'video'
  );
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
}

function save(project) {
  project.updatedAt = Date.now();
  fs.writeFileSync(path.join(project.dir, PROJECT_FILE), JSON.stringify(project, null, 1));
  return project;
}

function load(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8'));
}

function listAll(outputDir) {
  if (!fs.existsSync(outputDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(outputDir)) {
    const dir = path.join(outputDir, name);
    try {
      const p = load(dir);
      out.push({
        dir,
        name: p.name,
        status: p.status,
        duration: p.duration,
        clips: (p.clips || []).length,
        updatedAt: p.updatedAt,
      });
    } catch {}
  }
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function isUrl(s) {
  return /^https?:\/\//i.test(String(s).trim());
}

function create({ source, outputDir }) {
  const url = isUrl(source);
  const base = url ? 'YouTube' : path.parse(source).name;
  let dir = path.join(outputDir, `${stamp()} ${slug(base)}`);
  let i = 2;
  while (fs.existsSync(dir)) dir = path.join(outputDir, `${stamp()} ${slug(base)} ${i++}`);
  fs.mkdirSync(dir, { recursive: true });
  const project = {
    version: 1,
    name: base,
    dir,
    sourceUrl: url ? source.trim() : null,
    sourcePath: url ? null : source,
    status: 'new',
    createdAt: Date.now(),
    clips: [],
    style: null,
  };
  return save(project);
}

// ---------- Этапы обработки ----------

async function download(project, emit) {
  const { ytdlp } = bins();
  if (!ytdlp) throw new Error('Не найден yt-dlp. Установите: brew install yt-dlp');
  emit('download', 0, 'Подключаюсь к YouTube…');
  let title = null;
  let file = null;
  await run(
    ytdlp,
    [
      '--no-playlist',
      '--newline',
      '--no-simulate',
      '-S', 'res:1080,vcodec:h264,acodec:aac',
      '--merge-output-format', 'mp4',
      '-o', path.join(project.dir, 'source.%(ext)s'),
      '--print', 'before_dl:TITLE:%(title)s',
      '--print', 'after_move:FILE:%(filepath)s',
      project.sourceUrl,
    ],
    {
      key: project.dir,
      onStdout: (s) => {
        for (const line of s.split('\n')) {
          const m = line.match(/\[download\]\s+([\d.]+)%/);
          if (m) emit('download', Number(m[1]), line.replace('[download]', '').trim());
          if (line.startsWith('TITLE:')) title = line.slice(6).trim();
          if (line.startsWith('FILE:')) file = line.slice(5).trim();
        }
      },
    }
  );
  if (!file || !fs.existsSync(file)) {
    file = fs
      .readdirSync(project.dir)
      .filter((f) => f.startsWith('source.'))
      .map((f) => path.join(project.dir, f))[0];
  }
  if (!file) throw new Error('yt-dlp не сохранил видео');
  project.sourcePath = file;
  if (title) project.name = title;
  save(project);
}

async function probe(project) {
  const { ffprobe } = bins();
  if (!ffprobe) throw new Error('Не найден ffprobe. Установите: brew install ffmpeg');
  const { stdout } = await run(ffprobe, [
    '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', project.sourcePath,
  ]);
  const info = JSON.parse(stdout);
  const v = info.streams.find((s) => s.codec_type === 'video');
  if (!v) throw new Error('В файле нет видеодорожки');
  let w = v.width;
  let h = v.height;
  let rot = Number(v.tags?.rotate || 0);
  for (const sd of v.side_data_list || []) if (sd.rotation != null) rot = Number(sd.rotation);
  if (Math.abs(rot) % 180 === 90) [w, h] = [h, w];
  const fr = (v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate) || '30/1';
  const [a, b] = fr.split('/').map(Number);
  project.width = w;
  project.height = h;
  project.fps = b ? a / b : 30;
  project.duration = Number(info.format.duration || v.duration || 0);
  project.hasAudio = info.streams.some((s) => s.codec_type === 'audio');
  project.videoCodec = v.codec_name;
  save(project);
}

async function extractAudio(project, emit) {
  const { ffmpeg } = bins();
  if (!project.hasAudio) throw new Error('В видео нет звука — нечего распознавать');
  const out = path.join(project.dir, 'audio.wav');
  await run(
    ffmpeg,
    ['-y', '-hide_banner', '-nostats', '-i', project.sourcePath, '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'pcm_s16le', '-progress', 'pipe:1', out],
    {
      key: project.dir,
      onStdout: (s) => {
        const m = s.match(/out_time_us=(\d+)/g);
        if (m && project.duration) {
          const us = Number(m[m.length - 1].split('=')[1]);
          emit('audio', Math.min(100, (us / 1e6 / project.duration) * 100), 'Извлекаю звук…');
        }
      },
    }
  );
  return out;
}

async function transcribe(project, settings, emit) {
  const { whisper } = bins();
  if (!whisper) throw new Error('Не найден whisper.cpp. Установите: brew install whisper-cpp');
  let modelPath = models.findModel(settings.whisperModel);
  if (!modelPath) {
    const any = models.list().find((m) => m.path);
    if (!any) throw new Error('Не скачана модель распознавания речи. Откройте Настройки → Модель Whisper.');
    modelPath = any.path;
  }
  const wav = path.join(project.dir, 'audio.wav');
  if (!fs.existsSync(wav)) await extractAudio(project, emit);
  emit('transcribe', 0, `Распознаю речь (${path.basename(modelPath)})…`);
  const outBase = path.join(project.dir, 'whisper');
  const threads = Math.max(4, Math.min(8, require('os').cpus().length - 2));
  await run(
    whisper,
    ['-m', modelPath, '-f', wav, '-l', settings.language || 'auto', '-ml', '1', '-sow', '-oj',
      '-of', outBase, '-t', String(threads), '-pp'],
    {
      key: project.dir,
      onStderr: (s) => {
        const m = s.match(/progress\s*=\s*(\d+)%/g);
        if (m) {
          const pct = Number(m[m.length - 1].match(/(\d+)%/)[1]);
          emit('transcribe', pct, `Распознаю речь… ${pct}%`);
        }
      },
    }
  );
  const raw = JSON.parse(fs.readFileSync(outBase + '.json', 'utf8'));
  const words = [];
  for (const seg of raw.transcription || []) {
    const text = (seg.text || '').trim();
    if (!text) continue;
    if (/^\[.*\]$|^\(.*\)$|^\*.*\*$/.test(text)) continue; // [Музыка], (смех) и т.п.
    const s = seg.offsets.from / 1000;
    const e = seg.offsets.to / 1000;
    // whisper иногда отдаёт пунктуацию отдельным «словом» — приклеиваем к предыдущему
    if (/^[.,!?…:;»")\]]+$/.test(text) && words.length) {
      words[words.length - 1].t += text;
      words[words.length - 1].e = Math.max(words[words.length - 1].e, e);
      continue;
    }
    words.push({ t: text, s, e: Math.max(e, s + 0.05) });
  }
  if (!words.length) throw new Error('Речь не распознана. Проверьте, что в видео есть голос.');
  project.language = raw.result?.language || settings.language;
  emit('transcribe', 99, 'Уточняю границы слов…');
  const silences = await detectSilences(wav, project.dir);
  refineWords(words, silences);
  fs.writeFileSync(path.join(project.dir, 'silences.json'), JSON.stringify(silences));
  await writePeaks(wav, path.join(project.dir, 'peaks.bin'));
  fs.writeFileSync(path.join(project.dir, 'transcript.json'), JSON.stringify(words));
  fs.rmSync(wav, { force: true });
  fs.rmSync(outBase + '.json', { force: true });
  save(project);
  return words;
}

// Паузы в звуке (ffmpeg silencedetect). Используются для точных границ слов и вырезания пауз.
async function detectSilences(wav, key) {
  const { ffmpeg } = bins();
  const { stderr } = await run(
    ffmpeg,
    ['-hide_banner', '-nostats', '-i', wav, '-af', 'silencedetect=noise=-38dB:d=0.12', '-f', 'null', '-'],
    { key, onStderr: () => {} }
  );
  const out = [];
  let start = null;
  for (const line of stderr.split('\n')) {
    const a = line.match(/silence_start: ([\d.]+)/);
    const b = line.match(/silence_end: ([\d.]+)/);
    if (a) start = Number(a[1]);
    if (b && start != null) {
      out.push([Math.round(start * 1000) / 1000, Math.round(Number(b[1]) * 1000) / 1000]);
      start = null;
    }
  }
  return out;
}

// whisper растягивает конец слова на следующую паузу. Подрезаем: слово кончается,
// где началась тишина, и начинается, где тишина кончилась.
function refineWords(words, silences) {
  let j = 0;
  for (const w of words) {
    while (j < silences.length && silences[j][1] <= w.s) j++;
    for (let k = j; k < silences.length && silences[k][0] < w.e; k++) {
      const [a, b] = silences[k];
      if (a >= w.s + 0.06) w.e = Math.min(w.e, a + 0.03);
      else if (b <= w.e - 0.06) w.s = Math.max(w.s, b - 0.03);
    }
    if (w.e < w.s + 0.06) w.e = w.s + 0.06;
  }
  // Первое слово после паузы whisper часто ставит позже: речь начинается сразу после тишины.
  let k = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    while (k < silences.length && silences[k][1] <= w.s - 0.6) k++;
    for (let m = k; m < silences.length && silences[m][1] <= w.s; m++) {
      const [a, b] = silences[m];
      const prevEnd = i ? words[i - 1].e : 0;
      if (prevEnd <= a + 0.06 && w.s - b < 0.5) w.s = Math.max(prevEnd, b - 0.03);
    }
  }
  // соседние слова не должны перекрываться
  for (let i = 1; i < words.length; i++) {
    if (words[i].s < words[i - 1].e) words[i - 1].e = Math.max(words[i - 1].s + 0.04, words[i].s);
  }
}

// Огибающая громкости для таймлайна: 50 значений в секунду, 0..255, из 16 кГц моно WAV.
async function writePeaks(wav, out) {
  const RATE = 16000;
  const PER = RATE / 50;
  const peaks = [];
  let max = 0;
  let n = 0;
  let leftover = null;
  const stream = fs.createReadStream(wav, { start: 44, highWaterMark: 1 << 20 });
  for await (let chunk of stream) {
    if (leftover) {
      chunk = Buffer.concat([leftover, chunk]);
      leftover = null;
    }
    const len = chunk.length - (chunk.length % 2);
    if (len < chunk.length) leftover = chunk.subarray(len);
    for (let i = 0; i < len; i += 2) {
      const v = Math.abs(chunk.readInt16LE(i));
      if (v > max) max = v;
      if (++n === PER) {
        peaks.push(max);
        max = 0;
        n = 0;
      }
    }
  }
  // логарифмическая шкала, чтобы тихая речь тоже была видна
  const top = Math.max(1, ...peaks.slice(0, 200000).filter((_, i) => i % 7 === 0));
  const bytes = Buffer.alloc(peaks.length);
  for (let i = 0; i < peaks.length; i++) {
    const db = 20 * Math.log10(Math.max(1, peaks[i]) / top);
    bytes[i] = Math.max(0, Math.min(255, Math.round(((db + 50) / 50) * 255)));
  }
  fs.writeFileSync(out, bytes);
}

function loadPeaks(project) {
  const p = path.join(project.dir, 'peaks.bin');
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}

function loadSilences(project) {
  const p = path.join(project.dir, 'silences.json');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];
}

// Анализ лиц для клипов и выбор кадрирования (слежение / два спикера / размытый фон).
async function frameClips(project, onProgress, key = project.dir) {
  const todo = project.clips.filter((c) => c.mode === 'auto' || c.mode === 'track' || c.mode === 'split');
  if (!todo.length) return;
  let data = { samples: [] };
  try {
    data = await faces.ensure(project, todo.map((c) => [c.start - 1, c.end + 1]), onProgress, key);
  } catch (e) {
    if (e.cancelled) throw e;
    console.error('face analysis failed', e);
  }
  for (const c of todo) {
    Tracking.applyToClip(c, data.samples, project.width, project.height);
    if (c.mode === 'auto') c.mode = project.width / project.height > 1.2 ? 'blur' : 'crop'; // анализ недоступен
  }
  save(project);
}

function loadWords(project) {
  const p = path.join(project.dir, 'transcript.json');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

function saveWords(project, words) {
  fs.writeFileSync(path.join(project.dir, 'transcript.json'), JSON.stringify(words));
}

// Полный конвейер. Уже сделанные этапы пропускаются, поэтому его можно перезапустить после ошибки.
async function processProject(dir, settings, emit) {
  const project = load(dir);
  try {
    project.status = 'processing';
    project.error = null;
    save(project);
    if (!project.sourcePath || !fs.existsSync(project.sourcePath)) {
      if (!project.sourceUrl) throw new Error('Исходное видео не найдено: ' + project.sourcePath);
      await download(project, emit);
    }
    emit('download', 100, 'Видео готово');
    emit('probe', 0, 'Читаю параметры видео…');
    await probe(project);
    emit('probe', 100, `${project.width}×${project.height}, ${Math.round(project.duration)} с`);
    let words = loadWords(project);
    if (!words) {
      await extractAudio(project, emit);
      emit('audio', 100, 'Звук извлечён');
      words = await transcribe(project, settings, emit);
    } else {
      emit('audio', 100, 'Звук извлечён');
    }
    emit('transcribe', 100, `Распознано слов: ${words.length}`);
    if (!project.clips.length) {
      emit('ai', 5, 'ИИ читает транскрипт и ищет лучшие моменты…');
      project.clips = await ai.findClips({ project, words, settings, key: project.dir });
      emit('ai', 100, `Найдено клипов: ${project.clips.length}`);
    }
    await frameClips(project, (pct) => emit('faces', pct, 'Ищу лица и подбираю кадр 9:16…'));
    emit('faces', 100, 'Кадр подобран');
    project.status = 'ready';
    save(project);
    return project;
  } catch (e) {
    project.status = 'error';
    project.error = e.message;
    save(project);
    throw e;
  }
}

module.exports = { frameClips, create, load, save, listAll, processProject, loadWords, saveWords, loadPeaks, loadSilences, isUrl, detectSilences, refineWords };
