import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
/**
 * LinkOpenSection — Settings → 个性化 下的「链接打开方式」偏好。
 *
 * 控制消息流里左键点击时的默认打开位置,拆成两个互不影响的开关:
 *   - 外部网页:互联网链接。默认系统默认浏览器。
 *   - 内部网页:本地硬盘 HTML 与本机地址(localhost)。默认内置侧边栏浏览器。
 * 右键菜单里始终两种都可临时选,本设置只决定左键直开走哪个。
 *
 * 存储走 useLinkOpenPreference(localStorage 只存 override,选回默认即清除,
 * 规则 20);每个开关各自「恢复默认」,复用 DefaultOverrideControls。
 *
 * 版式用 settings-rows 的分区/卡片/行:一张卡、两行、控件贴右,
 * 避免两张独立卡把分段控件单独占一整行。
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { validateCustomUrlSchemeInput } from '@cindy/maker-shared/custom-url-scheme';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { toast } from '@/lib/toast';
import {
  LINK_OPEN_DEFAULTS,
  useLinkOpenPreference,
  type LinkOpenKind,
} from '@/hooks/useLinkOpenPreference';
import { SettingsCard, SettingsField, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { DefaultOverrideControls } from './DefaultOverrideControls';

function LinkOpenPreferenceRow({ kind }: { kind: LinkOpenKind }) {
  const { t } = useTranslation();
  const { preference, isCustomized, setPreference } = useLinkOpenPreference(kind);
  const setting = useSettingDefinition(
    kind === 'web'
      ? personalizationDetailsSettings.linkOpenWebLabel
      : personalizationDetailsSettings.linkOpenLocalLabel,
  );

  const onReset = useCallback(() => {
    setPreference(LINK_OPEN_DEFAULTS[kind]);
    toast.success(t('settings.defaults.restored'));
  }, [kind, setPreference, t]);

  return (
    <SettingsRow
      {...setting.anchorProps}
      className="cindy-segmented-row"
      title={setting.title}
      hint={setting.description}
      trailing={
        <div className="cindy-segmented-row-actions">
          <DefaultOverrideControls isCustomized={isCustomized} onReset={onReset} />
          <SegmentedControl
            {...setting.controlProps}
            aria-label={t(`settings.linkOpen.${kind}.ariaLabel`)}
            value={preference}
            onValueChange={setPreference}
            options={setting.options}
          />
        </div>
      }
    />
  );
}

function CustomUrlSchemesRow() {
  const { t } = useTranslation();
  const setting = useSettingDefinition(personalizationDetailsSettings.linkOpenCustomSchemesLabel);
  const [schemes, setSchemes] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadSchemes = useCallback(async () => {
    const api = window.electronAPI?.customUrlSchemes;
    if (!api) return;
    try {
      const res = await api.get();
      setSchemes(res.allowedSchemes);
    } catch {
      /* keep current state */
    }
  }, []);

  useEffect(() => {
    void loadSchemes();
    const onFocus = () => {
      void loadSchemes();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadSchemes]);

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    const localValidation = validateCustomUrlSchemeInput(trimmed);
    if (!localValidation.ok) {
      setErrorText(
        localValidation.reason === 'blocked'
          ? t('settings.linkOpen.customSchemes.blockedError')
          : t('settings.linkOpen.customSchemes.invalidError'),
      );
      return;
    }
    const api = window.electronAPI?.customUrlSchemes;
    if (!api) return;
    setSaving(true);
    setErrorText(null);
    try {
      const res = await api.add(trimmed);
      setSchemes(res.allowedSchemes);
      if (res.ok) {
        setDraft('');
      } else {
        setErrorText(
          res.reason === 'blocked'
            ? t('settings.linkOpen.customSchemes.blockedError')
            : t('settings.linkOpen.customSchemes.invalidError'),
        );
      }
    } catch {
      toast.error(t('settings.linkOpen.customSchemes.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async (scheme: string) => {
    const api = window.electronAPI?.customUrlSchemes;
    if (!api) return;
    setSaving(true);
    try {
      const res = await api.remove(scheme);
      setSchemes(res.allowedSchemes);
    } catch {
      toast.error(t('settings.linkOpen.customSchemes.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsField
      {...setting.anchorProps}
      title={setting.title}
      hint={setting.description}
    >
      <div className="flex flex-col gap-2">
        <form onSubmit={(e) => { void handleAdd(e); }} className="flex items-center gap-2">
          <Input
            {...setting.controlProps}
            value={draft}
            onChange={(value) => {
              setDraft(value);
              if (errorText) setErrorText(null);
            }}
            placeholder={t('settings.linkOpen.customSchemes.placeholder')}
            aria-label={t('settings.linkOpen.customSchemes.inputAriaLabel')}
            className="h-8 max-w-[260px] font-mono text-13"
            disabled={saving}
          />
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            disabled={saving || !draft.trim()}
            data-settings-search-action="Add a custom URL scheme to the allowlist"
          >
            {t('settings.linkOpen.customSchemes.add')}
          </Button>
        </form>
        {errorText ? (
          <p className="text-12 text-[var(--text-danger)]" role="alert">
            {errorText}
          </p>
        ) : null}
        {schemes.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {schemes.map((scheme) => (
              <span
                key={scheme}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-2.5 py-0.5 font-mono text-12 text-[var(--text-primary)]"
              >
                {`${scheme}://`}
                <button
                  type="button"
                  onClick={() => { void handleRemove(scheme); }}
                  disabled={saving}
                  aria-label={t('settings.linkOpen.customSchemes.removeAriaLabel', { scheme: `${scheme}://` })}
                  data-settings-search-action="Remove an allowed custom URL scheme from the allowlist"
                  className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : (
          <p className="text-12 text-[var(--text-tertiary)]">
            {t('settings.linkOpen.customSchemes.empty')}
          </p>
        )}
      </div>
    </SettingsField>
  );
}

export function LinkOpenSection() {
  const { t } = useTranslation();

  return (
    <SettingsSection title={t('settings.linkOpen.title')} description={t('settings.linkOpen.description')}>
      <SettingsCard>
        <LinkOpenPreferenceRow kind="web" />
        <LinkOpenPreferenceRow kind="local" />
        <CustomUrlSchemesRow />
      </SettingsCard>
    </SettingsSection>
  );
}
