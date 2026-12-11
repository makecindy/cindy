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
  surface?: SearchInputSurface;
  onClear?: () => void;
  trailing?: ReactNode;
  leadingAccessory?: ReactNode;
}

const PAGE_FIELD = 'bg-[var(--search-input-bg)]';

const PANEL_FIELD =
  'bg-transparent border-[var(--cmd-palette-border)] text-[var(--cmd-palette-item-text)] focus:border-[var(--chat-input-border-focus)] focus:ring-0';

const ICON_COLOR: Record<SearchInputSurface, string> = {
  page: 'text-[var(--text-tertiary)]',
  panel: 'text-[var(--cmd-palette-item-meta)]',
};

const CLEAR_COLOR: Record<SearchInputSurface, string> = {
  page: 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
  panel: 'text-[var(--cmd-palette-item-meta)] hover:text-[var(--cmd-palette-item-text)]',
};

const TRAILING_GAP = 6;
const LEADING_TEXT_START = 32;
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
