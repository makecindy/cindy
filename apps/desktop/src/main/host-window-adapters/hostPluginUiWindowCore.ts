import { checkHostIpcValue, findHostIpcEntry, matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { MCP_APPS_INVOKE } from '../../shared/mcpApps.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { validDraftAppendRequest } from '../mcp-apps/draftAppend.js';
import type { HostIpcChannelAlias, HostIpcProxy } from '../host-ipc-proxy.js';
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

export const draftCheckEntry = findHostIpcEntry('plugin-ui:check-draft-append')!;
export const interestV2Entry = findHostIpcEntry('plugin-ui:native-interest:v2')!;

export function createHostDraftCheck(deps: {
  captureTrusted(event: { returnValue: unknown }): { id: string; signal: AbortSignal } | undefined;
  readOwner(): HostIpcOwnerStamp | null;
  proxy: Pick<HostIpcProxy, 'invoke'>;
  warn(): void;
}) {
  return (event: { returnValue: unknown }, args: readonly unknown[]) => {
    const op = 'check-draft-append-v1';
    const unavailable = { op, ok: false, reason: 'unavailable' };
    const check = async () => {
      const [input] = args;
      const owner = deps.readOwner();
      if (args.length !== 1 || !validDraftAppendRequest(input) || !owner?.dataOwnerId ||
          !matchesHostIpcOwnerStamp(input.ownerStamp, owner)) return { op, ok: false, reason: 'invalid' };
      const document = deps.captureTrusted(event);
      if (!document || document.signal.aborted) return unavailable;
      const result = await deps.proxy.invoke(draftCheckEntry, args, document);
      if (document.signal.aborted || !matchesHostIpcOwnerStamp(deps.readOwner(), owner) ||
          checkHostIpcValue(draftCheckEntry.result, result)) return unavailable;
      return result;
    };
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Draft check timed out')), draftCheckEntry.timeoutMs);
    });
    void Promise.race([check(), deadline]).then(
      result => { event.returnValue = result; },
      () => { event.returnValue = unavailable; deps.warn(); },
    ).finally(() => clearTimeout(timer));
  };
}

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
