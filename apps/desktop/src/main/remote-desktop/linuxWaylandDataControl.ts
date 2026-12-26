import { app } from 'electron';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RemoteClipboardContent } from '@cindy/device-link';

import { CLIPBOARD_IMAGE_BYTES, CLIPBOARD_IMAGE_PIXELS } from './clipboardLimits';

const exec = promisify(execFile);

export const WL_PASTE_EXECUTABLE = '/usr/bin/wl-paste';
export const WL_COPY_EXECUTABLE = '/usr/bin/wl-copy';
const WL_COPY_TIMEOUT_MS = 2000;

export type WaylandDataControlErrorReason =
  | 'binary_missing'
  | 'build_failed'
  | 'protocol_unavailable'
  | 'display_connect_failed'
  | 'roundtrip_failed'
  | 'seat_unavailable'
  | 'selection_failed'
  | 'timeout'
  | 'spawn_error'
  | 'invalid_ready'
  | 'exited';

const ALLOWED_WRITER_STDERR_REASONS = new Set<WaylandDataControlErrorReason>([
  'protocol_unavailable',
  'display_connect_failed',
  'roundtrip_failed',
  'seat_unavailable',
  'selection_failed',
]);

const ALL_DATA_CONTROL_ERROR_REASONS = new Set<string>([
  'binary_missing',
  'build_failed',
  'protocol_unavailable',
  'display_connect_failed',
  'roundtrip_failed',
  'seat_unavailable',
  'selection_failed',
  'timeout',
  'spawn_error',
  'invalid_ready',
  'exited',
]);

function attachWaylandDataControlErrorReason(
  error: Error,
  reason: WaylandDataControlErrorReason,
): Error {
  return Object.assign(error, { reason });
}

export function getWaylandDataControlErrorReason(
  error: unknown,
): WaylandDataControlErrorReason | null {
  if (!error || typeof error !== 'object' || !('reason' in error)) return null;
  const candidate = (error as { reason?: unknown }).reason;
  if (typeof candidate !== 'string' || !ALL_DATA_CONTROL_ERROR_REASONS.has(candidate)) {
    return null;
  }
  return candidate as WaylandDataControlErrorReason;
}

function parseWriterStderrReason(stderrText: string): WaylandDataControlErrorReason | null {
  for (const rawLine of stderrText.split(/\r?\n/)) {
    const token = rawLine.trim();
    if (ALLOWED_WRITER_STDERR_REASONS.has(token as WaylandDataControlErrorReason)) {
      return token as WaylandDataControlErrorReason;
    }
  }
  return null;
}

