import { appearanceSettings } from './AppearanceSection.settings-search';
/**
 * StreamFadeSection — Settings → 外观 下的「回复动效」分区。
 *
 * - 文字渐显:控制流式输出时正文的淡入浮现动效(词段 / inline code 原子 + 列表圆点
 *   同帧浮现,见 rehypeStreamWordFade):开(默认)= 新内容淡入;关 = 文字直接显示。
 *   系统 reduced-motion 开启时动效无条件关闭,本开关不覆盖该行为。
 *   存储走 useStreamFadePreference。
 * - 状态动画:运行状态栏左侧用闪光(默认)、光球、点阵还是像素猫,用下拉选择。
 *   下方预览按「思考 → 写回复 → 编辑文件 → 压缩 → 等待 → 完成」轮播。
 * - 闪光 / 光球 / 点阵的颜色:色块排在预览右侧、靠右对齐,不另起标题(2026-12-01 负责人要求)。几套预设 +
 *   最后一个「自定义」:点开 Cindy 自己的取色浮层(色相滑条 + 色值输入)。色块沿用任务标签色块的写法。
 *
 * 偏好都只存 override,切回默认即清除(规则 20);切换即时生效,正在运行的任务也立刻应用。
 * 版式用 settings-rows 的分区/卡片/行(外观页的子分区,组名 h3)。
 */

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
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useInViewport } from '@/hooks/useInViewport';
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

/** 预览轮播的阶段与对应的状态栏文案(复用状态栏自己的翻译)。 */
const PREVIEW_STEPS: readonly { phase: RunningIndicatorPhase; labelKey: string }[] = [
  { phase: 'thinking', labelKey: 'ccAgent.agentStatus.thinking' },
  { phase: 'writing', labelKey: 'ccAgent.agentStatus.generating' },
  { phase: 'editing', labelKey: 'ccAgent.agentStatus.editingFiles' },
  { phase: 'compacting', labelKey: 'ccAgent.agentStatus.compacting' },
  { phase: 'waiting', labelKey: 'ccAgent.agentStatus.waiting' },
  // 最后一步演示完成的收尾(闪光对勾 / 光球提亮后停下 / 猫眯眼 / 点阵写出对勾)。
  { phase: 'done', labelKey: 'ccAgent.agentStatus.done' },
];
/**
 * 每一步停留时长:长于阶段最短停留,也长于闪光最长的一圈(环绕 3.2s)——闪光要等
 * 当前这一圈播完才换式,步长太短会看不到新动作。
 */
const PREVIEW_STEP_MS = 3600;

function RunningIndicatorPreview({ style }: { style: RunningIndicatorStyle }) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const accent = useIndicatorAccent(style);
  // 预览滚出设置页可视区(挂载但看不见)时,图标、文字动画与轮播一并停。
  const [previewEl, setPreviewEl] = useState<HTMLDivElement | null>(null);
  const inViewport = useInViewport(previewEl);
  const [step, setStep] = useState(0);
  useEffect(() => {
    // 减少动效时不轮播:停在「思考」的静态画面。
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
      // 与运行状态栏左段同一套字号、间距与配色(文字见 RunningStatusText)。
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

/** 色块外观:20px 圆,0.5px 中性描边;选中时外加 2px 主文字色的中性选中圈(与任务标签色块同一写法)。 */
const SWATCH_HIT = 'flex h-8 w-8 items-center justify-center rounded-full hover:bg-[var(--surface-hover)]';
const SWATCH_DOT = 'h-5 w-5 rounded-full border-[0.5px] border-[var(--border-default)]';
const SWATCH_SELECTED = 'outline outline-2 outline-offset-2 outline-[var(--text-primary)]';
const SWATCH_FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

/**
 * 自定义颜色的取色浮层:一条色相滑条(拖动即换色,饱和度与亮度取鲜明的一档)+ 一个色值输入框
 * (想要灰、浅、深等特定颜色时直接输入 #rrggbb,输入合法即生效)。都是 Cindy 现有的 Slider / Input,
 * 不用 Chromium 原生取色器(负责人:那个不像 Cindy)。
 */
function ColorPickerPanel({ value, choice, onPick }: { value: string; choice: string; onPick: (next: string) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(value.toUpperCase());
  // 外部值变了(拖滑条)就同步输入框;离开输入框时丢掉没输完的半截色值。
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

/**
 * 闪光 / 光球 / 点阵的颜色:一排预设色块 + 最后一个「自定义」(打开取色浮层)。三种偏好都读,按样式取其一,
 * 避免切换样式时 hook 顺序变化。取色拖动时连续触发,偏好落盘已去抖。
 */
function IndicatorColorSwatches({ style }: { style: ColorableStyle }) {
  const { t } = useTranslation();
  const isDark = useIsDarkMode();
  const prefs = { sparkle: useSparkleColorPreference(), orb: useOrbColorPreference(), matrix: useMatrixColorPreference() };
  const { color, setColor } = prefs[style] as { color: string; setColor: (next: string) => void };
  const ids = PRESET_IDS[style];
  const fill = (choice: string): CSSProperties =>
    style === 'orb'
      ? { backgroundImage: orbSwatchFill(resolveOrbStops(choice as OrbColorChoice, isDark)) }
      : // 默认思考橙直接取状态栏强调色,与真实状态栏同源。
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
  const { preference, setPreference } = useStreamFadePreference();
  const { style, setStyle } = useRunningIndicatorPreference();
  const enabled = preference === 'on';
  const indicatorSetting = appearanceSettings.runningIndicatorLabel;

  return (
    <SettingsSection title={t('settings.streamFade.title')} headingLevel={3}>
      <SettingsCard>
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
              width="xs"
              value={style}
              onValueChange={(next) => setStyle(next as RunningIndicatorStyle)}
              options={indicatorSetting.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            />
          }
        >
          {/* 预览在左;闪光 / 光球 / 点阵的颜色色块在右、靠右对齐,窄宽时换到下一行。 */}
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
