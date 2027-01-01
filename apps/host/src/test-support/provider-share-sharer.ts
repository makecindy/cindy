import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { TestContext } from 'node:test';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, PROVIDER_SHARE_RELAY_CAPABILITY, type InvokePayload, type ProviderShareReceived,
} from '@cindy/device-link';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { createFakeMaker, MODEL_ALLOWED, type startTwoPeerRelay } from './provider-share-device-link-owner.js';
import { until } from './provider-share-relay.js';

export async function startSharer(t: TestContext, input: {
  relay: Awaited<ReturnType<typeof startTwoPeerRelay>>; profile: string; guestDevice: string;
  share: Pick<ProviderShareReceived, 'shareId' | 'memberId' | 'hostDeviceId'>;
}) {
  const { relay, share } = input;
  const maker = createFakeMaker();
  const places = { taken: 0, returned: 0, open: new Map<string, string>() };
  const known = new Set<string>();
  const runsRoot = path.join(input.profile, 'sharer-runs');
  fs.mkdirSync(runsRoot, { recursive: true });
  const host = createRemoteAgentHost({
    checkHostedReserve: async () => 'ok' as const,
    isAgentAvailable: () => true,
    startHosted: (started: { kind: string; options: Record<string, unknown> }) => maker.maker.startHostedAgentSession(started.kind, started.options),
    isControllerAuthorized: () => true, controllerTrust: () => 'guest',
    providerAccess: { resolve: async () => 'shared-provider', isAllowed: () => true },
    bindGuestProviderRoute: async () => ({ routeToken: 'route-token', modelIds: [MODEL_ALLOWED], release() {} }),
    captureOwner: () => 'owner', isOwnerCurrent: () => true,
    directGuestExecution: {
      ownerScope: () => 'sharer', status() {}, usage() {}, switch: async () => ({}),
      sessionDelegated: () => false, delegate: async () => false, forget: () => false,
      sessionAllowed: (_guest: string, sessionId: string) => places.open.has(sessionId),
      locate: async (_guest: string, request: { sessionId: string }) => known.has(request.sessionId) ? { deviceId: share.hostDeviceId } : null,
      async allocate(_guest: string, request: { sessionId: string }) {
        const generation = randomUUID();
        places.taken++;
        known.add(request.sessionId);
        places.open.set(request.sessionId, generation);
        return { deviceId: share.hostDeviceId, generation, leaseDurationMs: 30 * 60_000 };
      },
      async release(_guest: string, request: { sessionId: string; generation: string }) {
        places.returned++;
        if (places.open.get(request.sessionId) === request.generation) places.open.delete(request.sessionId);
      },
    },
    runsRoot,
  } as unknown as Parameters<typeof createRemoteAgentHost>[0]);
  t.after(() => host.dispose());
  relay.issue('sharer-' + share.shareId, { deviceId: input.guestDevice, shareId: share.shareId, memberId: share.memberId });
  const client = relay.spawnClient(share.hostDeviceId);
  client.onFrame(frame => {
    if (frame.kind === 'link-open') {
      client.sendLinkAccept(frame.src!, frame.id!, {
        appVersion: 'test', allowlistHash: 'test', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, PROVIDER_SHARE_RELAY_CAPABILITY],
      });
    } else if (frame.kind === 'invoke') {
      void host.handle(frame.src!, (frame.payload as InvokePayload).args?.[0]).then(
        (result: unknown) => client.sendInvokeResult(frame.src!, frame.id!, { ok: true, result }),
        (error: unknown) => client.sendInvokeResult(frame.src!, frame.id!, { ok: false, error: { code: 'IPC_ERROR', message: String(error) } }),
      ).catch(() => undefined);
    }
  });
  await until(() => client.getStatus() === 'online', 'the sharer to connect');
  return { maker, counts: () => [places.taken, places.returned, places.open.size] };
}
