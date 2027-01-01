import { createHostIpcDocumentPolicy } from './hostIpcDocumentPolicy.js';
import { LIVE_SCREEN_REPLY_IPC, VIEWER_RELAY_IPC } from './hostIpcEntries/liveScreen.js';
import { REMOTE_DESKTOP_SERVICE_IPC } from './hostIpcEntries/remoteDesktopService.js';
import { SETUP_HOST_EXECUTION_IPC } from './hostIpcEntries/setupHostExecution.js';
import { HOST_IPC_ENTRIES, type HostIpcEntry } from './hostIpcRegistry.js';

const byChannel = (a: HostIpcEntry, b: HostIpcEntry) => (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0);

export const HOST_IPC_NATIVE_INTERNAL_ENTRIES: readonly HostIpcEntry[] = [
  LIVE_SCREEN_REPLY_IPC, VIEWER_RELAY_IPC, REMOTE_DESKTOP_SERVICE_IPC, SETUP_HOST_EXECUTION_IPC,
];

export const HOST_IPC_ROUTE_ENTRIES: readonly HostIpcEntry[] = [...HOST_IPC_ENTRIES, ...HOST_IPC_NATIVE_INTERNAL_ENTRIES].sort(byChannel);

export const HOST_IPC_ROUTE_DOCUMENT_POLICY = createHostIpcDocumentPolicy(HOST_IPC_ROUTE_ENTRIES);
