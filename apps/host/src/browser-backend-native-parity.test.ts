import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  HOST_BROWSER_SETTINGS_ACTIONS,
  HOST_CONTRACT_CHANNELS,
  createHostChannelHandlers,
} from '@cindy/maker-shared/host-channel-contract';
import { createBrowserBackendIpcHandlers } from '../../desktop/src/main/mcp-integrations/browser-backend/settings-ipc.ts';
import { RealProfileError } from '../../desktop/src/main/mcp-integrations/browser-real-profile/types.ts';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.ts';
import { hostFailureIpcError } from '../../desktop/src/shared/ipcError.ts';
import { createHostWriteAdmission } from './agent/profile-hold.ts';
import { createHostServer } from './server.mjs';
import { createHostService, HOST_PATHS_ALLOWED_WHILE_HELD } from './service.mjs';
import { createWebAuth } from './web-auth.mjs';

const EXPECTED_BROWSER_ACTIONS: Readonly<Record<string, string>> = Object.freeze({
  'get-state': 'getState',
  'set-kind': 'setKind',
  'set-use-real-profile': 'setUseRealProfile',
  reset: 'reset',
  'get-health': 'getHealth',
  recover: 'recover',
  'probe-source-read': 'probeSourceRead',
  'open-extension-store': 'openExtensionStore',
});

const SAMPLE_PAYLOADS: Readonly<Record<string, Record<string, unknown>>> = Object.freeze({
  'get-state': {},
  'set-kind': { kind: 'user-browser' },
  'set-use-real-profile': { enabled: true },
  reset: {},
  'get-health': {},
  recover: {},
  'probe-source-read': {},
  'open-extension-store': {},
});

const NON_COMPLIANT_CONTEXTS: ReadonlyArray<readonly [string, unknown]> = [
  ['omitted', undefined],
  ['null', null],
  ['empty object', {}],
  ['paired web caller', { caller: 'web:session-synthetic' }],
  ['device caller', { caller: 'device:synthetic-peer' }],
  ['trustedNativeClient false', { trustedNativeClient: false }],
  ['trustedNativeClient undefined', { trustedNativeClient: undefined }],
  ['trustedNativeClient null', { trustedNativeClient: null }],
  ['trustedNativeClient number 1', { trustedNativeClient: 1 }],
  ['trustedNativeClient string true', { trustedNativeClient: 'true' }],
  ['caller with false flag', { caller: 'local-api:host', trustedNativeClient: false }],
];

function isPermissionDeniedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as { code?: unknown }).code === 'PERMISSION_DENIED' &&
    error.message === '[PERMISSION_DENIED] A trusted desktop renderer is required'
  );
}

function isHoldPreconditionError(error: unknown, expectedReason?: string): boolean {
  if (!(error instanceof Error)) return false;
  const typed = error as { code?: unknown; reason?: unknown };
  if (typed.code !== 'PRECONDITION_FAILED') return false;
  if (expectedReason !== undefined && typed.reason !== expectedReason) return false;
  return true;
}

function buildSyntheticIpcStubs() {
  const counts: Record<string, number> = {
    getState: 0,
    setKind: 0,
    setUseRealProfile: 0,
    reset: 0,
    getHealth: 0,
    recover: 0,
    probeSourceRead: 0,
    openExtensionStore: 0,
  };
  let activeKind: 'external' | 'rsb-webview' | 'user-browser' = 'rsb-webview';
  let useRealProfile = false;
  let forceError: (() => Error) | null = null;
  const handlers = createBrowserBackendIpcHandlers({
    assertTrusted() {},
    getState() {
      counts.getState += 1;
      if (forceError) throw forceError();
      return {
        active: activeKind,
        systemDefault: 'external',
        isOverride: activeKind !== 'external',
        useRealProfile,
      };
    },
    async setKind(kind) {
      counts.setKind += 1;
      if (forceError) throw forceError();
      activeKind = kind;
      return activeKind;
    },
    async setUseRealProfile(enabled) {
      counts.setUseRealProfile += 1;
      if (forceError) throw forceError();
      useRealProfile = enabled;
      return useRealProfile;
    },
    async reset() {
      counts.reset += 1;
      if (forceError) throw forceError();
      activeKind = 'external';
      useRealProfile = false;
      return activeKind;
    },
    async getHealth() {
      counts.getHealth += 1;
      if (forceError) throw forceError();
      return { active: activeKind, status: 'ready', canRecover: true };
    },
    async recover() {
      counts.recover += 1;
      if (forceError) throw forceError();
      return { ok: true, health: { active: activeKind, status: 'ready', canRecover: true } };
    },
    probeSourceRead() {
      counts.probeSourceRead += 1;
      if (forceError) throw forceError();
      return { readable: true };
    },
    async openExtensionStore() {
      counts.openExtensionStore += 1;
      if (forceError) throw forceError();
      return { ok: true };
    },
  });
  return {
    counts,
    handlers,
    setForceError(fn: (() => Error) | null) {
      forceError = fn;
    },
  };
}

