import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Hand,
  CodeXml,
  ClipboardList,
  Sparkles,
  LockOpen,
  History,
  ChevronDown,
  Check,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { currentFocusedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import { MorphPopover } from '@/components/ui/morph-popover';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip, TooltipShortcutKbd } from '@/components/ui/tooltip';
import {
  useAgentCapabilities,
  type AgentKind,
  type PermissionModeDescriptor,
} from '@/hooks/useAgentCapabilities';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import type { PermissionMode } from '@/lib/userPreferences.types';

interface PermissionSelectorProps {
  /** Optional Host task action, mounted only while the menu is visible. */
  footer?: ReactNode | ((close: () => void) => ReactNode);
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  vendorKey?: 'cc' | 'codex' | 'pi';
  /** device-link 远程会话所属被控端 id;非空 = 权限档从被控端读(本地会话 undefined,行为不变)。 */
  deviceId?: string;
  /** 禁用 trigger。用于断线远程会话等只读 composer 状态。 */
  disabled?: boolean;
  /** 窄容器(如 doc rail)下把 trigger 字号/图标各压一档,默认 false。 */
  dense?: boolean;
  /** 任务内及极窄工具栏只显示当前权限图标，文字通过 tooltip / aria-label 提供。 */
  iconOnly?: boolean;
  /** CREATE AGENT 首页按 Figma 185:2724 使用独立私有 token。 */
  visualVariant?: 'default' | 'create-agent';
  /**
   * Trigger 形态:chip = composer 胶囊(默认,唯一历史形态);field = 设置页表单字段,
   * 与 ModelSelector 的 `triggerVariant="field"` 逐字对齐(同 radius / 同边框 / 同
   * 输入面 token / 同 hover),让设置卡片里的「模型」「权限模式」两个字段等高成套。
   */
  triggerVariant?: 'chip' | 'field';
  /**
   * chip 形态的弹层:默认是 composer 的容器形变(MorphPopover)。模态弹窗里要传 false ——
   * 形变面板挂在弹窗之外,会被模态层挡住点击;改用锚定的 Radix Popover,trigger 外观不变。
   * 与 ModelSelector 的同名开关同一用途。field 形态恒为 Radix,不受它影响。
   */
  useMorphPopover?: boolean;
  /**
   * 可及名上下文前缀(如「权限模式 · chat」)。多实例同屏(IM 目录偏好逐行一个)时
   * 前置到 trigger 的 aria-label,行与行才能被读屏区分 —— 与
   * VendorSegmentedSwitcher.ariaLabel 同一动机;单实例的 composer 不传,行为不变。
   */
  ariaContext?: string;
  /** Disable individual modes without forking the shared permission picker. */
  disabledModes?: Partial<Record<PermissionMode, string>>;
  /** Restrict the shared picker to a smaller product-approved subset. */
  allowedModes?: readonly PermissionMode[];
  /** Settings-only policy, never passed to an engine as a permission mode. */
  onFollowLast?: () => void;
  /** Show a retained legacy value honestly instead of presenting the first available mode as selected. */
  fallbackModeLabel?: string;
  /**
   * A plugin engine is selected (draft) or runs the task (docs/plans/acp-plugin-bridge.md): offer
   * exactly the modes it declares instead of a built-in Harness's capabilities. Labels come from
   * `newChat.permissionSelector.modes.acp.*`.
   */
  pluginEngineModes?: readonly PermissionModeDescriptor[];
  /** 可选快捷键提示（来自 useAppShortcutDisplay('cycle-permission-mode')，仅在快捷键生效的输入框传入）。 */
  shortcut?: string;
}

/**
 * value → icon 映射: 纯 UI 元数据, 不属于 maker capabilities。
 * 未知 id (maker 加新 mode 还没在 renderer 配图标) 走 Hand 兜底, 不影响显示。
 */
const PERMISSION_ICONS: Record<string, typeof Hand> = {
  ask: Hand,
  default: Hand,
  acceptEdits: CodeXml,
  plan: ClipboardList,
  auto: Sparkles,
  bypassPermissions: LockOpen,
};

