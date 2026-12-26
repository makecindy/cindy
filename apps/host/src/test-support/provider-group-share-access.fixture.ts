import fs from 'node:fs';
import type { TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import type { AgentEvent } from '@cindy/maker-core';
import {
  DEVICE_LINK_REVOCATION_COUNTS_V1, assertRevocationCurrent, captureRevocation, deviceLinkRevocationKey, type DeviceLinkCommittedSettings,
} from '@cindy/maker-shared/device-link-revocation';
import type { InvokeResultPayload, ProviderShareReceived } from '@cindy/device-link';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending,
  onAppSessionInvalidated, onAppSessionStable,
} from '../../../desktop/src/main/appSessionState.js';
import { PARITY_ENDPOINT, parityRow } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { ProviderGroupPickResult } from '../../../desktop/src/main/provider-group/router.js';
import { providerGroupMemberKey, type ProviderGroupMember } from '../../../desktop/src/shared/providerGroup.js';
import { createProviderGroupDeviceDispatch } from '../agent/wave4/providerGroup/deviceDispatchCore.js';
import type { ProviderGroupShareAdmission } from '../agent/wave4/providerGroup/shareHandoffCore.js';
import { createHostProviderGroupShareOutbound } from '../assembly/provider-group-share-outbound.js';
import type { HostProviderShareBoundary } from '../assembly/provider-share-boundary.js';
import { createHostProviderShareCommand } from '../assembly/provider-share-command.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { lifoCleanup } from './cleanup.mjs';
import { LOCAL, owner as OWNER, providerGroupFixture } from './provider-group-fixture.js';
import { OWNER_DEVICE, SHARE, sharePeers } from './share-executor-peers.js';
import { waitFor } from './share-guest-outbound-owner.js';

const GROUP = 'group-share';
const PROVIDER = 'anthropic-shared';
const MODEL = 'claude-opus';
const EXECUTOR = 'exec-1';
const SHARE_DEVICE = `share:${SHARE}`;
const MEMBER_KEY = providerGroupMemberKey(SHARE_DEVICE, PROVIDER);

export const FIRST = 's-local';
export const SECOND = 's-remote';
export const RENEW_MS = 20 * 60_000;

type Shared = Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
type Reply = { rows: ProviderShareReceived[] } | { status: number } | { offline: true };

export function receivedShare(patch: Partial<ProviderShareReceived> = {}) {
  return { ...parityRow(SHARE, 'member-1'), hostDeviceId: OWNER_DEVICE, ...patch } as ProviderShareReceived;
}

export interface GroupShareAccessOptions {
  boundary?(state: { connected: boolean; held: boolean; hold: number }): Pick<HostProviderShareBoundary, 'lifecycle' | 'relay'>;
}

