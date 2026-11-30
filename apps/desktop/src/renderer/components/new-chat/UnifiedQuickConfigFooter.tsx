import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Laptop, Plus, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { UnifiedModelEntry } from '@cindy/model-providers';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { EffortSlider } from '@/components/ui/effort-slider';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { deviceDisplayName } from '@/lib/deviceName';
import { MODEL_HARNESS_COLOR } from '@/lib/modelHarnessPresentation';
import type { Effort } from '@/lib/userPreferences.types';
import { cn } from '@/lib/utils';

import { agentOptionOf } from './agentOptions';
import { harnessChoicesOf } from './ModelHarnessPicker';
import { SpeedIcon } from './SpeedIcon';
import { agentKindOfEngine, type UnifiedEngine, type UnifiedRowConfig } from './unifiedModelSelection';

/** 底栏左侧:本机目录 =「配置模型」入口;远程控制另一台电脑 = 那台电脑的名字(只读)。 */
export type UnifiedQuickConfigLeading =
  | { kind: 'connect'; disabled?: boolean; onClick: () => void }
  | { kind: 'device'; deviceId: string; name: string | null };

/** 底栏右侧调的那一行:当前会话 / 草稿**正在用的**模型行(调用方只在 live 行上给)。 */
export interface UnifiedQuickConfigTarget {
  entry: UnifiedModelEntry;
  config: UnifiedRowConfig;
  disabled: boolean;
  /** 同引擎视图只显示当前 Harness,不提供切换(与配置浮层同一条规则)。 */
  engineLocked: boolean;
}

/**
 * 底栏只调推理强度的那一种:正在用的不是供应商目录里的一行(插件引擎的模型),没有 Harness 可换、
 * 也没有 Fast,只有引擎标与档位滑杆。档位、当前值与写入都由调用方给(插件引擎自己的档位表)。
 */
export interface UnifiedQuickConfigLevelTarget {
  /** 引擎标(插件图标等),悬停写 title。 */
  mark: ReactNode;
  title: string;
  efforts: readonly Effort[];
  effort: Effort | null;
  recommended: Effort | null;
  labelOf: (effort: Effort) => string;
  disabled: boolean;
  onChange: (effort: Effort) => void;
}

/** 滑杆在底栏里的理想长度;放不下时先缩到 MIN 再截断左侧的电脑名。 */
const SLIDER_WIDTH = 120;
/** 「配置模型」从文字收成图标前,和右侧控件之间至少留的间距。 */
const LEADING_GAP = 12;

const CONTROL_BUTTON = cn(
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)]',
  'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
  'hover:bg-[var(--model-item-hover)] hover:text-[var(--text-primary)]',
  'data-[state=open]:bg-[var(--model-item-hover)] data-[state=open]:text-[var(--text-primary)]',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
  'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
);

const harnessLabel = (engine: UnifiedEngine) =>
  engine === 'cc' ? 'Claude Code' : agentOptionOf(engine).label;

/**
 * UnifiedQuickConfigFooter —— 统一模型面板底栏的**快速配置**:Harness · 推理强度小拉杆 · 速度。
 *
 * 它是选中模型配置浮层的**另一种入口**,不是另一套状态:三个控件的值都来自同一份
 * `config`(面板 configOf ⊕ 乐观值),写入都交回面板里同一个 useUnifiedRowActions。
 * 所以这里不判定能力:档位、Fast / 超快、候选引擎全部照 config 与 entry 画。
 *
 * 宽度:面板没有固定宽度(300–460px,随窗口只增不减),底栏本身不参与撑宽
 * (`w-0 min-w-full`)。放不下时依次:「配置模型」收成图标 → 滑杆从 120px 缩到 72px →
 * 截断电脑名。
 */
