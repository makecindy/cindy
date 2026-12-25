import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { UserMessage } from '@cindy/maker-core';
import { requireArtifact, type ReviewArtifact } from '@cindy/maker-shared/review-artifact-transfer';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import type { PreparedReviewRun, PreparedReviewLaunch } from '../../../../desktop/src/main/maker-ipc/reviewStartHandler.js';
import { withSessionReviewWorkspace } from '../../../../desktop/src/main/git-review/scopeResolverCore.js';
import { listSessionTouchedDirsLive } from '../../../../desktop/src/main/git-context/sessionDirResolver.js';
import { reviewInlineAttachmentGrantKey } from '../../../../desktop/src/main/reviewer/reviewArtifactAuthorization.js';
import { loadAdditionalReviewRepositories, additionalReviewRepositoriesAreCurrent, resolveReviewRepoRoot } from '../../../../desktop/src/main/reviewer/reviewAdditionalRepositories.js';
import { prepareReviewEvidence, verifyReviewSource } from '../../../../desktop/src/main/reviewer/reviewPreparationCore.js';
import { fingerprintReviewArtifacts } from '../../../../desktop/src/main/reviewer/reviewArtifactFingerprint.js';
import { reviewChangeSetContentPaths } from '../../../../desktop/src/main/reviewer/reviewEvidenceSafety.js';
import type { ReviewEvidence, ReviewAttachmentInput } from '../../../../desktop/src/main/reviewer/reviewEvidence.js';
import { reviewSourceIdentityMatches } from '../../../../desktop/src/main/reviewer/reviewSourceIdentity.js';
import { buildReviewInputSummary } from '../../../../desktop/src/main/reviewer/reviewFollowUp.js';
import { buildReviewPrompt } from '../../../../desktop/src/main/reviewer/reviewPrompt.js';
import { createMainI18n } from '../../../../desktop/src/main/i18n.js';
import { createHostAttachments } from '../../attachments.js';
import type { PrivateReviewAction, PrivateReviewPorts } from '../../agent/private-review-run.js';

export async function readReviewSource(id: string) {
  const [row] = await getDbClient().drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
  requireArtifact(row?.status === 'active' && row.workingDir && !row.agentDeviceId && !row.remoteHostId && row.source !== 'review');
  return row;
}

