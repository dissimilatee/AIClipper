// ИИ: поиск лучших моментов и действия над клипом.
// Два способа подключения:
//  - 'subscription' (по умолчанию): через Claude Code CLI, вход аккаунтом с подпиской Claude Pro/Max.
//    Для личного использования: запросы идут в лимиты подписки, API не тарифицируется.
//  - 'api': через Anthropic API по ключу (оплата за токены).
//  - 'gemini': через Antigravity CLI из приложения Gemini, вход Google-аккаунтом.
const os = require('os');
const fs = require('fs');
const path = require('path');
const { t: tr } = require('../shared/i18n');
const Anthropic = require('@anthropic-ai/sdk');
const { betaZodOutputFormat } = require('@anthropic-ai/sdk/helpers/beta/zod');
const { z } = require('zod');
const settingsStore = require('./settings');
const { ENV, bins, run } = require('./tools');

// ---------- Схемы ответов ----------

const ClipItem = z.object({
  start: z.number().describe('Clip start, seconds from the beginning of the video — at the peak or at most 1 s before it'),
  end: z.number().describe('Clip end, seconds from the beginning of the video — on the punchline/reaction, at most 2 s after the climax'),
  titles: z.array(z.string()).describe('Exactly 3 different hooks for the first 2 seconds on screen: 3–6 words, ALL CAPS, in the language of the speech, promising what happens next; best first'),
  caption: z.string().describe('Short post description: ONE short sentence, at most 60 characters (one emoji at the end is fine), in the language of the speech'),
  hashtags: z.array(z.string()).describe('3–5 hashtags without the # sign (the game, the streamer, the topic)'),
  scores: z
    .object({
      emotion: z.number().describe('1–10: emotion in the first 2 seconds'),
      context: z.number().describe('1–10: understandable without context'),
      watch: z.number().describe('1–10: makes you watch to the end'),
      share: z.number().describe('1–10: makes you send it to a friend'),
    })
    .describe('The four rating criteria'),
  about: z.string().describe('What happens in this moment, one short sentence, in the editor language'),
  reason: z.string().describe('One sentence: why this moment will go viral, in the editor language'),
  keywords: z.array(z.string()).describe('3–8 words copied exactly from the transcript of this clip that carry the meaning (numbers, names, emotional or key words) — they get highlighted in captions'),
  emojis: z
    .array(z.object({ word: z.string().describe('A word copied exactly from the clip transcript'), emoji: z.string().describe('One fitting emoji') }))
    .describe('0–4 emojis to pop up next to key words'),
});
const ClipsSchema = z.object({ clips: z.array(ClipItem) });
// «Всё видео целиком»: клипы подряд, без оценки «залетит / не залетит»
const SegItem = z.object({
  start: z.number().describe('Clip start, seconds — at the beginning of a sentence or thought'),
  end: z.number().describe('Clip end, seconds — right after a sentence or thought is fully finished'),
  titles: ClipItem.shape.titles,
  caption: ClipItem.shape.caption,
  hashtags: ClipItem.shape.hashtags,
  interest: z.number().describe('1–10: how interesting this piece is on its own'),
  about: ClipItem.shape.about,
  keywords: ClipItem.shape.keywords,
  emojis: ClipItem.shape.emojis,
});
const SegmentsSchema = z.object({ clips: z.array(SegItem) });
const FixSchema = z.object({
  fixes: z
    .array(
      z.object({
        i: z.number().describe('Index of the word, exactly as given in the input'),
        t: z.string().describe('Corrected word (keep attached punctuation). Empty string to remove a word that belongs to the previous fix.'),
      })
    )
    .describe('Only the words that were clearly misheard; empty if everything is fine'),
});
const TitlesSchema = z.object({ titles: z.array(z.string()).describe('Exactly 3 new hook titles, best first') });
// Правила кампании → чек-лист, который человек проверяет и утверждает.
const num = (d) => z.number().nullable().describe(d + ' — null if the rules do not say');
const CampaignSchema = z.object({
  summary: z.string().describe('2–4 sentences: what this campaign is and the most important requirements, in the editor language'),
  clip: z.object({
    minSec: num('Minimum clip length in seconds'),
    maxSec: num('Maximum clip length in seconds'),
    look: z.array(z.string()).describe('What kind of moments/content the clips must contain, one short item each, in the editor language'),
    forbidden: z.array(z.string()).describe('What must never appear in clips (content, topics, other brands, etc.), one short item each, in the editor language'),
  }),
  banner: z.object({
    position: z
      .enum(['top', 'center', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right'])
      .describe('Where on the vertical 9:16 video the banner must be; if the rules do not say, "top"'),
    widthPct: num('Banner width as a percentage of the video width (e.g. "banner must take 30% of the screen width" → 30)'),
    yPct: num('Exact vertical position of the banner centre as a percentage of the video height, only if the rules give one'),
    timing: z
      .enum(['whole', 'range', 'last', 'byLength'])
      .describe(
        '"whole" — visible the whole clip; "range" — between "from" and "to" seconds; "last" — the last "lastSec" seconds; "byLength" — the moment depends on the length of the finished video (e.g. short videos: at the end; medium: in the middle; long: at 0:30 and then every minute) — then fill shortUnder, midUnder, firstAt, every'
      ),
    shortUnder: num('For "byLength": videos shorter than this many seconds get the banner at the end'),
    midUnder: num('For "byLength": videos up to this many seconds get the banner exactly in the middle'),
    firstAt: num('For "byLength": in longer videos the first banner starts at this second'),
    every: num('For "byLength": then another banner every this many seconds'),
    from: num('Start second when timing is "range"'),
    to: num('End second when timing is "range"'),
    lastSec: num('How many final seconds when timing is "last"'),
    minSeconds: num('Minimum number of seconds the banner must be visible'),
    insertAt: num('For a video ad: the second of the clip at which it is inserted (the clip pauses while the ad plays with sound), if the rules say'),
    notes: z.array(z.string()).describe('Other banner requirements not covered above (opacity, must not be covered, animation, etc.), in the editor language'),
  }),
  caption: z.object({
    mustInclude: z.array(z.string()).describe('Exact texts, links, @mentions or promo codes that must be in the post description — copied verbatim from the rules'),
    hashtags: z.array(z.string()).describe('Hashtags required by the rules, without #, verbatim'),
    disclosure: z.boolean().describe('Whether the rules require marking the post as an ad / paid partnership'),
    notes: z.array(z.string()).describe('Other description requirements, in the editor language'),
  }),
  platforms: z.array(z.string()).describe('Platforms allowed by the rules (e.g. TikTok, YouTube Shorts); empty if not stated'),
  payout: z.object({
    perThousand: num('Payment per 1000 views'),
    currency: z.string().nullable().describe('Currency code or symbol, null if not stated'),
    minViews: num('Minimum views for payment'),
    notes: z.string().describe('Other payment conditions in one or two sentences, in the editor language; empty if none'),
  }),
  other: z.array(z.string()).describe('Any other mandatory rule not covered above, in the editor language'),
  quotes: z.array(z.object({ rule: z.string().describe('Which requirement, in the editor language'), quote: z.string().describe('The exact sentence from the rules it comes from') })).describe('Source quote for every important requirement above'),
});
const RangeSchema = z.object({
  start: z.number().describe('New start, seconds from the beginning of the video'),
  end: z.number().describe('New end, seconds from the beginning of the video'),
  note: z.string().describe('One short sentence about what was changed, in the output language'),
});

// ---------- Транскрипт ----------

// Склеиваем слова в фразы с таймкодами, чтобы ИИ видел структуру речи.
function buildSegments(words, from = 0, to = Infinity) {
  const segs = [];
  let cur = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.e < from || w.s > to) continue;
    const prev = words[i - 1];
    const gap = prev ? w.s - prev.e : 0;
    if (!cur || gap > 1.0 || w.s - cur.s > 15) {
      cur = { s: w.s, e: w.e, text: w.t };
      segs.push(cur);
    } else {
      cur.text += ' ' + w.t;
      cur.e = w.e;
    }
    if (/[.!?…]$/.test(w.t) && w.e - cur.s > 2) cur = null;
  }
  return segs;
}

