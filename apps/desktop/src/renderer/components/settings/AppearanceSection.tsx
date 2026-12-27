import { useLimitedAppearanceMascot, useLimitedAppearancePreference } from '@/hooks/useLimitedAppearancePreference';
import { appearanceSettings, UI_FONT_PRESETS, CODE_FONT_PRESETS, TERMINAL_FONT_PRESETS } from './AppearanceSection.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';

import { Switch } from '@/components/ui/switch';
import { SegmentedControl } from '@/components/ui/segmented-control';
import {
  Copy,
  FolderOpen,
  Import as ImportIcon,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { basename, cn } from '@/lib/utils';
import { useLiveView } from '@/lib/liveView';
import { createLogger } from '@/lib/logger';
import { openNewTaskLocalDialogue } from '@/features/cc-agent/lib/newTaskEntry';
import { prefillThemeCreatorDraft } from '@/lib/themeCreatorDraft';
import { resolveIsDark, useTheme } from '@/hooks/useTheme';
import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  useFontSettings,
} from '@/hooks/useFontSettings';
import { useSidebarCardMode, useSidebarMainViewMode } from '@/hooks/useSidebarCardMode';
import { DEFAULT_FAMILY_ID, getThemeFamilies, resolveFamilyVariant, tryGetFamily, type ThemeFamily } from '@/themes/families';
import { resolveThemeValue } from '@/themes/theme-service';
import type { Theme } from '@/themes/types';
import { buildCopyFromTheme, getLocalThemes, onLocalThemesChange, refreshLocalThemes } from '@/themes/local-themes';
import { toast } from '@/lib/toast';
import { isLocalThemeId } from '../../../shared/local-themes';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Tip } from '@/components/ui/tooltip';
import { Slider } from '@/components/ui/slider';
import { TrackbarRow } from '@/components/ui/trackbar-row';
import { extractIpcError } from '@/utils/ipcError';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { ChatLayoutSettings } from './ChatLayoutSettings';
import { DockIconPicker } from './DockIconPicker';
import { SettingsTextInput } from './SettingsTextInput';
import { FontFamilyPicker } from './FontFamilyPicker';
import { LayoutResetControl } from './LayoutResetControl';
import { UserBubbleSettings } from './UserBubbleSettings';
import { SETTINGS_PAGE_TITLE_CLASS, SettingsBlock, SettingsCard, SettingsField, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { WallpaperSection } from './WallpaperSection';
import {
  APPEARANCE_LIMITS,
  DEFAULT_TERMINAL_FONT_FAMILY,
} from '../../../shared/appearanceSettings';

const log = createLogger('settings/AppearanceSection');

const IMPORT_ERROR_KEYS: Record<string, string> = {
  THEME_UNSUPPORTED_FILE: 'settings.appearance.localThemes.importUnsupported',
  THEME_CONTRAST_UNSUPPORTED: 'settings.appearance.localThemes.importContrastUnsupported',
  THEME_USES_INCLUDE: 'settings.appearance.localThemes.importUsesInclude',
  THEME_NOT_A_FILE: 'settings.appearance.localThemes.importNotAFile',
  THEME_FILE_TOO_LARGE: 'settings.appearance.localThemes.importTooLarge',
  THEME_WRITE_ERROR: 'settings.appearance.localThemes.importWriteError',
  THEME_IMPORT_INTERNAL: 'settings.appearance.localThemes.importInternalError',
};

const REMOVE_ERROR_KEYS: Record<string, string> = {
  THEME_REMOVE_INVALID: 'settings.appearance.localThemes.removeInvalid',
  THEME_REMOVE_NOT_FOUND: 'settings.appearance.localThemes.removeNotFound',
  THEME_REMOVE_BUSY: 'settings.appearance.localThemes.removeBusy',
  THEME_REMOVE_FAILED: 'settings.appearance.localThemes.removeFailed',
};

type ThemeOption = 'light' | 'dark' | 'system';

const THEME_OPTIONS = appearanceSettings.modeLabel.options.map(({ value }) => value);







const CODE_FONT_PREVIEW_SAMPLE =
  '// preview 0O 1lI\n' +
  'const greet = (name: string, n = 3): string =>\n' +
  '  `Hello, ${name}!`.repeat(n);\n' +
  'if (greet("AI", 0).length !== 0) throw new Error("oops");';

interface ModePalette {
  canvas: string;
  sidebar: string;
  line: string;
  field: string;
  send: string;
  ink: string;
}

function modePalette(theme: Theme): ModePalette {
  const value = (id: string) => resolveThemeValue(theme, id) ?? `var(--${id})`;
  return {
    canvas: value('surface'),
    sidebar: value('surface-chip'),
    line: value('border-default'),
    field: value('surface-elevated'),
    send: value('text-primary'),
    ink: value('text-tertiary'),
  };
}

function ModeThumbnail({ palette }: { palette: ModePalette }) {
  const bar = 'absolute h-[2px] rounded-full';
  return (
    <span className="absolute inset-0" style={{ background: palette.canvas }} aria-hidden>
      <span
        className="absolute inset-y-0 left-0 w-[20px] border-r"
        style={{ background: palette.sidebar, borderColor: palette.line }}
      >
        <span
          className="absolute left-[7px] top-[7px] h-[6px] w-[6px] rounded-full"
          style={{ background: palette.ink, opacity: 0.55 }}
        />
        <span
          className={cn(bar, 'left-[5px] top-[18px] w-[10px]')}
          style={{ background: palette.ink, opacity: 0.3 }}
        />
        <span
          className={cn(bar, 'left-[5px] top-[23px] w-[8px]')}
          style={{ background: palette.ink, opacity: 0.3 }}
        />
      </span>
      <span
        className="absolute right-[8px] top-[8px] h-[7px] w-[30px] rounded-[3px]"
        style={{ background: palette.ink, opacity: 0.22 }}
      />
      <span
        className={cn(bar, 'left-[28px] top-[21px] w-[44px]')}
        style={{ background: palette.ink, opacity: 0.45 }}
      />
      <span
        className={cn(bar, 'left-[28px] top-[26px] w-[50px]')}
        style={{ background: palette.ink, opacity: 0.45 }}
      />
      <span
        className={cn(bar, 'left-[28px] top-[31px] w-[32px]')}
        style={{ background: palette.ink, opacity: 0.45 }}
      />
      <span
        className="absolute bottom-[6px] left-[26px] right-[6px] h-[11px] rounded-full border"
        style={{ background: palette.field, borderColor: palette.line }}
      >
        <span
          className="absolute right-[2px] top-1/2 h-[5px] w-[5px] -translate-y-1/2 rounded-full"
          style={{ background: palette.send }}
        />
      </span>
    </span>
  );
}

interface ThemeCardProps {
  value: ThemeOption;
  label: string;
  ariaLabel: string;
  light: ModePalette;
  dark: ModePalette;
  isSelected: boolean;
  onClick: () => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  disabled?: boolean;
}

function ThemeCard({
  value,
  label,
  ariaLabel,
  light,
  dark,
  isSelected,
  onClick,
  onKeyDown,
  disabled = false,
}: ThemeCardProps) {
  return (
    <button data-setting-id={appearanceSettings.modeLabel.id}
      type="button"
      role="radio"
      aria-checked={isSelected}
      aria-label={ariaLabel}
      tabIndex={isSelected ? 0 : -1}
      disabled={disabled}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className="group flex flex-col items-center gap-1.5 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60"
      data-theme-value={value}
    >
      <span
        className={cn(
          'block rounded-xl border-2 p-0.5 transition-colors',
          isSelected
            ? 'border-[var(--settings-theme-preview-border-active)]'
            : cn(
                'border-transparent',
                !disabled && 'group-hover:border-[var(--settings-theme-preview-border)]',
              ),
        )}
      >
        <span
          className="relative block h-[60px] w-[92px] overflow-hidden rounded-lg border"
          style={{ borderColor: 'var(--settings-theme-preview-border)' }}
        >
          <ModeThumbnail palette={value === 'dark' ? dark : light} />
          {value === 'system' ? (
            <span className="absolute inset-0" style={{ clipPath: 'inset(0 0 0 50%)' }}>
              <ModeThumbnail palette={dark} />
            </span>
          ) : null}
        </span>
      </span>
      <span
        className={cn(
          'text-12 transition-colors',
          isSelected
            ? 'font-medium text-[var(--settings-theme-label-active)]'
            : 'text-[var(--settings-theme-label)]',
        )}
      >
        {label}
      </span>
    </button>
  );
}

function LocalThemeIconButton({
  icon: Icon,
  label,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
}) {
  return (
    <Tip text={label}>
      <Button data-settings-search-action="Copy, reveal or refresh local theme files"
        variant="secondary"
        size="lg"
        className="w-9 px-0"
        type="button"
        aria-label={label}
        onClick={onClick}
      >
        <Icon size={16} />
      </Button>
    </Tip>
  );
}

interface FamilyDropdownProps {
  label: string;
  ariaLabel: string;
  families: ThemeFamily[];
  selectedId: string;
  onSelect: (familyId: string) => void;
  getLabel: (family: ThemeFamily) => string;
  getVariantBadge: (family: ThemeFamily) => string | null;
}

function singleVariantType(family: ThemeFamily): 'light' | 'dark' | null {
  if (family.light && !family.dark) return 'light';
  if (!family.light && family.dark) return 'dark';
  return null;
}

function VariantBadge({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <Badge>
      {text}
    </Badge>
  );
}

function FamilyDropdown({
  label,
  ariaLabel,
  families,
  selectedId,
  onSelect,
  getLabel,
  getVariantBadge,
}: FamilyDropdownProps) {
  const selected = families.find((f) => f.id === selectedId) ?? families[0];

  return (
    <SettingsRow
      className="gap-6"
      title={label}
      trailing={
      <Select data-setting-id={appearanceSettings.themeLabel.id}
        label={ariaLabel}
        value={selected.id}
        options={families.map((family) => ({
          value: family.id,
          label: getLabel(family),
          endAdornment: getVariantBadge(family) ? <VariantBadge text={getVariantBadge(family)} /> : undefined,
        }))}
        triggerAdornment={getVariantBadge(selected) ? <VariantBadge text={getVariantBadge(selected)} /> : undefined}
        truncateOptions
        onValueChange={onSelect}
        width="md"
        className="shrink-0"
      />
      }
    />
  );
}

function FontSizeRow({
  sizeKey,
  value,
  onChange,
  isCustomized,
  onReset,
}: {
  sizeKey: 'uiSize' | 'codeSize' | 'terminalSize';
  value: number;
  onChange: (size: number) => void;
  isCustomized: boolean;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const setting = useSettingDefinition(
    sizeKey === 'uiSize'
      ? appearanceSettings.fontUiSizeLabel
      : sizeKey === 'codeSize'
        ? appearanceSettings.fontCodeSizeLabel
        : appearanceSettings.fontTerminalSizeLabel,
  );
  const hintId = setting.anchorProps.id + '-hint';
  const limits = APPEARANCE_LIMITS[sizeKey];
  const commit = () => {
    setDraft(null);
    const next = Number(draft);
    if (draft?.trim() && Number.isFinite(next)) onChange(next);
  };

  return (
    <SettingsBlock {...setting.anchorProps}>
      <TrackbarRow
        label={
          <div className="flex flex-wrap items-center gap-2">
            <span>{setting.title}</span>
            <DefaultOverrideControls isCustomized={isCustomized} onReset={onReset} />
          </div>
        }
        description={setting.description}
        descriptionId={hintId}
        value={
          <SettingsTextInput
            {...setting.controlProps}
            type="number"
            aria-label={setting.title}
            aria-describedby={hintId}
            {...limits}
            step={1}
            value={draft ?? String(value)}
            onChange={setDraft}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              if (event.currentTarget === document.activeElement) event.currentTarget.blur();
              else commit();
            }}
            size="md"
            mono
            className="w-[72px] shrink-0"
            inputClassName="px-3 text-right"
          />
        }
      >
        <Slider
          {...setting.controlProps}
          {...limits}
          step={1}
          value={[value]}
          onValueChange={([next]) => onChange(next)}
          aria-label={t(`settings.appearance.font.${sizeKey}.aria`)}
          aria-describedby={hintId}
        />
      </TrackbarRow>
    </SettingsBlock>
  );
}

