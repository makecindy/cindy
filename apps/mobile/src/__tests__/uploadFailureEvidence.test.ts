import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { StructuredDiagnosticsReporter, type StructuredDiagnosticEvent } from '@cindy/maker-shared/diagnostic-events';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { apiFetchRaw } from '@/api/client';
import { buildMediaUploadFailureDiagnostic } from '@/debug/structuredDiagnosticEvents';
import { uploadFailureReason, type UploadFailurePoint } from '@/debug/uploadFailureEvidence';
import { installMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { clearMobileAgentNetMediaRoutes } from '@/device-link/agentNetMediaRouteStore';
import { installPeerStreamTransport, installPeerUpload } from '@/device-link/peerFileRegistry';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { i18n } from '@/i18n';
import { AttachmentCopyError, attachmentFailureDiagnostic } from '@/session/attachmentUploadFailure';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import {
  createMobileLocalAttachmentUploadController,
  type MobileLocalAttachmentUploadCandidate,
  type MobileLocalAttachmentUploadDeps,
} from '@/session/mobileLocalAttachmentUpload';

const SECRET_PATH = 'file:///data/user/0/app/cache/ImagePicker/alice-passport.jpg';
const coded = (code: string, message = `failed for ${SECRET_PATH}`) => Object.assign(new Error(message), { code });

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

beforeEach(() => {
  setMobileAuthOwner('alice');
  setActiveSelfHostedRelay(null);
  clearMobileAgentNetMediaRoutes();
});

interface Failure { error: unknown; at: UploadFailurePoint }

function diagnosticOf({ error, at }: Failure, sizeBytes = 4) {
  const diagnostic = attachmentFailureDiagnostic(error, (key) => i18n.t(key));
  if (!diagnostic.report) throw new Error('expected a reported failure');
  return buildMediaUploadFailureDiagnostic({
    error: diagnostic.error, uploadKind: 'image', mimeType: 'image/jpeg', sizeBytes, stage: 'composer', at,
  });
}

async function queuedEvents(...failures: Failure[]): Promise<StructuredDiagnosticEvent[]> {
  const sent: StructuredDiagnosticEvent[] = [];
  let now = 1_000;
  const reporter = new StructuredDiagnosticsReporter({
    storage: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
    sendBatch: async ({ events }) => { sent.push(...events); return { ok: true }; },
    getAuthScope: () => 'scope', getOnline: () => true, getBuildVersion: () => '1', getRoute: () => '/',
    getLocale: () => 'zh-CN', getPlatformMeta: () => ({}), now: () => now, randomId: () => `id-${now}`,
    scheduleTimer: () => () => undefined, enabled: true,
  });
  await reporter.start();
  for (const failure of failures) {
    expect(reporter.record(diagnosticOf(failure))).toBe(true);
    now += 1_000;
  }
  await reporter.flush({ force: true });
  reporter.dispose();
  expect(JSON.stringify(sent)).not.toMatch(/alice|passport|file:|https?:/);
  return sent;
}

const reported = async (failure: Failure) => (await queuedEvents(failure))[0];

type UploadOptions = Parameters<typeof uploadMobileAttachmentFromFile>[2];

async function failedUpload(deps: NonNullable<UploadOptions['deps']>, options: Partial<UploadOptions> = {}): Promise<Failure> {
  const at: UploadFailurePoint = { phase: 'upload' };
  return uploadMobileAttachmentFromFile(
    { name: 'alice-passport.jpg', size: 4, mimeType: 'image/jpeg' },
    SECRET_PATH,
    {
      token: 'token',
      at,
      ...options,
      deps: {
        apiFetch: vi.fn(async () => ({ putUrl: 'https://oss.example/upload', key: 'uploads/photo.jpg' })) as unknown as typeof apiFetchRaw,
        readFileChunk: async (_uri, _offset, length) => Buffer.alloc(length, 0x78).toString('base64'),
        uploadFile: async () => ({ status: 200 }),
        ...deps,
      },
    },
  ).then(() => { throw new Error('expected a failed upload'); }, (error: unknown) => ({ error, at }));
}

const api = (work: () => Promise<unknown>) => work as unknown as typeof apiFetchRaw;

describe('upload failure evidence', () => {
  it('separates a changed file size from a copy that could not read the source', async () => {
    expect(await reported(await failedUpload({ snapshotFile: async (uri) => ({ uri, size: 5 }) }))).toMatchObject({
      code: 'UPLOAD_FAILED', meta: { phase: 'snapshot', reason: 'SOURCE_SIZE_CHANGED' },
    });
    expect(await reported(await failedUpload({ snapshotFile: async () => {
      throw new AttachmentCopyError(i18n.t('composer.upload.copyFailed'), {
        cause: coded('ERR_UNEXPECTED', `java.io.FileNotFoundException: ${SECRET_PATH} (Permission denied)`),
      });
    } }))).toMatchObject({ code: 'UPLOAD_FAILED', meta: { phase: 'snapshot', reason: 'EACCES' } });
  });

  it.each([
    ['NETWORK_UNAVAILABLE', new Error('unexpected end of stream')],
    ['IO_ERROR', coded('IO_ERROR', 'unexpected end of stream')],
    ['ECONNRESET', coded('IO_ERROR', 'Connection reset')],
  ])('keeps %s from a storage upload that ran out of retries', async (reason, thrown) => {
    vi.useFakeTimers();
    let failure: Failure;
    try {
      const work = failedUpload({ uploadFile: async () => { throw thrown; } });
      await vi.runAllTimersAsync();
      failure = await work;
    } finally { vi.useRealTimers(); }
    expect(await reported(failure)).toMatchObject({ meta: { phase: 'oss', reason } });
  });

  it('records only the relay step when an earlier direct transfer was not delivered', async () => {
    const off = installPeerUpload(async () => null);
    try {
      const failure = await failedUpload({
        uploadFile: async () => ({ status: 403, body: '<Code>AccessDenied</Code>' }),
      }, { deviceId: 'computer' });
      expect(await reported(failure)).toMatchObject({ meta: { phase: 'oss', httpStatus: 403 } });
    } finally { off(); }
  });

  it.each(['FILE_PEER_RESET', 'AGENT_NET_OWNER_CHANGED'])('keeps the direct step and the thrown error for %s', async (message) => {
    const thrown = new Error(message);
    const off = installPeerUpload(async () => { throw thrown; });
    try {
      const failure = await failedUpload({}, { deviceId: 'computer' });
      expect(failure.error).toBe(thrown);
      expect(Object.getOwnPropertyNames(thrown).sort()).toEqual(['message', 'stack']);
      expect(await reported(failure)).toMatchObject({ meta: { phase: 'peer', reason: message } });
    } finally { off(); }
  });

  it.each([
    ['encrypted', 'AGENT_NET_NETWORK_ERROR', async () => null, undefined],
    ['peer', 'FILE_PEER_RESET', async () => { throw new Error('FILE_PEER_RESET'); }, undefined],
    ['digest', 'ERR_FILE_NOT_READABLE', async () => null, async () => { throw coded('ERR_FILE_NOT_READABLE'); }],
  ] satisfies Array<[string, string, () => Promise<null>, (() => Promise<string>) | undefined]>)(
    'names the %s step after an encrypted upload falls back to the computer', async (phase, reason, peer, readFileChunk) => {
      const offPeer = installPeerUpload(peer);
      const offStream = installPeerStreamTransport(() => true, () => 'relay');
      const offMedia = installMobileAgentNetMedia({
        available: () => true, requiresEncryption: () => true,
        upload: async () => { throw Object.assign(new Error('AGENT_NET_NETWORK_ERROR'), { status: 0, code: 'AGENT_NET_NETWORK_ERROR' }); },
      });
      try {
        expect(await reported(await failedUpload(readFileChunk ? { readFileChunk } : {}, { deviceId: 'computer' })))
          .toMatchObject({ meta: { phase, reason } });
      } finally { offMedia(); offStream(); offPeer(); }
    },
  );

  it('does not blame the local copy when the route changes while hashing', async () => {
    const peer = vi.fn(async () => null);
    const offPeer = installPeerUpload(peer);
    const offStream = installPeerStreamTransport(() => true, () => 'direct');
    const offMedia = installMobileAgentNetMedia({
      available: () => true, requiresEncryption: () => true, upload: async () => { throw new Error('unexpected encrypted upload'); },
    });
    try {
      const failure = await failedUpload({ readFileChunk: async (_uri, _offset, length) => {
        setMobileAuthOwner('bob');
        return Buffer.alloc(length, 0x78).toString('base64');
      } }, { deviceId: 'computer' });
      expect(peer).not.toHaveBeenCalled();
      expect(await reported(failure)).toMatchObject({ meta: { phase: 'peer', reason: 'AGENT_NET_OWNER_CHANGED' } });
    } finally { offMedia(); offStream(); offPeer(); }
  });

  it.each(['digest', 'presign'] as const)('names %s when it fails first and both steps throw the same error', async (first) => {
    vi.useFakeTimers();
    try {
      const shared = coded('INVALID_RESPONSE');
      const reject: Partial<Record<'digest' | 'presign', () => void>> = {};
      const started: Promise<void>[] = [];
      const gate = (step: 'digest' | 'presign') => {
        let begin = () => undefined as void;
        started.push(new Promise((resolve) => { begin = () => { resolve(); }; }));
        return () => new Promise<never>((_resolve, fail) => { reject[step] = () => { fail(shared); }; begin(); });
      };
      const work = failedUpload({ readFileChunk: gate('digest'), apiFetch: api(gate('presign')) });
      await Promise.all(started);
      reject[first]!();
      await vi.advanceTimersByTimeAsync(0);
      reject[first === 'digest' ? 'presign' : 'digest']!();
      const failure = await work;
      expect(failure.error).toBe(shared);
      expect(failure.at.phase).toBe(first);
    } finally { vi.useRealTimers(); }
  });

  it('keeps two failures within ten seconds apart when only the step or only the reason differs', async () => {
    const reset = new Error('FILE_PEER_RESET');
    const timeout = new Error('FILE_PEER_CLOSED');
    const events = await queuedEvents(
      { error: reset, at: { phase: 'peer' } },
      { error: reset, at: { phase: 'oss' } },
      { error: timeout, at: { phase: 'oss' } },
      { error: timeout, at: { phase: 'oss' } },
    );
    expect(events.map(({ meta }) => [meta?.phase, meta?.reason, meta?.repeatCount])).toEqual([
      ['peer', 'FILE_PEER_RESET', undefined],
      ['oss', 'FILE_PEER_RESET', undefined],
      ['oss', 'FILE_PEER_CLOSED', 2],
    ]);
  });

  it('does not describe a missing size as a small image', () => {
    const failure: Failure = { error: new Error('x'), at: { phase: 'source' } };
    expect(diagnosticOf(failure, 0).meta).not.toHaveProperty('sizeBucket');
    expect(diagnosticOf(failure, 4).meta).toMatchObject({ sizeBucket: '<1MB' });
  });

  it('keeps unfamiliar text and codes out of the reason', () => {
    for (const error of [new Error(SECRET_PATH), SECRET_PATH, null, undefined, 7]) expect(uploadFailureReason(error)).toBe('UNCODED');
    expect(uploadFailureReason(coded('alice-passport'))).toBe('UNLISTED_CODE');
    expect(uploadFailureReason({ get code(): string { throw new Error('getter exploded'); } })).toBe('UNCODED');
    const loop = new Error('loop');
    loop.cause = loop;
    expect(uploadFailureReason(loop)).toBe('UNCODED');
  });

  it.each([
    ['ERR_PHOTO_LOAD', coded('ERR_PHOTO_LOAD', 'failed for file:///cache/ENOENT.jpg')],
    ['ERR_UNEXPECTED', coded('ERR_UNEXPECTED', 'failed for file:///cache/my ENOENT.jpg')],
    ['ERR_UNEXPECTED', coded('ERR_UNEXPECTED', "could not open '/data/com.app.cindy/broken pipe.png'")],
    ['ERR_UNEXPECTED', coded('ERR_UNEXPECTED', 'GET https://files.example/a/ENOENT?name=EACCES failed')],
    ['ERR_UNEXPECTED', coded('ERR_UNEXPECTED', 'failed for file:///cache/IMG (ENOENT).jpg')],
    ['ERR_UNEXPECTED', coded('ERR_UNEXPECTED', "failed for file:///cache/alice's ENOENT.jpg")],
    ['ERR_UNEXPECTED', coded('ERR_UNEXPECTED', 'GET https://files.example/a.jpg?name=EACCES failed')],
    ['UNLISTED_CODE', coded('/cache/ENOENT.jpg', 'failed')],
    ['EACCES', coded('EACCES', '没有权限')],
    ['ENOSPC', coded('EDQUOT', '空间不足')],
    ['UPLOAD_FILE_MISSING', coded('UPLOAD_START_FAILED', 'UPLOAD_FILE_MISSING')],
    ['ENOENT', coded('ERR_UNEXPECTED', `source '${SECRET_PATH}' does not exist`)],
    ['ENOENT', coded('ERR_UNEXPECTED', '/data/my photo.jpg: open failed: ENOENT (No such file or directory)')],
    ['ERR_PHOTO_LOAD', Object.assign(coded('ERR_PHOTO_LOAD'), { cause: coded('ERR_UNEXPECTED') })],
  ])('reads %s from the evidence and not from a location', (reason, error) => {
    expect(uploadFailureReason(error)).toBe(reason);
  });
});

describe('composer upload failure evidence', () => {
  const picked: MobileLocalAttachmentUploadCandidate = { kind: 'image', uri: SECRET_PATH, name: 'alice-passport.jpg', size: 0 };

  function composer(overrides: Partial<MobileLocalAttachmentUploadDeps>) {
    const failures: Failure[] = [];
    const controller = createMobileLocalAttachmentUploadController({
      preprocess: async ({ uri, name, mimeType, size }) => ({ uri, name, mimeType, size }),
      statSize: async () => 4,
      assertSize: () => undefined,
      upload: async () => ({
        id: 'a', name: 'a.jpg', path: 'cindy-oss-attach://key/a', ext: '.jpg', size: 4, category: 'image', mimeType: 'image/jpeg',
      }),
      discard: () => undefined,
      onPendingChange: () => undefined,
      onUploaded: () => undefined,
      onFailed: (error, _localId, _candidate, at) => { failures.push({ error, at }); },
      ...overrides,
    });
    return { controller, failures };
  }

  const fileUpload = (snapshotFile: NonNullable<UploadOptions['deps']>['snapshotFile']): MobileLocalAttachmentUploadDeps['upload'] =>
    (candidate, fileUri, options) => uploadMobileAttachmentFromFile(candidate, fileUri, {
      ...options, deps: { snapshotFile, readFileChunk: async (_uri, _offset, length) => Buffer.alloc(length).toString('base64') },
    });

  it.each<[
    string, string, Partial<MobileLocalAttachmentUploadDeps>, MobileLocalAttachmentUploadCandidate, () => string | Promise<string | null>,
  ]>([
    ['token', 'ERR_UNEXPECTED', {}, picked, () => Promise.reject(coded('ERR_UNEXPECTED'))],
    ['source', 'ERR_PHOTO_LOAD', {}, {
      ...picked, resolve: async () => { throw new Error(i18n.t('composer.upload.noImageRead'), { cause: coded('ERR_PHOTO_LOAD') }); },
    }, () => 'token'],
    ['preprocess', 'JS_ERROR', { preprocess: async () => { throw new TypeError('undefined is not a function'); } }, picked, () => 'token'],
    ['upload', 'UPLOAD_ERROR', { upload: async () => { throw coded('UPLOAD_ERROR'); } }, picked, () => 'token'],
    ['upload', 'UPLOAD_ERROR', { upload: () => { throw coded('UPLOAD_ERROR'); } }, picked, () => 'token'],
    ['retain', 'ENOSPC', { onUploaded: async () => {
      throw new AttachmentCopyError('copy', { cause: coded('ERR_UNEXPECTED', 'write failed: ENOSPC (No space left on device)') });
    } }, picked, () => 'token'],
  ])('reports the %s step with %s', async (phase, reason, overrides, candidate, token) => {
    const { controller, failures } = composer(overrides);
    controller.enqueue([candidate], { token: token() });
    await controller.waitForIdle();
    expect(await reported(failures[0]!)).toMatchObject({ meta: { phase, reason } });
  });

  it('blames the sign-in step when no token is available', async () => {
    const { controller, failures } = composer({});
    controller.enqueue([picked], { token: Promise.resolve(null) });
    await controller.waitForIdle();
    expect(failures.map(({ at }) => at)).toEqual([{ phase: 'token' }]);
  });

  it('keeps the source step when reading the picked photo times out', async () => {
    vi.useFakeTimers();
    const { controller, failures } = composer({});
    try {
      controller.enqueue([{ ...picked, resolve: () => new Promise(() => undefined) }], { token: 'token' });
      await vi.advanceTimersByTimeAsync(180_000);
    } finally { vi.useRealTimers(); }
    expect(await reported(failures[0]!)).toMatchObject({ code: 'UPLOAD_TIMEOUT', meta: { phase: 'source', reason: 'TIMEOUT' } });
  });

  it('keeps each step when concurrent uploads throw the same error', async () => {
    const shared = coded('ERR_FILE_NOT_READABLE');
    const { controller, failures } = composer({
      preprocess: async ({ uri, name, mimeType, size }) => {
        if (name === 'broken.jpg') throw shared;
        return { uri, name, mimeType, size };
      },
      upload: fileUpload(async () => { throw shared; }),
    });
    controller.enqueue([picked, { ...picked, name: 'broken.jpg' }], { token: 'token' });
    await controller.waitForIdle();
    expect(failures.map(({ error }) => error)).toEqual([shared, shared]);
    expect(failures.map(({ at }) => at.phase).sort()).toEqual(['preprocess', 'snapshot']);
  });

  it('starts every retry with fresh evidence', async () => {
    const shared = coded('ERR_FILE_NOT_READABLE');
    let attempts = 0;
    const localIds: string[] = [];
    const failures: Failure[] = [];
    const { controller } = composer({
      upload: fileUpload(async (uri) => {
        attempts += 1;
        if (attempts === 1) return { uri, size: 5 };
        throw shared;
      }),
      onFailed: (error, localId, _candidate, at) => { localIds.push(localId); failures.push({ error, at }); },
    });
    controller.enqueue([picked], { token: 'token' });
    await controller.waitForIdle();
    controller.retry(localIds[0]!, { token: 'token' });
    await controller.waitForIdle();
    expect(failures.map(({ at }) => at)).toEqual([{ phase: 'snapshot', reason: 'SOURCE_SIZE_CHANGED' }, { phase: 'snapshot' }]);
  });

  it('keeps each step when a retry throws the same error again', async () => {
    const shared = coded('ERR_FILE_NOT_READABLE');
    const localIds: string[] = [];
    const failures: Failure[] = [];
    const { controller } = composer({
      statSize: vi.fn(async () => 4).mockRejectedValueOnce(shared),
      upload: fileUpload(async () => { throw shared; }),
      onFailed: (error, localId, _candidate, at) => { localIds.push(localId); failures.push({ error, at }); },
    });
    controller.enqueue([picked], { token: 'token' });
    await controller.waitForIdle();
    controller.retry(localIds[0]!, { token: 'token' });
    await controller.waitForIdle();
    expect(failures).toEqual([{ error: shared, at: { phase: 'source' } }, { error: shared, at: { phase: 'snapshot' } }]);
  });

  it.each([true, false])('keeps the failed step while a handoff is pending (adopted: %s)', async (adopted) => {
    vi.useFakeTimers();
    try {
      let point: UploadFailurePoint | undefined;
      let failUpload = () => undefined as void;
      let begin = () => undefined as void;
      const started = new Promise<void>((resolve) => { begin = () => { resolve(); }; });
      const { controller, failures } = composer({
        upload: (_candidate, _uri, options) => new Promise((_resolve, reject) => {
          point = options.at;
          point!.phase = 'oss';
          failUpload = () => { reject(coded('IO_ERROR')); };
          begin();
        }),
      });
      controller.enqueue([picked], { token: 'token' });
      await started;
      const handoff = controller.beginHandoff();
      failUpload();
      await vi.advanceTimersByTimeAsync(0);
      expect(failures).toEqual([]);
      point!.phase = 'presign';
      handoff.release(adopted, adopted ? { adopt: () => ({ key: 'key', prefix: 'prefix' }) } : undefined);
      await controller.waitForIdle();
      expect(failures.map(({ at }) => at)).toEqual(adopted ? [] : [{ phase: 'oss' }]);
    } finally { vi.useRealTimers(); }
  });
});
