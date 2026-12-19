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

interface InterestDocument { readonly id: string; readonly signal: AbortSignal }

export function createHostPluginUiReplay<TSender extends object>(deps: {
  readOwner(): HostIpcOwnerStamp | null | undefined;
  currentDocument(sender: TSender): InterestDocument | undefined;
  invoke(args: readonly unknown[], document: InterestDocument): Promise<unknown>;
  send(sender: TSender, payload: { epoch: string; updates: unknown[] }): void;
}) {
  type Interest = { document: InterestDocument; args: readonly unknown[]; epoch: string; owner: HostIpcOwnerStamp };
  const latest = new Map<TSender, Interest>();
  const current = (sender: TSender, interest: Interest) => {
    const owner = deps.readOwner();
    const document = deps.currentDocument(sender);
    return latest.get(sender) === interest && !interest.document.signal.aborted && document?.signal === interest.document.signal && !!owner?.dataOwnerId && matchesHostIpcOwnerStamp(interest.owner, owner);
  };
  return {
    forward(sender: TSender, args: readonly unknown[], invoke: () => Promise<unknown>) {
      const epoch = (args[0] as { epoch?: unknown } | null)?.epoch;
      const owner = deps.readOwner();
      const document = deps.currentDocument(sender);
      if (typeof epoch === 'string' && owner?.dataOwnerId && document && !document.signal.aborted) {
        const interest: Interest = { document, args, epoch, owner: { ...owner } };
        latest.set(sender, interest);
        document.signal.addEventListener('abort', () => { if (latest.get(sender) === interest) latest.delete(sender); }, { once: true });
      }
      return invoke();
    },
    reconnected() {
      for (const [sender, interest] of [...latest]) {
        if (!current(sender, interest)) { if (latest.get(sender) === interest) latest.delete(sender); continue; }
        void deps.invoke(interest.args, interest.document).then(result => {
          const updates = (result as { updates?: unknown } | null)?.updates;
          if (current(sender, interest) && Array.isArray(updates)) deps.send(sender, { epoch: interest.epoch, updates });
        }, () => undefined);
      }
    },
  };
}
