import { COMPANION_LIVE_CHANNEL, isScopedPeer, type InvokeResultPayload, type OutboundSendGuard } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import { captureCompanionLiveRead, type CompanionLiveServices } from '../agent/companionLiveCore.js';
import type { createHostSessionActivityTracker } from '../agent/session-status-activity.js';
import type { SharedWiringServices } from './wiring/services.js';
import type { CompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.js';

type Result = Awaited<ReturnType<ReturnType<typeof captureCompanionLiveRead>['read']>>;
type Present<T> = { [K in keyof T as [T[K]] extends [undefined] ? never : K]: T[K] };
export const companionLiveFields = {
  list: { version: 'required', companions: 'required', sessions: 'required', conversations: 'required' },
  reply: { version: 'required', reply: 'required' },
  history: { version: 'required', history: 'required' },
} satisfies {
  list: ResultFields<Present<Extract<Result, { companions: unknown }>>>;
  reply: ResultFields<Present<Extract<Result, { reply: unknown }>>>;
  history: ResultFields<Present<Extract<Result, { history: unknown }>>>;
};

interface CompanionTransport {
  registry: ReturnType<typeof createInvokeRegistry>;
  connectionFor(peer: string): Pick<PeerLinks, 'getInboundSessionToken' | 'getConnectionEpoch' | 'getPeerLinkGeneration' | 'getStatus' | 'getSelfDeviceId'>;
  captureInboundController(peer: string): () => boolean;
  inboundEpoch(peer: string): string | number;
  closeEpoch(peer: string): number;
  isOffline(peer: string): boolean;
  captureResourceAccess(peer: string, write: false): () => void;
  scrubPending(): void;
}

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Companion device authorization expired');
}

function registerCompanionLiveReader(transport: CompanionTransport, services: CompanionLiveServices) {
  const { registry } = transport;
  if (registry.has(COMPANION_LIVE_CHANNEL)) throw new Error('Companion read already registered');
  const replies = new WeakMap<object, (peer: string) => boolean>();
  let active = true;
  registry.register(COMPANION_LIVE_CHANNEL, async args => {
    const caller = getDeviceLinkInvokeContext();
    if (!active || !caller?.controllerDeviceId.trim() || caller.channel !== COMPANION_LIVE_CHANNEL ||
        caller.sharedTask || isScopedPeer(caller.controllerDeviceId)) denied();
    const peer = caller.controllerDeviceId;
    if (peer === services.currentDeviceId) denied();
    const authorized = transport.captureResourceAccess(peer, false);
    authorized();
    if (args.length !== 1) throwIpcError('INVALID_PARAMS', 'Expected one companion request');
    const connection = transport.connectionFor(peer);
    const inboundCurrent = transport.captureInboundController(peer);
    const token = connection.getInboundSessionToken?.(peer) ?? denied();
    const epoch = connection.getConnectionEpoch();
    const link = connection.getPeerLinkGeneration(peer);
    const inbound = transport.inboundEpoch(peer);
    const closed = transport.closeEpoch(peer);
    let scope: ReturnType<typeof captureCompanionLiveRead>;
    let result: Result;
    try {
      scope = captureCompanionLiveRead(services, () => {
        if (!active || !inboundCurrent() || transport.isOffline(peer) || transport.connectionFor(peer) !== connection ||
            connection.getStatus() !== 'online' || connection.getSelfDeviceId() !== services.currentDeviceId ||
            connection.getInboundSessionToken?.(peer) !== token || connection.getConnectionEpoch() !== epoch || connection.getPeerLinkGeneration(peer) !== link ||
            transport.inboundEpoch(peer) !== inbound || transport.closeEpoch(peer) !== closed) denied();
        authorized();
      });
      result = await scope.read(args[0]);
      scope.checkDelivery();
    } catch (error) {
      if (isIpcError(error)) throwIpcError(error.code, 'Companion read unavailable');
      if (error instanceof Error && (error.message === 'TARGET_UNAVAILABLE' || error.message === 'HOST_NOT_READY')) throw error;
      throwIpcError('INTERNAL', 'Companion read unavailable');
    }
    let queued = false;
    const expire = () => {
      if (replies.delete(result)) transport.scrubPending();
    };
    replies.set(result, recipient => {
      if (recipient !== peer) return false;
      if (!queued) {
        queued = true;
        queueMicrotask(expire);
      }
      try { scope.checkDelivery(); return true; } catch { return false; }
    });
    setImmediate(expire);
    return result;
  });
  return {
    sendGuard(peer: string, result: unknown): OutboundSendGuard & { revokedPayload: InvokeResultPayload } {
      return {
        isAuthorized: () => active && !!result && typeof result === 'object' && replies.get(result)?.(peer) === true,
        revokedPayload: { ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Companion read expired' } },
      };
    },
    dispose() {
      if (!active) return;
      active = false;
      registry.remove(COMPANION_LIVE_CHANNEL);
      transport.scrubPending();
    },
  };
}

export interface CompanionLiveMount {
  services: Omit<CompanionLiveServices, 'activities' | 'homes' | 'entry' | 'pending' | 'inputQueue'> & {
    readonly inputQueue: SharedWiringServices['inputQueue'] | CompanionLiveServices['inputQueue'];
    readonly companionAssembly: { local(): { host: { homes: CompanionHomeRegistry } } | null } | null;
  };
  entry: CompanionLiveServices['entry'];
  pending: CompanionLiveServices['pending'];
}

export function assembleCompanionLiveReader(
  transport: CompanionTransport,
  { services, entry, pending }: CompanionLiveMount,
  tracker: Pick<ReturnType<typeof createHostSessionActivityTracker>, 'getSessionActivitySnapshots'>,
) {
  function readyQueue(queue: CompanionLiveMount['services']['inputQueue']): queue is CompanionLiveServices['inputQueue'] {
    return typeof queue.isHeldForDesktop === 'function' && typeof queue.isTurnRunning === 'function' &&
      typeof queue.profileHoldGeneration === 'function' && typeof queue.drainHistories === 'function';
  }
  return registerCompanionLiveReader(transport, {
    get profileDir() { return services.profileDir; },
    get sessionControlAdmission() { return services.sessionControlAdmission; },
    get currentDeviceId() { return services.currentDeviceId; },
    get accountUser() { return services.accountUser; },
    get account() { return services.account; },
    get inputQueue() {
      const queue = services.inputQueue;
      return readyQueue(queue) ? queue : denied();
    },
    entry,
    homes: () => services.companionAssembly?.local()?.host.homes ?? null,
    activities: () => tracker.getSessionActivitySnapshots(),
    pending,
  });
}
