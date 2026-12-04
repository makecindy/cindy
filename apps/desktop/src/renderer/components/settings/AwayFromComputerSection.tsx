/**
 * AwayFromComputerSection —— 设置 → 通用 →「离开电脑时」(docs/product-rules/privacy-screen.md)。
 *
 * 本机决定“怎么保护”:
 *  - 保持电脑唤醒(keepAwake,全平台):电脑不休眠,屏幕照常熄屏锁屏。
 *  - 用隐私屏代替锁屏(awayGuard,支持的平台):开启后不自动熄屏锁屏,离开后由隐私屏遮住,
 *    有人碰就锁屏;远程结束后也用它保护。开着时「保持电脑唤醒」显示为已包含。
 *  - 离开多久后打开隐私屏:上一项开着才出现;Cindy 自己的选项加「跟随系统」。
 * 遥控端只决定这一次连接什么时候保护,不在这里设置。
 */

import { Fragment, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ErrorNotice } from '@/components/ui/error-notice';
import { toast } from '@/lib/toast';
import { getBuiltinWallpaperPreview } from '@/lib/wallpaper';
import defaultArtwork from '@/assets/splash/illustration.webp';
import { usesMacProtectionOverride } from '../../../shared/macControlPermission';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SETTINGS_HINT, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useAwayGuardSetting } from '@/hooks/useAwayGuardSetting';
import { useKeepAwakeSetting } from '@/hooks/useKeepAwakeSetting';
import { isAwayGuardDelaySeconds } from '../../../shared/awayGuard';
import { awayFromComputerSettings } from './AwayFromComputerSection.settings-search';
import { BehaviorRow } from './BehaviorRow';
import { PrivacyScreenImageDialog } from './PrivacyScreenImageDialog';

