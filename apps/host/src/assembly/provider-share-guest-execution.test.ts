import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL,
  parseProviderSharePeer,
  providerShareHostPeer,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkOpenPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';
import Database from 'better-sqlite3';
import {
  Maker,
  MakerMemoryManager,
  USER_MEMORY_SCOPE_KEY,
  type AgentEvent,
  type AgentSessionHandle,
  type Logger,
  type PiExtraSpawnConfigContext,
  type UserMessage,
} from '@cindy/maker-core';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { beginAppSessionBoundary, commitVolatileAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import type { CrossRegion, CrossRegionMarkerFs } from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import {
  getPersistedInputClientIds,
  hasPendingStartupQueueError,
  listResumableQueuedSessionIds,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import type { ProviderGroupPickResult } from '../../../desktop/src/main/provider-group/router.js';
import { createRemoteAgentHost, type HostedStartInput } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  providerGroupMemberKey,
  type ProviderGroupMember,
} from '../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupShareAdmission } from '../agent/wave4/providerGroup/shareHandoffCore.js';
import { createHostCrossRegionLiveCore } from '../agent/wave4/providerShareCrossRegionLiveCore.js';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { createHostAgentHandoffPending } from '../agent/handoff-pending.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostRuntimeSelection, hostRuntimeSelectionQueueHooks } from '../agent/runtime-selection.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostAttachments } from '../attachments.js';
import { createHostMessageStore } from '../message-store.js';
import { createHostDeviceLink } from '../device-link.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { LOCAL, owner as FIXTURE_OWNER, providerGroupFixture } from '../test-support/provider-group-fixture.js';
import { waitFor } from '../test-support/share-guest-outbound-owner.js';
import { createHostSharedModelGroupPort, createHostSharedModelTasks, withPlacesReturned } from './shared-model-tasks.js';
import {
  createHostShareGuestExecution,
  HOST_SHARE_GUEST_EXECUTION_NOTES,
  type GuestExecutionSession,
} from './provider-share-guest-execution.js';

const SAME_SHARE = 'share-same-1';
const CROSS_SHARE = 'share-cross-1';
const SAME_OWNER_DEV = 'owner-same-pc';
const SAME_EXEC_DEV = 'exec-same-pc';
const CROSS_OWNER_DEV = 'owner-cross-pc';
const CROSS_EXEC_DEV = 'exec-cross-pc';
const CROSS_CRED = 'C'.repeat(43);
const PROVIDER_ID = 'anthropic-shared';
const MODEL = 'claude-opus';
const SESSION_ID = 's-local';
const LEASE_MS = 30 * 60_000;

function diskMarkerFs(): CrossRegionMarkerFs {
  return {
    readText: file => {
      try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
    },
    mkdirp: async dir => { await fsPromises.mkdir(dir, { recursive: true }); },
    writeFile: async (file, text) => { await fsPromises.writeFile(file, text, 'utf8'); },
    rename: async (from, to) => { await fsPromises.rename(from, to); },
    remove: async file => { await fsPromises.rm(file, { force: true }); },
  };
}

function eventQueue() {
  const items: AgentEvent[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  return {
    push(event: AgentEvent) { items.push(event); wake?.(); wake = null; },
    end() { ended = true; wake?.(); wake = null; },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) { yield items.shift()!; continue; }
        if (ended) return;
        await new Promise<void>(resolve => { wake = resolve; });
      }
    },
  };
}

function shareMember(shareId: string): ProviderGroupMember {
  const agentDeviceId = `share:${shareId}`;
  return {
    ...LOCAL,
    key: providerGroupMemberKey(agentDeviceId, PROVIDER_ID),
    kind: 'share',
    agentDeviceId,
    providerId: PROVIDER_ID,
  } as unknown as ProviderGroupMember;
}

function makeReceived(shareId: string, hostDeviceId: string, region: 'cn' | 'global'): ProviderShareReceived {
  return {
    shareId,
    memberId: `member-${shareId}`,
    owner: { displayName: `Owner ${region}`, avatarUrl: null, region },
    providerId: PROVIDER_ID,
    providerLabel: 'Anthropic Shared',
    hostDeviceId,
    deviceName: hostDeviceId,
    hostOnline: true,
    hostCapable: true,
    status: 'active',
  };
}

async function collectTurn(handle: AgentSessionHandle, text: string): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  const done = (async () => {
    for await (const event of handle.events()) {
      seen.push(event);
      if (event.type === 'done' || (event.type === 'error' && (event.data as { isTerminal?: boolean })?.isTerminal)) {
        break;
      }
    }
  })();
  await handle.send({ type: 'user', content: text });
  await done;
  return seen;
}

interface HostedRegionLedger {
  allocations: Array<{ sessionId: string; preferredExecutorDeviceId?: string }>;
  releases: Array<{ sessionId: string; generation: string }>;
  releaseReply: Promise<void> | null;
  allocateReply: Promise<void> | null;
  sends: string[];
  opens: Array<string | null>;
  onOpen: ((resume: string | null) => void) | null;
  failNextSend: boolean;
  failFreshOpens: number;
  freshOpenGate: Promise<void> | null;
  aborts: number;
  closed: number;
  failAllocate: boolean;
  holdNextSend: boolean;
  releaseHeldSend: (() => void) | null;
  slots: Map<string, { latest: string; active: Array<{ generation: string; deviceId: string }> }>;
  locations: Map<string, string>;
}

function createHostedRemotePeer(
  t: ReturnType<typeof lifoCleanup>,
  options: {
    wsUrl: string;
    token: string;
    deviceId: string;
    ownerDeviceId: string;
    executorDeviceId: string;
    runsRoot: string;
    ledger: HostedRegionLedger;
  },
) {
  const { ledger, deviceId, ownerDeviceId, executorDeviceId } = options;
  const makeHost = (runsRoot: string) => createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const,
    isAgentAvailable: () => true,
    async startHosted(input: HostedStartInput) {
      const nativeId = input.options.resumeSessionId ?? `native-${deviceId}-${randomUUID()}`;
      const ev = eventQueue();
      let running = false;
      return {
        id: nativeId,
        agentKind: input.kind,
        model: input.options.model,
        async send(message: UserMessage) {
          const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
          ledger.sends.push(`${deviceId}:${text}`);
          if (ledger.failNextSend) {
            ledger.failNextSend = false;
            throw new Error('synthetic connection lost after the message left');
          }
          running = true;
          if (ledger.holdNextSend) {
            ledger.holdNextSend = false;
            await new Promise<void>(resolve => { ledger.releaseHeldSend = resolve; });
          }
          ev.push({ type: 'text', source: input.kind, data: { text: `echo:${deviceId}:${text}`, isFinal: true } });
          running = false;
          ev.push({ type: 'done', source: input.kind, data: {} });
        },
        async steer() {},
        async abort() { ledger.aborts++; ledger.releaseHeldSend?.(); },
        async close() { ledger.closed++; ledger.releaseHeldSend?.(); ev.end(); },
        events: () => ev,
        getUsageSnapshot: () => ({ tokenUsage: 10, contextTokens: 20, contextWindow: 1000, costUsd: 0 }),
        setInteractionResolver() {},
        isTurnRunning: () => running,
        async setPermissionMode() {},
        async setModel() {},
        async requiresModelSwitchRebuild() { return false; },
      } as AgentSessionHandle;
    },
    isControllerAuthorized: () => true,
    controllerTrust: () => 'guest',
    providerAccess: { resolve: async () => 'shared-provider', isAllowed: () => true },
    bindGuestProviderRoute: async () => ({ routeToken: 'route-token', modelIds: [MODEL], release: () => {} }),
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    directGuestExecution: {
      ownerScope: () => `scope-${ownerDeviceId}`,
      async locate(_controller: string, request: { sessionId: string }) {
        const found = ledger.locations.get(request.sessionId);
        return found ? { deviceId: found } : null;
      },
      async allocate(_controller: string, request: { sessionId: string; preferredExecutorDeviceId?: string }) {
        if (deviceId !== ownerDeviceId) throw new Error('[REMOTE_AGENT_INVALID] only owner allocates');
        ledger.allocations.push({
          sessionId: request.sessionId,
          ...(request.preferredExecutorDeviceId ? { preferredExecutorDeviceId: request.preferredExecutorDeviceId } : {}),
        });
        if (ledger.failAllocate) throw new Error('[REMOTE_AGENT_UNAVAILABLE] owner rejected allocate');
        const assigned = ledger.locations.get(request.sessionId) ?? executorDeviceId;
        ledger.locations.set(request.sessionId, assigned);
        const generation = randomUUID();
        const slot = ledger.slots.get(request.sessionId) ?? { latest: generation, active: [] };
        slot.active.push({ generation, deviceId: assigned });
        slot.latest = generation;
        ledger.slots.set(request.sessionId, slot);
        await ledger.allocateReply;
        return { deviceId: assigned, generation, leaseDurationMs: LEASE_MS };
      },
      status() {},
      async release(_controller: string, request: { sessionId: string; generation: string }) {
        ledger.releases.push({ sessionId: request.sessionId, generation: request.generation });
        await ledger.releaseReply;
        const slot = ledger.slots.get(request.sessionId);
        if (slot?.latest === request.generation) ledger.slots.delete(request.sessionId);
      },
      async switch() { return {}; },
      sessionAllowed: (_controller: string, sessionId: string) =>
        ledger.slots.get(sessionId)?.active.some(row => row.deviceId === deviceId) === true,
      sessionDelegated: () => false,
      usage() {},
      async delegate() { return false; },
      forget: () => false,
    } as never,
    runsRoot,
  });
  let host = makeHost(options.runsRoot);
  t.after(() => host.dispose());

  const client = new DeviceLinkClient({
    getWsUrl: () => options.wsUrl,
    getToken: async () => options.token,
    getHello: () => ({ deviceName: deviceId, platform: 'darwin', appVersion: 'fixture', remoteControlEnabled: true, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });

  client.onFrame(frame => {
    if (frame.kind === 'link-open') {
      const open = frame.payload as LinkOpenPayload;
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
    if (frame.kind === 'invoke') {
      const payload = frame.payload as InvokePayload;
      if (payload.channel !== REMOTE_AGENT_CHANNEL) {
        client.sendInvokeResult(frame.src!, frame.id!, {
          ok: false,
          error: { code: 'CHANNEL_NOT_ALLOWED', message: payload.channel },
        });
        return;
      }
      const req = payload.args?.[0];
      const open = req as { op?: string; payload?: { json?: { options?: { resumeSessionId?: string } } } };
      if (open.op === 'open') {
        const resume = open.payload?.json?.options?.resumeSessionId ?? null;
        ledger.opens.push(resume);
        ledger.onOpen?.(resume);
        if (resume === null && ledger.failFreshOpens > 0) {
          ledger.failFreshOpens--;
          void Promise.resolve(ledger.freshOpenGate).then(() => client.sendInvokeResult(frame.src!, frame.id!, { ok: false, error: {
            code: 'IPC_ERROR', message: '[DEVICE_OFFLINE] synthetic computer went offline while opening',
          } }));
          return;
        }
      }
      void host.handle(frame.src!, req).then(
        (result: unknown) => {
          try { client.sendInvokeResult(frame.src!, frame.id!, { ok: true, result } satisfies InvokeResultPayload); } catch {}
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          try {
            client.sendInvokeResult(frame.src!, frame.id!, { ok: false, error: { code: 'IPC_ERROR', message } });
          } catch {}
        },
      );
    }
  });

  t.after(() => client.stop());
  client.start();
  return {
    client,
    async loseRunRecords(runsRoot: string) {
      await host.dispose();
      host = makeHost(runsRoot);
    },
  };
}

async function startRegionRelay(
  t: ReturnType<typeof lifoCleanup>,
  options: {
    shareId: string;
    ownerDeviceId: string;
    executorDeviceId: string;
    guestAuthHeader: string;
    guestDeviceId: string;
  },
) {
  const ownerPeer = providerShareHostPeer(options.shareId, options.ownerDeviceId);
  const execPeer = providerShareHostPeer(options.shareId, options.executorDeviceId);
  const sockets = new Map<string, WebSocket>();
  const guestFrames: Envelope[] = [];
  let rejectGuestUpgrade = false;

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
  });

  wss.on('connection', (socket, request) => {
    const auth = request.headers.authorization ?? '';
    let id: string | null = null;
    if (auth === options.guestAuthHeader) {
      if (rejectGuestUpgrade) {
        socket.close(4401, 'revoked');
        return;
      }
      id = options.guestDeviceId;
    } else if (auth === `Bearer owner-${options.ownerDeviceId}`) {
      id = ownerPeer;
    } else if (auth === `Bearer exec-${options.executorDeviceId}`) {
      id = execPeer;
    }
    if (!id) {
      socket.close(1008);
      return;
    }
    sockets.set(id, socket);
    socket.on('close', () => {
      if (sockets.get(id!) === socket) sockets.delete(id!);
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
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst) {
        const scope = frame.providerShare as { shareId: string } | undefined;
        if (id === options.guestDeviceId) guestFrames.push(frame);
        if (scope) {
          const target = sockets.get(providerShareHostPeer(scope.shareId, frame.dst));
          if (target) {
            target.send(JSON.stringify({ ...frame, providerShare: undefined, src: id }));
          } else {
            socket.send(JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'relay-error',
              ...(frame.id ? { id: frame.id } : {}),
              payload: { code: 'DEVICE_OFFLINE', message: 'target device is offline', dst: frame.dst },
              providerShare: scope,
            }));
          }
        } else if (parseProviderSharePeer(id!)) {
          const parsed = parseProviderSharePeer(id!)!;
          sockets.get(frame.dst)?.send(JSON.stringify({
            ...frame,
            src: parsed.deviceId,
            providerShare: {
              shareId: parsed.shareId,
              target: { role: 'guest', memberId: `member-${parsed.shareId}` },
              source: { role: 'host' },
            },
          }));
        }
      }
    });
  });

  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  return {
    url,
    sockets,
    guestFrames,
    countGuestTraffic: () => guestFrames.filter(f => f.kind === 'link-open' || f.kind === 'invoke').length,
    dropGuest: (code?: number) => {
      const ws = sockets.get(options.guestDeviceId);
      if (!ws) return;
      if (code !== undefined) ws.close(code);
      else ws.terminate();
    },
    setRejectGuestUpgrade: (value: boolean) => { rejectGuestUpgrade = value; },
  };
}

