import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
/**
 * WorktreeChipsRow — folder chip + [分支 │ ☑ worktree] 联合控件。
 *
 * 2026-07(分支外显,Codex 风格)把 Branch 从齿轮 popover 提到独立 chip;
 * 2026-07-28 把 worktree 开关提为一级勾选 chip、齿轮 Advanced popover 移除;
 * 2026-07-29 用户裁决(对齐 Claude Code):分支与 worktree 合并为**一个** pill——
 * 左半分支区、竖分隔线、右半 checkbox + "worktree",两个点击区各管各的。
 *
 * 状态不变量:**持久勾选状态只属于用户显式操作**——
 *   - 系统/环境因素(切项目、探测结果、播种)永远不改持久开关;资格不满足只是
 *     在 OFF 时禁用开启;
 *   - 只有用户显式切换开关或点击「设为默认」时，才写入持久化开关（本机按项目独立记住）;
 *   - 主目录受阻(busy / operation / occupied)或脏改动选择 worktree 时，只进入草稿级
 *     「仅本次新建 worktree」临时态，绝不污染持久化默认开关；
 *   - 已有 linked worktree 的分支默认直接进入原目录，保留未提交改动，不重复创建副本。
 *
 * 2026-08-07 用户裁决(取代 2026-07-29「已 ON 保留关闭入口 + fail-closed」形态):
 * 勾选记忆**只对具备 worktree 资格的目录生效**——
 *   - 探测成功且确认不合格(非 git 仓库 / git 未安装 / 已在 worktree 内)时整条控件
 *     隐藏,发送侧按普通会话放行;记忆本身保留不动,回到合格目录自动恢复;
 *   - 探测进行中 / 探测失败(断线、老端通道缺失等)时**不算**确认不合格:已 ON 则
 *     照旧显示并由上层 fail closed 拦截——一次弱网不能把用户要求的隔离静默降级。
 * 两种状态的区分经 onConfirmedIneligibleChange 上报(null = 尚未确认)。
 *
 * worktree 名称 **自动生成**（不暴露 UI），由 useSuggestName 拉取后透传给上层。
 */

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
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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
} from './BranchWorkspaceSubpanes';
import type { BranchCleanupFocusScopes } from '@/lib/branchCleanupPrompt';
import type { ReactNode } from 'react';
import { useBranches, useDetectCwd, useSuggestName } from '@/hooks/useWorktreeQueries';
import { getProjectPickerDisplayName } from '@/hooks/useProjectPickerOptions';
import { toast } from '@/lib/toast';

export type FolderPickerMode = 'folder' | 'project';

/** Derived for display/creation only; never persisted as a source preference. */
export interface WorktreeDefaultSource {
  baseRepo: string | null;
  deviceId: string | null;
  sourceBranch: string;
}

