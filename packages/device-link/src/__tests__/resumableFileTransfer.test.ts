/**
 * Production entry points: `@cindy/device-link` resumable file transfer protocol parsers,
 * client upload/download drivers (`runResumableUpload` / `runResumableDownload`), allowlist
 * gate, and negotiated clipboard file handoff (`parseClipboardContent` / `transferClipboardContent`).
 * Protects: chunk bounds, path traversal sanitization, pause/resume offset recovery, disconnect
 * resilience, progress-based inactivity watchdog (never abandoning active multi-minute transfers),
 * and backwards-compatible clipboard degradation for older peers.
 * Tier: unit (in-memory fake transport + deterministic fake clock; zero real waits).
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  INVOKE_TIMEOUT_OVERRIDES_MS,
  REMOTE_INVOKE_ALLOWLIST,
  RESUMABLE_FILE_CHUNK_BYTES,
  RESUMABLE_FILE_MAX_BYTES,
  RESUMABLE_FILE_TRANSFER_CHANNEL,
  RESUMABLE_FILE_TRANSFER_TIMEOUT_MS,
  FILE_PEER_COMMAND_TIMEOUT_MS,
  createResumableTransferControl,
  isResumableFileTransferChunk,
  normalizeSafeRelativeSubPath,
  parseClipboardContent,
  parseClipboardContentRequest,
  parseResumableFileTransferRequest,
  runResumableDownload,
  runResumableUpload,
  sanitizeTransferFileName,
  transferClipboardContent,
  type RemoteClipboardFileEntry,
  type ResumableChunkReadResult,
  type ResumableFileTransferRequest,
  type ResumableTransferSnapshot,
} from '../index.js';

const VALID_UUID = '11111111-2222-3333-4444-555555555555';
const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

describe('resumableFileTransfer protocol & allowlist', () => {
  it('registers the channel in REMOTE_INVOKE_ALLOWLIST with timeout override and detects chunk frames', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(RESUMABLE_FILE_TRANSFER_CHANNEL)).toBe(true);
    expect(INVOKE_TIMEOUT_OVERRIDES_MS[RESUMABLE_FILE_TRANSFER_CHANNEL]).toBe(
      RESUMABLE_FILE_TRANSFER_TIMEOUT_MS,
    );
    expect(
      isResumableFileTransferChunk({
        channel: RESUMABLE_FILE_TRANSFER_CHANNEL,
        args: [{ action: 'chunk', transferId: VALID_UUID, offset: 0, length: 16 }],
      }),
    ).toBe(true);
    expect(
      isResumableFileTransferChunk({
        channel: RESUMABLE_FILE_TRANSFER_CHANNEL,
        args: [{ action: 'init' }],
      }),
    ).toBe(false);
  });

  it.each([
    ['../secret.txt', null],
    ['dir/file.txt', null],
    ['dir\\file.txt', null],
    ['CON.txt', null],
    ['nul', null],
    ['file.txt.', null],
    ['file.txt ', null],
    ['bad\0name.txt', null],
    ['..', null],
    ['report-2026.pdf', 'report-2026.pdf'],
  ])('sanitizes transfer filenames strictly (%s -> %s)', (input, expected) => {
    expect(sanitizeTransferFileName(input)).toBe(expected);
  });

  it.each([
    ['../outside', null],
    ['a/../../outside', null],
    ['/etc/passwd', null],
    ['C:/Windows/System32', null],
    ['a\\b', null],
    ['a/./b', null],
    ['sub/dir/file.bin', 'sub/dir/file.bin'],
  ])('normalizes safe relative subpaths strictly (%s -> %s)', (input, expected) => {
    expect(normalizeSafeRelativeSubPath(input)).toBe(expected);
  });

  it('validates init/chunk/resume/finalize/cancel/status requests and rejects traversal or oversize inputs', () => {
    const digest = sha256(Buffer.from('hello'));
    expect(
      parseResumableFileTransferRequest({
        action: 'init',
        direction: 'upload',
        fileName: 'archive.tar.gz',
        size: 1024,
        sha256: digest,
        target: { kind: 'workdir', workdir: '/work/proj', relDir: 'out/files' },
      }),
    ).toMatchObject({
      action: 'init',
      direction: 'upload',
      fileName: 'archive.tar.gz',
      conflictPolicy: 'rename',
      chunkSize: RESUMABLE_FILE_CHUNK_BYTES,
    });

    expect(() =>
      parseResumableFileTransferRequest({
        action: 'init',
        direction: 'upload',
        fileName: '../evil.sh',
        size: 10,
        sha256: digest,
        target: { kind: 'inbox' },
      }),
    ).toThrow('FILE_TRANSFER_PATH_ESCAPE');

    expect(() =>
      parseResumableFileTransferRequest({
        action: 'init',
        direction: 'upload',
        fileName: 'huge.bin',
        size: RESUMABLE_FILE_MAX_BYTES + 1,
        sha256: digest,
        target: { kind: 'inbox' },
      }),
    ).toThrow('FILE_TRANSFER_TOO_LARGE');

    expect(() =>
      parseResumableFileTransferRequest({
        action: 'init',
        direction: 'download',
        source: { kind: 'workdir', workdir: '/work/proj', relPath: '../secret' },
      }),
    ).toThrow('FILE_TRANSFER_PATH_ESCAPE');
  });
});

describe('resumable upload & download client drivers', () => {
  it('recovers from mid-stream disconnect and user pause by resuming from authoritative peer offset', async () => {
    const payload = Buffer.alloc(64 * 1024, 0xab);
    for (let i = 0; i < payload.length; i += 97) payload[i] = i & 0xff;
    const expectedHash = sha256(payload);
    let stored = Buffer.alloc(0);
    let droppedOnce = false;
    const control = createResumableTransferControl();
    let pausedOnce = false;
    let fakeNow = 1_000_000;
    const progressEvents: number[] = [];

    const invoke = async <T = unknown>(req: ResumableFileTransferRequest): Promise<T> => {
      fakeNow += 500;
      if (req.action === 'init' && req.direction === 'upload') {
        return {
          transferId: VALID_UUID,
          direction: 'upload',
          fileName: req.fileName,
          size: req.size,
          sha256: req.sha256,
          chunkSize: req.chunkSize ?? 16 * 1024,
          receivedBytes: stored.length,
          state: 'active',
          createdAt: fakeNow,
          updatedAt: fakeNow,
          expiresAt: fakeNow + 60_000,
        } as T;
      }
      if (req.action === 'resume') {
        return {
          transferId: VALID_UUID,
          direction: 'upload',
          fileName: 'data.bin',
          size: payload.length,
          sha256: expectedHash,
          chunkSize: 16 * 1024,
          receivedBytes: stored.length,
          state: 'active',
          createdAt: fakeNow,
          updatedAt: fakeNow,
          expiresAt: fakeNow + 60_000,
        } as T;
      }
      if (req.action === 'chunk' && req.data) {
        if (!droppedOnce && req.offset === 16 * 1024) {
          droppedOnce = true;
          throw new Error('PEER_DISCONNECTED');
        }
        const chunk = Buffer.from(req.data, 'base64');
        expect(req.offset).toBe(stored.length);
        stored = Buffer.concat([stored, chunk]);
        return {
          transferId: VALID_UUID,
          receivedBytes: stored.length,
          state: 'active',
        } as T;
      }
      if (req.action === 'finalize') {
        expect(sha256(stored)).toBe(expectedHash);
        return {
          transferId: VALID_UUID,
          state: 'completed',
          fileName: 'data.bin',
          size: stored.length,
          sha256: expectedHash,
          savedPath: '/inbox/data.bin',
        } as T;
      }
      throw new Error(`unexpected action: ${req.action}`);
    };

    const result = await runResumableUpload({
      fileName: 'data.bin',
      size: payload.length,
      sha256: expectedHash,
      chunkSize: 16 * 1024,
      target: { kind: 'inbox' },
      retryDelayMs: 0,
      now: () => fakeNow,
      sleep: async () => {},
      control,
      invoke,
      readChunk: async (offset, length) => {
        const slice = payload.subarray(offset, offset + length);
        return { data: slice.toString('base64'), chunkSha256: sha256(slice) };
      },
      onProgress: (p) => {
        progressEvents.push(p.transferredBytes);
        if (!pausedOnce && p.transferredBytes >= 32 * 1024 && p.state === 'active') {
          pausedOnce = true;
          control.pause();
          // Simulate long user pause (> command timeout) then resume immediately via microtask.
          queueMicrotask(() => {
            fakeNow += FILE_PEER_COMMAND_TIMEOUT_MS * 5;
            control.resume();
          });
        }
      },
    });

    expect(droppedOnce).toBe(true);
    expect(pausedOnce).toBe(true);
    expect(result.state).toBe('completed');
    expect(stored.equals(payload)).toBe(true);
    expect(progressEvents.at(-1)).toBe(payload.length);
  });

  it('does not abandon a slow but steadily progressing large upload, and aborts when stalled', async () => {
    const chunkSize = 16 * 1024;
    const payload = Buffer.alloc(chunkSize * 6, 0x33);
    const expectedHash = sha256(payload);
    let fakeNow = 10_000;
    let received = 0;

    // Steady progress: each chunk takes 10s (< 15s stall threshold), total 60s (> 15s).
    const slowSteady = await runResumableUpload({
      fileName: 'large.bin',
      size: payload.length,
      sha256: expectedHash,
      chunkSize,
      target: { kind: 'inbox' },
      now: () => fakeNow,
      sleep: async () => {},
      readChunk: async (offset, length) => ({
        data: payload.subarray(offset, offset + length).toString('base64'),
      }),
      invoke: async <T = unknown>(req: ResumableFileTransferRequest): Promise<T> => {
        if (req.action === 'init') {
          return {
            transferId: VALID_UUID,
            direction: 'upload',
            fileName: 'large.bin',
            size: payload.length,
            sha256: expectedHash,
            chunkSize,
            receivedBytes: 0,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 600_000,
          } as T;
        }
        if (req.action === 'chunk' && req.data) {
          fakeNow += 10_000; // 10s per chunk -> 60s total, always making progress!
          received += Buffer.from(req.data, 'base64').length;
          return { transferId: VALID_UUID, receivedBytes: received, state: 'active' } as T;
        }
        return {
          transferId: VALID_UUID,
          state: 'completed',
          fileName: 'large.bin',
          size: payload.length,
          sha256: expectedHash,
        } as T;
      },
    });
    expect(slowSteady.state).toBe('completed');

    // Stalled transfer: no progress for >= FILE_PEER_COMMAND_TIMEOUT_MS triggers FILE_TRANSFER_STALLED.
    let stallNow = 10_000;
    await expect(
      runResumableUpload({
        fileName: 'stalled.bin',
        size: payload.length,
        sha256: expectedHash,
        chunkSize,
        target: { kind: 'inbox' },
        now: () => stallNow,
        sleep: async () => {},
        readChunk: async (offset, length) => ({
          data: payload.subarray(offset, offset + length).toString('base64'),
        }),
        invoke: async <T = unknown>(req: ResumableFileTransferRequest): Promise<T> => {
          if (req.action === 'init') {
            return {
              transferId: VALID_UUID,
              direction: 'upload',
              fileName: 'stalled.bin',
              size: payload.length,
              sha256: expectedHash,
              chunkSize,
              receivedBytes: 0,
              state: 'active',
              createdAt: stallNow,
              updatedAt: stallNow,
              expiresAt: stallNow + 600_000,
            } as T;
          }
          if (req.action === 'chunk') {
            stallNow += FILE_PEER_COMMAND_TIMEOUT_MS + 1;
            throw new Error('TRANSPORT_TIMEOUT');
          }
          throw new Error('unexpected');
        },
      }),
    ).rejects.toThrow('FILE_TRANSFER_STALLED');
  });

  it('downloads multi-chunk files with bounded window and recovers from mid-download disconnect', async () => {
    const payload = Buffer.alloc(48 * 1024, 0x5c);
    for (let i = 0; i < payload.length; i += 53) payload[i] = (i * 7) & 0xff;
    const expectedHash = sha256(payload);
    let droppedOnce = false;
    const chunks = new Map<number, Buffer>();
    let fakeNow = 50_000;

    const result = await runResumableDownload({
      source: { kind: 'workdir', workdir: '/work', relPath: 'out.bin' },
      chunkSize: 16 * 1024,
      maxInFlightChunks: 2,
      retryDelayMs: 0,
      now: () => fakeNow,
      sleep: async () => {},
      invoke: async <T = unknown>(req: ResumableFileTransferRequest): Promise<T> => {
        fakeNow += 200;
        if (req.action === 'init' || req.action === 'resume') {
          const snap: ResumableTransferSnapshot = {
            transferId: VALID_UUID,
            direction: 'download',
            fileName: 'out.bin',
            size: payload.length,
            sha256: expectedHash,
            chunkSize: 16 * 1024,
            receivedBytes: 0,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 60_000,
          };
          return snap as T;
        }
        if (req.action === 'chunk') {
          if (!droppedOnce && req.offset === 16 * 1024) {
            droppedOnce = true;
            throw new Error('LINK_RESET');
          }
          const slice = payload.subarray(req.offset, req.offset + (req.length ?? 0));
          const reply: ResumableChunkReadResult = {
            transferId: VALID_UUID,
            offset: req.offset,
            data: slice.toString('base64'),
            chunkSha256: sha256(slice),
            eof: req.offset + slice.length >= payload.length,
            totalSize: payload.length,
          };
          return reply as T;
        }
        return { transferId: VALID_UUID, state: 'completed' } as T;
      },
      writeChunk: async (offset, dataBase64, chunkHash) => {
        const buf = Buffer.from(dataBase64, 'base64');
        expect(sha256(buf)).toBe(chunkHash);
        chunks.set(offset, buf);
      },
      commitDownload: async (meta) => {
        const assembled = Buffer.concat(
          [...chunks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b),
        );
        expect(sha256(assembled)).toBe(meta.sha256);
        return { savedPath: '/received/out.bin' };
      },
    });

    expect(droppedOnce).toBe(true);
    expect(result.savedPath).toBe('/received/out.bin');
  });

  it('retries transient resume failures during upload and download recovery while fast-failing non-retryable errors', async () => {
    const payload = Buffer.alloc(32 * 1024, 0x3a);
    const expectedHash = sha256(payload);
    let received = Buffer.alloc(0);
    let resumeAttempts = 0;
    let droppedChunk = false;
    let fakeNow = 70_000;

    const uploadResult = await runResumableUpload({
      fileName: 'retry-resume.bin',
      size: payload.length,
      sha256: expectedHash,
      target: { kind: 'inbox' },
      chunkSize: 16 * 1024,
      maxReconnectRetries: 3,
      retryDelayMs: 0,
      now: () => fakeNow,
      sleep: async () => {},
      readChunk: async (offset, length) => {
        const slice = payload.subarray(offset, offset + length);
        return { data: slice.toString('base64'), chunkSha256: sha256(slice) };
      },
      invoke: async <T = unknown>(req: ResumableFileTransferRequest): Promise<T> => {
        fakeNow += 100;
        if (req.action === 'init') {
          return {
            transferId: VALID_UUID,
            direction: 'upload',
            fileName: 'retry-resume.bin',
            size: payload.length,
            sha256: expectedHash,
            chunkSize: 16 * 1024,
            receivedBytes: 0,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 60_000,
          } satisfies ResumableTransferSnapshot as T;
        }
        if (req.action === 'chunk') {
          if (!droppedChunk && req.offset === 16 * 1024) {
            droppedChunk = true;
            throw new Error('PEER_OFFLINE');
          }
          received = Buffer.concat([received, Buffer.from(req.data!, 'base64')]);
          return { transferId: VALID_UUID, receivedBytes: received.length, state: 'active' } as T;
        }
        if (req.action === 'resume') {
          resumeAttempts++;
          if (resumeAttempts === 1) throw new Error('LINK_TIMEOUT');
          return {
            transferId: VALID_UUID,
            direction: 'upload',
            fileName: 'retry-resume.bin',
            size: payload.length,
            sha256: expectedHash,
            chunkSize: 16 * 1024,
            receivedBytes: received.length,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 60_000,
          } satisfies ResumableTransferSnapshot as T;
        }
        return {
          transferId: VALID_UUID,
          state: 'completed',
          fileName: 'retry-resume.bin',
          size: received.length,
          sha256: expectedHash,
        } as T;
      },
    });

    expect(resumeAttempts).toBe(2);
    expect(uploadResult.state).toBe('completed');

    // Non-retryable error during download resume must fail fast without exhausting retries.
    let downloadResumeCalls = 0;
    await expect(
      runResumableDownload({
        source: { kind: 'workdir', workdir: '/work', relPath: 'gone.bin' },
        chunkSize: 16 * 1024,
        maxReconnectRetries: 5,
        retryDelayMs: 0,
        now: () => fakeNow,
        sleep: async () => {},
        writeChunk: async () => {},
        commitDownload: async () => ({ savedPath: '/never' }),
        invoke: async <T = unknown>(req: ResumableFileTransferRequest): Promise<T> => {
          if (req.action === 'init') {
            return {
              transferId: VALID_UUID,
              direction: 'download',
              fileName: 'gone.bin',
              size: payload.length,
              sha256: expectedHash,
              chunkSize: 16 * 1024,
              receivedBytes: 0,
              state: 'active',
              createdAt: fakeNow,
              updatedAt: fakeNow,
              expiresAt: fakeNow + 60_000,
            } satisfies ResumableTransferSnapshot as T;
          }
          if (req.action === 'chunk') throw new Error('LINK_RESET');
          if (req.action === 'resume') {
            downloadResumeCalls++;
            throw new Error('FILE_TRANSFER_EXPIRED');
          }
          throw new Error('unexpected');
        },
      }),
    ).rejects.toThrow('FILE_TRANSFER_EXPIRED');
    expect(downloadResumeCalls).toBe(1);
  });
});

describe('clipboard file handoff negotiation & legacy degradation', () => {
  it('rejects files payload for legacy callers without allowFiles, and accepts valid opaque tokens when negotiated', () => {
    const filePayload = JSON.stringify({
      files: [{ token: VALID_UUID, name: 'deck.pdf', size: 4096, mimeType: 'application/pdf' }],
    });
    expect(() => parseClipboardContent(filePayload)).toThrow('CLIPBOARD_UNSUPPORTED');
    expect(parseClipboardContent(filePayload, { allowFiles: true })).toEqual({
      files: [{ token: VALID_UUID, name: 'deck.pdf', size: 4096, mimeType: 'application/pdf' }],
    });

    // Reject path traversal inside clipboard file descriptor.
    expect(() =>
      parseClipboardContent(
        JSON.stringify({ files: [{ token: VALID_UUID, name: '../etc/passwd', size: 12 }] }),
        { allowFiles: true },
      ),
    ).toThrow('CLIPBOARD_UNSUPPORTED');
  });

  it('only sends acceptFiles: true when negotiated and hands off files instead of calling write()', async () => {
    const sent: unknown[] = [];
    const receivedFiles: RemoteClipboardFileEntry[] = [];
    const write = vi.fn(async () => {});
    const fileJson = JSON.stringify({
      files: [{ token: VALID_UUID, name: 'photo.png', size: 2048 }],
    });

    await transferClipboardContent(
      'copy',
      'lease-1',
      async <T>(msg: unknown): Promise<T> => {
        sent.push(msg);
        const r = msg as { action?: string };
        if (r.action === 'copy') return { id: VALID_UUID, length: fileJson.length } as T;
        if (r.action === 'read') return { data: fileJson } as T;
        return { ok: true } as T;
      },
      () => {},
      {
        read: async () => '',
        write,
        acceptFiles: true,
        onFiles: async (files) => {
          receivedFiles.push(...files);
        },
      },
    );

    expect(sent[0]).toMatchObject({ op: 'clipboardContent', action: 'copy', acceptFiles: true });
    expect(receivedFiles).toEqual([{ token: VALID_UUID, name: 'photo.png', size: 2048 }]);
    expect(write).not.toHaveBeenCalled();

    // Legacy call (no acceptFiles): request never includes acceptFiles so older hosts stay compatible.
    const legacySent: unknown[] = [];
    const textJson = JSON.stringify({ text: 'hello' });
    await transferClipboardContent(
      'copy',
      'lease-1',
      async <T>(msg: unknown): Promise<T> => {
        legacySent.push(msg);
        const r = msg as { action?: string };
        if (r.action === 'copy') return { id: VALID_UUID, length: textJson.length } as T;
        if (r.action === 'read') return { data: textJson } as T;
        return { ok: true } as T;
      },
      () => {},
      { read: async () => '', write },
    );
    expect(legacySent[0]).not.toHaveProperty('acceptFiles');
    expect(write).toHaveBeenCalledWith(textJson);
    expect(() =>
      parseClipboardContentRequest({ op: 'clipboardContent', action: 'begin', length: 10, acceptFiles: true }, 'lease-1'),
    ).toThrow('INVALID_REQUEST');
  });
});
