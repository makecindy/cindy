import type { MessageSourcePluginRelay } from '@cindy/maker-shared/message-source';

export interface ImContextSnapshot {
  groupContext?: string;
  replyContext?: string;
  groupMessageCount?: number;
  replyMessageCount?: number;
}

export interface ImMessageOrigin {
  chat?: { kind: 'direct' | 'group'; name?: string };
  sender?: { id?: string; name?: string; isOwner: boolean };
}

export interface ImMessageSource {
  im: string;
  channelName?: string | null;
  userText?: string;
  contentFormat?: 'user-text';
  threadContext?: Array<{ author: string; text: string; isBot?: boolean }>;
  contextSnapshot?: ImContextSnapshot;
  origin?: ImMessageOrigin;
  wecomDirectReply?: { botContextId: string; companionId: string; userId: string };
  telegramDirectReply?: { botContextId: string; companionId: string; userId: string };
  feishuDirectReply?: { botContextId: string; companionId: string; userId: string; bindingTag?: string };
  imessageDirectReply?: { botContextId: string; companionId: string; userId: string; origin?: string };
  feishuReply?: { botContextId: string; ownerId: string; scopeKey: string; parentMessageId?: string };
}

const IM_CHANNEL_DISPLAY_NAMES: Record<string, string> = {
  feishu: '飞书',
  lark: 'Lark',
  telegram: 'Telegram',
  wechat: '微信',
  wecom: '企业微信',
  dingtalk: '钉钉',
  discord: 'Discord',
  imessage: 'iMessage',
  slack: 'Slack',
  x: 'X',
  taptap: 'TapTap',
};

export function imChannelDisplayName(im: unknown): string | null {
  return typeof im === 'string' ? IM_CHANNEL_DISPLAY_NAMES[im] ?? null : null;
}

export function createLocalImSource(
  im: string,
  userText: string,
  contextSnapshot: ImContextSnapshot = {},
  origin?: ImMessageOrigin,
): ImMessageSource {
  return { im, userText, contentFormat: 'user-text', contextSnapshot, ...(origin ? { origin } : {}) };
}

export function createPluginRelayImSource(
  relay: MessageSourcePluginRelay,
  message: { text: string; context?: string },
): ImMessageSource {
  const origin: ImMessageOrigin | undefined = relay.sender.isOwner
    ? undefined
    : {
        chat: { kind: relay.chatType, ...(relay.chatName ? { name: relay.chatName } : {}) },
        sender: { id: relay.sender.id, name: relay.sender.name, isOwner: false },
      };
  return createLocalImSource(relay.platform, message.text, pluginRelayGroupContext(message.context), origin);
}

const GROUP_CHAT_CONTEXT_TAG = '<group_chat_context>';

function pluginRelayGroupContext(context: string | undefined): ImContextSnapshot {
  let block = '';
  if (context?.startsWith(GROUP_CHAT_CONTEXT_TAG)) {
    block = context;
  } else if (context) {
    const at = context.indexOf(`\n${GROUP_CHAT_CONTEXT_TAG}`);
    if (at >= 0) block = context.slice(at + 1);
  }
  if (!block) return {};
  const { groupContext } = captureImContext({ groupPrefix: block });
  return groupContext ? { groupContext } : {};
}

export function captureImContext(prefixes: {
  groupPrefix?: string;
  replyPrefix?: string;
  groupMessageCount?: number;
  replyMessageCount?: number;
}): ImContextSnapshot {
  const group =
    /^<group_chat_context>\r?\n\[(?:自你上次请求后群里新增的消息|群里最近的消息|本话题里最近的消息)\]\r?\n([\s\S]*?)\r?\n<\/group_chat_context>(?:\r?\n|$)/.exec(
      prefixes.groupPrefix ?? '',
    );
  const reply = /^<reply_context>\r?\n([\s\S]*?)\r?\n<\/reply_context>(?:\r?\n|$)/.exec(
    prefixes.replyPrefix ?? '',
  );
  return {
    ...(group?.[1]?.trim()
      ? {
          groupContext: group[1],
          ...(isImMessageCount(prefixes.groupMessageCount)
            ? { groupMessageCount: prefixes.groupMessageCount }
            : {}),
        }
      : {}),
    ...(reply?.[1]?.trim()
      ? {
          replyContext: reply[1],
          ...(isImMessageCount(prefixes.replyMessageCount)
            ? { replyMessageCount: prefixes.replyMessageCount }
            : {}),
        }
      : {}),
  };
}

export function isImMessageCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
