import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import WebSocket, { WebSocketServer } from 'ws';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL,
  createProviderShareApi,
  isProviderSharePeer,
  parseProviderSharePeer,
  providerShareGuestPeer,
  providerShareHostPeer,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkOpenPayload,
  type ProviderShareOwned,
  type ProviderShareReceived,
  type RemoteAgentRequest,
} from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, UserMessage } from '@cindy/maker-core';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { DEVICE_LINK_REVOCATION_COUNTS_V1 } from '@cindy/maker-shared/device-link-revocation';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { createInboundDispatch, type InboundDispatchPorts } from '../../../desktop/src/main/device-link/dispatch.js';
import { configureProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { configureProviderShareGuestPrefs } from '../../../desktop/src/main/device-link/providerShareGuestPrefs.ts';
import {
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import {
  createDeviceLinkSettingsStore,
  getRemoteControlAccountForSession,
} from '../../../desktop/src/main/device-link/settings-store.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  PROVIDER_SHARE_INSIGHTS_CHANNEL,
  type ProviderShareInsights,
} from '../../../desktop/src/shared/providerShareInsights.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createHostUsageService } from '../agent/usage-service.ts';
import {
  PROVIDER_SHARE_HOST_COMMAND as COMMAND,
  PROVIDER_SHARE_HOST_EXPORT_ROSTER as ROSTER,
} from '@cindy/maker-shared/provider-share-host-contract';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.ts';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { createHostDeviceLink } from '../device-link.ts';
import { captureDirIdentity } from '../device-link/fsDomainKey.ts';
import { hostOutbound } from '../outbound.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createShareConfirmations, serveShareEntry, type ShareWindow } from '../test-support/provider-share-window.ts';
import { providerDirectoryFamily } from './provider-directory.ts';
import { createHostPartyUsageGrant } from './provider-share-attribution.ts';
import { wireHostShares } from './provider-share-command.ts';
import { createHostShareDelegation } from './provider-share-delegation.ts';
import { createHostProviderShareEntry } from './provider-share-entry.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import {
  createHostShareGuestRuntime,
  type HostShareGuestJournalSources,
  type HostShareGuestRuntimeSources,
} from './provider-share-guest-runtime.ts';
import { createHostShareLease } from './provider-share-lease.ts';
import { linkedSharesFile } from './provider-share-linked-host.ts';
import {
  createHostProviderShareLocalDomain,
  type HostProviderShareLocalDomainSources,
} from './provider-share-local-domain.ts';
import { createHostProviderShareOwnerAccess, type HostShareOwnerAccessScope } from './provider-share-owner-access.ts';
import { createHostShareOwnerDelegationFactory } from './provider-share-owner-delegation.ts';
import { createHostShareOwnerDomain } from './provider-share-owner-domain.ts';
import { createHostProviderShareOwnerInbound } from './provider-share-owner-inbound.ts';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.ts';
import { createHostStandbyMembers } from './provider-share-standby-members.ts';
import type { BoundGuests } from './provider-share-wiring.ts';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.ts';
import { createHostReceivedDirectoryShareSession } from './received-directory-share-session.ts';
import { createHostSubscriptionAccountFactsSource } from './subscription-account-facts.ts';
import type { ProviderDirectoryServices } from './wiring/provider-directory.ts';

const BASE = `${PARITY_ENDPOINT}/api/device-link/provider-shares`;
const JOINED_AT = '2026-12-26T00:00:00.000Z';
const PROVIDER = 'anthropic';
const PROVIDER_DELEG = 'provider-joint-deleg';
const PROVIDER_NORMAL = 'provider-joint-normal';
const SHARE_RECEIVED_A = 'share-joint-recv-a';
const SHARE_RECEIVED_B = 'share-joint-recv-b';
const SHARE_OWNED_A = 'share-joint-owned-a';
const SHARE_OWNED_B = 'share-joint-owned-b';
const SHARE_DELEG_A = 'share-joint-deleg-a';
const SHARE_DELEG_B = 'share-joint-deleg-b';
const REMOTE_HOST_A = 'remote-owner-host-a';
const REMOTE_HOST_B = 'remote-owner-host-b';
const DELEG_OWNER_DEVICE = 'joint-deleg-owner-pc';
const DELEG_GUEST_DEVICE_A = 'joint-deleg-guest-a';
const DELEG_GUEST_DEVICE_B = 'joint-deleg-guest-b';
const MEMBER_OWNED = 'member-owned-1';
const MEMBER_DELEG = 'member-deleg-1';
const PEER_RECV_A = providerShareHostPeer(SHARE_RECEIVED_A, REMOTE_HOST_A);
const PEER_RECV_B = providerShareHostPeer(SHARE_RECEIVED_B, REMOTE_HOST_B);

const DIR_CHANNEL = 'maker:provider-share:received-catalogs';
const refuse = async (): Promise<never> => { throw new Error('unexpected read'); };
const command = (win: ShareWindow, action: string, args: Record<string, unknown> = {}) =>
  win.send(COMMAND, [{ action, ...args }]);
const exportRoster = (win: ShareWindow, providerId = PROVIDER) =>
  win.send(ROSTER, [providerId, getActiveDataOwnerPushStamp()]);
const readDirectory = (win: ShareWindow) => win.send(DIR_CHANNEL, [{ includeCatalog: true }]);

function latch(t: ReturnType<typeof lifoCleanup>) {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const release = () => gate.resolve();
  t.after(release);
  return {
    reached: reached.promise,
    release,
    async pass() {
      reached.resolve();
      await gate.promise;
    },
  };
}

async function until(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    await nextTurn();
  }
}

function sampleInsights(remainingPercent: number, includeUsage: boolean): ProviderShareInsights {
  return {
    version: 1,
    capabilities: { quota: true, usage: includeUsage },
    status: { quota: 'ready', usage: includeUsage ? 'ready' : 'disabled' },
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: 1,
        balance: null,
        windows: [{ kind: 'session', label: null, remainingPercent, resetsAt: null, windowMinutes: 300 }],
      }],
    },
    usage: includeUsage ? { todayKey: '2026-12-26', coverageStart: '2026-12-01', parties: [] } : null,
  };
}

function receivedRow(shareId: string, hostDeviceId: string): ProviderShareReceived {
  return {
    ...crossRegionParityShare(shareId, 'global'),
    providerId: PROVIDER,
    hostDeviceId,
    status: 'active',
  } as ProviderShareReceived;
}

function ownedRow(shareId: string, hostDeviceId: string, label: string): ProviderShareOwned {
  return {
    shareId,
    providerId: PROVIDER,
    providerLabel: label,
    hostDeviceId,
    createdAt: JOINED_AT,
    requests: [],
    members: [{
      memberId: MEMBER_OWNED,
      displayName: 'Alice',
      avatarUrl: null,
      region: 'global',
      status: 'active',
      joinedAt: JOINED_AT,
    }],
  };
}

function makeProviderView(id: string, models: string[]): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: ['claude-code', 'codex'],
    connected: true,
    auth: { method: 'apiKey' },
    routing: { 'claude-code': { baseUrl: 'https://example.invalid' }, codex: { baseUrl: 'https://example.invalid' } },
    models: {
      'claude-code': models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
      codex: models.map(m => ({ id: m, name: m, disabled: false, efforts: [], defaultEffort: null })),
    },
  } as unknown as ProviderView;
}

function createFakeMaker() {
  const runs: Array<{ id: string; kind: string; closed: boolean; sent: UserMessage[] }> = [];
  return {
    runs,
    maker: {
      listAvailableAgents: () => ['claude-code', 'codex'] as const,
      startHostedAgentSession: async (kind: string, options: Record<string, unknown>): Promise<AgentSessionHandle> => {
        const record = { id: String(options.sessionId ?? randomUUID()), kind, closed: false, sent: [] as UserMessage[] };
        runs.push(record);
        const queue: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        const push = (event: AgentEvent) => {
          if (done) return;
          queue.push(event);
          if (wake) {
            const fn = wake;
            wake = null;
            fn();
          }
        };
        return {
          id: `native-${record.id}`,
          agentKind: kind as AgentSessionHandle['agentKind'],
          model: typeof options.model === 'string' ? options.model : 'opus',
          async send(message: UserMessage) {
            record.sent.push(message);
            push({ type: 'text', text: `joint-reply:${record.sent.length}` } as unknown as AgentEvent);
            push({
              type: 'done',
              source: kind,
              data: {
                requestUsage: {
                  epoch: `ep-${record.id}`,
                  models: [{
                    model: typeof options.model === 'string' ? options.model : 'opus',
                    inputTokens: 12,
                    outputTokens: 6,
                    cacheReadTokens: 0,
                    cacheCreateTokens: 0,
                  }],
                },
              },
            } as unknown as AgentEvent);
          },
          async steer() {},
          async abort() {},
          async close() {
            record.closed = true;
            done = true;
            if (wake) {
              const fn = wake;
              wake = null;
              fn();
            }
          },
          async setModel() {},
          async setPermissionMode() {},
          async setVendorOptions() {},
          async setExtraDirs() {},
          async setWritableDirs() {},
          events: () => ({
            [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
              next: async () => {
                while (!queue.length && !done) {
                  await new Promise<void>(resolve => { wake = resolve; });
                }
                if (!queue.length) return { value: undefined as never, done: true };
                return { value: queue.shift()!, done: false };
              },
            }),
          }),
          getUsageSnapshot: () => ({ tokenUsage: 18, contextTokens: 18, contextWindow: 200_000, costUsd: 0.001 }),
          setInteractionResolver() {},
        } as unknown as AgentSessionHandle;
      },
      forkSdkSession: async () => ({ sessionId: 'forked-1', resumed: false }),
    },
  };
}

