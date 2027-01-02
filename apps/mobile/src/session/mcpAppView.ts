import { Keyboard, Platform } from 'react-native';
import { getMobileHeights } from './mcpAppMeasuredHeights';
import { CryptoDigestAlgorithm, digestStringAsync, getRandomBytes } from 'expo-crypto';
import { confirmsMcpAppViewGone, McpAppController, McpAppHeightGuard, McpAppViewSlots, mcpAppFailureKey, type AppRpc } from '@cindy/maker-shared/mcp-app-controller';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import {
  McpAppSdkCache,
  MCP_APPS_INVOKE,
  MCP_APP_CINDY_LINKS,
  MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE,
  isMcpAppFileVersion,
  type McpAppDocument,
} from '@cindy/maker-shared/mcp-apps';
import { prepareMcpAppNativeDocument, supportsNativeViewPackages, type McpAppNativeDocument } from './mcpAppNativeDocument';
import { assertViewPackageActive, isSharedTaskPeer } from '@cindy/device-link';
import type { DeviceLinkContextValue, MobileViewPackageLink } from '@/device-link/DeviceLinkContext';
import { assertMobileViewPackage, mobileViewPackages, type MobileViewPackage } from './mobileViewPackage';
import { openMobileMcpAppFileCache } from './mcpAppFileDiskCache';
import { McpAppRemoteFiles } from './mcpAppRemoteFiles';

export interface McpAppViewState {
  loading: boolean;
  ready?: true;
  height: number;
  unmeasured?: true;
  focus?: { top: number; bottom: number };
  filesUnavailable?: boolean;
  fileLimitError?: 'mcpApps.fileTooLarge' | 'mcpApps.viewFileLimit';
  error?: ReturnType<typeof mcpAppFailureKey> | 'mcpApps.mobileUpdateRequired' | 'mcpApps.webViewUpdateRequired' | 'mcpApps.pluginRevoked';
}
type Invoke = (device: string, channel: string, args: unknown[], options?: { noResultCache?: boolean; preSend?: () => void }) => Promise<unknown>;

const viewSlots = new McpAppViewSlots();
const sdkCache = new McpAppSdkCache(text => digestStringAsync(CryptoDigestAlgorithm.SHA256, text));

export function hasMcpAppSlotWaiters(owner: unknown, deviceId: string): boolean {
  return viewSlots.hasWaiters(owner, deviceId);
}

export const MCP_APP_DEFAULT_HEIGHT = 320;
export const MCP_APP_LOADING_HEIGHT = 80;
const UNMEASURED_GRACE_MS = 1_500;
export class McpAppView {
  readonly id = Array.from(getRandomBytes(24), (byte) => byte.toString(16).padStart(2, '0')).join('');
  readonly bridgeKey = Array.from(getRandomBytes(24), (byte) => byte.toString(16).padStart(2, '0')).join('');
  readonly controller: McpAppController;
  readonly owner = getMobileAuthOwner();
  document?: McpAppDocument;
  nativeDocument?: McpAppNativeDocument;
  width = 0;
  state: McpAppViewState;
  closing = false;
  disposed = false;
  inject?: (script: string) => void;
  private listeners = new Set<(state: McpAppViewState) => void>();
  private readonly heightCacheKey: string;
  private readonly heights = getMobileHeights();
  private hasSize = false;
  private resultDelivered = false;
  private pagePhase: 'static' | 'initializing' | 'ready' = 'static';
  private fallbackTimer?: ReturnType<typeof setTimeout>;
  private unmeasuredTimer?: ReturnType<typeof setTimeout>;
  private pendingMeasurement?: { height: number; width: number; keyboardVisible: boolean };
  private readonly placeholder: number;
  private measuringWithKeyboard = false;
  private readonly heightGuard = new McpAppHeightGuard(() => console.warn('[mcp-apps] App height feedback loop bounded'));
  private closePromise?: Promise<void>;
  private readonly packageAbort = new AbortController();
  private readonly fileAbort = new AbortController();
  private packageLink?: MobileViewPackageLink;
  private files?: McpAppRemoteFiles;
  private delivery = Promise.resolve();
  private linkEpoch?: number;
  private readonly currentLinkEpoch: () => number | undefined;

