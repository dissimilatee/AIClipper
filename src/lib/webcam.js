// Поиск рамки вебки в стриме: вебка — это прямоугольная врезка поверх игры, её границы
// стоят на месте, а картинка игры вокруг меняется. Берём несколько кадров, где видно лицо,
// считаем, в какой доле кадров в каждой точке есть резкий перепад яркости, и ищем вокруг лица
// ровные линии, которые есть почти во всех кадрах.
const { execFile } = require('child_process');

const W = 480;

function grabGray(ffmpeg, src, t, w, h) {
  return new Promise((resolve) => {
    execFile(
      ffmpeg,
      ['-v', 'error', '-ss', String(Math.max(0, t)), '-i', src, '-frames:v', '1', '-vf', `scale=${w}:${h},format=gray`, '-f', 'rawvideo', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: w * h * 2 },
      (err, out) => resolve(!err && out && out.length === w * h ? out : null)
    );
  });
}

// face: { x, y, h } в долях кадра (центр лица и его высота). Возвращает [x, y, w, h] в долях или null.
async function detectBox(ffmpeg, src, srcW, srcH, times, face) {
  const H = Math.round((W * srcH) / srcW / 2) * 2;
  const frames = [];
  for (const t of times) {
    const f = await grabGray(ffmpeg, src, t, W, H);
    if (f) frames.push(f);
  }
  if (frames.length < 3) return null;
  return boxFromFrames(frames, W, H, face);
}

function boxFromFrames(frames, w, h, face) {
  const TH = 6;
  const n = frames.length;
  const ex = new Float32Array(w * h); // доля кадров с вертикальной границей (перепад по x)
  const ey = new Float32Array(w * h); // то же для горизонтальной
  const mean = new Float32Array(w * h);
  const sd = new Float32Array(w * h); // насколько точка меняется во времени
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) mean[i] += f[i] / n;
    for (let y = 1; y < h; y++) {
      for (let x = 1; x < w; x++) {
        const i = y * w + x;
        if (Math.abs(f[i] - f[i - 1]) > TH) ex[i] += 1 / n;
        if (Math.abs(f[i] - f[i - w]) > TH) ey[i] += 1 / n;
      }
    }
  }
  for (const f of frames) for (let i = 0; i < f.length; i++) sd[i] += (f[i] - mean[i]) ** 2 / n;
  for (let i = 0; i < sd.length; i++) sd[i] = Math.sqrt(sd[i]);

  const clampI = (v, a, b) => Math.max(a, Math.min(b, Math.round(v)));
  const avgSd = (x0, x1, y0, y1) => {
    x0 = clampI(x0, 0, w - 1);
    x1 = clampI(x1, 0, w - 1);
    y0 = clampI(y0, 0, h - 1);
    y1 = clampI(y1, 0, h - 1);
    let s = 0;
    let k = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++, k++) s += sd[y * w + x];
    return k ? s / k : 0;
  };
  // Граница врезки: линия есть в большинстве кадров, и с внутренней стороны (комната стримера)
  // картинка почти неподвижна, а снаружи (игра) заметно меняется.
  const lineScore = (persist, inside, outside) => {
    if (persist < 0.4) return 0;
    // чёткая линия почти во всех кадрах — достаточно, чтобы снаружи двигалось хоть немного сильнее
    const need = persist >= 0.75 ? inside * 1.2 + 2 : Math.max(4, inside * 2.5);
    if (outside < need) return 0;
    return persist * ((outside - inside) / (outside + inside + 1));
  };
  const colAt = (x, y0, y1, dir) => {
    let p = 0;
    for (let y = y0; y <= y1; y++) p += Math.max(ex[y * w + x], ex[y * w + x + 1] || 0);
    p /= y1 - y0 + 1;
    const ins = dir > 0 ? avgSd(x - 5, x - 2, y0, y1) : avgSd(x + 2, x + 5, y0, y1);
    const out = dir > 0 ? avgSd(x + 2, x + 5, y0, y1) : avgSd(x - 5, x - 2, y0, y1);
    return lineScore(p, ins, out);
  };
  const rowAt = (y, x0, x1, dir) => {
    let p = 0;
    for (let x = x0; x <= x1; x++) p += Math.max(ey[y * w + x], ey[(y + 1) * w + x] || 0);
    p /= x1 - x0 + 1;
    const ins = dir > 0 ? avgSd(x0, x1, y - 5, y - 2) : avgSd(x0, x1, y + 2, y + 5);
    const out = dir > 0 ? avgSd(x0, x1, y + 2, y + 5) : avgSd(x0, x1, y - 5, y - 2);
    return lineScore(p, ins, out);
  };
  // лучшая граница на отрезке поиска; нет границы, а поиск дошёл до края кадра — край кадра
  const scan = (from, to, score, edge) => {
    const step = to > from ? 1 : -1;
    let best = null;
    for (let v = from; step > 0 ? v <= to : v >= to; v += step) {
      const s = score(v);
      if (s > 0 && (!best || s > best.s)) best = { v: step > 0 ? v + 1 : v, s };
    }
    if (best) return best.v;
    return Math.abs(to - edge) <= 2 ? edge : null;
  };

  const fx = face.x * w;
  const fy = face.y * h;
  const fh = Math.max(4, face.h * h);
  const reach = fh * 9;
  const ys0 = clampI(fy - fh * 0.8, 1, h - 2);
  const ys1 = clampI(fy + fh * 0.8, 1, h - 2);
  const right = scan(clampI(fx + fh * 1.2, 6, w - 7), clampI(fx + reach, 6, w - 7), (x) => colAt(x, ys0, ys1, 1), w - 7);
  const left = scan(clampI(fx - fh * 1.2, 6, w - 7), clampI(fx - reach, 6, w - 7), (x) => colAt(x, ys0, ys1, -1), 6);
  if (right == null || left == null) return null;
  const L = left <= 6 ? 0 : left;
  const R = right >= w - 7 ? w : right;
  const xs0 = clampI(L + 3, 1, w - 2);
  const xs1 = clampI(R - 3, 1, w - 2);
  const bottom = scan(clampI(fy + fh * 1.2, 6, h - 7), clampI(fy + reach, 6, h - 7), (y) => rowAt(y, xs0, xs1, 1), h - 7);
  const top = scan(clampI(fy - fh * 1.2, 6, h - 7), clampI(fy - reach, 6, h - 7), (y) => rowAt(y, xs0, xs1, -1), 6);
  if (bottom == null || top == null) return null;
  const T = top <= 6 ? 0 : top;
  const B = bottom >= h - 7 ? h : bottom;
  const bw = R - L;
  const bh = B - T;
  // правдоподобие: рамка не крошечная и не на весь кадр
  if (bh < fh * 2.2 || bw < fh * 2.2 || bw > w * 0.8 || bh > h * 0.8) return null;
  const ar = bw / bh;
  if (ar < 0.5 || ar > 3.5) return null;
  return [L / w, T / h, bw / w, bh / h].map((v) => +v.toFixed(4));
}

module.exports = { detectBox, boxFromFrames };
