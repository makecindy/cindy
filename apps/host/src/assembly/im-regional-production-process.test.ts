import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import fs, { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_MANIFEST_PATH,
  HOST_WINDOW_KEY_HEADER,
  findHostIpcEntry,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import type { DocumentScopedImPushStream } from '../../../desktop/src/main/im/feishuRegistrationPushDelivery.js';
import { createHostWechatAuthorizationDelivery } from '../../../desktop/src/main/im/hostWechatAuthorization.js';
import { createRegionalClientGate, type RegionalClientPorts } from '../../../desktop/src/main/im/regionalClientHandoff.js';
import { createRegionalClientKeeper } from '../../../desktop/src/main/im/regionalClientKeeperCore.js';
import { createDesktopRegionalClientCoordinator } from '../../../desktop/src/main/im/regionalClientProduction.js';
import { REGIONAL_PUSH_CHANNELS, WECHAT_AUTHORIZATION_PUSH_CHANNEL } from '../../../desktop/src/main/im/regionalPushDelivery.js';
import { createRegionalTeammateDrain } from '../../../desktop/src/main/im/regionalTeammateDrainCore.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { captureCutoverStartup, openProductionCutover } from '../agent/production-cutover.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { ownerDatabasePath } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  installBusinessFsWriteObserver,
  type BusinessFsWriteSample,
} from '../test-support/regional-im-process-boundary.ts';

const OWNER_ID = 'regional-proc-owner';
const BOT_ID = 'proc-team-bot-1';
const hostDir = fileURLToPath(new URL('../../', import.meta.url));

async function waitUntil(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    // real-wait: poll real Host child process SSE/IPC/file state across OS pipes.
    await delay(20);
  }
  assert.ok(check(), `condition timed out after ${timeoutMs}ms`);
}

