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

export function hasWlPasteBinary(): boolean {
  try {
    accessSync(WL_PASTE_EXECUTABLE, constants.X_OK);
    return true;
  } catch {
    return false;
  }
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
    for (const file of ['main.c', 'build.mjs', 'wlr-data-control-unstable-v1.xml']) {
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
      throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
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
  child.stderr.resume();
  child.stdin.on('error', () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      let response = '';
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        child.stdout.off('data', data);
        child.off('error', failed);
        child.off('exit', failed);
        if (ready) resolve();
        else reject(new Error('DESKTOP_CLIPBOARD_WRITE_FAILED'));
      };
      const failed = () => finish(false);
      const data = (chunk: Buffer) => {
        response += chunk.toString();
        if (response.length > 32) failed();
        else if (response.includes('\n')) finish(response === 'ready\n');
      };
      const timer = setTimeout(failed, 5000);
      child.once('error', failed);
      child.once('exit', failed);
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