function vendorKeyToAgentKind(v: 'cc' | 'codex' | 'pi'): AgentKind {
  if (v === 'codex') return 'codex';
  if (v === 'pi') return 'pi';
  return 'claude-code';
}

/** 跨引擎统一识别(ask <-> default)，目标不支持时安全回落。 */
function normalizeMode(mode: PermissionMode, options: PermissionModeDescriptor[]): PermissionMode {
  if (options.length === 0) return mode;
  return resolvePermissionModeForOptions(
    mode,
    options.map((o) => o.id),
  ) as PermissionMode;
}

/**
 * 权限模式选择器 —— 容器形变(MorphPopover)试点组件。
 * 弹层不再是 Radix Popover 浮层,而是从 trigger chip 原位生长(docs/design-rules/cindy-design-system.md §14.4
 * 容器形变类目);trigger 视觉与旧版逐像素一致,变化只在开合方式。
 *
 * 两种 trigger 形态共用同一份选项列表与权限语义,分叉的只有弹层原语:
 *   - `chip`(默认)= composer 胶囊 + MorphPopover(容器形变是 composer 专属类目,
 *     design-rules §14.4),唯一历史形态;
 *   - `field`  = 设置页表单字段 + **Radix Popover**(锚点随滚动跟随、collision 自动
 *     翻转 —— 与 ModelSelector 的 field 形态同一原语;morph 只在打开时测一次 fixed
 *     几何,设置页的滚动列里会脱锚),供「IM 机器人 → 工作目录映射」等设置卡片与
 *     ModelSelector 的 field trigger 并排成套。权限模式的可选项、Codex 归一化、
 *     中性呈现只此一份,设置页不得再私搭一套下拉。
 */
