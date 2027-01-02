import { StructuredDiagnosticsReporter } from '@cindy/maker-shared/diagnostic-events';
import { REMOTE_DESKTOP_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  recordMediaUploadDiagnostic,
  recordStructuredDiagnostic,
  recordSyncDiagnostic,
  recordTurnDiagnostic,
  setStructuredDiagnosticRecorder,
} from '../diagnosticSink';
import { createControlledModelCatalogReader, type ControlledModelCatalogDeps } from '../../maker-ipc/controlledModelCatalog';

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
    ["[NOT_FOUND] no local IPC handler for channel 'private:alice'", 'NOT_FOUND', 'NO_LOCAL_HANDLER'],
    ['[NOT_FOUND] Session does not exist', 'NOT_FOUND', 'SESSION_NOT_FOUND'],
    ['[NOT_FOUND] Session does not exist PRIVATE_ALICE', 'NOT_FOUND', 'OTHER'],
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

  it.each([
    ['[PRECONDITION_FAILED] Model source is unavailable on the task computer', 'PRECONDITION_FAILED', 'SOURCE_NOT_LISTED'],
    ['[IPC_ERROR] [PRECONDITION_FAILED] Model source is unavailable on the task computer', 'PRECONDITION_FAILED', 'SOURCE_NOT_LISTED'],
    ['[PRECONDITION_FAILED] Model source is no longer available', 'PRECONDITION_FAILED', 'SOURCE_UNLISTED_DURING_READ'],
    ['[PRECONDITION_FAILED] Model source refused access on the task computer', 'PRECONDITION_FAILED', 'SOURCE_ACCESS_REFUSED'],
    ['[PRECONDITION_FAILED] Model source is currently unavailable', 'PRECONDITION_FAILED', 'SOURCE_READ_REJECTED'],
    ['[PRECONDITION_FAILED] Same-account remote control required', 'PRECONDITION_FAILED', 'SAME_ACCOUNT_REQUIRED'],
    ['[PRECONDITION_FAILED] Model catalog account changed', 'PRECONDITION_FAILED', 'CATALOG_ACCOUNT_CHANGED'],
    ['[MODEL_VISIBILITY_NOT_READY] Model source directory is temporarily unavailable', 'MODEL_VISIBILITY_NOT_READY', 'SOURCE_DIRECTORY_DEGRADED'],
    ['[REMOTE_AGENT_SHARE_UNAVAILABLE] PRIVATE_ALICE', 'IPC_ERROR', 'REMOTE_AGENT_SHARE_UNAVAILABLE'],
    ['[REMOTE_AGENT_SHARE_PAUSED] PRIVATE_ALICE', 'IPC_ERROR', 'REMOTE_AGENT_SHARE_PAUSED'],
    ['[DEVICE_LINK_TIMEOUT] Model source is temporarily unavailable', 'IPC_ERROR', 'DEVICE_LINK_TIMEOUT'],
    ['[DEVICE_LINK_ACCESS_REVOKED] PRIVATE_ALICE', 'IPC_ERROR', 'DEVICE_LINK_ACCESS_REVOKED'],
    ['[PRECONDITION_FAILED] Model source is currently unavailable PRIVATE_ALICE', 'PRECONDITION_FAILED', 'OTHER'],
    ['[PRECONDITION_FAILED] PRIVATE_ALICE', 'PRECONDITION_FAILED', 'OTHER'],
    ['[PRIVATE_ALICE] Model source is currently unavailable', 'IPC_ERROR', 'OTHER'],
    ['[PRECONDITION_FAILED] CINDY_UPSTREAM_DISCONNECTED', 'PRECONDITION_FAILED', 'CINDY_UPSTREAM_DISCONNECTED'],
  ])('projects model catalog failure %s onto a closed-set cause', (rawError, reason, code) => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    const failure = { operation: 'invoke', kind: 'share-providers', code: 'IPC_ERROR', rawError };
    recordSyncDiagnostic({ ...failure, channel: 'maker:model-catalog:read' });
    expect(recorder.mock.calls[0]?.[0].meta).toMatchObject({ kind: 'share-providers', reason, code });
    expect(JSON.stringify(recorder.mock.calls)).not.toContain('PRIVATE_ALICE');
    if (code === 'CINDY_UPSTREAM_DISCONNECTED') return;
    recordSyncDiagnostic({ ...failure, channel: 'local-db:sessions:list' });
    expect(recorder.mock.calls[1]?.[0].meta).toMatchObject({ reason, code: 'OTHER' });
  });

  it.each([
    ['[NOT_SUPPORTED] requestRemoteDesktop is not available on this Host', 'HOST_NOT_SUPPORTED'],
    ['[IPC_ERROR] [NOT_SUPPORTED] requestRemoteDesktop is not available on this Host', 'HOST_NOT_SUPPORTED'],
    ['DESKTOP_DELEGATED_TO_DAEMON', 'DESKTOP_DELEGATED_TO_DAEMON'],
    ['[IPC_ERROR] DESKTOP_UNAVAILABLE', 'DESKTOP_UNAVAILABLE'],
    ['DESKTOP_DISABLED', 'DESKTOP_DISABLED'],
    ['DESKTOP_AUTHENTICATION_REQUIRED', 'DESKTOP_AUTHENTICATION_REQUIRED'],
    ['DESKTOP_DISPLAY_MISSING', 'DESKTOP_DISPLAY_MISSING'],
    ['INVALID_REQUEST', 'INVALID_REQUEST'],
    ['Command failed: /home/PRIVATE_ALICE/bin/tool -j monitors', 'PEER_COMMAND_FAILED'],
    ['spawn /home/PRIVATE_ALICE/bin/tool ENOENT', 'PEER_COMMAND_MISSING'],
    ['spawn /home/PRIVATE_ALICE/bin/tool EACCES', 'PEER_COMMAND_FAILED'],
    ['REMOTE_DAEMON_NOT_CONNECTED', 'REMOTE_DAEMON_NOT_CONNECTED'],
    ['INVOKE_TIMEOUT', 'OTHER'],
    ['ACCESS_REVOKED', 'OTHER'],
    ['[NOT_SUPPORTED] PRIVATE_ALICE', 'OTHER'],
    ['DESKTOP_PRIVATE_ALICE', 'OTHER'],
    ['DESKTOP_UNAVAILABLE PRIVATE_ALICE', 'OTHER'],
    ['CINDY_UPSTREAM_DISCONNECTED', 'CINDY_UPSTREAM_DISCONNECTED'],
  ])('projects remote desktop failure %s onto a closed-set cause', (rawError, code) => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    const failure = { operation: 'invoke', code: 'IPC_ERROR', rawError };
    recordSyncDiagnostic({ ...failure, channel: REMOTE_DESKTOP_CHANNEL });
    expect(recorder.mock.calls[0]?.[0].meta).toMatchObject({ reason: 'IPC_ERROR', code });
    expect(JSON.stringify(recorder.mock.calls)).not.toContain('PRIVATE_ALICE');
    if (code === 'CINDY_UPSTREAM_DISCONNECTED') return;
    recordSyncDiagnostic({ ...failure, channel: 'local-db:sessions:list' });
    expect(recorder.mock.calls[1]?.[0].meta).toMatchObject({ code: 'OTHER' });
  });

  it('classifies the refusals the controlled catalog reader really sends', async () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    const source = 'private-device';
    const listed = { status: 'complete' as const, locations: [{ agentDeviceId: source, name: 'PRIVATE_ALICE' }] };
    const empty = { status: 'complete' as const, locations: [] };
    const refused = (code: string) => ({ ok: false, error: { code, message: 'PRIVATE_ALICE' } }) as InvokeResultPayload;
    const cases: Array<[Array<Awaited<ReturnType<ControlledModelCatalogDeps['locations']>>>, InvokeResultPayload, string]> = [
      [[empty], refused('INTERNAL'), 'SOURCE_NOT_LISTED'],
      [[{ status: 'degraded', locations: [] }], refused('INTERNAL'), 'SOURCE_DIRECTORY_DEGRADED'],
      [[listed, empty], refused('INTERNAL'), 'SOURCE_UNLISTED_DURING_READ'],
      [[listed, listed], refused('REMOTE_DISABLED'), 'SOURCE_ACCESS_REFUSED'],
      [[listed, listed], refused('INTERNAL'), 'SOURCE_READ_REJECTED'],
      [[listed, listed], refused('INVOKE_TIMEOUT'), 'DEVICE_LINK_TIMEOUT'],
    ];
    for (const [snapshots, reply] of cases) {
      const locations = vi.fn<ControlledModelCatalogDeps['locations']>();
      for (const snapshot of snapshots) locations.mockResolvedValueOnce(snapshot);
      const read = createControlledModelCatalogReader({
        assertReceivedShareNotRemoved: null, assertCaller: () => {}, captureOwner: () => () => {},
        retryShareDirectory: async () => ({}), locations, invoke: async () => reply,
      });
      const error = await read({ op: 'read', agentDeviceId: source, channel: 'maker:provider:list', args: [] })
        .then(() => null, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      recordSyncDiagnostic({
        operation: 'invoke', channel: 'maker:model-catalog:read', code: 'IPC_ERROR', rawError: (error as Error).message,
      });
    }
    expect(recorder.mock.calls.map(([event]) => event.meta.code)).toEqual(cases.map(([, , code]) => code));
    expect(JSON.stringify(recorder.mock.calls)).not.toMatch(/PRIVATE_ALICE|private-device/);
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

  it('separates where a busy failure came from without keeping its text', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    const cases: Array<[string | undefined, string]> = [
      ['local remote invoke queue is full', 'LOCAL_QUEUE_FULL'],
      ['remote invoke expired before dispatch', 'LOCAL_QUEUE_EXPIRED'],
      ['[DEVICE_LINK_BUSY] remote invoke expired before dispatch', 'LOCAL_QUEUE_EXPIRED'],
      ['remote invoke expired across system suspend', 'SYSTEM_SUSPEND'],
      ['background refresh paused while checking relay connectivity', 'RELAY_PROBE_PAUSE'],
      ['request expired before socket write within 10000ms', 'EXPIRED_BEFORE_WRITE'],
      ['reliable transport buffer is full for peer a1b2c3d4', 'PEER_SEND_BUFFER_FULL'],
      ['websocket send buffer is full', 'SOCKET_SEND_BUFFER_FULL'],
      ['relay frame burst budget is full', 'SOCKET_SEND_BUFFER_FULL'],
      ['Agent-Net session send backlog is full', 'SESSION_SEND_BUFFER_FULL'],
      ['invoke expired before session dispatch', 'SESSION_QUEUE_EXPIRED'],
      ['remote invoke execution queue is full', 'REMOTE_EXECUTION_QUEUE_FULL'],
      ['Too many pending requests', 'REMOTE_REPLY_TABLE_FULL'],
      ['[DEVICE_LINK_BUSY] Too many pending requests', 'REMOTE_REPLY_TABLE_FULL'],
      ['Too many pending requests PRIVATE_ALICE', 'OTHER'],
      ['remote invoke execution queue is full PRIVATE_ALICE', 'OTHER'],
      ['PRIVATE_ALICE for peer a1b2c3d4', 'OTHER'],
      [undefined, 'OTHER'],
    ];
    for (const [rawError] of cases) {
      recordSyncDiagnostic({ operation: 'invoke', channel: 'local-db:sessions:list', code: 'BACKPRESSURE', rawError });
    }
    const events = recorder.mock.calls.map(([event]) => event);
    expect(events.map(event => [event.code, event.meta.reason, event.meta.code]))
      .toEqual(cases.map(([, cause]) => ['SYNC_BACKPRESSURE', 'BACKPRESSURE', cause]));
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_ALICE|a1b2c3d4|expired before|is full|Too many/);
  });

  const UNREACHABLE = 'peer is listed online but could not be reached yet';

  it('separates a listed peer that cannot be dialed from a local link that is down', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    const dial = { reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 37, relay: 'udp', otherPeerLinked: true } as const;
    for (const rawError of [UNREACHABLE, `[DEVICE_LINK_NOT_CONNECTED] ${UNREACHABLE}`,
      `[DEVICE_LINK_NOT_CONNECTED] ${UNREACHABLE} (request not sent)`, 'not connected to relay', `${UNREACHABLE} /Users/alice`]) {
      recordSyncDiagnostic({ operation: 'subscribe', channel: 'subscribe', code: 'NOT_CONNECTED', rawError, dial });
    }
    const metas = recorder.mock.calls.map(([event]) => event.meta);
    const base = { service: 'device-link', action: 'subscribe', channel: 'subscribe', source: 'main', reason: 'NOT_CONNECTED' };
    const unreachable = {
      ...base, code: 'PEER_UNREACHABLE', phase: 'NATIVE_CONNECT_TIMEOUT', disposition: 'relay-udp',
      connection: 'other-peer-linked', attempt: 20,
    };
    expect(metas).toEqual([unreachable, unreachable, unreachable, { ...base, code: 'LOCAL_LINK_DOWN' }, { ...base, code: 'OTHER' }]);
  });

  it.each([
    ['no lookup', undefined, { phase: 'unknown', disposition: 'unknown', connection: 'unknown' }],
    ['no live socket', null, { phase: 'unknown', disposition: 'unknown', connection: 'unknown' }],
    ['no recent dial', { reason: null, attempt: null, relay: 'down', otherPeerLinked: false },
      { phase: 'NO_RECENT_DIAL_FAILURE', disposition: 'relay-down', connection: 'no-other-peer-linked' }],
    ['unlisted text', { reason: 'PRIVATE_ALICE', attempt: 4, relay: 'PRIVATE_ALICE' as 'udp', otherPeerLinked: null },
      { phase: 'OTHER', disposition: 'unknown', connection: 'unknown', attempt: 1 }],
  ] as const)('keeps partial dial evidence honest and closed-set (%s)', async (_name, dial, expected) => {
    const reporter = new StructuredDiagnosticsReporter({
      storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
      getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
      now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
    });
    await reporter.start();
    setStructuredDiagnosticRecorder(input => reporter.record(input));
    for (let count = 0; count < 2; count++) {
      recordSyncDiagnostic({ operation: 'invoke', channel: 'maker:remote-resources:list', kind: 'bot-groups',
        code: 'NOT_CONNECTED', rawError: UNREACHABLE, dial });
    }
    const [entry] = reporter.peekQueue();
    expect(entry?.event.meta).toEqual({
      service: 'device-link', action: 'invoke', channel: 'maker:remote-resources:list', source: 'main',
      kind: 'bot-groups', reason: 'NOT_CONNECTED', code: 'PEER_UNREACHABLE', repeatCount: 2, ...expected,
    });
    expect(JSON.stringify(reporter.peekQueue())).not.toContain('PRIVATE_ALICE');
  });

  it.each([
    'CONNECTION_LIMIT', 'PEER_NOT_ADMITTED', 'CONNECT_FAILED', 'STREAM_LIMIT', 'INVALID_ADDRESS', 'INVALID_PEER_LIST', 'INVALID_RELAY_ID', 'DUPLICATE_PEER',
    'NATIVE_ENGINE_FAILURE', 'INVALID_NATIVE_COMMAND', 'AGENT_NET_NATIVE_COMMAND_FAILED', 'AGENT_NET_ENGINE_CLOSED',
  ])('keeps the native engine dial code %s apart from OTHER after sanitizing', async (reason) => {
    const reporter = new StructuredDiagnosticsReporter({
      storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
      getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
      now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
    });
    await reporter.start();
    setStructuredDiagnosticRecorder(input => reporter.record(input));
    recordSyncDiagnostic({ operation: 'subscribe', channel: 'subscribe', code: 'MAPPED_NOT_CONNECTED',
      rawError: `[DEVICE_LINK_NOT_CONNECTED] ${UNREACHABLE}`, dial: { reason, attempt: 1, relay: 'udp', otherPeerLinked: null } });
    const event = reporter.peekQueue()[0]?.event;
    expect(event).toMatchObject({ code: 'SYNC_NOT_CONNECTED', meta: { code: 'PEER_UNREACHABLE', phase: reason } });
    expect(event?.meta).not.toHaveProperty('reason');
  });

  it('does not merge back-to-back failures whose dial reason or relay route differs', async () => {
    const reporter = new StructuredDiagnosticsReporter({
      storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
      getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
      now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
    });
    await reporter.start();
    setStructuredDiagnosticRecorder(input => reporter.record(input));
    for (const [reason, relay] of [['NATIVE_CONNECT_TIMEOUT', 'udp'], ['NATIVE_CONNECT_TIMEOUT', 'websocket'],
      ['NATIVE_CONNECTION_CLOSED', 'websocket']] as const) {
      recordSyncDiagnostic({ operation: 'subscribe', channel: 'subscribe', code: 'NOT_CONNECTED', rawError: UNREACHABLE,
        dial: { reason, attempt: 5, relay, otherPeerLinked: true } });
    }
    expect(reporter.peekQueue().map(({ event }) => [event.meta?.phase, event.meta?.disposition])).toEqual([
      ['NATIVE_CONNECT_TIMEOUT', 'relay-udp'], ['NATIVE_CONNECT_TIMEOUT', 'relay-websocket'],
      ['NATIVE_CONNECTION_CLOSED', 'relay-websocket'],
    ]);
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
