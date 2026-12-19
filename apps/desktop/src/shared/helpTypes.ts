import type { SupportedLocale } from './locale.js';

export type HelpLocale = SupportedLocale;

export type HelpRole = 'user' | 'assistant';

export type HelpTabId =
  | 'general'
  | 'appearance'
  | 'personalization'
  | 'api-keys'
  | 'providers'
  | 'voice-input'
  | 'import'
  | 'connections'
  | 'im-bot'
  | 'about'
  | 'ghosts'
  | 'builtin-tools'
  | 'computer-use'
  | 'remote-control';

export type HelpAction = { kind: 'settings-tab'; tab: HelpTabId } | { kind: 'none' };

export interface HelpMessage {
  id?: string;
  role: HelpRole;
  content: string;
  action?: HelpAction;
  feedbackDraftId?: string;
}

export interface HelpAskRequest {
  messages: HelpMessage[];
  locale: HelpLocale;
}

export type HelpAnswerResult =
  { kind: 'ai'; answer: string; action?: HelpAction } | { kind: 'no-answer' };

export interface HelpFeedbackDraftInput {
  question: string;
  answer: string;
  title: string;
  body: string;
  locale: HelpLocale;
}

export interface HelpFeedbackDraft extends HelpFeedbackDraftInput {
  id: string;
  createdAt: string;
}

export const MAX_HELP_MESSAGES = 12;

export function truncateHelpHistory(messages: HelpMessage[]): HelpMessage[] {
  if (messages.length <= MAX_HELP_MESSAGES) return messages;
  const tail = messages.slice(-MAX_HELP_MESSAGES);
  const firstUserInTail = tail.findIndex((m) => m.role === 'user');
  return firstUserInTail >= 0 ? tail.slice(firstUserInTail) : tail;
}
