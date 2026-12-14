import { Columns2, FileCode, Rows3, WrapText } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';

import type { ChangesDiffViewMode } from './changesViewPrefs';

export interface DiffToolsProps {
  viewMode: ChangesDiffViewMode;
  wordWrap: boolean;
  onViewModeChange: (viewMode: ChangesDiffViewMode) => void;
  onWordWrapChange: (wordWrap: boolean) => void;
  onOpenFile: (() => void) | null;
}

const TOOL_BUTTON_CLASS =
  'flex size-6 items-center justify-center rounded-lg outline-none transition-colors focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]';

const DIFF_VIEW_MODES: readonly ChangesDiffViewMode[] = ['split', 'unified'];

export function DiffTools({
  viewMode,
  wordWrap,
  onViewModeChange,
  onWordWrapChange,
  onOpenFile,
}: DiffToolsProps) {
  const { t } = useTranslation();
  const idleClass = 'text-[var(--settings-section-desc)] hover:bg-[var(--chat-input-chip-bg)] hover:text-foreground';
  const activeClass = 'bg-[var(--chat-input-chip-bg)] text-foreground';
  return (
    <>
      <div
        role="group"
        aria-label={t('ccAgent.workdirBrowse.changes.viewModeAria')}
        className="flex items-center"
      >
        {DIFF_VIEW_MODES.map((mode) => {
          const Icon = mode === 'split' ? Columns2 : Rows3;
          const label = t(
            mode === 'split'
              ? 'ccAgent.workdirBrowse.changes.viewMode.split'
              : 'ccAgent.workdirBrowse.changes.viewMode.unified',
          );
          return (
            <Tip key={mode} text={label} side="bottom" delay={300}>
              <button
                type="button"
                aria-label={label}
                aria-pressed={viewMode === mode}
                onClick={() => onViewModeChange(mode)}
                className={cn(TOOL_BUTTON_CLASS, viewMode === mode ? activeClass : idleClass)}
              >
                <Icon size={14} strokeWidth={2} />
              </button>
            </Tip>
          );
        })}
      </div>
      <Tip text={t('ccAgent.workdirBrowse.changes.wordWrap')} side="bottom" delay={300}>
        <button
          type="button"
          aria-label={t('ccAgent.workdirBrowse.changes.wordWrap')}
          aria-pressed={wordWrap}
          onClick={() => onWordWrapChange(!wordWrap)}
          className={cn(TOOL_BUTTON_CLASS, wordWrap ? activeClass : idleClass)}
        >
          <WrapText size={14} strokeWidth={2} />
        </button>
      </Tip>
      {onOpenFile && (
        <Tip text={t('ccAgent.workdirBrowse.changes.openFile')} side="bottom" delay={300}>
          <button
            type="button"
            aria-label={t('ccAgent.workdirBrowse.changes.openFile')}
            onClick={onOpenFile}
            className={cn(TOOL_BUTTON_CLASS, idleClass)}
          >
            <FileCode size={14} strokeWidth={2} />
          </button>
        </Tip>
      )}
    </>
  );
}
