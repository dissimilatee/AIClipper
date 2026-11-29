// Общая геометрия кадра 9:16 — одинаковая для превью (renderer) и экспорта (ffmpeg в main).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClipLayout = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const OUT_W = 1080;
  const OUT_H = 1920;
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));

  // Возвращает, какую часть исходника и куда рисовать.
  // crop: вырезаем окно 9:16 (sx,sy,sw,sh) из исходника и растягиваем на весь кадр.
  // blur: исходник целиком (fw×fh) поверх размытой копии, в позиции (fx,fy).
  function compute(srcW, srcH, clip) {
    const zoom = Math.max(1, Math.min(4, clip.zoom || 1));
    const cx = clamp01(clip.cropX);
    const cy = clamp01(clip.cropY);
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
        fx: Math.round((OUT_W - fw) * cx),
        fy: Math.round((OUT_H - fh) * cy),
      };
    }
    const baseW = Math.min(srcW, (srcH * 9) / 16);
    const baseH = Math.min(srcH, (srcW * 16) / 9);
    const sw = even(baseW / zoom);
    const sh = even(baseH / zoom);
    return {
      mode: 'crop',
      sw: Math.min(sw, srcW - (srcW % 2)),
      sh: Math.min(sh, srcH - (srcH % 2)),
      sx: Math.max(0, Math.round((srcW - sw) * cx)),
      sy: Math.max(0, Math.round((srcH - sh) * cy)),
    };
  }

  return { OUT_W, OUT_H, compute };
});
