import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import fs, { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { findHostIpcEntry, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import type { DocumentScopedImPushStream } from '../../../desktop/src/main/im/feishuRegistrationPushDelivery.js';
import { createHostWechatAuthorizationDelivery } from '../../../desktop/src/main/im/hostWechatAuthorization.js';
import { createRegionalClientGate, type RegionalClientPorts } from '../../../desktop/src/main/im/regionalClientHandoff.js';
import { createDesktopRegionalClientCoordinator } from '../../../desktop/src/main/im/regionalClientProduction.js';
import { REGIONAL_PUSH_CHANNELS, WECHAT_AUTHORIZATION_PUSH_CHANNEL } from '../../../desktop/src/main/im/regionalPushDelivery.js';
import { createRegionalTeammateDrain } from '../../../desktop/src/main/im/regionalTeammateDrainCore.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { captureCutoverStartup, openProductionCutover } from '../agent/production-cutover.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  installBusinessFsWriteObserver,
  type BusinessFsWriteSample,
} from '../test-support/regional-im-process-boundary.ts';

const OWNER_ID = 'regional-restart-owner';
const hostDir = fileURLToPath(new URL('../../', import.meta.url));

function readSanitizedHostLogs(profile: string): string {
  const logDir = path.join(profile, 'logs');
  if (!fs.existsSync(logDir)) return '';
  let logs = '';
  for (const file of fs.readdirSync(logDir).sort()) {
    const raw = fs.readFileSync(path.join(logDir, file), 'utf8');
    const sanitized = raw
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
      .replace(/(?:token|secret|password)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '[redacted]');
    logs += `\n--- logs/${file} ---\n${sanitized.slice(-8000)}`;
  }
  return logs;
}

function readBoundaryEvents(boundaryDir: string): Array<Record<string, unknown>> {
  const file = path.join(boundaryDir, 'boundary-events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

function readReceiptRows(profile: string): { file: string; bytes: number; rows: Array<Record<string, unknown>> } {
  const files = fs.readdirSync(profile).filter(name => name.startsWith('regional-im-') && name.endsWith('.receipts'));
  assert.equal(files.length, 1, `Expected 1 regional receipt ledger, found ${JSON.stringify(files)}`);
  const full = path.join(profile, files[0]);
  const raw = fs.readFileSync(full, 'utf8');
  const rows = raw.trim().split('\n').filter(Boolean).map(line => (JSON.parse(line) as [Record<string, unknown>, string])[0]);
  return { file: files[0], bytes: Buffer.byteLength(raw, 'utf8'), rows };
}

function assertProcessExited(pid: number): void {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

interface RestartEnv {
  readonly root: string;
  readonly appData: string;
  readonly profile: string;
  readonly endpoints: string;
  readonly home: string;
  readonly boundaryDir: string;
  readonly t: ReturnType<typeof lifoCleanup>;
}

async function createIsolatedProfile(context: TestContext, label: string): Promise<RestartEnv> {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `cindy-regional-restart-${label}-`)));
  const appData = path.join(root, 'app-data');
  const profile = path.join(appData, 'CindyHost', 'cn');
  const endpoints = path.join(root, 'endpoints');
  const home = path.join(root, 'home');
  const boundaryDir = path.join(root, 'boundary');
  t.after(() => rm(root, { recursive: true, force: true }));
  const seeding = (async () => {
    await Promise.all([
      mkdir(profile, { recursive: true }),
      mkdir(endpoints, { recursive: true }),
      mkdir(home, { recursive: true }),
      mkdir(boundaryDir, { recursive: true }),
      mkdir(path.join(profile, '.dev-instances'), { recursive: true }),
    ]);
    const endpointConfig = JSON.stringify({
      authApiBaseUrl: 'https://fixture.invalid',
      modelAccessApiBaseUrl: 'https://fixture.invalid',
      deviceLinkApiBaseUrl: 'https://fixture.invalid',
    });
    await writeFile(path.join(endpoints, 'endpoint.json'), endpointConfig);
    await writeFile(path.join(endpoints, 'endpoint.cn.json'), endpointConfig);
    const ownerRoot = ownerScopedPath(profile, OWNER_ID);
    await mkdir(ownerRoot, { recursive: true });
    await writeFile(path.join(ownerRoot, 'model-disable-prefs.json'), JSON.stringify({ disabledProviders: { xd: true } }));

    await retireDesktopTransports(
      profile,
      () => ({ dataOwnerId: OWNER_ID, generation: 1 }),
      () => true,
      async () => {},
    );
    const initialCutover = await captureCutoverStartup(profile, true);
    assert.ok(initialCutover && !('linux' in initialCutover) && !('windows' in initialCutover));
    const seedBarrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
    const seedRuntime = await openProductionCutover(profile, initialCutover, seedBarrier, async () => new Map());
    assert.ok(seedRuntime?.cutover);
    try {
      await assert.rejects(
        admitHostProfile(profile, hostRuntimeLayout().drizzleDir, seedRuntime.cutover),
        { code: 'WRITER_RESTART_REQUIRED' },
      );
    } finally {
      await seedRuntime.release();
    }
  })();
  t.after(() => seeding.then(() => {}, () => {}));
  await seeding;
  return { root, appData, profile, endpoints, home, boundaryDir, t };
}

interface SpawnedHost {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly endpoint: { pid: number; baseUrl: string; instanceId: string };
  readonly token: string;
  readonly ownerStamp: HostIpcOwnerStamp;
  readonly exited: Promise<readonly [number | null, NodeJS.Signals | null]>;
  readonly getOutput: () => string;
  stopClean(label: string): Promise<{ stopAckMs: number; exitMs: number }>;
  killAbrupt(): Promise<void>;
}

async function spawnHostOnProfile(
  envInfo: RestartEnv,
  label: string,
  options: { testBootId?: string; expectCutoverRejection?: boolean } = {},
): Promise<SpawnedHost> {
  const { profile, appData, endpoints, home, boundaryDir, t } = envInfo;
  const slowFsEnabled = process.env.CINDY_TEST_SLOW_FS === '1';
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|tmpdir|tmp|temp|lang|lc_all|lc_ctype|tsx_disable_cache|cindy_test_slow_fs.*)$/i.test(key)));
  const child = spawn(process.execPath, [
    '--require', './src/test-support/exit-on-test-disconnect.cjs',
    '--import', 'tsx',
    ...(slowFsEnabled ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
    '--import', './src/loaders/register-raw.mjs',
    '--import', './src/test-support/regional-im-process-boundary.ts',
    'src/main.ts', 'serve', '--handover-to-host',
  ], {
    cwd: hostDir,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...baseEnv,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_CACHE_HOME: path.join(home, 'cache'),
      XDG_DATA_HOME: path.join(home, 'data'),
      CINDY_HOST_DATA_DIR: profile,
      CINDY_HOST_APP_DATA_DIR: appData,
      CINDY_HOST_ENDPOINT_DIR: endpoints,
      CINDY_REGIONAL_BOUNDARY_DIR: boundaryDir,
      ...(options.testBootId ? { CINDY_HOST_TEST_BOOT_ID: options.testBootId } : {}),
      ...(process.env.CINDY_HOST_SQLITE_VEC_PATH && { CINDY_HOST_SQLITE_VEC_PATH: process.env.CINDY_HOST_SQLITE_VEC_PATH }),
      CINDY_HOST_OWNER: OWNER_ID,
      CINDY_HOST_PORT: '0',
      CINDY_HOST_REGION: 'cn',
      CINDY_HOST_WINDOW_IPC: '1',
      XDT_DEVICE_ID_OVERRIDE: `fixture-regional-restart-${label}`,
      XDT_DISABLE_MODELS_FETCH: '1',
      GIT_NO_LAZY_FETCH: '1',
    },
  });

  child.on('message', (packet: unknown) => {
    if (!packet || typeof packet !== 'object') return;
    const msg = packet as { type?: unknown; instanceId?: unknown };
    if (msg.type === 'cindy-window-ready-v1' && typeof msg.instanceId === 'string') {
      child.send({
        type: 'cindy-window-key-v1',
        instanceId: msg.instanceId,
        spki: nativeWindowPublicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      });
    }
  });

  const exited = once(child, 'exit').then(([code, signal]) => [code as number | null, signal as NodeJS.Signals | null] as const);
  exited.catch(() => {});
  t.after(async () => {
    // real-wait: bound shutdown of the real Host child during test cleanup.
    const hardStop = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      if (child.exitCode === null && child.signalCode === null) {
        const ep = readHostEndpoint(profile);
        if (ep?.pid === child.pid) await requestHostStop(profile).catch(() => child.kill('SIGTERM'));
        else child.kill('SIGTERM');
      }
    } finally {
      try { await exited; } finally { clearTimeout(hardStop); }
    }
  });

  let output = '';
  const childStdout = child.stdout;
  const childStderr = child.stderr;
  assert.ok(childStdout && childStderr);
  for (const stream of [childStdout, childStderr]) {
    stream.on('data', chunk => { output = (output + chunk.toString()).slice(-12_000); });
  }

  if (options.expectCutoverRejection) {
    const [code, signal] = await exited;
    assert.notEqual(code, 0, `Expected unclean restart cutover rejection, got exit code=0 signal=${signal}\n${output}`);
    return {
      child,
      pid: child.pid!,
      endpoint: { pid: child.pid!, baseUrl: '', instanceId: '' },
      token: '',
      ownerStamp: { dataOwnerId: OWNER_ID, ownerGeneration: 1 },
      exited,
      getOutput: () => output,
      async stopClean() { return { stopAckMs: 0, exitMs: 0 }; },
      async killAbrupt() {},
    };
  }

  const lines = createInterface({ input: childStdout });
  try {
    for await (const [line] of on(lines, 'line', { signal: t.signal, close: ['close'] })) {
      if (line.startsWith('cindy-host listening on ')) break;
    }
  } finally {
    lines.close();
    childStdout.resume();
  }
  const endpoint = readHostEndpoint(profile);
  assert.ok(endpoint && endpoint.pid === child.pid, `Host (${label}) did not publish endpoint.\n${output}${readSanitizedHostLogs(profile)}`);

  while (true) {
    assert.ok(child.exitCode === null && child.signalCode === null, `Host (${label}) exited early:\n${output}${readSanitizedHostLogs(profile)}`);
    const status = await readHostProcessStatus(profile);
    t.signal.throwIfAborted();
    const runtime = 'runtime' in status ? status.runtime : undefined;
    if (runtime?.state === 'ready') break;
    assert.ok(!['blocked', 'error'].includes(runtime?.state), JSON.stringify(runtime));
    // real-wait: wait for real Host child startup state file to transition to ready.
    await delay(50, undefined, { signal: t.signal });
  }

  const token = (await readFile(path.join(profile, 'host-api-token'), 'utf8')).trim();
  const authRes = await fetch(`${endpoint.baseUrl}/api/auth/state`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      origin: endpoint.baseUrl,
      'content-type': 'application/json',
      'x-cindy-host-instance': endpoint.instanceId,
    },
    body: 'null',
  });
  assert.equal(authRes.status, 200);
  const authState = await authRes.json() as { dataOwnerId: string; ownerGeneration: number; canEnterApp: boolean };
  assert.equal(authState.dataOwnerId, OWNER_ID);
  assert.equal(authState.canEnterApp, true);
  const ownerStamp: HostIpcOwnerStamp = { dataOwnerId: authState.dataOwnerId, ownerGeneration: authState.ownerGeneration };

  return {
    child,
    pid: child.pid!,
    endpoint,
    token,
    ownerStamp,
    exited,
    getOutput: () => output,
    async stopClean(stopLabel: string) {
      const stopRequestedAt = performance.now();
      await requestHostStop(profile);
      const stopAckAt = performance.now();
      const [code, signal] = await exited;
      const exitedAt = performance.now();
      assert.equal(
        code,
        0,
        `Real Host child (${stopLabel}) exited with code=${code} signal=${signal} stopAckMs=${Math.round(stopAckAt - stopRequestedAt)} exitMs=${Math.round(exitedAt - stopRequestedAt)}\n${output}${readSanitizedHostLogs(profile)}`,
      );
      assertProcessExited(child.pid!);
      return {
        stopAckMs: Math.round(stopAckAt - stopRequestedAt),
        exitMs: Math.round(exitedAt - stopRequestedAt),
      };
    },
    async killAbrupt() {
      child.kill('SIGKILL');
      const [, signal] = await exited;
      assert.equal(signal, 'SIGKILL');
      assertProcessExited(child.pid!);
    },
  };
}

