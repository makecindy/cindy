import type { WebviewTag } from 'electron';

interface GuestAudio {
  visibleHosts: number;
  mutedBefore?: boolean;
}

const audioByGuest = new WeakMap<WebviewTag, GuestAudio>();

function retryOnReady(event: Event): void {
  const webview = event.currentTarget as WebviewTag;
  const audio = audioByGuest.get(webview);
  if (audio) syncAudio(webview, audio);
}

function syncAudio(webview: WebviewTag, audio: GuestAudio): void {
  try {
    if (audio.visibleHosts === 0 && audio.mutedBefore === undefined) {
      const muted = webview.isAudioMuted();
      webview.setAudioMuted(true);
      audio.mutedBefore = muted;
    } else if (audio.visibleHosts > 0 && audio.mutedBefore !== undefined) {
      webview.setAudioMuted(audio.mutedBefore);
      audio.mutedBefore = undefined;
    }
    webview.removeEventListener('dom-ready', retryOnReady);
  } catch {
    webview.addEventListener('dom-ready', retryOnReady);
  }
}

export function observeBrowserAudio(webview: WebviewTag, visible: boolean): () => void {
  const audio = audioByGuest.get(webview) ?? { visibleHosts: 0 };
  audioByGuest.set(webview, audio);
  if (visible) audio.visibleHosts++;
  syncAudio(webview, audio);
  return () => {
    if (!visible || audioByGuest.get(webview) !== audio) return;
    audio.visibleHosts--;
    syncAudio(webview, audio);
  };
}

export function releaseBrowserAudio(webview: WebviewTag): void {
  webview.removeEventListener('dom-ready', retryOnReady);
  audioByGuest.delete(webview);
}
