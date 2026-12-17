import { Readable } from 'node:stream';

import type * as Lark from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  downloadAttachments,
  MAX_FILE_SIZE,
} from '../attachmentDownloader.js';
import type { AttachmentRef } from '../incomingContent.js';
import {
  AttachmentOversizeError,
  contentLengthFromHeaders,
  streamToBuffer,
} from '../mediaStore.js';
import { setHost } from '../moduleScope.js';
import { createRedactedFeishuRestHttp, type FeishuHttpInstance } from '../restHttp.js';
import { defaultLogger, type Logger } from '../../logger.js';
import type { IMHost, IMHostFileStaging, IMHostMediaCache } from '../../types.js';

const TWO_MIB_CHUNK = Buffer.alloc(2 * 1024 * 1024, 0x61);
const CINDY_URL = `cindy-media://blobs/${'b'.repeat(64)}.png`;

function makeMedia(overrides: Partial<IMHostMediaCache> = {}) {
  return {
    cacheImage: vi.fn(async ({ token }: { token: string }) => ({
      absPath: `/blobs/${token}.png`,
      url: CINDY_URL,
      discard: vi.fn(async () => {}),
    })),
    cacheMedia: vi.fn(async ({ token, mimeType }: { token: string; mimeType: string }) => ({
      absPath: `/blobs/${token}.mp4`,
      url: `cindy-media://blobs/${token}.mp4`,
      mimeType,
      discard: vi.fn(async () => {}),
    })),
    getCachedImage: vi.fn(async () => null),
    resolveMediaUrl: vi.fn(() => null),
    ...overrides,
  };
}

function makeFiles() {
  const stage = vi.fn<IMHostFileStaging['stage']>(async ({ fileName }) => ({
    absPath: `/staged/${fileName}`,
    discard: vi.fn(async () => {}),
  }));
  return { stage };
}

function wireHost(
  opts: {
    media?: IMHostMediaCache;
    files?: IMHostFileStaging;
    accountScope?: IMHost['accountScope'];
    log?: Logger;
  } = {},
): void {
  const silentLog: Logger = opts.log ?? { ...defaultLogger('im:feishu:resilience'), error: () => {} };
  const host = {
    paths: { feishuMediaDir: '/unused-legacy-dir' },
    ...(opts.accountScope ? { accountScope: opts.accountScope } : {}),
    ...(opts.media ? { media: opts.media } : {}),
    ...(opts.files ? { files: opts.files } : {}),
    secrets: {
      isAvailable: () => false,
      write: () => false,
      read: () => null,
      remove: () => {},
    },
    ipc: {
      throwIpcError: (code: string, message: string) => {
        throw new Error(`[${code}] ${message}`);
      },
      handle: () => {},
      broadcast: () => {},
    },
    httpPostForm: async () => ({ status: 200, body: {} }),
  } as unknown as IMHost;
  setHost(host, silentLog);
}

function switchableScope() {
  let current = 1;
  return {
    scope: {
      capture: () => current,
      isCurrent: (token: unknown) => token === current,
      run: async <T,>(_token: unknown, op: () => Promise<T>) => op(),
    },
    switchAccount: () => {
      current += 1;
    },
  };
}

const imageRef: AttachmentRef = { kind: 'image', imageKey: 'img_resilience' };
const pdfRef1: AttachmentRef = { kind: 'file', fileKey: 'file_1', fileName: 'first.pdf' };
const pdfRef2: AttachmentRef = { kind: 'file', fileKey: 'file_2', fileName: 'second.pdf' };
const pdfRef3: AttachmentRef = { kind: 'file', fileKey: 'file_3', fileName: 'third.pdf' };

