import { MAX_TRANSPORT_MESSAGE_BYTES } from '@cindy/device-link';

export const TEXT_PREVIEW_LIMIT_MB = 10;
export const TEXT_PREVIEW_MAX_BYTES = TEXT_PREVIEW_LIMIT_MB * 1024 * 1024;

function decodePreviewText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return bytes.toString('utf8');
}

export function textFilePreviewResult(bytes: Buffer, allowFileTransfer: boolean) {
  const metadata = { size: bytes.byteLength, limitMb: TEXT_PREVIEW_LIMIT_MB };
  if (bytes.byteLength > TEXT_PREVIEW_MAX_BYTES)
    return { success: false, reason: 'oversize' as const, ...metadata };
  const result = { success: true, data: decodePreviewText(bytes), ...metadata };
  if (
    allowFileTransfer &&
    Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_TRANSPORT_MESSAGE_BYTES - 64 * 1024
  )
    return { success: true, transferRequired: true, ...metadata };
  return result;
}
