import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { ShortcutCombo } from '@/components/ui/shortcut-combo';
import { SettingsRow } from '@/components/ui/settings-rows';
import { useAwayGuardSetting } from '@/hooks/useAwayGuardSetting';
import { getVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import {
  getAppShortcutCombos,
  getAppShortcutGlobalFailures,
  getAppShortcutLinuxX11,
  getAppShortcutOverrides,
  getAppShortcutPlatform,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import { requestShortcutRecording } from '@/lib/shortcutRecordingRequest';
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

export function AwayGuardShortcutRow({ notice }: { notice?: ReactNode }) {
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
          {notice && <span className="flex flex-col items-start pt-1">{notice}</span>}
        </span>
      }
      trailing={
        <span className="flex shrink-0 items-center gap-2">
          {combos.length > 0 ? (
            <ShortcutCombo combos={combos} platform={platform} tone="muted" />
          ) : (
            <span className="text-13 text-[var(--text-tertiary)]">{t('settings.shortcuts.none')}</span>
          )}
          <Button
            data-settings-search-action="Opens the keyboard shortcuts page and starts recording the privacy screen shortcut"
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => {
              requestShortcutRecording(ID);
              navigate(`/settings?tab=shortcuts&section=${appShortcutSettings[ID].id}`);
            }}
          >
            {t(combos.length > 0 ? 'settings.windowBehavior.awayGuard.shortcut.change' : 'settings.windowBehavior.awayGuard.shortcut.set')}
          </Button>
        </span>
      }
    />
  );
}

function AwayGuardNoteLink({ section, label }: { section: string; label: string }) {
  const navigate = useNavigate();
  return (
    <Button
      data-settings-search-action="Opens the When You're Away settings for the privacy screen"
      variant="secondary"
      size="xxs"
      type="button"
      onClick={() => navigate(`/settings?section=${section}`)}
    >
      {label}
    </Button>
  );
}

export function AwayGuardShortcutNotes() {
  const { t } = useTranslation();
  const routed = useInRouterContext();
  const awayGuard = useAwayGuardSetting();
  const state = awayGuard.available ? awayGuard.state : null;
  if (!state) return null;
  const notes: { key: string; text: string; section: string; action: string }[] = [];
  if (state.permission === 'missing') {
    notes.push({
      key: 'permission',
      text: t('settings.windowBehavior.awayGuard.shortcut.permissionMissing'),
      section: awayFromComputerSettings.awayGuardShortcut.id,
      action: t('settings.windowBehavior.awayGuard.shortcut.grant'),
    });
  }
  if (state.enabled) {
    notes.push({
      key: 'lock-keys',
      text: t('settings.windowBehavior.awayGuard.shortcut.lockKeysOn'),
      section: awayFromComputerSettings.awayGuard.id,
      action: t('settings.awayFromComputer.title'),
    });
  }
  if (notes.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      {notes.map((note) => (
        <div key={note.key} data-away-guard-note={note.key} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="text-11 leading-[1.4] text-[var(--text-tertiary)]">{note.text}</p>
          {routed && <AwayGuardNoteLink section={note.section} label={note.action} />}
        </div>
      ))}
    </div>
  );
}
