import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

import WebSocket from 'ws';

import { isDefaultProfileMacBrowserRunning } from './open-extension-store.js';
import { commandLineHasExactArgument, fetchBrowserWebSocketUrl } from './proxy-auth.js';

const execFileAsync = promisify(execFile);

const COMMAND_TIMEOUT_MS = 10_000;
const CANDIDATE_TTL_MS = 10_000;
const REOPEN_PENDING_TTL_MS = 2_000;

const NON_WINDOW_PAGE_PREFIXES = [
  'chrome-extension://',
  'devtools://',
  'chrome-untrusted://',
] as const;

const NEW_TAB_HOSTS_BY_PROTOCOL: Readonly<Record<string, ReadonlySet<string>>> = {
  'chrome:': new Set(['newtab', 'new-tab-page', 'new-tab-page-third-party']),
  'edge:': new Set(['newtab']),
  'brave:': new Set(['newtab']),
  'vivaldi:': new Set(['newtab']),
  'opera:': new Set(['startpage']),
};

type CdpMessage = {
  id?: number;
  result?: unknown;
  error?: { message?: string };
  method?: string;
  params?: Record<string, unknown>;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type TargetInfo = { targetId?: unknown; type?: unknown; url?: unknown; openerId?: unknown };

export interface ExternalLinkHandoffOptions {
  cdpHttpUrl: () => string;
  managedUserDataDir: () => string | undefined;
  isAgentOpeningTab: () => boolean;
  logger: { warn(message: string, ...args: unknown[]): void };
  openInUserBrowser?: (appPath: string, url: string) => Promise<void>;
  reopenUserBrowser?: (appPath: string) => Promise<void>;
  isUserBrowserRunning?: (executablePath: string) => Promise<boolean | undefined>;
  appExists?: (appPath: string) => boolean;
}

async function openWithDefaultProfile(appPath: string, url: string): Promise<void> {
  await execFileAsync('/usr/bin/open', ['-n', '-a', appPath, '--args', url], {
    timeout: COMMAND_TIMEOUT_MS,
  });
}

async function reopenWithDefaultProfile(appPath: string): Promise<void> {
  await execFileAsync('/usr/bin/open', ['-n', '-a', appPath], {
    timeout: COMMAND_TIMEOUT_MS,
  });
}

function executablePathFromCommandLine(commandLine: unknown): string | undefined {
  if (typeof commandLine !== 'string') return undefined;
  const trimmed = commandLine.trim();
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    if (end > 1) {
      const quoted = trimmed.slice(1, end);
      return /^\/.+?\.app\/Contents\/MacOS\/.+$/.test(quoted) ? quoted : undefined;
    }
    return undefined;
  }
  return /^(\/.+?\.app\/Contents\/MacOS\/.+?)(?=\s+--|$)/.exec(trimmed)?.[1];
}

function appPathFromCommandLine(commandLine: unknown): string | undefined {
  const executablePath = executablePathFromCommandLine(commandLine);
  if (!executablePath) return undefined;
  return /^(\/.+?\.app)\/Contents\/MacOS\//.exec(executablePath)?.[1];
}

function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function isWindowPageUrl(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return !NON_WINDOW_PAGE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function isNewTabUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    const hosts = NEW_TAB_HOSTS_BY_PROTOCOL[parsed.protocol];
    return Boolean(hosts?.has(parsed.hostname) && (parsed.pathname === '' || parsed.pathname === '/'));
  } catch {
    return false;
  }
}

function hasReferer(headers: unknown): boolean {
  if (!headers || typeof headers !== 'object') return false;
  return Object.entries(headers).some(
    ([name, value]) => name.toLowerCase() === 'referer' && typeof value === 'string' && value !== '',
  );
}

export class ExternalLinkHandoff {
  private socket: WebSocket | undefined;
  private connecting = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly candidates = new Map<string, { url: string; expiresAt: number }>();
  private readonly pageTargets = new Set<string>();
  private readonly targetUrls = new Map<string, string>();
  private readonly pendingReopenTargets = new Map<string, number>();
  private discoverCommandId: number | undefined;
  private live = false;
  private appPath: string | undefined;
  private executablePath: string | undefined;
  private connectedCdpHttpUrl: string | undefined;
  private connectedUserDataDir: string | undefined;
  private reopenInFlight = false;
  private epoch = 0;

  constructor(private readonly options: ExternalLinkHandoffOptions) {}

