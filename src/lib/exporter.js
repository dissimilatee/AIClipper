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
function videoGraph(project, clip, tmp, duration, fps, vin = '[0:v]', tl = null) {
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
    return `${vin}sendcmd=f=track.txt,crop@trk=${L.sw}:${L.sh}:${L.sx}:${L.sy},scale=${W}:${H}:flags=lanczos,setsar=1[base]`;
  }
  if (L.mode === 'crop') {
    return `${vin}crop=${L.sw}:${L.sh}:${L.sx}:${L.sy},scale=${W}:${H}:flags=lanczos,setsar=1[base]`;
  }
  return [
    `${vin}split=2[a][b]`,
    // фон: уменьшаем, размываем и увеличиваем обратно — быстро и мягко
    `[a]scale=${W / 6}:${H / 6}:force_original_aspect_ratio=increase,crop=${W / 6}:${H / 6},gblur=sigma=8,scale=${W}:${H},eq=brightness=-0.07:saturation=1.15[bg]`,
    `[b]scale=${L.fw}:${L.fh}:flags=lanczos[fg]`,
    `[bg][fg]overlay=x=${L.fx}:y=${L.fy},setsar=1[base]`,
  ].join(';');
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
function concatGraph(segs, clipStart, hasAudio) {
  const n = segs.length;
  const parts = [`[0:v]split=${n}${segs.map((_, i) => `[vs${i}]`).join('')}`];
  if (hasAudio) parts.push(`[0:a]asplit=${n}${segs.map((_, i) => `[as${i}]`).join('')}`);
  let pairs = '';
  segs.forEach(([a, b], i) => {
    const s = (a - clipStart).toFixed(3);
    const e = (b - clipStart).toFixed(3);
    const len = b - a;
    parts.push(`[vs${i}]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[v${i}]`);
    if (hasAudio) {
      const f = Math.min(0.015, len / 4).toFixed(3);
      parts.push(`[as${i}]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS,afade=t=in:d=${f},afade=t=out:st=${(len - f).toFixed(3)}:d=${f}[a${i}]`);
      pairs += `[v${i}][a${i}]`;
    } else pairs += `[v${i}]`;
  });
  parts.push(`${pairs}concat=n=${n}:v=1:a=${hasAudio ? 1 : 0}[vcat]${hasAudio ? '[acat]' : ''}`);
  return parts.join(';');
}

async function exportClip({ project, clip, index, frames, settings, key, words }, onProgress) {
  const { ffmpeg } = bins();
  if (!ffmpeg) throw new Error(tr('Не найден ffmpeg. Установите: brew install ffmpeg'));
  const exportsDir = path.join(project.dir, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });
  const base = `${String(index + 1).padStart(2, '0')} ${safeName(clip.title)}`;
  const outPath = path.join(exportsDir, base + '.mp4');
  const span = clip.end - clip.start;
  const tl = Cuts.timeline(clip, words || []);
  const jump = tl.segs.length > 1 || Math.abs(tl.duration - span) > 0.05;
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

    const fps = Math.min(60, Math.max(24, Math.round(project.fps || 30)));
    let graph;
    let audioOut = null;
    if (jump) {
      graph = concatGraph(tl.segs, clip.start, project.hasAudio) + ';' + videoGraph(project, clip, tmp, duration, fps, '[vcat]', tl);
      if (project.hasAudio) {
        graph += settings.loudnorm ? ';[acat]loudnorm=I=-14:TP=-1.5:LRA=11[aout]' : ';[acat]anull[aout]';
        audioOut = '[aout]';
      }
    } else {
      graph = videoGraph(project, clip, tmp, duration, fps);
    }
    if (hasOverlay) {
      graph += `;[1:v]format=yuva420p,setpts=PTS-STARTPTS[ov];[base]format=yuv420p[basey];[basey][ov]overlay=0:0:eof_action=pass:format=yuv420[v]`;
    } else {
      graph += `;[base]format=yuv420p[v]`;
    }
    const input = ['-y', '-hide_banner', '-nostats', '-ss', clip.start.toFixed(3), '-t', span.toFixed(3), '-i', project.sourcePath];
    if (hasOverlay) input.push('-f', 'concat', '-safe', '0', '-i', path.join(tmp, 'overlay.txt'));
    const common = ['-filter_complex', graph, '-map', '[v]'];
    if (project.hasAudio) {
      if (audioOut) common.push('-map', audioOut);
      else {
        common.push('-map', '0:a:0?');
        if (settings.loudnorm) common.push('-af', 'loudnorm=I=-14:TP=-1.5:LRA=11');
      }
      common.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
    }
    common.push('-r', String(fps), '-t', duration.toFixed(3), '-movflags', '+faststart', '-progress', 'pipe:1');

    const hw = ['-c:v', 'h264_videotoolbox', '-b:v', '12M', '-maxrate', '16M', '-profile:v', 'high', '-allow_sw', '1'];
    const sw = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-profile:v', 'high'];
    try {
      await encode([...input, ...common, ...hw, outPath], key, duration, onProgress, tmp);
    } catch (e) {
      if (e.cancelled) throw e;
      await encode([...input, ...common, ...sw, outPath], key, duration, onProgress, tmp);
    }

    const tags = (clip.hashtags || []).map((h) => '#' + h).join(' ');
    fs.writeFileSync(
      path.join(exportsDir, base + '.txt'),
      `${clip.title}\n\n${clip.caption || ''}\n\n${tags}\n`
    );
    onProgress(100);
    return outPath;
  } catch (e) {
    fs.rmSync(outPath, { force: true });
    throw e;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { exportClip };
