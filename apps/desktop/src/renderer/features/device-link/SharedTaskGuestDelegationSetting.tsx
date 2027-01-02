import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SharedTaskSettings } from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { SettingsNotice } from '@/components/ui/settings-rows';
import { sharedTasksSettings } from '@/components/settings/SharedTasks.settings-search';
import { useSettingDefinition } from '@/components/settings/useSettingDefinition';

type GuestDelegationState =
  | { phase: 'loading' }
  | { phase: 'load-failed' }
  | { phase: 'ready'; enabled: boolean; saving: boolean; saveFailed: boolean };

function readGuestDelegation(value: unknown): boolean {
  return !!value && typeof value === 'object' && (value as Partial<SharedTaskSettings>).guestDelegation === true;
}

export function SharedTaskGuestDelegationSetting({ readOnly = false }: { readOnly?: boolean }) {
  const { t } = useTranslation();
  const guestDelegation = useSettingDefinition(sharedTasksSettings.guestDelegation);
  const [state, setState] = useState<GuestDelegationState>({ phase: 'loading' });
  const revision = useRef(0);
  const mounted = useRef(true);
  const saving = useRef(false);
  const titleId = useId();
  const hintId = useId();
  const errorId = useId();

  const load = useCallback(() => {
    const account = window.electronAPI?.sharedTask?.account;
    if (!account) return;
    const loadRevision = ++revision.current;
    setState({ phase: 'loading' });
    void account({ action: 'settings' })
      .then((value) => {
        if (mounted.current && loadRevision === revision.current) {
          setState({ phase: 'ready', enabled: readGuestDelegation(value), saving: false, saveFailed: false });
        }
      })
      .catch(() => {
        if (mounted.current && loadRevision === revision.current) setState({ phase: 'load-failed' });
      });
  }, []);

  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const save = (next: boolean) => {
    const account = window.electronAPI?.sharedTask?.account;
    if (readOnly || !account || state.phase !== 'ready' || state.saving || saving.current) return;
    const previous = state.enabled;
    const saveRevision = ++revision.current;
    saving.current = true;
    setState({ phase: 'ready', enabled: previous, saving: true, saveFailed: false });
    void account({ action: 'settings', guestDelegation: next })
      .then((value) => {
        if (mounted.current && saveRevision === revision.current) {
          setState({ phase: 'ready', enabled: readGuestDelegation(value), saving: false, saveFailed: false });
        }
      })
      .catch(() => {
        if (mounted.current && saveRevision === revision.current) {
          setState({ phase: 'ready', enabled: previous, saving: false, saveFailed: true });
        }
      })
      .finally(() => {
        saving.current = false;
      });
  };

  if (!window.electronAPI?.sharedTask?.account) return null;

  const saveFailed = state.phase === 'ready' && state.saveFailed;
  return (
    <section
      {...guestDelegation.anchorProps}
      aria-labelledby={titleId}
      className="mt-8 border-t border-[var(--border-default)] pt-5"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h3 id={titleId} className="text-14 font-medium">{guestDelegation.title}</h3>
          <p id={hintId} className="mt-1 text-12 text-[var(--text-secondary)]">{guestDelegation.description}</p>
        </div>
        <Switch
          {...guestDelegation.controlProps}
          aria-labelledby={titleId}
          aria-describedby={saveFailed ? `${hintId} ${errorId}` : hintId}
          disabled={readOnly || state.phase !== 'ready' || state.saving}
          checked={state.phase === 'ready' && state.enabled}
          onCheckedChange={save}
        />
      </div>
      {state.phase === 'load-failed' && (
        <div className="mt-3">
          <SettingsNotice
            tone="error"
            action={<Button variant="secondary" onClick={load}>{t('sharedTask.retryAction')}</Button>}
          >
            {t('sharedTask.guestDelegationLoadError')}
          </SettingsNotice>
        </div>
      )}
      {saveFailed && (
        <div id={errorId} className="mt-3">
          <SettingsNotice tone="error">{t('sharedTask.guestDelegationSaveError')}</SettingsNotice>
        </div>
      )}
    </section>
  );
}
