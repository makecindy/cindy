import { classifySyncErrorCode } from './syncErrorCode';
import { DeviceLinkError } from '@cindy/device-link';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS } from '@cindy/maker-shared/device-link-contract';
import { MAX_META_KEYS, sanitizeStructuredDiagnosticEvent } from '@cindy/maker-shared/diagnostic-events';
import {
  buildJsErrorDiagnostic,
  buildLaunchJsCrashDiagnostic,
  buildNativeCrashDiagnostic,
  buildRemoteDesktopMediaFallbackDiagnostic,
  buildJsStallDiagnostic,
  buildMediaUploadFailureDiagnostic,
  buildProjectCatalogReadFailureDiagnostic,
  buildSyncFailureDiagnostic,
  buildTurnConfigDiagnostic,
  recordJsErrorDiagnostic,
  recordMobileHealth,
  recordMediaUploadFailureDiagnostic,
  recordSyncFailureDiagnostic,
  recordTurnConfigDiagnostic,
  resetSyncDiagnosticThrottle,
  resetMobileHealthThrottle,
  setStructuredDiagnosticSink,
  SYNC_DIAGNOSTIC_THROTTLE_MS,
} from './structuredDiagnosticEvents';

function sanitized(input: Parameters<typeof sanitizeStructuredDiagnosticEvent>[0]) {
  return sanitizeStructuredDiagnosticEvent(input, { fallbackTs: 1 });
}

function queued(input: Parameters<typeof sanitizeStructuredDiagnosticEvent>[0]) {
  return sanitizeStructuredDiagnosticEvent(input, { fallbackTs: 1, maxMetaKeys: MAX_META_KEYS - 1 });
}

const stallContext = {
  heapMiBTotal: 1572, heapSizeMiBTotal: 1700, externalMiBTotal: 12, gcCount: 88,
  historyConsumerCount: 3, storeSubscriberCount: 24, mountedWebViewCount: 1,
};
const heapContext = {
  heapSizeMiBTotal: 1856, externalMiBTotal: 64, historyMessageCount: 412, historyConsumerCount: 4, detachedCount: 2,
  storeSubscriberCount: 31,
};

afterEach(() => {
  setStructuredDiagnosticSink(null);
  resetSyncDiagnosticThrottle();
});

