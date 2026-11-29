// Автокадрирование по лицам: общая логика для превью (renderer) и экспорта (main).
// samples: [{ t, f: [[x, y, w, h], ...] }] — время в секундах от начала видео, координаты 0..1 (левый верх).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClipTracking = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const MIN_FACE_H = 0.06;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function inClip(samples, clip) {
    return samples.filter((s) => s.t >= clip.start - 0.01 && s.t <= clip.end + 0.01);
  }

  const bigFaces = (s) => s.f.filter((f) => f[3] >= MIN_FACE_H);
  const cx = (f) => f[0] + f[2] / 2;
  const cy = (f) => f[1] + f[3] / 2;
  const area = (f) => f[2] * f[3];

  // Что за сцена в клипе: нет лиц / один человек / двое рядом.
  function analyze(samples, clip, srcW, srcH) {
    const ss = inClip(samples, clip);
    if (!ss.length) return { kind: 'unknown', mode: null };
    let withFace = 0;
    let withTwo = 0;
    for (const s of ss) {
      const fs = bigFaces(s).sort((a, b) => area(b) - area(a));
      if (fs.length) withFace++;
      if (fs.length >= 2 && fs[1][3] >= 0.08 && Math.abs(cx(fs[0]) - cx(fs[1])) > 0.25) withTwo++;
    }
    const landscape = srcW / srcH > 1.2;
    const faceRatio = withFace / ss.length;
    const twoRatio = withTwo / ss.length;
    if (landscape && twoRatio >= 0.5) return { kind: 'two', mode: 'split', faceRatio, twoRatio };
    const cam = landscape && faceRatio >= 0.3 ? camGuess(ss) : null;
    if (cam && cam.small && cam.side) return { kind: 'stream', mode: 'stream', faceRatio, twoRatio };
    if (faceRatio >= 0.3) return { kind: 'one', mode: 'track', faceRatio, twoRatio };
    // вебки нет: игра на весь кадр 9:16 с лёгким зумом на действие
    return { kind: 'none', mode: 'crop', faceRatio, twoRatio };
  }

  // Траектория «камеры» для режима track: ключевые кадры [t (от начала клипа), cropX, cropY].
  function trackPath(samples, clip, srcW, srcH) {
    const ss = inClip(samples, clip);
    const zoom = Math.max(1, clip.zoom || 1);
    const cwN = Math.min(1, (srcH * 9) / 16 / srcW) / zoom; // ширина окна в долях кадра
    const chN = Math.min(1, (srcW * 16) / 9 / srcH) / zoom;
    const toCrop = (x, y) => [
      cwN >= 0.999 ? 0.5 : clamp((x - cwN / 2) / (1 - cwN), 0, 1),
      chN >= 0.999 ? 0.5 : clamp((y - chN * 0.4) / (1 - chN), 0, 1), // лицо чуть выше центра
    ];
    let target = null; // текущее отслеживаемое лицо [x, y, area]
    let cam = null; // положение камеры [x, y]
    let jump = 0;
    const kf = [];
    for (const s of ss) {
      const fs = bigFaces(s);
      if (fs.length) {
        let pick = fs.reduce((a, b) => (area(b) > area(a) ? b : a));
        if (target) {
          // держимся за прежнего человека, если другой не намного крупнее
          const near = fs
            .map((f) => ({ f, d: Math.hypot(cx(f) - target[0], cy(f) - target[1]) }))
            .sort((a, b) => a.d - b.d)[0];
          if (near.d < 0.12 && area(pick) < area(near.f) * 1.6) pick = near.f;
        }
        target = [cx(pick), cy(pick), area(pick)];
      }
      if (!target) {
        kf.push([s.t - clip.start, clip.cropX ?? 0.5, clip.cropY ?? 0.5]);
        continue;
      }
      if (!cam) cam = [target[0], target[1]];
      const dx = target[0] - cam[0];
      const dy = target[1] - cam[1];
      if (Math.abs(dx) > cwN * 0.45) {
        // лицо резко оказалось в другом месте: если это держится 2 замера — смена плана, режем сразу
        if (++jump >= 2) {
          cam = [target[0], target[1]];
          jump = 0;
          const k = kf[kf.length - 1];
          if (k) kf.push([s.t - clip.start - 0.001, k[1], k[2]]);
        }
      } else {
        jump = 0;
        // мёртвая зона: мелкие движения головы не дёргают кадр
        if (Math.abs(dx) > cwN * 0.12) cam[0] += (dx - Math.sign(dx) * cwN * 0.12) * 0.35;
        if (Math.abs(dy) > chN * 0.12) cam[1] += (dy - Math.sign(dy) * chN * 0.12) * 0.35;
      }
      const [x, y] = toCrop(cam[0], cam[1]);
      kf.push([Math.max(0, s.t - clip.start), +x.toFixed(4), +y.toFixed(4)]);
    }
    // до первого лица держим первое найденное положение
    const first = kf.find((k) => k);
    if (!first) return [[0, clip.cropX ?? 0.5, clip.cropY ?? 0.5]];
    return kf;
  }

  function at(kf, t) {
    if (!kf || !kf.length) return [0.5, 0.5];
    if (t <= kf[0][0]) return [kf[0][1], kf[0][2]];
    for (let i = 1; i < kf.length; i++) {
      if (t <= kf[i][0]) {
        const a = kf[i - 1];
        const b = kf[i];
        const u = b[0] - a[0] > 0 ? (t - a[0]) / (b[0] - a[0]) : 1;
        return [a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
      }
    }
    const l = kf[kf.length - 1];
    return [l[1], l[2]];
  }

  // Режим «два спикера»: два окна 9:8 (верх/низ кадра 1080×960) вокруг двух лиц.
  function splitLayout(samples, clip, srcW, srcH) {
    const ss = inClip(samples, clip);
    const L = [];
    const R = [];
    for (const s of ss) {
      const fs = bigFaces(s).sort((a, b) => area(b) - area(a)).slice(0, 2);
      if (fs.length < 2 || Math.abs(cx(fs[0]) - cx(fs[1])) < 0.25) continue;
      fs.sort((a, b) => cx(a) - cx(b));
      L.push(fs[0]);
      R.push(fs[1]);
    }
    if (!L.length) return null;
    const med = (arr, fn) => {
      const v = arr.map(fn).sort((a, b) => a - b);
      return v[v.length >> 1];
    };
    const rect = (arr) => {
      const fx = med(arr, cx) * srcW;
      const fy = med(arr, cy) * srcH;
      const fh = med(arr, (f) => f[3]) * srcH;
      let h = clamp(fh * 2.8, srcH * 0.3, srcH);
      let w = h * (9 / 8);
      if (w > srcW * 0.6) {
        w = srcW * 0.6;
        h = w / (9 / 8);
      }
      const x = clamp(fx - w / 2, 0, srcW - w);
      const y = clamp(fy - h * 0.42, 0, srcH - h);
      const even = (n) => Math.round(n / 2) * 2;
      return { sx: even(x), sy: even(y), sw: even(w), sh: even(h) };
    };
    const a = rect(L);
    const b = rect(R);
    return clip.splitSwap ? { top: b, bottom: a } : { top: a, bottom: b };
  }

  // Где в кадре вебка стримера: медиана самого крупного лица по клипу.
  // small + side — лицо мелкое и сбоку/в углу, т.е. это врезка вебки поверх игры.
  function camGuess(ss) {
    const fs = ss.map((s) => bigFaces(s).sort((a, b) => area(b) - area(a))[0]).filter(Boolean);
    if (!fs.length) return null;
    const med = (fn) => {
      const v = fs.map(fn).sort((a, b) => a - b);
      return v[v.length >> 1];
    };
    const x = med(cx);
    const y = med(cy);
    const h = med((f) => f[3]);
    return { x, y, h, small: h < 0.2, side: x < 0.34 || x > 0.66 || y > 0.62 || y < 0.3 };
  }

  // Режим «Стрим»: окно вебки вокруг лица — лицо по центру, глаза в верхней трети окна.
  function streamLayout(samples, clip, srcW, srcH, camShare = 0.4) {
    const g = camGuess(inClip(samples, clip));
    if (!g) return null;
    const a = 1080 / (1920 * camShare); // пропорции полосы вебки
    const sh = clamp(g.h * srcH * 3.2, srcH * 0.12, srcH);
    const sw = Math.min(srcW, sh * a);
    return {
      camX: +g.x.toFixed(4),
      camY: +clamp(g.y + (0.14 * sh) / srcH, 0, 1).toFixed(4),
      camZoom: +clamp(srcW / sw, 1, 10).toFixed(3),
    };
  }

  // Пересчёт авто-режима и траекторий для клипа (мутирует clip).
  function applyToClip(clip, samples, srcW, srcH) {
    if (clip.mode === 'auto') {
      const a = analyze(samples, clip, srcW, srcH);
      if (!a.mode) return clip;
      clip.mode = a.mode;
      clip.autoMode = a.mode;
      if (a.kind === 'none' && srcW / srcH > 1.2 && !(clip.zoom > 1)) clip.zoom = 1.1;
    }
    if (clip.mode === 'track') clip.track = trackPath(samples, clip, srcW, srcH);
    if (clip.mode === 'stream' && (!clip.stream || clip.stream.auto !== false)) {
      const share = (clip.stream && clip.stream.camShare) || 0.4;
      const cam = streamLayout(samples, clip, srcW, srcH, share);
      clip.stream = { ...(clip.stream || {}), ...(cam || {}), camShare: share, auto: true, camFound: Boolean(cam) };
    }
    if (clip.mode === 'split') {
      clip.split = splitLayout(samples, clip, srcW, srcH);
      if (!clip.split) clip.mode = 'track';
      if (clip.mode === 'track') clip.track = trackPath(samples, clip, srcW, srcH);
    }
    return clip;
  }

  // Какие отрезки ещё не проанализированы.
  function missingRanges(analyzed, start, end) {
    const out = [];
    let cur = start;
    for (const [a, b] of [...(analyzed || [])].sort((x, y) => x[0] - y[0])) {
      if (b <= cur) continue;
      if (a > cur) out.push([cur, Math.min(a, end)]);
      cur = Math.max(cur, b);
      if (cur >= end) break;
    }
    if (cur < end) out.push([cur, end]);
    return out.filter(([a, b]) => b - a > 0.3);
  }

  return { analyze, trackPath, at, splitLayout, streamLayout, applyToClip, missingRanges };
});
