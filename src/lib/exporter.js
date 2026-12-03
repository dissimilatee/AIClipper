// Рендер вертикального клипа 1080×1920 через ffmpeg.
// Субтитры и заголовок приходят из renderer готовыми прозрачными PNG-кадрами
// (в Homebrew-сборке ffmpeg нет libass/drawtext), и накладываются через overlay.
const fs = require('fs');
const { t: tr } = require('../shared/i18n');
const os = require('os');
const path = require('path');
const { bins, run } = require('./tools');
const Layout = require('../shared/layout');
const Cuts = require('../shared/cuts');
const ClipCaption = require('../shared/caption');
const campaigns = require('./campaigns');

// Папка с готовыми клипами: «Клипы». Старые проекты, где клипы уже лежат в «Клипы <ник>», продолжают писать туда.
function nickOf(handle) {
  return String(handle || '').trim().replace(/^@+/, '').replace(/[\\/:*?"<>|]/g, '').trim();
}
function clipsDir(project) {
  const nick = nickOf(project.style && project.style.handle);
  const old = nick ? path.join(project.dir, `${tr('Клипы')} ${nick}`) : null;
  return old && fs.existsSync(old) ? old : path.join(project.dir, tr('Клипы'));
}
const clipFileName = (index) => `clip_${String(index + 1).padStart(2, '0')}.mp4`;

function safeName(s) {
  return (
    String(s || 'clip')
      .replace(/[\\/:*?"<>|#%&{}$!'@`=+\n\r\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 50) || 'clip'
  );
}

// Граф видео для режима кадрирования. tmp — папка для вспомогательных файлов (sendcmd).
// fillerIn — номер входа ffmpeg с фоновым видео («Игра снизу»), если оно есть.
function videoGraph(project, clip, tmp, duration, fps, vin = '[0:v]', tl = null, fillerIn = null) {
  const L = Layout.compute(project.width, project.height, clip, 0);
  if (!L.fill || fillerIn == null) return podGraph(project, clip, tmp, duration, fps, vin, tl, Layout.OUT_H, '[base]');
  // подкаст — в верхнюю полосу, фоновое видео заполняет нижнюю целиком (лишнее обрезается), без звука
  const W = Layout.OUT_W;
  const fh = L.fill.h;
  return [
    podGraph(project, clip, tmp, duration, fps, vin, tl, L.podH, '[pod]'),
    `[${fillerIn}:v]scale=${W}:${fh}:force_original_aspect_ratio=increase,crop=${W}:${fh},fps=${fps},setsar=1,setpts=PTS-STARTPTS[fil]`,
    `[pod][fil]vstack=inputs=2:shortest=1,setsar=1[base]`,
  ].join(';');
}

// Кадр подкаста (или всего клипа без «игры»): W×PH, на выходе метка out.
function podGraph(project, clip, tmp, duration, fps, vin, tl, PH, out) {
  const { OUT_W: W, OUT_H: H } = Layout;
  const L = Layout.compute(project.width, project.height, clip, 0);
  const srcRel = (t) => (tl ? tl.toSrc(t) - clip.start : t);
  if (L.mode === 'split') {
    const half = H / 2;
    const c = (r) => `crop=${r.sw}:${r.sh}:${r.sx}:${r.sy},scale=${W}:${half}:flags=lanczos`;
    return `${vin}split=2[a][b];[a]${c(L.top)}[ta];[b]${c(L.bottom)}[tb];[ta][tb]vstack=inputs=2,setsar=1[base]`;
  }
  if (L.mode === 'stream') {
    // вебка — окно исходника на свою полосу; игра — масштабированный кадр поверх своей размытой копии
    const { cam, game, ch, gh } = L;
    const v = game.vis;
    const ev = (n) => Math.max(2, Math.round(n / 2) * 2);
    const camG = `[sa]crop=${cam.sw}:${cam.sh}:${cam.sx}:${cam.sy},scale=${W}:${ch}:flags=lanczos,setsar=1[cam]`;
    const gameFg = `[sc]crop=${v.sw}:${v.sh}:${v.sx}:${v.sy},scale=${v.w}:${v.h}:flags=lanczos,setsar=1[gfg]`;
    const parts = [];
    if (game.covered) {
      parts.push(`${vin}split=2[sa][sc]`, camG, gameFg.replace('[gfg]', '[game]'));
    } else {
      parts.push(
        `${vin}split=3[sa][sb][sc]`,
        camG,
        `[sb]scale=${ev(W / 6)}:${ev(gh / 6)}:force_original_aspect_ratio=increase,crop=${ev(W / 6)}:${ev(gh / 6)},gblur=sigma=8,scale=${W}:${gh},eq=brightness=-0.1:saturation=1.15,setsar=1[gbg]`,
        gameFg,
        `[gbg][gfg]overlay=x=${v.x}:y=${v.y}[game]`
      );
    }
    parts.push(L.camTop ? `[cam][game]vstack=inputs=2,setsar=1[base]` : `[game][cam]vstack=inputs=2,setsar=1[base]`);
    return parts.join(';');
  }
  if (L.mode === 'crop' && clip.mode === 'track' && clip.track && clip.track.length > 1) {
    // Окно двигается: на каждый кадр отправляем crop новые x/y (sendcmd).
    const lines = [];
    const step = 1 / fps;
    for (let t = 0; t <= duration + step; t += step) {
      const r = Layout.compute(project.width, project.height, clip, srcRel(t));
      lines.push(`${t.toFixed(4)} crop@trk x ${r.sx}, crop@trk y ${r.sy};`);
    }
    fs.writeFileSync(path.join(tmp, 'track.txt'), lines.join('\n'));
    return `${vin}sendcmd=f=track.txt,crop@trk=${L.sw}:${L.sh}:${L.sx}:${L.sy},scale=${W}:${PH}:flags=lanczos,setsar=1${out}`;
  }
  if (L.mode === 'crop') {
    return `${vin}crop=${L.sw}:${L.sh}:${L.sx}:${L.sy},scale=${W}:${PH}:flags=lanczos,setsar=1${out}`;
  }
  const ev = (n) => Math.max(2, Math.round(n / 2) * 2);
  const bw = ev(W / 6);
  const bh = ev(PH / 6);
  return [
    `${vin}split=2[a][b]`,
    // фон: уменьшаем, размываем и увеличиваем обратно — быстро и мягко
    `[a]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},gblur=sigma=8,scale=${W}:${PH},eq=brightness=-0.07:saturation=1.15[bg]`,
    `[b]scale=${L.fw}:${L.fh}:flags=lanczos[fg]`,
    `[bg][fg]overlay=x=${L.fx}:y=${L.fy},setsar=1${out}`,
  ].join(';');
}

async function mediaDuration(file) {
  const r = await run(bins().ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { allowFail: true });
  return Number(String(r.stdout).trim()) || 0;
}

async function encode(args, key, total, onProgress, cwd) {
  await run(bins().ffmpeg, args, {
    key,
    cwd,
    onStdout: (s) => {
      const m = s.match(/out_time_us=(\d+)/g);
      if (m) {
        const sec = Number(m[m.length - 1].split('=')[1]) / 1e6;
        onProgress(Math.max(0, Math.min(99, (sec / total) * 100)));
      }
    },
  });
}

// Склейка оставленных кусков (джамп-каты): trim/atrim по каждому куску и concat.
// Короткие фейды звука на стыках убирают щелчки.
// Хук берётся из отдельного входа 1 (тот же исходник с -ss на начало хука): если резать его из
// входа 0, ffmpeg держал бы в памяти все кадры до пика — гигабайты на 1080p.
function concatGraph(tl, clipStart, hasAudio) {
  const groups = [
    { segs: tl.hookSegs || [], input: 1, base: tl.hookSegs && tl.hookSegs.length ? tl.hookSegs[0][0] : 0, tag: 'h' },
    { segs: tl.bodySegs || tl.segs, input: 0, base: clipStart, tag: 'b' },
  ].filter((g) => g.segs.length);
  const parts = [];
  let pairs = '';
  let n = 0;
  for (const g of groups) {
    const k = g.segs.length;
    parts.push(`[${g.input}:v]split=${k}${g.segs.map((_, i) => `[vs${g.tag}${i}]`).join('')}`);
    if (hasAudio) parts.push(`[${g.input}:a]asplit=${k}${g.segs.map((_, i) => `[as${g.tag}${i}]`).join('')}`);
    g.segs.forEach(([a, b], i) => {
      const s = (a - g.base).toFixed(3);
      const e = (b - g.base).toFixed(3);
      const len = b - a;
      const id = `${g.tag}${i}`;
      parts.push(`[vs${id}]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[v${id}]`);
      if (hasAudio) {
        const f = Math.min(0.015, len / 4).toFixed(3);
        parts.push(`[as${id}]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS,afade=t=in:d=${f},afade=t=out:st=${(len - f).toFixed(3)}:d=${f}[a${id}]`);
        pairs += `[v${id}][a${id}]`;
      } else pairs += `[v${id}]`;
      n++;
    });
  }
  parts.push(`${pairs}concat=n=${n}:v=1:a=${hasAudio ? 1 : 0}[vcat]${hasAudio ? '[acat]' : ''}`);
  return parts.join(';');
}

// banner: { path, kind: image|gif|video, w, h, cfg } — баннер кампании (см. campaigns.js), поверх всего кадра
async function exportClip({ project, clip, index, frames, settings, key, words, peaks, banner }, onProgress) {
  const { ffmpeg } = bins();
  if (!ffmpeg) throw new Error(tr('Не найден ffmpeg. Установите: brew install ffmpeg'));
  const exportsDir = clipsDir(project);
  fs.mkdirSync(exportsDir, { recursive: true });
  const outPath = path.join(exportsDir, clipFileName(index));
  const span = clip.end - clip.start;
  const tl = Cuts.timeline(clip, words || []);
  const jump = tl.segs.length > 1 || Math.abs(tl.duration - span) > 0.05;
  // хук из пика — отдельный вход 1 (см. concatGraph); остальные входы сдвигаются на один
  const hookIn = tl.hookSegs && tl.hookSegs.length ? 1 : 0;
  const duration = tl.duration;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipping-'));
  try {
    // Кадры оверлея → список для concat-демуксера с длительностями
    let hasOverlay = false;
    if (frames && frames.length) {
      hasOverlay = true;
      const lines = ['ffconcat version 1.0'];
      frames.forEach((f, i) => {
        const name = `f${String(i).padStart(5, '0')}.png`;
        fs.writeFileSync(path.join(tmp, name), Buffer.from(f.png));
        lines.push(`file '${name}'`, `duration ${Math.max(0.001, f.dur).toFixed(3)}`);
      });
      lines.push(`file 'f${String(frames.length - 1).padStart(5, '0')}.png'`);
      fs.writeFileSync(path.join(tmp, 'overlay.txt'), lines.join('\n'));
    }

    const fps = 30; // «Стиль клипа»: 1080×1920, 30 к/с, H.264, AAC
    // «Игра снизу»: фоновое видео из настроек, по кругу, с места, своего для каждого клипа
    let filler = null;
    if (Layout.compute(project.width, project.height, clip, 0).fill) {
      const fp = settings.fillerPath;
      if (!fp || !fs.existsSync(fp)) throw new Error(tr('Не выбрано видео для «Игры снизу» (или файл удалён). Выберите его в «Кадрировании».'));
      const fd = await mediaDuration(fp);
      filler = { path: fp, index: 1 + hookIn + (hasOverlay ? 1 : 0), offset: Layout.fillerOffset(clip, fd, duration) };
    }
    let graph;
    let aLab = null; // звук клипа в графе (до выравнивания громкости)
    if (jump) {
      graph = concatGraph(tl, clip.start, project.hasAudio) + ';' + videoGraph(project, clip, tmp, duration, fps, '[vcat]', tl, filler && filler.index);
      if (project.hasAudio) aLab = '[acat]';
    } else {
      graph = videoGraph(project, clip, tmp, duration, fps, '[0:v]', null, filler && filler.index);
      if (project.hasAudio) {
        graph += ';[0:a]asetpts=PTS-STARTPTS[a0]';
        aLab = '[a0]';
      }
    }
    // баннер кампании — самым верхним слоем, чтобы его ничего не перекрывало
    const hasBannerFile = Boolean(banner && banner.path && fs.existsSync(banner.path));
    const box = hasBannerFile && Layout.bannerBox(banner.cfg, banner.w, banner.h);
    // видеобаннер «Пауза»: клип замирает, баннер играет целиком со звуком, потом клип продолжается
    const inserts = box ? Layout.bannerInserts(banner.cfg, banner, duration) : [];
    // окна показа баннера в ГОТОВОМ ролике: при «Паузе» — каждая вставка, иначе — одно окно поверх видео
    const wins = box ? (inserts.length ? inserts.map((x) => [x.outAt, x.outAt + x.len]) : [Layout.bannerWindow(banner.cfg, duration)].filter(Boolean)) : [];
    const withBanner = Boolean(box && wins.length);
    const total = duration + inserts.reduce((n, x) => n + x.len, 0);
    const vEnd = withBanner ? '[pre]' : '[v]';
    graph += ';[base]format=yuv420p[b0]';
    let vCur = '[b0]';
    // куски клипа между вставками: [0,T1], [T1,T2] … [Tk,D]; после каждого куска (кроме последнего) кадр
    // замирает на длину баннера. Пустой кусок (вставка на 0 с) — замирание переносится в начало следующего.
    const pieces = [];
    if (inserts.length) {
      const cuts = [0, ...inserts.map((x) => x.at), duration];
      let carry = 0;
      for (let i = 0; i + 1 < cuts.length; i++) {
        const a = cuts[i];
        const b = cuts[i + 1];
        const padAfter = i < inserts.length ? inserts[i].len : 0;
        if (b - a < 0.04) {
          if (i < inserts.length) carry += padAfter;
          continue;
        }
        pieces.push({ a, b, before: carry, after: padAfter });
        carry = 0;
      }
      // всё съели вставки в самом конце — замирание после последнего непустого куска
      if (carry && pieces.length) pieces[pieces.length - 1].after += carry;
    }
    if (pieces.length) {
      const n = pieces.length;
      graph += `;${vCur}split=${n}${pieces.map((_, i) => `[vs${i}]`).join('')}`;
      pieces.forEach((pc, i) => {
        const pads = [pc.before ? `tpad=start_mode=clone:start_duration=${pc.before.toFixed(3)}` : '', pc.after ? `tpad=stop_mode=clone:stop_duration=${pc.after.toFixed(3)}` : '']
          .filter(Boolean)
          .join(',');
        graph += `;[vs${i}]trim=start=${pc.a.toFixed(3)}:end=${pc.b.toFixed(3)},setpts=PTS-STARTPTS${pads ? ',' + pads : ''}[vp${i}]`;
      });
      graph += `;${pieces.map((_, i) => `[vp${i}]`).join('')}concat=n=${n}:v=1:a=0[bfz]`;
      vCur = '[bfz]';
    }
    // субтитры (кадры оверлея уже с пустым местом на время баннера — см. renderer)
    if (hasOverlay) graph += `;[${1 + hookIn}:v]format=yuva420p,setpts=PTS-STARTPTS[ov];${vCur}[ov]overlay=0:0:eof_action=pass:format=yuv420${vEnd}`;
    else graph += `;${vCur}null${vEnd}`;
    const inputs = (hwDecode) => {
      const hw = hwDecode ? ['-hwaccel', 'videotoolbox'] : [];
      const a = ['-y', '-hide_banner', '-nostats', ...hw, '-ss', clip.start.toFixed(3), '-t', span.toFixed(3), '-i', project.sourcePath];
      if (hookIn) {
        const h0 = tl.hookSegs[0][0];
        const h1 = tl.hookSegs[tl.hookSegs.length - 1][1];
        a.push(...hw, '-ss', h0.toFixed(3), '-t', (h1 - h0 + 0.1).toFixed(3), '-i', project.sourcePath);
      }
      if (hasOverlay) a.push('-f', 'concat', '-safe', '0', '-i', path.join(tmp, 'overlay.txt'));
      if (filler) a.push('-stream_loop', '-1', ...hw, '-ss', filler.offset.toFixed(3), '-i', filler.path);
      // баннер: картинка — один кадр по кругу, GIF и видео — по кругу (в режиме «Пауза» видео — один раз)
      if (withBanner) {
        if (banner.kind === 'image') a.push('-loop', '1', '-framerate', String(fps), '-i', banner.path);
        else if (banner.kind === 'gif') a.push('-ignore_loop', '0', '-i', banner.path);
        else {
          // WEBM с прозрачностью: встроенный декодер VP8/VP9 теряет альфа-канал — нужен libvpx
          const dec = banner.alpha && banner.codec === 'vp9' ? ['-c:v', 'libvpx-vp9'] : banner.alpha && banner.codec === 'vp8' ? ['-c:v', 'libvpx'] : [];
          if (inserts.length) for (let k = 0; k < inserts.length; k++) a.push(...dec, '-i', banner.path);
          else a.push('-stream_loop', '-1', ...dec, '-i', banner.path);
        }
      }
      return a;
    };
    const bannerIndex = 1 + hookIn + (hasOverlay ? 1 : 0) + (filler ? 1 : 0);
    if (withBanner) {
      // зелёный фон баннера (хромакей) вырезается
      const ck = banner.chroma && banner.chroma.on ? `chromakey=${banner.chroma.color || '0x00FF00'}:${Number(banner.chroma.similarity) || 0.22}:${Number(banner.chroma.blend) || 0.08},` : '';
      const layers = inserts.length ? wins.map((w, k) => ({ idx: bannerIndex + k, w })) : [{ idx: bannerIndex, w: wins[0] }];
      let cur = '[pre]';
      layers.forEach((L, k) => {
        const outLab = k === layers.length - 1 ? '[vb]' : `[vbn${k}]`;
        graph +=
          `;[${L.idx}:v]${ck}scale=${box.w}:${box.h}:flags=lanczos,format=rgba,setpts=PTS-STARTPTS+${L.w[0].toFixed(3)}/TB[bn${k}]` +
          `;${cur}[bn${k}]overlay=${box.x}:${box.y}:enable='between(t,${L.w[0].toFixed(3)},${L.w[1].toFixed(3)})':eof_action=pass${outLab}`;
        cur = outLab;
      });
      graph += ';[vb]format=yuv420p[v]';
    }
    // звук: на время баннера звук клипа глушится, играет звук баннера
    if (inserts.length) {
      if (!aLab) {
        graph += `;aevalsrc=0:c=stereo:s=48000:d=${duration.toFixed(3)}[asil]`;
        aLab = '[asil]';
      }
      graph += `;${aLab}aresample=48000,aformat=channel_layouts=stereo[am]`;
      const n = pieces.length;
      graph += `;[am]asplit=${n}${pieces.map((_, i) => `[as${i}]`).join('')}`;
      pieces.forEach((pc, i) => {
        const pre = pc.before ? `,adelay=${Math.round(pc.before * 1000)}:all=1` : '';
        const post = pc.after ? `,apad=pad_dur=${pc.after.toFixed(3)}` : '';
        graph += `;[as${i}]atrim=start=${pc.a.toFixed(3)}:end=${pc.b.toFixed(3)},asetpts=PTS-STARTPTS${pre}${post}[ap${i}]`;
      });
      graph += `;${pieces.map((_, i) => `[ap${i}]`).join('')}concat=n=${n}:v=0:a=1[ains]`;
      aLab = '[ains]';
      if (banner.hasAudio) {
        inserts.forEach((x, k) => {
          graph += `;[${bannerIndex + k}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round(x.outAt * 1000)}:all=1[bna${k}]`;
        });
        graph += `;${aLab}${inserts.map((_, k) => `[bna${k}]`).join('')}amix=inputs=${inserts.length + 1}:duration=first:normalize=0[amix]`;
        aLab = '[amix]';
      }
    }
    let audioOut = null;
    if (aLab) {
      graph += settings.loudnorm ? `;${aLab}loudnorm=I=-14:TP=-1.5:LRA=11[aout]` : `;${aLab}anull[aout]`;
      audioOut = '[aout]';
    }
    const common = ['-filter_complex', graph, '-map', '[v]'];
    if (audioOut) common.push('-map', audioOut, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
    common.push('-r', String(fps), '-t', total.toFixed(3), '-movflags', '+faststart', '-progress', 'pipe:1');

    const hw = ['-c:v', 'h264_videotoolbox', '-b:v', '12M', '-maxrate', '16M', '-profile:v', 'high', '-allow_sw', '1'];
    const sw = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-profile:v', 'high'];
    // кодирует и декодирует медиаблок чипа; если не вышло — всё программно, как раньше
    try {
      await encode([...inputs(true), ...common, ...hw, outPath], key, total, onProgress, tmp);
    } catch (e) {
      if (e.cancelled) throw e;
      await encode([...inputs(false), ...common, ...sw, outPath], key, total, onProgress, tmp);
    }

    writeCaptions(project, exportsDir, path.basename(outPath), clip);
    onProgress(99);
    const check = await checkClip(outPath, { clip, tl, peaks, key });
    onProgress(100);
    return { path: outPath, check };
  } catch (e) {
    fs.rmSync(outPath, { force: true });
    throw e;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// «подписи.md»: для каждого клипа — хук, описание, 3–5 хэштегов и строка с текстом кампании.
// Вызывается при экспорте и при каждом сохранении проекта (syncCaptions), чтобы файл не отставал от правок.
function captionEntry(project, clip) {
  const p = ClipCaption.parts(clip, ClipCaption.campaignOpts(project.style, campaigns.forProject(project)));
  return {
    hook: p.hook,
    tags: p.tags.join(' '),
    campaign: p.campaign || tr('[текст кампании]'),
    caption: p.desc,
  };
}
function writeCaptions(project, dir, file, clip) {
  writeCaptionsMany(dir, { [file]: captionEntry(project, clip) });
}
function writeCaptionsMany(dir, entries) {
  const store = path.join(dir, '.captions.json');
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(store, 'utf8'));
  } catch {}
  const before = JSON.stringify(all);
  Object.assign(all, entries);
  const json = JSON.stringify(all, null, 1);
  if (JSON.stringify(all) === before && fs.existsSync(path.join(dir, tr('подписи') + '.md'))) return; // ничего не поменялось
  fs.writeFileSync(store, json);
  const md = [`# ${tr('Подписи')}`, ''];
  for (const f of Object.keys(all).sort()) {
    const e = all[f];
    md.push(`## ${f}`, '', e.hook, ...(e.caption ? [e.caption] : []), e.tags, e.campaign, '');
  }
  fs.writeFileSync(path.join(dir, tr('подписи') + '.md'), md.join('\n'));
}
// Все экспортированные клипы проекта: подписи в файлах = подписи в программе
function syncCaptions(project) {
  const byDir = {};
  for (const c of project.clips || []) {
    if (!c.exportedPath || !fs.existsSync(c.exportedPath)) continue;
    const dir = path.dirname(c.exportedPath);
    (byDir[dir] = byDir[dir] || {})[path.basename(c.exportedPath)] = captionEntry(project, c);
  }
  for (const [dir, entries] of Object.entries(byDir)) {
    try {
      writeCaptionsMany(dir, entries);
    } catch {}
  }
}

// Самопроверка готового клипа («Порядок монтажа», шаг 10): чёрные кадры, звук, тихое начало.
async function checkClip(file, { clip, tl, peaks, key }) {
  const issues = [];
  const { ffmpeg, ffprobe } = bins();
  try {
    const pr = await run(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', file], { allowFail: true });
    const st = JSON.parse(pr.stdout || '{}').streams || [];
    const v = st.find((x) => x.codec_type === 'video');
    const a = st.find((x) => x.codec_type === 'audio');
    if (!a) issues.push(tr('нет звука'));
    else if (v && Number(a.duration) < Number(v.duration) - 0.2) issues.push(tr('звук короче видео на {s} с', { s: (Number(v.duration) - Number(a.duration)).toFixed(1) }));
  } catch {}
  try {
    const r = await run(ffmpeg, ['-hide_banner', '-nostats', '-hwaccel', 'videotoolbox', '-i', file, '-vf', 'blackdetect=d=0.1:pic_th=0.95:pix_th=0.06', '-an', '-f', 'null', '-'], { key, allowFail: true, onStderr: () => {} });
    const blacks = [...String(r.stderr).matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    for (const [a, b] of blacks.slice(0, 3)) issues.push(tr('чёрные кадры {a}–{b} с', { a: a.toFixed(1), b: b.toFixed(1) }));
  } catch (e) {
    if (e.cancelled) throw e;
  }
  // первая секунда должна быть на пике: сравниваем громкость первой секунды с громкостью клипа
  if (peaks && peaks.length && tl) {
    const lvAt = (src) => {
      const i = Math.floor(src * 50);
      let m = 0;
      for (let j = i; j < i + 25 && j < peaks.length; j++) m = Math.max(m, peaks[j]);
      return (m / 255) * 50 - 50;
    };
    const levels = [];
    for (let t = 0; t < tl.duration; t += 0.5) levels.push(lvAt(tl.toSrc(t)));
    if (levels.length > 6) {
      const sorted = [...levels].sort((a, b) => a - b);
      const p75 = sorted[Math.floor(sorted.length * 0.75)];
      const head = Math.max(levels[0], levels[1]);
      if (head < p75 - 6) issues.push(tr('начало тише остального клипа на {db} dB — возможно, подводка вместо пика', { db: Math.round(p75 - head) }));
    }
  }
  return { issues };
}

module.exports = { exportClip, clipsDir, clipFileName, nickOf, syncCaptions };