export function hasWlPasteBinary(): boolean {
  try {
    accessSync(WL_PASTE_EXECUTABLE, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function hasWlCopyBinary(): boolean {
  try {
    accessSync(WL_COPY_EXECUTABLE, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function writeWlCopyText(text: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(WL_COPY_EXECUTABLE, ['--type', 'text/plain;charset=utf-8'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    let settled = false;
    const finish = (ok: boolean, errorMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
      if (ok) {
        resolve();
      } else {
        reject(new Error(errorMessage ?? 'WL_COPY_FAILED'));
      }
    };
    const onError = () => finish(false, 'WL_COPY_FAILED');
    const onExit = (code: number | null) => finish(code === 0, 'WL_COPY_FAILED');
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
      }
      finish(false, 'WL_COPY_TIMEOUT');
    }, WL_COPY_TIMEOUT_MS);
    child.stdin.on('error', () => {});
    child.once('error', onError);
    child.once('exit', onExit);
    child.stdin.end(text, 'utf8');
  });
}

export async function readWlPasteBuffer(
  args: string[],
  maxBuffer: number,
  hooks?: { beforeRead?: () => Promise<void>; afterRead?: () => Promise<void> },
): Promise<Buffer> {
  await hooks?.beforeRead?.();
  try {
    const result = await exec(WL_PASTE_EXECUTABLE, args, {
      timeout: 2000,
      maxBuffer,
      encoding: 'buffer',
    });
    await hooks?.afterRead?.();
    return result.stdout;
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    ) {
      throw new Error('CLIPBOARD_TOO_LONG');
    }
    if (
      error &&
      typeof error === 'object' &&
      'stderr' in error &&
      Buffer.isBuffer(error.stderr) &&
      /^Nothing is copied|^No selection/.test(error.stderr.toString())
    ) {
      return Buffer.alloc(0);
    }
    throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
  }
}

export async function readWaylandDataControlTypes(
  primary = false,
  hooks?: { beforeRead?: () => Promise<void>; afterRead?: () => Promise<void> },
): Promise<string[]> {
  const selection = primary ? ['--primary'] : [];
  const raw = await readWlPasteBuffer([...selection, '--list-types'], 16384, hooks);
  return raw
    .toString()
    .trim()
    .split('\n')
    .filter(Boolean);
}

export async function readWaylandDataControlSnapshot(options?: {
  primary?: boolean;
  beforeRead?: () => Promise<void>;
  afterRead?: () => Promise<void>;
}): Promise<{ formats: string[]; content: RemoteClipboardContent }> {
  const primary = options?.primary ?? false;
  const hooks = { beforeRead: options?.beforeRead, afterRead: options?.afterRead };
  const selection = primary ? ['--primary'] : [];
  const formats = await readWaylandDataControlTypes(primary, hooks);
  if (formats.length > 64 || formats.some((f) => f.length > 256)) {
    throw new Error('CLIPBOARD_UNSUPPORTED');
  }
  const fileBacked = formats.some((f) =>
    /file-url|filenames|hdrop|filecontents|filegroupdescriptor|uri-list/i.test(f),
  );
  const content: RemoteClipboardContent = {};
  const textTypes = [
    ['text', ['text/plain;charset=utf-8', 'text/plain', 'UTF8_STRING']],
    ['html', ['text/html']],
    ['rtf', ['text/rtf', 'application/rtf']],
  ] as const;
  if (!fileBacked) {
    for (const [key, types] of textTypes) {
      if (primary && key !== 'text') continue;
      const mime = types.find((type) => formats.includes(type));
      if (mime) {
        const value = (
          await readWlPasteBuffer(
            [...selection, '--no-newline', '--type', mime],
            2 * 1024 * 1024,
            hooks,
          )
        ).toString();
        if (value.length > 512000) throw new Error('CLIPBOARD_TOO_LONG');
        if (value) content[key] = value;
      }
    }
  }
  if (!primary && formats.includes('image/png')) {
    const png = await readWlPasteBuffer(
      ['--no-newline', '--type', 'image/png'],
      CLIPBOARD_IMAGE_BYTES,
      hooks,
    );
    if (
      png.length < 33 ||
      !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ) {
      throw new Error('CLIPBOARD_UNSUPPORTED');
    }
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (!width || !height || width > CLIPBOARD_IMAGE_PIXELS / height) {
      throw new Error('CLIPBOARD_TOO_LONG');
    }
    content.png = png.toString('base64');
  }
  return { formats, content };
}

let building: Promise<string> | undefined;

export async function resolveLinuxClipboardBinary(): Promise<string> {
  const name = 'cindy-linux-desktop-clipboard';
  if (app.isPackaged) return path.join(process.resourcesPath, 'tools', 'remote-desktop', name);
  if (building) return building;
  building = (async () => {
    const source = path.join(app.getAppPath(), 'native', 'remote-desktop', 'linux-clipboard');
    const hash = createHash('sha256').update(process.arch);
    for (const file of [
      'main.c',
      'build.mjs',
      'ext-data-control-v1.xml',
      'wlr-data-control-unstable-v1.xml',
    ]) {
      hash.update(await fs.readFile(path.join(source, file)));
    }
    const directory = path.join(
      app.getPath('userData'),
      'remote-desktop',
      'native',
      hash.digest('hex'),
    );
    const target = path.join(directory, name);
    try {
      await fs.access(target, constants.X_OK);
      return target;
    } catch {
    }
    await exec('node', [path.join(source, 'build.mjs'), directory], {
      timeout: 60000,
      maxBuffer: 64000,
    });
    return target;
  })()
    .catch(() => {
      throw attachWaylandDataControlErrorReason(
        new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'),
        'build_failed',
      );
    })
    .finally(() => {
      building = undefined;
    });
  return building;
}

export async function spawnWaylandDataControlWriter(
  executable: string,
  content: RemoteClipboardContent,
): Promise<ChildProcessWithoutNullStreams> {
  const child = spawn(executable, [], { stdio: 'pipe' });
  let stderrText = '';
  const onStderrData = (chunk: Buffer) => {
    if (stderrText.length >= 256) return;
    stderrText += chunk.toString('utf8', 0, Math.min(chunk.length, 256 - stderrText.length));
  };
  const hasStderrOn = typeof child.stderr?.on === 'function';
  if (hasStderrOn) {
    child.stderr.on('data', onStderrData);
  } else {
    child.stderr?.resume?.();
  }
  child.stdin.on('error', () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      let response = '';
      let settled = false;
      const finish = (ready: boolean, reason: WaylandDataControlErrorReason = 'exited') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', data);
        if (hasStderrOn) {
          if (typeof child.stderr.off === 'function') {
            child.stderr.off('data', onStderrData);
          } else {
            child.stderr.removeListener?.('data', onStderrData);
          }
          child.stderr.resume?.();
        }
        child.off('error', onError);
        child.off('exit', onExit);
        if (ready) {
          resolve();
        } else {
          reject(
            attachWaylandDataControlErrorReason(new Error('DESKTOP_CLIPBOARD_WRITE_FAILED'), reason),
          );
        }
      };
      const onError = (error: NodeJS.ErrnoException) => {
        const reason: WaylandDataControlErrorReason =
          error?.code === 'ENOENT' || error?.code === 'EACCES' ? 'binary_missing' : 'spawn_error';
        finish(false, reason);
      };
      const onExit = () => {
        finish(false, parseWriterStderrReason(stderrText) ?? 'exited');
      };
      const onTimeout = () => finish(false, 'timeout');
      const data = (chunk: Buffer) => {
        response += chunk.toString();
        if (response.length > 32) finish(false, 'invalid_ready');
        else if (response.includes('\n')) finish(response === 'ready\n', 'invalid_ready');
      };
      const timer = setTimeout(onTimeout, 5000);
      child.once('error', onError);
      child.once('exit', onExit);
      child.stdout.on('data', data);
      child.stdin.write(
        JSON.stringify({
          ...content,
          ...(content.url && !content.text ? { text: content.url } : {}),
        }) + '\n',
      );
    });
    return child;
  } catch (error) {
    child.kill();
    throw error;
  }
}
