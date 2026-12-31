import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { DeviceLinkClient, PROTOCOL_VERSION, REMOTE_AGENT_CHANNEL, type InvokePayload, type InvokeResultPayload } from '@cindy/device-link';
import { WebSocket } from 'ws';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { sharedTaskRecoveryI18nKey } from '../../../desktop/src/shared/sharedTaskRecovery.js';
import { cutoverHost } from '../test-support/provider-share-cutover-host.js';
import { GUEST_DEVICE, makeProviderView, MODEL_ALLOWED } from '../test-support/provider-share-device-link-owner.js';
import { until } from '../test-support/provider-share-relay.js';
import { DEVICE, PROVIDER } from '../test-support/provider-share-world.js';

const MINI = 'mac-mini';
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

async function groupHost(t: TestContext) {
  const granted: unknown[] = [];
  const h = await cutoverHost(t, {
    server(route, body) {
      if (route === DELEGATIONS) {
        granted.push(body);
        return { generation: randomUUID(), expiresAt: Date.now() + 20 * 60_000 };
      }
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
  return { ...h, asked, granted, allocate };
}

test('the assembled cutover hands a shared task to another computer of the owner chosen by the real provider group', async t => {
  const h = await groupHost(t);
  const reply = await h.allocate();
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal((reply.ok && reply.result as { deviceId?: string } | null)?.deviceId, MINI, JSON.stringify(reply));
  assert.deepEqual([h.granted.length, h.asked.map(row => [row.op, row.action])], [1, [['delegate', 'grant']]]);
});
