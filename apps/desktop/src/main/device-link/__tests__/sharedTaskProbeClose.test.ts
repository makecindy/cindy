import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentNetSessionLinks, routeSessionPeers } from '@cindy/agent-net';
import * as deviceLink from '@cindy/device-link';
import { DeviceLinkClient, DeviceLinkError, SHARED_TASK_CAPABILITY, sharedTaskHostPeer, type Envelope, type InvokePayload } from '@cindy/device-link';
import { desktopTransferCodec } from '../transferCodec';
import { ensureInvokeLinkReady } from '../linkRecovery';
import { routeLinkCloseForReopen } from '../transportTimeoutReopen';
import { buildDeviceResponsivenessProbeArgs, createResponsivenessTracker, type ResponsivenessTrackerDeps } from '../responsivenessTracker';

const main = ts.createSourceFile('index.ts', readFileSync(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const ipc = ts.createSourceFile('ipc.ts', readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const entries = new Set(['openRemoteLink', 'closeRemoteLink', 'notifyRemoteLinkClosed', 'getRemoteLinkCloseEpoch',
  'noteRemoteAccessRevoked', 'assertRemoteControlTargetEnabled', 'assertNotStandby', 'ensureOnlineForRequest']);
const functions = main.statements.filter(node => ts.isFunctionDeclaration(node) && entries.has(node.name?.text ?? ''));
const closeEntry = ipc.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'handleCloseLink')!;
let probe!: ts.PropertyAssignment;
let inbound!: ts.VariableDeclaration;
function findEntries(node: ts.Node): void {
  if (ts.isPropertyAssignment(node) && node.name.getText(main) === 'probeInvoke') probe = node;
  if (ts.isVariableDeclaration(node) && node.name.getText(main) === 'handleInboundControlFrame') inbound = node;
  ts.forEachChild(node, findEntries);
}
findEntries(main);
const compiled = ts.transpileModule([
  ...functions.map(node => node.getText(main).replace(/^export /, '')),
  closeEntry.getText(ipc).replace(/^export /, ''),
  `const probeInvoke = ${probe.initializer.getText(main)};`,
  `const ${inbound.getText(main)};`,
].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const shared = sharedTaskHostPeer('shared-task', 'host');
const detail = { sharedTaskId: 'shared-task', sessionId: 'session', status: 'active' };
type Api = {
  openRemoteLink(peer: string, options?: { explicit?: true }): Promise<unknown>;
  closeRemoteLink(peer: string): number;
  handleInboundControlFrame(env: object): void;
  handleCloseLink(deps: object, peer: string): unknown;
  probeInvoke: ResponsivenessTrackerDeps['probeInvoke'];
  tearDown(): void;
};

async function setup({ preparesSession = false, provesIdentity = false } = {}) {
  let identity: 'ready' | 'needed' = 'ready';
  const relaySession = {};
  const sent: Envelope[] = [];
  const held: Envelope[] = [];
  const hold = new Set<string>();
  let push: (env: object) => void = () => {};
  const answer = (env: Envelope) => push({
    v: 1, id: env.id, src: 'host', dst: 'self',
    ...(env.sharedTask && { sharedTask: { sharedTaskId: 'shared-task', source: { role: 'host' }, target: { role: 'guest', memberId: 'member' } } }),
    ...(env.kind === 'link-open' ? { kind: 'link-accept', payload: { appVersion: 'test', allowlistHash: 'test' } }
      : { kind: 'invoke-result', payload: { ok: true, result: null } }),
  });
  const target = new DeviceLinkClient({
    getWsUrl: () => 'ws://memory.invalid/device-link', getToken: async () => 'test-token',
    getHello: () => ({ deviceName: 'self', platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, busy: false }),
    createWebSocket: () => {
      const handlers: Array<[string, (...args: never[]) => void]> = [];
      const emit = (event: string, ...args: unknown[]) => {
        for (const [name, handler] of handlers) if (name === event) handler(...args as never[]);
      };
      push = env => emit('message', { toString: () => JSON.stringify(env) });
      setTimeout(() => emit('open'), 0);
      return {
        bufferedAmount: 0, on: (event: string, handler: (...args: never[]) => void) => { handlers.push([event, handler]); }, close: () => {},
        send: (raw: string) => {
          const env = JSON.parse(raw) as Envelope;
          if (env.kind === 'hello') {
            queueMicrotask(() => push({ v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1, deviceId: 'self', userId: 'u1', capabilities: [SHARED_TASK_CAPABILITY] } }));
            return;
          }
          if (env.kind !== 'link-open' && env.kind !== 'invoke') return;
          sent.push(env);
          if (hold.has(env.kind)) held.push(env);
          else queueMicrotask(() => answer(env));
        },
      };
    },
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    ...(provesIdentity && { frameAuth: () => ({ sign: () => ({ signature: 'unit' }), verify: () => true,
      peerChallenge: { session: relaySession, state: () => identity } }) }),
    timing: { pingIntervalMs: 600_000, requestTimeoutMs: 20_000 },
  });
  const dials: Array<(connected: boolean) => void> = [];
  const client = !preparesSession ? target : routeSessionPeers(target, new AgentNetSessionLinks({
    session: () => null, connectionEpoch: () => 1, selfDeviceId: () => 'self', transferCodec: desktopTransferCodec,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    agentNetPeer: () => 'online', connectedAt: () => null, connect: () => new Promise(resolve => { dials.push(resolve); }),
  }));
  const lookups: Array<ReturnType<typeof Promise.withResolvers<typeof detail>>> = [];
  const changes = vi.fn();
  let now = 0;
  let api!: Api;
  const tracker = createResponsivenessTracker({
    now: () => now, isProbeEligible: () => true, onUnresponsiveChanged: changes,
    probeInvoke: (peer, channel, args) => api.probeInvoke(peer, channel, args),
  });
  const noop = () => {};
  const deps = {
    ...deviceLink, client, ensureInvokeLinkReady, responsivenessTracker: tracker,
    sharedTaskApi: { get: () => { const lookup = Promise.withResolvers<typeof detail>(); lookups.push(lookup); return lookup.promise; } },
    linkTornDown: false, arbiter: { isOwner: () => true }, activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
    openLinkCloseEpochs: new Map(), openLinkInFlight: new Map(), acceptedHandshakeByPeer: new Map(), revokedByRemote: new Set(),
    remoteLinkCloseListeners: new Map(), peerAccessRevision: 0, daemonOutboundLinks: new Set(),
    isDelegatedToLiveDaemon: () => false, readDeviceLinkSettings: () => ({ disabledControlDeviceIds: [] }),
    DeviceLinkReadinessError: DeviceLinkError, CONNECT_READY_TIMEOUT_MS: 1_500,
    snapshotSubscriptions: () => [], linkOpenCapabilities: () => [], CONTROLLER_CAPABILITIES: [], deviceName: () => 'self', app: { getVersion: () => 'test' },
    DEVICE_LINK_PUSH: {}, OPEN_LINK_OBSERVATION_CHANNEL: 'device-link:observe:open-link', broadcast: noop, refreshRemoteStatus: noop, replayActiveSubscriptions: noop,
    orcaCatalogAuthority: { noteChanged: noop }, invalidateProviderMetadataContinuity: noop, stopFilePeers: noop, invalidatePluginOauth: noop,
    routeLinkCloseForReopen, primaryPeerRestartObserver: { onLinkClose: noop }, handleProviderMetadataSourcePush: noop,
    linkedShareUpgrade: null, transportTimeoutReopen: { cancel: noop }, cancelSubscriptionReplay: noop, remoteControlConsent: { peerRevoked: noop },
    remotePluginCallService: { onPeerRevoked: noop }, sshAccessController: null, pluginSyncAccess: { invalidate: noop }, notifyRemotePushChannel: noop,
    MAX_PROBE_TOKEN_LENGTH: 256, resetSubscriptionRefcountForDevice: noop,
  };
  api = new Function(...Object.keys(deps), `${compiled}; return { openRemoteLink, closeRemoteLink, handleInboundControlFrame, handleCloseLink, probeInvoke,
    tearDown() { linkTornDown = true; } };`)(...Object.values(deps)) as Api;
  client.start();
  await settle();
  expect(client.getStatus()).toBe('online');
  const close = (peer = shared) => api.handleCloseLink({
    clearDeviceResponsiveness: tracker.clearDevice, closeLink: api.closeRemoteLink,
  }, peer);
  const probeSilentPeer = async (peer: string) => {
    for (let i = 0; i < 3; i++) {
      await tracker.guardInvoke(peer, 'local-db:sessions:get', async () => {
        throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out');
      }).catch(noop);
    }
    expect(tracker.isUnresponsive(peer)).toBe(true);
    now += 60_000;
    tracker.probeTick();
    await settle();
  };
  const startProbe = async () => {
    await probeSilentPeer(shared);
    expect(lookups).toHaveLength(1);
  };
  const reopen = async () => {
    const opened = api.openRemoteLink(shared, { explicit: true });
    await settle();
    await opened;
  };
  return {
    dials,
    hostCloses: (reason: string, peer = shared) => api.handleInboundControlFrame({ kind: 'link-close', src: peer, payload: { reason } }),
    reopen, api, client, tracker, changes, hold, close, startProbe, probeSilentPeer,
    needIdentity: () => { identity = 'needed'; },
    proveIdentity: async () => {
      identity = 'ready';
      push({ v: 1, kind: 'push', id: 'auth-response', src: 'host', payload: { channel: deviceLink.RELAY_AUTH_CHANNEL, payload: { type: 'response' } } });
      await settle();
    },
    listReads: (limit: unknown) => sent.filter(env => env.kind === 'invoke' && env.dst === 'host' && !env.sharedTask
      && (env.payload as InvokePayload).args?.[0] === limit).length,
    count: (kind: Envelope['kind']) => sent.filter(env => env.kind === kind && env.dst === 'host' && env.sharedTask?.sharedTaskId === 'shared-task').length,
    probesSent: () => sent.filter(env => env.kind === 'invoke' && (env.payload as InvokePayload).args?.[0] === 'session').length,
    release: async () => { hold.clear(); for (const env of held.splice(0)) answer(env); await settle(); },
    finishLookup: async () => { lookups.at(-1)!.resolve(detail); await settle(); },
    nextTick: async () => { now += 600_000; tracker.probeTick(); await settle(); return lookups.length; },
  };
}
const settle = async () => { for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(1); };

describe('shared task recovery probe while the link is closed', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { vi.useFakeTimers(); h = await setup(); });
  afterEach(() => { h.tracker.resetAll(); h.client.stop(); vi.useRealTimers(); });

  it('reconnects and recovers when nothing changed during the lookup', async () => {
    await h.startProbe();
    expect(h.count('link-open')).toBe(0);
    await h.finishLookup();
    expect([h.count('link-open'), h.count('invoke')]).toEqual([1, 1]);
    expect(h.tracker.isUnresponsive(shared)).toBe(false);
    expect(h.changes).toHaveBeenLastCalledWith(shared, false, true);
  });

  it('does not reconnect after the user closes the link during the lookup', async () => {
    await h.startProbe();
    h.close();
    await h.finishLookup();
    expect([h.count('link-open'), h.count('invoke')]).toEqual([0, 0]);
    expect(await h.nextTick()).toBe(1);
    expect(h.count('link-open')).toBe(0);
  });

  it('does not reconnect after the local connection is torn down during the lookup', async () => {
    await h.startProbe();
    h.api.tearDown();
    await h.finishLookup();
    expect([h.count('link-open'), h.count('invoke')]).toEqual([0, 0]);
    expect(h.tracker.isUnresponsive(shared)).toBe(true);
  });

  it('does not reconnect after the host revokes access during the lookup', async () => {
    await h.startProbe();
    h.hostCloses('revoked');
    await h.finishLookup();
    expect([h.count('link-open'), h.count('invoke')]).toEqual([0, 0]);
  });

  it('does not count a lookup cut short by the host as a response and tries again later', async () => {
    await h.startProbe();
    h.hostCloses('shutdown');
    await h.finishLookup();
    expect([h.count('link-open'), h.count('invoke')]).toEqual([0, 0]);
    expect(h.tracker.isUnresponsive(shared)).toBe(true);
    expect(await h.nextTick()).toBe(2);
    await h.finishLookup();
    expect([h.count('link-open'), h.count('invoke')]).toEqual([1, 1]);
    expect(h.tracker.isUnresponsive(shared)).toBe(false);
  });

  it('leaves a link the user reopened during the lookup alone', async () => {
    await h.startProbe();
    h.close();
    await h.reopen();
    expect(h.count('link-open')).toBe(1);
    await h.finishLookup();
    expect([h.count('link-open'), h.count('invoke')]).toEqual([1, 0]);
    expect(h.client.isOutboundExplicitlyClosed(shared)).toBe(false);
    const read = h.client.invoke(shared, { channel: 'local-db:sessions:get', args: ['session'] });
    await settle();
    await expect(read).resolves.toMatchObject({ ok: true });
  });

  it('does not send the probe after the link closes during the handshake', async () => {
    h.hold.add('link-open');
    await h.startProbe();
    await h.finishLookup();
    expect(h.count('link-open')).toBe(1);
    h.close();
    await h.release();
    expect([h.count('link-open'), h.count('invoke')]).toEqual([1, 0]);
  });

  it.each([['stayed open', 1], ['was closed and reopened', 0]] as const)('sends a queued probe only over the original link (%s)', async (change, expected) => {
    h.hold.add('invoke');
    await h.reopen();
    const busy = Array.from({ length: 24 }, (_, i) =>
      h.client.invoke(shared, { channel: 'local-db:sessions:get', args: [`busy-${i}`] }).catch(() => undefined));
    await settle();
    expect(h.count('invoke')).toBeLessThan(24);
    await h.startProbe();
    await h.finishLookup();
    expect(h.probesSent()).toBe(0);
    if (change === 'was closed and reopened') {
      h.close();
      await h.reopen();
    }
    await h.release();
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(busy);
    expect(h.probesSent()).toBe(expected);
  });

  it('reads the task once and stops probing after the host answers', async () => {
    await h.startProbe();
    await h.finishLookup();
    expect([h.count('link-open'), h.count('invoke'), h.probesSent()]).toEqual([1, 1, 1]);
    expect(h.tracker.isUnresponsive(shared)).toBe(false);
    expect(h.changes).toHaveBeenLastCalledWith(shared, false, true);
    expect(await h.nextTick()).toBe(1);
    expect([h.count('link-open'), h.count('invoke')]).toEqual([1, 1]);
  });

  it('returns the answer of the host unchanged', async () => {
    const probe = h.api.probeInvoke(shared, 'local-db:sessions:list', []);
    await settle();
    await h.finishLookup();
    await expect(probe).resolves.toEqual({ ok: true, result: null });
  });

  it('recovers when the host takes 15 seconds to answer', async () => {
    h.hold.add('invoke');
    await h.startProbe();
    await h.finishLookup();
    expect(h.probesSent()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.tracker.isUnresponsive(shared)).toBe(true);
    await h.release();
    expect(h.tracker.isUnresponsive(shared)).toBe(false);
    expect(h.changes).toHaveBeenLastCalledWith(shared, false, true);
    expect(await h.nextTick()).toBe(1);
    expect(h.count('invoke')).toBe(1);
  });
});