/** The exact OFF label and its scoped refresh, shared with the explicit-start check. */
export interface CheckoutBranchView {
  cwd: string | null;
  deviceId: string | null;
  /** The displayed branch when a Git repo is confirmed, or `null` when probe settled without a branch chip. */
  displayedBranch: string | null;
  refresh: () => void;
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
  // 接受 null:当 picker 选了"对话(不在项目中)"时,上游需要清掉 workingDir
  // 让 send 流程按 workspaceKind='dialogue' 走。
  onSelectFolder?: (folderPath: string | null) => void;
  folderPickerOpen?: boolean;
  onFolderPickerOpenChange?: (open: boolean) => void;
  folderPickerMode?: FolderPickerMode;
  projectOptions?: readonly FolderPickerOption[];
  /** Phase D — 添加远程项目入口的回调; 上层在 hasAnyAutoConnectHost 为 true
   *  时才传, 透传给 FolderPickerPopover 决定是否渲染按钮。 */
  onAddRemoteProject?: () => void;
  emptyProjectLabel?: string;
  enabled: boolean;
  /**
   * 用户显式拨动开关或点击「设为默认」时写入持久化偏好；
   * 忙碌/脏改动等自动回退不得调用它，只走 one-off 回调。
   */
  onEnabledChange: (v: boolean) => void;
  /** 当前草稿是否处于「仅本次新建 worktree」临时态（不污染持久化偏好）。 */
  isOneOff?: boolean;
  /** 仅本次新建 worktree 的起点分支（优先于持久化源分支记忆）。 */
  oneOffSourceBranch?: string;
  onEnableOneOff?: (branch?: string) => void;
  onCancelOneOff?: () => void;
  onPromoteOneOff?: () => void;
  /** 当前草稿选中的已有 worktree（直接进入该目录工作，不新建副本）。 */
  existingWorktree?: SelectedExistingWorktree | null;
  onSelectExistingWorktree?: (wt: SelectedExistingWorktree | null) => void;
  onReturnToMain?: () => void;
  /** 本机项目按项目独立记忆开关时为 true，用于在开关卡内展示作用域说明。 */
  perProjectScope?: boolean;
  sourceBranch: string;
  onSourceBranchChange: (v: string) => void;
  /** Parent's authoritative preference write state, including remote reconciliation. */
  preferenceSaving?: boolean;
  branchPreferenceSaving?: boolean;
  branchPreferenceError?: boolean;
  onDefaultSourceBranchChange?: (value: WorktreeDefaultSource) => void;
  onCheckoutBranchViewChange?: (value: CheckoutBranchView | null) => void;
  onCheckoutBusyChange?: (busy: boolean) => void;
  onBaseRepoChange?: (baseRepo: string | null) => void;
  /**
   * 被控端是否支持 recoveryKey 预创建回收。null 表示当前探测结果尚未就绪；
   * 上层发送侧必须把非 true 视为不具备该能力。
   */
  onRecoveryKeyDiscardSupportChange?: (supported: boolean | null) => void;
  /**
   * 探测**成功**且确认目录不具备 worktree 资格(非 git 仓库 / git 未安装 / 已在
   * worktree 内)时为 true;null = 探测中或探测失败(未确认,上层必须维持 fail
   * closed)。true 时上层发送门放行普通会话——勾选记忆只对合格目录生效。
   */
  onConfirmedIneligibleChange?: (confirmed: boolean | null) => void;
  onSuggestedNameChange?: (name: string) => void;
  worktreeDisabled?: boolean;
  sshHostId?: string | null;
  sshOwnerGeneration?: number;
  /** Shared creation/environment gate for both halves of the joined control. */
  disabled?: boolean;
  /** Branch preference read/write gate; must not disable the checkbox half. */
  branchDisabled?: boolean;
  /** Checkbox preference write gate; must not disable the branch half. */
  checkboxDisabled?: boolean;
  /**
   * device-link 被控端 deviceId。非空表示 cwd 是被控端路径,git 探测 / 分支列表 /
   * 建议名全部经隧道在被控端执行(本机 git 对远程路径必然误报"不是 git 仓库")。
   */
  deviceLinkDeviceId?: string | null;
  /**
   * relay 或目标设备重连代次。变化时重试远端 git 资格探测，避免一次断线
   * 或超时把 worktree 资格永久缓存成不可用。
   */
  deviceLinkReconnectEpoch?: number;
  /**
   * 渲染变体(2026-07-19 恢复 worktree 入口):统一创建页对齐 Figma 后项目选择
   * 由页面自己的 mode pill 承担,'advancedOnly' 只渲染 [分支 chip][worktree chip]
   * (git 探测/分支/建议名逻辑全保留);缺省 'full' = folder chip + 两 chip 原样。
   */
  variant?: 'full' | 'advancedOnly';
  /** true → 齿轮走 30px 紧凑版 + create-agent 控件 token,与新建页 mode pill 同排对齐。 */
  compact?: boolean;
  /** Optional handoff when a diverged local branch has conflicts or dirty files and user asks Agent to resolve. */
  onResolveBranchConflict?: (info: DivergedBranchResolveInfo) => void;
  /** Optional handoff when user asks AI to audit & tidy accumulated local branches and worktrees. */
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
  sourceBranch,
  onSourceBranchChange,
  preferenceSaving = false,
  branchPreferenceSaving = false,
  branchPreferenceError = false,
  onDefaultSourceBranchChange,
  onCheckoutBusyChange,
  onCheckoutBranchViewChange,
  onBaseRepoChange,
  onRecoveryKeyDiscardSupportChange,
  onConfirmedIneligibleChange,
  onSuggestedNameChange,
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
  // 统一创建页的 project-picker 模式下, cwd 为空表示即将创建纯对话。
  // worktree/branch 依赖真实项目目录,这里隐藏 Advanced 并清掉残留状态。
  const advancedHidden = folderPickerMode === 'project' && !cwd;
  // Identity changes synchronously so an outgoing result cannot appear on the
  // next render, even if the user switches back to a previously visited target.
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
  // 探测成功且三种资格(已装 git / 是 git 仓库 / 未嵌套)同时满足为 true;
  // detect.data 未到达(探测中/失败)时为 null——与「确认不合格」不同,后者必须
  // fail closed。baseRepo 与 confirmedIneligible 皆从此派生,保证两处使用同一条件。
  const gitEligible: boolean | null = detect.data
    ? detect.data.gitInstalled && detect.data.isGitRepo && !detect.data.isInsideWorktree
    : null;
  const baseRepo = gitEligible ? (detect.data!.repoRoot ?? null) : null;
  const confirmedIneligible: boolean | null = detect.data ? !gitEligible : null;

