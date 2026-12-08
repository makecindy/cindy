import { useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { ShortcutCombo } from '@/components/ui/shortcut-combo';
import { SettingsRow } from '@/components/ui/settings-rows';
import { getVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import {
  getAppShortcutCombos,
  getAppShortcutGlobalFailures,
  getAppShortcutLinuxX11,
  getAppShortcutOverrides,
  getAppShortcutPlatform,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import { voiceInputShortcutToAppShortcutCombo } from '@/voice-input/appShortcutConflict';
import {
  findYieldedAppShortcutReason,
  getAppShortcutDefinition,
  isAppShortcutAvailableOnPlatform,
} from '../../../shared/appShortcuts';
import { awayFromComputerSettings } from './AwayFromComputerSection.settings-search';
import { appShortcutSettings } from './KeyboardShortcutsSection.settings-search';

const ID = 'away-guard';

function readSnapshot(): string {
  return JSON.stringify({
    combos: getAppShortcutCombos(ID),
    overrides: getAppShortcutOverrides(),
    failed: getAppShortcutGlobalFailures().includes(ID),
  });
}

export function useAwayGuardShortcutAvailable(): boolean {
  const platform = useSyncExternalStore(subscribeAppShortcuts, getAppShortcutPlatform);
  return isAppShortcutAvailableOnPlatform(ID, platform, getAppShortcutLinuxX11(), window.electronAPI?.osRelease);
}

export function AwayGuardShortcutRow() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const platform = useSyncExternalStore(subscribeAppShortcuts, getAppShortcutPlatform);
  const snapshot = useSyncExternalStore(subscribeAppShortcuts, readSnapshot);
  const { combos, overrides, failed } = useMemo(() => JSON.parse(snapshot) as {
    combos: ReturnType<typeof getAppShortcutCombos>;
    overrides: ReturnType<typeof getAppShortcutOverrides>;
    failed: boolean;
  }, [snapshot]);
  const voiceShortcut = getVoiceInputSettings().shortcut;
  const yielded = useMemo(() => {
    if (combos.length > 0) return null;
    const voiceCombo = voiceShortcut && voiceInputShortcutToAppShortcutCombo(voiceShortcut);
    return findYieldedAppShortcutReason(
      ID,
      overrides,
      platform,
      voiceCombo ? [voiceCombo] : [],
      getAppShortcutLinuxX11(),
      window.electronAPI?.osRelease,
    );
  }, [combos.length, overrides, platform, voiceShortcut]);
  const setting = awayFromComputerSettings.awayGuardShortcut;
  const status = failed && combos.length > 0
    ? <span className="text-[var(--error-fg)]">{t('settings.shortcuts.errors.globalOccupied')}</span>
    : yielded
      ? yielded.kind === 'voice'
        ? t('settings.shortcuts.yielded.voice')
        : t('settings.shortcuts.yielded.shortcut', {
            name: t(getAppShortcutDefinition(yielded.ownerId).labelKey),
          })
      : null;

  return (
    <SettingsRow
      id={awayFromComputerSettings.awayGuardShortcut.targetId}
      data-setting-id={setting.id}
      title={t(setting.titleKey)}
      hint={
        <span className="flex flex-col gap-1">
          <span>{t(setting.descriptionKey)}</span>
          {status && <span>{status}</span>}
        </span>
      }
      trailing={
        <span className="flex shrink-0 items-center gap-2">
          {combos.length > 0 && <ShortcutCombo combos={combos} platform={platform} tone="muted" />}
          <Button
            data-settings-search-action="Opens the keyboard shortcuts page at the privacy screen shortcut"
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => navigate(`/settings?tab=shortcuts&section=${appShortcutSettings[ID].id}`)}
          >
            {t(combos.length > 0 ? 'settings.windowBehavior.awayGuard.shortcut.change' : 'settings.windowBehavior.awayGuard.shortcut.set')}
          </Button>
        </span>
      }
    />
  );
}
