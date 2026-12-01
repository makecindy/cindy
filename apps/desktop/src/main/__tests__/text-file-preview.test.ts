import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  readTextFilePreview,
  TEXT_PREVIEW_INLINE_LIMIT_MB,
  TEXT_PREVIEW_MAX_BYTES,
  textFilePreviewResult,
} from '../text-file-preview';

// Unit: the IPC response builder must not put a legal 4–10 MiB preview into a
// 4 MiB device message. No earlier test covered UTF-8/JSON expansion or opt-in.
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

// Unit (engineering-conventions §3.2):
// - Production entry: readTextFilePreview (shared by Desktop text-file:read-preview and Node Host).
// - Bug/rule basis: codex review P1 (writerless POSIX FIFO passed stat().size === 0 and hung readFile)
//   and P2 (Host without media transfer advertised transferRequired to a dead-end channel).
// - Existing coverage gap: textFilePreviewResult tests only exercised pure Buffer shaping, not fd/FIFO guards.
// - Minimal failing input: directory or writerless FIFO path, or >4 MiB file with canServeFileTransfer: false.
// - Tier: unit (local os.tmpdir() fixture, <50ms).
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

  it('returns oversize instead of transferRequired when canServeFileTransfer is false', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'over-single-frame.txt');
    // 1.9 MiB: fits in 4 MiB reliable transport, exceeds 1.8 MiB single-frame budget for legacy controllers.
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
});
