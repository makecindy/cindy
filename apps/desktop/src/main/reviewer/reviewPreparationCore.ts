import path from 'node:path';

import type { ReviewRunOwner } from '../../shared/reviewRun.js';
import type { TouchedDir } from '../git-context/sessionDirResolver.js';
import type { ReviewFailureReason } from '../maker-ipc/reviewStartHandler.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type {
  AdditionalReviewRepositories,
  LoadedReviewRepository,
  SkippedReviewRepository,
} from './reviewAdditionalRepositories.js';
import {
  authorizeReviewExplicitArtifacts,
  ReviewArtifactAuthorizationError,
  type ReviewArtifactConfirmationItem,
} from './reviewArtifactAuthorization.js';
import { prepareStableReviewArtifactSnapshots } from './reviewArtifactSnapshot.js';
import {
  SensitiveReviewPathError,
  type LoadedReviewEvidence,
  type ReviewAttachmentInput,
  type ReviewEvidence,
} from './reviewEvidence.js';
import { usableReviewChangeSet } from './reviewEvidenceSafety.js';

export function shouldSelectReviewWorkspace(
  evidence: Pick<LoadedReviewEvidence, 'workspace' | 'branch' | 'artifacts' | 'focusPath'>,
  deviceLinkInvoke: boolean,
): boolean {
  const workspace = evidence.workspace;
  return !deviceLinkInvoke && !!workspace &&
    (!workspace.disabledReason || workspace.disabledReason === 'non-git') &&
    !workspace.dirty && !evidence.branch &&
    evidence.artifacts.length === 0 && !evidence.focusPath;
}

export interface ReviewPreparationPorts {
  evidence: Pick<ReviewEvidence, 'listReviewHistoricalAttachments' | 'resolveReviewArtifactPath' | 'loadReviewEvidence'>;
  owner: ReviewRunOwner;
  confirmArtifacts(items: ReviewArtifactConfirmationItem[]): Promise<boolean>;
  selectWorkspace(workingDir: string): Promise<string | null>;
  inReviewWorkspace<T>(workingDir: string, task: () => Promise<T>): Promise<T>;
  resolveRepoRoot(dir: string): Promise<string | null>;
  listTouchedDirs(sourceSessionId: string): Promise<TouchedDir[]>;
  loadAdditionalRepositories(input: {
    sourceSessionId: string;
    primaryRoot: string;
    touchedDirs: TouchedDir[];
  }): Promise<AdditionalReviewRepositories>;
}

export interface PreparedReviewEvidence {
  evidence: LoadedReviewEvidence;
  workingDir: string;
  primaryRepoRoot: string | null;
  additionalRepositories: LoadedReviewRepository[];
  skippedRepositories: SkippedReviewRepository[];
  uncheckedTaskDirs: number;
  workspaceSelected: boolean;
  historyCaptureIncomplete: boolean;
  sourceArtifactFingerprint: string;
  authorizedArtifactPaths: string[];
  cleanup: (() => Promise<void>) | null;
}

export function rethrowReviewPreparationError(error: unknown): never {
  if (error instanceof ReviewArtifactAuthorizationError || error instanceof SensitiveReviewPathError) {
    throwIpcError('PERMISSION_DENIED', error.message);
  }
  throw error;
}

