import { File } from 'expo-file-system';
import { pluginPreviewQueryTarget, PLUGIN_PREVIEW_QUERY_SCRIPT } from './pluginPreviewQueries';
import { createPreviewTransfer, type PreviewBytes, type PreviewReader } from './pluginPreviewTransfer';
import { createTransferProgressMeter } from '@/session/transferProgress';
import { startHtmlResourceServer } from '@/session/htmlResourceServer';
import { withSnapshotHtmlCsp } from '@/session/htmlPreviewCsp';
import type { HtmlPreviewProgress, MobileHtmlPreview } from '@/session/mobileHtmlPreview';

interface PreviewOptions {
  deviceId: string;
  pluginId: string;
  onProgress?(progress: HtmlPreviewProgress): void;
  onFailure?(filename: string, entry: boolean): void;
  onPoster?(uri: string): void;
  waitForPoster?: boolean;
  keepTrying?: boolean;
}

export async function preparePluginLocalPreview(
  source: string, read: PreviewReader, signal: AbortSignal, options?: PreviewOptions,
): Promise<MobileHtmlPreview> {
  const remote = new URL(source);
  const entry = decodeURIComponent(remote.pathname.slice(1)) + (remote.pathname.endsWith('/') ? 'index.html' : '');
  const transfer = createPreviewTransfer(read, options);
  const packageBytes = Number(remote.searchParams.get('cindyBytes'));
  const announced = Number.isSafeInteger(packageBytes) && packageBytes > 0 ? packageBytes : 0;
  const measure = createTransferProgressMeter(10_000);
  let received = 0;
  let transferred = 0;
  let cached = 0;
  let expected = 0;
  let requested = 0;
  let active = 0;
  let lastProgress = -Infinity;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const cancelPending = () => {
    clearTimeout(pending);
    pending = undefined;
  };
  const publish = () => {
    cancelPending();
    if (signal.aborted) return;
    lastProgress = Date.now();
    const loaded = received + cached;
    const { bytesPerSecond } = measure(transferred, 0);
    options?.onProgress?.({ name: '', loaded, total: announced && Math.max(announced, expected, loaded), bytesPerSecond,
      download: { received: transferred, total: requested, active } });
  };
  signal.addEventListener('abort', cancelPending, { once: true });
  const progress = (part: PreviewBytes) => {
    received += part.received ?? 0;
    transferred += part.transferred ?? 0;
    cached += part.cached ?? 0;
    expected += part.expected ?? 0;
    requested += part.size ?? 0;
    if (signal.aborted) return;
    const wait = 150 - (Date.now() - lastProgress);
    if (wait <= 0) publish();
    else pending ??= setTimeout(publish, wait);
  };
  const preview = await startHtmlResourceServer(entry, signal, {
    parallelPaths: true,
    onFailure(relative) {
      if (relative === entry || /\.(?:m?js|wasm)$/i.test(relative)) {
        options?.onFailure?.(relative.split('/').pop()!.slice(0, 96), relative === entry);
      }
    },
    async load({ relative, filename, dir, origin, requestSignal }) {
      const url = pluginPreviewQueryTarget(relative, remote.origin) ??
        (relative === entry ? remote.href : new URL('/' + relative.split('/').map(encodeURIComponent).join('/'), remote.origin).href);
      active += 1;
      progress({});
      const { mime, bytes, route } = await transfer(url, requestSignal, progress).finally(() => {
        active -= 1;
        progress({});
      });
      const destination = new File(dir, filename);
      destination.create();
      if (/^(text\/|application\/(javascript|json))/.test(mime)) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(remote.origin).join(origin);
        destination.writeSync(mime === 'text/html' ? withSnapshotHtmlCsp(PLUGIN_PREVIEW_QUERY_SCRIPT + text) : text);
      } else destination.writeSync(bytes);
      return { mime, bytes: bytes.length, route };
    },
  });
  const closePreview = preview.close;
  preview.close = () => { cancelPending(); return closePreview(); };
  const poster = remote.searchParams.get('cindyView') === 'immersive' && remote.searchParams.get('cindyPoster');
  if (options?.onPoster && poster && /^[a-z0-9_-]+\.(?:webp|png|jpe?g)$/i.test(poster)) {
    const posterController = new AbortController();
    signal.addEventListener('abort', () => posterController.abort(), { once: true });
    const close = preview.close;
    preview.close = () => { posterController.abort(); return close(); };
    const loading = transfer(new URL(poster, remote).href, posterController.signal, progress, 300 * 1024, false).then(({ bytes, mime }) => {
      if (signal.aborted || posterController.signal.aborted || !/^image\/(?:jpeg|png|webp)$/.test(mime)) return;
      let binary = '';
      for (let i = 0; i < bytes.length; i += 4096) binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
      options.onPoster?.('data:' + mime + ';base64,' + btoa(binary));
    }).catch(() => {});
    if (options.waitForPoster) await loading;
  }
  return preview;
}