export function PermissionSelector({
  footer,
  permissionMode,
  onPermissionModeChange,
  vendorKey = 'cc',
  deviceId,
  disabled = false,
  dense = false,
  iconOnly = false,
  visualVariant = 'default',
  triggerVariant = 'chip',
  useMorphPopover = true,
  ariaContext,
  disabledModes,
  allowedModes,
  onFollowLast,
  fallbackModeLabel,
  pluginEngineModes,
  shortcut,
}: PermissionSelectorProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const footerContent = open && !disabled
    ? typeof footer === 'function' ? footer(() => setOpen(false)) : footer
    : null;
  const [focusedOptionId, setFocusedOptionId] = useState<string | null>(null);
  const selectedOptionRef = useRef<HTMLButtonElement>(null);
  // The panel's glide highlight follows keyboard focus; MorphPopover owns the width.
  const listRef = useMenuPanel<HTMLDivElement>(undefined, {
    lockWidth: false,
    options: { current: currentFocusedRow },
  });
  const agentKind = vendorKeyToAgentKind(vendorKey);
  // device-link:deviceId 非空 → 权限档从被控端读(本地会话 undefined,行为不变)。
  // 插件引擎自带两档，不读任何内置 Harness 的能力。
  const { capabilities } = useAgentCapabilities(pluginEngineModes ? null : agentKind, deviceId);
  const labelNamespace = pluginEngineModes ? 'acp' : agentKind;

  const options: PermissionModeDescriptor[] = (pluginEngineModes ?? capabilities?.permissionModes ?? []).filter(
    (option) => allowedModes === undefined || allowedModes.includes(option.id),
  );
  const followLastId = 'followLast';
  const followingLast = Boolean(onFollowLast) && permissionMode === followLastId;
  const effectiveMode =
    options.length > 0 && !followingLast && !fallbackModeLabel ? normalizeMode(permissionMode, options) : permissionMode;
  const current = options.find((o) => o.id === effectiveMode);
  const followLast = { id: followLastId, displayName: t('settings.newChatDefaults.followLast') };
  const menuOptions = onFollowLast ? [followLast, ...options] : options;
  const TriggerIcon = followingLast ? History : PERMISSION_ICONS[effectiveMode] ?? Hand;
  const labelOf = (option: PermissionModeDescriptor | undefined, fallbackId: string) => {
    const id = option?.id ?? fallbackId;
    if (onFollowLast && id === followLastId) return followLast.displayName;
    return t(`newChat.permissionSelector.modes.${labelNamespace}.${id}.label`, {
      defaultValue: option?.displayName ?? fallbackId,
    });
  };
  const descriptionOf = (option: PermissionModeDescriptor | undefined, fallbackId: string) => {
    const id = option?.id ?? fallbackId;
    if (onFollowLast && id === followLastId) return '';
    return t(`newChat.permissionSelector.modes.${labelNamespace}.${id}.description`, {
      defaultValue: option?.description ?? '',
    });
  };
  const triggerLabel = !current && fallbackModeLabel ? fallbackModeLabel : labelOf(current, effectiveMode);
  const triggerDescription = descriptionOf(current, effectiveMode);
  const isCreateAgentVariant = visualVariant === 'create-agent';
  const isFieldTrigger = triggerVariant === 'field';
  // 走 Radix Popover 的两种情况:设置页字段,以及模态弹窗里的 chip。
  const anchoredPopover = isFieldTrigger || !useMorphPopover;
  const previousOptionsLengthRef = useRef(options.length);
  // 任务内与极窄工具条收成固定宽图标；tooltip + aria-label 保留当前权限名称。
  const isIconOnly = iconOnly && !isFieldTrigger;

  useEffect(() => {
    if (!open) {
      setFocusedOptionId(null);
    }
  }, [open]);

  useEffect(() => {
    const previousLength = previousOptionsLengthRef.current;
    previousOptionsLengthRef.current = options.length;
    if (!open || previousLength !== 0 || options.length === 0) return;

    // capability cache miss 时，选项可能晚于弹层首次 autofocus 才返回。仅在菜单仍打开且
    // 选项从空变为可用时补聚焦一次，使 chip / field 的当前权限 tooltip 都与选择一致。
    setFocusedOptionId(effectiveMode);
    const frame = requestAnimationFrame(() => {
      selectedOptionRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, options.length, effectiveMode]);

  /** chip 内容行(icon + label + chevron) */
  const triggerContent = (
    <>
      <TriggerIcon
        size={isIconOnly ? 16 : isCreateAgentVariant ? 11 : dense ? 13 : 14}
        className="shrink-0 text-current"
      />
      {!isIconOnly && (
        <span
          className={cn(
            // min-w-0 让 span 能在 flex 容器里跌破内容宽度,truncate 才能在窄宽下出现 "完..."
            'min-w-0 font-normal text-current',
            'truncate',
            isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
          )}
        >
          {triggerLabel}
        </span>
      )}
      {!isIconOnly && (
        // field 形态:chevron 靠右贴边(与 ModelSelector 的 field trigger 同规则),
        // chip 形态维持紧跟文字的历史排布。
        <div className={cn('pt-0.5', isFieldTrigger && 'ml-auto')}>
          <ChevronDown
            size={isCreateAgentVariant ? 8 : dense ? 13 : 14}
            className="shrink-0 text-current"
          />
        </div>
      )}
    </>
  );

  // trigger 与选项列表在 chip(Morph)/ field(Radix)两个弹层原语间共用 —— 权限语义、
  // 归一化、中性呈现只此一份,分叉的只有弹层壳。
  const triggerTooltipText = isIconOnly ? (
    t('newChat.permissionSelector.triggerAria', { label: triggerLabel })
  ) : shortcut && triggerDescription ? (
    <span className="flex flex-col gap-0.5">
      <span className="inline-flex items-center justify-between gap-2 font-medium">
        <span>{triggerLabel}</span>
        <TooltipShortcutKbd shortcut={shortcut} />
      </span>
      <span className="text-[color-mix(in_srgb,var(--tooltip-text)_82%,transparent)]">
        {triggerDescription}
      </span>
    </span>
  ) : (
    triggerDescription
  );
  const triggerButton = (
        <Tip
          text={triggerTooltipText}
          shortcut={isIconOnly || !triggerDescription ? shortcut : undefined}
          side="top"
          contentClassName="max-w-[280px] whitespace-normal break-words text-left"
        >
          <button
            type="button"
            disabled={disabled}
            // Radix Popover 的开合交给 PopoverTrigger;chip 的 morph 自管点击。
            onClick={anchoredPopover ? undefined : () => setOpen((prev) => (disabled ? false : !prev))}
            aria-expanded={open && !disabled}
            aria-haspopup="listbox"
            className={cn(
              'flex min-w-0 items-center gap-1 overflow-hidden transition-colors',
              isFieldTrigger
                ? cn(
                    // 与 ModelSelector 的 field trigger 逐字对齐,两个字段才能等高成套。
                    // pill 而非 8px:DESIGN.md §4 Select & Dropdown 规定单行 select trigger 同单行输入,胶囊形。
                    'w-full rounded-full border border-[var(--border-default)] bg-[var(--settings-input-bg)] px-3',
                    dense ? 'h-9' : 'h-10',
                    'text-[var(--text-primary)] hover:bg-[var(--surface-hover-soft)]',
                  )
                : cn(
                    'rounded-full',
                    // 图标与文字入口共用 composer 胶囊悬停反馈，与相邻的「+」一致。
                    isIconOnly
                      ? 'h-[30px] w-7 min-w-7 justify-center px-0'
                      : 'h-[30px] min-w-[72px] max-w-full shrink px-2.5',
                    'border border-transparent bg-transparent',
                    'hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg)]',
                    isIconOnly
                      ? 'text-[var(--composer-pill-icon)]'
                      : 'text-[var(--text-primary)]',
                  ),
              disabled && 'pointer-events-none opacity-50',
            )}
            aria-label={
              ariaContext
                ? `${ariaContext}:${t('newChat.permissionSelector.triggerAria', { label: triggerLabel })}`
                : t('newChat.permissionSelector.triggerAria', { label: triggerLabel })
            }
          >
            {triggerContent}
          </button>
        </Tip>
  );

  const optionsList = (
      <div
        ref={listRef}
        role="listbox"
        aria-label={t('newChat.permissionSelector.listAria')}
        {...menuPanelAttrs}
        className="relative flex flex-col gap-0.5"
        onKeyDown={(event) => {
          if (
            event.key !== 'ArrowDown' &&
            event.key !== 'ArrowUp' &&
            event.key !== 'Home' &&
            event.key !== 'End'
          ) {
            return;
          }

          const enabledOptions = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(
              '[role="option"]:not([disabled])',
            ),
          );
          if (enabledOptions.length === 0) return;

          event.preventDefault();
          const activeIndex = enabledOptions.indexOf(document.activeElement as HTMLButtonElement);
          let nextIndex: number;
          if (event.key === 'Home') {
            nextIndex = 0;
          } else if (event.key === 'End') {
            nextIndex = enabledOptions.length - 1;
          } else if (event.key === 'ArrowDown') {
            nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % enabledOptions.length;
          } else {
            nextIndex =
              activeIndex < 0
                ? enabledOptions.length - 1
                : (activeIndex - 1 + enabledOptions.length) % enabledOptions.length;
          }
          const nextOption = enabledOptions[nextIndex];
          if (!nextOption) return;
          setFocusedOptionId(nextOption.dataset.permissionMode ?? null);
          nextOption.focus({ preventScroll: true });
        }}
      >
        <MenuHighlightLayer />
        {menuOptions.map((option) => {
          const Icon = option === followLast ? History : PERMISSION_ICONS[option.id] ?? Hand;
          const isSelected = effectiveMode === option.id;
          const label = labelOf(option, option.id);
          const description = descriptionOf(option, option.id);
          const disabledReason = disabledModes?.[option.id];
          return (
              <button
                key={option.id}
                type="button"
                ref={isSelected ? selectedOptionRef : undefined}
                // MorphPopover 打开后优先聚焦当前选中项；否则会聚焦列表首项，
                // 触发“默认权限”的 focus tooltip，造成介绍与当前权限不一致。
                data-morph-autofocus={isSelected ? '' : undefined}
                aria-disabled={Boolean(disabledReason)}
                disabled={Boolean(disabledReason) && !isSelected}
                onClick={() => {
                  if (disabledReason) return;
                  if (option === followLast && onFollowLast) onFollowLast();
                  else onPermissionModeChange(option.id);
                  setOpen(false);
                }}
                aria-label={label}
                aria-description={disabledReason ?? description}
                role="option"
                aria-selected={isSelected}
                data-permission-mode={option.id}
                tabIndex={(focusedOptionId ?? effectiveMode) === option.id ? 0 : -1}
                {...menuRowAttrs({ checked: isSelected, disabled: Boolean(disabledReason) })}
                className={cn(
                  // Shared menu row (DESIGN §4 Composer dropdown rows): the panel's glide
                  // highlight, no own hover / selected fill; the chosen row is the check
                  // and 500; all modes use neutral text.
                  COMPOSER_MENU_ROW,
                  'flex w-full items-center gap-3 px-3 py-2',
                  disabledReason && 'cursor-not-allowed opacity-45',
                )}
              >
                {withMenuLabels(
                  <>
                    <Icon size={17} className="shrink-0" />
                    <span className="min-w-0 flex-1 text-left">
                      <span className="block">{label}</span>
                      <span className="mt-1 block whitespace-normal text-12 font-normal leading-relaxed text-[var(--text-secondary)]">
                        {disabledReason ?? description}
                      </span>
                    </span>
                    {isSelected && (
                      <Check
                        size={13}
                        className={cn(
                          'shrink-0',
                          'text-[var(--text-secondary)]',
                        )}
                      />
                    )}
                  </>,
                )}
              </button>
          );
        })}
      </div>
  );

  // field(设置页表单字段)→ Radix Popover:锚点随滚动跟随、collision 自动翻转 ——
  // 与 ModelSelector 的 field 形态同一原语。容器形变(MorphPopover)是 composer 专属
  // 类目(design-rules §14.4),且它只在打开时测一次 fixed 几何,设置页的 overflow-y
  // 滚动列里面板会脱锚(2026-07 review 实锤),settings 一律走 Radix。
  if (anchoredPopover) {
    return (
      <Popover open={open && !disabled} onOpenChange={(next) => setOpen(disabled ? false : next)}>
        <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
        <PopoverContent
          side="bottom"
          // chip 在工具条左端:面板左缘对齐它;字段形态与 trigger 等宽,对齐哪边都一样。
          align={isFieldTrigger ? 'end' : 'start'}
          sideOffset={4}
          collisionPadding={8}
          onOpenAutoFocus={(event) => {
            // Radix 默认聚焦首个可交互项；与 MorphPopover 保持一致，聚焦当前选中权限，
            // 使 focus tooltip 的介绍与 field trigger 当前值一致。
            if (selectedOptionRef.current) {
              event.preventDefault();
              selectedOptionRef.current.focus({ preventScroll: true });
            }
          }}
          className={cn(
            // 字段形态:面板宽度绑定 trigger 宽度(DESIGN.md §Select & Dropdown: 不许比触发它的
            // 控件更宽或更窄;Radix 语义即 --radix-popover-trigger-width)。行内容自带
            // truncate,窄字段下文案省略号收尾,描述仍有行级 tooltip 兜底。
            // chip 形态:trigger 比菜单窄,面板用与 composer 形变面板相同的 300px。
            isFieldTrigger
              ? 'w-[var(--radix-popover-trigger-width)]'
              : 'w-[300px] max-w-[calc(100vw-16px)]',
            // 多行说明会让菜单变高: 高度受可用空间限制, 超出时内部滚动。
            'max-h-[var(--radix-popover-content-available-height)] overflow-y-auto',
            'rounded-xl p-2',
            'bg-[var(--model-dropdown-bg)]',
            'border border-[var(--model-dropdown-border)]',
          )}
        >
          {optionsList}
          {footerContent}
        </PopoverContent>
      </Popover>
    );
  }

  // chip(composer)→ 容器形变,历史行为逐字不变。
  return (
    <MorphPopover
      open={open && !disabled}
      onOpenChange={(next) => setOpen(disabled ? false : next)}
      panelWidth={300}
      panelClassName="p-2"
      panelAriaLabel={t('newChat.permissionSelector.listAria')}
      startBg="var(--composer-pill-bg)"
      startBorderColor="var(--border-default)"
      wrapperClassName={cn('max-w-full shrink', isIconOnly ? 'min-w-[34px]' : 'min-w-[72px]')}
      trigger={triggerButton}
    >
      {optionsList}
      {footerContent}
    </MorphPopover>
  );
}