describe('feishu mediaStore bounded stream helpers', () => {
  it.each<[Record<string, unknown> | undefined, number | undefined]>([
    [undefined, undefined],
    [{}, undefined],
    [{ 'Content-Length': '1048576' }, 1048576],
    [{ 'content-length': ' 0 ' }, 0],
    [{ 'CONTENT-LENGTH': 2048 }, 2048],
    [{ 'content-length': ['4096', '8192'] }, 4096],
    [{ 'content-length': '' }, undefined],
    [{ 'content-length': '-1' }, undefined],
    [{ 'content-length': '123abc' }, undefined],
    [{ 'content-length': Number.NaN }, undefined],
  ])('parses content-length header %j as %s', (headers, expected) => {
    expect(contentLengthFromHeaders(headers)).toBe(expected);
  });

  it('allows payload up to exact maxBytes and destroys stream on the first exceeding chunk', async () => {
    const exact = await streamToBuffer(
      Readable.from([Buffer.from('123456'), Buffer.from('7890')]),
      { maxBytes: 10 },
    );
    expect(exact.toString('utf8')).toBe('1234567890');

    let pulls = 0;
    const chunks = [
      Buffer.alloc(6, 0x61),
      Buffer.alloc(5, 0x62),
      ...Array.from({ length: 8 }, () => Buffer.alloc(100, 0x63)),
    ];
    const stream = new Readable({
      highWaterMark: 1,
      read() {
        const next = chunks[pulls++];
        this.push(next ?? null);
      },
    });

    let caught: unknown;
    try {
      await streamToBuffer(stream, { maxBytes: 10 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AttachmentOversizeError);
    expect(caught).toMatchObject({
      maxBytes: 10,
      actualBytes: 11,
      exact: false,
    });
    expect(stream.destroyed).toBe(true);
    expect(pulls).toBeLessThanOrEqual(3);
  });

  it('rejects cleanly without unhandled error when _destroy fails after end and handles autoDestroy=false', async () => {
    const failingDestroyStream = new Readable({
      read() {
        this.push(Buffer.from('partial'));
        this.push(null);
      },
      destroy(_err, done) {
        done(new Error('late-stream-error'));
      },
    });

    await expect(
      streamToBuffer(failingDestroyStream, { maxBytes: 128, timeoutMs: 1_000 }),
    ).rejects.toThrow('late-stream-error');

    const preDestroyed = new Readable({ read() {} });
    preDestroyed.destroy(new Error('pending-destroy-error'));
    await expect(streamToBuffer(preDestroyed, { maxBytes: 128 })).rejects.toThrow(
      'pending-destroy-error',
    );
    await new Promise((resolve) => setImmediate(resolve));

    const manualStream = new Readable({
      autoDestroy: false,
      read() {
        this.push(Buffer.from('manual-ok'));
        this.push(null);
      },
    });
    const manualBuf = await streamToBuffer(manualStream, { maxBytes: 128 });
    expect(manualBuf.toString('utf8')).toBe('manual-ok');
  });
});

describe('feishu attachmentDownloader resilience', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('fails attachment without staging when stream auto-destroy reports an error after end', async () => {
    const files = makeFiles();
    wireHost({ media: makeMedia(), files });

    const failingStream = new Readable({
      read() {
        this.push(Buffer.from('%PDF-1.7'));
        this.push(null);
      },
      destroy(_err, done) {
        done(new Error('late-destroy-failure'));
      },
    });
    const get = vi.fn(async () => ({
      getReadableStream: () => failingStream,
      headers: { 'content-type': 'application/pdf' },
    }));
    const client = { im: { v1: { messageResource: { get } } } } as unknown as Lark.Client;

    const result = await downloadAttachments(client, 'om_late_destroy', [pdfRef1]);

    expect(files.stage).not.toHaveBeenCalled();
    expect(result.attachments).toEqual([]);
    expect(result.unsupported).toEqual([
      {
        type: 'download_failed:file',
        label: expect.stringContaining('late-destroy-failure'),
      },
    ]);
  });

  it('rejects oversized content-length header before draining the stream and destroys the stream', async () => {
    const media = makeMedia();
    wireHost({ media, files: makeFiles() });

    let reads = 0;
    const stream = new Readable({
      read() {
        if (reads < 20) {
          reads += 1;
          this.push(TWO_MIB_CHUNK);
        } else {
          this.push(null);
        }
      },
    });
    const get = vi.fn(async () => ({
      getReadableStream: () => stream,
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(MAX_FILE_SIZE + 1024 * 1024),
      },
    }));
    const client = { im: { v1: { messageResource: { get } } } } as unknown as Lark.Client;

    const result = await downloadAttachments(client, 'om_oversize_hdr', [imageRef]);

    expect(result).toEqual({
      attachments: [],
      unsupported: [{ type: 'oversize', label: '图片 超过 30MB（实际 31.0MB）' }],
    });
    expect(reads).toBe(0);
    expect(stream.destroyed).toBe(true);
    expect(media.cacheImage).not.toHaveBeenCalled();
  });

  it('aborts streaming download immediately once bytes exceed 30MB for image and unmeasured file', async () => {
    const media = makeMedia();
    const files = makeFiles();
    wireHost({ media, files });

    const makeOversizeStream = () => {
      let pushedChunks = 0;
      const totalChunks = 25;
      const stream = new Readable({
        highWaterMark: TWO_MIB_CHUNK.byteLength,
        read() {
          if (pushedChunks < totalChunks) {
            pushedChunks += 1;
            this.push(TWO_MIB_CHUNK);
          } else {
            this.push(null);
          }
        },
      });
      return { stream, getPushed: () => pushedChunks, totalChunks };
    };

    const imageStream = makeOversizeStream();
    const fileStream = makeOversizeStream();
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        getReadableStream: () => imageStream.stream,
        headers: { 'content-type': 'image/png' },
      })
      .mockResolvedValueOnce({
        getReadableStream: () => fileStream.stream,
        headers: { 'content-type': 'application/pdf', 'content-length': '1024' },
      });
    const client = { im: { v1: { messageResource: { get } } } } as unknown as Lark.Client;

    const result = await downloadAttachments(client, 'om_oversize_stream', [imageRef, pdfRef1]);

    expect(result.attachments).toEqual([]);
    expect(result.unsupported).toEqual([
      { type: 'oversize', label: '图片 超过 30MB' },
      { type: 'oversize', label: 'first.pdf 超过 30MB' },
    ]);
    expect(imageStream.stream.destroyed).toBe(true);
    expect(fileStream.stream.destroyed).toBe(true);
    expect(imageStream.getPushed()).toBeLessThan(imageStream.totalChunks);
    expect(fileStream.getPushed()).toBeLessThan(fileStream.totalChunks);
    expect(media.cacheImage).not.toHaveBeenCalled();
    expect(files.stage).not.toHaveBeenCalled();
  });

  it('aborts hanging attachment stream on timeout and still downloads subsequent attachments', async () => {
    vi.useFakeTimers();
    const media = makeMedia();
    const files = makeFiles();
    wireHost({ media, files });

    const hangingStream = new Readable({
      read() {},
    });
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        getReadableStream: () => hangingStream,
        headers: { 'content-type': 'image/png' },
      })
      .mockResolvedValueOnce({
        getReadableStream: () => Readable.from([Buffer.from('%PDF-1.7')]),
        headers: { 'content-type': 'application/pdf' },
      });
    const client = { im: { v1: { messageResource: { get } } } } as unknown as Lark.Client;

    const pending = downloadAttachments(client, 'om_timeout_stream', [imageRef, pdfRef1]);
    await vi.advanceTimersByTimeAsync(ATTACHMENT_DOWNLOAD_TIMEOUT_MS - 1);
    expect(hangingStream.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(hangingStream.destroyed).toBe(true);
    expect(result.unsupported).toEqual([
      {
        type: 'download_failed:image',
        label: expect.stringMatching(/图片下载失败（.*timed out.*）/i),
      },
    ]);
    expect(result.attachments).toEqual([
      expect.objectContaining({ kind: 'file', originalName: 'first.pdf' }),
    ]);
  });

  it('aborts hanging request via signal and destroys late success and late HTTP error streams', async () => {
    vi.useFakeTimers();
    const media = makeMedia();
    const files = makeFiles();
    wireHost({ media, files });

    let capturedSignal: AbortSignal | undefined;
    const cancellableRequest = vi.fn(
      (payload: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = payload.signal;
          payload.signal.addEventListener(
            'abort',
            () => reject(payload.signal.reason ?? new Error('aborted')),
            { once: true },
          );
        }),
    );
    const cancellableClient = {
      request: cancellableRequest,
      im: { v1: { messageResource: { get: vi.fn() } } },
    } as unknown as Lark.Client;

    const cancelPending = downloadAttachments(cancellableClient, 'om_signal', [imageRef]);
    await vi.advanceTimersByTimeAsync(ATTACHMENT_DOWNLOAD_TIMEOUT_MS);
    const cancelResult = await cancelPending;

    expect(capturedSignal?.aborted).toBe(true);
    expect(cancelResult.unsupported).toEqual([
      {
        type: 'download_failed:image',
        label: expect.stringMatching(/图片下载失败（.*timed out.*）/i),
      },
    ]);

    let resolveLate!: (value: {
      getReadableStream: () => Readable;
      headers: Record<string, string>;
    }) => void;
    let rejectLate!: (reason: unknown) => void;
    const lateSuccessStream = new Readable({ read() {} });
    const lateErrorStream = new Readable({ read() {} });
    const get = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ getReadableStream: () => Readable; headers: Record<string, string> }>(
            (resolve) => {
              resolveLate = resolve;
            },
          ),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLate = reject;
          }),
      );
    const legacyClient = { im: { v1: { messageResource: { get } } } } as unknown as Lark.Client;

    const legacyPending = downloadAttachments(legacyClient, 'om_timeout_get', [pdfRef1, pdfRef2]);
    await vi.advanceTimersByTimeAsync(ATTACHMENT_DOWNLOAD_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(ATTACHMENT_DOWNLOAD_TIMEOUT_MS);
    const legacyResult = await legacyPending;

    expect(legacyResult.attachments).toEqual([]);
    expect(legacyResult.unsupported).toHaveLength(2);

    resolveLate({
      getReadableStream: () => lateSuccessStream,
      headers: { 'content-type': 'application/pdf' },
    });
    rejectLate(
      Object.assign(new Error('Service Unavailable'), {
        response: { status: 503, data: lateErrorStream },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(lateSuccessStream.destroyed).toBe(true);
    expect(lateErrorStream.destroyed).toBe(true);
  });

  it('destroys readable error response streams during REST error redaction', async () => {
    const errorStream = new Readable({ read() {} });
    const baseHttp = {
      request: vi.fn(async () => {
        throw Object.assign(new Error('Bad Gateway'), {
          response: { status: 502, data: errorStream },
        });
      }),
      get: vi.fn(),
      delete: vi.fn(),
      head: vi.fn(),
      options: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
    } as unknown as FeishuHttpInstance;

    const redacted = createRedactedFeishuRestHttp(baseHttp);
    await expect(redacted.request({ url: '/open-apis/im/v1/messages/m/resources/f' })).rejects.toMatchObject({
      response: { status: 502 },
    });
    expect(errorStream.destroyed).toBe(true);
  });

  it('stops batch immediately on StaleAccountError without fetching remaining attachments from old client', async () => {
    const { scope, switchAccount } = switchableScope();
    const discardFirst = vi.fn(async () => {});
    const errorLog = vi.fn();
    const files = {
      stage: vi.fn<IMHostFileStaging['stage']>(async ({ fileName }) => {
        switchAccount();
        return { absPath: `/staged/${fileName}`, discard: discardFirst };
      }),
    };
    wireHost({
      media: makeMedia(),
      files,
      accountScope: scope,
      log: { ...defaultLogger('im:feishu:resilience'), error: errorLog },
    });

    const get = vi.fn(async () => ({
      getReadableStream: () => Readable.from([Buffer.from('%PDF')]),
      headers: { 'content-type': 'application/pdf' },
    }));
    const client = { im: { v1: { messageResource: { get } } } } as unknown as Lark.Client;

    const result = await downloadAttachments(client, 'om_stale_first', [
      pdfRef1,
      imageRef,
      pdfRef2,
    ]);

    expect(get).toHaveBeenCalledTimes(1);
    expect(discardFirst).toHaveBeenCalledTimes(1);
    expect(errorLog).not.toHaveBeenCalled();
    expect(result).toEqual({
      attachments: [],
      unsupported: [
        { type: 'download_failed:file', label: 'first.pdf 下载已取消（账号已切换）' },
        { type: 'download_failed:image', label: '图片 下载已取消（账号已切换）' },
        { type: 'download_failed:file', label: 'second.pdf 下载已取消（账号已切换）' },
      ],
    });
  });

  it('rolls back earlier staged files and skips remaining refs when account switches mid-batch', async () => {
    const { scope, switchAccount } = switchableScope();
    const discardFirst = vi.fn(async () => {});
    const files = {
      stage: vi.fn<IMHostFileStaging['stage']>(async ({ fileName }) => ({
        absPath: `/staged/${fileName}`,
        discard: discardFirst,
      })),
    };
    wireHost({ media: makeMedia(), files, accountScope: scope });

    const get = vi
      .fn()
      .mockResolvedValueOnce({
        getReadableStream: () => Readable.from([Buffer.from('%PDF-1')]),
        headers: { 'content-type': 'application/pdf' },
      })
      .mockImplementationOnce(async () => {
        switchAccount();
        return {
          getReadableStream: () => Readable.from([Buffer.from('%PDF-2')]),
          headers: { 'content-type': 'application/pdf' },
        };
      })
      .mockResolvedValueOnce({
        getReadableStream: () => Readable.from([Buffer.from('%PDF-3')]),
        headers: { 'content-type': 'application/pdf' },
      });
    const client = { im: { v1: { messageResource: { get } } } } as unknown as Lark.Client;

    const result = await downloadAttachments(client, 'om_stale_mid', [
      pdfRef1,
      pdfRef2,
      pdfRef3,
    ]);

    expect(get).toHaveBeenCalledTimes(2);
    expect(files.stage).toHaveBeenCalledTimes(1);
    expect(discardFirst).toHaveBeenCalledTimes(1);
    expect(result.attachments).toEqual([]);
    expect(result.unsupported).toHaveLength(3);
  });
});
