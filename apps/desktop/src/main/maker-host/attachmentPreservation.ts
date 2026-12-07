import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';

export function attachmentMimeType(bytes: Buffer, declaredMime: string): string {
  return sniffMediaMime(bytes.subarray(0, 64 * 1024), declaredMime)
    ?? (bytes.subarray(0, 5).toString() === '%PDF-' ? 'application/pdf' : 'application/octet-stream');
}

export interface PreserveAttachment {
  (bytes: Buffer, mimeType: string, index: number): Promise<string>;
  find?(hash: string, mimeType: string): Promise<string | null>;
}
export type PreserveAttachmentBatch = <T>(
  signal: AbortSignal,
  operation: (preserve: PreserveAttachment) => Promise<T | null>,
) => Promise<T | null>;

const hosted = new Map<string, PreserveAttachmentBatch>();
export function bindHostedAttachmentPreservation(sessionId: string, batch: PreserveAttachmentBatch): () => void {
  hosted.set(sessionId, batch);
  return () => { if (hosted.get(sessionId) === batch) hosted.delete(sessionId); };
}
export function hostedAttachmentPreservation(sessionId: string): PreserveAttachmentBatch | undefined {
  return hosted.get(sessionId);
}