  ensure(): void {
    const nextCdpHttpUrl = this.options.cdpHttpUrl();
    const nextUserDataDir = this.options.managedUserDataDir();
    if (
      (this.socket || this.connecting)
      && (this.connectedCdpHttpUrl !== nextCdpHttpUrl || this.connectedUserDataDir !== nextUserDataDir)
    ) {
      this.reset();
    }
    if (this.socket || this.connecting) return;
    this.connectedCdpHttpUrl = nextCdpHttpUrl;
    this.connectedUserDataDir = nextUserDataDir;
    this.connecting = true;
    const epoch = this.epoch;
    void this.connect(epoch, nextCdpHttpUrl, nextUserDataDir)
      .catch(() => {
        if (this.epoch === epoch) this.reset();
      })
      .finally(() => {
        if (this.epoch === epoch) this.connecting = false;
      });
  }

  dispose(): void {
    this.reset();
  }

  private async connect(
    epoch: number,
    cdpHttpUrl: string,
    userDataDir: string | undefined,
  ): Promise<void> {
    const wsUrl = await fetchBrowserWebSocketUrl(cdpHttpUrl);
    if (this.epoch !== epoch) return;
    const socket = new WebSocket(wsUrl, { handshakeTimeout: COMMAND_TIMEOUT_MS });
    socket.on('message', (data) => {
      if (this.socket === socket) this.handleMessage(data);
    });
    socket.on('close', () => {
      if (this.socket === socket) this.reset();
    });
    socket.on('error', () => {
      if (this.socket === socket) this.reset();
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', () => reject(new Error('link handoff channel could not open')));
      socket.once('close', () => reject(new Error('link handoff channel closed before setup')));
    });
    if (this.epoch !== epoch) {
      socket.terminate();
      return;
    }
    this.socket = socket;

    const info = (await this.command('SystemInfo.getInfo')) as { commandLine?: unknown };
    const executablePath = executablePathFromCommandLine(info.commandLine);
    const appPath = appPathFromCommandLine(info.commandLine);
    if (!executablePath || !appPath || !(this.options.appExists ?? existsSync)(appPath)) {
      throw new Error('managed browser app bundle is unknown');
    }
    const commandLine = info.commandLine as string;
    const port = new URL(cdpHttpUrl).port || '80';
    if (
      !userDataDir
      || !commandLineHasExactArgument(commandLine, `--remote-debugging-port=${port}`)
      || !commandLineHasExactArgument(commandLine, `--user-data-dir=${userDataDir}`)
    ) {
      throw new Error('browser on the CDP port is not the managed browser');
    }
    this.appPath = appPath;
    this.executablePath = executablePath;
    this.discoverCommandId = this.nextId;
    await this.command('Target.setDiscoverTargets', { discover: true });
    await this.command('Fetch.enable', {
      patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
    });
  }

