// Анализ лиц в отрезках видео (вспомогательная утилита bin/facetrack на Apple Vision).
// Результаты копятся в faces.json проекта: { analyzed: [[a,b],...], samples: [{t,f}] }.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { run, bins } = require('./tools');
const webcam = require('./webcam');
const Tracking = require('../shared/tracking');

const FPS = 5;

function helperPath() {
  const p = app.isPackaged
    ? path.join(process.resourcesPath, 'bin', 'facetrack')
    : path.join(__dirname, '..', '..', 'bin', 'facetrack');
  return fs.existsSync(p) ? p : null;
}

const file = (project) => path.join(project.dir, 'faces.json');

function load(project) {
  try {
    return JSON.parse(fs.readFileSync(file(project), 'utf8'));
  } catch {
    return { analyzed: [], samples: [], boxes: [] };
  }
}

// Анализирует недостающие куски [start,end] и возвращает все накопленные данные.
async function ensure(project, ranges, onProgress = () => {}, key) {
  const data = load(project);
  const bin = helperPath();
  if (!bin) return data;
  const todo = [];
  for (const [a, b] of ranges) {
    for (const r of Tracking.missingRanges(data.analyzed, Math.max(0, a), Math.min(project.duration, b))) todo.push(r);
  }
  const total = todo.reduce((n, [a, b]) => n + (b - a), 0);
  let done = 0;
  for (const [a, b] of todo) {
    const r = await run(bin, [project.sourcePath, String(a), String(b), String(FPS)], {
      key,
      onStderr: (s) => {
        const m = s.match(/progress (\d+)/g);
        if (m) onProgress(Math.min(99, ((done + ((b - a) * Number(m[m.length - 1].split(' ')[1])) / 100) / total) * 100));
      },
    });
    for (const line of r.stdout.split('\n')) {
      if (!line.trim()) continue;
      try {
        data.samples.push(JSON.parse(line));
      } catch {}
    }
    data.analyzed.push([a, b]);
    done += b - a;
  }
  if (todo.length) {
    data.samples.sort((x, y) => x.t - y.t);
    // убираем дубли на стыках
    data.samples = data.samples.filter((s, i, arr) => i === 0 || s.t - arr[i - 1].t > 0.05);
  }
  const boxed = await ensureBoxes(project, data, ranges);
  if (todo.length || boxed) fs.writeFileSync(file(project), JSON.stringify(data));
  onProgress(100);
  return data;
}

// Рамки вебки для отрезков (по кадрам видео, см. webcam.js). Кэшируются в faces.json → boxes.
async function ensureBoxes(project, data, ranges) {
  data.boxes = data.boxes || [];
  const { ffmpeg } = bins();
  if (!ffmpeg || !(project.width / project.height > 1.2)) return false;
  let changed = false;
  for (const [a, b] of ranges) {
    const clip = { start: a, end: b };
    // пробуем до двух самых вероятных групп лиц: настоящая вебка — та, вокруг которой нашлась рамка
    for (const g of Tracking.camCandidates(data.samples, clip).slice(0, 2)) {
      const known = data.boxes.find((x) => x.a < b && x.b > a && Math.abs(x.x - g.x) < 0.09 && Math.abs(x.y - g.y) < 0.11);
      if (known) {
        if (known.box) break;
        continue;
      }
      let times = g.times;
      if (times.length > 12) times = Array.from({ length: 12 }, (_, i) => g.times[Math.floor(((i + 0.5) * g.times.length) / 12)]);
      if (times.length < 4) times = Array.from({ length: 10 }, (_, i) => a + ((b - a) * (i + 0.5)) / 10);
      let box = null;
      try {
        box = await webcam.detectBox(ffmpeg, project.sourcePath, project.width, project.height, times, g);
      } catch (e) {
        console.error('webcam box failed', e);
      }
      data.boxes.push({ a, b, x: +g.x.toFixed(4), y: +g.y.toFixed(4), h: +g.h.toFixed(4), box });
      changed = true;
      if (box) break;
    }
  }
  return changed;
}

module.exports = { ensure, load, helperPath };