async function attachDesktopSession(
  envInfo: RestartEnv,
  host: SpawnedHost,
  options: { dropReceiptOp?: 'take' | 'active' | null } = {},
) {
  const { profile, t } = envInfo;
  const gate = createRegionalClientGate();
  let desktopPersonalLive = 0;
  let desktopTeammateLive = false;
  let enableHandoffCalls = 0;
  let dropTarget = options.dropReceiptOp ?? null;
  let dropped = false;
  const observed: string[] = [];

  const desktopTeammates = createRegionalTeammateDrain(
    () => (desktopTeammateLive ? [{ record: { id: 'desktop-restart-tm' } } as never] : []),
    async () => { desktopTeammateLive = false; },
  );
  const enableHandoff = (ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>) => {
    enableHandoffCalls += 1;
    const full: RegionalClientPorts = {
      ...ports,
      teammates: {
        ...desktopTeammates,
        async start() { desktopTeammateLive = true; },
      },
      personal: (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
        platform,
        identity: () => `desktop-restart-${platform}`,
        async start() { if (platform === 'wecom') desktopPersonalLive += 1; },
        async close() { if (platform === 'wecom') desktopPersonalLive = Math.max(0, desktopPersonalLive - 1); },
      })),
      imStarted: () => true,
      serialize: op => op(),
      quiesce: async () => {},
    };
    if (gate.enabled()) gate.rebind(full);
    else gate.enable(full);
  };

  let currentStream: (DocumentScopedImPushStream & { instance: string; owner: HostIpcOwnerStamp; stop(): void }) | null = null;
  const docMap = new WeakMap<object, {
    caller: { id: string; signal: AbortSignal };
    frame: { detached: boolean; isDestroyed(): boolean; send(ch: string, p: unknown): void };
    target: {
      contents: { isDestroyed(): boolean };
      frame: { detached: boolean; isDestroyed(): boolean; send(ch: string, p: unknown): void };
      pageGeneration(): number;
      watchGone(retire: () => void): () => void;
    };
  }>();

  const ipcProxy = createHostIpcProxy({
    baseUrl: host.endpoint.baseUrl,
    token: host.token,
    instanceId: host.endpoint.instanceId,
    readOwner: () => ({ ...host.ownerStamp, canEnterApp: true }),
    modelConnection: () => currentStream ?? undefined,
    isOwnerBoundaryPending: () => false,
    applyAuthState: () => {},
  });
  const wechatAuthDelivery = createHostWechatAuthorizationDelivery({
    owner: () => host.ownerStamp,
    boundaryPending: () => false,
    currentStream: () => currentStream ?? undefined,
    async openExternal() {},
  });

  const coordinator = createDesktopRegionalClientCoordinator({
    gate,
    profileDir: () => profile,
    publicKey: nativeWindowPublicKey,
    readOwner: () => ({ ...host.ownerStamp, canEnterApp: true }),
    readRealm: () => 'cn',
    isOwnerBoundaryPending: () => false,
    currentStream: () => currentStream,
    captureDocument: sender => docMap.get(sender)?.caller ?? null,
    openWindow: async sender => {
      const entry = docMap.get(sender);
      assert.ok(entry);
      const link = await ipcProxy.openRegional!(entry.caller, entry.target);
      return {
        ...link,
        async request(...params: Parameters<typeof link.request>) {
          const receipt = await link.request(...params);
          observed.push(`${params[1]}/${receipt?.phase ?? '-'}/${receipt?.epoch ?? ''}`);
          if (!dropped && dropTarget && params[1] === dropTarget && receipt?.phase === dropTarget) {
            dropped = true;
            dropTarget = null;
            throw new Error('D8_RECEIPT_DROPPED');
          }
          return receipt;
        },
      };
    },
    isTrusted: sender => docMap.has(sender),
    frameOf: sender => docMap.get(sender)?.frame ?? null,
    wechatAuthorization: wechatAuthDelivery,
    invokeHost(channel, args, doc) {
      const entry = findHostIpcEntry(channel);
      assert.ok(entry);
      return ipcProxy.invoke(entry, args, doc);
    },
    receiveRegionalPush: (channel, payload, stamp) => ipcProxy.receiveRegional?.(channel, payload, stamp) === true,
    enableHandoff,
  });

  const streamId = randomUUID();
  const streamAbort = new AbortController();
  const ready = Promise.withResolvers<void>();
  const sse = startHostEventStream({
    confirmations: true,
    open: (query, signal) => fetch(`${host.endpoint.baseUrl}/events${query}`, {
      headers: {
        authorization: `Bearer ${host.token}`,
        'x-cindy-host-instance': host.endpoint.instanceId,
        'x-cindy-model-connection': streamId,
        'x-cindy-host-owner': host.ownerStamp.dataOwnerId!,
        'x-cindy-host-owner-generation': String(host.ownerStamp.ownerGeneration),
      },
      signal,
    }),
    onError: ready.reject,
    onEvent(event: Record<string, unknown>) {
      if (event.type !== 'plugin_push' || typeof event.channel !== 'string') return;
      if (event.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL) {
        if (coordinator.isRemoteActive()) wechatAuthDelivery.receive(event.channel, event.payload, event.ownerStamp);
        return;
      }
      if (REGIONAL_PUSH_CHANNELS.has(event.channel) && coordinator.isRemoteActive()) {
        coordinator.receivePush(event.channel, event.payload, event.ownerStamp);
      }
    },
    onState(next) { if (next.status === 'connected') ready.resolve(); },
  });
  currentStream = {
    id: streamId,
    signal: streamAbort.signal,
    instance: host.endpoint.instanceId,
    owner: host.ownerStamp,
    stop() {
      streamAbort.abort();
      sse.stop();
    },
  };
  t.after(() => currentStream?.stop());
  await ready.promise;

  const openDocs: Array<() => void> = [];
  function createWindow(label: string) {
    const id = `restart-${label}-${randomUUID()}`;
    const docAbort = new AbortController();
    const frame = { isDestroyed: () => docAbort.signal.aborted, detached: false, send() {} };
    const contents = { isDestroyed: () => docAbort.signal.aborted, mainFrame: frame };
    const caller = { id, signal: docAbort.signal };
    const target = {
      contents,
      frame,
      pageGeneration: () => 1,
      watchGone(retire: () => void) {
        docAbort.signal.addEventListener('abort', retire, { once: true });
        return () => docAbort.signal.removeEventListener('abort', retire);
      },
    };
    docMap.set(contents, { caller, frame, target });
    const close = () => {
      docAbort.abort();
      ipcProxy.retireDocument?.(id);
    };
    openDocs.push(close);
    t.after(close);
    return {
      contents,
      caller,
      close,
      invoke<T = unknown>(channel: string, args: unknown[] = []): Promise<T> {
        return coordinator.invokeWindowCall({ sender: contents, senderFrame: frame }, channel, args, caller) as Promise<T>;
      },
      invokeRawBypass<T = unknown>(channel: string, args: unknown[] = []): Promise<T> {
        const entry = findHostIpcEntry(channel);
        assert.ok(entry);
        return ipcProxy.invoke(entry, args, caller) as Promise<T>;
      },
    };
  }

  return {
    gate,
    coordinator,
    observed,
    createWindow,
    getDesktopPersonalLive: () => desktopPersonalLive,
    getDesktopTeammateLive: () => desktopTeammateLive,
    getEnableHandoffCalls: () => enableHandoffCalls,
    wasDropped: () => dropped,
    closeSession() {
      for (const close of openDocs) close();
      currentStream?.stop();
      coordinator.onConnectionDisconnected();
    },
  };
}

