const COVER_PARAM = 'video-cover';

export function videoCoverUrl(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${COVER_PARAM}=1`;
}

export function isVideoCoverUrl(url: string): boolean {
  return new URL(url).searchParams.has(COVER_PARAM);
}