  private reset(): void {
    this.epoch += 1;
    const socket = this.socket;
    this.socket = undefined;
    this.connecting = false;
    this.live = false;
    this.discoverCommandId = undefined;
    this.appPath = undefined;
    this.executablePath = undefined;
    this.connectedCdpHttpUrl = undefined;
    this.connectedUserDataDir = undefined;
    this.reopenInFlight = false;
    this.candidates.clear();
    this.pageTargets.clear();
    this.targetUrls.clear();
    this.pendingReopenTargets.clear();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('link handoff channel closed'));
      this.pending.delete(id);
    }
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }

  private handleMessage(data: WebSocket.RawData): void {
    let message: CdpMessage;
    try {
      message = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)) as CdpMessage;
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      if (message.id === this.discoverCommandId) this.live = true;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error('link handoff command failed'));
      else pending.resolve(message.result);
      return;
    }
    const params = message.params ?? {};
    if (message.method === 'Target.targetCreated') {
      this.noteCreatedTarget(params.targetInfo as TargetInfo | undefined);
    } else if (message.method === 'Target.targetInfoChanged') {
      this.noteChangedTarget(params.targetInfo as TargetInfo | undefined);
    } else if (message.method === 'Target.targetDestroyed') {
      if (typeof params.targetId === 'string') {
        this.candidates.delete(params.targetId);
        this.pageTargets.delete(params.targetId);
        this.targetUrls.delete(params.targetId);
        this.pendingReopenTargets.delete(params.targetId);
      }
    } else if (message.method === 'Fetch.requestPaused') {
      this.handlePausedRequest(params);
    }
  }

  private noteCreatedTarget(info: TargetInfo | undefined): void {
    if (!info || info.type !== 'page' || typeof info.targetId !== 'string') return;
    const url = typeof info.url === 'string' ? info.url : '';
    const isWindowPage = isWindowPageUrl(url);
    const hadExistingPages = this.pageTargets.size > 0;
    if (isWindowPage) {
      this.pageTargets.add(info.targetId);
      this.targetUrls.set(info.targetId, url);
    }
    if (!this.live || info.openerId || this.options.isAgentOpeningTab()) return;
    if (isWebUrl(url)) {
      this.candidates.set(info.targetId, { url, expiresAt: Date.now() + CANDIDATE_TTL_MS });
      return;
    }
    if (!isWindowPage || hadExistingPages) return;
    if (isNewTabUrl(url)) {
      this.scheduleReopenHandoff(info.targetId);
    } else if (url === '') {
      this.pendingReopenTargets.set(info.targetId, Date.now() + REOPEN_PENDING_TTL_MS);
    }
  }

  private noteChangedTarget(info: TargetInfo | undefined): void {
    if (!info || info.type !== 'page' || typeof info.targetId !== 'string') return;
    const url = typeof info.url === 'string' ? info.url : '';
    if (isWindowPageUrl(url)) {
      this.pageTargets.add(info.targetId);
      this.targetUrls.set(info.targetId, url);
    } else {
      this.pageTargets.delete(info.targetId);
      this.targetUrls.delete(info.targetId);
      this.pendingReopenTargets.delete(info.targetId);
      return;
    }
    const pendingExpiresAt = this.pendingReopenTargets.get(info.targetId);
    if (pendingExpiresAt === undefined || url === '') return;
    this.pendingReopenTargets.delete(info.targetId);
    if (
      !this.live
      || pendingExpiresAt < Date.now()
      || info.openerId
      || this.options.isAgentOpeningTab()
      || !isNewTabUrl(url)
      || this.pageTargets.size !== 1
    ) {
      return;
    }
    this.scheduleReopenHandoff(info.targetId);
  }

  private scheduleReopenHandoff(targetId: string): void {
    const appPath = this.appPath;
    const executablePath = this.executablePath;
    if (!appPath || !executablePath || this.reopenInFlight) return;
    this.reopenInFlight = true;
    void this.handOffReopen(targetId, appPath, executablePath, this.epoch);
  }

  private async handOffReopen(
    targetId: string,
    appPath: string,
    executablePath: string,
    epoch: number,
  ): Promise<void> {
    try {
      const running = await (this.options.isUserBrowserRunning ?? isDefaultProfileMacBrowserRunning)(
        executablePath,
      ).catch(() => undefined);
      if (
        this.epoch !== epoch
        || running !== false
        || !this.pageTargets.has(targetId)
        || !isNewTabUrl(this.targetUrls.get(targetId) ?? '')
      ) {
        return;
      }
      try {
        await (this.options.reopenUserBrowser ?? reopenWithDefaultProfile)(appPath);
      } catch {
        this.options.logger.warn('could not hand a browser reopen to the user browser; keeping it in the managed browser');
        return;
      }
      if (
        this.epoch !== epoch
        || !this.pageTargets.has(targetId)
        || !isNewTabUrl(this.targetUrls.get(targetId) ?? '')
      ) {
        return;
      }
      await this.command('Target.closeTarget', { targetId }).catch(() => {});
    } finally {
      if (this.epoch === epoch) this.reopenInFlight = false;
    }
  }

  private handlePausedRequest(params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === 'string' ? params.requestId : undefined;
    if (!requestId) return;
    const targetId = typeof params.frameId === 'string' ? params.frameId : undefined;
    const candidate = targetId ? this.candidates.get(targetId) : undefined;
    if (targetId) this.candidates.delete(targetId);
    const request = params.request as { headers?: unknown } | undefined;
    const appPath = this.appPath;
    if (
      !targetId
      || !candidate
      || candidate.expiresAt < Date.now()
      || hasReferer(request?.headers)
      || !appPath
    ) {
      void this.command('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }
    void this.handOff(requestId, targetId, candidate.url, appPath);
  }

  private async handOff(requestId: string, targetId: string, url: string, appPath: string): Promise<void> {
    try {
      await (this.options.openInUserBrowser ?? openWithDefaultProfile)(appPath, url);
    } catch {
      this.options.logger.warn('could not hand an external link to the user browser; keeping it in the managed browser');
      await this.command('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }
    await this.command('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
    await this.command('Target.closeTarget', { targetId }).catch(() => {});
  }

  private command(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('link handoff channel is not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('link handoff command timed out'));
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('link handoff command failed'));
      }
    });
  }
}
