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
  'maker:chat-server:followThread': 'chat',
  'maker:chat-server:reply': 'chat',
  'maker:chat-server:shareToMain': 'chat',
  'maker:chat-server:listThreads': 'read',
  'maker:chat-server:previewInvite': 'preview',
  'maker:chat-server:readers': 'read',
  'maker:chat-server:reactors': 'read',
  'maker:chat-server:reactors-page': 'read',
  'maker:chat-server:thread': 'thread',
} as const;
type Channel = keyof typeof declarations;
const localChannels = new Set<Channel>(['maker:bot-group:create', 'maker:bot-group:update', 'maker:bot-group:set-members',
  'maker:bot-group:delete', 'maker:bot-group:continue', 'maker:bot-group:stop']);
const registrations = new WeakMap<DocumentRegistration, string>();
function deny(): never { throwIpcError('PERMISSION_DENIED', 'Original room authorization required'); }
function registrationId(registration: DocumentRegistration) {
  const id = registrations.get(registration) ?? randomUUID();
  registrations.set(registration, id);
  return id;
}
function roomOf(action: typeof declarations[Channel], input: unknown) {
  return action === 'create' || action === 'preview' ? undefined : chatId.parse(
    typeof input === 'string' ? input : input && typeof input === 'object' && 'groupId' in input ? input.groupId : undefined);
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

function revisionOf(snapshot: Snapshot, room: string, self: string, action: typeof declarations[Channel]) {
  const { room: group, members } = snapshot;
  if (group.id !== room || group.archived !== false || group.dissolved_at || (group.state !== undefined && group.state !== 'joined')
    || !Number.isSafeInteger(group.revision) || group.revision < 1 || new Set(members.map(m => m.id)).size !== members.length) deny();
  const member = members.find(m => m.id === self);
  if (!member || member.kind !== 'human' || member.state !== 'joined' || member.ownerActorId !== self ||
    !['owner', 'admin', 'member', 'guest'].includes(member.role)) deny();
  if (action === 'manage' && !chatGroupManagementActor(members, self)) deny();
  if (member.role === 'guest' && action !== 'leave' && (member.guestAccess !== 'tools' &&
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
    const action = declarations[channel];
    const room = roomOf(action, input);
    const writable = action !== 'preview' && action !== 'read' && (action !== 'thread' ||
      !!input && typeof input === 'object' && 'markRead' in input && input.markRead === true && !('before' in input && input.before));
    const admitted = captureDomainAdmission(ports.profile, lease);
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
      else admitted();
    };
    const before = () => { delivery(); scope.assertBeforeCommit(); admitted(); };
    before();
    const effects = new Map<string, { type: string; target?: string; archive: boolean; committed: boolean; observed: boolean }>();
    const invalidate = (change?: ChatChange) => {
      const data = change?.data as Record<string, unknown> | undefined;
      const id = change?.operationId ?? data?.operationId;
      const effect = typeof id === 'string' && effects.get(id);
      if (effect && effect.type === change?.type && (data?.archived === undefined || data.archived === effect.archive)
        && (!effect.target || effect.target === data?.actorId)
        && !data?.dissolvedAt && data?.role === undefined && data?.accessRevision === undefined && data?.guestAccess === undefined
        && (effect.target !== pin.self || data?.state === 'left')) effect.observed = true;
      else retired = true;
    };
    const options = channel === 'maker:bot-group:get' && input && typeof input === 'object' && 'options' in input ? input.options : undefined;
    const direct = !!options && typeof options === 'object' && 'conversationKind' in options && options.conversationKind === 'direct';
    const pin = entry.retainRoomGrant(room, invalidate, channel === 'maker:bot-group:get' ? direct ? 'direct' : 'group' : undefined);
    const lifetime = AbortSignal.any([signal, pin.connection.signal]);
    const release = () => {
      retired = true;
      lifetime.removeEventListener('abort', release);
      pin.release();
    };
    lifetime.addEventListener('abort', release, { once: true });
    try {
      onReplyFinished(release);
      const snapshot = await pin.prefetch(lifetime, before);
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
        assertReadable, assertWritable });
      const capture: Capture = (request, id) => {
        if (request !== ctx) deny();
        assertReadable(id);
        return { authority, revision, assertGrantCurrent };
      };
      assertGrantCurrent();
      registerReplyCheck(() => { try { assertGrantCurrent(); return true; } catch { return false; } });
      let used = false;
      return {
        capture,
        snapshot,
        run<T>(execute: () => T) {
          assertGrantCurrent();
          if (used) deny();
          used = true;
          return pin.run({
            channel, requestId,
            verify(next) {
              if (!room || revisionOf(next, room, pin.self, action) !== revision) deny();
            },
            onDispatch(route, method, body) {
              if (action === 'leave' && effects.size) deny();
              assertWritable(room);
              const patch = method === 'PATCH' && route === '/conversations/' + room;
              const members = method === 'POST' && route === '/conversations/' + room + '/members';
              const data = body as Record<string, unknown> | undefined;
              const id = data?.operationId;
              const effect = { type: patch ? 'conversation.updated' : 'membership.changed',
                target: members ? String(data?.actorId) : undefined, archive: data?.archived === true, committed: false, observed: false };
              if (typeof id === 'string' && ((patch && (action === 'manage' || action === 'leave')) ||
                (members && (action === 'manage' || (action === 'leave' && data?.action === 'leave'))))) effects.set(id, effect);
              return () => { effect.committed = true; };
            },
          }, execute);
        },
      };
    } catch (error) { release(); throw error; }
  };
}