async function dispatchSyntheticServerRequest(
  server: EventEmitter,
  options: {
    pathname: string;
    headers: Record<string, string>;
    body?: Record<string, unknown>;
    remoteAddress?: string;
  },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const payload = Buffer.from(JSON.stringify(options.body ?? {}), 'utf8');
  const req = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: options.pathname,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json', ...options.headers },
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    aborted: false,
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
  });
  let statusCode = 0;
  let endedText = '';
  let finish!: () => void;
  const done = new Promise<void>(resolve => {
    finish = resolve;
  });
  const res = Object.assign(new EventEmitter(), {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    writeHead(code: number) {
      statusCode = code;
      res.headersSent = true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        endedText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
      res.writableEnded = true;
      res.emit('finish');
      finish();
    },
  });
  server.emit('request', req, res);
  await done;
  return {
    status: statusCode,
    body: endedText ? (JSON.parse(endedText) as Record<string, unknown>) : {},
  };
}

test('all 8 browser-backend actions match trustedRenderer contract, web-adapter exclusion, and held trustedRead classification', () => {
  assert.deepEqual(HOST_BROWSER_SETTINGS_ACTIONS, EXPECTED_BROWSER_ACTIONS);
  const webHandlers = createHostChannelHandlers(async () => ({ ok: true }));
  const heldAll = new Set(Object.values(HOST_PATHS_ALLOWED_WHILE_HELD).flat());

  for (const [action, handler] of Object.entries(EXPECTED_BROWSER_ACTIONS)) {
    const channel = `browser-backend:${action}`;
    const hostPath = `/api/browser-backend/${action}`;
    const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === channel);
    assert.ok(entry, `${channel} exists in HOST_CONTRACT_CHANNELS`);
    assert.equal(entry.hostPath, hostPath);
    assert.equal(entry.trustedRenderer, true, `${channel} requires trustedRenderer`);
    assert.equal(webHandlers[`browserBackend.${handler}`], undefined, `${channel} excluded from web adapter`);

    if (action === 'get-state') {
      assert.equal(HOST_PATHS_ALLOWED_WHILE_HELD.read.includes(hostPath), false, `${hostPath} is not in untrusted read`);
      assert.equal(HOST_PATHS_ALLOWED_WHILE_HELD.trustedRead.includes(hostPath), true, `${hostPath} is in trustedRead`);
    } else {
      assert.equal(heldAll.has(hostPath), false, `${hostPath} is refused while held`);
    }
  }
});

test('non-compliant contexts reject all 8 browser-backend paths before dispatch with zero calls', async () => {
  const calls: Array<{ handler: string; payload: unknown }> = [];
  const invoke = createHostService({
    browserBackend: async (handler: string, payload: unknown) => {
      calls.push({ handler, payload });
      return { ok: true };
    },
  });

  for (const action of Object.keys(EXPECTED_BROWSER_ACTIONS)) {
    const hostPath = `/api/browser-backend/${action}`;
    const payload = SAMPLE_PAYLOADS[action];
    for (const [label, context] of NON_COMPLIANT_CONTEXTS) {
      await assert.rejects(
        () => invoke(hostPath, payload, context as Record<string, unknown>),
        isPermissionDeniedError,
        `${hostPath} must reject ${label}`,
      );
    }
  }
  assert.deepEqual(calls, []);
});

