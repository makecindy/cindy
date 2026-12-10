import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useAppSettingsRevision } from '@/hooks/useAppSettingsRevision';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { SETTINGS_HINT, SettingsField } from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import {
  validateWebSearchUrlTemplate,
  WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS,
  type WebSearchEngineId,
  type WebSearchSettingsWire,
  type WebSearchTemplateError,
} from '../../../shared/webSearchEngine';
import { DefaultOverrideControls } from './DefaultOverrideControls';

export function WebSearchEngineRow() {
  const { t } = useTranslation();
  const setting = useSettingDefinition(personalizationDetailsSettings.webSearchEngineLabel);
  const errorId = useId();
  const [state, setState] = useState<WebSearchSettingsWire | null>(null);
  const [pendingCustom, setPendingCustom] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<WebSearchTemplateError | null>(null);
  const [saving, setSaving] = useState(false);
  const api = window.electronAPI?.webSearch;
  const hidden = window.electronAPI?.platform === 'darwin' || !api;

  const apply = useCallback((next: WebSearchSettingsWire) => {
    setState(next);
    setDraft(next.customUrlTemplate);
    setPendingCustom(false);
    setError(null);
  }, []);

  const editingRef = useRef(false);
  useEffect(() => {
    editingRef.current = pendingCustom || (state !== null && draft.trim() !== state.customUrlTemplate);
  }, [draft, pendingCustom, state]);

  const settingsRevision = useAppSettingsRevision('web-search');
  useEffect(() => {
    if (hidden || !api) return;
    let active = true;
    void api.getSettings()
      .then((next) => {
        if (!active) return;
        if (!editingRef.current) apply(next);
        else setState(next);
      })
      .catch(() => {
      });
    return () => { active = false; };
  }, [api, apply, hidden, settingsRevision]);

  const save = useCallback(async (patch: { engine?: WebSearchEngineId; customUrlTemplate?: string }) => {
    setSaving(true);
    try {
      if (!api) return false;
      apply(await api.setSettings(patch));
      return true;
    } catch {
      toast.error(t('settings.webSearch.saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  }, [api, apply, t]);

  if (hidden) return null;

  const selected: WebSearchEngineId = pendingCustom ? 'custom' : state?.engine ?? 'bing';
  const showCustom = selected === 'custom';

  const onEngineChange = (value: string) => {
    const engine = value as WebSearchEngineId;
    setError(null);
    if (engine !== 'custom') {
      setPendingCustom(false);
      void save({ engine });
      return;
    }
    const savedTemplate = state?.customUrlTemplate ?? '';
    const draftDirty = draft.trim() !== '' && draft.trim() !== savedTemplate;
    if (!draftDirty && validateWebSearchUrlTemplate(savedTemplate).ok) void save({ engine });
    else setPendingCustom(true);
  };

  const onSaveCustom = () => {
    const checked = validateWebSearchUrlTemplate(draft);
    if (!checked.ok) {
      setError(checked.error);
      return;
    }
    void save({ engine: 'custom', customUrlTemplate: checked.template }).then((ok) => {
      if (ok) toast.success(t('settings.webSearch.saved'));
    });
  };

  const onReset = () => {
    if (!api) return;
    void api.resetSettings()
      .then((next) => {
        apply(next);
        toast.success(t('settings.defaults.restored'));
      })
      .catch(() => toast.error(t('settings.webSearch.saveFailed')));
  };

  const draftUnchanged = state?.engine === 'custom' && draft.trim() === state.customUrlTemplate;

  return (
    <SettingsField
      {...setting.anchorProps}
      title={setting.title}
      hint={setting.description}
      action={
        <>
          <DefaultOverrideControls isCustomized={state?.isCustomized ?? false} disabled={saving} onReset={onReset} />
          <Select
            {...setting.controlProps}
            label={t('settings.webSearch.ariaLabel')}
            width="sm"
            value={selected}
            disabled={!state || saving}
            onValueChange={onEngineChange}
            options={setting.options}
          />
        </>
      }
    >
      {showCustom ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Input
              data-settings-search-action="Edit the custom web search URL template"
              className="min-w-0 flex-1"
              mono
              value={draft}
              maxLength={WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS}
              placeholder="https://www.example.com/search?q=%s"
              ariaLabel={t('settings.webSearch.custom.ariaLabel')}
              aria-describedby={errorId}
              aria-invalid={error ? true : undefined}
              error={Boolean(error)}
              disabled={saving}
              onChange={(value) => { setDraft(value); setError(null); }}
              onKeyDown={(event) => { if (event.key === 'Enter') onSaveCustom(); }}
            />
            <Button
              data-settings-search-action="Save the custom web search URL template"
              variant="secondary"
              disabled={saving || draftUnchanged || !draft.trim()}
              onClick={onSaveCustom}
            >
              {t('settings.webSearch.custom.save')}
            </Button>
          </div>
          <p id={errorId} role={error ? 'alert' : undefined}
            className={error ? 'text-12 leading-[1.4] text-[var(--error-fg)]' : SETTINGS_HINT}>
            {error ? t(`settings.webSearch.custom.errors.${error}`) : t('settings.webSearch.custom.hint')}
          </p>
        </div>
      ) : null}
    </SettingsField>
  );
}
