import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostPluginPromptStream } from './hostPluginConfirmationsCore.js';

export const HOST_PLUGIN_WINDOW_OPEN_CHANNELS: ReadonlySet<string> = new Set([
  'ghosts:schedule-draft',
  'ghosts:task-view-open',
  'ghosts:preview-open',
  'ghosts:live-screen-view',
]);

export function createHostPluginWindowOpenRelay<TWindow>(deps: {
  readStream(): HostPluginPromptStream | undefined;
  readOwner(): HostIpcOwnerStamp | null | undefined;
  findDocumentWindow(documentId: string): TWindow | undefined;
  isTrustedWindow(window: TWindow | null | undefined): window is TWindow;
  isWindowDestroyed(window: TWindow): boolean;
  isMainShellWindow(window: TWindow): boolean;
  sendToWindow(window: TWindow, channel: string, payload: unknown, ownerStamp: HostIpcOwnerStamp): void;
}) {
  return function receive(channel: string, raw: unknown): boolean {
    if (!HOST_PLUGIN_WINDOW_OPEN_CHANNELS.has(channel)) return false;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return true;
    const { document, streamId, ownerStamp, ...payload } = raw as Record<string, unknown>;
    const stream = deps.readStream();
    const owner = deps.readOwner();
    if (typeof document !== 'string' || !document || typeof streamId !== 'string' || !streamId
      || !owner?.dataOwnerId || !stream || stream.signal.aborted || stream.id !== streamId
      || !matchesHostIpcOwnerStamp(stream.owner, owner)
      || !matchesHostIpcOwnerStamp(ownerStamp as HostIpcOwnerStamp | undefined, owner)) return true;
    const window = deps.findDocumentWindow(document);
    if (!window || !deps.isTrustedWindow(window) || deps.isWindowDestroyed(window)
      || !deps.isMainShellWindow(window)) return true;
    deps.sendToWindow(window, channel, payload, { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration });
    return true;
  };
}
