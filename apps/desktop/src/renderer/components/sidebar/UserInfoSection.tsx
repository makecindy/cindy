import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  Building2,
  Check,
  EyeOff,
  Flame,
  Settings,
  Shield,
  Smartphone,
  UserPlus,
  UserRound,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useUpdateStatus } from '@/hooks/useUpdateStatus';
import { useUpdateBannerDismiss } from '@/hooks/useUpdateBannerDismiss';
import { useBetaChannelSettings } from '@/hooks/useBetaChannelSettings';
import { Tip } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { extractIpcError, hostProfileHoldI18nKey } from '@/utils/ipcError';
import type { DesktopSavedAccount } from '@/lib/authService';
import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';
import { isAwayGuardManualSupportedPlatform } from '../../../shared/awayGuard';
import { shouldLabelRegion } from '../../../shared/regionCode';
import { activatePrivacyScreenFromUi } from '@/lib/activatePrivacyScreen';
import { MobileDownloadDialog } from './MobileDownloadDialog';
import {
  DeviceConnectionIndicator,
  useRemoteDeviceSummary,
} from '@/features/remote-device/DeviceConnectionIndicator';
import { openDeviceStatusModal } from '@/features/remote-device/deviceStatusModalStore';

interface UserInfoSectionProps {
  isCollapsed: boolean;
  onOpenUpdateNotice?: () => void;
}

function AccountMenuAvatar({ account }: { account: DesktopSavedAccount }) {
  const [imageFailed, setImageFailed] = useState(false);
  const imageUrl = account.kind === 'org' ? account.orgLogoUrl : account.avatarUrl;

  useEffect(() => setImageFailed(false), [imageUrl]);

  if (imageUrl && !imageFailed) {
    return (
      <img
        src={imageUrl}
        alt=""
        className="h-7 w-7 shrink-0 rounded-full object-cover"
        onError={() => setImageFailed(true)}
      />
    );
  }

  return (
    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-hover)] text-[var(--text-secondary)]">
      {account.kind === 'org' ? (
        <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
      ) : (
        <UserRound className="h-3.5 w-3.5" aria-hidden="true" />
      )}
    </span>
  );
}