export function AwayFromComputerSection() {
  const { t } = useTranslation();
  const { keepAwake, setKeepAwake } = useKeepAwakeSetting();
  const awayGuard = useAwayGuardSetting();
  const [imageOpen, setImageOpen] = useState(false);
  // The picker has no Radix Trigger; hand focus back to the row button on close.
  const imageButton = useRef<HTMLButtonElement>(null);
  const privacyOn = awayGuard.available && awayGuard.state?.enabled === true;
  const platform = window.electronAPI?.platform;
  // Hyprland draws its cover in the compositor; there is no preview there yet.
  const canPreview = platform !== 'linux';

  const idle = awayGuard.preview === 'idle';
  const permissionUnknown = awayGuard.preview === 'checkFailed' ||
    (idle && (awayGuard.readFailed || (privacyOn && awayGuard.state?.permission === 'unknown')));
  const permissionMissing = awayGuard.preview === 'permission' ||
    (idle && !awayGuard.readFailed && privacyOn && awayGuard.state?.permission === 'missing');
  const failed = awayGuard.preview === 'unavailable' || (idle && !!awayGuard.state?.backgroundFailure);
  const appPath = awayGuard.state?.permissionAppPath;
  const modernPermissions = usesMacProtectionOverride(platform, window.electronAPI?.osRelease);
  const openPermission = async () => {
    try {
      await window.electronAPI.remoteDesktop.openPermission('accessibility');
      await awayGuard.refresh();
    } catch {
      toast.error(t('settings.computerUse.directControl.toast.openPermissionSettingsFailed'));
    }
  };

  const rows: { key: string; node: ReactNode }[] = [
    {
      key: 'keep-awake',
      node: (
        <BehaviorRow
          id={awayFromComputerSettings.devicesKeepAwake.targetId}
          data-setting-id={awayFromComputerSettings.devicesKeepAwake.id}
          label={t(awayFromComputerSettings.devicesKeepAwake.titleKey)}
          hint={t(
            privacyOn
              ? 'settings.devices.keepAwakeIncluded'
              : awayFromComputerSettings.devicesKeepAwake.descriptionKey,
          )}
          // The privacy screen keeps the computer awake; the user's own choice returns
          // when it is turned off.
          checked={keepAwake || privacyOn}
          disabled={privacyOn}
          onCheckedChange={(v) => void setKeepAwake(v)}
          ariaLabel={t(awayFromComputerSettings.devicesKeepAwake.titleKey)}
        />
      ),
    },
  ];

  if (awayGuard.available || awayGuard.readFailed) {
    rows.push({
      key: 'away-guard',
      node: (
        <BehaviorRow
          id={awayFromComputerSettings.awayGuard.targetId}
          data-setting-id={awayFromComputerSettings.awayGuard.id}
          label={t(awayFromComputerSettings.awayGuard.titleKey)}
          hint={t(
            platform === 'win32'
              ? 'settings.windowBehavior.awayGuard.hintWindows'
              : platform === 'linux'
                ? 'settings.windowBehavior.awayGuard.hintLinux'
                : awayFromComputerSettings.awayGuard.descriptionKey,
          )}
          checked={privacyOn}
          disabled={awayGuard.busy || !awayGuard.available}
          onCheckedChange={(enabled) => void awayGuard.setEnabled(enabled)}
          ariaLabel={t(awayFromComputerSettings.awayGuard.titleKey)}
          note={
            <div className="flex flex-col items-start gap-2 pt-1">
              {permissionMissing ? (
                <ErrorNotice
                  className="min-w-0 max-w-full break-words"
                  role="alert"
                  message={t('settings.windowBehavior.awayGuard.permissionMissing')}
                  description={<span className="whitespace-pre-line">{modernPermissions
                    ? t('macControlPermission.review', { app: appPath?.split('/').pop() ?? 'Cindy' })
                    : t('settings.windowBehavior.awayGuard.permission')}</span>}
                  actions={
                    <Button
                      data-settings-search-action="Opens macOS System Settings for the privacy screen control permission"
                      variant="secondary"
                      size="sm"
                      onClick={() => void openPermission()}
                    >
                      {t('regionScreenshot.permission.openSettings')}
                    </Button>
                  }
                >
                  {appPath && (
                    <p className={`${SETTINGS_HINT} mt-1 select-all font-mono [overflow-wrap:anywhere]`}>{appPath}</p>
                  )}
                </ErrorNotice>
              ) : permissionUnknown || failed ? (
                <ErrorNotice
                  role="alert"
                  message={t(permissionUnknown ? 'settings.windowBehavior.awayGuard.checkFailed' : 'settings.windowBehavior.awayGuard.previewUnavailable')}
                  actions={permissionUnknown && (
                    <Button
                      data-settings-search-action="Checks the current system permission again after a failed read"
                      variant="secondary"
                      size="sm"
                      onClick={() => void awayGuard.refresh()}
                    >
                      {t('remoteDesktop.recheckPermissions')}
                    </Button>
                  )}
                />
              ) : null}
              {canPreview && (
                <div className="flex flex-wrap items-center gap-2" aria-live="polite">
                  <Button
                    data-settings-search-action="Shows the privacy screen now so the owner can check locking and unlocking"
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={awayGuard.preview === 'starting' || !awayGuard.available}
                    onClick={() => void awayGuard.startPreview()}
                  >
                    {t('settings.windowBehavior.awayGuard.preview')}
                  </Button>
                  {awayGuard.preview === 'starting' ? (
                    <p className={SETTINGS_HINT}>
                      {t('settings.windowBehavior.awayGuard.previewStarting')}
                    </p>
                  ) : null}
                </div>
              )}
            </div>
          }
        />
      ),
    });
  }

  if (privacyOn && awayGuard.state) {
    const state = awayGuard.state;
    const image = state.image;
    const preview =
      image.kind === 'wallpaper'
        ? getBuiltinWallpaperPreview(image.id)
        : image.kind === 'custom' && state.customImageUrl
          ? `url("${state.customImageUrl}")`
          : `url("${defaultArtwork}")`;
    if (platform === 'darwin') {
      rows.push({
        key: 'away-guard-image',
        node: (
          <SettingsRow
            title={
              <span id={awayFromComputerSettings.awayGuardImage.targetId}>
                {t(awayFromComputerSettings.awayGuardImage.titleKey)}
              </span>
            }
            hint={t(awayFromComputerSettings.awayGuardImage.descriptionKey)}
            trailing={
              <div className="flex items-center gap-3">
                <span
                  aria-hidden
                  className="h-9 w-14 shrink-0 rounded-lg border border-[var(--border-default)] bg-[var(--settings-input-bg)] bg-cover bg-center"
                  style={{ backgroundImage: preview }}
                />
                <Button
                  data-setting-id={awayFromComputerSettings.awayGuardImage.id}
                  ref={imageButton}
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setImageOpen(true)}
                >
                  {t('settings.windowBehavior.awayGuard.image.choose')}
                </Button>
              </div>
            }
          />
        ),
      });
    }
    rows.push({
      key: 'away-guard-delay',
      node: (
        <SettingsRow
          className="cindy-segmented-row"
          title={
            <span id={awayFromComputerSettings.awayGuardDelay.targetId}>
              {t(awayFromComputerSettings.awayGuardDelay.titleKey)}
            </span>
          }
          hint={t(awayFromComputerSettings.awayGuardDelay.descriptionKey)}
          trailing={
            <SegmentedControl
              data-setting-id={awayFromComputerSettings.awayGuardDelay.id}
              aria-label={t(awayFromComputerSettings.awayGuardDelay.titleKey)}
              value={String(state.delaySeconds ?? 'system')}
              onValueChange={(value) => {
                const seconds = Number(value);
                void awayGuard.setDelay(isAwayGuardDelaySeconds(seconds) ? seconds : null);
              }}
              options={awayFromComputerSettings.awayGuardDelay.options.map((option) => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
            />
          }
        />
      ),
    });
  }

  return (
    <SettingsSection title={t('settings.awayFromComputer.title')}>
      <SettingsCard>
        {rows.map((row) => (
          <Fragment key={row.key}>{row.node}</Fragment>
        ))}
      </SettingsCard>
      {privacyOn && awayGuard.state && platform === 'darwin' ? (
        <PrivacyScreenImageDialog
          open={imageOpen}
          onOpenChange={setImageOpen}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            imageButton.current?.focus();
          }}
          state={awayGuard.state}
          onSelect={awayGuard.setImage}
          onImport={awayGuard.importImage}
        />
      ) : null}
    </SettingsSection>
  );
}