function emptyLedger(): HostedRegionLedger {
  return {
    allocations: [],
    releases: [],
    releaseReply: null,
    allocateReply: null,
    sends: [],
    opens: [],
    onOpen: null,
    failNextSend: false,
    failFreshOpens: 0,
    freshOpenGate: null,
    aborts: 0,
    closed: 0,
    failAllocate: false,
    holdNextSend: false,
    releaseHeldSend: null,
    slots: new Map(),
    locations: new Map(),
  };
}

async function setupLoopbackWorld(
  input: TestContext,
  options: { withCrossRegion?: boolean } = {},
) {
  const t = lifoCleanup(input);
  const fixture = await providerGroupFixture(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-guest-exec-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  const profileDir = path.join(root, 'profile');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workDir, 'CLAUDE.md'), '# Guest Execution Fixture\n');

  const dbSnapshot = getCurrentDbClientSnapshot()!;
  dbSnapshot.client.drizzle.update(sessions).set({
    status: 'active',
    agentKind: 'cc',
    model: MODEL,
    workingDir: workDir,
    workspaceKind: 'project',
    agentDeviceId: null,
    remoteHostId: null,
    sdkSessionId: null,
  }).where(eq(sessions.id, SESSION_ID)).run();

  const sameLedger = emptyLedger();
  const crossLedger = emptyLedger();

  const sameRelay = await startRegionRelay(t, {
    shareId: SAME_SHARE,
    ownerDeviceId: SAME_OWNER_DEV,
    executorDeviceId: SAME_EXEC_DEV,
    guestAuthHeader: 'Bearer synthetic-guest-same',
    guestDeviceId: 'guest-host-dev',
  });
  const sameOwnerPeer = createHostedRemotePeer(t, {
    wsUrl: sameRelay.url,
    token: `owner-${SAME_OWNER_DEV}`,
    deviceId: SAME_OWNER_DEV,
    ownerDeviceId: SAME_OWNER_DEV,
    executorDeviceId: SAME_EXEC_DEV,
    runsRoot: path.join(root, 'runs', SAME_OWNER_DEV),
    ledger: sameLedger,
  });
  const sameExecPeer = createHostedRemotePeer(t, {
    wsUrl: sameRelay.url,
    token: `exec-${SAME_EXEC_DEV}`,
    deviceId: SAME_EXEC_DEV,
    ownerDeviceId: SAME_OWNER_DEV,
    executorDeviceId: SAME_EXEC_DEV,
    runsRoot: path.join(root, 'runs', SAME_EXEC_DEV),
    ledger: sameLedger,
  });
  await sameOwnerPeer.client.waitUntilOnline(5_000);
  await sameExecPeer.client.waitUntilOnline(5_000);

  const crossRelay = await startRegionRelay(t, {
    shareId: CROSS_SHARE,
    ownerDeviceId: CROSS_OWNER_DEV,
    executorDeviceId: CROSS_EXEC_DEV,
    guestAuthHeader: `ProviderShareGuest ${CROSS_CRED}`,
    guestDeviceId: 'guest-host-dev',
  });
  const crossOwnerPeer = createHostedRemotePeer(t, {
    wsUrl: crossRelay.url,
    token: `owner-${CROSS_OWNER_DEV}`,
    deviceId: CROSS_OWNER_DEV,
    ownerDeviceId: CROSS_OWNER_DEV,
    executorDeviceId: CROSS_EXEC_DEV,
    runsRoot: path.join(root, 'runs', CROSS_OWNER_DEV),
    ledger: crossLedger,
  });
  const crossExecPeer = createHostedRemotePeer(t, {
    wsUrl: crossRelay.url,
    token: `exec-${CROSS_EXEC_DEV}`,
    deviceId: CROSS_EXEC_DEV,
    ownerDeviceId: CROSS_OWNER_DEV,
    executorDeviceId: CROSS_EXEC_DEV,
    runsRoot: path.join(root, 'runs', CROSS_EXEC_DEV),
    ledger: crossLedger,
  });
  await crossOwnerPeer.client.waitUntilOnline(5_000);
  await crossExecPeer.client.waitUntilOnline(5_000);

  const state = {
    writable: true,
    held: false,
    holdGeneration: 1,
    realm: 'global' as 'cn' | 'global',
    runtimeKey: 'rt-1' as string | null,
    shares: [
      makeReceived(SAME_SHARE, SAME_OWNER_DEV, 'global'),
      makeReceived(CROSS_SHARE, CROSS_OWNER_DEV, 'cn'),
    ] as ProviderShareReceived[],
    accessEpoch: 1,
    crossPresent: options.withCrossRegion ?? true,
    bindings: new Map<string, { providerId: string; memberKey: string; at: number }>(),
    deviceStarterCalls: 0,
  };

  const boundaryListeners = new Set<() => void>();
  const runtimeListeners = new Set<() => void>();
  const receivedListeners = new Set<() => void>();
  const emitBoundary = () => { for (const listener of [...boundaryListeners]) listener(); };
  const emitRuntime = () => { for (const listener of [...runtimeListeners]) listener(); };
  const emitReceived = () => { for (const listener of [...receivedListeners]) listener(); };

  const deviceLink = createHostDeviceLink({
    profileHoldGeneration: () => state.holdGeneration,
    businessWriteHold: () => (state.held ? 'Synthetic profile hold' : null),
    authRealm: () => state.realm,
    receivedShareHost: (shareId: string) => {
      const row = state.shares.find(item => item.shareId === shareId && item.status === 'active');
      return row && row.owner.region === state.realm ? row.hostDeviceId : null;
    },
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => sameRelay.url,
    getToken: async () => 'synthetic-guest-same',
    canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => { throw new Error('unused'); },
    disableShareAvailability: async () => { throw new Error('unused'); },
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  let deviceLinkStopped = false;
  t.after(() => (deviceLinkStopped ? undefined : deviceLink.stop()));
  await deviceLink.setEnabled(true);
  await waitFor(() => deviceLink.state().status === 'online' && sameRelay.sockets.has('guest-host-dev'), 'same-region deviceLink online');

  let crossLive: ReturnType<typeof createHostCrossRegionLiveCore> | null = null;
  if (options.withCrossRegion !== false) {
    crossLive = createHostCrossRegionLiveCore({
      account: () => 'a'.repeat(64),
      epoch: () => 'ep-1',
      peerRegion: (): CrossRegion => 'cn',
      isWritable: () => state.writable && !state.held,
      assertWritable: () => {
        if (!state.writable || state.held) throw createIpcError('PRECONDITION_FAILED', 'held');
      },
      peerBase: async () => 'https://link.cn.fixture.invalid/',
      identityCard: async (_p, _n, before) => { before(); return 'identity-card'; },
      peerRequest: async () => ({
        shares: state.shares.filter(item => item.owner.region === 'cn'),
        credential: CROSS_CRED,
        expiresAt: new Date(Date.now() + 12 * 60 * 60_000).toISOString(),
        directoryReadSupported: true,
      }),
      device: () => ({ id: 'guest-host-dev', name: 'Guest Host', platform: 'darwin' }),
      appVersion: () => '1.0.0',
      sha256Hex: value => value,
      markerFile: () => path.join(profileDir, 'remote-agent', 'provider-share-regions.json'),
      markerFs: diskMarkerFs(),
      createWebSocket: (_url, headers) => new WebSocket(crossRelay.url, { headers }) as never,
    });
    t.after(() => crossLive?.guestCrossRegion.stop());
    crossLive.guestCrossRegion.start({ changed() {}, catalogChanged() {}, peerRestart() {} }, { userDataDir: profileDir });
    await waitFor(
      () => crossLive!.activeClientCount() > 0
        && crossLive!.hasShare(CROSS_SHARE)
        && crossRelay.sockets.has('guest-host-dev'),
      'cross-region live online',
    );
  }

  const shareSession: GuestExecutionSession = {
    access: {
      shareDirectory: () => ({
        captureShareGuestAccess(shareId: string) {
          const row = state.shares.find(item => item.shareId === shareId && item.status === 'active');
          if (!row) throw createIpcError('PERMISSION_DENIED', 'share revoked');
          const epoch = state.accessEpoch;
          return {
            shareId: row.shareId,
            memberId: row.memberId,
            hostDeviceId: row.hostDeviceId,
            accessEpoch: epoch,
            refusal: 0,
            revocation: { state: 'current' } as never,
            assertCurrent() {
              const current = state.shares.find(item => item.shareId === shareId && item.status === 'active');
              if (!current || state.accessEpoch !== epoch || current.hostDeviceId !== row.hostDeviceId) {
                throw createIpcError('PERMISSION_DENIED', 'share access revoked');
              }
            },
          };
        },
      }),
      receivedShares: () => ({ list: () => state.shares }),
      onReceivedChanged(listener) {
        receivedListeners.add(listener);
        return () => { receivedListeners.delete(listener); };
      },
    },
    lifecycle: {
      runtimeKey: () => state.runtimeKey,
      onRuntimeChanged(listener) {
        runtimeListeners.add(listener);
        return () => { runtimeListeners.delete(listener); };
      },
    },
  };

  let activeDeviceLink: typeof deviceLink | null = deviceLink;
  const execution = createHostShareGuestExecution({
    writable: () => state.writable,
    held: () => state.held,
    holdGeneration: () => state.holdGeneration,
    realm: () => state.realm,
    session: () => (state.runtimeKey ? shareSession : null),
    deviceLink: () => activeDeviceLink,
    crossRegion: () => (state.crossPresent && crossLive ? { live: crossLive } : null),
    changes: [
      listener => {
        boundaryListeners.add(listener);
        return () => { boundaryListeners.delete(listener); };
      },
      listener => deviceLink.relay.onChanged(listener),
    ],
    deviceStarter: async input => {
      state.deviceStarterCalls++;
      const ev = eventQueue();
      return {
        id: `device-${input.deviceId}`,
        agentKind: input.agentKind,
        model: input.options.model,
        async send() { ev.push({ type: 'done', source: 'claude-code', data: {} }); },
        async steer() {},
        async abort() {},
        async close() { ev.end(); },
        events: () => ev,
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver() {},
      };
    },
    readProviderGroupBinding: id => state.bindings.get(id) ?? null,
    rgPath: () => path.join(workDir, 'rg'),
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  });
  t.after(() => execution.dispose());

  const admit = (shareId: string, sessionId = SESSION_ID, handoff: Pick<typeof execution.handoff, 'admit'> = execution.handoff) => handoff.admit(
    { kind: 'member', member: shareMember(shareId), resolved: [] } as unknown as Extract<ProviderGroupPickResult, { kind: 'member' }>,
    { sessionId, agentKind: 'cc', model: MODEL, exclude: new Set(), controller: null },
  );

  const admitShare = (shareId: string, sessionId = SESSION_ID, handoff?: Pick<typeof execution.handoff, 'admit'>) => {
    const admission = admit(shareId, sessionId, handoff);
    assert.equal(admission.kind, 'share');
    return admission as Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
  };

  return {
    fixture,
    workDir,
    sameExecPeer,
    state,
    shareSession,
    sameRelay,
    crossRelay,
    sameLedger,
    crossLedger,
    deviceLink,
    crossLive,
    execution,
    admit,
    admitShare,
    emitBoundary,
    emitRuntime,
    emitReceived,
    stopDeviceLink: async () => {
      deviceLinkStopped = true;
      activeDeviceLink = null;
      await deviceLink.stop();
    },
  };
}

test('guest execution reaches tasks only through the shared model assembly and is built lazily', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  const scanRoots = [
    path.join(repoRoot, 'apps/host/src'),
    path.join(repoRoot, 'apps/desktop/src'),
    path.join(repoRoot, 'apps/remote-daemon/src'),
    path.join(repoRoot, 'packages'),
  ];
  const importers: string[] = [];
  const pattern = /provider-share-guest-execution|providerShareGuestExecutionCore|createHostShareGuestExecution|createProviderShareGuestExecutionBindings/;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        const rel = path.relative(repoRoot, full).replaceAll('\\', '/');
        if (rel === 'apps/host/src/assembly/provider-share-guest-execution.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareGuestExecutionCore.ts') continue;
        if (pattern.test(fs.readFileSync(full, 'utf8'))) importers.push(rel);
      }
    }
  };
  for (const root of scanRoots) if (fs.existsSync(root)) walk(root);
  assert.deepEqual(importers.sort(), [
    'apps/host/src/assembly/shared-model-source.ts',
    'apps/host/src/assembly/shared-model-tasks.ts',
  ]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
  assert.match(HOST_SHARE_GUEST_EXECUTION_NOTES.wiring, /shared-model-tasks/);

  const eager = () => { throw new Error('eager'); };
  assert.doesNotThrow(() => createHostShareGuestExecution({
    writable: eager,
    held: eager,
    holdGeneration: eager,
    ownerScope: eager,
    realm: eager,
    session: eager,
    deviceLink: eager,
    crossRegion: eager,
    changes: [],
    deviceStarter: async () => { throw new Error('eager'); },
    readSession: eager,
    readProviderGroupBinding: eager,
    rgPath: eager,
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: eager,
  }));
});

