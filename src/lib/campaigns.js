// Кампании: правила рекламодателя + баннер. Проект привязывается к кампании, и тогда ИИ режет клипы
// по её правилам, а экспорт вставляет её баннер туда и тогда, где этого требуют правила.
// Хранятся в userData/campaigns/<id>/: campaign.json, копия файла правил и копия баннера
// (оригиналы можно удалить или переместить — программа работает с копиями).
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { t: tr } = require('../shared/i18n');
const { bins, run } = require('./tools');

const root = () => path.join(app.getPath('userData'), 'campaigns');
const dirOf = (id) => path.join(root(), String(id).replace(/[^a-z0-9]/gi, ''));
const fileOf = (id) => path.join(dirOf(id), 'campaign.json');

const RULE_EXT = ['pdf', 'txt', 'md', 'rtf', 'rtfd', 'doc', 'docx', 'odt', 'html', 'htm', 'webarchive'];
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
const VIDEO_EXT = ['mp4', 'mov', 'webm', 'm4v'];
const MAX_RULES_CHARS = 60000;

function list() {
  if (!fs.existsSync(root())) return [];
  const out = [];
  for (const name of fs.readdirSync(root())) {
    const c = get(name);
    if (c) out.push(c);
  }
  return out.sort((a, b) => (b.created || 0) - (a.created || 0));
}

function get(id) {
  if (!id) return null;
  try {
    const c = JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
    if (c.banner && c.banner.file) c.banner.path = path.join(dirOf(id), c.banner.file);
    if (c.banner) c.banner.previewPath = c.banner.preview ? path.join(dirOf(id), c.banner.preview) : c.banner.path;
    if (c.rules && c.rules.file) c.rules.path = path.join(dirOf(id), c.rules.file);
    return c;
  } catch {
    return null;
  }
}

function save(c) {
  fs.mkdirSync(dirOf(c.id), { recursive: true });
  const copy = { ...c, banner: c.banner ? { ...c.banner } : null, rules: c.rules ? { ...c.rules } : null };
  if (copy.banner) {
    delete copy.banner.path;
    delete copy.banner.previewPath;
  }
  if (copy.rules) delete copy.rules.path;
  copy.updated = Date.now();
  fs.writeFileSync(fileOf(c.id), JSON.stringify(copy, null, 1));
  return get(c.id);
}

function create(name) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  return save({ id, name: String(name || '').trim().slice(0, 60) || tr('Новая кампания'), created: Date.now(), rules: null, banner: null, checklist: null, approved: false });
}

function update(id, patch) {
  const c = get(id);
  if (!c) throw new Error(tr('Кампания не найдена'));
  const next = { ...c };
  if ('name' in patch) next.name = String(patch.name || '').trim().slice(0, 60) || c.name;
  if ('checklist' in patch) next.checklist = patch.checklist;
  if ('approved' in patch) next.approved = Boolean(patch.approved);
  if ('rulesText' in patch) {
    // текст правил вставили руками — он заменяет файл
    const text = String(patch.rulesText || '').slice(0, MAX_RULES_CHARS);
    if ((c.rules && c.rules.text) !== text) {
      next.rules = { ...(c.rules && !c.rules.file ? c.rules : {}), file: null, name: null, text };
      next.approved = false;
    }
  }
  return save(next);
}

function remove(id) {
  fs.rmSync(dirOf(id), { recursive: true, force: true });
}

// Текст из файла правил: PDF — через PDFKit (bin/pdftext), Word/RTF/HTML — через системный textutil.
async function extractText(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (ext === 'txt' || ext === 'md') return fs.readFileSync(file, 'utf8');
  if (ext === 'pdf') {
    const helper = app.isPackaged ? path.join(process.resourcesPath, 'bin', 'pdftext') : path.join(__dirname, '..', '..', 'bin', 'pdftext');
    const r = await run(helper, [file], { allowFail: true });
    return r.stdout;
  }
  const r = await run('/usr/bin/textutil', ['-convert', 'txt', '-stdout', file], { allowFail: true });
  return r.stdout;
}

