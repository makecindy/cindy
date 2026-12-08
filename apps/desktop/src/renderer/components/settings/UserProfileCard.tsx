import { Button } from '@/components/ui/button';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Building2, Copy, LogOut, Pencil, QrCode, UserPlus, UserRound } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
import { MobileDownloadDialog } from '@/components/sidebar/MobileDownloadDialog';
import { useLogout } from '@/hooks/useLogout';
import { ContactChangeAction } from './ContactChangeAction';
import { generalSettings } from './GeneralSettings.settings-search';
import { ProfileEditDialog } from './ProfileEditDialog';
import { useSettingDefinition } from './useSettingDefinition';

const ORGANIZATION_ROLE_I18N_KEYS = {
  owner: 'settings.userProfile.organization.roles.owner',
  admin: 'settings.userProfile.organization.roles.admin',
  member: 'settings.userProfile.organization.roles.member',
} as const;

type OrganizationRole = keyof typeof ORGANIZATION_ROLE_I18N_KEYS;

function isOrganizationRole(role: string): role is OrganizationRole {
  return role === 'owner' || role === 'admin' || role === 'member';
}

function getOrganizationRoleI18nKey(role: string) {
  return ORGANIZATION_ROLE_I18N_KEYS[isOrganizationRole(role) ? role : 'member'];
}

// ID 只是邮箱旁的辅助标识:只露末 4 位,点击复制的仍是完整值。
function abbreviateUserId(id: string): string {
  return id.length > 4 ? `…${id.slice(-4)}` : id;
}

