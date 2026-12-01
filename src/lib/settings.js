// Настройки приложения: хранятся в userData/settings.json, API-ключ шифруется через Keychain (safeStorage).
const fs = require('fs');
const path = require('path');
const os = require('os');
const { app, safeStorage } = require('electron');

const DEFAULTS = {
  uiLanguage: 'auto', // auto (язык системы) | ru | uk | en
  aiProvider: 'subscription', // subscription (Claude Pro через Claude Code) | api | gemini (Antigravity CLI)
  aiFallbackGemini: false, // если Claude не подключён или кончился лимит — повторить запрос через Gemini
  geminiModel: '', // пусто — модель по умолчанию в agy
  aiTextLanguage: 'auto', // auto | ru | uk | en — язык заголовков и описаний от ИИ
  claudeModel: 'claude-opus-5-5',
  whisperModel: 'ggml-large-v3-turbo-q5_0.bin',
  language: 'auto',
  outputDir: path.join(os.homedir(), 'Movies', 'AIClipper'),
  clipCount: 10,
  minDuration: 20,
  maxDuration: 45,
  planTimes: '12:00, 16:00, 20:00', // план публикаций: время выкладки за день (3–5 клипов в день)
  rulesVersion: 1, // 1 — настройки по «Правилам клипа» (10 клипов, 20–45 с)
  loudnorm: true,
  checkUpdates: true,
  tourDone: false,
  customStyles: [], // свои шаблоны субтитров: [{ name, style }]
  profiles: [], // [{ id: 'p1'|'p2'|'p3', name }] — свои названия профилей
  activeProfile: 'p1',
  profilesCustom: false, // true — список профилей правили (добавляли/удаляли)
  planRandom: null, // случайное время: { from: '09:00', to: '23:00', gap: 2, max: 5 }
  cutMode: 'moments', // как резать новые видео: moments — лучшие моменты, whole — всё видео целиком
  activeCampaign: null, // кампания для новых видео (id из campaigns/)
  fillerPath: '', // «Игра снизу»: видео с геймплеем, которое подкладывается под подкаст
};

const file = () => path.join(app.getPath('userData'), 'settings.json');

function readRaw() {
  try {
    return JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    return {};
  }
}

function load() {
  const raw = readRaw();
  const s = { ...DEFAULTS, ...raw };
  // один раз переводим старые настройки на «Правила клипа»
  if (!raw.rulesVersion) {
    s.clipCount = 10;
    s.minDuration = 20;
    s.maxDuration = 45;
    s.rulesVersion = 1;
  }
  delete s.apiKeyEnc;
  delete s.apiKeyPlain;
  s.hasApiKey = Boolean(getApiKey());
  s.uiLang = resolveUiLang(s.uiLanguage);
  s.apiKeyFromEnv = !raw.apiKeyEnc && !raw.apiKeyPlain && Boolean(process.env.ANTHROPIC_API_KEY);
  return s;
}

function save(patch) {
  const raw = readRaw();
  const next = { ...raw };
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'apiKey') continue;
    if (k in DEFAULTS) next[k] = v;
  }
  next.rulesVersion = DEFAULTS.rulesVersion;
  if (typeof patch.apiKey === 'string') {
    delete next.apiKeyEnc;
    delete next.apiKeyPlain;
    const key = patch.apiKey.trim();
    if (key) {
      if (safeStorage.isEncryptionAvailable()) {
        next.apiKeyEnc = safeStorage.encryptString(key).toString('base64');
      } else {
        next.apiKeyPlain = key;
      }
    }
  }
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(next, null, 2));
  return load();
}

function resolveUiLang(v) {
  if (v === 'ru' || v === 'uk' || v === 'en') return v;
  const loc = (app.getLocale() || '').toLowerCase();
  if (loc.startsWith('uk')) return 'uk';
  if (loc.startsWith('ru') || loc.startsWith('be') || loc.startsWith('kk')) return 'ru';
  return 'en';
}

function getApiKey() {
  const raw = readRaw();
  if (raw.apiKeyEnc) {
    try {
      return safeStorage.decryptString(Buffer.from(raw.apiKeyEnc, 'base64'));
    } catch {
      return null;
    }
  }
  return raw.apiKeyPlain || process.env.ANTHROPIC_API_KEY || null;
}

module.exports = { load, save, getApiKey, DEFAULTS };
