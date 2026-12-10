import { generalSettings } from './GeneralSettings.settings-search';

import { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { SensitivePathsWire } from '@/../shared/sensitivePaths';
import { Button } from '@/components/ui/button';
import { SettingsBlock, SettingsCard, SettingsNotice, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import { SettingsTextInput } from './SettingsTextInput';

type Busy = { action: 'add' } | { action: 'remove'; pattern: string } | null;

export function SensitivePathsSection() {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<SensitivePathsWire | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState<Busy>(null);

  useEffect(() => {
    const read = window.electronAPI?.maker?.sensitivePathsGet;
    if (!read) {
      setLoadFailed(true);
      return;
    }
    let cancelled = false;
    void read()
      .then((next) => {
        if (!cancelled) {
          setLoadFailed(false);
          setSettings(next);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadFailed(true);
          toast.error(t('settings.sensitivePaths.loadFailed'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [t]);

  const add = useCallback(() => {
    const pattern = draft.trim();
    if (!pattern || busy || settings?.unreadable) return;
    setBusy({ action: 'add' });
    void window.electronAPI.maker.sensitivePathsAdd(pattern)
      .then((next) => {
        setSettings(next);
        setDraft('');
      })
      .catch(() => toast.error(t('settings.sensitivePaths.addFailed')))
      .finally(() => setBusy(null));
  }, [busy, draft, settings?.unreadable, t]);

  const remove = useCallback((pattern: string) => {
    if (busy || settings?.unreadable) return;
    setBusy({ action: 'remove', pattern });
    void window.electronAPI.maker.sensitivePathsRemove(pattern)
      .then(setSettings)
      .catch(() => toast.error(t('settings.sensitivePaths.removeFailed')))
      .finally(() => setBusy(null));
  }, [busy, settings?.unreadable, t]);

  return (
    <SensitivePathsSectionView
      settings={settings}
      loadFailed={loadFailed}
      draft={draft}
      busy={busy}
      onDraftChange={setDraft}
      onAdd={add}
      onRemove={remove}
    />
  );
}

export function SensitivePathsSectionView({
  settings,
  loadFailed = false,
  draft,
  busy,
  onDraftChange,
  onAdd,
  onRemove,
}: {
  settings: SensitivePathsWire | null;
  loadFailed?: boolean;
  draft: string;
  busy: Busy;
  onDraftChange: (value: string) => void;
  onAdd: () => void;
  onRemove: (pattern: string) => void;
}) {
  const { t } = useTranslation();
  const patterns = settings?.patterns ?? [];
  const unreadable = Boolean(settings?.unreadable);
  const full = settings ? patterns.length >= settings.maxPatterns : true;
  const canAdd = Boolean(settings) && !unreadable && !busy && !full && draft.trim().length > 0;

  return (
    <SettingsSection
      title={t(generalSettings.sensitivePaths.titleKey)}
      description={t('settings.sensitivePaths.description')}
    >
      {loadFailed && !settings && (
        <SettingsNotice tone="error">{t('settings.sensitivePaths.loadFailed')}</SettingsNotice>
      )}
      {unreadable && (
        <SettingsNotice tone="error">{t('settings.sensitivePaths.unreadable')}</SettingsNotice>
      )}
      <SettingsCard>
        <SettingsBlock className="flex items-center gap-2">
          <SettingsTextInput
            data-setting-id={generalSettings.sensitivePaths.id}
            value={draft}
            onChange={onDraftChange}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (canAdd) onAdd();
              }
            }}
            ariaLabel={t('settings.sensitivePaths.inputAria')}
            placeholder={t('settings.sensitivePaths.placeholder')}
            maxLength={settings?.maxPatternLength}
            disabled={!settings || unreadable || full}
            size="md"
            mono
            className="min-w-0 flex-1"
          />
          <Button
            data-settings-search-action="Add a sensitive path pattern to protect"
            variant="secondary"
            size="md"
            compact
            type="button"
            loading={busy?.action === 'add'}
            disabled={!canAdd}
            onClick={onAdd}
          >
            <Plus size={14} aria-hidden />
            {t('settings.sensitivePaths.add')}
          </Button>
        </SettingsBlock>
        {settings && patterns.length === 0 ? (
          <SettingsRow title={t('settings.sensitivePaths.empty')} hint={t('settings.sensitivePaths.builtinHint')} />
        ) : (
          patterns.map((pattern) => (
            <SettingsRow
              key={pattern}
              title={<span className="font-mono">{pattern}</span>}
              trailing={
                <Button
                  data-settings-search-action="Remove this sensitive path pattern"
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  compact
                  type="button"
                  loading={busy?.action === 'remove' && busy.pattern === pattern}
                  disabled={Boolean(busy) || unreadable}
                  aria-label={t('settings.sensitivePaths.removeAria', { pattern })}
                  onClick={() => onRemove(pattern)}
                >
                  <Trash2 size={14} aria-hidden />
                </Button>
              }
            />
          ))
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
