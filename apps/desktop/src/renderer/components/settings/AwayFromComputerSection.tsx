import type { KeyboardEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ErrorNotice } from '@/components/ui/error-notice';
import { toast } from '@/lib/toast';
import { usesMacProtectionOverride } from '../../../shared/macControlPermission';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SETTINGS_HINT, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { cn } from '@/lib/utils';
import { useAwayGuardSetting } from '@/hooks/useAwayGuardSetting';
import { useKeepAwakeSetting } from '@/hooks/useKeepAwakeSetting';
import { isAwayGuardAppearance, isAwayGuardDelaySeconds } from '../../../shared/awayGuard';
import { awayFromComputerSettings } from './AwayFromComputerSection.settings-search';
import { AwayGuardShortcutRow, useAwayGuardShortcutAvailable } from './AwayGuardShortcutRow';
import { BehaviorRow } from './BehaviorRow';
import { ComputerPermissionList, ComputerPermissionRow, PermissionAppIdentity } from './ComputerPermissionRow';
import accessibilityIcon from '@/assets/system-settings/accessibility-icon.webp';

type AwayMode = 'system' | 'awake' | 'privacy';

function selectAdjacentMode(event: KeyboardEvent<HTMLDivElement>): void {
  const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
  const backward = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
  if (!forward && !backward) return;
  const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])')];
  if (options.length === 0) return;
  const current = options.findIndex((option) => option === document.activeElement);
  const from = current >= 0 ? current : Math.max(0, options.findIndex((option) => option.getAttribute('aria-checked') === 'true'));
  const next = options[(from + (forward ? 1 : -1) + options.length) % options.length];
  event.preventDefault();
  next.focus();
  next.click();
}

function ModeOption({ selected, disabled, title, hint, onSelect, ...rest }: {
  id: string;
  'data-setting-id': string;
  selected: boolean;
  disabled?: boolean;
  title: string;
  hint: string;
  onSelect: (button: HTMLButtonElement) => void;
}) {
  return (
    <SettingsRow
      {...rest}
      role="radio"
      aria-checked={selected}
      tabIndex={selected ? 0 : -1}
      disabled={disabled}
      onClick={(event) => { if (!selected) onSelect(event.currentTarget); }}
      lead={
        <span
          aria-hidden
          className={cn(
            'mt-0.5 flex h-5 w-5 items-center justify-center self-start rounded-full border transition-colors',
            selected
              ? 'border-[var(--settings-menu-border-selected)] bg-[var(--settings-menu-bg-selected)] text-[var(--settings-menu-text-selected)]'
              : 'border-[var(--border-default)] text-transparent',
          )}
        >
          <Check size={12} />
        </span>
      }
      title={title}
      hint={hint}
    />
  );
}

