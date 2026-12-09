import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ToolActivityButton, ToolActivityDetails } from '@/components/chat/ToolActivityRow';
import { presentSubagentTool, type SubagentToolItem } from '@cindy/maker-shared/subagent-conversation';

export function SubagentToolCard({ summary, toolName, inputJson, result, isError, done }: Omit<SubagentToolItem, 'kind' | 'id' | 'occurredAt'>) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const tool = presentSubagentTool({ summary, toolName, inputJson });
  const label = tool.commandLabel ? t('chat.agentActionRow.verb.ranCommand') : tool.summary || t('rightSidebar.subagents.tool.fallbackName');
  const status = !done ? 'running' : isError ? 'failed' : 'done';
  return (
    <div className="flex min-w-0 flex-col">
      <ToolActivityButton status={status} chevronExpanded={expanded} aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)} data-subagent-tool-card={status}>
        <span className="min-w-0 truncate text-14 text-[var(--msg-tool-card-chevron)]">{label}</span>
        {isError && <span className="text-12 text-[var(--error-fg)]">{t('rightSidebar.subagents.tool.failed')}</span>}
      </ToolActivityButton>
      {expanded && <ToolActivityDetails input={tool.input} output={result}
        empty={t(done ? 'rightSidebar.subagents.tool.noDetails' : 'rightSidebar.subagents.tool.running')} />}
    </div>
  );
}