  // 只有明确具备 worktree 资格的仓库才向发送侧提供 repoRoot。发送 / Goal 的 ON 门
  // 据此 fail closed，不能静默降级。useDetectCwd 同时按 {cwd, deviceId} 做 render
  // 阶段 fence，切目标时这里先写 null。
  useLayoutEffect(() => {
    onBaseRepoChange?.(baseRepo);
    onRecoveryKeyDiscardSupportChange?.(
      detect.data ? detect.data.supportsRecoveryKeyDiscard === true : null,
    );
    onConfirmedIneligibleChange?.(confirmedIneligible);
  }, [
    baseRepo,
    detect.data,
    // confirmedIneligible 从 detect.data 纯派生，同一 render 下与 detect.data 同步变化；
    // 保留仅满足 exhaustive-deps lint，运行时不会独立触发此 effect。
    confirmedIneligible,
    onBaseRepoChange,
    onRecoveryKeyDiscardSupportChange,
    onConfirmedIneligibleChange,
  ]);

  const cantUseReason = useMemo<string | null>(() => {
    if (detect.loading) return t('newChat.worktree.detecting');
    if (!detect.data) {
      // 探测失败(非 loading 且无回包):与「确认非 git」不同,这里维持 fail closed,
      // 控件保留、给出失败原因,不能让一次断线看起来像"目录不合格被隐藏"。
      // worktreeDisabled 时根本没发起探测(hook 收到 null),不属于失败。
      return cwd && !worktreeDisabled ? t('newChat.worktree.detectFailed') : null;
    }
    const d = detect.data;
    if (!d.gitInstalled) return t('newChat.worktree.gitMissing');
    if (!d.isGitRepo) return t('newChat.worktree.notGitRepo');
    // 2026-08-07 裁决:isInsideWorktree 时 confirmedIneligible=true → 整条控件隐藏,
    // 此分支的 tooltip 当前不可达,但保留以解耦 cantUseReason 与控件显隐逻辑。
    if (d.isInsideWorktree) return t('newChat.worktree.alreadyInWorktree');
    return null;
  }, [cwd, detect.data, detect.loading, t, worktreeDisabled]);

  const environmentDisabled =
    worktreeDisabled || !!cantUseReason || detect.loading || !cwd || baseRepo === null;
  const [internalMainOnce, setInternalMainOnce] = useState(false);
  const enabledForDraft = enabled && !internalMainOnce;
  const switchDisabled = disabled || checkboxDisabled || (environmentDisabled && !enabledForDraft);

  // 状态不变量:这里**没有**任何自动改写 enabled 的 effect——勾选状态只属于用户,
  // 资格不满足时 OFF 不能开启；已 ON 必须仍能显式关闭，发送侧同时保留输入并阻塞创建。

