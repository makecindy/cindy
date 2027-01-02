import { useMemo } from 'react';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { useBotGroupList } from './botGroupStore';
import { CompanionDecisionReminder } from './CompanionDecisionPanel';
import { useCompanionDecisions } from './useCompanionDecisions';
import { useCompanionNestedTasks } from './useCompanionNestedTasks';

const ROW_KEY = 'main-chat';

export function MainChatDecisionReminder({ bot, sessionId }: { bot: BotChatIdentity; sessionId: string }) {
  const { groups } = useBotGroupList();
  const partners = useMemo(() => [{
    rowKey: ROW_KEY,
    bot: { id: bot.id, templateId: bot.templateId, deviceId: bot.deviceId, sessionId: bot.sessionId },
  }], [bot.id, bot.templateId, bot.deviceId, bot.sessionId]);
  const { nestedTasksByPartner } = useCompanionNestedTasks(partners, groups);
  const { decisions, problems } = useCompanionDecisions(partners[0]!.bot, nestedTasksByPartner.get(ROW_KEY), sessionId);
  return <CompanionDecisionReminder name={bot.name} decisions={decisions} problems={problems} mainSessionId={sessionId} />;
}