test('same-profile restart after clean Host shutdown recovers monotonically without deleting receipts or duplicating listeners', {
  skip: process.platform !== 'darwin',
  timeout: 180_000,
}, async context => {
  const envInfo = await createIsolatedProfile(context, 'clean');
  const desktopWrites: BusinessFsWriteSample[] = [];
  envInfo.t.after(installBusinessFsWriteObserver('desktop', sample => { desktopWrites.push(sample); }));

  const host1 = await spawnHostOnProfile(envInfo, 'clean-h1');
  const desk1 = await attachDesktopSession(envInfo, host1);
  const winA1 = desk1.createWindow('h1-a');

  await winA1.invoke('wecomBot:set-config', [{ botId: 'restart-clean-bot', secret: 'restart-clean-secret' }]);
  assert.equal(desk1.coordinator.activeEpoch(), 2);
  assert.equal(desk1.coordinator.isRemoteActive(), true);

  const beforeStopLedger = readReceiptRows(envInfo.profile);
  assert.equal(beforeStopLedger.rows.at(-1)?.phase, 'active');
  assert.equal(beforeStopLedger.rows.at(-1)?.epoch, 2);

  const stop1 = await host1.stopClean('clean-h1');
  desk1.closeSession();

  const afterStopLedger = readReceiptRows(envInfo.profile);
  assert.equal(afterStopLedger.file, beforeStopLedger.file);
  assert.ok(afterStopLedger.rows.length > beforeStopLedger.rows.length);
  assert.equal(afterStopLedger.rows.at(-1)?.phase, 'abort');
  assert.equal(afterStopLedger.rows.at(-1)?.epoch, 2);
  assert.equal(afterStopLedger.rows.at(-1)?.holder, 'host');

  const host2 = await spawnHostOnProfile(envInfo, 'clean-h2');
  assert.notEqual(host2.pid, host1.pid);
  assert.notEqual(host2.endpoint.instanceId, host1.endpoint.instanceId);

  const desk2 = await attachDesktopSession(envInfo, host2);
  const winA2 = desk2.createWindow('h2-a');
  await assert.rejects(() => winA2.invokeRawBypass('wecomBot:get-status'), /IM_REGIONAL_HANDOVER_REQUIRED/);

  const status = await winA2.invoke<{ botId: string | null }>('wecomBot:get-status');
  assert.equal(status.botId, 'restart-clean-bot');
  assert.equal(desk2.gate.phase(), 'remote');
  assert.equal(desk2.coordinator.activeEpoch(), 4);
  assert.equal(desk2.coordinator.isRemoteActive(), true);
  assert.equal(desk2.getDesktopPersonalLive(), 0);
  assert.equal(desk2.getDesktopTeammateLive(), false);

  const afterRestartLedger = readReceiptRows(envInfo.profile);
  assert.equal(afterRestartLedger.file, beforeStopLedger.file);
  assert.ok(afterRestartLedger.bytes > afterStopLedger.bytes);
  assert.equal(afterRestartLedger.rows[0]?.epoch, 1);
  assert.equal(afterRestartLedger.rows.at(-1)?.epoch, 4);
  assert.equal(afterRestartLedger.rows.at(-1)?.phase, 'active');
  assert.equal(afterRestartLedger.rows.at(-1)?.target, host2.endpoint.instanceId);

  const events = readBoundaryEvents(envInfo.boundaryDir);
  const maxLive = events
    .filter(e => e.type === 'wecom_socket_connect')
    .reduce((max, e) => Math.max(max, Number(e.live ?? 0)), 0);
  assert.ok(maxLive <= 1, `Expected single WeCom socket, got max live=${maxLive}`);

  const stop2 = await host2.stopClean('clean-h2');
  desk2.closeSession();

  const hostReceiptWrites = events
    .filter(e => e.type === 'business_fs_write' && e.kind === 'receipt' && typeof e.durationMs === 'number')
    .map(e => ({ pid: Number(e.pid ?? 0), durationMs: Number(e.durationMs) }));
  const desktopReceiptWrites = desktopWrites.filter(w => w.kind === 'receipt');
  const summarize = (samples: ReadonlyArray<{ durationMs: number }>) => {
    if (samples.length === 0) return { count: 0, minMs: 0, maxMs: 0, sumMs: 0 };
    const vals = samples.map(s => s.durationMs);
    return { count: vals.length, minMs: Math.min(...vals), maxMs: Math.max(...vals), sumMs: vals.reduce((a, b) => a + b, 0) };
  };
  const hStats = summarize(hostReceiptWrites);
  const dStats = summarize(desktopReceiptWrites);
  assert.ok(hStats.count >= 6, `Expected >=6 Host receipt writes across restart, got ${hStats.count}`);
  assert.ok(dStats.count >= 8, `Expected >=8 Desktop receipt writes across restart, got ${dStats.count}`);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slowFsMin = Number(process.env.CINDY_TEST_SLOW_FS_MIN_MS ?? '1');
    assert.ok(hStats.maxMs >= slowFsMin, `Expected delayed Host receipt write >= ${slowFsMin}ms, got ${hStats.maxMs}ms`);
    assert.ok(dStats.maxMs >= slowFsMin, `Expected delayed Desktop receipt write >= ${slowFsMin}ms, got ${dStats.maxMs}ms`);
  }
  envInfo.t.diagnostic(
    `D8_RESTART_CLEAN pid1=${host1.pid} pid2=${host2.pid} parentPid=${process.pid} receipt=${afterRestartLedger.file}`
    + ` epochs=2->4 stop1=${stop1.exitMs}ms stop2=${stop2.exitMs}ms`
    + ` hostReceiptWrites=${hStats.count}(min=${hStats.minMs.toFixed(2)}ms,max=${hStats.maxMs.toFixed(2)}ms,sum=${hStats.sumMs.toFixed(2)}ms)`
    + ` desktopReceiptWrites=${dStats.count}(min=${dStats.minMs.toFixed(2)}ms,max=${dStats.maxMs.toFixed(2)}ms,sum=${dStats.sumMs.toFixed(2)}ms)`
    + (process.env.CINDY_TEST_SLOW_FS === '1' ? ` slowFsSeed=${process.env.CINDY_TEST_SLOW_FS_SEED ?? '1'}` : ''),
  );
});

