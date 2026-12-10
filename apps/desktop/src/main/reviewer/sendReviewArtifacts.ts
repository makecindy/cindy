import { open, readFile, realpath, stat } from 'node:fs/promises';
import {
  artifactDigest, checkArtifactList, checkArtifactScope, encodeArtifactEnvelope, inlineChunkChars, managedChunkBytes, requireArtifact,
  type ArtifactDescriptor, type ReviewArtifactScope as Scope,
} from '@cindy/maker-shared/review-artifact-transfer';
import type { ReviewRunOwner } from '../../shared/reviewRun.js';
import {
  assertReviewExplicitPathGranted, assertReviewInlineAttachmentGranted,
  type ReviewArtifactAuthorizationAttachment as Attachment, type ReviewExplicitArtifactGrant,
} from './reviewArtifactAuthorization.js';
import { materializeReviewArtifactSnapshots } from './reviewArtifactSnapshot.js';

export async function reviewTransferDirectory(path: string) {
  const canonical = await realpath(path);
  const info = await stat(canonical, { bigint: true });
  requireArtifact(info.isDirectory() && info.ino > 0n);
  return { path: canonical, dev: info.dev, ino: info.ino };
}
type Sink<T> = {
  append(peer: Scope, wire: Uint8Array): void | Promise<void>;
  finish(peer: Scope): T | Promise<T>;
  cancel(peer: Scope): void | Promise<void>;
};

export async function sendConfirmedReviewArtifacts<T>(input: {
  scope: Scope; directory: Awaited<ReturnType<typeof reviewTransferDirectory>>; owner: ReviewRunOwner;
  grant: ReviewExplicitArtifactGrant; attachments: readonly Attachment[]; signal: AbortSignal;
  assertCurrent(scope: Scope): void;
  resolveGrantedPath(scope: Scope, attachment: Attachment): Promise<string>;
  open(scope: Scope, wire: Uint8Array, confirmedDigest: string, signal: AbortSignal): Sink<T> | Promise<Sink<T>>;
}): Promise<T> {
  const scope = Object.freeze({ ...input.scope });
  const directory = { ...input.directory };
  const check = () => { input.signal.throwIfAborted(); input.assertCurrent(scope); };
  const recheck = async () => {
    check();
    const actual = await reviewTransferDirectory(directory.path);
    requireArtifact(actual.path === directory.path && actual.dev === directory.dev && actual.ino === directory.ino);
    check();
  };
  checkArtifactScope(scope);
  check();
  requireArtifact(input.attachments.length <= 20);
  const attachments = input.attachments.map(item => ({ ...item }));
  const metadataChars = attachments.reduce((total, a) => total + [a.name, a.originalName, a.category, a.mimeType, a.path, a.url]
    .reduce((count, field) => count + (field?.length ?? 0), 0), 0);
  requireArtifact(metadataChars <= 256 * 1024);
  const paths: (string | undefined)[] = [];
  const items: ArtifactDescriptor[] = [];
  for (const attachment of attachments) {
    await recheck();
    const path = attachment.url || attachment.path ? await input.resolveGrantedPath(scope, attachment) : undefined;
    check();
    if (attachment.url || attachment.path) requireArtifact(path);
    if (path) assertReviewExplicitPathGranted(path, input.grant);
    const length = path ? input.grant.pathIdentities.get(path)?.size : attachment.base64?.length;
    requireArtifact(length !== undefined);
    items.push({ kind: path ? 'managed' : 'inline', label: attachment.originalName || attachment.name,
      category: attachment.category ?? null, mimeType: attachment.mimeType ?? null, length, digest: '0'.repeat(64) });
    paths.push(path);
  }
  checkArtifactList(items);
  await recheck();
  const data: (string | Buffer)[] = [];
  for (const [index, attachment] of attachments.entries()) {
    const path = paths[index];
    let value: string | Buffer = attachment.base64 ?? '';
    if (path) {
      const snapshot = await materializeReviewArtifactSnapshots({ workingDir: directory.path, owner: input.owner,
        grant: { ...input.grant, paths: [path] }, openFile: async (file, flags) => {
          await recheck();
          const handle = await open(file, flags);
          try { check(); return handle; } catch (error) { await handle.close(); throw error; }
        } });
      try {
        await recheck();
        const file = snapshot.grant.snapshotPaths?.get(path);
        requireArtifact(file);
        value = await readFile(file);
      } finally {
        await snapshot.cleanup();
      }
    } else assertReviewInlineAttachmentGranted(attachment, input.grant);
    await recheck();
    requireArtifact(value.length === items[index]!.length);
    items[index]!.digest = artifactDigest(value);
    data.push(value);
  }
  const manifest = encodeArtifactEnvelope({ scope, step: 'manifest', items });
  check();
  const sink = await input.open(scope, manifest, artifactDigest(manifest), input.signal);
  try {
    for (const [index, value] of data.entries()) {
      const stride = typeof value === 'string' ? inlineChunkChars : managedChunkBytes;
      for (let offset = 0; offset < value.length; offset += stride) {
        await recheck();
        check();
        const part = value.slice(offset, offset + stride);
        await sink.append(scope, encodeArtifactEnvelope({ scope, step: 'chunk', index, offset,
          data: typeof part === 'string' ? part : part.toString('base64'), digest: artifactDigest(part) }));
      }
    }
    await recheck();
    check();
    return await sink.finish(scope);
  } catch (error) {
    await sink.cancel(scope);
    throw error;
  }
}
