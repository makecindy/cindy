import type { ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { MorphPopover } from '@/components/ui/morph-popover';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { extraDirBasename, partitionExtraDirs } from './extraDirsActions';

import type { CollabDraft } from '@/state/newMakerDraft';

export type CollabWorkerKind = CollabDraft['worker'];

export interface CollaborationMenuConfig {
  enabled: boolean;
  worker: CollabWorkerKind;
  onChange: (next: { enabled: boolean; worker: CollabWorkerKind }) => void;
  /** 关闭态优先打开完整 Worker 配置；未提供时直接沿用当前 worker 开启。 */
  onOpenDetails?: () => void;
  /** 策略暂不可用时允许从菜单项触发刷新。 */
  onDisabledActivate?: () => void;
  disabled?: boolean;
  disabledReason?: string;
}

export interface ExtraDirsButtonProps {
  extraDirsCount: number;
  extraDirs?: readonly string[];
  hasReferenceDirs: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  panel: ReactNode;
  /** 传给 MorphPopover 的内容高度上限。新建任务页用它挡住 logo 和 worktree chips。 */
  maxContentHeight?: number;
  disabled?: boolean;
  dense?: boolean;
  visualVariant?: 'default' | 'create-agent';
}

/**
 * Composer 的「+」只保留触发器与既定 MorphPopover 容器；列表内容与输入 `@`
 * 共用 AtMentionPanel，避免再次维护独立菜单实现。
 */
export function ExtraDirsButton({
  extraDirsCount,
  extraDirs = [],
  hasReferenceDirs,
  open,
  onOpenChange,
  panel,
  // 默认聊天沿用建议面板原来的 400px 上限；新建任务页可传更小值。
  maxContentHeight = 400,
  disabled,
  dense = false,
  visualVariant = 'default',
}: ExtraDirsButtonProps) {
  const { t } = useTranslation();
  const dirs = partitionExtraDirs(extraDirs).user;
  const count = extraDirsCount;
  const showDirectoryPaths = count > 0 && dirs.length > 0;
  const isCreateAgentVariant = visualVariant === 'create-agent';

  return (
    <MorphPopover
      open={open}
      onOpenChange={onOpenChange}
      panelWidth={480}
      maxContentHeight={maxContentHeight}
      panelClassName="p-0"
      panelAriaLabel={t('extraDirs.menuAria')}
      wrapperClassName={cn(
        'max-w-full shrink',
        count > 0 && hasReferenceDirs ? 'min-w-[36px]' : 'min-w-[30px]',
      )}
      trigger={
        <Tip
          text={
            count === 0
              ? t('extraDirs.tooltipEmpty')
              : showDirectoryPaths
                ? dirs.join('\n')
                : t('extraDirs.tooltipCount', { count })
          }
          mono={showDirectoryPaths}
          contentClassName={showDirectoryPaths ? 'whitespace-pre-wrap' : undefined}
          side="top"
        >
          <button
            type="button"
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onOpenChange(!open)}
            aria-expanded={open}
            aria-pressed={open}
            data-composer-suggestion-trigger
            className={cn(
              'flex h-[30px] shrink-0 items-center rounded-full border border-transparent',
              'bg-transparent text-[var(--composer-pill-icon)] transition-colors',
              'hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg)]',
              'disabled:cursor-not-allowed disabled:opacity-50',
              open &&
                'border-[var(--border-default)] bg-[var(--composer-pill-bg)]',
              count > 0 && hasReferenceDirs
                ? 'min-w-[36px] max-w-[240px] shrink justify-center gap-1 overflow-hidden px-2.5'
                : 'w-[30px] justify-center p-0',
            )}
            aria-label={t('extraDirs.menuAria')}
          >
            <Plus size={isCreateAgentVariant ? 11 : dense ? 14 : 14} className="shrink-0" />
            {count > 0 && hasReferenceDirs && (
              <span className="flex min-w-0 items-center gap-1">
                {dirs.length === 0 && <span className="text-12 tabular-nums">×{count}</span>}
                {dirs.slice(0, 3).map((dir, index) => (
                  <span
                    key={`${index}:${dir}`}
                    title={dir}
                    className={cn('min-w-0 truncate font-normal', dense ? 'text-12' : 'text-13')}
                  >
                    {index > 0 && <span aria-hidden="true">· </span>}
                    {extraDirBasename(dir)}
                  </span>
                ))}
                {dirs.length > 3 && <span className="shrink-0 text-12 tabular-nums">+{dirs.length - 3}</span>}
              </span>
            )}
          </button>
        </Tip>
      }
    >
      {panel}
    </MorphPopover>
  );
}