test('same-region two-peer loopback starts, continues, and cleanly stops a shared conversation', async t => {
  const w = await setupLoopbackWorld(t);
  const admission = w.admitShare(SAME_SHARE);
  const prepared = await w.execution.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
  assert.equal(prepared, true);
  assert.equal(w.sameLedger.allocations.length, 1);

  const handle = await w.execution.starter.startDeviceAgentSession({
    deviceId: `share:${SAME_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: w.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  t.after(() => handle.close());

  const turn1 = await collectTurn(handle, 'same-turn-1');
  assert.ok(turn1.some(e => e.type === 'text' && (e.data as { text?: string }).text === `echo:${SAME_EXEC_DEV}:same-turn-1`));

  const turn2 = await collectTurn(handle, 'same-turn-2');
  assert.ok(turn2.some(e => e.type === 'text' && (e.data as { text?: string }).text === `echo:${SAME_EXEC_DEV}:same-turn-2`));

  assert.equal(w.sameLedger.allocations.length, 1);
  assert.deepEqual(w.sameLedger.sends, [`${SAME_EXEC_DEV}:same-turn-1`, `${SAME_EXEC_DEV}:same-turn-2`]);
  assert.equal(w.crossRelay.countGuestTraffic(), 0);
  assert.equal(w.state.deviceStarterCalls, 0);

  await handle.close();
  await w.execution.handoff.release(SESSION_ID, admission);
  await waitFor(() => w.sameLedger.releases.length === 1, 'same-region release reached owner');
  assert.equal(w.sameLedger.slots.size, 0);
});

test('an ordinary Host task runs on a shared model, keeps one place across turns, and gives it back when it is archived', async t => {
  const w = await setupLoopbackWorld(t, { withCrossRegion: false });
  const access = { prepared: 0, rechecked: [] as string[], refusal: null as Error | null };
  const tasks = createHostSharedModelTasks({
    source: {
      session: w.shareSession,
      deviceLink: () => w.deviceLink,
      onChanged: listener => w.deviceLink.relay.onChanged(listener),
      async recheckAccess(agentDeviceId) {
        access.rechecked.push(agentDeviceId);
        if (access.refusal) throw access.refusal;
      },
      location: {
        captureAccess: () => () => {},
        async prepareAccess(agentDeviceId) {
          access.prepared++;
          const directory = w.shareSession.access.shareDirectory()!;
          const captured = directory.captureShareGuestAccess(agentDeviceId.slice('share:'.length));
          return () => captured.assertCurrent();
        },
        readRuntimeCatalog: async () => { throw new Error('unused'); },
      },
    },
    realm: () => w.state.realm,
    writable: () => w.state.writable,
    held: () => w.state.held,
    holdGeneration: () => w.state.holdGeneration,
  }, {
    deviceStarter: async () => { throw new Error('a shared task never uses the account device starter'); },
    readProviderGroupBinding: () => null,
    rgPath: () => path.join(w.workDir, 'rg'),
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  });
  t.after(() => tasks.dispose());
  const start = (agentDeviceId: string) => tasks.startDeviceAgentSession({
    deviceId: agentDeviceId,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: w.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  const handle = await start(`share:${SAME_SHARE}`);
  t.after(() => handle.close());
  assert.equal(w.sameLedger.allocations.length, 1);
  const first = await collectTurn(handle, 'hello');
  assert.ok(first.some(e => e.type === 'text' && (e.data as { text?: string }).text === `echo:${SAME_EXEC_DEV}:hello`));

  const route = { sessionId: SESSION_ID, agentDeviceId: `share:${SAME_SHARE}`, providerId: PROVIDER_ID, agentKind: 'claude-code', model: MODEL };
  assert.equal(await tasks.renew(route, { check() {} }), false);
  assert.equal(w.sameLedger.allocations.length, 1);
  await collectTurn(handle, 'again');
  assert.deepEqual(w.sameLedger.sends, [`${SAME_EXEC_DEV}:hello`, `${SAME_EXEC_DEV}:again`]);
  assert.equal(access.prepared, 2);

  assert.deepEqual(access.rechecked, []);
  const stopped = () => { throw new Error('turn failed'); };
  await assert.rejects(tasks.renew(route, { check: stopped }), /turn failed/);
  access.refusal = new Error('[REMOTE_AGENT_SHARE_PAUSED] paused');
  await assert.rejects(tasks.renew(route, { check: stopped }), /REMOTE_AGENT_SHARE_PAUSED/);
  assert.deepEqual(access.rechecked, [route.agentDeviceId, route.agentDeviceId]);
  await assert.rejects(tasks.renew(route, { signal: AbortSignal.abort(new Error('user stopped')), check() {} }), /user stopped/);
  assert.equal(access.rechecked.length, 2);

  await handle.close();
  tasks.release(SESSION_ID);
  await waitFor(() => w.sameLedger.releases.length === 1, 'the shared computer gets its place back');
  assert.equal(w.sameLedger.slots.size, 0);
});

test('createHostSharedModelTasks threads makerMemory, eligibility, and per-share trust through the production Host assembly', async t => {
  const w = await setupLoopbackWorld(t, { withCrossRegion: false });
  const memoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-shared-tasks-memory-'));
  const noopLogger: Logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => noopLogger,
  };
  const memory = new MakerMemoryManager({
    basePath: memoryRoot,
    sqliteFactory: file => new Database(file),
    agents: {},
    logger: noopLogger,
    initialEnabled: true,
    ownerScopeKey: () => 'owner:shared-tasks-test',
  });
  t.after(() => {
    memory.dispose();
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  });
  await (await memory.getStore(USER_MEMORY_SCOPE_KEY)).write({
    type: 'user',
    name: 'private-note',
    title: 'Private Note',
    description: 'Account private',
    body: 'PRIVATE_TASK_CANARY',
  });
  await (await memory.getStore(w.workDir)).write({
    type: 'project',
    name: 'assembly-rule',
    title: 'Assembly Rule',
    description: 'Project rule via shared model tasks',
    body: 'ASSEMBLY_PROJECT_CANARY',
  });

  let trusted = true;
  const checkedShares: string[] = [];
  const mcpContexts: PiExtraSpawnConfigContext[] = [];
  const tasks = createHostSharedModelTasks({
    source: {
      session: w.shareSession,
      deviceLink: () => w.deviceLink,
      onChanged: listener => w.deviceLink.relay.onChanged(listener),
      recheckAccess: async () => {},
      location: {
        captureAccess: () => () => {},
        async prepareAccess(agentDeviceId) {
          const directory = w.shareSession.access.shareDirectory()!;
          const captured = directory.captureShareGuestAccess(agentDeviceId.slice('share:'.length));
          return () => captured.assertCurrent();
        },
        readRuntimeCatalog: async () => { throw new Error('unused'); },
      },
    },
    realm: () => w.state.realm,
    writable: () => w.state.writable,
    held: () => w.state.held,
    holdGeneration: () => w.state.holdGeneration,
    credentialConsentSkipped: shareId => {
      checkedShares.push(shareId);
      return trusted && shareId === SAME_SHARE;
    },
    canInheritProjectMemory: async () => true,
  }, {
    deviceStarter: async () => { throw new Error('unused'); },
    readProviderGroupBinding: () => null,
    rgPath: () => path.join(w.workDir, 'rg'),
    mcpProviders: [],
    prepareMcpBridge: async (_providers, ctx) => {
      mcpContexts.push(ctx);
      return null;
    },
    makerMemory: () => memory,
    disabledSkillPaths: () => [],
  });
  t.after(() => tasks.dispose());

  const handle = await tasks.startDeviceAgentSession({
    deviceId: `share:${SAME_SHARE}`,
    agentKind: 'claude-code',
    options: {
      sessionId: SESSION_ID,
      workingDir: w.workDir,
      projectDir: w.workDir,
      workspaceKind: 'project',
      model: MODEL,
      providerId: PROVIDER_ID,
      makerMemoryEnabled: true,
    },
  });
  t.after(() => handle.close());
  assert.ok(checkedShares.includes(SAME_SHARE));
  assert.equal(mcpContexts.length, 1);
  assert.equal(mcpContexts[0]!.memoryEnabled, true);
  assert.equal(mcpContexts[0]!.memoryProjectOnly, true);
  assert.equal(mcpContexts[0]!.isMemoryAccessAllowed?.(), true);
  trusted = false;
  assert.equal(mcpContexts[0]!.isMemoryAccessAllowed?.(), false);
  await handle.close();
  tasks.release(SESSION_ID);
});

async function sharedTaskWorld(t: TestContext, withNativeSkillHandoff = async () => {}, returnLimitMs?: number) {
  const w = await setupLoopbackWorld(t, { withCrossRegion: false });
  const state: { deviceLink: { stop(): unknown } | null } = { deviceLink: { stop: w.stopDeviceLink } };
  const tasks = createHostSharedModelTasks({
    source: {
      session: w.shareSession,
      deviceLink: () => state.deviceLink ? w.deviceLink : null,
      onChanged: listener => w.deviceLink.relay.onChanged(listener),
      async recheckAccess() {},
      location: { captureAccess: () => () => {}, prepareAccess: async () => () => {}, readRuntimeCatalog: async () => { throw new Error('unused'); } },
    },
    realm: () => w.state.realm, writable: () => w.state.writable && !isAppSessionBoundaryPending(),
    held: () => w.state.held, holdGeneration: () => w.state.holdGeneration,
  }, {
    deviceStarter: async () => { throw new Error('unused'); }, readProviderGroupBinding: () => null,
    rgPath: () => path.join(w.workDir, 'rg'), mcpProviders: [], prepareMcpBridge: async () => null, disabledSkillPaths: () => [],
  }, returnLimitMs);
  t.after(() => tasks.dispose());
  const start = () => tasks.startDeviceAgentSession({
    deviceId: `share:${SAME_SHARE}`, agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: w.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  const begin = () => withPlacesReturned(tasks, 'handoff', async () => {
    const release = beginAppSessionBoundary();
    try {
      await withNativeSkillHandoff();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  });
  const tearDown = () => withPlacesReturned(tasks, 'close', async () => {
    const link = state.deviceLink;
    state.deviceLink = null;
    await link?.stop();
  });
  const leave = async () => {
    t.after(await begin());
    await tearDown();
  };
  const counts = () => [w.sameLedger.allocations.length, w.sameLedger.releases.length, w.sameLedger.slots.size];
  return { w, tasks, state, start, begin, tearDown, leave, counts };
}

test('leaving the account gives a shared place back before the account closes and the link stops', async t => {
  const h = await sharedTaskWorld(t);
  const handle = await h.start();
  await collectTurn(handle, 'hello');
  assert.deepEqual(h.counts(), [1, 0, 1]);
  await h.leave();
  assert.deepEqual([h.counts(), h.state.deviceLink], [[1, 1, 0], null]);
  await assert.rejects(h.start(), /PRECONDITION_FAILED/);
  assert.deepEqual(h.counts(), [1, 1, 0]);
});

test('leaving the account while a shared task is still taking its place gives that place back', async t => {
  const h = await sharedTaskWorld(t);
  const reply = Promise.withResolvers<void>();
  h.w.sameLedger.allocateReply = reply.promise;
  const refused = assert.rejects(h.start(), /PRECONDITION_FAILED/);
  await waitFor(() => h.w.sameLedger.slots.size === 1, 'the owner sets a place aside');
  const leaving = h.leave();
  reply.resolve();
  await Promise.all([leaving, refused]);
  assert.deepEqual([h.counts(), h.state.deviceLink, h.w.sameLedger.sends], [[1, 1, 0], null, []]);
});

test('closing the runtime after a failed start gives a shared place back before the link stops', async t => {
  const h = await sharedTaskWorld(t);
  await collectTurn(await h.start(), 'hello');
  await h.tearDown();
  assert.deepEqual([h.counts(), h.state.deviceLink], [[1, 1, 0], null]);
});

test('an account change that is called off leaves shared tasks able to take a new place', async t => {
  const failed = new Error('Skill projection stayed busy');
  const h = await sharedTaskWorld(t, async () => { throw failed; });
  await collectTurn(await h.start(), 'hello');
  await assert.rejects(h.begin(), error => error === failed);
  assert.equal(isAppSessionBoundaryPending(), false);
  assert.deepEqual(h.counts(), [1, 1, 0]);
  await collectTurn(await h.start(), 'again');
  assert.deepEqual([h.counts(), h.w.sameLedger.sends], [[2, 1, 1], [`${SAME_EXEC_DEV}:hello`, `${SAME_EXEC_DEV}:again`]]);

  const reply = Promise.withResolvers<void>();
  h.w.sameLedger.releaseReply = reply.promise;
  const returning = h.tasks.returnPlaces();
  await assert.rejects(h.start(), /PRECONDITION_FAILED/);
  reply.resolve();
  await returning;
  assert.deepEqual(h.counts(), [2, 2, 0]);
});

test('an owner computer that never answers does not hold up leaving the account', { timeout: 20_000 }, async t => {
  const h = await sharedTaskWorld(t, undefined, 50);
  await collectTurn(await h.start(), 'hello');
  const reply = Promise.withResolvers<void>();
  t.after(() => reply.resolve());
  h.w.sameLedger.releaseReply = reply.promise;
  const began = performance.now();
  await h.leave();
  assert.ok(performance.now() - began < 10_000, 'leaving does not wait for the release request itself to time out');
  assert.deepEqual([h.counts(), h.state.deviceLink], [[1, 1, 1], null]);
});

test('an account change waits for nothing when no shared place is held', async t => {
  const h = await sharedTaskWorld(t);
  assert.equal(h.tasks.returnPlaces(), null);
  const leaving = h.begin();
  assert.equal(isAppSessionBoundaryPending(), true);
  (await leaving)();
  assert.equal(isAppSessionBoundaryPending(), false);
  let stopped = false;
  const closing = withPlacesReturned(null, 'close', () => { stopped = true; });
  assert.equal(stopped, true);
  await closing;
});

test('an ordinary Host task on a cross-region share is refused without using the same-region relay', async t => {
  const w = await setupLoopbackWorld(t, { withCrossRegion: false });
  const tasks = createHostSharedModelTasks({
    source: {
      session: w.shareSession,
      deviceLink: () => w.deviceLink,
      onChanged: () => () => {},
      recheckAccess: async () => {},
      location: {
        captureAccess: () => () => {},
        prepareAccess: async () => () => {},
        readRuntimeCatalog: async () => { throw new Error('unused'); },
      },
    },
    realm: () => w.state.realm, writable: () => true, held: () => false, holdGeneration: () => w.state.holdGeneration,
  }, {
    deviceStarter: async () => { throw new Error('unused'); },
    readProviderGroupBinding: () => null,
    rgPath: () => path.join(w.workDir, 'rg'),
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  });
  t.after(() => tasks.dispose());
  await assert.rejects(tasks.startDeviceAgentSession({
    deviceId: `share:${CROSS_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: w.workDir, model: MODEL, providerId: PROVIDER_ID },
  }), /REMOTE_AGENT_SHARE_UNAVAILABLE/);
  assert.equal(w.sameRelay.countGuestTraffic(), 0);
  assert.equal(w.sameLedger.allocations.length + w.crossLedger.allocations.length, 0);
});

