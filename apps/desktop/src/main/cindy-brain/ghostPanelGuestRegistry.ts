import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import { acquireDocumentPanelSlot, releaseDocumentPanelSlot, panelSlotToken } from './pluginWindowRepliesCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';

import { isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS,
  GHOST_PANEL_SLOT_ACQUIRE_CHANNEL,
  GHOST_PANEL_SLOT_RELEASE_CHANNEL,
  GhostPanelGuestRegistry,
  type GhostPanelGuestRegistryLogger,
  type GhostPanelGuestWebContentsLike,
  type GhostPanelSlotAcquireOptions,
  type GhostPanelSlotAcquireResult,
} from './ghostPanelSlotCore.js';

export {
  DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS,
  GHOST_PANEL_SLOT_ACQUIRE_CHANNEL,
  GHOST_PANEL_SLOT_RELEASE_CHANNEL,
  GhostPanelGuestRegistry,
  type GhostPanelGuestRegistryLogger,
  type GhostPanelGuestWebContentsLike,
  type GhostPanelSlotAcquireOptions,
  type GhostPanelSlotAcquireResult,
};

const MAX_SCOPE_LENGTH = 512;

let activePanelGuestRegistry: GhostPanelGuestRegistry | null = null;

export function getActiveGhostPanelGuestRegistry(): GhostPanelGuestRegistry | null {
  return activePanelGuestRegistry;
}

function validateInstanceKey(raw: unknown): string {
  if (!isPluginInstanceKey(raw)) {
    throwIpcError('INVALID_PARAMS', 'instanceKey must be a valid plugin instance key');
  }
  return raw;
}

export function registerGhostPanelGuestRegistryIpc(opts: {
  ipcMain: Pick<IpcMain, 'handle'>;
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  registry: GhostPanelGuestRegistry;
}): void {
  const { ipcMain, assertTrustedSender, registry } = opts;
  activePanelGuestRegistry = registry;
  const watchedOwners = new Map<number, number>();
  onAppSessionInvalidated(() => {
    for (const [owner, generation] of watchedOwners) {
      watchedOwners.set(owner, generation + 1);
      registry.releaseOwner(owner);
    }
  });

  const watchOwner = (sender: WebContents): void => {
    const ownerId = sender.id;
    if (watchedOwners.has(ownerId)) return;
    const onGone = () => {
      watchedOwners.set(ownerId, (watchedOwners.get(ownerId) ?? 0) + 1);
      registry.releaseOwner(ownerId);
    };
    const onNavigation = (
      navEvent: unknown,
      _url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ) => {
      const eventObj =
        navEvent && typeof navEvent === 'object'
          ? (navEvent as { isMainFrame?: unknown; isSameDocument?: unknown })
          : null;
      const mainFrame =
        typeof eventObj?.isMainFrame === 'boolean' ? eventObj.isMainFrame : isMainFrame === true;
      const sameDocument =
        typeof eventObj?.isSameDocument === 'boolean'
          ? eventObj.isSameDocument
          : isInPlace === true;
      if (mainFrame && !sameDocument) {
        onGone();
      }
    };
    const dispose = subscribeWebContentsEvents(sender,
      ['render-process-gone', onGone],
      ['did-start-navigation', onNavigation],
      ['destroyed', () => {
        dispose();
        watchedOwners.delete(ownerId);
        registry.releaseOwner(ownerId);
      }, 'once'],
    );
    watchedOwners.set(ownerId, 0);
  };

  ipcMain.handle(
    GHOST_PANEL_SLOT_ACQUIRE_CHANNEL,
    (
      event: IpcMainInvokeEvent,
      rawInstanceKey: unknown,
      rawRequestId?: unknown,
      rawScope?: unknown,
    ) => {
      assertTrustedSender(event);
      const instanceKey = validateInstanceKey(rawInstanceKey);
      const requestId =
        rawRequestId === undefined ? undefined : panelSlotToken(rawRequestId, 'requestId');
      const scope =
        rawScope === undefined ? undefined : panelSlotToken(rawScope, 'scope', MAX_SCOPE_LENGTH);
      if (event.sender.isDestroyed?.()) {
        return { acquired: false, token: null };
      }
      watchOwner(event.sender);
      const owner = activeOwnerScopeKey();
      const generation = watchedOwners.get(event.sender.id);
      const current = () => !event.sender.isDestroyed?.() && !isAppSessionBoundaryPending() &&
        generation === watchedOwners.get(event.sender.id) && activeOwnerScopeKey() === owner &&
        !registry.hasNativeReservation(instanceKey, scope) &&
        event.senderFrame === event.sender.mainFrame;
      return acquireDocumentPanelSlot(current, () => registry.acquire(instanceKey, {
        ...(requestId !== undefined ? { requestId } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ownerId: event.sender.id,
      }), token => registry.release(instanceKey, token, event.sender.id, scope));
    },
  );

  ipcMain.handle(
    GHOST_PANEL_SLOT_RELEASE_CHANNEL,
    (
      event: IpcMainInvokeEvent,
      rawInstanceKey: unknown,
      rawToken: unknown,
      rawScope?: unknown,
    ) => {
      assertTrustedSender(event);
      const instanceKey = validateInstanceKey(rawInstanceKey);
      const token = panelSlotToken(rawToken, 'token');
      const scope =
        rawScope === undefined ? undefined : panelSlotToken(rawScope, 'scope', MAX_SCOPE_LENGTH);
      return releaseDocumentPanelSlot(() => !isAppSessionBoundaryPending() && event.senderFrame === event.sender.mainFrame,
        () => registry.release(instanceKey, token, event.sender.id, scope));
    },
  );
}
