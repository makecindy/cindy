import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
/**
 * WebSearchEngineRow — 「打开链接」分区里的「右键网页搜索」:选中文字右键
 * 「在网页中搜索」用哪个搜索引擎。
 *
 * 预设 Bing(默认,与旧行为一致)、Google、DuckDuckGo、百度,或自定义 URL 模板
 * (`%s` 代表搜索词)。自定义模板先在本地用与 main 相同的规则校验,只接受 http/https;
 * 不合格时不保存、给出原因。main 是事实来源,保存后以回读值为准。
 *
 * macOS 的右键菜单是「查询」而不是网页搜索,本行在 macOS 不渲染。
 */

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
  // 选「自定义」但还没有可用模板时,先只在界面上切过去,保存合格模板后才落盘。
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

  // 草稿是否有未保存的编辑:Agent 改设置后重读时,不能把用户正在输入的内容冲掉。
  const editingRef = useRef(false);
  useEffect(() => {
    editingRef.current = pendingCustom || (state !== null && draft.trim() !== state.customUrlTemplate);
  }, [draft, pendingCustom, state]);

  // Agent 通过 update/reset_app_settings 改了 web-search 时重读,页面与右键菜单保持一致。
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
        // main 不可用时保持未加载;菜单仍按默认引擎搜索。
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
    // 已存过合格模板就直接切换;否则等用户填好再保存。
    if (validateWebSearchUrlTemplate(state?.customUrlTemplate).ok) void save({ engine });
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
