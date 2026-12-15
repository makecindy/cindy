import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
  useId,
  type KeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  BookOpen,
  GitBranch,
  ChevronDown,
  Folder,
  HelpCircle,
  MessageCircle,
  RefreshCw,
  Check,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import {
  FolderPickerPopover,
  addRecentFolder,
  type FolderPickerOption,
  type FolderPickerSelectSource,
} from './FolderPickerPopover';
import { useBranchSync } from '@/hooks/useBranchSync';
import { useWorkspaceClutter } from '@/hooks/useWorkspaceClutter';
import { getMainCheckoutBlock, normalizeLocalBranch, resolveBranchPick } from './branchPick';
import { useCheckout } from '@/hooks/useCheckout';
import type { LinkedWorktreeInfo } from '../../../shared/worktreeCheckout';
import {
  CheckoutError,
  CheckoutNotice,
  CheckoutDialog,
  CheckoutStashes,
  CheckoutSessions,
} from './CheckoutFeedback';
import {
  BranchGuidePane,
  BranchSyncStatusSection,
  DirtySourceWorktreeBanner,
  WorkspaceCleanupEntryRow,
  WorkspaceCleanupPane,
  WorktreeModeCard,
  type WorktreeModeCardProps,
} from './BranchWorkspaceSubpanes';
import type { BranchCleanupFocusScopes } from '@/lib/branchCleanupPrompt';
import type { ReactNode } from 'react';
import { useBranches, useDetectCwd, useSparseProfiles, useSuggestName } from '@/hooks/useWorktreeQueries';
import { getProjectPickerDisplayName } from '@/hooks/useProjectPickerOptions';
import { toast } from '@/lib/toast';
import {
  readWorktreeSparseProfilePref,
  resolveEffectiveSparseProfile,
  writeWorktreeSparseProfilePref,
} from '@/lib/worktreeSparseProfilePref';
import type { DetectCwdResp } from '@/lib/worktree.types';
import type { WorktreeSparseProfileOption } from '../../../shared/worktreeSparseProfile';

export type FolderPickerMode = 'folder' | 'project';

export interface WorktreeDefaultSource {
  baseRepo: string | null;
  deviceId: string | null;
  sourceBranch: string;
}

export interface CheckoutBranchView {
  cwd: string | null;
  deviceId: string | null;
  displayedBranch: string | null;
  refresh: () => void;
}

export interface WorktreeDetectView {
  cwd: string | null;
  deviceId: string | null;
  status: 'idle' | 'loading' | 'ready' | 'failed';
  resolve: () => Promise<DetectCwdResp | null>;
  retry: () => void;
}

export interface DivergedBranchResolveInfo {
  baseRepo: string;
  branch: string;
  remote: string;
  remoteBranch: string;
  ahead: number;
  behind: number;
  dirtyFiles: number;
  hasConflict: boolean;
  conflictFiles: string[];
}

export interface WorkspaceCleanupRequestInfo {
  baseRepo: string;
  scopes: BranchCleanupFocusScopes;
  protectedWorktreePaths: string[];
}

export interface SelectedExistingWorktree {
  path: string;
  branch: string;
  dirtyFiles?: number;
}

function formatShortWorktreePath(baseRepo: string | undefined, wtPath: string): string {
  if (baseRepo) {
    const normBase = baseRepo.replace(/[\\/]+$/, '');
    const normWt = wtPath.replace(/[\\/]+$/, '');
    const baseCmp = /^[A-Za-z]:/.test(normBase) ? normBase.toLowerCase() : normBase;
    const wtCmp = /^[A-Za-z]:/.test(normWt) ? normWt.toLowerCase() : normWt;
    if (
      wtCmp.startsWith(baseCmp) &&
      (normWt[normBase.length] === '/' || normWt[normBase.length] === '\\')
    ) {
      return normWt.slice(normBase.length + 1).replace(/\\/g, '/');
    }
  }
  const parts = wtPath.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  if (parts.length >= 2) return `../${parts[parts.length - 1]}`;
  return parts[0] ?? wtPath;
}

export interface WorktreeChipsRowProps {
  cwd: string | null;
  onSelectFolder?: (folderPath: string | null) => void;
  folderPickerOpen?: boolean;
  onFolderPickerOpenChange?: (open: boolean) => void;
  folderPickerMode?: FolderPickerMode;
  projectOptions?: readonly FolderPickerOption[];
  onAddRemoteProject?: () => void;
  emptyProjectLabel?: string;
  enabled: boolean;
  onEnabledChange: (v: boolean) => void;
  isOneOff?: boolean;
  oneOffSourceBranch?: string;
  onEnableOneOff?: (branch?: string) => void;
  onCancelOneOff?: () => void;
  onPromoteOneOff?: () => void;
  existingWorktree?: SelectedExistingWorktree | null;
  onSelectExistingWorktree?: (wt: SelectedExistingWorktree | null) => void;
  onReturnToMain?: () => void;
  perProjectScope?: boolean;
  worktreeDefaults?: WorktreeModeCardProps['worktreeDefaults'];
  onDemand?: boolean;
  onIsolationChange?: (onDemand: boolean) => void;
  sourceBranch: string;
  onSourceBranchChange: (v: string) => void;
  preferenceSaving?: boolean;
  branchPreferenceSaving?: boolean;
  branchPreferenceError?: boolean;
  onDefaultSourceBranchChange?: (value: WorktreeDefaultSource) => void;
  onCheckoutBranchViewChange?: (value: CheckoutBranchView | null) => void;
  onDetectViewChange?: (value: WorktreeDetectView | null) => void;
  onCheckoutBusyChange?: (busy: boolean) => void;
  onBaseRepoChange?: (baseRepo: string | null) => void;
  onDemandSupportChange?: (supported: boolean) => void;
  onRecoveryKeyDiscardSupportChange?: (supported: boolean | null) => void;
  onConfirmedIneligibleChange?: (confirmed: boolean | null) => void;
  onSuggestedNameChange?: (name: string) => void;
  onEffectiveSparseProfileChange?: (profileId: string | null | undefined) => void;
  worktreeDisabled?: boolean;
  sshHostId?: string | null;
  sshOwnerGeneration?: number;
  disabled?: boolean;
  branchDisabled?: boolean;
  checkboxDisabled?: boolean;
  deviceLinkDeviceId?: string | null;
  deviceLinkReconnectEpoch?: number;
  variant?: 'full' | 'advancedOnly';
  compact?: boolean;
  onResolveBranchConflict?: (info: DivergedBranchResolveInfo) => void;
  onOrganizeWorkspace?: (info: WorkspaceCleanupRequestInfo) => void;
}

