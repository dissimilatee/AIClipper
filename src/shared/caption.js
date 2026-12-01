// Подпись для площадок: одна логика для программы, окна загрузки и «подписи.md».
// Хэштеги чистим здесь, чтобы на площадку всегда уходило ровно то, что сейчас видно в программе:
// «#тег1#тег2» → два тега, знаки препинания убираются, повторы (без учёта регистра) — один раз.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClipCaption = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const MAX_TAGS = 5;

  function cleanTags(list) {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : [list]) {
      for (const part of String(raw == null ? '' : raw).split(/[\s,;#]+/)) {
        const t = part.replace(/[^\p{L}\p{N}_]/gu, '');
        if (!t) continue;
        const k = t.toLocaleLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(t);
      }
    }
    return out;
  }

  // nick — уже готовый «@ник» или '' ; campaign — строка кампании.
  function parts(clip, { nick = '', campaign = '' } = {}) {
    const tags = cleanTags(clip.hashtags || []).slice(0, MAX_TAGS).map((h) => '#' + h);
    return {
      hook: String(clip.title || '').trim().toLocaleUpperCase(),
      desc: String(clip.caption || '').replace(/\s+/g, ' ').trim(),
      nick: String(nick || '').trim(),
      campaign: String(campaign || '').trim(),
      tags,
    };
  }

  // kind: 'text' (TikTok/Reels), 'title' и 'desc' (YouTube), 'lines' (что впечатать в поле TikTok:
  // хэштеги последней строкой, после них Enter не нужен — он выбрал бы подсказку)
  function build(clip, opts, kind) {
    const p = parts(clip, opts);
    if (kind === 'title') return p.hook.slice(0, 100);
    if (kind === 'desc') return [p.desc, p.nick, p.campaign, [...new Set([...p.tags, '#shorts'])].join(' ')].filter(Boolean).join('\n\n');
    if (kind === 'lines') return [p.hook, p.desc, p.nick, p.campaign, p.tags.join(' ')].filter(Boolean);
    return [p.hook, p.desc, p.nick, p.tags.join(' '), p.campaign].filter(Boolean).join('\n');
  }

  // Сравнение «что в программе» и «что на странице»: без пробелов, переводов строк и невидимых символов.
  const norm = (s) => String(s || '').toLocaleLowerCase().replace(/[\s​-‏⁠﻿]+/g, '');
  const same = (a, b) => norm(a) === norm(b);

  return { MAX_TAGS, cleanTags, parts, build, norm, same };
});
