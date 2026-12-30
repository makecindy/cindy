import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPeerAttachmentRef, uploadPeerAttachment } from '@cindy/device-link';
import { uploadNativeMedia } from '@cindy/agent-net/portable';
import { MEDIA_ENCRYPTED_HEADER_BYTES as HEADER, MEDIA_PLAINTEXT_CHUNK_BYTES as BLOCK } from '@cindy/agent-net-protocol';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import type { apiFetchRaw } from '@/api/client';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { installMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { clearMobileAgentNetMediaRoutes } from '@/device-link/agentNetMediaRouteStore';
import { installPeerStreamTransport, installPeerUpload } from '@/device-link/peerFileRegistry';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { i18n } from '@/i18n';
import { pendingUploadStage } from '@/session/attachments';
import type { MobileAttachmentFileHandle } from '@/session/mobileAttachmentSha256';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import {
  createMobileLocalAttachmentUploadController,
  type MobileLocalAttachmentUploadDeps,
  type PendingLocalAttachmentUpload,
} from '@/session/mobileLocalAttachmentUpload';

const MB = 1024 * 1024;
const SIZE = 10 * MB;
type Report = (loaded: number, total: number) => void;
type Send = (bytesSent: number) => void;
type PipelineDeps = NonNullable<Parameters<typeof uploadMobileAttachmentFromFile>[2]['deps']>;

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const cleanups: Array<() => void> = [];
beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });
beforeEach(() => {
  setMobileAuthOwner('synthetic-owner');
  setActiveSelfHostedRelay(null);
  clearMobileAgentNetMediaRoutes();
});
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.useRealTimers();
});

function composer(upload: MobileLocalAttachmentUploadDeps['upload'], onUploaded: () => void | Promise<void> = () => {}, size = SIZE) {
  let pending: readonly PendingLocalAttachmentUpload[] = [];
  const trail: string[] = [];
  const describeItem = (item: PendingLocalAttachmentUpload | undefined): string => {
    if (!item) return 'gone';
    if (item.failed) return 'failed';
    const stage = pendingUploadStage(item);
    return stage.kind === 'uploading' ? `${stage.percent}%` : stage.kind;
  };
  const controller = createMobileLocalAttachmentUploadController({
    preprocess: async (input) => ({ uri: input.uri, name: input.name, mimeType: input.mimeType, size: input.size }),
    statSize: async () => size,
    assertSize: () => {},
    upload,
    discard: () => {},
    onPendingChange: (next) => {
      pending = next;
      const label = describeItem(next[0]);
      if (trail.at(-1) !== label) trail.push(label);
    },
    onUploaded,
    onFailed: () => {},
  });
  return {
    controller,
    trail,
    shown: () => describeItem(pending[0]),
    current: () => pending[0],
    localId: () => pending[0]!.localId,
    add: (deviceId?: string) => controller.enqueue(
      [{ kind: 'file', uri: 'file:///synthetic/clip.mp4', name: 'clip.mp4', mimeType: 'video/mp4', size, deviceId }],
      { token: 'synthetic' },
    ),
  };
}

function pipeline(deps: Partial<PipelineDeps> = {}, size = SIZE) {
  return composer((candidate, uri, opts) => uploadMobileAttachmentFromFile(candidate, uri, {
    ...opts,
    deviceId: candidate.deviceId,
    deps: {
      snapshotFile: async (source: string) => ({ uri: source, size }),
      readFileChunk: async (_uri: string, _position: number, length: number) => Buffer.alloc(length, 1).toString('base64'),
      ...deps,
    },
  }), undefined, size);
}

const presign = (extra: Record<string, string> = {}) => (async () => ({
  putUrl: 'https://storage.invalid/put', key: 'synthetic/clip.mp4', expiresAt: 'x', ...extra,
})) as unknown as typeof apiFetchRaw;