describe('structured diagnostic events', () => {
  it('retains distinct file templates through sanitization and drops runtime paths', () => {
    for (const route of ['/', '/(auth)/login', '/settings', '/plugins', '/sessions/new', '/sessions/[sessionId]',
      '/devices/desktop/[deviceId]', '/resources/[collectionId]', '/resources/[collectionId]/[resourceId]',
      '/companions/groups/[groupId]', '/companions/direct/[threadId]', '/companions/cloud/[actorId]']) {
      expect(sanitized(buildJsStallDiagnostic(6000, { route }))?.route).toBe(route);
    }
    const stall = sanitized(buildJsStallDiagnostic(6000, { route: '/sessions/alice?token=secret', foregroundElapsedMs: Infinity }));
    expect(stall?.route).toBe('other');
    expect(stall?.meta).not.toHaveProperty('foregroundElapsedMs');
  });

  it('preserves allowlisted mobile reasons and unwraps IPC errors', () => {
    for (const [error, reason] of [
      [{ code: 'IPC_ERROR', message: '[IPC_ERROR] [INVOKE_TIMEOUT] /Users/alice' }, 'SYNC_INVOKE_TIMEOUT'],
      [{ code: 'IPC_ERROR', message: 'alice@example.com' }, 'SYNC_IPC_ERROR'],
      [{ code: 'DEVICE_UNRESPONSIVE' }, 'SYNC_UNRESPONSIVE'],
      [{ code: 'PRECONDITION_FAILED' }, 'SYNC_PRECONDITION_FAILED'],
    ] as const) {
      expect(buildSyncFailureDiagnostic({ phase: 'pending', errorCode: classifySyncErrorCode(error) })?.meta).toMatchObject({ reason });
    }
    expect(buildSyncFailureDiagnostic({ phase: 'pending', errorCode: 'SYNC_ALICE' })?.meta).toMatchObject({ reason: 'SYNC_FAILED' });
  });

  it.each([
    ['Encrypted transport required', 'SYNC_ENCRYPTION_REQUIRED'],
    ['Untrusted transport mode', 'SYNC_UNTRUSTED_TRANSPORT'],
    ['Transport disabled by current host policy', 'SYNC_TRANSPORT_DISABLED'],
    ["channel 'device-link:subscribe' not allowed remotely", 'SYNC_CHANNEL_NOT_ALLOWED'],
    ['Encrypted transport required by alice@example.com', 'SYNC_CHANNEL_NOT_ALLOWED'],
  ])('separates transport refusals from channel denials without the original text: %s', (message, reason) => {
    const errorCode = classifySyncErrorCode(new DeviceLinkError('CHANNEL_NOT_ALLOWED', message));
    expect(queued(buildSyncFailureDiagnostic({ phase: 'subscription', errorCode, elapsedMs: 3487 })!)).toMatchObject({
      code: 'SYNC_CHANNEL_NOT_ALLOWED',
      message: 'sync phase failed',
      meta: { source: 'recovery', phase: 'subscription', reason, elapsedMs: 3487 },
    });
  });

  it.each([
    ['SYNC_PEER_APP_DISCONNECTED', new Error('CINDY_UPSTREAM_DISCONNECTED')],
    ['SYNC_PEER_APP_UPGRADING', new Error('CINDY_APP_UPGRADING')],
    ['SYNC_PEER_APP_UPGRADING', new Error('CINDY_DAEMON_UPGRADING')],
    ['SYNC_PEER_APP_SWITCHING', new Error('CINDY_UPSTREAM_SUPERSEDED')],
    ['SYNC_PEER_APP_SWITCHING', new Error('REMOTE_DAEMON_STOPPED')],
    ['SYNC_PEER_APP_SWITCHING', new Error('DAEMON_OWNER_UNAVAILABLE')],
    ['SYNC_PEER_APP_TIMEOUT', new Error('UPSTREAM_INVOKE_TIMEOUT')],
    ['SYNC_BAD_REQUEST', new DeviceLinkError('BAD_REQUEST', 'private detail')],
  ])('reports %s under the existing outer code without the original text: %s', (reason, error) => {
    const event = queued(buildSyncFailureDiagnostic({ phase: 'subscription', errorCode: classifySyncErrorCode(error) })!);
    expect(event).toMatchObject({ code: 'SYNC_FAILED', meta: { phase: 'subscription', reason } });
    expect(JSON.stringify(event)).not.toContain(error.message);
  });

  it('gives every known unavailable-app marker a named reason', () => {
    for (const marker of PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS) {
      expect(classifySyncErrorCode(new Error(marker)), marker).toMatch(/^SYNC_PEER_APP_/);
    }
  });

  it('does not name a computer app state from text that only mentions it', () => {
    for (const message of ['CINDY_UPSTREAM_DISCONNECTED at private-host', 'private CINDY_APP_UPGRADING']) {
      expect(classifySyncErrorCode(new Error(message))).toBe('SYNC_FAILED');
    }
  });

  it('keeps the channel denial when reading the error message throws', () => {
    const errorCode = classifySyncErrorCode({
      code: 'CHANNEL_NOT_ALLOWED',
      get message() { throw new Error('private'); },
    });
    expect(buildSyncFailureDiagnostic({ phase: 'subscription', errorCode })).toMatchObject({
      code: 'SYNC_CHANNEL_NOT_ALLOWED',
      meta: { phase: 'subscription', reason: 'SYNC_CHANNEL_NOT_ALLOWED' },
    });
  });

  it('keeps a missing task distinguishable from an unrecognized projection failure', () => {
    const report = (message: string) => buildSyncFailureDiagnostic({
      phase: 'projection', errorCode: classifySyncErrorCode(new Error(message)),
    });
    expect(report('[NOT_FOUND] Session private-id not found')).toMatchObject({
      code: 'SYNC_FAILED', meta: { phase: 'projection', reason: 'SYNC_NOT_FOUND' },
    });
    expect(report('unexpected private detail')).toMatchObject({
      code: 'SYNC_FAILED', meta: { phase: 'projection', reason: 'SYNC_FAILED' },
    });
  });

  it('maps render and uncaught JS errors with numeric frames and closed-enum context without free text', () => {
    const render = sanitized(buildJsErrorDiagnostic('render', {
      name: 'RangeError',
      component: 'session-messages',
      reason: 'invalid_time_value',
      source: 'ota:9a73f4be6e2a44a8a749e812c96a6770',
      line1: 354941,
      column1: 67,
      line2: 12004,
      column2: 18,
      line3: 980,
      column3: 4,
    }));
    expect(render).toEqual({
      ts: 1,
      level: 'error',
      category: 'react-error',
      code: 'JS_RENDER_ERROR',
      message: 'render error',
      stack: '#1 354941:67\n#2 12004:18\n#3 980:4',
      meta: {
        errorName: 'RangeError',
        line: 354941,
        column: 67,
        component: 'session-messages',
        reason: 'invalid_time_value',
        source: 'ota:9a73f4be6e2a44a8a749e812c96a6770',
        fatal: false,
        handled: true,
      },
    });
    const partial = sanitized(buildJsErrorDiagnostic('render', {
      name: 'TypeError',
      component: 'PrivateComponent /Users/alice',
      reason: 'secret chat text',
      source: 'https://evil.example/bundle.js',
      line1: 10,
      column1: 20,
      line2: 3,
    }));
    expect(partial).toEqual({
      ts: 1,
      level: 'error',
      category: 'react-error',
      code: 'JS_RENDER_ERROR',
      message: 'render error',
      stack: '#1 10:20',
      meta: { errorName: 'TypeError', line: 10, column: 20, fatal: false, handled: true },
    });
    const uncaught = sanitized(buildJsErrorDiagnostic('uncaught', { name: 'Secret user@example.com' }));
    expect(uncaught).toMatchObject({ category: 'runtime-error', code: 'JS_UNCAUGHT_ERROR', meta: { errorName: 'other', fatal: true } });
    expect(uncaught?.stack).toBeUndefined();
  });

  it('uploads every retained frame of a nested update loop without truncation or redaction', () => {
    const frames = Array.from({ length: 16 }, (_, index) => [978_500 + index, 90 + index] as const);
    const event = sanitized(buildJsErrorDiagnostic('render', {
      name: 'Error', component: 'group-reading', reason: 'react_error_185',
      ...Object.fromEntries(frames.flatMap(([line, column], index) => [[`line${index + 1}`, line], [`column${index + 1}`, column]])),
    }));
    expect(event?.stack).toBe(frames.map(([line, column], index) => `#${index + 1} ${line}:${column}`).join('\n'));
    expect(event?.meta).toMatchObject({ component: 'group-reading', reason: 'react_error_185' });
  });

  it('classifies recovery failures with the shared sync codes and skips cancellations', () => {
    expect(sanitized(buildSyncFailureDiagnostic({ phase: 'history', errorCode: 'SYNC_INVOKE_TIMEOUT', elapsedMs: 812.4, count: 3 })!)).toMatchObject({
      category: 'sync-error',
      code: 'SYNC_TIMEOUT',
      meta: { source: 'recovery', phase: 'history', reason: 'SYNC_INVOKE_TIMEOUT', elapsedMs: 812, itemCount: 3 },
    });
    expect(buildSyncFailureDiagnostic({ phase: 'subscription', errorCode: 'SYNC_PEER_RESET' })!.code).toBe('SYNC_PEER_RESET');
    expect(buildSyncFailureDiagnostic({ phase: 'pending', errorCode: 'SYNC_ACCESS_REVOKED' })!.code).toBe('SYNC_UNAUTHORIZED');
    expect(buildSyncFailureDiagnostic({ phase: 'pending', errorCode: 'SYNC_BACKPRESSURE' })!.code).toBe('SYNC_BACKPRESSURE');
    expect(buildSyncFailureDiagnostic({ phase: 'goal', errorCode: 'not a code' })).toMatchObject({ code: 'SYNC_FAILED', meta: { reason: 'SYNC_FAILED' } });
    expect(buildSyncFailureDiagnostic({ phase: '/Users/alice', errorCode: 'SYNC_FAILED' })!.meta).toMatchObject({ phase: 'other' });
    for (const expected of ['SYNC_ABORTED', 'SYNC_DEVICE_OFFLINE', 'SYNC_NOT_CONNECTED', 'SYNC_LINK_NOT_OPEN', 'SYNC_AUTH_EXPIRED']) {
      expect(buildSyncFailureDiagnostic({ phase: 'history', errorCode: expected })).toBeNull();
    }
  });

  it('reports distinct allowlisted reasons in the same phase and throttles repeats', () => {
    const sink = vi.fn();
    setStructuredDiagnosticSink(sink);
    recordSyncFailureDiagnostic({ phase: 'pending', errorCode: 'SYNC_NOT_FOUND' }, 1_000);
    recordSyncFailureDiagnostic({ phase: 'pending', errorCode: 'SYNC_PERMISSION_DENIED' }, 1_000);
    recordSyncFailureDiagnostic({ phase: 'pending', errorCode: 'SYNC_NOT_FOUND' }, 2_000);
    expect(sink.mock.calls.map(([event]) => sanitized(event))).toMatchObject([
      { code: 'SYNC_FAILED', meta: { phase: 'pending', reason: 'SYNC_NOT_FOUND' } },
      { code: 'SYNC_FAILED', meta: { phase: 'pending', reason: 'SYNC_PERMISSION_DENIED' } },
    ]);
  });

  it('rate-limits repeated sync failures per code and phase', () => {
    const sink = vi.fn();
    setStructuredDiagnosticSink(sink);
    recordSyncFailureDiagnostic({ phase: 'history', errorCode: 'SYNC_INVOKE_TIMEOUT' }, 1_000);
    recordSyncFailureDiagnostic({ phase: 'history', errorCode: 'SYNC_INVOKE_TIMEOUT' }, 2_000);
    recordSyncFailureDiagnostic({ phase: 'pending', errorCode: 'SYNC_INVOKE_TIMEOUT' }, 2_000);
    expect(sink).toHaveBeenCalledTimes(2);
    recordSyncFailureDiagnostic({ phase: 'history', errorCode: 'SYNC_INVOKE_TIMEOUT' }, 1_000 + SYNC_DIAGNOSTIC_THROTTLE_MS);
    expect(sink).toHaveBeenCalledTimes(3);
  });

  it('describes project catalog read failures by error class and timing only', () => {
    const timeout = sanitized(buildProjectCatalogReadFailureDiagnostic({
      error: Object.assign(new Error('invoke timed out reading /Users/alice/secret-project'), { code: 'INVOKE_TIMEOUT' }),
      durationMs: 15_012.4,
      consecutiveFailures: 2,
    }));
    expect(timeout).toEqual({
      ts: 1,
      level: 'warn',
      category: 'sync-error',
      code: 'SYNC_TIMEOUT',
      message: 'project catalog read failed',
      meta: {
        source: 'new-session', phase: 'project-catalog', reason: 'SYNC_INVOKE_TIMEOUT', durationMs: 15_012, retryCount: 2,
      },
    });
    expect(JSON.stringify(timeout)).not.toMatch(/alice|secret-project|Users/);
    const unknown = sanitized(buildProjectCatalogReadFailureDiagnostic({ error: null, durationMs: -1, consecutiveFailures: 1 }));
    expect(unknown).toMatchObject({ code: 'SYNC_UNKNOWN', meta: { reason: 'SYNC_FAILED', retryCount: 1 } });
    expect(unknown?.meta).not.toHaveProperty('durationMs');
  });

  it.each([
    ['CINDY_UPSTREAM_DISCONNECTED', 'SYNC_PEER_APP_DISCONNECTED'],
    ['CINDY_APP_UPGRADING', 'SYNC_PEER_APP_UPGRADING'],
    ['DAEMON_OWNER_UNAVAILABLE', 'SYNC_PEER_APP_SWITCHING'],
    ['UPSTREAM_INVOKE_TIMEOUT', 'SYNC_PEER_APP_TIMEOUT'],
    ['DbClient not ready', 'SYNC_PEER_APP_DB_NOT_READY'],
    ['[IPC_ERROR] DbClient not ready', 'SYNC_PEER_APP_DB_NOT_READY'],
    ['[NOT_FOUND] Session does not exist', 'SYNC_NOT_FOUND'],
    ['DbClient not ready at /Users/alice/secret-project', 'SYNC_FAILED'],
    ['SqliteError: cannot open /Users/alice/secret-project', 'SYNC_FAILED'],
    ['[IPC_ERROR] DbClient not ready at /Users/alice/secret-project', 'SYNC_IPC_ERROR'],
  ])('names why a project catalog read failed without the original text: %s', (message, reason) => {
    const event = queued(buildProjectCatalogReadFailureDiagnostic({
      error: new Error(message), durationMs: 1_473, consecutiveFailures: 1,
    }));
    expect(event).toMatchObject({
      code: 'SYNC_FAILED',
      meta: { source: 'new-session', phase: 'project-catalog', reason, durationMs: 1_473, retryCount: 1 },
    });
    expect(JSON.stringify(event)).not.toContain(message);
  });

  it('keeps only coarse media facts for upload failures', () => {
    const event = sanitized(buildMediaUploadFailureDiagnostic({
      error: { code: 'FILE_PEER_TIMEOUT', message: 'timed out sending holiday.mov' },
      uploadKind: 'file',
      mimeType: 'video/quicktime',
      sizeBytes: 250 * 1024 * 1024,
      stage: 'outbox',
    }));
    expect(event).toEqual({
      ts: 1,
      level: 'warn',
      category: 'media-error',
      code: 'UPLOAD_TIMEOUT',
      message: 'media upload failed',
      meta: { uploadKind: 'file', mediaType: 'video', sizeBucket: '>100MB', stage: 'outbox', phase: 'unknown', reason: 'FILE_PEER_TIMEOUT' },
    });
    expect(buildMediaUploadFailureDiagnostic({ error: 'x', uploadKind: 'image', mimeType: 'weird/thing', stage: 'composer' }).meta)
      .toMatchObject({ mediaType: 'other' });
  });

  it.each([
    [{ outcome: 'empty' as const, serverCount: 0 }, 'TURN_EMPTY_SERVERS'],
    [{ outcome: 'timeout' as const }, 'TURN_TIMEOUT'],
    [{ outcome: 'invalid' as const, status: 200 }, 'TURN_INVALID_RESPONSE'],
    [{ outcome: 'request-failed' as const, status: 502 }, 'TURN_HTTP_ERROR'],
    [{ outcome: 'request-failed' as const }, 'TURN_NETWORK_ERROR'],
  ])('classifies remote desktop ICE config %o as %s', (input, code) => {
    expect(sanitized(buildTurnConfigDiagnostic(input)!)).toMatchObject({ category: 'transport-issue', code, meta: { stage: 'ice-config' } });
  });

  it('ignores configured ICE results', () => {
    expect(buildTurnConfigDiagnostic({ outcome: 'configured', serverCount: 2 })).toBeNull();
  });

  it.each([
    ['failed', 'ICE_CONNECTION_FAILED', 'failed'],
    ['disconnected', 'ICE_CONNECTION_FAILED', 'disconnected'],
    ['connect-timeout', 'ICE_CONNECTION_FAILED', 'connect-timeout'],
    ['answer', 'RTC_SIGNALING_FAILED', 'answer'],
    ['offer', 'RTC_SIGNALING_FAILED', 'offer'],
    ['transport', 'RTC_MEDIA_FALLBACK', 'transport'],
    ['candidates', 'RTC_MEDIA_FALLBACK', 'candidates'],
    ['answer-timeout', 'RTC_MEDIA_FALLBACK', 'answer-timeout'],
    ['first-frame-timeout', 'RTC_MEDIA_FALLBACK', 'first-frame-timeout'],
    ['setup', 'RTC_MEDIA_FALLBACK', 'setup'],
    ['unsupported', 'RTC_MEDIA_FALLBACK', 'unsupported'],
    ['capture-pending', 'RTC_MEDIA_FALLBACK', 'capture-pending'],
    ['constructor', 'RTC_MEDIA_FALLBACK', 'other'],
    [['transport'], 'RTC_MEDIA_FALLBACK', 'other'],
    ['/Users/alice/secret', 'RTC_MEDIA_FALLBACK', 'other'],
    [undefined, 'RTC_MEDIA_FALLBACK', 'other'],
  ])('classifies a remote desktop media fallback caused by %s', (reason, code, metaReason) => {
    expect(sanitized(buildRemoteDesktopMediaFallbackDiagnostic(reason)!)).toMatchObject({
      category: 'transport-issue',
      code,
      meta: { service: 'remote-desktop', stage: 'media', reason: metaReason },
    });
  });

  it('says which path was used and how far the picture got when no first frame arrived', () => {
    expect(sanitized(buildRemoteDesktopMediaFallbackDiagnostic('first-frame-timeout', {
      path: 'direct', media: 'receiving',
    })!)?.meta).toEqual({
      service: 'remote-desktop', stage: 'media', reason: 'first-frame-timeout', channel: 'direct', phase: 'receiving',
    });
    for (const evidence of [undefined, { path: '192.0.2.1', media: '/Users/alice/secret' }, { path: ['direct'] }]) {
      expect(sanitized(buildRemoteDesktopMediaFallbackDiagnostic('first-frame-timeout', evidence)!)?.meta)
        .toMatchObject({ channel: 'unknown', phase: 'unknown' });
    }
    expect(sanitized(buildRemoteDesktopMediaFallbackDiagnostic('transport', { path: 'direct', media: 'receiving' })!)?.meta)
      .toEqual({ service: 'remote-desktop', stage: 'media', reason: 'transport' });
  });

  it('skips fallbacks the user or host caused on purpose', () => {
    for (const reason of ['background', 'host', 'closed']) {
      expect(buildRemoteDesktopMediaFallbackDiagnostic(reason)).toBeNull();
    }
  });

  it('describes severe JS stalls with the duration and what the runtime held', () => {
    expect(sanitized(buildJsStallDiagnostic(6123.7))).toMatchObject({
      category: 'runtime-error',
      code: 'JS_STALL_SEVERE',
      meta: { durationMs: 6124, appState: 'active' },
    });
    expect(queued(buildJsStallDiagnostic(6123.7, { foregroundElapsedMs: 42_000, ...stallContext }))?.meta).toEqual({
      durationMs: 6124, foregroundElapsedMs: 42_000, appState: 'active', ...stallContext,
    });
  });

  it('never throws into the caller even when the error object misbehaves', () => {
    const sink = vi.fn();
    setStructuredDiagnosticSink(sink);
    const hostile = { get status(): number { throw new Error('getter exploded'); } };
    expect(() => recordMediaUploadFailureDiagnostic({ error: hostile, uploadKind: 'file', stage: 'composer' })).not.toThrow();
    setStructuredDiagnosticSink(null);
    expect(() => recordMediaUploadFailureDiagnostic({ error: hostile, uploadKind: 'file', stage: 'composer' })).not.toThrow();
  });

  it('emits through the installed sink and stays silent without one', () => {
    expect(() => recordJsErrorDiagnostic('render', {})).not.toThrow();
    const sink = vi.fn(() => {
      throw new Error('sink failure');
    });
    setStructuredDiagnosticSink(sink);
    recordJsErrorDiagnostic('uncaught', { name: 'Error' });
    recordSyncFailureDiagnostic({ phase: 'history', errorCode: 'SYNC_ABORTED' });
    recordTurnConfigDiagnostic({ outcome: 'configured' });
    expect(sink).toHaveBeenCalledTimes(1);
  });
});

