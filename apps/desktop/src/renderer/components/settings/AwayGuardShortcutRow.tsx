import { useMemo, useSyncExternalStore } from 'react';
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

export function AwayGuardShortcutRow({ flush }: { flush?: boolean }) {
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
      flush={flush}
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
    <button
      data-settings-search-action="Opens the When You're Away settings for the privacy screen"
      type="button"
      onClick={() => navigate(`/settings?section=${section}`)}
      className="shrink-0 cursor-pointer rounded-sm bg-transparent p-0 text-12 font-medium leading-[1.4] text-[var(--text-primary)] underline decoration-[var(--text-tertiary)] underline-offset-2 transition-colors hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      {label}
    </button>
  );
}

export function AwayGuardShortcutDescription({
  description,
  yieldedMessage,
  showStatus,
}: {
  description: string;
  yieldedMessage?: string | null;
  showStatus: boolean;
}) {
  const { t } = useTranslation();
  const routed = useInRouterContext();
  const awayGuard = useAwayGuardSetting();
  const state = awayGuard.available ? awayGuard.state : null;
  const note = showStatus && state
    ? !state.enabled
      ? {
          key: 'inactive',
          text: t('settings.windowBehavior.awayGuard.shortcut.inactive'),
          action: t('settings.awayFromComputer.title'),
        }
      : state.permission === 'missing'
        ? {
            key: 'permission',
            text: t('settings.windowBehavior.awayGuard.shortcut.permissionMissing'),
            action: t('settings.windowBehavior.awayGuard.shortcut.grant'),
          }
        : null
    : null;

  if (note) {
    const toggle = awayFromComputerSettings.awayGuard.id;
    return (
      <div
        data-away-guard-note={note.key}
        title={description}
        className="flex min-w-0 items-center gap-1.5 text-12 leading-[1.4] text-[var(--text-secondary)]"
      >
        <span className="truncate" title={note.text}>
          {note.text}
        </span>
        {routed && (
          <>
            <span aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)]">
              ·
            </span>
            <AwayGuardNoteLink section={toggle} label={note.action} />
          </>
        )}
      </div>
    );
  }

  return (
    <p
      title={showStatus && yieldedMessage ? description : undefined}
      className="truncate text-12 leading-[1.4] text-[var(--text-secondary)]"
    >
      {showStatus && yieldedMessage ? yieldedMessage : description}
    </p>
  );
}