function readBoundaryEvents(profile: string): Array<Record<string, unknown>> {
  const file = path.join(profile, 'boundary-events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

async function writeBoundaryControl(profile: string, value: Record<string, unknown>): Promise<void> {
  await writeFile(path.join(profile, 'boundary-control.json'), JSON.stringify(value), 'utf8');
}

type WindowKeyArrival = 'startup' | 'late';

async function runRealHostRegionalFlow(context: TestContext, windowKey: WindowKeyArrival) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'cindy-regional-proc-')));
  const appData = path.join(root, 'app-data');
  const profile = path.join(appData, 'CindyHost', 'cn');
  const endpoints = path.join(root, 'endpoints');
  const home = path.join(root, 'home');
  let windowKeyExchanged = false;
  t.after(() => rm(root, { recursive: true, force: true }));
  const launching = (async () => {
    await Promise.all([
      mkdir(profile, { recursive: true }),
      mkdir(endpoints, { recursive: true }),
      mkdir(home, { recursive: true }),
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

    const desktopBusinessWrites: BusinessFsWriteSample[] = [];
    const stopDesktopWriteObserver = installBusinessFsWriteObserver('desktop', sample => {
      desktopBusinessWrites.push(sample);
    });
    t.after(stopDesktopWriteObserver);

    const slowFsEnabled = process.env.CINDY_TEST_SLOW_FS === '1';
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|tmpdir|tmp|temp|lang|lc_all|lc_ctype|tsx_disable_cache|cindy_test_slow_fs.*)$/i.test(key)));
    const spawnedAt = performance.now();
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
        ...env,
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
        ...(process.env.CINDY_HOST_SQLITE_VEC_PATH && { CINDY_HOST_SQLITE_VEC_PATH: process.env.CINDY_HOST_SQLITE_VEC_PATH }),
        CINDY_HOST_OWNER: OWNER_ID,
        CINDY_HOST_PORT: '0',
        CINDY_HOST_REGION: 'cn',
        ...(windowKey === 'startup' ? { CINDY_HOST_WINDOW_IPC: '1' } : {}),
        XDT_DEVICE_ID_OVERRIDE: 'fixture-regional-proc-device',
        XDT_DISABLE_MODELS_FETCH: '1',
        GIT_NO_LAZY_FETCH: '1',
      },
    });

    child.on('message', (packet: unknown) => {
      if (!packet || typeof packet !== 'object') return;
      const msg = packet as { type?: unknown; instanceId?: unknown };
      if (msg.type === 'cindy-window-ready-v1' && typeof msg.instanceId === 'string') {
        windowKeyExchanged = true;
        child.send({
          type: 'cindy-window-key-v1',
          instanceId: msg.instanceId,
          spki: nativeWindowPublicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
        });
      }
    });

    const exited = once(child, 'exit');
    exited.catch(() => {});
    t.after(async () => {
      // real-wait: bound shutdown of the real child while the authenticated stop is in progress.
      const hardStop = setTimeout(() => child.kill('SIGKILL'), 10_000);
      try {
        if (child.exitCode === null && child.signalCode === null) {
          const endpoint = readHostEndpoint(profile);
          if (endpoint?.pid === child.pid) await requestHostStop(profile).catch(() => child.kill('SIGTERM'));
          else child.kill('SIGTERM');
        }
      } finally {
        try { await exited; } finally { clearTimeout(hardStop); }
      }
    });
    return { child, exited, desktopBusinessWrites, slowFsEnabled, spawnedAt };
  })();
  t.after(() => launching.then(() => {}, () => {}));
  const { child, exited, desktopBusinessWrites, slowFsEnabled, spawnedAt } = await launching;

  let output = '';
  const childStdout = child.stdout;
  const childStderr = child.stderr;
  assert.ok(childStdout && childStderr, 'Host child stdio streams unavailable');
  for (const stream of [childStdout, childStderr]) {
    stream.on('data', chunk => { output = (output + chunk.toString()).slice(-12_000); });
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
  assert.ok(endpoint && endpoint.pid === child.pid, `Host did not publish endpoint.\n${output}`);
  assert.equal(windowKeyExchanged, windowKey === 'startup', 'window key arrival must match the scenario');
  t.diagnostic(`Real Host child ready in ${Math.round(performance.now() - spawnedAt)}ms (pid=${child.pid})`);

  while (true) {
    assert.ok(child.exitCode === null && child.signalCode === null, `Host exited early:\n${output}`);
    const status = await readHostProcessStatus(profile);
    t.signal.throwIfAborted();
    const runtime = 'runtime' in status ? status.runtime : undefined;
    if (runtime?.state === 'ready') break;
    assert.ok(!['blocked', 'error'].includes(runtime?.state), JSON.stringify(runtime));
    // real-wait: wait for real Host child process startup state file to transition to ready.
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
  const authState = await authRes.json() as {
    dataOwnerId: string | null;
    ownerGeneration: number;
    realm?: string;
    canEnterApp?: boolean;
  };
  assert.equal(authState.dataOwnerId, OWNER_ID);
  assert.equal(authState.canEnterApp, true);
  const ownerStamp: HostIpcOwnerStamp = {
    dataOwnerId: authState.dataOwnerId,
    ownerGeneration: authState.ownerGeneration,
  };

  const db = new Database(ownerDatabasePath(profile, OWNER_ID), { fileMustExist: true });
  t.after(() => db.close());
  db.prepare(`INSERT OR IGNORE INTO bot_profiles (id, display_name, current_version, created_at, updated_at) VALUES (?, ?, 1, 1, 1)`).run(BOT_ID, 'Proc Team Bot');

  const manifestRes = await fetch(`${endpoint.baseUrl}${HOST_IPC_MANIFEST_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      origin: endpoint.baseUrl,
      'content-type': 'application/json',
      'x-cindy-host-instance': endpoint.instanceId,
    },
    body: '{}',
  });
  assert.equal(manifestRes.status, 200);
  const manifestBody = await manifestRes.json() as { entries: Array<{ channel: string }> };
  const offeredChannels = new Set(manifestBody.entries.map(e => e.channel));
  for (const ch of [
    'wecomBot:get-status',
    'wecomBot:set-config',
    'wecomBot:reconnect',
    'wecomBot:disconnect',
    'wecomBot:set-lifecycle-announcement',
    'wecomBot:registration-begin',
    'wecomBot:registration-cancel',
    'botImConnection:wecom-registration-begin',
    'botImConnection:wecom-registration-cancel',
    'wechatBot:authorize',
    'wechatBot:cancel-authorization',
    'dingtalkBot:get-state',
    'wechatBot:get-state',
  ]) {
    assert.ok(offeredChannels.has(ch), `Real Host manifest missing ${ch}`);
  }

  const gate = createRegionalClientGate();
  let desktopPersonalLive = 0;
  let desktopTeammateLive = false;
  let desktopClosedPersonal = 0;
  let desktopClosedTeammate = 0;
  let failDesktopClose = false;
  const desktopTeammates = createRegionalTeammateDrain(
    () => (desktopTeammateLive ? [{ record: { id: 'desktop-proc-tm' } } as never] : []),
    async () => {
      if (failDesktopClose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      desktopTeammateLive = false;
      desktopClosedTeammate += 1;
    },
  );
  const enableHandoff = (ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>) => {
    const full: RegionalClientPorts = {
      ...ports,
      teammates: {
        ...desktopTeammates,
        async start() { desktopTeammateLive = true; },
      },
      personal: (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
        platform,
        identity: () => `desktop-proc-${platform}`,
        async start() { if (platform === 'wecom') desktopPersonalLive += 1; },
        async close() {
          if (failDesktopClose) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
          desktopClosedPersonal += 1;
          if (platform === 'wecom') desktopPersonalLive = Math.max(0, desktopPersonalLive - 1);
        },
      })),
      imStarted: () => true,
      serialize: op => op(),
      quiesce: async () => {},
    };
    if (gate.enabled()) gate.rebind(full);
    else gate.enable(full);
  };

  let currentStream: (DocumentScopedImPushStream & { instance: string; owner: HostIpcOwnerStamp; stop(): void }) | null = null;
  const openedWechatUrls: string[] = [];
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
    baseUrl: endpoint.baseUrl,
    token,
    instanceId: endpoint.instanceId,
    readOwner: () => ({ ...ownerStamp, canEnterApp: true }),
    modelConnection: () => currentStream ?? undefined,
    isOwnerBoundaryPending: () => false,
    applyAuthState: () => {},
  });
  const wechatAuthDelivery = createHostWechatAuthorizationDelivery({
    owner: () => ownerStamp,
    boundaryPending: () => false,
    currentStream: () => currentStream ?? undefined,
    async openExternal(targetUrl) {
      openedWechatUrls.push(targetUrl);
    },
  });
  let dropReceiptOp: 'take' | 'active' | null = null;
  const observedControl: string[] = [];
  const coordinator = createDesktopRegionalClientCoordinator({
    gate,
    profileDir: () => profile,
    publicKey: nativeWindowPublicKey,
    readOwner: () => ({ ...ownerStamp, canEnterApp: true }),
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
          observedControl.push(`${params[1]}/${receipt?.phase ?? '-'}/${receipt?.epoch ?? ''}`);
          if (dropReceiptOp && params[1] === dropReceiptOp && receipt?.phase === dropReceiptOp) {
            dropReceiptOp = null;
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
      assert.ok(entry, `Unknown IPC entry ${channel}`);
      return ipcProxy.invoke(entry, args, doc);
    },
    receiveRegionalPush: (channel, payload, stamp) => ipcProxy.receiveRegional?.(channel, payload, stamp) === true,
    enableHandoff,
  });

  async function connectStream() {
    const streamId = randomUUID();
    const streamAbort = new AbortController();
    const ready = Promise.withResolvers<void>();
    const sse = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${endpoint!.baseUrl}/events${query}`, {
        headers: {
          authorization: `Bearer ${token}`,
          'x-cindy-host-instance': endpoint!.instanceId,
          'x-cindy-model-connection': streamId,
          'x-cindy-host-owner': ownerStamp.dataOwnerId!,
          'x-cindy-host-owner-generation': String(ownerStamp.ownerGeneration),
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
        if (REGIONAL_PUSH_CHANNELS.has(event.channel)) {
          if (coordinator.isRemoteActive()) {
            if (event.channel === 'wechatBot:state-changed') wechatAuthDelivery.observeState(event.payload, event.ownerStamp);
            coordinator.receivePush(event.channel, event.payload, event.ownerStamp);
          }
        }
      },
      onState(next) { if (next.status === 'connected') ready.resolve(); },
    });
    const handle = {
      id: streamId,
      signal: streamAbort.signal,
      instance: endpoint!.instanceId,
      owner: ownerStamp,
      stop() {
        streamAbort.abort();
        sse.stop();
        if (currentStream === handle) currentStream = null;
      },
    };
    currentStream = handle;
    t.after(() => handle.stop());
    await ready.promise;
    return handle;
  }

  function createWindow(label: string) {
    const id = `proc-doc-${label}-${randomUUID()}`;
    const docAbort = new AbortController();
    const delivered: Array<{ channel: string; payload: unknown }> = [];
    const frame = {
      isDestroyed: () => docAbort.signal.aborted,
      detached: false,
      send(channel: string, payload: unknown) { delivered.push({ channel, payload }); },
    };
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
    const retire = () => {
      docAbort.abort();
      ipcProxy.retireDocument?.(id);
    };
    t.after(retire);
    return {
      id,
      retire,
      contents,
      frame,
      caller,
      delivered,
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

  await connectStream();
  const winA = createWindow('A');
  const winB = createWindow('B');

  await assert.rejects(() => winA.invokeRawBypass('wecomBot:set-config', [{ botId: 'pre-handover', secret: 'sec' }]), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wecomBot:registration-begin'), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('botImConnection:wecom-registration-begin', [{ botId: BOT_ID }]), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wechatBot:authorize'), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wecomBot:get-status'), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wecomBot:reconnect'), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wecomBot:disconnect'), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wecomBot:set-lifecycle-announcement', [{ enabled: false }]), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wecomBot:registration-cancel', [{ runId: 1 }]), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('botImConnection:wecom-registration-cancel', [{ runId: 1 }]), /IM_REGIONAL_HANDOVER_REQUIRED/);
  await assert.rejects(() => winA.invokeRawBypass('wechatBot:cancel-authorization'), /IM_REGIONAL_HANDOVER_REQUIRED/);
  const preEvents = readBoundaryEvents(profile);
  assert.deepEqual(
    preEvents.filter(e => e.type === 'outbound_fetch'
      && (e.origin === 'https://work.weixin.qq.com' || e.origin === 'https://ilinkai.weixin.qq.com')),
    [],
  );
  assert.equal(preEvents.filter(e => e.type === 'wecom_socket_connect').length, 0);

  failDesktopClose = true;
  await assert.rejects(
    () => winA.invoke('wecomBot:set-config', [{ botId: 'proc-wecom-bot', secret: 'proc-wecom-sec' }]),
    /IM_TRANSPORT_CLOSE_UNCONFIRMED/,
  );
  assert.equal(gate.phase(), 'quarantined');
  assert.equal(coordinator.isRemoteActive(), false);
  assert.equal(readBoundaryEvents(profile).filter(e => e.type === 'wecom_socket_connect').length, 0);

  const businessStart = performance.now();
  failDesktopClose = false;
  dropReceiptOp = 'active';
  await assert.rejects(
    () => winA.invoke('wecomBot:set-config', [{ botId: 'proc-wecom-bot', secret: 'proc-wecom-sec' }]),
    /D8_RECEIPT_DROPPED/,
  );
  assert.equal(dropReceiptOp, null, 'expected dropped active receipt fault to have been injected');
  assert.equal(gate.phase(), 'remote');
  assert.equal(coordinator.isRemoteActive(), false);
  assert.equal(coordinator.activeEpoch(), null);
  await assert.rejects(
    () => winB.invoke('wecomBot:get-status'),
    /PRECONDITION_FAILED/,
  );
  assert.equal(gate.phase(), 'remote');
  assert.equal(desktopPersonalLive, 0);
  const activeCountBeforeReconcile = observedControl.filter(s => s === 'active/active/2').length;
  const takeCountBeforeReconcile = observedControl.filter(s => s === 'take/take/2').length;

  const saved = await winA.invoke<{ botId: string | null; status: { kind: string } }>('wecomBot:set-config', [{
    botId: 'proc-wecom-bot',
    secret: 'proc-wecom-sec',
  }]);
  assert.equal(saved.botId, 'proc-wecom-bot');
  assert.equal(observedControl.filter(s => s === 'active/active/2').length, activeCountBeforeReconcile);
  assert.equal(observedControl.filter(s => s === 'take/take/2').length, takeCountBeforeReconcile);
  assert.equal(observedControl.includes('query/active/2'), true);
  assert.equal(gate.phase(), 'remote');
  assert.equal(coordinator.isRemoteActive(), true);
  assert.equal(coordinator.activeEpoch(), 2);
  assert.equal(desktopPersonalLive, 0);
  assert.equal(desktopTeammateLive, false);
  await waitUntil(() => winA.delivered.some(d => d.channel === 'wecomBot:status-changed'));
  assert.equal(winB.delivered.filter(d => d.channel === 'wecomBot:status-changed').length, 0);

  const dingState = await winA.invoke<{ status: { kind: string } }>('dingtalkBot:get-state');
  assert.ok(typeof dingState.status?.kind === 'string');
  const wxStateBefore = await winA.invoke<{ phase: string }>('wechatBot:get-state');
  assert.ok(typeof wxStateBefore.phase === 'string');

  await writeBoundaryControl(profile, { wecomQueryMode: 'pending' });
  const personalReg = await winA.invoke<{ ok: boolean; runId: number }>('wecomBot:registration-begin');
  assert.equal(personalReg.ok, true);
  await assert.rejects(() => winB.invoke('wecomBot:registration-cancel', [{ runId: personalReg.runId }]), /PERMISSION_DENIED/);
  await winA.invoke('wecomBot:registration-cancel', [{ runId: personalReg.runId }]);
  await waitUntil(() => winA.delivered.some(
    d => d.channel === 'wecomBot:registration-status'
      && (d.payload as { status?: string; runId?: number }).status === 'cancelled'
      && (d.payload as { runId?: number }).runId === personalReg.runId,
  ));
  assert.equal(winB.delivered.filter(d => d.channel === 'wecomBot:registration-status').length, 0);

  const teamReg = await winA.invoke<{ ok: boolean; runId: number }>('botImConnection:wecom-registration-begin', [{ botId: BOT_ID }]);
  assert.equal(teamReg.ok, true);
  await assert.rejects(() => winB.invoke('botImConnection:wecom-registration-cancel', [{ runId: teamReg.runId }]), /PERMISSION_DENIED/);
  await winA.invoke('botImConnection:wecom-registration-cancel', [{ runId: teamReg.runId }]);
  await waitUntil(() => winA.delivered.some(
    d => d.channel === 'botImConnection:wecom-registration-status'
      && (d.payload as { status?: string; runId?: number }).status === 'cancelled'
      && (d.payload as { runId?: number }).runId === teamReg.runId,
  ));
  assert.equal(winB.delivered.filter(d => d.channel === 'botImConnection:wecom-registration-status').length, 0);

  await writeBoundaryControl(profile, { wechatConfirm: false });
  const wxStarted = await winA.invoke<{ started: true }>('wechatBot:authorize');
  assert.deepEqual(wxStarted, { started: true });
  await waitUntil(() => openedWechatUrls.length >= 1);
  assert.match(openedWechatUrls[0], /^https:\/\/ilinkai\.weixin\.qq\.com\/qr\/proc-/);
  assert.equal(winA.delivered.some(d => d.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL), false);
  assert.equal(winB.delivered.some(d => d.channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL), false);
  await assert.rejects(() => winB.invoke('wechatBot:cancel-authorization'), /PERMISSION_DENIED/);
  const deliveredBeforeCancel = winA.delivered.length;
  await winA.invoke('wechatBot:cancel-authorization');
  await waitUntil(() => winA.delivered.slice(deliveredBeforeCancel).some(
    d => d.channel === 'wechatBot:state-changed'
      && (d.payload as { phase?: string }).phase === 'disconnected',
  ));
  assert.equal(wechatAuthDelivery.size(), 0);

  await writeBoundaryControl(profile, { failWecomClose: true });
  await assert.rejects(
    () => coordinator.handbackToDesktop(winA.contents, winA.caller, { maxAbortAttempts: 3, retryDelayMs: 25 }),
  );
  assert.equal(gate.phase(), 'remote');
  assert.equal(desktopPersonalLive, 0);
  assert.equal(desktopTeammateLive, false);

  await writeBoundaryControl(profile, { failWecomClose: false });
  const handback = await coordinator.handbackToDesktop(winA.contents, winA.caller);
  assert.equal(handback.phase, 'active');
  assert.equal(handback.holder, 'desktop');
  assert.equal(handback.epoch, 3);
  assert.equal(gate.phase(), 'local');
  assert.equal(coordinator.isRemoteActive(), false);
  assert.equal(desktopPersonalLive, 1);
  assert.equal(desktopTeammateLive, true);
  await assert.rejects(
    () => winA.invokeRawBypass('wecomBot:set-config', [{ botId: 'blocked-while-desktop-local', secret: 'sec' }]),
    /IM_REGIONAL_HANDOVER_REQUIRED/,
  );

  dropReceiptOp = 'take';
  await assert.rejects(
    () => winA.invoke('wecomBot:get-status'),
    /D8_RECEIPT_DROPPED/,
  );
  assert.equal(dropReceiptOp, null, 'expected dropped take receipt fault to have been injected');
  assert.equal(gate.phase(), 'remote');
  assert.equal(coordinator.activeEpoch(), null);
  await assert.rejects(() => winB.invoke('wecomBot:get-status'), /PRECONDITION_FAILED/);
  const reTakeCountBefore = observedControl.filter(s => s === 'take/take/4').length;
  assert.equal(reTakeCountBefore, 1);

  const reHandoverStatus = await winA.invoke<{ botId: string | null }>('wecomBot:get-status');
  assert.equal(reHandoverStatus.botId, 'proc-wecom-bot');
  assert.equal(observedControl.filter(s => s === 'take/take/4').length, 1);
  assert.equal(observedControl.includes('query/take/4'), true);
  assert.equal(observedControl.filter(s => s === 'active/active/4').length, 1);
  assert.equal(gate.phase(), 'remote');
  assert.equal(coordinator.activeEpoch(), 4);
  assert.equal(desktopPersonalLive, 0);
  assert.equal(desktopTeammateLive, false);
  assert.ok(desktopClosedPersonal >= 3);
  assert.ok(desktopClosedTeammate >= 1);

  const disconnectsBefore = readBoundaryEvents(profile).filter(e => e.type === 'wecom_socket_disconnect').length;
  const activeStream = currentStream as (DocumentScopedImPushStream & { stop(): void }) | null;
  activeStream?.stop();
  coordinator.onConnectionDisconnected();
  assert.equal(coordinator.isRemoteActive(), false);
  await waitUntil(() => readBoundaryEvents(profile).filter(e => e.type === 'wecom_socket_disconnect').length > disconnectsBefore);

  await connectStream();
  const afterReconnect = await winA.invoke<{ botId: string | null }>('wecomBot:get-status');
  assert.equal(afterReconnect.botId, 'proc-wecom-bot');
  assert.equal(coordinator.activeEpoch(), 5);
  assert.equal(coordinator.isRemoteActive(), true);

  const disconnected = await winA.invoke<{ botId: string | null }>('wecomBot:disconnect');
  assert.equal(disconnected.botId, null);

  if (windowKey === 'late') {
    const replacement = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    const announced = await fetch(`${endpoint.baseUrl}/__window-replacement`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-cindy-host-instance': endpoint.instanceId,
        [HOST_WINDOW_KEY_HEADER]: replacement,
      },
    });
    await announced.arrayBuffer();
    assert.notEqual(announced.status, 403, 'an unmanaged Host must accept the replacement window key');
    const takesBefore = observedControl.filter(s => s.startsWith('take/take/')).length;
    const epochBefore = coordinator.activeEpoch() ?? 0;
    const connectsBefore = readBoundaryEvents(profile).filter(e => e.type === 'wecom_socket_connect').length;
    await assert.rejects(() => winA.invoke('wecomBot:get-status'), /PRECONDITION_FAILED/);
    assert.equal(coordinator.isRemoteActive(), false);
    assert.equal(desktopPersonalLive, 0);
    assert.equal(desktopTeammateLive, false);
    await assert.rejects(
      () => winA.invokeRawBypass('wecomBot:set-config', [{ botId: 'stale-window-direct', secret: 'sec' }]),
      /PRECONDITION_FAILED/,
    );
    assert.equal(readBoundaryEvents(profile).filter(e => e.type === 'wecom_socket_connect').length, connectsBefore);
    await assert.rejects(() => winA.invoke('wecomBot:get-status'), /PERMISSION_DENIED|PRECONDITION_FAILED/);
    assert.equal(observedControl.filter(s => s.startsWith('take/take/')).length, takesBefore);
    (currentStream as (DocumentScopedImPushStream & { stop(): void }) | null)?.stop();
    coordinator.onConnectionDisconnected();
    winA.retire();
    winB.retire();

    const nextGate = createRegionalClientGate();
    let nextPersonalLive = 0;
    let nextTeammateLive = false;
    const nextControl: string[] = [];
    let nextStream: (DocumentScopedImPushStream & { instance: string; owner: HostIpcOwnerStamp; stop(): void }) | null = null;
    const nextProxy = createHostIpcProxy({
      baseUrl: endpoint.baseUrl,
      token,
      instanceId: endpoint.instanceId,
      readOwner: () => ({ ...ownerStamp, canEnterApp: true }),
      modelConnection: () => nextStream ?? undefined,
      isOwnerBoundaryPending: () => false,
      applyAuthState: () => {},
    });
    const nextDocs = new WeakMap<object, {
      caller: { id: string; signal: AbortSignal };
      frame: { detached: boolean; isDestroyed(): boolean; send(ch: string, p: unknown): void };
      target: Parameters<NonNullable<typeof nextProxy.openRegional>>[1];
    }>();
    const nextCoordinator = createDesktopRegionalClientCoordinator({
      gate: nextGate,
      profileDir: () => profile,
      publicKey: nativeWindowPublicKey,
      readOwner: () => ({ ...ownerStamp, canEnterApp: true }),
      readRealm: () => 'cn',
      isOwnerBoundaryPending: () => false,
      currentStream: () => nextStream,
      captureDocument: sender => nextDocs.get(sender)?.caller ?? null,
      openWindow: async sender => {
        const entry = nextDocs.get(sender);
        assert.ok(entry);
        const link = await nextProxy.openRegional!(entry.caller, entry.target);
        return {
          ...link,
          async request(...params: Parameters<typeof link.request>) {
            const receipt = await link.request(...params);
            nextControl.push(`${params[1]}/${receipt?.phase ?? '-'}/${receipt?.epoch ?? ''}`);
            return receipt;
          },
        };
      },
      isTrusted: sender => nextDocs.has(sender),
      frameOf: sender => nextDocs.get(sender)?.frame ?? null,
      wechatAuthorization: createHostWechatAuthorizationDelivery({
        owner: () => ownerStamp,
        boundaryPending: () => false,
        currentStream: () => nextStream ?? undefined,
        async openExternal() {},
      }),
      invokeHost(channel, args, doc) {
        const entry = findHostIpcEntry(channel);
        assert.ok(entry, `Unknown IPC entry ${channel}`);
        return nextProxy.invoke(entry, args, doc);
      },
      receiveRegionalPush: (channel, payload, stamp) => nextProxy.receiveRegional?.(channel, payload, stamp) === true,
      enableHandoff(ports) {
        const full: RegionalClientPorts = {
          ...ports,
          teammates: {
            ...createRegionalTeammateDrain(
              () => (nextTeammateLive ? [{ record: { id: 'desktop-next-tm' } } as never] : []),
              async () => { nextTeammateLive = false; },
            ),
            async start() { nextTeammateLive = true; },
          },
          personal: (['dingtalk', 'wecom', 'wechat'] as const).map(platform => ({
            platform,
            identity: () => `desktop-next-${platform}`,
            async start() { if (platform === 'wecom') nextPersonalLive += 1; },
            async close() { if (platform === 'wecom') nextPersonalLive = Math.max(0, nextPersonalLive - 1); },
          })),
          imStarted: () => true,
          serialize: op => op(),
          quiesce: async () => {},
        };
        if (nextGate.enabled()) nextGate.rebind(full);
        else nextGate.enable(full);
      },
    });
    const nextStreamId = randomUUID();
    const nextAbort = new AbortController();
    const nextReady = Promise.withResolvers<void>();
    const nextSse = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${endpoint.baseUrl}/events${query}`, {
        headers: {
          authorization: `Bearer ${token}`,
          'x-cindy-host-instance': endpoint.instanceId,
          'x-cindy-model-connection': nextStreamId,
          'x-cindy-host-owner': ownerStamp.dataOwnerId!,
          'x-cindy-host-owner-generation': String(ownerStamp.ownerGeneration),
        },
        signal,
      }),
      onError: nextReady.reject,
      onEvent(event: Record<string, unknown>) {
        if (event.type !== 'plugin_push' || typeof event.channel !== 'string' || !REGIONAL_PUSH_CHANNELS.has(event.channel)) return;
        if (nextCoordinator.isRemoteActive()) nextCoordinator.receivePush(event.channel, event.payload, event.ownerStamp);
      },
      onState(next) { if (next.status === 'connected') nextReady.resolve(); },
    });
    nextStream = { id: nextStreamId, signal: nextAbort.signal, instance: endpoint.instanceId, owner: ownerStamp,
      stop() { nextAbort.abort(); nextSse.stop(); } };
    t.after(() => nextStream?.stop());
    await nextReady.promise;
    const docAbort = new AbortController();
    const frame = { isDestroyed: () => docAbort.signal.aborted, detached: false, send() {} };
    const contents = { isDestroyed: () => docAbort.signal.aborted, mainFrame: frame };
    const caller = { id: `proc-doc-next-${randomUUID()}`, signal: docAbort.signal };
    nextDocs.set(contents, { caller, frame, target: {
      contents, frame, pageGeneration: () => 1,
      watchGone(retire: () => void) {
        docAbort.signal.addEventListener('abort', retire, { once: true });
        return () => docAbort.signal.removeEventListener('abort', retire);
      },
    } });
    t.after(() => { docAbort.abort(); nextProxy.retireDocument?.(caller.id); });

    const nextKeeper = createRegionalClientKeeper({
      ready: () => nextStream !== null && !nextStream.signal.aborted,
      driver: () => (docAbort.signal.aborted ? null : { sender: contents, document: caller }),
      isHostServing: () => nextCoordinator.isHostServing(),
      ensureServed: driver => nextCoordinator.ensureServed(driver.sender, driver.document),
      schedule: (run, delayMs) => {
        const timer = setTimeout(run, delayMs);
        return () => clearTimeout(timer);
      },
      warn() {},
    });
    t.after(() => nextKeeper.stop());
    nextKeeper.kick();
    await nextKeeper.settled();
    assert.equal(nextCoordinator.isHostServing(), true, 'the startup keeper must take over without a window call');
    assert.equal(nextControl.filter(s => s.startsWith('take/take/')).length, 1);
    assert.equal(nextPersonalLive, 0);
    nextKeeper.stop();
    const reattached = await nextCoordinator.invokeWindowCall({ sender: contents, senderFrame: frame }, 'wecomBot:get-status', [], caller) as { botId: string | null };
    assert.equal(reattached.botId, null);
    assert.equal(nextControl.filter(s => s.startsWith('take/take/')).length, 1);
    assert.ok((nextCoordinator.activeEpoch() ?? 0) > epochBefore, 'a replaced window must take a fresh epoch');
    assert.equal(nextCoordinator.isRemoteActive(), true);
    assert.equal(nextPersonalLive, 0);
    assert.equal(nextTeammateLive, false);
    assert.equal(observedControl.filter(s => s.startsWith('take/take/')).length, takesBefore);
    nextStream.stop();
    nextCoordinator.onConnectionDisconnected();
  }

  const events = readBoundaryEvents(profile);
  const maxLiveWecomSockets = events
    .filter(e => e.type === 'wecom_socket_connect')
    .reduce((max, e) => Math.max(max, Number(e.live ?? 0)), 0);
  assert.ok(maxLiveWecomSockets <= 1, `Expected single-writer WeCom socket (<=1), got ${maxLiveWecomSockets}`);
  const receiptFiles = fs.readdirSync(profile).filter(name => name.startsWith('regional-im-') && name.endsWith('.receipts'));
  assert.ok(receiptFiles.length >= 1, 'Expected real regional-im-*.receipts ledger written by Host + Desktop');
  const safeStorageDir = path.join(profile, 'safe-storage');
  const safeStorageExists = fs.existsSync(safeStorageDir);
  const businessElapsedMs = performance.now() - businessStart;
  const hostBusinessWrites = events
    .filter(e => e.type === 'business_fs_write' && typeof e.durationMs === 'number')
    .map(e => ({
      kind: String(e.kind),
      op: String(e.op),
      file: String(e.file),
      durationMs: Number(e.durationMs),
    }));
  const hostReceiptWrites = hostBusinessWrites.filter(w => w.kind === 'receipt');
  const hostSecretWrites = hostBusinessWrites.filter(w => w.kind === 'secret');
  const desktopReceiptWrites = desktopBusinessWrites.filter(w => w.kind === 'receipt');
  const summarizeWrites = (samples: ReadonlyArray<{ durationMs: number }>) => {
    if (samples.length === 0) return { count: 0, minMs: 0, maxMs: 0, sumMs: 0 };
    const values = samples.map(s => s.durationMs);
    const sumMs = values.reduce((acc, v) => acc + v, 0);
    return {
      count: values.length,
      minMs: Math.min(...values),
      maxMs: Math.max(...values),
      sumMs,
    };
  };
  const hostReceiptStats = summarizeWrites(hostReceiptWrites);
  const hostSecretStats = summarizeWrites(hostSecretWrites);
  const desktopReceiptStats = summarizeWrites(desktopReceiptWrites);
  assert.ok(hostReceiptStats.count >= 6, `Expected >=6 Host receipt file writes, got ${hostReceiptStats.count}`);
  assert.ok(desktopReceiptStats.count >= 6, `Expected >=6 Desktop receipt file writes, got ${desktopReceiptStats.count}`);
  assert.ok(hostSecretStats.count >= 2, `Expected >=2 Host secret file writes, got ${hostSecretStats.count}`);

  t.diagnostic(
    `real-proc pid=${child.pid} parentPid=${process.pid} receipts=${receiptFiles.join(',')} safeStorage=${safeStorageExists}`
    + ` hostReceiptWrites=${hostReceiptStats.count}(min=${hostReceiptStats.minMs.toFixed(2)}ms,max=${hostReceiptStats.maxMs.toFixed(2)}ms,sum=${hostReceiptStats.sumMs.toFixed(2)}ms)`
    + ` desktopReceiptWrites=${desktopReceiptStats.count}(min=${desktopReceiptStats.minMs.toFixed(2)}ms,max=${desktopReceiptStats.maxMs.toFixed(2)}ms,sum=${desktopReceiptStats.sumMs.toFixed(2)}ms)`
    + ` hostSecretWrites=${hostSecretStats.count}(min=${hostSecretStats.minMs.toFixed(2)}ms,max=${hostSecretStats.maxMs.toFixed(2)}ms,sum=${hostSecretStats.sumMs.toFixed(2)}ms)`
    + ` businessElapsedMs=${businessElapsedMs.toFixed(2)}`
    + (slowFsEnabled ? ` slowFsSeed=${process.env.CINDY_TEST_SLOW_FS_SEED ?? '1'}` : ''),
  );
  if (slowFsEnabled) {
    const slowFsMin = Number(process.env.CINDY_TEST_SLOW_FS_MIN_MS ?? '1');
    assert.ok(hostReceiptStats.maxMs >= slowFsMin, `Expected delayed Host receipt write >= ${slowFsMin}ms, got ${hostReceiptStats.maxMs}ms`);
    assert.ok(hostReceiptStats.sumMs >= hostReceiptStats.count * slowFsMin * 0.8, `Expected cumulative Host receipt write delay, got ${hostReceiptStats.sumMs}ms`);
    assert.ok(desktopReceiptStats.maxMs >= slowFsMin, `Expected delayed Desktop receipt write >= ${slowFsMin}ms, got ${desktopReceiptStats.maxMs}ms`);
    assert.ok(desktopReceiptStats.sumMs >= desktopReceiptStats.count * slowFsMin * 0.8, `Expected cumulative Desktop receipt write delay, got ${desktopReceiptStats.sumMs}ms`);
    assert.ok(hostSecretStats.maxMs >= slowFsMin, `Expected delayed Host secret write >= ${slowFsMin}ms, got ${hostSecretStats.maxMs}ms`);
  }

  const stopRequestedAt = performance.now();
  await requestHostStop(profile);
  const stopAckAt = performance.now();
  const [exitCode, exitSignal] = await exited;
  const exitedAt = performance.now();
  let hostLogs = '';
  const logDir = path.join(profile, 'logs');
  if (exitCode !== 0 && fs.existsSync(logDir)) {
    for (const file of fs.readdirSync(logDir).sort()) {
      const raw = fs.readFileSync(path.join(logDir, file), 'utf8');
      const sanitized = raw
        .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
        .replace(/(?:token|secret|password)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '[redacted]');
      hostLogs += `\n--- logs/${file} ---\n${sanitized.slice(-8000)}`;
    }
  }
  assert.equal(
    exitCode,
    0,
    `Real Host child did not exit cleanly (code=${exitCode} signal=${exitSignal} stopAckMs=${Math.round(stopAckAt - stopRequestedAt)} exitMs=${Math.round(exitedAt - stopRequestedAt)}):\n${output}${hostLogs}`,
  );
}

test('real Host child process (src/main.ts serve --handover-to-host) runs decoupled regional IM handover, two-window targeting, handback, and SSE reconnect with external-only boundary mocks', {
  skip: process.platform !== 'darwin',
  timeout: 90_000,
}, context => runRealHostRegionalFlow(context, 'startup'));

test('real Host child process refuses direct regional IM until a late-registered window takes over, and a replaced window needs a fresh take', {
  skip: process.platform !== 'darwin',
  timeout: 90_000,
}, context => runRealHostRegionalFlow(context, 'late'));
