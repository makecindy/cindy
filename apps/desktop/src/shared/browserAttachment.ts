export const BROWSER_ATTACHMENT_UPLOAD_PATH = '/api/attachments/upload';
export const BROWSER_ATTACHMENT_IMAGE_PATH = '/api/attachments/image';
export const BROWSER_ATTACHMENT_MAX_BYTES = 64 * 1024 ** 2;
export const BROWSER_ATTACHMENT_PREFIX = 'cindy-web-attach://';

export function browserAttachmentImageUrl(src: string, sessionId: string): string | undefined {
  const blob = /^cindy-media:\/\/blobs\/([0-9a-f]{64})\.(?:png|jpe?g|gif|webp)$/.exec(src);
  return blob ? BROWSER_ATTACHMENT_IMAGE_PATH + '?' + new URLSearchParams({ sessionId, hash: blob[1]! }) : undefined;
}

export function isBrowserAttachmentRef(value: unknown): value is `cindy-web-attach://${string}` {
  return typeof value === 'string' && value.startsWith(BROWSER_ATTACHMENT_PREFIX) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.slice(BROWSER_ATTACHMENT_PREFIX.length));
}