export function AppearanceSection() {
  const liveView = useLiveView();
  const navigate = useNavigate();
  const { theme, setTheme, familyId, setFamily } = useTheme();
  const {
    customizedKeys,
    uiFamily,
    uiFontResource,
    codeFamily,
    codeFontResource,
    uiSize,
    codeSize,
    terminalFamily,
    terminalFontResource,
    terminalSize,
    setUiFamily,
    setCodeFamily,
    setUiSize,
    setCodeSize,
    setTerminalFamily,
    setTerminalSize,
    resetUiFamily,
    resetCodeFamily,
    resetUiSize,
    resetCodeSize,
    resetTerminalFamily,
    resetTerminalSize,
  } = useFontSettings();
  const customized = (key: string, legacy: boolean) => customizedKeys ? customizedKeys.includes(key) : legacy;
  const { mode: sidebarViewMode, setMode: setSidebarViewMode } = useSidebarCardMode();
  const { mode: sidebarMainViewMode, setMode: setSidebarMainViewMode } = useSidebarMainViewMode();
  const {
    preference: limitedAppearancePreference,
    setPreference: setLimitedAppearancePreference,
  } = useLimitedAppearancePreference();
  const { shown: mascotShown, setShown: setMascotShown } = useLimitedAppearanceMascot();
  const { t } = useTranslation();
  const [creatingTheme, setCreatingTheme] = useState(false);
  const [localThemesVersion, setLocalThemesVersion] = useState(0);
  const [removeTarget, setRemoveTarget] = useState<Theme | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const families = useMemo(() => getThemeFamilies(), [localThemesVersion]);
  const removableThemes = useMemo(
    () => getLocalThemes().filter((localTheme) => Boolean(localTheme.packageSha256)),
    [localThemesVersion],
  );
  const selectedFamily = families.find((f) => f.id === familyId) ?? families[0];

  useEffect(() => {
    void refreshLocalThemes();
  }, []);

  useEffect(
    () =>
      onLocalThemesChange(() => {
        setLocalThemesVersion((version) => version + 1);
      }),
    [],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const currentIndex = THEME_OPTIONS.indexOf(theme);
      let nextIndex = currentIndex;

      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        nextIndex = (currentIndex + 1) % THEME_OPTIONS.length;
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        nextIndex = (currentIndex - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length;
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        return;
      } else {
        return;
      }

      setTheme(THEME_OPTIONS[nextIndex]);
    },
    [theme, setTheme],
  );

  const getFamilyLabel = useCallback(
    (family: ThemeFamily) =>
      isLocalThemeId(family.id)
        ? `${family.name} ${t('settings.appearance.localBadge')}`
        : family.name,
    [t],
  );

  const handleCreateTheme = useCallback(async () => {
    if (creatingTheme) return;
    setCreatingTheme(true);
    try {
      const result = await prefillThemeCreatorDraft(t('settings.appearance.createTheme.prompt'));
      if (result === 'prepared') openNewTaskLocalDialogue(navigate);
      else if (result === 'unavailable') toast.error(t('settings.appearance.createTheme.unavailable'));
    } catch (error) {
      log.warn('Failed to prepare theme creation draft:', error);
      toast.error(t('settings.appearance.createTheme.startFailed'));
    } finally {
      setCreatingTheme(false);
    }
  }, [creatingTheme, navigate, t]);

  const handleExport = useCallback(async () => {
    const isDark = resolveIsDark(theme);
    const { theme: activeTheme } = resolveFamilyVariant(familyId, isDark ? 'dark' : 'light');
    const { baseId, theme: themeJson } = buildCopyFromTheme(activeTheme);
    const result = await window.electronAPI.localThemes.write({
      baseId,
      theme: themeJson,
    });
    if (!result.success) {
      toast.error(t('settings.appearance.localThemes.exportFailed', { error: result.error }));
      return;
    }
    const [, openResult] = await Promise.all([
      refreshLocalThemes(),
      window.electronAPI.localThemes.openDir(),
    ]);
    if (!openResult.success) {
      log.warn('Failed to open themes dir after export:', openResult.error);
    }
    toast.success(
      t('settings.appearance.localThemes.exportSuccess', { file: basename(result.path) }),
    );
  }, [familyId, t, theme]);

  const handleImport = useCallback(async () => {
    let result;
    try {
      result = await window.electronAPI.localThemes.importExternal();
    } catch (err) {
      const ipcErr = extractIpcError(err);
      const key = ipcErr ? IMPORT_ERROR_KEYS[ipcErr.code] : undefined;
      toast.error(
        key
          ? t(key)
          : t('settings.appearance.localThemes.importFailed', { error: ipcErr?.code ?? 'UNKNOWN' }),
      );
      return;
    }
    if (result.canceled) return;
    await refreshLocalThemes();
    const name = result.written[0]?.name ?? '';
    const skipped = result.report.skippedProtected;
    const unresolved = result.report.unresolved.length;
    const derived = result.report.derivedRoles.length;
    if (skipped > 0 || unresolved > 0 || derived > 0) {
      toast.success(
        t('settings.appearance.localThemes.importPartial', {
          name,
          themeCount: result.written.length,
          skipped,
          unresolved,
          derived,
        }),
      );
      return;
    }
    toast.success(
      t('settings.appearance.localThemes.importSuccess', {
        name,
        themeCount: result.written.length,
      }),
    );
  }, [t]);

  const handleOpenDir = useCallback(async () => {
    const result = await window.electronAPI.localThemes.openDir();
    if (!result.success) {
      toast.error(t('settings.appearance.localThemes.openDirFailed', { error: result.error }));
    }
  }, [t]);

  const handleRefresh = useCallback(async () => {
    await refreshLocalThemes();
    if (isLocalThemeId(familyId)) setFamily(familyId);
    toast.success(t('settings.appearance.localThemes.refreshed'));
  }, [familyId, setFamily, t]);

  const handleRemove = useCallback(async (target: Theme) => {
    setRemovingId(target.id);
    const typeLabel = t(`settings.appearance.theme.${target.type}`);
    try {
      const result = await window.electronAPI.localThemes.remove(target.id);
      if (!result.success) {
        const key = REMOVE_ERROR_KEYS[result.code] ?? 'settings.appearance.localThemes.removeFailed';
        toast.error(t(key, { name: target.name, type: typeLabel }));
        await refreshLocalThemes();
        return;
      }
      await refreshLocalThemes();
      if (isLocalThemeId(familyId) && !tryGetFamily(familyId)) setFamily(DEFAULT_FAMILY_ID);
      toast.success(t('settings.appearance.localThemes.removeSuccess', {
        name: target.name,
        type: typeLabel,
      }));
    } catch (error) {
      log.warn('Failed to remove local theme:', error);
      toast.error(t('settings.appearance.localThemes.removeFailed', {
        name: target.name,
        type: typeLabel,
      }));
    } finally {
      setRemovingId(null);
    }
  }, [familyId, setFamily, t]);

  const lightPalette = modePalette(resolveFamilyVariant(selectedFamily.id, 'light').theme);
  const darkPalette = modePalette(resolveFamilyVariant(selectedFamily.id, 'dark').theme);

  const lockedType = singleVariantType(selectedFamily);
  const modeSelected = (option: ThemeOption) =>
    lockedType ? option === lockedType : theme === option;
  const getVariantBadge = (family: ThemeFamily) => {
    const only = singleVariantType(family);
    return only ? t(`settings.appearance.singleVariant.${only}Only`) : null;
  };

  return (
    <div className="flex flex-col gap-6">
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>
        {t('settings.appearance.title')}
      </h2>

      <div className="flex flex-col gap-9">
        <SettingsSection
          id="settings-search-target-appearance-theme"
          aria-label={t(appearanceSettings.themeLabel.titleKey)}
        >
          <SettingsCard id={appearanceSettings.themeLabel.targetId}>
            <FamilyDropdown
              label={t(appearanceSettings.themeLabel.titleKey)}
              ariaLabel={t('settings.appearance.themeAriaLabel')}
              families={families}
              selectedId={familyId}
              onSelect={setFamily}
              getLabel={getFamilyLabel}
              getVariantBadge={getVariantBadge}
            />

            <SettingsRow
              className="cindy-segmented-row"
              title={<span id={appearanceSettings.modeLabel.targetId}>{t(appearanceSettings.modeLabel.titleKey)}</span>}
              hint={lockedType
                ? t(`settings.appearance.singleVariant.${lockedType}Notice`, { name: selectedFamily.name })
                : undefined}
              trailing={
              <div
                className="flex shrink-0 gap-3"
                role="radiogroup"
                aria-label={t(appearanceSettings.modeLabel.titleKey)}
                aria-disabled={lockedType ? true : undefined}
              >
                <ThemeCard
                  value="light"
                  label={t(appearanceSettings.modeLabel.options[0].labelKey)}
                  ariaLabel={t('settings.appearance.themeAria.light')}
                  light={lightPalette}
                  dark={darkPalette}
                  isSelected={modeSelected('light')}
                  disabled={lockedType !== null}
                  onClick={() => setTheme('light')}
                  onKeyDown={handleKeyDown}
                />

                <ThemeCard
                  value="dark"
                  label={t(appearanceSettings.modeLabel.options[1].labelKey)}
                  ariaLabel={t('settings.appearance.themeAria.dark')}
                  light={lightPalette}
                  dark={darkPalette}
                  isSelected={modeSelected('dark')}
                  disabled={lockedType !== null}
                  onClick={() => setTheme('dark')}
                  onKeyDown={handleKeyDown}
                />

                <ThemeCard
                  value="system"
                  label={t(appearanceSettings.modeLabel.options[2].labelKey)}
                  ariaLabel={t('settings.appearance.themeAria.system')}
                  light={lightPalette}
                  dark={darkPalette}
                  isSelected={modeSelected('system')}
                  disabled={lockedType !== null}
                  onClick={() => setTheme('system')}
                  onKeyDown={handleKeyDown}
                />
              </div>
              }
            />

            <SettingsRow
              title={<span id={appearanceSettings.limitedAppearance.targetId}>{t(appearanceSettings.limitedAppearance.titleKey)}</span>}
              trailing={
                <div className="flex items-center gap-4">
                  {limitedAppearancePreference === 'christmas' ? (
                    <label className="flex cursor-pointer select-none items-center gap-2 whitespace-nowrap text-13 text-[var(--text-secondary)]">
                      <Checkbox
                        data-settings-search-action="Toggle the cat on the composer for the year-round snow effect"
                        checked={mascotShown}
                        onChange={(event) => setMascotShown(event.target.checked)}
                      />
                      {t('settings.appearance.limitedAppearance.mascot')}
                    </label>
                  ) : null}
                  <Select
                    data-setting-id={appearanceSettings.limitedAppearance.id}
                    label={t(appearanceSettings.limitedAppearance.titleKey)}
                    value={limitedAppearancePreference}
                    options={[
                      { value: 'off', label: t('settings.appearance.limitedAppearance.options.off') },
                      { value: 'christmas', label: t('settings.appearance.limitedAppearance.options.christmas') },
                    ]}
                    className="w-max min-w-[120px] shrink-0"
                    contentClassName="w-max min-w-[var(--radix-select-trigger-width)]"
                    onValueChange={(value) => setLimitedAppearancePreference(value === 'christmas' ? 'christmas' : 'off')}
                  />
                </div>
              }
            />

            {window.electronAPI?.platform === 'darwin' ? (
              <SettingsRow
                className="cindy-segmented-row"
                title={<span id={appearanceSettings.appIcon.targetId}>{t(appearanceSettings.appIcon.titleKey)}</span>}
                hint={t(appearanceSettings.appIcon.descriptionKey)}
                trailing={<DockIconPicker />}
              />
            ) : null}

            <SettingsRow
              wrap
              title={<span id={appearanceSettings.localThemesTitle.targetId}>{t(appearanceSettings.localThemesTitle.titleKey)}</span>}
              trailing={
              <div className="flex flex-wrap gap-2">
                <LocalThemeIconButton
                  icon={Copy}
                  label={t('settings.appearance.localThemes.export')}
                  onClick={() => {
                    void handleExport();
                  }}
                />
                <LocalThemeIconButton
                  icon={ImportIcon}
                  label={t('settings.appearance.localThemes.import')}
                  onClick={() => {
                    void handleImport();
                  }}
                />
                <LocalThemeIconButton
                  icon={FolderOpen}
                  label={t('settings.appearance.localThemes.openDir')}
                  onClick={() => {
                    void handleOpenDir();
                  }}
                />
                <LocalThemeIconButton
                  icon={RefreshCw}
                  label={t('settings.appearance.localThemes.refresh')}
                  onClick={() => {
                    void handleRefresh();
                  }}
                />
                <Tip text={t(appearanceSettings.createTheme.descriptionKey)}>
                  <Button
                    id={appearanceSettings.createTheme.targetId}
                    data-setting-id={appearanceSettings.createTheme.id}
                    variant="secondary"
                    size="lg"
                    type="button"
                    loading={creatingTheme}
                    onClick={() => { void handleCreateTheme(); }}
                  >
                    {t(appearanceSettings.createTheme.titleKey)}
                  </Button>
                </Tip>
              </div>
              }
            />

            {removableThemes.length > 0 ? (
              <SettingsField
                title={t('settings.appearance.localThemes.installed')}
                hint={t('settings.appearance.localThemes.installedNote')}
              >
                <ul className="flex flex-col gap-1.5">
                  {removableThemes.map((localTheme) => {
                    const typeLabel = t(`settings.appearance.theme.${localTheme.type}`);
                    const removeLabel = t('settings.appearance.localThemes.remove', {
                      name: localTheme.name,
                      type: typeLabel,
                    });
                    return (
                      <li
                        key={localTheme.id}
                        className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-1.5"
                      >
                        <span className="min-w-0 flex-1 truncate text-13 text-[var(--text-primary)]">
                          {localTheme.name}
                        </span>
                        <Badge>{typeLabel}</Badge>
                        <Tip text={removeLabel}>
                          <Button
                            data-settings-search-action="Removes an imported local theme after confirmation"
                            variant="secondary"
                            size="md"
                            tone="danger"
                            className="w-8 px-0"
                            type="button"
                            disabled={removingId !== null}
                            aria-label={removeLabel}
                            onClick={() => setRemoveTarget(localTheme)}
                          >
                            <Trash2 size={14} aria-hidden />
                          </Button>
                        </Tip>
                      </li>
                    );
                  })}
                </ul>
              </SettingsField>
            ) : null}
          </SettingsCard>
        </SettingsSection>

        <WallpaperSection />
        <UserBubbleSettings />

        <SettingsSection
          id={appearanceSettings.fonts.targetId}
          headingLevel={3}
          title={t(appearanceSettings.fonts.titleKey)}
          aria-label={t(appearanceSettings.fonts.titleKey)}
        >
          <SettingsCard>
            <SettingsField
              id={appearanceSettings.fontUiFamilyLabel.targetId}
              title={t(appearanceSettings.fontUiFamilyLabel.titleKey)}
              hint={t(appearanceSettings.fontUiFamilyLabel.descriptionKey)}
              action={<DefaultOverrideControls isCustomized={customized('uiFamily', Boolean(uiFamily.trim()))} onReset={resetUiFamily} />}
            >
              <FontFamilyPicker data-setting-id={appearanceSettings.fontUiFamilyLabel.id}
                ariaLabel={t('settings.appearance.font.uiFamily.aria')}
                value={uiFamily}
                resource={uiFontResource}
                presets={UI_FONT_PRESETS}
                previewSample={t('settings.appearance.font.previewSamples.ui')}
                previewFallbackFamily="var(--app-font-ui-default)"
                onChange={setUiFamily}
              />
            </SettingsField>

            <FontSizeRow
              sizeKey="uiSize"
              value={uiSize}
              onChange={setUiSize}
              isCustomized={customized('uiSize', uiSize !== DEFAULT_UI_FONT_SIZE)}
              onReset={resetUiSize}
            />

            <SettingsField
              id={appearanceSettings.fontCodeFamilyLabel.targetId}
              title={t(appearanceSettings.fontCodeFamilyLabel.titleKey)}
              hint={t(appearanceSettings.fontCodeFamilyLabel.descriptionKey)}
              action={<DefaultOverrideControls isCustomized={customized('codeFamily', Boolean(codeFamily.trim()))} onReset={resetCodeFamily} />}
            >
              <FontFamilyPicker data-setting-id={appearanceSettings.fontCodeFamilyLabel.id}
                ariaLabel={t('settings.appearance.font.codeFamily.aria')}
                value={codeFamily}
                resource={codeFontResource}
                presets={CODE_FONT_PRESETS}
                previewSample={CODE_FONT_PREVIEW_SAMPLE}
                previewLanguage="typescript"
                previewFallbackFamily="var(--app-font-code-default)"
                onChange={setCodeFamily}
              />
            </SettingsField>

            <FontSizeRow
              sizeKey="codeSize"
              value={codeSize}
              onChange={setCodeSize}
              isCustomized={customized('codeSize', codeSize !== DEFAULT_CODE_FONT_SIZE)}
              onReset={resetCodeSize}
            />

            <SettingsField
              id={appearanceSettings.fontTerminalFamilyLabel.targetId}
              title={t(appearanceSettings.fontTerminalFamilyLabel.titleKey)}
              hint={t(appearanceSettings.fontTerminalFamilyLabel.descriptionKey)}
              action={<DefaultOverrideControls isCustomized={customized('terminalFamily', Boolean(terminalFamily.trim()))} onReset={resetTerminalFamily} />}
            >
              <FontFamilyPicker data-setting-id={appearanceSettings.fontTerminalFamilyLabel.id}
                ariaLabel={t('settings.appearance.font.terminalFamily.aria')}
                value={terminalFamily}
                resource={terminalFontResource}
                presets={TERMINAL_FONT_PRESETS}
                previewSample={t('settings.appearance.font.previewSamples.terminal')}
                previewFallbackFamily={DEFAULT_TERMINAL_FONT_FAMILY}
                onChange={setTerminalFamily}
              />
            </SettingsField>

            <FontSizeRow
              sizeKey="terminalSize"
              value={terminalSize}
              onChange={setTerminalSize}
              isCustomized={customized('terminalSize', terminalSize !== DEFAULT_TERMINAL_FONT_SIZE)}
              onReset={resetTerminalSize}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          id={appearanceSettings.sidebar.targetId}
          headingLevel={3}
          title={t(appearanceSettings.sidebar.titleKey)}
          aria-label={t(appearanceSettings.sidebar.titleKey)}
        >
          <SettingsCard>
            <SettingsRow
              className="cindy-segmented-row"
              title={<span id={appearanceSettings.sidebarCardModeLabel.targetId}>{t(appearanceSettings.sidebarCardModeLabel.titleKey)}</span>}
              hint={t(appearanceSettings.sidebarCardModeLabel.descriptionKey)}
              trailing={
                <SegmentedControl data-setting-id={appearanceSettings.sidebarCardModeLabel.id}
                  aria-label={t('settings.appearance.sidebarCardMode.aria')}
                  value={sidebarViewMode}
                  onValueChange={setSidebarViewMode}
                  options={appearanceSettings.sidebarCardModeLabel.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
                />
              }
            />

            <SettingsRow
              className="cindy-segmented-row"
              title={<span id={appearanceSettings.sidebarMainListModeLabel.targetId}>{t(appearanceSettings.sidebarMainListModeLabel.titleKey)}</span>}
              hint={t(appearanceSettings.sidebarMainListModeLabel.descriptionKey)}
              trailing={
                <SegmentedControl data-setting-id={appearanceSettings.sidebarMainListModeLabel.id}
                  aria-label={t('settings.appearance.sidebarMainListMode.aria')}
                  value={sidebarMainViewMode}
                  onValueChange={setSidebarMainViewMode}
                  options={appearanceSettings.sidebarMainListModeLabel.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
                />
              }
            />

            {liveView.available && (
              <SettingsRow
                id={appearanceSettings.liveView.targetId}
                title={t(appearanceSettings.liveView.titleKey)}
                hint={<span id="live-view-hint">{t(appearanceSettings.liveView.descriptionKey)}</span>}
                trailing={
                  <Switch
                    data-setting-id={appearanceSettings.liveView.id}
                    aria-label={t(appearanceSettings.liveView.titleKey)}
                    aria-describedby="live-view-hint"
                    checked={liveView.enabled}
                    onCheckedChange={liveView.toggle}
                  />
                }
              />
            )}
            <LayoutResetControl />
            <ChatLayoutSettings />
          </SettingsCard>
        </SettingsSection>
      </div>

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        title={removeTarget
          ? t('settings.appearance.localThemes.removeConfirm', {
              name: removeTarget.name,
              type: t(`settings.appearance.theme.${removeTarget.type}`),
            })
          : ''}
        description={t('settings.appearance.localThemes.removeDetail')}
        confirmText={t('settings.appearance.localThemes.removeConfirmAction')}
        confirmVariant="destructive"
        onConfirm={() => {
          const target = removeTarget;
          setRemoveTarget(null);
          if (target) void handleRemove(target);
        }}
      />
    </div>
  );
}