export async function groupShareAccess(context: TestContext, options: GroupShareAccessOptions = {}) {
  const t = lifoCleanup(context);
  const { profile } = await providerGroupFixture(t);
  const workDir = fs.mkdtempSync(profile + '-share-work-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const database = getCurrentDbClientSnapshot()!.client.drizzle;
  const updateSession = (sessionId: string, patch: Partial<typeof sessions.$inferInsert>) => {
    database.update(sessions).set(patch).where(eq(sessions.id, sessionId)).run();
  };
  for (const id of [FIRST, SECOND]) {
    updateSession(id, { status: 'active', agentKind: 'cc', model: MODEL, workingDir: workDir, workspaceKind: 'project', providerId: GROUP });
  }

  const p = sharePeers(t, { executorDevice: EXECUTOR, locates: true });
  const state = {
    connected: true, held: false, hold: 0, policy: 0, closes: 0,
    reply: { rows: [receivedShare()] } as Reply,
    catalog: { ok: true, result: { providers: [] } } as InvokeResultPayload,
  };
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, _request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    if (!url.endsWith('/provider-shares/received')) return Response.json({ shares: [] });
    const { reply } = state;
    if ('offline' in reply) throw new TypeError('fetch failed');
    if ('status' in reply) return Response.json({ error: { code: 'HTTP_' + reply.status, message: 'fixture' } }, { status: reply.status });
    return Response.json({ shares: reply.rows });
  });

  const scope = () => ({ ownerId: activeOwnerScopeKey(), profileKey: profile });
  const settings = (): DeviceLinkCommittedSettings => ({
    status: 'ready', ...scope(), disabledControlDeviceIds: [],
    evidence: { format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: { [deviceLinkRevocationKey(['share', SHARE])]: state.closes } },
  });
  const boundaries = new Set<() => void>();
  const supplied = options.boundary?.(state);
  const lifecycle = supplied?.lifecycle ?? {
    connected: () => state.connected,
    onBoundary(listener: () => void) {
      boundaries.add(listener);
      const offs = [onAppSessionInvalidated(listener), onAppSessionStable(listener)];
      return () => { boundaries.delete(listener); for (const off of offs) off(); };
    },
    lists: {
      endpoint: () => PARITY_ENDPOINT, authRealm: () => 'global' as const,
      authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), getActiveDataOwnerPushStamp().dataOwnerId]),
      ownerScopeKey: activeOwnerScopeKey, ownerLifetime: getDataOwnerLifetime, ownerPushStamp: getActiveDataOwnerPushStamp,
      shareOwnerKey: () => `cloud:${getActiveDataOwnerPushStamp().dataOwnerId}`,
      isAuthenticated: () => true, isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: () => state.held,
      encryptedSharing: () => false, sharingPolicyGeneration: () => state.policy,
    },
    owned: { selfDeviceId: () => 'this-mac', profileHoldGeneration: () => state.hold },
  };
  const command = createHostProviderShareCommand({
    lifecycle: {
      ...lifecycle,
      userDataDir: profile,
      onMembershipChange: () => () => {},
      effects: {
        activeControllers: () => [], async forgetDirect() { return false; }, async abortControllers() {}, async purgeControllers() {},
        async pruneReshares() {}, async reconcileLinked() {}, async withWriter(work) { await work(() => {}); },
      },
      lists: {
        ...lifecycle.lists,
        serverApi: createHostServerApi({ token: () => 'synthetic-group-share-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
      },
      owned: { ...lifecycle.owned, remoteControlEnabled: () => true, providerRemote: () => true },
      directory: {
        revocation: () => ({
          capture: target => captureRevocation(target, settings(), scope()),
          assertCurrent: capture => { assertRevocationCurrent(capture, settings(), scope()); },
        }),
        async read(read) { read.assertCurrent(); return state.catalog; },
      },
    },
    authority: { lease: () => ({ profile, assertCurrent() {} }), leaseProfile: () => profile },
    relay: supplied?.relay ?? { online: () => state.connected, onChanged: () => () => {} },
  });
  t.after(() => command.stop());

  const combo = createHostProviderGroupShareOutbound({
    writable: () => true,
    held: () => state.held,
    holdGeneration: () => state.hold,
    shareDirectory: command.group.shareDirectory,
    changes: [command.group.onReceivedChanged],
    link: p.deps.link, sameRegion: p.deps.sameRegion,
    setTimer: p.deps.setTimer, now: p.deps.now, monotonic: p.deps.monotonic,
    deviceStarter: async () => { throw new Error('A shared conversation reached the same-account starter'); },
    readProviderGroupBinding: () => null,
    rgPath: () => 'rg', mcpProviders: [], prepareMcpBridge: async () => null, disabledSkillPaths: () => [],
  });
  t.after(() => combo.dispose());

  const member = {
    ...LOCAL, key: MEMBER_KEY, kind: 'share', agentDeviceId: SHARE_DEVICE, providerId: PROVIDER,
  } as unknown as ProviderGroupMember;
  const rowOf = (sessionId: string) => database.select().from(sessions).where(eq(sessions.id, sessionId)).get()!;
  const dispatch = createProviderGroupDeviceDispatch({
    owner: () => (getActiveDataOwnerPushStamp().dataOwnerId === OWNER ? OWNER : null),
    held: () => state.held,
    holdGeneration: () => state.hold,
    link: () => null,
    shareAccess: combo.shareAccess,
    readGroup: id => (id === GROUP ? { members: [member] } : null),
    readBinding: () => ({ providerId: GROUP }),
    async writeRoute(sessionId, next, _expected, beforeWrite) {
      beforeWrite();
      updateSession(sessionId, next);
      return true;
    },
  });
  const starter = dispatch.guardStarter(combo.starter.startDeviceAgentSession);

  const boundary = () => { for (const listener of [...boundaries]) listener(); };
  const listed = () => {
    try { return command.group.receivedShares()?.list().some(row => row.shareId === SHARE && row.status === 'active') === true; } catch { return false; }
  };
  const ready = () => waitFor(listed, 'a confirmed share directory');
  const refresh = async (reply: Reply) => {
    state.reply = reply;
    await command.group.receivedShares()!.requests().refresh('test');
  };

  const admit = (sessionId: string) => {
    const admission = combo.handoff.admit(
      { kind: 'member', member, resolved: [] } as unknown as Extract<ProviderGroupPickResult, { kind: 'member' }>,
      { sessionId, agentKind: 'cc', model: MODEL, exclude: new Set(), controller: null },
    );
    if (admission.kind !== 'share') throw new Error('The shared member was not admitted: ' + JSON.stringify(admission));
    return admission;
  };
  const handoff = (sessionId: string, admission: Shared) => combo.handoff.handoff(sessionId, admission, () => {}, new AbortController().signal);
  const reserve = async (sessionId: string) => {
    const row = rowOf(sessionId);
    const reserved = await dispatch.reserveTarget({
      sessionId, source: null, phase: row.sdkSessionId ? 'continue' : 'first', row: row as never, signal: new AbortController().signal,
      assertSessionCurrent() {}, assertCallerCurrent() {}, registerReplyCheck() {},
    }, { providerId: PROVIDER, agentDeviceId: SHARE_DEVICE, memberKey: MEMBER_KEY }, () => {},
    { providerId: row.providerId, agentDeviceId: row.agentDeviceId });
    if (!reserved) throw new Error('The shared computer was not reserved');
    await reserved.persistRoute(() => {});
    return reserved;
  };
  const launch = (sessionId: string) => {
    const resumeSessionId = rowOf(sessionId).sdkSessionId;
    return dispatch.runReserved(sessionId, () => starter({
      deviceId: SHARE_DEVICE, agentKind: 'claude-code',
      options: { sessionId, workingDir: workDir, model: MODEL, providerId: PROVIDER, ...(resumeSessionId ? { resumeSessionId } : {}) },
    }));
  };

  const executor = p.machines.get(EXECUTOR)!.state;
  const begin = async (sessionId: string, text: string) => {
    const admission = admit(sessionId);
    const allocated = await handoff(sessionId, admission);
    const reserved = await reserve(sessionId);
    const handle = await launch(sessionId);
    const events: AgentEvent[] = [];
    void (async () => { for await (const event of handle.events()) events.push(event); })();
    const say = async (message: string) => {
      const sent = executor.sends.length;
      const sending = handle.send({ type: 'user', content: message });
      sending.catch(() => undefined);
      await waitFor(() => executor.sends.length > sent, 'the message to reach the shared computer');
      return sending;
    };
    await say(text);
    return {
      admission, allocated, handle, events, say,
      async answer(reply: string) {
        const done = () => events.filter(event => event.type === 'done').length;
        const before = done();
        executor.emit!({ type: 'text', source: 'claude-code', data: { text: reply, isFinal: true } } as AgentEvent);
        executor.emit!({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
        await waitFor(() => done() > before, 'the shared turn to finish');
      },
      async finish() {
        updateSession(sessionId, { sdkSessionId: handle.id });
        await handle.close({ reason: 'navigation' });
        reserved.release();
      },
      release: () => { reserved.release(); },
    };
  };

  await command.start();
  await ready();
  return {
    p, state, command, combo, executor, boundary, ready, refresh, admit, handoff, reserve, launch, begin,
    authorized: (sessionId: string, admission: Shared) => combo.handoff.authorized(sessionId, admission),
    allocations: (sessionId: string) => p.ledger.allocations.filter(row => row.sessionId === sessionId).length,
    executorWrites: () => p.wire.writes.filter(write => write.peer === p.peerOf(EXECUTOR) && write.op !== 'poll' && write.op !== 'caps').length,
    lastResumed() {
      const open = p.wire.writes.findLast(write => write.op === 'open') as unknown as { payload: { json: { options: { resumeSessionId?: string } } } };
      return open.payload.json.options.resumeSessionId ?? null;
    },
    holdNextAllocation() {
      const entered = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
      p.ledger.allocateHook = async () => {
        p.ledger.allocateHook = null;
        entered.resolve();
        await released.promise;
      };
      return { entered: entered.promise, release: () => { released.resolve(); } };
    },
    async switchAccount(during: () => void) {
      commitVolatileAppSession('cloud', 'another-group-share-owner', true);
      during();
      commitVolatileAppSession('cloud', OWNER, true);
      await ready();
    },
  };
}

export type GroupShareAccess = Awaited<ReturnType<typeof groupShareAccess>>;
export type GroupShareTurn = Awaited<ReturnType<GroupShareAccess['begin']>>;