it('keeps every peak work measurement within the burst metadata budget', () => {
  const sink = vi.fn();
  setStructuredDiagnosticSink(sink);
  const signal = {
    code: 'JS_STALL_BURST' as const, durationMs: 2300, stallCount: 3, foregroundElapsedMs: 9000,
    ...stallContext, longTaskMs: 2210.4, frameHandleMs: 140.4, messageBuildMs: 1030.7, cryptoMs: 0,
  };
  recordMobileHealth(signal, 0);
  expect(queued(sink.mock.calls[0]![0])?.meta).toEqual({
    appState: 'active', durationMs: 2300, stallCount: 3, foregroundElapsedMs: 9000,
    heapMiBTotal: 1572, historyConsumerCount: 3, mountedWebViewCount: 1,
    longTaskMs: 2210, frameHandleMs: 140, messageBuildMs: 1031, cryptoMs: 0,
  });
});

it('only sends bounded mobile health measurements through the existing structured sanitizer', () => {
  const sink = vi.fn();
  recordMobileHealth({ code: 'MOBILE_LINK_TIMEOUT', durationMs: 12000 }, 0);
  setStructuredDiagnosticSink(sink);
  const input = {
    code: 'JS_STALL_BURST' as const, durationMs: 2060.9, stallCount: 3, foregroundElapsedMs: 9000, identity: 'private',
    ...stallContext,
  };
  recordMobileHealth(input, 0);
  recordMobileHealth(input, 1);
  recordMobileHealth({
    code: 'MOBILE_HEAP_HIGH', heapMiBTotal: 1750.4, foregroundElapsedMs: 10000, messageCacheMiBTotal: 17,
    evictedCount: 3, ...heapContext,
  }, 1);
  recordMobileHealth({
    code: 'MOBILE_RECOVERY_SLOW', action: 'subscribe', durationMs: 10000, connectMs: 2500.4, subscribeMs: 7500, contentMs: 0,
    phase: 'write_reported', retryCount: 2,
  }, 2);
  recordMobileHealth({ code: 'MOBILE_LINK_TIMEOUT', durationMs: 12000 }, 3);
  const events = sink.mock.calls.map(([event]) => queued(event));
  expect(events.map(e => e?.code)).toEqual(['JS_STALL_BURST', 'MOBILE_HEAP_HIGH', 'MOBILE_RECOVERY_SLOW', 'MOBILE_LINK_TIMEOUT']);
  expect(events[0]?.meta).toEqual({
    appState: 'active', durationMs: 2061, stallCount: 3, foregroundElapsedMs: 9000, ...stallContext,
  });
  expect(events[1]?.meta).toEqual({
    appState: 'active', heapMiBTotal: 1750, foregroundElapsedMs: 10000, messageCacheMiBTotal: 17, evictedCount: 3,
    ...heapContext,
  });
  expect(events[2]).toMatchObject({
    category: 'sync-error',
    meta: {
      appState: 'active', action: 'subscribe', durationMs: 10000, connectMs: 2500, subscribeMs: 7500, contentMs: 0,
      phase: 'write_reported', retryCount: 2,
    },
  });
  expect(JSON.stringify(events)).not.toContain('private');
});

