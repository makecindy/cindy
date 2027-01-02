import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { download } from '../../downloader/service.js';
import { computeHash } from '../../downloader/integrity.js';
import { windowsTarBin } from '../../local-model-runtime/windowsTarBin.js';
import type { WakeWordModelSpec } from './protocol.js';

const MODEL = 'sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20';
const URL_ARCHIVE = `https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/${MODEL}.tar.bz2`;
const ARCHIVE_BYTES = 32_885_699;
const FILES = {
  encoder: ['encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx', '2ca84d6bfe73e1ea3c9c49f600f7cad1c9ddd423c53c906b8bfe802444dd78d5'],
  decoder: ['decoder-epoch-13-avg-2-chunk-8-left-64.onnx', '63a22dd60f40fff082ac3e09afa507f6787da36df76ded2fbe145fa233e22c21'],
  joiner: ['joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx', '190d4067b4cc20b72a42a1916e69d92052000fb7051a427ebb1bc72a69207dc1'],
  tokens: ['tokens.txt', '2d3f32311f9b692b964da3c90e830258d3e78e013cb0c992dbfb15cd5a1a71b0'],
  lexicon: ['en.phone', 'f7000ec3a90544c0c7c16090d8951779c2b322e14dad5006290f498567d439ea'],
} satisfies Record<keyof WakeWordModelSpec, [string, string]>;

async function verified(dir: string, signal: AbortSignal): Promise<boolean> {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return false;
    for (const [name, digest] of Object.values(FILES)) {
      const file = path.join(dir, name);
      if (!(await fs.lstat(file)).isFile() || await computeHash(file, signal) !== digest) return false;
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function ensureWakeWordModel(
  root: string,
  signal: AbortSignal,
  onDownload: () => void,
): Promise<WakeWordModelSpec> {
  const dir = path.join(root, MODEL);
  if (!(await verified(dir, signal))) {
    signal.throwIfAborted();
    onDownload();
    await fs.mkdir(root, { recursive: true });
    const temp = await fs.mkdtemp(path.join(root, '.download-'));
    try {
      const archive = path.join(temp, 'model.tar.bz2');
      await download({
        url: URL_ARCHIVE,
        targetPath: archive,
        sha256: '68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6',
        expectedSize: ARCHIVE_BYTES,
        maxBytes: ARCHIVE_BYTES,
        isUrlAllowed: url => url === URL_ARCHIVE || new URL(url).origin === 'https://release-assets.githubusercontent.com',
        signal,
      });
      const tar = process.platform === 'win32' ? windowsTarBin() : '/usr/bin/tar';
      const members = Object.values(FILES).map(([name]) => MODEL + '/' + name);
      await promisify(execFile)(tar, ['-xf', archive, '-C', temp, ...members], { signal, windowsHide: true });
      const extracted = path.join(temp, MODEL);
      if (!(await verified(extracted, signal))) throw new Error('Invalid wake word model');
      signal.throwIfAborted();
      await fs.rename(dir, path.join(temp, 'invalid')).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await fs.rename(extracted, dir);
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  }
  signal.throwIfAborted();
  return Object.fromEntries(
    Object.entries(FILES).map(([key, [name]]) => [key, path.join(dir, name)]),
  ) as WakeWordModelSpec;
}
