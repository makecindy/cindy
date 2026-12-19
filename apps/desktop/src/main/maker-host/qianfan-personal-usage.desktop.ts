import { randomUUID } from 'node:crypto';
import { BrowserWindow, session, type Session } from 'electron';
import type { ProviderAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { QIANFAN_PERSONAL_DASHBOARD } from '../../shared/qianfanPersonalUsage.js';
import { onQuit, trackIsolatedRenderer } from '../lifecycle.js';
import { ResourceUsageWindowController } from '../resource-usage-window/controller.js';
import { createSecureWebPreferences } from '../security/secureWebPreferences.js';
import { parseQianfanPersonalQuota } from './qianfan-personal-usage.js';

const CONSOLE_ORIGIN = 'https://console.bce.baidu.com';
const QUOTA_URL = `${CONSOLE_ORIGIN}/api/qianfan/charge/tokenPlanPersonal/resource`;
const LOGIN_ORIGINS = new Set([CONSOLE_ORIGIN, 'https://login.bce.baidu.com', 'https://passport.baidu.com']);
const REQUEST_TIMEOUT = 10_000;
const LOGIN_TIMEOUT = 5 * 60_000;
const TTL = 5 * 60_000;
const MIN_RETRY = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
type Result = ProviderAccountUsageResult;
type Failure = Extract<Result, { status: 'unavailable' }>;

const unavailable = (error: Failure['error']): Failure => ({ status: 'unavailable', error });

interface Binding {
  owner: string;
  providerId: string;
  browserSession: Session;
  abort: AbortController;
  window?: BrowserWindow;
  controller?: ResourceUsageWindowController;
  connected: boolean;
  pending?: Promise<Result>;
  cache?: { result: Result; fetchedAt: number; until: number };
}

async function readQuotaPayload(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function fetchQuota(binding: Binding): Promise<Result> {
  try {
    const response = await binding.browserSession.fetch(QUOTA_URL, {
      method: 'GET', credentials: 'include', redirect: 'manual', cache: 'no-store',
      signal: AbortSignal.any([binding.abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
      headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', Referer: QIANFAN_PERSONAL_DASHBOARD },
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)
      || response.status === 401 || response.status === 403) return unavailable('auth');
    if (!response.ok) return unavailable(response.status === 429 ? 'rate-limited' : 'server');
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) return unavailable('invalid-response');
    const payload = await readQuotaPayload(response);
    const snapshot = parseQianfanPersonalQuota(payload, Date.now());
    return snapshot ? { status: 'ready', snapshot, stale: false } : unavailable('invalid-response');
  } catch {
    return unavailable('network');
  }
}

export function createQianfanPersonalUsageAdapter(currentOwner: () => string, isEligible: (providerId: string) => boolean, quit: typeof onQuit | null = onQuit) {
  let active: Binding | undefined;
  let clearing: Promise<void> | undefined;
  const current = (binding: Binding) => active === binding && binding.owner === currentOwner() && isEligible(binding.providerId);

  function clear(): Promise<void> {
    const binding = active;
    if (!binding) return clearing ?? Promise.resolve();
    active = undefined;
    binding.abort.abort();
    binding.controller?.dispose();
    if (binding.window && !binding.window.isDestroyed()) binding.window.destroy();
    const operation = binding.browserSession.clearStorageData().catch(() => {}).finally(() => {
      if (clearing === operation) clearing = undefined;
    });
    clearing = operation;
    return operation;
  }

  quit?.('qianfan-personal-usage', clear, 'async');

  async function read(owner: string, providerId: string, force: boolean): Promise<Result> {
    const binding = active;
    if (!binding || !current(binding) || binding.owner !== owner || binding.providerId !== providerId) return unavailable('no-credentials');
    if (!binding.connected) return unavailable('updating');
    if (binding.pending) return binding.pending;
    const now = Date.now();
    if (binding.cache && now < binding.cache.until && (!force || now < binding.cache.fetchedAt + MIN_RETRY)) return binding.cache.result;
    binding.pending = fetchQuota(binding).then(async (result): Promise<Result> => {
      if (!current(binding)) return unavailable('no-credentials');
      if (result.status === 'unavailable' && result.error === 'auth') {
        await clear();
        return result;
      }
      const fetchedAt = Date.now();
      const previousReady = binding.cache?.result.status === 'ready' ? binding.cache.result : null;
      const effective: Result = result.status === 'ready'
        ? result
        : previousReady
          ? { ...previousReady, stale: true, error: result.status === 'unavailable' ? result.error : 'unknown' }
          : result;
      const until = result.status === 'ready' && result.snapshot.kind === 'qianfan-personal-quota'
        ? Math.min(fetchedAt + TTL, result.snapshot.expiresAt) : fetchedAt + MIN_RETRY;
      binding.cache = { result: effective, fetchedAt, until };
      return effective;
    }).finally(() => { binding.pending = undefined; });
    return binding.pending;
  }

  async function connect(owner: string, providerId: string): Promise<Result> {
    if (active && !current(active)) await clear();
    if (owner !== currentOwner() || !isEligible(providerId)) return unavailable('no-credentials');
    if (active) {
      if (!current(active) || active.providerId !== providerId) return unavailable('updating');
      if (active.connected) return read(owner, providerId, true);
      active.window?.focus();
      return unavailable('updating');
    }
    if (clearing) return unavailable('updating');
    const browserSession = session.fromPartition(`qianfan-personal-${randomUUID()}`, { cache: false });
    browserSession.setPermissionRequestHandler((_sender, _permission, done) => done(false));
    browserSession.setPermissionCheckHandler(() => false);
    browserSession.on('will-download', event => event.preventDefault());
    const binding: Binding = { owner, providerId, browserSession, abort: new AbortController(), connected: false };
    active = binding;
    try {
      const win = new BrowserWindow({ width: 920, height: 720, title: 'Baidu Qianfan', show: false, autoHideMenuBar: true,
        webPreferences: createSecureWebPreferences({ session: browserSession, webviewTag: false, devTools: false }) });
      binding.window = win;
      const contents = win.webContents;
      trackIsolatedRenderer(contents, 'Qianfan quota login');
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      const checkOrigin = (event: { preventDefault(): void }, target: string) => {
        const url = URL.parse(target);
        if (!url || !LOGIN_ORIGINS.has(url.origin) || url.username || url.password) event.preventDefault();
      };
      contents.on('will-navigate', checkOrigin);
      contents.on('will-redirect', checkOrigin);
      return await new Promise<Result>(resolve => {
        let settled = false;
        let checking = false;
        let recheck = false;
        const timeout = setTimeout(() => finish(unavailable('auth')), LOGIN_TIMEOUT);
        const finish = (result: Result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          resolve(result);
        };
        const probe = async () => {
          if (settled || !current(binding) || URL.parse(contents.getURL())?.origin !== CONSOLE_ORIGIN) return;
          if (checking) { recheck = true; return; }
          checking = true;
          const result = await fetchQuota(binding);
          checking = false;
          if (settled || !current(binding)) return;
          if (result.status === 'ready' && result.snapshot.kind === 'qianfan-personal-quota') {
            binding.connected = true;
            binding.cache = { result, fetchedAt: result.snapshot.fetchedAt, until: Math.min(result.snapshot.fetchedAt + TTL, result.snapshot.expiresAt) };
            finish(result);
          } else if (result.status === 'unavailable' && result.error !== 'auth') {
            finish(result);
          } else if (recheck) { recheck = false; void probe(); }
        };
        const controller = new ResourceUsageWindowController({
          createWindow: () => win,
          isOpenSender: sender => sender === contents && current(binding),
          getOwnerWindow: () => null,
          prewarmWork: false,
          activityChannel: null,
          openTimeoutMs: LOGIN_TIMEOUT,
          transferWindow: (window, trigger) => {
            if (trigger === 'presentation-ready') window.show();
          },
          onCloseRequested: () => { controller.close(contents); finish(unavailable('no-credentials')); },
          onUnavailable: () => finish(unavailable('network')),
        });
        binding.controller = controller;
        win.once('closed', () => finish(unavailable('no-credentials')));
        const failWindow = () => {
          finish(unavailable('network'));
          controller.dispose();
        };
        contents.once('render-process-gone', failWindow);
        contents.on('did-fail-load', (_event, code, _reason, _url, isMainFrame) => {
          if (isMainFrame && code !== -3) failWindow();
        });
        contents.on('did-finish-load', () => {
          if (!current(binding) || settled) return;
          if (controller.isOpen()) {
            controller.markRendererReady(contents);
            controller.markPresentationReady(contents);
          }
          void probe();
        });
        if (!controller.open(contents)) { finish(unavailable('network')); return; }
        void win.loadURL(QIANFAN_PERSONAL_DASHBOARD).catch(failWindow);
      });
    } catch {
      return unavailable('unknown');
    } finally {
      binding.controller?.dispose();
      binding.controller = undefined;
      if (active === binding && (!current(binding) || !binding.connected)) await clear();
      else if (binding.window && !binding.window.isDestroyed()) binding.window.destroy();
      binding.window = undefined;
    }
  }

  return { read, connect, clear, clearIneligible() {
    if (active && !current(active)) return clear();
  }, async disconnect(owner: string, providerId: string): Promise<Result> {
    if (active && current(active) && active.owner === owner && active.providerId === providerId) await clear();
    return unavailable('no-credentials');
  } };
}