  constructor(
    private readonly invoke: Invoke, readonly deviceId: string, readonly sessionId: string, readonly clientId: string,
    private readonly changed: () => void,
    private readonly removed: () => void,
    openLink: (url: string, isCurrent?: () => boolean) => Promise<void>, _ownerGeneration: number, placeholder = MCP_APP_DEFAULT_HEIGHT,
    readonly isPlugin = false,
    getUserCloseEpoch?: (device: string) => number,
    onUserClose?: (device: string, listener: () => void) => () => void,
    readonly isPageSession = false,
    preparePackageLink?: DeviceLinkContextValue['prepareViewPackageLink'],
  ) {
    this.heightCacheKey = JSON.stringify([deviceId, sessionId, clientId]);
    this.placeholder = placeholder;
    this.state = { loading: true, height: placeholder, ...(isPageSession ? {} : { unmeasured: true as const }) };
    const sdkOwner = this.owner;
    const currentLinkEpoch = () => getUserCloseEpoch?.(deviceId);
    this.currentLinkEpoch = currentLinkEpoch;
    const released = () => viewSlots.released(sdkOwner, deviceId, deviceId);
    this.controller = new McpAppController(
      (id, input) => {
        if (input.op === 'open' || input.op === 'open-session' || input.op === 'open-resource') this.linkEpoch = currentLinkEpoch();
        const operationLinkEpoch = typeof input.openId === 'string' ? currentLinkEpoch() : undefined;
        const send = (request: Record<string, unknown>) => {
          const preSend = () => {
            if (!isMobileAuthOwnerCurrent(sdkOwner)) throw new Error('MCP_APP_OWNER_CHANGED');
            if (currentLinkEpoch() !== this.linkEpoch) throw new Error('MCP_APP_LINK_CLOSED');
            if ((request.op === 'open' || request.op === 'open-session') && this.closing) throw new Error('MCP_APP_OPEN_CANCELLED');
          };
          preSend();
          if (request.op === 'open' || request.op === 'open-session') {
            const context = { ...request.context as Record<string, unknown>,
              ...(isSharedTaskPeer(deviceId) ? {} : { [MCP_APP_CINDY_LINKS]: true }) };
            const open = async () => {
              if (isPlugin && preparePackageLink && supportsNativeViewPackages() && !isSharedTaskPeer(deviceId)) {
                this.packageLink?.dispose();
                this.packageLink = await preparePackageLink(deviceId, preSend, () => { void this.close(); });
                try {
                  preSend();
                  this.packageLink?.assertCurrent();
                } catch (error) {
                  this.packageLink?.dispose();
                  this.packageLink = undefined;
                  throw error;
                }
              }
              const files = isPlugin && request.op === 'open' && !isSharedTaskPeer(deviceId)
                ? { files: 1, fileCache: 1 }
                : {};
              return invoke(deviceId, MCP_APPS_INVOKE,
                [id, { ...request, context, ...(this.packageLink ? { viewPackage: 1 } : {}), ...files }],
                { noResultCache: true, preSend: this.packageLink?.assertCurrent ?? preSend });
            };
            return open();
          }
          if (request.op === 'poll') return invoke(deviceId, MCP_APPS_INVOKE, [id, request], { noResultCache: true });
          const result = invoke(deviceId, MCP_APPS_INVOKE, [id, request]);
          if (request.op !== 'teardown') return result;
          return result.catch(error => {
            if (confirmsMcpAppViewGone(error)) released();
            throw error;
          });
        };
        return viewSlots.control(sdkOwner, deviceId, deviceId, input, async allocated => {
          if (input.op === 'open' || input.op === 'open-session') return sdkCache.open(sdkOwner, deviceId, input, async request => {
            const reply = await send(request);
            if (request.op === 'open' || request.op === 'open-session') allocated?.();
            return reply;
          }, () => {
            if (!isMobileAuthOwnerCurrent(sdkOwner)) throw new Error('MCP_APP_OWNER_CHANGED');
          }, released);
          const result = await send(input);
          if (input.op === 'teardown') released();
          return result;
        }, operationLinkEpoch,
          onUserClose ? closed => {
            const unwatch = onUserClose(deviceId, closed);
            if (currentLinkEpoch() !== operationLinkEpoch) closed();
            return unwatch;
          } : undefined);
      }, sessionId, clientId,
      (message) => {
        if (this.disposed) return;
        if (this.closing) {
          if (
            message.method === 'ui/resource-teardown' ||
            (message.method === undefined && ('result' in message || 'error' in message) && !this.files?.hasTokens(message))
          ) {
            this.deliver(message);
          }
          return;
        }
        const files = this.files;
        if (files) {
          this.delivery = this.delivery.then(async () => {
            if (this.disposed || this.closing) return;
            const resolved = await files.resolve(message);
            if (!this.disposed && !this.closing) this.deliver(resolved);
          }).catch(() => {});
          return;
        }
        if (hasExecutionComputerFile(message)) {
          this.localFilesUnavailable();
          return;
        }
        this.deliver(message);
      },
      (message) => {
        if (this.closing) return;
        if (message.method === 'ui/initialize') {
          this.pagePhase = 'initializing';
          this.heightGuard.reset();
          this.pendingMeasurement = undefined;
          clearTimeout(this.fallbackTimer);
          this.fallbackTimer = undefined;
        }
        if (message.method === 'ui/notifications/initialized') {
          this.pagePhase = 'ready';
          this.update({ loading: false });
          this.scheduleMeasurementFallback();
          if (this.state.unmeasured && this.unmeasuredTimer === undefined)
            this.unmeasuredTimer = setTimeout(() => this.update({ unmeasured: undefined }), UNMEASURED_GRACE_MS);
        }
        if (!this.isPageSession && message.method === 'ui/notifications/size-changed' &&
            typeof message.params?.height === 'number' && Number.isFinite(message.params.height) && message.params.height > 0) {
          if (!this.width || (this.pagePhase === 'initializing' && this.resultDelivered)) return;
          const keyboardVisible = Keyboard.isVisible?.() === true;
          if (this.measuringWithKeyboard !== keyboardVisible) {
            this.heightGuard.reset();
            this.measuringWithKeyboard = keyboardVisible;
          }
          const cssWidth = message.params.width;
          const needsScale = Platform.OS === 'ios' && typeof cssWidth === 'number' &&
            cssWidth > 0 && cssWidth === Math.round(this.width) && cssWidth < this.width;
          const height = this.heightGuard.accept(needsScale
            ? message.params.height * (this.width / cssWidth)
            : message.params.height);
          this.pendingMeasurement = { height, width: this.width, keyboardVisible };
          if (this.pagePhase === 'ready' && this.resultDelivered) this.adoptMeasurement();
          else this.scheduleMeasurementFallback();
        }
      },
      (error) => this.fail(error), (url, isDocumentCurrent) => openLink(url, isDocumentCurrent ? () =>
        isDocumentCurrent() && !this.disposed && !this.closing && !isSharedTaskPeer(deviceId) &&
        isMobileAuthOwnerCurrent(sdkOwner) && this.isLinkCurrent() : undefined),
      isPageSession ? 'session' : undefined,
      isPageSession ? ready => {
        if (this.closing) return;
        if (ready) {
          this.pagePhase = 'ready';
          this.update({ loading: false, ready: true });
        } else {
          this.update({ ready: undefined });
        }
      } : undefined,
    );
  }

