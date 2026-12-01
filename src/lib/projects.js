// Проекты: создание, загрузка видео, извлечение аудио, распознавание речи, поиск клипов ИИ.
const fs = require('fs');
const { t: tr } = require('../shared/i18n');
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
        profile: p.profile || 'p1',
      });
    } catch {}
  }
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function isUrl(s) {
  return /^https?:\/\//i.test(String(s).trim());
}

function create({ source, outputDir, profile = 'p1', campaign = null, cutMode = 'moments' }) {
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
    campaign: campaign || null,
    cutMode: cutMode === 'whole' ? 'whole' : 'moments', // «Лучшие моменты» или «Всё видео целиком»
    clips: [],
    style: null,
    profile,
  };
  return save(project);
}

// ---------- Этапы обработки ----------

async function download(project, emit) {
  const { ytdlp } = bins();
  if (!ytdlp) throw new Error(tr('Не найден yt-dlp. Установите: brew install yt-dlp'));
  emit('download', 0, tr('Подключаюсь к YouTube…'));
  let title = null;
  let file = null;
  // Видео и звук качаются отдельными файлами: видео ~90% объёма, звук ~10%.
  const parts = [];
  let lastEmit = 0;
  const parse = (chunk) => {
    for (const raw of chunk.split(/[\r\n]+/)) {
      const line = raw.trim();
      if (line.startsWith('TITLE:')) title = line.slice(6).trim();
      if (line.startsWith('FILE:')) file = line.slice(5).trim();
      if (!line.startsWith('PRG|')) continue;
      const [, pctStr, done, total, totalEst, speed, eta, fmt] = line.split('|');
      const pct = parseFloat(pctStr);
      if (!Number.isFinite(pct)) continue;
      if (!parts.includes(fmt)) parts.push(fmt);
      const idx = parts.indexOf(fmt);
      const overall = idx === 0 ? pct * 0.9 : 90 + pct * 0.1;
      const now = Date.now();
      if (now - lastEmit < 300 && pct < 100) continue;
      lastEmit = now;
      const size = (total && !/N\/A/.test(total) ? total : totalEst || '').trim();
      const msg =
        pct >= 100
          ? tr('Обрабатываю файл…')
          : tr('Скачиваю: {done} из {total} · {speed} · осталось {eta}', {
              done: (done || '').trim(),
              total: size || '?',
              speed: (speed || '').trim(),
              eta: (eta || '').trim(),
            });
      emit('download', Math.min(99, overall), msg);
    }
  };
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
      // --print включает «тихий режим» и прячет прогресс — возвращаем его в удобном для разбора виде
      '--progress',
      '--progress-template',
      'download:PRG|%(progress._percent_str)s|%(progress._downloaded_bytes_str)s|%(progress._total_bytes_str)s|%(progress._total_bytes_estimate_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.format_id)s',
      project.sourceUrl,
    ],
    {
      key: project.dir,
      onStdout: (s) => parse(s),
      onStderr: (s) => parse(s),
    }
  );
  if (!file || !fs.existsSync(file)) {
    file = fs
      .readdirSync(project.dir)
      .filter((f) => f.startsWith('source.'))
      .map((f) => path.join(project.dir, f))[0];
  }
  if (!file) throw new Error(tr('yt-dlp не сохранил видео'));
  project.sourcePath = file;
  if (title) project.name = title;
  save(project);
}

async function probe(project) {
  const { ffprobe } = bins();
  if (!ffprobe) throw new Error(tr('Не найден ffprobe. Установите: brew install ffmpeg'));
  const { stdout } = await run(ffprobe, [
    '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', project.sourcePath,
  ]);
  const info = JSON.parse(stdout);
  const v = info.streams.find((s) => s.codec_type === 'video');
  if (!v) throw new Error(tr('В файле нет видеодорожки'));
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
  if (!project.hasAudio) throw new Error(tr('В видео нет звука — нечего распознавать'));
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
          emit('audio', Math.min(100, (us / 1e6 / project.duration) * 100), tr('Извлекаю звук…'));
        }
      },
    }
  );
  return out;
}