const fmt = (t) => t.toFixed(1);
const transcriptText = (words, from, to, L = null) =>
  buildSegments(words, from, to)
    .map((s) => {
      const r = L ? maxRise(L, s.s, s.e) : 0;
      return `[${fmt(s.s)}–${fmt(s.e)}]${r >= LOUD_DB ? ` 🔊+${Math.round(r)}dB` : ''} ${s.text}`;
    })
    .join('\n');

// Громкие места без слов (смех, крик): всплеск ≥ 6 dB над обычной речью не ближе 1 с к словам.
function loudWithoutWords(L, words) {
  if (!L) return '';
  const spoken = new Uint8Array(L.rise.length);
  for (const w of words) for (let t = Math.floor(w.s * 2) - 2; t <= Math.ceil(w.e * 2) + 2; t++) if (t >= 0 && t < spoken.length) spoken[t] = 1;
  const out = [];
  for (let i = 0; i < L.rise.length; i++) {
    if (spoken[i] || L.rise[i] < 6) continue;
    let j = i;
    let m = L.rise[i];
    while (j + 1 < L.rise.length && !spoken[j + 1] && L.rise[j + 1] >= 3) m = Math.max(m, L.rise[++j]);
    out.push(`${fmt(i / 2)}–${fmt((j + 1) / 2)} (+${Math.round(m)}dB)`);
    i = j;
  }
  return out.length ? out.slice(0, 400).join(', ') : '';
}

const LANG_NAMES = { ru: 'Russian', uk: 'Ukrainian', en: 'English' };
function outputLanguage(settings) {
  const l = settings.aiTextLanguage;
  const editor = LANG_NAMES[settings.uiLang] || 'Russian';
  const hooks = LANG_NAMES[l]
    ? `Write hooks, captions and hashtags in ${LANG_NAMES[l]}.`
    : 'Write hooks, captions and hashtags in the same language as the speech in the video.';
  return `${hooks} Write "about", "reason" and "note" in ${editor} (the editor language) — if the speech is in another language, "about" is a short translation of what is said.`;
}

// Правила отбора — из «Правил клипа» пользователя (нарезка стримов для TikTok и YouTube Shorts).
function systemPrompt(settings) {
  return `You are an editor who cuts streams (and other long videos) into clips that blow up on TikTok and YouTube Shorts.

You receive a timestamped transcript. Lines marked 🔊 had a sharp jump in loudness (shouting, laughter, banging the table — or a loud game sound); the number is how much louder than the surroundings, in dB. There is also a list of loud moments without words (often laughter or a scream).

WHAT A MOMENT IS: a short piece that is understandable without context and triggers an emotion within the first 1–2 seconds. Look for:
- a scream, a squeal, a sudden swear word from surprise;
- the streamer laughing (especially long, to tears);
- a fail: crashed, died, everything went wrong;
- a strange or absurd situation in the game;
- an argument or dialogue with chat, a reply to a donation;
- a strong reaction: "what?!", "no way", "it can't be", "did you see that?".
Signs in the text: exclamations, repeats ("no-no-no"), talking to chat. The best moment is where loudness (🔊) and text coincide.

LENGTH: exactly within the range the editor gives in the request (minimum and maximum seconds). Inside that range cut everything that does not hold attention, but never go below the minimum.

START: at the peak or at most 1 second before it. No lead-ins ("so", "let me show you", "okay chat"). If the moment needs context, the hook text gives it — not a minute of video.

END: on the punchline, the reaction or an abrupt cut. Never in the middle of a word. No more than 2 seconds after the climax.

RATING: rate every candidate 1–10 on four criteria — emotion in the first 2 seconds; understandable without context; makes you watch to the end; makes you send it to a friend. Consider more candidates than needed across the whole video and return exactly as many clips as the editor asks for — the best ones first; if strong moments run out, take the next best and rate them honestly. Clips must not overlap in time.

DO NOT TAKE: boring gameplay without a reaction; game story cutscenes without the streamer reacting; moments with personal data, addresses, phone numbers; insults about nationality, gender and the like; moments where a radio or a song plays loudly in the game (copyrighted music gets the clip blocked).

HOOK: shown big at the top for the first 2 seconds — 3–6 words, ALL CAPS, promising what comes next ("HE DID NOT EXPECT THIS", "CHAT WAS RIGHT"). No emojis, no quotes, no lies.

Timestamps: use the transcript times; start at the beginning of a word and end at the end of a word.

${outputLanguage(settings)} Keywords and emoji words must be copied exactly from the transcript (same spelling) so the app can find them. Pick one keyword per phrase at most — it is shown in yellow.`;
}

