import { hasFeishuOutputAssociation, readFeishuReplyInput } from '../im/feishu/notificationOrigin';
import { ChannelReplyUnavailableError } from '../maker-ipc/channelTurnSignal';
import { createScheduleReplyOriginFiles, scheduleReplyOrigins } from './replyOriginStore';

export { createScheduleReplyOriginFiles, scheduleReplyOrigins };

export async function scheduledReplyRequest(schedule: { id: string; targetSessionId?: string }, isActiveStandaloneRun?: () => boolean) {
  if (!schedule.targetSessionId) return undefined;
  const request = await scheduleReplyOrigins.read(schedule.id, schedule.targetSessionId, isActiveStandaloneRun);
  if (request) {
    let source;
    try { source = await readFeishuReplyInput(request.sessionId, request.clientId); }
    catch (error) {
      if (error instanceof ChannelReplyUnavailableError && !await hasFeishuOutputAssociation(schedule.targetSessionId, { includeNotifications: true })) return undefined;
      throw error;
    }
    if (source) return request;
    if (await hasFeishuOutputAssociation(schedule.targetSessionId)) throw new ChannelReplyUnavailableError();
    return undefined;
  }
  return undefined;
}

export async function shouldSendScheduleOwnerNotification(schedule: { id: string; targetSessionId?: string }): Promise<boolean> {
  if (!schedule.targetSessionId) return true;
  if (await scheduledReplyRequest(schedule)) return false;
  return !await hasFeishuOutputAssociation(schedule.targetSessionId);
}
