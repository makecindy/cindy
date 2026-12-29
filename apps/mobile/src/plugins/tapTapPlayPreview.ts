import type { HtmlPreviewProgress } from '@/session/mobileHtmlPreview';
import { createPreviewTransfer, type PreviewReader } from './pluginPreviewTransfer';

const playerUrl = 'https://play.taptap.com/create/app-preview-v1.json';
const marker = '__STUDIO_CONFIG__';
const baseUrl = 'http://127.0.0.1:1/?noguide=1&nosplash=1';

export function isPlayPreview(pluginId: string, source: string) {
  const remote = new URL(source);
  return ['taptap-play', '_root__taptap-play'].includes(pluginId) && remote.protocol === 'http:' && remote.hostname === '127.0.0.1'
    && remote.pathname === '/_m/index.html' && remote.searchParams.get('cindyView') === 'immersive';
}

async function fetchPlayer(signal: AbortSignal) {
  const response = await fetch(playerUrl, { credentials: 'omit', redirect: 'error', signal });
  if (!response.ok || response.url !== playerUrl || Number(response.headers.get('content-length')) > 8 * 1024 * 1024) throw new Error('PREVIEW_UNAVAILABLE');
  const { version, feed } = await response.json();
  if (version !== 1 || typeof feed !== 'string' || feed.length > 8 * 1024 * 1024 || !feed.includes('<head>') ||
      feed.indexOf(marker) < 0 || feed.indexOf(marker) !== feed.lastIndexOf(marker)) throw new Error('INVALID_PLAYER');
  return feed;
}

export async function preparePlayShell(source: string, read: PreviewReader, signal: AbortSignal, lang?: string) {
  const remote = new URL(source);
  const transfer = createPreviewTransfer(read);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal.aborted) return;
  signal.addEventListener('abort', cancel);
  const timer = setTimeout(cancel, 8000);
  try {
    const readJson = (path: string) => transfer(new URL(path, remote).href, controller.signal, undefined, 256 * 1024)
      .then(({ bytes }) => JSON.parse(new TextDecoder().decode(bytes))).catch(() => null);
    const locale = lang?.startsWith('zh-Hans') ? 'zh-CN' : lang?.startsWith('zh-Hant') ? 'zh-TW' : lang;
    const [feed, game, translation] = await Promise.all([
      fetchPlayer(controller.signal),
      readJson('game.json'),
      locale && /^[a-z]{2}(-[A-Z]{2})?$/.test(locale) ? readJson('locales/' + locale + '.json') : null,
    ]);
    if (controller.signal.aborted) return;
    const meta: Record<string, unknown> = {};
    for (const key of ['author', 'creator', 'category', 'devModel', 'poster', 'mark', 'orientation', 'ai', 'takeover',
      'keepRail', 'compactInfo', 'quietTakeover', 'demo', 'inputs']) meta[key] = game?.[key];
    for (const key of ['title', 'desc', 'hint', 'tags', 'howto']) meta[key] = translation?._meta?.[key] ?? game?.[key];
    meta.title ||= remote.searchParams.get('cindyTitle');
    return { feed, meta };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export function playSource(shell: NonNullable<Awaited<ReturnType<typeof preparePlayShell>>>, entry: string,
  labels: { close: string; reload: string; minimize?: string }, lang?: string, cover?: string) {
  const target = new URL(entry);
  if (target.hostname !== '127.0.0.1' || !target.port || target.protocol !== 'http:' || target.origin === new URL(baseUrl).origin ||
      !/^\/__cindy\/[a-f0-9]{48}$/.test(target.pathname)) return;
  const config = JSON.stringify({ entry, meta: shell.meta, labels, lang, cover }).replace(/</g, '\\u003c');
  const csp = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; frame-src " +
    target.origin + "; base-uri 'none'; form-action 'none'; object-src 'none'; webrtc 'block'";
  const policy = '<meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="' + csp + '">';
  const html = shell.feed.replace('<head>', () => '<head>' + policy).replace(marker, () => config);
  return { html, baseUrl };
}

export function playCoveredScript(covered: boolean) {
  return `window.__feed?.setNativeCovered?.(${covered}); true;`;
}

export function playProgressScript({ bytesPerSecond, download }: HtmlPreviewProgress) {
  return `window.xdLocalEdition?.remoteFiles?.progress?.(${JSON.stringify({ ...download, bytesPerSecond })}); true;`;
}

export function allowPlayNavigation(request: { url: string; isTopFrame?: boolean }, shellUrl: string, entry: string | undefined,
  os: string) {
  if (request.url === 'about:blank' || request.url === shellUrl) return true;
  if (!entry || !request.url.startsWith(new URL(entry).origin + '/')) return false;
  return os === 'android' || !request.isTopFrame;
}