it('keeps every experience signal field through the sanitizer', () => {
  const sink = vi.fn();
  setStructuredDiagnosticSink(sink);
  const cases = [
    [{ code: 'MOBILE_HISTORY_FALLBACK', action: 'unsupported_capability', previousItemCount: 40 }, 'sync-error', true],
    [{ code: 'MOBILE_HISTORY_CLEARED', action: 'stale', previousItemCount: 12, durationMs: 3000 }, 'sync-error', true],
    [{
      code: 'MOBILE_HEAP_GROWTH', heapGrowthMiBTotal: 420, heapMiBTotal: 910, foregroundElapsedMs: 900000,
      openedTaskCount: 9, ...heapContext,
    }, 'runtime-error', true],
    [{
      code: 'MOBILE_VOICE_CALL_DROPPED', action: 'microphone', phase: 'listening', durationMs: 3118,
      stage: 'recovery_exhausted', reason: 'audio_session_failed', source: 'engine_configuration_changed',
      capturedAudioMs: 0,
    }, 'runtime-error', false],
    [{ code: 'MOBILE_VOICE_INPUT_FAILED', action: 'api_unauthenticated_401', phase: 'asr', durationMs: 800 }, 'runtime-error', false],
    [{ code: 'MOBILE_VOICE_RESULT_LOST', action: 'empty_transcript', phase: 'recognition', durationMs: 4200 }, 'runtime-error', false],
  ] as const;
  for (const [signal] of cases) expect(recordMobileHealth(signal, 0)).toBe(true);
  expect(sink.mock.calls.map(([event]) => queued(event))).toEqual(cases.map(([{ code, ...fields }, category, foreground]) => ({
    ts: 1, level: 'warn', category, code, message: expect.any(String),
    meta: { ...(foreground ? { appState: 'active' } : {}), ...fields },
  })));
});

