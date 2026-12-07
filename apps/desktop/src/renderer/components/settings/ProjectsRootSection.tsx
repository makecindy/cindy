import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Folder, Info, RotateCcw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SETTINGS_HINT, SettingsBlock, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import type { ProjectsRootState } from '../../../shared/projectsRoot';

const SOURCE_BADGE_KEYS: Record<ProjectsRootState['source'], string> = {
  setting: 'settings.defaults.customizedBadge',
  inferred: 'settings.about.storage.projectsRootInferred',
  default: 'settings.about.storage.projectsRootDefault',
};

/** Where "New project…" puts project folders. Unset follows the suggestion; nothing default is stored. */
export function ProjectsRootSection({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useTranslation();
  const [state, setState] = useState<ProjectsRootState | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  const api = window.electronAPI.projectsRoot;

  useEffect(() => {
    if (!api) return;
    let active = true;
    const request = ++revision.current;
    void api.get().then((value) => { if (active && request === revision.current) setState(value); }).catch((error) => {
      if (active) toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.projectsRootFailed' })));
    });
    return () => { active = false; revision.current++; };
  }, [api, t]);

  const update = async (action: 'choose' | 'reset') => {
    if (pending.current) return;
    pending.current = true;
    const request = ++revision.current;
    setBusy(true);
    try {
      const value = await api[action]();
      if (request === revision.current) setState(value);
    } catch (error) {
      toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.projectsRootFailed' })));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  if (!api) return null;
  const description = t('settings.about.storage.projectsRootDescription');
  const row = (
    <SettingsRow
      wrap
      title={
        <span className="inline-flex items-center gap-1.5">
          <span role="heading" aria-level={3}>{t('settings.about.storage.projectsRootTitle')}</span>
          {embedded && (
            <Tip text={description}>
              <span
                tabIndex={0}
                className="inline-flex items-center rounded-full text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                aria-label={description}
              >
                <Info size={13} aria-hidden />
              </span>
            </Tip>
          )}
        </span>
      }
      tag={state && <Badge>{t(SOURCE_BADGE_KEYS[state.source])}</Badge>}
      hint={state && (
        <span className="flex min-w-0 items-center gap-1.5 font-mono text-12" title={state.path}>
          <Folder size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          <span className="min-w-0 select-text truncate">{state.path}</span>
        </span>
      )}
      trailing={
        <div className="flex shrink-0 items-center gap-1.5">
          {state?.source === 'setting' && (
            <Tip text={t('settings.about.storage.projectsRootReset')}>
              <Button data-settings-search-action="Restore the suggested projects folder" variant="secondary" tone="quiet" size="sm" compact className="w-7 px-0" disabled={busy} aria-label={t('settings.about.storage.projectsRootReset')} onClick={() => void update('reset')}>
                <RotateCcw size={14} aria-hidden />
              </Button>
            </Tip>
          )}
          <Button variant="secondary" size="sm" compact disabled={busy} onClick={() => void update('choose')}>
            {t('settings.about.storage.projectsRootChoose')}
          </Button>
        </div>
      }
    />
  );
  if (embedded) return row;
  return (
    <SettingsCard>
      {row}
      <SettingsBlock>
        <p className={cn('flex items-start gap-1.5', SETTINGS_HINT)}>
          <Info size={13} className="mt-0.5 shrink-0" aria-hidden />{description}
        </p>
      </SettingsBlock>
    </SettingsCard>
  );
}