export function UserProfileCard() {
  const { user, mode, exitLocalMode } = useAuth();
  const confirmDialog = useOptionalConfirmDialog();
  const { handleLogout } = useLogout();
  const navigate = useNavigate();
  const location = useLocation();
  const [avatarError, setAvatarError] = useState(false);
  const [orgLogoError, setOrgLogoError] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [qrDialogMounted, setQrDialogMounted] = useState(false);
  const [qrDialogOpen, setQrDialogOpen] = useState(false);
  const qrButtonRef = useRef<HTMLButtonElement>(null);
  const myQrCodeSetting = useSettingDefinition(generalSettings.myQrCode);
  const { t } = useTranslation();
  // aria-label(动作)会覆盖子文本作为可访问名称;可见的 ID 文本经 aria-describedby
  // 暴露给辅助技术,让读屏用户复制前也能核对 ID。
  const userIdDescriptionId = useId();

  // 换头像(服务端资料更新)后给新地址重试的机会,
  // 不让一次历史加载失败永远钉死在首字母兜底上。
  const avatarUrl = user?.avatar ?? null;
  useEffect(() => {
    setAvatarError(false);
  }, [avatarUrl]);

  const orgLogoUrl = user?.orgLogoUrl ?? null;
  useEffect(() => {
    setOrgLogoError(false);
  }, [orgLogoUrl]);

  const handleLocalSignIn = async () => {
    try {
      await exitLocalMode();
    } catch {
      // Continue to the login recovery surface; main remains fail closed while
      // the durable owner transition is incomplete.
    }
    navigate('/login');
  };

  if (!user && mode === 'local') {
    return (
      <div
        className={cn(
          'flex w-full items-center gap-3.5 rounded-xl p-5',
          'bg-[var(--settings-profile-card-bg)]',
          'border border-[var(--settings-profile-card-border)]',
        )}
      >
        {/* 未登录态没有身份可展示:用中性人形图标,不取文案首字(会渲染成「未」/「N」
            这类无意义字符,且四语各不相同)。 */}
        <div className="flex h-[52px] w-[52px] shrink-0 items-center justify-center rounded-full border border-[var(--settings-profile-card-border)] bg-[var(--settings-profile-avatar-bg)] text-[var(--settings-profile-avatar-text)]">
          <UserRound aria-hidden="true" size={22} strokeWidth={1.75} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-18 font-medium text-[var(--settings-profile-name)]">
            {t('settings.userProfile.local.name')}
          </p>
          <p className="mt-1 text-12 text-[var(--text-tertiary)]">
            {t('settings.userProfile.local.description')}
          </p>
        </div>
        <div className="flex shrink-0 items-center">
          <Button
            data-settings-search-action="Leave local mode and open the sign-in page"
            variant="secondary"
            size="sm"
            compact
            type="button"
            onClick={() => void handleLocalSignIn()}
          >
            {t('settings.userProfile.local.signIn')}
          </Button>
        </div>
      </div>
    );
  }

  if (!user) return null;

  const displayName = user.name || t('settings.userProfile.fallbackName');
  const initial = displayName.charAt(0).toUpperCase();
  const avatarAlt = t('settings.userProfile.avatarAlt', { name: displayName });
  const organizationName =
    user.membershipKind === 'org'
      ? user.orgName?.trim() ||
        user.orgSlug?.trim() ||
        t('settings.userProfile.organization.fallbackName')
      : null;
  const organizationRole =
    user.membershipKind === 'org' ? t(getOrganizationRoleI18nKey(user.membershipRole)) : null;

  const handleCopyUserId = async () => {
    try {
      await navigator.clipboard.writeText(user.id);
      toast.success(t('settings.userProfile.copyUserId.success'));
    } catch {
      toast.error(t('settings.userProfile.copyUserId.failed'));
    }
  };

  const confirmRunningTaskInterruption = async (): Promise<boolean> => {
    const { makerChatStore } = await import('@/lib/makerChatStore');
    const hasRunningTask = [...makerChatStore.getRunningSnapshot().values()].some(
      (status) => status.isRunning,
    );
    if (!hasRunningTask) return true;
    if (!confirmDialog) return false;
    return confirmDialog.confirm({
      title: t('sidebar.accountSwitcher.runningTaskTitle'),
      description: t('sidebar.accountSwitcher.runningTaskDescription'),
      confirmText: t('sidebar.accountSwitcher.runningTaskConfirm'),
      cancelText: t('logic.confirm.cancel'),
      confirmVariant: 'destructive',
    });
  };

  const openAddAccount = async () => {
    if (!(await confirmRunningTaskInterruption())) return;
    navigate('/add-account', {
      state: { returnTo: `${location.pathname}${location.search}` },
    });
  };

  return (
    <div
      className={cn(
        'flex w-full items-center gap-3.5 rounded-xl p-5',
        'bg-[var(--settings-profile-card-bg)]',
        'border border-[var(--settings-profile-card-border)]',
      )}
    >
      {/* Avatar — 52×52 pill;点击与右侧铅笔一样打开编辑弹窗 */}
      <button
        data-settings-search-action="Open the profile editor to change the name or avatar"
        type="button"
        onClick={() => setEditOpen(true)}
        aria-label={t('settings.userProfile.edit.open')}
        title={t('settings.userProfile.edit.open')}
        className={cn(
          'group relative h-[52px] w-[52px] shrink-0 cursor-pointer rounded-full',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
        )}
      >
        {user.avatar && !avatarError ? (
          <img
            src={user.avatar}
            alt={avatarAlt}
            className={cn(
              'h-[52px] w-[52px] rounded-full object-cover',
              'transition-opacity group-hover:opacity-80',
            )}
            onError={() => setAvatarError(true)}
          />
        ) : (
          <div
            className={cn(
              'flex h-[52px] w-[52px] items-center justify-center rounded-full',
              'bg-[var(--settings-profile-avatar-bg)]',
              // 无头像的首字母兜底加一圈细描边,与卡片边框同 token,避免圆盘悬空
              'border border-[var(--settings-profile-card-border)]',
              'text-18 font-medium text-[var(--settings-profile-avatar-text)]',
              'transition-colors group-hover:bg-[var(--settings-profile-card-border)]',
            )}
          >
            {initial}
          </div>
        )}
      </button>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1">
          <p className="min-w-0 truncate text-18 font-medium leading-[1.2] text-[var(--settings-profile-name)]">
            {displayName}
          </p>
          {/* 编辑名字 / 头像(直写服务端,弹窗见 ProfileEditDialog) */}
          <button
            data-settings-search-action="Open the profile editor to change the name or avatar"
            type="button"
            onClick={() => setEditOpen(true)}
            aria-label={t('settings.userProfile.edit.open')}
            title={t('settings.userProfile.edit.open')}
            className={cn(
              'flex h-7 w-7 shrink-0 items-center justify-center rounded-full',
              'text-[var(--text-tertiary)] transition-colors',
              'hover:bg-[var(--settings-profile-avatar-bg)] hover:text-[var(--text-primary)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
            )}
          >
            <Pencil size={14} />
          </button>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-2">
          {user.email ? (
            <p className="min-w-0 truncate text-12 text-[var(--text-secondary)]" title={user.email}>
              {user.email}
            </p>
          ) : null}
          {/* User ID 仅作辅助核对:只显示末 4 位,点击仍复制完整值。 */}
          <button
            data-settings-search-action="Copy the full signed-in user ID to the clipboard"
            type="button"
            onClick={() => void handleCopyUserId()}
            aria-label={t('settings.userProfile.copyUserId.action')}
            aria-describedby={userIdDescriptionId}
            title={t('settings.userProfile.copyUserId.action')}
            className={cn(
              'flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-left',
              'text-10 text-[var(--text-tertiary)] transition-colors',
              'hover:bg-[var(--settings-profile-avatar-bg)] hover:text-[var(--text-secondary)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
            )}
          >
            <span id={userIdDescriptionId}>
              {t('settings.userProfile.copyUserId.display', { id: abbreviateUserId(user.id) })}
            </span>
            <Copy aria-hidden="true" size={10} className="shrink-0" />
          </button>
          {/* 换绑登录手机号 / 邮箱:ID 行后的小号文字入口,不可换绑时自身不渲染。 */}
          <ContactChangeAction />
        </div>
        {organizationName && organizationRole && (
          <div className="mt-1 flex min-w-0 items-center gap-1.5 text-sm leading-5 text-[var(--text-secondary)]">
            {orgLogoUrl && !orgLogoError ? (
              <img
                src={orgLogoUrl}
                alt=""
                aria-hidden="true"
                onError={() => setOrgLogoError(true)}
                className="h-[14px] w-[14px] shrink-0 rounded-full object-cover"
              />
            ) : (
              <Building2 aria-hidden="true" className="shrink-0" size={14} />
            )}
            <span className="min-w-0 truncate" title={organizationName}>
              {t('settings.userProfile.organization.label', { name: organizationName })}
            </span>
            <span
              className={cn(
                'shrink-0 rounded-full px-2 py-0.5 text-xs leading-4',
                'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
              )}
            >
              {organizationRole}
            </span>
          </div>
        )}
      </div>

      {mode === 'cloud' && (
        <Tip text={myQrCodeSetting.title} side="bottom">
          <Button
            ref={qrButtonRef}
            variant="secondary"
            size="md"
            className="w-8 shrink-0 px-0"
            type="button"
            aria-label={myQrCodeSetting.title}
            {...myQrCodeSetting.anchorProps}
            {...myQrCodeSetting.controlProps}
            onPointerEnter={() => setQrDialogMounted(true)}
            onFocus={() => setQrDialogMounted(true)}
            onClick={() => {
              setQrDialogMounted(true);
              setQrDialogOpen(true);
            }}
          >
            <QrCode size={16} aria-hidden="true" />
          </Button>
        </Tip>
      )}

      {mode === 'cloud' && (
        <div className="flex shrink-0 flex-col items-stretch gap-2">
          <Button
            data-settings-search-action="Sign out of the current account"
            variant="secondary"
            size="md"
            compact
            type="button"
            onClick={() => void handleLogout()}
            aria-label={t('settings.logout.aria')}
          >
            <LogOut size={14} aria-hidden="true" />
            {t('settings.logout.button')}
          </Button>
          <Button
            data-settings-search-action="Open the page for adding another account"
            variant="secondary"
            size="md"
            compact
            type="button"
            onClick={() => void openAddAccount()}
            aria-label={t('sidebar.user.menuAddAccount')}
          >
            <UserPlus size={14} aria-hidden="true" />
            {t('sidebar.user.menuAddAccount')}
          </Button>
        </div>
      )}

      {mode === 'cloud' && qrDialogMounted && (
        <MobileDownloadDialog
          open={qrDialogOpen}
          onOpenChange={setQrDialogOpen}
          remoteAvailable
          onOpenRemoteSettings={() => {
            setQrDialogOpen(false);
            navigate('/settings?tab=remote-control');
          }}
          onOpenDevices={() => {
            setQrDialogOpen(false);
            navigate('/settings?tab=remote-control&section=devices');
          }}
          triggerRef={qrButtonRef}
        />
      )}

      <ProfileEditDialog open={editOpen} onOpenChange={setEditOpen} />
    </div>
  );
}
