/**
 * MarkdownOutlinePanel — Markdown 文件目录大纲视图。
 *
 * 两种呈现形态共用同一套列表渲染与语义 Token（遵循 DESIGN.md §2 / §5 / §6）：
 * - `rail`：宽容器下并排停靠在正文右侧（1px `--border-default` 分隔，`--surface` 底色，无阴影）。
 * - `popover`：窄容器（如标准右侧栏宽度）下点顶部按钮浮层展开（12px 圆角、`--cmd-palette-bg`、
 *   `--cmd-palette-border`、`--shadow-menu`）。
 */

import { useEffect, useMemo, useRef } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

import type { MarkdownHeading } from './lib/markdownOutline';

export interface MarkdownOutlinePanelProps {
  headings: readonly MarkdownHeading[];
  activeLine: number | null;
  variant: 'rail' | 'popover';
  onSelectHeading: (line: number) => void;
  onClose: () => void;
}

const INDENT_CLASS_BY_DEPTH = ['pl-2', 'pl-4', 'pl-6', 'pl-8'] as const;

export function MarkdownOutlinePanel({
  headings,
  activeLine,
  variant,
  onSelectHeading,
  onClose,
}: MarkdownOutlinePanelProps) {
  const { t } = useTranslation();
  const activeBtnRef = useRef<HTMLButtonElement | null>(null);

  // 归一化起始层级：若全文只用 ## / ###，最浅层不额外左缩进，节省窄栏空间。
  const minLevel = useMemo(() => {
    let min = 6;
    for (const h of headings) {
      if (h.level < min) min = h.level;
    }
    return min;
  }, [headings]);

  // 滚动正文切换活动标题时，确保目录中对应项在可视区内（不抢焦点、不平滑抖动）。
  useEffect(() => {
    const el = activeBtnRef.current;
    if (!el || typeof el.scrollIntoView !== 'function') return;
    el.scrollIntoView({ block: 'nearest' });
  }, [activeLine]);

  return (
    <aside
      data-testid="markdown-outline-panel"
      data-variant={variant}
      className={cn(
        'flex min-h-0 flex-col select-none',
        variant === 'rail'
          ? 'h-full w-52 shrink-0 border-l border-[var(--border-default)] bg-[var(--surface)]'
          : [
              'absolute right-4 top-12 z-raised max-h-[60%] w-60 overflow-hidden rounded-xl',
              'border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
              'shadow-[shadow:var(--shadow-menu)]',
            ],
      )}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] px-3 py-2">
        <span className="truncate text-11 font-medium text-[var(--text-tertiary)]">
          {t('ccAgent.workdirBrowse.fileBody.outline.title')}
        </span>
        <Tip text={t('ccAgent.workdirBrowse.fileBody.outline.hideTooltip')}>
          <Button
            type="button"
            variant="secondary"
            size="xxs"
            compact
            tone="quiet"
            aria-label={t('ccAgent.workdirBrowse.fileBody.outline.hideTooltip')}
            onClick={onClose}
          >
            <X className="h-3 w-3" />
          </Button>
        </Tip>
      </div>

      <nav
        aria-label={t('ccAgent.workdirBrowse.fileBody.outline.ariaLabel')}
        className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
      >
        <ul className="space-y-0.5">
          {headings.map((heading) => {
            const depth = Math.min(Math.max(0, heading.level - minLevel), INDENT_CLASS_BY_DEPTH.length - 1);
            const isActive = activeLine === heading.line;
            return (
              <li key={heading.id}>
                <button
                  ref={isActive ? activeBtnRef : undefined}
                  type="button"
                  title={heading.text}
                  aria-current={isActive ? 'location' : undefined}
                  onClick={() => onSelectHeading(heading.line)}
                  className={cn(
                    'flex w-full items-center rounded-lg py-1.5 pr-2 text-left text-12 leading-snug transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    INDENT_CLASS_BY_DEPTH[depth],
                    isActive
                      ? 'bg-[var(--surface-hover)] font-medium text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span className="truncate">{heading.text}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}
