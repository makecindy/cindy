import type { IpcMainInvokeEvent } from 'electron';
import { requestHostLocalMode } from '../host-delegation.js';
import { runLocalModeRequest, type LocalAction, type LocalModeRequestPorts, type LocalWindow } from './m8LocalModeTarget.js';

export { verifyLocalTarget, type LocalAction, type LocalSource, type LocalWindow } from './m8LocalModeTarget.js';

export function createLocalModeRequest(ports: LocalModeRequestPorts & {
  captureTrustedDocument(event: IpcMainInvokeEvent): LocalWindow;
}) {
  return async (event: IpcMainInvokeEvent, action: LocalAction) =>
    runLocalModeRequest(ports, ports.captureTrustedDocument(event), action,
      (client, requested, ticket) => requestHostLocalMode(client, requested, event, () => ticket));
}