describe('pending upload progress across routes', () => {
  it.each(['handle', 'base64'])('tracks slow file checks separately from upload bytes via %s', async reader => {
    vi.useFakeTimers();
    const size = reader === 'handle' ? 128 * MB : MB;
    const half = gate();
    const resume = gate();
    const transferring = gate();
    const finish = gate();
    const read = async (offset: number, length: number) => {
      if (offset === size / 2) {
        half.resolve();
        await resume.promise;
      }
      return new Uint8Array(length);
    };
    cleanups.push(installPeerUpload(async (_device, _uri, metadata, _signal, progress) => {
      progress!(size / 4, size);
      transferring.resolve();
      await finish.promise;
      return buildPeerAttachmentRef({ ...metadata, ticket: '22222222-2222-4222-8222-222222222222' });
    }));
    const view = pipeline(reader === 'handle' ? {
      readFileChunk: undefined,
      openFile: (): MobileAttachmentFileHandle => ({
        offset: 0,
        readBytes(length) { return read(this.offset!, length); },
        close() {},
      }),
    } : {
      readFileChunk: async (_, offset, length) => Buffer.from(await read(offset, length)).toString('base64'),
    }, size);
    view.add('synthetic-host');
    await vi.advanceTimersByTimeAsync(1_000);
    await half.promise;
    expect(view.shown()).toBe('preparing');
    expect(view.current()?.hashPercent).toBe(50);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.current()?.stalled).toBe(true);
    resume.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    await transferring.promise;
    expect(view.current()?.stalled).toBeFalsy();
    expect(view.current()?.hashPercent).toBeUndefined();
    expect(view.shown()).toBe('25%');
    finish.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
  });

  it.each([true, false])('shows only acknowledged plaintext while encrypted batches are pending (valid receipt: %s)', async valid => {
    const size = BLOCK + 17;
    const encryptedSize = HEADER + size + 32;
    const stages: string[] = [];
    const view = pipeline({}, size);
    cleanups.push(installMobileAgentNetMedia({
      available: () => true,
      requiresEncryption: () => true,
      upload: async options => {
        const result = await uploadNativeMedia({
          async request<T>() { return undefined as T; },
          async createMedia() { return { id: '1'.repeat(36), chunkBytes: HEADER + BLOCK + 16 }; },
          async putMediaChunk(_id, offset, body) {
            stages.push(view.shown());
            const received = offset + body.length;
            return { received: !valid && offset ? received - 1 : received, complete: received === encryptedSize };
          },
          async withMediaResponse() { throw new Error('unused'); },
        }, {
          async command<T>(input: Record<string, unknown>) {
            if (input.op === 'mediaCreateUpload') return { id: 1, header: Buffer.alloc(HEADER).toString('base64url'),
              size, encryptedSize, headerSha256: 'a'.repeat(64) } as T;
            if (input.op === 'mediaEncrypt') {
              return Buffer.alloc(Buffer.from(String(input.data), 'base64url').length + 16).toString('base64url') as T;
            }
            if (input.op === 'mediaFinish') return { sha256: 'b'.repeat(64) } as T;
            return undefined as T;
          },
          async destroy() {},
        }, 'peer', 'key', size, options.read, options);
        return { key: 'agent-net-v3/synthetic', sha256: result.sha256 };
      },
    }));
    view.add('synthetic-host');
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: valid ? 0 : 1 });
    expect(stages).toEqual(['0%', '99%']);
    expect(view.trail).toEqual(['preparing', '0%', '99%', ...(valid ? ['processing', 'gone'] : ['failed'])]);
  });

  it.each(['peer', 'oss', 'encrypted'] as const)('times the composer file stages through delivery via %s', async route => {
    vi.useFakeTimers();
    const sink = vi.fn();
    setMobileDebugSink(sink);
    cleanups.push(() => setMobileDebugSink(undefined));
    const size = 512;
    const advance = (ms: number) => vi.advanceTimersByTime(ms);
    if (route === 'peer') cleanups.push(installPeerUpload(async (_device, _uri, metadata) => {
      advance(37);
      return buildPeerAttachmentRef({ ...metadata, ticket: '22222222-2222-4222-8222-222222222222' });
    }));
    if (route === 'encrypted') cleanups.push(installMobileAgentNetMedia({
      available: () => true, requiresEncryption: () => true,
      upload: async () => { advance(37); return { key: 'agent-net-v3/synthetic', sha256: 'a'.repeat(64) }; },
    }));
    const view = pipeline({
      snapshotFile: async uri => { advance(11); return { uri, size }; },
      readFileChunk: async () => { advance(23); return Buffer.alloc(size).toString('base64'); },
      apiFetch: presign(),
      uploadFile: async () => { advance(37); return { status: 200 }; },
    }, size);
    view.add('synthetic-host');
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
    const trace = expect.any(Number);
    expect(sink).toHaveBeenCalledWith('debug', 'files', ['attachment snapshot', { trace, ms: 11 }]);
    const id = sink.mock.calls.find(([, , args]) => args[0] === 'attachment snapshot')![2][1].trace;
    if (route !== 'encrypted') expect(sink).toHaveBeenCalledWith('debug', 'files', ['attachment digest', { trace: id, ms: 23 }]);
    expect(sink).toHaveBeenCalledWith('debug', 'files', ['attachment transfer', { trace: id, route }]);
    expect(sink).toHaveBeenCalledWith('debug', 'files', ['attachment ready', expect.objectContaining({
      trace: id, route, transferToReadyMs: 37, totalMs: route === 'encrypted' ? 48 : 71,
    })]);
    expect(JSON.stringify(sink.mock.calls)).not.toMatch(/clip\.mp4|file:\/\/|synthetic-host/);
  });

  it('withdraws the direct percentage when the encrypted cloud route takes over', async () => {
    let lateDirect!: Report;
    const cloudStarted = gate();
    const cloudDone = gate();
    cleanups.push(
      installMobileAgentNetMedia({
        available: () => true,
        requiresEncryption: () => true,
        upload: async () => {
          cloudStarted.resolve();
          await cloudDone.promise;
          return { key: 'agent-net-v3/synthetic', sha256: 'a'.repeat(64) };
        },
      }),
      installPeerStreamTransport(() => true, () => 'direct'),
      installPeerUpload(async (_device, _uri, metadata, _signal, progress) => {
        lateDirect = progress!;
        progress!(metadata.size * 0.9, metadata.size);
        return null;
      }),
    );
    const view = pipeline();
    view.add('synthetic-host');
    await cloudStarted.promise;
    expect(view.shown()).toBe('preparing');
    lateDirect(SIZE * 0.95, SIZE);
    lateDirect(SIZE, SIZE);
    expect(view.shown()).toBe('preparing');
    cloudDone.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(view.trail).toEqual(['preparing', '90%', 'preparing', 'processing', 'gone']);
  });

  it.each([0.6, 1])('withdraws the encrypted cloud percentage (%s) before falling back to the computer', async (ratio) => {
    const size = 64 * 1024;
    let cloudReport!: Report;
    let peerReport!: Report;
    const peerStarted = gate();
    const finish = gate();
    const failure = Object.assign(new Error('AGENT_NET_NETWORK_ERROR'), { status: 0, code: 'AGENT_NET_NETWORK_ERROR' });
    cleanups.push(
      installMobileAgentNetMedia({
        available: () => true,
        requiresEncryption: () => true,
        upload: async (options) => {
          cloudReport = options.onProgress!;
          cloudReport(size * ratio, size);
          throw failure;
        },
      }),
      installPeerStreamTransport(() => true, () => 'relay'),
      installPeerUpload(async (_device, _uri, metadata, _signal, progress) => {
        peerReport = progress!;
        peerStarted.resolve();
        await finish.promise;
        return buildPeerAttachmentRef({ ...metadata, ticket: '22222222-2222-4222-8222-222222222222' });
      }),
    );
    const view = pipeline({}, size);
    view.add('synthetic-host');
    await peerStarted.promise;
    expect(view.shown()).toBe('preparing');
    peerReport(size * 0.2, size);
    expect(view.shown()).toBe('20%');
    cloudReport(size * 0.9, size);
    expect(view.shown()).toBe('20%');
    finish.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
  });

  it('withdraws the direct percentage before storage starts and ignores the old route afterwards', async () => {
    let lateDirect!: Report;
    const presigning = gate();
    const allowPresign = gate();
    const transfer = gate<Send>();
    const finish = gate();
    cleanups.push(installPeerUpload(async (_device, _uri, metadata, _signal, progress) => {
      lateDirect = progress!;
      progress!(metadata.size * 0.9, metadata.size);
      return null;
    }));
    const view = pipeline({
      apiFetch: (async () => {
        presigning.resolve();
        await allowPresign.promise;
        return { putUrl: 'https://storage.invalid/put', key: 'synthetic/clip.mp4', expiresAt: 'x' };
      }) as unknown as typeof apiFetchRaw,
      uploadFile: async (_url, _uri, _headers, opts) => {
        transfer.resolve(opts!.onProgress!);
        await finish.promise;
        return { status: 200 };
      },
    });
    view.add('synthetic-host');
    await presigning.promise;
    expect(view.shown()).toBe('preparing');
    allowPresign.resolve();
    const send = await transfer.promise;
    expect(view.shown()).toBe('preparing');
    send(MB * 0.3);
    lateDirect(SIZE * 0.95, SIZE);
    expect(view.shown()).toBe('3%');
    finish.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
  });

  it('withdraws a finished attempt when storage asks for a retry on the other route', async () => {
    const transfers: Send[] = [];
    const secondStarted = gate();
    const finish = gate();
    const view = pipeline({
      apiFetch: presign({ accelerateUrl: 'https://bucket.oss-accelerate.example/put' }),
      uploadFile: async (_url, _uri, _headers, opts) => {
        transfers.push(opts!.onProgress!);
        if (transfers.length === 1) {
          opts!.onProgress!(SIZE);
          return { status: 503 };
        }
        secondStarted.resolve();
        await finish.promise;
        return { status: 200 };
      },
    });
    view.add();
    await secondStarted.promise;
    expect(view.shown()).toBe('preparing');
    transfers[0]!(SIZE);
    expect(view.shown()).toBe('preparing');
    transfers[1]!(MB);
    expect(view.shown()).toBe('10%');
    finish.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(view.trail).toEqual(['preparing', 'processing', 'preparing', '10%', 'processing', 'gone']);
  });

  it('withdraws the percentage during the pause before a retry on the same route', async () => {
    vi.useFakeTimers();
    const secondStarted = gate();
    const finish = gate();
    let attempts = 0;
    const view = pipeline({
      apiFetch: presign(),
      uploadFile: async (_url, _uri, _headers, opts) => {
        attempts += 1;
        if (attempts === 1) {
          opts!.onProgress!(SIZE * 0.6);
          throw new Error('synthetic network loss');
        }
        secondStarted.resolve();
        await finish.promise;
        return { status: 200 };
      },
    });
    view.add();
    await vi.waitFor(() => expect(view.trail).toContain('60%'));
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    expect(view.shown()).toBe('preparing');
    await vi.advanceTimersByTimeAsync(800);
    await secondStarted.promise;
    finish.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
  });

  it.each([0.5, 1])('keeps a single %s MiB slice in processing until the computer confirms the file', async (mib) => {
    const size = mib * MB;
    const finishing = gate();
    const finish = gate();
    cleanups.push(installPeerUpload((_device, _uri, metadata, _signal, progress) => uploadPeerAttachment(
      metadata,
      async (_offset, length) => 'x'.repeat(length),
      async (request) => {
        if (request.op === 'begin') return { ticket: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
        if (request.op === 'finish') {
          finishing.resolve();
          await finish.promise;
        }
        return {};
      },
      () => {},
      (bytes) => progress?.(bytes, metadata.size),
      true,
    )));
    const view = pipeline({}, size);
    view.add('synthetic-host');
    await finishing.promise;
    expect(view.shown()).toBe('processing');
    finish.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(view.trail).toEqual(['preparing', 'processing', 'gone']);
  });

  it('never announces completion for a transfer the storage refuses', async () => {
    const view = pipeline({
      apiFetch: presign(),
      uploadFile: async (_url, _uri, _headers, opts) => {
        opts!.onProgress!(SIZE);
        return { status: 403 };
      },
    });
    view.add();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 1 });
    expect(view.trail).toEqual(['preparing', 'processing', 'failed']);
  });
});

