import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import fs, { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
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

const OWNER_ID = 'regional-proc-owner';
const hostDir = fileURLToPath(new URL('../../', import.meta.url));
type RecoveryEdge = 'normal' | 'active' | 'take' | 'retire' | 'unconfirmed-retire';
const RECOVERY_EDGES: readonly RecoveryEdge[] = ['normal', 'active', 'take', 'retire', 'unconfirmed-retire'];

for (const edge of RECOVERY_EDGES) {
  test(`real Host child handover recovery edge=${edge}`, {
    skip: process.platform !== 'darwin',
    timeout: 90_000,
    concurrency: 2,
  }, async context => {
    const t = lifoCleanup(context);
    const root = fs.realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `cindy-regional-rec-${edge}-`)));
    const appData = path.join(root, 'app-data');
    const profile = path.join(appData, 'CindyHost', 'cn');
    const endpoints = path.join(root, 'endpoints');
    const home = path.join(root, 'home');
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

      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(path|systemroot|tmpdir|tmp|temp|lang|lc_all|lc_ctype|tsx_disable_cache)$/i.test(key)));
      const child = spawn(process.execPath, [
        '--require', './src/test-support/exit-on-test-disconnect.cjs',
        '--import', 'tsx',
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
          CINDY_HOST_WINDOW_IPC: '1',
          XDT_DEVICE_ID_OVERRIDE: `fixture-regional-rec-${edge}`,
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

      const exited = once(child, 'exit');
      exited.catch(() => {});
      t.after(async () => {
        // real-wait: bound shutdown of the real child while the authenticated stop is in progress.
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
      return { child, exited };
    })();
    t.after(() => launching.then(() => {}, () => {}));
    const { child, exited } = await launching;

    let output = '';
    const childStdout = child.stdout;
    const childStderr = child.stderr;
    assert.ok(childStdout && childStderr);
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

    while (true) {
      assert.ok(child.exitCode === null && child.signalCode === null, `Host exited early:\n${output}`);
      const status = await readHostProcessStatus(profile);
      t.signal.throwIfAborted();
      const runtime = 'runtime' in status ? status.runtime : undefined;
      if (runtime?.state === 'ready') break;
      assert.ok(!['blocked', 'error'].includes(runtime?.state), JSON.stringify(runtime));
      // real-wait: poll real Host child startup state file until ready.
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
    const ownerStamp: HostIpcOwnerStamp = { dataOwnerId: authState.dataOwnerId, ownerGeneration: authState.ownerGeneration };

    const gate = createRegionalClientGate();
    let desktopPersonalLive = 0;
    let desktopTeammateLive = false;
    let enableHandoffCalls = 0;
    const desktopTeammates = createRegionalTeammateDrain(
      () => (desktopTeammateLive ? [{ record: { id: 'desktop-rec-tm' } } as never] : []),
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
          identity: () => `desktop-rec-${platform}`,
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
      async openExternal() {},
    });

    const dropTarget: 'take' | 'active' | null = edge === 'active'
      ? 'active'
      : edge === 'take' || edge === 'unconfirmed-retire'
        ? 'take'
        : null;
    let dropped = false;
    const observed: string[] = [];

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
            observed.push(`${params[1]}/${receipt?.phase ?? '-'}/${receipt?.epoch ?? ''}`);
            if (!dropped && dropTarget && params[1] === dropTarget && receipt?.phase === dropTarget) {
              dropped = true;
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
      open: (query, signal) => fetch(`${endpoint.baseUrl}/events${query}`, {
        headers: {
          authorization: `Bearer ${token}`,
          'x-cindy-host-instance': endpoint.instanceId,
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
        if (REGIONAL_PUSH_CHANNELS.has(event.channel) && coordinator.isRemoteActive()) {
          coordinator.receivePush(event.channel, event.payload, event.ownerStamp);
        }
      },
      onState(next) { if (next.status === 'connected') ready.resolve(); },
    });
    currentStream = {
      id: streamId,
      signal: streamAbort.signal,
      instance: endpoint.instanceId,
      owner: ownerStamp,
      stop() {
        streamAbort.abort();
        sse.stop();
      },
    };
    t.after(() => currentStream?.stop());
    await ready.promise;

    function createWindow(label: string) {
      const id = `rec-${label}-${randomUUID()}`;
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
      t.after(() => {
        docAbort.abort();
        ipcProxy.retireDocument?.(id);
      });
      return {
        close() {
          docAbort.abort();
          ipcProxy.retireDocument?.(id);
        },
        invoke<T = unknown>(channel: string, args: unknown[] = []): Promise<T> {
          return coordinator.invokeWindowCall({ sender: contents, senderFrame: frame }, channel, args, caller) as Promise<T>;
        },
      };
    }

    const winA = createWindow('A');
    const winB = createWindow('B');

    const first = winA.invoke('wecomBot:get-status');
    if (dropTarget) {
      await assert.rejects(first, /D8_RECEIPT_DROPPED/);
      assert.equal(dropped, true);
      assert.equal(gate.phase(), 'remote');
      assert.equal(coordinator.activeEpoch(), null);
      assert.equal(coordinator.isRemoteActive(), false);
    } else {
      await first;
      assert.equal(coordinator.activeEpoch(), 2);
    }

    if (edge === 'active') {
      await assert.rejects(() => winB.invoke('wecomBot:get-status'), /PRECONDITION_FAILED/);
      assert.equal(gate.phase(), 'remote');
      await winA.invoke('wecomBot:get-status');
      assert.equal(gate.phase(), 'remote');
      assert.equal(coordinator.activeEpoch(), 2);
      assert.equal(coordinator.isRemoteActive(), true);
      assert.equal(enableHandoffCalls, 1);
      assert.deepEqual(observed, ['query/-/', 'take/take/2', 'active/active/2', 'query/active/2']);
    } else if (edge === 'take') {
      await assert.rejects(() => winB.invoke('wecomBot:get-status'), /PRECONDITION_FAILED/);
      assert.equal(gate.phase(), 'remote');
      await winA.invoke('wecomBot:get-status');
      assert.equal(gate.phase(), 'remote');
      assert.equal(coordinator.activeEpoch(), 2);
      assert.equal(coordinator.isRemoteActive(), true);
      assert.equal(enableHandoffCalls, 1);
      assert.deepEqual(observed, ['query/-/', 'take/take/2', 'query/take/2', 'active/active/2']);
    } else if (edge === 'unconfirmed-retire') {
      winA.close();
      await assert.rejects(() => winA.invoke('wecomBot:get-status'), /PERMISSION_DENIED/);
      await winB.invoke('wecomBot:get-status');
      assert.equal(gate.phase(), 'remote');
      assert.equal(coordinator.isRemoteActive(), true);
      assert.equal(coordinator.activeEpoch(), 4);
      assert.equal(enableHandoffCalls, 2);
      assert.deepEqual(observed, ['query/-/', 'take/take/2', 'query/-/', 'take/take/4', 'active/active/4']);
    } else if (edge === 'retire') {
      winA.close();
      await winB.invoke('wecomBot:get-status');
      assert.equal(gate.phase(), 'remote');
      assert.equal(coordinator.activeEpoch(), 3);
      assert.equal(coordinator.isRemoteActive(), true);
      assert.deepEqual(observed, ['query/-/', 'take/take/2', 'active/active/2', 'take/take/3', 'active/active/3']);
    } else {
      await winA.invoke('wecomBot:get-status');
      assert.equal(gate.phase(), 'remote');
      assert.equal(coordinator.activeEpoch(), 2);
      assert.equal(coordinator.isRemoteActive(), true);
      assert.deepEqual(observed, ['query/-/', 'take/take/2', 'active/active/2']);
    }

    assert.equal(desktopPersonalLive, 0);
    assert.equal(desktopTeammateLive, false);
    t.diagnostic(
      `D8_RECOVERY edge=${edge} dropped=${dropped} phase=${gate.phase()} epoch=${coordinator.activeEpoch()} active=${coordinator.isRemoteActive()} observed=${JSON.stringify(observed)}`,
    );

    const stopRequestedAt = performance.now();
    await requestHostStop(profile);
    const stopAckAt = performance.now();
    const [code, signal] = await exited;
    const exitedAt = performance.now();
    t.diagnostic(
      `D8_SHUTDOWN edge=${edge} pid=${child.pid} code=${code} signal=${signal} stopAckMs=${Math.round(stopAckAt - stopRequestedAt)} exitMs=${Math.round(exitedAt - stopRequestedAt)}`,
    );
    let hostLogs = '';
    const logDir = path.join(profile, 'logs');
    if (code !== 0 && fs.existsSync(logDir)) {
      const files = fs.readdirSync(logDir).sort();
      for (const file of files) {
        const raw = fs.readFileSync(path.join(logDir, file), 'utf8');
        const sanitized = raw
          .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
          .replace(/(?:token|secret|password)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '[redacted]');
        hostLogs += `\n--- logs/${file} ---\n${sanitized.slice(-8000)}`;
      }
    }
    assert.equal(
      code,
      0,
      `Real Host child (${edge}) exited with code=${code} signal=${signal} stopAckMs=${Math.round(stopAckAt - stopRequestedAt)} exitMs=${Math.round(exitedAt - stopRequestedAt)}\n${output}${hostLogs}`,
    );
  });
}