it('queues only controlled voice engine names and bounded measurements', () => {
  const sink = vi.fn();
  setStructuredDiagnosticSink(sink);
  const fields = { action: 'empty_transcript', phase: 'recognition', durationMs: 4200 };
  recordMobileHealth({ code: 'MOBILE_VOICE_RESULT_LOST', ...fields,
    engine: 'litellm-qwen3-asr-flash-realtime', retryCount: 1, capturedAudioMs: 250 }, 0);
  recordMobileHealth({ code: 'MOBILE_VOICE_INPUT_FAILED', ...fields,
    engine: 'private', retryCount: -1, capturedAudioMs: Infinity }, 0);
  expect(queued(sink.mock.calls[0][0])?.meta).toEqual({ ...fields, engine: 'qwen', retryCount: 1, capturedAudioMs: 250 });
  expect(queued(sink.mock.calls[1][0])?.meta).toEqual({ ...fields, engine: 'unknown' });
});

it('replaces a free-form action or phase with a fixed label', () => {
  const sink = vi.fn();
  setStructuredDiagnosticSink(sink);
  recordMobileHealth({ code: 'MOBILE_VOICE_INPUT_FAILED', action: '明天去 /Users/alice', phase: 'alice@example.com', durationMs: 10 }, 0);
  expect(sanitized(sink.mock.calls[0]?.[0])?.meta).toEqual({ action: 'other', phase: 'other', durationMs: 10 });
});

