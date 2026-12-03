import { isSharedTaskPeer, isProviderSharePeer, REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_MANIFEST_CHANNEL } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { isRemoteResourcesUnsupported } from '@/device-link/remoteResourcesUnsupported';
import {
  isBoundedPluginResponse, marketItemMatchesPlugin, parsePluginManagementDetail,
  parsePluginManagementReceipt, parsePluginManagementSnapshot, parsePluginUiConsent, pluginApprovalToken,
  type ManagedMarketDetail, type ManagedPlugin,
} from './pluginManagementTypes';
import { parsePluginMarketPage, pluginMarketQueryInput, type PluginMarketPage, type PluginMarketQuery } from './pluginMarketCatalog';

/** Use DeviceLinkContext.invoke directly; preserve its final, synchronous queue fence. */
export type PluginManagementInvoke = <T = unknown>(deviceId: string, channel: string, args?: unknown[],
  options?: { preSend?: () => void; background?: boolean; onRequestWritten?: () => void; onNotSent?: () => void }) => Promise<T>;
export interface PluginManagementClientOptions {
  invoke: PluginManagementInvoke;
  deviceId: string;
  /** Target/view/connection fence, in addition to the built-in account-owner fence. */
  isCurrent?: () => boolean;
  captureOwner?: () => () => boolean;
}
export interface PluginManagementCapabilities { snapshot: boolean; uiConsent: boolean }
export type PluginManagementBegin = { operationId: string; uiConsentVersion?: 1 } & (
  | { kind: 'install'; detail: ManagedMarketDetail; installed?: ManagedPlugin }
  | { kind: 'uninstall' | 'enable' | 'disable' | 'approve-ui' | 'defer-ui'; installed: ManagedPlugin }
);
export class PluginManagementRequestError extends Error {
  constructor(message: string, readonly outcomeUnknown = false) { super(message); }
}
export function pluginManagementErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && error.code !== 'IPC_ERROR') return error.code;
  const message = error instanceof Error ? error.message : '';
  // Host IPC errors reach the phone as Error("[CODE] message") without a code (same form as deviceProvidersCache).
  return /^(?:Error invoking remote method '[^']+': Error: )?\[([A-Z0-9_]+)\]/.exec(message)?.[1] ?? (message || 'REQUEST_FAILED');
}
const descriptor = { protocolVersion: 1, primitives: ['status', 'markdown', 'action', 'form', 'list'] };
const validId = (id: string, max = 128) => typeof id === 'string' && id.length > 0 && id.length <= max && !id.includes('\0');
const localError = (code: string): never => { throw new PluginManagementRequestError(code); };
/** Input budget is UTF-8 bytes, matching the existing Host resource invoke contract. */
function utf8Bytes(value: string): number {
  let bytes = 0;
  for (const char of value) { const code = char.codePointAt(0)!; bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4; }
  return bytes;
}
export function createPluginManagementClient(options: PluginManagementClientOptions) {
  const isOwnerCurrent = options.captureOwner?.() ?? (() => {
    const owner = getMobileAuthOwner();
    return () => !owner.switching && isMobileAuthOwnerCurrent(owner);
  })();
  let uiCapabilityApproval = false;
  const isCurrent = () => isOwnerCurrent() && (options.isCurrent?.() ?? true);
  /**
   * Whether a failed request was written is decided from evidence, three ways (dispatcher N-1; see
   * plugin-mobile-implementation.md, "written or not"):
   * - written: a reply came back, or the transport's `onRequestWritten` ran (DeviceLinkContext.invoke calls it at the
   *   first write of this request itself; a link handshake's writes never count);
   * - not written: positive evidence it never left: this client's own check refused it (`preSend`), or the transport
   *   said so (`onNotSent`: the computer unavailable, the link never ready, link recovery failed, its check refused it
   *   before the write); a plain failure, safe to try again;
   * - neither (a transport that reports nothing, a failure whose source is unclear): possibly written. A mutation is
   *   then an unknown outcome, looked up and never replayed, exactly as a written one whose result is lost; it never
   *   shows "failed, try again", which would invite a second begin.
   */
  async function call<T>(channel: string, payload: unknown, parse: (value: unknown) => T, mutation = false, guard?: () => boolean, cleanup = false): Promise<T> {
    const requestCurrent = () => (cleanup ? isOwnerCurrent() : isCurrent()) && (!guard || guard());
    const assertRequestCurrent = () => {
      if (isSharedTaskPeer(options.deviceId) || isProviderSharePeer(options.deviceId)) localError('PLUGIN_MANAGEMENT_OWNER_ONLY');
      if (!requestCurrent()) localError('PLUGIN_MANAGEMENT_STALE'); };
    assertRequestCurrent();
    let written = false, refused = false;
    const onRequestWritten = () => { written = true; };
    const onNotSent = () => { if (!written) refused = true; };
    const preSend = () => { try { assertRequestCurrent(); } catch (error) { onNotSent(); throw error; } };
    let response: unknown;
    try {
      response = await options.invoke(options.deviceId, channel, [payload], { preSend, onRequestWritten, onNotSent });
    } catch (error) {
      const notWritten = !written && refused;
      if (error instanceof PluginManagementRequestError && (!mutation || notWritten)) throw error;
      throw new PluginManagementRequestError(pluginManagementErrorCode(error), mutation && !notWritten);
    }
    try {
      // A write's reply is the Host's state of its operation: once written, only a changed account or target drops it
      // (the controller places it by operation id). The per-request guard fences sending only.
      if (!(mutation ? (cleanup ? isOwnerCurrent() : isCurrent()) : requestCurrent()))
        throw new PluginManagementRequestError('PLUGIN_MANAGEMENT_STALE', mutation);
      if (!isBoundedPluginResponse(response)) throw new Error('INVALID_RESPONSE');
      return parse(response);
    } catch (error) {
      if (error instanceof PluginManagementRequestError) throw error;
      throw new PluginManagementRequestError(pluginManagementErrorCode(error), mutation);
    }
  }
  async function action<T>(name: string, input: Record<string, unknown>, parse: (value: unknown) => T, instance?: string, mutation = false, guard?: () => boolean, cleanup = false) {
    if (!isBoundedPluginResponse(input)) return localError('INVALID_INPUT');
    if (utf8Bytes(JSON.stringify(input)) > 64 * 1024) return localError('INPUT_TOO_LARGE');
    return call(REMOTE_RESOURCE_INVOKE_CHANNEL, {
      client: descriptor, collectionId: 'plugins', actionId: `management:${name}`, input,
      ...(instance ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: instance } } : {}),
    }, (response) => {
      if (!response || typeof response !== 'object' || !('result' in response)) throw new Error('INVALID_RESPONSE');
      return parse(response.result);
    }, mutation, guard, cleanup);
  }
  const receiptAction = (name: string, operationId: string, input: Record<string, unknown> = {}, mutation = false, guard?: () => boolean, cleanup = false) => {
    if (!validId(operationId)) return localError('INVALID_INPUT');
    return action(name, { operationId, ...input }, (v) => parsePluginManagementReceipt(v, operationId), undefined, mutation, guard, cleanup);
  };
  return {
    deviceId: options.deviceId,
    isCurrent,
    /** `ticket`: an optional per-request check, re-run right before the request leaves and when its reply lands. */
    async capabilities(ticket?: () => boolean): Promise<PluginManagementCapabilities> {
      try {
        return await call(REMOTE_RESOURCE_MANIFEST_CHANNEL, { client: descriptor }, (value) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_RESPONSE');
          const data = value as { collections?: Array<{ id?: string; actions?: Array<{ id?: string; disabled?: boolean }> }> };
          if (!Array.isArray(data.collections) || !data.collections.every((c) => c && typeof c.id === 'string'
            && (c.actions === undefined || (Array.isArray(c.actions) && c.actions.every((a) => a && typeof a.id === 'string'))))) throw new Error('INVALID_RESPONSE');
          const plugins = data.collections.find((c) => c.id === 'plugins');
          const actions = plugins?.actions ?? [];
          return { snapshot: actions.some((a) => a.id === 'management:snapshot' && !a.disabled),
            uiConsent: actions.some((a) => a.id === 'management:ui-consent' && !a.disabled) };
        }, false, ticket);
      } catch (error) {
        if (isRemoteResourcesUnsupported(error)) return { snapshot: false, uiConsent: false };
        throw error;
      }
    },
    async capability(ticket?: () => boolean): Promise<'supported' | 'unsupported'> {
      return (await this.capabilities(ticket)).snapshot ? 'supported' : 'unsupported';
    },
    uiConsent: () => action('ui-consent', {}, parsePluginUiConsent),
    /** `installed` (Host ≥ 0.1.130) returns the same shape with only the installed-maintenance market projection. */
    snapshot: (read?: 'installed') => action('snapshot', read ? { read } : {}, (value) => {
      const snapshot = parsePluginManagementSnapshot(value);
      uiCapabilityApproval = snapshot.uiCapabilityApproval === true;
      return snapshot;
    }),
    /** Paged market discovery (Host ≥ 0.1.130). Only an explicit INVALID_PARAMS marks an older Host. */
    async catalogPaging(ticket?: () => boolean): Promise<boolean> {
      try {
        return await action('snapshot', { read: 'capabilities' }, (value) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_RESPONSE');
          return (value as { catalogPaging?: unknown }).catalogPaging === true;
        }, undefined, false, ticket);
      } catch (error) {
        if (error instanceof PluginManagementRequestError && error.message === 'INVALID_PARAMS') return false;
        throw error;
      }
    },
    catalog(query: PluginMarketQuery, ticket?: () => boolean): Promise<PluginMarketPage> {
      let input: Record<string, unknown>;
      try { input = pluginMarketQueryInput(query); } catch { return Promise.reject(new PluginManagementRequestError('INVALID_INPUT')); }
      return action('snapshot', { read: 'catalog', query: input }, parsePluginMarketPage, undefined, false, ticket);
    },
    async detail(pluginId: string, ticket?: () => boolean) {
      if (!validId(pluginId, 1024)) return localError('INVALID_INPUT');
      return action('market-detail', { pluginId }, (v) => {
        const detail = parsePluginManagementDetail(v);
        if (detail.pluginId !== pluginId) throw new Error('INVALID_RESPONSE');
        return detail;
      }, undefined, false, ticket);
    },
    begin(request: PluginManagementBegin, guard?: () => boolean) {
      if (!validId(request.operationId)) return localError('INVALID_INPUT');
      if ((request.kind === 'approve-ui' || request.kind === 'defer-ui' || request.uiConsentVersion !== undefined)
        && (!uiCapabilityApproval || request.uiConsentVersion !== 1)) return localError('PLUGIN_UI_APPROVAL_UNSUPPORTED');
      const installed = request.installed;
      if (installed && !validId(installed.instanceKey, 1024)) return localError('INVALID_INPUT');
      const input: Record<string, unknown> = { operationId: request.operationId, kind: request.kind,
        ...(request.uiConsentVersion === 1 ? { uiConsentVersion: 1 } : {}),
        ...(installed ? { expectedInstalledApproval: pluginApprovalToken(installed) } : {}) };
      if (request.kind === 'install') {
        const detail = parsePluginManagementDetail(request.detail);
        if (detail.installState === 'conflict' || (installed && !marketItemMatchesPlugin(detail, installed))
          || (!installed && detail.installState !== 'not-installed')) return localError('PLUGIN_INSTALL_CHANGED');
        input.pluginId = detail.pluginId;
        input.expectedReleaseId = detail.releaseId;
        if (detail.sourceType !== 'server') input.expectedManifest = detail.manifest;
      }
      return action('begin', input, (v) => parsePluginManagementReceipt(v, request.operationId), installed?.instanceKey, true, guard);
    },
    operation: (id: string) => receiptAction('operation', id),
    answer(id: string, requestId: string, confirmed: boolean, guard?: () => boolean, interruptEngineTurns?: boolean) {
      if (!validId(requestId) || typeof confirmed !== 'boolean') return localError('INVALID_INPUT');
      return receiptAction('answer', id, { requestId, confirmed, ...(confirmed && interruptEngineTurns ? { interruptEngineTurns: true } : {}) }, true, guard, false);
    },
    cancel: (id: string, guard?: () => boolean) => receiptAction('cancel', id, {}, true, guard),
    /** Controller teardown only: cancel the original Host operation after its view is gone. Owner fencing remains mandatory. */
    async cancelForCleanup(id: string) { return receiptAction('cancel', id, {}, true, undefined, true); },
  };
}
export type PluginManagementClient = ReturnType<typeof createPluginManagementClient>;
