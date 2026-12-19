import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  readTextFilePreview,
  TEXT_PREVIEW_INLINE_LIMIT_MB,
  TEXT_PREVIEW_INLINE_MAX_BYTES,
  TEXT_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_SINGLE_FRAME_BUDGET_BYTES,
  textFilePreviewResult,
} from '../text-file-preview';

describe('text preview response', () => {
  it.each([
    Buffer.alloc(4 * 1024 * 1024, 97),
    Buffer.alloc(TEXT_PREVIEW_MAX_BYTES, 97),
    Buffer.from('中'.repeat(1_400_000)),
    Buffer.from('"\\'.repeat(1_050_000)),
  ])('offers file transfer for oversized encoded responses', (bytes) => {
    const result = textFilePreviewResult(bytes, true);
    expect('transferRequired' in result).toBe(true);
    expect(result).toEqual({
      success: true,
      transferRequired: true,
      size: bytes.length,
      limitMb: 10,
    });
  });
  it('keeps small and empty texts inline', () => {
    for (const text of ['', '中文 " \\ hello', 'a'.repeat(4 * 1024 * 1024 - 128 * 1024)]) {
      const bytes = Buffer.from(text);
      expect(textFilePreviewResult(bytes, true)).toEqual({
        success: true,
        data: text,
        size: bytes.length,
        limitMb: 10,
      });
    }
  });
  it('preserves local and older callers that did not opt into file transfer', () => {
    const bytes = Buffer.alloc(4 * 1024 * 1024, 97);
    expect(textFilePreviewResult(bytes, false)).toEqual({
      success: true,
      data: bytes.toString(),
      size: bytes.length,
      limitMb: 10,
    });
  });
  it('rejects files that grew past the preview limit after stat', () => {
    expect(textFilePreviewResult(Buffer.alloc(TEXT_PREVIEW_MAX_BYTES + 1), true)).toEqual({
      success: false,
      reason: 'oversize',
      size: TEXT_PREVIEW_MAX_BYTES + 1,
      limitMb: 10,
    });
  });
});

