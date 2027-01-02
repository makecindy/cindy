import { CINDY_MAKE_ENABLED } from '@cindy/maker-shared/cindy-make-feature';

export const MOVABLE_SESSION_SOURCES: readonly string[] = [
  'desktop', 'shared', 'scheduler', 'learn',
  'feishu', 'slack', 'telegram', 'x', 'discord', 'wechat', 'dingtalk', 'wecom', 'imessage',
  'discord-hook', 'wecom-hook', 'dingtalk-hook', 'taptap-hook',
];
export const SESSION_SOURCES = [
  'desktop',
  'feishu',
  'slack',
  'telegram',
  'x',
  'discord',
  'discord-hook',
  'wechat',
  'dingtalk',
  'wecom',
  'wecom-hook',
  'dingtalk-hook',
  'taptap-hook',
  'imessage',
  'scheduler',
  'learn',
  'review',
  'side-chat',
  'shared',
  'plugin',
  'plugin-page',
  'bot',
  'cindy-make',
  'cindy-make-merge',
] as const;

export type SessionSource = (typeof SESSION_SOURCES)[number];

export const RETAINABLE_PROJECT_SESSION_SOURCES = [
  'desktop',
  'plugin',
] as const satisfies readonly SessionSource[];

export type RetainableProjectSessionSource = (typeof RETAINABLE_PROJECT_SESSION_SOURCES)[number];

export function isRetainableProjectSessionSource(
  source: unknown,
): source is RetainableProjectSessionSource {
  return source === 'desktop' || source === 'plugin';
}

export function isRetainableProjectSession(session: {
  source?: unknown;
  orcaRole?: unknown;
}): boolean {
  return session.orcaRole !== 'worker' && isRetainableProjectSessionSource(session.source);
}

export function isReviewSessionSource(source: unknown): source is 'review' {
  return source === 'review';
}

export const DESKTOP_VISIBLE_SESSION_SOURCES: SessionSource[] = [
  'side-chat',
  'desktop',
  'feishu',
  'slack',
  'telegram',
  'x',
  'discord',
  'discord-hook',
  'wechat',
  'dingtalk',
  'wecom',
  'wecom-hook',
  'dingtalk-hook',
  'taptap-hook',
  'imessage',
  'scheduler',
  'learn',
  'review',
  'shared',
  'plugin',
  'plugin-page',
  ...(CINDY_MAKE_ENABLED ? (['cindy-make', 'cindy-make-merge'] as const) : []),
];

export const DESKTOP_TASK_LIST_SESSION_SOURCES: SessionSource[] =
  DESKTOP_VISIBLE_SESSION_SOURCES.filter((source) => !isReviewSessionSource(source) && source !== 'side-chat');

export function normalizeSessionSource(source: unknown): SessionSource {
  return source === 'feishu' ||
    source === 'side-chat' ||
    source === 'slack' ||
    source === 'telegram' ||
    source === 'x' ||
    source === 'discord' ||
    source === 'discord-hook' ||
    source === 'wechat' ||
    source === 'dingtalk' ||
    source === 'wecom' ||
    source === 'wecom-hook' ||
    source === 'dingtalk-hook' ||
    source === 'taptap-hook' ||
    source === 'imessage' ||
    source === 'scheduler' ||
    source === 'learn' ||
    source === 'review' ||
    source === 'shared' ||
    source === 'plugin' ||
    source === 'plugin-page' ||
    source === 'bot' ||
    source === 'cindy-make' ||
    source === 'cindy-make-merge'
    ? source
    : 'desktop';
}

export function isTeammateTaskSession(session: { source?: unknown; companion?: { role?: unknown; taskProjectDir?: string } | null }): boolean {
  return session.source === 'bot' && (session.companion?.role === 'routine' || session.companion?.role === 'channel' || session.companion?.role === 'group');
}

export function isOrdinaryTaskListSession(session: { source?: unknown; companion?: { role?: unknown; taskProjectDir?: string } | null }): boolean {
  return session.source !== 'side-chat' && session.source !== 'review'
    && (session.source !== 'bot' || isTeammateTaskSession(session));
}
