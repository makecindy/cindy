import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { DeviceLinkClient, PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, providerShareHostPeer, REMOTE_AGENT_CHANNEL, type InvokePayload, type InvokeResultPayload } from '@cindy/device-link';
import { WebSocket } from 'ws';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { cutoverHost, type CutoverHostOptions } from './provider-share-cutover-host.js';
import { GUEST_DEVICE, makeProviderView, MODEL_ALLOWED } from './provider-share-device-link-owner.js';
import { until } from './provider-share-relay.js';
import { DEVICE, PROVIDER } from './provider-share-world.js';

export const MINI = 'mac-mini';
const DELEGATIONS = '/api/device-link/provider-shares/delegations';
const CAPS = {
  version: 1, agents: ['claude-code'], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 1024, runCapacityAvailable: true,
  virtualWorkspace: true, guestRelay: true, directGuestExecution: true, directGuestStandby: true, subscriptionFastPolicy: true, subscriptionFastPolicyCache: true,
};

async function anotherComputer(t: TestContext, url: string) {
  const asked: Array<Record<string, unknown>> = [];
  const client = new DeviceLinkClient({
    getWsUrl: () => url, getToken: async () => `synthetic-${MINI}`,
    getHello: () => ({ deviceName: MINI, platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  const reply = ({ channel, args }: InvokePayload): unknown => {
    if (channel === 'maker:provider:list') return { providers: [{ ...makeProviderView(PROVIDER, [MODEL_ALLOWED]), remoteInvocationEnabled: true }] };
    if (channel !== REMOTE_AGENT_CHANNEL) return {};
    const request = args[0] as Record<string, unknown>;
    if (request.op !== 'caps') asked.push(request);
    return request.op === 'caps' ? CAPS : { ok: true };
  };
  client.onFrame(frame => {
    if (frame.kind === 'link-open') client.sendLinkAccept(DEVICE, frame.id!, { appVersion: 'test', allowlistHash: 'test', capabilities: [] });
    else if (frame.kind === 'invoke') client.sendInvokeResult(DEVICE, frame.id!, { ok: true, result: reply(frame.payload as InvokePayload) } as InvokeResultPayload);
  });
  t.after(() => client.stop());
  client.start();
  await until(() => client.getStatus() === 'online', 'the other computer to connect');
  return asked;
}

export async function groupHost(t: TestContext) {
  const granted: unknown[] = [], withdrawn: unknown[] = [];
  const held: Array<() => void> = [];
  const server = {
    silent: false,
    answer() { server.silent = false; for (const reply of held.splice(0)) reply(); },
  };
  const h = await cutoverHost(t, {
    server(route, body) {
      if (server.silent && !route.startsWith(DELEGATIONS)) return new Promise(resolve => { held.push(() => resolve({})); });
      if (route === DELEGATIONS) {
        granted.push(body);
        return { generation: randomUUID(), expiresAt: Date.now() + 20 * 60_000 };
      }
      if (route === `${DELEGATIONS}/revoke`) withdrawn.push(body);
      return route.startsWith(DELEGATIONS) || route.includes('/provider-shares/availability/') ? {} : undefined;
    },
    link: {
      listAccountDeviceViews: async () => ({ devices: [{
        deviceId: MINI, name: MINI, platform: 'darwin', appVersion: '99.0.0', lastSeenAt: new Date().toISOString(), online: true, busy: false,
        remoteControlEnabled: true, controlEnabled: true, isSelf: false, protocolVersion: PROTOCOL_VERSION,
      }] }) as never,
    },
  });
  await h.groupCutover.storage.groups.writeProviderGroup(PROVIDER, {
    strategy: 'order', autoSwitch: true,
    members: [{ key: `device:${MINI}:${PROVIDER}`, kind: 'device', agentDeviceId: MINI, providerId: PROVIDER, paused: false, limit: 4, weight: 1 }],
  } satisfies ProviderGroupConfig);
  const asked = await anotherComputer(t, h.relay.wsUrl);
  await h.begin();
  const guest = await h.guest(GUEST_DEVICE);
  const allocate = (more: object = {}) => guest.ask({ op: 'allocate', sessionId: 'session-1', model: MODEL_ALLOWED, agentKind: 'claude-code', ...more });
  return { ...h, server, asked, granted, withdrawn, allocate };
}

export function manualSweeps(t: TestContext) {
  const open = globalThis.setInterval, sweeps = new Set<() => void>();
  t.mock.method(globalThis, 'setInterval', ((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 5_000 && ms !== 60_000) return open(run, ms, ...rest as []);
    sweeps.add(run);
    return open(() => {}, ms);
  }) as typeof open);
  return () => { for (const run of [...sweeps]) run(); };
}

export async function sharingHost(t: TestContext, options: CutoverHostOptions = {}) {
  const sweep = manualSweeps(t);
  const h = await cutoverHost(t, options);
  await h.begin();
  h.desktopCommits();
  async function startedBy(ask: () => Promise<unknown>) {
    const before = h.maker.runs.length;
    await ask();
    await until(() => h.maker.runs.length > before, 'the task to start');
    return h.maker.runs[before]!;
  }
  const open = (sessionId: string) => ({ op: 'open', runId: randomUUID(), agentKind: 'claude-code', payload: { json: {
    sessionId, virtualWorkspace: true, workspace: { workingDir: h.f.profile, platform: process.platform, shell: 'zsh' },
    options: { providerId: PROVIDER, model: MODEL_ALLOWED },
  } } });
  async function computer(device: string, share?: { shareId: string; memberId: string }) {
    const client = h.relay.spawnClient(device, share);
    await until(() => client.getStatus() === 'online', `${device} to connect`);
    const target = share ? providerShareHostPeer(share.shareId, DEVICE) : DEVICE;
    await client.openLink(target, {
      controllerName: device, protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: share ? [PROVIDER_SHARE_RELAY_CAPABILITY] : [],
    }, 3_000);
    return async (request: object) => {
      const reply = await client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [request] }, 3_000);
      assert.equal(reply.ok, true, JSON.stringify(reply));
    };
  }
  const guestTask = async (sessionId: string) => {
    const guest = await h.guest(GUEST_DEVICE);
    return startedBy(() => guest.talk(sessionId));
  };
  const ownTask = async (device: string) => {
    const ask = await computer(device);
    return startedBy(() => ask(open(`task-of-${device}`)));
  };
  return { ...h, sweep, computer, startedBy, open, guestTask, ownTask };
}
