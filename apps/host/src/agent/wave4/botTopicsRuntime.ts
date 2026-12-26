import { realpathSync } from 'node:fs';
import { isScopedPeer } from '@cindy/device-link';
import { parseBotDmThreadRouteKey } from '../../../../desktop/src/shared/botDmThread.js';
import type { createInboundDispatch } from '../../../../desktop/src/main/device-link/dispatch.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration, ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { requireBoundedString, requireObject, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RecordCaller, RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createBotDmThreadSource } from '../m9/botDmThreadSource.js';

type Source = Parameters<typeof createBotDmThreadSource>[0];
type Channel = 'local-db:bots:dm-thread:ensure' | 'local-db:bots:dm-thread:list';
type Dispatch = Pick<ReturnType<typeof createInboundDispatch>, 'captureInboundController' | 'remoteInvokeEpoch'>;

interface Ports extends Pick<Source, 'getMakerIfReady' | 'broadcastSessionPatched' | 'readPrimaryRoute' | 'onCreatedTopic'> {
  profile: string;
  lease(): RecordOwner['lease'];
  holdGeneration(): number;
  assertWritable(): void;
  executor(): Pick<Source, 'autoResumeHistory'> | null;
  deviceLink(): { getSelfDeviceId(): string | null } | null;
  inboundDispatch(): Dispatch | null;
}

interface Caller extends RecordCaller {
  readonly document: DocumentRegistration;
  readonly signal: AbortSignal;
  readonly owner: { dataOwnerId: string | null; ownerGeneration: number };
  registerReplyCheck(check: () => boolean): void;
}

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Private conversation authority changed');
}

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Original private conversation caller required');
}

function captureRootAccess(db: RecordOwner['db'], bot: string, session: string) {
  const read = () => db.withMemberDatabase?.(handle => handle.prepare(`
    SELECT l.id, l.created_at AS linked, s.created_at AS opened
    FROM bot_session_links l JOIN sessions s ON s.id=l.session_id JOIN bot_profiles b ON b.id=l.bot_id
    WHERE l.bot_id=? AND l.session_id=? AND l.role='canonical' AND l.archived_at IS NULL
      AND s.source='bot' AND s.status='active' AND s.hidden_at IS NULL
      AND (b.canonical_session_id IS NULL OR b.canonical_session_id=s.id)
      AND (b.hidden_at IS NULL OR b.hidden_at=0) AND b.status NOT IN ('archived','deleting')
  `).get(bot, session) as { id: string; linked: number; opened: number } | undefined);
  const root = read();
  if (!root) throwIpcError('NOT_FOUND', 'Private conversation unavailable');
  return () => {
    const now = read();
    if (!now || now.id !== root.id || now.linked !== root.linked || now.opened !== root.opened) retired();
  };
}

function capturePeer(ports: Ports, origin: Caller['origin'], channel: Channel) {
  const request = getDeviceLinkInvokeContext();
  if (origin === 'document' && !request) return () => {
    if (getDeviceLinkInvokeContext()) denied();
  };
  const peer = request?.controllerDeviceId;
  if (origin !== 'device' || !request || request.sharedTask || !peer || isScopedPeer(peer) ||
      request.channel !== channel) denied();
  const dispatch = ports.inboundDispatch() ?? denied();
  const connected = dispatch.captureInboundController(peer);
  const epoch = dispatch.remoteInvokeEpoch(peer);
  if (!epoch || peer === ports.deviceLink()?.getSelfDeviceId()) denied();
  return () => {
    const active = getDeviceLinkInvokeContext();
    if ((active && active !== request) || request.controllerDeviceId !== peer || request.channel !== channel || request.sharedTask ||
        ports.inboundDispatch() !== dispatch || !connected() || dispatch.remoteInvokeEpoch(peer) !== epoch) denied();
  };
}

