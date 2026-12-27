import type { WorktreeMode } from '@cindy/maker-shared/worktree-paths';
import { readWorktreeCandidates } from '@/lib/worktreeStorageReads';
import { formatMeasuredWorktreeBytes } from '@/components/status/worktreeStorageModel';
import { applyCandidateSize, measureCandidateSizes } from '@/components/status/worktreeCandidateSizes';
import { useWorktreeStorageVisibility } from '@/hooks/useWorktreeStorageVisibility';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowDownCircle,
  ArrowLeft,
  Check,
  ChevronRight,
  Info,
  Lock,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tooltip } from '@/components/ui/tooltip';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  cleanupWorktreeBatches,
  selectWorktreeCleanupFailureToastKey,
} from '@/lib/worktreeCleanupBatches';
import type { BranchSyncStatus } from '../../../shared/worktreeBranchSync';
import type { WorktreeSparseProfileOption } from '../../../shared/worktreeSparseProfile';
import {
  WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS,
  type WorktreeAutoCleanupDays,
  type WorktreeAutoCleanupPolicy,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupCandidatesResponse,
  type WorkspaceClutterSummary,
  type WorkspaceClutterTier,
} from '../../../shared/worktreeWorkspaceClutter';
import type { BranchCleanupFocusScopes } from '@/lib/branchCleanupPrompt';

export interface WorktreeModeCardProps {
  checked: boolean;
  isOneOff?: boolean;
  existingWorktreeBranch?: string | null;
  existingWorktreePath?: string;
  perProjectScope?: boolean;
  worktreeDefaults?: {
    mode: WorktreeMode;
    overridden: boolean;
    onChange: (mode: WorktreeMode) => void;
    onReset: () => void;
  };
  onDemand?: boolean;
  recommendOnDemand?: boolean;
  onIsolationChange?: (onDemand: boolean) => void;
  disabled?: boolean;
  returnToMainDisabled?: boolean;
  cantUseReason?: string;
  detectFailed?: boolean;
  onRetryDetect?: () => void;
  sparseProfiles?: readonly WorktreeSparseProfileOption[];
  selectedSparseProfile?: string | null | undefined;
  onSparseProfileChange?: (profileId: string | null) => void;
  sparseProfileLoadFailed?: boolean;
  onRetrySparseProfiles?: () => void;
  onUseFullCheckout?: () => void;
  onToggle: (next: boolean) => void;
  onReturnToMain?: () => void;
  onPromoteOneOff?: () => void;
  onCancelOneOff?: () => void;
}

const FULL_WORKTREE_SCOPE_VALUE = '__full__';