test('same-profile restart after handback to Desktop recovers monotonically from Desktop epoch', {
  skip: process.platform !== 'darwin',
  timeout: 180_000,
}, async context => {
  const envInfo = await createIsolatedProfile(context, 'handback');
  const host1 = await spawnHostOnProfile(envInfo, 'hb-h1');
  const desk1 = await attachDesktopSession(envInfo, host1);
  const winA1 = desk1.createWindow('hb-h1-a');

  await winA1.invoke('wecomBot:set-config', [{ botId: 'restart-hb-bot', secret: 'restart-hb-secret' }]);
  assert.equal(desk1.coordinator.activeEpoch(), 2);

  const handback = await desk1.coordinator.handbackToDesktop(winA1.contents, winA1.caller);
  assert.equal(handback.phase, 'active');
  assert.equal(handback.holder, 'desktop');
  assert.equal(handback.epoch, 3);
  assert.equal(desk1.gate.phase(), 'local');
  assert.equal(desk1.getDesktopPersonalLive(), 1);
  assert.equal(desk1.getDesktopTeammateLive(), true);

  await (desk1.gate as { retireLocal?: () => Promise<void> }).retireLocal?.();
  assert.equal(desk1.gate.phase(), 'idle');
  assert.equal(desk1.getDesktopPersonalLive(), 0);
  assert.equal(desk1.getDesktopTeammateLive(), false);

  const stop1 = await host1.stopClean('hb-h1');
  desk1.closeSession();

  const afterHandbackLedger = readReceiptRows(envInfo.profile);
  assert.equal(afterHandbackLedger.rows.at(-1)?.epoch, 3);
  assert.equal(afterHandbackLedger.rows.at(-1)?.holder, 'desktop');

  const host2 = await spawnHostOnProfile(envInfo, 'hb-h2');
  assert.notEqual(host2.pid, host1.pid);
  assert.notEqual(host2.endpoint.instanceId, host1.endpoint.instanceId);

  const desk2 = await attachDesktopSession(envInfo, host2);
  const winA2 = desk2.createWindow('hb-h2-a');
  const status = await winA2.invoke<{ botId: string | null }>('wecomBot:get-status');
  assert.equal(status.botId, 'restart-hb-bot');
  assert.equal(desk2.gate.phase(), 'remote');
  assert.equal(desk2.coordinator.activeEpoch(), 5);
  assert.equal(desk2.coordinator.isRemoteActive(), true);

  const finalLedger = readReceiptRows(envInfo.profile);
  assert.equal(finalLedger.rows.at(-1)?.epoch, 5);
  assert.equal(finalLedger.rows.at(-1)?.phase, 'active');
  assert.equal(finalLedger.rows.at(-1)?.target, host2.endpoint.instanceId);

  const stop2 = await host2.stopClean('hb-h2');
  desk2.closeSession();
  envInfo.t.diagnostic(
    `D8_RESTART_HANDBACK pid1=${host1.pid} pid2=${host2.pid} epochs=3->5 stop1=${stop1.exitMs}ms stop2=${stop2.exitMs}ms`,
  );
});

