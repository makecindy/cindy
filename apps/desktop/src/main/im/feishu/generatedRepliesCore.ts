import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { FeishuIM } from '@cindy/im';
import { captureFeishuOutputs, readChannelToolScope } from '../shared/channelToolScope.js';

interface Session {
  sessionId?: string;
  sessionInstanceId?: string;
}

export function captureGeneratedReply(
  session: Session, root: string, im: FeishuIM,
  currentInput: () => boolean, readGrant: (appId: string, chatId: string) => string | undefined,
) {
  const scope = readChannelToolScope(session);
  if (scope?.channel !== 'feishu' || scope.im !== im || scope.companion || scope.chatKind !== 'group' ||
      scope.requesterIsOwner || !scope.inputClientId || !scope.assertCurrent || !scope.generatedReplyOwner ||
      !scope.respondent || !scope.triggerMessageId || !path.isAbsolute(root)) return;
  const { botId, chatId, threadId, inputClientId, generatedReplyOwner, laneUserId, respondent, triggerMessageId } = scope;
  if (laneUserId !== (threadId ? 'g/' + chatId + '/' + threadId : 'g/' + chatId) ||
      respondent === generatedReplyOwner) return;
  const outputs = captureFeishuOutputs(session);
  const grant = readGrant(botId, chatId);
  if (!outputs || !grant) return;
  const current = () => {
    try {
      scope.assertCurrent!();
      return captureFeishuOutputs(session) === outputs && readChannelToolScope(session) === scope &&
        scope.inputClientId === inputClientId && currentInput() && scope.botId === botId &&
        scope.chatId === chatId && scope.threadId === threadId && scope.laneUserId === laneUserId && scope.respondent === respondent &&
        scope.triggerMessageId === triggerMessageId && scope.generatedReplyOwner === generatedReplyOwner &&
        im.getOwnerOpenId() === generatedReplyOwner &&
        im.getBotAppId() === botId && im.getService() === 'feishu' && readGrant(botId, chatId) === grant;
    } catch {
      return false;
    }
  };
  if (!current()) return;
  return (file: string, data: Uint8Array) => {
    if (!current() || !path.isAbsolute(file) || path.normalize(file) !== file || !data.byteLength) return;
    const relative = path.relative(root, file);
    const name = path.basename(file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
        /[\\/\x00-\x1f]/.test(name) || name.length > 255 || outputs.size >= 16) return;
    let total = data.byteLength;
    for (const entry of outputs.values()) total += entry.bytes.length;
    if (total > 30 * 1024 * 1024) return;
    const reference = 'cindy-output:' + randomBytes(16).toString('hex');
    outputs.set(reference, { name, bytes: Buffer.from(data), current });
    return reference;
  };
}

export async function sendGeneratedReply(session: Session, im: FeishuIM, reference: string) {
  const scope = readChannelToolScope(session);
  const entry = captureFeishuOutputs(session)?.get(reference);
  if (scope?.channel !== 'feishu' || scope.im !== im || !scope.generatedReplyOwner || !scope.respondent ||
      !entry?.current()) return { ok: false, reason: 'PERMISSION_DENIED' };
  return im.sendGeneratedReply({
    appId: scope.botId, owner: scope.generatedReplyOwner, lane: scope.laneUserId, sender: scope.respondent,
    messageId: scope.triggerMessageId, ...entry,
  });
}