test('compliant native context dispatches each of the 8 browser-backend actions exactly once and preserves payloads, results, and errors', async () => {
  const synthetic = buildSyntheticIpcStubs();
  const dispatched: Array<{ handler: string; payload: unknown }> = [];
  const invoke = createHostService({
    browserBackend: async (handler: keyof typeof synthetic.handlers, payload: unknown) => {
      dispatched.push({ handler, payload });
      return synthetic.handlers[handler](undefined, payload);
    },
  });

  for (const [action, handler] of Object.entries(EXPECTED_BROWSER_ACTIONS)) {
    const hostPath = `/api/browser-backend/${action}`;
    const payload = SAMPLE_PAYLOADS[action];
    const before = dispatched.length;
    const response = await invoke(hostPath, payload, { trustedNativeClient: true });
    assert.equal(response.status, 200, `${hostPath} succeeds for trustedNativeClient`);
    assert.equal(dispatched.length, before + 1, `${hostPath} dispatches exactly once`);
    assert.equal(dispatched[before].handler, handler);
    assert.deepEqual(dispatched[before].payload, payload);
    assert.equal(synthetic.counts[handler], 1, `${handler} stub called once`);
  }

  await assert.rejects(
    () => invoke('/api/browser-backend/set-kind', { kind: 'not-a-kind' }, { trustedNativeClient: true }),
    (err: unknown) => err instanceof Error && (err as { code?: unknown }).code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    () => invoke('/api/browser-backend/set-use-real-profile', { enabled: 'yes' }, { trustedNativeClient: true }),
    (err: unknown) => err instanceof Error && (err as { code?: unknown }).code === 'INVALID_PARAMS',
  );

  synthetic.setForceError(() => new RealProfileError('PROFILE_LOCKED', 'Close login browser first'));
  await assert.rejects(
    () => invoke('/api/browser-backend/set-use-real-profile', { enabled: true }, { trustedNativeClient: true }),
    (err: unknown) => err instanceof Error && (err as { code?: unknown }).code === 'PROFILE_LOCKED',
  );

  synthetic.setForceError(() => {
    try {
      throwIpcError('OWNER_CHANGED', 'stale owner');
    } catch (e) {
      return e as Error;
    }
    return new Error('unreachable');
  });
  await assert.rejects(
    () => invoke('/api/browser-backend/reset', {}, { trustedNativeClient: true }),
    (err: unknown) => err instanceof Error && (err as { code?: unknown }).code === 'OWNER_CHANGED',
  );
  synthetic.setForceError(null);
});

test('missing runtime preserves original errors for compliant native callers while untrusted callers still fail closed before dispatch', async () => {
  let notReadyCalls = 0;
  const invokeNotReady = createHostService({
    browserBackend: () => {
      notReadyCalls += 1;
      throw new Error('HOST_RUNTIME_NOT_READY');
    },
  });
  const invokeMissingDep = createHostService({});

  for (const action of Object.keys(EXPECTED_BROWSER_ACTIONS)) {
    const hostPath = `/api/browser-backend/${action}`;
    const payload = SAMPLE_PAYLOADS[action];
    const beforeUntrusted = notReadyCalls;

    await assert.rejects(
      () => invokeNotReady(hostPath, payload, { caller: 'web:untrusted' }),
      isPermissionDeniedError,
    );
    assert.equal(notReadyCalls, beforeUntrusted);

    await assert.rejects(
      () => invokeMissingDep(hostPath, payload, { caller: 'web:untrusted' }),
      isPermissionDeniedError,
    );

    const before = notReadyCalls;
    await assert.rejects(
      () => invokeNotReady(hostPath, payload, { trustedNativeClient: true }),
      (err: unknown) => err instanceof Error && err.message === 'HOST_RUNTIME_NOT_READY',
    );
    assert.equal(notReadyCalls, before + 1);

    await assert.rejects(
      () => invokeMissingDep(hostPath, payload, { trustedNativeClient: true }),
      TypeError,
    );
  }
});

