/**
 * SearchInput —— 单行搜索框（DESIGN.md §4 Inputs & Forms，主人裁决 #1 A / #2，2026-11-23）。
 *
 * 在 Input 上固定四件事：32px 胶囊（Input sm）、13px 文字、14px 前置搜索图标，以及有内容时
 * 右侧的清空按钮（主人裁决 2026-11-27：清空是搜索框的标配，调用方不再自己写）。底色两档：
 * - `page`（默认）：页面、设置卡片、弹窗正文里，`--search-input-bg` 底（默认 = elevated），
 *   和 Input 同一套描边与焦点环；
 * - `panel`：菜单、浮层、下拉面板里，透明底，描边和文字跟面板（`--cmd-palette-*`），
 *   聚焦只加深描边（`--chat-input-border-focus`），不出蓝色焦点环。
 *
 * 清空按钮：有值、且不是 disabled / readOnly 时出现；点击调 `onChange('')` 和可选的
 * `onClear`，焦点回到输入框。按下时阻止默认行为，输入框不失焦，靠失焦收起的浮层不会被关掉；
 * 点击不再冒泡，不会被外层行或菜单当成别的操作。不加 Esc 清空（浮层里 Esc 是关闭）。
 *
 * 其余全部原样透传给内层 input：`role="combobox"`、`aria-activedescendant` 等 ARIA、
 * `onKeyDown`（输入法组字判断、方向键、回车、Esc 都由调用方处理）、`autoFocus`、
 * `inputRef`、`data-*`。`trailing` 在这里是排在清空按钮右侧的行内内容（组件负责定位并让出
 * 文字的右内边距），不需要调用方自己绝对定位。
 */

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Button } from './button';
import { Input, type InputProps } from './input';
import { Tip } from './tooltip';

export type SearchInputSurface = 'page' | 'panel';

export interface SearchInputProps extends Omit<
  InputProps,
  'size' | 'surface' | 'leading' | 'secret' | 'mono' | 'trailing'
> {
  /** `page`：页面上的 elevated 底（默认）；`panel`：菜单 / 浮层里的透明底。 */
  surface?: SearchInputSurface;
  /** 点内置清空按钮时、在 `onChange('')` 之后调用；需要额外复位（例如高亮项）时用。 */
  onClear?: () => void;
  /** 排在清空按钮右侧的行内内容（例如开关按钮），组件负责定位与让位。 */
  trailing?: ReactNode;
  /**
   * 排在搜索图标右侧、文字之前的行内内容（例如命令面板进入项目后的项目 chip）。组件负责定位、
   * 按实际宽度让出文字的左内边距，并把宽度限制在框宽的 45% 以内；在它上面按下鼠标不会让输入框失焦。
   */
  leadingAccessory?: ReactNode;
}

/**
 * page 档底色走独立的 `--search-input-bg`（默认 = `--surface-elevated`，外观与 Input 相同），
 * 以后统一调整搜索框底色（例如半透明）只改这一个 token。壁纸玻璃规则（globals.css）按类名
 * 同样覆盖它，和其它 elevated 底的表面一致。
 */
const PAGE_FIELD = 'bg-[var(--search-input-bg)]';

const PANEL_FIELD =
  'bg-transparent border-[var(--cmd-palette-border)] text-[var(--cmd-palette-item-text)] focus:border-[var(--chat-input-border-focus)] focus:ring-0';

const ICON_COLOR: Record<SearchInputSurface, string> = {
  page: 'text-[var(--text-tertiary)]',
  panel: 'text-[var(--cmd-palette-item-meta)]',
};

/** 清空图标与左侧搜索图标同色，悬停加深一档。 */
const CLEAR_COLOR: Record<SearchInputSurface, string> = {
  page: 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
  panel: 'text-[var(--cmd-palette-item-meta)] hover:text-[var(--cmd-palette-item-text)]',
};

/** 文字与右侧控件之间留的空隙（px），和左侧图标到文字的间隔一致。 */
const TRAILING_GAP = 6;
/** Input sm 有 leading 时文字的起点（pl-8）；前置内容从这里开始排。 */
const LEADING_TEXT_START = 32;
/** Input sm 没有 trailing 时的右内边距（pr-3）。 */
const TEXT_EDGE = 12;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === 'function') ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
}

