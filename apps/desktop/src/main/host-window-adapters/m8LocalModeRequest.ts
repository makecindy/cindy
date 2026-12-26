import type { IpcMainInvokeEvent } from 'electron';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { hostLocalModeAuthorizer, requestHostLocalMode, type HostClient } from '../host-delegation.js';
import {
  localModeChanged, runLocalModeRequest, verifyLocalTarget, type LocalAction, type LocalModeRequestPorts, type LocalSource, type LocalWindow,
} from './m8LocalModeTarget.js';

export { verifyLocalTarget, type LocalAction, type LocalSource, type LocalWindow } from './m8LocalModeTarget.js';

function isSignedOutLocalSource(value: unknown): value is LocalSource {
  if (!isDataOwnerPushStamp(value)) return false;
  const state = value as LocalSource & Record<string, unknown>;
  return state.mode === 'signed-out' && state.dataOwnerId === null && state.owner === null &&
    state.isAuthenticated === false && state.authenticated === false && state.user === null && state.canEnterApp === false &&
    !state.hostUnavailable && !state.ownerBoundaryPending && !state.credentialStoreUnavailable && !state.recoveringSession;
}

export interface LocalModeHost {
  instance(): string | undefined;
  connectedClient(): HostClient | undefined;
  authClient(): HostClient | undefined;
}

export async function requestWindowLocalMode(
  event: IpcMainInvokeEvent, action: LocalAction, window: LocalWindow, host: LocalModeHost,
  current: () => LocalSource, openWindow: Parameters<typeof hostLocalModeAuthorizer>[1],
) {
  const source = { ...current() };
  const signedOut = action === 'enter-local' && source.mode === 'signed-out';
  const client = signedOut ? host.authClient() : host.connectedClient();
  if (!client?.instanceId || host.instance() !== client.instanceId) localModeChanged();
  const authorize = hostLocalModeAuthorizer(client, openWindow);
  const request = createLocalModeRequest({
    client, current, captureTrustedDocument: () => window,
    async authorize(original, id, requested, stamp) {
      if (signedOut) {
        if (!isSignedOutLocalSource(source)) localModeChanged();
        const state = await client.request('/api/auth/state', null, original.signal);
        original.assertCurrent();
        const latest = current();
        if (!isSignedOutLocalSource(state) || !isSignedOutLocalSource(latest) ||
            state.ownerGeneration !== stamp.ownerGeneration || latest.ownerGeneration !== stamp.ownerGeneration) localModeChanged();
      }
      return authorize(original, id, requested, stamp);
    },
  });
  const reply = await request(event, action);
  window.assertCurrent();
  if (!host.connectedClient() && current().ownerGeneration !== reply.ownerGeneration) {
    const state = await client.request('/api/auth/state', null, window.signal);
    window.assertCurrent();
    verifyLocalTarget(state, action, source.ownerGeneration);
  }
  return reply;
}

export function createLocalModeRequest(ports: LocalModeRequestPorts & {
  captureTrustedDocument(event: IpcMainInvokeEvent): LocalWindow;
}) {
  return async (event: IpcMainInvokeEvent, action: LocalAction) =>
    runLocalModeRequest(ports, ports.captureTrustedDocument(event), action,
      (client, requested, ticket) => requestHostLocalMode(client, requested, event, () => ticket));
}
