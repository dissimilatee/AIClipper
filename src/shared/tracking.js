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

  // «Игра снизу» (подкаст сверху, залипательный геймплей снизу): работает в режимах слежения, «вручную» и размытого фона.
  const FILLER_MODES = ['track', 'crop', 'blur'];
  const hasFiller = (clip) => Boolean(clip && clip.filler && FILLER_MODES.includes(clip.mode));
  // высота полосы подкаста в кадре 1080×1920 (чётная)
  function podHeight(clip) {
    if (!hasFiller(clip)) return 1920;
    const share = clamp(Number.isFinite(clip.fillerShare) ? clip.fillerShare : 0.5, 0.35, 0.7);
    return Math.max(2, Math.round((1920 * share) / 2) * 2);
  }
  // пропорции окна подкаста (ширина / высота): 9:16 без игры, шире — с игрой
  const podAspect = (clip) => 1080 / podHeight(clip);

  // Что за сцена в клипе: нет лиц / один человек / двое рядом.
  function analyze(samples, clip, srcW, srcH, boxes = null) {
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
    const cam = landscape ? findCam(samples, clip, boxes) : null;
    if (cam && isWebcam(cam)) return { kind: 'stream', mode: 'stream', faceRatio, twoRatio, cam };
    if (faceRatio >= 0.3) return { kind: 'one', mode: 'track', faceRatio, twoRatio };
    // вебки нет: игра на весь кадр 9:16 с лёгким зумом на действие
    return { kind: 'none', mode: 'crop', faceRatio, twoRatio };
  }

  // Траектория «камеры» для режима track: ключевые кадры [t (от начала клипа), cropX, cropY].
  function trackPath(samples, clip, srcW, srcH) {
    const ss = inClip(samples, clip);
    const zoom = Math.max(1, clip.zoom || 1);
    const ar = podAspect(clip);
    const cwN = Math.min(1, (srcH * ar) / srcW) / zoom; // ширина окна в долях кадра
    const chN = Math.min(1, srcW / ar / srcH) / zoom;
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

  // ---------- вебка стримера ----------
  // Лица в вебке часто мелкие (5–6 % высоты кадра), поэтому порог ниже, чем для слежения.
  const MIN_CAM_H = 0.03;
  const median = (v) => {
    const a = [...v].sort((p, q) => p - q);
    return a.length ? a[a.length >> 1] : 0;
  };

  // Группы лиц по месту в кадре. Вебка — группа, которая стоит на месте почти всё время;
  // лица персонажей игры бегают по кадру и появляются урывками.
  function faceGroups(ss) {
    const groups = [];
    for (const s of ss) {
      for (const f of s.f) {
        if (f[3] < MIN_CAM_H) continue;
        const x = cx(f);
        const y = cy(f);
        let g = groups.find((q) => Math.abs(q.x - x) < 0.09 && Math.abs(q.y - y) < 0.11);
        if (!g) groups.push((g = { x, y, pts: [], ts: new Set() }));
        g.pts.push([x, y, f[3], s.t]);
        g.ts.add(s.t);
        g.x += (x - g.x) / g.pts.length;
        g.y += (y - g.y) / g.pts.length;
      }
    }
    return groups.map((g) => {
      const x = median(g.pts.map((p) => p[0]));
      const y = median(g.pts.map((p) => p[1]));
      const h = median(g.pts.map((p) => p[2]));
      const spread = median(g.pts.map((p) => Math.abs(p[0] - x) + Math.abs(p[1] - y)));
      return {
        x,
        y,
        h,
        spread,
        hits: g.ts.size,
        presence: g.ts.size / ss.length,
        times: [...g.ts].sort((a, b) => a - b),
        side: x < 0.34 || x > 0.66 || y > 0.62 || y < 0.3,
      };
    });
  }

  const near = (a, b) => Math.abs(a.x - b.x) < 0.09 && Math.abs(a.y - b.y) < 0.11;
  const camScore = (g) => g.presence * (g.spread < 0.02 ? 1 : 0.02 / g.spread) * (g.side ? 1.5 : 1) * (g.h < 0.25 ? 1 : 0.4);

  // Самая «вебочная» группа по всему видео (кэш на массив samples).
  const globalCache = new WeakMap();
  function globalCam(samples) {
    if (globalCache.has(samples)) return globalCache.get(samples);
    const best = faceGroups(samples).sort((a, b) => camScore(b) - camScore(a))[0] || null;
    const g = best && best.presence >= 0.2 && best.spread < 0.04 ? best : null;
    globalCache.set(samples, g);
    return g;
  }

  // Где вебка в клипе: группа лиц, которая стоит на месте; совпадение с вебкой всего стрима — плюс.
  function findCam(samples, clip, boxes = null) {
    const ss = inClip(samples, clip);
    if (!ss.length) return null;
    const glob = globalCam(samples);
    let best = null;
    let bestScore = 0;
    for (const g of faceGroups(ss)) {
      if (g.hits < 2) continue;
      g.global = Boolean(glob && near(g, glob));
      g.boxed = Boolean(boxFor(g, boxes, clip));
      const sc = camScore(g) * (g.global ? 3 : 1) * (g.boxed ? 4 : 1);
      if (sc > bestScore) {
        best = g;
        bestScore = sc;
      }
    }
    return best;
  }

  // Похоже ли на врезку вебки: стоит на месте, не на весь кадр, и либо в углу/сбоку, либо это вебка всего стрима.
  function isWebcam(g) {
    if (!g || g.h > 0.3) return false;
    if (g.boxed) return g.hits >= 2; // вокруг лица нашлась рамка врезки
    if (g.global) return g.hits >= 2 && g.spread <= 0.06; // в вебке бывает двое — середина группы гуляет
    return g.spread <= 0.04 && g.presence >= 0.3 && g.side && g.h < 0.2;
  }

  // Кандидаты в вебку для поиска рамки (по убыванию правдоподобия).
  function camCandidates(samples, clip) {
    const ss = inClip(samples, clip);
    const glob = globalCam(samples);
    return faceGroups(ss)
      .map((g) => ({ ...g, global: Boolean(glob && near(g, glob)) }))
      .filter((g) => g.hits >= 2 && g.h <= 0.3 && g.spread <= 0.06 && (g.global || (g.presence >= 0.3 && g.spread <= 0.04)))
      .sort((a, b) => camScore(b) * (b.global ? 3 : 1) - camScore(a) * (a.global ? 3 : 1));
  }

  // Рамка вебки, найденная по кадрам (faces.json → boxes): ближайшая по времени с тем же местом лица.
  function boxFor(g, boxes, clip) {
    if (!g || !boxes || !boxes.length) return null;
    const mid = (clip.start + clip.end) / 2;
    const ok = boxes.filter((b) => b.box && near(b, g) && g.x >= b.box[0] && g.x <= b.box[0] + b.box[2] && g.y >= b.box[1] && g.y <= b.box[1] + b.box[3]);
    ok.sort((p, q) => Math.abs((p.a + p.b) / 2 - mid) - Math.abs((q.a + q.b) / 2 - mid));
    return ok[0] ? ok[0].box : null;
  }

  // Режим «Стрим»: окно вебки. Если рамка вебки известна — показываем её целиком, а высоту полосы
  // подбираем под её пропорции; иначе — окно вокруг лица (лицо по центру, глаза в верхней трети).
  // camShare: высота полосы, заданная пользователем (null — подобрать).
  function streamLayout(samples, clip, srcW, srcH, camShare = null, boxes = null) {
    let g = findCam(samples, clip, boxes);
    if (!g || !isWebcam(g)) {
      const glob = globalCam(samples);
      g = glob ? { ...glob, global: true, fallback: true } : g;
    }
    if (!g) return null;
    const box = boxFor(g, boxes, clip);
    if (box) {
      const bx = box[0] * srcW;
      const by = box[1] * srcH;
      const bw = box[2] * srcW * 0.985;
      const bh = box[3] * srcH * 0.985;
      const share = camShare || clamp(Math.round((1080 / (bw / bh) / 1920) * 200) / 200, 0.25, 0.45);
      const a = 1080 / (1920 * share);
      let sw;
      let sh;
      let x;
      let y;
      if (bw / bh > a) {
        sh = bh;
        sw = sh * a;
        x = clamp(g.x * srcW, bx + sw / 2, bx + bw - sw / 2);
        y = by + (box[3] * srcH) / 2;
      } else {
        sw = bw;
        sh = sw / a;
        x = bx + (box[2] * srcW) / 2;
        y = clamp(g.y * srcH + 0.14 * sh, by + sh / 2, by + bh - sh / 2);
      }
      return {
        camX: +(x / srcW).toFixed(4),
        camY: +(y / srcH).toFixed(4),
        camZoom: +clamp(srcW / sw, 1, 10).toFixed(3),
        camShare: share,
        camBox: box,
        camFallback: Boolean(g.fallback),
      };
    }
    const share = camShare || 0.4;
    const a = 1080 / (1920 * share);
    const sh = clamp(g.h * srcH * 4.5, srcH * 0.15, srcH);
    const sw = Math.min(srcW, sh * a);
    return {
      camX: +g.x.toFixed(4),
      camY: +clamp(g.y + (0.14 * sh) / srcH, 0, 1).toFixed(4),
      camZoom: +clamp(srcW / sw, 1, 10).toFixed(3),
      camShare: share,
      camBox: null,
      camFallback: Boolean(g.fallback),
    };
  }

  // Пересчёт авто-режима и траекторий для клипа (мутирует clip).
  function applyToClip(clip, samples, srcW, srcH, boxes = null) {
    if (clip.mode === 'auto') {
      const a = analyze(samples, clip, srcW, srcH, boxes);
      if (!a.mode) return clip;
      clip.mode = a.mode;
      clip.autoMode = a.mode;
      if (a.kind === 'none' && srcW / srcH > 1.2 && !(clip.zoom > 1)) clip.zoom = 1.1;
    }
    if (clip.mode === 'track') clip.track = trackPath(samples, clip, srcW, srcH);
    if (clip.mode === 'stream' && (!clip.stream || clip.stream.auto !== false)) {
      const old = clip.stream || {};
      const userShare = old.shareSet ? old.camShare : null;
      const cam = streamLayout(samples, clip, srcW, srcH, userShare, boxes);
      clip.stream = { ...old, ...(cam || {}), camShare: (cam && cam.camShare) || userShare || 0.4, auto: true, camFound: Boolean(cam) };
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

  return { hasFiller, podHeight, podAspect, analyze, trackPath, at, splitLayout, streamLayout, applyToClip, missingRanges, findCam, isWebcam, faceGroups, camCandidates };
});
