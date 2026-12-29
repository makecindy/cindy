import { useTranslation } from 'react-i18next';

import { AssistantMessage } from '@/components/chat/AssistantMessage';
import { UserMessage } from '@/components/chat/UserMessage';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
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

function isMultilineJson(content: string): boolean {
  const text = content.trim();
  if ((!text.startsWith('{') && !text.startsWith('[')) || !/[\r\n]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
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
                ownBubble={false}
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
            preformatted={agentKind === 'cc' && item.kind === 'subagent' && isMultilineJson(item.content)}
            createdAt={isoTime(item.occurredAt)}
            agentKind={agentKind}
            showActionBar={item.id === actionBarItemId}
          />
        );
      })}
    </>
  );
}
