import { open, realpath, stat } from 'node:fs/promises';
import {
  artifactDigest, checkArtifactList, checkArtifactScope, encodeArtifactEnvelope, inlineChunkChars, managedChunkBytes, requireArtifact,
  type ArtifactDescriptor, type ReviewArtifactScope as Scope,
} from '@cindy/maker-shared/review-artifact-transfer';
import type { ReviewRunOwner } from '../../shared/reviewRun.js';
import {
  assertReviewInlineAttachmentGranted, type authorizeReviewExplicitArtifacts,
  type ReviewArtifactAuthorizationAttachment as Attachment,
} from './reviewArtifactAuthorization.js';
import { materializeReviewArtifactSnapshots } from './reviewArtifactSnapshot.js';

export async function reviewTransferDirectory(path: string) {
  const canonical = await realpath(path);
  const info = await stat(canonical, { bigint: true });
  requireArtifact(info.isDirectory() && info.ino !== 0n);
  return { path: canonical, dev: info.dev, ino: info.ino };
}
export async function verifyReviewTransferDirectory(path: string, expected: Awaited<ReturnType<typeof reviewTransferDirectory>>) {
  const actual = await reviewTransferDirectory(path);
  requireArtifact(actual.path === expected.path && actual.dev === expected.dev && actual.ino === expected.ino);
}
type Sink<T> = {
  append(peer: Scope, wire: Uint8Array): void | Promise<void>;
  finish(peer: Scope): T | Promise<T>;
};

export async function sendConfirmedReviewArtifacts<T>(input: {
  scope: Scope; directory: Awaited<ReturnType<typeof reviewTransferDirectory>>; owner: ReviewRunOwner;
  grant: Awaited<ReturnType<typeof authorizeReviewExplicitArtifacts>>; attachments: readonly Attachment[]; signal: AbortSignal;
  assertCurrent(scope: Scope): void;
  resolveGrantedPath(scope: Scope, attachment: Attachment): Promise<string | null>;
  open(scope: Scope, wire: Uint8Array, confirmedDigest: string, signal: AbortSignal): Sink<T> | Promise<Sink<T>>;
}): Promise<T> {
  const scope = Object.freeze({ ...input.scope });
  const directory = { ...input.directory };
  const check = () => { input.signal.throwIfAborted(); input.assertCurrent(scope); };
  const recheck = async () => {
    check();
    await verifyReviewTransferDirectory(directory.path, directory);
    check();
  };
  checkArtifactScope(scope);
  check();
  requireArtifact(input.attachments.length <= 20);
  const attachments = input.attachments.map(item => ({ ...item }));
  const metadataChars = attachments.reduce((total, a) => total + [a.name, a.originalName, a.category, a.mimeType, a.path, a.url]
    .reduce((count, field) => count + (field?.length ?? 0), 0), 0);
  requireArtifact(metadataChars <= 256 * 1024);
  const paths = [...input.grant.attachmentPaths];
  requireArtifact(paths.length === attachments.length);
  const items = attachments.map((a, index): ArtifactDescriptor => {
    const path = paths[index];
    const length = path ? input.grant.pathIdentities.get(path)?.size : a.base64?.length;
    requireArtifact(length !== undefined);
    return { kind: path ? 'managed' : 'inline', label: a.originalName || a.name, category: a.category ?? null,
      mimeType: a.mimeType ?? null, length, digest: '0'.repeat(64) };
  });
  checkArtifactList(items);
  await recheck();
  const data: (string | Buffer)[] = [];
  for (const [index, attachment] of attachments.entries()) {
    const path = paths[index];
    let value: string | Buffer = attachment.base64 ?? '';
    if (path) {
      requireArtifact(await input.resolveGrantedPath(scope, attachment) === path);
      const snapshot = await materializeReviewArtifactSnapshots({ workingDir: directory.path, owner: input.owner,
        grant: { ...input.grant, paths: [path] }, openFile: async (file, flags) => {
          await recheck();
          const handle = await open(file, flags);
          try { check(); return handle; } catch (error) { await handle.close(); throw error; }
        }, consume: async read => { await recheck(); value = await read(); } });
      await snapshot.cleanup();
    } else assertReviewInlineAttachmentGranted(attachment, input.grant);
    await recheck();
    requireArtifact(value.length === items[index]!.length);
    items[index]!.digest = artifactDigest(value);
    data.push(value);
  }
  const manifest = encodeArtifactEnvelope({ scope, step: 'manifest', items });
  check();
  const lifetime = new AbortController();
  const cancelled = Promise.withResolvers<never>();
  const stop = () => { lifetime.abort(); cancelled.reject(lifetime.signal.reason); };
  input.signal.addEventListener('abort', stop, { once: true });
  try {
    const wait = <R>(request: () => R | Promise<R>) => Promise.race([cancelled.promise, Promise.resolve().then(() => {
      lifetime.signal.throwIfAborted();
      check();
      return request();
    })]);
    const sink = await wait(() => input.open(scope, manifest, artifactDigest(manifest), lifetime.signal));
    for (const [index, value] of data.entries()) {
      const stride = typeof value === 'string' ? inlineChunkChars : managedChunkBytes;
      for (let offset = 0; offset < value.length; offset += stride) {
        await wait(recheck);
        const part = value.slice(offset, offset + stride);
        await wait(() => sink.append(scope, encodeArtifactEnvelope({ scope, step: 'chunk', index, offset,
          data: typeof part === 'string' ? part : part.toString('base64'), digest: artifactDigest(part) })));
      }
    }
    await wait(recheck);
    const result = await wait(() => sink.finish(scope));
    await wait(recheck);
    check();
    return result;
  } finally {
    input.signal.removeEventListener('abort', stop);
    lifetime.abort();
  }
}