it('keeps where a slow video start was waiting', () => {
  const sink = vi.fn().mockReturnValue(true);
  setStructuredDiagnosticSink(sink);
  recordMobileHealth({ code: 'MOBILE_VIDEO_START_SLOW', durationMs: 10000, action: 'frame', phase: 'beyond' }, 0);
  expect(sanitized(sink.mock.calls[0]?.[0])).toMatchObject({
    code: 'MOBILE_VIDEO_START_SLOW',
    meta: { appState: 'active', action: 'frame', phase: 'beyond', durationMs: 10000 },
  });
});

it('tells the caller whether a health signal was accepted', () => {
  const signal = { code: 'MOBILE_LINK_TIMEOUT' as const, durationMs: 12000 };
  expect(recordMobileHealth(signal, 1)).toBe(false);
  setStructuredDiagnosticSink(vi.fn().mockReturnValueOnce(false).mockReturnValue(true));
  expect(recordMobileHealth(signal, 1)).toBe(false);
  expect(recordMobileHealth(signal, 2)).toBe(true);
  expect(recordMobileHealth(signal, 3)).toBe(false);
});

it('does not suppress the first accepted signal after an unavailable queue or account switch', () => {
  const sink = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const signal = { code: 'MOBILE_LINK_TIMEOUT' as const, durationMs: 12000 };
  setStructuredDiagnosticSink(sink);
  recordMobileHealth(signal, 1);
  recordMobileHealth(signal, 2);
  recordMobileHealth(signal, 3);
  expect(sink).toHaveBeenCalledTimes(2);
  resetMobileHealthThrottle();
  recordMobileHealth(signal, 4);
  expect(sink).toHaveBeenCalledTimes(3);
});

