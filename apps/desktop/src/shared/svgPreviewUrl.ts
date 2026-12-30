const PREVIEW_PARAM = 'svg-preview';

export function svgPreviewUrl(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${PREVIEW_PARAM}=1`;
}

export function isSvgPreviewUrl(url: string): boolean {
  return new URL(url).searchParams.has(PREVIEW_PARAM);
}
