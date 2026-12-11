import { appearanceSettings } from './AppearanceSection.settings-search';

import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Pipette } from 'lucide-react';

import { Switch } from '@/components/ui/switch';
import { Select } from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SettingsCard, SettingsField, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useStreamFadePreference } from '@/hooks/useStreamFadePreference';
import { useMotionPreference } from '@/hooks/useMotionPreference';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useInViewport } from '@/hooks/useInViewport';
import { toast } from '@/lib/toast';
import type { MotionPreference } from '../../../shared/appearanceSettings';
import { useHueDrag } from './useHueDrag';
import {
  useMatrixColorPreference,
  useOrbColorPreference,
  useRunningIndicatorPreference,
  useSparkleColorPreference,
  type RunningIndicatorStyle,
} from '@/hooks/useRunningIndicatorPreference';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { cn } from '@/lib/utils';
import { RunningIndicator } from '@/features/cc-agent/RunningIndicator';
import { RunningText, runningTextClass, useIndicatorAccent } from '@/features/cc-agent/RunningStatusText';
import {
  MATRIX_PRESET_IDS,
  ORB_PRESET_IDS,
  SPARKLE_PRESET_IDS,
  hexHue,
  hueToHex,
  normalizeHex,
  orbSwatchFill,
  resolveAccentColor,
  resolveOrbStops,
  type AccentColorChoice,
  type OrbColorChoice,
} from '@/features/cc-agent/lib/runningIndicatorPalette';
import type { RunningIndicatorPhase } from '@/features/cc-agent/lib/runningIndicatorPhase';

const PREVIEW_STEPS: readonly { phase: RunningIndicatorPhase; labelKey: string }[] = [
  { phase: 'thinking', labelKey: 'ccAgent.agentStatus.thinking' },
  { phase: 'writing', labelKey: 'ccAgent.agentStatus.generating' },
  { phase: 'editing', labelKey: 'ccAgent.agentStatus.editingFiles' },
  { phase: 'compacting', labelKey: 'ccAgent.agentStatus.compacting' },
  { phase: 'waiting', labelKey: 'ccAgent.agentStatus.waiting' },
  { phase: 'done', labelKey: 'ccAgent.agentStatus.done' },
];
const PREVIEW_STEP_MS = 3600;

function RunningIndicatorPreview({ style }: { style: RunningIndicatorStyle }) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const accent = useIndicatorAccent(style);
  const [previewEl, setPreviewEl] = useState<HTMLDivElement | null>(null);
  const inViewport = useInViewport(previewEl);
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (reducedMotion) {
      setStep(0);
      return;
    }
    if (!inViewport) return;
    const timer = setInterval(() => setStep((n) => (n + 1) % PREVIEW_STEPS.length), PREVIEW_STEP_MS);
    return () => clearInterval(timer);
  }, [style, reducedMotion, inViewport]);
  const current = PREVIEW_STEPS[step];
  const textState = current.phase === 'done' ? 'done' : 'active';

  return (
    <div
      ref={setPreviewEl}
      aria-hidden
      className="flex h-8 select-none items-center gap-[6px] text-13 font-medium text-[var(--status-bar-accent)]"
      style={accent}
    >
      <RunningIndicator variant={style} phase={current.phase} reducedMotion={reducedMotion || !inViewport} />
      <span className={cn('truncate', inViewport && runningTextClass(style, textState))}>
        <RunningText style={style} state={inViewport ? textState : null} text={t(current.labelKey)} />
      </span>
    </div>
  );
}

const SWATCH_HIT = 'flex h-8 w-8 items-center justify-center rounded-full hover:bg-[var(--surface-hover)]';
const SWATCH_DOT = 'h-5 w-5 rounded-full border-[0.5px] border-[var(--border-default)]';
const SWATCH_SELECTED = 'outline outline-2 outline-offset-2 outline-[var(--text-primary)]';
const SWATCH_FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

