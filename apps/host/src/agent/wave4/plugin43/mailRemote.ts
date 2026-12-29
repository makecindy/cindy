import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mailReaderMatches } from '@cindy/maker-shared/mail-message';
import { isScopedPeer } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { ghostInstallApprovalToken } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostLogicalIdentity, installedGhostStoragePart, pluginStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { availableGhostsIn } from '../../../../../desktop/src/main/cindy-brain/ghostAvailability.js';
import { createMailReader, type MailReaderPlugin } from '../../../../../desktop/src/main/cindy-brain/mailReader.js';
import { fetchRemoteGhostCard } from '../../../../../desktop/src/main/cindy-brain/remoteCardFetch.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { assertRemoteBotInvocationAllowed, hasRemoteBotSessionLookup } from '../../../../../desktop/src/main/device-link/remoteBotSessionBoundary.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { getSessionRowSnapshot } from '../../../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';
import type { createHostDeviceLink } from '../../../device-link.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Mail = Pick<Runtime, 'ownerId' | 'profileDir' | 'assertCurrent' | 'assertPluginAvailable' |
  'getHostToolGhost' | 'cards' | 'mailCards' | 'callTool' | 'dispatcher'> & {
    manager: Pick<Runtime['manager'], 'list' | 'listReadOnly' | 'findInstalledInstance' | 'listAsync'>;
    authorization: { assess(id: string): { state: string } };
  };
type Device = Pick<ReturnType<typeof createHostDeviceLink>, 'canAuthorize' | 'getRemoteLinkCloseEpoch'
  | 'captureRemoteAgentAccess' | 'invokeRemoteAgent'>;
type Grant = RequestDocumentScope & { assertBeforeCommit(): void; assertDeliveryCurrent?(): void };
type Check = () => void;

export interface PluginMailRemotePorts {
  profileDir: string;
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  readOwnerStamp(): HostIpcHandlerContext['owner'];
  isOwnerBoundaryPending(): boolean;
  profileHoldGeneration(): number;
  isHeldForDesktop(): boolean;
  plugins(): Mail | null;
  device(): Device | null;
  session(id: string, peer: string | null): { id: string; remoteHostId: string | null;
    sessionGeneration: string | number | object; clearedAt: number | null; sharedTask?: boolean } | null;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original plugin request is no longer current');
}

function valid(check: Check) {
  try { check(); return true; } catch { return false; }
}

