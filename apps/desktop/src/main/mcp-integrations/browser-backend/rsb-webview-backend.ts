import type {
  BrowserActRequest,
  BrowserControlRequest,
  BrowserControlResult,
} from '@cindy/browser-control-runtime';
import { isPublicHttpResourceUrl, RecipeBrowserSessions } from '@cindy/browser-control-runtime';
import type { WebContents } from 'electron';

import {
  sanitizeLogicalBrowserTab,
  type RsbBrowserLogicalTab,
} from '../../../shared/rsbBrowserBridge.js';
import type { TabRegistry } from '../../rsb-browser-bridge/registry.js';
import { dispatchTabOp } from '../../rsb-browser-bridge/renderer-bridge.js';
import type { RendererBridgeOptions } from '../../rsb-browser-bridge/renderer-bridge.js';
import { runWebContentsOpWithGuard } from '../../rsb-browser-bridge/webContentsGuard.js';
import type {
  BackendRequest,
  BackendResult,
  BrowserBackend,
} from './types.js';
import {
  assertNonZeroGuestViewport,
  RsbWebviewAutomation,
} from './rsb-webview-automation.js';
import { artifactSessionRoot, RsbWebviewArtifacts, type BrowserArtifact } from './rsb-webview-artifacts.js';
import { RsbWebviewDialogs } from './rsb-webview-dialogs.js';
import { RsbWebviewNetwork } from './rsb-webview-network.js';
import { resolveUploadFiles } from './rsb-webview-upload-policy.js';

interface BackendLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

interface BrowserActivity {
  action: BrowserControlRequest['action'];
  finishedAt: string;
  ok: boolean;
  targetId?: string;
}

export interface RsbWebviewBackendOptions {
  registry: TabRegistry;
  getActiveSessionId: () => string | null;
  bridge: RendererBridgeOptions;
  logger: BackendLogger;
  artifactRoot?: () => string;
  artifactDownloadGraceMs?: number;
  disposeGraceMs?: number;
  resolveUploadRoots?: (sessionId: string) => Promise<string[]>;
  reattachWait?: { totalMs: number; pollMs: number };
  captureTimeoutMs?: number;
  pdfTimeoutMs?: number;
  platform?: NodeJS.Platform;
  readClipboardText?: () => string;
}

const TAB_REATTACH_TOTAL_MS = 5000;
const TAB_REATTACH_POLL_MS = 250;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 60_000;
const DEFAULT_CAPTURE_PAGE_TIMEOUT_MS = 15_000;
const DEFAULT_PRINT_TO_PDF_TIMEOUT_MS = 30_000;
const DEFAULT_DISPOSE_GRACE_MS = 1_500;
const RESTARTING_MESSAGE =
  'embedded browser control is restarting; retry shortly. If this persists, open Settings > Automation and choose one-click recovery';

function actionFailed(
  action: BrowserControlRequest['action'],
  message: string,
  errorCode: BrowserControlResult['errorCode'] = 'BROWSER_RUNTIME_ACTION_FAILED',
): BrowserControlResult {
  return {
    ok: false,
    action,
    errorCode,
    message,
  };
}

function actionOk<T>(
  action: BrowserControlRequest['action'],
  data: T,
): BrowserControlResult {
  return { ok: true, action, status: 200, data };
}

function safeTabMeta(wc: WebContents): { url: string; title: string } {
  let url = '';
  let title = '';
  try {
    url = wc.getURL?.() ?? '';
  } catch {
  }
  try {
    title = wc.getTitle?.() ?? '';
  } catch {
  }
  return { url, title };
}

function mayStartDownload(request: BrowserActRequest): boolean {
  return request.kind === 'click'
    || request.kind === 'clickCoords'
    || request.kind === 'press'
    || request.kind === 'select'
    || (
      (request.kind === 'type' || request.kind === 'fill')
      && request.submit === true
    );
}

function isErrAborted(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const r = err as { code?: unknown; errno?: unknown; message?: unknown };
  return r.code === 'ERR_ABORTED' || r.errno === -3
    || (typeof r.message === 'string' && r.message.includes('ERR_ABORTED') && r.message.includes('-3'));
}

function isMainDocumentStart(args: unknown[]): boolean {
  const d = args[0] as { isMainFrame?: unknown; isSameDocument?: unknown; isInPlace?: unknown } | undefined;
  if (d && typeof d === 'object' && typeof d.isMainFrame === 'boolean') {
    return d.isMainFrame && d.isSameDocument !== true && d.isInPlace !== true && args[2] !== true;
  }
  return args[3] === true && args[2] !== true;
}

function isPageInitiatedNavigation(args: unknown[]): boolean {
  const d = args[0] as { initiator?: unknown } | undefined;
  return Boolean(d && typeof d === 'object' && d.initiator);
}

const activeNavigations = new WeakMap<WebContents, () => void>();

function navigationOrigin(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
  } catch {
    return '';
  }
}

function redirectFailure(errno: number, destination: unknown): Error {
  const code = errno === -3 ? 'ERR_ABORTED' : errno === -102 ? 'ERR_CONNECTION_REFUSED' : `ERR_${Math.abs(errno)}`;
  const origin = navigationOrigin(destination);
  return Object.assign(new Error(`${code} (${errno})${origin ? ` loading ${origin}` : ''}`), { code, errno });
}