export function WorktreeChipsRow({
  cwd,
  onSelectFolder,
  folderPickerOpen,
  onFolderPickerOpenChange,
  folderPickerMode = 'folder',
  projectOptions,
  onAddRemoteProject,
  emptyProjectLabel,
  enabled,
  onEnabledChange,
  isOneOff = false,
  oneOffSourceBranch = '',
  onEnableOneOff,
  onCancelOneOff,
  onPromoteOneOff,
  existingWorktree = null,
  onSelectExistingWorktree,
  onReturnToMain,
  perProjectScope = false,
  worktreeDefaults,
  onDemand = false,
  onIsolationChange,
  sourceBranch,
  onSourceBranchChange,
  preferenceSaving = false,
  branchPreferenceSaving = false,
  branchPreferenceError = false,
  onDefaultSourceBranchChange,
  onCheckoutBusyChange,
  onCheckoutBranchViewChange,
  onDetectViewChange,
  onBaseRepoChange,
  onDemandSupportChange,
  onRecoveryKeyDiscardSupportChange,
  onConfirmedIneligibleChange,
  onSuggestedNameChange,
  onEffectiveSparseProfileChange,
  worktreeDisabled,
  sshHostId,
  sshOwnerGeneration,
  disabled,
  branchDisabled,
  checkboxDisabled,
  deviceLinkDeviceId,
  deviceLinkReconnectEpoch = 0,
  variant = 'full',
  compact = false,
  onResolveBranchConflict,
  onOrganizeWorkspace,
}: WorktreeChipsRowProps) {
  const { t } = useTranslation();
  const advancedHidden = folderPickerMode === 'project' && !cwd;
  const sshTarget = useMemo(
    () => worktreeDisabled && sshHostId && cwd && !deviceLinkDeviceId
      ? { remoteHostId: sshHostId, workingDir: cwd, ownerGeneration: sshOwnerGeneration }
      : null,
    [worktreeDisabled, sshHostId, cwd, deviceLinkDeviceId, sshOwnerGeneration],
  );
  const [sshBranch, setSshBranch] = useState<{ target: typeof sshTarget; label: string | null }>();
  useEffect(() => {
    if (!sshTarget) return;
    let revision = 0;
    let hostReady: boolean | undefined;
    const readHead = async () => {
      const request = ++revision;
      const head = await window.electronAPI.gitContext?.getForSshDraft?.({
        remoteHostId: sshTarget.remoteHostId,
        workingDir: sshTarget.workingDir,
      }).catch(() => null);
      if (request !== revision) return;
      const label = head?.kind === 'detached' ? head.shortSha : head?.branch ?? null;
      setSshBranch({ target: sshTarget, label });
    };
    const unsubscribe = window.electronAPI.remoteSsh?.onStatusChanged?.((host) => {
      if (host.config.id !== sshTarget.remoteHostId) return;
      const ready = host.status === 'ready';
      if (hostReady === ready) return;
      hostReady = ready;
      if (ready) {
        void readHead();
      } else {
        revision++;
        setSshBranch({ target: sshTarget, label: null });
      }
    });
    void readHead();
    return () => {
      revision++;
      unsubscribe?.();
    };
  }, [sshTarget]);
  const sshBranchLabel = sshTarget && sshBranch?.target === sshTarget ? sshBranch.label : null;

  const [branchCheckEpoch, setBranchCheckEpoch] = useState(0);
  const detect = useDetectCwd(
    worktreeDisabled ? null : (cwd ?? null),
    deviceLinkDeviceId,
    deviceLinkReconnectEpoch + branchCheckEpoch,
  );
  const gitEligible: boolean | null = detect.data
    ? detect.data.gitInstalled && detect.data.isGitRepo && !detect.data.isInsideWorktree
    : null;
  const baseRepo = gitEligible ? (detect.data!.repoRoot ?? null) : null;
  const confirmedIneligible: boolean | null = detect.data ? !gitEligible : null;

  useLayoutEffect(() => {
    onBaseRepoChange?.(baseRepo);
    onDemandSupportChange?.(Boolean(baseRepo && detect.data?.supportsOnDemand));
    onRecoveryKeyDiscardSupportChange?.(
      detect.data ? detect.data.supportsRecoveryKeyDiscard === true : null,
    );
    onConfirmedIneligibleChange?.(confirmedIneligible);
  }, [
    baseRepo,
    detect.data,
    confirmedIneligible,
    onBaseRepoChange,
    onDemandSupportChange,
    onRecoveryKeyDiscardSupportChange,
    onConfirmedIneligibleChange,
  ]);

  const detectStatus: WorktreeDetectView['status'] =
    !cwd || worktreeDisabled
      ? 'idle'
      : detect.loading
        ? 'loading'
        : detect.data
          ? 'ready'
          : detect.failed
            ? 'failed'
            : 'idle';

  useLayoutEffect(() => {
    if (!cwd || worktreeDisabled) {
      onDetectViewChange?.(null);
      return;
    }
    onDetectViewChange?.({
      cwd,
      deviceId: deviceLinkDeviceId ?? null,
      status: detectStatus,
      resolve: detect.resolve,
      retry: detect.retry,
    });
    return () => onDetectViewChange?.(null);
  }, [cwd, worktreeDisabled, deviceLinkDeviceId, detectStatus, detect.resolve, detect.retry, onDetectViewChange]);

  const cantUseReason = useMemo<string | null>(() => {
    if (detect.loading) return t('newChat.worktree.detecting');
    if (!detect.data) {
      return cwd && !worktreeDisabled ? t('newChat.worktree.detectFailed') : null;
    }
    const d = detect.data;
    if (!d.gitInstalled) return t('newChat.worktree.gitMissing');
    if (!d.isGitRepo) return t('newChat.worktree.notGitRepo');
    if (d.isInsideWorktree) return t('newChat.worktree.alreadyInWorktree');
    return null;
  }, [cwd, detect.data, detect.loading, t, worktreeDisabled]);

  const environmentDisabled =
    worktreeDisabled || !!cantUseReason || detect.loading || !cwd || baseRepo === null;
  const [internalMainOnce, setInternalMainOnce] = useState(false);
  const enabledForDraft = enabled && !internalMainOnce;
  const switchDisabled = disabled || checkboxDisabled || (environmentDisabled && !enabledForDraft);

  const [internalOneOff, setInternalOneOff] = useState<{ branch?: string } | null>(null);
  const [internalExistingWt, setInternalExistingWt] = useState<SelectedExistingWorktree | null>(null);
  useEffect(() => {
    setInternalOneOff(null);
    setInternalExistingWt(null);
    setInternalMainOnce(false);
  }, [cwd, baseRepo, deviceLinkDeviceId]);

  const effectiveExistingWorktree = onSelectExistingWorktree ? existingWorktree : internalExistingWt;
  const effectiveOneOff = onEnableOneOff ? isOneOff : internalOneOff !== null;
  const effectiveOneOffBranch = onEnableOneOff ? oneOffSourceBranch : (internalOneOff?.branch ?? '');
  const effectiveWorktreeEnabled =
    (enabledForDraft || effectiveOneOff) && !effectiveExistingWorktree && !advancedHidden && !worktreeDisabled;
  const [branchListWanted, setBranchListWanted] = useState(false);
  const branches = useBranches(
    effectiveWorktreeEnabled || branchListWanted ? baseRepo : null,
    deviceLinkDeviceId,
  );
  const suggested = useSuggestName(effectiveWorktreeEnabled ? baseRepo : null, deviceLinkDeviceId);
  const sparseProfiles = useSparseProfiles(
    effectiveWorktreeEnabled || branchListWanted ? baseRepo : null,
    deviceLinkDeviceId,
  );
  const [savedSparseProfilePref, setSavedSparseProfilePref] = useState<{
    deviceId: string | null;
    baseRepo: string | null;
    value: string | null | undefined;
  }>({ deviceId: null, baseRepo: null, value: undefined });
  const currentSparseTargetDeviceId = deviceLinkDeviceId ?? null;
  const [sparseProfileFailureFullCheckout, setSparseProfileFailureFullCheckout] = useState(false);
  useEffect(() => {
    setSparseProfileFailureFullCheckout(false);
  }, [currentSparseTargetDeviceId, baseRepo]);
  useEffect(() => {
    if (!baseRepo) {
      setSavedSparseProfilePref({ deviceId: currentSparseTargetDeviceId, baseRepo: null, value: undefined });
      return;
    }
    setSavedSparseProfilePref({
      deviceId: currentSparseTargetDeviceId,
      baseRepo,
      value: readWorktreeSparseProfilePref(currentSparseTargetDeviceId, baseRepo),
    });
  }, [currentSparseTargetDeviceId, baseRepo]);
  const alignedSparseProfilePref =
    savedSparseProfilePref.baseRepo === baseRepo
    && savedSparseProfilePref.deviceId === currentSparseTargetDeviceId
      ? savedSparseProfilePref.value
      : baseRepo
        ? readWorktreeSparseProfilePref(currentSparseTargetDeviceId, baseRepo)
        : undefined;
  const resolvedSparseProfile = useMemo((): string | null | undefined => {
    if (sparseProfiles.failed) {
      if (sparseProfileFailureFullCheckout) return null;
      return alignedSparseProfilePref === undefined ? undefined : alignedSparseProfilePref;
    }
    return resolveEffectiveSparseProfile(
      sparseProfiles.profiles,
      sparseProfiles.defaultProfile,
      alignedSparseProfilePref,
    );
  }, [
    alignedSparseProfilePref,
    sparseProfileFailureFullCheckout,
    sparseProfiles.defaultProfile,
    sparseProfiles.failed,
    sparseProfiles.profiles,
  ]);
  const effectiveSparseProfile = !effectiveWorktreeEnabled
    ? null
    : sparseProfiles.loading || !baseRepo ? undefined : resolvedSparseProfile;
  const sparseProfileLoadBlocked =
    effectiveWorktreeEnabled && effectiveSparseProfile === undefined && sparseProfiles.failed;
  useLayoutEffect(() => {
    onEffectiveSparseProfileChange?.(effectiveSparseProfile);
  }, [effectiveSparseProfile, onEffectiveSparseProfileChange]);
  const handleSparseProfileChange = useCallback(
    (nextProfileId: string | null) => {
      if (!baseRepo) return;
      writeWorktreeSparseProfilePref(currentSparseTargetDeviceId, baseRepo, nextProfileId);
      setSavedSparseProfilePref({
        deviceId: currentSparseTargetDeviceId,
        baseRepo,
        value: nextProfileId,
      });
    },
    [currentSparseTargetDeviceId, baseRepo],
  );
  const handleSparseProfileFailureFullCheckout = useCallback(() => {
    setSparseProfileFailureFullCheckout(true);
    handleSparseProfileChange(null);
  }, [handleSparseProfileChange]);

  const lastNameRef = useRef('');
  useEffect(() => {
    if (!effectiveWorktreeEnabled) {
      lastNameRef.current = '';
      onSuggestedNameChange?.('');
      return;
    }
    if (suggested.name && suggested.name !== lastNameRef.current) {
      lastNameRef.current = suggested.name;
      onSuggestedNameChange?.(suggested.name);
    }
  }, [effectiveWorktreeEnabled, suggested.name, onSuggestedNameChange]);

  const folderBasename = useMemo(
    () => getProjectPickerDisplayName(cwd, projectOptions),
    [cwd, projectOptions],
  );

  const folderSelectLabel =
    folderPickerMode === 'project' && !cwd
      ? (emptyProjectLabel ?? t('newChat.folderPicker.dialogue'))
      : folderPickerMode === 'project'
        ? t('newChat.folderPicker.selectProject')
        : t('newChat.folderPicker.selectFolder');

  const currentBranch = detect.data?.currentBranch ?? null;
  const autoWorktreeFallbackRef = useRef<((branch: string) => boolean) | undefined>(undefined);
  const onAutoWorktree = useCallback(
    (branch: string) => autoWorktreeFallbackRef.current?.(branch) === true,
    [],
  );
  const checkout = useCheckout(
    baseRepo,
    deviceLinkDeviceId,
    detect.data?.supportsCheckout === true,
    onCheckoutBusyChange,
    !effectiveWorktreeEnabled && !environmentDisabled && !advancedHidden,
    onAutoWorktree,
  );
  const actualBranch = checkout.status
    ? checkout.status.current === checkout.status.head
      ? 'HEAD'
      : checkout.status.current
    : branches.current || currentBranch || 'HEAD';
  const refreshDisplayedBranch = useCallback(() => {
    if (detect.data?.supportsCheckout) {
      void checkout.refresh();
    } else {
      setBranchCheckEpoch((epoch) => epoch + 1);
      if (branchListWanted) branches.refetch();
    }
  }, [detect.data?.supportsCheckout, checkout.refresh, branchListWanted, branches.refetch]);
  useLayoutEffect(() => {
    if (!cwd || worktreeDisabled || detect.loading) {
      onCheckoutBranchViewChange?.(null);
      return;
    }
    onCheckoutBranchViewChange?.({
      cwd,
      deviceId: deviceLinkDeviceId ?? null,
      displayedBranch: gitEligible === true ? actualBranch : null,
      refresh: refreshDisplayedBranch,
    });
    return () => onCheckoutBranchViewChange?.(null);
  }, [
    cwd,
    worktreeDisabled,
    detect.loading,
    gitEligible,
    deviceLinkDeviceId,
    actualBranch,
    refreshDisplayedBranch,
    onCheckoutBranchViewChange,
  ]);

  const defaultSourceBranch = branches.loading
    ? ''
    : branches.remoteDefaultBranch ||
      (branches.branches.includes('main')
        ? 'main'
        : branches.branches.includes('master')
          ? 'master'
          : actualBranch);
  useLayoutEffect(() => {
    onDefaultSourceBranchChange?.({
      baseRepo,
      deviceId: deviceLinkDeviceId ?? null,
      sourceBranch: baseRepo ? defaultSourceBranch : '',
    });
  }, [baseRepo, deviceLinkDeviceId, defaultSourceBranch, onDefaultSourceBranchChange]);
  const branchLabel = effectiveExistingWorktree
    ? effectiveExistingWorktree.branch
    : effectiveWorktreeEnabled
      ? (effectiveOneOff && effectiveOneOffBranch) || sourceBranch || defaultSourceBranch || actualBranch
      : actualBranch;
  const showBranchChip =
    !advancedHidden &&
    confirmedIneligible !== true &&
    (enabledForDraft || effectiveOneOff || !!effectiveExistingWorktree || !!detect.data?.isGitRepo);
  const branchInteractive =
    !(disabled || branchDisabled || environmentDisabled || checkout.busy) &&
    baseRepo !== null &&
    (effectiveWorktreeEnabled || detect.data?.supportsCheckout === true);

  const canUseWorktree =
    !switchDisabled && !environmentDisabled && !effectiveWorktreeEnabled && !checkout.busy;
  const canAutoWorktreeFromPreflight =
    !switchDisabled && !environmentDisabled && !effectiveWorktreeEnabled && !branchDisabled;
  const canFallbackToWorktree = canUseWorktree && !branchDisabled;

  const setExistingWorktreeSelection = useCallback(
    (wt: SelectedExistingWorktree | null) => {
      if (onSelectExistingWorktree) {
        onSelectExistingWorktree(wt);
      } else {
        setInternalExistingWt(wt);
      }
      if (wt) {
        if (onCancelOneOff) onCancelOneOff();
        else setInternalOneOff(null);
      }
    },
    [onSelectExistingWorktree, onCancelOneOff],
  );

  const useWorktreeOnce = useCallback(
    (branch?: string, opts?: { notify?: boolean }) => {
      const targetBranch = branch || sourceBranch || defaultSourceBranch || actualBranch;
      setExistingWorktreeSelection(null);
      if (onEnableOneOff) {
        onEnableOneOff(targetBranch);
      } else {
        setInternalOneOff({ branch: targetBranch });
      }
      checkout.usedWorktree();
      if (opts?.notify && targetBranch) {
        toast.info(
          t('newChat.checkout.oneOffWorktreeEnabled', {
            branch: targetBranch.replace(/^refs\/remotes\//, ''),
          }),
          { duration: 3500 },
        );
      }
    },
    [
      sourceBranch,
      defaultSourceBranch,
      actualBranch,
      setExistingWorktreeSelection,
      onEnableOneOff,
      checkout.usedWorktree,
      t,
    ],
  );

  const handleCancelOneOff = useCallback(() => {
    if (onCancelOneOff) onCancelOneOff();
    else setInternalOneOff(null);
  }, [onCancelOneOff]);

  const returnToMain = useCallback(() => {
    if (onReturnToMain) {
      onReturnToMain();
    } else {
      setExistingWorktreeSelection(null);
      handleCancelOneOff();
      setInternalMainOnce(true);
    }
  }, [onReturnToMain, setExistingWorktreeSelection, handleCancelOneOff]);

  const handlePromoteOneOff = useCallback(() => {
    if (onPromoteOneOff) {
      onPromoteOneOff();
      return;
    }
    if (effectiveOneOffBranch) onSourceBranchChange(effectiveOneOffBranch);
    setInternalMainOnce(false);
    onEnabledChange(true);
    setInternalOneOff(null);
  }, [onPromoteOneOff, effectiveOneOffBranch, onSourceBranchChange, onEnabledChange]);

  const handleToggleNewCopy = useCallback(
    (next: boolean) => {
      if (next) {
        setExistingWorktreeSelection(null);
        if (effectiveOneOff && onPromoteOneOff) {
          onPromoteOneOff();
          return;
        }
        setInternalMainOnce(false);
        onEnabledChange(true);
      } else {
        if (effectiveOneOff) {
          handleCancelOneOff();
          return;
        }
        onEnabledChange(false);
      }
    },
    [setExistingWorktreeSelection, effectiveOneOff, onPromoteOneOff, onEnabledChange, handleCancelOneOff],
  );

  const handleSourceBranchPick = useCallback(
    (branch: string) => {
      if (effectiveOneOff && onEnableOneOff) {
        onEnableOneOff(branch);
        return;
      }
      if (effectiveOneOff) {
        setInternalOneOff({ branch });
        return;
      }
      onSourceBranchChange(branch);
    },
    [effectiveOneOff, onEnableOneOff, onSourceBranchChange],
  );

  autoWorktreeFallbackRef.current = (branch: string) => {
    if (!canAutoWorktreeFromPreflight) return false;
    useWorktreeOnce(branch, { notify: true });
    return true;
  };
  const menuStatus = !effectiveWorktreeEnabled ? checkout.status : undefined;

  const handleBranchPick = useCallback(
    (picked: string) => {
      const fallbackBlock = !effectiveWorktreeEnabled
        ? getMainCheckoutBlock(menuStatus, actualBranch, picked)
        : null;
      const effect = resolveBranchPick(
        {
          worktreeEnabled: effectiveWorktreeEnabled,
          currentBranch: actualBranch,
          sourceBranch: effectiveOneOff && effectiveOneOffBranch ? effectiveOneOffBranch : sourceBranch,
          inExistingWorktree: !!effectiveExistingWorktree,
          fallbackToWorktree: canFallbackToWorktree && fallbackBlock !== null,
        },
        picked,
      );
      if (effect.kind === 'return-to-main') {
        returnToMain();
        toast.info(t('newChat.workspaceCapsule.returnedToMainToast', { branch: actualBranch }));
      }
      if (effect.kind === 'set-source') handleSourceBranchPick(effect.branch);
      if (effect.kind === 'use-worktree-once') useWorktreeOnce(effect.branch, { notify: true });
      if (effect.kind === 'checkout') {
        if (effectiveExistingWorktree) returnToMain();
        void checkout.pick(effect.branch);
      }
    },
    [
      effectiveWorktreeEnabled,
      menuStatus,
      actualBranch,
      effectiveOneOff,
      effectiveOneOffBranch,
      sourceBranch,
      effectiveExistingWorktree,
      canFallbackToWorktree,
      returnToMain,
      handleSourceBranchPick,
      useWorktreeOnce,
      checkout.pick,
      t,
    ],
  );
  useEffect(() => {
    if (!effectiveExistingWorktree || !checkout.status) return;
    const stillPresent = checkout.status.linkedWorktrees?.some(
      (wt) => wt.path === effectiveExistingWorktree.path,
    );
    if (!stillPresent) {
      setExistingWorktreeSelection(null);
    }
  }, [checkout.status, effectiveExistingWorktree, setExistingWorktreeSelection]);

  const branchWorktree = showBranchChip || sshBranchLabel ? (
    <>
      <div className="min-w-0">
        <BranchWorktreeChip
          baseRepo={baseRepo ?? undefined}
          deviceId={deviceLinkDeviceId}
          remoteDefaultBranch={branches.remoteDefaultBranch}
          branchLabel={branchLabel}
          branchDisplayLabel={sshTarget ? sshBranchLabel : undefined}
          readOnlyHead={!!sshTarget}
          mainBranch={actualBranch}
          branches={branches.branches}
          branchesLoading={branches.loading}
          branchesFailed={branches.failed}
          onRetryBranches={branches.refetch}
          checked={enabledForDraft && !effectiveExistingWorktree}
          branchOnly={!!sshTarget && !enabledForDraft}
          isOneOff={effectiveOneOff}
          existingWorktree={effectiveExistingWorktree}
          linkedWorktrees={checkout.status?.linkedWorktrees}
          onDemand={onDemand}
          onIsolationChange={onIsolationChange}
          recommendOnDemand={detect.data?.recommendOnDemand}
          perProjectScope={perProjectScope}
          worktreeDefaults={worktreeDefaults}
          branchSourceSelected={effectiveWorktreeEnabled && !!(effectiveOneOffBranch || sourceBranch)}
          branchInteractive={branchInteractive}
          checkoutBusy={checkout.busy}
          checkboxDisabled={switchDisabled || checkout.busy}
          exitDisabled={disabled || checkout.busy || preferenceSaving}
          cantUseReason={cantUseReason ?? undefined}
          detectFailed={detect.failed}
          onRetryDetect={detect.retry}
          sparseProfiles={sparseProfiles.profiles}
          selectedSparseProfile={resolvedSparseProfile}
          onSparseProfileChange={handleSparseProfileChange}
          sparseProfileLoadFailed={sparseProfileLoadBlocked}
          onRetrySparseProfiles={sparseProfiles.retry}
          onUseFullCheckout={handleSparseProfileFailureFullCheckout}
          onPick={handleBranchPick}
          onSelectExistingWorktree={(wt) => {
            if (wt) {
              setExistingWorktreeSelection(wt);
              toast.info(
                wt.dirtyFiles && wt.dirtyFiles > 0
                  ? t('newChat.workspaceCapsule.enteredExistingDirtyToast', {
                      branch: wt.branch,
                      count: wt.dirtyFiles,
                    })
                  : t('newChat.workspaceCapsule.enteredExistingToast', { branch: wt.branch }),
                { duration: 3500 },
              );
            } else {
              returnToMain();
              toast.info(t('newChat.workspaceCapsule.returnedToMainToast', { branch: actualBranch }));
            }
          }}
          onUseWorktreeOnce={(branch) => useWorktreeOnce(branch, { notify: true })}
          onCancelOneOff={handleCancelOneOff}
          onPromoteOneOff={handlePromoteOneOff}
          onDirectCleanupDone={() => {
            void checkout.refresh();
            branches.refetch();
          }}
          onOpenRequested={() => {
            if (detect.failed) {
              detect.retry();
            }
            void checkout.refresh();
            setBranchListWanted(true);
            branches.refetch();
          }}
          onToggle={handleToggleNewCopy}
          optionDisabledReason={
            effectiveWorktreeEnabled
              ? undefined
              : (branch) => {
                  if (branch === actualBranch) return undefined;
                  if (!menuStatus) return t('newChat.worktree.detecting');
                  const block = getMainCheckoutBlock(menuStatus, actualBranch, branch);
                  if (block === 'busy' || block === 'operation') {
                    return canFallbackToWorktree
                      ? undefined
                      : t(`newChat.checkout.errors.${block}`);
                  }
                  return undefined;
                }
          }
          optionAutoWorktree={
            !effectiveWorktreeEnabled && canFallbackToWorktree && menuStatus
              ? (branch) => getMainCheckoutBlock(menuStatus, actualBranch, branch) !== null
              : undefined
          }
          currentBranchRunning={
            !effectiveWorktreeEnabled &&
            menuStatus?.blocked === 'busy' &&
            menuStatus.sessions.some((s) => s.running)
          }
          menuHeader={
            <>
              <CheckoutStashes checkout={checkout} />
              {!effectiveWorktreeEnabled && menuStatus && (
                <>
                  {(menuStatus.blocked === 'busy' && menuStatus.sessions.some((s) => s.running)) ||
                  !menuStatus.blocked ? (
                    <CheckoutSessions
                      status={menuStatus}
                      onUseWorktree={canUseWorktree ? () => useWorktreeOnce(undefined, { notify: false }) : undefined}
                    />
                  ) : (
                    menuStatus.blocked !== 'occupied' && (
                      <CheckoutNotice
                        warning
                        action={
                          canUseWorktree &&
                          (menuStatus.blocked === 'busy' || !!menuStatus.sessions.length) ? (
                            <Button
                              compact
                              size="sm"
                              variant="secondary"
                              onClick={() => useWorktreeOnce(undefined, { notify: false })}
                            >
                              {t('newChat.checkout.useWorktree')}
                            </Button>
                          ) : undefined
                        }
                      >
                        <CheckoutError code={menuStatus.blocked} status={menuStatus} />
                        {canUseWorktree &&
                          (menuStatus.blocked === 'busy' || !!menuStatus.sessions.length) && (
                            <p className="mt-1 text-muted-foreground">
                              {t('newChat.worktree.chipTooltip')}
                            </p>
                          )}
                      </CheckoutNotice>
                    )
                  )}
                </>
              )}
            </>
          }
          compact={compact}
          onResolveBranchConflict={onResolveBranchConflict}
          onOrganizeWorkspace={onOrganizeWorkspace}
        />
      </div>
      <CheckoutDialog
        checkout={checkout}
        onUseWorktree={canUseWorktree ? (branch) => useWorktreeOnce(branch, { notify: false }) : undefined}
      />
    </>
  ) : null;

  if (variant === 'advancedOnly') {
    if (advancedHidden) return null;
    return branchWorktree;
  }

  return (
    <div className="inline-flex items-center gap-2">
      <FolderChipBig
        folderName={folderBasename}
        selectLabel={folderSelectLabel}
        folderPickerMode={folderPickerMode}
        projectOptions={projectOptions}
        onAddRemoteProject={onAddRemoteProject}
        cwd={cwd}
        onSelect={(path, source) => {
          if (source === 'dialogue') {
            onSelectFolder?.(null);
            return;
          }
          if (source !== 'project') addRecentFolder(path);
          onSelectFolder?.(path);
        }}
        open={folderPickerOpen}
        onOpenChange={onFolderPickerOpenChange}
        disabled={disabled}
      />
      {branchWorktree}
    </div>
  );
}

function FolderChipBig({
  folderName,
  selectLabel,
  folderPickerMode,
  projectOptions,
  onAddRemoteProject,
  cwd,
  onSelect,
  open,
  onOpenChange,
  disabled,
}: {
  folderName: string | null;
  selectLabel: string;
  folderPickerMode: FolderPickerMode;
  projectOptions?: readonly FolderPickerOption[];
  onAddRemoteProject?: () => void;
  cwd: string | null;
  onSelect: (path: string, source: FolderPickerSelectSource) => void;
  open?: boolean;
  onOpenChange?: (v: boolean) => void;
  disabled?: boolean;
}) {
  const [suppressTooltip, setSuppressTooltip] = useState(false);
  const suppressTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current);
    };
  }, []);

  const handleSelect = useCallback(
    (path: string, source: FolderPickerSelectSource) => {
      onSelect(path, source);
      setSuppressTooltip(true);
      if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = window.setTimeout(() => {
        suppressTimerRef.current = null;
        setSuppressTooltip(false);
      }, 700);
    },
    [onSelect],
  );

  return (
    <FolderPickerPopover
      open={open ?? false}
      onOpenChange={onOpenChange ?? (() => {})}
      onSelect={handleSelect}
      projectOptions={folderPickerMode === 'project' ? (projectOptions ?? []) : undefined}
      onAddRemoteProject={folderPickerMode === 'project' ? onAddRemoteProject : undefined}
    >
      <Tip text={cwd ?? null} mono disabled={suppressTooltip}>
        <button
          type="button"
          disabled={disabled}
          className={cn(
            'inline-flex h-[42px] items-center gap-2.5 rounded-full',
            'border border-border bg-[var(--chat-input-bg)] px-4',
            'text-14 font-medium text-foreground',
            'transition-colors hover:bg-sidebar-item-hover',
            'disabled:cursor-not-allowed disabled:opacity-50',
          )}
          aria-label={selectLabel}
        >
          {folderPickerMode === 'project' && !cwd ? (
            <MessageCircle size={15} className="shrink-0" />
          ) : (
            <Folder size={15} className="shrink-0" />
          )}
          <span
            className={cn(
              'truncate max-w-[240px]',
              folderPickerMode === 'project' && !cwd && 'relative top-px',
            )}
          >
            {folderName ?? selectLabel}
          </span>
          <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
        </button>
      </Tip>
    </FolderPickerPopover>
  );
}

