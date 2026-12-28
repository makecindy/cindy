import { StructuredDiagnosticsReporter } from '@cindy/maker-shared/diagnostic-events';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeviceLinkDrop } from '@cindy/device-link';
import type { RelayDropObservation } from '../../device-link/relayDropObservation';
import {
  recordMediaUploadDiagnostic,
  recordStructuredDiagnostic,
  recordSyncDiagnostic,
  recordTurnDiagnostic,
  setStructuredDiagnosticRecorder,
} from '../diagnosticSink';

afterEach(() => setStructuredDiagnosticRecorder(null));

describe('diagnosticSink', () => {
  it('is a no-op until a recorder is installed', () => {
    expect(() => recordSyncDiagnostic({ operation: 'invoke', channel: 'x', code: 'TIMEOUT' })).not.toThrow();
    expect(() => recordStructuredDiagnostic({ level: 'warn', category: 'sync-error' })).not.toThrow();
  });

  it('swallows recorder failures', () => {
    setStructuredDiagnosticRecorder(() => {
      throw new Error('queue broken');
    });
    expect(() => recordTurnDiagnostic({ phase: 'turn-credentials', timeout: true })).not.toThrow();
  });

  it('classifies device-link failures without forwarding raw error text', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordSyncDiagnostic({
      operation: 'invoke',
      channel: 'local-db:sessions:list',
      code: 'TIMEOUT',
      rawError: 'timed out talking to alice@example.com',
      peerId: '0123456789abcdef',
    });
    const event = recorder.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      level: 'warn',
      category: 'sync-error',
      peerId: '0123456789abcdef',
      meta: { service: 'device-link', action: 'invoke', channel: 'local-db:sessions:list', source: 'main' },
    });
    expect(typeof event.code).toBe('string');
    expect(JSON.stringify(event)).not.toContain('alice@example.com');
  });

  it('drops benign unsubscribe failures when the peer is already offline', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordSyncDiagnostic({
      operation: 'unsubscribe',
      channel: 'unsubscribe',
      code: 'DEVICE_OFFLINE',
      rawError: 'target device is offline',
      peerId: '0123456789abcdef',
    });
    expect(recorder).not.toHaveBeenCalled();

    recordSyncDiagnostic({
      operation: 'unsubscribe',
      channel: 'unsubscribe',
      code: 'INVOKE_TIMEOUT',
      peerId: '0123456789abcdef',
    });
    expect(recorder).toHaveBeenCalledTimes(1);
    expect(recorder.mock.calls[0]?.[0]).toMatchObject({
      category: 'sync-error',
      code: 'SYNC_TIMEOUT',
      meta: { action: 'unsubscribe', channel: 'unsubscribe' },
    });

    recordSyncDiagnostic({
      operation: 'invoke',
      channel: 'local-db:sessions:list',
      code: 'DEVICE_OFFLINE',
      peerId: '0123456789abcdef',
    });
    expect(recorder).toHaveBeenCalledTimes(2);
    expect(recorder.mock.calls[1]?.[0]).toMatchObject({
      category: 'sync-error',
      code: 'SYNC_OFFLINE',
      meta: { action: 'invoke', channel: 'local-db:sessions:list' },
    });
  });

  it('filters expected local disconnections and projects only whitelisted IPC details', async () => {
    const reporter = new StructuredDiagnosticsReporter({
      storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
      getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
      now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
    });
    await reporter.start();
    setStructuredDiagnosticRecorder(input => reporter.record(input));
    for (const operation of ['unsubscribe', 'open-link']) {
      for (const code of ['DEVICE_OFFLINE', 'NOT_CONNECTED']) recordSyncDiagnostic({ operation, channel: operation, code });
    }
    recordSyncDiagnostic({ operation: 'unsubscribe', channel: 'unsubscribe', code: 'LINK_NOT_OPEN' });
    expect(reporter.peekQueue()).toHaveLength(0);
    for (const detail of ['NOT_FOUND', 'PRIVATE_ALICE']) {
      recordSyncDiagnostic({ operation: 'invoke', channel: 'invoke', code: 'IPC_ERROR',
        rawError: `[IPC_ERROR] [${detail}] /Users/alice?token=secret` });
    }
    expect(reporter.peekQueue().map(({ event }) => event.meta?.reason)).toEqual(['NOT_FOUND', 'IPC_ERROR']);
    expect(JSON.stringify(reporter.peekQueue())).not.toMatch(/PRIVATE_ALICE|Users|secret/);
  });

  it.each([
    ['[INVALID_PARAMS] SERVICE_ERROR', 'INVALID_PARAMS', 'SERVICE_ERROR'],
    ['[IPC_ERROR] [INVALID_PARAMS] REQUEST_TIMEOUT', 'INVALID_PARAMS', 'REQUEST_TIMEOUT'],
    ['CINDY_UPSTREAM_DISCONNECTED', 'IPC_ERROR', 'CINDY_UPSTREAM_DISCONNECTED'],
    ['Error: CINDY_APP_UPGRADING', 'IPC_ERROR', 'CINDY_APP_UPGRADING'],
    ['UPSTREAM_INVOKE_TIMEOUT', 'IPC_ERROR', 'UPSTREAM_INVOKE_TIMEOUT'],
    ['DbClient not ready: /Users/alice/.cindy/db?token=secret', 'IPC_ERROR', 'DB_NOT_READY'],
    ['PRIVATE_ALICE failed at /Users/alice?token=secret', 'IPC_ERROR', 'OTHER'],
    ['[INVALID_PARAMS] PRIVATE_ALICE /Users/alice', 'INVALID_PARAMS', 'OTHER'],
    ['PRIVATE_SERVICE_ERROR_ALICE', 'IPC_ERROR', 'OTHER'],
    ['privateSERVICE_ERRORalice', 'IPC_ERROR', 'OTHER'],
    [`${'private '.repeat(18)}xy SERVICE_ERROR_ALICE`, 'IPC_ERROR', 'OTHER'],
  ])('projects IPC cause %s onto a closed-set code', async (rawError, reason, cause) => {
    const reporter = new StructuredDiagnosticsReporter({
      storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
      getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
      now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
    });
    await reporter.start();
    setStructuredDiagnosticRecorder(input => reporter.record(input));
    recordSyncDiagnostic({
      operation: 'invoke', channel: 'maker:remote-resources:list', kind: 'bot-groups', code: 'IPC_ERROR', rawError,
    });
    const [entry] = reporter.peekQueue();
    expect(entry?.event).toMatchObject({
      category: 'sync-error',
      meta: { channel: 'maker:remote-resources:list', kind: 'bot-groups', reason, code: cause },
    });
    expect(JSON.stringify(reporter.peekQueue())).not.toMatch(/PRIVATE_ALICE|Users|secret|alice/);
  });

  const drop = (over: Partial<DeviceLinkDrop> = {}): DeviceLinkDrop =>
    ({ cause: 'heartbeat-lost', closeCode: null, onlineForMs: 60_000, encrypted: false, agoMs: 20, ...over });

  it.each<[string, RelayDropObservation, Record<string, string>]>([
    ['local heartbeat', { state: 'dropped', layer: 'session', drop: drop() },
      { code: 'RELAY_HEARTBEAT_LOST', connection: 'CLOSE_LOCAL', stage: 'ONLINE_50S_TO_75S', transport: 'relay' }],
    ['replacement', { state: 'dropped', layer: 'session', drop: drop({ cause: 'replaced', closeCode: 4409, onlineForMs: 9_999 }) },
      { code: 'RELAY_REPLACED', connection: 'CLOSE_4409', stage: 'ONLINE_UNDER_10S', transport: 'relay' }],
    ['encrypted session', { state: 'dropped', layer: 'session', drop: drop({ cause: 'peer-recovery', closeCode: 1006, encrypted: true }) },
      { code: 'RELAY_PEER_RECOVERY', connection: 'CLOSE_1006', stage: 'ONLINE_50S_TO_75S', transport: 'encrypted' }],
    ['unlisted close code', { state: 'dropped', layer: 'session', drop: drop({ cause: 'closed-by-remote', closeCode: 4999, onlineForMs: 300_000 }) },
      { code: 'RELAY_CLOSED_BY_REMOTE', connection: 'CLOSE_OTHER', stage: 'ONLINE_OVER_300S', transport: 'relay' }],
    ['unlisted cause', { state: 'dropped', layer: 'session', drop: drop({ cause: 'PRIVATE_ALICE' as DeviceLinkDrop['cause'], onlineForMs: 10_000 }) },
      { code: 'RELAY_OTHER', connection: 'CLOSE_LOCAL', stage: 'ONLINE_10S_TO_50S', transport: 'relay' }],
    ['protocol close', { state: 'dropped', layer: 'uplink', drop: drop({ cause: 'closed-by-remote', closeCode: 4400, encrypted: true }) },
      { code: 'RELAY_CLOSED_BY_REMOTE', connection: 'CLOSE_4400', stage: 'ONLINE_50S_TO_75S', transport: 'encrypted_uplink' }],
    ['encrypted uplink', { state: 'dropped', layer: 'uplink', drop: drop({ cause: 'replaced', closeCode: 4409, encrypted: true }) },
      { code: 'RELAY_REPLACED', connection: 'CLOSE_4409', stage: 'ONLINE_50S_TO_75S', transport: 'encrypted_uplink' }],
    ['stalled send queue', { state: 'dropped', layer: 'uplink', drop: drop({ cause: 'send-queue-stalled', encrypted: true }) },
      { code: 'RELAY_SEND_QUEUE_STALLED', connection: 'CLOSE_LOCAL', stage: 'ONLINE_50S_TO_75S', transport: 'encrypted_uplink' }],
    ['network move', { state: 'dropped', layer: 'uplink', drop: drop({ cause: 'network-moved', closeCode: 1012, encrypted: true }) },
      { code: 'RELAY_NETWORK_MOVED', connection: 'CLOSE_1012', stage: 'ONLINE_50S_TO_75S', transport: 'encrypted_uplink' }],
    ['server heartbeat', { state: 'dropped', layer: 'uplink', drop: drop({ cause: 'remote-heartbeat-timeout', closeCode: 1001, encrypted: true }) },
      { code: 'RELAY_REMOTE_HEARTBEAT_TIMEOUT', connection: 'CLOSE_1001', stage: 'ONLINE_50S_TO_75S', transport: 'encrypted_uplink' }],
    ['online', { state: 'online' }, { code: 'RELAY_ONLINE' }],
    ['stopped', { state: 'stopped' }, { code: 'RELAY_STOPPED' }],
    ['never online', { state: 'never-online' }, { code: 'RELAY_NEVER_ONLINE' }],
    ['delegated', { state: 'delegated' }, { code: 'RELAY_DELEGATED' }],
    ['no client', { state: 'unavailable' }, { code: 'RELAY_UNAVAILABLE' }],
  ])('projects relay drops onto fixed values: %s', async (_name, relay, expected) => {
    const reporter = new StructuredDiagnosticsReporter({
      storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
      getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
      now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
    });
    await reporter.start();
    setStructuredDiagnosticRecorder(input => reporter.record(input));
    const base = { operation: 'invoke', channel: 'maker:remote-resources:list', kind: 'teammates', relay };
    recordSyncDiagnostic({ ...base, code: 'NOT_CONNECTED', rawError: 'relay connection lost' });
    recordSyncDiagnostic({ ...base, code: 'INVOKE_TIMEOUT' });
    const [lost, timedOut] = reporter.peekQueue().map(({ event }) => event);
    expect(lost).toMatchObject({ code: 'SYNC_NOT_CONNECTED' });
    expect(lost?.meta).toEqual({
      service: 'device-link', action: 'invoke', channel: 'maker:remote-resources:list', source: 'main',
      kind: 'teammates', reason: 'NOT_CONNECTED', ...expected,
    });
    expect(timedOut?.meta).not.toHaveProperty('stage');
    expect(timedOut?.meta).not.toHaveProperty('code');
    expect(JSON.stringify(reporter.peekQueue())).not.toMatch(/PRIVATE_ALICE|4999|relay connection lost/);
  });

  it('separates exact channel denial messages without exporting unrecognized text', async () => {
    const reporter = new StructuredDiagnosticsReporter({
      storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
      getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
      now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
    });
    await reporter.start();
    setStructuredDiagnosticRecorder(input => reporter.record(input));
    const channel = 'sidebar-settings:get-project-aliases';
    const denied = (rawError?: string) => recordSyncDiagnostic({
      operation: 'invoke', channel, code: 'CHANNEL_NOT_ALLOWED', rawError,
    });
    denied(`channel '${channel}' not allowed remotely`);
    denied(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${channel}' not allowed remotely`);
    denied(`channel '${channel}' not allowed`);
    denied(`channel '${channel}' not allowed for shared providers`);
    denied('An account-owned link is required');
    denied('Encrypted transport required');
    denied('Untrusted transport mode');
    denied('Transport disabled by current host policy');
    denied("channel 'maker:schedule:list' not allowed remotely");
    denied(`channel '${channel}' not allowed remotely /Users/alice?token=secret`);
    denied('PRIVATE_ALICE ENCRYPTION_REQUIRED');
    denied();
    recordSyncDiagnostic({
      operation: 'invoke', channel: 'UNKNOWN', code: 'CHANNEL_NOT_ALLOWED',
      rawError: "channel 'private:unlisted-channel' not allowed remotely",
    });
    const events = reporter.peekQueue().map(({ event }) => event);
    expect(events.map(event => event.meta?.code)).toEqual([
      'REMOTE_DENIAL', 'TAGGED_REMOTE_DENIAL', 'CHANNEL_DENIAL', 'SHARED_PROVIDER_DENIAL',
      'ACCOUNT_LINK_REQUIRED', 'ENCRYPTION_REQUIRED', 'UNTRUSTED_TRANSPORT', 'TRANSPORT_DISABLED', 'OTHER',
      'REMOTE_DENIAL',
    ]);
    expect(events.at(-2)).toMatchObject({
      code: 'SYNC_CHANNEL_NOT_ALLOWED', meta: { channel, reason: 'CHANNEL_NOT_ALLOWED', repeatCount: 4 },
    });
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_ALICE|Users|secret|alice|maker:schedule|private:unlisted|not allowed/);
  });

  it('keeps timeout metadata unchanged and the collection kind optional', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordSyncDiagnostic({ operation: 'subscribe', channel: 'subscribe', code: 'INVOKE_TIMEOUT', rawError: 'SERVICE_ERROR' });
    recordSyncDiagnostic({ operation: 'subscribe', channel: 'subscribe', code: 'IPC_ERROR', rawError: 'CINDY_UPSTREAM_SUPERSEDED' });
    const [timeout, superseded] = recorder.mock.calls.map(([event]) => event.meta);
    expect(timeout).toEqual({ service: 'device-link', action: 'subscribe', channel: 'subscribe', source: 'main', reason: 'INVOKE_TIMEOUT' });
    expect(superseded).toEqual({
      service: 'device-link', action: 'subscribe', channel: 'subscribe', source: 'main',
      reason: 'IPC_ERROR', code: 'CINDY_UPSTREAM_SUPERSEDED',
    });
  });

  it('records TURN failures with numeric context only', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordTurnDiagnostic({ phase: 'ice-servers', status: 503, elapsedMs: 812.6, serverCount: 0 });
    expect(recorder.mock.calls[0]?.[0]).toMatchObject({
      category: 'transport-issue',
      meta: { service: 'turn', phase: 'ice-servers', httpStatus: 503, elapsedMs: 813, serverCount: 0, source: 'main' },
    });
  });

  it('records media failures with a size bucket and no file names', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordMediaUploadDiagnostic({
      error: new Error('upload of /Users/alice/Desktop/passport.png failed: 413'),
      mediaType: 'image',
      sizeBytes: 3_500_000,
    });
    const event = recorder.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      category: 'media-error',
      message: 'attachment upload failed',
      meta: { service: 'media', uploadKind: 'attachment', mediaType: 'image', source: 'main' },
    });
    expect(typeof event.meta.sizeBucket).toBe('string');
    expect(JSON.stringify(event)).not.toContain('passport');
  });

  it.each([
    [new Error('MEDIA_SOURCE_CHANGED'), 'MEDIA_SOURCE_CHANGED'],
    [new Error('AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED'), 'AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED'],
    [new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE'), 'AGENT_NET_MEDIA_PEER_UNAVAILABLE'],
    [Object.assign(new Error('target device offline: alice'), { code: 'DEVICE_OFFLINE' }), 'DEVICE_OFFLINE'],
    [Object.assign(new Error('Cannot read the source attachment.'), { code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' }), 'DEVICE_LINK_MEDIA_ACCESS_DENIED'],
    [Object.assign(new Error('OSS upload failed (UND_ERR_SOCKET)'), { name: 'OssPutNetworkUnavailableError' }), 'OSS_NETWORK_UNAVAILABLE'],
    [new DOMException('aborted', 'AbortError'), 'ABORTED'],
    [new Error('MEDIA_SOURCE_CHANGED at /Users/alice/secret.mov'), 'OTHER'],
    ['UPLOAD_CANCELLED', 'OTHER'],
  ])('tags media failures with a reason from the fixed list only (%s)', (error, reason) => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordMediaUploadDiagnostic({ error, mediaType: 'file' });
    const event = recorder.mock.calls[0]?.[0];
    expect(event.meta.reason).toBe(reason);
    expect(JSON.stringify(event)).not.toMatch(/alice|secret|UND_ERR_SOCKET/);
  });

  it.each([['sender', 'CANCELLED_BY_SENDER'], ['sibling_failure', 'CANCELLED_BY_SIBLING_FAILURE']] as const)(
    'tags a proven cancellation by its source (%s)', (cancelledBy, reason) => {
      const recorder = vi.fn();
      setStructuredDiagnosticRecorder(recorder);
      recordMediaUploadDiagnostic({ error: new Error('UPLOAD_CANCELLED'), mediaType: 'image', cancelledBy });
      expect(recorder.mock.calls[0]?.[0]).toMatchObject({ code: 'UPLOAD_FAILED', meta: { reason } });
    });

  it('never throws while reading a hostile error', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    const hostile = {};
    for (const key of ['name', 'code', 'message', 'cause', 'status']) {
      Object.defineProperty(hostile, key, { get() { throw new Error('getter exploded'); } });
    }
    expect(() => recordMediaUploadDiagnostic({ error: hostile, mediaType: 'file' })).not.toThrow();
    expect(recorder.mock.calls[0]?.[0]).toMatchObject({ code: 'UPLOAD_FAILED', meta: { reason: 'OTHER' } });
  });
});
