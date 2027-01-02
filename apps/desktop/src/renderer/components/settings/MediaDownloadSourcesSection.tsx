import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SettingsBlock, SettingsCard, SettingsNotice, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import { MAX_MEDIA_DOWNLOAD_SOURCES, normalizeMediaDownloadSource } from '../../../shared/mediaDownloadSources';
import { mediaDownloadSourcesSettings } from './MediaDownloadSourcesSection.settings-search';

type SourceError = 'invalid' | 'duplicate' | 'limit';

export function MediaDownloadSourcesSection() {
  const { t } = useTranslation();
  const errorId = useId();
  const [hosts, setHosts] = useState<string[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<SourceError | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      setHosts((await window.electronAPI.maker.mediaDownloadSourcesGet()).hosts);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = async (change: () => Promise<{ hosts: string[] }>): Promise<boolean> => {
    setSaving(true);
    try {
      setHosts((await change()).hosts);
      return true;
    } catch {
      toast.error(t('settings.mediaDownloadSources.saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!hosts || saving) return;
    const host = normalizeMediaDownloadSource(draft);
    const problem: SourceError | null = !host ? 'invalid'
      : hosts.includes(host) ? 'duplicate'
        : hosts.length >= MAX_MEDIA_DOWNLOAD_SOURCES ? 'limit' : null;
    setError(problem);
    if (!host || problem) return;
    if (await save(() => window.electronAPI.maker.mediaDownloadSourcesAdd(host))) setDraft('');
  };

  return (
    <SettingsSection
      id={mediaDownloadSourcesSettings.sources.targetId}
      title={t(mediaDownloadSourcesSettings.sources.titleKey)}
      description={t(mediaDownloadSourcesSettings.sources.descriptionKey)}
    >
      {loadFailed ? (
        <SettingsNotice tone="error" action={
          <Button data-settings-search-action="Reload the trusted download source list" type="button" variant="secondary" size="sm" onClick={() => void load()}>
            {t('settings.mediaDownloadSources.retry')}
          </Button>
        }>
          {t('settings.mediaDownloadSources.loadFailed')}
        </SettingsNotice>
      ) : (
        <SettingsCard>
          <SettingsBlock>
            <form className="flex items-start gap-2" onSubmit={(event) => void add(event)}>
              <div className="min-w-0 flex-1">
                <Input
                  data-setting-id={mediaDownloadSourcesSettings.sources.id}
                  value={draft}
                  onChange={(value) => { setDraft(value); setError(null); }}
                  ariaLabel={t('settings.mediaDownloadSources.inputLabel')}
                  aria-describedby={error ? errorId : undefined}
                  placeholder={t('settings.mediaDownloadSources.placeholder')}
                  disabled={!hosts || saving}
                  error={error !== null}
                  autoComplete="off"
                  spellCheck={false}
                />
                {error && (
                  <p id={errorId} role="alert" className="mt-1.5 text-12 leading-[1.4] text-[var(--text-danger)]">
                    {t(`settings.mediaDownloadSources.errors.${error}`, { count: MAX_MEDIA_DOWNLOAD_SOURCES })}
                  </p>
                )}
              </div>
              <Button data-settings-search-action="Add the entered download domain" type="submit" variant="secondary" size="md" disabled={!hosts || saving || !draft.trim()}>
                {t('settings.mediaDownloadSources.add')}
              </Button>
            </form>
          </SettingsBlock>
          {hosts?.map((host) => (
            <SettingsRow
              key={host}
              title={host}
              trailing={
                <Button
                  data-settings-search-action="Remove this download domain"
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={saving}
                  aria-label={t('settings.mediaDownloadSources.removeHost', { host })}
                  onClick={() => void save(() => window.electronAPI.maker.mediaDownloadSourcesRemove(host))}
                >
                  {t('settings.mediaDownloadSources.remove')}
                </Button>
              }
            />
          ))}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
