import type { WorktreeDetectView } from '@/components/new-chat/WorktreeChipsRow';
import type { DetectCwdResp, ListBranchesResp, ListSparseProfilesResp } from '@/lib/worktree.types';
import {
  invokeDetectCwd,
  invokeListBranches,
  invokeListSparseProfiles,
  isUnsupportedSparseProfilesChannel,
} from '@/hooks/useWorktreeQueries';
import {
  readWorktreeSparseProfilePref,
  resolveEffectiveSparseProfile,
} from '@/lib/worktreeSparseProfilePref';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';

export interface DraftWorktreeSnapshot {
  enabled: boolean;
  onDemand: boolean;
  oneOff: boolean;
  existingWorktreePath: string | null;
  existingWorktreeBranch: string | null;
  name: string;
  sparseProfile: string | null | undefined;
  sourceBranch: string;
  baseRepo: string | null;
  supportsRecoveryKeyDiscard: boolean | null;
  confirmedIneligible: boolean | null;
  branchPreferenceReady: boolean;
  branchPreferenceSaving: boolean;
  preferenceSaving: boolean;
}

export type { WorktreeDetectView };

export interface ResolvedProjectWorktreeMode {
  enabled: boolean;
  onDemand: boolean;
}

export interface DraftWorktreeReadinessDeps {
  detectCwd?: (cwd: string, deviceId?: string | null) => Promise<DetectCwdResp>;
  readBranchPreference?: (baseRepo: string, deviceId?: string | null) => Promise<unknown>;
  listBranches?: (baseRepo: string, deviceId?: string | null) => Promise<ListBranchesResp>;
  listSparseProfiles?: (baseRepo: string, deviceId?: string | null) => Promise<ListSparseProfilesResp>;
  readSavedSparseProfilePref?: (deviceId: string | null, baseRepo: string) => string | null | undefined;
  isBranchPreferenceUnsupported?: (error: unknown) => boolean;
}

export type ResolveDraftWorktreeBeforeSendResult =
  | {
      ok: true;
      cancelled?: false;
      worktree: DraftWorktreeSnapshot;
      displayedBranch?: string | null;
      branchPreferenceError?: boolean;
    }
  | {
      ok: false;
      cancelled: true;
    }
  | {
      ok: false;
      cancelled?: false;
      errorKey:
        | 'newChat.worktree.detectFailed'
        | 'ccAgent.draft.worktreeMissingRepo'
        | 'ccAgent.draft.deviceStillLoading';
    };

function parseBranchPreferenceSnapshot(
  value: unknown,
): NewMakerWorktreeBranchPreferenceSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<NewMakerWorktreeBranchPreferenceSnapshot>;
  if (
    typeof candidate.baseRepo !== 'string' ||
    candidate.baseRepo.length === 0 ||
    typeof candidate.sourceBranch !== 'string' ||
    candidate.sourceBranch.length === 0 ||
    typeof candidate.revision !== 'number' ||
    !Number.isSafeInteger(candidate.revision) ||
    candidate.revision < 0
  ) {
    return null;
  }
  return candidate as NewMakerWorktreeBranchPreferenceSnapshot;
}

function defaultIsBranchPreferenceUnsupported(error: unknown): boolean {
  const code = extractIpcError(error)?.code;
  if (code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY') {
    return true;
  }
  return extractRemoteOptionalReadMiss(error, 'maker:get-new-maker-worktree-branch-pref') !== null;
}

function defaultReadBranchPreference(baseRepo: string, deviceId?: string | null): Promise<unknown> {
  if (deviceId) {
    return window.electronAPI.deviceLink.invoke(
      deviceId,
      'maker:get-new-maker-worktree-branch-pref',
      [{ baseRepo }],
    );
  }
  return window.electronAPI.getNewMakerWorktreeBranchPreference(baseRepo);
}

export function draftProjectSuffix(baseRepo: string, cwd: string): string {
  const windows = /^(?:[A-Za-z]:|\\)/.test(baseRepo);
  const normalize = (value: string) => (windows ? value.replaceAll('\\', '/') : value).replace(/\/+$/, '');
  const root = normalize(baseRepo);
  const directory = normalize(cwd);
  const key = (value: string) => windows ? value.toLowerCase() : value;
  if (!key(directory).startsWith(key(root) + '/')) return '';
  const suffix = directory.slice(root.length);
  if (suffix.slice(1).split('/').some(part => !part || part === '.' || part === '..')) return '';
  return windows ? suffix.replaceAll('/', '\\') : suffix;
}

function deriveDefaultSourceBranch(
  res: ListBranchesResp,
  detectedCurrentBranch?: string,
): string {
  const branches = res.branches ?? [];
  return (
    res.remoteDefaultBranch ||
    (branches.includes('main')
      ? 'main'
      : branches.includes('master')
        ? 'master'
        : res.current || detectedCurrentBranch || 'HEAD')
  );
}

