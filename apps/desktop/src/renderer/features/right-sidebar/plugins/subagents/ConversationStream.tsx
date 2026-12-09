import { useTranslation } from 'react-i18next';

import { AssistantMessage } from '@/components/chat/AssistantMessage';
import { UserMessage } from '@/components/chat/UserMessage';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { subagentControlRejectionKey } from '@cindy/maker-shared/subagent-conversation';
import type { SubagentConversationItem } from './subagentConversation';
import { SubagentToolCard } from './SubagentToolCard';
import { Badge } from '@/components/ui/badge';

interface ConversationStreamProps {
  agentKind?: 'cc' | 'pi' | 'codex' | 'acp';
  items: readonly SubagentConversationItem[];
  workdir: string;
  allowPrivilegedLinks: boolean;
  actionBarItemId?: string | null;
}

function isoTime(occurredAt: number): string | undefined {
  return Number.isFinite(occurredAt) && occurredAt > 0
    ? new Date(occurredAt).toISOString()
    : undefined;
}

export function ConversationStream({
  items,
  agentKind = 'pi',
  workdir,
  allowPrivilegedLinks,
  actionBarItemId = null,
}: ConversationStreamProps) {
  const { t } = useTranslation();
  const pluginUi = usePluginUiMessageCandidates();
  return (
    <>
      {items.map((item) => {
        if (item.kind === 'tool') {
          return (
            <SubagentToolCard
              key={item.id}
              summary={item.summary}
              toolName={item.toolName}
              inputJson={item.inputJson}
              result={item.result}
              isError={item.isError}
              done={item.done}
            />
          );
        }
        if (item.kind === 'system-event') {
          const entry = item.entry;
          const rejectionKey = subagentControlRejectionKey(entry);
          return entry.systemEvent?.kind === 'control-message-requested' ? (
            <details key={item.id} className="text-12 text-[var(--text-secondary)]">
              <summary className="cursor-pointer">{t('rightSidebar.subagents.systemEvents.control-requested')} {entry.controlAction ? t(`rightSidebar.subagents.controlBadges.${entry.controlAction}`) : null}</summary>
              <p className="select-text whitespace-pre-wrap break-words">{entry.content}</p>
            </details>
          ) : (
            <p key={item.id} className="select-text whitespace-pre-wrap break-words text-12 text-[var(--error-fg)]">
              {rejectionKey ? t(`rightSidebar.subagents.controlRejection.${rejectionKey}`) : entry.systemEvent?.kind === 'command-refused' ? t('rightSidebar.subagents.systemEvents.command-refused') : entry.content}
            </p>
          );
        }
        if (item.kind === 'parent') {
          return (
            <div key={item.id}>
              {item.controlAction ? (
                <div className="mb-1 flex justify-end">
                  <Badge size="xs">
                    {t(`rightSidebar.subagents.controlBadges.${item.controlAction}`)}
                  </Badge>
                </div>
              ) : null}
              <UserMessage
                pluginUi={pluginUi}
                workingDir={workdir}
                allowPrivilegedLinks={allowPrivilegedLinks}
                content={item.content}
                createdAt={isoTime(item.occurredAt)}
              />
            </div>
          );
        }
        return (
          <AssistantMessage
            pluginUi={pluginUi}
            key={item.id}
            workingDir={workdir}
            allowPrivilegedLinks={allowPrivilegedLinks}
            content={item.content}
            createdAt={isoTime(item.occurredAt)}
            agentKind={agentKind}
            showActionBar={item.id === actionBarItemId}
          />
        );
      })}
    </>
  );
}
