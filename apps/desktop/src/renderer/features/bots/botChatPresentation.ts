import type { BotChatIdentity } from './BotSessionContentHeader';

export function isLatinBotName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return /^[\x20-\x7E]+$/.test(trimmed);
}

export function botComposerPlaceholderKey(name: string): string {
  return isLatinBotName(name)
    ? 'bots.chat.composerPlaceholderLatin'
    : 'bots.chat.composerPlaceholder';
}

export type BotChatBinding = BotChatIdentity & { sessionId: string };

export function resolveBotChatIdentity(
  binding: BotChatBinding | undefined,
  sessionId: string | undefined,
): BotChatIdentity | null {
  return binding && binding.sessionId === sessionId ? binding : null;
}

export function isCompanionMainChat(identity: BotChatIdentity | null): boolean {
  return identity?.canonicalChat === true && identity.dmThread !== true;
}

export function isBotOpeningPending(input: {
  invitationStage: string | undefined;
  historyLoaded: boolean;
  messageCount: number;
}): boolean {
  return input.invitationStage === 'welcome' && input.historyLoaded && input.messageCount === 0;
}
