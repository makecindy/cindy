import { useTranslation } from 'react-i18next';

import {
  workflowAgentVisualState,
  type WorkflowAgentVisualState,
} from './workflowProgressModel';

const STATE_BG: Record<WorkflowAgentVisualState, string> = {
  done: 'bg-[var(--card-status-done)]',
  running: 'bg-[var(--warning-accent)]',
  failed: 'bg-[var(--error-fg)]',
  queued: 'bg-[var(--surface-chip)]',
};

export interface WorkflowAgentStripCell {
  state?: string;
  label?: string;
}

export function WorkflowAgentStrip({
  cells,
  maxVisible,
}: {
  cells: readonly WorkflowAgentStripCell[];
  maxVisible?: number;
}) {
  const { t } = useTranslation();
  if (cells.length === 0) return null;
  const visible = maxVisible !== undefined ? cells.slice(0, maxVisible) : cells;
  const overflow = cells.length - visible.length;
  const cellTitle = (cell: WorkflowAgentStripCell): string | undefined => {
    const stateLabel = cell.state
      ? t(`chat.workflowTree.state.${cell.state}`, { defaultValue: cell.state })
      : undefined;
    if (cell.label && stateLabel) return `${cell.label} · ${stateLabel}`;
    return cell.label ?? stateLabel;
  };
  return (
    <span
      data-workflow-agent-strip="true"
      aria-hidden="true"
      className="flex flex-wrap items-center gap-1"
    >
      {visible.map((cell, i) => (
        <span
          key={i}
          title={cellTitle(cell)}
          className={`h-2 w-2 rounded-[2px] ${STATE_BG[workflowAgentVisualState(cell.state)]}`}
        />
      ))}
      {overflow > 0 && (
        <span className="text-11 leading-4 text-[var(--text-tertiary)]">+{overflow}</span>
      )}
    </span>
  );
}
