import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import { DEFAULT_SCROLL_PIXELS, RecipeBrowserSessions, resolveScrollDelta } from '@cindy/browser-control-runtime';
import { buildDomReadSource } from '@cindy/browser-control-runtime/dom-read';
import type {
  BrowserExtensionBridge,
  BrowserExtensionClientInfo,
  BrowserExtensionJobResult,
} from '../../browser-extension/bridge.js';
import { openRecipeInputFileSync, readRecipeInputFileSync, resolveUploadBatchSync, UploadSizeError } from './rsb-webview-upload-policy.js';
import type { BackendRequest, BackendResult, BrowserBackend } from './types.js';

export interface UserBrowserPageControl {
  bridge: BrowserExtensionBridge;
  ghostId: string;
  instanceId: string;
  pluginName: string;
}

export interface UserBrowserLauncher {
  startBrowser?(): Promise<void>;
  isBrowserRunning?(): Promise<boolean>;
  inspectBrowserState?(): Promise<{
    running: boolean;
    hasWindow?: boolean;
    hasVisibleWindow?: boolean;
  }>;
}

export interface UserBrowserBackendOptions extends UserBrowserLauncher {
  getLauncher?(control: UserBrowserPageControl): UserBrowserLauncher;
  getPageControl(): UserBrowserPageControl | null;
  getUnavailableReason?(): 'plugin-missing' | 'plugin-updating' | 'plugin-selection-required';
  getDeviceName?(): string | undefined;
  resolveUploadRoots?(sessionId: string): Promise<string[]>;
  logger: {
    info(message: string, meta?: unknown): void;
    warn(message: string, meta?: unknown): void;
  };
  now?(): number;
  reconnectWaitMs?: number;
  startupWaitMs?: number;
  launchCooldownMs?: number;
}

interface TargetRecord {
  targetId: string;
  alias: string;
  label?: string;
  clientId: string;
  tabId: number;
  url: string;
  title?: string;
}

export const USER_BROWSER_UNSUPPORTED_HINT =
  '用户浏览器执行端不支持此操作;需要时请明确告知用户并改用 Cindy 专用浏览器(external),不要自行切换。';

export const USER_BROWSER_CAPABILITIES = Object.freeze({
  evaluate: false,
  screenshot: false,
  network: false,
  upload: false,
  dialog: false,
  console: false,
  pdf: false,
  focus: false,
  close: false,
  trustedInput: false,
  pointer: false,
  rawProtocol: false,
});

export const USER_BROWSER_PARITY_VERSION = '0.4.43';
export const USER_BROWSER_PARITY_CAPABILITIES = Object.freeze({
  evaluate: true,
  screenshot: true,
  network: true,
  upload: true,
  dialog: true,
  console: true,
  pdf: false,
  focus: true,
  close: true,
  trustedInput: false,
  pointer: true,
  rawProtocol: false,
});

export function extensionSupportsParity(version: string | null | undefined): boolean {
  return extensionAtLeast(version, USER_BROWSER_PARITY_VERSION);
}

export const USER_BROWSER_CHUNKED_UPLOAD_VERSION = '0.4.61';
const USER_BROWSER_FRAMES_VERSION = '0.4.61';
export const USER_BROWSER_DIRECTIONAL_SCROLL_VERSION = '0.4.76';
export const USER_BROWSER_SENSITIVE_FIELDS_VERSION = '0.4.57';

function extensionAtLeast(version: string | null | undefined, wanted: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  if (!match) return false;
  const want = wanted.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = Number(match[i + 1]) - want[i];
    if (diff) return diff > 0;
  }
  return true;
}

export function userBrowserCapabilities(
  control: UserBrowserPageControl | null,
): Readonly<Record<keyof typeof USER_BROWSER_CAPABILITIES, boolean>> {
  const clients = control?.bridge.connectedClients() ?? [];
  return clients.length === 0 || clients.some((c) => extensionSupportsParity(c.version))
    ? USER_BROWSER_PARITY_CAPABILITIES
    : USER_BROWSER_CAPABILITIES;
}

function matchProfile<T extends { id: string }>(clients: T[], profile: string): T[] {
  const exact = clients.filter((c) => c.id === profile);
  return exact.length ? exact : clients.filter((c) => c.id.startsWith(profile));
}

function actionFailed(
  action: BackendRequest['action'],
  message: string,
  errorCode: BackendResult['errorCode'] = 'BROWSER_RUNTIME_ACTION_FAILED',
): BackendResult {
  return { ok: false, action, errorCode, message };
}

function actionOk(action: BackendRequest['action'], data: unknown): BackendResult {
  return { ok: true, action, status: 200, data };
}

function unsupported(action: BackendRequest['action'], what: string): BackendResult {
  return actionFailed(
    action,
    `${what}:${USER_BROWSER_UNSUPPORTED_HINT}`,
    'BROWSER_RUNTIME_INVALID_REQUEST',
  );
}

function outdated(action: BackendRequest['action'], what: string): BackendResult {
  return actionFailed(
    action,
    `${what}需要 Cindy 浏览器扩展 ${USER_BROWSER_PARITY_VERSION} 或更新版本:请告知用户在扩展管理页更新或重新加载 Cindy 扩展;也可以改用 Cindy 专用浏览器(external),不要自行切换。`,
    'BROWSER_RUNTIME_INVALID_REQUEST',
  );
}

const CHROME_FAILURE_CAUSES = new Set([
  'FRAME_NOT_READY', 'PERMISSION_DENIED', 'TAB_OR_WINDOW_GONE', 'PAGE_UNAVAILABLE',
  'CAPTURE_RATE_LIMITED', 'BROWSER_BUSY', 'SCRIPT_CONNECTION_LOST', 'UNKNOWN',
]);
const UPLOAD_BATCH_BYTES_MAX = 30_000_000;
const UPLOAD_CHUNK_BYTES = 4_000_000;
const UPLOAD_CHUNKED_BYTES_MAX = 1024 * 1024 * 1024;
function uploadTooLarge(action: BackendRequest['action'], scope: 'file' | 'batch'): BackendResult {
  const manual = '请告知用户在原浏览器的当前页面手动选择文件，选好后 Cindy 可以继续操作。';
  const message = scope === 'file'
    ? `单个文件超过 1 GiB，扩展无法把它安全地放入页面内存。${manual}`
    : `这些文件合计超过 1 GiB。如果每个文件都能单独上传，可以按当前扩展支持的大小分批上传。${manual}`;
  return actionFailed(action, message, 'BROWSER_RUNTIME_INVALID_REQUEST');
}

const UPLOAD_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const TAB_ACTION_LABEL: Partial<Record<BackendRequest['action'], string>> = {
  focus: '切换活动标签页',
  close: '关闭标签页',
  screenshot: '截图',
  console: '读取控制台',
  requests: '读取网络请求',
  responseBody: '读取网络响应',
  dialog: '处理原生弹窗',
  upload: '上传文件',
  pdf: '导出 PDF',
};

const NOT_CONFIGURED_MESSAGE =
  '没有已启用的浏览器扩展插件提供页面控制(安装并启用 Cindy Chrome 插件后再选择「我的浏览器」)。';
const DISCONNECTED_MESSAGE =
  '浏览器扩展尚未连接；start 会尝试启动浏览器并等待连接。自动启动后仍未连接时检查扩展是否启用或需要配对；未连接不代表未安装。';
const BROWSER_RUNNING_DISCONNECTED_MESSAGE =
  '检测到用户浏览器已在运行，但 Cindy 扩展尚未连接（可能是扩展休眠、未启用或需要配对）；已跳过重复启动浏览器。请切换到浏览器唤醒或检查 Cindy 扩展状态后再试，不要反复重试，也不要自行切换浏览器模式或通过 shell 启动 Playwright / Chrome。';
const LAUNCH_COOLDOWN_DISCONNECTED_MESSAGE =
  '刚刚已尝试启动用户浏览器但 Cindy 扩展仍未连接；请检查浏览器中的 Cindy 扩展是否已启用或需要配对，避免反复重试启动。';

const UNPAIRED_MESSAGE =
  '浏览器扩展已连到 Cindy,但还没完成配对或授权:请让用户在 Cindy Chrome 插件页确认这个浏览器,或重新启用插件后再查询 status。';
const AUTHENTICATION_TIMEOUT_MESSAGE =
  '浏览器扩展已连到 Cindy，但等待扩展完成认证超时。请检查 Cindy Chrome 扩展状态后再试。';

function clientConnectionState(clients: BrowserExtensionClientInfo[]):
  'connected' | 'authenticating' | 'pairing-required' | 'disconnected' {
  if (clients.some(client => client.connected)) return 'connected';
  if (clients.some(client => client.authenticationPending)) return 'authenticating';
  if (clients.some(client => client.trusted === false)) return 'pairing-required';
  return 'disconnected';
}