it('builds schema-valid structured diagnostics for Android native crashes without leaking detailTrace', () => {
  const event = sanitized(
    buildNativeCrashDiagnostic(
      {
        id: 'exit:1000:42',
        source: 'exit_info',
        timestampMs: 1_750_000_000_000,
        pid: 42,
        reason: 'native_crash',
        status: 11,
        foreground: true,
        pssBucket: '512m-1g',
        exceptionClass: 'java.lang.IllegalStateException',
        detailTrace: 'PRIVATE_STACK_SHOULD_NOT_ENTER_AUTO_SLS',
        autoReported: false,
      },
      1_750_000_010_000,
    ),
  );
  expect(event).toMatchObject({
    ts: 1_750_000_000_000,
    level: 'error',
    category: 'runtime-error',
    code: 'NATIVE_PROCESS_CRASH',
    message: 'android process exit',
    meta: {
      source: 'exit_info',
      reason: 'native_crash',
      status: 11,
      foreground: true,
      sizeBucket: '512m-1g',
      errorName: 'java.lang.IllegalStateException',
      fatal: true,
      handled: false,
      elapsedMs: 10_000,
    },
  });
  expect(JSON.stringify(event)).not.toContain('PRIVATE_STACK_SHOULD_NOT_ENTER_AUTO_SLS');
});