  // Standalone fallback state when a caller/test omits controlled one-off / existing-worktree props.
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
  // 分支列表懒加载 latch:worktree 未开时不预拉,首次点开分支 chip 菜单才拉,
  // 之后保持订阅(baseRepo 变化由 hook 自身依赖触发重拉)。
  const [branchListWanted, setBranchListWanted] = useState(false);
  const branches = useBranches(
    effectiveWorktreeEnabled || branchListWanted ? baseRepo : null,
    deviceLinkDeviceId,
  );
  const suggested = useSuggestName(effectiveWorktreeEnabled ? baseRepo : null, deviceLinkDeviceId);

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

  // project 模式下 cwd 为空就是"对话"默认上下文,但 chip 仍可打开 picker
  // 切到项目;folder 模式保留原来的"选择文件夹"语义。
  const folderSelectLabel =
    folderPickerMode === 'project' && !cwd
      ? (emptyProjectLabel ?? t('newChat.folderPicker.dialogue'))
      : folderPickerMode === 'project'
        ? t('newChat.folderPicker.selectProject')
        : t('newChat.folderPicker.selectFolder');

  // ── 分支 chip 状态 ──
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
      // Older controlled computers have no checkout status. Refresh their
      // existing probe (and the branch list only if it was already requested).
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
  // 确认不合格(2026-08-07 裁决)→ 整条控件隐藏,勾选记忆保留、发送侧放行普通会话;
  // 探测中/失败(confirmedIneligible === null)时已 ON 仍显示,由上层 fail closed。
  const showBranchChip =
    !advancedHidden &&
    confirmedIneligible !== true &&
    (enabledForDraft || effectiveOneOff || !!effectiveExistingWorktree || !!detect.data?.isGitRepo);
  // 分支选择与 checkbox 是两条独立轴；仅环境不具备 worktree 资格或创建在途时禁用。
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

  /** P0-1: fallback activates one-off draft worktree ONLY; never mutates saved preferences. */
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
  // Reconcile selected existing worktree if it disappears after direct cleanup or external removal.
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
          perProjectScope={perProjectScope && !deviceLinkDeviceId}
          branchSourceSelected={effectiveWorktreeEnabled && !!(effectiveOneOffBranch || sourceBranch)}
          branchInteractive={branchInteractive}
          checkoutBusy={checkout.busy}
          checkboxDisabled={switchDisabled || checkout.busy}
          exitDisabled={disabled || checkout.busy || preferenceSaving}
          cantUseReason={cantUseReason ?? undefined}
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
            void checkout.refresh();
            setBranchListWanted(true);
            // 打开菜单时在后台刷新分支列表（若上次拉取失败也会顺带重试）。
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

