import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isFeishuGroupChatId } from '../../shared/feishuGroupSettings.js';
import { feishuLaneIdentityOf } from './providerRouting.js';
import type { HookRunOutcome } from './dispatcher.js';

export interface FeishuReplyPolicy {
  replies: string[];
  fallback: string;
}

const closed: FeishuReplyPolicy = { replies: [], fallback: 'Reply held for review.' };

function plain(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 480
    && !/[<>\[\]@\r\n]|:\/\/|www\./i.test(value);
}

export function feishuReplyPolicy(externalKey: string, sourceGroup?: string): FeishuReplyPolicy | null {
  const chat = feishuLaneIdentityOf(externalKey)?.chatId;
  if (!chat && !sourceGroup) return null;
  try {
    const path = join(homedir(), '.config', 'cindy', 'feishu-group-replies.json');
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(data?.groups) || !data.groups.length || !data.groups.every(isFeishuGroupChatId)) return closed;
    if (!data.groups.includes(chat) && !data.groups.includes(sourceGroup)) return null;
    if (sourceGroup && sourceGroup !== chat) return closed;
    if (!plain(data.fallback) || !Array.isArray(data.replies)
      || data.replies.length > 32 || !data.replies.every(plain)) return closed;
    return { replies: data.replies, fallback: data.fallback };
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : closed;
  }
}

export function restrictFeishuOutcome(policy: FeishuReplyPolicy, result: HookRunOutcome): HookRunOutcome {
  const text = result.finalText.trim();
  const choice = /^REPLY_([1-9]\d?)$/.exec(text);
  const approved = choice ? policy.replies[Number(choice[1]) - 1] : policy.replies.find(item => item === text);
  const failed = result.status !== 'ok';
  return {
    status: result.status,
    durationMs: result.durationMs,
    finalText: failed || result.attachments?.length ? policy.fallback : approved ?? policy.fallback,
    errorMessage: failed ? policy.fallback : null,
  };
}