it('builds schema-valid structured diagnostics for launch-window JS crashes', () => {
  const uncaught = queued(
    buildLaunchJsCrashDiagnostic(
      {
        id: 'launch-js:1:uncaught:TypeError:1:42',
        timestampMs: 1_750_000_000_000,
        kind: 'uncaught',
        name: 'TypeError',
        stage: 'launch',
        component: 'session-messages',
        reason: 'react_error_310',
        source: 'ota:9a73f4be6e2a44a8a749e812c96a6770',
        line1: 1,
        column1: 42,
        line2: 2,
        column2: 84,
        line3: 3,
        column3: 126,
        autoReported: false,
      },
      1_750_000_005_000,
    ),
  );
  expect(uncaught).toMatchObject({
    category: 'runtime-error',
    code: 'JS_LAUNCH_UNCAUGHT_ERROR',
    stack: '#1 1:42\n#2 2:84\n#3 3:126',
    meta: {
      errorName: 'TypeError',
      line: 1,
      column: 42,
      component: 'session-messages',
      reason: 'react_error_310',
      source: 'ota:9a73f4be6e2a44a8a749e812c96a6770',
      stage: 'launch',
      fatal: true,
      handled: false,
      elapsedMs: 5_000,
    },
  });
  expect(uncaught).not.toHaveProperty('route');
  const runtimeRender = queued(
    buildLaunchJsCrashDiagnostic(
      {
        id: 'launch-js:2:render:RangeError:1:88',
        timestampMs: 1_750_000_000_000,
        kind: 'render',
        name: 'RangeError',
        stage: 'runtime',
        reason: 'invalid_time_value',
        source: 'embedded',
        line1: 1,
        column1: 88,
        autoReported: false,
      },
      1_750_000_005_000,
    ),
  );
  expect(runtimeRender).toMatchObject({
    category: 'react-error',
    code: 'JS_RENDER_ERROR',
    message: 'render error',
    stack: '#1 1:88',
    meta: {
      errorName: 'RangeError',
      line: 1,
      column: 88,
      reason: 'invalid_time_value',
      source: 'embedded',
      stage: 'runtime',
      fatal: true,
      handled: false,
      elapsedMs: 5_000,
    },
  });
});

it('queues only the largest additional phase for the same interval within both stall budgets', () => {
  const sink = vi.fn();
  setStructuredDiagnosticSink(sink);
  const context = {
    ...stallContext, foregroundElapsedMs: 9000, longTaskMs: 2040, frameHandleMs: 200, messageBuildMs: 400, cryptoMs: 20,
    home_restore: 10, home_build: 400, store_notify: 100, code_lex: 220, history_fit: 330, history_json: 760.6,
    history_fs: 20, history_compare: 0, react_render: 0, phase: 'private', unrelatedMs: 9999,
    longestCallMs: { history_json: 700.4, react_render: 2900, frameHandleMs: 30 },
  };
  const common = {
    appState: 'active', foregroundElapsedMs: 9000, heapMiBTotal: 1572,
    longTaskMs: 2040, messageBuildMs: 400, cryptoMs: 20,
    phase: 'history_json', phaseMs: 761, phaseLongestMs: 700,
  };
  recordMobileHealth({ ...context, code: 'JS_STALL_BURST', stallCount: 3, durationMs: 2200 }, 0);
  expect(queued(sink.mock.calls[0]![0])?.meta).toEqual({ ...common, durationMs: 2200, unclassifiedMs: 0 });
  expect(queued(buildJsStallDiagnostic(6000, context))?.meta).toEqual({
    ...common, durationMs: 6000, unclassifiedMs: 3539,
  });
  expect(queued(buildJsStallDiagnostic(6000, { ...context, react_render: 3000.4 }))?.meta).toMatchObject({
    phase: 'react_render', phaseMs: 3000, phaseLongestMs: 2900, unclassifiedMs: 539,
  });
  expect(queued(buildJsStallDiagnostic(6000, { ...context, frameHandleMs: 900 }))?.meta).toMatchObject({
    phase: 'frame_handle', phaseMs: 900, phaseLongestMs: 30, unclassifiedMs: 2839,
  });
  const partial = queued(buildJsStallDiagnostic(6000, { ...context, history_fs: NaN, longTaskMs: undefined }));
  expect(partial?.meta).not.toHaveProperty('phase');
  expect(partial?.meta).not.toHaveProperty('phaseMs');
  expect(partial?.meta).not.toHaveProperty('phaseLongestMs');
  expect(partial?.meta).not.toHaveProperty('unclassifiedMs');
  expect(partial?.meta).not.toHaveProperty('longTaskMs');
});
