import { createFileReadQueue } from '@cindy/device-link';
import { Directory, File, Paths } from 'expo-file-system';
import { getRandomBytes } from 'expo-crypto';
import native from '../../modules/cindy-html-preview/src/CindyHtmlPreviewModule';
import { errorText } from '@/debug/fileDiagnostics';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { assertHtmlSnapshotActive } from './htmlDirectorySnapshot';
import { HTML_SNAPSHOT_CSP } from './htmlPreviewCsp';
import type { MobileHtmlPreview } from './mobileHtmlPreview';

let sweptPreviousProcess = false;
export function sweepInterruptedSnapshots() {
  if (sweptPreviousProcess) return;
  sweptPreviousProcess = true;
  const parent = new Directory(Paths.cache, 'html-previews');
  if (!parent.exists) return;
  for (const child of parent.list()) {
    if (child instanceof Directory && /^[a-f0-9]{48}$/.test(child.name)) {
      try { child.delete(); } catch { }
    }
  }
}
interface ResourceLoader {
  prepareEntry?: boolean;
  parallelPaths?: boolean;
  load(context: {
    relative: string;
    filename: string;
    dir: Directory;
    origin: string;
    requestSignal: AbortSignal;
    pending: Set<Promise<unknown>>;
  }): Promise<{ mime: string; bytes: number; route: string }>;
  onFailure?(relative: string): void;
}

export async function startHtmlResourceServer(entry: string, signal: AbortSignal, options: ResourceLoader): Promise<MobileHtmlPreview> {
  const server = native;
  if (!server?.startOnDemand || !server.resolveRequest) throw new Error('HTML_PREVIEW_NATIVE_UNAVAILABLE');
  assertHtmlSnapshotActive(signal);
  let origin = '';
  sweepInterruptedSnapshots();
  const token = Array.from(getRandomBytes(24), (n) => n.toString(16).padStart(2, '0')).join('');
  const dir = new Directory(Paths.cache, 'html-previews', token);
  dir.create({ intermediates: true });
  let closed = false;
  let sequence = 0;
  let requestCount = 0;
  const requests = new Map<string, AbortController>();
  const pending = new Set<Promise<unknown>>();
  const materialized = new Map<string, { filename: string; mime: string }>();
  const queue = createFileReadQueue();
  const requestListener = server.addListener('resourceRequest', (event) => {
    if (event.token !== token || closed || requests.has(event.id)) return;
    const controller = new AbortController();
    requests.set(event.id, controller);
    const request = ++requestCount;
    const queuedAt = Date.now();
    const ext = /\.([a-z0-9]{1,8})$/i.exec(event.path ?? '')?.[1]?.toLowerCase() ?? '';
    const key = options.parallelPaths ? event.path ?? '' : 'preview';
    const work = queue(key, async () => {
      let destination: File | undefined;
      let accepted = false;
      let route = 'unknown';
      let bytes = 0;
      const startedAt = Date.now();
      try {
        assertHtmlSnapshotActive(controller.signal);
        const relative = event.path;
        if (!relative || /[\\:\0\r\n]/.test(relative) || relative.split('/').some((part) => !part || part.startsWith('.')))
          throw new Error('NOT_FOUND');
        const reused = materialized.get(relative);
        if (reused) {
          accepted = await server.resolveRequest!(token, event.id, reused.filename, reused.mime, 200);
          mobileDebugLog('debug', 'files', 'html resource reused', { request, ext, accepted });
          return;
        }
        const filename = String(sequence++);
        destination = new File(dir, filename);
        const resource = await options.load({ relative, filename, dir, origin, requestSignal: controller.signal, pending });
        const { mime } = resource;
        bytes = resource.bytes;
        route = resource.route;
        assertHtmlSnapshotActive(controller.signal);
        accepted = await server.resolveRequest!(token, event.id, filename, mime, 200);
        if (accepted) materialized.set(relative, { filename, mime });
        mobileDebugLog('debug', 'files', 'html resource served', {
          request, ext, route, bytes, accepted,
          waitMs: startedAt - queuedAt, ms: Date.now() - startedAt,
        });
      } catch (error) {
        const aborted = closed || controller.signal.aborted;
        const message = error instanceof Error ? error.message : '';
        const status = /NOT_FOUND|ENOENT|\[MEDIA_SOURCE_MISSING\]/.test(message) ? 404 : 502;
        mobileDebugLog(aborted ? 'debug' : 'warn', 'files', 'html resource failed', {
          request, ext, route, bytes,
          status: aborted ? 'aborted' : status,
          waitMs: startedAt - queuedAt, ms: Date.now() - startedAt,
          error: options.prepareEntry ? errorText(error) : 'preview resource unavailable',
        });
        if (!aborted) {
          options.onFailure?.(event.path ?? '');
          await server.resolveRequest!(token, event.id, '', '', status);
        }
      } finally {
        if (!accepted && destination) { try { destination.delete(); } catch {} }
      }
    }, controller.signal);
    pending.add(work);
    void work.catch(() => {}).finally(() => {
      pending.delete(work);
      requests.delete(event.id);
    });
  });
  const closedListener = server.addListener('resourceClosed', (event) => {
    if (event.token === token) requests.get(event.id)?.abort();
  });
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    closed = true;
    signal.removeEventListener('abort', abort);
    requestListener.remove();
    closedListener.remove();
    for (const request of requests.values()) request.abort();
    closing = (async () => {
      try { await server.stop(token); } finally {
        await Promise.allSettled([...pending]);
        try { dir.delete(); } catch {}
      }
    })();
    return closing;
  };
  const abort = () => { void close().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    assertHtmlSnapshotActive(signal);
    if (options.prepareEntry) {
      const filename = String(sequence++);
      const preparation = options.load({ relative: entry, filename, dir, origin, requestSignal: signal, pending });
      pending.add(preparation);
      try { materialized.set(entry, { filename, mime: (await preparation).mime }); }
      finally { pending.delete(preparation); }
    }
    assertHtmlSnapshotActive(signal);
    const url = await server.startOnDemand!(decodeURIComponent(dir.uri.replace(/^file:\/\//, '')), entry, token, HTML_SNAPSHOT_CSP);
    if (closed || signal.aborted) {
      await server.stop(token);
      throw new Error('PREVIEW_CANCELLED');
    }
    origin = new URL(url).origin;
    return { url, serverToken: token, documents: ['/' + entry.split('/').map(encodeURIComponent).join('/')], onDemand: true, close };
  } catch (error) { await close(); throw error; }
}
