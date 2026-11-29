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
    const segs = res.segs;
    const outStarts = [];
    let acc = 0;
    for (const [x, y] of segs) {
      outStarts.push(acc);
      acc += y - x;
    }
    const duration = acc;
    // исходное время (сек от начала видео) → время в готовом клипе; null, если момент вырезан
    function toOut(src, snapForward = false) {
      for (let i = 0; i < segs.length; i++) {
        const [x, y] = segs[i];
        if (src < x) return snapForward ? outStarts[i] : null;
        if (src <= y) return outStarts[i] + (src - x);
      }
      return snapForward ? duration : null;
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
      for (const [x, y] of segs) {
        if (src < x) return x;
        if (src <= y) return src;
      }
      return null;
    }
    return { segs, cut: res.cut, duration, toOut, toSrc, nextKept };
  }

  return { timeline, fillerIndexes, LEVELS };
});