export function BranchWorktreeChip({
  baseRepo,
  deviceId,
  remoteDefaultBranch,
  branchLabel,
  branchDisplayLabel = branchLabel.replace(/^refs\/remotes\//, ''),
  mainBranch,
  branchOnly = false,
  readOnlyHead = false,
  branches,
  branchesLoading,
  branchesFailed,
  onRetryBranches,
  checked,
  isOneOff = false,
  existingWorktree = null,
  linkedWorktrees,
  perProjectScope = false,
  worktreeDefaults,
  recommendOnDemand,
  onDemand = false,
  onIsolationChange,
  branchSourceSelected,
  branchInteractive,
  checkoutBusy = false,
  checkboxDisabled,
  exitDisabled = false,
  cantUseReason,
  detectFailed = false,
  onRetryDetect,
  sparseProfiles,
  selectedSparseProfile,
  onSparseProfileChange,
  sparseProfileLoadFailed = false,
  onRetrySparseProfiles,
  onUseFullCheckout,
  onPick,
  onSelectExistingWorktree,
  onUseWorktreeOnce,
  onCancelOneOff,
  onPromoteOneOff,
  onDirectCleanupDone,
  onOpenRequested,
  onToggle,
  compact,
  menuHeader,
  currentBranchRunning,
  optionDisabledReason,
  optionAutoWorktree,
  onResolveBranchConflict,
  onOrganizeWorkspace,
  worktreeField,
}: {
  worktreeField?: {
    label: string;
    directLabel: string;
    direct: boolean;
    onChooseDirect: () => void;
    createLabel: (branch: string) => string;
  };
  menuHeader?: ReactNode;
  currentBranchRunning?: boolean;
  optionDisabledReason?: (branch: string) => string | undefined;
  optionAutoWorktree?: (branch: string) => boolean;
  onResolveBranchConflict?: (info: DivergedBranchResolveInfo) => void;
  onOrganizeWorkspace?: (info: WorkspaceCleanupRequestInfo) => void;
  baseRepo?: string;
  deviceId?: string | null;
  remoteDefaultBranch?: string;
  branchLabel: string;
  branchDisplayLabel?: string | null;
  mainBranch?: string;
  branchOnly?: boolean;
  readOnlyHead?: boolean;
  branches: string[];
  branchesLoading: boolean;
  branchesFailed: boolean;
  onRetryBranches: () => void;
  checked: boolean;
  isOneOff?: boolean;
  existingWorktree?: SelectedExistingWorktree | null;
  linkedWorktrees?: LinkedWorktreeInfo[];
  perProjectScope?: boolean;
  worktreeDefaults?: WorktreeModeCardProps['worktreeDefaults'];
  onDemand?: boolean;
  recommendOnDemand?: boolean;
  onIsolationChange?: (onDemand: boolean) => void;
  branchSourceSelected: boolean;
  branchInteractive: boolean;
  checkoutBusy?: boolean;
  checkboxDisabled?: boolean;
  exitDisabled?: boolean;
  cantUseReason?: string;
  detectFailed?: boolean;
  onRetryDetect?: () => void;
  sparseProfiles?: readonly WorktreeSparseProfileOption[];
  selectedSparseProfile?: string | null | undefined;
  onSparseProfileChange?: (profileId: string | null) => void;
  sparseProfileLoadFailed?: boolean;
  onRetrySparseProfiles?: () => void;
  onUseFullCheckout?: () => void;
  onPick: (branch: string) => void;
  onSelectExistingWorktree?: (wt: SelectedExistingWorktree | null) => void;
  onUseWorktreeOnce?: (branch?: string) => void;
  onCancelOneOff?: () => void;
  onPromoteOneOff?: () => void;
  onDirectCleanupDone?: () => void;
  onOpenRequested: () => void;
  onToggle: (v: boolean) => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();

  const effectiveNewCopyMode = !branchOnly && !existingWorktree && (checked || isOneOff);
  const capsuleMode: 'main' | 'existing' | 'new' | 'oneoff' = branchOnly
    ? 'main'
    : existingWorktree
      ? 'existing'
      : isOneOff
        ? 'oneoff'
        : checked
          ? 'new'
          : 'main';

  const sync = useBranchSync(baseRepo, branchLabel, deviceId);
  const hasDirectCleanupApi =
    !deviceId &&
    !!baseRepo &&
    typeof window.electronAPI?.worktreeCleanupCandidates === 'function' &&
    typeof window.electronAPI?.worktreeCleanupIdle === 'function';
  const canShowCleanup = !branchOnly && (!!onOrganizeWorkspace || hasDirectCleanupApi);
  const clutter = useWorkspaceClutter(baseRepo, deviceId, canShowCleanup);

  const normalizedLinkedMap = useMemo(() => {
    const map = new Map<string, LinkedWorktreeInfo>();
    if (branchOnly || !linkedWorktrees?.length) return map;
    for (const wt of linkedWorktrees) {
      const key = normalizeLocalBranch(wt.branch);
      if (key && !map.has(key)) map.set(key, wt);
    }
    return map;
  }, [branchOnly, linkedWorktrees]);

  const localBranchesDeduped = useMemo(() => {
    if (normalizedLinkedMap.size === 0) return branches;
    return branches.filter((b) => !normalizedLinkedMap.has(normalizeLocalBranch(b)));
  }, [branches, normalizedLinkedMap]);

  const allBranches = useMemo(
    () => (remoteDefaultBranch ? [remoteDefaultBranch, ...localBranchesDeduped] : localBranchesDeduped),
    [remoteDefaultBranch, localBranchesDeduped],
  );
  const displayBranch = (value: string) =>
    value === remoteDefaultBranch ? value.replace(/^refs\/remotes\//, '') : value;

  const dirtySourceWorktree = useMemo(() => {
    if (!effectiveNewCopyMode || !linkedWorktrees?.length) return null;
    const key = normalizeLocalBranch(branchLabel);
    if (!key) return null;
    return (
      linkedWorktrees.find(
        (wt) => normalizeLocalBranch(wt.branch) === key && (wt.dirtyFiles ?? 0) > 0,
      ) ?? null
    );
  }, [effectiveNewCopyMode, linkedWorktrees, branchLabel]);

  const syncDisabled = sync.disabled || checkoutBusy;
  const canAskAgentOnDiverged = Boolean(
    onResolveBranchConflict &&
      baseRepo &&
      sync.status?.blocked === 'diverged' &&
      !sync.canRebaseDiverged,
  );
  const triggerResolveBranchConflict = () => {
    if (!onResolveBranchConflict || !baseRepo || !sync.status) return;
    setBranchMenuOpen(false);
    setSecondaryPane(null);
    onResolveBranchConflict({
      baseRepo,
      branch: branchLabel,
      remote: sync.status.remote ?? 'origin',
      remoteBranch: sync.status.remoteBranch ?? branchLabel,
      ahead: sync.status.ahead,
      behind: sync.status.behind,
      dirtyFiles: sync.status.dirtyFiles,
      hasConflict: sync.status.divergedConflict !== false,
      conflictFiles: sync.divergedConflictFiles,
    });
  };
  const triggerOrganizeWorkspace = (scopes: BranchCleanupFocusScopes) => {
    if (!onOrganizeWorkspace || !baseRepo) return;
    setBranchMenuOpen(false);
    setSecondaryPane(null);
    onOrganizeWorkspace({
      baseRepo,
      scopes,
      protectedWorktreePaths: clutter.summary?.protectedWorktreePaths ?? [],
    });
  };

  const canOpenPopover =
    !checkoutBusy &&
    (branchInteractive ||
      (!branchOnly && (!checkboxDisabled || !!cantUseReason || checked || isOneOff || !!existingWorktree)));

  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [secondaryPane, setSecondaryPane] = useState<null | 'guide' | 'cleanup'>(null);
  const [checkingRemote, setCheckingRemote] = useState(false);
  const [branchQuery, setBranchQuery] = useState('');
  const [busyChoicePath, setBusyChoicePath] = useState<string | null>(null);
  const normalizedBranchQuery = branchQuery.trim().toLowerCase();

  const visibleLinkedWorktrees = useMemo(() => {
    if (branchOnly || !linkedWorktrees?.length) return [] as LinkedWorktreeInfo[];
    if (!normalizedBranchQuery) return linkedWorktrees;
    return linkedWorktrees.filter(
      (wt) =>
        wt.branch.toLowerCase().includes(normalizedBranchQuery) ||
        wt.path.toLowerCase().includes(normalizedBranchQuery),
    );
  }, [branchOnly, linkedWorktrees, normalizedBranchQuery]);

  const visibleRemoteBranches = useMemo(() => {
    if (!remoteDefaultBranch) return [] as string[];
    if (!normalizedBranchQuery) return [remoteDefaultBranch];
    return displayBranch(remoteDefaultBranch).toLowerCase().includes(normalizedBranchQuery)
      ? [remoteDefaultBranch]
      : [];
  }, [remoteDefaultBranch, normalizedBranchQuery]);

  const visibleLocalBranches = useMemo(() => {
    if (!normalizedBranchQuery) return localBranchesDeduped;
    return localBranchesDeduped.filter((b) => b.toLowerCase().includes(normalizedBranchQuery));
  }, [localBranchesDeduped, normalizedBranchQuery]);

  type BranchListOption =
    | { kind: 'existing-wt'; key: string; worktree: LinkedWorktreeInfo }
    | { kind: 'remote'; key: string; branch: string }
    | { kind: 'local'; key: string; branch: string };

  const visibleOptions = useMemo<BranchListOption[]>(() => {
    const out: BranchListOption[] = [];
    for (const wt of visibleLinkedWorktrees) {
      out.push({ kind: 'existing-wt', key: `wt:${wt.path}`, worktree: wt });
    }
    for (const b of visibleRemoteBranches) {
      out.push({ kind: 'remote', key: `remote:${b}`, branch: b });
    }
    for (const b of visibleLocalBranches) {
      out.push({ kind: 'local', key: `local:${b}`, branch: b });
    }
    return out;
  }, [visibleLinkedWorktrees, visibleRemoteBranches, visibleLocalBranches]);

  const optionIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    visibleOptions.forEach((opt, idx) => map.set(opt.key, idx));
    return map;
  }, [visibleOptions]);

  const currentOptionIndex = useMemo(() => {
    if (existingWorktree) {
      const idx = visibleOptions.findIndex(
        (opt) => opt.kind === 'existing-wt' && opt.worktree.path === existingWorktree.path,
      );
      if (idx >= 0) return idx;
    }
    const directIdx = visibleOptions.findIndex(
      (opt) => opt.kind !== 'existing-wt' && opt.branch === branchLabel,
    );
    if (directIdx >= 0) return directIdx;
    const normLabel = normalizeLocalBranch(branchLabel);
    if (normLabel) {
      const wtIdx = visibleOptions.findIndex(
        (opt) => opt.kind === 'existing-wt' && normalizeLocalBranch(opt.worktree.branch) === normLabel,
      );
      if (wtIdx >= 0) return wtIdx;
    }
    return -1;
  }, [existingWorktree, visibleOptions, branchLabel]);

  const [activeBranchIndex, setActiveBranchIndex] = useState(0);
  const listboxId = useId();
  const listboxRef = useRef<HTMLDivElement>(null);
  const focusBranchSearch = useCallback((el: HTMLInputElement | null) => {
    el?.focus({ preventScroll: true });
  }, []);
  const noticesRef = useRef<HTMLDivElement>(null);
  const autoLocate = useRef(true);
  const keyboardLocate = useRef(false);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const clampedActiveIndex =
    visibleOptions.length === 0 ? -1 : Math.min(activeBranchIndex, visibleOptions.length - 1);

  const revealBranch = useCallback((index: number) => {
    const list = listboxRef.current;
    const option = optionRefs.current[index];
    if (!list || !option) return;
    const viewport = list.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < viewport.top) list.scrollTop -= viewport.top - row.top;
    else if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
  }, []);

  useEffect(() => {
    if (!branchMenuOpen || secondaryPane !== null || branchesLoading || branchesFailed) return;
    let frame: number;
    const locate = () => {
      if (autoLocate.current) revealBranch(currentOptionIndex);
    };
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(locate);
    });
    frame = requestAnimationFrame(() => {
      const list = listboxRef.current;
      if (!list) return;
      observer.observe(list);
      if (noticesRef.current) observer.observe(noticesRef.current);
      for (const group of list.querySelectorAll('[role="group"]')) observer.observe(group);
      locate();
    });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [
    branchMenuOpen,
    secondaryPane,
    branchesLoading,
    branchesFailed,
    currentOptionIndex,
    revealBranch,
  ]);

  useEffect(() => {
    if (!branchMenuOpen || secondaryPane !== null || !keyboardLocate.current) return;
    const frame = requestAnimationFrame(() => {
      keyboardLocate.current = false;
      revealBranch(clampedActiveIndex);
    });
    return () => cancelAnimationFrame(frame);
  }, [branchMenuOpen, secondaryPane, clampedActiveIndex, revealBranch]);

  useEffect(() => {
    if (!branchMenuOpen || !autoLocate.current || normalizedBranchQuery) return;
    setActiveBranchIndex(currentOptionIndex >= 0 ? currentOptionIndex : 0);
  }, [branchMenuOpen, currentOptionIndex, normalizedBranchQuery]);

  const closeMenu = () => {
    setBranchMenuOpen(false);
    setSecondaryPane(null);
    setBranchQuery('');
    setBusyChoicePath(null);
  };

  const enterExistingWorktree = (wt: LinkedWorktreeInfo) => {
    onSelectExistingWorktree?.({
      path: wt.path,
      branch: wt.branch,
      dirtyFiles: wt.dirtyFiles,
    });
    closeMenu();
  };

  const pickBranch = (branch: string) => {
    if (optionDisabledReason?.(branch)) return;
    onPick(branch);
    closeMenu();
  };

  const handleSelectExistingRow = (wt: LinkedWorktreeInfo) => {
    if (effectiveNewCopyMode) {
      pickBranch(wt.branch);
      return;
    }
    if (existingWorktree?.path === wt.path) {
      closeMenu();
      return;
    }
    const isRunning = wt.sessions.some((s) => s.running);
    if (isRunning) {
      setBusyChoicePath((cur) => (cur === wt.path ? null : wt.path));
      return;
    }
    enterExistingWorktree(wt);
  };

  const activateOption = (opt: BranchListOption) => {
    if (opt.kind === 'existing-wt') {
      handleSelectExistingRow(opt.worktree);
      return;
    }
    pickBranch(opt.branch);
  };

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        autoLocate.current = false;
        keyboardLocate.current = true;
        e.preventDefault();
        if (clampedActiveIndex < 0) return;
        setActiveBranchIndex(
          e.key === 'ArrowDown'
            ? (clampedActiveIndex + 1) % visibleOptions.length
            : (clampedActiveIndex - 1 + visibleOptions.length) % visibleOptions.length,
        );
        return;
      }
      case 'Enter': {
        if (clampedActiveIndex < 0) return;
        e.preventDefault();
        activateOption(visibleOptions[clampedActiveIndex]);
        return;
      }
      default:
        break;
    }
  };

  const handleHeaderRefresh = async () => {
    if (checkingRemote || syncDisabled) return;
    setCheckingRemote(true);
    try {
      await Promise.all([sync.refresh(), clutter.refresh()]);
    } finally {
      setCheckingRemote(false);
    }
  };

  const showBehindBadge =
    sync.visible &&
    !sync.busy &&
    !sync.done &&
    !sync.status?.remoteOnly &&
    (sync.status?.behind ?? 0) > 0 &&
    (!sync.status?.blocked || sync.canRebaseDiverged);
  const showWarningBadge =
    sync.visible && !sync.busy && !sync.done && canAskAgentOnDiverged;

  const capsuleTooltipText = (() => {
    if (!branchOnly && clutter.showRedDot && clutter.summary) {
      if (clutter.summary.countsPartial) return t('newChat.workspaceCleanup.entrySuggestTitle');
      return t('newChat.workspaceCleanup.capsuleRedDotTooltip', {
        branches: clutter.summary.localBranchCount,
        worktrees: clutter.summary.idleWorktreeCount,
      });
    }
    if (showWarningBadge) return t('newChat.workspaceCapsule.tooltipConflict');
    if (showBehindBadge) {
      return t('newChat.workspaceCapsule.tooltipBehind', { count: sync.status?.behind ?? 0 });
    }
    if (branchDisplayLabel === null) return t('newChat.workspaceCapsule.popoverTitle');
    if (readOnlyHead) return t('newChat.branchChip.currentTooltip');
    if (capsuleMode === 'existing' && existingWorktree) {
      return t('newChat.workspaceCapsule.tooltipExisting', {
        path: formatShortWorktreePath(baseRepo, existingWorktree.path),
      });
    }
    if (capsuleMode === 'oneoff') {
      return selectedSparseProfile
        ? t('newChat.workspaceCapsule.tooltipOneOffSparse', { profile: selectedSparseProfile })
        : t('newChat.workspaceCapsule.tooltipOneOff');
    }
    if (effectiveNewCopyMode && selectedSparseProfile) {
      return t('newChat.workspaceCapsule.tooltipNewSparse', { profile: selectedSparseProfile });
    }
    return checked || branchSourceSelected
      ? t('newChat.branchChip.sourceTooltip')
      : t('newChat.branchChip.currentTooltip');
  })();

  const indicatorLabel =
    capsuleMode === 'existing'
      ? t('newChat.workspaceCapsule.pillExisting')
      : capsuleMode === 'oneoff'
        ? t('newChat.workspaceCapsule.pillOneOff')
        : t('newChat.workspaceCapsule.pillNew');

  const indicatorDotClass =
    capsuleMode === 'existing'
      ? 'bg-[var(--status-info)]'
      : capsuleMode === 'oneoff'
        ? 'bg-[var(--warning-accent)]'
        : 'bg-[var(--remote-status-ready)]';

  const hasLeadingContent =
    branchDisplayLabel !== null ||
    (sync.visible && (sync.busy || sync.done)) ||
    showWarningBadge ||
    showBehindBadge;
  const fieldValue = worktreeField
    ? worktreeField.direct ? worktreeField.directLabel : worktreeField.createLabel(branchDisplayLabel ?? branchLabel)
    : branchDisplayLabel;

  const branchTrigger = (
    <button
      type="button"
      aria-disabled={!canOpenPopover}
      aria-busy={checkoutBusy || undefined}
      tabIndex={canOpenPopover ? 0 : -1}
      data-testid="create-agent-branch-chip"
      data-worktree-mode={capsuleMode}
      onMouseEnter={sync.visible ? sync.onHover : undefined}
      onFocus={sync.visible ? sync.onHover : undefined}
      className={cn(
        'relative inline-flex min-w-0 items-center border transition-colors',
        worktreeField ? 'w-full max-w-full overflow-hidden rounded-lg' : 'rounded-full',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--create-agent-focus-ring)]',
        compact
          ? cn(
              'h-[30px] gap-1.5 border-[var(--create-agent-control-border)] bg-[var(--create-agent-control-bg)] px-2.5 text-12 font-medium leading-[1.167] text-[var(--create-agent-control-text)]',
              !worktreeField && (capsuleMode === 'main' ? 'max-w-[260px]' : 'max-w-[280px]'),
            )
          : cn(
              'h-[40px] gap-2 border-[var(--border-default)] bg-[var(--chat-input-bg)] px-3.5 text-13 font-medium text-[var(--text-primary)]',
              capsuleMode === 'main' ? 'max-w-[300px]' : 'max-w-[340px]',
            ),
        capsuleMode === 'oneoff' && 'border-dashed border-[var(--warning-accent)]',
        branchMenuOpen &&
          (compact
            ? 'border-[var(--text-tertiary)] bg-[var(--create-agent-control-bg-hover)]'
            : 'border-[var(--text-tertiary)] bg-[var(--surface-hover)]'),
        canOpenPopover
          ? compact
            ? 'cursor-pointer hover:bg-[var(--create-agent-control-bg-hover)] active:bg-[var(--create-agent-control-bg-pressed)]'
            : 'cursor-pointer hover:bg-[var(--surface-hover)]'
          : 'cursor-default',
      )}
      aria-label={worktreeField?.label ?? t(branchDisplayLabel === null ? 'newChat.workspaceCapsule.popoverTitle' : 'newChat.branchChip.label')}
    >
      {branchDisplayLabel !== null && (
        <>
          <GitBranch
            size={compact ? 12 : 14}
            strokeWidth={1.85}
            aria-hidden
            className="shrink-0 text-[var(--create-agent-control-icon)]"
          />
          <span
            data-testid="create-agent-branch-name"
            className={cn('min-w-0 truncate', worktreeField && 'flex-1 text-left')}
            title={fieldValue ?? undefined}
          >
            {fieldValue}
          </span>
        </>
      )}

      {sync.visible && sync.busy ? (
        <Spinner size={11} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      ) : sync.visible && sync.done ? (
        <Check size={11} strokeWidth={2.5} aria-hidden className="shrink-0 text-[var(--status-success)]" />
      ) : showWarningBadge ? (
        <span
          aria-hidden
          className="inline-flex shrink-0 items-center text-[var(--warning-fg)]"
        >
          <AlertTriangle size={11} strokeWidth={2.1} />
        </span>
      ) : showBehindBadge ? (
        <span
          aria-hidden
          className="inline-flex shrink-0 items-center gap-0.5 text-11 font-medium leading-none tabular-nums text-[var(--text-tertiary)]"
        >
          <ArrowDown size={10} strokeWidth={2.3} />
          {sync.status?.behind}
        </span>
      ) : null}

      {capsuleMode !== 'main' && (
        <>
          {hasLeadingContent && (
            <span aria-hidden className="h-3 w-px shrink-0 bg-[var(--border-default)]" />
          )}
          <span
            data-testid="create-agent-worktree-indicator"
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 text-11 font-medium leading-none',
              capsuleMode === 'oneoff'
                ? 'text-[var(--warning-accent)]'
                : 'text-[var(--text-secondary)]',
            )}
          >
            <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', indicatorDotClass)} />
            <span>{indicatorLabel}</span>
            {effectiveNewCopyMode && selectedSparseProfile && (
              <span
                data-testid="create-agent-worktree-sparse-badge"
                className="max-w-[96px] truncate font-mono text-[var(--text-primary)]"
                title={selectedSparseProfile}
              >
                · {selectedSparseProfile}
              </span>
            )}
          </span>
        </>
      )}

      {checkoutBusy ? (
        <Spinner size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
      ) : canOpenPopover ? (
        <ChevronDown
          size={12}
          strokeWidth={2}
          aria-hidden
          className={cn(
            'shrink-0 text-[var(--create-agent-control-icon)] transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none',
            branchMenuOpen && 'rotate-180',
          )}
        />
      ) : null}

      {!branchOnly && clutter.showRedDot && (
        <span
          data-testid="workspace-clutter-red-dot"
          aria-hidden
          className="pointer-events-none absolute right-0.5 -top-0.5 size-2 rounded-full border-[1.5px] border-[var(--surface)] bg-[var(--error-fg)]"
        />
      )}
    </button>
  );

  const branchTipped = (
    <Tip text={worktreeField ? fieldValue : capsuleTooltipText} disabled={branchMenuOpen}
      contentClassName={worktreeField ? 'whitespace-normal [overflow-wrap:anywhere]' : undefined}>
      {branchTrigger}
    </Tip>
  );

  const hasAnyListItems =
    (linkedWorktrees?.length ?? 0) > 0 || allBranches.length > 0;

  const branchArea = canOpenPopover ? (
    <Popover
      open={branchMenuOpen}
      onOpenChange={(open) => {
        setBranchMenuOpen(open);
        if (open) {
          setSecondaryPane(null);
          setBusyChoicePath(null);
          autoLocate.current = true;
          keyboardLocate.current = false;
          onOpenRequested();
          void sync.refresh();
          void clutter.refresh();
        } else {
          setSecondaryPane(null);
          setBranchQuery('');
          setBusyChoicePath(null);
        }
      }}
    >
      <PopoverTrigger asChild>{branchTipped}</PopoverTrigger>
      <PopoverContent
        style={WINDOW_NO_DRAG_STYLE}
        align="end"
        sideOffset={6}
        onEscapeKeyDown={(e) => {
          if (e.isComposing) {
            e.preventDefault();
            return;
          }
          if (secondaryPane !== null) {
            e.preventDefault();
            setSecondaryPane(null);
          }
        }}
        className="flex max-h-[min(600px,var(--radix-popover-content-available-height))] w-[min(356px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-popover p-0 shadow-[shadow:var(--shadow-menu)]"
      >
        {secondaryPane === 'guide' ? (
          <BranchGuidePane onBack={() => setSecondaryPane(null)} />
        ) : secondaryPane === 'cleanup' && clutter.summary ? (
          <WorkspaceCleanupPane
            baseRepo={baseRepo}
            deviceId={deviceId}
            summary={clutter.summary}
            showRedDot={clutter.showRedDot}
            onBack={() => setSecondaryPane(null)}
            onSnoozeRedDot={() => {
              clutter.snoozeRedDot();
              setSecondaryPane(null);
              toast.info(t('newChat.workspaceCleanup.snoozedToast'));
            }}
            onStartCleanup={triggerOrganizeWorkspace}
            onDirectCleanupDone={() => {
              void clutter.refresh();
              onDirectCleanupDone?.();
            }}
          />
        ) : (
          <div style={WINDOW_NO_DRAG_STYLE} className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] px-3 py-1.5">
              <span className="text-12 font-semibold text-[var(--text-primary)]">
                {worktreeField?.label ?? (branchOnly
                  ? t('newChat.branchChip.label')
                  : t('newChat.workspaceCapsule.popoverTitle'))}
              </span>
              <div className="inline-flex items-center gap-0.5">
                {sync.visible && (
                  <button
                    type="button"
                    data-testid="workspace-sync-header-btn"
                    disabled={checkingRemote || syncDisabled}
                    aria-disabled={checkingRemote || syncDisabled}
                    onClick={() => void handleHeaderRefresh()}
                    aria-label={t('newChat.workspaceCapsule.checkUpdates')}
                    title={t('newChat.workspaceCapsule.checkUpdates')}
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-lg px-1.5 text-11 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Spinner
                      icon={RefreshCw}
                      size={11}
                      spinning={checkingRemote || sync.busy}
                      aria-hidden
                    />
                    <span>
                      {checkingRemote || sync.busy
                        ? t('newChat.workspaceCapsule.checkingUpdates')
                        : t('newChat.workspaceCapsule.checkUpdates')}
                    </span>
                  </button>
                )}
                {!branchOnly && (
                  <button
                    type="button"
                    data-testid="workspace-guide-icon-btn"
                    onClick={() => setSecondaryPane('guide')}
                    aria-label={t('newChat.workspaceCapsule.openGuideAria')}
                    title={t('newChat.workspaceCapsule.openGuideAria')}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    <HelpCircle size={13} aria-hidden />
                  </button>
                )}
              </div>
            </div>

            {!branchOnly && (
              <div className="shrink-0">
                <WorktreeModeCard
                  checked={checked}
                  isOneOff={isOneOff}
                  existingWorktreeBranch={existingWorktree?.branch}
                  existingWorktreePath={
                    existingWorktree
                      ? formatShortWorktreePath(baseRepo, existingWorktree.path)
                      : undefined
                  }
                  onDemand={onDemand}
                  onIsolationChange={onIsolationChange}
                  recommendOnDemand={recommendOnDemand}
                  perProjectScope={perProjectScope}
                  worktreeDefaults={deviceId || readOnlyHead || isOneOff || existingWorktree ? undefined : worktreeDefaults}
                  disabled={checkboxDisabled}
                  returnToMainDisabled={exitDisabled || checkoutBusy}
                  cantUseReason={cantUseReason}
                  detectFailed={detectFailed}
                  onRetryDetect={onRetryDetect}
                  sparseProfiles={sparseProfiles}
                  selectedSparseProfile={selectedSparseProfile}
                  onSparseProfileChange={onSparseProfileChange}
                  sparseProfileLoadFailed={sparseProfileLoadFailed}
                  onRetrySparseProfiles={onRetrySparseProfiles}
                  onUseFullCheckout={onUseFullCheckout}
                  onToggle={onToggle}
                  onReturnToMain={
                    existingWorktree && onSelectExistingWorktree
                      ? () => onSelectExistingWorktree(null)
                      : undefined
                  }
                  onPromoteOneOff={onPromoteOneOff}
                  onCancelOneOff={onCancelOneOff}
                />
              </div>
            )}

            {dirtySourceWorktree && (
              <div className="shrink-0">
                <DirtySourceWorktreeBanner
                  branch={dirtySourceWorktree.branch}
                  dirtyFiles={dirtySourceWorktree.dirtyFiles ?? 0}
                  onEnterExistingWorktree={
                    onSelectExistingWorktree
                      ? () => enterExistingWorktree(dirtySourceWorktree)
                      : undefined
                  }
                />
              </div>
            )}

            {sync.visible && (
              <div className="shrink-0">
                <BranchSyncStatusSection
                  branchLabel={branchLabel}
                  status={sync.status}
                  busy={sync.busy}
                  done={sync.done}
                  errorText={sync.errorText}
                  hint={sync.hint}
                  canRebaseDiverged={sync.canRebaseDiverged}
                  divergedConflictFiles={sync.divergedConflictFiles}
                  canAskAgentOnDiverged={canAskAgentOnDiverged}
                  syncDisabled={syncDisabled}
                  checkoutBusy={checkoutBusy}
                  onSync={(strategy) => void sync.sync(strategy)}
                  onResolveConflict={triggerResolveBranchConflict}
                />
              </div>
            )}

            <div ref={noticesRef} className="shrink-0 empty:hidden px-1 pt-1" data-testid="checkout-menu-notices">
              {menuHeader}
              {worktreeField && <>
                <Button size="sm" variant="secondary" tone="quiet" className="w-full justify-start"
                  aria-pressed={worktreeField.direct} onClick={() => {
                    worktreeField.onChooseDirect();
                    closeMenu();
                  }}>{worktreeField.directLabel}</Button>
                {branchLabel && !allBranches.includes(branchLabel) && <Button size="sm" variant="secondary" tone="quiet"
                  className="w-full justify-start" aria-pressed={!worktreeField.direct} onClick={() => pickBranch(branchLabel)}>
                  {worktreeField.createLabel(branchDisplayLabel ?? branchLabel)}
                </Button>}
              </>}
            </div>

            {!branchInteractive ? branchDisplayLabel !== null && (
              <div className="px-3 py-2.5 text-12 text-[var(--text-secondary)]">
                {t('newChat.workspaceCapsule.branchSwitchReadOnly', { branch: branchDisplayLabel })}
              </div>
            ) : branchesLoading ? (
              <div className="px-3 py-2.5 text-12 text-muted-foreground">
                {t('newChat.branchChip.loading')}
              </div>
            ) : branchesFailed || !hasAnyListItems ? (
              <div className="p-1.5">
                <button
                  type="button"
                  onClick={onRetryBranches}
                  className={cn(
                    'w-full cursor-pointer rounded-lg px-3 py-2 text-left text-12 text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  )}
                >
                  {t('newChat.branchChip.loadFailed')}
                </button>
              </div>
            ) : (
              <>
                <div className="shrink-0 bg-popover px-2.5 py-1.5">
                  <SearchInput
                    surface="panel"
                    inputRef={focusBranchSearch}
                    role="combobox"
                    aria-expanded
                    aria-autocomplete="list"
                    aria-controls={listboxId}
                    aria-activedescendant={
                      clampedActiveIndex >= 0 ? `${listboxId}-option-${clampedActiveIndex}` : undefined
                    }
                    value={branchQuery}
                    onChange={(value) => {
                      autoLocate.current = false;
                      setBranchQuery(value);
                      setActiveBranchIndex(0);
                    }}
                    onKeyDown={onSearchKeyDown}
                    placeholder={t('newChat.branchChip.searchPlaceholder')}
                    aria-label={t('newChat.branchChip.searchPlaceholder')}
                  />
                </div>
                <div
                  ref={listboxRef}
                  onWheel={() => {
                    autoLocate.current = false;
                  }}
                  onTouchMove={() => {
                    autoLocate.current = false;
                  }}
                  onPointerDown={() => {
                    autoLocate.current = false;
                  }}
                  className="min-h-0 max-h-[224px] flex-1 overflow-y-auto px-1.5 pb-1.5"
                  role="listbox"
                  id={listboxId}
                  aria-label={t('newChat.branchChip.label')}
                >
                  {visibleLinkedWorktrees.length > 0 && (
                    <div
                      role="group"
                      data-testid="existing-worktrees-group"
                      aria-label={t('newChat.workspaceCapsule.existingWorktreeGroup')}
                    >
                      <div className="flex items-center justify-between px-2.5 pb-1 pt-1.5 text-11 font-medium text-[var(--text-tertiary)]">
                        <span>{t('newChat.workspaceCapsule.existingWorktreeGroup')}</span>
                        <span className="text-10 font-normal">
                          {effectiveNewCopyMode
                            ? t('newChat.workspaceCapsule.existingGroupHintCopy')
                            : t('newChat.workspaceCapsule.existingGroupHintEnter')}
                        </span>
                      </div>
                      {visibleLinkedWorktrees.map((wt) => {
                        const key = `wt:${wt.path}`;
                        const index = optionIndexByKey.get(key) ?? -1;
                        const isSelected = existingWorktree
                          ? existingWorktree.path === wt.path
                          : effectiveNewCopyMode &&
                            normalizeLocalBranch(branchLabel) === normalizeLocalBranch(wt.branch);
                        const isRunning = wt.sessions.some((s) => s.running);
                        const dirtyFiles = wt.dirtyFiles;
                        const shortPath = formatShortWorktreePath(baseRepo, wt.path);
                        const showBusyChoice = !effectiveNewCopyMode && busyChoicePath === wt.path;

                        return (
                          <div key={key}>
                            <div
                              ref={(el) => {
                                if (index >= 0) optionRefs.current[index] = el;
                              }}
                              id={index >= 0 ? `${listboxId}-option-${index}` : undefined}
                              role="option"
                              data-testid="existing-worktree-option"
                              aria-selected={isSelected}
                              onMouseMove={() => {
                                if (index >= 0) setActiveBranchIndex(index);
                              }}
                              onClick={() => handleSelectExistingRow(wt)}
                              className={cn(
                                'flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-13 text-foreground transition-colors',
                                index === clampedActiveIndex
                                  ? 'bg-accent text-accent-foreground'
                                  : isSelected && 'bg-accent/60',
                              )}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="min-w-0 break-words font-medium">{wt.branch}</span>
                                  <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-[1px] text-10 font-medium text-[var(--status-info)]">
                                    {t('newChat.workspaceCapsule.badgeExistingWorktree')}
                                  </span>
                                  {isRunning && (
                                    <span className="shrink-0 text-10 text-[var(--warning-fg)]">
                                      ● {t('newChat.checkout.running')}
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-x-1 text-10 text-muted-foreground">
                                  <span className="max-w-[160px] truncate font-mono" title={wt.path}>
                                    {shortPath}
                                  </span>
                                  {dirtyFiles !== undefined && (
                                    <>
                                      <span>·</span>
                                      {dirtyFiles > 0 ? (
                                        <span className="text-[var(--warning-fg)]">
                                          {t('newChat.workspaceCapsule.uncommittedCount', {
                                            count: dirtyFiles,
                                          })}
                                          {effectiveNewCopyMode
                                            ? ` · ${t('newChat.workspaceCapsule.notCarriedOverShort')}`
                                            : ''}
                                        </span>
                                      ) : (
                                        <span>{t('newChat.workspaceCapsule.workingTreeClean')}</span>
                                      )}
                                    </>
                                  )}
                                </div>
                              </div>
                              {isSelected && (
                                <Check
                                  size={14}
                                  strokeWidth={2.2}
                                  aria-hidden
                                  className="shrink-0 text-[var(--text-primary)]"
                                />
                              )}
                            </div>
                            {showBusyChoice && (
                              <div
                                data-testid="existing-worktree-busy-choice"
                                className="mx-1.5 mb-1 mt-0.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-2.5 py-2"
                              >
                                <p className="text-11 text-[var(--text-secondary)]">
                                  {t('newChat.workspaceCapsule.existingBusyHint')}
                                </p>
                                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                  {onUseWorktreeOnce && !checkboxDisabled && (
                                    <Button
                                      compact
                                      size="sm"
                                      variant="primary"
                                      data-testid="existing-wt-busy-new-copy"
                                      onClick={() => {
                                        onUseWorktreeOnce(wt.branch);
                                        closeMenu();
                                      }}
                                    >
                                      {t('newChat.workspaceCapsule.useOnceNewCopy')}
                                    </Button>
                                  )}
                                  <Button
                                    compact
                                    size="sm"
                                    variant="secondary"
                                    data-testid="existing-wt-busy-enter"
                                    onClick={() => enterExistingWorktree(wt)}
                                  >
                                    {t('newChat.workspaceCapsule.enterAnyway')}
                                  </Button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {(['remote', 'local'] as const).map((group) => {
                    const values =
                      group === 'remote' ? visibleRemoteBranches : visibleLocalBranches;
                    if (!values.length) return null;
                    const showGroupHeader =
                      Boolean(remoteDefaultBranch) || visibleLinkedWorktrees.length > 0;
                    return (
                      <div key={group} role="group" aria-label={t(`newChat.branchSync.${group}Group`)}>
                        {showGroupHeader && (
                          <div className="flex items-center justify-between px-2.5 pb-1 pt-1.5 text-11 font-medium text-[var(--text-tertiary)]">
                            <span>{t(`newChat.branchSync.${group}Group`)}</span>
                            <span className="text-10 font-normal">
                              {group === 'remote'
                                ? t('newChat.workspaceCapsule.remoteGroupHint')
                                : t('newChat.workspaceCapsule.localGroupHint')}
                            </span>
                          </div>
                        )}
                        {values.map((b) => {
                          const key = `${group}:${b}`;
                          const index = optionIndexByKey.get(key) ?? -1;
                          const isSelected = !worktreeField?.direct && !existingWorktree && b === branchLabel;
                          const isRemoteOption = group === 'remote';
                          const isMainRepoBranch =
                            !isRemoteOption &&
                            !!mainBranch &&
                            b === mainBranch &&
                            (visibleLinkedWorktrees.length > 0 || !!existingWorktree);
                          const autoWorktree = !!optionAutoWorktree?.(b);
                          return (
                            <div
                              key={key}
                              ref={(el) => {
                                if (index >= 0) optionRefs.current[index] = el;
                              }}
                              id={index >= 0 ? `${listboxId}-option-${index}` : undefined}
                              role="option"
                              aria-selected={isSelected}
                              aria-disabled={!!optionDisabledReason?.(b)}
                              onMouseMove={() => {
                                if (index >= 0) setActiveBranchIndex(index);
                              }}
                              onClick={() => pickBranch(b)}
                              className={cn(
                                'flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-13 text-foreground transition-colors',
                                optionDisabledReason?.(b) && 'cursor-default opacity-60',
                                index === clampedActiveIndex
                                  ? 'bg-accent text-accent-foreground'
                                  : isSelected && 'bg-accent/60',
                              )}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <span className="min-w-0 break-words font-medium">
                                    {worktreeField ? worktreeField.createLabel(displayBranch(b)) : displayBranch(b)}
                                  </span>
                                  {isRemoteOption && (
                                    <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-[1px] text-10 font-medium text-[var(--status-success)]">
                                      {t('newChat.workspaceCapsule.badgeRecommended')}
                                    </span>
                                  )}
                                  {isMainRepoBranch && (
                                    <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-[1px] text-10 font-medium text-[var(--text-secondary)]">
                                      {t('newChat.workspaceCapsule.badgeMainDir')}
                                    </span>
                                  )}
                                  {currentBranchRunning && isSelected && (
                                    <span className="shrink-0 text-10 text-[var(--warning-fg)]">
                                      ● {t('newChat.checkout.running')}
                                    </span>
                                  )}
                                </div>
                                {isSelected && sync.details ? (
                                  <div className="mt-0.5 text-11 text-muted-foreground">
                                    {sync.details}
                                  </div>
                                ) : isRemoteOption ? (
                                  <div className="mt-0.5 text-11 text-muted-foreground">
                                    {autoWorktree
                                      ? t('newChat.checkout.remoteAutoWorktreeSub')
                                      : t('newChat.workspaceCapsule.remoteOptionSub')}
                                  </div>
                                ) : null}
                              </div>
                              {isSelected ? (
                                <Check
                                  size={14}
                                  strokeWidth={2.2}
                                  aria-hidden
                                  className="shrink-0 text-[var(--text-primary)]"
                                />
                              ) : autoWorktree && !isRemoteOption && index === clampedActiveIndex ? (
                                <span
                                  aria-hidden
                                  data-testid="branch-option-auto-worktree-hint"
                                  className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-[1px] text-10 font-medium text-[var(--text-secondary)]"
                                >
                                  worktree
                                </span>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
                <div
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                  className={cn(
                    'shrink-0 text-12 text-muted-foreground',
                    visibleOptions.length === 0 && 'px-3 py-2 text-center',
                  )}
                >
                  {visibleOptions.length === 0 ? t('newChat.branchChip.noMatch') : null}
                </div>
              </>
            )}

            {canShowCleanup && (
              <div className="shrink-0">
                <WorkspaceCleanupEntryRow
                  summary={clutter.summary}
                  tier={clutter.tier}
                  showRedDot={clutter.showRedDot}
                  onOpen={() => setSecondaryPane('cleanup')}
                />
              </div>
            )}

            {!branchOnly && (
              <div className="flex shrink-0 items-center border-t border-[var(--border-default)] bg-[var(--surface)] px-3 py-1.5">
                <button
                  type="button"
                  data-testid="workspace-guide-footer-btn"
                  onClick={() => setSecondaryPane('guide')}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded text-11 text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <BookOpen size={12} aria-hidden />
                  <span>{t('newChat.workspaceCapsule.footerGuideCta')}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  ) : (
    branchTipped
  );

  return (
    <div
      data-testid="create-agent-branch-worktree"
      style={WINDOW_NO_DRAG_STYLE}
      className={cn('items-center', worktreeField ? 'flex w-full min-w-0 max-w-full' : 'inline-flex')}
    >
      {branchArea}
    </div>
  );
}