for (const crashEdge of ['take', 'active'] as const) {
  test(`same-profile restart after abrupt Host interrupt on ${crashEdge} keeps refusing without dual listener or replay`, {
    skip: process.platform !== 'darwin',
    timeout: 180_000,
  }, async context => {
    const envInfo = await createIsolatedProfile(context, `crash-${crashEdge}`);
    const host1 = await spawnHostOnProfile(envInfo, `crash-${crashEdge}-h1`);
    const desk1 = await attachDesktopSession(envInfo, host1, {
      dropReceiptOp: crashEdge === 'take' ? 'take' : null,
    });
    const winA1 = desk1.createWindow(`crash-${crashEdge}-h1-a`);

    if (crashEdge === 'take') {
      await assert.rejects(() => winA1.invoke('wecomBot:get-status'), /D8_RECEIPT_DROPPED/);
      assert.equal(desk1.wasDropped(), true);
    } else {
      await winA1.invoke('wecomBot:set-config', [{ botId: 'crash-active-bot', secret: 'crash-active-secret' }]);
      assert.equal(desk1.coordinator.activeEpoch(), 2);
    }

    await host1.killAbrupt();
    desk1.closeSession();

    const crashedLedger = readReceiptRows(envInfo.profile);
    assert.equal(crashedLedger.rows.at(-1)?.epoch, 2);
    assert.equal(crashedLedger.rows.at(-1)?.phase, crashEdge);
    assert.equal(crashedLedger.rows.at(-1)?.holder, 'host');
    assert.equal(crashedLedger.rows.at(-1)?.target, host1.endpoint.instanceId);

    await spawnHostOnProfile(envInfo, `crash-${crashEdge}-blocked`, { expectCutoverRejection: true });

    const host2 = await spawnHostOnProfile(envInfo, `crash-${crashEdge}-h2`, {
      testBootId: `next-boot-after-crash-${crashEdge}`,
    });
    assert.notEqual(host2.pid, host1.pid);
    assert.notEqual(host2.endpoint.instanceId, host1.endpoint.instanceId);

    const desk2 = await attachDesktopSession(envInfo, host2);
    const winA2 = desk2.createWindow(`crash-${crashEdge}-h2-a`);
    const winB2 = desk2.createWindow(`crash-${crashEdge}-h2-b`);

    await assert.rejects(() => winA2.invoke('wecomBot:get-status'), /PRECONDITION_FAILED/);
    await assert.rejects(() => winB2.invoke('wecomBot:set-config', [{ botId: 'should-not-write', secret: 'sec' }]), /PRECONDITION_FAILED/);
    assert.equal(desk2.gate.phase(), 'idle');
    assert.equal(desk2.coordinator.isRemoteActive(), false);
    assert.equal(desk2.coordinator.activeEpoch(), null);
    assert.equal(desk2.getDesktopPersonalLive(), 0);
    assert.equal(desk2.getDesktopTeammateLive(), false);

    const untouchedLedger = readReceiptRows(envInfo.profile);
    assert.equal(untouchedLedger.bytes, crashedLedger.bytes);
    assert.deepEqual(untouchedLedger.rows, crashedLedger.rows);

    const host2Connects = readBoundaryEvents(envInfo.boundaryDir)
      .filter(e => e.type === 'wecom_socket_connect' && e.pid === host2.pid);
    assert.equal(host2Connects.length, 0, 'Refused restart Host must never open a WeCom socket');

    const stop2 = await host2.stopClean(`crash-${crashEdge}-h2`);
    desk2.closeSession();
    envInfo.t.diagnostic(
      `D8_RESTART_CRASH_${crashEdge.toUpperCase()} pid1=${host1.pid} pid2=${host2.pid} ledgerPhase=${untouchedLedger.rows.at(-1)?.phase} host2Connects=0 stop2=${stop2.exitMs}ms`,
    );
  });
}