const DEFAULT_RECONNECT_WAIT_MS = 8_000;
const DEFAULT_LAUNCH_COOLDOWN_MS = 60_000;
const AUTOMATIC_HANDSHAKE_WAIT_MS = 5_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class UserBrowserBackend implements BrowserBackend {
  readonly kind = 'user-browser' as const;
  private readonly targets = new Map<string, TargetRecord>();
  private readonly recipeSessions = new RecipeBrowserSessions();
  private readonly sessionTabs = new Map<string, Map<string, { clientId: string; tabId: number }>>();
  private readonly clientBoots = new Map<string, string>();
  private readonly everReady = new Set<string>();
  private readonly recipePumps = new Map<string, () => Promise<void>>();
  private nextAlias = 1;
  private disposed = false;
  private lastFailedLaunchAt: number | null = null;
  private preparing: { wantsLaunch: boolean; promise: Promise<string | undefined> } | null = null;

  constructor(private readonly opts: UserBrowserBackendOptions) {}

  async call(request: BackendRequest): Promise<BackendResult> {
    if (this.disposed)
      return actionFailed(
        request.action,
        'user browser backend disposed',
        'BROWSER_RUNTIME_UNAVAILABLE',
      );
    try {
      let disconnectedMessage: string | undefined;
      if (!['status', 'doctor', 'profiles', 'stop'].includes(request.action) &&
          request.proxyServer === undefined && request.proxyAllowedHostnames === undefined) {
        disconnectedMessage = await this.ensureConnected(request);
      }
      if (this.disposed) return actionFailed(request.action, 'user browser backend disposed', 'BROWSER_RUNTIME_UNAVAILABLE');
      const result = await this.dispatch(request, disconnectedMessage);
      if (!this.disposed) this.noteSessionTab(request, result);
      return result;
    } catch (err) {
      if (request.action === 'upload' && err instanceof UploadSizeError && err.limit === UPLOAD_CHUNKED_BYTES_MAX) {
        return uploadTooLarge(request.action, err.scope);
      }
      this.opts.logger.warn('user-browser backend call threw', {
        action: request.action,
        err: err instanceof Error ? err.message : String(err),
      });
      return actionFailed(request.action, err instanceof Error ? err.message : String(err));
    }
  }

  private hostDeviceName(): string | undefined {
    try {
      const name = this.opts.getDeviceName?.()?.trim();
      return name || undefined;
    } catch {
      return undefined;
    }
  }

  private withHostContext(message: string): string {
    const device = this.hostDeviceName();
    return device ? `当前任务电脑（${device}）：${message}` : message;
  }

  private async checkBrowserState(launcher: UserBrowserLauncher): Promise<{
    running: boolean;
    hasWindow?: boolean;
    hasVisibleWindow?: boolean;
  }> {
    if (launcher.inspectBrowserState) {
      try {
        const state = await launcher.inspectBrowserState();
        return {
          running: Boolean(state?.running),
          hasWindow: state?.hasWindow,
          hasVisibleWindow: state?.hasVisibleWindow,
        };
      } catch {
        return { running: false };
      }
    }
    if (!launcher.isBrowserRunning) return { running: false };
    try {
      return { running: Boolean(await launcher.isBrowserRunning()) };
    } catch {
      return { running: false };
    }
  }

  private async ensureConnected(req: BackendRequest): Promise<string | undefined> {
    const control = this.opts.getPageControl();
    if (!control || this.connectedClients(control).length > 0) return undefined;
    if (!req.profile && this.preparing) this.preparing.wantsLaunch = true;
    if (!this.preparing) {
      const state: { wantsLaunch: boolean; promise: Promise<string | undefined> } = {
        wantsLaunch: !req.profile,
        promise: Promise.resolve(undefined),
      };
      const now = this.opts.now ?? Date.now;
      const stillCurrent = () => !this.disposed && this.opts.getPageControl()?.bridge === control.bridge;
      const isRunningWithoutWindow = (s: { running: boolean; hasWindow?: boolean }) =>
        s.running && s.hasWindow === false;
      const canWakeRunningBrowser = (s: {
        running: boolean;
        hasWindow?: boolean;
        hasVisibleWindow?: boolean;
      }) => s.running && (s.hasWindow === false || s.hasVisibleWindow === false);
      const isRunningWithWindow = (s: {
        running: boolean;
        hasWindow?: boolean;
        hasVisibleWindow?: boolean;
      }) => s.running && !canWakeRunningBrowser(s);
      const prepare = async (): Promise<string | undefined> => {
        const startupWaitMs = this.opts.startupWaitMs ?? 35_000;
        const readConnection = async () => {
          const status = await control.bridge.status();
          if (!stillCurrent() || !status.ok) return { state: 'unavailable' } as const;
          for (const client of status.clients) {
            if (client.connected) {
              this.everReady.add(client.id);
              this.lastFailedLaunchAt = null;
            }
          }
          return { state: clientConnectionState(status.clients), hadConnected: status.hadConnectedClient };
        };
        const readAfterAuthentication = async () => {
          let connection = await readConnection();
          if (connection.state !== 'authenticating') return connection;
          const deadline = now() + startupWaitMs;
          while (stillCurrent() && connection.state === 'authenticating' && now() < deadline) {
            await sleep(Math.min(250, deadline - now()));
            if (!stillCurrent()) return { state: 'unavailable' } as const;
            connection = await readConnection();
          }
          return connection;
        };
        const connectionMessage = {
          'pairing-required': this.withHostContext(UNPAIRED_MESSAGE),
          authenticating: this.withHostContext(AUTHENTICATION_TIMEOUT_MESSAGE),
          connected: undefined,
          disconnected: undefined,
          unavailable: undefined,
        };
        let connection = await readAfterAuthentication();
        if (!stillCurrent() || connection.state !== 'disconnected') return connectionMessage[connection.state];

        const hadConnected = connection.hadConnected === true || this.everReady.size > 0;
        const launcher = this.opts.getLauncher?.(control) ?? this.opts;
        let browserState = await this.checkBrowserState(launcher);
        if (!isRunningWithoutWindow(browserState) && (hadConnected || browserState.running)) {
          const reconnectWaitMs = this.opts.reconnectWaitMs ?? DEFAULT_RECONNECT_WAIT_MS;
          const reconnectDeadline = now() + reconnectWaitMs;
          while (
            stillCurrent() &&
            this.connectedClients(control).length === 0 &&
            now() < reconnectDeadline
          ) {
            await sleep(500);
            if (!stillCurrent()) return undefined;
            connection = await readAfterAuthentication();
            if (connection.state !== 'disconnected') return connectionMessage[connection.state];
          }
          if (!stillCurrent() || this.connectedClients(control).length > 0) return undefined;
          browserState = await this.checkBrowserState(launcher);
        }

        if (isRunningWithWindow(browserState)) {
          this.opts.logger.info('user-browser already running while extension disconnected; skipping launch', {
            hasWindow: browserState.hasWindow,
            hasVisibleWindow: browserState.hasVisibleWindow,
            hadConnected,
          });
          return this.withHostContext(BROWSER_RUNNING_DISCONNECTED_MESSAGE);
        }
        if (!launcher.startBrowser) return undefined;

        const cooldownMs = this.opts.launchCooldownMs ?? DEFAULT_LAUNCH_COOLDOWN_MS;
        if (
          state.wantsLaunch &&
          this.lastFailedLaunchAt !== null &&
          cooldownMs > 0 &&
          now() - this.lastFailedLaunchAt < cooldownMs
        ) {
          this.opts.logger.info('user-browser launch skipped during post-timeout cooldown');
          return this.withHostContext(LAUNCH_COOLDOWN_DISCONNECTED_MESSAGE);
        }

        let launched = false;
        let skippedBecauseRunning = false;
        const launchIfWanted = async () => {
          if (!state.wantsLaunch || launched || skippedBecauseRunning) return;
          const currentState = await this.checkBrowserState(launcher);
          if (!stillCurrent() || this.connectedClients(control).length > 0) return;
          if (isRunningWithWindow(currentState)) {
            skippedBecauseRunning = true;
            this.opts.logger.info('user-browser detected running before delayed launch; skipping launch', {
              hasWindow: currentState.hasWindow,
              hasVisibleWindow: currentState.hasVisibleWindow,
            });
            return;
          }
          if (isRunningWithoutWindow(currentState)) {
            this.opts.logger.info('user-browser running with 0 windows; waking browser profile');
          } else if (currentState.running && currentState.hasVisibleWindow === false) {
            this.opts.logger.info('user-browser running with no visible windows; waking browser in background');
          }
          launched = true;
          await launcher.startBrowser!();
        };
        await launchIfWanted();
        if (skippedBecauseRunning) return this.withHostContext(BROWSER_RUNNING_DISCONNECTED_MESSAGE);

        const deadline = now() + startupWaitMs;
        while (stillCurrent() && this.connectedClients(control).length === 0 && now() < deadline) {
          await sleep(500);
          if (!stillCurrent()) return undefined;
          connection = await readConnection();
          if (connection.state === 'authenticating') continue;
          if (connection.state !== 'disconnected') return connectionMessage[connection.state];
          if (now() < deadline) {
            await launchIfWanted();
            if (skippedBecauseRunning) return this.withHostContext(BROWSER_RUNNING_DISCONNECTED_MESSAGE);
          }
        }
        if (!stillCurrent() || this.connectedClients(control).length > 0) return undefined;
        connection = await readConnection();
        if (launched && connection.state === 'disconnected') this.lastFailedLaunchAt = now();
        return connectionMessage[connection.state];
      };
      state.promise = prepare().finally(() => { this.preparing = null; });
      this.preparing = state;
    }
    return this.preparing.promise;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.recipeSessions.dispose();
    this.targets.clear();
    this.sessionTabs.clear();
    this.clientBoots.clear();
    this.everReady.clear();
    this.recipePumps.clear();
    this.lastFailedLaunchAt = null;
    this.preparing = null;
  }

  private requestTaskId(req: BackendRequest): string | undefined {
    const sessionId = (req as { __mcpSessionId?: unknown }).__mcpSessionId;
    return typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
  }

  private actWithTask(
    control: UserBrowserPageControl,
    kind: string,
    payload: Record<string, unknown>,
    taskId?: string,
  ): Promise<BrowserExtensionJobResult> {
    return taskId
      ? control.bridge.act(kind, payload, { taskId })
      : control.bridge.act(kind, payload);
  }

  private noteSessionTab(request: BackendRequest, result: BackendResult): void {
    const sessionId = this.requestTaskId(request);
    const targetId = (result.data as { targetId?: unknown } | undefined)?.targetId;
    if (!result.ok || !sessionId || typeof targetId !== 'string') return;
    const record = this.targets.get(targetId);
    if (!record) return;
    let tabs = this.sessionTabs.get(sessionId);
    if (!tabs) this.sessionTabs.set(sessionId, (tabs = new Map()));
    tabs.set(record.targetId, { clientId: record.clientId, tabId: record.tabId });
  }

  async clearSessionMarks(sessionId: string): Promise<void> {
    const tabs = this.sessionTabs.get(sessionId);
    this.sessionTabs.delete(sessionId);
    const control = this.opts.getPageControl();
    if (!tabs || !control) return;
    for (const { clientId, tabId } of tabs.values()) {
      if (!this.parity(control, clientId)) continue;
      await this.actWithTask(control, 'unmark', { browser: clientId, tabId }, sessionId).catch(() => undefined);
    }
  }

  private async dispatch(
    req: BackendRequest,
    disconnectedMessage?: string,
  ): Promise<BackendResult> {
    switch (req.action) {
      case 'status':
        return this.handleStatus(req);
      case 'doctor':
        return this.handleStatus(req, true);
      case 'start':
        return this.handleStart(req, disconnectedMessage);
      case 'stop':
        return actionOk(req.action, {
          ready: true,
          backend: this.kind,
          note: 'Cindy 会按需启动用户浏览器，不会关闭它。',
        });
      case 'profiles':
        return this.handleProfiles(req);
      case 'tabs':
        return this.handleTabs(req, disconnectedMessage);
      case 'open':
      case 'navigate':
        return this.handleOpen(req, disconnectedMessage);
      case 'snapshot':
        return this.handleSnapshot(req);
      case 'act':
        return this.handleAct(req);
      case 'focus':
      case 'close':
      case 'screenshot':
      case 'console':
      case 'requests':
      case 'responseBody':
      case 'dialog':
      case 'pdf':
        return this.handleTabAction(req);
      case 'upload':
        return this.handleUpload(req);
      case 'recipeCommand':
        return this.handleRecipeCommand(req);
      default:
        return actionFailed(
          req.action,
          `action '${String(req.action)}' is not supported by the user browser backend`,
          'BROWSER_RUNTIME_INVALID_REQUEST',
        );
    }
  }

  private unavailable() {
    const reason = this.opts.getUnavailableReason?.() ?? 'plugin-missing';
    return {
      reason,
      message: reason === 'plugin-updating'
        ? '浏览器连接正在更新，完成后会自动恢复。'
        : reason === 'plugin-selection-required'
          ? '请在插件详情中选择「使用此浏览器扩展」。'
          : NOT_CONFIGURED_MESSAGE,
    };
  }

  private control(
    action: BackendRequest['action'],
  ): { ok: true; control: UserBrowserPageControl } | { ok: false; result: BackendResult } {
    const control = this.opts.getPageControl();
    if (!control)
      return {
        ok: false,
        result: actionFailed(action, this.unavailable().message, 'BROWSER_RUNTIME_NOT_CONFIGURED'),
      };
    return { ok: true, control };
  }

  private connectedClients(control: UserBrowserPageControl): BrowserExtensionClientInfo[] {
    const clients = control.bridge.connectedClients();
    this.forgetRestartedBrowsers(clients);
    for (const client of clients) {
      if (client.connected) {
        this.everReady.add(client.id);
        this.lastFailedLaunchAt = null;
      }
    }
    return clients;
  }

  private endRecipeSessionsForTargets(targetIds: ReadonlySet<string>): void {
    if (targetIds.size === 0) return;
    this.recipeSessions.endMatching((scope) => {
      try {
        const parsed = JSON.parse(scope);
        return Array.isArray(parsed) && typeof parsed[2] === 'string' && targetIds.has(parsed[2]);
      } catch {
        return false;
      }
    });
  }

  private forgetTargets(ids: Iterable<string>): void {
    const forgotten = ids instanceof Set ? ids : new Set(ids);
    if (forgotten.size === 0) return;
    for (const targetId of forgotten) {
      this.targets.delete(targetId);
    }
    this.endRecipeSessionsForTargets(forgotten);
  }

  private forgetRestartedBrowsers(clients: readonly BrowserExtensionClientInfo[]): void {
    const forgottenTargets = new Set<string>();
    for (const client of clients) {
      if (!client.boot) continue;
      const known = this.clientBoots.get(client.id);
      this.clientBoots.set(client.id, client.boot);
      if (known === undefined || known === client.boot) continue;
      for (const [targetId, record] of this.targets) {
        if (record.clientId === client.id) {
          forgottenTargets.add(targetId);
        }
      }
      for (const tabs of this.sessionTabs.values()) {
        for (const [targetId, tab] of tabs) {
          if (tab.clientId === client.id) {
            tabs.delete(targetId);
            forgottenTargets.add(targetId);
          }
        }
      }
    }
    this.forgetTargets(forgottenTargets);
  }

  private parity(control: UserBrowserPageControl, clientId: string): boolean {
    return extensionSupportsParity(
      this.connectedClients(control).find((c) => c.id === clientId)?.version,
    );
  }

  private async pageJob(
    control: UserBrowserPageControl,
    record: TargetRecord,
    kind: string,
    extra: Record<string, unknown> = {},
    taskId?: string,
  ): Promise<BrowserExtensionJobResult> {
    const job = await this.actWithTask(
      control,
      kind,
      {
        url: record.url,
        browser: record.clientId,
        ...(this.parity(control, record.clientId) ? { tabId: record.tabId } : {}),
        ...extra,
      },
      taskId,
    );
    if (job.ok) {
      if (typeof job.url === 'string') record.url = job.url;
      if (typeof job.title === 'string') record.title = job.title;
    } else if (job.error === 'TAB_CLOSED') {
      this.forgetTargets([record.targetId]);
    }
    return job;
  }

  private async pageJobWithin(
    budgetMs: number | undefined,
    control: UserBrowserPageControl,
    record: TargetRecord,
    kind: string,
    extra: Record<string, unknown> = {},
    taskId?: string,
  ): Promise<BrowserExtensionJobResult> {
    const job = this.pageJob(control, record, kind, extra, taskId);
    if (budgetMs === undefined) return job;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<BrowserExtensionJobResult>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            ok: false,
            error: 'BROWSER_TIMEOUT',
            message: `页面在 ${budgetMs}ms 内没有响应`,
            execution: 'unknown',
          }),
        budgetMs,
      );
    });
    try {
      return await Promise.race([job, expired]);
    } finally {
      clearTimeout(timer);
      job.catch(() => undefined);
    }
  }

  private pickClient(
    action: BackendRequest['action'],
    control: UserBrowserPageControl,
    profile: string | undefined,
    disconnectedMessage?: string,
  ): { ok: true; clientId: string } | { ok: false; result: BackendResult } {
    const clients = this.connectedClients(control);
    if (clients.length === 0)
      return {
        ok: false,
        result: actionFailed(
          action,
          disconnectedMessage ?? this.withHostContext(DISCONNECTED_MESSAGE),
          'BROWSER_RUNTIME_UNAVAILABLE',
        ),
      };
    if (profile) {
      const matches = matchProfile(clients, profile);
      if (matches.length > 1)
        return {
          ok: false,
          result: actionFailed(
            action,
            `浏览器连接 ${profile} 匹配多个连接,请写得更完整;用 profiles 查看当前连接`,
            'BROWSER_RUNTIME_INVALID_REQUEST',
          ),
        };
      const found = matches[0];
      if (!found)
        return {
          ok: false,
          result: actionFailed(
            action,
            `未找到浏览器连接 ${profile};用 profiles 查看当前连接`,
            'BROWSER_RUNTIME_INVALID_REQUEST',
          ),
        };
      return { ok: true, clientId: found.id };
    }
    if (clients.length === 1) return { ok: true, clientId: clients[0].id };
    return {
      ok: false,
      result: actionFailed(
        action,
        `有 ${clients.length} 个浏览器连接;请用 profile 指定连接 id(见 profiles),不要猜测账号`,
        'BROWSER_RUNTIME_INVALID_REQUEST',
      ),
    };
  }

  private failureResult(
    action: BackendRequest['action'],
    job: BrowserExtensionJobResult,
  ): BackendResult {
    const error = typeof job.error === 'string' ? job.error : 'BROWSER_EXTENSION_FAILED';
    const message = typeof job.message === 'string' ? job.message : '浏览器扩展操作失败';
    const execution = job.execution;
    return {
      ok: false,
      action,
      errorCode:
        error === 'EXTENSION_DISCONNECTED' || error === 'BRIDGE_PORTS_BUSY'
          ? 'BROWSER_RUNTIME_UNAVAILABLE'
          : 'BROWSER_RUNTIME_ACTION_FAILED',
      message:
        error === 'DEBUGGER_NOT_ALLOWED' || error === 'DEBUGGER_UNAVAILABLE'
          ? `${error}:这一步需要 Chrome 的调试接口,Cindy 扩展没有这项能力(Chrome 不允许扩展按需申请)。不要重试,也不要让用户去找开启入口;请告知用户这一步可以改用 Cindy 专用浏览器(external),由用户决定,不要自行切换。`
          : `${error}:${message}`,
      data: {
        error,
        ...(typeof execution === 'string' ? { execution } : {}),
        ...(job.clients ? { clients: job.clients } : {}),
        ...(job.reason ? { reason: job.reason } : {}),
        ...(typeof job.cause === 'string' && CHROME_FAILURE_CAUSES.has(job.cause) ? { cause: job.cause } : {}),
      },
    };
  }

  private targetKey(clientId: string, tabId: number): string {
    const boot = this.clientBoots.get(clientId);
    const suffix = `${boot ? '.' + boot.slice(0, 8) : ''}:${tabId}`;
    for (let n = 8; n < clientId.length; n++) {
      const key = clientId.slice(0, n) + suffix;
      const holder = this.targets.get(key);
      if (!holder || holder.clientId === clientId) return key;
    }
    return clientId + suffix;
  }

  private register(
    clientId: string,
    tab: { id: number; url: string; title?: string },
    label?: string,
  ): TargetRecord {
    const targetId = this.targetKey(clientId, tab.id);
    let record = this.targets.get(targetId);
    if (!record) {
      record = {
        targetId,
        alias: `t${this.nextAlias++}`,
        clientId,
        tabId: tab.id,
        url: tab.url,
        title: tab.title,
      };
      this.targets.set(targetId, record);
    } else {
      record.url = tab.url;
      record.title = tab.title ?? record.title;
    }
    if (label) {
      for (const other of this.targets.values())
        if (other !== record && other.label === label) delete other.label;
      record.label = label;
    }
    return record;
  }

  private resolveTarget(id: string | undefined): TargetRecord | null {
    if (!id) return null;
    const control = this.opts.getPageControl();
    if (control) this.forgetRestartedBrowsers(control.bridge.connectedClients());
    const direct = this.targets.get(id);
    if (direct) return direct;
    for (const record of this.targets.values()) {
      if (record.alias === id || record.label === id) return record;
    }
    const prefixed = [...this.targets.values()].filter((record) => record.targetId.startsWith(id));
    return prefixed.length === 1 ? prefixed[0] : null;
  }

  private describe(record: TargetRecord): Record<string, unknown> {
    return {
      targetId: record.targetId,
      suggestedTargetId: record.label ?? record.alias,
      tabId: record.alias,
      ...(record.label ? { label: record.label } : {}),
      url: record.url,
      ...(record.title !== undefined ? { title: record.title } : {}),
      browser: record.clientId,
    };
  }

  private async locate(
    action: BackendRequest['action'],
    control: UserBrowserPageControl,
    id: string | undefined,
    profile?: string,
  ): Promise<{ ok: true; record: TargetRecord } | { ok: false; result: BackendResult }> {
    const record = this.resolveTarget(id);
    if (!record) {
      return {
        ok: false,
        result: actionFailed(
          action,
          id
            ? `未知 targetId ${id};先用 tabs 或 open 取得标签页`
            : 'targetId required(用 tabs 列出或 open 打开后再操作)',
          'BROWSER_RUNTIME_INVALID_REQUEST',
        ),
      };
    }
    if (profile) {
      const named = matchProfile(this.connectedClients(control), profile);
      if (named.length !== 1 || named[0].id !== record.clientId)
        return {
          ok: false,
          result: actionFailed(
            action,
            `标签页 ${record.targetId} 属于另一个浏览器连接,和 profile ${profile} 不一致;去掉 profile 或用 tabs 重新选择`,
            'BROWSER_RUNTIME_INVALID_REQUEST',
          ),
        };
    }
    if (this.parity(control, record.clientId)) return { ok: true, record };
    const listed = await control.bridge.act('tabs', { browser: record.clientId, limit: 100 });
    if (listed.ok && Array.isArray(listed.tabs)) {
      const current = (
        listed.tabs as Array<{ id?: unknown; url?: unknown; title?: unknown; redacted?: boolean }>
      ).find((t) => t.id === record.tabId);
      if (!current) {
        this.forgetTargets([record.targetId]);
        return {
          ok: false,
          result: actionFailed(
            action,
            `标签页 ${record.targetId} 已关闭;用 tabs 重新选择`,
            'BROWSER_RUNTIME_INVALID_REQUEST',
          ),
        };
      }
      if (current.redacted) {
        return {
          ok: false,
          result: actionFailed(
            action,
            `标签页 ${record.targetId} 当前页面无法读取(不是网页或文档不可访问)`,
            'BROWSER_RUNTIME_INVALID_REQUEST',
          ),
        };
      }
      if (typeof current.url === 'string' && current.url !== record.url) {
        const previous = record.url;
        record.url = current.url;
        record.title = typeof current.title === 'string' ? current.title : record.title;
        return {
          ok: false,
          result: {
            ...actionFailed(
              action,
              `PAGE_CHANGED:标签页已从 ${previous} 跳转到 ${current.url};先 snapshot 再继续,不要沿用旧 ref`,
              'BROWSER_RUNTIME_ACTION_FAILED',
            ),
            data: { error: 'PAGE_CHANGED', ...this.describe(record) },
          },
        };
      }
    }
    return { ok: true, record };
  }

  private async handleStatus(req: BackendRequest, doctor = false): Promise<BackendResult> {
    const control = this.opts.getPageControl();
    if (!control) {
      return actionOk(req.action, {
        ready: false,
        backend: this.kind,
        running: false,
        configured: false,
        ...this.unavailable(),
        capabilities: userBrowserCapabilities(null),
      });
    }
    let status = await control.bridge.status();
    const now = this.opts.now ?? Date.now;
    const statusWaitMs = Math.min(this.opts.reconnectWaitMs ?? 2_000, 2_000);
    const preparingDeadline = now() + statusWaitMs;
    const authDeadline = now() + Math.min(this.opts.reconnectWaitMs ?? AUTOMATIC_HANDSHAKE_WAIT_MS, AUTOMATIC_HANDSHAKE_WAIT_MS);
    while (status.ok && !this.disposed) {
      const connection = clientConnectionState(status.clients);
      const deadline = connection === 'authenticating' ? authDeadline : preparingDeadline;
      if (now() >= deadline) break;
      if (connection !== 'authenticating' && !(connection === 'disconnected' && this.preparing)) break;
      await sleep(Math.min(250, deadline - now()));
      status = await control.bridge.status();
    }
    if (status.ok) for (const c of status.clients) if (c.connected) this.everReady.add(c.id);
    if (!status.ok) {
      return actionOk(req.action, {
        ready: false,
        backend: this.kind,
        running: false,
        configured: true,
        plugin: control.ghostId,
        error: status.error,
        message: status.message,
        capabilities: userBrowserCapabilities(null),
      });
    }
    const clients = status.clients
      .filter((c) => c.connected)
      .map((c) => ({
        id: c.id,
        browser: c.browser,
        version: c.version,
        protocolVersion: c.protocolVersion,
        fullFeatures: extensionSupportsParity(c.version),
      }));
    const pageChangeWait = clients.length > 0 && status.clients.filter(c => c.connected)
      .every(c => c.pageChangeWait === true && extensionAtLeast(c.version, '0.4.80'));
    const outdatedClients = clients.filter((c) => !c.fullFeatures);
    const connection = clientConnectionState(status.clients);
    const unpaired = connection === 'pairing-required';
    const authenticating = connection === 'authenticating';
    const deviceName = this.hostDeviceName();
    return actionOk(req.action, {
      ready: clients.length > 0,
      running: clients.length > 0,
      backend: this.kind,
      configured: true,
      plugin: control.ghostId,
      pluginName: control.pluginName,
      connected: clients.length > 0,
      ...(deviceName ? { deviceName } : {}),
      ...(pageChangeWait ? { pageChangeWait: true } : {}),
      clients,
      ...(clients.length === 0
        ? {
            message: this.withHostContext(
              unpaired
                ? UNPAIRED_MESSAGE
                : authenticating
                  ? AUTHENTICATION_TIMEOUT_MESSAGE
                  : DISCONNECTED_MESSAGE,
            ),
          }
        : {}),
      ...(unpaired ? { reason: 'pairing-required' } : {}),
      ...(outdatedClients.length
        ? {
            updateNote: `有 ${outdatedClients.length} 个连接的 Cindy 扩展低于 ${USER_BROWSER_PARITY_VERSION},只支持基础读取与交互;更新扩展后可用截图、上传、页面脚本等完整能力。`,
          }
        : {}),
      capabilities: userBrowserCapabilities(control),
      note: '用户自己的浏览器:用 open 在 Cindy 的后台窗口里开自己的页面,和用户共用登录态,不抢焦点;不要在用户自己的标签页上操作,也不要关闭、重排或切换它们。',
      ...(doctor
        ? {
            port: status.port,
            extensionIds: status.extension_ids,
            pending: status.pending,
            targets: this.targets.size,
          }
        : {}),
    });
  }

  private async handleStart(
    req: BackendRequest,
    disconnectedMessage?: string,
  ): Promise<BackendResult> {
    if (req.proxyServer !== undefined || req.proxyAllowedHostnames !== undefined) {
      return actionFailed(
        req.action,
        '用户浏览器执行端不支持指定代理;需要代理时改用 Cindy 专用浏览器',
        'BROWSER_RUNTIME_INVALID_REQUEST',
      );
    }
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const clients = this.connectedClients(gate.control);
    if (clients.length === 0)
      return actionFailed(
        req.action,
        disconnectedMessage ?? this.withHostContext(DISCONNECTED_MESSAGE),
        'BROWSER_RUNTIME_UNAVAILABLE',
      );
    return actionOk(req.action, { ready: true, backend: this.kind, connected: true });
  }

  private handleProfiles(req: BackendRequest): BackendResult {
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const profiles = this.connectedClients(gate.control).map((c) => ({
      id: c.id,
      name: c.id,
      browser: c.browser,
      version: c.version,
      connected: c.connected,
    }));
    return actionOk(req.action, {
      backend: this.kind,
      profiles,
      note: 'profile 是浏览器连接 id;同一浏览器的多个用户配置各是一条连接。它不携带按站点的登录信号。',
    });
  }

  private async handleTabs(
    req: BackendRequest,
    disconnectedMessage?: string,
  ): Promise<BackendResult> {
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const connected = this.connectedClients(gate.control);
    const clients = req.profile ? matchProfile(connected, req.profile) : connected;
    if (req.profile && clients.length > 1)
      return actionFailed(
        req.action,
        `浏览器连接 ${req.profile} 匹配多个连接,请写得更完整;用 profiles 查看当前连接`,
        'BROWSER_RUNTIME_INVALID_REQUEST',
      );
    if (clients.length === 0 && req.profile && connected.length > 0)
      return actionFailed(
        req.action,
        `未找到浏览器连接 ${req.profile};用 profiles 查看当前连接`,
        'BROWSER_RUNTIME_INVALID_REQUEST',
      );
    if (clients.length === 0)
      return actionFailed(
        req.action,
        disconnectedMessage ?? this.withHostContext(DISCONNECTED_MESSAGE),
        'BROWSER_RUNTIME_UNAVAILABLE',
      );
    const tabs: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    const complete = new Set<string>();
    for (const client of clients) {
      const supportsParity = this.parity(gate.control, client.id);
      const listed = await gate.control.bridge.act('tabs', {
        browser: client.id,
        limit: Math.min(100, Math.max(1, req.limit ?? 50)),
      });
      if (!listed.ok) {
        const failure = this.failureResult(req.action, listed);
        if (listed.error !== 'EXTENSION_TIMEOUT' && listed.error !== 'BROWSER_TIMEOUT') return failure;
        const recovery = supportsParity
          ? '已知网页地址时，无需先调用 tabs。直接用 read（传 url）读取，或用 open（传 url）打开，再用返回的 targetId 操作。若有多个浏览器连接，先用 profiles 查看连接 id，再传 profile。'
          : '请在浏览器的扩展管理页更新 Cindy 扩展，再重试 tabs。';
        return { ...failure, message: `${failure.message} ${recovery}` };
      }
      if (listed.truncated !== true) complete.add(client.id);
      for (const tab of (Array.isArray(listed.tabs) ? listed.tabs : []) as Array<
        Record<string, unknown>
      >) {
        if (typeof tab.id !== 'number') continue;
        if (tab.redacted || typeof tab.url !== 'string') {
          seen.add(this.targetKey(client.id, tab.id));
          tabs.push({
            targetId: this.targetKey(client.id, tab.id),
            redacted: true,
            browser: client.id,
            ...(tab.status ? { status: tab.status } : {}),
            ...(tab.error ? { error: tab.error } : {}),
          });
          continue;
        }
        const record = this.register(client.id, {
          id: tab.id,
          url: tab.url,
          title: typeof tab.title === 'string' ? tab.title : undefined,
        });
        seen.add(record.targetId);
        tabs.push({
          ...this.describe(record),
          ...(supportsParity ? { owner: tab.cindyWindow === true ? 'cindy' : 'user' } : {}),
          active: tab.active === true,
          ...(tab.status ? { status: tab.status } : {}),
        });
      }
    }
    const disappearedTargets: string[] = [];
    for (const [targetId, record] of this.targets) {
      if (complete.has(record.clientId) && !seen.has(targetId)) {
        disappearedTargets.push(targetId);
      }
    }
    this.forgetTargets(disappearedTargets);
    return actionOk(req.action, {
      backend: this.kind,
      tabs,
      note: '这些是用户浏览器里当前打开的标签页。owner:"user" 是用户自己的页签:不要在上面点击、输入或跳转,也不要关闭或重排;要用同一网站就 open 一个新页面(和用户共用登录态),需要它的账号或位置时把它的 url 传给 open。只有用户明确让你看这一页时才读取它。owner:"cindy" 是 Cindy 窗口里的页面,可以直接复用。',
    });
  }

  private async handleOpen(
    req: BackendRequest,
    disconnectedMessage?: string,
  ): Promise<BackendResult> {
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const url =
      typeof req.url === 'string'
        ? req.url
        : typeof req.targetUrl === 'string'
          ? req.targetUrl
          : undefined;
    if (!url) return actionFailed(req.action, 'url required', 'BROWSER_RUNTIME_INVALID_REQUEST');
    const existing = req.action === 'navigate' ? this.resolveTarget(req.targetId) : null;
    if (req.action === 'navigate' && req.targetId && !existing)
      return actionFailed(
        req.action,
        `标签页 ${req.targetId} 已不存在或已失效;用 tabs 重新选择 targetId`,
        'BROWSER_RUNTIME_INVALID_REQUEST',
      );
    const picked = this.pickClient(
      req.action,
      gate.control,
      req.profile ?? existing?.clientId,
      disconnectedMessage,
    );
    if (!picked.ok) return picked.result;
    if (existing && existing.clientId !== picked.clientId)
      return actionFailed(
        req.action,
        `标签页 ${req.targetId} 属于另一个浏览器连接,和 profile ${req.profile} 不一致;去掉 profile 或用 tabs 重新选择`,
        'BROWSER_RUNTIME_INVALID_REQUEST',
      );
    const label = typeof req.label === 'string' ? req.label : undefined;
    const taskId = this.requestTaskId(req);
    if (this.parity(gate.control, picked.clientId)) {
      const job =
        existing && existing.clientId === picked.clientId
          ? await this.pageJob(gate.control, existing, 'navigate', { url }, taskId)
          : await this.actWithTask(gate.control, 'open', { url, browser: picked.clientId }, taskId);
      if (!job.ok) return this.failureResult(req.action, job);
      if (typeof job.tabId !== 'number')
        return actionFailed(req.action, '扩展没有返回标签页;用 tabs 重新选择 targetId');
      const record = this.register(
        picked.clientId,
        {
          id: job.tabId,
          url: typeof job.url === 'string' ? job.url : url,
          title: typeof job.title === 'string' ? job.title : undefined,
        },
        label,
      );
      return actionOk(req.action, { backend: this.kind, ...this.describe(record) });
    }
    const navigated = await this.actWithTask(
      gate.control,
      'navigate',
      { url, browser: picked.clientId },
      taskId,
    );
    if (!navigated.ok) return this.failureResult(req.action, navigated);
    const actualUrl = typeof navigated.url === 'string' ? navigated.url : url;
    const listed = await gate.control.bridge.act('tabs', { browser: picked.clientId, limit: 100 });
    const tab =
      listed.ok && Array.isArray(listed.tabs)
        ? (
            listed.tabs as Array<{
              id?: unknown;
              url?: unknown;
              title?: unknown;
              redacted?: boolean;
            }>
          ).find(
            (t) =>
              !t.redacted && typeof t.id === 'number' && (t.url === actualUrl || t.url === url),
          )
        : undefined;
    if (!tab || typeof tab.id !== 'number' || typeof tab.url !== 'string') {
      return {
        ...actionOk(req.action, {
          backend: this.kind,
          url: actualUrl,
          note: '页面已打开,但未能在标签页列表里定位到它;用 tabs 重新选择 targetId。',
        }),
      };
    }
    const record = this.register(
      picked.clientId,
      { id: tab.id, url: tab.url, title: typeof tab.title === 'string' ? tab.title : undefined },
      label,
    );
    return actionOk(req.action, {
      backend: this.kind,
      ...this.describe(record),
      ...(existing && existing.targetId !== record.targetId
        ? {
            replacedTargetId: existing.targetId,
            note: '扩展按 URL 寻址:导航落在一个(新的或复用的)标签页上,后续请用返回的 targetId。',
          }
        : {}),
    });
  }

  private async handleSnapshot(req: BackendRequest): Promise<BackendResult> {
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const located = await this.locate(req.action, gate.control, req.targetId, req.profile);
    if (!located.ok) return located.result;
    const framesIncluded = extensionAtLeast(
      this.connectedClients(gate.control).find((c) => c.id === located.record.clientId)?.version,
      USER_BROWSER_FRAMES_VERSION,
    );
    if (req.frame && !framesIncluded) return unsupported(req.action, '按 frame 快照');
    const maxChars = Math.min(30000, Math.max(256, req.maxChars ?? 6000));
    const job = await this.pageJob(
      gate.control,
      located.record,
      'snapshot',
      {
        maxChars,
        ...(framesIncluded && typeof req.limit === 'number' ? { limit: Math.min(req.limit, 500) } : {}),
        ...(typeof req.selector === 'string' ? { selector: req.selector } : {}),
      },
      this.requestTaskId(req),
    );
    if (!job.ok) return this.failureResult(req.action, job);
    const record = located.record;
    const elementLines: string[] = [];
    for (const line of String(job.elements ?? '').split('\n')) {
      const match = /^\[([a-f0-9]{32})\] (\S+) ?(.*)$/.exec(line);
      if (!match) continue;
      const [, ref, role, name] = match;
      elementLines.push(`- ${role}${name ? ` "${name}"` : ''} [ref=${ref}]`);
    }
    const head = record.title ? `# ${record.title}` : '';
    let elementsBlock = elementLines.length ? ['', '## interactive', ...elementLines].join('\n') : '';
    let cut = job.truncated === true;
    if (elementsBlock.length > maxChars) {
      elementsBlock = elementsBlock.slice(0, elementsBlock.lastIndexOf('\n', maxChars));
      cut = true;
    }
    let text = req.interactive === true ? '' : typeof job.text === 'string' ? job.text : '';
    const textBudget = Math.max(0, maxChars - head.length - elementsBlock.length - 2);
    if (text.length > textBudget) {
      text = text.slice(0, textBudget);
      cut = true;
    }
    const snapshot = [head, text, elementsBlock].filter(Boolean).join('\n');
    const lines = snapshot.split('\n');
    const refCount = (elementsBlock.match(/\[ref=/g) ?? []).length;
    return actionOk(req.action, {
      format: 'ai',
      backend: this.kind,
      targetId: record.targetId,
      url: record.url,
      ...(record.title ? { title: record.title } : {}),
      snapshot,
      stats: { lines: lines.length, chars: snapshot.length, refs: refCount, interactive: refCount },
      truncated: cut,
      ...(cut
        ? { note: '快照被截断,后面还有内容:加大 maxChars / limit,或用 selector 限定区域(例如 [role=main])后再读。没读到不代表页面上没有。' }
        : {}),
      ...(req.frame ? { frameNote: '这里的快照已包含所有 iframe 的内容,不需要 frame 参数;ref 可直接用于操作。' } : {}),
      untrusted_content: true,
    });
  }

  private async handleAct(req: BackendRequest): Promise<BackendResult> {
    const request = req.request;
    if (!request)
      return actionFailed(req.action, 'act requires request', 'BROWSER_RUNTIME_INVALID_REQUEST');
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const targetId = request.targetId ?? req.targetId;
    if (
      request.kind === 'wait' &&
      typeof request.timeMs === 'number' &&
      !request.selector &&
      !request.loadState &&
      !request.url &&
      !request.text &&
      !request.textGone &&
      !request.fn
    ) {
      await sleep(Math.min(30000, Math.max(0, request.timeMs)));
      return actionOk(req.action, {
        backend: this.kind,
        kind: 'wait',
        waitedMs: Math.min(30000, Math.max(0, request.timeMs)),
      });
    }
    const located = await this.locate(req.action, gate.control, targetId, req.profile);
    if (!located.ok) return located.result;
    const record = located.record;
    const control = gate.control;
    const parity = this.parity(control, record.clientId);
    const taskId = this.requestTaskId(req);
    const done = (job: BrowserExtensionJobResult, extra: Record<string, unknown> = {}) =>
      job.ok
        ? actionOk(req.action, {
            backend: this.kind,
            targetId: record.targetId,
            kind: request.kind,
            execution: job.execution ?? 'executed',
            url: record.url,
            ...(job.note ? { note: job.note } : {}),
            ...extra,
          })
        : this.failureResult(req.action, job);
    const pointerExtra = {
      ...(request.button ? { button: request.button } : {}),
      ...(request.doubleClick ? { doubleClick: true } : {}),
      ...(request.modifiers?.length ? { modifiers: request.modifiers } : {}),
    };
    switch (request.kind) {
      case 'click':
      case 'hover':
      case 'press':
      case 'select':
      case 'type':
      case 'fill': {
        if (request.query) return unsupported(req.action, '语义元素查询(query)');
        if (
          request.kind === 'click' &&
          (request.doubleClick ||
            (request.button && request.button !== 'left') ||
            request.modifiers?.length ||
            request.x !== undefined)
        ) {
          if (!parity) return outdated(req.action, '双击、右键、修饰键或坐标点击');
          const job = await this.pageJob(
            control,
            record,
            'clickCoords',
            {
              ...(request.ref ? { ref: request.ref } : {}),
              ...(request.selector ? { selector: request.selector } : {}),
              ...(request.x !== undefined ? { x: request.x, y: request.y } : {}),
              ...pointerExtra,
            },
            taskId,
          );
          return done(job);
        }
        if (
          (request.kind === 'type' || request.kind === 'fill') &&
          typeof request.text !== 'string'
        ) {
          return actionFailed(
            req.action,
            'type/fill requires text',
            'BROWSER_RUNTIME_INVALID_REQUEST',
          );
        }
        const kind = request.kind === 'fill' ? 'type' : request.kind;
        const job = await this.pageJob(
          control,
          record,
          kind,
          {
            ...(request.ref ? { ref: request.ref } : {}),
            ...(request.selector ? { selector: request.selector } : {}),
            ...(typeof request.text === 'string' ? { text: request.text } : {}),
            ...(request.submit ? { submit: true } : {}),
            ...(request.key ? { key: request.key } : {}),
            ...(request.values ? { values: request.values } : {}),
          },
          taskId,
        );
        return done(job);
      }
      case 'scroll': {
        if (request.query) return unsupported(req.action, '语义元素查询(query)');
        const scroll = resolveScrollDelta(request);
        const directional = extensionAtLeast(
          this.connectedClients(control).find((c) => c.id === record.clientId)?.version,
          USER_BROWSER_DIRECTIONAL_SCROLL_VERSION,
        );
        const plainDefault = !request.ref && !request.selector
          && scroll.deltaX === 0 && scroll.deltaY === DEFAULT_SCROLL_PIXELS;
        if (!directional && !plainDefault) {
          return actionFailed(
            req.action,
            `按方向、距离或指定区域滚动需要 Cindy 浏览器扩展 ${USER_BROWSER_DIRECTIONAL_SCROLL_VERSION} 或更新版本,当前扩展只能把整页向下滚动约 ${DEFAULT_SCROLL_PIXELS} 像素(不带参数的 scroll):请告知用户在扩展管理页更新或重新加载 Cindy 扩展;也可以改用 Cindy 专用浏览器(external),不要自行切换。`,
            'BROWSER_RUNTIME_INVALID_REQUEST',
          );
        }
        const job = await this.pageJob(
          control,
          record,
          'scroll',
          {
            ...(request.ref ? { ref: request.ref } : {}),
            ...(request.selector ? { selector: request.selector } : {}),
            direction: scroll.direction,
            pixels: scroll.pixels,
            deltaX: scroll.deltaX,
            deltaY: scroll.deltaY,
          },
          taskId,
        );
        const position = job.scroll && typeof job.scroll === 'object' && !Array.isArray(job.scroll)
          ? Object.fromEntries(Object.entries(job.scroll as Record<string, unknown>).filter(([key, value]) =>
            (['x', 'y', 'maxX', 'maxY', 'movedX', 'movedY'].includes(key) && typeof value === 'number' && Number.isFinite(value))
            || (['atTop', 'atBottom', 'atLeft', 'atRight'].includes(key) && typeof value === 'boolean')))
          : {};
        return done(job, {
          direction: scroll.direction,
          deltaX: scroll.deltaX,
          deltaY: scroll.deltaY,
          ...(typeof position.movedX === 'number' || typeof position.movedY === 'number'
            ? { scrolled: (position.movedX ?? 0) !== 0 || (position.movedY ?? 0) !== 0 }
            : {}),
          ...(Object.keys(position).length ? { scroll: position } : {}),
          ...(job.target === 'page' || job.target === 'element' ? { target: job.target } : {}),
        });
      }
      case 'wait':
        return parity
          ? this.handleWaitInPage(req, record, control)
          : this.handleWait(req, record, control);
      case 'evaluate': {
        const domRead = (req.request as { domRead?: unknown }).domRead;
        if (domRead || !parity) return this.handleDomRead(req, record, control);
        if (typeof request.fn !== 'string' || !request.fn.trim())
          return actionFailed(req.action, 'evaluate.fn required', 'BROWSER_RUNTIME_INVALID_REQUEST');
        const job = await this.pageJob(control, record, 'evaluate', { fn: request.fn }, taskId);
        const as = (request as { as?: unknown }).as;
        return done(job, {
          ...(typeof as === 'string' ? { as } : {}),
          result: job.result,
          untrusted_content: true,
        });
      }
      case 'clickCoords': {
        if (!parity) return outdated(req.action, '坐标点击');
        const job = await this.pageJob(
          control,
          record,
          'clickCoords',
          {
            ...(request.ref ? { ref: request.ref } : {}),
            ...(request.selector ? { selector: request.selector } : {}),
            ...(request.x !== undefined ? { x: request.x, y: request.y } : {}),
            ...pointerExtra,
          },
          taskId,
        );
        return done(job);
      }
      case 'drag': {
        if (!parity) return outdated(req.action, '拖拽');
        if (!request.startRef || !request.endRef)
          return actionFailed(req.action, 'drag requires startRef and endRef', 'BROWSER_RUNTIME_INVALID_REQUEST');
        const job = await this.pageJob(
          control,
          record,
          'drag',
          {
            startRef: request.startRef,
            endRef: request.endRef,
          },
          taskId,
        );
        return done(job);
      }
      case 'resize': {
        if (!parity) return outdated(req.action, '调整窗口大小');
        const job = await this.pageJob(
          control,
          record,
          'resize',
          {
            width: request.width,
            height: request.height,
          },
          taskId,
        );
        return done(job, { width: job.width, height: job.height });
      }
      case 'close': {
        if (!parity) return outdated(req.action, '关闭标签页');
        const job = await this.pageJob(control, record, 'close', {}, taskId);
        if (job.ok) this.forgetTargets([record.targetId]);
        return done(job);
      }
      case 'saveResource':
        return unsupported(req.action, `act:${request.kind}`);
      default:
        return actionFailed(
          req.action,
          `unsupported act kind ${String(request.kind)}`,
          'BROWSER_RUNTIME_INVALID_REQUEST',
        );
    }
  }

  private async handleWaitInPage(
    req: BackendRequest,
    record: TargetRecord,
    control: UserBrowserPageControl,
  ): Promise<BackendResult> {
    const request = req.request!;
    const timeoutMs = Math.min(120000, Math.max(100, request.timeoutMs ?? 30000));
    const now = this.opts.now ?? Date.now;
    const started = now();
    const result = (extra: Record<string, unknown> = {}) =>
      actionOk(req.action, {
        backend: this.kind,
        targetId: record.targetId,
        kind: 'wait',
        url: record.url,
        waitedMs: now() - started,
        ...extra,
      });
    const conditions = {
      ...(request.selector ? { selector: request.selector } : {}),
      ...(typeof request.text === 'string' ? { text: request.text } : {}),
      ...(request.textGone ? { textGone: request.textGone } : {}),
      ...(request.url ? { urlIncludes: request.url } : {}),
      ...(request.loadState ? { loadState: request.loadState } : {}),
    };
    const hasConditions = Object.keys(conditions).length > 0;
    if (!hasConditions && typeof request.timeMs !== 'number' && !request.fn)
      return actionFailed(
        req.action,
        'wait requires selector、text、textGone、url、loadState、fn 或 timeMs',
        'BROWSER_RUNTIME_INVALID_REQUEST',
      );
    const taskId = this.requestTaskId(req);
    if (hasConditions || typeof request.timeMs === 'number') {
      const job = await this.pageJob(
        control,
        record,
        'wait',
        {
          ...conditions,
          ...(typeof request.timeMs === 'number'
            ? { timeMs: Math.min(120000, Math.max(0, request.timeMs)) }
            : {}),
          timeoutMs,
        },
        taskId,
      );
      if (!job.ok) return this.failureResult(req.action, job);
    }
    if (!request.fn) return result();
    const deadline = now() + timeoutMs;
    for (;;) {
      const job = await this.pageJob(control, record, 'evaluate', { fn: request.fn }, taskId);
      if (!job.ok) return this.failureResult(req.action, job);
      if (job.result) return result({ result: job.result });
      if (now() >= deadline)
        return actionFailed(req.action, `等待 ${timeoutMs}ms 后 wait.fn 仍未返回真值`);
      await sleep(250);
    }
  }

  private async handleTabAction(req: BackendRequest): Promise<BackendResult> {
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const located = await this.locate(req.action, gate.control, req.targetId, req.profile);
    if (!located.ok) return located.result;
    const record = located.record;
    if (!this.parity(gate.control, record.clientId))
      return outdated(req.action, TAB_ACTION_LABEL[req.action] ?? req.action);
    let extra: Record<string, unknown> = {};
    switch (req.action) {
      case 'screenshot':
        extra = {
          type: req.type === 'jpeg' ? 'jpeg' : 'png',
          ...(req.fullPage ? { fullPage: true } : {}),
          ...(req.ref ? { ref: req.ref } : {}),
        };
        break;
      case 'requests':
        extra = {
          ...(typeof req.filter === 'string' ? { filter: req.filter } : {}),
          ...(req.clear ? { clear: true } : {}),
        };
        break;
      case 'responseBody':
        if (typeof req.url !== 'string' || !req.url.trim())
          return actionFailed(req.action, 'responseBody.url required', 'BROWSER_RUNTIME_INVALID_REQUEST');
        extra = {
          requestUrl: req.url,
          ...(req.maxChars ? { maxChars: Math.min(30000, Math.max(256, req.maxChars)) } : {}),
        };
        break;
      case 'dialog':
        extra = {
          ...(typeof req.accept === 'boolean' ? { accept: req.accept } : {}),
          ...(typeof req.promptText === 'string' ? { promptText: req.promptText } : {}),
        };
        break;
    }
    const job = await this.pageJob(gate.control, record, req.action, extra, this.requestTaskId(req));
    if (!job.ok) return this.failureResult(req.action, job);
    const base = { backend: this.kind, targetId: record.targetId };
    switch (req.action) {
      case 'close':
        this.forgetTargets([record.targetId]);
        return actionOk(req.action, base);
      case 'focus':
        return actionOk(req.action, {
          ...base,
          note:
            '已在 Chrome 的 Cindy 窗口里切到这一页(不抢焦点,浏览器图标会闪动提醒):需要用户亲手操作(例如登录)时,请告诉用户切到那个窗口完成,完成后再继续。',
        });
      case 'screenshot':
      case 'pdf':
        return actionOk(req.action, {
          ...base,
          mimeType: job.mimeType,
          data: job.data,
          bytes: job.bytes,
          ...(job.note ? { note: job.note } : {}),
        });
      case 'console':
        return actionOk(req.action, {
          ...base,
          messages: Array.isArray(job.messages) ? job.messages : [],
          ...(job.note ? { note: job.note } : {}),
          untrusted_content: true,
        });
      case 'requests':
        return actionOk(req.action, {
          ...base,
          requests: Array.isArray(job.requests) ? job.requests : [],
          ...(job.truncated ? { truncated: true } : {}),
          ...(job.note ? { note: job.note } : {}),
          untrusted_content: true,
        });
      case 'responseBody':
        return actionOk(req.action, { ...base, response: job.response, untrusted_content: true });
      default:
        return actionOk(req.action, {
          ...base,
          ...(job.armed !== undefined ? { armed: job.armed } : {}),
          ...(Array.isArray(job.recent) ? { recent: job.recent } : {}),
          ...(job.note ? { note: job.note } : {}),
        });
    }
  }

  private async handleRecipeCommand(req: BackendRequest): Promise<BackendResult> {
    const command = req.recipeCommand;
    if (!command || !req.targetId)
      return actionFailed(
        req.action,
        'recipeCommand requires an explicit targetId and command',
        'BROWSER_RUNTIME_INVALID_REQUEST',
      );
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const located = await this.locate(req.action, gate.control, req.targetId, req.profile);
    if (!located.ok) return located.result;
    const record = located.record;
    const control = gate.control;
    if (!this.parity(control, record.clientId)) return outdated(req.action, '配方适配器的浏览器协议命令');
    const sessionKey = (req as { __mcpSessionId?: unknown }).__mcpSessionId;
    const scope = JSON.stringify([
      typeof sessionKey === 'string' ? sessionKey : '',
      req.profile ?? '',
      record.targetId,
    ]);
    if (command.method !== 'Cindy.begin') {
      if (command.method === 'Cindy.captureRead')
        await this.recipePumps.get(command.sessionId ?? '')?.();
      return actionOk(
        req.action,
        await this.recipeSessions.call(scope, command.sessionId ?? '', command.method, command.params),
      );
    }
    const taskId = this.requestTaskId(req);
    const begun = await this.pageJob(control, record, 'cdp', { op: 'begin' }, taskId);
    if (!begun.ok) return this.failureResult(req.action, begun);
    if (this.disposed) {
      void this.pageJob(control, record, 'cdp', { op: 'end' }, taskId).catch(() => {});
      return actionFailed(req.action, 'user browser backend disposed', 'BROWSER_RUNTIME_UNAVAILABLE');
    }
    const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
    const closers = new Set<() => void>();
    const deliver = (job: BrowserExtensionJobResult) => {
      const events = Array.isArray(job.events) ? (job.events as Array<[string, Record<string, unknown>]>) : [];
      for (const [method, params] of events) for (const listener of listeners) listener(method, params);
      if (!job.ok && (job.error === 'DEBUGGER_DETACHED' || job.error === 'TAB_CLOSED'))
        for (const close of [...closers]) close();
    };
    let sessionId = '';
    sessionId = this.recipeSessions.begin(scope, {
      send: async (method, params) => {
        const job = await this.pageJob(
          control,
          record,
          'cdp',
          {
            op: 'command',
            method,
            params: params ?? {},
          },
          taskId,
        );
        deliver(job);
        if (!job.ok) throw new Error(`${String(job.error)}:${String(job.message ?? '')}`);
        return job.result;
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onClose: (listener) => {
        closers.add(listener);
        return () => closers.delete(listener);
      },
      dispose: () => {
        this.recipePumps.delete(sessionId);
        void this.pageJob(control, record, 'cdp', { op: 'end' }, taskId).catch(() => {});
      },
    });
    this.recipePumps.set(sessionId, async () =>
      deliver(await this.pageJob(control, record, 'cdp', { op: 'events' }, taskId)),
    );
    return actionOk(req.action, { sessionId });
  }

  private async handleUpload(req: BackendRequest): Promise<BackendResult> {
    const gate = this.control(req.action);
    if (!gate.ok) return gate.result;
    const located = await this.locate(req.action, gate.control, req.targetId, req.profile);
    if (!located.ok) return located.result;
    const record = located.record;
    if (!this.parity(gate.control, record.clientId)) return outdated(req.action, '上传文件');
    const sessionId = (req as { __mcpSessionId?: unknown }).__mcpSessionId;
    const roots =
      typeof sessionId === 'string' && sessionId && this.opts.resolveUploadRoots
        ? await this.opts.resolveUploadRoots(sessionId)
        : [];
    const { files: paths, totalBytes: total } = resolveUploadBatchSync(
      req.paths, roots, UPLOAD_CHUNKED_BYTES_MAX, UPLOAD_CHUNKED_BYTES_MAX,
    );
    const chunked = extensionAtLeast(
      this.connectedClients(gate.control).find((c) => c.id === record.clientId)?.version,
      USER_BROWSER_CHUNKED_UPLOAD_VERSION,
    );
    const ref = req.inputRef ?? req.ref;
    const inputTarget = ref ? { ref } : req.selector ? { selector: req.selector } : { selector: 'input[type=file]' };
    if (total > UPLOAD_BATCH_BYTES_MAX) {
      if (!chunked) {
        return actionFailed(
          req.action,
          `上传文件总大小超过约 30 MB。请告知用户把 Cindy 浏览器扩展更新到 ${USER_BROWSER_CHUNKED_UPLOAD_VERSION} 或更新版本，或在原浏览器的当前页面手动选择文件。`,
          'BROWSER_RUNTIME_INVALID_REQUEST',
        );
      }
      return this.uploadInChunks(req, gate.control, record, inputTarget, paths, roots);
    }
    const files: Array<{ name: string; data: string; mimeType: string }> = [];
    let read = 0;
    for (const file of paths) {
      const bytes = readRecipeInputFileSync(file, roots);
      read += bytes.length;
      if (read > UPLOAD_BATCH_BYTES_MAX) {
        return actionFailed(
          req.action,
          '读取时文件大小发生变化，请重新上传，或在原浏览器的当前页面手动选择文件。',
          'BROWSER_RUNTIME_INVALID_REQUEST',
        );
      }
      files.push({
        name: path.basename(file),
        data: bytes.toString('base64'),
        mimeType: UPLOAD_MIME[path.extname(file).toLowerCase()] ?? '',
      });
    }
    const job = await this.pageJob(
      gate.control,
      record,
      'upload',
      { ...inputTarget, files },
      this.requestTaskId(req),
    );
    if (!job.ok) return this.failureResult(req.action, job);
    return actionOk(req.action, {
      backend: this.kind,
      targetId: record.targetId,
      files: job.files,
    });
  }

  private async uploadInChunks(
    req: BackendRequest,
    control: UserBrowserPageControl,
    record: TargetRecord,
    inputTarget: { ref?: string; selector?: string },
    paths: string[],
    roots: string[],
  ): Promise<BackendResult> {
    const transfer = randomUUID();
    const taskId = this.requestTaskId(req);
    const step = (extra: Record<string, unknown>) =>
      this.pageJob(control, record, 'upload', { ...inputTarget, transfer, ...extra }, taskId);
    const begun = await step({
      op: 'begin',
      chunkFiles: paths.map((file) => ({
        name: path.basename(file),
        mimeType: UPLOAD_MIME[path.extname(file).toLowerCase()] ?? '',
      })),
    });
    if (!begun.ok) return this.failureResult(req.action, begun);
    const buffer = Buffer.alloc(UPLOAD_CHUNK_BYTES);
    let total = 0;
    try {
      for (const [index, file] of paths.entries()) {
        const descriptor = openRecipeInputFileSync(file, roots, UPLOAD_CHUNKED_BYTES_MAX);
        try {
          for (let offset = 0; ; ) {
            const count = fsSync.readSync(descriptor, buffer, 0, buffer.length, offset);
            if (!count) break;
            offset += count;
            total += count;
            if (total > UPLOAD_CHUNKED_BYTES_MAX) {
              void step({ op: 'abort' }).catch(() => {});
              return uploadTooLarge(req.action, offset > UPLOAD_CHUNKED_BYTES_MAX ? 'file' : 'batch');
            }
            const sent = await step({
              op: 'chunk',
              file: index,
              data: buffer.subarray(0, count).toString('base64'),
            });
            if (!sent.ok) {
              void step({ op: 'abort' }).catch(() => {});
              return this.failureResult(req.action, sent);
            }
          }
        } finally {
          fsSync.closeSync(descriptor);
        }
      }
    } catch (error) {
      void step({ op: 'abort' }).catch(() => {});
      throw error;
    }
    const job = await step({ op: 'finish' });
    if (!job.ok) return this.failureResult(req.action, job);
    return actionOk(req.action, {
      backend: this.kind,
      targetId: record.targetId,
      files: job.files,
    });
  }

  private async handleWait(
    req: BackendRequest,
    record: TargetRecord,
    control: UserBrowserPageControl,
  ): Promise<BackendResult> {
    const bridge = control.bridge;
    const taskId = this.requestTaskId(req);
    const request = req.request!;
    if (request.fn || request.textGone || request.text) return unsupported(req.action, 'wait.fn / wait.text / wait.textGone');
    const conditions = [request.selector, typeof request.timeMs === 'number', request.url, request.loadState].filter(Boolean);
    if (conditions.length > 1) return unsupported(req.action, '同时组合多个 wait 条件(selector / timeMs / url / loadState)');
    const timeoutMs = Math.min(30000, Math.max(100, request.timeoutMs ?? 15000));
    const started = (this.opts.now ?? Date.now)();
    if (request.selector) {
      const job = await this.actWithTask(
        control,
        'text',
        {
          url: record.url,
          browser: record.clientId,
          selector: request.selector,
          waitFor: request.selector,
          waitMs: Math.min(15000, timeoutMs),
          maxChars: 256,
        },
        taskId,
      );
      if (!job.ok) return this.failureResult(req.action, job);
      return actionOk(req.action, {
        backend: this.kind,
        targetId: record.targetId,
        kind: 'wait',
        selector: request.selector,
        waitedMs: (this.opts.now ?? Date.now)() - started,
      });
    }
    if (request.loadState === 'networkidle')
      return unsupported(req.action, 'wait.loadState=networkidle(旧版扩展只能确认页面 load 完成)');
    if (request.loadState) {
      const deadline = started + timeoutMs;
      for (;;) {
        const listed = await bridge.act('tabs', { browser: record.clientId, limit: 100 });
        const current =
          listed.ok && Array.isArray(listed.tabs)
            ? (listed.tabs as Array<{ id?: unknown; url?: unknown; status?: unknown }>).find(
                (t) => t.id === record.tabId,
              )
            : undefined;
        if (current?.status === 'complete') {
          if (typeof current.url === 'string') record.url = current.url;
          return actionOk(req.action, {
            backend: this.kind,
            targetId: record.targetId,
            kind: 'wait',
            loadState: request.loadState,
            url: record.url,
          });
        }
        if ((this.opts.now ?? Date.now)() >= deadline)
          return actionFailed(req.action, `等待 ${timeoutMs}ms 后页面仍未加载完成`);
        await sleep(250);
      }
    }
    if (request.url) {
      const deadline = started + timeoutMs;
      for (;;) {
        const listed = await bridge.act('tabs', { browser: record.clientId, limit: 100 });
        const current =
          listed.ok && Array.isArray(listed.tabs)
            ? (listed.tabs as Array<{ id?: unknown; url?: unknown }>).find(
                (t) => t.id === record.tabId,
              )
            : undefined;
        if (typeof current?.url === 'string' && current.url.includes(request.url)) {
          record.url = current.url;
          return actionOk(req.action, {
            backend: this.kind,
            targetId: record.targetId,
            kind: 'wait',
            url: current.url,
          });
        }
        if ((this.opts.now ?? Date.now)() >= deadline)
          return actionFailed(
            req.action,
            `等待 ${timeoutMs}ms 后标签页仍未到达包含 ${request.url} 的地址`,
          );
        await sleep(250);
      }
    }
    if (typeof request.timeMs === 'number') {
      await sleep(Math.min(30000, Math.max(0, request.timeMs)));
      return actionOk(req.action, {
        backend: this.kind,
        targetId: record.targetId,
        kind: 'wait',
        waitedMs: request.timeMs,
      });
    }
    return actionFailed(
      req.action,
      'wait requires selector、loadState、url 或 timeMs',
      'BROWSER_RUNTIME_INVALID_REQUEST',
    );
  }

  private async handleDomRead(
    req: BackendRequest,
    record: TargetRecord,
    control: UserBrowserPageControl,
  ): Promise<BackendResult> {
    const domRead = (
      req.request as { domRead?: { kind?: string; extract?: Record<string, unknown> } }
    ).domRead;
    if (!domRead) return outdated(req.action, '任意页面脚本(evaluate.fn)');
    const taskId = this.requestTaskId(req);
    const wait = domRead.extract?.changeOnlyMs;
    if (wait !== undefined) {
      const client = this.connectedClients(control).find(c => c.id === record.clientId);
      const from = domRead.extract?.from;
      if (domRead.kind !== 'extract' || !client?.pageChangeWait || !extensionAtLeast(client.version, '0.4.80') ||
          !record.label || req.targetId !== record.targetId ||
          typeof wait !== 'number' || !Number.isInteger(wait) || wait < 500 || wait > 15000 ||
          typeof from !== 'string' || !/^[.#][A-Za-z_][\w-]{0,95}$/.test(from) ||
          domRead.extract?.multiple !== true) return unsupported(req.action, 'page change wait');
      const { url, label, clientId, tabId } = record;
      const job = await this.actWithTask(control, 'extract', {
        url, browser: clientId, tabId,
        changeOnlyMs: wait, from, multiple: true, limit: 1,
        fields: { marker: { selector: ':self', attr: 'role' } },
      }, taskId);
      if (!job.ok) return this.failureResult(req.action, job);
      if (this.disposed || record.url !== url || job.url !== url || record.label !== label ||
          record.clientId !== clientId || record.tabId !== tabId ||
          this.targets.get(record.targetId) !== record || this.opts.getPageControl()?.bridge !== control.bridge ||
          (job.change !== 'idle' && job.change !== 'changed'))
        return actionFailed(req.action, '专用页已变化或未支持监听', 'BROWSER_RUNTIME_ACTION_FAILED');
      return actionOk(req.action, { backend: this.kind, targetId: record.targetId, url,
        result: { ok: true, count: 0, records: [], change: job.change }, untrusted_content: true });
    }
    if (domRead.kind === 'text') {
      const spec = (domRead as { text?: { selector?: string; offset?: number; maxChars?: number } }).text ?? {};
      const now = this.opts.now ?? Date.now;
      const timeoutMs = (req.request as { timeoutMs?: unknown }).timeoutMs;
      const deadline = typeof timeoutMs === 'number' && timeoutMs > 0 ? now() + timeoutMs : undefined;
      const remaining = (): number | undefined => (deadline === undefined ? undefined : Math.max(100, deadline - now()));
      if (this.parity(control, record.clientId)) {
        const job = await this.pageJobWithin(
          remaining(),
          control,
          record,
          'evaluate',
          { fn: buildDomReadSource(domRead) },
          taskId,
        );
        if (job.ok)
          return actionOk(req.action, {
            backend: this.kind,
            targetId: record.targetId,
            url: record.url,
            result: job.result,
            untrusted_content: true,
          });
        if (job.error !== 'EVAL_BLOCKED_BY_PAGE') return this.failureResult(req.action, job);
      }
      const job = await this.pageJobWithin(
        remaining(),
        control,
        record,
        'extract',
        {
          fields: { text: { selector: ':self' } },
          ...(spec.selector ? { selector: spec.selector } : {}),
          maxChars: 30000,
        },
        taskId,
      );
      if (!job.ok && String(job.error ?? '') !== 'INVALID_ARGS') return this.failureResult(req.action, job);
      const raw = job.ok ? (job.record as { text?: unknown } | undefined)?.text : undefined;
      const text =
        typeof raw === 'string'
          ? raw.replace(/[ \t\u00a0]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
          : '';
      const offset = spec.offset ?? 0;
      return actionOk(req.action, {
        backend: this.kind,
        targetId: record.targetId,
        url: record.url,
        result: {
          ok: job.ok,
          ...(job.ok ? {} : { error: String(job.message ?? `invalid CSS selector: ${spec.selector ?? ''}`) }),
          url: record.url,
          title: record.title ?? '',
          readyState: 'complete',
          found: typeof raw === 'string',
          length: text.length,
          ...(job.truncated === true ? { capped: true } : {}),
          text: text.slice(offset, offset + (spec.maxChars ?? 8000)),
        },
        untrusted_content: true,
      });
    }
    const html =
      domRead.kind === 'extract' &&
      Object.values(
        ((domRead.extract as { fields?: Record<string, unknown> } | undefined)?.fields ?? {}) as Record<
          string,
          unknown
        >,
      ).some((f) => typeof f === 'object' && f !== null && (f as { type?: unknown }).type === 'html');
    if ((domRead.kind === 'login-wall' || html) && this.parity(control, record.clientId)) {
      const job = await this.pageJob(
        control,
        record,
        'evaluate',
        { fn: buildDomReadSource(domRead) },
        taskId,
      );
      if (job.ok)
        return actionOk(req.action, {
          backend: this.kind,
          targetId: record.targetId,
          url: record.url,
          result: job.result,
          untrusted_content: true,
        });
      if (job.error !== 'EVAL_BLOCKED_BY_PAGE') return this.failureResult(req.action, job);
    }
    if (
      domRead.kind === 'login-wall' &&
      extensionAtLeast(
        this.connectedClients(control).find((c) => c.id === record.clientId)?.version,
        USER_BROWSER_SENSITIVE_FIELDS_VERSION,
      )
    ) {
      const probe = await this.pageJob(
        control,
        record,
        'extract',
        {
          fields: {
            password: { selector: 'input[type=password]', attr: 'type' },
            code: { selector: 'input[autocomplete="one-time-code"]', attr: 'autocomplete' },
          },
        },
        taskId,
      );
      if (!probe.ok) return this.failureResult(req.action, probe);
      const found = (probe.record ?? {}) as { password?: unknown; code?: unknown };
      return actionOk(req.action, {
        backend: this.kind,
        targetId: record.targetId,
        result: { password: found.password != null, code: found.code != null },
      });
    }
    if (domRead.kind === 'login-wall') {
      return actionOk(req.action, {
        backend: this.kind,
        targetId: record.targetId,
        result: { password: false, code: false, unavailable: true },
        note: '这个版本的扩展不读取密码/验证码字段,无法做登录墙检测;以快照内容判断是否需要登录。',
      });
    }
    if (domRead.kind !== 'extract' || !domRead.extract)
      return unsupported(req.action, '未知的声明式读取');
    const spec = domRead.extract as {
      from?: string;
      multiple?: boolean;
      limit?: number;
      fields: Record<string, string | { selector?: string; attr?: string; type?: string }>;
    };
    const mapSelector = (selector: string | undefined): string => {
      const trimmed = selector?.trim();
      if (!trimmed || trimmed === ':scope' || trimmed === ':self') return ':self';
      if (!spec.from && /^(html|body)$/i.test(trimmed)) return ':self';
      return trimmed;
    };
    const fields: Record<string, string | { selector: string; attr?: string }> = {};
    for (const [name, field] of Object.entries(spec.fields)) {
      if (typeof field === 'string') {
        fields[name] = mapSelector(field);
        continue;
      }
      if (field.type === 'html') return unsupported(req.action, 'extract type:"html"');
      const selector = mapSelector(field.selector);
      if (field.type === 'href') fields[name] = { selector, attr: 'href' };
      else if (field.attr) fields[name] = { selector, attr: field.attr };
      else fields[name] = { selector };
    }
    const scope = spec.multiple
      ? { multiple: true as const, ...(spec.from ? { from: spec.from } : {}) }
      : spec.from
        ? { selector: spec.from }
        : {};
    const job = await this.pageJob(
      control,
      record,
      'extract',
      {
        fields,
        ...scope,
        ...(spec.limit ? { limit: Math.min(100, Math.max(1, spec.limit)) } : {}),
        maxChars: Math.min(30000, Math.max(256, req.maxChars ?? 6000)),
      },
      taskId,
    );
    if (!job.ok) {
      const error = String(job.error ?? '');
      if (error === 'INVALID_ARGS') {
        return actionOk(req.action, {
          backend: this.kind,
          targetId: record.targetId,
          result: {
            ok: false,
            error: String(job.message ?? 'invalid extract spec'),
            count: 0,
            records: [],
          },
        });
      }
      return this.failureResult(req.action, job);
    }
    const records = spec.multiple
      ? Array.isArray(job.records)
        ? job.records
        : []
      : [job.record ?? {}];
    return actionOk(req.action, {
      backend: this.kind,
      targetId: record.targetId,
      url: record.url,
      result: { ok: true, count: records.length, records },
      ...(job.truncated === true ? { truncated: true } : {}),
      ...(job.cursorFound !== undefined ? { cursorFound: job.cursorFound } : {}),
      untrusted_content: true,
    });
  }
}