// Правила кампании для нарезки: дописываются к общим правилам и важнее их.
function campaignPrompt(campaign) {
  const k = campaign && campaign.checklist;
  if (!k) return '';
  const c = k.clip || {};
  const lines = [];
  if (c.minSec || c.maxSec) lines.push(`- Clip length: ${c.minSec || 'any'}–${c.maxSec || 'any'} seconds.`);
  for (const x of c.look || []) lines.push(`- Must be: ${x}`);
  for (const x of c.forbidden || []) lines.push(`- Never include: ${x}`);
  for (const x of k.other || []) lines.push(`- Also: ${x}`);
  const rules = campaign.rules && campaign.rules.text ? `\n\nFull campaign rules for reference:\n<campaign_rules>\n${campaign.rules.text.slice(0, 20000)}\n</campaign_rules>` : '';
  return `\n\nPAID CAMPAIGN "${campaign.name}". Clips are made for this advertiser and are only paid if they follow the campaign rules. These rules are mandatory and override the general rules above where they conflict. A banner ad will be added on top of the clip later — do not pick moments that would need the whole screen to be understood. Never credit, name or tag the streamer in hooks, captions or hashtags.\n${lines.join('\n')}${rules}`;
}

async function parseCampaign({ campaign, settings, key }) {
  const text = campaign && campaign.rules && campaign.rules.text;
  if (!text || text.trim().length < 20) throw new Error(tr('Сначала загрузите файл с правилами или вставьте их текст.'));
  const editor = LANG_NAMES[settings.uiLang] || 'Russian';
  const system = `You read the rules of a paid clipping campaign: an advertiser pays per 1000 views for short vertical clips (TikTok, YouTube Shorts) of streams that carry the advertiser's banner. Turn the rules into a precise checklist the clipping app can follow automatically.
Only state what the rules actually say — never invent numbers or requirements; use null or an empty list when the rules are silent. Copy required texts, links, promo codes, @mentions and hashtags exactly. For every important requirement add the exact source sentence to "quotes". Write descriptions in ${editor}.`;
  return ask({ system, user: `Campaign: "${campaign.name}"\n\n<campaign_rules>\n${text}\n</campaign_rules>`, schema: CampaignSchema, settings, key });
}

// ---------- Громкость ----------
// peaks.bin: 50 значений в секунду, 0..255 ↔ −50..0 dB (пик за 20 мс).
// Уровень каждые 0,5 с и всплески относительно окружения (медиана ±30 с).
function loudness(peaks) {
  if (!peaks || !peaks.length) return null;
  const step = 25;
  const lv = [];
  for (let i = 0; i < peaks.length; i += step) {
    let sum = 0;
    let n = 0;
    for (let j = i; j < Math.min(peaks.length, i + step); j++) {
      sum += peaks[j];
      n++;
    }
    lv.push((sum / n / 255) * 50 - 50);
  }
  const W = 60; // ±30 с
  const rise = new Float32Array(lv.length);
  for (let i = 0; i < lv.length; i += 10) {
    const win = lv.slice(Math.max(0, i - W), Math.min(lv.length, i + W)).sort((a, b) => a - b);
    // база — обычный уровень речи вокруг (80-й перцентиль), а не тишина: так отмечаются именно всплески
    const base = win[Math.floor(win.length * 0.8)];
    for (let k = i; k < Math.min(lv.length, i + 10); k++) rise[k] = lv[k] - base;
  }
  return { lv, rise, at: (t) => rise[Math.max(0, Math.min(rise.length - 1, Math.floor(t * 2)))] || 0 };
}
const LOUD_DB = 7; // ≈ 12% фраз стрима — самые громкие всплески
function maxRise(L, a, b) {
  let m = -Infinity;
  for (let t = a; t <= b; t += 0.5) m = Math.max(m, L.at(t));
  return m;
}

// ---------- Вызов модели ----------

// Ошибка Claude с пометкой причины (code): 'auth' — не подключён, 'limit' — кончился лимит подписки.
// По пометке решаем, переключаться ли на Gemini, — не зависит от языка интерфейса.
function cliError(text) {
  const t = String(text || '');
  let e;
  if (/not logged in|please run \/login|\/login|invalid api key|authentication|oauth|unauthori[sz]ed|401/i.test(t)) {
    e = new Error(tr('Claude не подключён. Откройте Настройки → «Подключить Claude» и войдите аккаунтом с подпиской.'));
    e.code = 'claude-auth';
  } else if (/usage limit|limit reached|rate limit|429|reset|out of extra usage|credit balance/i.test(t)) {
    e = new Error(tr('Достигнут лимит подписки Claude. Попробуйте позже.\n{detail}', { detail: t.slice(0, 300) }));
    e.code = 'claude-limit';
  } else {
    e = new Error(tr('Ошибка Claude: {msg}', { msg: t.slice(0, 500) }));
  }
  return e;
}

