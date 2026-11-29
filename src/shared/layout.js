// Общая геометрия кадра 9:16 — одинаковая для превью (renderer) и экспорта (ffmpeg в main).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./tracking'));
  else root.ClipLayout = factory(root.ClipTracking);
})(typeof self !== 'undefined' ? self : this, function (Tracking) {
  const OUT_W = 1080;
  const OUT_H = 1920;
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));

  function cropRect(srcW, srcH, zoom, cx, cy) {
    const baseW = Math.min(srcW, (srcH * 9) / 16);
    const baseH = Math.min(srcH, (srcW * 16) / 9);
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

  // Что и куда рисовать в момент t (секунды от начала клипа).
  // crop / track: окно 9:16 (sx,sy,sw,sh) из исходника на весь кадр.
  // blur: исходник целиком (fw×fh) поверх размытой копии, в позиции (fx,fy).
  // split: два окна исходника — в верхнюю и нижнюю половину кадра.
  function compute(srcW, srcH, clip, t = 0) {
    const zoom = Math.max(1, Math.min(4, clip.zoom || 1));
    if (clip.mode === 'split' && clip.split) {
      return { mode: 'split', top: clip.split.top, bottom: clip.split.bottom };
    }
    if (clip.mode === 'blur') {
      let fw = OUT_W * zoom;
      let fh = (fw * srcH) / srcW;
      if (fh > OUT_H * zoom) {
        fh = OUT_H * zoom;
        fw = (fh * srcW) / srcH;
      }
      fw = even(fw);
      fh = even(fh);
      return {
        mode: 'blur',
        fw,
        fh,
        fx: Math.round((OUT_W - fw) * clamp01(clip.cropX)),
        fy: Math.round((OUT_H - fh) * clamp01(clip.cropY)),
      };
    }
    if (clip.mode === 'track' && clip.track && clip.track.length) {
      const [x, y] = Tracking.at(clip.track, t);
      return cropRect(srcW, srcH, zoom, x, y);
    }
    return cropRect(srcW, srcH, zoom, clip.cropX, clip.cropY);
  }

  return { OUT_W, OUT_H, compute, cropRect };
});