export async function prepareHostReview(sourceId: string, child: string, focus: string | undefined, files: ReviewArtifact[],
  reader: ReviewEvidence, ports: PrivateReviewPorts, check: () => void, window: (method: string, payload?: unknown) => Promise<unknown>,
  basis: PrivateReviewAction['basis'], authorizeWorkspace?: (dir: string) => void): Promise<PreparedReviewRun> {
  check();
  const source = await readReviewSource(sourceId);
  const active = async () => {
    const row = await readReviewSource(sourceId);
    return !!ports.currentSession(sourceId)?.isTurnRunning() || (row.activeTurnStartedAt ?? 0) > (row.lastTurnEndedAt ?? 0);
  };
  requireArtifact(!await active());
  const attachments: ReviewAttachmentInput[] = files.map(file => ({ name: file.label,
    category: file.category as ReviewAttachmentInput['category'], mimeType: file.mimeType ?? undefined,
    base64: typeof file.content === 'string' ? file.content : file.content.toString('base64') }));
  const inWorkspace = <T>(dir: string, run: () => Promise<T>) => withSessionReviewWorkspace(sourceId, dir, run);
  const prepared = await prepareReviewEvidence({ sourceSessionId: sourceId, workingDir: source.workingDir!, focus, attachments,
    confirmedInlineKeys: new Set(attachments.map(reviewInlineAttachmentGrantKey)), deviceLinkInvoke: false, releaseInputAttachments: null }, {
    owner: ports.processOwner, evidence: reader, inReviewWorkspace: inWorkspace, resolveRepoRoot: resolveReviewRepoRoot,
    listTouchedDirs: listSessionTouchedDirsLive, selectWorkspace: async () => {
      const selected = await window('workspace');
      if (selected == null) return null;
      requireArtifact(typeof selected === 'string' && path.isAbsolute(selected));
      authorizeWorkspace?.(path.resolve(selected));
      return selected;
    },
    confirmArtifacts: async items => (await window('confirm', items)) === true,
    loadAdditionalRepositories: args => loadAdditionalReviewRepositories({ ...args, evidence: reader, warn: ports.warn }),
  });
  const { workingDir, evidence, additionalRepositories, skippedRepositories, uncheckedTaskDirs, historyCaptureIncomplete } = prepared;
  const attachmentStore = createHostAttachments({ getOwner: getCurrentDbClientSnapshot, assertCurrent: check });
  const cleanup = async () => { try { await prepared.cleanup?.(); } finally { await attachmentStore.closeSession(child); } };
  try {
    check();
    const built = buildReviewPrompt({ ...evidence, focus: evidence.focusPath ?? focus, historyCaptureIncomplete, additionalRepositories,
      skippedRepositories, uncheckedTaskDirs, primaryRoot: prepared.primaryRepoRoot ?? workingDir });
    const kind = source.agentKind;
    requireArtifact(kind === 'cc' || kind === 'codex' || kind === 'pi' || kind === 'acp');
    const dirs = additionalRepositories.map(repo => repo.root);
    const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
    const workspace = { workingDir, baseRef: evidence.branch?.baseRef, hasUncommittedChanges: !!evidence.workspace?.dirty, additionalWorkingDirs: dirs };
    return { ...built, sourceAgentKind: kind, cleanup, workspace,
      inputSummary: buildReviewInputSummary(t, { ...workspace, artifactCount: evidence.artifacts.length,
        uncoveredWorkingDirs: skippedRepositories.map(repo => repo.root), uncheckedTaskDirs, focus: evidence.focusPath ?? focus }),
      async prepareLaunch() {
        check();
        const message = await attachmentStore.prepareUserMessage(child,
          { type: 'user', content: [{ type: 'text', text: built.prompt }, ...evidence.attachmentBlocks] });
        const paths = new Set(evidence.reviewReadPaths);
        if (typeof message !== 'string' && Array.isArray(message.content)) for (const block of message.content) {
          if ((block.type === 'image' || block.type === 'file') && typeof block.path === 'string' && path.isAbsolute(block.path)) paths.add(block.path);
        }
        const change = reviewChangeSetContentPaths(!evidence.workspace?.dirty && !evidence.branch ? evidence.changeSet : null, workingDir);
        requireArtifact(!change.truncated);
        const all = [...paths, ...change.paths, ...(prepared.workspaceSelected && !evidence.workspaceFingerprint ? [workingDir] : [])];
        const fingerprint = (paths: readonly string[]) => fingerprintReviewArtifacts(paths, { linkConfinementRoot: workingDir });
        const expected = await fingerprint(all);
        Object.assign(basis, { workingDir, context: evidence.contextFingerprint, workspace: evidence.workspaceFingerprint,
          branch: evidence.branch, files: all, fingerprint: expected, originalPaths: prepared.authorizedArtifactPaths,
          originalFingerprint: prepared.sourceArtifactFingerprint, repositories: additionalRepositories.map(({ root, fingerprint }) => ({ root, fingerprint })) });
        const verify = async (when: 'start' | 'publish') => {
          check();
          return verifyReviewSource(when, evidence.contextFingerprint, {
            sourceIdentityMatches: async () => reviewSourceIdentityMatches(source, await readReviewSource(sourceId)),
            sourceHasActiveTurn: active, readContextFingerprint: () => reader.readReviewContextFingerprint(sourceId),
            workspaceFingerprintIsCurrent: () => inWorkspace(workingDir, () => reader.reviewWorkspaceFingerprintIsCurrent(sourceId, evidence.workspaceFingerprint)),
            branchBaselineIsCurrent: () => inWorkspace(workingDir, () => reader.reviewBranchBaselineIsCurrent(sourceId, evidence.branch)),
            additionalRepositoriesAreCurrent: () => additionalReviewRepositoriesAreCurrent(sourceId, additionalRepositories, reader),
            authorizedArtifactsAreCurrent: async () => await fingerprint(prepared.authorizedArtifactPaths) === prepared.sourceArtifactFingerprint,
            completeArtifactsAreCurrent: async () => await fingerprint(all) === expected,
          });
        };
        return { message: message as UserMessage, verifyBeforeStart: () => verify('start'), verifyBeforePublish: () => verify('publish'),
          reviewerCreateOpts: { id: child, agentKind: kind === 'cc' ? 'claude-code' : kind, workingDir, workspaceKind: source.workspaceKind,
            model: source.model ?? undefined, effort: source.effort as PreparedReviewLaunch['reviewerCreateOpts']['effort'],
            providerId: source.providerId, title: t('review.sessionTitle').replaceAll('{{title}}', source.title).slice(0, 120), permissionMode: 'ask', planMode: false,
            fastMode: kind === 'acp' ? false : source.fastMode ?? false, reviewMode: true, makerMemoryEnabled: false,
            reviewReadPaths: [...paths, ...dirs], extraDirs: [...new Set([...evidence.readRoots, ...[...paths].map(p => path.dirname(p))])] } };
      } };
  } catch (error) { await cleanup(); throw error; }
}
