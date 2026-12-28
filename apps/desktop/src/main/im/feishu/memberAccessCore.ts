import { createHash } from 'node:crypto';
import { encodeFeishuLaneUserId, type FeishuIM, type FeishuLane, type IMMessageEvent } from '@cindy/im';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { personalFeishuCardGeneration, readPersonalChannelChoice } from '../shared/personalChannelStore.js';
import { readImChatSettings, watchMemberFullAccess } from '../shared/chatSettingsStore.js';

export function feishuMemberBinding(im: FeishuIM, create = false): string | null {
  const status = im.getStatus();
  const app = im.getBotAppId();
  const owner = im.getOwnerOpenId();
  if (!app || !owner || status.kind !== 'connected' || status.appId !== app || im.getService() !== 'feishu'
      || isAppSessionBoundaryPending() || readPersonalChannelChoice('feishu').companionBotId) return null;
  const account = getActiveDataOwnerPushStamp().dataOwnerId;
  if (!account) return null;
  const generation = im.cardBindingGeneration(create);
  if (create && !generation) return null;
  return createHash('sha256').update(JSON.stringify([
    account, app, owner, generation, personalFeishuCardGeneration(),
  ])).digest('hex');
}

export function memberGroupBinding(binding: string, chatId: string): string {
  return createHash('sha256').update(JSON.stringify([binding, chatId])).digest('hex');
}

export function captureFeishuMemberAccess(im: FeishuIM, event: IMMessageEvent, lane: FeishuLane) {
  const { chatId, threadId } = lane;
  const { contextId, messageId, senderId, speaker } = event;
  const member = speaker?.id;
  if (!event.invoked || !/^oc_[\w-]+$/.test(chatId) || speaker?.isOwner !== false ||
      !member || !/^ou_[\w-]+$/.test(member) || !/^om_[\w-]+$/.test(messageId) ||
      !contextId || event.chatId !== chatId || senderId !== encodeFeishuLaneUserId(chatId, threadId) ||
      (threadId && !/^omt_[\w-]+$/.test(threadId)) || event.ambient || event.delivery?.isCancelled?.()) return;
  const readGrant = (admitted: boolean) => {
    const settings = readImChatSettings('feishu', contextId, chatId);
    if (!settings?.memberFullAccessGrant || !settings.members || (!admitted && settings.membersPaused) ||
        im.getBotAppId() !== contextId ||
        im.getOwnerOpenId() === member || !im.cardBindingGeneration()) return;
    const binding = feishuMemberBinding(im);
    if (binding && settings.memberFullAccessGrant.split('.')[0] === memberGroupBinding(binding, chatId)) {
      return settings.memberFullAccessGrant;
    }
  };
  const grant = readGrant(false);
  if (!grant) return;
  const generation = getActiveDataOwnerPushStamp().ownerGeneration;
  return {
    watch(revoke: () => void) {
      const stop = watchMemberFullAccess(grant, revoke);
      const unsubscribe = im.onStatusChange(() => {
        if (!this.current()) revoke();
      });
      return () => { stop(); unsubscribe(); };
    },
    current() {
      try {
        event.assertCurrent?.();
        return event.speaker?.id === member && event.speaker.isOwner === false && event.messageId === messageId &&
          event.senderId === senderId && event.contextId === contextId && event.chatId === chatId &&
          !event.delivery?.isCancelled?.() && generation === getActiveDataOwnerPushStamp().ownerGeneration &&
          readGrant(true) === grant;
      } catch {
        return false;
      }
    },
  };
}