describe('readTextFilePreview fd & capability guards', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-text-preview-'));
    dirs.push(dir);
    return dir;
  }

  it('rejects directories and writerless POSIX FIFOs without hanging', async () => {
    const dir = makeTmpDir();
    const dirRes = await readTextFilePreview({ filePath: dir });
    expect(dirRes).toMatchObject({ success: false, reason: 'read_failed', size: 0 });

    if (process.platform !== 'win32') {
      const fifo = path.join(dir, 'pipe.fifo');
      let created = false;
      try {
        execFileSync('mkfifo', [fifo], { stdio: 'ignore' });
        created = true;
      } catch {
        created = false;
      }
      if (created) {
        const fifoRes = await readTextFilePreview({ filePath: fifo });
        expect(fifoRes).toMatchObject({ success: false, reason: 'read_failed', size: 0 });
      }
    }
  });

  it('aligns no-transfer limitMb with the enforced inline byte cap', async () => {
    expect(TEXT_PREVIEW_INLINE_MAX_BYTES).toBe(TEXT_PREVIEW_INLINE_LIMIT_MB * 1024 * 1024);
    expect(TEXT_PREVIEW_INLINE_MAX_BYTES).toBeLessThanOrEqual(TEXT_PREVIEW_SINGLE_FRAME_BUDGET_BYTES);

    const dir = makeTmpDir();
    const atLimitFile = path.join(dir, 'at-inline-limit.txt');
    const atLimitContent = 'a'.repeat(TEXT_PREVIEW_INLINE_MAX_BYTES);
    fs.writeFileSync(atLimitFile, atLimitContent);

    const okRes = await readTextFilePreview(
      { filePath: atLimitFile, allowFileTransfer: true },
      { canServeFileTransfer: false },
    );
    expect(okRes).toEqual({
      success: true,
      data: atLimitContent,
      size: TEXT_PREVIEW_INLINE_MAX_BYTES,
      limitMb: TEXT_PREVIEW_INLINE_LIMIT_MB,
    });

    const overLimitFile = path.join(dir, 'over-inline-limit.txt');
    const overSize = TEXT_PREVIEW_INLINE_MAX_BYTES + 1;
    fs.writeFileSync(overLimitFile, 'a'.repeat(overSize));

    const overRes = await readTextFilePreview(
      { filePath: overLimitFile, allowFileTransfer: true },
      { canServeFileTransfer: false },
    );
    expect(overRes).toEqual({
      success: false,
      reason: 'oversize',
      size: overSize,
      limitMb: TEXT_PREVIEW_INLINE_LIMIT_MB,
    });
    expect(overRes.size).toBeGreaterThan((overRes.limitMb ?? 0) * 1024 * 1024);
    expect('transferRequired' in overRes).toBe(false);
  });

  it('returns oversize instead of transferRequired when canServeFileTransfer is false', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'over-single-frame.txt');
    const size = 1_900_000;
    fs.writeFileSync(file, 'a'.repeat(size));

    const hostRes = await readTextFilePreview(
      { filePath: file, allowFileTransfer: true },
      { canServeFileTransfer: false },
    );
    expect(hostRes).toEqual({
      success: false,
      reason: 'oversize',
      size,
      limitMb: TEXT_PREVIEW_INLINE_LIMIT_MB,
    });
    expect('transferRequired' in hostRes).toBe(false);
  });

  it('refuses a preview when the checked file is replaced by a symlink before open', async ({ skip }) => {
    const probeDir = makeTmpDir();
    const probeTarget = path.join(probeDir, 'target.txt');
    fs.writeFileSync(probeTarget, 'probe');
    try {
      fs.symlinkSync(probeTarget, path.join(probeDir, 'link.txt'), 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
        skip();
        return;
      }
      throw error;
    }
    const dir = makeTmpDir();
    const outsideDir = makeTmpDir();
    const file = path.join(dir, 'swapped.txt');
    const outside = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(file, 'safe-content');
    fs.writeFileSync(outside, 'outside-secret');
    const originalRealpath = fs.promises.realpath;
    let swapped = false;
    fs.promises.realpath = (async (target: fs.PathLike) => {
      const resolved = await originalRealpath(target);
      if (!swapped && target === file) {
        swapped = true;
        fs.rmSync(file);
        fs.symlinkSync(outside, file);
      }
      return resolved;
    }) as typeof fs.promises.realpath;
    try {
      const res = await readTextFilePreview({ filePath: file });
      expect(swapped).toBe(true);
      expect(res.success).toBe(false);
      expect(res.data).toBeUndefined();
      expect(res.reason).toBe('read_failed');
    } finally {
      fs.promises.realpath = originalRealpath;
    }
  });

  it('refuses a preview when the file identity changes before open', async () => {
    if (process.platform === 'win32') return;
    const dir = makeTmpDir();
    const file = path.join(dir, 'identity.txt');
    const replacement = path.join(dir, 'replacement.txt');
    fs.writeFileSync(file, 'original-content');
    fs.writeFileSync(replacement, 'replacement-content');
    const originalRealpath = fs.promises.realpath;
    let swapped = false;
    fs.promises.realpath = (async (target: fs.PathLike) => {
      const resolved = await originalRealpath(target);
      if (!swapped && target === file) {
        swapped = true;
        fs.renameSync(replacement, file);
      }
      return resolved;
    }) as typeof fs.promises.realpath;
    try {
      const res = await readTextFilePreview({ filePath: file });
      expect(swapped).toBe(true);
      expect(res.success).toBe(false);
      expect(res.data).toBeUndefined();
      expect(res.reason).toBe('read_failed');
    } finally {
      fs.promises.realpath = originalRealpath;
    }
  });
});