test('profile hold and owner drain keep get-state trusted-only and refuse the other 7 actions before dispatch', async () => {
  const { reason: drainReason } = createHostWriteAdmission(() => null, () => true);
  for (const [heldGetter, expectedReason] of [
    [() => 'HOST_PROFILE_IN_USE_BY_DESKTOP: synthetic hold', undefined],
    [drainReason, 'HOST_OWNER_WRITE_DRAINING'],
  ] as const) {
    const calls: string[] = [];
    const invoke = createHostService({
      profileHold: heldGetter,
      browserBackend: async (handler: string) => {
        calls.push(handler);
        return { active: 'rsb-webview' };
      },
    });

    await assert.rejects(
      () => invoke('/api/browser-backend/get-state', {}, { caller: 'web:session' }),
      isPermissionDeniedError,
    );
    assert.deepEqual(calls, []);

    const allowed = await invoke('/api/browser-backend/get-state', {}, { trustedNativeClient: true });
    assert.equal(allowed.status, 200);
    assert.deepEqual(calls, ['getState']);

    for (const action of Object.keys(EXPECTED_BROWSER_ACTIONS)) {
      if (action === 'get-state') continue;
      const hostPath = `/api/browser-backend/${action}`;
      await assert.rejects(
        () => invoke(hostPath, SAMPLE_PAYLOADS[action], { caller: 'web:session' }),
        err => isHoldPreconditionError(err, expectedReason),
      );
      await assert.rejects(
        () => invoke(hostPath, SAMPLE_PAYLOADS[action], { trustedNativeClient: true }),
        err => isHoldPreconditionError(err, expectedReason),
      );
    }
    assert.deepEqual(calls, ['getState']);
  }
});

test('in-memory Host server enforces native headers, blocks paired web cookies and origins, preserves ownerless 409, and keeps missing-runtime 500', async () => {
  const token = 'synthetic-host-token';
  const instanceId = 'synthetic-host-instance';
  const webAuth = createWebAuth();
  const webCookie = `cindy_host_web=${webAuth.exchange(webAuth.pair())}`;
  let ownerReady = true;
  let runtimeReady = true;
  const calls: Array<{ handler: string; payload: unknown }> = [];

  const server = createHostServer({
    token,
    instanceId,
    webAuth,
    probe: () => ({ status: 'ok' }),
    isOwnerReady: () => ownerReady,
    browserBackend: async (handler: string, payload: unknown) => {
      calls.push({ handler, payload });
      if (!runtimeReady) throw new Error('HOST_RUNTIME_NOT_READY');
      return { ok: true, handler };
    },
  });

  const nativeHeaders = {
    authorization: `Bearer ${token}`,
    'x-cindy-host-instance': instanceId,
  };

  for (const [action, handler] of Object.entries(EXPECTED_BROWSER_ACTIONS)) {
    const pathname = `/api/browser-backend/${action}`;
    const body = SAMPLE_PAYLOADS[action];

    const webDenied = await dispatchSyntheticServerRequest(server, {
      pathname,
      headers: { cookie: webCookie },
      body,
    });
    assert.equal(webDenied.status, 403, `${pathname} rejects paired web cookie`);
    assert.equal(webDenied.body.error, 'PERMISSION_DENIED');

    const missingInstance = await dispatchSyntheticServerRequest(server, {
      pathname,
      headers: { authorization: `Bearer ${token}` },
      body,
    });
    assert.equal(missingInstance.status, 403, `${pathname} rejects bearer without instance header`);
    assert.equal(missingInstance.body.error, 'PERMISSION_DENIED');

    const withSameOrigin = await dispatchSyntheticServerRequest(server, {
      pathname,
      headers: { ...nativeHeaders, origin: 'http://127.0.0.1:1' },
      body,
    });
    assert.equal(withSameOrigin.status, 403, `${pathname} rejects same-origin browser request`);
    assert.equal(withSameOrigin.body.error, 'PERMISSION_DENIED');

    const withForeignOrigin = await dispatchSyntheticServerRequest(server, {
      pathname,
      headers: { ...nativeHeaders, origin: 'http://127.0.0.1:3000' },
      body,
    });
    assert.equal(withForeignOrigin.status, 403, `${pathname} rejects foreign origin`);
    assert.equal(withForeignOrigin.body.error, 'origin_not_allowed');

    ownerReady = false;
    const ownerless = await dispatchSyntheticServerRequest(server, {
      pathname,
      headers: nativeHeaders,
      body,
    });
    assert.equal(ownerless.status, 409, `${pathname} preserves ownerless 409 when owner is not ready`);
    assert.equal(ownerless.body.error, 'owner_runtime_unavailable');
    ownerReady = true;

    const beforeValid = calls.length;
    const ok = await dispatchSyntheticServerRequest(server, {
      pathname,
      headers: nativeHeaders,
      body,
    });
    assert.equal(ok.status, 200, `${pathname} succeeds for native client headers`);
    assert.deepEqual(ok.body, { ok: true, handler });
    assert.equal(calls.length, beforeValid + 1);
  }

  runtimeReady = false;
  const beforeMissing = calls.length;
  const missingRuntime = await dispatchSyntheticServerRequest(server, {
    pathname: '/api/browser-backend/get-state',
    headers: nativeHeaders,
    body: {},
  });
  assert.equal(missingRuntime.status, 500);
  assert.equal(missingRuntime.body.error, 'internal_error');
  assert.equal(missingRuntime.body.message, 'HOST_RUNTIME_NOT_READY');
  assert.equal(calls.length, beforeMissing + 1);
  server.close();
});