test('cross-region two-peer loopback starts, continues, and stops a shared conversation with zero same-region traffic', async t => {
  const w = await setupLoopbackWorld(t);
  const admission = w.admitShare(CROSS_SHARE);
  const prepared = await w.execution.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
  assert.equal(prepared, true);
  assert.equal(w.crossLedger.allocations.length, 1);

  const handle = await w.execution.starter.startDeviceAgentSession({
    deviceId: `share:${CROSS_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: w.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  t.after(() => handle.close());

  const turn1 = await collectTurn(handle, 'cross-turn-1');
  assert.ok(turn1.some(e => e.type === 'text' && (e.data as { text?: string }).text === `echo:${CROSS_EXEC_DEV}:cross-turn-1`));

  const turn2 = await collectTurn(handle, 'cross-turn-2');
  assert.ok(turn2.some(e => e.type === 'text' && (e.data as { text?: string }).text === `echo:${CROSS_EXEC_DEV}:cross-turn-2`));

  assert.equal(w.crossLedger.allocations.length, 1);
  assert.deepEqual(w.crossLedger.sends, [`${CROSS_EXEC_DEV}:cross-turn-1`, `${CROSS_EXEC_DEV}:cross-turn-2`]);
  assert.equal(w.sameRelay.countGuestTraffic(), 0);
  assert.equal(w.state.deviceStarterCalls, 0);

  await handle.close();
  await w.execution.handoff.release(SESSION_ID, admission);
  await waitFor(() => w.crossLedger.releases.length === 1, 'cross-region release reached owner');
  assert.equal(w.crossLedger.slots.size, 0);
  assert.equal(w.sameRelay.countGuestTraffic(), 0);
});

test('cross-region missing live or allocate failure never falls back to same-region', async t => {
  const wMissing = await setupLoopbackWorld(t, { withCrossRegion: false });
  assert.equal(wMissing.admit(CROSS_SHARE).kind, 'refused');
  assert.equal(wMissing.sameRelay.countGuestTraffic(), 0);

  const wDisappear = await setupLoopbackWorld(t);
  const admissionDisappear = wDisappear.admitShare(CROSS_SHARE);
  wDisappear.state.crossPresent = false;
  wDisappear.execution.sync();
  await assert.rejects(
    () => wDisappear.execution.handoff.handoff(SESSION_ID, admissionDisappear, () => {}, new AbortController().signal),
    /REMOTE_AGENT_UNAVAILABLE|unavailable|no longer reachable/i,
  );
  assert.equal(wDisappear.sameRelay.countGuestTraffic(), 0);

  const wFail = await setupLoopbackWorld(t);
  wFail.crossLedger.failAllocate = true;
  const admissionFail = wFail.admitShare(CROSS_SHARE);
  await assert.rejects(
    () => wFail.execution.handoff.handoff(SESSION_ID, admissionFail, () => {}, new AbortController().signal),
    /REMOTE_AGENT_UNAVAILABLE|rejected allocate|unavailable/i,
  );
  assert.equal(wFail.crossLedger.allocations.length, 1);
  assert.equal(wFail.sameRelay.countGuestTraffic(), 0);
});

test('owner revocation cleanly stops active same-region and cross-region turns and blocks subsequent requests', async t => {
  const wSame = await setupLoopbackWorld(t);
  const sameAdmission = wSame.admitShare(SAME_SHARE);
  assert.equal(await wSame.execution.handoff.handoff(SESSION_ID, sameAdmission, () => {}, new AbortController().signal), true);
  const sameHandle = await wSame.execution.starter.startDeviceAgentSession({
    deviceId: `share:${SAME_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: wSame.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  t.after(() => { wSame.sameLedger.releaseHeldSend?.(); return sameHandle.close(); });
  wSame.sameLedger.holdNextSend = true;
  const sameTurn = collectTurn(sameHandle, 'before-same-revoke');
  await waitFor(() => wSame.sameLedger.releaseHeldSend !== null, 'same-region send held');
  wSame.state.shares = wSame.state.shares.filter(row => row.shareId !== SAME_SHARE);
  wSame.state.accessEpoch++;
  wSame.emitReceived();
  const sameEvents = await sameTurn;
  assert.ok(sameEvents.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal));
  wSame.sameLedger.releaseHeldSend?.();
  assert.equal(wSame.admit(SAME_SHARE).kind, 'refused');

  const wCross = await setupLoopbackWorld(t);
  const crossAdmission = wCross.admitShare(CROSS_SHARE);
  assert.equal(await wCross.execution.handoff.handoff(SESSION_ID, crossAdmission, () => {}, new AbortController().signal), true);
  const crossHandle = await wCross.execution.starter.startDeviceAgentSession({
    deviceId: `share:${CROSS_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: wCross.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  t.after(() => { wCross.crossLedger.releaseHeldSend?.(); return crossHandle.close(); });
  wCross.crossLedger.holdNextSend = true;
  const crossTurn = collectTurn(crossHandle, 'before-cross-revoke');
  await waitFor(() => wCross.crossLedger.releaseHeldSend !== null, 'cross-region send held');
  wCross.state.shares = wCross.state.shares.filter(row => row.shareId !== CROSS_SHARE);
  wCross.state.accessEpoch++;
  wCross.emitReceived();
  const crossEvents = await crossTurn;
  assert.ok(crossEvents.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal));
  wCross.crossLedger.releaseHeldSend?.();
  assert.equal(wCross.admit(CROSS_SHARE).kind, 'refused');
  assert.equal(wCross.sameRelay.countGuestTraffic(), 0);
});

test('hold cleanly terminates active same-region and cross-region turns and keeps prior grants invalid after hold clears', async t => {
  const w = await setupLoopbackWorld(t);
  const admission = w.admitShare(CROSS_SHARE);
  assert.equal(await w.execution.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal), true);
  const handle = await w.execution.starter.startDeviceAgentSession({
    deviceId: `share:${CROSS_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: w.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  t.after(() => { w.crossLedger.releaseHeldSend?.(); return handle.close(); });

  w.crossLedger.holdNextSend = true;
  const turn = collectTurn(handle, 'before-hold');
  await waitFor(() => w.crossLedger.releaseHeldSend !== null, 'cross send held before hold');

  w.state.held = true;
  w.state.holdGeneration++;
  w.emitBoundary();
  const events = await turn;
  assert.ok(events.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal));
  w.crossLedger.releaseHeldSend?.();

  assert.equal(w.admit(CROSS_SHARE).kind, 'refused');

  w.state.held = false;
  w.emitBoundary();
  const sendsBefore = w.crossLedger.sends.length;
  await assert.rejects(() => handle.send({ type: 'user', content: 'stale-after-hold' }));
  assert.equal(w.crossLedger.sends.length, sendsBefore);
  assert.equal(w.sameRelay.countGuestTraffic(), 0);
});

test('account switch and disconnect cleanly terminate active conversations without cross-region fallback', async t => {
  const wSwitch = await setupLoopbackWorld(t);
  const admissionSwitch = wSwitch.admitShare(SAME_SHARE);
  assert.equal(await wSwitch.execution.handoff.handoff(SESSION_ID, admissionSwitch, () => {}, new AbortController().signal), true);
  const switchHandle = await wSwitch.execution.starter.startDeviceAgentSession({
    deviceId: `share:${SAME_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: wSwitch.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  t.after(() => { wSwitch.sameLedger.releaseHeldSend?.(); return switchHandle.close(); });
  wSwitch.sameLedger.holdNextSend = true;
  const switchTurn = collectTurn(switchHandle, 'before-account-switch');
  await waitFor(() => wSwitch.sameLedger.releaseHeldSend !== null, 'same send held before account switch');

  commitVolatileAppSession('cloud', 'other-account-id', true);
  const switchEvents = await switchTurn;
  assert.ok(switchEvents.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal));
  wSwitch.sameLedger.releaseHeldSend?.();
  assert.equal(wSwitch.admit(SAME_SHARE).kind, 'refused');
  commitVolatileAppSession('cloud', FIXTURE_OWNER, true);

  const wDropSame = await setupLoopbackWorld(t);
  const dropSameAdmission = wDropSame.admitShare(SAME_SHARE);
  assert.equal(await wDropSame.execution.handoff.handoff(SESSION_ID, dropSameAdmission, () => {}, new AbortController().signal), true);
  const dropSameHandle = await wDropSame.execution.starter.startDeviceAgentSession({
    deviceId: `share:${SAME_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: wDropSame.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  t.after(() => { wDropSame.sameLedger.releaseHeldSend?.(); return dropSameHandle.close(); });
  wDropSame.sameLedger.holdNextSend = true;
  const dropSameTurn = collectTurn(dropSameHandle, 'before-same-disconnect');
  await waitFor(() => wDropSame.sameLedger.releaseHeldSend !== null, 'same send held before disconnect');
  await wDropSame.stopDeviceLink();
  const dropSameEvents = await dropSameTurn;
  assert.ok(dropSameEvents.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal));
  wDropSame.sameLedger.releaseHeldSend?.();

  const wDropCross = await setupLoopbackWorld(t);
  const dropCrossAdmission = wDropCross.admitShare(CROSS_SHARE);
  assert.equal(await wDropCross.execution.handoff.handoff(SESSION_ID, dropCrossAdmission, () => {}, new AbortController().signal), true);
  const dropCrossHandle = await wDropCross.execution.starter.startDeviceAgentSession({
    deviceId: `share:${CROSS_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: wDropCross.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  t.after(() => { wDropCross.crossLedger.releaseHeldSend?.(); return dropCrossHandle.close(); });
  wDropCross.crossLedger.holdNextSend = true;
  const dropCrossTurn = collectTurn(dropCrossHandle, 'before-cross-disconnect');
  await waitFor(() => wDropCross.crossLedger.releaseHeldSend !== null, 'cross send held before disconnect');
  wDropCross.crossRelay.setRejectGuestUpgrade(true);
  wDropCross.crossRelay.dropGuest(4401);
  const dropCrossEvents = await dropCrossTurn;
  assert.ok(dropCrossEvents.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal));
  wDropCross.crossLedger.releaseHeldSend?.();
  assert.equal(wDropCross.sameRelay.countGuestTraffic(), 0);
});

test('dispose is idempotent and releases active cross-region slot to owner within the live scope window', async t => {
  const w = await setupLoopbackWorld(t);
  const admission = w.admitShare(CROSS_SHARE);
  assert.equal(await w.execution.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal), true);
  assert.equal(w.crossLedger.slots.size, 1);

  await Promise.all([w.execution.dispose(), w.execution.dispose()]);
  assert.equal(w.execution.disposed(), true);
  await waitFor(() => w.crossLedger.releases.length === 1, 'dispose released cross-region slot');
  assert.equal(w.crossLedger.slots.size, 0);
  assert.equal(w.sameRelay.countGuestTraffic(), 0);

  assert.equal(w.admit(CROSS_SHARE).kind, 'refused');
});

function sharedModelTasks(w: Awaited<ReturnType<typeof setupLoopbackWorld>>) {
  return createHostSharedModelTasks({
    source: {
      session: w.shareSession,
      deviceLink: () => w.deviceLink,
      onChanged: listener => w.deviceLink.relay.onChanged(listener),
      async recheckAccess() {},
      location: {
        captureAccess: () => () => {},
        prepareAccess: async () => () => {},
        readRuntimeCatalog: async () => assert.fail('no catalog is read to start a task'),
      },
    },
    realm: () => w.state.realm,
    writable: () => w.state.writable,
    held: () => w.state.held,
    holdGeneration: () => w.state.holdGeneration,
  }, {
    deviceStarter: async () => assert.fail('a shared model never starts on a computer of this account'),
    readProviderGroupBinding: () => null,
    rgPath: () => path.join(w.workDir, 'rg'),
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  });
}

test('the place a group took is the one the task starts on, holds and returns once', async t => {
  const w = await setupLoopbackWorld(t, { withCrossRegion: false });
  let tasks: ReturnType<typeof sharedModelTasks> | null = null;
  const group = createHostSharedModelGroupPort(() => tasks);
  assert.equal(w.admit(SAME_SHARE, SESSION_ID, group.handoff).kind, 'refused', 'the group is wired before the agent runtime');
  tasks = sharedModelTasks(w);
  t.after(() => tasks?.dispose());
  const admission = w.admitShare(SAME_SHARE, SESSION_ID, group.handoff);
  assert.equal(await group.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal), true);
  const handle = await tasks.startDeviceAgentSession({
    deviceId: `share:${SAME_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: w.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  await collectTurn(handle, 'hello');
  group.handoff.authorized(SESSION_ID, admission);
  assert.deepEqual([w.sameLedger.sends.length, w.sameLedger.allocations.length, w.sameLedger.releases.length], [1, 1, 0]);

  await handle.close();
  tasks.release(SESSION_ID);
  group.handoff.leave(SESSION_ID);
  await waitFor(() => w.sameLedger.slots.size === 0, 'the place is returned');
  assert.deepEqual([w.sameLedger.allocations.length, w.sameLedger.releases.length], [1, 1]);
});

test('the place a group took goes back before the account closes, and the group can take one again if the account stays', async t => {
  const w = await setupLoopbackWorld(t, { withCrossRegion: false });
  const tasks = sharedModelTasks(w);
  t.after(() => tasks.dispose());
  const group = createHostSharedModelGroupPort(() => tasks);
  const signal = new AbortController().signal;
  const first = w.admitShare(SAME_SHARE, SESSION_ID, group.handoff);
  await group.handoff.handoff(SESSION_ID, first, () => {}, signal);
  const access = group.shareAccess(SAME_SHARE);
  const returned = tasks.returnPlaces();
  assert.equal(w.admit(SAME_SHARE, SESSION_ID, group.handoff).kind, 'refused');
  await returned;
  assert.deepEqual([w.sameLedger.slots.size, w.sameLedger.releases.length], [0, 1]);
  assert.throws(() => access?.());
  assert.throws(() => group.handoff.authorized(SESSION_ID, first));
  await assert.rejects(group.handoff.handoff(SESSION_ID, first, () => {}, signal));

  const again = w.admitShare(SAME_SHARE, SESSION_ID, group.handoff);
  assert.equal(await group.handoff.handoff(SESSION_ID, again, () => {}, signal), true);
  await tasks.dispose();
  assert.deepEqual([w.sameLedger.allocations.length, w.sameLedger.releases.length], [2, 2]);
  assert.equal(w.admit(SAME_SHARE, SESSION_ID, group.handoff).kind, 'refused');
});

test('leaving the account while a group is still taking a place gives that place back', async t => {
  const w = await setupLoopbackWorld(t, { withCrossRegion: false });
  const tasks = sharedModelTasks(w);
  t.after(() => tasks.dispose());
  const group = createHostSharedModelGroupPort(() => tasks);
  const reply = Promise.withResolvers<void>();
  w.sameLedger.allocateReply = reply.promise;
  const admission = w.admitShare(SAME_SHARE, SESSION_ID, group.handoff);
  const refused = assert.rejects(group.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal));
  await waitFor(() => w.sameLedger.slots.size === 1, 'the owner sets a place aside');
  const returning = tasks.returnPlaces();
  reply.resolve();
  await Promise.all([returning, refused]);
  assert.deepEqual([w.sameLedger.allocations.length, w.sameLedger.releases.length, w.sameLedger.slots.size], [1, 1, 0]);
});

const GONE_ID = '0199c000-0000-7000-8000-000000000001';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const UNKNOWN_WINDOW_HANDOFF_CHARS = 16_000;

async function sharedResumeWorld(input: TestContext, agentKind: 'codex' | 'cc' = 'codex') {
  const t = lifoCleanup(input);
  const w = await setupLoopbackWorld(t, { withCrossRegion: false });
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => quiet };
  const db = () => getCurrentDbClientSnapshot()!.client;
  const codexStarts: number[] = [];
  const engineHooks: Array<() => boolean> = [];
  const tasks = createHostSharedModelTasks({
    source: {
      session: w.shareSession,
      deviceLink: () => w.deviceLink,
      onChanged: listener => w.deviceLink.relay.onChanged(listener),
      async recheckAccess() {},
      location: { captureAccess: () => () => {}, prepareAccess: async () => () => {}, readRuntimeCatalog: async () => { throw new Error('unused'); } },
    },
    realm: () => w.state.realm, writable: () => w.state.writable,
    held: () => w.state.held, holdGeneration: () => w.state.holdGeneration,
  }, {
    deviceStarter: async () => { throw new Error('unused'); }, readProviderGroupBinding: () => null,
    codexPath: () => { codexStarts.push(1); if (engineHooks[0]?.()) engineHooks.shift(); return path.join(w.workDir, 'codex-is-not-launched'); },
    rgPath: () => path.join(w.workDir, 'rg'), mcpProviders: [], prepareMcpBridge: async () => null, disabledSkillPaths: () => [],
  });
  t.after(() => tasks.dispose());
  const maker = new Maker({
    agents: {}, storage: new OwnerSessionStorage({ db }), startDeviceAgentSession: tasks.startDeviceAgentSession, logger: quiet,
  } as unknown as ConstructorParameters<typeof Maker>[0]);
  t.after(async () => { for (const session of maker.listActiveSessions()) await maker.closeSession(session.id); });

  const catalogReads: string[] = [];
  const catalogHooks: Array<() => unknown> = [];
  const pendingHandoff = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish() {}, log: quiet });
  const selection = createHostRuntimeSelection({
    userDataDir: w.workDir,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    getMaker: () => maker,
    getMakerIfReady: () => maker,
    publish() {},
    createDbMessage: async () => {},
    pendingHandoff,
    listProviderViews: async () => [],
    resolveConfiguredContextWindow: () => null,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: { contextRecoveryRollover: () => null },
    agentLocation: {
      captureAccess(deviceId: string) {
        const captured = w.shareSession.access.shareDirectory()!.captureShareGuestAccess(deviceId.slice('share:'.length));
        return () => captured.assertCurrent();
      },
      async readRuntimeCatalog(deviceId: string) {
        catalogReads.push(deviceId);
        await catalogHooks.shift()?.();
        return { stale: false, views: [{ id: PROVIDER_ID, name: PROVIDER_ID, source: 'builtin', agents: ['codex'], connected: true,
          models: { codex: [{ id: MODEL, name: MODEL, contextWindow: 200_000, contextWindowVerified: true, efforts: [], defaultEffort: null }] },
          routing: { codex: {} } }] };
      },
    },
    log: quiet,
  } as unknown as Parameters<typeof createHostRuntimeSelection>[0]);
  const { resolveSharedHandoffWindow, captureSharedAccess } = hostRuntimeSelectionQueueHooks(() => selection, { isSessionRestarting: () => false });

  const storeMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  const savedHooks: Array<() => unknown> = [];
  const persistMessage: typeof storeMessage = async (...args) => {
    const saved = await storeMessage(...args);
    if ((args[1] as { clientId?: string }).clientId === 'current') await savedHooks.shift()?.();
    return saved;
  };
  const startHooks: Array<() => unknown> = [];
  const armedRecoveries = new Set<() => void>();
  const networkRecoveries: string[] = [];
  const buildQueue = () => createInputQueue({
    getMaker: () => maker,
    hub: { publish() {} },
    sent() {},
    supportsDeviceAgent: true,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    readSessionExtraDirs: async () => { await startHooks.shift()?.(); return []; },
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    loadClearBoundary: async (sessionId: string) =>
      db().drizzle.select().from(sessions).where(eq(sessions.id, sessionId)).get()?.clearedAt ?? null,
    groupRecovery: { bindRuntime: () => ({
      recovery: {}, afterProjection() {},
      onNetworkRecoverableError: (_sessionId: string, signals: { message?: string }) => { networkRecoveries.push(String(signals.message)); },
    }) },
    remoteStartupRecoverySetTimer: (fire: () => void) => { armedRecoveries.add(fire); return fire; },
    remoteStartupRecoveryClearTimer: (fire: () => void) => { armedRecoveries.delete(fire); },
    renewSharedModelTask: tasks.renew,
    resolveSharedHandoffWindow,
    captureSharedAccess,
    readSession: createHostSessionReader(() => false),
    persistMessage,
    pendingHandoff,
    getOwner: getCurrentDbClientSnapshot,
    createAttachments: ({ assertCurrent }: { assertCurrent(): void }) =>
      createHostAttachments({ getOwner: getCurrentDbClientSnapshot, assertCurrent }),
    admitLocalRoute: async () => { throw new Error('a shared task is not a local route'); },
    assertProviderExecutionSupported() {},
  });
  const queue = buildQueue();
  t.after(() => queue.dispose());

  const patch = (values: Partial<typeof sessions.$inferInsert>) =>
    db().drizzle.update(sessions).set(values).where(eq(sessions.id, SESSION_ID)).run();
  patch({ agentKind, agentDeviceId: `share:${SAME_SHARE}`, providerId: PROVIDER_ID, permissionMode: 'ask', source: 'desktop' });
  const image = path.join(w.workDir, 'dot.png');
  fs.writeFileSync(image, Buffer.from(PNG, 'base64'));
  const message = (clientId: string, text: string) => {
    const name = text ? 'dot.png' : 'only-picture.png';
    const file = path.join(w.workDir, name);
    fs.copyFileSync(image, file);
    return {
      clientId, text, chatMessage: { clientId, role: 'user', content: text },
      files: [{ id: `file-${clientId}`, name, path: file, ext: '.png', category: 'image', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text, images: [{ url: file }] }),
    };
  };
  const rows = () => db().drizzle.select().from(messages).where(eq(messages.sessionId, SESSION_ID)).all();
  const attemptSettled = () => {
    const projection = queue.projection(SESSION_ID);
    return !projection.turnInProgress && Boolean(projection.error || projection.autoResumePending || w.sameLedger.sends.length);
  };
  const runArmedRecoveries = async () => {
    await waitFor(attemptSettled, 'the attempt settles');
    for (const fire of armedRecoveries) {
      armedRecoveries.delete(fire);
      fire();
      await waitFor(() => !queue.projection(SESSION_ID).autoResumePending && attemptSettled(), 'the automatic recovery settles');
    }
  };
  const automaticReplays = () => [armedRecoveries.size, networkRecoveries.length, queue.projection(SESSION_ID).autoResumePending ?? null];
  const reported = () => waitFor(() => {
    const projection = queue.projection(SESSION_ID);
    return !projection.turnInProgress && Boolean(projection.error || projection.autoResumePending);
  }, 'the failed attempt is reported');
  return {
    runArmedRecoveries, automaticReplays, reported,
    async startupResume(next: ReturnType<typeof buildQueue>) {
      for (const sessionId of await listResumableQueuedSessionIds()) {
        if (await hasPendingStartupQueueError(sessionId)) continue;
        await next.ensureQueueRestored(sessionId);
        next.resumeRestoredQueueForStartup(sessionId);
      }
      await new Promise(resolve => setImmediate(resolve));
      await waitFor(() => !next.projection(SESSION_ID).turnInProgress, 'startup recovery settles');
    },
    clearTask() {
      const clearedAt = Date.now();
      patch({ clearedAt });
      pendingHandoff.sealClearBoundary(SESSION_ID);
      queue.orcaCoordinator().clearSession(SESSION_ID, clearedAt);
    },
    handoffConsumed: () => rows().filter(row => row.role === 'context_rebuild').every(row => JSON.parse(row.content).consumed === true),
    async restart(previous: ReturnType<typeof buildQueue> = queue) {
      await previous.dispose();
      const next = buildQueue();
      t.after(() => next.dispose());
      return next;
    },
    ...w, maker, queue, patch, message, rows, catalogReads, catalogHooks, savedHooks, startHooks, codexStarts, engineHooks,
    nativeId: () => db().drizzle.select().from(sessions).where(eq(sessions.id, SESSION_ID)).get()!.sdkSessionId,
    markers: () => rows().filter(row => row.role === 'context_rebuild').length,
    handoffs: () => rows().filter(row => row.role === 'context_rebuild').map(row => String((JSON.parse(row.content) as { handoff: string }).handoff)),
    refuseMarkers: () => db().drizzle.run(sql.raw(
      "CREATE TRIGGER refuse_marker BEFORE INSERT ON messages WHEN NEW.role = 'context_rebuild' BEGIN SELECT RAISE(ABORT, 'synthetic marker failure'); END")),
    allowMarkers: () => db().drizzle.run(sql.raw('DROP TRIGGER refuse_marker')),
    failed: () => waitFor(() => Boolean(queue.projection(SESSION_ID).error) && !queue.projection(SESSION_ID).active, 'the failed turn is reported'),
    seedGoneConversation: async () => {
      for (let turn = 0; turn < 150; turn++) {
        await persistMessage(SESSION_ID, { clientId: `old-user-${turn}`, role: 'user', content: `earlier-fact-${turn} ${'u'.repeat(600)}` });
        await persistMessage(SESSION_ID, { clientId: `old-assistant-${turn}`, role: 'assistant', content: `noted ${turn} ${'a'.repeat(600)}` });
      }
      w.sameLedger.locations.set(SESSION_ID, SAME_EXEC_DEV);
      patch({ sdkSessionId: GONE_ID });
    },
  };
}

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

test('a shared Codex task whose old conversation is gone hands its history over and runs the message once', async t => {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  await getCurrentDbClientSnapshot()!.client.drizzle.run(sql.raw(
    "CREATE TRIGGER refuse_marker BEFORE INSERT ON messages WHEN NEW.role = 'context_rebuild' BEGIN SELECT RAISE(ABORT, 'synthetic marker failure'); END"));

  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await waitFor(() => Boolean(w.queue.projection(SESSION_ID).error), 'the failed handoff is reported');
  assert.deepEqual([w.sameLedger.sends.length, w.markers(), w.nativeId()], [0, 0, GONE_ID]);
  assert.deepEqual(w.queue.projection(SESSION_ID).pendingQueue.map((item: { clientId: string; files?: unknown[] }) => [item.clientId, item.files?.length]), [['current', 1]]);

  await getCurrentDbClientSnapshot()!.client.drizzle.run(sql.raw('DROP TRIGGER refuse_marker'));
  await w.queue.retryLastError(SESSION_ID);
  await waitFor(() => w.sameLedger.sends.length === 1, 'the message runs on a new conversation');

  const sent = w.sameLedger.sends[0]!;
  assert.deepEqual([occurrences(sent, 'current-question'), occurrences(sent, '"type":"image"')], [1, 1]);
  assert.match(sent, /earlier-fact-149 /);
  assert.ok(sent.length > 2 * UNKNOWN_WINDOW_HANDOFF_CHARS, `the shared model window bounds the handoff: ${sent.length}`);
  assert.ok(w.catalogReads.length > 0);
  assert.equal(w.markers(), 1);
  assert.notEqual(w.nativeId(), GONE_ID);
  assert.equal(w.rows().filter(row => row.clientId === 'current').length, 1);
  assert.deepEqual(w.sameLedger.opens, [GONE_ID, GONE_ID, null]);
  assert.ok(w.codexStarts.length > 0);

  await waitFor(() => w.maker.getSession(SESSION_ID)?.isTurnRunning() === false, 'the turn ends');
  await w.queue.enqueue(SESSION_ID, w.message('next', 'next-question'));
  await waitFor(() => w.sameLedger.sends.length === 2, 'the task continues');
  assert.equal(occurrences(w.sameLedger.sends[1]!, 'earlier-fact'), 0);
  assert.equal(w.markers(), 1);
});

test('a refused reconnect before dispatch hands history to an image-only message exactly once', async t => {
  const w = await sharedResumeWorld(t);
  await w.queue.enqueue(SESSION_ID, w.message('first', 'remember-this'));
  await waitFor(() => w.sameLedger.sends.length === 1, 'the first turn runs');
  await waitFor(() => w.maker.getSession(SESSION_ID)?.isTurnRunning() === false, 'the first turn ends');
  await waitFor(() => w.rows().some(row => row.role === 'assistant'), 'the first reply is saved');
  const oldId = w.nativeId()!;
  await w.sameExecPeer.loseRunRecords(path.join(w.workDir, 'records-after-restart'));

  await w.queue.enqueue(SESSION_ID, w.message('picture', ''));
  await waitFor(() => w.sameLedger.sends.length === 2, 'the picture is delivered');

  const sent = w.sameLedger.sends[1]!;
  assert.match(sent, /remember-this/);
  assert.equal(occurrences(sent, '"type":"image"'), 1);
  assert.doesNotMatch(w.handoffs()[0]!, /only-picture/);
  assert.deepEqual(w.sameLedger.opens, [null, oldId, oldId, null]);
  assert.equal(w.markers(), 1);
  assert.notEqual(w.nativeId(), oldId);
  assert.equal(w.rows().filter(row => row.clientId === 'picture').length, 1);
});

test('stopping while the old conversation is being reopened runs nothing and keeps the old conversation id', async t => {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  const reply = Promise.withResolvers<void>();
  w.sameLedger.allocateReply = reply.promise;

  const sending = w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await waitFor(() => w.sameLedger.allocations.length === 1, 'the start is in flight');
  const stopping = w.queue.stop(SESSION_ID);
  reply.resolve();
  await Promise.allSettled([sending, stopping]);
  await waitFor(() => Boolean(w.queue.projection(SESSION_ID).error), 'the stopped start is reported');

  assert.deepEqual([w.sameLedger.sends.length, w.markers(), w.nativeId()], [0, 0, GONE_ID]);
  assert.ok(w.sameLedger.opens.every(id => id === GONE_ID));
  assert.deepEqual(w.queue.projection(SESSION_ID).pendingQueue.map((item: { clientId: string }) => item.clientId), ['current']);
});

test('shared history recovery on Host stays limited to Codex tasks', async t => {
  const w = await sharedResumeWorld(t, 'cc');
  await w.seedGoneConversation();
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await waitFor(() => Boolean(w.queue.projection(SESSION_ID).error), 'the refusal is reported');
  assert.match(JSON.stringify(w.queue.projection(SESSION_ID).error), /cannot be resumed/);
  assert.deepEqual([w.sameLedger.sends.length, w.markers(), w.nativeId()], [0, 0, GONE_ID]);
});

type SharedResumeWorld = Awaited<ReturnType<typeof sharedResumeWorld>>;

const interruptions: Array<[string, (w: SharedResumeWorld) => unknown]> = [
  ['the owner pauses the share', w => {
    const row = w.state.shares.find(share => share.shareId === SAME_SHARE)!;
    row.status = 'paused';
    w.state.accessEpoch++;
  }],
  ['the share is withdrawn and granted again', w => { w.state.accessEpoch++; }],
  ['the catalog can no longer be read', () => { throw new Error('synthetic catalog refusal'); }],
  ['the task moves to another provider', w => { w.patch({ providerId: 'another-provider' }); }],
  ['the task moves to another computer', w => { w.patch({ agentDeviceId: 'share:another-share' }); }],
  ['the task switches model', w => { w.patch({ model: 'another-model' }); }],
  ['the task takes a collaboration role', w => { w.patch({ orcaRole: 'worker' }); }],
  ['the task is stopped', w => { void w.queue.stop(SESSION_ID); }],
];

for (const [name, interrupt] of interruptions) {
  test(`no shared history is handed over when ${name} while it is being prepared`, async t => {
    const w = await sharedResumeWorld(t);
    await w.seedGoneConversation();
    w.catalogHooks.push(() => interrupt(w));

    await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
    await w.failed();

    assert.deepEqual([w.sameLedger.sends.length, w.markers(), w.nativeId()], [0, 0, GONE_ID]);
    assert.deepEqual(w.sameLedger.opens, [GONE_ID]);
    assert.deepEqual(w.queue.projection(SESSION_ID).pendingQueue.map((item: { clientId: string }) => item.clientId), ['current']);
  });
}

for (const [kind, text] of [['a text and picture message', 'again-question'], ['an image-only message', '']] as const) {
  test(`a manual retry of ${kind} keeps its failed attempts out of the handed-over history`, async t => {
    const w = await sharedResumeWorld(t);
    await w.queue.enqueue(SESSION_ID, w.message('first', 'remember-this'));
    await waitFor(() => w.sameLedger.sends.length === 1, 'the first turn runs');
    await waitFor(() => w.maker.getSession(SESSION_ID)?.isTurnRunning() === false, 'the first turn ends');
    await waitFor(() => w.rows().some(row => row.role === 'assistant'), 'the first reply is saved');
    const oldId = w.nativeId()!;
    await w.sameExecPeer.loseRunRecords(path.join(w.workDir, 'records-after-restart'));
    await w.refuseMarkers();

    await w.queue.enqueue(SESSION_ID, w.message('again', text));
    await w.failed();
    assert.equal(w.rows().filter(row => row.role === 'user').length, 2);
    await w.queue.retryLastError(SESSION_ID);
    await w.failed();
    assert.deepEqual([w.sameLedger.sends.length, w.markers(), w.nativeId()], [1, 0, oldId]);

    await w.allowMarkers();
    await w.queue.retryLastError(SESSION_ID);
    await waitFor(() => w.sameLedger.sends.length === 2, 'the retried message is delivered');

    const sent = w.sameLedger.sends[1]!;
    assert.match(sent, /remember-this/);
    assert.equal(occurrences(sent, '"type":"image"'), 1);
    if (text) assert.equal(occurrences(sent, text), 1);
    assert.equal(w.markers(), 1);
    assert.match(w.handoffs()[0]!, /remember-this/);
    assert.doesNotMatch(w.handoffs()[0]!, /again-question|only-picture/);
  });
}

const regrants: Array<[string, (w: SharedResumeWorld) => void]> = [
  ['the new conversation has not yet captured access', w => {
    w.engineHooks.push(() => {
      if (w.markers() === 0) return false;
      w.state.accessEpoch++;
      return true;
    });
  }],
  ['the new conversation is being opened', w => {
    w.sameLedger.onOpen = resume => {
      if (resume !== null) return;
      w.sameLedger.onOpen = null;
      w.state.accessEpoch++;
    };
  }],
  ['the message is about to be sent', w => { w.savedHooks.push(() => { w.state.accessEpoch++; }); }],
];

for (const [moment, regrantDuring] of regrants) {
  test(`a share granted again while ${moment} does not continue the old attempt`, async t => {
    const w = await sharedResumeWorld(t);
    await w.seedGoneConversation();
    regrantDuring(w);

    await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
    await w.runArmedRecoveries();

    assert.deepEqual([w.sameLedger.sends.length, w.markers()], [0, 1]);
    assert.ok(w.queue.projection(SESSION_ID).error);
    assert.equal(w.maker.getSession(SESSION_ID), undefined);

    await w.queue.retryLastError(SESSION_ID);
    await waitFor(() => w.sameLedger.sends.length === 1, 'an explicit retry is delivered');
    await w.runArmedRecoveries();
    assert.equal(w.sameLedger.sends.length, 1);
    assert.match(w.sameLedger.sends[0]!, /earlier-fact-149 /);
    assert.equal(occurrences(w.sameLedger.sends[0]!, 'current-question'), 1);
  });
}

test('a retried message whose delivery became unknown stays in the handed-over history', async t => {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  await w.refuseMarkers();
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.failed();
  await w.allowMarkers();

  w.sameLedger.failNextSend = true;
  await w.queue.retryLastError(SESSION_ID);
  await waitFor(() => w.sameLedger.sends.length === 1, 'the retried message leaves');
  await w.failed();
  assert.equal(w.rows().filter(row => row.clientId === 'current').length, 1);
  assert.equal(w.sameLedger.sends.length, 1);

  await w.sameExecPeer.loseRunRecords(path.join(w.workDir, 'records-after-restart'));
  await w.queue.retryLastError(SESSION_ID);
  await waitFor(() => w.handoffs().length === 2, 'history is handed over again');
  assert.match(w.handoffs()[1]!, /current-question/);
});

for (const [share, regrant] of [['is granted again', true], ['stays as it was', false]] as const) {
  test(`an offline computer after the history handover waits for an explicit retry when the share ${share}`, async t => {
    const w = await sharedResumeWorld(t);
    await w.seedGoneConversation();
    w.sameLedger.failFreshOpens = 1;

    await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
    await w.reported();
    if (regrant) w.state.accessEpoch++;
    const replays = w.automaticReplays();
    await w.runArmedRecoveries();

    assert.deepEqual([w.sameLedger.sends.length, w.markers()], [0, 1]);
    assert.deepEqual(replays, [0, 0, null]);
    assert.match(w.queue.projection(SESSION_ID).error!, /DEVICE_OFFLINE/);

    w.sameLedger.failFreshOpens = 1;
    await w.queue.retryLastError(SESSION_ID);
    await w.reported();
    assert.deepEqual(w.automaticReplays(), [0, 0, null]);

    await w.queue.retryLastError(SESSION_ID);
    await waitFor(() => w.sameLedger.sends.length === 1, 'an explicit retry is delivered');
    await w.runArmedRecoveries();
    assert.equal(w.sameLedger.sends.length, 1);
    assert.equal(occurrences(w.sameLedger.sends[0]!, 'current-question'), 1);
    assert.equal(occurrences(w.sameLedger.sends[0]!, 'earlier-fact-149 '), 1);
    assert.equal(w.markers(), 1);
  });
}

test('an offline computer after a refused reconnect handed history over waits for an explicit retry', async t => {
  const w = await sharedResumeWorld(t);
  await w.queue.enqueue(SESSION_ID, w.message('first', 'remember-this'));
  await waitFor(() => w.sameLedger.sends.length === 1, 'the first turn runs');
  await waitFor(() => w.maker.getSession(SESSION_ID)?.isTurnRunning() === false, 'the first turn ends');
  await waitFor(() => w.rows().some(row => row.role === 'assistant'), 'the first reply is saved');
  await w.sameExecPeer.loseRunRecords(path.join(w.workDir, 'records-after-restart'));
  w.sameLedger.failFreshOpens = 1;

  await w.queue.enqueue(SESSION_ID, w.message('picture', ''));
  await w.reported();
  w.state.accessEpoch++;
  const replays = w.automaticReplays();
  await w.runArmedRecoveries();

  assert.deepEqual([w.sameLedger.sends.length, w.markers()], [1, 1]);
  assert.deepEqual(replays, [0, 0, null]);
  assert.match(w.queue.projection(SESSION_ID).error!, /DEVICE_OFFLINE/);

  await w.queue.retryLastError(SESSION_ID);
  await waitFor(() => w.sameLedger.sends.length === 2, 'an explicit retry is delivered');
  await w.runArmedRecoveries();
  assert.equal(w.sameLedger.sends.length, 2);
  assert.equal(occurrences(w.sameLedger.sends[1]!, '"type":"image"'), 1);
  assert.match(w.sameLedger.sends[1]!, /remember-this/);
  assert.equal(w.markers(), 1);
});

test('an offline computer without a history handover still recovers on its own', async t => {
  const w = await sharedResumeWorld(t);
  w.sameLedger.failFreshOpens = 1;

  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.reported();
  assert.equal(w.automaticReplays()[0], 1);
  await w.runArmedRecoveries();

  assert.equal(w.sameLedger.sends.length, 1);
  assert.equal(w.markers(), 0);
});

for (const [share, regrant] of [['is granted again', true], ['stays as it was', false]] as const) {
  test(`a restart keeps the undelivered handover input held until the user releases it when the share ${share}`, async t => {
    const w = await sharedResumeWorld(t);
    await w.seedGoneConversation();
    w.sameLedger.failFreshOpens = 1;
    let savedAtOpen: ReturnType<typeof loadAgentInputQueueSnapshotState> | undefined;
    w.sameLedger.onOpen = resume => { if (resume === null) savedAtOpen ??= loadAgentInputQueueSnapshotState(SESSION_ID, { repair: false }); };
    await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
    await w.reported();
    assert.deepEqual((await savedAtOpen!).items.map(item => [item.clientId, item.held]), [['current', true]]);
    assert.equal(w.queue.projection(SESSION_ID).pendingQueue[0]!.held, undefined);
    if (regrant) w.state.accessEpoch++;

    const next = await w.restart();
    await w.startupResume(next);

    const restored = next.projection(SESSION_ID).pendingQueue;
    assert.equal(w.sameLedger.sends.length, 0);
    assert.deepEqual(restored.map((item: { clientId: string; held?: boolean; text: string; files?: unknown[] }) => [item.clientId, item.held, item.text, item.files?.length]), [['current', true, 'current-question', 1]]);

    await next.setHold(SESSION_ID, null, { releaseClientId: 'current' });
    await waitFor(() => w.sameLedger.sends.length === 1, 'the released input is delivered');
    assert.equal(occurrences(w.sameLedger.sends[0]!, 'current-question'), 1);
    assert.equal(occurrences(w.sameLedger.sends[0]!, 'earlier-fact-149 '), 1);
    assert.equal(w.markers(), 1);
  });
}

test('a new input typed over the undelivered one is also held across a restart', async t => {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  w.sameLedger.failFreshOpens = 2;
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.reported();
  await w.queue.enqueue(SESSION_ID, w.message('later', 'later-question'));
  await waitFor(() => w.sameLedger.failFreshOpens === 0, 'the later input is tried');
  await w.reported();
  assert.deepEqual(w.automaticReplays(), [0, 0, null]);
  w.state.accessEpoch++;

  const next = await w.restart();
  await w.startupResume(next);

  assert.equal(w.sameLedger.sends.length, 0);
  assert.deepEqual(next.projection(SESSION_ID).pendingQueue.map((item: { clientId: string; held?: boolean }) => [item.clientId, item.held]), [['later', true]]);
});

test('clearing the task lets a later unrelated input recover from an offline computer on its own', async t => {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  w.sameLedger.failFreshOpens = 1;
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.reported();

  w.clearTask();
  assert.deepEqual(w.queue.projection(SESSION_ID).pendingQueue, []);
  w.sameLedger.failFreshOpens = 1;
  await w.queue.enqueue(SESSION_ID, w.message('unrelated', 'unrelated-question'));
  await w.reported();
  assert.equal(w.automaticReplays()[0], 1);
  await w.runArmedRecoveries();

  assert.equal(w.sameLedger.sends.length, 1);
  assert.equal(occurrences(w.sameLedger.sends[0]!, 'current-question'), 0);
});

test('a restart still resumes an offline input that had no history handover', async t => {
  const w = await sharedResumeWorld(t);
  w.sameLedger.failFreshOpens = 1;
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.reported();

  const next = await w.restart();
  await w.startupResume(next);

  await waitFor(() => w.sameLedger.sends.length === 1, 'the restored input is delivered');
});

async function queuedBehindAnUnopenedSession(t: TestContext) {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  const gate = Promise.withResolvers<void>();
  w.sameLedger.freshOpenGate = gate.promise;
  w.sameLedger.failFreshOpens = 1;
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await waitFor(() => w.sameLedger.failFreshOpens === 0, 'the new conversation is being opened');
  await w.queue.enqueue(SESSION_ID, w.message('later', 'later-question'));
  gate.resolve();
  await w.reported();
  w.sameLedger.freshOpenGate = null;
  assert.deepEqual(w.queue.projection(SESSION_ID).pendingQueue.map((item: { clientId: string }) => item.clientId), ['current', 'later']);
  return w;
}

type QueuedRow = { clientId: string; held?: boolean };
const heldRows = (queue: Record<string, (...args: any[]) => any>) =>
  (queue.projection!(SESSION_ID).pendingQueue as QueuedRow[]).map(item => [item.clientId, item.held ?? false]);

for (const [snapshot, stale] of [['saved with the hold', false], ['left over without the hold', true]] as const) {
  test(`a restart sends nothing queued behind the handover when the queue was ${snapshot}`, async t => {
    const w = await queuedBehindAnUnopenedSession(t);
    if (stale) {
      const saved = await loadAgentInputQueueSnapshotState(SESSION_ID, { repair: false });
      await w.queue.dispose();
      await saveAgentInputQueueSnapshot(SESSION_ID, saved.items.map(({ held: _held, ...item }) => item));
    }
    w.state.accessEpoch++;

    const next = await w.restart();
    await w.startupResume(next);

    assert.equal(w.sameLedger.sends.length, 0);
    assert.deepEqual(heldRows(next), [['current', true], ['later', true]]);

    next.remove(SESSION_ID, 'current');
    await w.startupResume(next);
    assert.equal(w.sameLedger.sends.length, 0);
    assert.deepEqual(heldRows(next), [['later', true]]);
  });
}

test('a released input that finds the computer offline again after a restart waits for another release', async t => {
  const w = await queuedBehindAnUnopenedSession(t);
  const next = await w.restart();
  await w.startupResume(next);

  w.sameLedger.failFreshOpens = 1;
  await next.setHold(SESSION_ID, null, { releaseClientId: 'current' });
  await waitFor(() => w.sameLedger.failFreshOpens === 0, 'the released input is tried');
  await waitFor(() => !next.projection(SESSION_ID).turnInProgress && Boolean(next.projection(SESSION_ID).error), 'the failure is reported');
  w.state.accessEpoch++;
  const replays = [w.automaticReplays()[0], next.projection(SESSION_ID).autoResumePending ?? null];

  assert.deepEqual(replays, [0, null]);
  assert.equal(w.sameLedger.sends.length, 0);

  const again = await w.restart(next);
  await w.startupResume(again);
  assert.equal(w.sameLedger.sends.length, 0);
  assert.deepEqual(heldRows(again), [['current', true], ['later', true]]);

  await again.setHold(SESSION_ID, null, { releaseClientId: 'current' });
  await waitFor(() => w.sameLedger.sends.length === 1, 'the released input is delivered');
  assert.equal(occurrences(w.sameLedger.sends[0]!, 'current-question'), 1);
  assert.equal(occurrences(w.sameLedger.sends[0]!, 'later-question'), 0);
});

test('a restart after the handover was accepted resumes a queued input on its own', async t => {
  const w = await queuedBehindAnUnopenedSession(t);
  const saved = await loadAgentInputQueueSnapshotState(SESSION_ID, { repair: false });
  w.queue.remove(SESSION_ID, 'later');
  await w.queue.retryLastError(SESSION_ID);
  await waitFor(() => w.sameLedger.sends.length === 1, 'the handover is accepted');
  await waitFor(() => w.maker.getSession(SESSION_ID)?.isTurnRunning() === false, 'the turn ends');
  await waitFor(() => w.handoffConsumed(), 'the handover is marked delivered');
  await w.queue.dispose();
  await saveAgentInputQueueSnapshot(SESSION_ID, saved.items.filter(item => item.clientId === 'later').map(({ held: _held, ...item }) => item));

  const next = await w.restart();
  await w.startupResume(next);

  await waitFor(() => w.sameLedger.sends.length === 2, 'the restored input is delivered');
});

test('a restart after the task was cleared resumes a newly queued input on its own', async t => {
  const w = await queuedBehindAnUnopenedSession(t);
  w.clearTask();
  w.sameLedger.failFreshOpens = 1;
  await w.queue.enqueue(SESSION_ID, w.message('unrelated', 'unrelated-question'));
  await w.reported();

  const next = await w.restart();
  await w.startupResume(next);

  await waitFor(() => w.sameLedger.sends.length === 1, 'the restored input is delivered');
  assert.equal(occurrences(w.sameLedger.sends[0]!, 'current-question'), 0);
});

async function waitingForReleaseWithHandoverPending(t: TestContext) {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  w.sameLedger.failFreshOpens = 1;
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.reported();
  const next = await w.restart();
  await w.startupResume(next);
  assert.deepEqual([w.sameLedger.sends.length, w.markers()], [0, 1]);
  const release = () => next.setHold(SESSION_ID, null, { releaseClientId: 'current' });
  const failed = () => waitFor(() => !next.projection(SESSION_ID).turnInProgress && Boolean(next.projection(SESSION_ID).error), 'the attempt is refused');
  return { w, next, release, failed };
}

const continuationMoments: Array<[string, (w: SharedResumeWorld) => void]> = [
  ['the session is about to be created', w => { w.startHooks.push(() => { w.state.accessEpoch++; }); }],
  ['the new conversation has not yet captured access', w => {
    w.engineHooks.push(() => { w.state.accessEpoch++; return true; });
  }],
  ['the new conversation is being opened', w => {
    w.sameLedger.onOpen = () => { w.sameLedger.onOpen = null; w.state.accessEpoch++; };
  }],
  ['the message is about to be sent', w => { w.savedHooks.push(() => { w.state.accessEpoch++; }); }],
];

for (const [moment, regrantDuring] of continuationMoments) {
  test(`a released input does not continue the pending handover when the share is granted again while ${moment}`, async t => {
    const { w, next, release, failed } = await waitingForReleaseWithHandoverPending(t);
    regrantDuring(w);

    await release();
    await failed();

    assert.equal(w.sameLedger.sends.length, 0);
    assert.equal(w.maker.getSession(SESSION_ID), undefined);
    assert.equal(next.projection(SESSION_ID).autoResumePending ?? null, null);
    assert.equal(w.automaticReplays()[0], 0);

    await next.retryLastError(SESSION_ID);
    await waitFor(() => w.sameLedger.sends.length === 1, 'the reconfirmed input is delivered');
    assert.equal(occurrences(w.sameLedger.sends[0]!, 'current-question'), 1);
    assert.equal(occurrences(w.sameLedger.sends[0]!, 'earlier-fact-149 '), 1);
    assert.equal(w.markers(), 1);
  });
}

test('a released input continues the pending handover once while the share stays as it was', async t => {
  const { w, release } = await waitingForReleaseWithHandoverPending(t);

  await release();
  await waitFor(() => w.sameLedger.sends.length === 1, 'the released input is delivered');
  await waitFor(() => w.handoffConsumed(), 'the handover is marked delivered');

  assert.equal(w.sameLedger.sends.length, 1);
  assert.equal(occurrences(w.sameLedger.sends[0]!, 'earlier-fact-149 '), 1);
});

test('an explicit retry in the same process is bound to the access it started with', async t => {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  w.sameLedger.failFreshOpens = 1;
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.reported();
  w.savedHooks.push(() => { w.state.accessEpoch++; });

  await w.queue.retryLastError(SESSION_ID);
  await w.reported();
  await w.runArmedRecoveries();

  assert.equal(w.sameLedger.sends.length, 0);
  assert.equal(w.maker.getSession(SESSION_ID), undefined);
});

test('an open session does not carry the pending handover into a share granted again during the retry', async t => {
  const w = await sharedResumeWorld(t);
  await w.seedGoneConversation();
  w.savedHooks.push(() => { throw new Error('synthetic save refusal'); });
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.reported();
  assert.ok(w.maker.getSession(SESSION_ID));
  w.savedHooks.push(() => { w.state.accessEpoch++; });

  await w.queue.retryLastError(SESSION_ID);
  await w.reported();
  await w.runArmedRecoveries();

  assert.equal(w.sameLedger.sends.length, 0);
  assert.equal(w.maker.getSession(SESSION_ID), undefined);
});

function afterHandoverIsWritten(run: () => void) {
  const client = getCurrentDbClientSnapshot()!.client;
  const tx = client.tx;
  client.tx = (async (...args: Parameters<typeof tx>) => {
    const result = await tx.apply(client, args);
    if (args[0] === 'context.rebuild') {
      client.tx = tx;
      run();
    }
    return result;
  }) as typeof tx;
}

async function refusedReconnectTurn(t: TestContext) {
  const w = await sharedResumeWorld(t);
  await w.queue.enqueue(SESSION_ID, w.message('first', 'remember-this'));
  await waitFor(() => w.sameLedger.sends.length === 1, 'the first turn runs');
  await waitFor(() => w.maker.getSession(SESSION_ID)?.isTurnRunning() === false, 'the first turn ends');
  await waitFor(() => w.rows().some(row => row.role === 'assistant'), 'the first reply is saved');
  await w.sameExecPeer.loseRunRecords(path.join(w.workDir, 'records-after-restart'));
  return w;
}

for (const [path_, reconnect] of [['a reconnected task', true], ['a task opened cold', false]] as const) {
  test(`the handover written while the share was granted again reaches the explicit retry of ${path_}`, async t => {
    const w = reconnect ? await refusedReconnectTurn(t) : await sharedResumeWorld(t);
    if (!reconnect) await w.seedGoneConversation();
    const earlier = reconnect ? 'remember-this' : 'earlier-fact-149 ';
    const sent = w.sameLedger.sends.length;
    afterHandoverIsWritten(() => { w.state.accessEpoch++; });

    await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
    await w.reported();
    await w.runArmedRecoveries();
    assert.deepEqual([w.sameLedger.sends.length, w.markers()], [sent, 1]);

    await w.queue.retryLastError(SESSION_ID);
    await waitFor(() => w.sameLedger.sends.length === sent + 1, 'the explicit retry is delivered');

    const delivered = w.sameLedger.sends[sent]!;
    assert.ok(occurrences(delivered, earlier) >= 1);
    assert.equal(occurrences(delivered, 'End of rebuild note'), 1);
    assert.equal(occurrences(delivered, 'current-question'), 1);
    assert.equal(occurrences(delivered, '"type":"image"'), 1);
    await waitFor(() => w.handoffConsumed(), 'the handover is marked delivered');
    assert.equal(w.sameLedger.sends.length, sent + 1);
  });
}

test('a task cleared after the handover was written does not receive it', async t => {
  const w = await refusedReconnectTurn(t);
  afterHandoverIsWritten(() => { w.state.accessEpoch++; });
  await w.queue.enqueue(SESSION_ID, w.message('current', 'current-question'));
  await w.reported();

  w.clearTask();
  await w.queue.enqueue(SESSION_ID, { ...w.message('unrelated', 'unrelated-question'), expectedClearBoundaryMs: w.queue.orcaCoordinator().getClearBoundaryMs(SESSION_ID) });
  await waitFor(() => w.sameLedger.sends.length === 2, 'the new input is delivered');

  assert.equal(occurrences(w.sameLedger.sends[1]!, 'remember-this'), 0);
  assert.equal(occurrences(w.sameLedger.sends[1]!, 'unrelated-question'), 1);
});