  private deliver(message: AppRpc): void {
    if (!this.closing && (message.method === 'ui/notifications/tool-result' || message.method === 'ui/notifications/tool-cancelled')) {
      this.resultDelivered = true;
      this.scheduleMeasurementFallback();
    }
    const serialized = JSON.stringify(JSON.stringify(message)).replace(/</g, '\\u003c');
    this.inject?.(`window.dispatchEvent(new MessageEvent('message',{data:JSON.parse(${serialized}),source:window}));true;`);
  }
  subscribe(listener: (state: McpAppViewState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => { this.listeners.delete(listener); };
  }
  private scheduleMeasurementFallback(): void {
    if (!this.pendingMeasurement || this.fallbackTimer !== undefined || this.pagePhase === 'initializing') return;
    if (this.pagePhase === 'static' || this.resultDelivered)
      this.fallbackTimer = setTimeout(() => this.adoptMeasurement(), 500);
  }
  private adoptMeasurement(): void {
    clearTimeout(this.fallbackTimer);
    this.fallbackTimer = undefined;
    const sample = this.pendingMeasurement;
    this.pendingMeasurement = undefined;
    if (!sample || sample.width !== this.width || this.closing) return;
    this.hasSize = true;
    if (!sample.keyboardVisible && !Keyboard.isVisible?.()) this.heights.remember(this.heightCacheKey, sample.width, sample.height);
    clearTimeout(this.unmeasuredTimer);
    this.update({ height: sample.height, unmeasured: undefined });
  }
  setWidth(width: number): void {
    if (Number.isFinite(width) && width > 0 && width !== this.width && !this.disposed) {
      this.width = width;
      this.heightGuard.resize(width);
      if (!this.isPageSession && !this.hasSize) {
        const remembered = this.heights.get(this.heightCacheKey, width);
        this.update({ height: remembered ?? this.placeholder, ...(remembered !== undefined ? { unmeasured: undefined } : {}) });
      } else this.changed();
    }
  }
  adoptRememberedHeight(): void {
    if (this.isPageSession || this.hasSize || this.disposed || !(this.width > 0)) return;
    const remembered = this.heights.get(this.heightCacheKey, this.width);
    if (remembered !== undefined) this.update({ height: remembered, unmeasured: undefined });
  }
  setViewport(width: number, height: number): void {
    this.setWidth(width);
    if (this.isPageSession && Number.isFinite(height) && height > 0 && height !== this.state.height)
      this.update({ height });
  }
  private update(value: Partial<McpAppViewState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...value };
    this.listeners.forEach((listener) => listener(this.state));
    this.changed();
  }
  isLinkCurrent(): boolean {
    return this.currentLinkEpoch() === this.linkEpoch;
  }

