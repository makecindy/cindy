import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Download, Puzzle, RefreshCw } from 'lucide-react';

import { cn } from '@/lib/utils';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Button } from '@/components/ui/button';
import { SettingsBlock, SettingsRow } from '@/components/ui/settings-rows';
import { withDefaultOverride, type DefaultOverrideReset } from './DefaultOverrideControls';
import type {
  BrowserBackendHealth,
  BrowserBackendHealthReason,
} from '../../../shared/browserBackend';

type BackendKind = 'external' | 'rsb-webview' | 'user-browser';

interface BrowserBackendSubsectionProps {
  active: BackendKind;
  pending: boolean;
  recovering: boolean;
  health: BrowserBackendHealth | null;
  onSelect: (kind: BackendKind) => void;
  onRecover: () => void;
  reset?: DefaultOverrideReset;
  userBrowserPluginSupportsControl?: boolean;
  userBrowserPluginState?: 'not-installed' | 'disabled' | 'enabled';
  onSetUpUserBrowser?: () => void;
  userBrowserSetupBusy?: boolean;
}

const SETUP_KEY = 'settings.computerUse.browserBackend.userBrowserSetup';
const PLUGIN_STEP_KEYS = {
  'not-installed': {
    title: `${SETUP_KEY}.installPluginTitle`,
    body: `${SETUP_KEY}.pluginBody`,
    action: `${SETUP_KEY}.installPlugin`,
  },
  disabled: {
    title: `${SETUP_KEY}.enablePluginTitle`,
    body: `${SETUP_KEY}.pluginBody`,
    action: `${SETUP_KEY}.enablePlugin`,
  },
  enabled: {
    title: `${SETUP_KEY}.updatePluginTitle`,
    body: `${SETUP_KEY}.updatePluginBody`,
    action: `${SETUP_KEY}.updatePlugin`,
  },
} as const;

function healthReasonKey(reason: BrowserBackendHealthReason | undefined): string {
  switch (reason) {
    case 'disposing':
      return 'settings.computerUse.browserBackend.health.reasons.disposing';
    case 'host-unavailable':
      return 'settings.computerUse.browserBackend.health.reasons.hostUnavailable';
    case 'start-failed':
      return 'settings.computerUse.browserBackend.health.reasons.startFailed';
    case 'recovery-failed':
      return 'settings.computerUse.browserBackend.health.reasons.recoveryFailed';
    case 'extension-disconnected':
      return 'settings.computerUse.browserBackend.health.reasons.extensionDisconnected';
    case 'plugin-missing':
      return 'settings.computerUse.browserBackend.health.reasons.pluginMissing';
    case 'browser-missing':
      return 'settings.computerUse.browserBackend.health.reasons.browserMissing';
    case 'status-failed':
    default:
      return 'settings.computerUse.browserBackend.health.reasons.statusFailed';
  }
}