export function createPluginMailRemoteSource(ports: PluginMailRemotePorts) {
  return function capture(command: string, request: HostIpcHandlerContext, grant: Grant) {
    if (command !== 'ghosts:mail-preview' && command !== 'ghosts:card:get-remote') return null;
    const { registerReplyCheck, assertCallerAuthorized, signal: pending } = request;
    const { registration, signal: lifetime } = grant;
    const { document, connection } = registration;
    const owner = { ...registration.owner };
    if (!owner.dataOwnerId || !document || typeof connection !== 'symbol' || !request.onReplyFinished ||
        !registerReplyCheck || !assertCallerAuthorized) expired();
    const signal = AbortSignal.any([pending, lifetime, registration.signal]);
    const lease = ports.admission() ?? expired();
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== owner.dataOwnerId) expired();
    const generation = ports.profileHoldGeneration();
    const held = ports.isHeldForDesktop();
    let admitted: Check | undefined;
    const checks: Check[] = [];
    const authorize = () => {
      grant.assertBeforeCommit();
      if (held || ports.isHeldForDesktop() || generation !== ports.profileHoldGeneration()) expired();
      (admitted ??= captureDomainAdmission(ports.profileDir, lease))();
    };
    const deliver = () => {
      signal.throwIfAborted();
      assertCallerAuthorized();
      if (getDeviceLinkInvokeContext() || request.caller !== 'local' || request.signal !== pending ||
          request.callerDocument !== document || grant.registration !== registration || grant.signal !== lifetime ||
          registration.document !== document || registration.connection !== connection || ports.isOwnerBoundaryPending() ||
          !matchesHostIpcOwnerStamp(owner, registration.owner) || !matchesHostIpcOwnerStamp(owner, request.owner) ||
          !matchesHostIpcOwnerStamp(owner, ports.readOwnerStamp()) || getCurrentDbClientSnapshot() !== db ||
          ports.admission() !== lease || realpathSync.native(ports.profileDir) !== lease.profile) expired();
      if (grant.assertDeliveryCurrent) grant.assertDeliveryCurrent();
      else grant.assertCurrent();
      if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
      else authorize();
      for (const check of checks) check();
    };
    const write = () => { deliver(); authorize(); };
    deliver();
    registerReplyCheck(() => valid(deliver));

    function bindLocalSession(id: string) {
      const snapshot = ports.session(id, null) ?? expired();
      const { sessionGeneration, clearedAt } = snapshot;
      if (sessionGeneration == null || snapshot.id !== id) expired();
      checks.push(() => {
        const row = ports.session(id, null);
        if (!row || row.id !== id ||
            row.sessionGeneration !== sessionGeneration || row.clearedAt !== clearedAt) expired();
      });
    }

    function bindRemoteSession(id: string, peer: string) {
      const snapshot = ports.session(id, peer);
      if (!snapshot) return;
      const { sessionGeneration, clearedAt } = snapshot;
      if (sessionGeneration == null || snapshot.id !== id || snapshot.sharedTask || snapshot.remoteHostId !== peer) expired();
      checks.push(() => {
        const row = ports.session(id, peer);
        if (!row || row.id !== id || row.sharedTask || row.remoteHostId !== peer ||
            row.sessionGeneration !== sessionGeneration || row.clearedAt !== clearedAt) expired();
      });
    }

    async function remote(peer: string, channel: string, args: unknown[], session: string, call: string) {
      if (isScopedPeer(peer)) expired();
      bindRemoteSession(session, peer);
      const device = ports.device() ?? expired();
      const deviceEpoch = device.getRemoteLinkCloseEpoch(peer);
      const access = device.captureRemoteAgentAccess(peer, true);
      checks.push(() => {
        if (ports.device() !== device || !device.canAuthorize(peer) || device.getRemoteLinkCloseEpoch(peer) !== deviceEpoch) expired();
        if (access.assertDeliveryCurrent) access.assertDeliveryCurrent();
        else access();
      });
      let refused = false;
      const beforeDispatch = () => {
        try { write(); access(); } catch (error) { refused = true; throw error; }
      };
      beforeDispatch();
      let raw;
      try {
        raw = await device.invokeRemoteAgent(peer, channel, args, { beforeDispatch, noResultCache: true });
      } catch {
        if (refused) expired();
        deliver();
        return { ok: false };
      }
      deliver();
      if (refused) expired();
      const reply = raw as { ok?: boolean; result?: { ref?: { collectionId?: unknown; kind?: unknown; id?: unknown } } };
      const ref = reply?.result?.ref;
      if (reply?.ok === true && (!ref || ref.collectionId !== 'plugin-results' || ref.kind !== 'card' ||
          ref.id !== JSON.stringify([session, call]))) expired();
      return raw;
    }

    async function mail(args: readonly unknown[]) {
      const plugins = ports.plugins() ?? expired();
      const { cards, mailCards, dispatcher, manager, authorization } = plugins;
      checks.push(() => {
        if (ports.plugins() !== plugins || plugins.ownerId !== owner.dataOwnerId ||
            realpathSync.native(plugins.profileDir) !== lease.profile || plugins.manager !== manager ||
            plugins.cards !== cards || plugins.dispatcher !== dispatcher || plugins.mailCards !== mailCards ||
            plugins.authorization !== authorization) expired();
        plugins.assertCurrent();
      });
      const candidates = new Map<MailReaderPlugin, { sender: string; logical: string; approval: string }>();
      function bindProvider(plugin: MailReaderPlugin) {
        const { sender, logical, approval } = candidates.get(plugin) ?? expired();
        checks.push(() => {
          const current = plugins.getHostToolGhost(plugin.id);
          if (!current?.enabled || installedGhostStoragePart(current) !== sender ||
              ghostInstallApprovalToken(current.approval) !== approval) expired();
        });
        return { sender, logical };
      }
      let bound = false;
      const reader = createMailReader({
        captureScope: () => () => valid(deliver),
        async authorize(id) {
          if (!bound) { bindLocalSession(id); bound = true; }
          deliver();
          if (!await getSessionRowSnapshot(id) || !hasRemoteBotSessionLookup()) expired();
          await assertRemoteBotInvocationAllowed([id]);
          deliver();
        },
        plugins() {
          return availableGhostsIn(() => manager, { readOnly: true }).flatMap(ghost => {
            const { manifest, approval } = ghost;
            const reader = manifest.mailReader;
            if (!ghost.enabled || approval.state !== 'approved' || !approval.revision || manifest.mail !== true ||
                !reader || typeof args[1] !== 'string' || !mailReaderMatches(reader, args[1]) || !manifest.tools?.some(t => t.name === reader.tool)) return [];
            const sender = installedGhostStoragePart(ghost);
            let ready = false;
            try { ready = authorization.assess(sender).state === 'ready'; } catch {}
            const plugin = { id: ghost.instanceKey || manifest.id, namespace: ghost.namespace, name: manifest.name, enabled: true, ready, reader };
            candidates.set(plugin, { sender, logical: pluginStoragePart(installedGhostLogicalIdentity(ghost)), approval: ghostInstallApprovalToken(approval) });
            return [plugin];
          });
        },
        async call(plugin, sessionId, url, opened) {
          const { sender, logical } = bindProvider(plugin);
          const dispatch = () => { write(); plugins.assertPluginAvailable(); };
          dispatch();
          const callId = randomUUID();
          let registered = false;
          const finalize = () => {
            if (registered) { registered = false; cards.finalizeCall(callId); }
          };
          const cancel = () => { finalize(); dispatcher.getPendingCallSignal(sender, callId); };
          signal.addEventListener('abort', cancel, { once: true });
          try {
            if (opened) {
              cards.registerCall(callId, { ghostId: sender, logicalGhostId: logical, sessionId, toolUseId: null, remoteHostId: null });
              registered = true;
            }
            dispatch();
            const result = await plugins.callTool({ ghostId: plugin.id, tool: plugin.reader.tool, args: { url },
              sessionId, callId, signal, isCurrent: () => valid(dispatch), ...(opened && { mailReaderOpened: true as const }) });
            deliver();
            if (!opened || !result.ok || !valid(dispatch)) return result;
            const message = result.result as { accountId?: unknown; draftId?: unknown } | undefined;
            const draftCallId = await mailCards.resolveLink(sender, sessionId, callId, message?.accountId, message?.draftId, () => valid(dispatch));
            return { ...result, ...(draftCallId ? { draftCallId } : {}) };
          } finally {
            signal.removeEventListener('abort', cancel);
            finalize();
          }
        },
      });
      const result = await reader(args[0], args[1], args[2], args[3], args[4]);
      if (result.providers) for (const candidate of candidates.keys()) bindProvider(candidate);
      return result;
    }

    let started = false;
    return async (args: readonly unknown[]) => {
      if (started) expired();
      started = true;
      deliver();
      const [peer, session, call] = args;
      const result = command === 'ghosts:mail-preview' ? await mail(args)
        : await fetchRemoteGhostCard((id, channel, input) => remote(id, channel, input, session as string, call as string), peer, session, call);
      deliver();
      return result;
    };
  };
}
