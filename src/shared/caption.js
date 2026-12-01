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

  // opts.campaign — строка (или строки) кампании: обязательные тексты, ссылки, промокоды.
  // opts.requiredTags — хэштеги, которых требуют правила кампании: они идут первыми и всегда целиком,
  // свои хэштеги клипа добавляются до общего лимита. Ника стримера в подписи нет (кампании это запрещают).
  // Описание всегда короткое: первое предложение, не длиннее SHORT_DESC символов (обрезка по слову,
  // без хвостовой запятой). Эмодзи с конца исходного описания сохраняется.
  const SHORT_DESC = 80;
  const EMOJI_END = /(\p{Extended_Pictographic}[\u{FE0F}\u{200D}\p{Extended_Pictographic}]*)\s*$/u;
  function shortDesc(text) {
    let s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    const em = (s.match(EMOJI_END) || [])[1] || '';
    const m = s.match(/^.+?[.!?…]+(?=\s|$)/u);
    let out = m ? m[0] : s;
    if (out.length > SHORT_DESC) {
      const head = out.slice(0, SHORT_DESC + 1);
      // сначала — по границе части фразы (запятая, двоеточие, тире), чтобы не оборвать мысль на полуслове
      const cl = Math.max(...[',', ':', ';', ' —', ' –'].map((x) => head.lastIndexOf(x)));
      const sp = head.lastIndexOf(' ');
      out = (cl >= 30 ? head.slice(0, cl) : sp > 20 ? head.slice(0, sp) : head.slice(0, SHORT_DESC)).replace(/[\s,;:—–-]+$/u, '');
    }
    if (em && !out.includes(em)) out = out.replace(EMOJI_END, '').trim() + ' ' + em;
    return out.trim();
  }

  function parts(clip, { campaign = '', requiredTags = [] } = {}) {
    const req = cleanTags(requiredTags);
    const reqKeys = new Set(req.map((t) => t.toLocaleLowerCase()));
    const own = cleanTags(clip.hashtags || []).filter((t) => !reqKeys.has(t.toLocaleLowerCase()));
    const tags = [...req, ...own.slice(0, Math.max(0, MAX_TAGS - req.length))].map((h) => '#' + h);
    const camp = [...new Set((Array.isArray(campaign) ? campaign : [campaign]).map((x) => String(x || '').trim()).filter(Boolean))].join(' ');
    return {
      hook: String(clip.title || '').trim().toLocaleUpperCase(),
      desc: shortDesc(clip.caption),
      campaign: camp,
      tags,
    };
  }

  // Подпись по кампании: строка style.campaign + обязательные тексты из утверждённых правил
  function campaignOpts(style, campaign) {
    const k = campaign && campaign.checklist && campaign.checklist.caption;
    return {
      campaign: [(style && style.campaign) || '', ...((k && k.mustInclude) || [])],
      requiredTags: (k && k.hashtags) || [],
    };
  }

  // kind: 'text' (TikTok), 'title' и 'desc' (YouTube), 'lines' (что впечатать в поле TikTok:
  // хэштеги последней строкой, после них Enter не нужен — он выбрал бы подсказку)
  function build(clip, opts, kind) {
    const p = parts(clip, opts);
    if (kind === 'title') return p.hook.slice(0, 100);
    if (kind === 'desc') return [p.desc, p.campaign, [...new Set([...p.tags, '#shorts'])].join(' ')].filter(Boolean).join('\n\n');
    if (kind === 'lines') return [p.hook, p.desc, p.campaign, p.tags.join(' ')].filter(Boolean);
    return [p.hook, p.desc, p.tags.join(' '), p.campaign].filter(Boolean).join('\n');
  }

  // Сравнение «что в программе» и «что на странице»: без пробелов, переводов строк и невидимых символов.
  const norm = (s) => String(s || '').toLocaleLowerCase().replace(/[\s\u200b-\u200f\u2060\ufeff]+/g, '');
  const same = (a, b) => norm(a) === norm(b);

  return { MAX_TAGS, SHORT_DESC, cleanTags, shortDesc, parts, build, norm, same, campaignOpts };
});
