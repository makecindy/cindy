import { randomUUID } from 'node:crypto';
import { chromium, type Browser, type JSHandle } from 'playwright-core';
import {
  FILE_PEER_CHANNEL, FILE_PEER_MAX_CONNECTIONS, FILE_PEER_RUNTIME_SOURCE, FILE_PEER_VERSION,
  parseFilePeerRequest, type createFilePeerRuntime, type DesktopIceServer, type PeerAttachment,
} from '@cindy/device-link';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES } from '@cindy/plugin-protocol';
import { createPeerAttachmentStore } from '../../../desktop/src/main/device-link/peerAttachmentStoreCore.js';

const transferIdleMs = 60_000;
const ticketLifetimeMs = 15 * 60_000;
type BrowserRuntime = ReturnType<typeof createFilePeerRuntime>;
type Lease = {
  peer: string;
  valid(): boolean;
  visible(): boolean;
  timer: ReturnType<typeof setTimeout>;
  begun?: boolean;
  ticket?: string;
};
const denied = (): never => { throw new Error('FILE_PEER_DENIED'); };

/** One trusted blank browser context per Host, created only for a package upload.
 * Only the attachment RPC is bridged to Node. No package code enters this page. */
export function createHostPackageFilePeer(options: {
  executablePath?: string;
  iceServers: () => Promise<DesktopIceServer[]>;
  capture(peer: string): () => boolean;
  captureReceipt(peer: string): () => boolean;
  captureOwner: Parameters<typeof createPeerAttachmentStore>[0];
}) {
  const inbox = createPeerAttachmentStore(options.captureOwner, { completedLifetimeMs: ticketLifetimeMs });
  const active = new Map<string, Lease>();
  const uploads = new Map<string, { peer: string; visible(): boolean; expires: number }>();
  const pending = new Set<Promise<unknown>>();
  let launch: Promise<{ instance: Browser; bridge: JSHandle<BrowserRuntime> }> | undefined;

  function touch(id: string, lease: Lease) {
    if (active.get(id) !== lease || !lease.valid()) return denied();
    lease.timer.refresh();
  }
  function track<T>(task: Promise<T>): Promise<T> {
    pending.add(task);
    void task.then(() => pending.delete(task), () => pending.delete(task));
    return task;
  }
  function stopTransport(id: string, notifyBrowser = true) {
    const lease = active.get(id);
    if (!lease) return;
    active.delete(id);
    clearTimeout(lease.timer);
    const retiring = launch;
    if (!active.size) {
      launch = undefined;
      if (retiring) track(retiring.then(({ instance }) => instance.close()));
    } else if (notifyBrowser && retiring) {
      track(retiring.then(({ bridge }) => bridge.evaluate((value, id) => value.close(id), id)));
    }
  }
  function stop(peer?: string) {
    for (const [id, lease] of active) {
      if (peer === undefined || lease.peer === peer) stopTransport(id);
    }
    for (const [ticket, upload] of uploads) {
      if ((peer === undefined || upload.peer === peer) && !upload.visible()) uploads.delete(ticket);
    }
  }
  async function attachment(lease: Lease, id: string, value: unknown) {
    const request = parseFilePeerRequest(value);
    if (request.action !== 'attachment' || request.connection !== id) return denied();
    const block = request.request;
    if (block.op === 'begin') {
      if (lease.begun || !Number.isSafeInteger(block.size) ||
          Number(block.size) < 1 || Number(block.size) > PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES)
        return denied();
      lease.begun = true;
    } else if (!lease.ticket || block.ticket !== lease.ticket) {
      return denied();
    }
    const assertAccess = () => touch(id, lease);
    assertAccess();
    // Completed tickets survive link loss, but an owner change or revocation ends their grant.
    const result = await inbox.handlePeerAttachment(lease.peer, block, assertAccess);
    if ('ticket' in result) lease.ticket = result.ticket;
    if (block.op === 'finish' && lease.ticket) {
      const now = Date.now();
      for (const [ticket, upload] of uploads) {
        if (now >= upload.expires || !upload.visible()) uploads.delete(ticket);
      }
      uploads.set(lease.ticket, { peer: lease.peer, visible: lease.visible, expires: now + ticketLifetimeMs });
    }
    if (block.op === 'cancel' && typeof block.ticket === 'string') uploads.delete(block.ticket);
    return result;
  }
  function browser() {
    if (launch) return launch;
    const pending = (async () => {
      const instance = await chromium.launch({
        headless: true, chromiumSandbox: true, executablePath: options.executablePath, timeout: 10_000,
      });
      try {
        const context = await instance.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
        const page = await context.newPage();
        await page.route('**/*', route => route.abort());
        await page.exposeBinding('cindyReceivePackage', async ({ frame }, id: unknown, raw: unknown, binary: unknown) => {
          if (frame !== page.mainFrame() || frame.url() !== 'about:blank' ||
              typeof id !== 'string' || typeof raw !== 'string' || raw.length > 1_420_000 || binary !== undefined)
            return denied();
          const lease = active.get(id);
          if (!lease) return denied();
          const payload = JSON.parse(raw);
          if (payload?.channel !== FILE_PEER_CHANNEL || !Array.isArray(payload.args) || payload.args.length !== 1)
            return denied();
          try {
            return JSON.stringify({ ok: true, result: await track(attachment(lease, id, payload.args[0])) });
          } catch {
            return JSON.stringify({ ok: false });
          }
        });
        await page.exposeBinding('cindyClosePackage', ({ frame }, id: unknown) => {
          if (frame === page.mainFrame() && typeof id === 'string') stopTransport(id, false);
        });
        await page.addScriptTag({ content: FILE_PEER_RUNTIME_SOURCE });
        const bridge: JSHandle<BrowserRuntime> = await page.evaluateHandle(`
          CindyFilePeerRuntime.createFilePeerRuntime({
            read: () => Promise.reject(new Error('FILE_PEER_DENIED')),
            write: () => Promise.reject(new Error('FILE_PEER_DENIED')),
            invoke: globalThis.cindyReceivePackage,
            closed: globalThis.cindyClosePackage,
          })
        `);
        instance.once('disconnected', () => {
          if (launch === pending) stop();
        });
        return { instance, bridge };
      } catch (error) {
        await instance.close().catch(() => {});
        throw error;
      }
    })();
    launch = pending;
    return pending;
  }

  return {
    async request(peer: string, raw: unknown) {
      const request = parseFilePeerRequest(raw);
      const valid = options.capture(peer);
      if (!valid()) return denied();
      if (request.action === 'caps') return {
        version: FILE_PEER_VERSION, streaming: true, pluginPackages: true,
        maxBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, idleMs: transferIdleMs,
      };
      if (request.action === 'offer' && request.purpose === 'plugin-package') {
        // No signalling or Chromium cost for ordinary file reads or unrelated calls.
        if (active.size >= FILE_PEER_MAX_CONNECTIONS ||
            [...active.values()].some(lease => lease.peer === peer)) return denied();
        const connection = randomUUID();
        const timer = setTimeout(() => stopTransport(connection), transferIdleMs);
        timer.unref();
        const lease = { peer, valid, visible: options.captureReceipt(peer), timer };
        active.set(connection, lease);
        try {
          const [{ bridge }, servers] = await Promise.all([browser(), options.iceServers()]);
          touch(connection, lease);
          const sdp = await bridge.evaluate((value, input) => value.accept(input.connection, input.servers, input.sdp),
            { connection, servers, sdp: request.sdp });
          touch(connection, lease);
          return { connection, sdp };
        } catch {
          stopTransport(connection);
          return denied();
        }
      }
      if (request.action === 'close' && active.get(request.connection)?.peer === peer) {
        stopTransport(request.connection);
        return { ok: true };
      }
      return denied();
    },
    async take(peer: string, ref: PeerAttachment, destination: string, check: () => void) {
      const issued = uploads.get(ref.ticket);
      if (!issued || issued.peer !== peer || !issued.visible() || Date.now() >= issued.expires) return denied();
      await inbox.takePeerAttachment(peer, ref, destination, () => {
        check();
        if (!issued.visible()) denied();
      });
      uploads.delete(ref.ticket);
    },
    stop,
    async drain() { await Promise.allSettled(pending); },
  };
}
