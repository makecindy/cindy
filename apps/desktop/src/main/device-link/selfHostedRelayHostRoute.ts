import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { SELF_HOSTED_RELAY_IPC } from '../../shared/selfHostedRelay.js';
import {
  createRelayAttachLoop,
  createSelfHostedRelayHostRoute,
  type RelayHostHandoverReply,
  type RelayRouteDocument,
} from './selfHostedRelayHostRouteCore.js';
import {
  handOverSelfHostedRelayHost,
  reclaimSelfHostedRelayHost,
  selfHostedRelayHandoverPort,
  selfHostedRelayHandoverStatus,
  selfHostedRelayHostChanged,
  selfHostedRelayHostLockFree,
  selfHostedRelayIdle,
  setSelfHostedRelayHostRoute,
} from './selfHostedRelayRuntime.js';

const HANDOVER_CHANNEL = 'self-hosted-relay:handover';

export function selfHostedRelayHostControls(entries: readonly HostIpcEntry[]): HostIpcEntry[] {
  const controls = [SELF_HOSTED_RELAY_IPC.COMMAND, HANDOVER_CHANNEL].map(channel => entries.find(entry => entry.channel === channel));
  if (controls.every(entry => !entry)) return [];
  if (controls.some(entry => !entry || !entry.nativeOnly || entry.documentScope !== 'connection' ||
      entry.audience.length !== 1 || entry.audience[0] !== 'local')) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Incomplete self-hosted relay contract');
  }
  return controls as HostIpcEntry[];
}

function handoverReply(value: unknown): RelayHostHandoverReply {
  if (!value || typeof value !== 'object') throwIpcError('RESULT_UNKNOWN', 'Invalid relay handover reply');
  const { status, handoverId } = value as { status?: unknown; handoverId?: unknown };
  if (typeof status !== 'string' || !(handoverId === undefined || typeof handoverId === 'string')) {
    throwIpcError('RESULT_UNKNOWN', 'Invalid relay handover reply');
  }
  return handoverId === undefined ? { status } : { status, handoverId };
}

export function superviseSelfHostedRelayHost(input: {
  main(): BrowserWindow | null;
  proxy: Pick<HostIpcProxy, 'invoke' | 'supports'>;
  controls: readonly HostIpcEntry[];
  document(contents: BrowserWindow['webContents']): RelayRouteDocument | undefined;
  ownerMatches(stamp: unknown): boolean;
  warn(message: string, fields?: Record<string, unknown>): void;
}) {
  const [commandEntry, handoverEntry] = input.controls;
  if (!commandEntry || !handoverEntry) return { kick() {}, receive: () => false, async stop() {} };
  const windowDocument = (): RelayRouteDocument | null => {
    const window = input.main();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed() || !isTrustedAppRendererWindow(window)) return null;
    return input.document(window.webContents) ?? null;
  };
  const callerDocument = (event: IpcMainInvokeEvent): RelayRouteDocument | null => {
    const sender = event?.sender;
    return sender && !sender.isDestroyed?.() && event.senderFrame === sender.mainFrame ? input.document(sender) ?? null : null;
  };
  const route = createSelfHostedRelayHostRoute({
    owner: () => (isAppSessionBoundaryPending() ? null : getActiveAppSession().dataOwnerId ?? null),
    scope: () => (isAppSessionBoundaryPending() ? null : activeOwnerScopeKey()),
    handoverPort: selfHostedRelayHandoverPort,
    idle: selfHostedRelayIdle,
    handOver: owner => handOverSelfHostedRelayHost({ owner }),
    handoverStatus: selfHostedRelayHandoverStatus,
    lockFree: selfHostedRelayHostLockFree,
    reclaim: reclaimSelfHostedRelayHost,
    async supported() {
      return (await input.proxy.supports(commandEntry)) === true && (await input.proxy.supports(handoverEntry)) === true;
    },
    currentDocument: windowDocument,
    hostCommand: (raw, document) => input.proxy.invoke(commandEntry, [raw], document),
    hostHandover: async (request, document) => handoverReply(await input.proxy.invoke(handoverEntry, [request], document)),
    changed: selfHostedRelayHostChanged,
    later(run, attempt) {
      const timer = setTimeout(run, Math.min(250 * 2 ** attempt, 4_000));
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    warn: input.warn,
  });
  const unregister = setSelfHostedRelayHostRoute({
    command: (raw, event, local) => route.command(raw, callerDocument(event), local),
    view: route.view,
    reclaim: route.reclaim,
  });
  const loop = createRelayAttachLoop({
    attach: route.attach,
    document: windowDocument,
    schedule(run, delayMs) {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    warn: input.warn,
  });
  return {
    kick: loop.kick,
    receive(channel: string, payload: unknown, stamp: unknown): boolean {
      if (channel !== SELF_HOSTED_RELAY_IPC.CHANGED) return false;
      if (input.ownerMatches(stamp)) route.receive(payload);
      return true;
    },
    async stop() {
      loop.stop();
      try {
        await route.quit();
      } finally {
        unregister();
      }
    },
  };
}