async function loadUrlWithTimeout(
  wc: WebContents,
  url: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) throw new Error('embedded browser control generation was replaced');
  if (wc.isDestroyed?.()) throw new Error('navigation aborted: webContents is already destroyed');
  let guardError: Error | null = null;
  let mainNavStarts = 0;
  let mainAborts = 0;
  let stopped = false;
  let committed = false;
  let lastError: Error | null = null;
  let pendingStartTimer: ReturnType<typeof setTimeout> | null = null;
  let settle: { resolve: (u: string) => void; reject: (e: Error) => void } | null = null;
  let rejectGuard!: (err: Error) => void;
  const guardPromise = new Promise<never>((_resolve, reject) => { rejectGuard = reject; });
  guardPromise.catch(() => undefined);
  const failGuard = (err: Error) => { if (!guardError) { guardError = err; rejectGuard(err); } };
  const supersede = () => failGuard(new Error('ERR_ABORTED (-3): superseded by another navigation'));
  const stopNavigation = () => {
    if (activeNavigations.get(wc) !== supersede || pendingStartTimer !== null) return;
    try { wc.stop(); } catch {}
  };
  const onAbort = () => {
    stopNavigation();
    failGuard(new Error('embedded browser control generation was replaced'));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    stopNavigation();
    failGuard(new Error(`navigation timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const emitter = wc as unknown as {
    on?: (ev: string, fn: (...args: unknown[]) => void) => unknown;
    removeListener?: (ev: string, fn: (...args: unknown[]) => void) => unknown;
    off?: (ev: string, fn: (...args: unknown[]) => void) => unknown;
  };
  const cleanups: Array<() => void> = [];
  const listen = (ev: string, fn: (...args: unknown[]) => void) => {
    if (typeof emitter.on !== 'function') return;
    emitter.on(ev, fn);
    cleanups.push(() => (emitter.removeListener ?? emitter.off)?.call(emitter, ev, fn));
  };
  const currentUrl = () => safeTabMeta(wc).url || url;
  listen('destroyed', () => failGuard(new Error('navigation aborted: webContents destroyed')));
  listen('render-process-gone', () => failGuard(new Error('navigation aborted: render process gone')));
  listen('did-start-navigation', (...args) => {
    if (!isMainDocumentStart(args)) return;
    if (pendingStartTimer !== null) {
      clearTimeout(pendingStartTimer);
      pendingStartTimer = null;
      if (activeNavigations.get(wc) === supersede) activeNavigations.delete(wc);
      supersede();
      return;
    }
    if (mainNavStarts > 0 && !isPageInitiatedNavigation(args)) {
      pendingStartTimer = setTimeout(() => {
        pendingStartTimer = null;
        if (guardError || signal.aborted || activeNavigations.get(wc) !== supersede) return;
        activeNavigations.delete(wc);
        supersede();
      }, 0);
    }
    mainNavStarts += 1;
    stopped = false;
    lastError = null;
  });
  listen('will-navigate', () => {
    if (pendingStartTimer === null) return;
    clearTimeout(pendingStartTimer);
    pendingStartTimer = null;
  });
  listen('did-navigate', () => { if (mainNavStarts > 0) committed = true; });
  listen('did-fail-load', (...args) => {
    if (args[4] !== true) return;
    const errno = typeof args[1] === 'number' ? args[1] : 0;
    if (errno === -3 && mainNavStarts < 2 && !committed) return;
    if (errno === -3 && (++mainAborts < mainNavStarts || mainNavStarts < 2)) return;
    if (errno !== -3 && mainNavStarts < 2) return;
    const err = redirectFailure(errno, args[3]);
    lastError = err;
    const waiter = settle;
    settle = null;
    waiter?.reject(err);
  });
  listen('did-stop-loading', () => {
    if (mainNavStarts < 2) return;
    stopped = true;
    const waiter = settle;
    settle = null;
    if (lastError) waiter?.reject(lastError);
    else waiter?.resolve(currentUrl());
  });

  try {
    activeNavigations.get(wc)?.();
    activeNavigations.set(wc, supersede);
    const loadPromise = wc.loadURL(url);
    loadPromise.catch(() => undefined);
    try {
      await Promise.race([loadPromise, guardPromise]);
      if (guardError) throw guardError;
      return url;
    } catch (err) {
      if (guardError || signal.aborted) throw guardError ?? err;
      if (mainNavStarts < 2) throw err;
      if (lastError) throw lastError;
      if (!isErrAborted(err)) {
        const errno = (err as { errno?: unknown } | null)?.errno;
        throw redirectFailure(typeof errno === 'number' ? errno : 0, url);
      }
      let finalUrl = currentUrl();
      if (!stopped) {
        const waitRedirect = new Promise<string>((resolve, reject) => { settle = { resolve, reject }; });
        waitRedirect.catch(() => undefined);
        finalUrl = await Promise.race([waitRedirect, guardPromise]);
      }
      if (guardError) throw guardError;
      if (!committed) throw redirectFailure(-3, url);
      return finalUrl;
    }
  } finally {
    if (pendingStartTimer !== null) clearTimeout(pendingStartTimer);
    if (activeNavigations.get(wc) === supersede) activeNavigations.delete(wc);
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    settle = null;
    for (const cleanup of cleanups) cleanup();
  }
}

export class RsbWebviewBackend implements BrowserBackend {
  readonly kind = 'rsb-webview' as const;
  private readonly automation: RsbWebviewAutomation;
  private readonly artifacts?: RsbWebviewArtifacts;
  private readonly dialogs: RsbWebviewDialogs;
  private readonly network: RsbWebviewNetwork;
  private readonly recipeSessions = new RecipeBrowserSessions();
  private readonly activity: BrowserActivity[] = [];
  private readonly activeCalls = new Set<Promise<BackendResult>>();
  private readonly backgroundCalls = new Set<Promise<unknown>>();
  private readonly pinLeases = new Set<() => void>();
  private readonly lifecycleAbort = new AbortController();
  private disposing = false;
  private disposePromise: Promise<void> | null = null;

  constructor(private readonly opts: RsbWebviewBackendOptions) {
    this.automation = new RsbWebviewAutomation(opts.logger);
    this.artifacts = opts.artifactRoot
      ? new RsbWebviewArtifacts(
        opts.artifactRoot,
        opts.logger,
        opts.artifactDownloadGraceMs,
      )
      : undefined;
    this.dialogs = new RsbWebviewDialogs(opts.logger);
    this.network = new RsbWebviewNetwork(opts.logger);
  }

  private resolveSessionId(req: BackendRequest): string | null {
    const fromReq = (req as { __mcpSessionId?: unknown }).__mcpSessionId;
    if (typeof fromReq === 'string' && fromReq !== '') return fromReq;
    return this.opts.getActiveSessionId();
  }

  async call(request: BackendRequest): Promise<BackendResult> {
    if (this.disposing) {
      return actionFailed(
        request.action,
        RESTARTING_MESSAGE,
        'BROWSER_RUNTIME_UNAVAILABLE',
      );
    }
    const operation = (async (): Promise<BackendResult> => {
      try {
        const result = await this.dispatch(request);
        this.assertActive();
        this.recordActivity(request, result.ok);
        return result;
      } catch (err) {
        this.opts.logger.warn('rsb-webview backend.call threw', {
          action: request.action,
          err,
        });
        const result = actionFailed(
          request.action,
          this.disposing
            ? RESTARTING_MESSAGE
            : err instanceof Error
              ? err.message
              : String(err),
          this.disposing
            ? 'BROWSER_RUNTIME_UNAVAILABLE'
            : 'BROWSER_RUNTIME_ACTION_FAILED',
        );
        this.recordActivity(request, false);
        return result;
      }
    })();
    this.activeCalls.add(operation);
    try {
      return await operation;
    } finally {
      this.activeCalls.delete(operation);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposing = true;
    this.lifecycleAbort.abort();
    this.disposePromise = this.performDispose();
    return this.disposePromise;
  }

  canReleaseClient(): boolean {
    return !this.disposing && this.activeCalls.size === 0 && this.backgroundCalls.size === 0;
  }

  private async performDispose(): Promise<void> {
    const shutdown = (async () => {
      const cleanup = await Promise.allSettled([
        Promise.resolve().then(() => this.automation.dispose()),
        Promise.resolve().then(() => this.artifacts?.dispose()),
        Promise.resolve().then(() => this.dialogs.dispose()),
        Promise.resolve().then(() => { this.recipeSessions.dispose(); this.network.dispose(); }),
        Promise.resolve().then(() => this.releasePinLeases()),
      ]);
      for (const result of cleanup) {
        if (result.status === 'rejected') {
          this.opts.logger.warn('rsb-webview backend cleanup failed during dispose', result.reason);
        }
      }
      await Promise.allSettled([
        ...this.activeCalls,
        ...this.backgroundCalls,
      ]);
    })();

    const graceMs = Math.max(0, this.opts.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const completed = await Promise.race([
      shutdown.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (!completed) {
      this.opts.logger.warn('rsb-webview backend dispose grace elapsed; replacement may continue', {
        graceMs,
        activeCalls: this.activeCalls.size,
        backgroundCalls: this.backgroundCalls.size,
      });
    }
  }

  async probeControl(options: { ensureHost?: boolean } = {}): Promise<void> {
    this.assertActive();
    const result = await dispatchTabOp(
      { op: 'probe' },
      this.opts.bridge,
      () => this.assertActive(),
      { ensureHost: options.ensureHost === true },
    );
    this.assertActive();
    if (!result.ok) throw new Error(result.error);
  }

  private assertActive(): void {
    if (this.disposing) {
      throw new Error('embedded browser control generation was replaced');
    }
  }

  private async dispatch(request: BackendRequest): Promise<BackendResult> {
    switch (request.action) {
      case 'recipeCommand': {
        const command = request.recipeCommand;
        if (!command || !request.targetId) return actionFailed(request.action, 'recipeCommand requires an explicit targetId and command');
        const resolved = await this.resolveTabForDirectAction(request, request.targetId);
        if (!resolved.ok) return resolved.result;
        const scope = JSON.stringify([this.resolveSessionId(request) ?? '', request.profile ?? '', request.targetId]);
        return this.withTabPin(request.targetId, async () => {
          if (command.method !== 'Cindy.begin') return actionOk(request.action,
            await this.recipeSessions.call(scope, command.sessionId ?? '', command.method, command.params));
          await this.network.observe(resolved.wc);
          const debuggerTransport = resolved.wc.debugger;
          const sessionId = this.recipeSessions.begin(scope, {
            send: async (method, params) => {
              this.assertActive();
              if (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchTouchEvent') {
                await assertNonZeroGuestViewport((commandMethod, commandParams) =>
                  commandParams === undefined
                    ? debuggerTransport.sendCommand(commandMethod)
                    : debuggerTransport.sendCommand(commandMethod, commandParams),
                );
                this.assertActive();
              }
              const result = await debuggerTransport.sendCommand(method, params);
              this.assertActive();
              return result;
            },
            subscribe: (listener) => {
              const handler = (_event: unknown, method: string, params: Record<string, unknown>) => listener(method, params);
              debuggerTransport.on('message', handler);
              return () => { debuggerTransport.removeListener('message', handler); };
            },
            onClose: (listener) => {
              resolved.wc.on('destroyed', listener);
              debuggerTransport.on('detach', listener);
              return () => { resolved.wc.removeListener('destroyed', listener); debuggerTransport.removeListener('detach', listener); };
            },
            dispose: () => {},
          });
          return actionOk(request.action, { sessionId });
        });
      }
      case 'status':
        return this.handleStatus(request);
      case 'doctor':
        return this.handleDoctor(request);
      case 'start':
      case 'stop':
        if (request.proxyServer !== undefined) {
          return actionFailed(
            request.action,
            'proxyServer is unsupported by the embedded browser backend; switch to the managed browser backend',
            'BROWSER_RUNTIME_INVALID_REQUEST',
          );
        }
        return actionOk(request.action, { ready: true });
      case 'profiles':
        return this.handleProfiles(request);
      case 'tabs':
        return this.handleTabs(request);
      case 'open':
        return this.handleOpen(request);
      case 'focus':
        return this.handleFocus(request);
      case 'close':
        return this.handleClose(request);
      case 'navigate':
        return this.handleNavigate(request);
      case 'snapshot':
        return this.handleSnapshot(request);
      case 'screenshot':
        return this.handleScreenshot(request);
      case 'pdf':
        return this.handlePdf(request);
      case 'console':
        return this.handleConsole(request);
      case 'act':
        return this.handleAct(request);
      case 'upload':
        return this.handleUpload(request);
      case 'dialog':
        return this.handleDialog(request);
      case 'requests':
        return this.handleRequests(request);
      case 'responseBody':
        return this.handleResponseBody(request);
      default:
        return actionFailed(
          request.action,
          `action '${request.action}' not yet supported in rsb-webview backend`,
        );
    }
  }

  private handleStatus(req: BackendRequest): BrowserControlResult {
    const sessionId = this.resolveSessionId(req);
    return actionOk(req.action, {
      ready: true,
      backend: 'rsb-webview',
      sessionId,
      tabCount: sessionId ? this.opts.registry.listBySession(sessionId).length : 0,
    });
  }

  private handleDoctor(req: BackendRequest): BrowserControlResult {
    const sessionId = this.resolveSessionId(req);
    return actionOk(req.action, {
      backend: 'rsb-webview',
      ok: true,
      activeSessionId: sessionId,
      totalRegisteredTabs: this.opts.registry.listAll().length,
      pinnedTabs: this.opts.registry.listPinned(),
      dialogs: this.dialogs.diagnostics(),
      ...(this.artifacts ? { artifacts: this.artifacts.diagnostics(sessionId ?? undefined) } : {}),
      network: this.network.diagnostics(),
      recentActivity: this.activity.slice(-20),
    });
  }

  private handleProfiles(req: BackendRequest): BrowserControlResult {
    return actionOk(req.action, {
      profiles: [
        {
          name: 'rsb',
          displayName: 'RSB Sidebar Browser',
          managed: false,
          default: true,
        },
      ],
    });
  }

  private sanitizeListedTabs(
    tabs: unknown,
    allowedTabIds?: ReadonlySet<string>,
  ): RsbBrowserLogicalTab[] | null {
    if (!Array.isArray(tabs)) return null;
    const seen = new Set<string>();
    const out: RsbBrowserLogicalTab[] = [];
    for (const item of tabs) {
      if (!item || typeof item !== 'object') continue;
      const tabId = (item as { tabId?: unknown }).tabId;
      if (typeof tabId !== 'string' || tabId === '' || seen.has(tabId)) continue;
      if (allowedTabIds && !allowedTabIds.has(tabId)) continue;
      seen.add(tabId);
      out.push(sanitizeLogicalBrowserTab(tabId, item));
    }
    return out;
  }

  private async handleTabs(req: BackendRequest): Promise<BrowserControlResult> {
    const sessionId = this.resolveSessionId(req);
    if (!sessionId) {
      return actionFailed(req.action, 'no active RSB session');
    }
    const listOp = { op: 'list' as const, sessionId };
    const queriedHost = this.opts.bridge.getHostWebContents(listOp);
    const queriedHostId =
      queriedHost && !queriedHost.isDestroyed?.() ? queriedHost.id : null;

    const additionalHostsById = new Map<
      number,
      { webContents: WebContents; tabIdSet: Set<string> }
    >();
    const rawAdditionalHosts =
      this.opts.bridge.getAdditionalListHostsForSession?.(sessionId) ?? [];
    for (const entry of rawAdditionalHosts) {
      const wc = entry?.webContents;
      if (!wc || wc.isDestroyed?.()) continue;
      if (queriedHostId !== null && wc.id === queriedHostId) continue;
      const existing = additionalHostsById.get(wc.id);
      if (existing) {
        for (const tabId of entry.tabIds) existing.tabIdSet.add(tabId);
      } else {
        additionalHostsById.set(wc.id, {
          webContents: wc,
          tabIdSet: new Set(entry.tabIds),
        });
      }
    }
    const additionalHosts = [...additionalHostsById.values()].filter(
      (entry) => entry.tabIdSet.size > 0,
    );

    const primaryPromise = dispatchTabOp(
      listOp,
      this.opts.bridge,
      () => this.assertActive(),
      { ensureHost: false },
    ).then(
      (listed) => ({ ok: true as const, listed }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    const additionalPromises = additionalHosts.map((host) =>
      dispatchTabOp(
        listOp,
        this.opts.bridge,
        () => this.assertActive(),
        { ensureHost: false, targetWebContents: host.webContents },
      ).then(
        (listed) => ({ ok: true as const, host, listed }),
        (err: unknown) => ({ ok: false as const, host, err }),
      ),
    );

    const [primaryOutcome, ...additionalOutcomes] = await Promise.all([
      primaryPromise,
      ...additionalPromises,
    ]);
    this.assertActive();

    let logicalTabs: RsbBrowserLogicalTab[] | null = null;
    if (primaryOutcome.ok) {
      if (primaryOutcome.listed?.ok) {
        logicalTabs = this.sanitizeListedTabs(primaryOutcome.listed.tabs);
      }
    } else {
      this.opts.logger.warn(
        'rsb-webview logical tab list unavailable; falling back to TabRegistry',
        { sessionId, err: primaryOutcome.err },
      );
    }

    const popoutLogicalTabs: RsbBrowserLogicalTab[] = [];
    const seenPopoutTabIds = new Set<string>();
    const succeededPopoutHosts = new Map<number, Set<string>>();
    for (const outcome of additionalOutcomes) {
      if (!outcome.ok) {
        this.opts.logger.warn(
          'rsb-webview popped-out logical tab list unavailable; continuing with remaining hosts',
          { sessionId, hostId: outcome.host.webContents.id, err: outcome.err },
        );
        continue;
      }
      if (!outcome.listed?.ok) continue;
      const sanitized = this.sanitizeListedTabs(
        outcome.listed.tabs,
        outcome.host.tabIdSet,
      );
      if (sanitized === null) continue;
      succeededPopoutHosts.set(outcome.host.webContents.id, outcome.host.tabIdSet);
      for (const tab of sanitized) {
        if (seenPopoutTabIds.has(tab.tabId)) continue;
        seenPopoutTabIds.add(tab.tabId);
        popoutLogicalTabs.push(tab);
      }
    }

    const records = this.opts.registry.listBySession(sessionId);
    if (logicalTabs !== null) {
      const mergedLogicalTabs = [...logicalTabs];
      const logicalIndexById = new Map<string, number>();
      for (let i = 0; i < mergedLogicalTabs.length; i += 1) {
        logicalIndexById.set(mergedLogicalTabs[i].tabId, i);
      }
      for (const popoutTab of popoutLogicalTabs) {
        const existingIdx = logicalIndexById.get(popoutTab.tabId);
        if (existingIdx !== undefined) {
          mergedLogicalTabs[existingIdx] = popoutTab;
        } else {
          logicalIndexById.set(popoutTab.tabId, mergedLogicalTabs.length);
          mergedLogicalTabs.push(popoutTab);
        }
      }

      const registryByTabId = new Map(records.map((record) => [record.tabId, record]));
      const logicalTabIds = new Set<string>();
      const tabs = mergedLogicalTabs.map((logicalTab) => {
        logicalTabIds.add(logicalTab.tabId);
        const record = registryByTabId.get(logicalTab.tabId);
        const wc = record ? this.opts.registry.getWebContentsByTabId(record.tabId) : null;
        const liveMeta = wc ? safeTabMeta(wc) : null;
        const url = liveMeta?.url || logicalTab.url;
        const title = liveMeta
          ? liveMeta.title || (!liveMeta.url || liveMeta.url === logicalTab.url ? logicalTab.title : '')
          : logicalTab.title;
        return {
          targetId: logicalTab.tabId,
          suggestedTargetId: logicalTab.tabId,
          tabId: logicalTab.tabId,
          url,
          title,
          pinned: this.opts.registry.isPinned(logicalTab.tabId),
        };
      });
      if (queriedHostId !== null) {
        for (const record of records) {
          if (logicalTabIds.has(record.tabId)) continue;
          const wc = this.opts.registry.getWebContentsByTabId(record.tabId);
          if (!wc) continue;
          const ownerWc = (
            wc as unknown as {
              hostWebContents?: WebContents & { isDestroyed?: () => boolean };
            }
          ).hostWebContents;
          if (
            !ownerWc
            || (typeof ownerWc.isDestroyed === 'function' && ownerWc.isDestroyed())
            || ownerWc.id === queriedHostId
          ) {
            continue;
          }
          const queriedPopoutTabs = succeededPopoutHosts.get(ownerWc.id);
          if (queriedPopoutTabs?.has(record.tabId)) {
            continue;
          }
          const meta = safeTabMeta(wc);
          tabs.push({
            targetId: record.tabId,
            suggestedTargetId: record.tabId,
            tabId: record.tabId,
            url: meta.url,
            title: meta.title,
            pinned: this.opts.registry.isPinned(record.tabId),
          });
        }
      }
      return actionOk(req.action, { tabs });
    }

    const seenFallbackIds = new Set<string>();
    const tabs = records.map((record) => {
      seenFallbackIds.add(record.tabId);
      const wc = this.opts.registry.getWebContentsByTabId(record.tabId);
      const meta = wc ? safeTabMeta(wc) : { url: '', title: '' };
      return {
        targetId: record.tabId,
        suggestedTargetId: record.tabId,
        tabId: record.tabId,
        url: meta.url,
        title: meta.title,
        pinned: this.opts.registry.isPinned(record.tabId),
      };
    });
    for (const popoutTab of popoutLogicalTabs) {
      if (seenFallbackIds.has(popoutTab.tabId)) continue;
      seenFallbackIds.add(popoutTab.tabId);
      tabs.push({
        targetId: popoutTab.tabId,
        suggestedTargetId: popoutTab.tabId,
        tabId: popoutTab.tabId,
        url: popoutTab.url,
        title: popoutTab.title,
        pinned: this.opts.registry.isPinned(popoutTab.tabId),
      });
    }
    return actionOk(req.action, { tabs });
  }

  private async handleOpen(req: BackendRequest): Promise<BackendResult> {
    const sessionId = this.resolveSessionId(req);
    if (!sessionId) {
      return actionFailed(req.action, 'no active RSB session');
    }
    const url = (req as { url?: string }).url;
    const result = await dispatchTabOp(
      { op: 'open', sessionId, url },
      this.opts.bridge,
      () => this.assertActive(),
    );
    if (!result.ok) {
      return actionFailed(req.action, result.error);
    }
    if (result.tabId) this.trackBackground(this.observeOpenedTab(result.tabId));
    return actionOk(req.action, {
      targetId: result.tabId,
      tabId: result.tabId,
    });
  }

  private async handleFocus(req: BackendRequest): Promise<BackendResult> {
    const sessionId = this.resolveSessionId(req);
    if (!sessionId) {
      return actionFailed(req.action, 'no active RSB session');
    }
    const tabId = this.extractTargetId(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const result = await dispatchTabOp(
      { op: 'focus', sessionId, tabId },
      this.opts.bridge,
      () => this.assertActive(),
    );
    if (!result.ok) return actionFailed(req.action, result.error);
    return actionOk(req.action, { tabId });
  }

  private async handleClose(req: BackendRequest): Promise<BackendResult> {
    const sessionId = this.resolveSessionId(req);
    if (!sessionId) {
      return actionFailed(req.action, 'no active RSB session');
    }
    const tabId = this.extractTargetId(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const result = await dispatchTabOp(
      { op: 'close', sessionId, tabId },
      this.opts.bridge,
      () => this.assertActive(),
    );
    if (!result.ok) return actionFailed(req.action, result.error);
    this.automation.forgetTab(tabId);
    this.recipeSessions.endMatching((scope) => {
      try {
        const parsed = JSON.parse(scope);
        return Array.isArray(parsed) && parsed[0] === sessionId && parsed[2] === tabId;
      } catch {
        return false;
      }
    });
    return actionOk(req.action, { tabId });
  }

  private async handleNavigate(req: BackendRequest): Promise<BackendResult> {
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const url = (req as { url?: string }).url;
    if (typeof url !== 'string' || url === '') {
      return actionFailed(req.action, 'url required');
    }
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    return this.withTabPin(tabId, async () => {
      this.automation.forgetTab(tabId);
      await this.tryObservePageSignals(resolved.wc, tabId);
      this.assertActive();
      const finalUrl = await loadUrlWithTimeout(
        resolved.wc,
        url,
        req.timeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
        this.lifecycleAbort.signal,
      );
      return actionOk(req.action, { tabId, url: finalUrl });
    });
  }

  private async handleSnapshot(req: BackendRequest): Promise<BackendResult> {
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    return this.withTabPin(tabId, async () => {
      await this.tryObservePageSignals(resolved.wc, tabId);
      const dialog = this.dialogs.pending(resolved.wc);
      if (dialog) {
        return actionOk(req.action, {
          format: req.snapshotFormat ?? 'ai',
          targetId: tabId,
          url: resolved.wc.getURL(),
          barrier: { kind: 'page-dialog', dialog },
          stats: { lines: 0, chars: 0, refs: 0, interactive: 0 },
        });
      }
      const data = await this.automation.snapshot(tabId, resolved.wc, req);
      return actionOk(req.action, data);
    });
  }

  private async handleScreenshot(req: BackendRequest): Promise<BackendResult> {
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    if (req.fullPage) {
      return actionFailed(
        req.action,
        'fullPage is not supported by the RSB webview backend (captures the visible viewport only)',
      );
    }
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    const timeoutMs =
      typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
        ? req.timeoutMs
        : (this.opts.captureTimeoutMs ?? DEFAULT_CAPTURE_PAGE_TIMEOUT_MS);
    return this.withTabPin(tabId, async () => {
      const image = await runWebContentsOpWithGuard(
        resolved.wc,
        () => resolved.wc.capturePage(),
        {
          label: 'capturePage',
          timeoutMs,
          signal: this.lifecycleAbort.signal,
        },
      );
      this.assertActive();
      const type = req.type === 'jpeg' ? 'jpeg' : 'png';
      const buffer = type === 'jpeg' ? image.toJPEG(85) : image.toPNG();
      return actionOk(req.action, {
        tabId,
        mimeType: type === 'jpeg' ? 'image/jpeg' : 'image/png',
        data: buffer.toString('base64'),
        bytes: buffer.length,
      });
    });
  }

  private async handlePdf(req: BackendRequest): Promise<BackendResult> {
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    const timeoutMs =
      typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
        ? req.timeoutMs
        : (this.opts.pdfTimeoutMs ?? DEFAULT_PRINT_TO_PDF_TIMEOUT_MS);
    return this.withTabPin(tabId, async () => {
      const pdf = await runWebContentsOpWithGuard(
        resolved.wc,
        () => resolved.wc.printToPDF({}),
        {
          label: 'printToPDF',
          timeoutMs,
          signal: this.lifecycleAbort.signal,
        },
      );
      this.assertActive();
      return actionOk(req.action, {
        tabId,
        mimeType: 'application/pdf',
        data: pdf.toString('base64'),
        bytes: pdf.length,
      });
    });
  }

  private async handleAct(req: BackendRequest): Promise<BackendResult> {
    const inner = (req as { request?: BrowserActRequest & { as?: string } }).request;
    if (!inner || typeof inner !== 'object') {
      return actionFailed(req.action, 'request body required');
    }
    if (
      typeof req.targetId === 'string'
      && typeof inner.targetId === 'string'
      && req.targetId !== inner.targetId
    ) {
      return actionFailed(req.action, 'targetId mismatch between act request and nested request');
    }
    const automationRequest = inner.timeoutMs === undefined && req.timeoutMs !== undefined
      ? { ...inner, timeoutMs: req.timeoutMs }
      : inner;
    const requestWithInnerTarget = {
      ...req,
      ...(typeof req.targetId === 'string'
        ? {}
        : typeof inner.targetId === 'string'
          ? { targetId: inner.targetId }
          : {}),
    } as BackendRequest;
    if (inner.kind === 'close') {
      const result = await this.handleClose(requestWithInnerTarget);
      if (!result.ok || !result.data || typeof result.data !== 'object') return result;
      return {
        ...result,
        data: { ...(result.data as Record<string, unknown>), kind: 'close' },
      };
    }

    const tabId = await this.resolveDirectActionTarget(requestWithInnerTarget);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const resolved = await this.resolveTabForDirectAction(requestWithInnerTarget, tabId);
    if (!resolved.ok) return resolved.result;
    const wc = resolved.wc;
    const humanVerification = this.automation.getHumanVerificationBarrier(tabId);
    if (humanVerification) {
      return actionOk(req.action, {
        tabId,
        kind: inner.kind,
        barrier: humanVerification,
      });
    }

    if (inner.kind === 'saveResource') {
      if (!this.artifacts) return actionFailed(req.action, 'managed downloads are unavailable');
      if (typeof inner.url !== 'string' || !isPublicHttpResourceUrl(inner.url)) {
        return actionFailed(req.action, 'saveResource.url must be an http(s) URL from snapshot(urls:true)');
      }
      this.automation.assertResource(tabId, inner.url);
      const sessionId = this.resolveSessionId(requestWithInnerTarget);
      if (!sessionId) return actionFailed(req.action, 'no active RSB session');
      return this.withTabPin(tabId, async () => {
        await this.tryObservePageSignals(wc, tabId);
        const captured = await this.artifacts!.capture(
          wc,
          { sessionId, timeoutMs: inner.timeoutMs ?? req.timeoutMs },
          async () => {
            wc.downloadURL(inner.url!);
            return undefined;
          },
        );
        if (!captured.downloads.some((artifact) => artifact.state === 'completed')) {
          return actionFailed(req.action, 'resource download did not complete');
        }
        return actionOk(req.action, {
          tabId,
          kind: inner.kind,
          url: inner.url,
          downloads: captured.downloads,
        });
      });
    }

    if (inner.kind === 'evaluate') {
      if (typeof inner.fn !== 'string' || inner.fn === '') {
        return actionFailed(req.action, 'evaluate.fn (JS expression source) required');
      }
      return this.withTabPin(tabId, async () => {
        await this.tryObservePageSignals(wc, tabId);
        let captured: { value: unknown; downloads: BrowserArtifact[] };
        try {
          captured = this.artifacts
            ? await this.artifacts.capture(
              wc,
              {
                sessionId: this.resolveSessionId(requestWithInnerTarget) ?? 'rsb',
                timeoutMs: inner.timeoutMs ?? req.timeoutMs,
              },
              () => this.automation.evaluate(tabId, wc, automationRequest),
            )
            : { value: await this.automation.evaluate(tabId, wc, automationRequest), downloads: [] };
        } catch (err) {
          return actionFailed(
            req.action,
            err instanceof Error ? err.message : String(err),
          );
        }
        return actionOk(req.action, {
          tabId,
          kind: 'evaluate',
          ...(typeof inner.as === 'string' ? { as: inner.as } : {}),
          result: captured.value,
          ...(captured.downloads.length > 0 ? { downloads: captured.downloads } : {}),
        });
      });
    }

    return this.withTabPin(tabId, async (retainTabPin) => {
      await this.tryObserveNetwork(wc, tabId);
      const opening = await this.tryWatchPageDialog(wc, tabId);
      const pendingDialog = opening ? this.dialogs.pending(wc) : undefined;
      if (pendingDialog) {
        opening?.cancel();
        return actionOk(req.action, {
          tabId,
          kind: inner.kind,
          barrier: { kind: 'page-dialog', dialog: pendingDialog },
        });
      }

      const actionStartedAt = Date.now();
      const runAction = async () => {
        const dialogBeforeStart = opening ? this.dialogs.pending(wc) : undefined;
        if (dialogBeforeStart) {
          opening?.cancel();
          return {
            tabId,
            kind: inner.kind,
            barrier: { kind: 'page-dialog', dialog: dialogBeforeStart },
          };
        }
        const actionPromise = this.automation.act(tabId, wc, automationRequest, {
          nativeKeyDispatch: async (type, keyCode, modifiers) => {
            this.assertActive();
            const sendInputEvent = (wc as unknown as {
              sendInputEvent?: (event: {
                type: 'keyDown' | 'keyUp' | 'char';
                keyCode: string;
                modifiers?: string[];
              }) => void;
            }).sendInputEvent;
            if (!sendInputEvent) throw new Error('native keyboard input is unavailable');
            sendInputEvent.call(wc, { type, keyCode, modifiers });
            this.assertActive();
          },
          platform: this.opts.platform,
          readClipboardText: this.opts.readClipboardText,
          waitForNetworkIdle: (timeoutMs) => this.network.waitForIdle(wc, { timeoutMs }),
        });
        if (!opening) return actionPromise;
        const outcome = await Promise.race([
          actionPromise.then((value) => ({ type: 'action' as const, value })),
          opening.opened.then((dialog) => ({ type: 'dialog' as const, dialog })),
        ]);
        if (outcome.type === 'action') {
          opening.cancel();
          const closedDialog = this.dialogs.recent(
            wc,
            undefined,
            actionStartedAt,
          );
          if (closedDialog && closedDialog.type !== 'alert') {
            return {
              tabId,
              kind: inner.kind,
              barrier: { kind: 'page-dialog', dialog: closedDialog },
            };
          }
          if (closedDialog) {
            return {
              ...outcome.value,
              dialogs: [{ ...closedDialog, handled: true }],
            };
          }
          return outcome.value;
        }
        if (outcome.dialog.type === 'alert') {
          const value = await actionPromise;
          const closedDialog = this.dialogs.recent(wc, outcome.dialog.id);
          return {
            ...value,
            dialogs: [{
              ...(closedDialog ?? outcome.dialog),
              handled: true,
            }],
          };
        }
        void actionPromise.catch((err) => {
          this.opts.logger.warn('browser action failed after a page dialog opened', {
            tabId,
            actionKind: inner.kind,
            err,
          });
        });
        const releaseRetainedPin = retainTabPin();
        void actionPromise.then(
          releaseRetainedPin,
          releaseRetainedPin,
        );
        return {
          tabId,
          kind: inner.kind,
          barrier: { kind: 'page-dialog', dialog: outcome.dialog },
        };
      };

      const captured = this.artifacts
        && mayStartDownload(inner)
        ? await this.artifacts.capture(
          wc,
          {
            sessionId: this.resolveSessionId(requestWithInnerTarget) ?? 'rsb',
            timeoutMs: inner.timeoutMs ?? req.timeoutMs,
          },
          runAction,
        )
        : { value: await runAction(), downloads: [] };
      return actionOk(req.action, {
        ...captured.value,
        ...(captured.downloads.length > 0 ? { downloads: captured.downloads } : {}),
      });
    });
  }

  private async handleConsole(req: BackendRequest): Promise<BackendResult> {
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    return this.withTabPin(tabId, async () => {
      const buffer = ensureConsoleBuffer(resolved.wc, this.opts.logger);
      const messages = buffer.drain();
      return actionOk(req.action, { tabId, messages });
    });
  }

  private async handleUpload(req: BackendRequest): Promise<BackendResult> {
    const sessionId = this.resolveSessionId(req);
    if (!sessionId) return actionFailed(req.action, 'no active RSB session');
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    return this.withTabPin(tabId, async () => {
      const roots = [
        ...(this.opts.artifactRoot
          ? [artifactSessionRoot(this.opts.artifactRoot(), sessionId)]
          : []),
        ...(this.opts.resolveUploadRoots
          ? await this.opts.resolveUploadRoots(sessionId)
          : []),
      ];
      const paths = await resolveUploadFiles(req.paths, roots);
      await this.tryObservePageSignals(resolved.wc, tabId);
      const data = await this.automation.setFiles(tabId, resolved.wc, {
        ...req,
        paths,
      });
      return actionOk(req.action, data);
    });
  }

  private async handleDialog(req: BackendRequest): Promise<BackendResult> {
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    return this.withTabPin(tabId, async () => {
      let dialog;
      try {
        dialog = await this.dialogs.respond(resolved.wc, {
          dialogId: req.dialogId,
          accept: req.accept,
          promptText: req.promptText,
          timeoutMs: req.timeoutMs,
        });
      } catch (err) {
        if (
          !(err instanceof Error)
          || err.message !== 'no page dialog is pending'
          || req.accept !== true
        ) {
          throw err;
        }
        const armed = this.dialogs.armNext(resolved.wc, {
          accept: true,
          promptText: req.promptText,
          timeoutMs: req.timeoutMs,
        });
        void armed.response.catch((responseErr) => {
          this.opts.logger.warn('prepared page dialog response expired', {
            tabId,
            err: responseErr,
          });
        });
        return actionOk(req.action, {
          tabId,
          armed: true,
          retryRequired: true,
        });
      }
      if (dialog.deferred) {
        if (
          dialog.closedBy === 'armed'
          || dialog.type === 'alert'
          || req.accept !== true
        ) {
          return actionOk(req.action, {
            tabId,
            dialog,
            handled: true,
          });
        }
        const armed = this.dialogs.armNext(resolved.wc, {
          accept: true,
          promptText: req.promptText,
          timeoutMs: req.timeoutMs,
        });
        void armed.response.catch((err) => {
          this.opts.logger.warn('prepared page dialog response expired', {
            tabId,
            err,
          });
        });
        return actionOk(req.action, {
          tabId,
          dialog,
          armed: true,
          retryRequired: true,
        });
      }
      return actionOk(req.action, { tabId, dialog });
    });
  }

  private async handleRequests(req: BackendRequest): Promise<BackendResult> {
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    return this.withTabPin(tabId, async () => {
      await this.network.observe(resolved.wc);
      const requests = this.network.readRequests(resolved.wc, {
        filter: typeof req.filter === 'string' ? req.filter : undefined,
        clear: req.clear === true,
      });
      return actionOk(req.action, { tabId, requests });
    });
  }

  private async handleResponseBody(req: BackendRequest): Promise<BackendResult> {
    const tabId = await this.resolveDirectActionTarget(req);
    if (!tabId) return actionFailed(req.action, 'targetId required');
    if (typeof req.url !== 'string' || req.url.trim() === '') {
      return actionFailed(req.action, 'responseBody.url required');
    }
    const resolved = await this.resolveTabForDirectAction(req, tabId);
    if (!resolved.ok) return resolved.result;
    return this.withTabPin(tabId, async () => {
      const response = await this.network.readResponseBody(resolved.wc, {
        url: req.url!,
        maxChars: req.maxChars,
        timeoutMs: req.timeoutMs,
      });
      return actionOk(req.action, { tabId, response });
    });
  }

  private recordActivity(req: BackendRequest, ok: boolean): void {
    const directTarget = (req as { targetId?: unknown }).targetId;
    const nestedTarget = (req as { request?: { targetId?: unknown } }).request?.targetId;
    const targetId = typeof directTarget === 'string' && directTarget !== ''
      ? directTarget
      : typeof nestedTarget === 'string' && nestedTarget !== ''
        ? nestedTarget
        : undefined;
    this.activity.push({
      action: req.action,
      finishedAt: new Date().toISOString(),
      ok,
      ...(targetId ? { targetId } : {}),
    });
    if (this.activity.length > 200) {
      this.activity.splice(0, this.activity.length - 200);
    }
  }

  private async tryWatchPageDialog(
    wc: WebContents,
    tabId: string,
  ): Promise<ReturnType<RsbWebviewDialogs['watchOpening']> | undefined> {
    if (this.disposing) return undefined;
    try {
      await this.dialogs.observe(wc);
      return this.dialogs.watchOpening(wc);
    } catch (err) {
      this.opts.logger.warn('RSB page dialog observation unavailable', { tabId, err });
      return undefined;
    }
  }

  private async tryObserveNetwork(wc: WebContents, tabId: string): Promise<void> {
    if (this.disposing) return;
    try {
      await this.network.observe(wc);
    } catch (err) {
      this.opts.logger.warn('RSB network observation unavailable', { tabId, err });
    }
  }

  private async tryObservePageSignals(wc: WebContents, tabId: string): Promise<void> {
    if (this.disposing) return;
    await this.tryObserveNetwork(wc, tabId);
    if (this.disposing) return;
    try {
      await this.dialogs.observe(wc);
    } catch (err) {
      this.opts.logger.warn('RSB page dialog observation unavailable', { tabId, err });
    }
  }

  private async observeOpenedTab(tabId: string): Promise<void> {
    try {
      const deadline = Date.now() + 2_000;
      for (;;) {
        if (this.disposing) return;
        const wc = this.opts.registry.getWebContentsByTabId(tabId);
        if (wc) {
          await this.tryObservePageSignals(wc, tabId);
          return;
        }
        if (Date.now() >= deadline) {
          this.opts.logger.warn('new browser tab was not reported before network capture arm', {
            tabId,
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } catch (err) {
      this.opts.logger.warn('failed to arm network capture for new browser tab', {
        tabId,
        err,
      });
    }
  }

  private trackBackground(operation: Promise<unknown>): void {
    this.backgroundCalls.add(operation);
    void operation.then(
      () => this.backgroundCalls.delete(operation),
      () => this.backgroundCalls.delete(operation),
    );
  }

  private async withTabPin<T>(
    tabId: string,
    body: (retainTabPin: () => (() => void)) => Promise<T>,
  ): Promise<T> {
    this.assertActive();
    const releasePin = this.acquireTabPin(tabId);
    let retained = false;
    try {
      this.assertActive();
      const result = await body(() => {
        retained = true;
        return releasePin;
      });
      this.assertActive();
      return result;
    } finally {
      if (!retained) releasePin();
    }
  }

  private acquireTabPin(tabId: string): () => void {
    const releaseRegistryPin = this.opts.registry.acquirePinLease(tabId);
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      this.pinLeases.delete(release);
      releaseRegistryPin();
    };
    this.pinLeases.add(release);
    return release;
  }

  private releasePinLeases(): void {
    for (const release of [...this.pinLeases]) release();
  }

  private extractTargetId(req: BackendRequest): string | null {
    const v = (req as { targetId?: unknown }).targetId;
    if (typeof v === 'string' && v !== '') return v;
    const sessionId = this.resolveSessionId(req);
    if (!sessionId) return null;
    const records = this.opts.registry.listBySession(sessionId);
    return records[records.length - 1]?.tabId ?? null;
  }

  private async resolveDirectActionTarget(req: BackendRequest): Promise<string | null> {
    const explicit = this.extractTargetId(req);
    if (explicit) return explicit;
    if (!this.opts.bridge.ensureHost || !this.opts.bridge.isDetached?.()) return null;
    const sessionId = this.resolveSessionId(req);
    if (!sessionId) return null;
    try {
      const ensured = await dispatchTabOp(
        { op: 'ensure', sessionId },
        this.opts.bridge,
        () => this.assertActive(),
      );
      this.assertActive();
      if (ensured.ok && typeof ensured.tabId === 'string') return ensured.tabId;
    } catch (err) {
      this.opts.logger.warn('targetless ensure tab-op failed', {
        action: req.action,
        err,
      });
    }
    return null;
  }

  private async resolveTabForDirectAction(
    req: BackendRequest,
    tabId: string,
  ): Promise<{ ok: true; wc: WebContents } | { ok: false; result: BrowserControlResult }> {
    const ensureHost = this.opts.bridge.ensureHost;
    const requestSessionId = this.resolveSessionId(req);
    if (ensureHost) {
      try {
        this.assertActive();
        await ensureHost(requestSessionId ?? undefined);
        this.assertActive();
      } catch (err) {
        this.opts.logger.warn('ensureHost failed before direct action', {
          action: req.action,
          err,
        });
        if (requestSessionId) {
          return {
            ok: false,
            result: actionFailed(
              req.action,
              err instanceof Error ? err.message : String(err),
              'BROWSER_RUNTIME_UNAVAILABLE',
            ),
          };
        }
      }
    }
    let resolved = this.resolveTabInActiveSession(req, tabId);
    if (resolved.ok || !ensureHost || !this.opts.bridge.isDetached?.()) return resolved;
    const sessionId = this.resolveSessionId(req);
    if (sessionId) {
      try {
        const ensured = await dispatchTabOp(
          { op: 'ensure', sessionId, tabId },
          this.opts.bridge,
          () => this.assertActive(),
        );
        this.assertActive();
        if (!ensured.ok) return resolved;
      } catch (err) {
        this.opts.logger.warn('ensure tab-op failed before direct action', {
          action: req.action,
          err,
        });
      }
    }
    resolved = this.resolveTabInActiveSession(req, tabId);
    if (resolved.ok) return resolved;
    const wait = this.opts.reattachWait ?? {
      totalMs: TAB_REATTACH_TOTAL_MS,
      pollMs: TAB_REATTACH_POLL_MS,
    };
    const deadline = Date.now() + wait.totalMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, wait.pollMs));
      this.assertActive();
      resolved = this.resolveTabInActiveSession(req, tabId);
      if (resolved.ok) return resolved;
    }
    return resolved;
  }

  private resolveTabInActiveSession(
    req: BackendRequest,
    tabId: string,
  ): { ok: true; wc: WebContents } | { ok: false; result: BrowserControlResult } {
    const action = req.action;
    const active = this.resolveSessionId(req);
    if (!active) {
      return { ok: false, result: actionFailed(action, 'no active RSB session') };
    }
    const recordSession = this.opts.registry.listBySession(active).find(
      (r) => r.tabId === tabId,
    );
    if (!recordSession) {
      return {
        ok: false,
        result: actionFailed(
          action,
          `tab ${tabId} not in active session ${active}`,
        ),
      };
    }
    const wc = this.opts.registry.getWebContentsByTabId(tabId);
    if (!wc) {
      return {
        ok: false,
        result: actionFailed(action, `tab ${tabId} not found or destroyed`),
      };
    }
    return { ok: true, wc };
  }
}

interface ConsoleMessage {
  level: number;
  source: string;
  message: string;
  line: number;
  sourceId: string;
  ts: number;
}

class ConsoleRingBuffer {
  private readonly cap = 200;
  private items: ConsoleMessage[] = [];

  push(msg: ConsoleMessage): void {
    this.items.push(msg);
    if (this.items.length > this.cap) {
      this.items.splice(0, this.items.length - this.cap);
    }
  }

  drain(): ConsoleMessage[] {
    const out = this.items;
    this.items = [];
    return out;
  }
}

const consoleBuffers = new WeakMap<WebContents, ConsoleRingBuffer>();

function ensureConsoleBuffer(
  wc: WebContents,
  logger: BackendLogger,
): ConsoleRingBuffer {
  let buf = consoleBuffers.get(wc);
  if (buf) return buf;
  buf = new ConsoleRingBuffer();
  consoleBuffers.set(wc, buf);
  const handler = (...args: unknown[]) => {
    try {
      const ts = Date.now();
      const first = args[1];
      if (first && typeof first === 'object' && 'level' in (first as object)) {
        const o = first as { level: number; message: string; lineNumber?: number; sourceId?: string; source?: string };
        buf.push({
          level: typeof o.level === 'number' ? o.level : 0,
          source: typeof o.source === 'string' ? o.source : 'guest',
          message: typeof o.message === 'string' ? o.message : String(o.message),
          line: typeof o.lineNumber === 'number' ? o.lineNumber : 0,
          sourceId: typeof o.sourceId === 'string' ? o.sourceId : '',
          ts,
        });
      } else {
        buf.push({
          level: typeof args[1] === 'number' ? (args[1] as number) : 0,
          source: 'guest',
          message: typeof args[2] === 'string' ? (args[2] as string) : String(args[2]),
          line: typeof args[3] === 'number' ? (args[3] as number) : 0,
          sourceId: typeof args[4] === 'string' ? (args[4] as string) : '',
          ts,
        });
      }
    } catch (err) {
      logger.warn('console-message handler threw', err);
    }
  };
  (wc as unknown as { on: (event: string, fn: (...args: unknown[]) => void) => void }).on(
    'console-message',
    handler,
  );
  return buf;
}