export function SearchInput({
  surface = 'page',
  inputClassName,
  inputRef,
  onChange,
  onClear,
  trailing,
  leadingAccessory,
  style,
  ...rest
}: SearchInputProps) {
  const { t } = useTranslation();
  const field = useRef<HTMLInputElement | null>(null);
  const setField = useCallback(
    (node: HTMLInputElement | null) => {
      field.current = node;
      assignRef(inputRef, node);
    },
    [inputRef],
  );

  const showClear = rest.value.length > 0 && !rest.disabled && !rest.readOnly;
  const clearLabel = t('commonUi.clearSearch');

  const clear = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onChange('');
    onClear?.();
    field.current?.focus();
  };

  // 调用方另有 trailing 时，按实际宽度让出文字的右内边距；只有清空按钮时用 Input 自带的 pr-8。
  const group = useRef<HTMLSpanElement>(null);
  const [groupWidth, setGroupWidth] = useState(0);
  useLayoutEffect(() => {
    const node = group.current;
    if (!trailing || !node) {
      setGroupWidth(0);
      return;
    }
    const measure = () => setGroupWidth(node.offsetWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [trailing]);

  const clearButton = showClear ? (
    <Tip text={clearLabel}>
      <Button
        type="button"
        variant="secondary"
        tone="quiet"
        size="sm"
        className={cn('w-7 px-0', CLEAR_COLOR[surface])}
        aria-label={clearLabel}
        data-search-input-clear=""
        onMouseDown={(event) => event.preventDefault()}
        onClick={clear}
      >
        <X size={14} aria-hidden="true" />
      </Button>
    </Tip>
  ) : null;

  const trailingNode =
    clearButton || trailing ? (
      <span
        ref={group}
        className="absolute inset-y-0 right-0.5 flex items-center gap-0.5"
      >
        {clearButton}
        {trailing}
      </span>
    ) : undefined;

  // 前置内容按实际宽度让出文字的左内边距，做法与 trailing 相同。
  const hasAccessory = leadingAccessory != null && leadingAccessory !== false;
  const accessory = useRef<HTMLSpanElement>(null);
  const [accessoryWidth, setAccessoryWidth] = useState(0);
  useLayoutEffect(() => {
    const node = accessory.current;
    if (!hasAccessory || !node) {
      setAccessoryWidth(0);
      return;
    }
    const measure = () => setAccessoryWidth(node.offsetWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasAccessory]);

  const accessoryNode = hasAccessory ? (
    <span
      ref={accessory}
      className="absolute inset-y-0 left-8 flex max-w-[45%] items-center"
      // 按在前置内容上不让输入框失焦（里面的按钮照常收到 click），焦点留在输入框。
      onMouseDown={(event) => {
        event.preventDefault();
        field.current?.focus();
      }}
    >
      {leadingAccessory}
    </span>
  ) : null;

  const paddingStyle = {
    ...(trailing && groupWidth ? { paddingRight: groupWidth + 2 + TRAILING_GAP } : null),
    // 前置内容借 Input 的尾随插槽渲染（它只是放在 input 之后、自行绝对定位的节点）；
    // 这时 Input 会按「有 trailing」给右侧留 pr-8，没有真正的右侧控件时还原成 pr-3。
    ...(accessoryNode && !trailingNode ? { paddingRight: TEXT_EDGE } : null),
    ...(accessoryNode && accessoryWidth
      ? { paddingLeft: LEADING_TEXT_START + accessoryWidth + TRAILING_GAP }
      : null),
  };

  return (
    <Input
      {...rest}
      size="sm"
      inputRef={setField}
      onChange={onChange}
      leading={<Search size={14} className={ICON_COLOR[surface]} />}
      trailing={
        accessoryNode ? (
          <>
            {accessoryNode}
            {trailingNode}
          </>
        ) : (
          trailingNode
        )
      }
      style={Object.keys(paddingStyle).length > 0 ? { ...style, ...paddingStyle } : style}
      inputClassName={cn('text-13', surface === 'panel' ? PANEL_FIELD : PAGE_FIELD, inputClassName)}
    />
  );
}