export function BrowserBackendSubsection({
  active,
  pending,
  recovering,
  health,
  onSelect,
  onRecover,
  userBrowserPluginSupportsControl = false,
  userBrowserPluginState = 'not-installed',
  onSetUpUserBrowser,
  userBrowserSetupBusy = false,
  reset,
}: BrowserBackendSubsectionProps) {
  const { t } = useTranslation();
  const setting = useSettingDefinition(additionalSettings.browserTarget);
  const selectedOption = additionalSettings.browserTarget.options.find(({ value }) => value === active);
  const embeddedHealth =
    active === 'rsb-webview' && health?.active === 'rsb-webview' ? health : null;
  const userBrowserHealth =
    active === 'user-browser' && health?.active === 'user-browser' ? health : null;
  const setupKeys = userBrowserHealth?.reason === 'browser-missing'
    ? { title: `${SETUP_KEY}.installBrowserTitle`, body: `${SETUP_KEY}.installBrowserBody`, action: 'settings.computerUse.browser.download' }
    : userBrowserHealth?.reason === 'plugin-updating'
    ? { title: `${SETUP_KEY}.updatingTitle`, body: `${SETUP_KEY}.updatingBody`, action: '' }
    : userBrowserHealth?.reason === 'plugin-selection-required' ||
      (userBrowserHealth?.reason === 'plugin-missing' && userBrowserPluginState === 'enabled' && userBrowserPluginSupportsControl)
      ? { title: `${SETUP_KEY}.selectPluginTitle`, body: `${SETUP_KEY}.selectPluginBody`, action: `${SETUP_KEY}.selectPlugin` }
      : userBrowserHealth?.reason === 'plugin-missing'
        ? PLUGIN_STEP_KEYS[userBrowserPluginState]
        : { title: `${SETUP_KEY}.connectExtensionTitle`, body: `${SETUP_KEY}.connectionBody`, action: `${SETUP_KEY}.openExtensionStore` };
  return (
    <SettingsBlock {...setting.anchorProps} className="p-0">
      <SettingsRow
        className="cindy-segmented-row"
        title={setting.title}
        hint={<span aria-live="polite">{selectedOption ? t(selectedOption.descriptionKey) : null}</span>}
        trailing={withDefaultOverride(
          <SegmentedControl<BackendKind>
            {...setting.controlProps}
            value={active}
            disabled={pending}
            onValueChange={onSelect}
            aria-label={setting.title}
            options={setting.options}
          />,
          reset,
        )}
      />
      {embeddedHealth ? (
        <SettingsBlock className="flex flex-wrap items-center justify-between gap-3">
          <div
            className={cn(
              'flex min-w-0 flex-1 items-start gap-2 text-12 leading-[1.5]',
              embeddedHealth.status === 'error'
                ? 'text-[var(--error-fg)]'
                : 'text-[var(--settings-section-desc)]',
            )}
            role={embeddedHealth.status === 'error' ? 'alert' : 'status'}
          >
            {embeddedHealth.status === 'error' ? (
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            ) : (
              <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
            )}
            <span>
              {embeddedHealth.status === 'error'
                ? t('settings.computerUse.browserBackend.health.error', {
                    reason: t(healthReasonKey(embeddedHealth.reason)),
                  })
                : t('settings.computerUse.browserBackend.health.ready')}
            </span>
          </div>
          <Button
            data-settings-search-action="Reconnect the selected browser"
            variant="secondary"
            loading={recovering}
            type="button"
            onClick={onRecover}
            disabled={pending || !embeddedHealth.canRecover}
          >
            <RefreshCw size={12} />
            {embeddedHealth.status === 'error'
              ? t('settings.computerUse.browserBackend.health.recover')
              : t('settings.computerUse.browserBackend.health.reconnect')}
          </Button>
        </SettingsBlock>
      ) : null}
      {userBrowserHealth &&
      userBrowserHealth.status === 'error' &&
      (userBrowserHealth.reason === 'browser-missing' ||
        userBrowserHealth.reason === 'plugin-updating' ||
        userBrowserHealth.reason === 'plugin-selection-required' ||
        userBrowserHealth.reason === 'plugin-missing' ||
        userBrowserHealth.reason === 'extension-disconnected') ? (
        <SettingsBlock className="flex flex-wrap items-center justify-between gap-3">
          <div
            className="flex min-w-0 flex-1 basis-[280px] items-start gap-2 text-12 leading-[1.5]"
            role="status"
          >
            {userBrowserHealth.reason === 'browser-missing' ? (
              <Download size={14} className="mt-0.5 shrink-0 text-[var(--settings-section-desc)]" />
            ) : userBrowserHealth.reason !== 'extension-disconnected' ? (
              <Puzzle size={14} className="mt-0.5 shrink-0 text-[var(--settings-section-desc)]" />
            ) : (
              <RefreshCw size={14} className="mt-0.5 shrink-0 text-[var(--settings-section-desc)]" />
            )}
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium text-[var(--settings-section-title)]">
                {t(setupKeys.title)}
              </span>
              <span className="text-[var(--settings-section-desc)]">
                {t(setupKeys.body)}
              </span>
            </div>
          </div>
          {onSetUpUserBrowser && userBrowserHealth.reason !== 'plugin-updating' ? (
            <Button
              data-settings-search-action="Repair the selected browser connection"
              variant="secondary"
              type="button"
              loading={userBrowserSetupBusy}
              onClick={onSetUpUserBrowser}
              disabled={pending || userBrowserSetupBusy}
            >
              {t(setupKeys.action)}
            </Button>
          ) : null}
        </SettingsBlock>
      ) : userBrowserHealth ? (
        <SettingsBlock
          className={cn(
            'flex items-start gap-2 text-12 leading-[1.5]',
            userBrowserHealth.status === 'error'
              ? 'text-[var(--error-fg)]'
              : 'text-[var(--settings-section-desc)]',
          )}
          role={userBrowserHealth.status === 'error' ? 'alert' : 'status'}
        >
          {userBrowserHealth.status === 'error' ? (
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          ) : (
            <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
          )}
          <span>
            {userBrowserHealth.status === 'error'
              ? t('settings.computerUse.browserBackend.health.userBrowserError', {
                  reason: t(healthReasonKey(userBrowserHealth.reason)),
                })
              : t('settings.computerUse.browserBackend.health.userBrowserReady')}
          </span>
        </SettingsBlock>
      ) : null}
    </SettingsBlock>
  );
}