test('Host HTTP keeps browser login-copy failure codes for the desktop Settings client', async () => {
  const token = 'synthetic-host-token';
  const instanceId = 'synthetic-host-instance';
  const webAuth = createWebAuth();
  let failure = 'BROWSER_STATUS_UNAVAILABLE' as
    | 'BROWSER_STATUS_UNAVAILABLE'
    | 'STOP_FAILED'
    | 'FOREIGN_AGENT_BROWSER';
  const handlers = createBrowserBackendIpcHandlers({
    assertTrusted() {},
    getState: () => ({
      active: 'external' as const,
      systemDefault: 'external' as const,
      isOverride: false,
      useRealProfile: false,
    }),
    setKind: async () => 'external' as const,
    setUseRealProfile: async () => {
      throw new RealProfileError(failure, 'Login copy failed.');
    },
    reset: async () => 'external' as const,
    getHealth: async () => ({
      active: 'external' as const,
      status: 'ready' as const,
      canRecover: true,
    }),
    recover: async () => ({
      ok: true,
      health: { active: 'external' as const, status: 'ready' as const, canRecover: true },
    }),
    probeSourceRead: () => ({ readable: true }),
    openExtensionStore: async () => ({ ok: true as const }),
  });
  const server = createHostServer({
    token,
    instanceId,
    webAuth,
    probe: () => ({ status: 'ok' }),
    isOwnerReady: () => true,
    browserBackend: (handler: keyof typeof handlers, payload: unknown) =>
      handlers[handler](undefined, payload),
  });
  const headers = {
    authorization: `Bearer ${token}`,
    'x-cindy-host-instance': instanceId,
  };

  for (const code of [
    'BROWSER_STATUS_UNAVAILABLE',
    'STOP_FAILED',
    'FOREIGN_AGENT_BROWSER',
  ] as const) {
    failure = code;
    const response = await dispatchSyntheticServerRequest(server, {
      pathname: '/api/browser-backend/set-use-real-profile',
      headers,
      body: { enabled: true },
    });
    assert.equal(response.body.error, code);
    assert.equal(hostFailureIpcError(response.body)?.code, code);
  }
  server.close();
});
