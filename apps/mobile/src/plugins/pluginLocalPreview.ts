import { File } from 'expo-file-system';
import { pluginPreviewQueryTarget, PLUGIN_PREVIEW_QUERY_SCRIPT } from './pluginPreviewQueries';
import { createPreviewTransfer, type PreviewReader } from './pluginPreviewTransfer';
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
}

export async function preparePluginLocalPreview(
  source: string, read: PreviewReader, signal: AbortSignal, options?: PreviewOptions,
): Promise<MobileHtmlPreview> {
  const remote = new URL(source);
  const entry = decodeURIComponent(remote.pathname.slice(1)) + (remote.pathname.endsWith('/') ? 'index.html' : '');
  const transfer = createPreviewTransfer(read, options);
  let loaded = 0;
  let lastProgress = -Infinity;
  const progress = (count: number) => {
    loaded += count;
    const now = Date.now();
    if (signal.aborted || now - lastProgress < 150) return;
    lastProgress = now;
    options?.onProgress?.({ name: '', loaded, total: 0, bytesPerSecond: null });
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
      const { mime, bytes, route } = await transfer(url, requestSignal, progress);
      const destination = new File(dir, filename);
      destination.create();
      if (/^(text\/|application\/(javascript|json))/.test(mime)) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(remote.origin).join(origin);
        destination.writeSync(mime === 'text/html' ? withSnapshotHtmlCsp(PLUGIN_PREVIEW_QUERY_SCRIPT + text) : text);
      } else destination.writeSync(bytes);
      return { mime, bytes: bytes.length, route };
    },
  });
  const poster = remote.searchParams.get('cindyView') === 'immersive' && remote.searchParams.get('cindyPoster');
  if (options?.onPoster && poster && /^[a-z0-9_-]+\.(?:webp|png|jpe?g)$/i.test(poster)) {
    const posterController = new AbortController();
    const close = preview.close;
    preview.close = () => { posterController.abort(); return close(); };
    const loading = transfer(new URL(poster, remote).href, posterController.signal, progress, 300 * 1024).then(({ bytes, mime }) => {
      if (signal.aborted || posterController.signal.aborted || !/^image\/(?:jpeg|png|webp)$/.test(mime)) return;
      let binary = '';
      for (let i = 0; i < bytes.length; i += 4096) binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
      options.onPoster?.('data:' + mime + ';base64,' + btoa(binary));
    }).catch(() => {});
    if (options.waitForPoster) await loading;
  }
  return preview;
}