function ColorPickerPanel({ value, choice, onPick }: { value: string; choice: string; onPick: (next: string) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(value.toUpperCase());
  useEffect(() => setDraft(value.toUpperCase()), [value]);
  const hueDrag = useHueDrag(choice, onPick, hueToHex);
  return (
    <div className="flex flex-col gap-2">
      <Slider
        className="running-hue-slider"
        data-settings-search-action="pick-indicator-color-hue"
        aria-label={t('settings.streamFade.colorPicker.hue')}
        min={0}
        max={359}
        step={1}
        value={[hexHue(value)]}
        {...hueDrag}
      />
      <div className="flex items-center gap-2">
        <span className={cn(SWATCH_DOT, 'h-6 w-6 shrink-0')} style={{ background: value }} />
        <Input
          size="sm"
          mono
          className="min-w-0 flex-1"
          data-settings-search-action="type-indicator-color-hex"
          ariaLabel={t('settings.streamFade.colorPicker.hex')}
          value={draft}
          onChange={(next) => {
            setDraft(next);
            const hex = normalizeHex(next);
            if (hex) onPick(hex);
          }}
          onBlur={() => setDraft(value.toUpperCase())}
        />
      </div>
    </div>
  );
}

type ColorableStyle = 'sparkle' | 'orb' | 'matrix';
const isColorable = (style: RunningIndicatorStyle): style is ColorableStyle => style !== 'cat';
const PRESET_IDS: Record<ColorableStyle, readonly string[]> = {
  sparkle: SPARKLE_PRESET_IDS,
  orb: ORB_PRESET_IDS,
  matrix: MATRIX_PRESET_IDS,
};

function IndicatorColorSwatches({ style }: { style: ColorableStyle }) {
  const { t } = useTranslation();
  const isDark = useIsDarkMode();
  const prefs = { sparkle: useSparkleColorPreference(), orb: useOrbColorPreference(), matrix: useMatrixColorPreference() };
  const { color, setColor } = prefs[style] as { color: string; setColor: (next: string) => void };
  const ids = PRESET_IDS[style];
  const fill = (choice: string): CSSProperties =>
    style === 'orb'
      ? { backgroundImage: orbSwatchFill(resolveOrbStops(choice as OrbColorChoice, isDark)) }
      :
        { background: resolveAccentColor(choice as AccentColorChoice, isDark) ?? 'var(--status-bar-accent)' };
  const custom = ids.includes(color) ? null : color;
  const customLabel = custom
    ? t('settings.streamFade.colorPicker.customSelected', { color: custom.toUpperCase() })
    : t('settings.streamFade.colorPicker.custom');

  return (
    <div
      role="group"
      aria-label={t(`settings.streamFade.${style}Color.label`)}
      className="-mr-1 flex shrink-0 flex-wrap items-center justify-end gap-0.5"
    >
      {ids.map((id) => {
        const label = t(`settings.streamFade.${style}Color.presets.${id}`);
        return (
          <button
            key={id}
            type="button"
            aria-label={label}
            aria-pressed={color === id}
            title={label}
            onClick={() => setColor(id)}
            data-settings-search-action="pick-indicator-color-preset"
            className={cn(SWATCH_HIT, SWATCH_FOCUS)}
          >
            <span className={cn(SWATCH_DOT, color === id && SWATCH_SELECTED)} style={fill(id)} />
          </button>
        );
      })}
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={customLabel}
            aria-pressed={custom !== null}
            title={customLabel}
            data-settings-search-action="open-indicator-color-picker"
            className={cn(SWATCH_HIT, SWATCH_FOCUS)}
          >
            {custom ? (
              <span className={cn(SWATCH_DOT, SWATCH_SELECTED)} style={fill(custom)} />
            ) : (
              <span className={cn(SWATCH_DOT, 'flex items-center justify-center bg-[var(--surface-chip)] text-[var(--text-secondary)]')}>
                <Pipette size={12} aria-hidden />
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-60 p-3">
          <ColorPickerPanel value={custom ?? (style === 'orb' ? '#df0c27' : '#ea6b17')} choice={color} onPick={setColor} />
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function StreamFadeSection() {
  const { t } = useTranslation();
  const { motionPreference, setMotionPreference } = useMotionPreference();
  const { preference, setPreference } = useStreamFadePreference();
  const { style, setStyle } = useRunningIndicatorPreference();
  const enabled = preference === 'on';
  const motionSetting = appearanceSettings.motionPreferenceLabel;
  const indicatorSetting = appearanceSettings.runningIndicatorLabel;

  return (
    <SettingsSection title={t('settings.streamFade.title')} headingLevel={3}>
      <SettingsCard>
        <SettingsRow
          id={appearanceSettings.motionPreferenceLabel.targetId}
          title={t(motionSetting.titleKey)}
          hint={t(motionSetting.descriptionKey)}
          trailing={
            <Select
              data-setting-id={motionSetting.id}
              label={t('settings.streamFade.motionPreference.aria')}
              width="sm"
              value={motionPreference}
              onValueChange={(next) => {
                void setMotionPreference(next as MotionPreference).then((ok) => {
                  if (!ok) toast.error(t('settings.streamFade.motionPreference.saveFailed'));
                });
              }}
              options={motionSetting.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            />
          }
        />
        <SettingsRow
          title={t(appearanceSettings.streamFadeLabel.titleKey)}
          hint={t(appearanceSettings.streamFadeLabel.descriptionKey)}
          trailing={
            <Switch data-setting-id={appearanceSettings.streamFadeLabel.id}
              checked={enabled}
              onCheckedChange={(next) => setPreference(next ? 'on' : 'off')}
              aria-label={t('settings.streamFade.toggleAria')}
            />
          }
        />
        <SettingsField
          id={appearanceSettings.runningIndicatorLabel.targetId}
          title={t(indicatorSetting.titleKey)}
          hint={t(indicatorSetting.descriptionKey)}
          action={
            <Select
              data-setting-id={indicatorSetting.id}
              label={t('settings.streamFade.runningIndicator.aria')}
              width="sm"
              value={style}
              onValueChange={(next) => setStyle(next as RunningIndicatorStyle)}
              options={indicatorSetting.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            />
          }
        >
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <div className="min-w-0 flex-1">
              <RunningIndicatorPreview style={style} />
            </div>
            {isColorable(style) && <IndicatorColorSwatches style={style} />}
          </div>
        </SettingsField>
      </SettingsCard>
    </SettingsSection>
  );
}