async function pollUntil(
  invoke: (payload: Parameters<DeviceLinkClient['invoke']>[1]) => Promise<InvokeResultPayload>,
  runId: string,
  patterns: RegExp[],
): Promise<string> {
  let cursor = 0;
  let combined = '';
  for (let attempt = 0; attempt < 30; attempt++) {
    const polled = await invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 250 }],
    }) as { ok: boolean; result?: { runs: Array<{ cursor: number; data?: string }> } };
    assert.equal(polled.ok, true, JSON.stringify(polled));
    const entry = polled.result?.runs?.[0];
    if (entry) {
      cursor = entry.cursor;
      if (entry.data) combined += Buffer.from(entry.data, 'base64').toString('utf8');
    }
    if (patterns.every(re => re.test(combined))) return combined;
  }
  assert.fail(`Timed out polling run ${runId}; got: ${combined}`);
}

async function startUnifiedRelay(t: ReturnType<typeof lifoCleanup>) {
  const sockets = new Map<string, WebSocket>();
  const guestRoute = new Map<string, { memberId: string }>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, req) => {
    const id = /^Bearer synthetic-(.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!id) {
      socket.close(1008);
      return;
    }
    sockets.set(id, socket);
    socket.on('close', () => {
      if (sockets.get(id) === socket) sockets.delete(id);
    });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Envelope;
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
          },
        }));
        return;
      }
      if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
        return;
      }
      if (!frame.dst) return;
      const scope = frame.providerShare as {
        shareId: string;
        target?: { role: 'host' } | { role: 'guest'; memberId: string };
      } | undefined;
      const scoped = parseProviderSharePeer(id);
      if (scope) {
        if (scope.target?.role === 'host') {
          const peerHost = sockets.get(providerShareHostPeer(scope.shareId, frame.dst));
          if (peerHost?.readyState === WebSocket.OPEN) {
            peerHost.send(JSON.stringify({ ...frame, providerShare: undefined, src: id }));
            return;
          }
          const directHost = sockets.get(frame.dst);
          const asGuest = guestRoute.get(`${id}:${scope.shareId}`);
          if (directHost?.readyState === WebSocket.OPEN && asGuest) {
            directHost.send(JSON.stringify({
              ...frame,
              src: id,
              providerShare: {
                shareId: scope.shareId,
                target: { role: 'host' },
                source: { role: 'guest', memberId: asGuest.memberId },
              },
            }));
          }
          return;
        }
        const guestTarget = sockets.get(frame.dst);
        if (guestTarget?.readyState === WebSocket.OPEN) {
          guestTarget.send(JSON.stringify({
            ...frame,
            src: id,
            providerShare: {
              shareId: scope.shareId,
              target: scope.target,
              source: { role: 'host' },
            },
          }));
        }
        return;
      }
      if (scoped) {
        const dst = sockets.get(frame.dst);
        if (dst?.readyState === WebSocket.OPEN) {
          dst.send(JSON.stringify({
            ...frame,
            src: scoped.deviceId,
            providerShare: {
              shareId: scoped.shareId,
              target: { role: 'guest', memberId: 'member-1' },
              source: { role: 'host' },
            },
          }));
        }
        return;
      }
      const target = sockets.get(frame.dst);
      if (target?.readyState === WebSocket.OPEN) {
        target.send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const wsUrl = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  const clients: DeviceLinkClient[] = [];
  t.after(async () => {
    for (const c of clients) c.stop();
    for (const s of wss.clients) s.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
  });
  function spawnClient(deviceId: string, sharePeer?: { shareId: string; memberId: string }) {
    if (sharePeer) guestRoute.set(`${deviceId}:${sharePeer.shareId}`, { memberId: sharePeer.memberId });
    const client = new DeviceLinkClient({
      getWsUrl: () => wsUrl,
      getToken: async () => `synthetic-${deviceId}`,
      getHello: () => ({ deviceName: deviceId, platform: 'darwin', appVersion: 'fixture', busy: false, remoteControlEnabled: true }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }) as never,
    });
    clients.push(client);
    client.start();
    return client;
  }
  return { url: wsUrl, spawnClient };
}

