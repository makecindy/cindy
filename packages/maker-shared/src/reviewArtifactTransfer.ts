import { createHash } from 'node:crypto';

export const MiB = 1024 * 1024;
export const managedChunkBytes = MiB / 4;
export const inlineChunkChars = MiB / 8;
export type ReviewArtifactScope = Readonly<{
  ownerId: string; generation: number; databaseId: string; sourceId: string; documentId: string; operationId: string;
}>;
export type ArtifactDescriptor = {
  kind: 'inline' | 'managed'; label: string; category: string | null; mimeType: string | null; length: number; digest: string;
};
export type ReviewArtifact = ArtifactDescriptor & { content: string | Buffer };
export const artifactDigest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export function requireArtifact(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid or expired review artifact transfer');
}

export function checkArtifactScope(scope: ReviewArtifactScope) {
  requireArtifact([scope.ownerId, scope.databaseId, scope.sourceId, scope.documentId, scope.operationId]
    .every(id => typeof id === 'string' && id.length > 0) && Number.isSafeInteger(scope.generation) && scope.generation >= 0);
}

export function sameArtifactScope(a: ReviewArtifactScope, b: ReviewArtifactScope) {
  return a.ownerId === b.ownerId && a.generation === b.generation && a.databaseId === b.databaseId &&
    a.sourceId === b.sourceId && a.documentId === b.documentId && a.operationId === b.operationId;
}

export function checkArtifactList(items: ArtifactDescriptor[]) {
  requireArtifact(Array.isArray(items) && items.length <= 20);
  let metadata = 0, inline = 0, managed = 0;
  for (const item of items) {
    requireArtifact(Object.keys(item).length === 6 && typeof item.digest === 'string');
    requireArtifact(typeof item.label === 'string' && (item.category === null || typeof item.category === 'string') &&
      (item.mimeType === null || typeof item.mimeType === 'string') && /^[a-f0-9]{64}$/.test(item.digest));
    requireArtifact(Number.isSafeInteger(item.length) && item.length >= 0);
    metadata += item.label.length + (item.category?.length ?? 0) + (item.mimeType?.length ?? 0);
    if (item.kind === 'inline') {
      requireArtifact(item.length <= 32 * MiB);
      inline += item.length;
    } else {
      requireArtifact(item.kind === 'managed' && item.length <= 64 * MiB);
      managed += item.length;
    }
  }
  requireArtifact(metadata <= 256 * 1024 && inline <= 64 * MiB && managed <= 128 * MiB);
}

export function encodeArtifactEnvelope(envelope: object) {
  const bytes = Buffer.from(JSON.stringify(envelope));
  requireArtifact(bytes.byteLength <= MiB);
  return bytes;
}

export function decodeArtifactEnvelope(wire: Uint8Array) {
  requireArtifact(wire.byteLength <= MiB);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(wire));
}
