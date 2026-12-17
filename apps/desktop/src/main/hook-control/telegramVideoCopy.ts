import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { TELEGRAM_UPLOAD_LIMIT } from '@cindy/slack-hook-protocol';
import { findFfmpegBinary } from '../device-link/videoCompatCacheCore.js';

const run = promisify(execFile);

export async function withTelegramVideoCopy(
  source: string, upload: (file: string) => Promise<string>, signal?: AbortSignal,
): Promise<string | null> {
  const binary = await findFfmpegBinary();
  if (!binary && process.platform !== 'darwin') return null;
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy-tg-'));
  const copy = path.join(dir, 'copy.mp4');
  const options = { windowsHide: true, timeout: 180_000, signal };
  try {
    if (binary) {
      const done = await encodeMp4(binary, source, copy, options).catch(() => false);
      if (done) return await upload(copy);
    }
    if (process.platform !== 'darwin' || path.extname(source).toLowerCase() === '.webm') return null;
    for (const preset of ['Preset1920x1080', 'Preset1280x720', 'Preset640x480']) {
      signal?.throwIfAborted();
      await run('/usr/bin/avconvert', ['--source', source, '--preset', preset, '--output', copy, '--replace'], options);
      if ((await stat(copy)).size <= TELEGRAM_UPLOAD_LIMIT) return await upload(copy);
    }
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function encodeMp4(
  binary: string, source: string, copy: string,
  options: { windowsHide: boolean; timeout: number; signal?: AbortSignal },
): Promise<boolean> {
  const input = ['-nostdin', '-hide_banner', '-protocol_whitelist', 'file', '-f',
    path.extname(source).toLowerCase() === '.webm' ? 'matroska,webm' : 'mov', '-i', source];
  const probe = await run(binary, [...input, '-t', '0', '-f', 'null', '-'], options);
  const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(probe.stderr);
  if (!duration) return false;
  const seconds = Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]);
  const bitrate = Math.floor(TELEGRAM_UPLOAD_LIMIT * 8 * 0.92 / seconds) - 96_000;
  if (!(seconds > 0 && bitrate > 0)) return false;
  await run(binary, [...input, '-loglevel', 'error', '-map', '0:v:0', '-map', '0:a:0?',
      '-map_metadata', '-1', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-b:v', String(bitrate),
      '-c:a', 'aac', '-b:a', '96000', '-movflags', '+faststart', copy], options);
  return (await stat(copy)).size <= TELEGRAM_UPLOAD_LIMIT;
}