  // advancedOnly:项目选择交给页面自己的 pill,这里出 [分支 │ ☑ worktree] 联合控件
  // (cwd 为空时不渲染；环境失效但记忆仍 ON 时保留关闭入口)。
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
          // "对话(不在项目中)" 入口:把 cwd 清掉,上游按 workspaceKind='dialogue'
          // 走 send 流程;不写 recent(它不是个真目录)。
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

// ── 主操作：folder chip（42px 大 chip） ──────────────────────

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
          {/* project 模式占位 label "对话"(CJK)视觉重心比 icon 偏高,nudge 1px
              居中;选中项目后(cwd 有值)项目名多为英文/混排,保持默认基线。 */}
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

// ── 单胶囊工作区与分支控件(2026-11-28 用户裁决:单胶囊 + 弹层渐进披露 + 分级 AI 整理) ──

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
  branchSourceSelected,
  branchInteractive,
  checkoutBusy = false,
  checkboxDisabled,
  exitDisabled = false,
  cantUseReason,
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
}: {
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
  /** Display text only; branchLabel remains the selection value. */
  branchDisplayLabel?: string | null;
  /** The actual branch checked out in the main repository directory. */
  mainBranch?: string;
  branchOnly?: boolean;
  readOnlyHead?: boolean;
  branches: string[];
  branchesLoading: boolean;
  /** 上次分支列表请求失败(区分于"仓库没分支"),菜单给重试入口。 */
  branchesFailed: boolean;
  onRetryBranches: () => void;
  /** worktree 开关状态(工作端记忆原样直出;禁用时也照常显示,不做视觉造假)。 */
  checked: boolean;
  /** 当前草稿是否为「仅本次新建 worktree」临时态（不改持久默认）。 */
  isOneOff?: boolean;
  /** 当前草稿是否直接进入某个已有 worktree。 */
  existingWorktree?: SelectedExistingWorktree | null;
  /** 后端探测到的当前仓库所有 linked worktree（供直接进入与脏源提醒）。 */
  linkedWorktrees?: LinkedWorktreeInfo[];
  /** 是否按项目独立保存开关，用于在卡片内展示说明。 */
  perProjectScope?: boolean;
  /** 用户是否已经显式选择过源分支(用于区分 tooltip 与首次展示的当前 HEAD)。 */
  branchSourceSelected: boolean;
  /** 分支列表是否可交互(与 worktree 开关独立)。 */
  branchInteractive: boolean;
  /** Preserve the chevron slot while checkout temporarily disables the menu. */
  checkoutBusy?: boolean;
  checkboxDisabled?: boolean;
  exitDisabled?: boolean;
  cantUseReason?: string;
  onPick: (branch: string) => void;
  onSelectExistingWorktree?: (wt: SelectedExistingWorktree | null) => void;
  onUseWorktreeOnce?: (branch?: string) => void;
  onCancelOneOff?: () => void;
  onPromoteOneOff?: () => void;
  onDirectCleanupDone?: () => void;
  /** 菜单打开时刷新分支列表和切换资格。 */
  onOpenRequested: () => void;
  /** Switch 与显式「设为默认」共用的偏好写入路径。 */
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

  // 单胶囊下 worktree Switch 在弹层内，因此只要具备分支交互或可看/切 worktree 开关，胶囊就允许打开弹层。
  const canOpenPopover =
    !checkoutBusy &&
    (branchInteractive ||
      (!branchOnly && (!checkboxDisabled || !!cantUseReason || checked || isOneOff || !!existingWorktree)));

  // 分支菜单内搜索词(2026-08-20 用户裁决:对齐 Codex 分支选择器,菜单顶部加搜索框)。
  // 菜单关闭即清空——搜索只是本次挑选的临时过滤,不是需要记忆的偏好。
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

  // 组合框键盘导航(2026-09-08 Codex review:改用 aria-activedescendant 组合框结构):
  // 焦点始终留在输入框,方向键只移动高亮项,Enter 选中高亮项——不再依赖菜单
  // typeahead 或焦点冒泡,可打印字符输入与选项导航各走各的,互不干扰。
  const [activeBranchIndex, setActiveBranchIndex] = useState(0);
  const listboxId = useId();
  const listboxRef = useRef<HTMLDivElement>(null);
  // Refreshes must not steal keyboard focus from the menu's existing actions.
  const focusBranchSearch = useCallback((el: HTMLInputElement | null) => {
    el?.focus({ preventScroll: true });
  }, []);
  const noticesRef = useRef<HTMLDivElement>(null);
  const autoLocate = useRef(true);
  const keyboardLocate = useRef(false);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  // 过滤后列表可能变短,钳住下标避免指向已不可见的项;空列表用 -1 表示无高亮。
  const clampedActiveIndex =
    visibleOptions.length === 0 ? -1 : Math.min(activeBranchIndex, visibleOptions.length - 1);

  const revealBranch = useCallback((index: number) => {
    const list = listboxRef.current;
    const option = optionRefs.current[index];
    if (!list || !option) return;
    const viewport = list.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    // Nearest-edge scrolling limited to the list, never the surrounding page.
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
      return t('newChat.workspaceCapsule.tooltipOneOff');
    }
    return checked || branchSourceSelected
      ? t('newChat.branchChip.sourceTooltip')
      : t('newChat.branchChip.currentTooltip');
  })();

  const canExitMode =
    !checkoutBusy &&
    !exitDisabled &&
    (capsuleMode === 'existing'
      ? !!onSelectExistingWorktree
      : capsuleMode === 'oneoff'
        ? !!onCancelOneOff
        : capsuleMode === 'new' && !checkboxDisabled);

  const exitTooltipText =
    capsuleMode === 'existing'
      ? t('newChat.workspaceCapsule.exitExistingAria')
      : capsuleMode === 'oneoff'
        ? t('newChat.workspaceCapsule.exitOneOffAria')
        : t('newChat.workspaceCapsule.exitNewAria');

  const handleExitMode = () => {
    if (capsuleMode === 'existing') {
      onSelectExistingWorktree?.(null);
      return;
    }
    if (capsuleMode === 'oneoff') {
      onCancelOneOff?.();
      return;
    }
    if (capsuleMode === 'new') {
      onToggle(false);
    }
  };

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

  const branchTrigger = (
    <button
      type="button"
      aria-disabled={!canOpenPopover}
      aria-busy={checkoutBusy || undefined}
      tabIndex={canOpenPopover ? 0 : -1}
      data-testid="create-agent-branch-chip"
      onMouseEnter={sync.visible ? sync.onHover : undefined}
      onFocus={sync.visible ? sync.onHover : undefined}
      className={cn(
        'relative inline-flex min-w-0 items-center transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--create-agent-focus-ring)]',
        capsuleMode === 'main'
          ? cn(
              'rounded-full border',
              compact
                ? 'h-[30px] max-w-[260px] gap-1.5 border-[var(--create-agent-control-border)] bg-[var(--create-agent-control-bg)] px-2.5 text-12 font-medium leading-[1.167] text-[var(--create-agent-control-text)]'
                : 'h-[40px] max-w-[300px] gap-2 border-[var(--border-default)] bg-[var(--chat-input-bg)] px-3.5 text-13 font-medium text-[var(--text-primary)]',
              branchMenuOpen &&
                (compact
                  ? 'border-[var(--text-tertiary)] bg-[var(--create-agent-control-bg-hover)]'
                  : 'border-[var(--text-tertiary)] bg-[var(--surface-hover)]'),
            )
          : cn(
              'h-full',
              canExitMode ? 'rounded-l-full' : 'rounded-full',
              compact ? 'gap-1.5 pl-2.5 pr-1.5' : 'gap-2 pl-3.5 pr-2',
            ),
        canOpenPopover
          ? compact
            ? 'cursor-pointer hover:bg-[var(--create-agent-control-bg-hover)] active:bg-[var(--create-agent-control-bg-pressed)]'
            : 'cursor-pointer hover:bg-[var(--surface-hover)]'
          : 'cursor-default',
      )}
      aria-label={t(branchDisplayLabel === null ? 'newChat.workspaceCapsule.popoverTitle' : 'newChat.branchChip.label')}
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
            className="min-w-0 truncate"
            title={branchDisplayLabel}
          >
            {branchDisplayLabel}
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
          className="inline-flex shrink-0 items-center rounded-full bg-[var(--warning-bg-soft)] px-1 py-[1px] text-[var(--warning-fg)]"
        >
          <AlertTriangle size={11} strokeWidth={2.1} />
        </span>
      ) : showBehindBadge ? (
        <span
          aria-hidden
          className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--surface-chip)] px-1.5 py-[1px] text-10 font-medium leading-none text-[var(--text-secondary)]"
        >
          <ArrowDown size={9} strokeWidth={2.3} />
          {sync.status?.behind}
        </span>
      ) : null}

      {capsuleMode !== 'main' && (
        <span
          data-testid="create-agent-worktree-indicator"
          className={cn(
            'inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full px-1.5 text-10 font-medium leading-none',
            capsuleMode === 'oneoff'
              ? 'bg-[var(--warning-bg-soft)] text-[var(--warning-accent)]'
              : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
          )}
        >
          <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', indicatorDotClass)} />
          <span>{indicatorLabel}</span>
        </span>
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

      {capsuleMode === 'main' && !branchOnly && clutter.showRedDot && (
        <span
          data-testid="workspace-clutter-red-dot"
          aria-hidden
          className="pointer-events-none absolute -right-0.5 -top-0.5 size-2 rounded-full border-[1.5px] border-[var(--surface)] bg-[var(--error-fg)]"
        />
      )}
    </button>
  );

  const branchTipped = (
    <Tip text={capsuleTooltipText} disabled={branchMenuOpen}>
      {branchTrigger}
    </Tip>
  );

  const renderCapsule = (insidePopover: boolean) => {
    const triggerNode = insidePopover ? (
      <PopoverTrigger asChild>{branchTipped}</PopoverTrigger>
    ) : (
      branchTipped
    );
    if (capsuleMode === 'main') return triggerNode;

    const pill = (
      <div
        data-testid="create-agent-branch-capsule"
        data-worktree-mode={capsuleMode}
        className={cn(
          'relative inline-flex min-w-0 items-center rounded-full border transition-colors',
          compact
            ? 'h-[30px] max-w-[310px] border-[var(--create-agent-control-border)] bg-[var(--create-agent-control-bg)] text-12 font-medium leading-[1.167] text-[var(--create-agent-control-text)]'
            : 'h-[40px] max-w-[360px] border-[var(--border-default)] bg-[var(--chat-input-bg)] text-13 font-medium text-[var(--text-primary)]',
          capsuleMode === 'oneoff' && 'border-dashed border-[var(--warning-accent)]',
          branchMenuOpen &&
            (compact
              ? 'border-[var(--text-tertiary)] bg-[var(--create-agent-control-bg-hover)]'
              : 'border-[var(--text-tertiary)] bg-[var(--surface-hover)]'),
        )}
      >
        {triggerNode}
        {canExitMode && (
          <Tip text={exitTooltipText} disabled={branchMenuOpen}>
            <button
              type="button"
              data-testid="create-agent-worktree-exit"
              aria-label={exitTooltipText}
              onClick={handleExitMode}
              className={cn(
                'inline-flex h-full shrink-0 cursor-pointer items-center justify-center rounded-r-full border-l border-[var(--border-default)] text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--create-agent-focus-ring)]',
                compact ? 'px-1.5' : 'px-2',
              )}
            >
              <X size={compact ? 11 : 12} strokeWidth={2.1} aria-hidden />
            </button>
          </Tip>
        )}
        {!branchOnly && clutter.showRedDot && (
          <span
            data-testid="workspace-clutter-red-dot"
            aria-hidden
            className="pointer-events-none absolute -right-0.5 -top-0.5 size-2 rounded-full border-[1.5px] border-[var(--surface)] bg-[var(--error-fg)]"
          />
        )}
      </div>
    );

    return insidePopover ? <PopoverAnchor asChild>{pill}</PopoverAnchor> : pill;
  };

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
      {renderCapsule(true)}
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
            {/* Popover Header */}
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] px-3 py-1.5">
              <span className="text-12 font-semibold text-[var(--text-primary)]">
                {branchOnly
                  ? t('newChat.branchChip.label')
                  : t('newChat.workspaceCapsule.popoverTitle')}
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

            {/* Worktree Isolation Switch Card */}
            {!branchOnly && (
              <div className="shrink-0">
                <WorktreeModeCard
                  checked={checked}
                  isOneOff={isOneOff}
                  existingWorktreeBranch={existingWorktree?.branch}
                  perProjectScope={perProjectScope}
                  disabled={checkboxDisabled}
                  cantUseReason={cantUseReason}
                  onToggle={onToggle}
                  onPromoteOneOff={onPromoteOneOff}
                  onCancelOneOff={onCancelOneOff}
                />
              </div>
            )}

            {/* P0-2: Anti-misleading banner when creating a new copy from a branch with uncommitted edits elsewhere */}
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

            {/* Contextual Sync Status Section (Plain language + expandable technical details) */}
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

            {/* Existing checkout notices (stashes, running-branch blocks, etc.) */}
            <div ref={noticesRef} className="shrink-0 empty:hidden px-1 pt-1" data-testid="checkout-menu-notices">
              {menuHeader}
            </div>

            {/* Branch Search & List */}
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
                  {/* Group 1: Existing linked worktrees */}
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

                  {/* Group 2 & 3: Remote default & local branches */}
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
                          const isSelected = !existingWorktree && b === branchLabel;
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
                                    {displayBranch(b)}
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

            {/* Conditional Workspace Cleanup Entry (L1 suggest / L2 urgent; hidden at L0 healthy) */}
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

            {/* Popover Footer: Beginner Guide Entry */}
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
    renderCapsule(false)
  );

  return (
    <div
      data-testid="create-agent-branch-worktree"
      style={WINDOW_NO_DRAG_STYLE}
      className="inline-flex items-center"
    >
      {branchArea}
    </div>
  );
}
