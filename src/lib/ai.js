// ИИ: поиск лучших моментов и действия над клипом.
// Два способа подключения:
//  - 'subscription' (по умолчанию): через Claude Code CLI, вход аккаунтом с подпиской Claude Pro/Max.
//    Для личного использования: запросы идут в лимиты подписки, API не тарифицируется.
//  - 'api': через Anthropic API по ключу (оплата за токены).
const os = require('os');
const { t: tr } = require('../shared/i18n');
const Anthropic = require('@anthropic-ai/sdk');
const { betaZodOutputFormat } = require('@anthropic-ai/sdk/helpers/beta/zod');
const { z } = require('zod');
const settingsStore = require('./settings');
const { ENV, bins, run } = require('./tools');

// ---------- Схемы ответов ----------

const ClipItem = z.object({
  start: z.number().describe('Clip start, seconds from the beginning of the video'),
  end: z.number().describe('Clip end, seconds from the beginning of the video'),
  titles: z.array(z.string()).describe('Exactly 3 different hook titles for the on-screen overlay, best first, each up to 60 characters'),
  caption: z.string().describe('Post description, 1–2 sentences'),
  hashtags: z.array(z.string()).describe('3–6 hashtags without the # sign'),
  score: z.number().describe('Viral potential from 1 to 100'),
  reason: z.string().describe('One sentence: why this moment will work'),
  keywords: z.array(z.string()).describe('3–8 words copied exactly from the transcript of this clip that carry the meaning (numbers, names, emotional or key words) — they get highlighted in captions'),
  emojis: z
    .array(z.object({ word: z.string().describe('A word copied exactly from the clip transcript'), emoji: z.string().describe('One fitting emoji') }))
    .describe('0–4 emojis to pop up next to key words'),
});
const ClipsSchema = z.object({ clips: z.array(ClipItem) });
const TitlesSchema = z.object({ titles: z.array(z.string()).describe('Exactly 3 new hook titles, best first') });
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
const transcriptText = (words, from, to) =>
  buildSegments(words, from, to)
    .map((s) => `[${fmt(s.s)}–${fmt(s.e)}] ${s.text}`)
    .join('\n');

const LANG_NAMES = { ru: 'Russian', uk: 'Ukrainian', en: 'English' };
function outputLanguage(settings) {
  const l = settings.aiTextLanguage;
  return LANG_NAMES[l] ? `Write titles, captions and hashtags in ${LANG_NAMES[l]}.` : 'Write titles, captions and hashtags in the same language as the speech in the video.';
}

function systemPrompt(settings) {
  return `You are an expert short-form video editor who turns long videos (podcasts, interviews, streams, lectures, vlogs) into viral vertical clips for YouTube Shorts, TikTok and Instagram Reels.

You receive a timestamped transcript. Pick the moments that will perform best as standalone short videos.

What makes a good clip:
- It works without any context from the rest of the video: the viewer understands it from the first second.
- It opens with a hook in the first 1–3 seconds (a bold claim, a question, a surprising fact, conflict, an emotional peak, a punchline setup). Start the clip at the hook, not at a slow lead-in.
- It ends on a finished thought, punchline or payoff — never mid-sentence.
- It has one clear idea, story, insight, joke or emotional moment.
- Clips must not overlap each other.

Timestamps: use the transcript times. Start a clip at the beginning of a phrase and end it at the end of a phrase.

${outputLanguage(settings)} Titles are overlaid on the video as a hook: short, punchy, no clickbait lies, no emojis, no quotes around them. Keywords and emoji words must be copied exactly from the transcript (same spelling) so the app can find them.`;
}

// ---------- Вызов модели ----------

function friendlyCliError(text) {
  const t = String(text || '');
  if (/not logged in|please run \/login|\/login|invalid api key|authentication|oauth|unauthori[sz]ed|401/i.test(t)) {
    return tr('Claude не подключён. Откройте Настройки → «Подключить Claude» и войдите аккаунтом с подпиской.');
  }
  if (/usage limit|limit reached|rate limit|429|reset/i.test(t)) {
    return tr('Достигнут лимит подписки Claude. Попробуйте позже.\n{detail}', { detail: t.slice(0, 300) });
  }
  return tr('Ошибка Claude: {msg}', { msg: t.slice(0, 500) });
}