export function UserInfoSection({ isCollapsed, onOpenUpdateNotice }: UserInfoSectionProps) {
  const { user, mode, dataOwnerId, isCanary, listAccounts, syncAccounts, switchAccount } =
    useAuth();
  const confirmDialog = useOptionalConfirmDialog();
  const navigate = useNavigate();
  const location = useLocation();
  const [avatarError, setAvatarError] = useState(false);
  const [mobileDownloadOpen, setMobileDownloadOpen] = useState(false);
  const [savedAccounts, setSavedAccounts] = useState<DesktopSavedAccount[]>([]);
  const [savedAccountsOwnerKey, setSavedAccountsOwnerKey] = useState<string | null>(null);
  const [accountsMutationAllowed, setAccountsMutationAllowed] = useState(true);
  const [accountsSyncing, setAccountsSyncing] = useState(false);
  const [switchingAccountKey, setSwitchingAccountKey] = useState<string | null>(null);
  const [addingAccount, setAddingAccount] = useState(false);
  const [activatingPrivacyScreen, setActivatingPrivacyScreen] = useState(false);
  const mobileDownloadButtonRef = useRef<HTMLButtonElement>(null);
  const accountsLoadGenerationRef = useRef(0);
  const { t } = useTranslation();
  const accountsOwnerKey = mode === 'cloud' ? dataOwnerId : null;
  const accountsReadyForOwner = savedAccountsOwnerKey === accountsOwnerKey;
  const remoteDeviceSummary = useRemoteDeviceSummary();

  const { status } = useUpdateStatus();
  const { dismissed, restore } = useUpdateBannerDismiss();
  const { state: betaChannelState } = useBetaChannelSettings();
  const hasPendingUpdate = status === 'ready' || status === 'superseding';
  const isFlameReopen = hasPendingUpdate && dismissed;
  const showBetaLabel = !betaChannelState.loading && betaChannelState.enableBeta;

  const isLocal = mode === 'local';
  const displayName = user?.name ?? (isLocal ? t('settings.userProfile.local.name') : '');
  const moreLabel = t('sidebar.user.moreLabel', { name: displayName });
  const avatarUrl = user?.avatar ?? null;
  useEffect(() => {
    setAvatarError(false);
  }, [avatarUrl]);

  useEffect(() => {
    accountsLoadGenerationRef.current += 1;
    setSavedAccountsOwnerKey(null);
    setSavedAccounts([]);
    setAccountsMutationAllowed(false);
    setAccountsSyncing(false);
    setSwitchingAccountKey(null);
  }, [accountsOwnerKey]);

  if (!user && !isLocal) return null;

  const initial = displayName.charAt(0).toUpperCase();
  const showNotSignedInGlyph = !user && isLocal;
  const appDisplayVersion = window.electronAPI.appDisplayVersion;
  const appDisplayVersionDetail = window.electronAPI.appDisplayVersionDetail;
  const appRegionLabel = !shouldLabelRegion(CURRENT_CINDY_REGION)
    ? null
    : CURRENT_CINDY_REGION === 'cn'
      ? t('sidebar.user.regionCodeCn')
      : t('sidebar.user.regionCodeDev');
  const appVersionLabel = appRegionLabel
    ? `${appRegionLabel} · ${appDisplayVersion}`
    : appDisplayVersion;
  const appVersionLabelDetail = appRegionLabel
    ? `${appRegionLabel} · ${appDisplayVersionDetail}`
    : appDisplayVersionDetail;
  const visibleVersionLabel = appVersionLabel;
  const visibleVersionLabelDetail = appVersionLabelDetail;
  const remoteAvailable = mode === 'cloud';

  const openSettings = () => {
    if (location.pathname !== '/settings') navigate('/settings');
  };

  const openAddAccount = async () => {
    if (addingAccount) return;
    setAddingAccount(true);
    try {
      if (!(await confirmRunningTaskInterruption())) return;
      await navigate('/add-account', {
        state: { returnTo: `${location.pathname}${location.search}` },
      });
    } catch {
      toast.error(t('sidebar.accountSwitcher.startFailed'));
    } finally {
      setAddingAccount(false);
    }
  };

  const refreshSavedAccounts = async () => {
    if (mode !== 'cloud') return;
    const generation = ++accountsLoadGenerationRef.current;
    setSavedAccountsOwnerKey(null);
    setSavedAccounts([]);
    setAccountsMutationAllowed(false);
    setAccountsSyncing(true);
    try {
      const initialSnapshot = await listAccounts();
      if (generation !== accountsLoadGenerationRef.current) return;
      setSavedAccounts(initialSnapshot.accounts);
      setAccountsMutationAllowed(initialSnapshot.mutationAllowed);
      setSavedAccountsOwnerKey(accountsOwnerKey);

      const syncedSnapshot = await syncAccounts();
      if (generation !== accountsLoadGenerationRef.current) return;
      setSavedAccounts(syncedSnapshot.accounts);
      setAccountsMutationAllowed(syncedSnapshot.mutationAllowed);
      setSavedAccountsOwnerKey(accountsOwnerKey);
    } catch {
      if (generation === accountsLoadGenerationRef.current) {
        toast.error(t('sidebar.accountSwitcher.syncFailed'));
      }
    } finally {
      if (generation === accountsLoadGenerationRef.current) setAccountsSyncing(false);
    }
  };

  const promptRunningTaskInterruption = async (): Promise<boolean> => {
    if (!confirmDialog) return false;
    return confirmDialog.confirm({
      title: t('sidebar.accountSwitcher.runningTaskTitle'),
      description: t('sidebar.accountSwitcher.runningTaskDescription'),
      confirmText: t('sidebar.accountSwitcher.runningTaskConfirm'),
      cancelText: t('logic.confirm.cancel'),
      confirmVariant: 'destructive',
    });
  };

  const checkLocalRunningTaskInterruption = async (): Promise<'none' | 'confirmed' | 'cancelled'> => {
    const { makerChatStore } = await import('@/lib/makerChatStore');
    const hasRunningTask = [...makerChatStore.getRunningSnapshot().values()].some(
      (status) => status.isRunning,
    );
    if (!hasRunningTask) return 'none';
    return (await promptRunningTaskInterruption()) ? 'confirmed' : 'cancelled';
  };

  const confirmRunningTaskInterruption = async (): Promise<boolean> =>
    (await checkLocalRunningTaskInterruption()) !== 'cancelled';

  const switchSavedAccount = async (account: DesktopSavedAccount) => {
    if (
      account.isCurrent ||
      switchingAccountKey ||
      !accountsMutationAllowed ||
      !accountsReadyForOwner
    )
      return;
    setSwitchingAccountKey(account.accountKey);
    let progressToast: string | undefined;
    try {
      const localCheck = await checkLocalRunningTaskInterruption();
      if (localCheck === 'cancelled') return;
      progressToast = toast.loading(t('sidebar.accountSwitcher.switching'));
      try {
        await switchAccount(account.accountKey);
      } catch (error) {
        if (extractIpcError(error)?.code !== 'RUNNING_TURNS_CONFIRMATION_REQUIRED') throw error;
        if (progressToast) {
          toast.dismiss(progressToast);
          progressToast = undefined;
        }
        const confirmed = localCheck === 'confirmed' || (await promptRunningTaskInterruption());
        if (!confirmed) return;
        progressToast = toast.loading(t('sidebar.accountSwitcher.switching'));
        await switchAccount(account.accountKey, { interruptConfirmed: true });
      }
    } catch (error) {
      const holdKey = hostProfileHoldI18nKey(error);
      toast.error(t(holdKey ?? 'sidebar.accountSwitcher.switchFailed'));
    } finally {
      if (progressToast) toast.dismiss(progressToast);
      setSwitchingAccountKey(null);
    }
  };

  const renderSavedAccountItems = () => {
    const switchableAccounts = savedAccounts.filter((account) => !account.isCurrent);
    if (mode !== 'cloud' || !accountsReadyForOwner || switchableAccounts.length === 0) return null;

    return (
      <>
        {savedAccounts.map((account) => {
          const hasDistinctOrgName =
            account.kind === 'org' &&
            Boolean(account.orgName?.trim()) &&
            account.orgName !== account.displayName;
          const primaryLabel = hasDistinctOrgName ? account.orgName : account.displayName;
          const secondaryLabel =
            account.kind === 'org' && hasDistinctOrgName ? account.displayName : account.email;
          const switching = switchingAccountKey === account.accountKey;

          return (
            <DropdownMenuItem
              key={account.accountKey}
              disabled={
                account.isCurrent || switchingAccountKey !== null || !accountsMutationAllowed
              }
              onSelect={() => void switchSavedAccount(account)}
              onPointerUp={(event) => event.preventDefault()}
              className="gap-2.5 py-2"
            >
              <AccountMenuAvatar account={account} />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{primaryLabel}</span>
                {secondaryLabel ? (
                  <span className="mt-0.5 block truncate text-12 leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                    {secondaryLabel}
                  </span>
                ) : null}
              </span>
              {switching ? (
                <Spinner size={14} className="shrink-0 text-[var(--text-secondary)]" />
              ) : account.isCurrent ? (
                <span className="flex shrink-0 items-center gap-1 text-12 leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                  <Check className="h-4 w-4" aria-hidden="true" />
                  {t('sidebar.accountSwitcher.current')}
                </span>
              ) : null}
            </DropdownMenuItem>
          );
        })}
        {accountsSyncing ? (
          <div className="px-2 py-1 text-11 text-[var(--text-secondary)]">
            {t('sidebar.accountSwitcher.syncing')}
          </div>
        ) : null}
      </>
    );
  };

  const renderMoreMenu = (trigger: ReactNode) => (
    <DropdownMenu onOpenChange={(open) => open && void refreshSavedAccounts()}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={8} className="min-w-[190px]">
        {mode === 'cloud' && accountsReadyForOwner && !accountsMutationAllowed ? (
          <p role="status" className="max-w-[280px] px-2 py-2 text-12 text-[var(--text-secondary)]">
            {t('sidebar.accountSwitcher.sharedDataRestriction')}
          </p>
        ) : null}
        {renderSavedAccountItems()}
        {mode === 'cloud' &&
        accountsReadyForOwner &&
        savedAccounts.some((account) => !account.isCurrent) ? (
          <DropdownMenuSeparator />
        ) : null}
        {mode === 'local' ? (
          <DropdownMenuItem
            disabled={addingAccount}
            onSelect={() => void openAddAccount()}
            className="gap-2.5"
          >
            {addingAccount ? (
              <Spinner size={16} />
            ) : (
              <UserPlus className="h-4 w-4" aria-hidden="true" />
            )}
            {addingAccount ? t('sidebar.accountSwitcher.adding') : t('login.signIn')}
          </DropdownMenuItem>
        ) : null}
        {mode === 'cloud' ? (
          <DropdownMenuItem
            onSelect={() => openDeviceStatusModal({ tab: 'devices' })}
            className="gap-2.5"
          >
            <Activity className="h-4 w-4" aria-hidden="true" />
            <span>{t('remoteDevice.menu.devicesStatus')}</span>
            <span
              className={cn(
                'ml-auto inline-flex min-w-[20px] items-center justify-center rounded-full px-1.5 py-0.5 text-11 font-medium tabular-nums',
                remoteDeviceSummary.controlledBy.length > 0
                  ? 'bg-[var(--warning-bg-soft)] text-[var(--warning-accent)]'
                  : remoteDeviceSummary.onlineCount > 0
                    ? 'text-[var(--status-success)]'
                    : 'bg-[var(--surface-chip)] text-[var(--text-tertiary)]',
              )}
              style={
                remoteDeviceSummary.controlledBy.length === 0 && remoteDeviceSummary.onlineCount > 0
                  ? { backgroundColor: 'color-mix(in srgb, var(--status-success) 14%, transparent)' }
                  : undefined
              }
            >
              {remoteDeviceSummary.onlineCount}
            </span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={openSettings} className="gap-2.5">
          <Settings className="h-4 w-4" aria-hidden="true" />
          {t('sidebar.user.menuSettings')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const openRemoteSettings = () => {
    setMobileDownloadOpen(false);
    navigate('/settings?tab=remote-control');
  };

  const openLinkedDevices = () => {
    setMobileDownloadOpen(false);
    navigate('/settings?tab=remote-control&section=devices');
  };

  const mobileDownloadEntry = (
    <Tip text={t('sidebar.user.downloadMobile')} side="right">
      <button
        ref={mobileDownloadButtonRef}
        type="button"
        onClick={() => setMobileDownloadOpen(true)}
        aria-label={t('sidebar.user.downloadMobile')}
        className={cn(
          'mobile-download-btn',
          'flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full',
          !isCollapsed && 'mr-1',
          'border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)]',
          'text-[var(--sidebar-user-card-text)] transition-colors hover:bg-sidebar-item-hover',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        )}
      >
        <Smartphone className="h-3 w-3" aria-hidden="true" />
      </button>
    </Tip>
  );

  const showPrivacyScreenAction = isAwayGuardManualSupportedPlatform(
    window.electronAPI?.platform,
    window.electronAPI?.osRelease,
  );

  const privacyScreenEntry = showPrivacyScreenAction ? (
    <Tip text={t('awayGuard.quickAction.label')} side="right">
      <button
        type="button"
        disabled={activatingPrivacyScreen}
        onClick={(e) => {
          e.stopPropagation();
          void activatePrivacyScreenFromUi({
            t,
            onStartingChange: setActivatingPrivacyScreen,
            onOpenSettings: openSettings,
          });
        }}
        aria-label={t('awayGuard.quickAction.label')}
        className={cn(
          'privacy-screen-btn',
          'flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full',
          !isCollapsed && 'mr-1',
          'border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)]',
          'text-[var(--sidebar-user-card-text)] transition-colors hover:bg-sidebar-item-hover',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          'disabled:opacity-50',
        )}
      >
        <EyeOff className="h-3 w-3" aria-hidden="true" />
      </button>
    </Tip>
  ) : null;

  if (isCollapsed) {
    return (
      <>
        <div className="mt-auto flex min-h-[66px] flex-col items-center justify-center gap-1 px-2">
          <Tip text={moreLabel} side="right">
            {renderMoreMenu(
              <button
                aria-label={moreLabel}
                className="flex min-w-0 items-center justify-center text-left"
              >
                <div className="relative h-9 w-9 shrink-0">
                  {user?.avatar && !avatarError ? (
                    <img
                      src={user.avatar}
                      alt={displayName}
                      className="h-9 w-9 rounded-full object-cover"
                      onError={() => setAvatarError(true)}
                    />
                  ) : (
                    <div
                      className={cn(
                        'flex h-9 w-9 items-center justify-center rounded-full',
                        'border border-sidebar-border bg-sidebar-item-hover text-base font-medium text-foreground',
                      )}
                    >
                      {showNotSignedInGlyph ? (
                        <UserRound aria-hidden="true" size={18} strokeWidth={1.75} />
                      ) : (
                        initial
                      )}
                    </div>
                  )}
                  {isCanary && (
                    <span
                      aria-label={t('sidebar.user.canaryBadge')}
                      className={cn(
                        'absolute -bottom-0.5 -right-0.5',
                        'flex h-3 w-3 items-center justify-center rounded-full',
                        'bg-foreground text-background ring-2 ring-sidebar',
                      )}
                    >
                      <Shield size={8} strokeWidth={2.5} />
                    </span>
                  )}
                </div>
              </button>,
            )}
          </Tip>
          <div className="flex items-center justify-center gap-1">
            {privacyScreenEntry}
            {remoteAvailable ? (
              <DeviceConnectionIndicator variant="rail" />
            ) : (
              mobileDownloadEntry
            )}
          </div>
        </div>
        <MobileDownloadDialog
          open={mobileDownloadOpen}
          onOpenChange={setMobileDownloadOpen}
          remoteAvailable={remoteAvailable}
          onOpenRemoteSettings={openRemoteSettings}
          onOpenDevices={openLinkedDevices}
          triggerRef={mobileDownloadButtonRef}
        />
      </>
    );
  }

  return (
    <div className="mt-auto px-3 pb-3 pt-2">
      <div
        className={cn(
          'flex h-10 items-center rounded-full border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)] px-1.5',
          'transition-colors hover:bg-[var(--sidebar-user-card-bg-hover)]',
          'has-[.flame-btn:hover]:bg-[var(--sidebar-user-card-bg)]',
          'has-[.mobile-download-btn:hover]:bg-[var(--sidebar-user-card-bg)]',
          'has-[.privacy-screen-btn:hover]:bg-[var(--sidebar-user-card-bg)]',
          'has-[.device-status-pill:hover]:bg-[var(--sidebar-user-card-bg)]',
        )}
      >
        {renderMoreMenu(
          <button
            aria-label={moreLabel}
            className={cn('flex min-w-0 flex-1 items-center gap-2.5', 'text-left')}
          >
            <div
              className="relative h-[27px] w-[27px] shrink-0"
              title={isCanary ? t('sidebar.user.canaryBadge') : undefined}
            >
              {user?.avatar && !avatarError ? (
                <img
                  src={user.avatar}
                  alt={displayName}
                  className={cn('h-[27px] w-[27px] rounded-full object-cover')}
                  onError={() => setAvatarError(true)}
                />
              ) : (
                <div
                  className={cn(
                    'flex h-[27px] w-[27px] items-center justify-center rounded-full',
                    'border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)] text-14 font-medium text-[var(--sidebar-user-card-text)]',
                  )}
                >
                  {showNotSignedInGlyph ? (
                    <UserRound aria-hidden="true" size={15} strokeWidth={1.75} />
                  ) : (
                    initial
                  )}
                </div>
              )}
              {isCanary && (
                <span
                  aria-label={t('sidebar.user.canaryBadge')}
                  className={cn(
                    'absolute -bottom-0.5 -right-0.5',
                    'flex h-3 w-3 items-center justify-center rounded-full',
                    'bg-[var(--sidebar-user-card-text)] text-background ring-2 ring-sidebar',
                  )}
                >
                  <Shield size={8} strokeWidth={2.5} />
                </span>
              )}
            </div>

            <div
              className={cn(
                'flex min-w-0 flex-1 flex-col justify-center',
                'transition-opacity duration-200 ease-in-out',
                'opacity-100',
              )}
            >
              <p className="truncate text-14 font-semibold leading-[1.286] text-[var(--sidebar-user-card-text)]">
                {displayName}
              </p>
              <p
                className="flex min-w-0 items-center gap-1 text-10 leading-[1.3] text-[var(--sidebar-user-card-text)]"
                title={visibleVersionLabelDetail}
              >
                <span className="truncate opacity-80">{visibleVersionLabel}</span>
                {showBetaLabel ? (
                  <span
                    className="shrink-0 select-none opacity-80"
                    data-testid="sidebar-beta-channel-label"
                  >
                    {t('settings.betaChannel.badge')}
                  </span>
                ) : null}
              </p>
            </div>
          </button>,
        )}

        {privacyScreenEntry}

        {remoteAvailable ? (
          <DeviceConnectionIndicator variant="sidebar" />
        ) : (
          mobileDownloadEntry
        )}

        {(onOpenUpdateNotice || isFlameReopen) && (
          <Tip
            text={
              isFlameReopen
                ? t('sidebar.user.reopenUpdateBanner')
                : t('sidebar.user.viewReleaseNotes')
            }
            side="right"
          >
            <button
              onClick={(e) => {
                e.stopPropagation();
                if (isFlameReopen) {
                  restore();
                } else {
                  onOpenUpdateNotice?.();
                }
              }}
              aria-label={
                isFlameReopen
                  ? t('sidebar.user.reopenUpdateBanner')
                  : t('sidebar.user.viewReleaseNotes')
              }
              className={cn(
                'flame-btn',
                'flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full',
                'border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)]',
                'transition-colors hover:bg-sidebar-item-hover',
                'transition-opacity duration-200 ease-in-out',
                'opacity-100',
              )}
            >
              <Flame
                className={cn(
                  'h-3 w-3',
                  isFlameReopen
                    ? 'fill-current text-[var(--sidebar-user-card-text)]'
                    : 'text-[var(--sidebar-user-card-text)]',
                )}
              />
            </button>
          </Tip>
        )}
      </div>

      <MobileDownloadDialog
        open={mobileDownloadOpen}
        onOpenChange={setMobileDownloadOpen}
        remoteAvailable={remoteAvailable}
        onOpenRemoteSettings={openRemoteSettings}
        onOpenDevices={openLinkedDevices}
        triggerRef={mobileDownloadButtonRef}
      />
    </div>
  );
}