async function setRulesFile(id, file) {
  const c = get(id);
  if (!c) throw new Error(tr('Кампания не найдена'));
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!RULE_EXT.includes(ext)) throw new Error(tr('Этот формат правил не поддерживается. Подойдут PDF, Word, RTF, TXT или вставьте текст.'));
  const text = String(await extractText(file)).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length < 20) throw new Error(tr('Не удалось прочитать текст из файла (возможно, это скан-картинка). Вставьте текст правил вручную.'));
  for (const f of fs.readdirSync(dirOf(id))) if (f.startsWith('rules.')) fs.rmSync(path.join(dirOf(id), f), { force: true });
  const stored = 'rules.' + ext;
  fs.copyFileSync(file, path.join(dirOf(id), stored));
  return save({ ...c, rules: { file: stored, name: path.basename(file), text: text.slice(0, MAX_RULES_CHARS), cut: text.length > MAX_RULES_CHARS }, approved: false });
}

async function probeBanner(file) {
  const { ffprobe } = bins();
  const r = await run(
    ffprobe,
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name,pix_fmt:stream_tags=alpha_mode:format=duration', '-of', 'json', file],
    { allowFail: true }
  );
  try {
    const j = JSON.parse(r.stdout);
    const s = (j.streams || [])[0] || {};
    const codec = s.codec_name || '';
    // прозрачность: у WEBM — метка alpha_mode, у ProRes 4444 / PNG / GIF — формат пикселей с «a»
    const alpha = (s.tags && String(s.tags.alpha_mode) === '1') || /^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(s.pix_fmt || '') || codec === 'gif';
    return { w: Number(s.width) || 0, h: Number(s.height) || 0, duration: Number(j.format && j.format.duration) || 0, codec, alpha };
  } catch {
    return { w: 0, h: 0, duration: 0, codec: '', alpha: false };
  }
}

async function setBannerFile(id, file) {
  const c = get(id);
  if (!c) throw new Error(tr('Кампания не найдена'));
  const ext = path.extname(file).slice(1).toLowerCase();
  const kind = IMAGE_EXT.includes(ext) ? (ext === 'gif' ? 'gif' : 'image') : VIDEO_EXT.includes(ext) ? 'video' : null;
  if (!kind) throw new Error(tr('Баннер должен быть картинкой (PNG, JPG, WEBP, GIF) или видео (MP4, MOV, WEBM).'));
  const info = await probeBanner(file);
  if (!info.w || !info.h) throw new Error(tr('Не удалось прочитать размер баннера — файл повреждён?'));
  for (const f of fs.readdirSync(dirOf(id))) if (f.startsWith('banner.')) fs.rmSync(path.join(dirOf(id), f), { force: true });
  const stored = 'banner.' + ext;
  fs.copyFileSync(file, path.join(dirOf(id), stored));
  // Превью в программе (Chromium) не играет ProRes/HEVC с прозрачностью — для него делаем лёгкую копию WEBM
  // с сохранением прозрачности. В экспорт идёт оригинал.
  let preview = null;
  if (kind === 'video' && !['h264', 'vp8', 'vp9', 'av1'].includes(info.codec)) {
    preview = 'banner.preview.webm';
    const { ffmpeg } = bins();
    const scale = info.w > 960 ? ['-vf', 'scale=960:-2'] : [];
    await run(ffmpeg, ['-y', '-hide_banner', '-nostats', '-i', file, '-an', ...scale, '-c:v', 'libvpx-vp9', '-pix_fmt', info.alpha ? 'yuva420p' : 'yuv420p', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '2M', path.join(dirOf(id), preview)], {
      allowFail: true,
    });
    if (!fs.existsSync(path.join(dirOf(id), preview))) preview = null;
  }
  return save({
    ...c,
    banner: { file: stored, preview, name: path.basename(file), kind, w: info.w, h: info.h, duration: kind === 'image' ? 0 : info.duration, codec: info.codec, alpha: info.alpha },
  });
}

// Кампания проекта (если привязана и существует)
const forProject = (project) => (project && project.campaign ? get(project.campaign) : null);

module.exports = { list, get, create, update, remove, setRulesFile, setBannerFile, forProject, RULE_EXT, IMAGE_EXT, VIDEO_EXT };