export async function prepareReviewEvidence(
  input: {
    sourceSessionId: string;
    workingDir: string;
    focus?: string;
    attachments: ReviewAttachmentInput[];
    deviceLinkInvoke: boolean;
    confirmedInlineKeys?: ReadonlySet<string>;
    releaseInputAttachments: (() => Promise<void>) | null;
  },
  ports: ReviewPreparationPorts,
): Promise<PreparedReviewEvidence> {
  let sourceWorkingDir = input.workingDir;
  let evidence!: LoadedReviewEvidence;
  let primaryRepoRoot: string | null = null;
  let additionalRepositories: LoadedReviewRepository[] = [];
  let skippedRepositories: SkippedReviewRepository[] = [];
  let uncheckedTaskDirs = 0;
  let workspaceSelected = false;
  let historyCaptureIncomplete = false;
  let sourceArtifactFingerprint = '';
  let authorizedArtifactPaths: string[] = [];
  let cleanupPreparedArtifacts: (() => Promise<void>) | null = input.releaseInputAttachments;
  try {
    const prepareEvidence = async () => {
      const historicalAttachments = await ports.evidence.listReviewHistoricalAttachments(input.sourceSessionId);
      const explicitArtifactGrant = await authorizeReviewExplicitArtifacts({
        workingDir: sourceWorkingDir,
        focus: input.focus,
        attachments: [...input.attachments, ...historicalAttachments],
        confirmedInlineKeys: input.confirmedInlineKeys,
        resolvePath: (rawPath, workingDir) => ports.evidence.resolveReviewArtifactPath(rawPath, workingDir),
        confirm: (items) => ports.confirmArtifacts(items),
      });
      authorizedArtifactPaths = explicitArtifactGrant.paths;
      const workingDir = sourceWorkingDir;
      const prepared = await prepareStableReviewArtifactSnapshots({
        workingDir,
        grant: explicitArtifactGrant,
        owner: ports.owner,
        prepare: (snapshotGrant) =>
          ports.inReviewWorkspace(workingDir, () => ports.evidence.loadReviewEvidence({
            sourceSessionId: input.sourceSessionId,
            workingDir,
            focus: input.focus,
            attachments: input.attachments,
            explicitArtifactGrant: snapshotGrant,
          })),
      });
      cleanupPreparedArtifacts = async () => {
        try {
          await prepared.cleanup();
        } finally {
          await input.releaseInputAttachments?.();
        }
      };
      evidence = prepared.value;
      sourceArtifactFingerprint = prepared.fingerprint;
    };
    await prepareEvidence();
    primaryRepoRoot = await ports.resolveRepoRoot(sourceWorkingDir);
    const additional = await ports.loadAdditionalRepositories({
      sourceSessionId: input.sourceSessionId,
      primaryRoot: primaryRepoRoot ?? sourceWorkingDir,
      touchedDirs: await ports.listTouchedDirs(input.sourceSessionId),
    });
    additionalRepositories = additional.repos;
    skippedRepositories = additional.skipped;
    uncheckedTaskDirs = additional.uncheckedDirs;
    if (
      additionalRepositories.length === 0 &&
      shouldSelectReviewWorkspace(evidence, input.deviceLinkInvoke)
    ) {
      const selectedDir = await ports.selectWorkspace(sourceWorkingDir);
      if (!selectedDir) throwIpcError('MUTATION_CANCELLED', 'Review workspace selection cancelled');
      workspaceSelected = true;
      if (path.resolve(selectedDir) !== path.resolve(sourceWorkingDir)) {
        await cleanupPreparedArtifacts?.();
        sourceWorkingDir = selectedDir;
        await prepareEvidence();
      }
    }
    const historicalChangeSet = evidence.changeSet;
    evidence.changeSet = usableReviewChangeSet(evidence.changeSet, sourceWorkingDir, {
      hasGitBaseline: !!evidence.workspaceFingerprint,
      hasExplicitArtifacts: evidence.artifacts.length > 0 || workspaceSelected,
    });
    historyCaptureIncomplete = !!historicalChangeSet && !evidence.changeSet;
    if (workspaceSelected) evidence.changeSet = null;
  } catch (error) {
    await cleanupPreparedArtifacts?.();
    rethrowReviewPreparationError(error);
  }
  if (
    evidence.context.length === 0 &&
    !evidence.workspace?.dirty &&
    !evidence.branch &&
    !evidence.changeSet &&
    evidence.artifacts.length === 0 &&
    additionalRepositories.length === 0 &&
    !input.focus &&
    !workspaceSelected
  ) {
    await cleanupPreparedArtifacts?.();
    throwIpcError(
      'INVALID_PARAMS',
      evidence.branchUnavailableReason
        ? `Review could not load this branch's changes (${evidence.branchUnavailableReason})`
        : 'The current task has no reviewable content yet',
    );
  }
  return {
    evidence,
    workingDir: sourceWorkingDir,
    primaryRepoRoot,
    additionalRepositories,
    skippedRepositories,
    uncheckedTaskDirs,
    workspaceSelected,
    historyCaptureIncomplete,
    sourceArtifactFingerprint,
    authorizedArtifactPaths,
    cleanup: cleanupPreparedArtifacts,
  };
}

export interface ReviewSourceVerificationPorts {
  sourceIdentityMatches(): Promise<boolean>;
  sourceHasActiveTurn(): Promise<boolean>;
  readContextFingerprint(): Promise<string>;
  workspaceFingerprintIsCurrent(): Promise<boolean>;
  branchBaselineIsCurrent(): Promise<boolean>;
  additionalRepositoriesAreCurrent(): Promise<boolean>;
  authorizedArtifactsAreCurrent(): Promise<boolean>;
  completeArtifactsAreCurrent(): Promise<boolean>;
}

const REVIEW_VERIFICATION_TIMING = {
  start: 'before Review started',
  publish: 'while Review was running',
} as const;

export async function verifyReviewSource(
  phase: keyof typeof REVIEW_VERIFICATION_TIMING,
  expectedContextFingerprint: string,
  ports: ReviewSourceVerificationPorts,
): Promise<ReviewFailureReason | null> {
  const when = REVIEW_VERIFICATION_TIMING[phase];
  if (!(await ports.sourceIdentityMatches())) {
    return {
      code: 'source-workspace-changed',
      message: `The source task workspace changed ${when}. Run /review again in the current workspace.`,
    };
  }
  if (
    (await ports.sourceHasActiveTurn()) ||
    (await ports.readContextFingerprint()) !== expectedContextFingerprint
  ) {
    return {
      code: 'source-conversation-changed',
      message: `The task conversation changed ${when}. Run /review again for the current context.`,
    };
  }
  if (!(await ports.workspaceFingerprintIsCurrent())) {
    return {
      code: 'source-files-changed',
      message: `The task files changed ${when}. Run /review again for the current result.`,
    };
  }
  if (!(await ports.branchBaselineIsCurrent())) {
    return {
      code: 'source-files-changed',
      message: `The branch comparison base changed ${when}. Run /review again for the current result.`,
    };
  }
  if (!(await ports.additionalRepositoriesAreCurrent())) {
    return {
      code: 'source-files-changed',
      message: `Files in another reviewed repository changed ${when}. Run /review again for the current result.`,
    };
  }
  if (!(await ports.authorizedArtifactsAreCurrent()) || !(await ports.completeArtifactsAreCurrent())) {
    return {
      code: 'artifact-changed',
      message: `A review artifact changed ${when}. Run /review again for the current result.`,
    };
  }
  return null;
}