export function AwayFromComputerSection() {
  const { t } = useTranslation();
  const { keepAwake, keepAwakeOnBattery, hasBattery, saving, setKeepAwake } = useKeepAwakeSetting();
  const awayGuard = useAwayGuardSetting();
  const modeChangePending = useRef(false);
  const modeFocus = useRef<HTMLButtonElement | null>(null);
  const [changingMode, setChangingMode] = useState(false);
  useEffect(() => {
    if (changingMode) return;
    const button = modeFocus.current;
    modeFocus.current = null;
    if (button?.isConnected && document.activeElement === document.body) button.focus();
  }, [changingMode]);
  const privacyOn = awayGuard.available && awayGuard.state?.enabled === true;
  const platform = window.electronAPI?.platform;
  const canPreview = platform !== 'linux';
  const shortcutAvailable = useAwayGuardShortcutAvailable() && awayGuard.available && platform === 'darwin';

  const idle = awayGuard.preview === 'idle';
  const permissionUnknown = awayGuard.preview === 'checkFailed' ||
    (idle && (awayGuard.readFailed || (privacyOn && awayGuard.state?.permission === 'unknown')));
  const permissionMissing = awayGuard.preview === 'permission' ||
    (idle && !awayGuard.readFailed && privacyOn && awayGuard.state?.permission === 'missing');
  const canTryNow = privacyOn && canPreview && !permissionMissing;
  const backgroundFailure = idle ? awayGuard.state?.backgroundFailure : undefined;
  const failed =
    awayGuard.preview === 'unavailable' ||
    awayGuard.preview === 'lockerUnavailable' ||
    !!backgroundFailure;
  const failureMessageKey =
    awayGuard.preview === 'lockerUnavailable' || backgroundFailure === 'lockerUnavailable'
      ? 'settings.windowBehavior.awayGuard.lockerUnavailable'
      : 'settings.windowBehavior.awayGuard.previewUnavailable';
  const appPath = awayGuard.state?.permissionAppPath;
  const modernPermissions = usesMacProtectionOverride(platform, window.electronAPI?.osRelease);
  const openPermission = async () => {
    try {
      const opened = await window.electronAPI.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      );
      if (!opened.success) {
        toast.error(t('settings.computerUse.directControl.toast.openPermissionSettingsFailed'));
        return;
      }
      await awayGuard.refresh();
    } catch {
      toast.error(t('settings.computerUse.directControl.toast.openPermissionSettingsFailed'));
    }
  };

  const appName = appPath?.split('/').pop()?.replace(/\.app$/, '') || 'Cindy';
  const revealApp = async (filePath: string) => {
    try {
      const result = await window.electronAPI.showItemInFolder({ filePath });
      if (!result.success) toast.error(t('remoteDesktop.permissionActionFailed'));
    } catch {
      toast.error(t('remoteDesktop.permissionActionFailed'));
    }
  };
  const permissionNotice = permissionMissing ? (
    <ErrorNotice
      className="w-full min-w-0 max-w-full break-words"
      role="alert"
      message={t('settings.windowBehavior.awayGuard.permissionMissing')}
    >
      <div className="mt-2 flex flex-col gap-2">
        <ComputerPermissionList>
          <ComputerPermissionRow
            label={t(modernPermissions ? 'macControlPermission.pane' : 'remoteDesktop.accessibility')}
            iconSrc={accessibilityIcon}
            granted={false}
            pending={false}
            actionLabel={t('regionScreenshot.permission.openSettings')}
            onAction={() => void openPermission()}
          />
        </ComputerPermissionList>
        {appPath && (
          <PermissionAppIdentity name={appName} path={appPath} onReveal={() => void revealApp(appPath)} />
        )}
        <p className="whitespace-pre-line text-12 leading-[1.5] text-[var(--text-secondary)]">
          {modernPermissions
            ? t('macControlPermission.review', { app: appPath?.split('/').pop() ?? 'Cindy' })
            : t('settings.windowBehavior.awayGuard.permission')}
        </p>
      </div>
    </ErrorNotice>
  ) : permissionUnknown || failed ? (
    <ErrorNotice
      role="alert"
      message={t(permissionUnknown ? 'settings.windowBehavior.awayGuard.checkFailed' : failureMessageKey)}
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
  ) : null;

  const modeAvailable = awayGuard.available || awayGuard.readFailed;
  const mode: AwayMode = privacyOn ? 'privacy' : keepAwake ? 'awake' : 'system';
  const modeBusy = changingMode || awayGuard.busy || saving;
  const setPluggedInMode = (enabled: boolean, announce: boolean) =>
    setKeepAwake(enabled, hasBattery ? { announce, source: 'ac' } : { announce });
  const chooseMode = async (next: AwayMode, button: HTMLButtonElement) => {
    if (modeChangePending.current || awayGuard.busy || saving) return;
    modeChangePending.current = true;
    modeFocus.current = document.activeElement === button ? button : null;
    setChangingMode(true);
    try {
      if (next === 'privacy') {
        await awayGuard.setEnabled(true);
        return;
      }
      if (next === 'awake' && !keepAwake && !(await setPluggedInMode(true, false))) return;
      if (next === 'system' && keepAwake && !(await setPluggedInMode(false, false))) return;
      if (privacyOn) await awayGuard.setEnabled(false);
    } finally {
      modeChangePending.current = false;
      setChangingMode(false);
    }
  };
  const privacyHint = t(
    platform === 'win32'
      ? 'settings.windowBehavior.awayGuard.hintWindows'
      : platform === 'linux'
        ? 'settings.windowBehavior.awayGuard.hintLinux'
        : awayFromComputerSettings.awayGuard.descriptionKey,
  );
  const sleepModeLabel = (label: string) => hasBattery ? t('settings.awayFromComputer.pluggedInMode', { mode: label }) : label;
  const batterySetting = awayFromComputerSettings.keepAwakeOnBattery;
  const batteryRow = hasBattery && (
    <BehaviorRow
      id={awayFromComputerSettings.keepAwakeOnBattery.targetId}
      data-setting-id={batterySetting.id}
      label={t(batterySetting.titleKey)}
      hint={t(privacyOn ? 'settings.awayFromComputer.batteryPrivacyHint' : batterySetting.descriptionKey)}
      checked={privacyOn || (keepAwakeOnBattery ?? keepAwake)}
      disabled={privacyOn || modeBusy}
      onCheckedChange={(enabled) => void setKeepAwake(enabled, { announce: false, source: 'battery' })}
      ariaLabel={t(batterySetting.titleKey)}
    />
  );

  const tryNow = canTryNow && (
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
        <p className={SETTINGS_HINT}>{t('settings.windowBehavior.awayGuard.previewStarting')}</p>
      ) : null}
    </div>
  );

  const privacySettings = privacyOn && awayGuard.state ? (
    <>
      <SettingsRow
        flush
        className="cindy-segmented-row"
        title={
          <span id={awayFromComputerSettings.awayGuardDelay.targetId}>
            {t(awayFromComputerSettings.awayGuardDelay.titleKey)}
          </span>
        }
        trailing={
          <SegmentedControl
            data-setting-id={awayFromComputerSettings.awayGuardDelay.id}
            aria-label={t(awayFromComputerSettings.awayGuardDelay.titleKey)}
            value={String(awayGuard.state.delaySeconds ?? 'system')}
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
      {platform !== 'linux' && (
        <>
          <SettingsRow
            flush
            className="cindy-segmented-row"
            title={
              <span id={awayFromComputerSettings.awayGuardAppearance.targetId}>
                {t(awayFromComputerSettings.awayGuardAppearance.titleKey)}
              </span>
            }
            hint={t(awayFromComputerSettings.awayGuardAppearance.descriptionKey!)}
            trailing={
              <SegmentedControl
                data-setting-id={awayFromComputerSettings.awayGuardAppearance.id}
                aria-label={t(awayFromComputerSettings.awayGuardAppearance.titleKey)}
                value={awayGuard.state.appearance}
                disabled={awayGuard.busy || awayGuard.imageBusy}
                onValueChange={(value) => {
                  if (!isAwayGuardAppearance(value)) return;
                  if (value === 'custom' && !awayGuard.state?.customImageDataUrl) {
                    void awayGuard.chooseImage();
                    return;
                  }
                  void awayGuard.setAppearance(value);
                }}
                options={awayFromComputerSettings.awayGuardAppearance.options.map((option) => ({
                  value: option.value,
                  label: t(option.labelKey),
                }))}
              />
            }
          />
          {awayGuard.state.appearance === 'custom' && awayGuard.state.customImageDataUrl && (
            <SettingsRow
              flush
              media
              title={t('settings.windowBehavior.awayGuard.appearance.custom')}
              hint={t('settings.windowBehavior.awayGuard.appearance.customHint')}
              lead={
                <img
                  src={awayGuard.state.customImageDataUrl}
                  alt={t('settings.windowBehavior.awayGuard.appearance.customPreview')}
                  className="h-14 w-20 rounded-lg border border-[var(--border-default)] object-cover"
                />
              }
              trailing={
                <div className="flex flex-wrap gap-2">
                  <Button
                    data-settings-search-action="Opens the image picker to replace the custom privacy screen cover image"
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={awayGuard.imageBusy}
                    onClick={() => void awayGuard.chooseImage()}
                  >
                    {t('settings.windowBehavior.awayGuard.appearance.change')}
                  </Button>
                  <Button
                    data-settings-search-action="Removes the custom privacy screen cover image and restores the default screen"
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={awayGuard.imageBusy}
                    onClick={() => void awayGuard.clearImage()}
                  >
                    {t('settings.windowBehavior.awayGuard.appearance.clear')}
                  </Button>
                </div>
              }
            />
          )}
        </>
      )}
      {shortcutAvailable && <AwayGuardShortcutRow flush />}
    </>
  ) : null;

  if (!modeAvailable) {
    return (
      <SettingsSection title={t('settings.awayFromComputer.title')}>
        <SettingsCard>
          <BehaviorRow
            id={awayFromComputerSettings.devicesKeepAwake.targetId}
            data-setting-id={awayFromComputerSettings.devicesKeepAwake.id}
            label={sleepModeLabel(t(awayFromComputerSettings.devicesKeepAwake.titleKey))}
            hint={t(awayFromComputerSettings.devicesKeepAwake.descriptionKey)}
            checked={keepAwake}
            disabled={saving}
            onCheckedChange={(v) => void setPluggedInMode(v, !hasBattery)}
            ariaLabel={sleepModeLabel(t(awayFromComputerSettings.devicesKeepAwake.titleKey))}
          />
          {batteryRow}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const nested = permissionNotice || tryNow || privacySettings;
  return (
    <SettingsSection title={t('settings.awayFromComputer.title')}>
      <SettingsCard>
        <div
          role="radiogroup"
          aria-label={t('settings.awayFromComputer.title')}
          onKeyDown={selectAdjacentMode}
        >
          <ModeOption
            id={awayFromComputerSettings.awayModeSystem.targetId}
            data-setting-id={awayFromComputerSettings.awayModeSystem.id}
            selected={mode === 'system'}
            disabled={modeBusy}
            title={sleepModeLabel(t(awayFromComputerSettings.awayModeSystem.titleKey))}
            hint={t(awayFromComputerSettings.awayModeSystem.descriptionKey)}
            onSelect={(button) => void chooseMode('system', button)}
          />
          <ModeOption
            id={awayFromComputerSettings.devicesKeepAwake.targetId}
            data-setting-id={awayFromComputerSettings.devicesKeepAwake.id}
            selected={mode === 'awake'}
            disabled={modeBusy}
            title={sleepModeLabel(t(awayFromComputerSettings.devicesKeepAwake.titleKey))}
            hint={t(awayFromComputerSettings.devicesKeepAwake.descriptionKey)}
            onSelect={(button) => void chooseMode('awake', button)}
          />
          <ModeOption
            id={awayFromComputerSettings.awayGuard.targetId}
            data-setting-id={awayFromComputerSettings.awayGuard.id}
            selected={mode === 'privacy'}
            disabled={modeBusy || !awayGuard.available}
            title={t(awayFromComputerSettings.awayGuard.titleKey)}
            hint={privacyHint}
            onSelect={(button) => void chooseMode('privacy', button)}
          />
        </div>
        {nested && (
          <div className="ml-12 mr-4 flex flex-col pb-1">
            {(permissionNotice || tryNow) && (
              <div className="flex flex-col items-start gap-2 pb-3">
                {permissionNotice}
                {tryNow}
              </div>
            )}
            {privacySettings}
          </div>
        )}
        {batteryRow}
      </SettingsCard>
    </SettingsSection>
  );
}