export async function resolveDraftWorktreeBeforeSend({
  workingDir,
  deviceId,
  worktree,
  detectView,
  resolveProjectMode,
  isCurrent,
  deps,
}: {
  workingDir: string | undefined;
  deviceId?: string | null;
  worktree: DraftWorktreeSnapshot;
  detectView: WorktreeDetectView | null;
  resolveProjectMode?: (baseRepo: string, supportsOnDemand: boolean) => ResolvedProjectWorktreeMode;
  isCurrent: () => boolean;
  deps?: DraftWorktreeReadinessDeps;
}): Promise<ResolveDraftWorktreeBeforeSendResult> {
  if (!workingDir || !worktree.enabled || worktree.confirmedIneligible !== null || worktree.baseRepo) {
    return { ok: true, worktree };
  }

  const normalizedDeviceId = deviceId ?? null;
  const detectCwd = deps?.detectCwd ?? invokeDetectCwd;
  const alignedDetect =
    detectView &&
    detectView.cwd === workingDir &&
    detectView.deviceId === normalizedDeviceId
      ? detectView
      : null;

  const detectData = alignedDetect
    ? await alignedDetect.resolve().catch(() => null)
    : await detectCwd(workingDir, normalizedDeviceId).catch(() => null);

  if (!isCurrent()) {
    return { ok: false, cancelled: true };
  }

  if (!detectData) {
    return { ok: false, errorKey: 'newChat.worktree.detectFailed' };
  }

  const gitEligible =
    detectData.gitInstalled && detectData.isGitRepo && !detectData.isInsideWorktree;
  const supportsRecoveryKeyDiscard = detectData.supportsRecoveryKeyDiscard === true;

  if (!gitEligible) {
    return {
      ok: true,
      worktree: {
        ...worktree,
        baseRepo: null,
        confirmedIneligible: true,
        supportsRecoveryKeyDiscard,
      },
      displayedBranch: null,
    };
  }

  const baseRepo = detectData.repoRoot?.trim() ? detectData.repoRoot : null;
  if (!baseRepo) {
    return { ok: false, errorKey: 'ccAgent.draft.worktreeMissingRepo' };
  }

  const detectedBranch = detectData.currentBranch ?? 'HEAD';
  const resolvedMode = resolveProjectMode?.(baseRepo, detectData.supportsOnDemand === true);
  if (resolvedMode && !resolvedMode.enabled && !worktree.oneOff) {
    return {
      ok: true,
      worktree: {
        ...worktree,
        enabled: false,
        onDemand: false,
        baseRepo,
        confirmedIneligible: false,
        branchPreferenceReady: true,
        supportsRecoveryKeyDiscard,
      },
      displayedBranch: detectedBranch,
    };
  }

  if (normalizedDeviceId && !supportsRecoveryKeyDiscard) {
    return { ok: false, errorKey: 'ccAgent.draft.deviceStillLoading' };
  }

  const readBranchPreference = deps?.readBranchPreference ?? defaultReadBranchPreference;
  const listBranches = deps?.listBranches ?? invokeListBranches;
  const listSparseProfiles = deps?.listSparseProfiles ?? invokeListSparseProfiles;
  const readSavedSparsePref = deps?.readSavedSparseProfilePref ?? readWorktreeSparseProfilePref;
  const isBranchUnsupported =
    deps?.isBranchPreferenceUnsupported ?? defaultIsBranchPreferenceUnsupported;

  const oneOffBranch = worktree.oneOff ? worktree.sourceBranch.trim() : '';

  const branchResolutionPromise: Promise<{
    ok: boolean;
    sourceBranch: string;
    preferenceError: boolean;
  }> = oneOffBranch
    ? Promise.resolve({ ok: true, sourceBranch: oneOffBranch, preferenceError: false })
    : Promise.all([
        readBranchPreference(baseRepo, normalizedDeviceId)
          .then((raw) => {
            if (raw === null) return { ok: true, sourceBranch: '' };
            const parsed = parseBranchPreferenceSnapshot(raw);
            if (parsed && parsed.baseRepo === baseRepo) {
              return { ok: true, sourceBranch: parsed.sourceBranch.trim() };
            }
            return { ok: false, sourceBranch: '' };
          })
          .catch((error: unknown) =>
            isBranchUnsupported(error)
              ? { ok: true, sourceBranch: '' }
              : { ok: false, sourceBranch: '' },
          ),
        listBranches(baseRepo, normalizedDeviceId)
          .then((res) => !normalizedDeviceId && draftProjectSuffix(baseRepo, workingDir)
            ? res.current || detectData.currentBranch || 'HEAD'
            : deriveDefaultSourceBranch(res, detectData.currentBranch))
          .catch(() => ''),
      ]).then(([branchPref, defaultBranch]) => {
        const sourceBranch = branchPref.sourceBranch || defaultBranch;
        return {
          ok: branchPref.ok && sourceBranch.length > 0,
          sourceBranch,
          preferenceError: !branchPref.ok,
        };
      });

  const sparseProfilePromise: Promise<string | null | undefined> = listSparseProfiles(
    baseRepo,
    normalizedDeviceId,
  )
    .then((res) =>
      resolveEffectiveSparseProfile(
        res.profiles,
        res.defaultProfile,
        readSavedSparsePref(normalizedDeviceId, baseRepo),
      ),
    )
    .catch((error: unknown) => {
      const savedPref = readSavedSparsePref(normalizedDeviceId, baseRepo);
      if (isUnsupportedSparseProfilesChannel(error)) {
        return resolveEffectiveSparseProfile([], undefined, savedPref);
      }
      return savedPref === undefined ? undefined : savedPref;
    });

  const [branchResult, sparseProfile] = await Promise.all([
    branchResolutionPromise,
    sparseProfilePromise,
  ]);

  if (!isCurrent()) {
    return { ok: false, cancelled: true };
  }

  return {
    ok: true,
    worktree: {
      ...worktree,
      enabled: true,
      onDemand: resolvedMode
        ? resolvedMode.onDemand
        : worktree.onDemand && detectData.supportsOnDemand === true,
      baseRepo,
      confirmedIneligible: false,
      supportsRecoveryKeyDiscard,
      sourceBranch: branchResult.sourceBranch,
      branchPreferenceReady: branchResult.ok,
      sparseProfile,
    },
    displayedBranch: detectedBranch,
    branchPreferenceError: branchResult.preferenceError,
  };
}
