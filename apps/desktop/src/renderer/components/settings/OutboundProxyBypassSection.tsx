import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  SETTINGS_HINT,
  SETTINGS_ROW_LABEL_CLASS,
  SettingsBlock,
  SettingsCard,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { generalSettings } from './GeneralSettings.settings-search';
import { SettingsTextInput } from './SettingsTextInput';

export function OutboundProxyBypassSection() {
  const { t } = useTranslation();
  const inputId = useId();
  const [savedDomains, setSavedDomains] = useState('');
  const [draft, setDraft] = useState('');
  const [isCustomized, setIsCustomized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = window.electronAPI?.maker?.outboundProxyBypassGet;
    if (!load) {
      setLoading(false);
      return;
    }
    void load()
      .then((state) => {
        if (cancelled) return;
        setSavedDomains(state.domains);
        setDraft(state.domains);
        setIsCustomized(state.isCustomized);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const isDirty = draft !== savedDomains;

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const save = window.electronAPI?.maker?.outboundProxyBypassSet;
      if (!save || loading || saving || !isDirty) return;
      setSaving(true);
      void save(draft)
        .then((next) => {
          setSavedDomains(next.domains);
          setDraft(next.domains);
          setIsCustomized(next.isCustomized);
        })
        .catch((err: unknown) => {
          toast.error(err instanceof Error ? err.message : t('settings.network.proxyBypass.saveFailed'));
        })
        .finally(() => setSaving(false));
    },
    [draft, isDirty, loading, saving, t],
  );

  const handleReset = useCallback(() => {
    const reset = window.electronAPI?.maker?.outboundProxyBypassReset;
    if (!reset || loading || saving) return;
    setSaving(true);
    void reset()
      .then((next) => {
        setSavedDomains(next.domains);
        setDraft(next.domains);
        setIsCustomized(next.isCustomized);
      })
      .catch((err: unknown) => {
        toast.error(err instanceof Error ? err.message : t('settings.defaults.restoreFailed'));
      })
      .finally(() => setSaving(false));
  }, [loading, saving, t]);

  return (
    <SettingsSection
      title={t('settings.network.proxyBypass.section')}
      action={
        <DefaultOverrideControls
          isCustomized={isCustomized}
          disabled={loading || saving}
          onReset={handleReset}
        />
      }
    >
      <SettingsCard>
        <SettingsBlock className="flex flex-col gap-3 p-4">
          <div className="flex flex-col gap-1">
            <label htmlFor={inputId} className={SETTINGS_ROW_LABEL_CLASS}>
              {t('settings.network.proxyBypass.title')}
            </label>
            <p className={SETTINGS_HINT}>
              {t('settings.network.proxyBypass.description')}
            </p>
          </div>
          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <SettingsTextInput
              id={inputId}
              data-setting-id={generalSettings.outboundProxyBypass.id}
              size="md"
              surface="ivory"
              value={draft}
              onChange={setDraft}
              disabled={loading || saving}
              placeholder={t('settings.network.proxyBypass.placeholder')}
              className="min-w-0 flex-1"
              inputClassName="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
            <Button
              data-settings-search-action="Save outbound proxy bypass domains"
              type="submit"
              variant="primary"
              size="md"
              loading={saving}
              disabled={loading || saving || !isDirty}
            >
              {t('settings.network.proxyBypass.save')}
            </Button>
          </form>
        </SettingsBlock>
      </SettingsCard>
    </SettingsSection>
  );
}
