import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { MCP_APPS_INVOKE } from '../../shared/mcpApps.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { HostIpcChannelAlias } from '../host-ipc-proxy.js';
import type { HostPluginPromptStream } from './hostPluginConfirmationsCore.js';

export const PLUGIN_UI_STATE_CHANNEL = 'plugin-ui:state';
export const PLUGIN_UI_NATIVE_INTEREST = 'plugin-ui:native-interest';

function mapNativeInterest(args: readonly unknown[]): unknown[] {
  const [sessionId, raw, ...rest] = args;
  const request = raw && typeof raw === 'object' ? raw as { op?: unknown; epoch?: unknown; entries?: unknown } : null;
  if (rest.length || sessionId !== null || request?.op !== 'native-interest')
    throw createIpcError('UNSUPPORTED_CAPABILITY', 'MCP_APP_UNSUPPORTED');
  return [{ epoch: request.epoch, entries: request.entries }];
}

export const HOST_PLUGIN_UI_ALIAS: HostIpcChannelAlias = Object.freeze({
  channel: MCP_APPS_INVOKE, entry: PLUGIN_UI_NATIVE_INTEREST, map: mapNativeInterest,
});

export interface HostPluginUiFrame {
  readonly document: unknown;
  readonly streamId: unknown;
  readonly ownerStamp: unknown;
  readonly epoch: unknown;
  readonly updates: unknown;
}

export function createHostPluginUiWindowRelay<TWindow>(deps: {
  readStream(): HostPluginPromptStream | undefined;
  readOwner(): HostIpcOwnerStamp | null | undefined;
  findDocumentWindow(documentId: string): TWindow | undefined;
  isTrustedWindow(window: TWindow | null | undefined): window is TWindow;
  isWindowDestroyed(window: TWindow): boolean;
  sendToWindow(window: TWindow, channel: string, payload: unknown): void;
}) {
  return function receive(frame: HostPluginUiFrame): boolean {
    const stream = deps.readStream();
    const owner = deps.readOwner();
    const { document, streamId, epoch, updates } = frame;
    if (typeof document !== 'string' || !document || typeof streamId !== 'string' || !streamId
      || typeof epoch !== 'string' || !Array.isArray(updates) || !owner?.dataOwnerId || !stream || stream.signal.aborted
      || stream.id !== streamId || !matchesHostIpcOwnerStamp(stream.owner, owner)
      || !matchesHostIpcOwnerStamp(frame.ownerStamp as HostIpcOwnerStamp | undefined, owner)) return false;
    const window = deps.findDocumentWindow(document);
    if (!window || !deps.isTrustedWindow(window) || deps.isWindowDestroyed(window)) return false;
    deps.sendToWindow(window, PLUGIN_UI_STATE_CHANNEL, { epoch, updates });
    return true;
  };
}
