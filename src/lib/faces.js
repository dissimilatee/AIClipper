// Анализ лиц в отрезках видео (вспомогательная утилита bin/facetrack на Apple Vision).
// Результаты копятся в faces.json проекта: { analyzed: [[a,b],...], samples: [{t,f}] }.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { run } = require('./tools');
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
    return { analyzed: [], samples: [] };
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
    fs.writeFileSync(file(project), JSON.stringify(data));
  }
  onProgress(100);
  return data;
}

module.exports = { ensure, load, helperPath };
