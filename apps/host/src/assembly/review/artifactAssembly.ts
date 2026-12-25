import {
  artifactDigest, checkArtifactList, checkArtifactScope, decodeArtifactEnvelope, inlineChunkChars, managedChunkBytes, requireArtifact,
  sameArtifactScope, type ArtifactDescriptor, type ReviewArtifact, type ReviewArtifactScope,
} from '@cindy/maker-shared/review-artifact-transfer';

export function openReviewArtifactAssembly(
  scope: ReviewArtifactScope, assertCurrent: () => void, signal: AbortSignal,
  manifest: Uint8Array, confirmedDigest: string,
) {
  const bound = { ...scope };
  checkArtifactScope(bound);
  assertCurrent();
  signal.throwIfAborted();
  const header = decodeArtifactEnvelope(manifest);
  requireArtifact(header.step === 'manifest' && sameArtifactScope(bound, header.scope));
  requireArtifact(artifactDigest(manifest) === confirmedDigest);
  const items: ArtifactDescriptor[] = header.items;
  checkArtifactList(items);
  type Partial = { parts: (string | Buffer)[]; length: number };
  let staging: Partial[] | undefined = items.map(() => ({ parts: [], length: 0 }));
  const dispose = () => {
    staging = undefined;
    signal.removeEventListener('abort', dispose);
  };
  signal.addEventListener('abort', dispose, { once: true });

  function admitted<T>(peer: ReviewArtifactScope, act: (pending: Partial[]) => T) {
    requireArtifact(sameArtifactScope(bound, peer));
    try {
      assertCurrent();
      signal.throwIfAborted();
      requireArtifact(staging);
      return act(staging);
    } catch (error) {
      dispose();
      throw error;
    }
  }

  return {
    append(peer: ReviewArtifactScope, wire: Uint8Array) {
      admitted(peer, pending => {
        const frame = decodeArtifactEnvelope(wire);
        requireArtifact(frame.step === 'chunk' && sameArtifactScope(bound, frame.scope));
        const { index, offset, data } = frame;
        requireArtifact(Number.isSafeInteger(index) && index >= 0 && index < items.length && typeof data === 'string');
        const item = items[index]!;
        const inline = item.kind === 'inline';
        const stride = inline ? inlineChunkChars : managedChunkBytes;
        const entry = pending[index]!;
        requireArtifact(Number.isSafeInteger(offset) && offset >= 0 && offset < item.length &&
          offset <= entry.length && offset % stride === 0);
        const part = inline ? data as string : Buffer.from(data, 'base64');
        if (Buffer.isBuffer(part)) requireArtifact(part.toString('base64') === data);
        requireArtifact(part.length === Math.min(stride, item.length - offset) && artifactDigest(part) === frame.digest);
        if (offset < entry.length) {
          const previous = entry.parts[offset / stride];
          requireArtifact(Buffer.isBuffer(previous) && Buffer.isBuffer(part) ? previous.equals(part) : previous === part);
          return;
        }
        entry.parts.push(part);
        entry.length += part.length;
      });
    },
    finish(peer: ReviewArtifactScope): ReviewArtifact[] {
      return admitted(peer, pending => {
        const result = items.map((item, i) => {
          const { parts, length } = pending[i]!;
          requireArtifact(length === item.length);
          const content = item.kind === 'inline' ? parts.join('') : Buffer.concat(parts as Buffer[], length);
          requireArtifact(artifactDigest(content) === item.digest);
          return { ...item, content };
        });
        assertCurrent();
        dispose();
        return result;
      });
    },
    cancel(peer: ReviewArtifactScope) {
      requireArtifact(sameArtifactScope(bound, peer));
      dispose();
    },
  };
}
