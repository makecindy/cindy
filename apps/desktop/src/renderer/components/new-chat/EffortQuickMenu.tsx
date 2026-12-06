import { useEffect, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';

import { EffortSlider } from '@/components/ui/effort-slider';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/segmented-control';
import type { Effort } from '@/lib/userPreferences.types';
import { cn } from '@/lib/utils';
import { effortTierColor } from '@/themes/effortTierColors';

import { SpeedIcon } from './SpeedIcon';

type SpeedValue = boolean | 'ultrafast';
type SpeedKey = 'standard' | 'fast' | 'ultrafast';
type WriteResult = void | boolean | Promise<void | boolean>;

export interface EffortQuickMenuSpeed {
  value: SpeedValue;
  /** 该 (模型, 引擎) 支持超快时给三档,否则只有 标准 / 快速。 */
  ultrafast: boolean;
  onChange: (value: SpeedValue) => WriteResult;
}

const speedKeyOf = (value: SpeedValue): SpeedKey =>
  value === 'ultrafast' ? 'ultrafast' : value ? 'fast' : 'standard';

/**
 * EffortQuickMenu —— **推理强度拉杆 + 速度档**的小浮层内容。
 *
 * 两个入口共用这一份:输入框模型胶囊右侧的强度按钮,和模型面板里每一行行尾的强度标。
 * 它只是配置的另一种入口:档位、当前值与写入全部由调用方给,这里不判定能力。
 * 拖动时右上角的档名跟手变化;写入在途时先显示目标值,写入被拒再落回原值。
 */
export function EffortQuickMenu({
  efforts,
  effort,
  recommended = null,
  recommendedLabel,
  unselectedLabel = null,
  canCommitCurrent,
  labelOf,
  onEffortChange,
  speed,
  hint = null,
  resetAction = null,
  action = null,
  disabled = false,
  externalDragPos = null,
  className,
}: {
  /** 该 (模型, 引擎) 支持的档位,低 → 高;不足两档时不画拉杆。 */
  efforts: readonly Effort[];
  effort: Effort | null;
  recommended?: Effort | null;
  /** 覆盖推荐档位后缀文案（例如自定义智能路由展示「路由默认」）。 */
  recommendedLabel?: string;
  /** effort 为 null 时的混合自定义展示文案（例如自定义路由各来源强度不同时展示「自定义」）。 */
  unselectedLabel?: string | null;
  canCommitCurrent?: boolean;
  labelOf: (effort: Effort) => string;
  onEffortChange: (effort: Effort) => WriteResult;
  /** null = 不支持调速,整行不画。 */
  speed: EffortQuickMenuSpeed | null;
  /** 可选底部极简作用域提示（例如「仅当前任务」）。 */
  hint?: string | null;
  /** 可选恢复混合自定义配置的重置入口（仅在混合路由被任务级覆写时提供）。 */
  resetAction?: { label: string; onClick: () => void } | null;
  /** 可选底部右侧跳转入口（例如直达「智能路由设置」）。 */
  action?: { label: string; onClick: () => void } | null;
  disabled?: boolean;
  /** 外部手势驱动的连续坐标(0..efforts.length-1),透传给内部拉杆同步预览。 */
  externalDragPos?: number | null;
  /** 外层尺寸类;缺省是小浮层自己的固定宽度。 */
  className?: string;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<Effort | null>(null);
  // 写入在途的目标值:以「发起时的已保存值」为凭据,已保存值一变(写成了或被别处改了)就让位。
  const [pendingEffort, setPendingEffort] = useState<{ base: Effort | null; next: Effort } | null>(null);
  const [pendingSpeed, setPendingSpeed] = useState<{ base: SpeedValue; next: SpeedValue } | null>(null);
  useEffect(() => {
    setPendingEffort((current) => (current && current.base !== effort ? null : current));
  }, [effort]);
  const speedValue = speed?.value ?? false;
  useEffect(() => {
    setPendingSpeed((current) => (current && current.base !== speedValue ? null : current));
  }, [speedValue]);

  const shownEffort = pendingEffort && pendingEffort.base === effort ? pendingEffort.next : effort;
  const shownSpeed = pendingSpeed && pendingSpeed.base === speedValue ? pendingSpeed.next : speedValue;
  const showSlider = efforts.length > 1 && (shownEffort !== null || !!unselectedLabel);
  const labelEffort = preview ?? shownEffort;

  const settle = <T,>(result: WriteResult, pending: T, clear: (match: (current: T | null) => T | null) => void) => {
    const drop = () => clear((current) => (current === pending ? null : current));
    void Promise.resolve(result).then((applied) => {
      if (applied === false) drop();
    }, drop);
  };

  const speedOptions: SegmentedOption<SpeedKey>[] = (
    speed?.ultrafast ? (['standard', 'fast', 'ultrafast'] as const) : (['standard', 'fast'] as const)
  ).map((key) => ({
    value: key,
    label: (
      <>
        {key !== 'standard' && <SpeedIcon mode={key === 'ultrafast' ? 'ultrafast' : true} size={11} />}
        {t(`newChat.modelSelector.speed.${key}`)}
      </>
    ),
  }));

  return (
    <div data-effort-quick-menu className={cn('flex max-w-full flex-col', className ?? 'w-[244px]')}>
      {showSlider && (
        <div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-12 leading-[1.333]">
            <span className="text-[var(--text-tertiary)]">{t('newChat.modelSelector.effortLabel')}</span>
            {labelEffort ? (
              <span
                data-effort-quick-value={labelEffort}
                className="ml-auto flex min-w-0 max-w-full items-center gap-1.5 font-medium text-[var(--text-primary)]"
              >
                <span
                  aria-hidden
                  className="h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]"
                  style={{ backgroundColor: effortTierColor(labelEffort) }}
                />
                <span className="truncate">{labelOf(labelEffort)}</span>
                {recommended === labelEffort && (
                  <span className="shrink-0 font-normal text-[var(--text-tertiary)]">
                    · {recommendedLabel ?? t('newChat.modelSelector.unified.recommended')}
                  </span>
                )}
              </span>
            ) : unselectedLabel ? (
              <span
                data-effort-quick-value="custom"
                className="ml-auto flex min-w-0 max-w-full items-center gap-1.5 font-medium text-[var(--text-secondary)]"
              >
                <span
                  aria-hidden
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-tertiary)]"
                />
                <span className="truncate">{unselectedLabel}</span>
              </span>
            ) : null}
          </div>
          <EffortSlider
            className="mt-0.5 pb-3"
            stops={efforts}
            value={shownEffort}
            recommended={recommended}
            unselectedLabel={unselectedLabel}
            canCommitCurrent={canCommitCurrent}
            labelOf={labelOf}
            showBubble={false}
            endLabels="always"
            externalDragPos={externalDragPos}
            onPreviewChange={setPreview}
            onChange={(next) => {
              const pending = { base: effort, next };
              if (next !== shownEffort) setPendingEffort(pending);
              settle(onEffortChange(next), pending, setPendingEffort);
            }}
            disabled={disabled}
          />
          {resetAction && (
            <div className="mt-1 flex items-center justify-end">
              <button
                type="button"
                data-effort-quick-reset
                disabled={disabled}
                onClick={() => {
                  setPendingEffort(null);
                  resetAction.onClick();
                }}
                className={cn(
                  'inline-flex items-center rounded text-11 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]',
                  'disabled:cursor-not-allowed disabled:opacity-50',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                )}
              >
                {resetAction.label}
              </button>
            </div>
          )}
        </div>
      )}
      {speed && (
        <div
          className={cn(
            'flex items-center justify-between gap-3',
            showSlider && 'mt-2.5 border-t border-[var(--model-dropdown-border)] pt-2.5',
          )}
        >
          <span className="shrink-0 text-12 leading-[1.333] text-[var(--text-tertiary)]">
            {t('newChat.modelSelector.speed.label')}
          </span>
          <SegmentedControl
            density="sm"
            aria-label={t('newChat.modelSelector.speed.label')}
            value={speedKeyOf(shownSpeed)}
            options={speedOptions}
            disabled={disabled}
            optionClassName="px-2.5"
            onValueChange={(key) => {
              if (key === speedKeyOf(shownSpeed)) return;
              const next: SpeedValue = key === 'ultrafast' ? 'ultrafast' : key === 'fast';
              const pending = { base: speedValue, next };
              setPendingSpeed(pending);
              settle(speed.onChange(next), pending, setPendingSpeed);
            }}
          />
        </div>
      )}
      {(hint || action) && (
        <div
          className={cn(
            'flex items-center justify-between gap-2 text-11 leading-[1.4]',
            (showSlider || speed) && 'mt-2 border-t border-[var(--model-dropdown-border)] pt-2',
          )}
        >
          {hint && (
            <span data-effort-quick-hint className="min-w-0 truncate text-[var(--text-tertiary)]">
              {hint}
            </span>
          )}
          {action && (
            <button
              type="button"
              data-effort-quick-action
              onClick={action.onClick}
              className={cn(
                'inline-flex shrink-0 items-center gap-0.5 rounded font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                !hint && 'ml-auto',
              )}
            >
              <span>{action.label}</span>
              <ChevronRight size={12} aria-hidden className="shrink-0 opacity-70" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** 浮层卡片的材质:与模型配置浮层同一套(12px 容器、菜单阴影、共享菜单面板底色)。 */
export const EFFORT_QUICK_MENU_SURFACE_CLASS = cn(
  'w-auto rounded-xl border p-3 shadow-[shadow:var(--shadow-menu)]',
  'border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
);

/**
 * 行尾强度标点开的小浮层:锚在那枚标上,portal 到 body(Radix popper,模型面板的外层收起判定
 * 认它是自己人)。Esc / 点外面只收它;再点一次那枚标也是收起,由那次点击自己切换。
 */
export function EffortQuickMenuPopover({
  anchor,
  label,
  className,
  onClose,
  children,
}: {
  anchor: HTMLElement;
  /** 读屏用的浮层名(模型名 + 选项)。 */
  label: string;
  /** 调用方所在浮层层级的 z-index 类(在模态里要压过它)。 */
  className?: string | undefined;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Popover open onOpenChange={(next) => { if (!next) onClose(); }}>
      <PopoverAnchor virtualRef={{ current: anchor }} />
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        collisionPadding={8}
        data-row-quick-menu
        aria-label={label}
        className={cn(EFFORT_QUICK_MENU_SURFACE_CLASS, className)}
        onInteractOutside={(event) => {
          const node = event.target;
          if (node instanceof Node && anchor.contains(node)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (anchor.isConnected) anchor.focus({ preventScroll: true });
        }}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

/**
 * 模型行行尾的「引擎 · 强度 · 速度」标的可点形态:内置模型行与插件引擎的行共用。
 * 几何与纯文字版一致(-mx 抵掉内距),可点与不可点的行尾标对齐在同一条线上。
 */
export function RowQuickConfigButton({
  open,
  className,
  children,
  ...props
}: { open: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-expanded={open}
      data-row-quick-config
      {...props}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      className={cn(
        '-mx-1.5 flex h-6 max-w-[130px] shrink-0 items-center gap-1 rounded-full px-1.5 text-12 font-normal text-[var(--text-tertiary)]',
        'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
        'group-hover/row:bg-[var(--row-quick-config-rest)] group-hover/row:text-[var(--text-secondary)]',
        'hover:!bg-[var(--row-quick-config-hover)] hover:!text-[var(--text-primary)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        'disabled:cursor-not-allowed',
        open && '!bg-[var(--row-quick-config-hover)] !text-[var(--text-primary)]',
        className,
      )}
      style={{
        '--row-quick-config-rest': 'color-mix(in srgb, var(--text-primary) 6%, transparent)',
        '--row-quick-config-hover': 'color-mix(in srgb, var(--text-primary) 12%, transparent)',
      } as CSSProperties}
    >
      {children}
    </button>
  );
}