async function startReceivedOwnerPeer(
  t: ReturnType<typeof lifoCleanup>,
  url: string,
  peerId: string,
  name: string,
  initialPercent: number,
) {
  let remainingPercent = initialPercent;
  const invokes: InvokePayload[] = [];
  const linkOpens: LinkOpenPayload[] = [];
  let beforeInsightsReply: (() => Promise<void>) | null = null;
  const client = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => `synthetic-${peerId}`,
    getHello: () => ({ deviceName: name, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  client.onFrame(frame => {
    if (frame.kind === 'link-open') {
      const open = frame.payload as LinkOpenPayload;
      linkOpens.push(open);
      if (!open.capabilities?.includes(PROVIDER_SHARE_RELAY_CAPABILITY)) {
        client.closeLink(frame.src!, 'revoked', 'inbound');
        return;
      }
      client.sendLinkAccept(frame.src!, frame.id!, {
        appVersion: 'fixture',
        allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, PROVIDER_SHARE_RELAY_CAPABILITY],
      });
      return;
    }
    if (frame.kind !== 'invoke') return;
    const payload = frame.payload as InvokePayload;
    invokes.push(payload);
    if (payload.channel === PROVIDER_SHARE_INSIGHTS_CHANNEL) {
      const req = (payload.args?.[0] ?? {}) as { includeUsage?: boolean };
      const hook = beforeInsightsReply;
      void (async () => {
        if (hook) await hook();
        try {
          client.sendInvokeResult(frame.src!, frame.id!, {
            ok: true,
            result: sampleInsights(remainingPercent, Boolean(req.includeUsage)),
          });
        } catch {}
      })();
      return;
    }
    try {
      client.sendInvokeResult(frame.src!, frame.id!, {
        ok: true,
        result: {
          providers: [{
            id: PROVIDER,
            name: 'Claude',
            connected: true,
            remoteInvocationEnabled: true,
            agents: ['claude-code'],
            models: {
              'claude-code': [{
                id: 'shared-claude',
                contextWindow: 400_000,
                contextWindowMax: 1_000_000,
                contextWindowVerified: true,
              }],
            },
          }],
        },
      });
    } catch {}
  });
  t.after(() => client.stop());
  client.start();
  await client.waitUntilOnline(5_000);
  return {
    invokes,
    linkOpens,
    setPercent(next: number) { remainingPercent = next; },
    setBeforeInsights(fn: (() => Promise<void>) | null) { beforeInsightsReply = fn; },
  };
}

interface JointNodeOptions {
  readonly profile: string;
  readonly lease: NonNullable<Awaited<ReturnType<typeof acquireHostAdmission>>['admission']>;
  readonly relay: Awaited<ReturnType<typeof startUnifiedRelay>>;
  readonly owner: string;
  readonly device: string;
  readonly inboundDevice: string;
  readonly normalDevice: string;
  readonly passportId: string;
  readonly ownedShareId: string;
  readonly receivedShareId: string;
  readonly receivedHostDeviceId: string;
  readonly delegShareId: string;
  readonly delegGuestDeviceId: string;
  readonly serverState: {
    readonly receivedByOwner: Map<string, ProviderShareReceived[]>;
    readonly ownedByOwner: Map<string, ProviderShareOwned[]>;
  };
  readonly autoStart?: boolean;
}

async function createJointNode(t: ReturnType<typeof lifoCleanup>, opts: JointNodeOptions) {
  const {
    profile, lease, relay, owner, device, inboundDevice, normalDevice, passportId,
    ownedShareId, receivedShareId, receivedHostDeviceId, delegShareId, delegGuestDeviceId, serverState,
  } = opts;
  const delegPeer = providerShareGuestPeer(delegShareId, MEMBER_DELEG, delegGuestDeviceId);
  serverState.receivedByOwner.set(owner, [receivedRow(receivedShareId, receivedHostDeviceId)]);
  serverState.ownedByOwner.set(owner, [ownedRow(ownedShareId, device, `Owned-${owner}`)]);

  const deliveryLease = {
    profile: lease.profile,
    assertCurrent: () => lease.assertCurrent(),
    assertDeliveryCurrent: () => lease.assertCurrent(),
  };

  const state = {
    held: false,
    holdGeneration: 1,
    policyRevision: 1,
    remoteControlEnabled: true,
    controlEpoch: 1,
    providerAllowed: true,
    providerEpoch: 'prov-ep-1',
    delegProofActive: true,
    delegGeneration: randomUUID(),
    delegProofId: `proof-${owner}`,
    beforeMemberNoteWrite: null as (() => Promise<void>) | null,
    stopped: false,
    warnings: [] as string[],
    pushes: [] as string[],
  };

  const isOwnerActive = () =>
    !state.stopped
    && getActiveDataOwnerPushStamp().dataOwnerId === owner
    && !isAppSessionBoundaryPending();
  const shareOwnerKey = () => `cloud:${getActiveDataOwnerPushStamp().dataOwnerId ?? ''}`;
  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();
  const notifyBoundary = () => { for (const fn of [...boundaries]) fn(); };
  const notifyRelay = () => { for (const fn of [...relayListeners]) fn(); };

  const codec = {
    encrypt: (value: string) => Buffer.from(value).toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf8'),
  };
  const credentials = await createCredentialStore({ userDataDir: profile, codec });
  const providerConfig = createHostProviderConfig({
    profileDir: profile,
    ownerId: owner,
    openExternal: refuse,
    credentials,
    isProfileHeld: () => state.held,
    profileHoldGeneration: () => state.holdGeneration,
  });
  t.after(() => providerConfig.close());

  const facts = createHostSubscriptionAccountFactsSource({
    owner: () => owner,
    held: () => state.held,
    holdGeneration: () => state.holdGeneration,
    codexHome: () => path.join(profile, `codex-home-${owner}`),
    signingIn: () => false,
    claude: { async refreshClaudeCliLoginStatus() { return { loggedIn: false, email: null } as never; }, async readClaudeCliPlanUsage() { return null; } },
    codexRateLimits: { readRateLimits: refuse },
  });
  t.after(() => facts.close());

  const usageService = createHostUsageService({
    current: () => isOwnerActive(),
    assertCurrent() { if (!isOwnerActive()) throw new Error('owner retired'); },
    refuseWhileHeld() { if (state.held) throw new Error('held'); },
    isProfileHeld: () => state.held,
    emitScoped() {},
    usage: {
      readClaudeSubscriptionUsageSnapshot: refuse,
      codexRateLimits: {
        readRateLimits: refuse,
        consumeResetCredit: refuse,
        readAccountIdentity: async () => ({ email: null, accountId: null }) as never,
      },
      readXaiSubscriptionUsageSnapshot: refuse,
    },
  });

  const serverApi = createHostServerApi({
    token: () => `synthetic-token:${owner}`,
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });

  const models = createRemoteModelAccessStore({
    filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
    scopeKey: activeOwnerScopeKey,
  });
  await models.set(PROVIDER, ['opus'], undefined, () => {});
  await models.set(PROVIDER, ['opus'], MEMBER_OWNED, () => {});
  await models.set(PROVIDER_DELEG, ['opus'], undefined, () => {});
  await models.set(PROVIDER_DELEG, ['opus'], MEMBER_DELEG, () => {});
  await models.set(PROVIDER_NORMAL, ['model-normal'], undefined, () => {});

  const standbyMembersFile = path.join(profile, `standby-members-${owner}.json`);
  const standbyMembers = createHostStandbyMembers(createNodeStandbyFileIo(() => standbyMembersFile));
  const fakeMaker = createFakeMaker();
  const events = createHostProviderShareEvents({
    publish: event => { state.pushes.push(event.channel); },
    ownerStamp: getActiveDataOwnerPushStamp,
    selfDeviceId: () => device,
  });

  const hostRef: { current: ReturnType<typeof createHostDeviceLink> | null } = { current: null };
  let remoteAgentHost!: ReturnType<typeof createRemoteAgentHost>;

  const lists: HostProviderShareLocalDomainSources['lifecycle']['lists'] = {
    serverApi,
    endpoint: () => PARITY_ENDPOINT,
    authorityOwnerKey: () => owner,
    ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey,
    ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => `cloud:${owner}`,
    authRealm: () => 'global',
    isAuthenticated: () => isOwnerActive(),
    isBoundaryPending: isAppSessionBoundaryPending,
    isProfileHeld: () => state.held,
    encryptedSharing: () => false,
    sharingPolicyGeneration: () => state.policyRevision,
  };
  const lifecycle: HostProviderShareLocalDomainSources['lifecycle'] = {
    userDataDir: profile,
    connected: () => hostRef.current?.state().status === 'online',
    onMembershipChange: () => () => {},
    onBoundary(listener) {
      boundaries.add(listener);
      return () => boundaries.delete(listener);
    },
    lists,
    owned: {
      selfDeviceId: () => device,
      remoteControlEnabled: () => state.remoteControlEnabled,
      providerRemote: id => id === PROVIDER,
      profileHoldGeneration: () => state.holdGeneration,
    },
    directory: {
      revocation: () => hostRef.current?.settingsRevocation ?? null,
      read: read => hostRef.current!.invokeGuardedDeviceRead(read),
    },
  };
  const shareRelay = {
    online: () => hostRef.current?.state().status === 'online',
    onChanged(listener: () => void) {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
  };

  const localDomain = createHostProviderShareLocalDomain({
    events,
    relay: shareRelay,
    lifecycle,
    deviceLink: () => {
      const live = hostRef.current;
      if (!live) return null;
      return {
        state: live.state,
        getKnownDeviceName: live.getKnownDeviceName,
        createReceivedCatalogInvoke: live.createReceivedCatalogInvoke,
        providerShareRuns: {
          activeControllers: () => remoteAgentHost.activeControllers(),
          turnRunningControllers: () => remoteAgentHost.turnRunningControllers(),
          limitUsage: () => remoteAgentHost.limitUsage(),
          revalidateModelAccess: () => remoteAgentHost.revalidateModelAccess(),
        },
        abortProviderShareReshare: (match, key) => remoteAgentHost.abortReshare(match, key),
        invokeRemote: async () => ({ ok: false, error: { code: 'UNSUPPORTED', message: 'unused' } }),
      };
    },
    remoteManage: () => ({ captureConnection: () => () => {} }),
    groupOwner: () => null,
    lastKnownDeviceNames: () => ({}),
    selfDeviceId: () => device,
    endpoints: () => ({
      authApiBaseUrl: PARITY_ENDPOINT,
      deviceLinkApiBaseUrl: PARITY_ENDPOINT,
      modelAccessApiBaseUrl: PARITY_ENDPOINT,
    }),
    invitationApp: () => 'cindy',
    listProviders: async () => [makeProviderView(PROVIDER, ['opus'])],
    catalog: () => ({ providers: [{ id: PROVIDER, models: { chat: [{ id: 'opus' }] } }] }),
    pluginEngines: {
      list: () => [],
      listForAdmission: async () => [],
      remoteUse: { isPluginEngineOfferedToGuests: () => false },
      remoteModelAccess: models,
    },
    remoteInvocationAllowed: () => true,
    pricing: { getGatewayModelPricing: async () => null },
    usageService: () => usageService,
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, async triggerRefresh() {} },
    accountKind: () => 'personal',
    serverApi,
    readProviderGroup: () => null,
    accountFacts: facts,
    providerConfig: () => providerConfig,
    owner: () => owner,
    pushes: { providerChanged() {}, catalogChanged() {} },
  });
  t.after(() => localDomain.close());

  const confirmations = createShareConfirmations();
  t.after(() => confirmations.close());

  const dirServices: ProviderDirectoryServices = {
    profileDir: profile,
    sessionControlAdmission: { profile, current: () => lease },
    taskWriteAdmission: { profileHoldGeneration: () => state.holdGeneration },
    account: { authenticated: true, realm: 'global' },
    get accountUser() { return { id: owner, passportId }; },
    currentDeviceId: device,
    serverApi,
    hostWriteRefusal: () => (state.held ? 'profile-hold' : null),
    captureDocument: ctx => confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, lease),
  };

  const receivedDir = createHostReceivedDirectoryShareSession({
    services: dirServices,
    link: () => hostRef.current,
    realm: 'global',
    session: localDomain.session,
    passportId: () => passportId,
    isCurrent: () => isOwnerActive(),
    isHeld: () => state.held,
  });
  t.after(() => receivedDir.close());

  const refuseWrite = () => { throw new Error('unexpected write'); };
  const hostDeviceLink = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'fixture',
    settingsAuthority: 'desktop',
    revocationEvidence: () => ({ format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: {} }),
    providerDirectory: receivedDir.providerDirectory,
    profileHoldGeneration: () => state.holdGeneration,
    businessWriteHold: () => (state.held ? { reason: 'profile-hold' } as never : null),
    getWsUrl: () => relay.url,
    getToken: async () => `synthetic-${device}`,
    canRegister: () => true,
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    atContext: refuseWrite,
    disableShareAvailability: refuseWrite,
    send: refuseWrite,
    preparePiSkillRuntime: refuseWrite,
    createRuntimeSession: refuseWrite,
    publish: refuseWrite,
    closeRuntimeSession: refuseWrite,
    abortRuntimeSession: refuseWrite,
    onProjectTaskStatus: refuseWrite,
    assertRemoteInputControlBoundary: refuseWrite,
    setExtraDirs: refuseWrite,
    piSubagent: { control: refuseWrite, stopDetachedTask: refuseWrite, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
  });
  hostRef.current = hostDeviceLink;
  t.after(() => hostDeviceLink.stop());
  await until(() => hostDeviceLink.state().status === 'online', `hostDeviceLink(${owner}) online`);
  notifyRelay();
  const dirTrusted = captureDirIdentity(profile, { followSymlink: true }).kind === 'directory';

  const linkedApi = {
    base: 'https://relay.example',
    certificate: { networkId: `account:${owner}`, deviceId: device, signature: 'sig' },
    identity: { deviceId: device },
    rootPublicKey: generateIdentity('network').signingKey,
    async request(method: string, route: string) {
      if (method === 'GET' && route === '/grants') return { grants: [] };
      throw new Error('unexpected grant request');
    },
  } as unknown as AgentNetClient;

  const builtinHosting = createHostBuiltinRemoteHosting({
    getMaker: () => fakeMaker.maker as never,
    readProviders: async () => [makeProviderView(PROVIDER_NORMAL, ['model-normal']), makeProviderView(PROVIDER_DELEG, ['opus'])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER_NORMAL || id === PROVIDER_DELEG,
    modelAccess: () => models as never,
    piAgentHome: () => path.join(profile, `pi-agent-home-${owner}`),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
  });

  let serviceCloseCalls = 0;
  let writerCloseCalls = 0;

  const createDelegationSession = createHostShareOwnerDelegationFactory({
    factories: {
      createDelegation: createHostShareDelegation,
      createLease: createHostShareLease,
    },
    sources: {
      policyRevision: () => state.policyRevision,
      fence: peer => standbyMembers.members.fence(peer),
      authorization: {
        control: () => ({
          enabled: state.remoteControlEnabled,
          epoch: state.controlEpoch,
          revoked: () => false,
        }),
        provider: id => ({
          allowed: state.providerAllowed && id === PROVIDER_DELEG,
          epoch: state.providerEpoch,
        }),
      },
      delegation: () => {
        const readProof = () => (state.delegProofActive
          ? {
            generation: state.delegGeneration,
            ownerDeviceId: DELEG_OWNER_DEVICE,
            expiresAt: Date.now() + 3_600_000,
            delegation: { id: state.delegProofId },
          }
          : null);
        return {
          allowLegacy: () => true,
          legacyEndpoint: () => PARITY_ENDPOINT,
          origin: () => null,
          writer: () => ({
            private: { grant: async () => null, revoke: async () => false },
            linked: { grant: async () => null, revoke: async () => false },
          }),
          routes: { proof: () => null, check: async () => null },
          private: { proof: () => readProof(), wait: async () => readProof() },
          linked: { proof: () => null, connected: () => false, wait: async () => ({ active: false }) },
          legacy: { grant: async () => ({}), revoke: async () => {}, check: async () => ({ active: false }) },
          cleanup: async () => {},
        };
      },
      lease: () => ({
        running: async () => new Map(),
        origin(_peer, _id, _owner, beforeWrite) { beforeWrite(); },
        receive: async (_peer, _id, _owner, _policy, beforeWrite) => { beforeWrite(); },
        suppress(_peer, _id, _owner, _group, beforeWrite) { beforeWrite(); },
      }),
    },
  });

  const ownerDomain = createHostShareOwnerDomain({
    factories: {
      wireShares: (guests: (
        attribution: ReturnType<ReturnType<typeof localDomain.attribution>>,
        binding: Parameters<NonNullable<Parameters<typeof wireHostShares>[1]['guests']>>[1],
      ) => BoundGuests) => {
        const wired = wireHostShares(
          {
            lifecycle,
            relay: shareRelay,
            authority: { lease: () => deliveryLease, leaseProfile: () => profile },
            ...localDomain.share,
          },
          {
            admission: () => lease,
            deliveryScope: shareDeliveryScope,
            partyGrant: createHostPartyUsageGrant,
            writer: input => {
              const realWriter = createHostShareWriter(input);
              const originalClose = realWriter.close.bind(realWriter);
              return {
                ...realWriter,
                close() {
                  writerCloseCalls++;
                  return originalClose();
                },
                transact: (<T>(
                  file: string,
                  run: Parameters<typeof realWriter.transact<T>>[1],
                  options?: Parameters<typeof realWriter.transact<T>>[2],
                ) => {
                  const hook = state.beforeMemberNoteWrite;
                  if (hook && file.endsWith('provider-share-member-notes.json')) {
                    return realWriter.transact<T>(file, async tx => {
                      await hook();
                      return run(tx);
                    }, options);
                  }
                  return realWriter.transact<T>(file, run, options);
                }) as typeof realWriter.transact,
              };
            },
            ...localDomain.inputs,
            attribution: localDomain.attribution({
              selfDeviceId: () => device,
              session: { providerOf: () => PROVIDER, bindingOf: () => null },
              recordFailed(error) { throw error; },
            }),
            guests,
            vault: {
              codec: () => codec,
              linkedSharesFile,
              routes: {
                network: {
                  service: () => null,
                  encryptedActive: () => false,
                  allowLegacy: () => true,
                  member: () => null,
                  realm: 'global',
                  serverRoot: PARITY_ENDPOINT,
                  app: 'cindy',
                  displayName: () => null,
                  fetch: refuse,
                  createWebSocket: () => assert.fail('unexpected vault socket'),
                  identityCard: refuse,
                },
                legacy: beforeDispatch => createProviderShareApi({
                  captureScope: () => ({ isCurrent: () => isOwnerActive() }),
                  request: (route, init) => serverApi(route, {
                    method: init.method,
                    body: init.body,
                    baseUrl: PARITY_ENDPOINT,
                    beforeDispatch,
                  }),
                }),
                extras: { failed(error) { throw error; }, identityCard: async () => 'synthetic-card' },
              },
              linked: {
                createLinked: createProviderShareLinkedHost,
                member: () => linkedApi,
                official: () => PARITY_ENDPOINT,
                realm: () => 'global',
                supportsLinked: () => false,
                now: Date.now,
                schedule: () => () => {},
                retryFailed() {},
                executors: { invalidate() {} },
                business: () => ({ async request() { return {}; }, close() {} }),
              },
            },
          },
        );
        const origClose = wired.close.bind(wired);
        return {
          ...wired,
          close() {
            serviceCloseCalls++;
            return origClose();
          },
        };
      },
      createGuestRuntime: ({ binding, runHost, access, execution, journal, warn }: {
        readonly attribution: ReturnType<ReturnType<typeof localDomain.attribution>>;
        readonly binding: Parameters<NonNullable<Parameters<typeof wireHostShares>[1]['guests']>>[1];
        runHost(): ReturnType<typeof createRemoteAgentHost> | null;
        access: HostShareGuestRuntimeSources['access'];
        execution: HostShareGuestRuntimeSources['execution'];
        journal: HostShareGuestRuntimeSources['journal'];
        warn: HostShareGuestRuntimeSources['warn'];
      }) => createHostShareGuestRuntime({
        scope: binding.scope,
        usage: binding.usage,
        captureWritable: binding.captureWritable,
        reconcileLinked: binding.reconcileLinked,
        handover: binding.handover,
        runHost,
        access,
        execution,
        journal,
        warn,
      }),
      createOwnerAccess: (live: () => HostShareOwnerAccessScope | null) => createHostProviderShareOwnerAccess(live),
      createDelegationSession,
      createInbound: live => createHostProviderShareOwnerInbound({
        live,
        current: () => isOwnerActive(),
        assertCurrent: () => { if (!isOwnerActive()) throw new Error('Host owner changed'); },
        refuseWhileHeld: () => { if (state.held) throw new Error('[PRECONDITION_FAILED] Profile held'); },
        businessWriteHold: () => state.held,
        isControllerAuthorized: c => c === normalDevice,
        remoteModels: providerId => models.read(providerId).models ?? null,
        pluginEngines: {
          getMaker: () => fakeMaker.maker as never,
          supportsHostToolsOnly: () => true,
          isOffered: () => false,
        },
        pluginRemoteUse: {
          isOfferedToGuests: () => false,
          isModelTurnedOff: () => false,
        },
        builtin: builtinHosting,
        guestHosting: { getMaker: () => fakeMaker.maker as never },
      }),
    },
    sources: {
      ownerScope: shareOwnerKey,
      ownerDeviceId: () => device,
      models,
      policyRevision: () => state.policyRevision,
      modelAvailable: (_providerId, model) => model !== 'model-unavailable',
      buildAccessInput({ active, lifecycle: accessLifecycle, ownerScope }): HostShareOwnerAccessScope {
        return {
          lifecycle: accessLifecycle,
          scopeKey: () => ownerScope,
          policyRevision: () => state.policyRevision,
          captureOwner: active.command.owner.capture,
          remoteControlEnabled: () => state.remoteControlEnabled,
          models,
        };
      },
      buildExecutionInput({ active }): NonNullable<ReturnType<HostShareGuestRuntimeSources['execution']>> {
        return {
          models,
          policyRevision: () => state.policyRevision,
          ownerLifetime: getDataOwnerLifetime,
          captureOwner: active.command.owner.capture,
          providerAllowed: (id: string) => id === PROVIDER || id === PROVIDER_DELEG,
          readProviders: async () => [makeProviderView(PROVIDER, ['opus']), makeProviderView(PROVIDER_DELEG, ['opus'])],
          modelAvailable: (_id: string, model: string) => model !== 'model-unavailable',
          reshares: {
            read: readProviderShareReshares,
            sync: syncProviderShareReshare,
            prune: pruneProviderShareReshares,
            abortRuns: (match: (controller: string) => boolean, key: string) => remoteAgentHost.abortReshare(match, key),
            requested: () => {},
            changed: () => {},
            warn: () => {},
          },
        };
      },
      buildJournalInput({ active }): HostShareGuestJournalSources {
        return {
          captureOwner: active.command.owner.capture,
          policyRevision: () => state.policyRevision,
          executorAllowed: () => false,
          targetAllowed: () => false,
          standbyLimit: () => null,
          transport: {
            forget: async () => true,
            renew: async () => { throw new Error('unexpected direct renew'); },
            grant: async () => {},
            disarm: async () => {},
            revoke: async () => {},
            revokePair: async () => {},
          },
        };
      },
      warn: msg => { state.warnings.push(`domain:${msg}`); },
    },
    cleanup: { maxRetries: 2, retryDelayMs: 15 },
  });
  t.after(() => ownerDomain.close());

  remoteAgentHost = createRemoteAgentHost({
    ...ownerDomain.inbound.remoteAgentHostDeps,
    checkHostedReserve: builtinHosting.checkHostedReserve,
    isControllerAuthorized: ownerDomain.inbound.isControllerAuthorized,
    controllerTrust: controller => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
    captureOwner: () => ({ owner: shareOwnerKey() }),
    isOwnerCurrent: () => isOwnerActive(),
    runsRoot: path.join(profile, `remote-agent-${owner}`),
    log: { info: () => {}, warn: (m: string, meta?: unknown) => { state.warnings.push(`host:${m}:${JSON.stringify(meta)}`); }, debug: () => {} },
  });
  ownerDomain.attachRunHost(remoteAgentHost);

  const dispatch = createInboundDispatch({
    ...ownerDomain.inbound.dispatchDelegationPorts,
    app: { getVersion: () => 'fixture' },
    readDeviceLinkSettings: () => ({
      enabled: true, remoteControlEnabled: isOwnerActive() && state.remoteControlEnabled,
      revokedControllers: [], autoConnect: false, deviceName: inboundDevice,
    }),
    isControllerAccessAllowed: (controller: string) => ownerDomain.inbound.isControllerAuthorized(controller),
    noteControllerAccessAllowed: () => {}, noteControllerAccessDenied: () => {}, syncRemoteControlAccessGeneration: () => {},
    hasLocalChannel: () => false, dispatchLocalInvoke: async () => ({ ok: true, result: { providers: [] } }),
    assertRemoteBotInvocationAllowed: () => {},
    projectRemoteSessionResult: (_c: string, _ch: string, result: unknown) => result,
    projectRemoteBotPush: (_c: string, _ch: string, payload: unknown) => payload,
    hasRemoteBotSessionLookup: () => true, setRemoteBotSessionLookup: () => {},
    captureSharedTaskPeer: () => null, captureSharedTaskPush: () => () => true,
    assertSharedTaskInvoke: () => {}, sharedTaskMetadataTopic: () => null,
    sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'no shared task' } }),
    MAX_SHARED_TASK_TOPICS: 16, refreshSharedTaskPeer: async () => {}, releaseSharedTaskWatchesOnWorkdirChange: () => {},
    admitSharedTaskFsWatchTopics: async () => ({ topics: [], verified: new Set<string>(), isFresh: () => true }),
    readTelegramRemoteStatus: () => ({ online: false }), setBroadcastTapListener: () => {},
    broadcastTap: {
      captureDataOwnerBroadcastScope: () => ({ ownerId: shareOwnerKey(), generation: 1 }),
      isDataOwnerBroadcastScopeCurrent: () => isOwnerActive(),
    },
    RECOVERY_CHECKPOINT_MARKER: '\n\n[CINDY_RECOVERY_CHECKPOINT v1]',
    sanitizeBotAuthorizationMetaForRemote: (meta: Record<string, unknown>) => meta,
    projectInteractionDismissedForRemote: <T>(payload: T) => payload,
    projectInteractionRequestForRemote: <T>(request: T) => request,
    remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'rejected' }),
    executeTaskTags: async () => ({ ok: true }), TASK_TAG_CHANNEL: 'task-tags:command',
  } as unknown as InboundDispatchPorts);
  dispatch.setProviderShareAccess(ownerDomain.inbound.providerShareAccess);
  dispatch.setRemoteAgentHandler(ownerDomain.inbound.createRemoteAgentHandler(remoteAgentHost));
  const inboundClient = relay.spawnClient(inboundDevice);
  const unbindInbound = dispatch.wireInboundDispatch(inboundClient);
  t.after(() => {
    unbindInbound();
    dispatch.dropAllControllers(inboundClient, 'shutdown', []);
    dispatch.setRemoteAgentHandler(null);
    dispatch.setProviderShareAccess(null);
    ownerDomain.attachRunHost(null);
    remoteAgentHost.dispose();
  });
  await inboundClient.waitUntilOnline(5_000);

  const delegGuestClient = relay.spawnClient(delegGuestDeviceId, { shareId: delegShareId, memberId: MEMBER_DELEG });
  await delegGuestClient.waitUntilOnline(5_000);
  const delegTarget = providerShareHostPeer(delegShareId, inboundDevice);

  const ownedGuestDeviceId = `joint-owned-guest-${owner}`;
  const ownedGuestClient = relay.spawnClient(ownedGuestDeviceId, { shareId: ownedShareId, memberId: MEMBER_OWNED });
  await ownedGuestClient.waitUntilOnline(5_000);
  const ownedGuestTarget = providerShareHostPeer(ownedShareId, inboundDevice);

  const entry = createHostProviderShareEntry({
    service: () => ownerDomain.service,
    lifecycle,
    events,
    reads: localDomain.reads,
    sessionControl: { profile, current: () => deliveryLease },
    captureDocument: confirmations.captureDocument,
  });
  t.after(() => entry.close());

  const directoryBindings = providerDirectoryFamily.bind(receivedDir.directory);
  const directoryEntry = findHostIpcEntry(DIR_CHANNEL);
  assert.ok(directoryEntry, 'expected maker:provider-share:received-catalogs IPC entry');

  const openWindow = await serveShareEntry(t, {
    confirmations,
    held: () => state.held,
    entry: {
      entries: [...entry.entries, directoryEntry] as unknown as typeof entry.entries,
      bindings: { ...entry.bindings, ...directoryBindings } as unknown as typeof entry.bindings,
    },
  });

  async function start() {
    assert.equal(await ownerDomain.start(), true);
    await until(
      () => localDomain.session()?.access.receivedShares()?.state() === 'confirmed'
        && ownerDomain.service.current()?.reconciled() === true,
      `joint node(${owner}) confirmed and reconciled`,
    );
  }

  if (opts.autoStart !== false) {
    await start();
  }

  async function grantOnHandle(
    deleg: NonNullable<ReturnType<typeof ownerDomain.currentDelegation>>,
    sessionId: string,
  ) {
    const grantReq: Extract<RemoteAgentRequest, { op: 'delegate' }> = {
      op: 'delegate',
      action: 'grant',
      shareId: delegShareId,
      memberId: MEMBER_DELEG,
      guestDeviceId: delegGuestDeviceId,
      sessionId,
      providerId: PROVIDER_DELEG,
      model: 'opus',
      generation: state.delegGeneration,
      cleanupEpoch: 1,
      fastPolicy: { group: PROVIDER_DELEG, revision: 1, allowFast: false },
    };
    const guard = {
      signal: deleg.signal,
      current() { ownerDomain.service.current()?.check(); },
      check() { ownerDomain.service.current()?.check(); },
    };
    await deleg.lease.delegation.delegate(DELEG_OWNER_DEVICE, grantReq, guard);
    return deleg;
  }

  async function grantDelegation(sessionId: string) {
    const deleg = ownerDomain.currentDelegation();
    assert.ok(deleg, 'expected live owner delegation handle');
    return grantOnHandle(deleg, sessionId);
  }

  async function probeDelegatedLink(): Promise<boolean> {
    try {
      delegGuestClient.closeLink(delegTarget, 'revoked', 'outbound');
    } catch {}
    try {
      await delegGuestClient.openLink(
        delegTarget,
        {
          controllerName: delegGuestDeviceId,
          protocolVersion: PROTOCOL_VERSION,
          appVersion: 'fixture',
          capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
        },
        1_200,
      );
      return true;
    } catch {
      return false;
    }
  }

  async function runOwnedGuestTurn(sessionId: string): Promise<{ ok: boolean; runId?: string; output?: string; error?: unknown }> {
    try {
      await ownedGuestClient.openLink(
        ownedGuestTarget,
        {
          controllerName: ownedGuestDeviceId,
          protocolVersion: PROTOCOL_VERSION,
          appVersion: 'fixture',
          capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
        },
        1_500,
      );
      const countBefore = fakeMaker.runs.length;
      const runId = randomUUID();
      const opened = await ownedGuestClient.invoke(
        ownedGuestTarget,
        {
          channel: REMOTE_AGENT_CHANNEL,
          args: [{
            op: 'open',
            runId,
            agentKind: 'claude-code',
            payload: {
              json: {
                sessionId,
                virtualWorkspace: true,
                workspace: { workingDir: profile, platform: process.platform, shell: 'zsh' },
                options: { providerId: PROVIDER, model: 'opus' },
              },
            },
          }],
        },
        3_000,
      ) as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
      if (!opened.ok) return opened;
      await until(() => fakeMaker.runs.length === countBefore + 1, `guest run ${sessionId} started`, 3_000);
      const sent = await ownedGuestClient.invoke(
        ownedGuestTarget,
        {
          channel: REMOTE_AGENT_CHANNEL,
          args: [{
            op: 'call',
            runId,
            callId: randomUUID(),
            method: 'send',
            payload: { json: [{ type: 'user', content: sessionId }] },
          }],
        },
        3_000,
      ) as { ok: boolean; error?: unknown };
      if (!sent.ok) return sent;
      const output = await pollUntil(
        payload => ownedGuestClient.invoke(ownedGuestTarget, payload, 3_000),
        runId,
        [/joint-reply:1/],
      );
      await ownedGuestClient.invoke(
        ownedGuestTarget,
        { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId, mode: 'close', reason: 'navigation' }] },
        3_000,
      );
      await until(() => fakeMaker.runs[countBefore]?.closed === true, `guest run ${sessionId} closed`, 3_000);
      await ownerDomain.service.guests?.settled();
      return { ok: true, runId, output };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function invokeDirectInsights(targetShareId = receivedShareId) {
    const invoker = hostDeviceLink.createReceivedCatalogInvoke(undefined, 'insights');
    return invoker(`share:${targetShareId}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: false }]);
  }

  return {
    owner,
    device,
    delegPeer,
    state,
    localDomain,
    ownerDomain,
    receivedDir,
    hostDeviceLink,
    entry,
    openWindow,
    start,
    notifyBoundary,
    grantDelegation,
    grantOnHandle,
    probeDelegatedLink,
    runOwnedGuestTurn,
    invokeDirectInsights,
    readContextWindowCatalog: (targetShareId = receivedShareId) =>
      receivedDir.readRemoteContextWindowCatalog(hostDeviceLink, `share:${targetShareId}`),
    dirTrusted,
    closeCounts: () => ({ service: serviceCloseCalls, writer: writerCloseCalls }),
    fakeMaker,
  };
}

async function setupEnvironment(context: TestContext) {
  const t = lifoCleanup(context);
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  const priorEndpoints = process.env.CINDY_HOST_ENDPOINT_DIR;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    if (priorEndpoints === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = priorEndpoints;
  });

  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'd8-share-entry-joint-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  process.env.CINDY_HOST_ENDPOINT_DIR = profile;
  for (const [name, api] of [
    ['endpoint.global.json', PARITY_ENDPOINT],
    ['endpoint.json', 'https://link.cn.fixture.invalid'],
  ] as const) {
    fs.writeFileSync(
      path.join(profile, name),
      JSON.stringify({ authApiBaseUrl: 'https://account.invalid', deviceLinkApiBaseUrl: api }),
    );
  }

  configureUserDataDir(profile);
  configureAppDataDir(profile);
  configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });
  t.after(() => {
    configureProviderShareApprovalWindows(null);
    configureProviderShareGuestPrefs({ resolvePath: null });
  });

  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  assert.ok(occupancy.admission);
  t.after(() => occupancy.release());

  const relay = await startUnifiedRelay(t);
  const ownerPeerA = await startReceivedOwnerPeer(t, relay.url, PEER_RECV_A, REMOTE_HOST_A, 77);
  const ownerPeerB = await startReceivedOwnerPeer(t, relay.url, PEER_RECV_B, REMOTE_HOST_B, 88);

  const serverState = {
    receivedByOwner: new Map<string, ProviderShareReceived[]>(),
    ownedByOwner: new Map<string, ProviderShareOwned[]>(),
  };

  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit = {}, check?: () => void) => {
    check?.();
    const target = String(url);
    const authHeader = new Headers(init.headers).get('authorization') ?? '';
    const tokenOwner = /synthetic-token:(.+)$/.exec(authHeader)?.[1] ?? '';
    if (target.startsWith(BASE)) {
      const route = target.slice(BASE.length);
      if (route === '/received') {
        return Response.json({ shares: serverState.receivedByOwner.get(tokenOwner) ?? [] });
      }
      if (route === '') {
        return Response.json({ shares: serverState.ownedByOwner.get(tokenOwner) ?? [] });
      }
      return Response.json({});
    }
    if (target.startsWith('https://link.cn.fixture.invalid')) {
      return Response.json({
        shares: [],
        credential: null,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        directoryReadSupported: true,
      });
    }
    if (target.endsWith('/api/me/identity-card') || target.endsWith('/identity-card')) {
      return Response.json({ card: 'synthetic-card' });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  });

  const dbClients: Array<{ db: Database.Database; client: ReturnType<typeof createDbClientForHandle> }> = [];
  let activeDbClient: ReturnType<typeof createDbClientForHandle> | null = null;
  t.after(() => {
    activeDbClient = null;
    for (const item of dbClients) {
      clearCurrentDbClient(item.client);
      item.db.close();
    }
  });
  t.after(() => {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    commitVolatileAppSession('signed-out', null, true);
  });

  async function activateOwner(owner: string) {
    if (activeDbClient) {
      clearCurrentDbClient(activeDbClient);
      activeDbClient = null;
    }
    configureHostOwner({ userDataDir: profile, ownerId: owner });
    commitVolatileAppSession('cloud', owner, true);
    const settings = createDeviceLinkSettingsStore({
      getUserDataDir: () => profile,
      getRemoteControlAccount: getRemoteControlAccountForSession,
      ...createAvailabilityPolicy(async () => {}),
      preserveUnreadable: false,
    });
    const db = new Database(path.join(profile, `joint-${owner}.sqlite`));
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    dbClients.push({ db, client });
    await settings.writeDeviceLinkSetting('agentNetEnabled', false);
    await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
    setCurrentDbClient(client, owner);
    activeDbClient = client;
    return { db, client };
  }

  return { t, profile, lease: occupancy.admission, relay, ownerPeerA, ownerPeerB, serverState, activateOwner };
}

test('share command entry connects end-to-end through received directory, share session, and real owner delegation lease', { timeout: 60_000 }, async context => {
  const env = await setupEnvironment(context);
  const owner = 'joint-owner-baseline';
  await env.activateOwner(owner);
  const node = await createJointNode(env.t, {
    profile: env.profile,
    lease: env.lease,
    relay: env.relay,
    owner,
    device: 'joint-dev-1',
    inboundDevice: 'joint-inbound-1',
    normalDevice: 'joint-normal-1',
    passportId: 'passport-joint-1',
    ownedShareId: SHARE_OWNED_A,
    receivedShareId: SHARE_RECEIVED_A,
    receivedHostDeviceId: REMOTE_HOST_A,
    delegShareId: SHARE_DELEG_A,
    delegGuestDeviceId: DELEG_GUEST_DEVICE_A,
    serverState: env.serverState,
    autoStart: false,
  });

  const win = await node.openWindow();
  assert.equal((await command(win, 'received')).code, 'PRECONDITION_FAILED');
  assert.equal((await command(win, 'insights', { shareId: SHARE_RECEIVED_A, includeUsage: false })).code, 'PRECONDITION_FAILED');
  assert.equal((await command(win, 'set-visibility', { providerId: PROVIDER, visibility: { quota: false } })).code, 'PRECONDITION_FAILED');
  assert.equal((await exportRoster(win)).code, 'PRECONDITION_FAILED');
  assert.equal(node.receivedDir.active(), false);
  assert.equal(node.receivedDir.shareSession(), null);
  assert.equal(node.ownerDomain.currentDelegation(), null);
  assert.equal(env.ownerPeerA.linkOpens.length, 0);
  assert.equal(env.ownerPeerA.invokes.length, 0);

  await node.start();
  assert.equal(node.receivedDir.active(), true);
  assert.ok(node.receivedDir.shareSession());

  const recvReply = await command(win, 'received');
  assert.equal(recvReply.ok, true, JSON.stringify(recvReply));
  assert.deepEqual((recvReply.result as Array<{ shareId: string }>).map(s => s.shareId), [SHARE_RECEIVED_A]);

  if (node.dirTrusted) {
    const insightsReply = await command(win, 'insights', { shareId: SHARE_RECEIVED_A, includeUsage: false });
    assert.equal(insightsReply.ok, true, JSON.stringify(insightsReply));
    const quota = (insightsReply.result as ProviderShareInsights).quota?.accounts?.[0]?.windows?.[0]?.remainingPercent;
    assert.equal(quota, 77);
    assert.ok(env.ownerPeerA.linkOpens.length >= 1);
    assert.ok(env.ownerPeerA.invokes.some(inv => inv.channel === PROVIDER_SHARE_INSIGHTS_CHANNEL));

    const ctxCatalog = await node.readContextWindowCatalog(SHARE_RECEIVED_A);
    assert.equal(ctxCatalog.views[0]?.models['claude-code']?.[0]?.contextWindowMax, 1_000_000);
    const dirReply = await readDirectory(win);
    assert.equal(dirReply.ok, true, JSON.stringify(dirReply));
    const dirSnapshot = dirReply.result as { ready: boolean; shares: Array<{ shareId: string; status: string }> };
    assert.equal(dirSnapshot.ready, true, JSON.stringify(dirSnapshot));
    assert.ok(dirSnapshot.shares.some(s => s.shareId === SHARE_RECEIVED_A && s.status === 'active'));
  }

  const visReply = await command(win, 'set-visibility', { providerId: PROVIDER, visibility: { quota: false } });
  assert.equal(visReply.ok, true, JSON.stringify(visReply));
  assert.equal((visReply.result as { revision: number }).revision, 1);

  const noteReply = await command(win, 'set-member-note', { memberId: MEMBER_OWNED, note: 'e2e-baseline' });
  assert.equal(noteReply.ok, true, JSON.stringify(noteReply));
  const rosterReply = await exportRoster(win);
  assert.equal(rosterReply.ok, true, JSON.stringify(rosterReply));
  assert.deepEqual(
    (rosterReply.result as { rows: Array<{ memberId: string; note: string }> }).rows.map(r => [r.memberId, r.note]),
    [[MEMBER_OWNED, 'e2e-baseline']],
  );

  const deleg = await node.grantDelegation('joint-session-1');
  const ports = node.ownerDomain.inbound.dispatchDelegationPorts;
  assert.equal(deleg.signal.aborted, false);
  assert.equal(ports.delegatedProviderShareGuestAccess(node.delegPeer)?.shareId, SHARE_DELEG_A);
  assert.equal(ports.delegatedProviderShareLeases().length, 1);
  assert.equal(ports.locallyProvenProviderShareDelegation(node.delegPeer), true);
  assert.ok(deleg.port.taskAccess(node.delegPeer, 'joint-session-1'));
  assert.equal(await node.probeDelegatedLink(), true);
  const turn = await node.runOwnedGuestTurn('joint-session-1');
  assert.equal(turn.ok, true, JSON.stringify(turn));
});

test('external entry refuses old directory and old lease during failed handover rollback, and resumes full read/write after successful handover', { timeout: 60_000 }, async context => {
  const env = await setupEnvironment(context);
  const owner = 'joint-owner-handover';
  await env.activateOwner(owner);
  const node = await createJointNode(env.t, {
    profile: env.profile,
    lease: env.lease,
    relay: env.relay,
    owner,
    device: 'joint-dev-ho',
    inboundDevice: 'joint-inbound-ho',
    normalDevice: 'joint-normal-ho',
    passportId: 'passport-joint-ho',
    ownedShareId: SHARE_OWNED_A,
    receivedShareId: SHARE_RECEIVED_A,
    receivedHostDeviceId: REMOTE_HOST_A,
    delegShareId: SHARE_DELEG_A,
    delegGuestDeviceId: DELEG_GUEST_DEVICE_A,
    serverState: env.serverState,
  });

  const win = await node.openWindow();
  assert.equal((await command(win, 'set-visibility', { providerId: PROVIDER, visibility: { quota: false } })).ok, true);
  assert.equal((await command(win, 'set-member-note', { memberId: MEMBER_OWNED, note: 'gen1-note' })).ok, true);
  if (node.dirTrusted) {
    const firstInsights = await command(win, 'insights', { shareId: SHARE_RECEIVED_A, includeUsage: false });
    assert.equal(firstInsights.ok, true, JSON.stringify(firstInsights));
  }

  const active1 = node.ownerDomain.service.current();
  const session1 = node.localDomain.session();
  const capturedDir1 = node.receivedDir.shareSession();
  assert.ok(active1);
  assert.ok(session1);
  assert.ok(capturedDir1);
  const deleg1 = await node.grantDelegation('ho-session-1');
  const ports = node.ownerDomain.inbound.dispatchDelegationPorts;
  assert.equal(ports.delegatedProviderShareLeases().length, 1);
  assert.equal(await node.probeDelegatedLink(), true);
  const gen1Turn = await node.runOwnedGuestTurn('ho-session-1');
  assert.equal(gen1Turn.ok, true, JSON.stringify(gen1Turn));

  const notePause = latch(env.t);
  node.state.beforeMemberNoteWrite = notePause.pass;
  const inflightNote = command(win, 'set-member-note', { memberId: MEMBER_OWNED, note: 'must-not-land-during-rollback' });
  await notePause.reached;
  node.state.beforeMemberNoteWrite = null;

  const confirmPause = latch(env.t);
  const failedHandover = node.ownerDomain.handover({
    async confirmRetired() {
      await confirmPause.pass();
      return false;
    },
  });
  notePause.release();
  await confirmPause.reached;

  const inflightNoteReply = await inflightNote;
  assert.equal(inflightNoteReply.ok, false, JSON.stringify(inflightNoteReply));

  const peerInvokesBeforeBlocked = env.ownerPeerA.invokes.length;
  for (const [action, args] of [
    ['received', {}],
    ['insights', { shareId: SHARE_RECEIVED_A, includeUsage: false }],
    ['set-visibility', { providerId: PROVIDER, visibility: { usage: true } }],
    ['set-member-note', { memberId: MEMBER_OWNED, note: 'blocked-during-handover' }],
  ] as const) {
    const reply = await command(win, action, { ...args });
    assert.equal(reply.ok, false, `during handover: ${action}`);
    assert.equal(reply.code, 'PRECONDITION_FAILED', `during handover code: ${action}`);
  }
  assert.equal((await exportRoster(win)).code, 'PRECONDITION_FAILED');
  assert.equal(node.receivedDir.active(), false);
  assert.equal(node.receivedDir.shareSession(), null);
  assert.equal(capturedDir1.authority.current(), false);
  assert.equal(capturedDir1.access.receivedShares(), null);
  assert.throws(() => capturedDir1.ownerStamp());
  assert.equal(node.ownerDomain.currentDelegation(), null);
  assert.equal(deleg1.signal.aborted, true);
  assert.equal(deleg1.port.guestAccess(node.delegPeer), null);
  assert.deepEqual(deleg1.port.leases(), []);
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  assert.equal(ports.delegatedProviderShareGuestAccess(node.delegPeer), null);
  await assert.rejects(() => node.grantOnHandle(deleg1, 'ho-stale-during'));
  assert.equal((await node.runOwnedGuestTurn('ho-session-blocked')).ok, false);
  await assert.rejects(() => node.invokeDirectInsights(SHARE_RECEIVED_A), /PERMISSION_DENIED|PRECONDITION_FAILED|UNAVAILABLE/);
  assert.equal(env.ownerPeerA.invokes.length, peerInvokesBeforeBlocked);

  confirmPause.release();
  assert.equal(await failedHandover, false);
  assert.equal(node.ownerDomain.service.writer.state().phase, 'blocked');
  assert.equal(node.ownerDomain.service.current(), undefined);
  assert.equal(node.localDomain.session(), null);

  for (const [action, args] of [
    ['received', {}],
    ['insights', { shareId: SHARE_RECEIVED_A, includeUsage: false }],
    ['set-visibility', { providerId: PROVIDER, visibility: { usage: true } }],
    ['set-member-note', { memberId: MEMBER_OWNED, note: 'blocked-after-rollback' }],
  ] as const) {
    const reply = await command(win, action, { ...args });
    assert.equal(reply.ok, false, `after rollback: ${action}`);
    assert.equal(reply.code, 'PRECONDITION_FAILED', `after rollback code: ${action}`);
  }
  assert.equal((await exportRoster(win)).code, 'PRECONDITION_FAILED');
  assert.equal(node.receivedDir.active(), false);
  assert.equal(node.receivedDir.shareSession(), null);
  assert.equal(capturedDir1.authority.current(), false);
  assert.equal(node.ownerDomain.currentDelegation(), null);
  assert.equal(deleg1.signal.aborted, true);
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  await assert.rejects(() => node.grantOnHandle(deleg1, 'ho-stale-after-rollback'));
  assert.equal(await node.probeDelegatedLink(), false);
  assert.equal((await node.runOwnedGuestTurn('ho-session-post-rollback')).ok, false);
  await assert.rejects(() => node.invokeDirectInsights(SHARE_RECEIVED_A), /PERMISSION_DENIED|PRECONDITION_FAILED|UNAVAILABLE/);
  assert.equal(env.ownerPeerA.invokes.length, peerInvokesBeforeBlocked);

  assert.equal(await node.ownerDomain.handover({
    confirmRetired() { throw new Error('confirm exploded'); },
  }), false);
  assert.equal(node.ownerDomain.service.writer.state().phase, 'blocked');
  assert.equal((await command(win, 'received')).code, 'PRECONDITION_FAILED');

  env.ownerPeerA.setPercent(83);
  assert.equal(await node.ownerDomain.handover({ confirmRetired: () => true }), true);
  await until(
    () => node.localDomain.session()?.access.receivedShares()?.state() === 'confirmed'
      && node.ownerDomain.service.current()?.reconciled() === true,
    'gen2 confirmed after handover',
  );
  const active2 = node.ownerDomain.service.current();
  const session2 = node.localDomain.session();
  assert.ok(active2 && active2 !== active1);
  assert.ok(session2 && session2 !== session1);
  assert.equal(capturedDir1.authority.current(), false);
  assert.equal(deleg1.signal.aborted, true);
  assert.equal(deleg1.port.guestAccess(node.delegPeer), null);

  assert.equal(node.receivedDir.active(), true);
  assert.equal((await command(win, 'received')).ok, true);
  if (node.dirTrusted) {
    const gen2Insights = await command(win, 'insights', { shareId: SHARE_RECEIVED_A, includeUsage: false });
    assert.equal(gen2Insights.ok, true, JSON.stringify(gen2Insights));
    const percent = (gen2Insights.result as ProviderShareInsights).quota?.accounts?.[0]?.windows?.[0]?.remainingPercent;
    assert.equal(percent, 83);
    const catalogAfter = await node.readContextWindowCatalog(SHARE_RECEIVED_A);
    assert.equal(catalogAfter.views[0]?.models['claude-code']?.[0]?.contextWindowMax, 1_000_000);
    const dirAfter = await readDirectory(win);
    assert.equal(dirAfter.ok, true, JSON.stringify(dirAfter));
    assert.equal((dirAfter.result as { ready: boolean }).ready, true);
  }

  const vis2 = await command(win, 'set-visibility', { providerId: PROVIDER, visibility: { usage: true } });
  assert.equal(vis2.ok, true, JSON.stringify(vis2));
  assert.equal((vis2.result as { revision: number }).revision, 2);
  const readVis = await command(win, 'get-visibility', { providerId: PROVIDER });
  assert.equal(readVis.ok, true, JSON.stringify(readVis));
  assert.equal((readVis.result as { usage: boolean; revision: number }).usage, true);

  assert.equal((await command(win, 'set-member-note', { memberId: MEMBER_OWNED, note: 'gen2-note' })).ok, true);
  const roster2 = await exportRoster(win);
  assert.equal(roster2.ok, true, JSON.stringify(roster2));
  assert.deepEqual(
    (roster2.result as { rows: Array<{ memberId: string; note: string }> }).rows.map(r => [r.memberId, r.note]),
    [[MEMBER_OWNED, 'gen2-note']],
  );

  const deleg2 = await node.grantDelegation('ho-session-2');
  assert.notEqual(deleg2, deleg1);
  assert.equal(deleg2.signal.aborted, false);
  assert.equal(ports.delegatedProviderShareLeases().length, 1);
  assert.equal(await node.probeDelegatedLink(), true);
  await assert.rejects(() => node.grantOnHandle(deleg1, 'ho-stale-after-gen2'));
  const gen2Turn = await node.runOwnedGuestTurn('ho-session-2');
  assert.equal(gen2Turn.ok, true, JSON.stringify(gen2Turn));
});

test('external entry rejects old owner directory and lease across owner switch A -> B, while owner B reads and writes cleanly', { timeout: 60_000 }, async context => {
  const env = await setupEnvironment(context);
  const ownerA = 'joint-switch-owner-a';
  const ownerB = 'joint-switch-owner-b';
  await env.activateOwner(ownerA);

  const nodeA = await createJointNode(env.t, {
    profile: env.profile,
    lease: env.lease,
    relay: env.relay,
    owner: ownerA,
    device: 'joint-dev-a',
    inboundDevice: 'joint-inbound-a',
    normalDevice: 'joint-normal-a',
    passportId: 'passport-a',
    ownedShareId: SHARE_OWNED_A,
    receivedShareId: SHARE_RECEIVED_A,
    receivedHostDeviceId: REMOTE_HOST_A,
    delegShareId: SHARE_DELEG_A,
    delegGuestDeviceId: DELEG_GUEST_DEVICE_A,
    serverState: env.serverState,
  });

  const winA = await nodeA.openWindow();
  assert.equal((await command(winA, 'set-visibility', { providerId: PROVIDER, visibility: { quota: false } })).ok, true);
  assert.equal((await command(winA, 'set-member-note', { memberId: MEMBER_OWNED, note: 'owner-a-note' })).ok, true);
  if (nodeA.dirTrusted) {
    const aInsights = await command(winA, 'insights', { shareId: SHARE_RECEIVED_A, includeUsage: false });
    assert.equal(aInsights.ok, true, JSON.stringify(aInsights));
  }
  const capturedDirA = nodeA.receivedDir.shareSession();
  assert.ok(capturedDirA);
  const delegA = await nodeA.grantDelegation('switch-a-1');
  assert.equal(nodeA.ownerDomain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);
  assert.equal(await nodeA.probeDelegatedLink(), true);
  assert.equal((await nodeA.runOwnedGuestTurn('switch-a-1')).ok, true);
  const ownerANotesFile = ownerScopedUserDataPath('provider-share-member-notes.json');
  const ownerANotesBeforeSwitch = fs.readFileSync(ownerANotesFile, 'utf8');

  const notePauseA = latch(env.t);
  nodeA.state.beforeMemberNoteWrite = notePauseA.pass;
  const inflightA = command(winA, 'set-member-note', { memberId: MEMBER_OWNED, note: 'owner-a-stale-write' });
  await notePauseA.reached;
  nodeA.state.beforeMemberNoteWrite = null;

  await env.activateOwner(ownerB);
  nodeA.notifyBoundary();
  notePauseA.release();
  await nodeA.ownerDomain.syncGeneration();
  assert.equal((await inflightA).ok, false);

  const peerAInvokesAfterSwitch = env.ownerPeerA.invokes.length;
  for (const [action, args] of [
    ['received', {}],
    ['insights', { shareId: SHARE_RECEIVED_A, includeUsage: false }],
    ['set-visibility', { providerId: PROVIDER, visibility: { usage: true } }],
    ['get-visibility', { providerId: PROVIDER }],
    ['get-run-limits', {}],
    ['set-member-note', { memberId: MEMBER_OWNED, note: 'owner-a-post-switch' }],
  ] as const) {
    const reply = await command(winA, action, { ...args });
    assert.equal(reply.ok, false, `old windowA after switch: ${action}`);
  }
  assert.equal((await exportRoster(winA)).ok, false);
  assert.equal((await readDirectory(winA)).ok, false);
  await assert.rejects(() => nodeA.invokeDirectInsights(SHARE_RECEIVED_A), /PERMISSION_DENIED|PRECONDITION_FAILED|UNAVAILABLE/);
  assert.equal(nodeA.receivedDir.active(), false);
  assert.equal(nodeA.receivedDir.shareSession(), null);
  assert.equal(capturedDirA.authority.current(), false);
  assert.equal(capturedDirA.access.receivedShares(), null);
  assert.throws(() => capturedDirA.ownerStamp());
  assert.equal(nodeA.ownerDomain.currentDelegation(), null);
  assert.equal(delegA.signal.aborted, true);
  assert.equal(delegA.port.guestAccess(nodeA.delegPeer), null);
  assert.deepEqual(nodeA.ownerDomain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases(), []);
  await assert.rejects(() => nodeA.grantOnHandle(delegA, 'switch-a-stale'));
  assert.equal(await nodeA.probeDelegatedLink(), false);
  assert.equal((await nodeA.runOwnedGuestTurn('switch-a-after')).ok, false);
  assert.equal(fs.readFileSync(ownerANotesFile, 'utf8'), ownerANotesBeforeSwitch);
  assert.equal(env.ownerPeerA.invokes.length, peerAInvokesAfterSwitch);

  const winBOnEntryA = await nodeA.openWindow();
  assert.equal((await command(winBOnEntryA, 'received')).code, 'PRECONDITION_FAILED');
  assert.equal((await command(winBOnEntryA, 'insights', { shareId: SHARE_RECEIVED_A, includeUsage: false })).code, 'PRECONDITION_FAILED');
  assert.equal((await exportRoster(winBOnEntryA)).code, 'PRECONDITION_FAILED');
  assert.equal(env.ownerPeerA.invokes.length, peerAInvokesAfterSwitch);

  const nodeB = await createJointNode(env.t, {
    profile: env.profile,
    lease: env.lease,
    relay: env.relay,
    owner: ownerB,
    device: 'joint-dev-b',
    inboundDevice: 'joint-inbound-b',
    normalDevice: 'joint-normal-b',
    passportId: 'passport-b',
    ownedShareId: SHARE_OWNED_B,
    receivedShareId: SHARE_RECEIVED_B,
    receivedHostDeviceId: REMOTE_HOST_B,
    delegShareId: SHARE_DELEG_B,
    delegGuestDeviceId: DELEG_GUEST_DEVICE_B,
    serverState: env.serverState,
  });

  const winB = await nodeB.openWindow();
  const recvB = await command(winB, 'received');
  assert.equal(recvB.ok, true, JSON.stringify(recvB));
  assert.deepEqual((recvB.result as Array<{ shareId: string }>).map(s => s.shareId), [SHARE_RECEIVED_B]);

  if (nodeB.dirTrusted) {
    const bInsights = await command(winB, 'insights', { shareId: SHARE_RECEIVED_B, includeUsage: false });
    assert.equal(bInsights.ok, true, JSON.stringify(bInsights));
    const percentB = (bInsights.result as ProviderShareInsights).quota?.accounts?.[0]?.windows?.[0]?.remainingPercent;
    assert.equal(percentB, 88);
    assert.equal((await command(winB, 'insights', { shareId: SHARE_RECEIVED_A, includeUsage: false })).ok, false);
    const dirB = await readDirectory(winB);
    assert.equal(dirB.ok, true, JSON.stringify(dirB));
    const dirBSnapshot = dirB.result as { ready: boolean; shares: Array<{ shareId: string; status: string }> };
    assert.equal(dirBSnapshot.ready, true, JSON.stringify(dirBSnapshot));
    assert.ok(dirBSnapshot.shares.some(s => s.shareId === SHARE_RECEIVED_B && s.status === 'active'));
    assert.equal(dirBSnapshot.shares.some(s => s.shareId === SHARE_RECEIVED_A), false);
    assert.equal(env.ownerPeerA.invokes.length, peerAInvokesAfterSwitch);
  }

  assert.equal((await command(winB, 'set-visibility', { providerId: PROVIDER, visibility: { usage: true } })).ok, true);
  assert.equal((await command(winB, 'set-member-note', { memberId: MEMBER_OWNED, note: 'owner-b-note' })).ok, true);
  const rosterB = await exportRoster(winB);
  assert.equal(rosterB.ok, true, JSON.stringify(rosterB));
  assert.deepEqual(
    (rosterB.result as { rows: Array<{ memberId: string; note: string }> }).rows.map(r => [r.memberId, r.note]),
    [[MEMBER_OWNED, 'owner-b-note']],
  );
  assert.equal(fs.readFileSync(ownerANotesFile, 'utf8'), ownerANotesBeforeSwitch);

  const delegB = await nodeB.grantDelegation('switch-b-1');
  assert.equal(delegB.signal.aborted, false);
  assert.equal(nodeB.ownerDomain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);
  assert.equal(await nodeB.probeDelegatedLink(), true);
  assert.equal((await nodeB.runOwnedGuestTurn('switch-b-1')).ok, true);
  assert.equal(delegA.signal.aborted, true);
  assert.equal((await nodeA.runOwnedGuestTurn('switch-a-still-dead')).ok, false);
});

test('external entry, received directory, and delegation lease all fail closed during and after close with single-drain', { timeout: 60_000 }, async context => {
  const env = await setupEnvironment(context);
  const owner = 'joint-owner-close';
  await env.activateOwner(owner);

  const node = await createJointNode(env.t, {
    profile: env.profile,
    lease: env.lease,
    relay: env.relay,
    owner,
    device: 'joint-dev-close',
    inboundDevice: 'joint-inbound-close',
    normalDevice: 'joint-normal-close',
    passportId: 'passport-close',
    ownedShareId: SHARE_OWNED_A,
    receivedShareId: SHARE_RECEIVED_A,
    receivedHostDeviceId: REMOTE_HOST_A,
    delegShareId: SHARE_DELEG_A,
    delegGuestDeviceId: DELEG_GUEST_DEVICE_A,
    serverState: env.serverState,
  });

  const win = await node.openWindow();
  assert.equal((await command(win, 'set-visibility', { providerId: PROVIDER, visibility: { quota: false } })).ok, true);
  assert.equal((await command(win, 'set-member-note', { memberId: MEMBER_OWNED, note: 'before-close' })).ok, true);
  const capturedDir = node.receivedDir.shareSession();
  assert.ok(capturedDir);
  const deleg = await node.grantDelegation('close-session-1');
  assert.equal(node.ownerDomain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);
  assert.equal(await node.probeDelegatedLink(), true);
  assert.equal((await node.runOwnedGuestTurn('close-session-1')).ok, true);
  const notesFile = ownerScopedUserDataPath('provider-share-member-notes.json');
  const notesBeforeClose = fs.readFileSync(notesFile, 'utf8');

  const notePause = latch(env.t);
  node.state.beforeMemberNoteWrite = notePause.pass;
  const inflightWrite = command(win, 'set-member-note', { memberId: MEMBER_OWNED, note: 'must-not-write-on-close' });
  await notePause.reached;
  node.state.beforeMemberNoteWrite = null;

  let inflightInsights: ReturnType<typeof command> | null = null;
  const insightsPause = latch(env.t);
  if (node.dirTrusted) {
    env.ownerPeerA.setBeforeInsights(insightsPause.pass);
    inflightInsights = command(win, 'insights', { shareId: SHARE_RECEIVED_A, includeUsage: false });
    await insightsPause.reached;
    env.ownerPeerA.setBeforeInsights(null);
  }

  node.entry.close();
  node.hostDeviceLink.stop();
  node.receivedDir.close();
  const closing = Promise.all([node.ownerDomain.close(), node.ownerDomain.close()]);
  notePause.release();
  insightsPause.release();

  const [closeA, closeB] = await closing;
  assert.equal(closeA.ok, true);
  assert.equal(closeB.ok, true);
  assert.equal((await inflightWrite).ok, false);
  if (inflightInsights) assert.equal((await inflightInsights).ok, false);

  const peerInvokesAfterClose = env.ownerPeerA.invokes.length;
  for (const [action, args] of [
    ['received', {}],
    ['insights', { shareId: SHARE_RECEIVED_A, includeUsage: false }],
    ['set-visibility', { providerId: PROVIDER, visibility: { usage: true } }],
    ['get-visibility', { providerId: PROVIDER }],
    ['get-run-limits', {}],
    ['set-member-note', { memberId: MEMBER_OWNED, note: 'after-close' }],
  ] as const) {
    const reply = await command(win, action, { ...args });
    assert.equal(reply.ok, false, `after close: ${action}`);
    assert.equal(reply.code, 'PRECONDITION_FAILED', `after close code: ${action}`);
  }
  assert.equal((await exportRoster(win)).code, 'PRECONDITION_FAILED');
  assert.equal(node.receivedDir.active(), false);
  assert.equal(node.receivedDir.shareSession(), null);
  assert.equal(capturedDir.authority.current(), false);
  assert.equal(capturedDir.access.receivedShares(), null);
  assert.throws(() => capturedDir.ownerStamp());
  await assert.rejects(() => node.readContextWindowCatalog(SHARE_RECEIVED_A), /SHARE_CATALOG_UNAVAILABLE|PERMISSION_DENIED/);
  await assert.rejects(() => node.invokeDirectInsights(SHARE_RECEIVED_A), /PERMISSION_DENIED|PRECONDITION_FAILED|UNAVAILABLE/);
  assert.equal((await readDirectory(win)).ok, false);
  assert.equal(node.ownerDomain.currentDelegation(), null);
  assert.equal(deleg.signal.aborted, true);
  assert.equal(deleg.port.guestAccess(node.delegPeer), null);
  assert.deepEqual(deleg.port.leases(), []);
  assert.deepEqual(node.ownerDomain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases(), []);
  await assert.rejects(() => node.grantOnHandle(deleg, 'close-stale'));
  assert.equal(await node.probeDelegatedLink(), false);
  assert.equal((await node.runOwnedGuestTurn('close-session-after')).ok, false);
  assert.equal(fs.readFileSync(notesFile, 'utf8'), notesBeforeClose);
  assert.equal(env.ownerPeerA.invokes.length, peerInvokesAfterClose);
  assert.deepEqual(node.closeCounts(), { service: 1, writer: 1 });

  assert.equal(await node.ownerDomain.start(), false);
  assert.equal(node.receivedDir.active(), false);
  assert.equal(node.ownerDomain.currentDelegation(), null);
  assert.equal((await command(win, 'received')).code, 'PRECONDITION_FAILED');
});