describe('pending upload progress after the transfer', () => {
  function manual(onUploaded?: () => void | Promise<void>) {
    const calls: Array<{ report: Report; finish(): void; fail(): void }> = [];
    const waiting: Array<() => void> = [];
    const view = composer((candidate, _uri, opts) => new Promise((resolve, reject) => {
      calls.push({
        report: opts.onProgress!,
        finish: () => resolve({
          id: `synthetic-${calls.length}`, name: candidate.name, path: 'cindy-oss-attach://key/clip', ext: '.mp4', size: SIZE, category: 'file', mimeType: 'video/mp4',
        }),
        fail: () => reject(new Error('synthetic upload failure')),
      });
      waiting.shift()?.();
    }), onUploaded);
    const next = () => new Promise<void>((resolve) => { waiting.push(resolve); });
    return { ...view, calls, next };
  }

  it('times inactivity per file, including progress below one percent and final processing', async () => {
    vi.useFakeTimers();
    const copying = gate();
    const copied = gate();
    const view = manual(async () => { copying.resolve(); await copied.promise; });
    const started = view.next();
    view.add();
    await started;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(view.current()?.stalled).toBeFalsy();
    await vi.advanceTimersByTimeAsync(1);
    expect(view.current()?.stalled).toBe(true);
    const call = view.calls[0]!;
    call.report(10, SIZE);
    expect(view.current()?.stalled).toBeFalsy();
    await vi.advanceTimersByTimeAsync(20_000);
    call.report(11, SIZE);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(view.current()?.stalled).toBeFalsy();
    call.report(11, SIZE);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(view.current()?.stalled).toBe(true);
    call.finish();
    await copying.promise;
    expect(view.shown()).toBe('processing');
    expect(view.current()?.stalled).toBeFalsy();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.current()?.stalled).toBe(true);
    copied.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('forgets a stalled file on cancel, failure and retry', async () => {
    vi.useFakeTimers();
    const view = manual();
    const started = view.next();
    view.add();
    await started;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.current()?.stalled).toBe(true);
    view.controller.remove(view.localId());
    const again = view.next();
    view.add();
    await again;
    expect(view.current()?.stalled).toBeFalsy();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.current()?.stalled).toBe(true);
    view.calls[1]!.fail();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 1 });
    expect(view.current()?.stalled).toBeFalsy();
    const retry = view.next();
    view.controller.retry(view.localId(), { token: 'synthetic' });
    await retry;
    expect(view.current()?.stalled).toBeFalsy();
    view.controller.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows processing while the local copy runs and ignores callbacks from the finished transfer', async () => {
    const copying = gate();
    const copied = gate();
    const view = manual(async () => {
      copying.resolve();
      await copied.promise;
    });
    const started = view.next();
    view.add();
    await started;
    view.calls[0]!.report(SIZE * 0.4, SIZE);
    view.calls[0]!.finish();
    await copying.promise;
    expect(view.shown()).toBe('processing');
    view.calls[0]!.report(SIZE * 0.6, SIZE);
    expect(view.shown()).toBe('processing');
    copied.resolve();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(view.trail).toEqual(['preparing', '40%', 'processing', 'gone']);
  });

  it('starts over after the local copy fails and the user retries', async () => {
    let copies = 0;
    const view = manual(async () => {
      copies += 1;
      if (copies === 1) throw new Error('synthetic copy failure');
    });
    const started = view.next();
    view.add();
    await started;
    view.calls[0]!.report(SIZE, SIZE);
    view.calls[0]!.finish();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 1 });
    expect(view.shown()).toBe('failed');
    const restarted = view.next();
    view.controller.retry(view.localId(), { token: 'synthetic' });
    expect(view.shown()).toBe('preparing');
    await restarted;
    expect(view.shown()).toBe('preparing');
    view.calls[0]!.report(SIZE * 0.8, SIZE);
    expect(view.shown()).toBe('preparing');
    view.calls[1]!.report(SIZE * 0.2, SIZE);
    expect(view.shown()).toBe('20%');
    view.calls[1]!.finish();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 0 });
  });

  it('gives a file added again its own stage while the removed one is still copying', async () => {
    const copying = gate();
    const copied = gate();
    const view = manual(async () => {
      copying.resolve();
      await copied.promise;
    });
    const started = view.next();
    view.add();
    await started;
    view.calls[0]!.report(SIZE, SIZE);
    view.calls[0]!.finish();
    await copying.promise;
    expect(view.shown()).toBe('processing');
    view.controller.remove(view.localId());
    expect(view.shown()).toBe('gone');
    const again = view.next();
    view.add();
    await again;
    expect(view.shown()).toBe('preparing');
    view.calls[0]!.report(SIZE * 0.5, SIZE);
    expect(view.shown()).toBe('preparing');
    view.calls[1]!.report(SIZE * 0.2, SIZE);
    copied.resolve();
    expect(view.shown()).toBe('20%');
    view.calls[1]!.fail();
    expect(await view.controller.waitForIdle()).toEqual({ failedCount: 1 });
    expect(view.shown()).toBe('failed');
  });
});
