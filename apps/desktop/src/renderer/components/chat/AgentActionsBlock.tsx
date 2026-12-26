import { memo, useCallback, useMemo } from 'react';
import { Bot, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getCollapsibleCollabWaitKey } from '@cindy/maker-shared';

import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/spinner';
import type { ChatMessage } from '@/lib/makerChatStore';
import {
  aggregateVerbs,
  formatSummary,
} from '@/lib/agent-actions/verbAggregator';
import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';

import { AgentActionRow } from './AgentActionRow';
import type { PluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';

export interface AgentActionsBlockProps {
  pluginUi: PluginUiMessageCandidates;
  renderItemKey?: string;
  toolCalls: ChatMessage[];
  resultMap: Map<string, string>;
  resultIsErrorMap?: Map<string, boolean>;
  settledIds?: Set<string>;
  isSessionStreaming?: boolean;
}

export const AgentActionsBlock = memo(function AgentActionsBlock({
  pluginUi,
  renderItemKey,
  toolCalls,
  resultMap,
  resultIsErrorMap,
  settledIds,
  isSessionStreaming = false,
}: AgentActionsBlockProps) {
  const { t } = useTranslation();
  const summary = useMemo(() => aggregateVerbs(toolCalls), [toolCalls]);
  const summaryText = useMemo(() => formatSummary(summary, t), [summary, t]);

  const rowStatus = useCallback(
    (clientId: string): 'running' | 'done' =>
      isSessionStreaming && !resultMap.has(clientId) && !settledIds?.has(clientId)
        ? 'running'
        : 'done',
    [isSessionStreaming, resultMap, settledIds],
  );
  const hasRunning = useMemo(
    () => toolCalls.some((msg) => rowStatus(msg.clientId) === 'running'),
    [toolCalls, rowStatus],
  );
  const collapsedRows = useMemo(() => {
    const collapseKeyFor = (msg: ChatMessage): string | null =>
      getCollapsibleCollabWaitKey(
        msg.toolName ?? '',
        msg.toolInput,
        resultMap.get(msg.clientId),
        resultIsErrorMap?.get(msg.clientId),
      );
    const rows: Array<{ message: ChatMessage; repeatCount?: number }> = [];
    let index = 0;
    while (index < toolCalls.length) {
      const startKey = collapseKeyFor(toolCalls[index]);
      if (!startKey) {
        rows.push({ message: toolCalls[index] });
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < toolCalls.length && collapseKeyFor(toolCalls[end]) === startKey) {
        end += 1;
      }
      const count = end - index;
      rows.push({
        message: toolCalls[end - 1],
        ...(count > 1 ? { repeatCount: count } : {}),
      });
      index = end;
    }
    return rows;
  }, [toolCalls, resultMap, resultIsErrorMap]);

  const blockId = useMemo(() => {
    if (toolCalls.length === 0) return 'agent:empty';
    return `agent:${toolCalls[0].clientId}`;
  }, [toolCalls]);

  const { expanded, setExpanded } = useExpandedBlockMemory(blockId);

  const onToggle = useCallback(() => {
    setExpanded((v) => !v);
  }, [setExpanded]);

  if (toolCalls.length === 0) return null;

  return (
    <div
      data-render-item-key={renderItemKey}
      className="flex w-full justify-start"
      data-message-client-ids={toolCalls.map((c) => c.clientId).join(' ')}
    >
      <div className="w-full">
        <button
          type="button"
          onClick={onToggle}
          className={cn(
            'flex w-full items-center gap-1.5 py-0.5',
            'select-none cursor-pointer',
            'hover:opacity-80 transition-opacity',
            'text-left',
          )}
          aria-expanded={expanded}
        >
          <span className="inline-flex h-[1lh] items-center shrink-0">
            {hasRunning ? (
              <Spinner size={14} className="text-[var(--msg-tool-card-chevron)]" />
            ) : (
              <Bot
                size={14}
                className="text-[var(--msg-tool-card-chevron)]"
              />
            )}
          </span>
          <span className="text-14 text-[var(--msg-tool-card-chevron)] truncate min-w-0 translate-y-[1px]">
            {summaryText}
          </span>
          <div className="flex-1" />
          <ChevronRight
            size={14}
            className={cn(
              'shrink-0 text-[var(--msg-tool-card-chevron)]',
              'transition-transform duration-[var(--motion-fast,150ms)]',
              expanded && 'rotate-90',
            )}
          />
        </button>

        <Collapse open={expanded}>
          <div
            className={cn(
              'mt-1 pl-3 py-0.5',
              'border-l-2 border-[var(--agent-actions-rail)]',
              'flex flex-col',
            )}
          >
            {collapsedRows.map(({ message: msg, repeatCount }) => (
              <AgentActionRow
                pluginUi={pluginUi}
                key={msg.clientId}
                message={msg}
                toolResult={resultMap.get(msg.clientId)}
                status={rowStatus(msg.clientId)}
                repeatCount={repeatCount}
              />
            ))}
          </div>
        </Collapse>
      </div>
    </div>
  );
});