export function createBotTopicsRuntime(ports: Ports) {
  const database = getCurrentDbClientSnapshot() ?? retired();
  const { client: db, clientEpoch, userId: ownerId } = database;
  const profile = realpathSync.native(ports.profile);
  const lease = ports.lease() ?? retired();
  const accountDirectory = ownerScopedPath();
  const generation = ownerGeneration();
  const executor = ports.executor() ?? retired();
  const link = ports.deviceLink() ?? retired();
  const localId = link.getSelfDeviceId();

  function current() {
    if (!ownerId || activeDataOwnerId() !== ownerId || ownerGeneration() !== generation || isOwnerBoundaryPending() ||
        database !== getCurrentDbClientSnapshot() || database.client !== db || database.clientEpoch !== clientEpoch ||
        accountDirectory !== ownerScopedPath() || lease !== ports.lease() || lease.profile !== profile ||
        realpathSync.native(ports.profile) !== profile || ports.executor() !== executor ||
        !localId || ports.deviceLink() !== link || link.getSelfDeviceId() !== localId) retired();
    return { ownerId, generation, db, clientEpoch, accountDirectory, profile, lease, holdGeneration: ports.holdGeneration() };
  }
  current();

  function capture(caller: Caller, channel: Channel) {
    if (channel !== 'local-db:bots:dm-thread:ensure' && channel !== 'local-db:bots:dm-thread:list') denied();
    const { document, origin, signal, owner, assertAuthorized, registerReplyCheck } = caller;
    if (!document || !document.document || typeof document.connection !== 'symbol') denied();
    const { connection, document: id, signal: lifetime } = document;
    const { holdGeneration } = current();
    const invocation = getDeviceLinkInvokeContext();
    const peer = capturePeer(ports, origin, channel);
    const maker = ports.getMakerIfReady();

    function deliver() {
      current();
      if (document.connection !== connection || document.document !== id || document.signal !== lifetime ||
          !lifetime || lifetime.aborted || document.owner.dataOwnerId !== ownerId ||
          document.owner.ownerGeneration !== generation || (invocation && id !== invocation.controllerDeviceId)) denied();
      if (!signal || signal.aborted || caller.signal !== signal || caller.sharedTask !== false ||
          caller.registerReplyCheck !== registerReplyCheck || caller.origin !== origin || caller.document !== document || caller.assertAuthorized !== assertAuthorized ||
          caller.owner !== owner || owner.dataOwnerId !== ownerId || owner.ownerGeneration !== generation) denied();
      assertAuthorized.call(caller, channel);
      peer();
      if (ports.getMakerIfReady() !== maker) retired();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    function write() {
      deliver();
      if (ports.holdGeneration() !== holdGeneration) retired();
      ports.assertWritable();
      lease.assertCurrent();
    }
    write();
    let used = false;
    return async (payload: unknown) => {
      if (used || invocation !== getDeviceLinkInvokeContext()) denied();
      used = true;
      write();
      const body = requireObject(payload);
      const botId = requireBoundedString(body.botId, 'botId', 128);
      const rootSessionId = requireBoundedString(body.rootSessionId, 'rootSessionId', 128);
      const client = channel === 'local-db:bots:dm-thread:ensure'
        ? requireBoundedString(body.rootClientId, 'rootClientId', 256) : undefined;
      if (/[:\s]/.test(rootSessionId) || (client && !parseBotDmThreadRouteKey(`dm-thread:${rootSessionId}:${client}`)))
        throwIpcError('INVALID_PARAMS', 'Invalid topic root');

      const root = captureRootAccess(db, botId, rootSessionId);
      const reply = () => { deliver(); root(); };
      registerReplyCheck.call(caller, () => {
        try { reply(); return true; } catch { return false; }
      });
      const source = createBotDmThreadSource({
        current,
        caller: { origin, document, signal, sharedTask: false, assertAuthorized(name) {
          if (name !== channel) denied();
          deliver();
        } },
        captureRootAccess: () => root,
        getMakerIfReady: () => { deliver(); return maker; },
        broadcastSessionPatched: (...args) => { reply(); ports.broadcastSessionPatched(...args); },
        onCreatedTopic: (...args) => { reply(); ports.onCreatedTopic(...args); },
        readPrimaryRoute: config => { write(); return ports.readPrimaryRoute(config); },
        autoResumeHistory: id => { write(); return executor.autoResumeHistory(id); },
      });
      await source.assertTopicWriter(botId, origin === 'device');
      write();
      root();
      try {
        return client === undefined
          ? await source.listTopics({ botId, rootSessionId }, write)
          : await source.ensureTopic({ botId, rootSessionId, rootClientId: client }, write);
      } finally { reply(); }
    };
  }
  return { capture };
}
