// Джамп-каты: какие куски исходника оставить в клипе (вырезаем паузы и слова-паразиты)
// и как переводить время «исходник ↔ готовый клип». Общая логика для превью и экспорта.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClipCuts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const LEVELS = {
    soft: { minPause: 0.7, keepGap: 0.22 },
    normal: { minPause: 0.45, keepGap: 0.14 },
    strong: { minPause: 0.25, keepGap: 0.08 },
  };

  const norm = (t) => String(t).toLocaleLowerCase().replace(/[^\p{L}\p{N}-]+/gu, '');
  // Междометия-паразиты: вырезаются всегда.
  const ALWAYS = /^(э+|ээ+м+|эм+|е{2,}|е+м+|м{1,}|хм+|а{2,}|а+м+|uh+|um+|uhm+|erm+|hmm+|ehm+|ah{2,})$/u;
  // Слова-паразиты, только если за ними запятая (иначе это может быть нормальное слово).
  const WITH_COMMA = new Set(['ну', 'типа', 'типу', 'короче', 'like']);

  function fillerIndexes(words, from, to) {
    const out = new Set();
    for (let i = from; i <= to; i++) {
      const w = words[i];
      const n = norm(w.t);
      const comma = /[,…]$/.test(w.t);
      if (ALWAYS.test(n)) out.add(i);
      else if (comma && WITH_COMMA.has(n)) out.add(i);
      else if (n === 'как' && words[i + 1] && norm(words[i + 1].t) === 'бы' && /[,…]$/.test(words[i + 1].t)) {
        out.add(i);
        out.add(i + 1);
      }
    }
    return out;
  }

  // Индексы слов клипа (в общем массиве слов).
  function wordRange(words, clip) {
    let a = -1;
    let b = -2;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w.e <= clip.start || w.s >= clip.end) continue;
      if (a < 0) a = i;
      b = i;
    }
    return [a, b];
  }

  // Главная функция: отрезки исходника, которые остаются, и функции перевода времени.
  function timeline(clip, words) {
    const whole = { segs: [[clip.start, clip.end]], cut: new Set() };
    let res = whole;
    if (clip.cutPauses && words && words.length) {
      const lvl = LEVELS[clip.cutLevel] || LEVELS.normal;
      const [a, b] = wordRange(words, clip);
      if (a >= 0) {
        const cut = clip.cutFillers === false ? new Set() : fillerIndexes(words, a, b);
        for (const [k, v] of Object.entries(clip.wordCuts || {})) {
          const i = Number(k);
          if (i < a || i > b) continue;
          if (v === 'cut') cut.add(i);
          else cut.delete(i);
        }
        const kept = [];
        for (let i = a; i <= b; i++) if (!cut.has(i)) kept.push(words[i]);
        if (kept.length) {
          const segs = [];
          let cur = [Math.max(clip.start, kept[0].s - 0.12), kept[0].e];
          for (let j = 1; j < kept.length; j++) {
            const w = kept[j];
            const gap = w.s - cur[1];
            if (gap <= lvl.minPause) {
              cur[1] = w.e;
            } else {
              cur[1] = Math.min(cur[1] + lvl.keepGap / 2, w.s);
              segs.push(cur);
              cur = [Math.max(cur[1], w.s - lvl.keepGap / 2), w.e];
            }
          }
          cur[1] = Math.min(clip.end, cur[1] + 0.3);
          segs.push(cur);
          res = { segs: segs.filter(([x, y]) => y - x > 0.05), cut };
        }
      }
    }
    const bodySegs = res.segs;
    // Хук из пика: кусок клипа ещё раз в самом начале («cold open»). Паузы и паразиты в нём
    // вырезаются так же, как в самом клипе. Одно исходное время звучит в клипе дважды, поэтому
    // toOut/nextKept смотрят только на основную часть, а hookToOut/hookNext — только на хук.
    const hr = hookRange(clip);
    let hookSegs = [];
    if (hr) {
      for (const [x, y] of bodySegs) {
        const a = Math.max(x, hr[0]);
        const b = Math.min(y, hr[1]);
        if (b - a > 0.05) hookSegs.push([a, b]);
      }
      if (!hookSegs.length) hookSegs = [hr];
    }
    const nh = hookSegs.length;
    const segs = [...hookSegs, ...bodySegs];
    const outStarts = [];
    let acc = 0;
    for (const [x, y] of segs) {
      outStarts.push(acc);
      acc += y - x;
    }
    const duration = acc;
    const hookDuration = nh ? outStarts[nh - 1] + (hookSegs[nh - 1][1] - hookSegs[nh - 1][0]) : 0;
    // исходное время (сек от начала видео) → время в готовом клипе (основная часть); null, если момент вырезан
    function toOut(src, snapForward = false) {
      for (let i = nh; i < segs.length; i++) {
        const [x, y] = segs[i];
        if (src < x) return snapForward ? outStarts[i] : null;
        if (src <= y) return outStarts[i] + (src - x);
      }
      return snapForward ? duration : null;
    }
    // исходное время → время в готовом клипе внутри хука; null, если момент не в хуке
    function hookToOut(src) {
      for (let i = 0; i < nh; i++) {
        const [x, y] = segs[i];
        if (src >= x && src <= y) return outStarts[i] + (src - x);
      }
      return null;
    }
    // время в клипе → исходное время
    function toSrc(out) {
      for (let i = 0; i < segs.length; i++) {
        const len = segs[i][1] - segs[i][0];
        if (out <= outStarts[i] + len) return segs[i][0] + Math.max(0, out - outStarts[i]);
      }
      return segs.length ? segs[segs.length - 1][1] : clip.end;
    }
    // если src внутри вырезанного куска — куда перескочить
    function nextKept(src) {
      for (const [x, y] of bodySegs) {
        if (src < x) return x;
        if (src <= y) return src;
      }
      return null;
    }
    // то же для хука: null — хук кончился, пора в начало клипа
    function hookNext(src) {
      for (const [x, y] of hookSegs) {
        if (src < x) return x;
        if (src <= y) return src;
      }
      return null;
    }
    return { segs, bodySegs, hookSegs, hookDuration, cut: res.cut, duration, toOut, toSrc, nextKept, hookToOut, hookNext };
  }

  // Отрезок хука в исходнике, обрезанный по клипу; null — хук выключен или вне клипа.
  function hookRange(clip) {
    const h = clip.hook;
    if (!h || !h.on || !Number.isFinite(h.start) || !Number.isFinite(h.end)) return null;
    const a = Math.max(clip.start, h.start);
    const b = Math.min(clip.end, h.end);
    return b - a >= 0.3 ? [a, b] : null;
  }

  const HOOK = { min: 1.2, max: 4, target: 2.5, skipHead: 1.5 };

  // Подбор хука: самый громкий кусок 1,2–4 с по границам слов, не в первые 1,5 с клипа
  // (там он и так в начале). peaks — громкость 50 раз в секунду (0…255, логарифмически).
  // Вырезанные слова в хук не попадают. Возвращает { start, end } или null.
  function suggestHook(clip, words, peaks) {
    if (!peaks || !peaks.length || clip.end - clip.start < 6) return null;
    const lv = (a, b) => {
      const i0 = Math.max(0, Math.floor(a * 50));
      const i1 = Math.min(peaks.length, Math.ceil(b * 50));
      if (i1 <= i0) return { mean: 0, max: 0 };
      let sum = 0;
      let max = 0;
      for (let i = i0; i < i1; i++) {
        sum += peaks[i];
        if (peaks[i] > max) max = peaks[i];
      }
      return { mean: sum / (i1 - i0), max };
    };
    const from = clip.start + HOOK.skipHead;
    const clipLv = lv(clip.start, clip.end).mean;
    let best = null;
    const tl = timeline({ ...clip, hook: null }, words || []);
    const [wa, wb] = words && words.length ? wordRange(words, clip) : [-1, -2];
    if (wa >= 0) {
      for (let i = wa; i <= wb; i++) {
        const w0 = words[i];
        if (w0.s < from || tl.cut.has(i)) continue;
        for (let j = i; j <= wb; j++) {
          const w1 = words[j];
          if (tl.cut.has(j)) break;
          const len = w1.e - w0.s;
          if (len > HOOK.max || w1.e > clip.end) break;
          if (len < HOOK.min) continue;
          const { mean, max } = lv(w0.s, w1.e);
          // громкость важнее всего; законченная фраза и длина около 2,5 с — бонусы
          let score = mean + 0.35 * max - 6 * Math.abs(len - HOOK.target);
          if (/[!?]$/.test(w1.t)) score += 14;
          else if (/[.…]$/.test(w1.t)) score += 8;
          if (!best || score > best.score) best = { score, start: w0.s, end: w1.e, mean };
        }
      }
    }
    if (!best) {
      // речи нет — просто самое громкое окно
      for (let t = from; t + HOOK.target <= clip.end; t += 0.2) {
        const { mean, max } = lv(t, t + HOOK.target);
        const score = mean + 0.35 * max;
        if (!best || score > best.score) best = { score, start: t, end: t + HOOK.target, mean };
      }
    }
    // пик должен быть заметно громче клипа в среднем, иначе хук ничего не даёт
    if (!best || best.mean < clipLv + 8) return null;
    return {
      start: Math.max(clip.start, +(best.start - 0.08).toFixed(3)),
      end: Math.min(clip.end, +(best.end + 0.15).toFixed(3)),
    };
  }

  return { timeline, fillerIndexes, LEVELS, hookRange, suggestHook, HOOK };
});
