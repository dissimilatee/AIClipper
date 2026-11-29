// Поиск лучших моментов для Shorts/TikTok/Reels с помощью Claude.
const Anthropic = require('@anthropic-ai/sdk');
const { betaZodOutputFormat } = require('@anthropic-ai/sdk/helpers/beta/zod');
const { z } = require('zod');
const settingsStore = require('./settings');

const ClipsSchema = z.object({
  clips: z.array(
    z.object({
      start: z.number().describe('Начало клипа в секундах от начала видео'),
      end: z.number().describe('Конец клипа в секундах от начала видео'),
      title: z.string().describe('Короткий цепляющий заголовок-хук для наложения на видео, до 60 символов'),
      caption: z.string().describe('Описание для публикации, 1–2 предложения'),
      hashtags: z.array(z.string()).describe('3–6 хэштегов без символа #'),
      score: z.number().describe('Оценка вирусного потенциала от 1 до 100'),
      reason: z.string().describe('Почему этот момент сработает, одно предложение'),
    })
  ),
});

// Склеиваем слова в фразы с таймкодами, чтобы ИИ видел структуру речи.
function buildSegments(words) {
  const segs = [];
  let cur = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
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

function systemPrompt() {
  return `You are an expert short-form video editor who turns long videos (podcasts, interviews, streams, lectures, vlogs) into viral vertical clips for YouTube Shorts, TikTok and Instagram Reels.

You receive a timestamped transcript. Pick the moments that will perform best as standalone short videos.

What makes a good clip:
- It works without any context from the rest of the video: the viewer understands it from the first second.
- It opens with a hook in the first 1–3 seconds (a bold claim, a question, a surprising fact, conflict, an emotional peak, a punchline setup). Start the clip at the hook, not at a slow lead-in.
- It ends on a finished thought, punchline or payoff — never mid-sentence.
- It has one clear idea, story, insight, joke or emotional moment.
- Clips must not overlap each other.

Timestamps: use the transcript times. Start a clip at the beginning of a phrase and end it at the end of a phrase.

Write title, caption and hashtags in the same language as the speech in the video. The title is overlaid on the video as a hook: short, punchy, no clickbait lies, no emojis, no quotes around it.`;
}

async function findClips({ project, words, settings, hint, count, minDuration, maxDuration, append }) {
  const apiKey = settingsStore.getApiKey();
  if (!apiKey) throw new Error('Не задан API-ключ Anthropic. Откройте Настройки и вставьте ключ.');
  const client = new Anthropic({ apiKey, baseURL: 'https://api.anthropic.com' });

  const n = count || settings.clipCount || 8;
  const minD = minDuration || settings.minDuration || 20;
  const maxD = maxDuration || settings.maxDuration || 60;
  const segs = buildSegments(words);
  const transcript = segs.map((s) => `[${fmt(s.s)}–${fmt(s.e)}] ${s.text}`).join('\n');
  const existing = append ? project.clips || [] : [];
  const existingText = existing.length
    ? `\n\nThese clips already exist — do not repeat or overlap them:\n${existing
        .map((c) => `- ${fmt(c.start)}–${fmt(c.end)}: ${c.title}`)
        .join('\n')}`
    : '';

  const userText = `Video: "${project.name}", duration ${fmt(project.duration)} s.

Find up to ${n} best clips. Each clip must be between ${minD} and ${maxD} seconds long. If the video doesn't have ${n} strong moments, return fewer — quality over quantity. Sort by score, best first.${
    hint ? `\n\nExtra instructions from the editor: ${hint}` : ''
  }${existingText}

<transcript>
${transcript}
</transcript>`;

  let response;
  try {
    const model = settings.claudeModel || 'claude-opus-5-5';
    // Серверный фолбэк при отказе модели есть у Opus/Sonnet 5.5, но не у Haiku.
    const fallback = model.startsWith('claude-haiku')
      ? {}
      : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
    response = await client.beta.messages.parse({
      model,
      max_tokens: 16000,
      ...fallback,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high', format: betaZodOutputFormat(ClipsSchema) },
      system: systemPrompt(),
      messages: [{ role: 'user', content: userText }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Неверный API-ключ Anthropic. Проверьте его в Настройках.');
    if (e instanceof Anthropic.PermissionDeniedError) throw new Error('У ключа нет доступа к модели: ' + e.message);
    if (e instanceof Anthropic.RateLimitError) throw new Error('Превышен лимит запросов к Claude. Попробуйте через минуту.');
    if (e instanceof Anthropic.BadRequestError) throw new Error('Claude отклонил запрос: ' + e.message);
    if (e instanceof Anthropic.APIConnectionError) throw new Error('Нет соединения с api.anthropic.com. Проверьте интернет.');
    if (e instanceof Anthropic.APIError) throw new Error(`Ошибка Claude API (${e.status}): ${e.message}`);
    throw e;
  }
  if (response.stop_reason === 'refusal') {
    throw new Error('Claude отказался обрабатывать это видео' + (response.stop_details?.explanation ? ': ' + response.stop_details.explanation : ''));
  }
  if (response.stop_reason === 'max_tokens') throw new Error('Ответ ИИ обрезан. Попробуйте запросить меньше клипов.');
  const parsed = response.parsed_output;
  if (!parsed) throw new Error('ИИ вернул ответ в неожиданном формате. Попробуйте ещё раз.');

  const clips = [];
  for (const c of parsed.clips) {
    const snapped = snap(c.start, c.end, words, project.duration);
    if (!snapped) continue;
    clips.push({
      id: Math.random().toString(36).slice(2, 10),
      start: snapped.start,
      end: snapped.end,
      title: c.title.trim(),
      caption: c.caption.trim(),
      hashtags: c.hashtags.map((h) => h.replace(/^#/, '').trim()).filter(Boolean),
      score: Math.round(Math.max(1, Math.min(100, c.score))),
      reason: c.reason,
      mode: 'crop',
      cropX: 0.5,
      cropY: 0.5,
      zoom: 1,
      showTitle: true,
      selected: true,
    });
  }
  clips.sort((a, b) => b.score - a.score);
  return append ? [...existing, ...clips] : clips;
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

module.exports = { findClips, buildSegments };