export function WorktreeModeCard({
  checked,
  isOneOff = false,
  existingWorktreeBranch,
  existingWorktreePath,
  perProjectScope = false,
  worktreeDefaults,
  onDemand = false,
  recommendOnDemand,
  onIsolationChange,
  disabled,
  returnToMainDisabled,
  cantUseReason,
  detectFailed = false,
  onRetryDetect,
  sparseProfiles,
  selectedSparseProfile,
  onSparseProfileChange,
  sparseProfileLoadFailed = false,
  onRetrySparseProfiles,
  onUseFullCheckout,
  onToggle,
  onReturnToMain,
  onPromoteOneOff,
  onCancelOneOff,
}: WorktreeModeCardProps) {
  const { t } = useTranslation();
  const [explainOpen, setExplainOpen] = useState(false);

  const effectiveChecked = checked || isOneOff;

  const switchEl = (
    <Switch
      data-testid="create-agent-worktree-chip"
      checked={effectiveChecked}
      disabled={disabled}
      onCheckedChange={(next) => {
        if (isOneOff && !next && onCancelOneOff) {
          onCancelOneOff();
          return;
        }
        onToggle(next);
      }}
      aria-label={t('newChat.worktree.toggleAria')}
    />
  );

  const descriptionText = isOneOff
    ? t('newChat.workspaceCapsule.worktreeOneOffDesc')
    : effectiveChecked
      ? t('newChat.workspaceCapsule.worktreeOnDesc')
      : existingWorktreeBranch
        ? t('newChat.workspaceCapsule.worktreeExistingDesc')
        : t('newChat.workspaceCapsule.worktreeOffDesc');

  const modeBody = (
    <>
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-12 font-medium text-[var(--text-primary)]">
              {t('newChat.workspaceCapsule.worktreeTitle')}
            </span>
            <span className="rounded bg-[var(--surface-chip)] px-1.5 py-[1px] font-mono text-10 font-medium text-[var(--text-secondary)]">
              worktree
            </span>
            {isOneOff && (
              <span
                data-testid="worktree-oneoff-badge"
                className="rounded-full bg-[var(--warning-bg-soft)] px-1.5 py-[1px] text-10 font-medium text-[var(--warning-accent)]"
              >
                {t('newChat.workspaceCapsule.oneOffBadge')}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-11 leading-[1.4] text-[var(--text-secondary)]">
            {descriptionText}
          </p>
        </div>
        {disabled && cantUseReason ? (
          <Tooltip.Root>
            <Tooltip.Trigger asChild>
              <span className="inline-flex shrink-0" tabIndex={0}>
                {switchEl}
              </span>
            </Tooltip.Trigger>
            <Tooltip.Content side="top">{cantUseReason}</Tooltip.Content>
          </Tooltip.Root>
        ) : (
          <div className="shrink-0 pt-0.5">{switchEl}</div>
        )}
      </div>

      {effectiveChecked && !isOneOff && onIsolationChange && (
        <div className="mt-2">
          <SegmentedControl
            density="sm"
            fullWidth
            disabled={disabled}
            aria-label={t('newChat.workspaceCapsule.worktreeTitle')}
            value={onDemand ? 'on-demand' : 'immediate'}
            onValueChange={(next) => onIsolationChange(next === 'on-demand')}
            options={[
              {
                value: 'on-demand',
                label: t('newChat.workspaceCapsule.isolateOnDemand'),
                'data-testid': 'worktree-on-demand',
              },
              {
                value: 'immediate',
                label: t('newChat.workspaceCapsule.isolateNow'),
                'data-testid': 'worktree-immediate',
              },
            ]}
          />
          <p className="mt-1.5 text-11 leading-[1.4] text-[var(--text-secondary)]">
            {onDemand
              ? t('newChat.workspaceCapsule.onDemandHint')
              : t('newChat.workspaceCapsule.immediateHint')}
            {recommendOnDemand && <span className="block">{t('newChat.workspaceCapsule.slowProjectHint')}</span>}
          </p>
        </div>
      )}

      {effectiveChecked && sparseProfiles && sparseProfiles.length > 0 && onSparseProfileChange && (
        <div
          data-testid="worktree-sparse-profile-picker"
          className="mt-2 border-t border-[var(--border-default)] pt-2"
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-11 font-medium text-[var(--text-secondary)]">
              {t('newChat.workspaceCapsule.sparseScopeLabel')}
            </span>
            {selectedSparseProfile && (
              <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-[1px] text-10 font-medium text-[var(--status-success)]">
                {t('newChat.workspaceCapsule.sparseScopeFastBadge')}
              </span>
            )}
          </div>
          <Select
            id="worktree-sparse-profile-select"
            size="compact"
            width="full"
            truncateOptions
            disabled={disabled}
            label={t('newChat.workspaceCapsule.sparseScopeLabel')}
            value={selectedSparseProfile ?? FULL_WORKTREE_SCOPE_VALUE}
            onValueChange={(value) => {
              onSparseProfileChange(value === FULL_WORKTREE_SCOPE_VALUE ? null : value);
            }}
            options={[
              {
                value: FULL_WORKTREE_SCOPE_VALUE,
                label: t('newChat.workspaceCapsule.sparseScopeFullLabel'),
                description: t('newChat.workspaceCapsule.sparseScopeFullDesc'),
              },
              ...sparseProfiles.map((profile) => ({
                value: profile.id,
                label: profile.label ? `${profile.label} (${profile.id})` : profile.id,
                description: profile.summary,
                endAdornment: profile.pathCount > 0 ? (
                  <span className="rounded bg-[var(--surface-chip)] px-1.5 py-[1px] text-10 text-[var(--text-tertiary)]">
                    {t('newChat.workspaceCapsule.sparsePathCount', { count: profile.pathCount })}
                  </span>
                ) : undefined,
              })),
            ]}
          />
        </div>
      )}

      {detectFailed && onRetryDetect && (
        <div
          data-testid="worktree-detect-error"
          className="mt-2 border-t border-[var(--border-default)] pt-2"
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle size={12} className="mt-[2px] shrink-0 text-[var(--warning-accent)]" aria-hidden />
            <p className="text-11 leading-[1.4] text-[var(--text-secondary)]">
              {t('newChat.worktree.detectFailed')}
            </p>
          </div>
          <div className="mt-1.5 flex items-center gap-1.5">
            <Button
              compact
              size="sm"
              variant="secondary"
              tone="quiet"
              data-testid="worktree-detect-retry-btn"
              onClick={onRetryDetect}
            >
              {t('commonUi.retry')}
            </Button>
          </div>
        </div>
      )}

      {effectiveChecked && sparseProfileLoadFailed && (
        <div
          data-testid="worktree-sparse-profile-error"
          className="mt-2 border-t border-[var(--border-default)] pt-2"
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle size={12} className="mt-[2px] shrink-0 text-[var(--warning-accent)]" aria-hidden />
            <p className="text-11 leading-[1.4] text-[var(--text-secondary)]">
              {t('newChat.workspaceCapsule.sparseScopeLoadFailed')}
            </p>
          </div>
          <div className="mt-1.5 flex items-center gap-1.5">
            {onUseFullCheckout && (
              <Button
                compact
                size="sm"
                variant="secondary"
                data-testid="worktree-sparse-use-full-btn"
                disabled={disabled}
                onClick={onUseFullCheckout}
              >
                {t('newChat.workspaceCapsule.sparseScopeFullLabel')}
              </Button>
            )}
            {onRetrySparseProfiles && (
              <Button
                compact
                size="sm"
                variant="secondary"
                tone="quiet"
                data-testid="worktree-sparse-retry-btn"
                disabled={disabled}
                onClick={onRetrySparseProfiles}
              >
                {t('newChat.workspaceCapsule.sparseScopeRetry')}
              </Button>
            )}
          </div>
        </div>
      )}

      {isOneOff && (onPromoteOneOff || onCancelOneOff) && (
        <div className="mt-2 flex items-center justify-between gap-2 border-t border-dashed border-[var(--border-default)] pt-1.5">
          <span className="whitespace-nowrap text-11 text-[var(--warning-accent)]">
            {t('newChat.workspaceCapsule.oneOffDefaultUnchanged')}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {onPromoteOneOff && (
              <Button
                compact
                size="sm"
                variant="secondary"
                data-testid="worktree-promote-oneoff-btn"
                onClick={onPromoteOneOff}
              >
                {t('newChat.workspaceCapsule.setAsDefault')}
              </Button>
            )}
            {onCancelOneOff && (
              <Button
                compact
                size="sm"
                tone="quiet"
                data-testid="worktree-cancel-oneoff-btn"
                onClick={onCancelOneOff}
              >
                {t('commonUi.confirmDialog.cancel')}
              </Button>
            )}
          </div>
        </div>
      )}

      {worktreeDefaults && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-2">
          <div className="min-w-0 flex-1">
            <div className="text-11 font-medium text-[var(--text-primary)]">
              {t('newChat.workspaceCapsule.globalDefault')}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-11 text-[var(--text-secondary)]">
              {worktreeDefaults.overridden ? (
                <>
                  <span>{t('newChat.workspaceCapsule.projectOverride')}</span>
                  <Button compact size="sm" tone="quiet" disabled={disabled} onClick={worktreeDefaults.onReset}>
                    {t('newChat.workspaceCapsule.followDefault')}
                  </Button>
                </>
              ) : t('newChat.workspaceCapsule.followsDefault')}
            </div>
          </div>
          <Select
            size="compact"
            className="max-w-[55%]"
            label={t('newChat.workspaceCapsule.globalDefault')}
            value={worktreeDefaults.mode}
            disabled={disabled}
            onValueChange={mode => {
              if (mode === 'main' || mode === 'on-demand' || mode === 'immediate') worktreeDefaults.onChange(mode);
            }}
            options={[
              { value: 'main', label: t('newChat.workspaceCapsule.compareDirectTitle') },
              { value: 'on-demand', label: t('newChat.workspaceCapsule.isolateOnDemand') },
              { value: 'immediate', label: t('newChat.workspaceCapsule.isolateNow') },
            ]}
          />
        </div>
      )}

      <div className="mt-1.5 flex items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={explainOpen}
          onClick={() => setExplainOpen((v) => !v)}
          className="inline-flex items-center gap-1 rounded text-11 font-medium text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <ChevronRight
            size={11}
            strokeWidth={2.2}
            aria-hidden
            className={cn(
              'shrink-0 transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none',
              explainOpen && 'rotate-90',
            )}
          />
          <span>{t('newChat.workspaceCapsule.worktreeCompareToggle')}</span>
        </button>
        {perProjectScope && !worktreeDefaults && (
          <span className="text-10 text-[var(--text-tertiary)]">
            {t('newChat.workspaceCapsule.perProjectScopeHint')}
          </span>
        )}
      </div>

      {explainOpen && (
        <div className="mt-2 grid grid-cols-3 gap-1.5 border-t border-dashed border-[var(--border-default)] pt-2">
          <div
            className={cn(
              'rounded-lg border bg-[var(--surface-elevated)] p-2',
              !effectiveChecked && !existingWorktreeBranch
                ? 'border-[var(--text-tertiary)]'
                : 'border-[var(--border-default)]',
            )}
          >
            <div className="truncate text-11 font-medium text-[var(--text-primary)]">
              {t('newChat.workspaceCapsule.compareDirectTitle')}
            </div>
            <p className="mt-0.5 text-10 leading-[1.4] text-[var(--text-tertiary)]">
              {t('newChat.workspaceCapsule.compareDirectNote')}
            </p>
          </div>

          <div
            className={cn(
              'rounded-lg border bg-[var(--surface-elevated)] p-2',
              !effectiveChecked && existingWorktreeBranch
                ? 'border-[var(--text-tertiary)]'
                : 'border-[var(--border-default)]',
            )}
          >
            <div className="truncate text-11 font-medium text-[var(--text-primary)]">
              {t('newChat.workspaceCapsule.compareExistingTitle')}
            </div>
            <p className="mt-0.5 text-10 leading-[1.4] text-[var(--text-tertiary)]">
              {t('newChat.workspaceCapsule.compareExistingNote')}
            </p>
          </div>

          <div
            className={cn(
              'rounded-lg border bg-[var(--surface-elevated)] p-2',
              effectiveChecked
                ? 'border-[var(--text-tertiary)]'
                : 'border-[var(--border-default)]',
            )}
          >
            <div className="truncate text-11 font-medium text-[var(--text-primary)]">
              {t('newChat.workspaceCapsule.compareIsolatedTitle')}
            </div>
            <p className="mt-0.5 text-10 leading-[1.4] text-[var(--text-tertiary)]">
              {t('newChat.workspaceCapsule.compareIsolatedNote')}
            </p>
          </div>
        </div>
      )}
    </>
  );

  return (
    <>
      {existingWorktreeBranch && (
        <div
          data-testid="worktree-existing-active-banner"
          className="flex items-center justify-between gap-2.5 border-b border-[var(--border-default)] bg-[var(--surface)] px-3 py-2.5"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-12 font-semibold leading-[1.35] text-[var(--text-primary)]">
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-[var(--status-info)]"
              />
              <span className="truncate">
                {t('newChat.workspaceCapsule.existingActiveTitle')}
              </span>
            </div>
            <div
              className="mt-0.5 truncate font-mono text-11 text-[var(--text-secondary)]"
              title={
                existingWorktreePath
                  ? `${existingWorktreeBranch} · ${existingWorktreePath}`
                  : existingWorktreeBranch
              }
            >
              {existingWorktreePath
                ? `${existingWorktreeBranch} · ${existingWorktreePath}`
                : existingWorktreeBranch}
            </div>
          </div>
          {onReturnToMain && (
            <Button
              compact
              size="sm"
              variant="secondary"
              disabled={returnToMainDisabled}
              data-testid="worktree-return-to-main-btn"
              onClick={onReturnToMain}
            >
              {t('newChat.workspaceCapsule.returnToMainAction')}
            </Button>
          )}
        </div>
      )}
      {isOneOff ? (
        <div className="border-b border-[var(--border-default)] px-2.5 py-2">
          <div className="rounded-xl border border-dashed border-[var(--warning-accent)] bg-[var(--surface)] px-2.5 py-2">
            {modeBody}
          </div>
        </div>
      ) : (
        <div
          className={cn(
            'border-b border-[var(--border-default)] px-3 py-2.5',
            existingWorktreeBranch ? 'bg-popover' : 'bg-[var(--surface)]',
          )}
        >
          {modeBody}
        </div>
      )}
    </>
  );
}

export interface DirtySourceWorktreeBannerProps {
  branch: string;
  dirtyFiles: number;
  onEnterExistingWorktree?: () => void;
}

export function DirtySourceWorktreeBanner({
  dirtyFiles,
  onEnterExistingWorktree,
}: DirtySourceWorktreeBannerProps) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="dirty-source-worktree-banner"
      className="border-b border-[var(--border-default)] px-2.5 py-2"
    >
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--warning-bg-soft)] p-2.5">
        <div className="flex items-start gap-2">
          <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
          <div className="min-w-0 flex-1">
            <div className="text-12 font-medium leading-[1.35] text-[var(--text-primary)]">
              {t('newChat.workspaceCapsule.dirtySourceTitle', { count: dirtyFiles })}
            </div>
            <p className="mt-0.5 text-11 leading-[1.4] text-[var(--text-secondary)]">
              {t('newChat.workspaceCapsule.dirtySourceDesc')}
            </p>
            {onEnterExistingWorktree && (
              <div className="mt-2">
                <Button
                  compact
                  size="sm"
                  variant="primary"
                  data-testid="dirty-source-enter-existing-btn"
                  onClick={onEnterExistingWorktree}
                >
                  {t('newChat.workspaceCapsule.dirtySourceEnterAction')}
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface BranchSyncStatusSectionProps {
  branchLabel: string;
  status?: BranchSyncStatus;
  busy: boolean;
  done: boolean;
  errorText?: string;
  hint: string;
  canRebaseDiverged: boolean;
  divergedConflictFiles: string[];
  canAskAgentOnDiverged: boolean;
  syncDisabled: boolean;
  checkoutBusy?: boolean;
  onSync: (strategy?: 'ff-only' | 'rebase') => void;
  onResolveConflict: () => void;
}

export function BranchSyncStatusSection({
  branchLabel,
  status,
  busy,
  done,
  errorText,
  hint,
  canRebaseDiverged,
  divergedConflictFiles,
  canAskAgentOnDiverged,
  syncDisabled,
  checkoutBusy,
  onSync,
  onResolveConflict,
}: BranchSyncStatusSectionProps) {
  const { t } = useTranslation();
  const [techOpen, setTechOpen] = useState(false);

  if (!status && !errorText) return null;

  const remoteDisplay = status
    ? `${status.remote ?? 'origin'}/${status.remoteBranch ?? branchLabel}`
    : '';
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const dirtyFiles = status?.dirtyFiles ?? 0;

  if (status?.remoteOnly) {
    return (
      <div className="border-b border-[var(--border-default)] px-3 py-2">
        <div className="flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
          <Check size={13} strokeWidth={2.2} aria-hidden className="shrink-0 text-[var(--remote-status-ready)]" />
          <span>{t('newChat.workspaceCapsule.remoteLatestReady')}</span>
        </div>
      </div>
    );
  }

  if (errorText) {
    return (
      <div className="border-b border-[var(--border-default)] px-3 py-2.5">
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--warning-bg-soft)] p-2.5">
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
            <div className="min-w-0 flex-1 text-12 leading-[1.45] text-[var(--text-primary)]">
              {t('newChat.branchSync.failed', { reason: errorText })}
            </div>
          </div>
          <Button compact size="sm" variant="secondary" disabled={syncDisabled} onClick={() => onSync(canRebaseDiverged ? 'rebase' : 'ff-only')}>
            {t('newChat.workspaceCapsule.syncNow')}
          </Button>
        </div>
      </div>
    );
  }

  if (status?.blocked === 'diverged') {
    const isConflict = !canRebaseDiverged;
    const headline = canRebaseDiverged
      ? t('newChat.workspaceCapsule.divergedCleanTitle')
      : divergedConflictFiles.length > 0
        ? t('newChat.workspaceCapsule.divergedConflictTitle')
        : dirtyFiles > 0
          ? t('newChat.workspaceCapsule.divergedDirtyTitle', { count: dirtyFiles })
          : t('newChat.workspaceCapsule.divergedConflictTitle');

    const subtitle = canRebaseDiverged
      ? t('newChat.workspaceCapsule.divergedCleanDesc')
      : divergedConflictFiles.length > 0
        ? t('newChat.workspaceCapsule.divergedConflictDesc', { count: divergedConflictFiles.length })
        : dirtyFiles > 0
          ? t('newChat.workspaceCapsule.divergedDirtyDesc')
          : t('newChat.workspaceCapsule.divergedGenericDesc');

    return (
      <div className="border-b border-[var(--border-default)] px-3 py-2.5">
        <div
          className={cn(
            'rounded-xl border p-2.5',
            isConflict
              ? 'border-[var(--border-default)] bg-[var(--warning-bg-soft)]'
              : 'border-[var(--border-default)] bg-[var(--surface)]',
          )}
        >
          <div className="flex items-start gap-2">
            {isConflict ? (
              <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
            ) : (
              <Info size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--text-secondary)]" />
            )}
            <div className="min-w-0 flex-1">
              <div className="text-12 font-semibold leading-[1.35] text-[var(--text-primary)]">
                {headline}
              </div>
              <p className="mt-0.5 text-11 leading-[1.45] text-[var(--text-secondary)]">
                {subtitle}
              </p>
            </div>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={techOpen}
              onClick={() => setTechOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded text-11 font-medium text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <ChevronRight
                size={11}
                strokeWidth={2.2}
                aria-hidden
                className={cn(
                  'shrink-0 transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none',
                  techOpen && 'rotate-90',
                )}
              />
              <span>
                {divergedConflictFiles.length > 0
                  ? t('newChat.workspaceCapsule.filesAndDetails')
                  : t('newChat.workspaceCapsule.techDetails')}
              </span>
            </button>

            {canRebaseDiverged ? (
              <Button
                compact
                size="sm"
                variant="secondary"
                disabled={syncDisabled}
                onClick={() => onSync('rebase')}
              >
                {busy ? <Spinner size={12} aria-hidden /> : null}
                {t('newChat.branchSync.rebaseNow')}
              </Button>
            ) : canAskAgentOnDiverged ? (
              <Button
                compact
                size="sm"
                variant="secondary"
                disabled={checkoutBusy}
                onClick={onResolveConflict}
              >
                {t('newChat.branchSync.askAgentResolve')}
              </Button>
            ) : null}
          </div>

          {techOpen && (
            <div className="mt-2 space-y-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2 text-11 text-[var(--text-secondary)]">
              <div className="flex items-baseline justify-between gap-2">
                <span className="shrink-0 text-[var(--text-tertiary)]">
                  {t('newChat.workspaceCapsule.techCommitsLabel')}
                </span>
                <span className="truncate font-mono text-10 text-[var(--text-primary)]">
                  {t('newChat.branchSync.diverging', {
                    remote: remoteDisplay,
                    ahead,
                    behind,
                    count: ahead,
                  })}
                </span>
              </div>
              {divergedConflictFiles.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {divergedConflictFiles.map((file) => (
                    <span
                      key={file}
                      className="rounded bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-10 text-[var(--text-primary)]"
                    >
                      {file}
                    </span>
                  ))}
                </div>
              )}
              <p className="text-10 leading-[1.45] text-[var(--text-tertiary)]">
                {canRebaseDiverged
                  ? t('newChat.workspaceCapsule.techRebaseSafety')
                  : t('newChat.workspaceCapsule.techAgentSafety')}
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (status?.blocked) {
    return (
      <div className="border-b border-[var(--border-default)] px-3 py-1.5">
        <div className="flex items-center gap-1.5 text-11 leading-[1.4] text-[var(--text-secondary)]">
          <Info size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
          <span title={hint} className="min-w-0 flex-1 truncate">
            {hint}
          </span>
        </div>
      </div>
    );
  }

  if (status && behind > 0) {
    return (
      <div className="border-b border-[var(--border-default)] px-3 py-2.5">
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-2.5">
          <div className="flex items-start gap-2">
            <ArrowDownCircle size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--text-secondary)]" />
            <div className="min-w-0 flex-1">
              <div className="text-12 font-semibold leading-[1.35] text-[var(--text-primary)]">
                {t('newChat.workspaceCapsule.behindTitle', { count: behind })}
              </div>
              <p className="mt-0.5 text-11 leading-[1.45] text-[var(--text-secondary)]">
                {t('newChat.workspaceCapsule.behindDesc')}
              </p>
            </div>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={techOpen}
              onClick={() => setTechOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded text-11 font-medium text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <ChevronRight
                size={11}
                strokeWidth={2.2}
                aria-hidden
                className={cn(
                  'shrink-0 transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none',
                  techOpen && 'rotate-90',
                )}
              />
              <span>{t('newChat.workspaceCapsule.techDetails')}</span>
            </button>

            <Button
              compact
              size="sm"
              variant="secondary"
              disabled={syncDisabled}
              onClick={() => onSync('ff-only')}
            >
              {busy ? <Spinner size={12} aria-hidden /> : null}
              {t('newChat.workspaceCapsule.syncNow')}
            </Button>
          </div>

          {techOpen && (
            <div className="mt-2 space-y-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2 text-11 text-[var(--text-secondary)]">
              <div className="flex items-baseline justify-between gap-2">
                <span className="shrink-0 text-[var(--text-tertiary)]">
                  {t('newChat.workspaceCapsule.techRefsLabel')}
                </span>
                <span className="truncate font-mono text-10 text-[var(--text-primary)]">
                  {branchLabel} ← {remoteDisplay}
                </span>
              </div>
              <p className="text-10 leading-[1.45] text-[var(--text-tertiary)]">
                {t('newChat.workspaceCapsule.techFfSafety')}
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }

  const syncedText = done
    ? hint
    : ahead > 0
      ? t('newChat.workspaceCapsule.aheadOnlyStatus', { count: ahead })
      : t('newChat.workspaceCapsule.syncedStatus');
  const refsSummaryText = `${branchLabel} ⇄ ${remoteDisplay}`;

  return (
    <div className="border-b border-[var(--border-default)] px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
          <Check size={13} strokeWidth={2.2} aria-hidden className="shrink-0 text-[var(--remote-status-ready)]" />
          <span title={syncedText} className="truncate">
            {syncedText}
          </span>
        </div>
        <button
          type="button"
          aria-expanded={techOpen}
          onClick={() => setTechOpen((v) => !v)}
          className="inline-flex shrink-0 items-center gap-0.5 rounded text-11 font-medium text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <ChevronRight
            size={11}
            strokeWidth={2.2}
            aria-hidden
            className={cn(
              'shrink-0 transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none',
              techOpen && 'rotate-90',
            )}
          />
          <span>{t('newChat.workspaceCapsule.techDetails')}</span>
        </button>
      </div>

      {techOpen && status && (
        <div className="mt-2 space-y-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] p-2 text-11 text-[var(--text-secondary)]">
          <div className="flex items-baseline justify-between gap-2">
            <span className="shrink-0 text-[var(--text-tertiary)]">
              {t('newChat.workspaceCapsule.techRefsLabel')}
            </span>
            <span title={refsSummaryText} className="truncate font-mono text-10 text-[var(--text-primary)]">
              {refsSummaryText}
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <span className="shrink-0 text-[var(--text-tertiary)]">
              {t('newChat.workspaceCapsule.techCommitsLabel')}
            </span>
            <span className="text-10 tabular-nums text-[var(--text-primary)]">
              +{ahead} / -{behind}
            </span>
          </div>
          {dirtyFiles > 0 && (
            <div className="flex items-baseline justify-between gap-2">
              <span className="shrink-0 text-[var(--text-tertiary)]">
                {t('newChat.workspaceCapsule.techWorkingTreeLabel')}
              </span>
              <span className="text-10 tabular-nums text-[var(--text-primary)]">
                {t('newChat.branchSync.dirty', { count: dirtyFiles })}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface WorkspaceCleanupEntryRowProps {
  summary: WorkspaceClutterSummary | null;
  tier: WorkspaceClutterTier;
  showRedDot: boolean;
  onOpen: () => void;
}

function hasOnlyBranchClutter(summary: WorkspaceClutterSummary): boolean {
  return (
    summary.tier !== 'healthy' &&
    summary.idleWorktreeCount === 0 &&
    summary.failedCleanupCount === 0
  );
}

export function WorkspaceCleanupEntryRow({
  summary,
  tier,
  showRedDot,
  onOpen,
}: WorkspaceCleanupEntryRowProps) {
  const { t, i18n } = useTranslation();
  if (!summary || tier === 'healthy') return null;

  const branchOnly = hasOnlyBranchClutter(summary);
  const titleText = branchOnly
    ? t('newChat.workspaceCleanup.branchOnlyTitle')
    : tier === 'urgent'
      ? t('newChat.workspaceCleanup.entryUrgentTitle')
      : t('newChat.workspaceCleanup.entrySuggestTitle');
  const measuredCount = summary.measuredCount ?? 0;
  const partialProgress = summary.countsPartial && measuredCount > 0;
  const showProgress = summary.countsPartial
    ? partialProgress
    : summary.measuredCount !== undefined && measuredCount < summary.idleWorktreeCount;
  const progressText = showProgress
    ? t('ccAgent.worktreeStorage.measurementProgress', { measured: measuredCount, total: summary.idleWorktreeCount })
    : '';
  const sizeText = summary.estimatedIdleBytes && summary.estimatedIdleBytes > 0
    ? [formatBytes(summary.estimatedIdleBytes), progressText].filter(Boolean).join(' · ')
    : null;
  const subText = sizeText
    ? t('newChat.workspaceCleanup.entrySubWithSize', {
        idleWorktrees: summary.idleWorktreeCount,
        size: sizeText,
      })
    : summary.failedCleanupCount > 0
      ? t('newChat.workspaceCleanup.entrySubWithFailed', {
          cindyBranches: summary.cindyBranchCount,
          idleWorktrees: summary.idleWorktreeCount,
          failed: summary.failedCleanupCount,
        })
      : t('newChat.workspaceCleanup.entrySub', {
          cindyBranches: summary.cindyBranchCount,
          idleWorktrees: summary.idleWorktreeCount,
        });
  const displayedSubText = summary.countsPartial
    ? sizeText ?? (progressText || t('ccAgent.worktreeStorage.notChecked'))
    : !sizeText && summary.idleWorktreeCount > 0
      ? `${subText} · ${t('ccAgent.worktreeStorage.notMeasured')}`
      : subText;
  const countBadgeText = summary.countsPartial
    ? partialProgress
      ? t('newChat.workspaceCleanup.statCount', { count: summary.idleWorktreeCount })
      : `0/${summary.idleWorktreeCount}`
    : sizeText
      ? t('newChat.workspaceCleanup.entryCountBadgeWithSize', {
          worktrees: summary.idleWorktreeCount,
          size: sizeText,
        })
      : t('newChat.workspaceCleanup.entryCountBadge', {
          branches: summary.localBranchCount,
          worktrees: summary.idleWorktreeCount,
        });

  return (
    <div className="border-t border-[var(--border-default)] p-1.5">
      <button
        type="button"
        data-testid="workspace-cleanup-entry"
        title={summary.sizeMeasuredAt === undefined ? undefined : t('ccAgent.worktreeStorage.lastMeasured', {
          time: new Date(summary.sizeMeasuredAt).toLocaleString(i18n?.resolvedLanguage),
        })}
        onClick={onOpen}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden
            className={cn(
              'inline-flex size-[22px] shrink-0 items-center justify-center rounded-lg',
              showRedDot
                ? 'bg-[var(--error-bg)] text-[var(--error-fg)]'
                : 'bg-[var(--warning-bg-soft)] text-[var(--warning-fg)]',
            )}
          >
            <Sparkles size={12} strokeWidth={2} />
          </span>
          <div className="min-w-0">
            <div title={titleText} className="truncate text-12 font-medium text-[var(--text-primary)]">
              {titleText}
            </div>
            {!branchOnly && (
              <div title={displayedSubText} className="truncate text-10 text-[var(--text-tertiary)]">
                {displayedSubText}
              </div>
            )}
          </div>
        </div>
        <div className="inline-flex shrink-0 items-center gap-1">
          <span
            aria-hidden={partialProgress}
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-1.5 py-[2px] text-10 font-medium',
              showRedDot
                ? 'bg-[var(--error-bg)] text-[var(--error-fg)]'
                : 'bg-[var(--warning-bg-soft)] text-[var(--warning-fg)]',
            )}
          >
            {showRedDot && (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--error-fg)]" />
            )}
            <span>{countBadgeText}</span>
          </span>
          <ChevronRight size={12} aria-hidden className="text-[var(--text-tertiary)]" />
        </div>
      </button>
    </div>
  );
}

export function BranchGuidePane({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  return (
    <div data-testid="workspace-guide-pane" className="flex min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] px-2.5 py-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <ArrowLeft size={13} aria-hidden />
          <span>{t('newChat.workspaceCapsule.back')}</span>
        </button>
        <span className="text-12 font-semibold text-[var(--text-primary)]">
          {t('newChat.workspaceCapsule.guideTitle')}
        </span>
        <span className="w-11" aria-hidden />
      </div>

      <div className="min-h-0 space-y-2.5 overflow-y-auto p-3">
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-2.5">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-12 font-semibold text-[var(--text-primary)]">
              {t('newChat.workspaceCapsule.guideBranchTitle')}
            </span>
            <span className="rounded bg-[var(--surface-chip)] px-1.5 py-[1px] font-mono text-10 text-[var(--text-secondary)]">
              branch
            </span>
          </div>
          <p className="text-11 leading-[1.5] text-[var(--text-secondary)]">
            {t('newChat.workspaceCapsule.guideBranchDesc')}
          </p>
          <div className="mt-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-2">
            <svg width="100%" height="44" viewBox="0 0 296 44" fill="none" aria-hidden="true">
              <line
                x1="14"
                y1="14"
                x2="198"
                y2="14"
                stroke="var(--border-default)"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
              <path
                d="M82 14 C98 14, 102 32, 120 32 L198 32"
                stroke="var(--remote-status-ready)"
                strokeWidth="1.8"
                strokeLinecap="round"
                fill="none"
              />
              <circle cx="24" cy="14" r="4" fill="var(--text-primary)" />
              <circle cx="82" cy="14" r="4" fill="var(--text-primary)" />
              <circle cx="186" cy="14" r="4" fill="var(--text-tertiary)" />
              <circle cx="136" cy="32" r="4" fill="var(--remote-status-ready)" />
              <circle cx="186" cy="32" r="4" fill="var(--remote-status-ready)" />
              <text
                x="206"
                y="17"
                fill="var(--text-secondary)"
                fontSize="10"
                fontFamily="var(--font-mono)"
              >
                {t('newChat.workspaceCapsule.guideGraphMain')}
              </text>
              <text
                x="206"
                y="35"
                fill="var(--status-success)"
                fontSize="10"
                fontFamily="var(--font-mono)"
              >
                {t('newChat.workspaceCapsule.guideGraphTask')}
              </text>
            </svg>
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-2.5">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-12 font-semibold text-[var(--text-primary)]">
              {t('newChat.workspaceCapsule.guideWorktreeTitle')}
            </span>
            <span className="rounded bg-[var(--surface-chip)] px-1.5 py-[1px] font-mono text-10 text-[var(--text-secondary)]">
              worktree
            </span>
          </div>
          <p className="text-11 leading-[1.5] text-[var(--text-secondary)]">
            {t('newChat.workspaceCapsule.guideWorktreeDesc')}
          </p>
        </div>

        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-2.5">
          <div className="mb-1.5 text-12 font-semibold text-[var(--text-primary)]">
            {t('newChat.workspaceCapsule.guideChoiceTitle')}
          </div>
          <div className="space-y-1.5 text-11 leading-[1.45] text-[var(--text-secondary)]">
            <div>
              <strong className="font-semibold text-[var(--text-primary)]">
                {t('newChat.workspaceCapsule.guideRemoteLabel')}
              </strong>{' '}
              {t('newChat.workspaceCapsule.guideRemoteDesc')}
            </div>
            <div className="border-t border-[var(--border-default)] pt-1.5">
              <strong className="font-semibold text-[var(--text-primary)]">
                {t('newChat.workspaceCapsule.guideLocalLabel')}
              </strong>{' '}
              {t('newChat.workspaceCapsule.guideLocalDesc')}
            </div>
          </div>
        </div>

        <p className="px-1 text-center text-10 text-[var(--text-tertiary)]">
          {t('newChat.workspaceCapsule.guideProHint')}
        </p>
      </div>
    </div>
  );
}

type CleanupScan =
  | { status: 'loading' | 'unavailable' }
  | { status: 'ready' | 'refreshing'; repo: string; data: WorktreeCleanupCandidatesResponse };

export interface WorkspaceCleanupPaneProps {
  baseRepo?: string;
  deviceId?: string | null;
  summary: WorkspaceClutterSummary;
  showRedDot: boolean;
  onBack: () => void;
  onSnoozeRedDot: () => void;
  onStartCleanup: (scopes: BranchCleanupFocusScopes) => void;
  onDirectCleanupDone?: () => void;
}

export function WorkspaceCleanupPane({
  baseRepo,
  deviceId,
  summary,
  showRedDot,
  onBack,
  onSnoozeRedDot,
  onStartCleanup,
  onDirectCleanupDone,
}: WorkspaceCleanupPaneProps) {
  const { t } = useTranslation();
  const supportsDirect =
    !deviceId &&
    !!baseRepo &&
    typeof window.electronAPI?.worktreeCleanupCandidates === 'function' &&
    typeof window.electronAPI?.worktreeCleanupIdle === 'function';

  const [mode, setMode] = useState<'direct' | 'ai'>(
    supportsDirect && summary.idleWorktreeCount > 0 ? 'direct' : 'ai',
  );
  const [scopes, setScopes] = useState<BranchCleanupFocusScopes>({
    merged: true,
    worktrees: true,
    unpushed: false,
  });

  const [scan, setScan] = useState<CleanupScan>({ status: 'loading' });
  const candidatesData = 'data' in scan && scan.repo === baseRepo ? scan.data : null;
  const loadingCandidates = scan.status === 'loading' || scan.status === 'refreshing';
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [protectedOpen, setProtectedOpen] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [autoPolicy, setAutoPolicy] = useState<WorktreeAutoCleanupPolicy | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [confirmingUnpushed, setConfirmingUnpushed] = useState(false);
  const [doneBanner, setDoneBanner] = useState<{ count: number; bytes: number | null } | null>(null);
  const loadSeqRef = useRef(0);
  const viewRef = useRef<string | null>(null);
  const visible = useWorktreeStorageVisibility();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pageRef = useRef<string | undefined>(undefined);
  const loadCandidates = useCallback(async (nextCursor?: string, forceRefresh = false) => {
    const viewId = viewRef.current;
    if (!supportsDirect || !baseRepo || !viewId) return;
    const seq = ++loadSeqRef.current;
    const requestedAt = Date.now();
    setConfirmingUnpushed(false);
    setScan(previous => (forceRefresh || nextCursor) && 'data' in previous && previous.repo === baseRepo
      ? { ...previous, status: 'refreshing' }
      : { status: 'loading' });
    const [res, policy] = await Promise.all([
      readWorktreeCandidates(baseRepo, forceRefresh, false, false, viewId, {
        cursor: nextCursor ?? pageRef.current, forceRefresh,
      }).catch(() => null),
      window.electronAPI.worktreeGetAutoCleanupPolicy?.().catch(() => null),
    ]);
    if (!mountedRef.current || seq !== loadSeqRef.current) return;
    if (!res) {
      setScan({ status: 'unavailable' });
      setSelectedPaths(new Set());
      return;
    }
    if (nextCursor) pageRef.current = nextCursor;
    setScan({ status: 'ready', repo: baseRepo, data: res });
    setSelectedPaths(new Set(res.items.filter((i) => i.category === 'safe' && !i.unchecked).map((i) => i.path)));
    if (policy) setAutoPolicy(policy);
    void measureCandidateSizes(res.items, {
      viewId,
      refreshBefore: forceRefresh ? requestedAt : undefined,
      isLive: () => mountedRef.current && viewRef.current === viewId && seq === loadSeqRef.current,
      onSize: (directory, size) => setScan(previous => 'data' in previous && previous.repo === baseRepo
        ? { ...previous, data: applyCandidateSize(previous.data, directory, size) } : previous),
    }).catch(() => undefined);
  }, [supportsDirect, baseRepo]);

  useEffect(() => {
    if (mode !== 'direct' || !supportsDirect || !baseRepo || !visible) return;
    const viewId = crypto.randomUUID();
    viewRef.current = viewId;
    pageRef.current = undefined;
    void loadCandidates();
    return () => {
      viewRef.current = null;
      loadSeqRef.current += 1;
      void readWorktreeCandidates(baseRepo, false, false, true, viewId).catch(() => {});
    };
  }, [mode, supportsDirect, baseRepo, visible, loadCandidates]);

  const toggleScope = (key: keyof BranchCleanupFocusScopes) => {
    setScopes((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      if (!next.merged && !next.worktrees && !next.unpushed) return prev;
      return next;
    });
  };

  const items = candidatesData?.items ?? [];
  const scanIncomplete = candidatesData?.retryLater || candidatesData?.nextCursor ||
    (candidatesData?.measuredCount ?? 0) < (candidatesData?.candidateCount ?? 0) ||
    items.some(item => item.unchecked);
  const safeItems = items.filter((i) => i.category === 'safe' && !i.unchecked);
  const cautionItems = items.filter((i) => i.category === 'caution');
  const protectedItems = items.filter((i) => i.category === 'protected');

  const isRowSelectable = (item: WorktreeCleanupCandidate) =>
    !item.unchecked && (item.category === 'safe' || (item.category === 'caution' && item.managed && item.dirtyFiles === 0));

  const selectedItems = items.filter((i) => selectedPaths.has(i.path) && isRowSelectable(i));
  const selectedBytes = selectedItems.reduce((acc, i) => acc + (i.sizeBytes ?? 0), 0);
  const selectedSize = formatMeasuredWorktreeBytes(selectedBytes, selectedItems.some(item => item.sizeApproximate), formatBytes);
  const selectedHasUnpushed = selectedItems.some((i) => i.unpushedCommits > 0);

  const toggleItemPath = (wtPath: string) => {
    setConfirmingUnpushed(false);
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(wtPath)) next.delete(wtPath);
      else next.add(wtPath);
      return next;
    });
  };

  const handleUpdateAutoPolicy = async (patch: {
    enabled?: boolean;
    idleDays?: WorktreeAutoCleanupDays;
  }) => {
    const api = window.electronAPI?.worktreeSetAutoCleanupPolicy;
    if (!api) return;
    try {
      const updated = await api(patch);
      setAutoPolicy(updated);
    } catch {
      toast.error(t('settings.worktreeRecycle.actionFailed'));
    }
  };

  const handleRunDirectCleanup = async (confirmedUnpushed: boolean) => {
    const viewId = viewRef.current;
    if (!baseRepo || !viewId || scan.status !== 'ready' || selectedItems.length === 0 || cleaning) return;
    if (selectedHasUnpushed && !confirmedUnpushed) {
      setConfirmingUnpushed(true);
      return;
    }
    setConfirmingUnpushed(false);
    setCleaning(true);
    try {
      const result = await cleanupWorktreeBatches(window.electronAPI.worktreeCleanupIdle!, {
        baseRepo,
        paths: selectedItems.map((i) => i.path),
        allowUnpushed: selectedHasUnpushed,
        deleteMergedBranches: autoPolicy?.deleteMergedBranches ?? true,
      });
      const failureToastKey = selectWorktreeCleanupFailureToastKey(result);
      if (result.removedCount > 0) {
        setDoneBanner({ count: result.removedCount, bytes: result.reclaimedBytes });
        toast.success(
          t('newChat.workspaceCleanup.directDoneToast', {
            count: result.removedCount,
            size: result.reclaimedBytes === null ? t('ccAgent.worktreeStorage.notMeasured') : formatBytes(result.reclaimedBytes),
          }),
        );
        if (failureToastKey) {
          toast.error(t(failureToastKey));
        }
      } else if (failureToastKey) {
        toast.error(t(failureToastKey));
      } else {
        toast.info(t('newChat.workspaceCleanup.directNothingRemoved'));
      }
    } catch {
      toast.error(t('newChat.workspaceCleanup.directFailed'));
    } finally {
      onDirectCleanupDone?.();
      if (viewId === viewRef.current) await loadCandidates();
      setCleaning(false);
    }
  };

  return (
    <div data-testid="workspace-cleanup-pane" className="flex min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] px-2.5 py-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <ArrowLeft size={13} aria-hidden />
          <span>{t('newChat.workspaceCapsule.back')}</span>
        </button>
        <span className="text-12 font-medium text-[var(--text-primary)]">
          {t('newChat.workspaceCleanup.paneTitle')}
        </span>
        <span className="w-11" aria-hidden />
      </div>

      <div className="min-h-0 space-y-2.5 overflow-y-auto p-3">
        {supportsDirect && (
          <SegmentedControl
            density="sm"
            fullWidth
            role="tablist"
            aria-label={t('newChat.workspaceCleanup.paneTitle')}
            value={mode}
            onValueChange={(next) => {
              setConfirmingUnpushed(false);
              setMode(next);
            }}
            options={[
              { value: 'direct', label: t('newChat.workspaceCleanup.tabDirect') },
              { value: 'ai', label: t('newChat.workspaceCleanup.tabAi') },
            ]}
          />
        )}

        {mode === 'direct' && supportsDirect ? (
          <>
            {doneBanner && (
              <div className="flex items-start gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-2.5 text-11 text-[var(--text-primary)]">
                <Check size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--status-success)]" />
                <span>
                  {t('newChat.workspaceCleanup.directDoneToast', {
                    count: doneBanner.count,
                    size: doneBanner.bytes === null ? t('ccAgent.worktreeStorage.notMeasured') : formatBytes(doneBanner.bytes),
                  })}
                </span>
              </div>
            )}

            {scan.status === 'unavailable' ? (
              <div className="flex flex-col items-center gap-2 py-4 text-center">
                <div role="status" className="space-y-1">
                  <p className="text-12 font-medium text-[var(--text-primary)]">{t('ccAgent.worktreeStorage.shortUnavailable')}</p>
                  <p className="text-11 text-[var(--text-secondary)]">{t('ccAgent.worktreeStorage.retryScanLater')}</p>
                </div>
                <Button size="sm" variant="secondary" disabled={cleaning} onClick={() => void loadCandidates(undefined, true)}>
                  {t('settings.worktreeStorage.rescan')}
                </Button>
              </div>
            ) : !candidatesData ? (
              <div className="flex items-center justify-center gap-2 py-6 text-12 text-[var(--text-secondary)]">
                <Spinner size={13} aria-hidden />
                <span>{t('newChat.workspaceCleanup.scanning')}</span>
              </div>
            ) : (
              <>
                <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-2.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <div>
                      <div className="text-10 text-[var(--text-tertiary)]">
                        {t('newChat.workspaceCleanup.reclaimableLabel')}
                      </div>
                      <div className="text-16 font-medium tabular-nums text-[var(--text-primary)]">
                        {selectedItems.some(item => item.sizeBytes === undefined) || (candidatesData.measuredCount === 0 && candidatesData.candidateCount !== 0)
                          ? t('ccAgent.worktreeStorage.notMeasured') : selectedSize}
                      </div>
                    </div>
                    <div className="text-right text-11 text-[var(--text-secondary)]">
                      <div>
                        {t('newChat.workspaceCleanup.safeCountLabel', {
                          count: safeItems.length,
                          size: formatMeasuredWorktreeBytes(candidatesData.safeReclaimableBytes, safeItems.some(item => item.sizeApproximate), formatBytes),
                        })}
                      </div>
                    </div>
                  </div>
                  {candidatesData.candidateCount !== undefined && (
                    <div className="mt-1 flex items-center gap-2 text-11 text-[var(--text-secondary)]">
                      <span>{t('ccAgent.worktreeStorage.measurementProgress', {
                        measured: candidatesData.measuredCount ?? 0, total: candidatesData.candidateCount,
                      })}</span>
                      <Button size="sm" variant="secondary" disabled={cleaning || loadingCandidates}
                        onClick={() => void loadCandidates(undefined, true)}>{t('settings.worktreeStorage.rescan')}</Button>
                      {candidatesData.nextCursor && !candidatesData.retryLater && <Button size="sm" variant="secondary" disabled={cleaning || loadingCandidates}
                        onClick={() => void loadCandidates(candidatesData.nextCursor)}>{t('ccAgent.worktreeStorage.nextBatch')}</Button>}
                    </div>
                  )}
                  {candidatesData.retryLater && <p role="status" className="mt-1 text-11 text-[var(--text-secondary)]">
                    {t('ccAgent.worktreeStorage.retryScanLater')}
                  </p>}
                  {candidatesData.isMacOs && (
                    <p className="mt-1 text-10 leading-[1.4] text-[var(--text-tertiary)]">
                      {t('newChat.workspaceCleanup.apfsEstimateNote')}
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Button
                      compact
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setConfirmingUnpushed(false);
                        setSelectedPaths(new Set(safeItems.map((i) => i.path)));
                      }}
                    >
                      {t('newChat.workspaceCleanup.selectSafeOnly', { count: safeItems.length })}
                    </Button>
                    <Button
                      compact
                      size="sm"
                      tone="quiet"
                      onClick={() => {
                        setConfirmingUnpushed(false);
                        setSelectedPaths(new Set());
                      }}
                    >
                      {t('newChat.workspaceCleanup.clearSelection')}
                    </Button>
                  </div>
                </div>

                <div className="max-h-[210px] space-y-2 overflow-y-auto pr-0.5">
                  {safeItems.length > 0 ? (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between px-0.5 text-11 font-medium text-[var(--text-tertiary)]">
                        <span>{t('newChat.workspaceCleanup.groupSafe', { count: safeItems.length })}</span>
                      </div>
                      {safeItems.map((item) => {
                        const checked = selectedPaths.has(item.path);
                        return (
                          <label
                            key={item.path}
                            className={cn(
                              'flex cursor-pointer items-start gap-2 rounded-lg border bg-[var(--surface)] px-2.5 py-2 transition-colors hover:bg-[var(--surface-hover)]',
                              checked ? 'border-[var(--text-tertiary)]' : 'border-[var(--border-default)]',
                            )}
                          >
                            <Checkbox
                              checked={checked}
                              onChange={() => toggleItemPath(item.path)}
                              className="mt-0.5"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-12 font-medium text-[var(--text-primary)]" title={item.name}>
                                  {item.name}
                                </span>
                                <span className="shrink-0 text-11 tabular-nums text-[var(--text-primary)]">
                                  {item.sizeBytes !== undefined ? formatMeasuredWorktreeBytes(item.sizeBytes, item.sizeApproximate === true, formatBytes) : t('ccAgent.worktreeStorage.notMeasured')}
                                </span>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-10 text-[var(--text-tertiary)]">
                                <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-[1px] text-[var(--status-success)]">
                                  {item.merged
                                    ? t('newChat.workspaceCleanup.badgeMerged')
                                    : item.failedRecycle
                                      ? t('newChat.workspaceCleanup.badgeResidual')
                                      : t('newChat.workspaceCleanup.badgeClean')}
                                </span>
                                {item.idleDays > 0 && (
                                  <span>{t('newChat.workspaceCleanup.idleDaysLabel', { days: item.idleDays })}</span>
                                )}
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-3 py-2.5 text-center text-12 text-[var(--text-secondary)]">
                      {scanIncomplete
                        ? t('settings.worktreeStorage.overviewIncomplete')
                        : candidatesData.items.length === 0 && hasOnlyBranchClutter(summary)
                          ? t('newChat.workspaceCleanup.branchOnlyEmpty')
                          : t('newChat.workspaceCleanup.noSafeItems')}
                    </div>
                  )}

                  {cautionItems.length > 0 && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between px-0.5 text-11 font-medium text-[var(--text-tertiary)]">
                        <span>{t('newChat.workspaceCleanup.groupCaution', { count: cautionItems.length })}</span>
                      </div>
                      {cautionItems.map((item) => {
                        const selectable = isRowSelectable(item);
                        const checked = selectable && selectedPaths.has(item.path);
                        return (
                          <label
                            key={item.path}
                            className={cn(
                              'flex items-start gap-2 rounded-lg border bg-[var(--surface)] px-2.5 py-2',
                              selectable ? 'cursor-pointer hover:bg-[var(--surface-hover)]' : 'opacity-65',
                              checked ? 'border-[var(--text-tertiary)]' : 'border-[var(--border-default)]',
                            )}
                          >
                            <Checkbox
                              checked={checked}
                              disabled={!selectable}
                              onChange={() => selectable && toggleItemPath(item.path)}
                              className="mt-0.5"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-12 font-medium text-[var(--text-primary)]" title={item.name}>
                                  {item.name}
                                </span>
                                <span className="shrink-0 text-11 tabular-nums text-[var(--text-primary)]">
                                  {item.sizeBytes !== undefined ? formatMeasuredWorktreeBytes(item.sizeBytes, item.sizeApproximate === true, formatBytes) : t('ccAgent.worktreeStorage.notMeasured')}
                                </span>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-10 text-[var(--text-tertiary)]">
                                {item.dirtyFiles > 0 && (
                                  <span className="rounded-full bg-[var(--warning-bg-soft)] px-1.5 py-[1px] text-[var(--warning-fg)]">
                                    {t('newChat.workspaceCleanup.badgeDirty', { count: item.dirtyFiles })}
                                  </span>
                                )}
                                {item.unpushedCommits > 0 && (
                                  <span className="rounded-full bg-[var(--warning-bg-soft)] px-1.5 py-[1px] text-[var(--warning-fg)]">
                                    {t('newChat.workspaceCleanup.badgeUnpushed', { count: item.unpushedCommits })}
                                  </span>
                                )}
                                {item.unchecked && <span>{t('ccAgent.worktreeStorage.notChecked')}</span>}
                                {!item.managed && (
                                  <span>{t('newChat.workspaceCleanup.badgeUnmanaged')}</span>
                                )}
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  )}

                  {protectedItems.length > 0 && (
                    <div className="pt-0.5">
                      <button
                        type="button"
                        aria-expanded={protectedOpen}
                        onClick={() => setProtectedOpen((v) => !v)}
                        className="inline-flex items-center gap-1 rounded text-11 font-medium text-[var(--text-tertiary)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                      >
                        <ChevronRight
                          size={11}
                          strokeWidth={2.2}
                          aria-hidden
                          className={cn(
                            'shrink-0 transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none',
                            protectedOpen && 'rotate-90',
                          )}
                        />
                        <span>
                          {t('newChat.workspaceCleanup.protectedSummary', { count: protectedItems.length })}
                        </span>
                      </button>
                      {protectedOpen && (
                        <div className="mt-1.5 space-y-1">
                          {protectedItems.map((item) => (
                            <div
                              key={item.path}
                              className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-2.5 py-1.5 opacity-70"
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                <Lock size={11} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
                                <span className="truncate text-11 text-[var(--text-primary)]">{item.name}</span>
                              </div>
                              <span className="shrink-0 text-10 tabular-nums text-[var(--text-secondary)]">
                                {item.sizeBytes !== undefined ? formatMeasuredWorktreeBytes(item.sizeBytes, item.sizeApproximate === true, formatBytes) : t('ccAgent.worktreeStorage.notMeasured')}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {autoPolicy && (
                  <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] px-2.5 py-2">
                    <div className="flex items-center justify-between gap-2 text-11">
                      <span className="text-[var(--text-secondary)]">
                        {autoPolicy.enabled
                          ? t('newChat.workspaceCleanup.autoPolicyOnSummary', { days: autoPolicy.idleDays })
                          : t('newChat.workspaceCleanup.autoPolicyOffSummary')}
                      </span>
                      <button
                        type="button"
                        aria-expanded={policyOpen}
                        onClick={() => setPolicyOpen((v) => !v)}
                        className="inline-flex items-center gap-0.5 text-11 font-medium text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                      >
                        <span>{policyOpen ? t('newChat.checkout.hideFiles') : t('newChat.workspaceCleanup.autoPolicyConfigure')}</span>
                      </button>
                    </div>
                    {policyOpen && (
                      <div className="mt-2 space-y-2 border-t border-[var(--border-default)] pt-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-11 text-[var(--text-primary)]">
                            {t('settings.worktreeStorage.autoCleanTitle')}
                          </span>
                          <Switch
                            checked={autoPolicy.enabled}
                            onCheckedChange={(enabled) => void handleUpdateAutoPolicy({ enabled })}
                            aria-label={t('settings.worktreeStorage.autoCleanTitle')}
                          />
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-11 text-[var(--text-secondary)]">
                            {t('settings.worktreeStorage.idleDaysTitle')}
                          </span>
                          <Select
                            size="compact"
                            width="xs"
                            label={t('settings.worktreeStorage.idleDaysTitle')}
                            value={String(autoPolicy.idleDays)}
                            onValueChange={(val) =>
                              void handleUpdateAutoPolicy({ idleDays: Number(val) as WorktreeAutoCleanupDays })
                            }
                            options={WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS.map((days) => ({
                              value: String(days),
                              label:
                                days === 14
                                  ? t('settings.worktreeStorage.daysRecommended', { days })
                                  : t('settings.worktreeStorage.daysOption', { days }),
                            }))}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {confirmingUnpushed ? (
                  <div className="space-y-2 rounded-xl border border-[var(--border-default)] bg-[var(--warning-bg-soft)] p-2.5">
                    <p className="text-11 leading-[1.4] text-[var(--text-primary)]">
                      {t('newChat.workspaceCleanup.confirmUnpushedDesc', {
                        count: selectedItems.filter((i) => i.unpushedCommits > 0).length,
                      })}
                    </p>
                    <div className="flex items-center justify-end gap-1.5">
                      <Button compact size="sm" variant="secondary" onClick={() => setConfirmingUnpushed(false)}>
                        {t('commonUi.confirmDialog.cancel')}
                      </Button>
                      <Button
                        compact
                        size="sm"
                        tone="danger"
                        data-testid="confirm-direct-cleanup-btn"
                        disabled={cleaning}
                        onClick={() => void handleRunDirectCleanup(true)}
                      >
                        {t('newChat.workspaceCleanup.confirmCleanAction')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button
                    data-testid="run-direct-cleanup-btn"
                    variant="primary"
                    size="sm"
                    compact
                    title={
                      selectedItems.length > 0
                        ? t('newChat.workspaceCleanup.directCleanAction', {
                            count: selectedItems.length,
                            size: selectedSize,
                          })
                        : t('newChat.workspaceCleanup.selectFirstHint')
                    }
                    className="w-full min-w-0 justify-center rounded-full"
                    disabled={selectedItems.length === 0 || cleaning || loadingCandidates}
                    onClick={() => void handleRunDirectCleanup(false)}
                  >
                    {cleaning ? <Spinner size={12} aria-hidden /> : <Trash2 size={13} aria-hidden />}
                    <span className="min-w-0 truncate">
                      {selectedItems.length > 0
                        ? t('newChat.workspaceCleanup.directCleanAction', {
                            count: selectedItems.length,
                            size: selectedSize,
                          })
                        : t('newChat.workspaceCleanup.selectFirstHint')}
                    </span>
                  </Button>
                )}

                {showRedDot && (
                  <button
                    type="button"
                    data-testid="snooze-cleanup-red-dot-btn"
                    title={t('newChat.workspaceCleanup.snooze7Days')}
                    onClick={onSnoozeRedDot}
                    className="h-7 w-full cursor-pointer truncate whitespace-nowrap rounded-full px-3 text-11 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    {t('newChat.workspaceCleanup.snooze7Days')}
                  </button>
                )}
              </>
            )}
          </>
        ) : (
          <>
            <div className="flex items-start gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-2.5">
              <ShieldCheck
                size={15}
                aria-hidden
                className="mt-0.5 shrink-0 text-[var(--status-success)]"
              />
              <div className="min-w-0 flex-1">
                <div className="text-12 font-medium text-[var(--text-primary)]">
                  {t('newChat.workspaceCleanup.safeBannerTitle')}
                </div>
                <p className="mt-0.5 text-11 leading-[1.45] text-[var(--text-secondary)]">
                  {t('newChat.workspaceCleanup.safeBannerDesc')}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-2.5 py-2">
                <div className="text-10 text-[var(--text-tertiary)]">
                  {t('newChat.workspaceCleanup.statBranchesLabel')}
                </div>
                <div className="mt-0.5 text-15 font-medium text-[var(--text-primary)]">
                  {summary.countsPartial ? t('ccAgent.worktreeStorage.notChecked') : t('newChat.workspaceCleanup.statCount', { count: summary.localBranchCount })}
                </div>
                <div className="mt-0.5 text-10 text-[var(--text-secondary)]">
                  {!summary.countsPartial && t('newChat.workspaceCleanup.statCindyBranches', { count: summary.cindyBranchCount })}
                </div>
              </div>

              <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-2.5 py-2">
                <div className="text-10 text-[var(--text-tertiary)]">
                  {t('newChat.workspaceCleanup.statWorktreesLabel')}
                </div>
                <div className="mt-0.5 text-15 font-medium text-[var(--text-primary)]">
                  {summary.countsPartial ? t('ccAgent.worktreeStorage.notChecked') : t('newChat.workspaceCleanup.statCount', { count: summary.worktreeCount })}
                </div>
                <div className="mt-0.5 text-10 text-[var(--text-secondary)]">
                  {!summary.countsPartial && (summary.failedCleanupCount > 0
                    ? t('newChat.workspaceCleanup.statIdleAndFailed', {
                        idle: summary.idleWorktreeCount,
                        failed: summary.failedCleanupCount,
                      })
                    : summary.activeWorktreeCount > 0
                      ? t('newChat.workspaceCleanup.statActiveProtected', {
                          count: summary.activeWorktreeCount,
                        })
                      : t('newChat.workspaceCleanup.statIdleOnly', {
                          count: summary.idleWorktreeCount,
                        }))}
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-11 font-medium text-[var(--text-secondary)]">
                {t('newChat.workspaceCleanup.scopesTitle')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['merged', t('newChat.workspaceCleanup.scopeMerged')],
                    ['worktrees', t('newChat.workspaceCleanup.scopeWorktrees')],
                    ['unpushed', t('newChat.workspaceCleanup.scopeUnpushed')],
                  ] as const
                ).map(([key, label]) => {
                  const active = scopes[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => toggleScope(key)}
                      className={cn(
                        'inline-flex h-[26px] cursor-pointer items-center gap-1 rounded-full border px-2.5 text-11 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                        active
                          ? 'border-[var(--text-tertiary)] bg-[var(--surface-chip)] text-[var(--text-primary)]'
                          : 'border-[var(--border-default)] bg-[var(--surface)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {active && <Check size={11} strokeWidth={2.4} aria-hidden />}
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-start gap-1.5 text-10 leading-[1.45] text-[var(--text-tertiary)]">
              <Info size={12} aria-hidden className="mt-0.5 shrink-0" />
              <span>{t('newChat.workspaceCleanup.mainRepoNote')}</span>
            </div>

            <div className="flex flex-col gap-1.5 pt-0.5">
              <Button
                data-testid="start-ai-cleanup-btn"
                variant="primary"
                size="sm"
                compact
                title={t('newChat.workspaceCleanup.startAuditAction')}
                className="w-full min-w-0 justify-center rounded-full"
                onClick={() => onStartCleanup(scopes)}
              >
                <Sparkles size={13} aria-hidden />
                <span className="min-w-0 truncate">{t('newChat.workspaceCleanup.startAuditAction')}</span>
              </Button>
              {showRedDot && (
                <button
                  type="button"
                  data-testid="snooze-cleanup-red-dot-btn"
                  title={t('newChat.workspaceCleanup.snooze7Days')}
                  onClick={onSnoozeRedDot}
                  className="h-7 w-full cursor-pointer truncate whitespace-nowrap rounded-full px-3 text-11 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  {t('newChat.workspaceCleanup.snooze7Days')}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
