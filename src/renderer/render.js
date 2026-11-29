// Отрисовка кадра 9:16: видео (crop / размытый фон), субтитры и заголовок.
// Одни и те же функции используются для живого превью и для экспорта оверлея в PNG,
// поэтому результат экспорта совпадает с тем, что видно в превью.
(function () {
  const { OUT_W, OUT_H, compute } = window.ClipLayout;

  const DEFAULT_STYLE = {
    subtitles: true,
    font: 'Arial Black',
    fontSize: 0.046,
    uppercase: true,
    textColor: '#FFFFFF',
    highlight: true,
    highlightColor: '#FFE14D',
    strokeColor: '#000000',
    strokeWidth: 0.18,
    wordsPerLine: 3,
    posY: 0.68,
    titleSize: 0.038,
    titleY: 0.16,
    titleColor: '#111111',
    titleBg: '#FFFFFF',
    titleMode: 'first', // first | always
    titleSeconds: 4,
    safeZones: false,
  };

  // ---------- Субтитры ----------

  // Слова клипа во времени клипа (0 = начало клипа).
  // Слова клипа во времени готового клипа (0 = начало клипа, вырезанные куски учтены).
  function clipWords(words, clip, tl) {
    tl = tl || window.ClipCuts.timeline(clip, words);
    const out = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w.e <= clip.start || w.s >= clip.end || tl.cut.has(i)) continue;
      const s = tl.toOut(Math.max(clip.start, w.s), true);
      const e = tl.toOut(Math.min(clip.end, w.e), true);
      if (e - s < 0.02) continue;
      out.push({ t: w.t, s, e, i });
    }
    return out;
  }

  // Разбиваем на короткие группы по 2–4 слова — так читаются субтитры в шортсах.
  function captionGroups(words, style) {
    const per = Math.max(1, style.wordsPerLine | 0);
    const maxChars = per * 8;
    const groups = [];
    let g = null;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const prev = words[i - 1];
      const chars = g ? g.words.reduce((n, x) => n + x.t.length + 1, 0) : 0;
      const breakBefore =
        !g ||
        g.words.length >= per ||
        chars + w.t.length > maxChars ||
        (prev && w.s - prev.e > 0.6) ||
        (prev && /[.!?…,:;]$/.test(prev.t));
      if (breakBefore) {
        g = { words: [] };
        groups.push(g);
      }
      g.words.push(w);
    }
    for (let i = 0; i < groups.length; i++) {
      const gr = groups[i];
      gr.start = gr.words[0].s;
      const lastEnd = gr.words[gr.words.length - 1].e;
      const next = groups[i + 1];
      gr.end = next && next.words[0].s - lastEnd < 0.8 ? next.words[0].s : lastEnd + 0.3;
    }
    return groups;
  }

  function stateAt(groups, clip, style, t, duration) {
    let gi = -1;
    let wi = -1;
    if (style.subtitles) {
      for (let i = 0; i < groups.length; i++) {
        if (t >= groups[i].start && t < groups[i].end) {
          gi = i;
          break;
        }
      }
      if (gi >= 0 && style.highlight) {
        const ws = groups[gi].words;
        wi = 0;
        for (let j = 0; j < ws.length; j++) if (t >= ws[j].s) wi = j;
      }
    }
    const titleOn =
      Boolean(clip.showTitle && clip.title) &&
      (style.titleMode === 'always' || t < Math.min(style.titleSeconds, duration));
    return { gi, wi, titleOn };
  }

  const fontStr = (style, px) => `900 ${Math.round(px)}px "${style.font}", "Arial Black", sans-serif`;

  function wrap(ctx, tokens, maxW, space) {
    const lines = [];
    let line = [];
    let w = 0;
    for (const tok of tokens) {
      const tw = ctx.measureText(tok.text).width;
      const add = line.length ? space + tw : tw;
      if (line.length && w + add > maxW) {
        lines.push({ items: line, width: w });
        line = [];
        w = 0;
      }
      line.push({ ...tok, w: tw });
      w += line.length > 1 ? space + tw : tw;
    }
    if (line.length) lines.push({ items: line, width: w });
    return lines;
  }

  function drawCaption(ctx, W, H, group, activeIdx, style) {
    const px = style.fontSize * H;
    ctx.font = fontStr(style, px);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;
    const tokens = group.words.map((w, i) => ({
      text: style.uppercase ? w.t.toLocaleUpperCase() : w.t,
      active: i === activeIdx,
    }));
    const space = ctx.measureText(' ').width;
    const lines = wrap(ctx, tokens, W * 0.86, space);
    const lh = px * 1.18;
    let y = style.posY * H - ((lines.length - 1) * lh) / 2;
    for (const line of lines) {
      let x = (W - line.width) / 2;
      for (const it of line.items) {
        ctx.lineWidth = px * style.strokeWidth;
        ctx.strokeStyle = style.strokeColor;
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = px * 0.12;
        ctx.shadowOffsetY = px * 0.05;
        ctx.strokeText(it.text, x, y);
        ctx.shadowColor = 'transparent';
        ctx.fillStyle = it.active ? style.highlightColor : style.textColor;
        ctx.fillText(it.text, x, y);
        x += it.w + space;
      }
      y += lh;
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawTitle(ctx, W, H, text, style) {
    const px = style.titleSize * H;
    ctx.font = fontStr(style, px);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const tokens = text.split(/\s+/).filter(Boolean).map((t) => ({ text: t }));
    const space = ctx.measureText(' ').width;
    const lines = wrap(ctx, tokens, W * 0.8, space);
    const lh = px * 1.32;
    const padX = px * 0.5;
    const padY = px * 0.2;
    let y = style.titleY * H - ((lines.length - 1) * lh) / 2;
    for (const line of lines) {
      const x = (W - line.width) / 2;
      ctx.fillStyle = style.titleBg;
      roundRect(ctx, x - padX, y - px / 2 - padY, line.width + padX * 2, px + padY * 2, px * 0.28);
      ctx.fill();
      ctx.fillStyle = style.titleColor;
      let cx = x;
      for (const it of line.items) {
        ctx.fillText(it.text, cx, y + px * 0.04);
        cx += it.w + space;
      }
      y += lh;
    }
  }

  function drawOverlay(ctx, W, H, { clip, groups, style, state }) {
    // в режиме «два спикера» субтитры стоят на линии раздела
    if (clip.mode === 'split') style = { ...style, posY: 0.5 };
    if (state.titleOn) drawTitle(ctx, W, H, clip.title, style);
    if (state.gi >= 0) drawCaption(ctx, W, H, groups[state.gi], state.wi, style);
  }

  function drawSafeZones(ctx, W, H) {
    ctx.save();
    ctx.fillStyle = 'rgba(255,60,90,0.22)';
    ctx.fillRect(0, H * 0.8, W, H * 0.2); // описание, кнопки
    ctx.fillRect(W * 0.86, H * 0.38, W * 0.14, H * 0.42); // лайки/комменты
    ctx.fillRect(0, 0, W, H * 0.07); // верхняя панель
    ctx.restore();
  }

  // ---------- Видео ----------

  let blurCanvas = null;

  function drawVideo(ctx, W, H, video, project, clip, t = 0) {
    const L = compute(project.width, project.height, clip, t);
    const k = W / OUT_W;
    const vw = video.videoWidth || project.width;
    const vh = video.videoHeight || project.height;
    const rx = vw / project.width;
    const ry = vh / project.height;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    if (L.mode === 'split') {
      const half = H / 2;
      ctx.drawImage(video, L.top.sx * rx, L.top.sy * ry, L.top.sw * rx, L.top.sh * ry, 0, 0, W, half);
      ctx.drawImage(video, L.bottom.sx * rx, L.bottom.sy * ry, L.bottom.sw * rx, L.bottom.sh * ry, 0, half, W, half);
      return;
    }
    if (L.mode === 'crop') {
      ctx.drawImage(video, L.sx * rx, L.sy * ry, L.sw * rx, L.sh * ry, 0, 0, W, H);
      return;
    }
    if (!blurCanvas) {
      blurCanvas = document.createElement('canvas');
      blurCanvas.width = 180;
      blurCanvas.height = 320;
    }
    const b = blurCanvas.getContext('2d');
    const scale = Math.max(180 / vw, 320 / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    b.filter = 'blur(5px) brightness(0.9) saturate(1.15)';
    b.drawImage(video, (180 - dw) / 2, (320 - dh) / 2, dw, dh);
    b.filter = 'none';
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(blurCanvas, -W * 0.03, -H * 0.03, W * 1.06, H * 1.06);
    ctx.drawImage(video, L.fx * k, L.fy * k, L.fw * k, L.fh * k);
  }

  // ---------- Экспорт оверлея ----------

  // Режем клип на интервалы, внутри которых оверлей не меняется, и рисуем по PNG на интервал.
  async function renderOverlayFrames(clip, words, style) {
    const tl = window.ClipCuts.timeline(clip, words);
    const duration = tl.duration;
    const cw = clipWords(words, clip, tl);
    const groups = captionGroups(cw, style);
    const cuts = new Set([0, duration]);
    if (clip.showTitle && clip.title && style.titleMode !== 'always') cuts.add(Math.min(style.titleSeconds, duration));
    if (style.subtitles) {
      for (const g of groups) {
        cuts.add(g.start);
        cuts.add(g.end);
        if (style.highlight) for (const w of g.words) cuts.add(w.s);
      }
    }
    const times = [...cuts].filter((t) => t >= 0 && t <= duration).sort((a, b) => a - b);
    const intervals = [];
    for (let i = 0; i < times.length - 1; i++) {
      const a = times[i];
      const b = times[i + 1];
      if (b - a < 0.001) continue;
      const st = stateAt(groups, clip, style, (a + b) / 2, duration);
      const key = `${st.gi}|${st.wi}|${st.titleOn}`;
      const last = intervals[intervals.length - 1];
      if (last && last.key === key) last.b = b;
      else intervals.push({ a, b, key, st });
    }
    if (intervals.every((it) => it.st.gi < 0 && !it.st.titleOn)) return [];

    const canvas = new OffscreenCanvas(OUT_W, OUT_H);
    const ctx = canvas.getContext('2d');
    const cache = new Map();
    const frames = [];
    for (const it of intervals) {
      let png = cache.get(it.key);
      if (!png) {
        ctx.clearRect(0, 0, OUT_W, OUT_H);
        drawOverlay(ctx, OUT_W, OUT_H, { clip, groups, style, state: it.st });
        png = await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer();
        cache.set(it.key, png);
      }
      frames.push({ png, dur: it.b - it.a });
    }
    return frames;
  }

  window.ClipRender = {
    DEFAULT_STYLE,
    clipWords,
    captionGroups,
    stateAt,
    drawOverlay,
    drawVideo,
    drawSafeZones,
    renderOverlayFrames,
  };
})();