  canParkOffscreen(): boolean {
    return !this.isPageSession
      && !this.closing
      && !this.disposed
      && !!this.document
      && !!this.nativeDocument
      && !this.state.error
      && !this.state.filesUnavailable
      && isMobileAuthOwnerCurrent(this.owner)
      && this.isLinkCurrent();
  }

  async open(context: Record<string, unknown>, active = () => true, onSlotPressure?: () => void): Promise<void> {
    try {
      const document = await this.controller.open(context, waiting => {
        if (waiting) onSlotPressure?.();
        if (this.closing || !active()) return false;
        this.update({ loading: !waiting, error: waiting ? 'mcpApps.viewLimit' : undefined });
        return true;
      });
      if (!document || this.closing) return;
      if (document.transport === 'sandbox') throw new Error('MCP_APP_INVALID_DOCUMENT');
      if (document.files === 1 && this.isPlugin && !this.isPageSession && !isSharedTaskPeer(this.deviceId)) {
        const sessionId = this.controller.sessionId;
        const fileCacheEnabled = document.fileCache === 1 && isMcpAppFileVersion(document.fileScope);
        const cache = fileCacheEnabled
          ? openMobileMcpAppFileCache(this.owner, this.deviceId, document.fileScope!, () => !this.closing && !this.disposed)
          : null;
        this.files = new McpAppRemoteFiles(
          document.viewId,
          (token, offset, options) => {
            const request: Record<string, unknown> = { op: 'file-read', viewId: document.viewId, token, offset };
            if (options?.ifNoneMatch) request.ifNoneMatch = options.ifNoneMatch;
            return this.invoke(this.deviceId, MCP_APPS_INVOKE, [sessionId, request], {
              noResultCache: true,
              preSend: () => {
                if (
                  this.closing
                  || options?.signal?.aborted
                  || !isMobileAuthOwnerCurrent(this.owner)
                  || !this.isLinkCurrent()
                ) {
                  throw new Error('MCP_APP_VIEW_UNAVAILABLE');
                }
              },
            });
          },
          {
            cache,
            fileCacheEnabled,
            signal: this.fileAbort.signal,
            onLimitError: limitError => {
              if (this.closing || this.disposed) return;
              this.update({
                fileLimitError: limitError.code === MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE
                  ? 'mcpApps.fileTooLarge'
                  : 'mcpApps.viewFileLimit',
              });
            },
          },
        );
      }
      const descriptor = document.viewPackage;
      const link = this.packageLink;
      const signal = this.packageAbort.signal;
      let content: MobileViewPackage | undefined;
      if (descriptor) {
        if (!link || !supportsNativeViewPackages()) throw new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
        if (document.html) throw new Error('MCP_APP_INVALID_VIEW_PACKAGE');
        assertMobileViewPackage(descriptor);
        const fields = { viewId: document.viewId, ticket: descriptor.ticket };
        link.assertCurrent();
        content = await mobileViewPackages.get(this.owner, this.deviceId, descriptor, signal,
          (offset, timeoutMs, blockSignal) => link.invoke(this.controller.sessionId, { op: 'package-read', ...fields, offset },
            timeoutMs, blockSignal));
        assertViewPackageActive(signal);
        const ready = await link.invoke(this.controller.sessionId, { op: 'package-ready', ...fields }, 2_600, signal);
        if ((ready as { ok?: unknown } | null)?.ok !== true) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
        assertViewPackageActive(signal);
        link.assertCurrent();
      } else {
        link?.dispose();
        this.packageLink = undefined;
      }
      const prepare = content
        ? prepareMcpAppNativeDocument(document, this.bridgeKey, this.isPageSession, content)
        : prepareMcpAppNativeDocument(document, this.bridgeKey, this.isPageSession);
      const nativeDocument = await prepare.catch(error => {
        if (descriptor && /HTML_PREVIEW_START_FAILED|MCP_APP_NATIVE_UPDATE_REQUIRED/.test(String(error)))
          throw new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
        throw error;
      });
      if (this.closing) { await nativeDocument.close(); return; }
      try { this.packageLink?.assertCurrent(); } catch (error) { await nativeDocument.close(); throw error; }
      this.document = document;
      this.nativeDocument = nativeDocument;
      this.changed();
    } catch (error) { if (!this.closing) this.fail(error); }
  }
  receive(data: string): void {
    if (this.disposed) return;
    try {
      const envelope = JSON.parse(data) as { key?: string; message: AppRpc };
      if (envelope.key !== this.bridgeKey) return;
      if (envelope.message.method === 'ui/notifications/sandbox-webview-update-required') {
        this.fail(new Error('MCP_APP_WEBVIEW_UPDATE_REQUIRED'));
        return;
      }
      if (envelope.message.method === 'ui/notifications/cindy-mobile-focus') {
        if (this.closing) return;
        const rect = envelope.message.params;
        if (rect === null) this.update({ focus: undefined });
        else if (rect && typeof rect.top === 'number' && typeof rect.bottom === 'number'
          && Number.isFinite(rect.top) && Number.isFinite(rect.bottom)
          && rect.top >= 0 && rect.bottom > rect.top && rect.bottom <= this.state.height + 1)
          this.update({ focus: { top: rect.top, bottom: rect.bottom } });
        return;
      }
      if (envelope.message.method === 'ui/notifications/sandbox-proxy-ready')
        this.controller.sandboxReady(this.nativeDocument?.resourceUrl);
      else this.controller.receive(envelope.message);
    } catch { this.fail(new Error('MCP_APP_INVALID_MESSAGE')); }
  }
  private localFilesUnavailable(): void {
    this.update({ loading: false, ready: undefined, error: undefined, filesUnavailable: true });
    void this.close();
  }
  fail(error: unknown): void {
    if (this.closing) return;
    if (/MCP_APP_FILES_LOCAL_ONLY/.test(String(error))) { this.localFilesUnavailable(); return; }
    if (/MCP_APP_WEBVIEW_UPDATE_REQUIRED/.test(String(error))) {
      this.update({ loading: false, ready: undefined, error: 'mcpApps.webViewUpdateRequired' });
      void this.close();
      return;
    }
    this.update({ loading: false, ready: undefined, error: /MCP_APP_NATIVE_UPDATE_REQUIRED/.test(String(error))
      ? 'mcpApps.mobileUpdateRequired' : this.isPlugin && /MCP_PLUGIN_UNAVAILABLE|MCP_APP_SERVER_CHANGED|MCP_APP_VIEW_UNAVAILABLE/.test(String(error))
        ? 'mcpApps.pluginRevoked' : mcpAppFailureKey(error) });
    void this.close();
  }
  close(): Promise<void> {
    return this.closePromise ??= this.closeView();
  }
  private async closeView(): Promise<void> {
    this.closing = true;
    this.packageAbort.abort();
    this.fileAbort.abort();
    this.packageLink?.dispose();
    clearTimeout(this.fallbackTimer);
    clearTimeout(this.unmeasuredTimer);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); });
    this.controller.prepareNativeClose();
    if (this.document?.viewPackage) void this.nativeDocument?.close().catch(() => {});
    this.changed();
    try {
      await Promise.race([this.controller.close().catch(() => {}), deadline]);
    } finally {
      clearTimeout(timer);
      this.disposed = true;
      this.inject = undefined;
      this.listeners.clear();
      this.removed();
      await this.nativeDocument?.close().catch(() => {});
    }
  }
}

function hasExecutionComputerFile(message: AppRpc): boolean {
  let budget = 50_000;
  const visit = (value: unknown, depth: number): boolean => {
    if (--budget < 0 || depth > 24 || !value || typeof value !== 'object') return false;
    const object = value as Record<string, unknown>;
    if (object.type === 'resource_link' && typeof object.uri === 'string'
      && /^(?:cindy-media:|library:|handoff:)/i.test(object.uri)) return true;
    return Object.values(object).some((child) => visit(child, depth + 1));
  };
  return visit(message.params, 0) || visit(message.result, 0);
}
