// Отрисовка кадра 9:16: видео (crop / размытый фон), субтитры и заголовок.
// Одни и те же функции используются для живого превью и для экспорта оверлея в PNG,
// поэтому результат экспорта совпадает с тем, что видно в превью.
(function () {
  const { OUT_W, OUT_H, compute } = window.ClipLayout;

  // Готовые шаблоны субтитров. Применяются поверх текущего стиля (заголовок не трогают).
  const PRESETS = {
    // «Стиль клипа»: по одному слову, крупно, белый с чёрной обводкой, ключевое слово жёлтым
    stream: {
      captionStyle: 'classic', animate: 'pop', font: 'Arial Black', fontWeight: 900, fontSize: 0.068, uppercase: true,
      wordsPerLine: 1, posY: 0.7, textColor: '#FFFFFF', highlight: false, highlightColor: '#FFFFFF',
      strokeColor: '#000000', strokeWidth: 0.2, keywordColor: '#FFE14D',
    },
    classic: {
      captionStyle: 'classic', animate: 'none', font: 'Arial Black', fontWeight: 900, fontSize: 0.046, uppercase: true,
      wordsPerLine: 3, posY: 0.68, textColor: '#FFFFFF', highlight: true, highlightColor: '#FFE14D',
      strokeColor: '#000000', strokeWidth: 0.18, keywordColor: '#4ADE80',
    },
    karaoke: {
      captionStyle: 'box', animate: 'pop', font: 'Arial Black', fontWeight: 900, fontSize: 0.046, uppercase: true,
      wordsPerLine: 3, posY: 0.68, textColor: '#FFFFFF', highlight: true, highlightColor: '#FFFFFF', boxColor: '#7C3AED',
      strokeColor: '#000000', strokeWidth: 0.14, keywordColor: '#FFE14D',
    },
    minimal: {
      captionStyle: 'minimal', animate: 'none', font: 'Helvetica Neue', fontWeight: 600, fontSize: 0.038, uppercase: false,
      wordsPerLine: 4, posY: 0.72, textColor: '#FFFFFF', highlight: false, highlightColor: '#FFFFFF',
      strokeColor: '#000000', strokeWidth: 0, keywordColor: '#FFE14D',
    },
    neon: {
      captionStyle: 'neon', animate: 'none', font: 'Futura', fontWeight: 800, fontSize: 0.048, uppercase: true,
      wordsPerLine: 3, posY: 0.66, textColor: '#FFFFFF', highlight: true, highlightColor: '#22D3EE',
      strokeColor: '#000000', strokeWidth: 0.06, keywordColor: '#F472B6',
    },
    podcast: {
      captionStyle: 'bar', animate: 'none', font: 'Helvetica Neue', fontWeight: 700, fontSize: 0.034, uppercase: false,
      wordsPerLine: 6, posY: 0.79, textColor: '#FFFFFF', highlight: true, highlightColor: '#FFE14D',
      strokeColor: '#000000', strokeWidth: 0, keywordColor: '#4ADE80',
    },
    pulse: {
      captionStyle: 'classic', animate: 'reveal', font: 'Arial Black', fontWeight: 900, fontSize: 0.052, uppercase: true,
      wordsPerLine: 3, posY: 0.66, textColor: '#FFFFFF', highlight: true, highlightColor: '#FFE14D',
      strokeColor: '#000000', strokeWidth: 0.2, keywordColor: '#FF4D6D',
    },
  };

  // По «Стилю клипа»: хук крупно сверху первые 2 секунды капсом. Ника стримера в кадре нет (кампании это запрещают).
  const DEFAULT_STYLE = {
    preset: 'stream',
    ...PRESETS.stream,
    subtitles: true,
    boxColor: '#7C3AED',
    keywords: true,
    emojis: false,
    titleSize: 0.045,
    titleY: 0.08,
    titleColor: '#111111',
    titleBg: '#FFFFFF',
    titleMode: 'first', // first | always
    titleSeconds: 2,
    titleUpper: true,
    campaign: '', // текст кампании для «подписи.md»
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
      if (!String(w.t || '').trim()) continue; // слово стёрто в редакторе субтитров — только из субтитров, звук остаётся
      // время показа в субтитрах (vs/ve), если есть; s/e — границы для монтажа
      const ws = w.vs ?? w.s;
      const we = w.ve ?? w.e;
      if (we <= clip.start || ws >= clip.end) continue;
      const s = tl.toOut(Math.max(clip.start, ws), true);
      const e = tl.toOut(Math.min(clip.end, we), true);
      if (e - s >= 0.02) out.push({ t: w.t, s, e, i });
      // слово из хука звучит ещё и в самом начале клипа
      if (tl.hookSegs && tl.hookSegs.length) {
        const hs = tl.hookToOut(Math.max(ws, tl.hookSegs[0][0]));
        const he = tl.hookToOut(Math.min(we, tl.hookSegs[tl.hookSegs.length - 1][1]));
        if (hs != null && he != null && he - hs >= 0.02) out.push({ t: w.t, s: hs, e: he, i, h: true });
      }
    }
    return out.sort((a, b) => a.s - b.s);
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
        (prev && /[.!?…,:;]$/.test(prev.t)) ||
        (prev && Boolean(prev.h) !== Boolean(w.h)); // хук и начало клипа — разные строки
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
      if (gi >= 0) {
        const ws = groups[gi].words;
        wi = 0;
        for (let j = 0; j < ws.length; j++) if (t >= ws[j].s) wi = j;
      }
    }
    const titleOn =
      Boolean(clip.showTitle && clip.title) &&
      (style.titleMode === 'always' || t < Math.min(style.titleSeconds, duration));
    return { gi, wi, titleOn, t };
  }

  const fontStr = (style, px, weight) =>
    `${weight || style.fontWeight || 900} ${Math.round(px)}px "${style.font}", "Arial Black", sans-serif`;
  const normWord = (w) => String(w).toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const ease = (x) => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);

  // Перенос по строкам с уже измеренными ширинами токенов (tok.w).
  function wrapMeasured(tokens, maxW, space) {
    const lines = [];
    let line = [];
    let w = 0;
    for (const tok of tokens) {
      const add = line.length ? space + tok.w : tok.w;
      if (line.length && w + add > maxW) {
        lines.push({ items: line, width: w });
        line = [];
        w = 0;
      }
      w += line.length ? space + tok.w : tok.w;
      line.push(tok);
    }
    if (line.length) lines.push({ items: line, width: w });
    return lines;
  }

  function wrap(ctx, tokens, maxW, space) {
    return wrapMeasured(tokens.map((t) => ({ ...t, w: ctx.measureText(t.text).width })), maxW, space);
  }

  function drawCaption(ctx, W, H, group, activeIdx, style, clip, t) {
    let px = style.fontSize * H;
    // длинное слово не должно вылезать за край кадра: уменьшаем шрифт, пока самое длинное слово не влезет
    {
      ctx.font = fontStr(style, px * 1.12);
      const widest = Math.max(...group.words.map((w) => ctx.measureText(style.uppercase ? w.t.toLocaleUpperCase() : w.t).width));
      if (widest > W * 0.9) px *= (W * 0.9) / widest;
    }
    const kwSet = new Set(style.keywords ? clip.keywords || [] : []);
    const kind = style.captionStyle || 'classic';
    let tokens = group.words.map((w, i) => ({
      text: style.uppercase ? w.t.toLocaleUpperCase() : w.t,
      active: i === activeIdx,
      kw: kwSet.has(normWord(w.t)),
      s: w.s,
      idx: i,
      norm: normWord(w.t),
    }));
    if (style.animate === 'reveal' && activeIdx >= 0) tokens = tokens.filter((tk) => tk.idx <= activeIdx);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;
    ctx.font = fontStr(style, px);
    const space = ctx.measureText(' ').width;
    for (const tk of tokens) {
      tk.scale = tk.kw ? 1.12 : 1;
      ctx.font = fontStr(style, px * tk.scale);
      tk.w = ctx.measureText(tk.text).width;
    }
    const lines = wrapMeasured(tokens, W * 0.86, space);
    const lh = px * 1.22;
    const y0 = style.posY * H - ((lines.length - 1) * lh) / 2;

    const boxW = lines.length ? Math.max(...lines.map((l) => l.width)) : 0;
    const box = { x: (W - boxW) / 2 - px * 0.4, y: y0 - lh / 2 - px * 0.2, w: boxW + px * 0.8, h: lines.length * lh + px * 0.4 };
    if (kind === 'bar' && lines.length) {
      const maxW = Math.max(...lines.map((l) => l.width));
      const padX = px * 0.6;
      const padY = px * 0.35;
      ctx.fillStyle = 'rgba(0,0,0,0.58)';
      roundRect(ctx, (W - maxW) / 2 - padX, y0 - lh / 2 - padY, maxW + padX * 2, lines.length * lh + padY * 2, px * 0.35);
      ctx.fill();
    }

    let y = y0;
    for (const line of lines) {
      let x = (W - line.width) / 2;
      for (const tk of line.items) {
        const popOn = (style.animate === 'pop' || style.animate === 'reveal') && tk.active;
        const pop = popOn ? 1 + 0.2 * (1 - ease((t - tk.s) / 0.14)) : 1;
        const size = px * tk.scale * pop;
        const cx = x + tk.w / 2;
        ctx.font = fontStr(style, size);
        let fill = style.textColor;
        if (tk.kw) fill = style.keywordColor;
        else if (tk.active && style.highlight && kind !== 'box') fill = style.highlightColor;

        if (kind === 'box' && tk.active) {
          const bw = tk.w * pop + px * 0.36;
          const bh = size * 1.12;
          ctx.fillStyle = style.boxColor || '#7C3AED';
          roundRect(ctx, cx - bw / 2, y - bh / 2, bw, bh, px * 0.22);
          ctx.fill();
        }
        if (kind === 'neon') {
          ctx.shadowColor = tk.kw ? style.keywordColor : tk.active ? style.highlightColor : 'rgba(120,200,255,0.9)';
          ctx.shadowBlur = px * 0.5;
          ctx.fillStyle = fill;
          ctx.fillText(tk.text, cx, y);
          ctx.shadowBlur = px * 0.18;
          ctx.fillText(tk.text, cx, y);
          ctx.shadowColor = 'transparent';
          ctx.shadowBlur = 0;
        } else {
          if (style.strokeWidth > 0) {
            ctx.lineWidth = px * style.strokeWidth;
            ctx.strokeStyle = style.strokeColor;
            ctx.shadowColor = 'rgba(0,0,0,0.45)';
            ctx.shadowBlur = px * 0.12;
            ctx.shadowOffsetY = px * 0.05;
            ctx.strokeText(tk.text, cx, y);
          } else if (kind !== 'bar') {
            ctx.shadowColor = 'rgba(0,0,0,0.75)';
            ctx.shadowBlur = px * 0.25;
            ctx.shadowOffsetY = px * 0.06;
          }
          ctx.fillStyle = fill;
          ctx.fillText(tk.text, cx, y);
          ctx.shadowColor = 'transparent';
          ctx.shadowBlur = 0;
          ctx.shadowOffsetY = 0;
        }
        x += tk.w + space;
      }
      y += lh;
    }

    // эмодзи над субтитрами — появляется, когда прозвучало его слово
    if (style.emojis && clip.emojis && clip.emojis.length) {
      const em = clip.emojis.find((e) => tokens.some((tk) => tk.norm === e.word && (activeIdx < 0 || tk.idx <= activeIdx)));
      if (em) {
        const tk = tokens.find((x) => x.norm === em.word);
        const pop = 1 + 0.25 * (1 - ease((t - tk.s) / 0.18));
        const size = px * 1.45 * pop;
        ctx.font = `${Math.round(size)}px "Apple Color Emoji", sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText(em.emoji, W / 2, y0 - lh / 2 - size * 0.62);
      }
    }
    ctx.textAlign = 'left';
    return box;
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
    if (style.titleUpper) text = String(text).toLocaleUpperCase();
    const px = style.titleSize * H;
    ctx.font = fontStr(style, px, 900);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const tokens = text.split(/\s+/).filter(Boolean).map((t) => ({ text: t }));
    const space = ctx.measureText(' ').width;
    const lines = wrap(ctx, tokens, W * 0.88, space);
    const lh = px * 1.32;
    const padX = px * 0.5;
    const padY = px * 0.2;
    let y = style.titleY * H - ((lines.length - 1) * lh) / 2;
    const boxW = lines.length ? Math.max(...lines.map((l) => l.width)) : 0;
    const box = { x: (W - boxW) / 2 - padX, y: y - px / 2 - padY, w: boxW + padX * 2, h: (lines.length - 1) * lh + px + padY * 2 };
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
    return box;
  }

  // Где стоят субтитры и заголовок у этого клипа (доли высоты кадра).
  // Своё положение клипа (перетащили на превью) важнее; иначе в режимах «два спикера»/«Стрим»
  // субтитры стоят на линии раздела, в остальных — по стилю проекта.
  function overlayPos(clip, style, project) {
    let capY = style.posY;
    let titleY = style.titleY;
    if (clip.mode === 'split') capY = 0.5;
    // «Стрим»: субтитры на стыке вебки и игры — так они никогда не закрывают лицо
    if (clip.mode === 'stream' && project) capY = compute(project.width, project.height, clip, 0).boundary;
    // «Игра снизу»: субтитры на стыке подкаста и игры
    if (project && window.ClipTracking.hasFiller(clip)) capY = compute(project.width, project.height, clip, 0).boundary;
    if (Number.isFinite(clip.capY)) capY = clip.capY;
    if (Number.isFinite(clip.titleY)) titleY = clip.titleY;
    // баннер кампании нельзя перекрывать: субтитры и заголовок уходят под него (или над ним, если снизу нет места)
    const z = project && project.bannerZone;
    if (z) {
      const away = (y, half) => {
        if (y + half < z.y0 || y - half > z.y1) return y;
        const below = z.y1 + half + 0.01;
        const above = z.y0 - half - 0.01;
        if (below <= 0.8) return below;
        return above >= 0.06 ? above : y;
      };
      capY = away(capY, (style.fontSize || 0.05) * 0.9);
      titleY = away(titleY, (style.titleSize || 0.045) * 1.1);
    }
    return { capY, titleY };
  }

  // Возвращает рамки нарисованного заголовка и субтитров (для перетаскивания на превью).
  function drawOverlay(ctx, W, H, { clip, groups, style, state, project }) {
    const pos = overlayPos(clip, style, project);
    style = { ...style, posY: pos.capY, titleY: pos.titleY };
    const boxes = { title: null, caption: null };
    if (state.titleOn) boxes.title = drawTitle(ctx, W, H, clip.title, style);
    if (state.gi >= 0 && groups[state.gi]) boxes.caption = drawCaption(ctx, W, H, groups[state.gi], state.wi, style, clip, state.t || 0);
    return boxes;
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
  let blurCanvas2 = null;
  function blurFrom(video, vw, vh) {
    if (!blurCanvas2) {
      blurCanvas2 = document.createElement('canvas');
      blurCanvas2.width = 180;
      blurCanvas2.height = 220;
    }
    const b = blurCanvas2.getContext('2d');
    const scale = Math.max(180 / vw, 220 / vh);
    b.filter = 'blur(5px) brightness(0.85) saturate(1.15)';
    b.drawImage(video, (180 - vw * scale) / 2, (220 - vh * scale) / 2, vw * scale, vh * scale);
    b.filter = 'none';
    return blurCanvas2;
  }

  // filler — <video> с фоновой игрой («Игра снизу»); нет — полоса игры остаётся тёмной.
  function drawVideo(ctx, W, H, video, project, clip, t = 0, filler = null) {
    const L = compute(project.width, project.height, clip, t);
    if (L.fill) {
      const k = W / OUT_W;
      const y = L.fill.y * k;
      const h = H - y;
      ctx.fillStyle = '#111';
      ctx.fillRect(0, y, W, h);
      if (filler && filler.readyState >= 2 && filler.videoWidth) {
        // заполняем полосу целиком, лишнее по краям обрезаем — как в экспорте
        const s = Math.max(W / filler.videoWidth, h / filler.videoHeight);
        const sw = W / s;
        const sh = h / s;
        ctx.drawImage(filler, (filler.videoWidth - sw) / 2, (filler.videoHeight - sh) / 2, sw, sh, 0, y, W, h);
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, W, y);
      ctx.clip();
      drawPod(ctx, W, y, video, project, L);
      ctx.restore();
      return;
    }
    drawPod(ctx, W, H, video, project, L);
  }

  // Рисует кадр по геометрии L в прямоугольник W×H (весь кадр или полосу подкаста).
  function drawPod(ctx, W, H, video, project, L) {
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
    if (L.mode === 'stream') {
      const { cam, game } = L;
      const gy = L.gameY0 * k;
      const gh = L.gh * k;
      ctx.drawImage(video, cam.sx * rx, cam.sy * ry, cam.sw * rx, cam.sh * ry, 0, L.camY0 * k, W, L.ch * k);
      if (!game.covered) {
        const bc = blurFrom(video, vw, vh);
        ctx.drawImage(bc, -W * 0.03, gy - gh * 0.03, W * 1.06, gh * 1.06);
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, gy, W, gh);
      ctx.clip();
      ctx.drawImage(video, game.dx * k, gy + game.dy * k, game.dw * k, game.dh * k);
      ctx.restore();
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
  async function renderOverlayFrames(clip, words, style, project) {
    const tl = window.ClipCuts.timeline(clip, words);
    const duration = tl.duration;
    const cw = clipWords(words, clip, tl);
    const groups = captionGroups(cw, style);
    const cuts = new Set([0, duration]);
    if (clip.showTitle && clip.title && style.titleMode !== 'always') cuts.add(Math.min(style.titleSeconds, duration));
    const animAll = style.animate === 'pop' || style.animate === 'reveal';
    const emojiWords = new Set(style.emojis ? (clip.emojis || []).map((e) => e.word) : []);
    const animated = (w) => animAll || emojiWords.has(normWord(w.t));
    if (style.subtitles) {
      for (const g of groups) {
        cuts.add(g.start);
        cuts.add(g.end);
        for (const w of g.words) {
          cuts.add(w.s);
          // промежуточные кадры для анимации «прыжка» слова или появления эмодзи
          if (animated(w)) for (const d of [0.04, 0.08, 0.12, 0.18]) cuts.add(w.s + d);
        }
      }
    }
    const times = [...cuts].filter((t) => t >= 0 && t <= duration).sort((a, b) => a - b);
    const intervals = [];
    for (let i = 0; i < times.length - 1; i++) {
      const a = times[i];
      const b = times[i + 1];
      if (b - a < 0.001) continue;
      const st = stateAt(groups, clip, style, a + 0.0005, duration);
      // фаза анимации входит в ключ: пока слово «прыгает», кадры разные
      let phase = 0;
      if (st.gi >= 0 && st.wi >= 0 && animated(groups[st.gi].words[st.wi])) {
        const dt = st.t - groups[st.gi].words[st.wi].s;
        if (dt < 0.2) phase = 1 + Math.floor(dt / 0.04);
      }
      const key = `${st.gi}|${st.wi}|${st.titleOn}|${phase}`;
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
        drawOverlay(ctx, OUT_W, OUT_H, { clip, groups, style, state: it.st, project });
        png = await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer();
        cache.set(it.key, png);
      }
      frames.push({ png, dur: it.b - it.a });
    }
    return frames;
  }

  window.ClipRender = {
    DEFAULT_STYLE,
    PRESETS,
    normWord,
    clipWords,
    captionGroups,
    stateAt,
    drawOverlay,
    overlayPos,
    drawVideo,
    drawSafeZones,
    renderOverlayFrames,
  };
})();
