import { useLocalSearchParams } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { BotGroupChatScreen } from '@/session/BotGroupChatScreen';
import { BotGroupPaneLayout } from '@/session/BotGroupPaneLayout';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export default function BotGroupChatRoute() {
  const params = useLocalSearchParams<{
    groupId?: string | string[]; deviceId?: string | string[]; deviceName?: string | string[]; messageId?: string | string[];
    threadRootId?: string | string[]; notificationResponse?: string | string[]; mentionLocate?: string | string[]; sessionEntry?: string | string[];
  }>();
  const { accountGeneration } = useAuth();
  const groupId = firstParam(params.groupId);
  const deviceId = firstParam(params.deviceId);
  const sessionEntry = firstParam(params.sessionEntry) === 'drillDown' ? 'drillDown' : undefined;
  return <BotGroupPaneLayout sessionEntry={sessionEntry}>{drawerCoveringChat => <BotGroupChatScreen drawerCoveringChat={drawerCoveringChat} key={`${accountGeneration}:${deviceId}:${groupId}:${firstParam(params.threadRootId)}`} groupId={groupId} deviceId={deviceId} sessionEntry={sessionEntry}
    threadRootId={firstParam(params.threadRootId) || undefined} deviceName={firstParam(params.deviceName)} messageId={firstParam(params.messageId)} mentionLocate={firstParam(params.mentionLocate) === '1'} notificationResponse={firstParam(params.notificationResponse)} />}</BotGroupPaneLayout>;
}
