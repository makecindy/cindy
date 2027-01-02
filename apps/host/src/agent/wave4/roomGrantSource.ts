import { createHash, randomUUID } from 'node:crypto';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { chatGroupManagementActor } from '@cindy/maker-shared/botGroupPresentation';
import { getActiveAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { chatId, type Snapshot } from '../../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { createHostGroupEntry } from '../group-entry.js';
import type { ChatChange } from '../group-changes.js';
import type { createGroupRoomsExecutionRuntime } from './groupRoomsExecutionRuntime.js';

type Capture = Parameters<typeof createGroupRoomsExecutionRuntime>[0]['capture'];
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
interface Ports {
  profile: string;
  realm(): string;
  admission(): Lease | null;
  groupEntry(): Pick<ReturnType<typeof createHostGroupEntry>, 'retainRoomGrant'> | null;
}
type Scope = RequestDocumentScope & { assertBeforeCommit(): void };

const declarations = {
  'maker:bot-group:create': 'create',
  'maker:bot-group:get': 'read',
  'maker:bot-group:update': 'manage',
  'maker:bot-group:set-members': 'manage',
  'maker:bot-group:delete': 'leave',
  'maker:bot-group:continue': 'execute',
  'maker:bot-group:stop': 'execute',
  'maker:bot-group:plan-start': 'execute',
  'maker:bot-group:plan-edit': 'execute',
  'maker:bot-group:plan-retry': 'execute',
  'maker:bot-group:plan-continue': 'execute',
  'maker:bot-group:plan-dismiss': 'execute',
  'maker:chat-server:acceptInvite': 'join',
  'maker:chat-server:createInvite': 'invite',
  'maker:chat-server:followThread': 'chat',
  'maker:chat-server:manage': 'manage',
  'maker:chat-server:mask': 'mask',
  'maker:chat-server:mentions': 'mentions',
  'maker:chat-server:ownedBots': 'actor',
  'maker:chat-server:react': 'chat',
  'maker:chat-server:reply': 'chat',
  'maker:chat-server:reply:v2': 'chat',
  'maker:chat-server:revokeInvite': 'invite',
  'maker:chat-server:shareToMain': 'chat',
  'maker:chat-server:listThreads': 'read',
  'maker:chat-server:previewInvite': 'preview',
  'maker:chat-server:readers': 'read',
  'maker:chat-server:reactors': 'read',
  'maker:chat-server:reactors-page': 'read',
  'maker:chat-server:thread': 'thread',
} as const;
type Channel = keyof typeof declarations;
type EffectiveAction = typeof declarations[Channel] | 'unarchive' | 'hide' | 'direct-read' | 'list-join-requests' | 'decide-join-request' | 'withdraw-join-request';
const localChannels = new Set<Channel>(['maker:bot-group:create', 'maker:bot-group:update', 'maker:bot-group:set-members',
  'maker:bot-group:delete', 'maker:bot-group:continue', 'maker:bot-group:stop']);
const joinDispatchRoutes = new Set(['/public-addresses/join', '/invite-links/accept', '/public-addresses/request', '/invite-links/request']);
const registrations = new WeakMap<DocumentRegistration, string>();
function deny(): never { throwIpcError('PERMISSION_DENIED', 'Original room authorization required'); }
function registrationId(registration: DocumentRegistration) {
  const id = registrations.get(registration) ?? randomUUID();
  registrations.set(registration, id);
  return id;
}
function groupIdOf(input: unknown) {
  return chatId.parse(
    typeof input === 'string' ? input : input && typeof input === 'object' && 'groupId' in input ? input.groupId : undefined);
}
function actionRequestIdOf(input: unknown) {
  const action = input && typeof input === 'object' && 'action' in input && input.action && typeof input.action === 'object'
    ? input.action as { requestId?: unknown } : null;
  return chatId.parse(action?.requestId);
}
function roomOf(action: EffectiveAction, input: unknown) {
  if (action === 'withdraw-join-request') {
    groupIdOf(input);
    return undefined;
  }
  return action === 'create' || action === 'preview' || action === 'join' || action === 'actor' ? undefined : groupIdOf(input);
}

function prefetchLocal(ports: Ports, original: DocumentRegistration, ctx: HostIpcHandlerContext, scope: Scope, channel: Channel,
  input: unknown) {
  const { registration } = scope;
  const { document, owner: { dataOwnerId: owner, ownerGeneration } } = registration;
  const { assertCallerAuthorized, registerReplyCheck, onReplyFinished } = ctx;
  const lease = ports.admission(), realm = ports.realm();
  const db = getCurrentDbClientSnapshot();
  if (registration !== original || !localChannels.has(channel) || !lease || !realm || !owner || db?.userId !== owner ||
    ctx.caller !== 'local' || !document || !assertCallerAuthorized || !registerReplyCheck || !onReplyFinished) deny();
  const action = declarations[channel];
  const room = roomOf(action, input);
  const admitted = captureDomainAdmission(ports.profile, lease);
  const signal = AbortSignal.any([scope.signal, ctx.signal, registration.signal]);
  let retired = false, running = false, used = false;
  const delivery = () => {
    signal.throwIfAborted();
    const session = getActiveAppSession();
    if (retired || session.mode !== 'local' || session.dataOwnerId !== owner || session.generation !== ownerGeneration ||
      scope.registration !== registration || ctx.callerDocument !== document || ctx.owner.dataOwnerId !== owner ||
      ctx.owner.ownerGeneration !== ownerGeneration || ports.admission() !== lease || ports.realm() !== realm ||
      db !== getCurrentDbClientSnapshot()) deny();
    assertCallerAuthorized();
    scope.assertCurrent();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else admitted();
  };
  const before = () => { delivery(); scope.assertBeforeCommit(); admitted(); };
  before();
  const release = () => { retired = true; };
  signal.addEventListener('abort', release, { once: true });
  onReplyFinished(() => { release(); signal.removeEventListener('abort', release); });
  const principal = JSON.stringify([lease.profile, realm, owner, ownerGeneration, 'local', registrationId(registration)]);
  const requestId = randomUUID();
  const revision = 'local:' + action;
  const assertReadable = (id?: string) => { if (id !== room) deny(); delivery(); };
  const assertWritable = (id?: string) => { if (!running) deny(); assertReadable(id); before(); };
  const authority = Object.freeze({ principal, requestId, receiptLifetime: signal, assertReadable, assertWritable });
  const capture: Capture = (request, id) => {
    if (request !== ctx) deny();
    assertReadable(id);
    return { authority, revision, assertGrantCurrent: delivery };
  };
  registerReplyCheck(() => { try { delivery(); return true; } catch { return false; } });
  return {
    capture,
    snapshot: undefined,
    run<T>(execute: () => T) {
      delivery();
      if (used) deny();
      used = running = true;
      return execute();
    },
  };
}

function manageActionOf(channel: Channel, input: unknown) {
  if (channel !== 'maker:chat-server:manage') return null;
  const record = input && typeof input === 'object' && !Array.isArray(input)
    ? input as { action?: unknown } : null;
  return record?.action && typeof record.action === 'object' && !Array.isArray(record.action)
    ? record.action as {
      type?: unknown; archived?: unknown; action?: unknown; conversationKind?: unknown; transferToActorId?: unknown;
    } : null;
}

function resolveEffectiveAction(channel: Channel, input: unknown): EffectiveAction {
  if (channel !== 'maker:chat-server:manage') return declarations[channel];
  const action = manageActionOf(channel, input);
  switch (action?.type) {
    case 'update':
    case 'groupAvatar':
    case 'lockTopic':
    case 'transfer':
    case 'dissolve':
      return 'manage';
    case 'listJoinRequests':
      return 'list-join-requests';
    case 'decideJoinRequest':
      return 'decide-join-request';
    case 'withdrawJoinRequest':
      return 'withdraw-join-request';
    case 'archive':
      return action.archived === false ? 'unarchive' : 'manage';
    case 'hide':
      return 'hide';
    case 'member':
      if (action.action === 'leave') return 'leave';
      if (action.action === 'ban' || action.action === 'unban' || action.action === 'role') return 'manage';
      return 'chat';
    case 'read':
      return action.conversationKind === 'direct' ? 'direct-read' : 'chat';
    default:
      return 'chat';
  }
}

function isWritableCall(action: EffectiveAction, input: unknown): boolean {
  if (action === 'preview' || action === 'read' || action === 'actor' || action === 'list-join-requests') return false;
  if (action === 'thread') {
    return !!input && typeof input === 'object' && 'markRead' in input && input.markRead === true
      && !('before' in input && input.before);
  }
  if (action === 'mask') {
    return !!input && typeof input === 'object' && 'action' in input && input.action !== undefined;
  }
  if (action === 'mentions') {
    return !!input && typeof input === 'object' && 'readIds' in input && input.readIds !== undefined;
  }
  return true;
}

function revisionOf(snapshot: Snapshot, room: string, self: string, action: EffectiveAction) {
  const { room: group, members } = snapshot;
  const allowArchived = action === 'unarchive' || action === 'hide' || action === 'leave' || action === 'list-join-requests';
  const allowDissolved = action === 'hide';
  if (group.id !== room || (!allowArchived && group.archived !== false) || (!allowDissolved && group.dissolved_at)
    || (group.state !== undefined && group.state !== 'joined')
    || !Number.isSafeInteger(group.revision) || group.revision < 1 || new Set(members.map(m => m.id)).size !== members.length) deny();
  const member = members.find(m => m.id === self);
  if (!member || member.kind !== 'human' || member.state !== 'joined' || member.ownerActorId !== self ||
    !['owner', 'admin', 'member', 'guest'].includes(member.role)) deny();
  if ((action === 'manage' || action === 'unarchive' || action === 'list-join-requests' || action === 'decide-join-request')
    && !chatGroupManagementActor(members, self)) deny();
  if (member.role === 'guest' && action !== 'leave' && action !== 'hide' && action !== 'direct-read' && (member.guestAccess !== 'tools' &&
    (member.guestAccess !== 'chat' || action === 'execute'))) deny();
  const access = members.filter(m => m.state === 'joined').map(m => {
    if (m.kind === 'bot' || m.role === 'guest' || m.accessRevision !== undefined || m.guestAccess !== undefined) {
      if (!Number.isSafeInteger(m.accessRevision) || m.accessRevision < 0 || !['none', 'chat', 'tools'].includes(m.guestAccess)) deny();
    }
    return [m.id, m.kind, m.ownerActorId, m.role, m.guestAccess, m.accessRevision];
  }).sort(([a], [b]) => String(a).localeCompare(String(b)));
  return createHash('sha256').update(JSON.stringify([self, room, group.revision, access])).digest('hex');
}

export function createRoomGrantSource(ports: Ports, original: DocumentRegistration) {
  return async function prefetch(ctx: HostIpcHandlerContext, scope: Scope, channel: Channel, input: unknown) {
    if (scope.registration !== original || !ports.admission() || !ports.realm()) deny();
    if (getActiveAppSession().mode === 'local') return prefetchLocal(ports, original, ctx, scope, channel, input);
    const { registration } = scope;
    const { document, owner: { dataOwnerId: owner, ownerGeneration } } = registration;
    const { assertCallerAuthorized, registerReplyCheck, onReplyFinished } = ctx;
    const entry = ports.groupEntry(), lease = ports.admission(), realm = ports.realm();
    const db = getCurrentDbClientSnapshot();
    if (registration !== original || !Object.hasOwn(declarations, channel) || !entry || !lease || !realm || !owner || db?.userId !== owner ||
      ctx.caller !== 'local' || !document || !assertCallerAuthorized || !registerReplyCheck || !onReplyFinished) deny();
    const action = resolveEffectiveAction(channel, input);
    const room = roomOf(action, input);
    const targetRoom = action === 'withdraw-join-request' ? groupIdOf(input) : undefined;
    const targetRequestId = action === 'decide-join-request' ? actionRequestIdOf(input) : undefined;
    const writable = isWritableCall(action, input);
    const requiresAdmission = writable || channel === 'maker:bot-group:get';
    const admitted = requiresAdmission ? captureDomainAdmission(ports.profile, lease) : null;
    const signal = AbortSignal.any([scope.signal, ctx.signal, registration.signal]);
    let retired = false;
    const delivery = () => {
      signal.throwIfAborted();
      const session = getActiveAppSession();
      if (retired || session.mode !== 'cloud' || session.dataOwnerId !== owner || session.generation !== ownerGeneration ||
        scope.registration !== registration || ctx.callerDocument !== document || ctx.owner.dataOwnerId !== owner ||
        ctx.owner.ownerGeneration !== ownerGeneration || ports.admission() !== lease || ports.groupEntry() !== entry ||
        ports.realm() !== realm || db !== getCurrentDbClientSnapshot()) deny();
      assertCallerAuthorized();
      scope.assertCurrent();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else if (admitted) admitted();
      else lease.assertCurrent();
    };
    const before = () => { delivery(); if (admitted) { scope.assertBeforeCommit(); admitted(); } };
    before();
    const manageAction = manageActionOf(channel, input);
    const leaveTransferTarget = manageAction?.type === 'member' && manageAction.action === 'leave'
      && typeof manageAction.transferToActorId === 'string' && manageAction.transferToActorId.length > 0
      ? manageAction.transferToActorId : undefined;
    type TrackedEffect = {
      type: string;
      target?: string;
      transferTargets?: ReadonlySet<string>;
      archive?: boolean;
      dissolve?: boolean;
      transfer?: boolean;
      leave?: boolean;
      botAccess?: boolean;
      joinDecision?: boolean;
      committed: boolean;
      observed: boolean;
    };
    const effects = new Map<string, TrackedEffect>();
    const invalidate = (change?: ChatChange) => {
      const data = change?.data as Record<string, unknown> | undefined;
      const id = change?.operationId ?? data?.operationId;
      const effect = typeof id === 'string' && effects.get(id);
      const actorId = typeof data?.actorId === 'string'
        ? data.actorId
        : (change?.type === 'membership.changed' && typeof change.entityId === 'string' && change.entityId !== room
          ? change.entityId
          : undefined);
      const targetMatch = !effect || (effect.transferTargets
        ? typeof actorId === 'string' && effect.transferTargets.has(actorId)
        : !effect.target || effect.target === actorId);
      const stayAllowed = (data?.state === undefined || data?.state === 'joined')
        && (data?.action === undefined || data?.action === 'joined');
      const leaveAllowed = (data?.state === 'left'
          || (data?.state === undefined && (data?.action === 'leave' || data?.action === 'left')))
        && (data?.action === undefined || data?.action === 'leave' || data?.action === 'left');
      const selfStateAllowed = actorId !== pin.self
        || change?.type === 'conversation.updated'
        || Boolean(effect && (effect.botAccess === true
          || (effect.leave === true && leaveAllowed)
          || (effect.transfer === true && !effect.leave && stayAllowed)));
      const nonSelfTransferAllowed = !effect || !effect.transfer || actorId === pin.self || stayAllowed;
      if (effect && effect.joinDecision === true) {
        const applicantMembership = change?.type === 'membership.changed'
          && typeof actorId === 'string' && actorId !== pin.self;
        const roomCountUpdate = change?.type === 'conversation.updated'
          && data?.archived !== true && !data?.dissolvedAt;
        if (applicantMembership || roomCountUpdate) effect.observed = true;
        else retired = true;
      } else if (effect && effect.type === change?.type
        && (data?.archived === undefined || effect.archive === undefined || data.archived === effect.archive)
        && targetMatch
        && (!data?.dissolvedAt || effect.dissolve === true)
        && (data?.role === undefined || effect.transfer === true)
        && ((data?.accessRevision === undefined && data?.guestAccess === undefined) || effect.botAccess === true)
        && selfStateAllowed
        && nonSelfTransferAllowed) effect.observed = true;
      else retired = true;
    };
    const options = channel === 'maker:bot-group:get' && input && typeof input === 'object' && 'options' in input ? input.options : undefined;
    const direct = !!options && typeof options === 'object' && 'conversationKind' in options && options.conversationKind === 'direct';
    const pin = entry.retainRoomGrant(room, invalidate, channel === 'maker:bot-group:get'
      ? { kind: direct ? 'direct' : 'group', detail: true }
      : action === 'direct-read' ? { kind: 'direct' } : undefined);
    const lifetime = AbortSignal.any([signal, pin.connection.signal]);
    const release = () => {
      retired = true;
      lifetime.removeEventListener('abort', release);
      pin.release();
    };
    lifetime.addEventListener('abort', release, { once: true });
    try {
      onReplyFinished(release);
      const snapshot = await pin.prefetch(lifetime, before, requiresAdmission);
      before();
      const revision = room ? revisionOf(snapshot ?? deny(), room, pin.self, action) : action;
      const principal = JSON.stringify([lease.profile, realm, owner, ownerGeneration, pin.self, registrationId(registration)]);
      const assertGrantCurrent = () => {
        delivery();
        pin.check();
        for (const effect of effects.values()) if (effect.observed && !effect.committed) deny();
      };
      const assertReadable = (id?: string) => { if (id !== room) deny(); assertGrantCurrent(); };
      const requestId = randomUUID();
      const assertWritable = (id?: string) => {
        pin.assertRequest(requestId);
        if (!writable) deny();
        assertReadable(id);
        before();
        pin.assertWritable();
      };
      const authority = Object.freeze({ principal, requestId, receiptLifetime: pin.connection.signal,
        assertReadable, assertWritable, assertDeliveryCurrent: assertReadable });
      const capture: Capture = (request, id) => {
        if (request !== ctx) deny();
        assertReadable(id);
        return { authority, revision, assertGrantCurrent };
      };
      let singleDispatched = false;
      const ownedOwnerIds = new Set(snapshot?.members
        .filter(member => member.state === 'joined' && member.role === 'owner'
          && (member.id === pin.self || member.ownerActorId === pin.self))
        .map(member => member.id) ?? []);
      let leaveArchived = false;
      let leaveTransfer: TrackedEffect | null = null;
      let leaveMember: { id: string; effect: TrackedEffect } | null = null;
      let leaveRetried = false;
      const trackDispatch = (route: string, method: string, body: unknown) => {
        assertWritable(room);
        const data = body as Record<string, unknown> | undefined;
        const id = data?.operationId;
        if (action === 'join') {
          if (method !== 'POST' || !joinDispatchRoutes.has(route)) deny();
          return () => {};
        }
        if (action === 'withdraw-join-request') {
          if (singleDispatched || method !== 'DELETE' || !targetRoom || route !== '/conversations/' + targetRoom + '/join-requests/mine') deny();
          singleDispatched = true;
          return () => {};
        }
        if (action === 'decide-join-request') {
          if (!room || !targetRequestId || typeof id !== 'string'
            || method !== 'POST' || route !== '/conversations/' + room + '/join-requests/' + targetRequestId + '/decide') deny();
          const effect: TrackedEffect = { type: 'conversation.updated', joinDecision: true, committed: false, observed: false };
          effects.set(id, effect);
          return () => { effect.committed = true; };
        }
        const patch = !!room && method === 'PATCH' && route === '/conversations/' + room;
        const members = !!room && method === 'POST' && route === '/conversations/' + room + '/members';
        const dissolve = !!room && method === 'POST' && route === '/conversations/' + room + '/dissolve';
        const transfer = !!room && method === 'POST' && route === '/conversations/' + room + '/transfer';
        const botAccess = !!room && method === 'POST' && route === '/conversations/' + room + '/bot-access';
        const nickname = !!room && method === 'POST' && route === '/conversations/' + room + '/nickname';
        const assistantDevice = !!room && method === 'POST' && route === '/conversations/' + room + '/assistant-device';
        if (action === 'leave') {
          if (!room || typeof id !== 'string' || !id) deny();
          if (patch && channel === 'maker:bot-group:delete' && data?.archived === true
            && !leaveArchived && !leaveTransfer && !leaveMember) {
            const effect: TrackedEffect = { type: 'conversation.updated', archive: true, committed: false, observed: false };
            leaveArchived = true;
            effects.set(id, effect);
            return () => { effect.committed = true; };
          }
          if (transfer && channel === 'maker:chat-server:manage' && ownedOwnerIds.size > 0 && leaveTransferTarget
            && data?.actorId === leaveTransferTarget && !leaveArchived && !leaveTransfer && !leaveMember) {
            const effect: TrackedEffect = {
              type: 'membership.changed',
              target: leaveTransferTarget,
              transferTargets: new Set([leaveTransferTarget, ...ownedOwnerIds]),
              transfer: true,
              committed: false,
              observed: false,
            };
            leaveTransfer = effect;
            effects.set(id, effect);
            return () => { effect.committed = true; };
          }
          if (members && data?.action === 'leave' && data?.actorId === pin.self && !leaveArchived) {
            const atomicTransfer = data?.transferOwnerTo;
            if (atomicTransfer !== undefined) {
              if (channel !== 'maker:chat-server:manage' || ownedOwnerIds.size === 0 || !leaveTransferTarget
                || atomicTransfer !== leaveTransferTarget || leaveTransfer || leaveMember) deny();
              const effect: TrackedEffect = {
                type: 'membership.changed',
                target: pin.self,
                transferTargets: new Set([pin.self, leaveTransferTarget]),
                transfer: true,
                leave: true,
                committed: false,
                observed: false,
              };
              leaveMember = { id, effect };
              effects.set(id, effect);
              return () => { effect.committed = true; };
            }
            if (leaveTransfer && !leaveTransfer.committed) deny();
            if (leaveMember) {
              if (channel !== 'maker:chat-server:manage' || leaveMember.id !== id
                || leaveMember.effect.committed || leaveMember.effect.observed || leaveMember.effect.transfer || leaveRetried) deny();
              leaveRetried = true;
              const { effect } = leaveMember;
              return () => { effect.committed = true; };
            }
            if (effects.has(id)) deny();
            const effect: TrackedEffect = {
              type: 'membership.changed', target: pin.self, transfer: false, leave: true, committed: false, observed: false,
            };
            leaveMember = { id, effect };
            effects.set(id, effect);
            return () => { effect.committed = true; };
          }
          deny();
        }
        if (typeof id !== 'string' || !room) return () => {};
        let effect: TrackedEffect | undefined;
        if (patch && (action === 'manage' || action === 'unarchive')) {
          effect = { type: 'conversation.updated', archive: data?.archived === true, committed: false, observed: false };
        } else if (members && (action === 'manage' || action === 'chat')) {
          effect = { type: 'membership.changed', target: String(data?.actorId), transfer: typeof data?.transferOwnerTo === 'string', committed: false, observed: false };
        } else if (dissolve && action === 'manage') {
          effect = { type: 'conversation.updated', dissolve: true, committed: false, observed: false };
        } else if (transfer && action === 'manage') {
          effect = {
            type: 'membership.changed',
            target: String(data?.actorId),
            transferTargets: new Set([String(data?.actorId), ...ownedOwnerIds]),
            transfer: true,
            committed: false,
            observed: false,
          };
        } else if (botAccess && (action === 'manage' || action === 'chat')) {
          effect = { type: 'membership.changed', target: String(data?.actorId), botAccess: true, committed: false, observed: false };
        } else if (nickname && (action === 'manage' || action === 'chat')) {
          effect = { type: 'membership.changed', target: String(data?.actorId), committed: false, observed: false };
        } else if (assistantDevice && (action === 'manage' || action === 'chat')) {
          effect = { type: 'conversation.updated', committed: false, observed: false };
        }
        if (effect) effects.set(id, effect);
        return () => { if (effect) effect.committed = true; };
      };
      assertGrantCurrent();
      registerReplyCheck(() => { try { assertGrantCurrent(); return true; } catch { return false; } });
      let used = false;
      return {
        capture,
        authority,
        revision,
        snapshot,
        writable,
        onDispatch: trackDispatch,
        run<T>(execute: () => T) {
          assertGrantCurrent();
          if (used) deny();
          used = true;
          return pin.run({
            channel, requestId,
            verify(next) {
              if (!room || revisionOf(next, room, pin.self, action) !== revision) deny();
            },
            onDispatch: trackDispatch,
          }, execute);
        },
      };
    } catch (error) { release(); throw error; }
  };
}