async function askCli({ system, user, schema, settings, key }) {
  const { claude } = bins();
  if (!claude) throw new Error(tr('Claude Code не установлен. Откройте Настройки → «Подключить Claude».'));
  // Убираем переменные API, чтобы запрос гарантированно шёл через подписку, а не через платный API.
  const env = { ...ENV };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  const jsonSchema = betaZodOutputFormat(schema).schema;
  const args = [
    '-p', '--output-format', 'json', '--tools', '', '--no-session-persistence',
    '--setting-sources', '', '--strict-mcp-config',
    '--model', settings.claudeModel || 'claude-opus-5-5', '--effort', 'high',
    '--system-prompt', system, '--json-schema', JSON.stringify(jsonSchema),
  ];
  const r = await run(claude, args, { key, env, input: user, cwd: os.tmpdir(), allowFail: true });
  let j;
  try {
    j = JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop());
  } catch {
    throw new Error(friendlyCliError(r.stderr || r.stdout));
  }
  if (j.is_error || j.subtype !== 'success') throw new Error(friendlyCliError(j.result || j.subtype));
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

function ask(opts) {
  return opts.settings.aiProvider === 'api' ? askApi(opts) : askCli(opts);
}

// ---------- Поиск клипов ----------

const norm = (w) => String(w).toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

async function findClips({ project, words, settings, hint, count, minDuration, maxDuration, append, key }) {
  const n = count || settings.clipCount || 8;
  const minD = minDuration || settings.minDuration || 20;
  const maxD = maxDuration || settings.maxDuration || 60;
  const existing = append ? project.clips || [] : [];
  const existingText = existing.length
    ? `\n\nThese clips already exist — do not repeat or overlap them:\n${existing.map((c) => `- ${fmt(c.start)}–${fmt(c.end)}: ${c.title}`).join('\n')}`
    : '';
  const user = `Video: "${project.name}", duration ${fmt(project.duration)} s.

Find up to ${n} best clips. Each clip must be between ${minD} and ${maxD} seconds long. If the video doesn't have ${n} strong moments, return fewer — quality over quantity. Sort by score, best first.${
    hint ? `\n\nExtra instructions from the editor: ${hint}` : ''
  }${existingText}

<transcript>
${transcriptText(words)}
</transcript>`;

  const parsed = await ask({ system: systemPrompt(settings), user, schema: ClipsSchema, settings, key });
  const clips = [];
  for (const c of parsed.clips) {
    const snapped = snap(c.start, c.end, words, project.duration);
    if (!snapped) continue;
    const titles = c.titles.map((t) => t.trim()).filter(Boolean).slice(0, 3);
    clips.push({
      id: Math.random().toString(36).slice(2, 10),
      start: snapped.start,
      end: snapped.end,
      title: titles[0] || '',
      titleOptions: titles,
      caption: c.caption.trim(),
      hashtags: c.hashtags.map((h) => h.replace(/^#/, '').trim()).filter(Boolean),
      score: Math.round(Math.max(1, Math.min(100, c.score))),
      reason: c.reason,
      keywords: [...new Set(c.keywords.map(norm).filter(Boolean))],
      emojis: c.emojis.filter((e) => norm(e.word) && e.emoji).map((e) => ({ word: norm(e.word), emoji: e.emoji.trim() })),
      mode: 'auto',
      cropX: 0.5,
      cropY: 0.5,
      zoom: 1,
      showTitle: true,
      selected: true,
      cutPauses: true,
      cutLevel: 'normal',
    });
  }
  clips.sort((a, b) => b.score - a.score);
  return append ? [...existing, ...clips] : clips;
}

// ---------- Действия над одним клипом ----------

async function clipAction({ project, words, clip, action, settings, key }) {
  const sys = systemPrompt(settings);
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
      user: `${head}\nWrite 3 NEW hook titles for this clip, different from the current one and from each other (different angles: curiosity, conflict, benefit).\n\n${transcriptText(words, clip.start, clip.end)}`,
    });
    return { titleOptions: r.titles.map((t) => t.trim()).filter(Boolean).slice(0, 3) };
  }

  const task =
    action === 'shorten'
      ? `Shorten this clip to about 30 seconds (25–35 s): keep the strongest self-contained part that still has a hook at the start and a payoff at the end. The new range must lie inside the current clip.`
      : `Make the opening stronger: move the start to the most gripping phrase near the current start (you may go up to 30 s earlier or 15 s later) so the first 2 seconds hook the viewer. Keep the same ending unless it must change to stay a complete thought.`;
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

module.exports = { findClips, clipAction, buildSegments, claudeStatus, norm };
