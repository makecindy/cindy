import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { createReviewEvidence, type ReviewEvidence } from '../../../../desktop/src/main/reviewer/reviewEvidence.js';
import { readReviewSubmoduleIdentity } from '../../../../desktop/src/main/reviewer/reviewSubmoduleIdentity.js';
import { readStagedIndexIdentity } from '../../../../desktop/src/main/git-review/indexIdentityReader.js';
import { readReviewData, readReviewBranchDiff } from '../../../../desktop/src/main/git-review/readCore.js';
import { runGit } from '../../../../desktop/src/main/git-review/gitRunner.js';
import { getTurnChangeSets, listTurnChangeSets } from '../../../../desktop/src/main/turn-change-set/store.js';
import { sessionCanRead } from '../../../../desktop/src/main/cindy-media/ledger.js';
import { createImageCacheStore } from '../../../../desktop/src/main/imageCacheStore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { hostBlobStore, hostChatAttachments } from '../../media-store.js';
import { assertRepositoryInsideScope, createGitReadAdmission, GIT_LOCATION_ARGS } from '../../agent/git-read-admission.js';
import { readOwnerWorktreeScope } from '../../agent/worktree-read-scope.js';
import { createGitReviewReadOperation, type GitReviewReadDeps } from '../../ipc-bindings/git-review.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { hostReviewPdf } from './pdf.js';

export function createHostReviewEvidence(deps: GitReviewReadDeps) {
  const images = createImageCacheStore(getUserDataDir);
  const git = createGitReviewReadOperation(deps, 'local-only');
  const admit = createGitReadAdmission(deps);
  function withEvidence<T>(ctx: HostIpcHandlerContext, sessionId: string,
    task: (evidence: ReviewEvidence, authorizeWorkspace: (dir: string) => void) => Promise<T>) {
    return admit(ctx, async admission => {
      const owned = await readOwnerWorktreeScope(admission.client, ctx.signal);
      admission.assertCurrent();
      if (owned.sessions.get(sessionId)?.status !== 'active') throwIpcError('NOT_FOUND', 'Active local source required');
      let selectedRoot: string | null = null;
      const authorizeWorkspace = (dir: string) => {
        admission.assertCurrent();
        if (!path.isAbsolute(dir)) throwIpcError('INVALID_PARAMS', 'Selected review workspace must be an absolute path');
        selectedRoot = path.resolve(dir);
      };
      const extraRoots = () => (selectedRoot ? [selectedRoot] : undefined);
      const scopeFor = () => (selectedRoot ? { ...owned, roots: [...new Set([...owned.roots, selectedRoot])] } : owned);
      const readDb = () => { admission.assertCurrent(); return admission.client.client; };
      const checkSession = (id: string) => {
        admission.assertCurrent();
        if (id !== sessionId) throwIpcError('PERMISSION_DENIED', 'Review source changed');
      };
      const profile = getUserDataDir();
      const managedFile = async (file: { absPath: string; mimeType: string }) => {
        const expectedRealPath = path.join(await realpath(profile), path.relative(profile, file.absPath));
        admission.assertCurrent();
        return { ...file, expectedRealPath };
      };
      const authorizeRepository = async (root: string) => {
        admission.assertCurrent();
        await assertRepositoryInsideScope(scopeFor(), root, async dir => (await runGit(GIT_LOCATION_ARGS, { cwd: dir })).stdout);
        admission.assertCurrent();
      };
      const identity = <R>(root: string, read: () => Promise<R>) => git(ctx, 'git', () => ({ sessionId }), async () => {
        await authorizeRepository(root);
        return read();
      }, undefined, extraRoots());
      return task(createReviewEvidence({
        readDb(id) { checkSession(id); return readDb().drizzle; },
        collectSessionImageUrls: content => images.collectSessionImageUrls(content),
        collectCindyMediaUrls: content => hostChatAttachments.collectCindyMediaUrls(content),
        resolveImageCacheUrl(url) {
          admission.assertCurrent();
          if (!images.toSessionImageCacheKey(url) || decodeURIComponent(new URL(url).hostname) !== sessionId) {
            throwIpcError('PERMISSION_DENIED', 'Review image belongs to a different task');
          }
          return managedFile(images.resolveSafe(url));
        },
        async resolveCindyMediaUrl(url) {
          const parsed = hostBlobStore.parseBlobUrl(url);
          if (!parsed || !await sessionCanRead(parsed.hash, sessionId, readDb().drizzle)) {
            throwIpcError('PERMISSION_DENIED', 'Review media has no source-task grant');
          }
          admission.assertCurrent();
          return managedFile(hostBlobStore.resolveSafe(url));
        },
        readReviewData(id) {
          checkSession(id);
          return git(ctx, 'git', () => ({ sessionId: id }), (_source, ports) => readReviewData(id, {}, ports), undefined, extraRoots());
        },
        readReviewBranchDiff(id, baseRef) {
          checkSession(id);
          return git(ctx, 'git', () => ({ sessionId: id }), (_source, ports) => readReviewBranchDiff(id, baseRef, {}, ports), undefined, extraRoots());
        },
        readStagedIndexIdentity: (root, paths, limits) => identity(root, () => readStagedIndexIdentity(root, paths, limits)),
        readSubmoduleIdentity: (root, paths, limits) => identity(root, () => readReviewSubmoduleIdentity(root, paths, limits, authorizeRepository)),
        listTurnChangeSets(id) { checkSession(id); return listTurnChangeSets(id, readDb); },
        getTurnChangeSets(id, ids) { checkSession(id); return getTurnChangeSets(id, ids, readDb); },
        extractPdfText: (read, maxChars, options) => hostReviewPdf.extractor(ctx.signal, admission.assertCurrent)(async signal => {
          admission.assertCurrent();
          const snapshot = await read(signal);
          admission.assertCurrent();
          return snapshot;
        }, maxChars, options),
      }), authorizeWorkspace);
    });
  }
  return { withEvidence };
}
