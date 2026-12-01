// Общая геометрия кадра 9:16 — одинаковая для превью (renderer) и экспорта (ffmpeg в main).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./tracking'));
  else root.ClipLayout = factory(root.ClipTracking);
})(typeof self !== 'undefined' ? self : this, function (Tracking) {
  const OUT_W = 1080;
  const OUT_H = 1920;
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));

  // ar — пропорции окна (ширина / высота): 9:16 на весь кадр или шире, если снизу «игра»
  function cropRect(srcW, srcH, zoom, cx, cy, ar = 9 / 16) {
    const baseW = Math.min(srcW, srcH * ar);
    const baseH = Math.min(srcH, srcW / ar);
    const sw = Math.min(even(baseW / zoom), srcW - (srcW % 2));
    const sh = Math.min(even(baseH / zoom), srcH - (srcH % 2));
    return {
      mode: 'crop',
      sw,
      sh,
      sx: Math.max(0, Math.round((srcW - sw) * clamp01(cx))),
      sy: Math.max(0, Math.round((srcH - sh) * clamp01(cy))),
    };
  }

  // «Стиль клипа»: вебка ~40% высоты сверху, игра ~60% снизу на всю полосу (центр действия).
  // gameZoom: null — игра заполняет свою полосу целиком.
  const STREAM_DEFAULTS = { camShare: 0.4, camX: 0.5, camY: 0.5, camZoom: 4, gameZoom: null, gameX: 0.5, gameY: 0.5 };
  const clampN = (v, a, b, d) => Math.max(a, Math.min(b, Number.isFinite(v) ? v : d));

  // Режим «Стрим»: вебка (окно исходника) на одной полосе кадра, игра — на другой.
  // Игра рисуется шириной OUT_W·gameZoom (1 = видно весь кадр игры), лишнее место заполняет её размытая копия.
  function streamGeom(srcW, srcH, clip) {
    const s = { ...STREAM_DEFAULTS, ...(clip.stream || {}) };
    const camShare = clampN(s.camShare, 0.2, 0.55, 0.4);
    const ch = even(OUT_H * camShare);
    const gh = OUT_H - ch;
    const camTop = !clip.splitSwap;
    // окно вебки с пропорциями своей полосы
    const a = OUT_W / ch;
    let sw = srcW / clampN(s.camZoom, 1, 10, 4);
    let sh = sw / a;
    if (sh > srcH) {
      sh = srcH;
      sw = sh * a;
    }
    sw = Math.min(even(sw), srcW - (srcW % 2));
    sh = Math.min(even(sh), srcH - (srcH % 2));
    const cam = {
      sw,
      sh,
      sx: even(Math.max(0, Math.min(srcW - sw, clampN(s.camX, 0, 1, 0.5) * srcW - sw / 2))),
      sy: even(Math.max(0, Math.min(srcH - sh, clampN(s.camY, 0, 1, 0.5) * srcH - sh / 2))),
    };
    cam.sx = Math.min(cam.sx, srcW - sw);
    cam.sy = Math.min(cam.sy, srcH - sh);
    const fill = Math.max(1, (gh * srcW) / srcH / OUT_W);
    const dw = even(OUT_W * (s.gameZoom == null ? fill : clampN(s.gameZoom, 1, 4, fill)));
    const dh = even((dw * srcH) / srcW);
    const dx = Math.round((OUT_W - dw) * clampN(s.gameX, 0, 1, 0.5));
    const dy = Math.round((gh - dh) * clampN(s.gameY, 0, 1, 0.5));
    // видимая часть игры внутри своей полосы (в координатах полосы и исходника)
    const vx0 = Math.max(0, dx);
    const vy0 = Math.max(0, dy);
    const vx1 = Math.min(OUT_W, dx + dw);
    const vy1 = Math.min(gh, dy + dh);
    const vis = {
      x: vx0,
      y: vy0,
      w: even(vx1 - vx0),
      h: even(vy1 - vy0),
      sx: Math.round(((vx0 - dx) / dw) * srcW),
      sy: Math.round(((vy0 - dy) / dh) * srcH),
    };
    vis.sw = Math.max(2, Math.min(srcW - vis.sx, Math.round((vis.w / dw) * srcW)));
    vis.sh = Math.max(2, Math.min(srcH - vis.sy, Math.round((vis.h / dh) * srcH)));
    return {
      mode: 'stream',
      camTop,
      ch,
      gh,
      camY0: camTop ? 0 : gh,
      gameY0: camTop ? ch : 0,
      cam,
      game: { dw, dh, dx, dy, vis, covered: dh >= gh && dw >= OUT_W },
      boundary: camTop ? ch / OUT_H : gh / OUT_H,
    };
  }

  // Что и куда рисовать в момент t (секунды от начала клипа).
  // crop / track: окно 9:16 (sx,sy,sw,sh) из исходника на весь кадр.
  // blur: исходник целиком (fw×fh) поверх размытой копии, в позиции (fx,fy).
  // split: два окна исходника — в верхнюю и нижнюю половину кадра.
  // «Игра снизу»: подкаст рисуется в верхнюю полосу высотой podH, ниже — фоновое видео (fill).
  function compute(srcW, srcH, clip, t = 0) {
    const L = computeBase(srcW, srcH, clip, t);
    if (Tracking.hasFiller(clip)) {
      L.podH = Tracking.podHeight(clip);
      L.fill = { y: L.podH, h: OUT_H - L.podH };
      L.boundary = L.podH / OUT_H;
    } else {
      L.podH = OUT_H;
      L.fill = null;
    }
    return L;
  }

  // С какого места фонового видео начинать в этом клипе: у каждого клипа своё, но всегда одно и то же
  // (превью и экспорт совпадают). fillerDur — длина фонового видео, len — длина клипа (секунды).
  function fillerOffset(clip, fillerDur, len) {
    const room = (fillerDur || 0) - (len || 0) - 0.5;
    if (!(room > 0)) return 0;
    let h = 2166136261;
    for (const ch of String(clip.id || '')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    // перемешиваем биты, чтобы похожие id давали далёкие места
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return ((h >>> 0) / 4294967296) * room;
  }

  function computeBase(srcW, srcH, clip, t) {
    const zoom = Math.max(1, Math.min(4, clip.zoom || 1));
    const PH = Tracking.podHeight(clip);
    const ar = OUT_W / PH;
    if (clip.mode === 'split' && clip.split) {
      return { mode: 'split', top: clip.split.top, bottom: clip.split.bottom };
    }
    if (clip.mode === 'stream') return streamGeom(srcW, srcH, clip);
    if (clip.mode === 'blur') {
      let fw = OUT_W * zoom;
      let fh = (fw * srcH) / srcW;
      if (fh > PH * zoom) {
        fh = PH * zoom;
        fw = (fh * srcW) / srcH;
      }
      fw = even(fw);
      fh = even(fh);
      return {
        mode: 'blur',
        fw,
        fh,
        fx: Math.round((OUT_W - fw) * clamp01(clip.cropX)),
        fy: Math.round((PH - fh) * clamp01(clip.cropY)),
      };
    }
    if (clip.mode === 'track' && clip.track && clip.track.length) {
      const [x, y] = Tracking.at(clip.track, t);
      return cropRect(srcW, srcH, zoom, x, y, ar);
    }
    return cropRect(srcW, srcH, zoom, clip.cropX, clip.cropY, ar);
  }

  // ---- Баннер кампании ----
  // Центр баннера по позиции из правил (доли кадра). Верх и низ — вне зон, где TikTok и Shorts рисуют
  // свои кнопки и описание; края — с отступом.
  const MAX_BANNER_PCT = 300;
  const BANNER_AT = {
    top: [0.5, 0.14],
    center: [0.5, 0.5],
    bottom: [0.5, 0.7],
    'top-left': [0.27, 0.14],
    'top-right': [0.73, 0.14],
    'bottom-left': [0.27, 0.7],
    'bottom-right': [0.73, 0.7],
  };
  // cfg — banner из чек-листа кампании; natW×natH — размер файла баннера. Возвращает рамку в пикселях кадра 1080×1920.
  function bannerBox(cfg, natW, natH) {
    if (!cfg || !natW || !natH) return null;
    // Ширина больше 100% — для баннеров с зелёным фоном/прозрачностью: пустые поля файла уходят за край
    // кадра, а сам баннер становится крупнее. Выше кадра баннер не бывает.
    const pct = Number(cfg.widthPct) > 0 ? Math.min(MAX_BANNER_PCT, Math.max(10, Number(cfg.widthPct))) : 60;
    let w = Math.round((OUT_W * pct) / 100 / 2) * 2;
    let h = Math.round((w * natH) / natW / 2) * 2;
    if (h > OUT_H) {
      h = OUT_H;
      w = Math.round((h * natW) / natH / 2) * 2;
    }
    const [cx, cy0] = BANNER_AT[cfg.position] || BANNER_AT.top;
    const cy = Number(cfg.yPct) > 0 ? Math.min(100, Number(cfg.yPct)) / 100 : cy0;
    // шире кадра — по центру (края уходят за кадр поровну), иначе — внутри кадра
    const x = w > OUT_W ? Math.round((OUT_W - w) / 2) : Math.round(Math.min(OUT_W - w, Math.max(0, cx * OUT_W - w / 2)));
    const y = Math.round(Math.min(OUT_H - h, Math.max(0, cy * OUT_H - h / 2)));
    return { x, y, w, h };
  }
  // Когда баннер виден в клипе длиной duration: [от, до] в секундах готового клипа.
  function bannerWindow(cfg, duration) {
    if (!cfg) return null;
    let a = 0;
    let b = duration;
    if (cfg.timing === 'range') {
      a = Math.max(0, Number(cfg.from) || 0);
      b = Number(cfg.to) > a ? Math.min(duration, Number(cfg.to)) : duration;
    } else if (cfg.timing === 'byLength') {
      const m = byLengthMarks(cfg, duration, 0)[0];
      a = Math.max(0, Math.min(duration, m ?? 0));
      b = Math.min(duration, a + (Number(cfg.minSeconds) || 5));
    } else if (cfg.timing === 'last') {
      const n = Number(cfg.lastSec) > 0 ? Number(cfg.lastSec) : duration;
      a = Math.max(0, duration - n);
    }
    // правила требуют минимум секунд — сначала продлеваем к концу клипа, потом к началу
    const min = Number(cfg.minSeconds) || 0;
    if (min && b - a < min) b = Math.min(duration, a + min);
    if (min && b - a < min) a = Math.max(0, b - min);
    return a < b ? [a, b] : null;
  }

  // Расписание «по длине ролика» (как у Multicast): длина считается по ГОТОВОМУ ролику вместе с баннерами.
  // Короче shortUnder — баннер в конце; до midUnder — ровно посередине; длиннее — на firstAt и дальше
  // каждые every секунд, пока ролик доходит до отметки. Возвращает секунды ГОТОВОГО ролика.
  function byLengthMarks(cfg, D, B) {
    const shortUnder = Number(cfg.shortUnder) > 0 ? Number(cfg.shortUnder) : 30;
    const midUnder = Number(cfg.midUnder) > 0 ? Number(cfg.midUnder) : 60;
    const firstAt = Number(cfg.firstAt) >= 0 && cfg.firstAt !== null ? Number(cfg.firstAt) : 30;
    const every = Number(cfg.every) > 0 ? Number(cfg.every) : 60;
    const F = D + B;
    if (F < shortUnder) return [D]; // в конце: заканчивается вместе с роликом
    if (F <= midUnder) return [F / 2];
    const marks = [];
    for (let m = firstAt; marks.length < 50; m += every) {
      // отметка m в готовом ролике = секунда клипа m − (сколько баннеров уже вставлено) × B
      if (m - marks.length * B >= D) break;
      marks.push(m);
    }
    return marks;
  }

  // Видеобаннер «Пауза»: в каждую из секунд клип замирает на кадре, его звук глушится, баннер играет
  // целиком со своим звуком (len секунд), потом клип продолжается. Готовый ролик длиннее на len × вставок.
  // Возвращает [{ at, len, outAt }]: at — секунда клипа, outAt — секунда готового ролика.
  // banner — файл баннера кампании (kind, duration, mode, insertAt), cfg — баннер из правил.
  function bannerInserts(cfg, banner, duration) {
    if (!banner || banner.kind !== 'video' || !(banner.duration > 0)) return [];
    if ((banner.mode || 'insert') !== 'insert') return [];
    const B = banner.duration;
    let outMarks;
    if (Number.isFinite(banner.insertAt)) outMarks = [banner.insertAt];
    else if (cfg && cfg.timing === 'byLength') outMarks = byLengthMarks(cfg, duration, B);
    else if (cfg && Number.isFinite(cfg.insertAt)) outMarks = [cfg.insertAt];
    else if (cfg && cfg.timing === 'range' && Number.isFinite(cfg.from)) outMarks = [cfg.from];
    else if (cfg && cfg.timing === 'last') outMarks = [duration];
    else outMarks = [Math.min(3, duration)];
    const out = [];
    for (const m of outMarks.sort((a, b) => a - b)) {
      const at = Math.max(0, Math.min(duration, m - out.length * B));
      if (out.length && at < out[out.length - 1].at + 0.05) continue;
      out.push({ at, len: B, outAt: at + out.length * B });
    }
    return out;
  }
  // совместимость: первая вставка или null
  const bannerInsert = (cfg, banner, duration) => bannerInserts(cfg, banner, duration)[0] || null;

  return { OUT_W, OUT_H, compute, cropRect, streamGeom, fillerOffset, STREAM_DEFAULTS, bannerBox, bannerWindow, bannerInsert, bannerInserts, byLengthMarks };
});
