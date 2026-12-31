import { windowBehaviorSettings } from './WindowBehaviorSection.settings-search';

import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';

import { SETTINGS_HINT, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useSwallowActivationClickSettings } from '@/hooks/useSwallowActivationClickSettings';
import { BehaviorRow } from './BehaviorRow';
import { useLoginItemSetting } from '@/hooks/useLoginItemSetting';
import { useMenubarSetting } from '@/hooks/useMenubarSetting';
import { toast } from '@/lib/toast';
import {
  isLinuxCloseBehavior,
  isWindowsCloseBehavior,
  type LinuxCloseBehavior,
  type WindowsCloseBehavior,
} from '../../../shared/windowBehavior';

type DesktopCloseBehavior = LinuxCloseBehavior | WindowsCloseBehavior;

export function WindowBehaviorSection() {
  const { enabled, setEnabled } = useSwallowActivationClickSettings();
  const loginItem = useLoginItemSetting();
  const menubar = useMenubarSetting();
  const { t } = useTranslation();
  const isMac = window.electronAPI?.platform === 'darwin';
  const isWindows = window.electronAPI?.platform === 'win32';
  const isLinux = window.electronAPI?.platform === 'linux';
  const showsSwallowActivationClick = isMac || isWindows || isLinux;
  const [closeBehavior, setCloseBehaviorState] = useState<DesktopCloseBehavior | null>(null);

  useEffect(() => {
    if (!isWindows && !isLinux) return;
    let active = true;
    const getCloseBehavior = isWindows
      ? window.electronAPI.windowBehavior.getWindowsCloseBehavior
      : window.electronAPI.windowBehavior.getLinuxCloseBehavior;
    void getCloseBehavior()
      .then((behavior) => {
        if (active) setCloseBehaviorState(behavior);
      })
      .catch(() => {
      });
    return () => {
      active = false;
    };
  }, [isLinux, isWindows]);

  const setCloseBehavior = (behavior: DesktopCloseBehavior): void => {
    const previous = closeBehavior;
    setCloseBehaviorState(behavior);
    const update =
      isLinux && isLinuxCloseBehavior(behavior)
        ? window.electronAPI.windowBehavior.setLinuxCloseBehavior(behavior)
        : isWindows && isWindowsCloseBehavior(behavior)
          ? window.electronAPI.windowBehavior.setWindowsCloseBehavior(behavior)
          : Promise.reject(new Error('Unsupported close behavior for this platform'));
    void update.catch(() => {
      setCloseBehaviorState(previous);
      toast.error(t('settings.agentResource.saveFailed'));
    });
  };

  const closeBehaviorOptions: readonly DesktopCloseBehavior[] = isLinux
    ? ['minimize', 'quit']
    : ['tray', 'quit'];

  const rows: { key: string; node: ReactNode }[] = [];

  if (loginItem.supported) {
    rows.push({
      key: 'login-item',
      node: (
        <BehaviorRow
          id={windowBehaviorSettings.loginItemLabel.targetId}
          data-setting-id={windowBehaviorSettings.loginItemLabel.id}
          label={t(windowBehaviorSettings.loginItemLabel.titleKey)}
          hint={t(windowBehaviorSettings.loginItemLabel.descriptionKey)}
          checked={Boolean(loginItem.state?.enabled || loginItem.state?.requiresApproval)}
          disabled={!loginItem.state?.available || loginItem.busy}
          onCheckedChange={(enabled) => void loginItem.setEnabled(enabled)}
          ariaLabel={t(windowBehaviorSettings.loginItemLabel.titleKey)}
          note={
            <div
              className="text-12 leading-[1.4] text-[var(--settings-section-sublabel)]"
              aria-live="polite"
            >
              {loginItem.error ? (
                <p role="alert">{t(`settings.windowBehavior.loginItem.${loginItem.error}`)}</p>
              ) : loginItem.state?.requiresApproval ? (
                <p>{t('settings.windowBehavior.loginItem.requiresApproval')}</p>
              ) : loginItem.state?.unavailableReason === 'installation' ? (
                <p>{t('settings.windowBehavior.loginItem.installation')}</p>
              ) : loginItem.busy && !loginItem.state ? (
                <p>{t('settings.windowBehavior.loginItem.loading')}</p>
              ) : null}
            </div>
          }
        />
      ),
    });
  }

  if (menubar.available) {
    const setting = windowBehaviorSettings[isWindows ? 'trayCardLabel' : isLinux ? 'linuxTrayCardLabel' : 'menubarLabel'];
    rows.push({
      key: 'menubar',
      node: (
        <BehaviorRow
          id={setting.targetId}
          data-setting-id={setting.id}
          label={t(setting.titleKey)}
          hint={t(setting.descriptionKey)}
          checked={menubar.state?.enabled === true}
          disabled={menubar.busy}
          onCheckedChange={(enabled) => void menubar.setEnabled(enabled)}
          ariaLabel={t(setting.titleKey)}
        />
      ),
    });
  }

  if (isWindows || isLinux) {
    rows.push({
      key: 'close-behavior',
      node: (
        <SettingsRow
          className="cindy-segmented-row"
          title={
            <span id={windowBehaviorSettings.closeBehaviorLabel.targetId}>
              {t(windowBehaviorSettings.closeBehaviorLabel.titleKey)}
            </span>
          }
          hint={t(windowBehaviorSettings.closeBehaviorLabel.descriptionKey)}
          trailing={
            <SegmentedControl data-setting-id={windowBehaviorSettings.closeBehaviorLabel.id}
              aria-label={t('settings.windowBehavior.closeBehavior.aria')}
              value={closeBehavior}
              onValueChange={setCloseBehavior}
              options={closeBehaviorOptions.map((behavior) => ({
                value: behavior,
                label: t(`settings.windowBehavior.closeBehavior.${behavior}`),
              }))}
            />
          }
        />
      ),
    });
  }

  if (showsSwallowActivationClick) {
    rows.push({
      key: 'activation-click',
      node: (
        <BehaviorRow
          id={windowBehaviorSettings.swallowActivationClickLabel.targetId}
          data-setting-id={windowBehaviorSettings.swallowActivationClickLabel.id}
          label={t(windowBehaviorSettings.swallowActivationClickLabel.titleKey)}
          hint={t(windowBehaviorSettings.swallowActivationClickLabel.descriptionKey)}
          note={
            isMac ? (
              <p className={SETTINGS_HINT}>
                {t('settings.windowBehavior.macRestartNote')}
              </p>
            ) : undefined
          }
          checked={enabled}
          onCheckedChange={setEnabled}
          ariaLabel={t('settings.windowBehavior.swallowActivationClickAria')}
        />
      ),
    });
  }

  return (
    <SettingsSection title={t('settings.windowBehavior.title')}>
      <SettingsCard>
        {rows.map((row) => (
          <Fragment key={row.key}>{row.node}</Fragment>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}
