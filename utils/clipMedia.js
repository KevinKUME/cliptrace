const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { findYtDlp } = require('./webSearch');

const MAX_DURATION_S = parseInt(process.env.CLIP_MAX_DURATION_S || '90', 10);
const MAX_MB = parseInt(process.env.CLIP_MAX_MB || '18', 10);

function findBinary(name) {
  const envName = name.toUpperCase() + '_PATH';
  if (process.env[envName] && fs.existsSync(process.env[envName])) return process.env[envName];
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const bundled = path.join(__dirname, '..', 'bin', exe);
  if (fs.existsSync(bundled)) return bundled;
  return exe;
}

function run(bin, args, timeoutMs, maxBuffer = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '').slice(0, 500);
        return reject(err);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function isClipSupported(url) {
  return /tiktok\.com|youtube\.com|youtu\.be|twitter\.com|x\.com|instagram\.com|vimeo\.com|facebook\.com|fb\.watch|reddit\.com|redd\.it|dailymotion\.com|streamable\.com|twitch\.tv/i.test(url);
}

function cleanupClip(clip) {
  if (!clip || !clip.dir) return;
  try {
    fs.rmSync(clip.dir, { recursive: true, force: true });
  } catch (err) {
    console.warn('[clipMedia] cleanup failed:', err.message);
  }
}

async function probeDuration(filePath) {
  try {
    const { stdout } = await run(
      findBinary('ffprobe'),
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      15000
    );
    const value = parseFloat(String(stdout).trim());
    return Number.isFinite(value) ? value : null;
  } catch (err) {
    console.warn('[clipMedia] ffprobe failed:', err.message);
    return null;
  }
}

async function downloadClip(url, options = {}) {
  const maxDuration = options.maxDurationS || MAX_DURATION_S;
  const maxMB = options.maxMB || MAX_MB;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-clip-'));
  const output = path.join(dir, 'clip.%(ext)s');
  try {
    await run(
      findYtDlp(),
      [
        '--no-playlist', '--no-warnings', '--no-progress', '--no-part',
        '-f', 'mp4[height<=480]/best[height<=480]/best',
        '--max-filesize', `${maxMB}M`,
        '-o', output,
        url
      ],
      90000
    );
    const files = fs.readdirSync(dir).filter(f => f.startsWith('clip.') && !f.endsWith('.part'));
    if (!files.length) {
      cleanupClip({ dir });
      return null;
    }
    const filePath = path.join(dir, files[0]);
    const stat = fs.statSync(filePath);
    if (stat.size === 0 || stat.size > maxMB * 1024 * 1024 * 1.2) {
      cleanupClip({ dir });
      return null;
    }
    const duration = await probeDuration(filePath);
    if (duration && duration > maxDuration + 5) {
      cleanupClip({ dir });
      return null;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = ext === '.webm' ? 'video/webm' : ext === '.mov' ? 'video/quicktime' : 'video/mp4';
    return {
      dir,
      filePath,
      buffer: fs.readFileSync(filePath),
      mimeType,
      duration: duration || null,
      sizeBytes: stat.size
    };
  } catch (err) {
    console.warn('[clipMedia] download failed:', err.message, err.stderr || '');
    cleanupClip({ dir });
    return null;
  }
}

async function extractFramesAndAudio(clip, frameCount = 4) {
  const frames = [];
  const duration = clip.duration || 30;
  const ffmpeg = findBinary('ffmpeg');
  try {
    for (let i = 1; i <= frameCount; i++) {
      const t = Math.max(0.5, (duration * i) / (frameCount + 1));
      const framePath = path.join(clip.dir, `frame_${i}.jpg`);
      try {
        await run(
          ffmpeg,
          ['-y', '-ss', String(t), '-i', clip.filePath, '-frames:v', '1', '-q:v', '3', '-vf', 'scale=640:-2', framePath],
          20000
        );
        if (fs.existsSync(framePath)) {
          const buf = fs.readFileSync(framePath);
          if (buf.length > 0) frames.push({ data: buf.toString('base64'), mediaType: 'image/jpeg' });
        }
      } catch (err) {
        console.warn(`[clipMedia] frame ${i} failed:`, err.message);
      }
    }
  } catch (err) {
    console.warn('[clipMedia] frame extraction failed:', err.message);
  }

  let audioBuffer = null;
  try {
    const audioPath = path.join(clip.dir, 'audio.wav');
    await run(
      ffmpeg,
      ['-y', '-i', clip.filePath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', audioPath],
      30000
    );
    if (fs.existsSync(audioPath)) {
      const buf = fs.readFileSync(audioPath);
      if (buf.length > 44) audioBuffer = buf;
    }
  } catch (err) {
    console.warn('[clipMedia] audio extraction failed:', err.message);
  }

  return { frames, audioBuffer, duration: clip.duration || null };
}

module.exports = { downloadClip, extractFramesAndAudio, cleanupClip, isClipSupported, findBinary };