// Подсказка для whisper: название видео + словарь профиля (имена, игровые и тематические слова) + кампания.
// Whisper подстраивает под неё написание имён и терминов и ставит пунктуацию.
// Подсказка — только если словарь профиля заполнен: на целом видео без словаря она почти ничего не даёт.
function asrPrompt(project, settings) {
  const prof = (settings.profiles || []).find((p) => p && p.id === (project.profile || 'p1'));
  if (!prof || !String(prof.vocab || '').trim()) return '';
  const parts = [];
  const name = String(project.name || '').trim();
  if (name && !/^(YouTube|source|video)$/i.test(name)) parts.push(name.replace(/\s+/g, ' ').slice(0, 160));
  try {
    const pr = (settings.profiles || []).find((p) => p && p.id === (project.profile || 'p1'));
    if (pr && pr.vocab) parts.push(String(pr.vocab).replace(/\s+/g, ' ').trim());
  } catch {}
  try {
    const c = require('./campaigns').forProject(project);
    if (c && c.name) parts.push(c.name);
  } catch {}
  const text = parts.filter(Boolean).join('. ');
  return text ? (text.length > 420 ? text.slice(0, 420) : text) + '.' : '';
}

async function transcribe(project, settings, emit) {
  const { whisper } = bins();
  if (!whisper) throw new Error(tr('Не найден whisper.cpp. Установите: brew install whisper-cpp'));
  let modelPath = models.findModel(settings.whisperModel);
  if (!modelPath) {
    const any = models.list().find((m) => m.path);
    if (!any) throw new Error(tr('Не скачана модель распознавания речи. Откройте Настройки → Модель Whisper.'));
    modelPath = any.path;
  }
  const wav = path.join(project.dir, 'audio.wav');
  if (!fs.existsSync(wav)) await extractAudio(project, emit);
  emit('transcribe', 0, tr('Распознаю речь ({model})…', { model: path.basename(modelPath) }));
  const outBase = path.join(project.dir, 'whisper');
  // DTW даёт точное время каждого токена — по нему ставим слова туда, где они реально звучат.
  const dtw = dtwPreset(modelPath);
  const threads = Math.max(4, Math.min(8, require('os').cpus().length - 2));
  // Очистку звука (шумодав, фильтры) пробовали: на стримах она искажает слова — распознаём оригинал.
  const input = wav;
  const prompt = asrPrompt(project, settings);
  emit('transcribe', 0, tr('Распознаю речь ({model})…', { model: path.basename(modelPath) }));
  await run(
    whisper,
    ['-m', modelPath, '-f', input, '-l', settings.language || 'auto', '-ml', '1', '-sow',
      ...(dtw ? ['-ojf', '-dtw', dtw, '-nfa'] : ['-oj']),
      ...(prompt ? ['--prompt', prompt] : []),
      '-of', outBase, '-t', String(threads), '-pp'],
    {
      key: project.dir,
      onStdout: (s) => {
        // строки вида "[00:00:01.230 --> 00:00:01.560]   слово" — показываем текст по мере распознавания
        const words = [];
        for (const m of s.matchAll(/\]\s+(.+)/g)) {
          const t = m[1].trim();
          if (t && !/^\[.*\]$/.test(t)) words.push(t);
        }
        if (words.length) emit('transcribe', null, null, { text: words.join(' ') });
      },
      onStderr: (s) => {
        const m = s.match(/progress\s*=\s*(\d+)%/g);
        if (m) {
          const pct = Number(m[m.length - 1].match(/(\d+)%/)[1]);
          emit('transcribe', pct, tr('Распознаю речь… {p}%', { p: pct }));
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
    const d = (seg.tokens || [])
      .filter((t) => !String(t.text).startsWith('[_') && t.t_dtw >= 0 && String(t.text).trim() && !/^[.,!?…:;»")\]]+$/.test(String(t.text).trim()))
      .map((t) => t.t_dtw / 100);
    // whisper иногда отдаёт пунктуацию отдельным «словом» — приклеиваем к предыдущему
    if (/^[.,!?…:;»")\]]+$/.test(text) && words.length) {
      words[words.length - 1].t += text;
      words[words.length - 1].e = Math.max(words[words.length - 1].e, e);
      continue;
    }
    words.push({ t: text, s, e: Math.max(e, s + 0.05), d: d.length ? [d[0], d[d.length - 1]] : null });
  }
  if (!words.length) throw new Error(tr('Речь не распознана. Проверьте, что в видео есть голос.'));
  project.language = raw.result?.language || settings.language;
  emit('transcribe', 99, tr('Уточняю границы слов…'));
  const silences = await detectSilences(wav, project.dir);
  if (dtw && words.some((w) => w.d)) {
    alignWords(words, silences, project.duration);
    displayTiming(words, silences, project.duration);
  } else {
    refineWords(words, silences);
    for (const w of words) {
      w.vs = w.s;
      w.ve = w.e;
    }
  }
  for (const w of words) delete w.d;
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

function dtwPreset(modelPath) {
  const f = path.basename(modelPath);
  if (/large-v3-turbo/.test(f)) return 'large.v3.turbo';
  if (/large-v3/.test(f)) return 'large.v3';
  if (/large-v2/.test(f)) return 'large.v2';
  if (/medium/.test(f)) return /\.en/.test(f) ? 'medium.en' : 'medium';
  if (/small/.test(f)) return /\.en/.test(f) ? 'small.en' : 'small';
  if (/base/.test(f)) return /\.en/.test(f) ? 'base.en' : 'base';
  if (/tiny/.test(f)) return /\.en/.test(f) ? 'tiny.en' : 'tiny';
  return null;
}

// Раскладываем слова по участкам реальной речи (между паузами) по точкам DTW.
// Внутри участка слова идут встык: конец слова — чуть после его последнего токена.
function alignWords(words, silences, duration) {
  const islands = [];
  let cur = 0;
  for (const [a, b] of silences) {
    if (a > cur + 0.02) islands.push([cur, a]);
    cur = Math.max(cur, b);
  }
  if ((duration || Infinity) > cur + 0.02) islands.push([cur, duration || cur + 3600]);
  if (!islands.length) return refineWords(words, silences);
  const islandOf = (t) => {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < islands.length; i++) {
      const [a, b] = islands[i];
      if (t >= a && t <= b) return i;
      const dd = t < a ? a - t : t - b;
      if (dd < bestD) {
        bestD = dd;
        best = i;
      }
    }
    return best;
  };
  // якорь слова — время его последнего токена; должен идти по возрастанию
  let lastAnchor = 0;
  let lastIsland = 0;
  for (const w of words) {
    let anchor = w.d ? w.d[1] : (w.s + w.e) / 2;
    anchor = Math.max(anchor, lastAnchor);
    lastAnchor = anchor;
    w._a = anchor;
    w._i = Math.max(lastIsland, islandOf(anchor));
    lastIsland = w._i;
  }
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const [ia, ib] = islands[w._i];
    const prev = words[i - 1];
    const next = words[i + 1];
    w.s = prev && prev._i === w._i ? prev.e : ia;
    const lastInIsland = !next || next._i !== w._i;
    w.e = lastInIsland ? ib : Math.min(ib, Math.max(w.s + 0.06, w._a + 0.06));
    if (w.e <= w.s) w.e = w.s + 0.06;
  }
  for (const w of words) {
    w.a = Math.round(w._a * 1000) / 1000; // DTW-якорь (конец слова) — нужен для времени показа субтитров
    delete w._a;
    delete w._i;
    w.s = Math.round(w.s * 1000) / 1000;
    w.e = Math.round(w.e * 1000) / 1000;
  }
}

// Когда слово показывать в субтитрах (vs..ve). Границы s/e остаются для монтажа (вырезание пауз).
// В шумных участках — звук игры, музыка, несколько голосов — тишины почти нет, участок «речи»
// тянется десятки секунд, и слова в нём лежат встык: субтитр появлялся раньше, чем человек
// начинал говорить, и висел, пока он молчал. Там конец слова берём по DTW-якорю whisper,
// а начало — по оценке длины слова (≈ 60 мс на букву).
const LONG_ISLAND = 4;
function displayTiming(words, silences, duration) {
  const islands = [];
  let cur = 0;
  for (const [a, b] of silences || []) {
    if (a > cur + 0.02) islands.push([cur, a]);
    cur = Math.max(cur, b);
  }
  islands.push([cur, Math.max(cur, duration || cur + 3600)]);
  const r = (x) => Math.round(x * 1000) / 1000;
  const est = (w) => Math.max(0.15, Math.min(0.8, 0.1 + 0.06 * String(w.t).replace(/[^\p{L}\p{N}]/gu, '').length));
  let k = 0;
  const islandOf = (t) => {
    while (k < islands.length - 1 && islands[k][1] < t) k++;
    return k;
  };
  const isl = words.map((w) => islandOf((w.s + w.e) / 2));
  let prevVe = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const [ia, ib] = islands[isl[i]];
    if (ib - ia <= LONG_ISLAND) {
      w.vs = w.s;
      w.ve = w.e;
      prevVe = w.e;
      continue;
    }
    const first = i === 0 || isl[i - 1] !== isl[i];
    const last = i === words.length - 1 || isl[i + 1] !== isl[i];
    if (first) prevVe = Math.max(prevVe, ia, w.s - 0.3);
    const anchor = Number.isFinite(w.a) ? w.a : last ? null : w.e - 0.06;
    const len = est(w);
    // чуть раньше звука (~0,1 с): субтитр, который опережает речь, читается легче, чем запаздывающий
    let ve = anchor != null ? anchor + 0.05 : Math.min(w.e, w.s + len);
    let vs = Math.max(prevVe, ve - len - 0.1, w.s - 0.3);
    if (ve < vs + 0.08) ve = vs + 0.08;
    w.vs = r(vs);
    w.ve = r(ve);
    prevVe = ve;
  }
  // на стыке шумного и тихого участков слова не должны наезжать друг на друга
  for (let i = 1; i < words.length; i++) {
    const a = words[i - 1];
    const b = words[i];
    if (b.vs < a.vs) b.vs = a.vs;
    if (a.ve > b.vs) a.ve = Math.max(r(a.vs + 0.05), b.vs);
    if (b.ve <= b.vs) b.ve = r(b.vs + 0.05);
  }
  return words;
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
    Tracking.applyToClip(c, data.samples, project.width, project.height, data.boxes);
    if (c.mode === 'auto') c.mode = 'crop'; // анализ недоступен
  }
  save(project);
}

function loadWords(project) {
  const p = path.join(project.dir, 'transcript.json');
  if (!fs.existsSync(p)) return null;
  const words = JSON.parse(fs.readFileSync(p, 'utf8'));
  // проекты до 1.2.1: считаем время показа субтитров один раз и сохраняем
  if (words.length && words[0].vs === undefined) {
    displayTiming(words, loadSilences(project), project.duration);
    saveWords(project, words);
  }
  return words;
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
      if (!project.sourceUrl) throw new Error(tr('Исходное видео не найдено: {path}', { path: project.sourcePath }));
      await download(project, emit);
    }
    emit('download', 100, tr('Видео готово'));
    emit('probe', 0, tr('Читаю параметры видео…'));
    await probe(project);
    emit('probe', 100, tr('{w}×{h}, {d} с', { w: project.width, h: project.height, d: Math.round(project.duration) }));
    let words = loadWords(project);
    if (!words) {
      await extractAudio(project, emit);
      emit('audio', 100, tr('Звук извлечён'));
      words = await transcribe(project, settings, emit);
    } else {
      emit('audio', 100, tr('Звук извлечён'));
    }
    emit('transcribe', 100, tr('Распознано слов: {n}', { n: words.length }));
    // Клипы здесь не режутся: человек открывает проект и сам выбирает режим, количество и длину
    // («Найти клипы ИИ» откроется само). Тогда же подбирается кадр 9:16.
    emit('ai', 100, project.clips.length ? tr('Найдено клипов: {n}', { n: project.clips.length }) : tr('Клипы нарежете в проекте'));
    if (project.clips.length) await frameClips(project, (pct) => emit('faces', pct, tr('Ищу лица и подбираю кадр 9:16…')));
    emit('faces', 100, project.clips.length ? tr('Кадр подобран') : tr('Кадр подберётся после нарезки'));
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

module.exports = { transcribe, asrPrompt, alignWords, displayTiming, dtwPreset, frameClips, create, load, save, listAll, processProject, loadWords, saveWords, loadPeaks, loadSilences, isUrl, detectSilences, refineWords };