async function askCli({ system, user, schema, settings, key, effort = 'high' }) {
  const { claude } = bins();
  if (!claude) {
    const e = new Error(tr('Claude Code не установлен. Откройте Настройки → «Подключить Claude».'));
    e.code = 'claude-auth';
    throw e;
  }
  // Убираем переменные API, чтобы запрос гарантированно шёл через подписку, а не через платный API.
  const env = { ...ENV };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  const jsonSchema = betaZodOutputFormat(schema).schema;
  const args = [
    '-p', '--output-format', 'json', '--tools', '', '--no-session-persistence',
    '--setting-sources', '', '--strict-mcp-config',
    '--model', settings.claudeModel || 'claude-opus-5-5', '--effort', effort,
    '--system-prompt', system, '--json-schema', JSON.stringify(jsonSchema),
  ];
  const r = await run(claude, args, { key, env, input: user, cwd: os.tmpdir(), allowFail: true });
  let j;
  try {
    j = JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop());
  } catch {
    throw cliError(r.stderr || r.stdout);
  }
  if (j.is_error || j.subtype !== 'success') throw cliError(j.result || j.subtype);
  let out = j.structured_output;
  if (!out && typeof j.result === 'string') {
    try {
      out = JSON.parse(j.result);
    } catch {}
  }
  const parsed = schema.safeParse(out);
  if (!parsed.success) throw new Error(tr('ИИ вернул ответ в неожиданном формате. Попробуйте ещё раз.'));
  return parsed.data;
}

