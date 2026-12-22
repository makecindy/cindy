import rawPcm16kWorkletUrl from './pcm16k-worklet.js?url';

const ABSOLUTE_URL_RE = /^[a-z][a-z\d+\-.]*:/i;

export function resolveVoiceInputWorkletUrl(rawUrl: string, baseHref: string): string {
  if (ABSOLUTE_URL_RE.test(rawUrl)) return rawUrl;

  const baseUrl = new URL(baseHref);
  if (baseUrl.protocol === 'file:' && rawUrl.startsWith('/')) {
    return new URL(`.${rawUrl}`, baseUrl).toString();
  }
  return new URL(rawUrl, baseUrl).toString();
}

export function getVoiceInputWorkletUrl(): string {
  if (typeof window === 'undefined' || !window.location?.href) {
    return rawPcm16kWorkletUrl;
  }
  return resolveVoiceInputWorkletUrl(rawPcm16kWorkletUrl, window.location.href);
}
