import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ErrorNotice } from '@/components/ui/error-notice';
import { toast } from '@/lib/toast';
import { usesMacProtectionOverride } from '../../../shared/macControlPermission';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SETTINGS_HINT, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useAwayGuardSetting } from '@/hooks/useAwayGuardSetting';
import { useKeepAwakeSetting } from '@/hooks/useKeepAwakeSetting';
import { useRemotePowerControlSetting } from '@/hooks/useRemotePowerControlSetting';
import { isAwayGuardDelaySeconds } from '../../../shared/awayGuard';
import { awayFromComputerSettings } from './AwayFromComputerSection.settings-search';
import { BehaviorRow } from './BehaviorRow';

export function AwayFromComputerSection() {
  const { t } = useTranslation();
  const { keepAwake, setKeepAwake } = useKeepAwakeSetting();
  const { remotePowerControlEnabled, setRemotePowerControlEnabled } = useRemotePowerControlSetting();
  const awayGuard = useAwayGuardSetting();
  const privacyOn = awayGuard.available && awayGuard.state?.enabled === true;
  const platform = window.electronAPI?.platform;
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
          checked={keepAwake || privacyOn}
          disabled={privacyOn}
          onCheckedChange={(v) => void setKeepAwake(v)}
          ariaLabel={t(awayFromComputerSettings.devicesKeepAwake.titleKey)}
        />
      ),
    },
    {
      key: 'remote-power-control',
      node: (
        <BehaviorRow
          id={awayFromComputerSettings.devicesRemotePowerControl.targetId}
          data-setting-id={awayFromComputerSettings.devicesRemotePowerControl.id}
          label={t(awayFromComputerSettings.devicesRemotePowerControl.titleKey)}
          hint={t(awayFromComputerSettings.devicesRemotePowerControl.descriptionKey)}
          checked={remotePowerControlEnabled}
          onCheckedChange={(v) => void setRemotePowerControlEnabled(v)}
          ariaLabel={t(awayFromComputerSettings.devicesRemotePowerControl.titleKey)}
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
    if (state.externalRemoteAvailable) {
      rows.push({
        key: 'away-guard-external-remote',
        node: (
          <BehaviorRow
            id={awayFromComputerSettings.awayGuardExternalRemote.targetId}
            data-setting-id={awayFromComputerSettings.awayGuardExternalRemote.id}
            label={t(awayFromComputerSettings.awayGuardExternalRemote.titleKey)}
            hint={t(awayFromComputerSettings.awayGuardExternalRemote.descriptionKey)}
            checked={state.externalRemoteEnabled}
            disabled={awayGuard.busy || !awayGuard.available}
            onCheckedChange={(enabled) => void awayGuard.setExternalRemote(enabled)}
            ariaLabel={t(awayFromComputerSettings.awayGuardExternalRemote.titleKey)}
          />
        ),
      });
    }
  }

  return (
    <SettingsSection title={t('settings.awayFromComputer.title')}>
      <SettingsCard>
        {rows.map((row) => (
          <Fragment key={row.key}>{row.node}</Fragment>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}
