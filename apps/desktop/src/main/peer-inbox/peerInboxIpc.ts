import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import type { IpcHandlerRegistry } from '../maker-ipc/ipcHandlerRegistry.js';
import { servePeerInboxAction, servePeerInboxSnapshot, servePeerInboxThread } from './peerInboxActionCore.js';
import type { PeerInbox } from './peerInboxCore.js';

export interface PeerInboxIpcDeps {
  assertTrustedCaller(event: unknown): void;
  inbox(): PeerInbox | null;
}

export function registerPeerInboxIpc(registry: IpcHandlerRegistry, deps: PeerInboxIpcDeps): void {
  registry.handle(MAKER_INVOKE.PEER_INBOX_SNAPSHOT, (event) => {
    deps.assertTrustedCaller(event);
    return servePeerInboxSnapshot(deps.inbox());
  });
  registry.handle(MAKER_INVOKE.PEER_INBOX_THREAD, (event, request: unknown) => {
    deps.assertTrustedCaller(event);
    return servePeerInboxThread(deps.inbox(), request);
  });
  registry.handle(MAKER_INVOKE.PEER_INBOX_ACT, (event, request: unknown) => {
    deps.assertTrustedCaller(event);
    return servePeerInboxAction(deps.inbox(), request);
  });
}