async function askApi({ system, user, schema, settings }) {
  const apiKey = settingsStore.getApiKey();
  if (!apiKey) throw new Error(tr('Не задан API-ключ Anthropic. Откройте Настройки и вставьте ключ.'));
  const client = new Anthropic({ apiKey, baseURL: 'https://api.anthropic.com' });
  const model = settings.claudeModel || 'claude-opus-5-5';
  // Серверный фолбэк при отказе модели есть у Opus/Sonnet 5.5, но не у Haiku.
  const fallback = model.startsWith('claude-haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
  let response;
  try {
    response = await client.beta.messages.parse({
      model,
      max_tokens: 16000,
      ...fallback,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high', format: betaZodOutputFormat(schema) },
      system,
      messages: [{ role: 'user', content: user }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error(tr('Неверный API-ключ Anthropic. Проверьте его в Настройках.'));
    if (e instanceof Anthropic.PermissionDeniedError) throw new Error(tr('У ключа нет доступа к модели: {msg}', { msg: e.message }));
    if (e instanceof Anthropic.RateLimitError) throw new Error(tr('Превышен лимит запросов к Claude. Попробуйте через минуту.'));
    if (e instanceof Anthropic.BadRequestError) throw new Error(tr('Claude отклонил запрос: {msg}', { msg: e.message }));
    if (e instanceof Anthropic.APIConnectionError) throw new Error(tr('Нет соединения с api.anthropic.com. Проверьте интернет.'));
    if (e instanceof Anthropic.APIError) throw new Error(tr('Ошибка Claude API ({status}): {msg}', { status: e.status, msg: e.message }));
    throw e;
  }
  if (response.stop_reason === 'refusal') {
    throw new Error(tr('Claude отказался обрабатывать это видео') + (response.stop_details?.explanation ? ': ' + response.stop_details.explanation : ''));
  }
  if (response.stop_reason === 'max_tokens') throw new Error(tr('Ответ ИИ обрезан. Попробуйте запросить меньше клипов.'));
  if (!response.parsed_output) throw new Error(tr('ИИ вернул ответ в неожиданном формате. Попробуйте ещё раз.'));
  return response.parsed_output;
}

// ---------- Gemini (Antigravity CLI из приложения Gemini, вход Google-аккаунтом) ----------
// Запрос как у Claude: системный промпт + сообщение + JSON-схема ответа. У agy нет отдельного системного
// промпта, поэтому склеиваем их в один текст. Запускаем в пустой временной папке и просим не трогать
// инструменты — нужен только ответ по схеме.
const GEMINI_AUTH = /authenticat|sign ?in|signed in|log ?in|unauthori[sz]ed|401/i;
const stripFences = (s) => String(s || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

function geminiError(text) {
  const t = String(text || '').trim();
  const e = new Error(
    GEMINI_AUTH.test(t)
      ? tr('Gemini не подключён. Откройте Настройки → «Подключить Gemini» и войдите Google-аккаунтом.')
      : /quota|rate limit|429|resource.?exhausted|limit/i.test(t)
        ? tr('Достигнут лимит Gemini. Попробуйте позже.\n{detail}', { detail: t.slice(0, 300) })
        : tr('Ошибка Gemini: {msg}', { msg: t.slice(0, 500) || '?' })
  );
  if (GEMINI_AUTH.test(t)) e.code = 'gemini-auth';
  return e;
}

async function askGemini({ system, user, schema, settings, key, effort = 'high' }) {
  const { agy } = bins();
  if (!agy) throw new Error(tr('Не найдено приложение Gemini (Antigravity CLI). Установите Gemini для Mac и нажмите «Подключить Gemini» в Настройках.'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiclipper-gemini-'));
  try {
    const schemaPath = path.join(dir, 'schema.json');
    fs.writeFileSync(schemaPath, JSON.stringify(betaZodOutputFormat(schema).schema));
    const head = [
      'IMPORTANT: Do NOT call any tools, shell commands or file operations. Everything you need is in this message.',
      'Respond ONLY with valid JSON that conforms to the provided JSON Schema — no other text.',
      `\n<system_instructions>\n${system}\n</system_instructions>`,
    ].join('\n');
    let prompt = `${head}\n\n<user_request>\n${user}\n</user_request>`;
    let input = null;
    // очень длинный текст (транскрипт многочасового стрима) не влезет в аргумент команды — отдаём через stdin
    if (Buffer.byteLength(prompt) > 400000) {
      prompt = `${head}\n\nThe user request is provided on stdin. Process it completely.`;
      input = user;
    }
    const args = ['-p', prompt, '--output-format', 'json', '--disable-slash-commands', '--effort', effort, '--json-schema', schemaPath, '--print-timeout', '20m'];
    if (settings.geminiModel) args.push('--model', settings.geminiModel);
    const r = await run(agy, args, { key, cwd: dir, input, allowFail: true });
    const lines = r.stdout.trim().split('\n').filter(Boolean);
    let j = null;
    for (let i = lines.length - 1; i >= 0 && !j; i--) {
      try {
        const o = JSON.parse(lines[i]);
        if (o && typeof o === 'object' && 'status' in o) j = o;
      } catch {}
    }
    if (!j) throw geminiError(r.stderr || r.stdout);
    if (j.status !== 'SUCCESS') throw geminiError(j.error || j.finished_reason || j.response || r.stderr);
    let out = j.structured_output;
    if (out == null) {
      try {
        out = JSON.parse(stripFences(j.response));
      } catch {
        // ответ с текстом вокруг JSON — берём от первой { до последней }
        const s = String(j.response || '');
        try {
          out = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1));
        } catch {}
      }
    }
    const parsed = schema.safeParse(out);
    if (!parsed.success) throw new Error(tr('ИИ вернул ответ в неожиданном формате. Попробуйте ещё раз.'));
    return parsed.data;
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

async function geminiStatus() {
  const { agy } = bins();
  if (!agy) return { installed: false, loggedIn: false };
  try {
    const r = await Promise.race([
      run(agy, ['models'], { cwd: os.tmpdir(), allowFail: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 20000)),
    ]);
    const out = `${r.stdout}\n${r.stderr}`;
    const loggedIn = r.code === 0 && !/sign in|authentication required|error:/i.test(out);
    const models = loggedIn
      ? out.split('\n').map((l) => l.trim()).filter((l) => l && !/^fetching|available models|^-+$/i.test(l)).slice(0, 30)
      : [];
    return { installed: true, loggedIn, path: agy, models };
  } catch {
    return { installed: true, loggedIn: false, path: agy };
  }
}

// Куда идёт запрос: Claude (подписка), API-ключ или Gemini. С галочкой «если Claude недоступен —
// Gemini» при кончившемся лимите или отключённом Claude тот же запрос повторяется через Gemini.
async function ask(opts) {
  const p = opts.settings.aiProvider;
  if (p === 'api') return askApi(opts);
  if (p === 'gemini') return askGemini(opts);
  try {
    return await askCli(opts);
  } catch (e) {
    if (!e.cancelled && opts.settings.aiFallbackGemini && /^claude-(auth|limit)$/.test(e.code || '') && bins().agy) {
      try {
        return await askGemini(opts);
      } catch (g) {
        if (g.cancelled) throw g;
        throw new Error(`${e.message}\n\n${tr('Запасной Gemini тоже не сработал: {msg}', { msg: g.message })}`);
      }
    }
    throw e;
  }
}

// ---------- Поиск клипов ----------

const norm = (w) => String(w).toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// Длина клипов: то, что задал человек, в пределах правил кампании. Правила только ограничивают
// (минимум не ниже, максимум не выше), а не заменяют выбор человека. Предел — 3 минуты (YouTube Shorts).
const MAX_CLIP = 180;
function lengthRange(settings, minDuration, maxDuration, campaign) {
  const cr = (campaign && campaign.checklist && campaign.checklist.clip) || {};
  let minD = Number(minDuration || settings.minDuration || 20);
  let maxD = Number(maxDuration || settings.maxDuration || 45);
  if (cr.minSec) minD = Math.max(minD, cr.minSec);
  if (cr.maxSec) maxD = Math.min(maxD, cr.maxSec);
  maxD = Math.min(MAX_CLIP, maxD);
  if (!(maxD > minD)) {
    // выбор человека противоречит правилам — берём диапазон правил
    minD = cr.minSec || Math.max(3, maxD - 5);
    maxD = Math.min(MAX_CLIP, cr.maxSec || minD + 10);
  }
  return { minD, maxD };
}
// Подогнать клип под [minD, maxD]: конец — на конце предложения внутри диапазона, ближайшем к выбору ИИ.
function fitLength(words, start, end, minD, maxD, duration) {
  const iS = words.findIndex((w) => w.s >= start - 0.2);
  if (iS < 0) return null;
  const s0 = words[iS].s;
  const want = Math.max(s0 + minD, Math.min(s0 + maxD, end));
  let iE = -1;
  for (let i = words.length - 1; i >= iS; i--) if (words[i].e <= want + 0.01) { iE = i; break; }
  if (iE < iS) return null;
  iE = naturalEnd(words, iE, s0 + minD, s0 + maxD);
  // слов не хватило до минимума (конец видео) — берём сколько есть
  const nextS = words[iE + 1] ? words[iE + 1].s - 0.03 : Infinity;
  const e = Math.min(duration || Infinity, Math.max(words[iE].e, Math.min(words[iE].e + 0.35, nextS)));
  return { start: Math.max(0, Math.round((s0 - 0.15) * 100) / 100), end: Math.round(e * 100) / 100 };
}

async function findClips({ project, words, settings, hint, count, minDuration, maxDuration, append, key, peaks, campaign, round = 0, already = [] }) {
  const n = count || settings.clipCount || 10;
  const { minD, maxD } = lengthRange(settings, minDuration, maxDuration, campaign);
  const L = loudness(peaks);
  const quiet = loudWithoutWords(L, words);
  const existing = [...(append ? project.clips || [] : []), ...already];
  const existingText = existing.length
    ? `\n\nThese clips already exist — do not repeat or overlap them:\n${existing.map((c) => `- ${fmt(c.start)}–${fmt(c.end)}: ${c.title}`).join('\n')}`
    : '';
  const user = `Video: "${project.name}", duration ${fmt(project.duration)} s.

Return EXACTLY ${n} clips without overlaps — the ${n} best moments of the video, even if some of them are weaker (rate them honestly). Each clip must be between ${minD} and ${maxD} seconds long — not shorter, not longer: extend a short moment with what happens right before/after it, and end on a finished sentence. Sort by rating, best first.${
    hint ? `\n\nExtra instructions from the editor: ${hint}` : ''
  }${existingText}

<transcript>
${transcriptText(words, 0, Infinity, L)}
</transcript>${quiet ? `\n\nLoud moments without words (seconds): ${quiet}` : ''}`;

  const parsed = await ask({ system: systemPrompt(settings) + campaignPrompt(campaign), user, schema: ClipsSchema, settings, key });
  const avg = (c) => {
    const v = [c.scores.emotion, c.scores.context, c.scores.watch, c.scores.share].map((x) => Math.max(1, Math.min(10, Number(x) || 1)));
    return v.reduce((a, b) => a + b, 0) / v.length;
  };
  // берём столько, сколько просил человек — лучшие первыми
  const picked = parsed.clips.map((c) => ({ ...c, avg: avg(c) })).sort((a, b) => b.avg - a.avg);
  const clips = [];
  const taken = [...existing.map((c) => [c.start, c.end])];
  for (const c of picked) {
    if (clips.length >= n) break;
    const sn = snap(c.start, c.end, words, project.duration);
    // длина строго в выбранных пределах, конец — на законченной фразе
    const snapped = sn && fitLength(words, sn.start, sn.end, minD, maxD, project.duration);
    if (!snapped || snapped.end - snapped.start < Math.min(minD, 5)) continue;
    // клипы не должны пересекаться по времени
    if (taken.some(([a, b]) => snapped.start < b - 0.2 && snapped.end > a + 0.2)) continue;
    taken.push([snapped.start, snapped.end]);
    const titles = c.titles.map((t) => t.trim()).filter(Boolean).slice(0, 3);
    clips.push({
      id: Math.random().toString(36).slice(2, 10),
      start: snapped.start,
      end: snapped.end,
      title: '', // заголовок вписывает только человек; варианты ИИ — в titleOptions
      titleOptions: titles,
      caption: c.caption.trim(),
      hashtags: c.hashtags.map((h) => h.replace(/^#/, '').trim()).filter(Boolean).slice(0, 5),
      score: Math.round(c.avg * 10),
      scores: c.scores,
      about: (c.about || '').trim(),
      reason: c.reason,
      keywords: [...new Set(c.keywords.map(norm).filter(Boolean))],
      emojis: c.emojis.filter((e) => norm(e.word) && e.emoji).map((e) => ({ word: norm(e.word), emoji: e.emoji.trim() })),
      mode: 'auto',
      cropX: 0.5,
      cropY: 0.5,
      zoom: 1,
      showTitle: true,
      peakRise: L ? Math.round(maxRise(L, snapped.start, Math.min(snapped.end, snapped.start + 2))) : null,
      selected: true,
      cutPauses: true,
      cutLevel: 'normal',
    });
  }
  // не хватило (пересечения, обрезки) — просим ещё, до двух раз
  if (clips.length < n && round < 2) {
    const more = await findClips({ project, words, settings, hint, count: n - clips.length, minDuration, maxDuration, append: false, key, peaks, campaign, round: round + 1, already: [...already, ...clips] });
    clips.push(...more);
  }
  clips.sort((a, b) => b.score - a.score);
  return append ? [...(project.clips || []), ...clips] : clips;
}

// ---------- Всё видео целиком ----------
// Видео режется подряд на клипы нужной длины. Границы выбирает ИИ — по смыслу: клип начинается с начала
// фразы и заканчивается, когда фраза/мысль договорена. Потом границы ещё раз подгоняются к концам
// предложений и паузам, чтобы ничего не обрывалось на полуслове. Транскрипт идёт кусками по ~8 минут.
const SENT_END = /[.!?…]["»”)]*$/;
// Граница после слова i: «sentence» — конец предложения (точка, ?, !, …), «pause» — заметная пауза, иначе ''.
function breakAfter(words, i) {
  const w = words[i];
  const next = words[i + 1];
  if (!next || SENT_END.test(w.t)) return 'sentence';
  return next.s - w.e >= 0.7 ? 'pause' : '';
}
// Конец клипа — ближайший к выбору ИИ конец предложения в пределах длины; пауза — только если предложений
// рядом нет. Так клип не захватывает первое слово следующей фразы («…приложил. У»).
function naturalEnd(words, iEnd, minT, maxT) {
  const pick = (kind, radius) => {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w.e < minT || w.e > maxT || breakAfter(words, i) !== kind) continue;
      const d = Math.abs(w.e - words[iEnd].e);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return bestD <= radius ? best : -1;
  };
  if (breakAfter(words, iEnd) === 'sentence') return iEnd;
  const s1 = pick('sentence', 6);
  if (s1 >= 0) return s1;
  if (breakAfter(words, iEnd) === 'pause') return iEnd;
  const p1 = pick('pause', 4);
  if (p1 >= 0) return p1;
  // сплошная речь без точек: хотя бы после запятой с паузой и не на союзе («…выиграли его, и»)
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const next = words[i + 1];
    if (w.e < minT || w.e > maxT || !next || !/[,;:]$/.test(w.t) || next.s - w.e < 0.25) continue;
    const d = Math.abs(w.e - words[iEnd].e);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  if (best >= 0 && bestD <= 4) return best;
  let i = iEnd;
  while (i > 0 && CONJ.test(words[i].t) && words[i - 1].e >= minT) i--;
  return i;
}
const CONJ = /^(и|а|но|или|что|чтобы|вот|у|в|на|с|к|по|за|не|и,|а,|that|and|but|or|so|the|a|to)$/i;
// Начало клипа — начало предложения (после конца предыдущего), не раньше nonBefore; иначе — после паузы.
function naturalStart(words, iStart, nonBefore) {
  const kind = (i) => (i === 0 ? 'sentence' : breakAfter(words, i - 1));
  if (kind(iStart) === 'sentence') return iStart;
  for (const want of ['sentence', 'pause']) {
    for (let d = 1; d < 60; d++) {
      for (const i of [iStart - d, iStart + d]) {
        if (i < 0 || i >= words.length || words[i].s < nonBefore) continue;
        if (Math.abs(words[i].s - words[iStart].s) > 5) continue;
        if (kind(i) === want) return i;
      }
    }
  }
  return iStart;
}

async function segmentVideo({ project, words, settings, hint, count, minDuration, maxDuration, key, peaks, campaign, onProgress = () => {} }) {
  const { minD, maxD } = lengthRange(settings, minDuration, maxDuration, campaign);
  const maxClips = Number(count) > 0 ? Number(count) : Infinity; // «Клипов» — сколько нарезать с начала видео
  if (!words || !words.length) throw new Error(tr('Нет транскрипта'));
  const L = loudness(peaks);
  const total = Math.min(project.duration || Infinity, words[words.length - 1].e + 1);
  const CH = 480;
  const system =
    systemPrompt(settings) +
    campaignPrompt(campaign) +
    `\n\nMODE: WHOLE VIDEO. Ignore the "best moments only" selection above — here the editor wants the WHOLE video cut into consecutive clips, because all of it is interesting. Cover everything in order, without gaps. Skip only dead air (long silence, AFK, loading screens with nobody talking)${campaign ? ' and parts the campaign rules forbid' : ''}.
Each clip must be a complete, self-contained piece: it starts at the beginning of a sentence or thought and ends right after a sentence or thought is fully finished — never in the middle of a word or a sentence. Prefer cutting where the topic or situation changes. Write hooks, captions and hashtags as usual for every clip.`;
  const out = [];
  let from = Math.max(0, words[0].s - 0.2);
  let guard = 0;
  while (from < total - Math.min(minD, 8) && guard++ < 200 && out.length < maxClips) {
    const to = Math.min(total, from + CH);
    const last = to >= total - 1;
    onProgress(Math.min(99, ((from - words[0].s) / Math.max(1, total - words[0].s)) * 100));
    const user = `Video: "${project.name}", duration ${fmt(project.duration)} s.

Cut the part from ${fmt(from)} s to ${last ? 'the end' : `about ${fmt(to)} s`} into consecutive clips, each between ${minD} and ${maxD} seconds long. The first clip starts at the first sentence that begins at or after ${fmt(from)} s; every next clip starts where the previous one ended (or at the next sentence after dead air).${
      last ? ' The last clip ends at the end of the speech.' : ` The last clip must end on a finished sentence between ${fmt(to - maxD)} and ${fmt(to + maxD)} s — the transcript below continues a bit further so you can see where that sentence ends.`
    }${hint ? `\n\nExtra instructions from the editor: ${hint}` : ''}

<transcript>
${transcriptText(words, from, last ? Infinity : to + maxD + 30, L)}
</transcript>`;
    const r = await ask({ system, user, schema: SegmentsSchema, settings, key });
    const got = r.clips.filter((c) => c.end > c.start).sort((a, b) => a.start - b.start);
    let prevEnd = out.length ? out[out.length - 1].end : 0;
    let advanced = false;
    for (const c of got) {
      if (c.end <= prevEnd + 1) continue;
      const sn = snap(Math.max(c.start, prevEnd), c.end, words, project.duration);
      if (!sn) continue;
      let iS = words.findIndex((w) => w.s >= sn.start + 0.1);
      let iE = -1;
      for (let i = words.length - 1; i >= 0; i--) if (words[i].e <= sn.end) { iE = i; break; }
      if (iS < 0 || iE < iS) continue;
      iS = naturalStart(words, iS, prevEnd);
      iE = naturalEnd(words, iE, words[iS].s + minD, words[iS].s + maxD);
      const start = Math.max(prevEnd, Math.round((words[iS].s - 0.15) * 100) / 100);
      // запас после последнего слова — но не на следующее слово (иначе следующий клип начнётся без него)
      const nextS = words[iE + 1] ? words[iE + 1].s - 0.03 : Infinity;
      const end = Math.min(project.duration || Infinity, Math.round(Math.max(words[iE].e, Math.min(words[iE].e + 0.35, nextS)) * 100) / 100);
      if (out.length >= maxClips) break;
      if (end - start < Math.min(minD, 8) || end - start > maxD + 5) continue;
      const titles = c.titles.map((t) => t.trim()).filter(Boolean).slice(0, 3);
      out.push({
        id: Math.random().toString(36).slice(2, 10),
        start,
        end,
        title: '', // заголовок вписывает только человек; варианты ИИ — в titleOptions
        titleOptions: titles,
        caption: c.caption.trim(),
        hashtags: c.hashtags.map((h) => h.replace(/^#/, '').trim()).filter(Boolean).slice(0, 5),
        score: Math.round(Math.max(1, Math.min(10, Number(c.interest) || 5)) * 10),
        about: (c.about || '').trim(),
        reason: '',
        keywords: [...new Set(c.keywords.map(norm).filter(Boolean))],
        emojis: c.emojis.filter((e) => norm(e.word) && e.emoji).map((e) => ({ word: norm(e.word), emoji: e.emoji.trim() })),
        mode: 'auto',
        cropX: 0.5,
        cropY: 0.5,
        zoom: 1,
        showTitle: true,
        peakRise: L ? Math.round(maxRise(L, start, Math.min(end, start + 2))) : null,
        selected: true,
        cutPauses: true,
        cutLevel: 'normal',
        whole: true, // из режима «Всё видео целиком»
      });
      prevEnd = end;
      advanced = true;
    }
    if (last) break;
    // следующий кусок — с конца последнего клипа (если ИИ ничего не вернул — просто дальше)
    from = advanced ? prevEnd : to;
  }
  onProgress(100);
  return out; // по порядку в видео
}

// ---------- Исправление ослышек в субтитрах ----------
// Claude читает распознанный текст кусками и возвращает только явные ошибки распознавания (имена, игровые
// и тематические слова, бессмыслица) — по номеру слова. Число слов и тайминги не меняются: два слова в одно —
// исправление в первом и пустое второе; одно в два — оба в одной ячейке. Мат и стиль речи не трогаем.
async function fixTranscript({ project, words, indices, settings, key, vocab = '', campaignName = '', onProgress = () => {} }) {
  const CHUNK = 900;
  const chunks = [];
  for (let k = 0; k < indices.length; k += CHUNK) chunks.push(indices.slice(k, k + CHUNK));
  const editor = LANG_NAMES[settings.uiLang] || 'Russian';
  const system = `You proofread an automatic speech recognition (Whisper) transcript of a video (often a game stream or a podcast), word by word.
Fix ONLY words that were clearly misheard: wrong names and nicknames, game terms, brands, numbers, or nonsense words that do not fit the context — use the video title, the vocabulary and the surrounding words to infer what was really said.
Do NOT rephrase, do NOT fix grammar or style of live speech, do NOT censor or soften profanity, do NOT translate, do NOT add or remove punctuation except when it belongs to a word you fix. If unsure — leave the word as is.
Return the index and the corrected word. To merge two misheard words into one, put the merged word in the first index and an empty string in the next. To split one word into two, put both words (with a space) in that one index.`;
  const all = new Map();
  for (let ci = 0; ci < chunks.length; ci++) {
    const ids = chunks[ci];
    const first = ids[0];
    const ctx = words.slice(Math.max(0, first - 25), first).map((w) => w.t).join(' ');
    const lines = ids.map((i) => `${i}: ${words[i].t}`).join('\n');
    const user = `Video title: "${project.name}"${campaignName ? `\nCampaign: ${campaignName}` : ''}${vocab ? `\nVocabulary (names and terms that occur in this video): ${vocab}` : ''}
${ctx ? `\nPreceding words (context only, do not fix): ${ctx}\n` : ''}
Words to check (index: word):
${lines}`;
    const r = await ask({ system, user, schema: FixSchema, settings, key, effort: 'medium' });
    const allowed = new Set(ids);
    let n = 0;
    for (const f of r.fixes || []) {
      const i = Number(f.i);
      const t = String(f.t ?? '').trim();
      if (!allowed.has(i) || t.length > 60 || t === words[i].t) continue;
      // защита от «переписывания»: не больше 15% слов куска
      if (++n > Math.max(5, ids.length * 0.15)) break;
      all.set(i, t);
    }
    onProgress(((ci + 1) / chunks.length) * 100);
  }
  return [...all.entries()].map(([i, t]) => ({ i, from: words[i].t, t }));
}

// ---------- Действия над одним клипом ----------

async function clipAction({ project, words, clip, action, settings, key, campaign }) {
  const sys = systemPrompt(settings) + campaignPrompt(campaign);
  const ctxFrom = Math.max(0, clip.start - 45);
  const ctxTo = Math.min(project.duration, clip.end + 45);
  const head = `Video: "${project.name}". The current clip is ${fmt(clip.start)}–${fmt(clip.end)} s (${fmt(clip.end - clip.start)} s), title: "${clip.title}".`;
  const transcript = `<transcript>\n${transcriptText(words, ctxFrom, ctxTo)}\n</transcript>`;

  if (action === 'titles') {
    const r = await ask({
      system: sys,
      schema: TitlesSchema,
      settings,
      key,
      user: `${head}\nWrite 3 NEW hooks for this clip (3–6 words, ALL CAPS, promising what happens next), different from the current one and from each other.\n\n${transcriptText(words, clip.start, clip.end)}`,
    });
    return { titleOptions: r.titles.map((t) => t.trim()).filter(Boolean).slice(0, 3) };
  }

  const task =
    action === 'shorten'
      ? `Shorten this clip to about 30 seconds (25–35 s): keep the strongest self-contained part that starts at the peak and ends on the punchline or reaction (at most 2 s after the climax). The new range must lie inside the current clip.`
      : `Make the opening stronger: the clip must start at the peak (a scream, laughter, the strongest line) or at most 1 s before it — no lead-in. You may move the start up to 30 s earlier or 15 s later. Keep the same ending unless it must change to stay a complete moment.`;
  const r = await ask({ system: sys, schema: RangeSchema, settings, key, user: `${head}\n${task}\n\n${transcript}` });
  const s = snap(r.start, r.end, words, project.duration);
  if (!s || s.end - s.start < 3) throw new Error(tr('ИИ предложил слишком короткий отрезок. Попробуйте ещё раз.'));
  return { start: s.start, end: s.end, note: r.note };
}

// Подгоняем границы к словам, чтобы клип не начинался и не обрывался посреди слова.
function snap(start, end, words, duration) {
  if (!(end > start)) return null;
  let first = words.findIndex((w) => w.e > start + 0.05);
  if (first < 0) return null;
  if (words[first].s > start + 1.5 && first > 0) first -= 1;
  let last = -1;
  for (let i = words.length - 1; i >= 0; i--) {
    if (words[i].s < end - 0.05) {
      last = i;
      break;
    }
  }
  if (last < first) return null;
  const s = Math.max(0, words[first].s - 0.15);
  const e = Math.min(duration || Infinity, words[last].e + 0.35);
  return { start: Math.round(s * 100) / 100, end: Math.round(e * 100) / 100 };
}

// ---------- Подключение подписки ----------

async function claudeStatus() {
  const { claude } = bins();
  if (!claude) return { installed: false, loggedIn: false };
  const env = { ...ENV };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  try {
    const r = await run(claude, ['auth', 'status'], { env, allowFail: true });
    const j = JSON.parse(r.stdout);
    return {
      installed: true,
      loggedIn: Boolean(j.loggedIn),
      authMethod: j.authMethod,
      email: j.email || null,
      plan: j.subscriptionType || j.planTier || null,
    };
  } catch {
    return { installed: true, loggedIn: false };
  }
}

module.exports = { findClips, segmentVideo, fixTranscript, clipAction, parseCampaign, buildSegments, claudeStatus, geminiStatus, norm, loudness };