describe('shared task recovery probe while a session is being prepared', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { vi.useFakeTimers(); h = await setup({ preparesSession: true }); });
  afterEach(() => { h.tracker.resetAll(); h.client.stop(); vi.useRealTimers(); });

  it.each([['stayed open', 1], ['was closed and reopened', 0]] as const)('sends the waiting probe only over the original link (%s)', async (change, expected) => {
    await h.startProbe();
    await h.finishLookup();
    h.dials.shift()!(false);
    await settle();
    expect(h.count('link-open')).toBe(1);
    expect(h.dials).toHaveLength(1);
    const waitingProbe = h.dials.shift()!;
    expect(h.probesSent()).toBe(0);
    if (change === 'was closed and reopened') {
      h.close();
      const reopened = h.api.openRemoteLink(shared, { explicit: true });
      await settle();
      h.dials.shift()!(false);
      await reopened;
      expect(h.count('link-open')).toBe(2);
    }
    waitingProbe(false);
    await settle();
    expect(h.probesSent()).toBe(expected);
  });
});

describe('recovery probe of the same account while the relay checks who the computer is', () => {
  const computer = 'host';
  const [probeLimit] = buildDeviceResponsivenessProbeArgs();
  let h: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    vi.useFakeTimers();
    h = await setup({ provesIdentity: true });
    const opened = h.api.openRemoteLink(computer, { explicit: true });
    await settle();
    await opened;
    h.needIdentity();
  });
  afterEach(() => { h.tracker.resetAll(); h.client.stop(); vi.useRealTimers(); });

  it('sends one probe and recovers when the link stays open', async () => {
    await h.probeSilentPeer(computer);
    expect(h.listReads(probeLimit)).toBe(0);
    await h.proveIdentity();
    expect(h.listReads(probeLimit)).toBe(1);
    expect(h.tracker.isUnresponsive(computer)).toBe(false);
    expect(h.changes).toHaveBeenLastCalledWith(computer, false, true);
  });

  it.each([
    ['this computer', () => h.close(computer)],
    ['the other computer', () => h.hostCloses('toggle-off', computer)],
  ] as const)('does not send the waiting probe after %s closes the link', async (_who, closeLink) => {
    await h.probeSilentPeer(computer);
    closeLink();
    await h.proveIdentity();
    expect(h.listReads(probeLimit)).toBe(0);
  });

  it('still merges identical task list reads while a probe is waiting', async () => {
    await h.probeSilentPeer(computer);
    const reads = [1, 2].map(() => h.client.invoke(computer, { channel: 'local-db:sessions:list', args: [50, 'all'] }));
    await h.proveIdentity();
    await expect(Promise.all(reads)).resolves.toMatchObject([{ ok: true }, { ok: true }]);
    expect([h.listReads(50), h.listReads(probeLimit)]).toEqual([1, 1]);
  });
});
