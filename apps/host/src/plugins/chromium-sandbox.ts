import { createHash, randomUUID } from 'node:crypto';
import type { PluginPageFetchResult } from '@cindy/device-link';
import { hostChromium } from './chromium-loader.js';
import type { Browser, BrowserContext, Page, JSHandle } from 'playwright-core';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { SandboxHandle, SandboxHostAdapter } from '../../../desktop/src/main/cindy-brain/runtime/GhostRuntime.js';
import { GHOST_BOOT_PATH, GHOST_MAIL_SDK_PATH } from '../../../desktop/src/main/cindy-brain/runtime/ghostFiles.js';
import { GHOST_HTML_CSP } from '../../../desktop/src/main/cindy-brain/runtime/ghostPageHandler.js';
import {
  mobilePageRelayScript,
  type MobileRelayOperation,
} from '../../../desktop/src/main/cindy-brain/runtime/mobilePageRelay.js';
import type { Logger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { maintenanceRetryMessage } from '../maintenance-drain.js';

export interface HeadlessPluginSandboxPorts {
  log?: Pick<Logger, 'info' | 'warn'>;
  executablePath?: string;
  bridgeSource: string;
  ownerKey: () => string;
  isCurrent: (ghost: InstalledGhost, ownerKey: string) => boolean;
  profileHoldMessage?(): string | null;
  maintenanceClosed?(): boolean;
  pageHandler: (ghost: InstalledGhost, origin: string, current: () => boolean) => (request: Request) => Promise<Response>;
  ping?: (ghost: InstalledGhost) => Promise<unknown> | unknown;
  send: (ghost: InstalledGhost, payload: unknown) => Promise<unknown>;
}
interface Partition {
  key: string;
  id: string;
  browserId: string;
  origin: string;
  current: () => boolean;
  retire: () => boolean;
  context: BrowserContext;
  installingBindings: Set<Promise<unknown>>;
  inFlightRequests: Set<Promise<unknown>>;
  handler: (request: Request) => Promise<Response>;
}

const BINDING_CLOSE_GRACE_MS = 3_000;

async function waitForBindings(bindings: Iterable<Promise<unknown>>): Promise<void> {
  const deadline = Promise.withResolvers<void>();
  const timer = setTimeout(deadline.resolve, BINDING_CLOSE_GRACE_MS);
  try {
    await Promise.race([Promise.allSettled(bindings), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export function createHeadlessPluginSandbox(ports: HeadlessPluginSandboxPorts) {
  let browserPromise: Promise<{ instance: Browser; browserId: string }> | undefined;
  let closed = false;
  const partitions = new Map<string, Promise<Partition>>();
  const readyPartitions = new Set<Partition>();
  let pendingPartitions = 0;
  const logic = new Map<string, { page: Page; partition: Partition; bridge: JSHandle }>();
  const closing = new Set<Promise<unknown>>();
  const assertNotHeld = () => {
    const held = ports.profileHoldMessage?.();
    if (held) throwIpcError('PRECONDITION_FAILED', held);
  };
  const assertNotMaintenance = () => {
    if (ports.maintenanceClosed?.()) throwIpcError('PRECONDITION_FAILED', maintenanceRetryMessage);
  };
  function trackClose(work: Promise<unknown>) {
    const pending = work.catch(() => undefined).finally(() => closing.delete(pending));
    closing.add(pending);
  }
  function closePartition(partition: Partition) {
    if (!partition.retire()) return;
    const closeContext = () => partition.context.close();
    const active = [...partition.installingBindings, ...partition.inFlightRequests];
    trackClose(active.length
      ? waitForBindings(active).then(closeContext)
      : closeContext());
  }
  function browser() {
    if (closed) return Promise.reject(new Error('PLUGIN_RUNTIME_STOPPED'));
    if (!browserPromise) {
      const pending = hostChromium().launch({
        headless: true, chromiumSandbox: true, executablePath: ports.executablePath,
      }).then(instance => ({ instance, browserId: randomUUID() }));
      browserPromise = pending;
      void pending.then(({ instance, browserId }) => {
        instance.once('disconnected', () => {
          if (browserPromise === pending) browserPromise = undefined;
          ports.log?.[closed ? 'info' : 'warn']('plugin sandbox browser disconnected', { browserId, hostClosing: closed });
        });
        ports.log?.info('plugin sandbox browser launched', { browserId });
      }, () => {
        if (browserPromise === pending) browserPromise = undefined;
      });
    }
    return browserPromise;
  }
  async function partitionFor(ghost: InstalledGhost): Promise<Partition> {
    const owner = ports.ownerKey();
    if (!ports.isCurrent(ghost, owner)) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    const id = installedGhostStoragePart(ghost);
    const key = JSON.stringify([owner, id, ghost.dir, ghostInstallApprovalToken(ghost.approval), ghost.manifest.version]);
    let pending = partitions.get(key);
    if (pending) {
      const previous = await pending.catch(() => null);
      if (!previous?.current()) {
        if (partitions.get(key) === pending) {
          partitions.delete(key);
          if (previous) closePartition(previous);
        }
        pending = partitions.get(key);
      }
    }
    if (!pending) {
      pendingPartitions += 1;
      pending = (async () => {
        const { instance, browserId } = await browser();
        assertNotHeld();
        assertNotMaintenance();
        const context = await instance.newContext({
          acceptDownloads: false, serviceWorkers: 'block', permissions: [],
          bypassCSP: false, ignoreHTTPSErrors: false,
        });
        let retired = false;
        context.once('close', () => {
          const closeRequested = retired;
          retired = true;
          ports.log?.info('plugin sandbox context closed', { browserId, id, closeRequested });
        });
        const current = () => !closed && !retired && context.browser()?.isConnected() !== false &&
          ports.ownerKey() === owner && ports.isCurrent(ghost, owner);
        try {
          if (!current()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
          const origin = `https://${createHash('sha256').update(key).digest('hex')}.cindy-ghost.invalid`;
          const handler = ports.pageHandler(ghost, origin, current);
          const partition: Partition = {
            key, id, browserId, origin, current, context, handler,
            retire: () => {
              if (retired) return false;
              retired = true;
              return true;
            },
            installingBindings: new Set(),
            inFlightRequests: new Set(),
          };
          await context.route('**/*', async route => {
            if (!current()) { await route.abort('blockedbyclient'); return; }
            const request = route.request();
            let url: URL;
            try { url = new URL(request.url()); } catch { await route.abort('blockedbyclient'); return; }
            const refuseWhileHeld = (held: string) => {
              if (url.origin === origin) {
                return route.fulfill({ status: 409, json: { ok: false, errorCode: 'PRECONDITION_FAILED', message: held } });
              }
              return route.abort('blockedbyclient');
            };
            const run = (async () => {
              try {
                const held = ports.profileHoldMessage?.();
                if (held) { await refuseWhileHeld(held); return; }
                if (ports.maintenanceClosed?.()) { await refuseWhileHeld(maintenanceRetryMessage); return; }
                if (url.origin !== origin) {
                  if (url.protocol === 'https:' && request.resourceType() === 'image') await route.continue();
                  else await route.abort('blockedbyclient');
                  return;
                }
                if (url.username || url.password) { await route.abort('blockedbyclient'); return; }
                const body = request.postDataBuffer();
                if (body && body.length > 65_536) { await route.fulfill({ status: 413 }); return; }
                const response = await handler(new Request(request.url(), {
                  method: request.method(), headers: request.headers(),
                  ...(body && !['GET', 'HEAD'].includes(request.method()) ? { body: new Uint8Array(body) } : {}),
                }));
                const nowHeld = ports.profileHoldMessage?.();
                if (nowHeld) { await response.body?.cancel(); await refuseWhileHeld(nowHeld); return; }
                if (!current()) { await response.body?.cancel(); await route.abort('blockedbyclient'); return; }
                const bytes = Buffer.from(await response.arrayBuffer());
                if (!current()) { await route.abort('blockedbyclient'); return; }
                await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: bytes });
              } catch { await route.abort('failed').catch(() => undefined); }
            })();
            partition.inFlightRequests.add(run);
            try {
              await run;
            } finally {
              partition.inFlightRequests.delete(run);
            }
          });
          await context.routeWebSocket('**/*', socket => socket.close());
          context.on('page', page => {
            page.on('dialog', dialog => { void dialog.dismiss().catch(() => undefined); });
            page.on('download', download => { void download.cancel().catch(() => undefined); });
            page.on('popup', popup => { void popup.close().catch(() => undefined); });
          });
          context.once('close', () => {
            readyPartitions.delete(partition);
          });
          readyPartitions.add(partition);
          return partition;
        } catch (error) {
          retired = true;
          await context.close().catch(() => undefined);
          throw error;
        }
      })();
      const settled = () => { pendingPartitions -= 1; };
      void pending.then(settled, settled);
      partitions.set(key, pending);
      void pending.catch(() => { if (partitions.get(key) === pending) partitions.delete(key); });
    }
    const partition = await pending;
    if (!partition.current()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    return partition;
  }
  const adapter: SandboxHostAdapter = {
    create(ghost): SandboxHandle {
      let destroyed = false;
      let page: Page | undefined;
      let bindingSetup: Promise<unknown> | undefined;
      const pageRequests = new Set<Promise<unknown>>();
      let stopLoading: (() => void) | undefined;
      let gone: ((details: { reason: string }) => void) | undefined;
      const id = installedGhostStoragePart(ghost);
      const loadPage = async () => {
        assertNotHeld();
        const partition = await partitionFor(ghost);
        assertNotHeld();
        if (destroyed) throw new Error('PLUGIN_RUNTIME_STOPPED');
        page = await partition.context.newPage();
        const livePage = page;
        if (destroyed || !partition.current()) { await page.close(); throw new Error('PLUGIN_PAGE_UNAVAILABLE'); }
        const reportGone = (reason: 'crashed' | 'closed') => {
          if (destroyed) return;
          ports.log?.info('plugin sandbox page gone', { browserId: partition.browserId, id, reason });
          gone?.({ reason });
        };
        page.on('crash', () => reportGone('crashed'));
        page.on('close', () => reportGone('closed'));
        const valid = () => !destroyed && partition.current() && !livePage.isClosed();
        const binding = page.exposeBinding('__cindyPluginRequest', async (source, kind, payload) => {
          if (!partition.current() || source.page !== livePage || source.frame !== livePage.mainFrame() ||
              new URL(source.frame.url()).origin !== partition.origin) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
          assertNotHeld();
          if (!valid()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
          if (kind !== 'ping' && kind !== 'send') throw new Error('PLUGIN_REQUEST_INVALID');
          const run = (async () => {
            const result = kind === 'ping'
              ? (ports.ping ? await ports.ping(ghost) : { ok: true, id })
              : await ports.send(ghost, payload);
            assertNotHeld();
            if (!valid()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
            return result;
          })();
          partition.inFlightRequests.add(run);
          pageRequests.add(run);
          try {
            return await run;
          } finally {
            partition.inFlightRequests.delete(run);
            pageRequests.delete(run);
          }
        });
        bindingSetup = binding;
        partition.installingBindings.add(binding);
        try { await binding; }
        finally {
          bindingSetup = undefined;
          partition.installingBindings.delete(binding);
        }
        if (!valid()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
        await page.route(`${partition.origin}${GHOST_BOOT_PATH}`, route => route.fulfill({
          status: 200, contentType: 'text/html', headers: { 'Content-Security-Policy': GHOST_HTML_CSP },
          body: '<!doctype html><html><head></head><body></body></html>',
        }));
        await page.goto(`${partition.origin}${GHOST_BOOT_PATH}`);
        const bridge = await page.evaluateHandle(`(() => { ${ports.bridgeSource}\nconst bridge = CindyPluginBridge.createGhostPageBridge({ ping: () => window.__cindyPluginRequest('ping'), send: payload => window.__cindyPluginRequest('send', payload) }); Object.defineProperty(window, 'cindy', { value: bridge.api, writable: false, configurable: false }); return bridge; })()`);
        if (!valid()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
        logic.set(id, { page, partition, bridge });
        await page.addScriptTag({ url: `${partition.origin}${GHOST_MAIL_SDK_PATH}` });
        await page.addScriptTag({ url: `${partition.origin}/${ghost.manifest.entry}` });
        if (!valid()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      };
      return {
        async load() {
          const stopped = new Promise<never>((_resolve, reject) => {
            stopLoading = () => reject(new Error('PLUGIN_RUNTIME_STOPPED'));
          });
          try { await Promise.race([loadPage(), stopped]); }
          finally { stopLoading = undefined; }
        },
        destroy() {
          if (destroyed) return;
          destroyed = true;
          stopLoading?.();
          if (logic.get(id)?.page === page) logic.delete(id);
          const stoppedPage = page;
          if (!stoppedPage) return;
          const closePage = () => stoppedPage.close();
          const active = [...(bindingSetup ? [bindingSetup] : []), ...pageRequests];
          trackClose(active.length ? waitForBindings(active).then(closePage) : closePage());
        },
        crashForTest() {
          if (page) void page.context().newCDPSession(page).then(cdp => cdp.send('Page.crash')).catch(() => undefined);
        },
        onGone(callback) { gone = callback; },
      };
    },
  };
  return {
    adapter,
    acceptGatewayDelivery(id: string, message: unknown): true {
      assertNotHeld();
      const target = logic.get(id);
      if (!target || target.partition.id !== id || !target.partition.current() || target.page.isClosed()) {
        throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      }
      void target.bridge.evaluate((bridge, payload) => bridge.deliver(payload), message).catch(() => {});
      return true;
    },
    async deliver(id: string, message: unknown, options: { failOnUncertain?: boolean } = {}): Promise<boolean> {
      if (ports.profileHoldMessage?.()) return false;
      const target = logic.get(id);
      if (!target?.partition.current() || target.page.isClosed()) return false;
      try {
        await target.bridge.evaluate((bridge, payload) => bridge.deliver(payload), message);
        const active = target.partition.current();
        if (!active && options.failOnUncertain) throw new Error('PLUGIN_DELIVERY_UNKNOWN');
        return active;
      }
      catch { if (options.failOnUncertain) throw new Error('PLUGIN_DELIVERY_UNKNOWN'); return false; }
    },
    async invokeMobileRelay(ghost: InstalledGhost, operation: MobileRelayOperation): Promise<unknown> {
      const id = installedGhostStoragePart(ghost);
      const target = logic.get(id);
      if (!target || target.partition.id !== id || !target.partition.current() || target.page.isClosed()) {
        if (operation.op === 'disconnect') return undefined;
        throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      }
      if (operation.op !== 'disconnect') { assertNotHeld(); assertNotMaintenance(); }
      const run = (async () => {
        const result = await target.page.evaluate(mobilePageRelayScript(operation));
        if (operation.op !== 'disconnect') {
          assertNotHeld();
          if (!target.partition.current()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
        }
        return result;
      })();
      target.partition.inFlightRequests.add(run);
      try { return await run; } finally { target.partition.inFlightRequests.delete(run); }
    },
    async fetchMobilePage(
      ghost: InstalledGhost, pathname: string, method: string, body?: string, offset = 0, expectedRevision?: string,
    ): Promise<PluginPageFetchResult> {
      assertNotHeld();
      if (method !== 'GET') assertNotMaintenance();
      if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.length > 2048) {
        throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      }
      const url = new URL(pathname, 'https://plugin.invalid');
      const isFile = /^\/(?:library|media)\/[^/]/.test(url.pathname);
      if (url.origin !== 'https://plugin.invalid' || url.hash || !Number.isSafeInteger(offset) || offset < 0
        || (!isFile && !/^\/(?:kv|app-context|agent-models|media-models|gallery)$/.test(url.pathname))
        || (method !== 'GET' && !(url.pathname === '/kv' && (method === 'PUT' || method === 'POST')))) {
        throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      }
      const partition = await partitionFor(ghost);
      const run = (async (): Promise<PluginPageFetchResult> => {
        assertNotHeld();
        if (method !== 'GET') assertNotMaintenance();
        const headers: Record<string, string> = {
          ...(isFile && offset > 0 ? { Range: `bytes=${offset}-` } : {}),
          ...(body !== undefined && method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        };
        const response = await partition.handler(new Request(`${partition.origin}${url.pathname}${url.search}`, {
          method, headers, ...(body !== undefined && method !== 'GET' ? { body } : {}),
        }));
        const revision = response.headers.get('etag') ?? undefined;
        if (url.pathname.startsWith('/library/') && offset > 0 && (!expectedRevision || revision !== expectedRevision)) {
          await response.body?.cancel();
          throw new Error('PLUGIN_LIBRARY_CHANGED');
        }
        const reader = response.body?.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        if (reader) {
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              const slice = isFile ? part.value.subarray(0, 49_152 - total) : part.value;
              total += slice.length;
              if (!isFile && total > 1_048_576) throw new Error('PLUGIN_RESPONSE_TOO_LARGE');
              chunks.push(slice);
              if (isFile && total >= 49_152) break;
            }
          } finally { await reader.cancel().catch(() => undefined); }
        }
        assertNotHeld();
        if (!partition.current()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
        let payload = Buffer.concat(chunks);
        if (url.pathname === '/gallery' && response.ok) {
          try {
            const parsed = JSON.parse(payload.toString('utf8')) as unknown;
            if (Array.isArray(parsed)) {
              const prefix = `${partition.origin}/media/`;
              payload = Buffer.from(JSON.stringify(parsed.map(item =>
                item && typeof item === 'object' && typeof (item as { src?: unknown }).src === 'string' && (item as { src: string }).src.startsWith(prefix)
                  ? { ...(item as Record<string, unknown>), src: `/media/${(item as { src: string }).src.slice(prefix.length)}` }
                  : item,
              )), 'utf8');
            }
          } catch {}
        }
        const remaining = Number(response.headers.get('content-length'));
        return {
          status: response.status === 206 ? 200 : response.status,
          mime: response.headers.get('content-type') ?? 'application/json',
          base64: payload.toString('base64'),
          ...(revision ? { revision } : {}),
          ...(isFile && remaining > total ? { nextOffset: offset + total } : {}),
        };
      })();
      partition.inFlightRequests.add(run);
      try { return await run; } finally { partition.inFlightRequests.delete(run); }
    },
    async openPage(ghost: InstalledGhost, pathname: string): Promise<Page> {
      assertNotHeld();
      assertNotMaintenance();
      const partition = await partitionFor(ghost);
      assertNotHeld();
      const url = new URL(pathname, partition.origin);
      if (url.origin !== partition.origin) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      const page = await partition.context.newPage();
      try {
        await page.goto(url.href);
        assertNotHeld();
        if (!partition.current()) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
        return page;
      } catch (error) { await page.close(); throw error; }
    },
    async revokeStale() {
      for (const [key, pending] of partitions) {
        const partition = await pending.catch(() => null);
        if (partition && !partition.current() && partitions.get(key) === pending) {
          partitions.delete(key);
          closePartition(partition);
        }
      }
      await Promise.all(closing);
    },
    inFlightCount() {
      let count = pendingPartitions + closing.size;
      for (const partition of readyPartitions) {
        count += partition.installingBindings.size + partition.inFlightRequests.size;
      }
      return count;
    },
    async close() {
      closed = true;
      try {
        const active = await Promise.allSettled(partitions.values());
        for (const result of active) if (result.status === 'fulfilled') closePartition(result.value);
        partitions.clear();
        readyPartitions.clear();
        logic.clear();
        await Promise.all(closing);
      } finally {
        await (await browserPromise?.catch(() => undefined))?.instance.close();
      }
    },
  };
}