export function UnifiedQuickConfigFooter({
  leading,
  target,
  levelTarget = null,
  effortLabelOf,
  overlayClassName,
  onEngineChange,
  onEffortChange,
  onFastChange,
}: {
  leading: UnifiedQuickConfigLeading | null;
  target: UnifiedQuickConfigTarget | null;
  /** target 为空时(正在用的是插件引擎的模型)只调档位;两者都有时以 target 为准。 */
  levelTarget?: UnifiedQuickConfigLevelTarget | null;
  effortLabelOf: (agent: AgentKind, effort: Effort) => string;
  overlayClassName?: string | undefined;
  onEngineChange: (engine: UnifiedEngine) => void;
  onEffortChange: (effort: Effort) => void;
  onFastChange: (enabled: boolean | 'ultrafast') => void;
}) {
  const { t } = useTranslation();
  const footRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  const connect = leading?.kind === 'connect' ? leading : null;
  const hasConnect = connect !== null;

  // 「配置模型」文字 + 右侧控件(滑杆按理想长度算)放不下时收成图标。文字宽度读不可见的
  // 量尺,收起后也能判断什么时候放得回去。
  useLayoutEffect(() => {
    const foot = footRef.current;
    if (!foot || !hasConnect) {
      setCompact(false);
      return;
    }
    const fit = () => {
      const controls = controlsRef.current;
      const label = measureRef.current;
      if (!label || foot.clientWidth === 0) return;
      const slider = controls?.querySelector<HTMLElement>('[data-effort-variant="mini"]')?.parentElement;
      // 用布局宽度而不是 scrollWidth:悬停时浮出的档位气泡是绝对定位的,会被 scrollWidth 算进去,
      // 一悬停「配置模型」就收起、底栏跟着跳。滑杆按理想长度折回(它可能正被压缩)。
      const controlsWidth = controls
        ? controls.offsetWidth - (slider ? slider.offsetWidth - SLIDER_WIDTH : 0)
        : 0;
      const style = getComputedStyle(foot);
      const inner = foot.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
      // 按钮 = 左内距 6 + 图标 14 + 间距 8 + 文字 + 右内距 8,左侧 -6px 外扩抵掉左内距。
      const labelWidth = label.offsetWidth + 14 + 8 + 8;
      setCompact(labelWidth + LEADING_GAP + controlsWidth > inner + 1);
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(foot);
    if (controlsRef.current) observer.observe(controlsRef.current);
    return () => observer.disconnect();
    // 调用方每次渲染都给新的 leading 对象:只按「有没有这个入口」与控件组成重跑,不随每次渲染重建观察器。
  }, [hasConnect, target?.config.engine, target?.config.efforts.length, target?.config.fastCapable, !target && !!levelTarget]);

  const connectLabel = t('newChat.modelSelector.source.connect');

  return (
    <div
      ref={footRef}
      data-model-quick-config
      data-compact={compact || undefined}
      className={cn(
        'relative flex h-10 shrink-0 items-center gap-2 border-t border-[var(--model-dropdown-border)] px-3.5',
        // 不参与面板撑宽(同列表顶部警示行的写法):宽度基数 0,终局吃满已定的面板宽。
        'w-0 min-w-full',
      )}
    >
      {connect && (
        <>
          <span
            ref={measureRef}
            aria-hidden
            className="pointer-events-none invisible absolute left-0 top-0 whitespace-nowrap text-13 font-medium"
          >
            {connectLabel}
          </span>
          <button
            type="button"
            disabled={connect.disabled}
            onClick={connect.onClick}
            aria-label={compact ? connectLabel : undefined}
            title={compact ? connectLabel : undefined}
            className={cn(
              '-ml-1.5 flex h-7 shrink-0 items-center gap-2 whitespace-nowrap rounded-full text-13 font-medium text-[var(--text-secondary)]',
              'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
              'hover:bg-[var(--model-item-hover)] hover:text-[var(--text-primary)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
              compact ? 'w-7 justify-center' : 'pl-1.5 pr-2',
            )}
          >
            <Plus size={14} className="shrink-0" />
            {!compact && <span>{connectLabel}</span>}
          </button>
        </>
      )}
      {leading?.kind === 'device' && <DeviceLabel deviceId={leading.deviceId} name={leading.name} />}
      {target && (
        <QuickControls
          ref={controlsRef}
          target={target}
          effortLabelOf={effortLabelOf}
          overlayClassName={overlayClassName}
          onEngineChange={onEngineChange}
          onEffortChange={onEffortChange}
          onFastChange={onFastChange}
        />
      )}
      {!target && levelTarget && <LevelControls ref={controlsRef} target={levelTarget} />}
    </div>
  );
}

/** 只有档位的控件组:引擎标(不可换) · 滑杆 · 速度位留空(与完整控件组同宽,来回切换时滑杆不跳)。 */
function LevelControls({ ref, target }: { ref: RefObject<HTMLDivElement | null>; target: UnifiedQuickConfigLevelTarget }) {
  return (
    <div ref={ref} data-quick-config-controls data-quick-config-level className="-mr-1.5 ml-auto flex shrink-[1000] items-center gap-1">
      <span
        title={target.title}
        aria-label={target.title}
        role="img"
        data-quick-config-engine="plugin"
        className="flex h-7 w-7 shrink-0 items-center justify-center text-[var(--text-secondary)]"
      >
        {target.mark}
      </span>
      {target.efforts.length > 1 && target.effort && (
        <EffortSlider
          variant="mini"
          className="mx-1 shrink-[1000] grow-0 basis-[120px] min-w-[72px]"
          stops={target.efforts}
          value={target.effort}
          recommended={target.recommended}
          labelOf={target.labelOf}
          onChange={target.onChange}
          disabled={target.disabled}
        />
      )}
      <span aria-hidden className="h-7 w-7 shrink-0" />
    </div>
  );
}

/**
 * 远程控制另一台电脑时,列表里是**那台电脑**的模型:底栏左侧写明是哪台,用户才不会把
 * 「那台没有这个供应商」误会成「我的供应商没了」。只读、不可点(那台的设置要到那台上改)。
 * 在线状态读共享的设备目录单例(机器切换器同一份,不额外发请求)。
 */
function DeviceLabel({ deviceId, name: knownName }: { deviceId: string; name: string | null }) {
  const { t } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  const device = devices?.find((candidate) => candidate.deviceId === deviceId);
  const name = deviceDisplayName(deviceId, knownName ?? device?.name, devices ?? []);
  // 目录还没到 = 不知道,不谎报离线。
  const offline = device ? !device.online : false;
  const hint = t('newChat.modelSelector.unified.deviceCatalog', { device: name });
  const offlineLabel = t('taskMove.offline');
  return (
    <span
      data-quick-config-device
      title={hint}
      aria-label={offline ? `${hint} · ${offlineLabel}` : hint}
      role="note"
      className="flex h-7 min-w-[14px] shrink items-center gap-1.5 whitespace-nowrap text-13 font-medium text-[var(--text-secondary)]"
    >
      <Laptop size={14} aria-hidden className={cn('shrink-0', offline && 'text-[var(--text-tertiary)]')} />
      <span className={cn('min-w-0 truncate', offline && 'text-[var(--text-tertiary)]')}>{name}</span>
      {offline && (
        <span className="shrink-0 font-normal text-[var(--text-tertiary)]">· {offlineLabel}</span>
      )}
    </span>
  );
}

function QuickControls({
  ref,
  target,
  effortLabelOf,
  overlayClassName,
  onEngineChange,
  onEffortChange,
  onFastChange,
}: {
  ref: RefObject<HTMLDivElement | null>;
  target: UnifiedQuickConfigTarget;
  effortLabelOf: (agent: AgentKind, effort: Effort) => string;
  overlayClassName: string | undefined;
  onEngineChange: (engine: UnifiedEngine) => void;
  onEffortChange: (effort: Effort) => void;
  onFastChange: (enabled: boolean | 'ultrafast') => void;
}) {
  const { t } = useTranslation();
  const { entry, config, disabled, engineLocked } = target;
  // pi 的「思考」是开关不是档位:开关留在配置浮层里,底栏不画假滑杆。
  const thinkingToggle = config.agent === 'pi' && config.capability?.thinkingToggle === true;
  const showSlider = !thinkingToggle && config.efforts.length > 1 && !!config.effort;
  const engines = harnessChoicesOf(entry, config.engine, engineLocked);
  const engineTitle = `${t('newChat.agentSelect.label')} · ${harnessLabel(config.engine)}`;
  const EngineMark = agentOptionOf(config.engine).Mark;
  const engineMark = (engine: UnifiedEngine, Mark = agentOptionOf(engine).Mark) => (
    <span
      aria-hidden
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center"
      style={{ color: MODEL_HARNESS_COLOR[agentKindOfEngine(engine)] }}
    >
      <Mark size={13} />
    </span>
  );
  const speed = config.fast === 'ultrafast' ? 'ultrafast' : config.fast ? 'fast' : 'standard';
  const speedTitle = `${t('newChat.modelSelector.speed.label')} · ${t(`newChat.modelSelector.speed.${speed}`)}`;
  const recommendedTitle = t('newChat.modelSelector.unified.recommended');

  return (
    // 控件组自身可收缩到「各按钮 + 72px 滑杆」;滑杆收缩权重远大于左侧电脑名,先让出空间。
    <div ref={ref} data-quick-config-controls className="-mr-1.5 ml-auto flex shrink-[1000] items-center gap-1">
      {engines.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              title={engineTitle}
              aria-label={engineTitle}
              data-quick-config-engine={config.engine}
              className={CONTROL_BUTTON}
            >
              {engineMark(config.engine, EngineMark)}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" className={overlayClassName}>
            <DropdownMenuRadioGroup
              value={config.engine}
              onValueChange={(value) => {
                if (value !== config.engine) onEngineChange(value as UnifiedEngine);
              }}
            >
              {engines.map((engine) => (
                <DropdownMenuRadioItem
                  key={engine}
                  value={engine}
                  data-quick-config-engine-option={engine}
                  title={agentKindOfEngine(engine) === entry.recommended ? recommendedTitle : undefined}
                  className="whitespace-nowrap"
                >
                  <span className="flex items-center gap-2">
                    {engineMark(engine)}
                    {harnessLabel(engine)}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <span
          title={engineTitle}
          aria-label={engineTitle}
          role="img"
          data-quick-config-engine={config.engine}
          className="flex h-7 w-7 shrink-0 items-center justify-center"
        >
          {engineMark(config.engine, EngineMark)}
        </span>
      )}
      {showSlider && (
        <EffortSlider
          variant="mini"
          className="mx-1 shrink-[1000] grow-0 basis-[120px] min-w-[72px]"
          stops={config.efforts}
          value={config.effort}
          recommended={config.capability?.defaultEffort ?? null}
          labelOf={(effort) => effortLabelOf(config.agent, effort)}
          onChange={onEffortChange}
          disabled={disabled}
        />
      )}
      {config.fastCapable && config.capability?.supportsUltrafastMode ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              title={speedTitle}
              aria-label={speedTitle}
              data-quick-config-speed={speed}
              className={cn(CONTROL_BUTTON, config.fast && 'text-[var(--fast-accent)] hover:text-[var(--fast-accent)]')}
              style={config.fast ? { backgroundColor: 'color-mix(in srgb, var(--fast-accent) 16%, transparent)' } : undefined}
            >
              {config.fast ? <SpeedIcon mode={config.fast} /> : <Zap size={14} />}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" className={overlayClassName}>
            <DropdownMenuRadioGroup
              value={speed}
              onValueChange={(value) => {
                if (value !== speed) onFastChange(value === 'ultrafast' ? 'ultrafast' : value === 'fast');
              }}
            >
              {(['standard', 'fast', 'ultrafast'] as const).map((option) => (
                <DropdownMenuRadioItem
                  key={option}
                  value={option}
                  data-quick-config-speed-option={option}
                  className="whitespace-nowrap"
                >
                  <span className="flex items-center gap-2">
                    <span aria-hidden className="inline-flex w-4 shrink-0 justify-center text-[var(--text-secondary)]">
                      {option === 'standard' ? null : <SpeedIcon mode={option === 'ultrafast' ? 'ultrafast' : true} />}
                    </span>
                    {t(`newChat.modelSelector.speed.${option}`)}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : config.fastCapable ? (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onFastChange(!config.fast)}
          aria-pressed={!!config.fast}
          title={t('newChat.modelSelector.unified.fastTip')}
          aria-label={t('newChat.modelSelector.unified.fastTip')}
          data-quick-config-fast
          className={cn(CONTROL_BUTTON, config.fast && 'text-[var(--fast-accent)] hover:text-[var(--fast-accent)]')}
          // Fast 开启态与配置浮层同一套语义色:前景 fast-accent、底色由同一个 var 派生。
          style={config.fast ? { backgroundColor: 'color-mix(in srgb, var(--fast-accent) 16%, transparent)' } : undefined}
        >
          <Zap size={14} fill={config.fast ? 'currentColor' : 'none'} />
        </button>
      ) : (
        // 不支持 Fast 的模型留同宽空位:来回切模型时拉杆不左右跳。
        <span aria-hidden className="h-7 w-7 shrink-0" />
      )}
    </div>
  );
}

