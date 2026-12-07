import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Folder, Info, RotateCcw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SETTINGS_HINT, SettingsBlock, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Tip } from '@/components/ui/tooltip';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import type { TaskExportDirectoryState } from '../../../shared/taskExportDirectory';
import { storageManagementCardSettings } from './StorageManagementCard.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

/** Where Agent task exports are saved without asking. Unset keeps the save dialog. */
export function TaskExportDirectorySection({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useTranslation();
  const setting = useSettingDefinition(storageManagementCardSettings.taskExportDirectory);
  // The setting is per account: a result belongs to the owner generation it was read for, so a
  // view kept open across a sign-out or account switch never shows the previous owner's path.
  const ownerGeneration = useOptionalDataOwnerGeneration();
  const [loaded, setLoaded] = useState<{ generation: number; value: TaskExportDirectoryState } | null>(null);
  const state = loaded?.generation === ownerGeneration ? loaded.value : null;
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  const api = window.electronAPI.taskExportDirectory;

  useEffect(() => {
    if (!api) return;
    let active = true;
    const request = ++revision.current;
    void api.get().then((value) => {
      if (active && request === revision.current) setLoaded({ generation: ownerGeneration, value });
    }).catch((error) => {
      if (active) toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.taskExportDirectoryFailed' })));
    });
    return () => { active = false; revision.current++; };
  }, [api, t, ownerGeneration]);

  const update = async (action: 'choose' | 'reset') => {
    if (!api || pending.current) return;
    pending.current = true;
    const request = ++revision.current;
    const generation = ownerGeneration;
    setBusy(true);
    try {
      const value = await api[action]();
      if (request === revision.current) setLoaded({ generation, value });
    } catch (error) {
      toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.taskExportDirectoryFailed' })));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  if (!api) return null;
  // Unreadable or missing folders need attention; exports fail until the owner fixes them.
  const warning = !!state && (state.unreadable || (!!state.path && !state.exists));
  const badge = state && (state.unreadable
    ? t('settings.about.storage.taskExportDirectoryUnreadable')
    : !state.path ? t('settings.about.storage.taskExportDirectoryUnset')
      : !state.exists ? t('settings.about.storage.taskExportDirectoryMissing') : null);
  const canReset = !!state && (state.unreadable || !!state.path);
  const row = (
    <SettingsRow
      {...(embedded ? setting.anchorProps : {})}
      wrap
      title={
        <span className="inline-flex items-center gap-1.5">
          <span role="heading" aria-level={3}>{setting.title}</span>
          {embedded && setting.description && (
            <Tip text={setting.description}>
              <span
                tabIndex={0}
                className="inline-flex items-center rounded-full text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                aria-label={setting.description}
              >
                <Info size={13} aria-hidden />
              </span>
            </Tip>
          )}
        </span>
      }
      tag={badge && (
        // Badge has no warning tone; a folder that needs attention keeps the warning text colour.
        <Badge className={cn(warning && 'text-[var(--warning-fg)]')}>{badge}</Badge>
      )}
      hint={
        state?.path ? (
          <span className="flex min-w-0 items-center gap-1.5 font-mono text-12" title={state.path}>
            <Folder size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
            <span className="min-w-0 select-text truncate">{state.path}</span>
          </span>
        ) : embedded && setting.description ? (
          <span className="text-12 text-[var(--text-tertiary)]">{setting.description}</span>
        ) : undefined
      }
      trailing={
        <div className="flex shrink-0 items-center gap-1.5">
          {canReset && (
            <Tip text={t('settings.about.storage.taskExportDirectoryReset')}>
              <Button data-settings-search-action="Ask for a location on each session export" variant="secondary" tone="quiet" size="sm" compact className="w-7 px-0" disabled={busy} aria-label={t('settings.about.storage.taskExportDirectoryReset')} onClick={() => void update('reset')}>
                <RotateCcw size={14} aria-hidden />
              </Button>
            </Tip>
          )}
          <Button {...setting.controlProps} variant="secondary" size="sm" compact disabled={busy} onClick={() => void update('choose')}>
            {t('settings.about.storage.taskExportDirectoryChoose')}
          </Button>
        </div>
      }
    />
  );
  if (embedded) return row;
  return (
    <SettingsCard {...setting.anchorProps}>
      {row}
      <SettingsBlock>
        <p className={cn('flex items-start gap-1.5', SETTINGS_HINT)}>
          <Info size={13} className="mt-0.5 shrink-0" aria-hidden />{setting.description}
        </p>
      </SettingsBlock>
    </SettingsCard>
  );
}
