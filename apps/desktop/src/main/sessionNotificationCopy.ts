import { t } from './i18n.desktop.js';

export type SessionEventKind = 'done' | 'error' | 'needs-reply';

const BODY_KEY_BY_KIND: Record<SessionEventKind, string> = {
  done: 'settings.notifications.sessionEvent.done',
  error: 'settings.notifications.sessionEvent.error',
  'needs-reply': 'settings.notifications.sessionEvent.needsReply',
};

const EXTERNAL_KEY_BY_KIND: Record<SessionEventKind, string> = {
  done: 'settings.notifications.sessionEvent.externalDone',
  error: 'settings.notifications.sessionEvent.externalError',
  'needs-reply': 'settings.notifications.sessionEvent.externalNeedsReply',
};

export function getSessionNotificationBody(kind: SessionEventKind): string {
  return t(BODY_KEY_BY_KIND[kind]);
}

export function getSessionNotificationUntitled(): string {
  return t('settings.notifications.sessionEvent.untitled');
}

export function getSessionExternalNotificationText(title: string, kind: SessionEventKind): string {
  return t(EXTERNAL_KEY_BY_KIND[kind]).replaceAll('{{title}}', () => title);
}

const PERMISSION_QUESTION_KEY = {
  command: 'newChat.permissionPrompt.titleCommand',
  'file-read': 'newChat.permissionPrompt.titleFileRead',
  'file-write': 'newChat.permissionPrompt.titleFileWrite',
  browser: 'newChat.permissionPrompt.titleBrowser',
  plugin: 'newChat.permissionPrompt.titlePlugin',
} as const;

export function getPermissionAlertQuestion(kind: keyof typeof PERMISSION_QUESTION_KEY, plugin?: string): string {
  return t(PERMISSION_QUESTION_KEY[kind]).replaceAll('{{plugin}}', () => plugin ?? '');
}

export function getInputHandoffNotificationBody(): string {
  return t('settings.notifications.sessionEvent.inputHandoff');
}

export function getTeammateNotificationFallback(): string {
  return t('settings.notifications.sessionEvent.newReply');
}

export function getBotGroupStepNotificationBody(event: {
  botName: string;
  task: string;
  outcome: 'done' | 'failed';
  planDone: boolean;
}): string {
  const key = event.outcome === 'failed'
    ? 'settings.notifications.botGroupPlan.stepFailed'
    : event.planDone
      ? 'settings.notifications.botGroupPlan.planDone'
      : 'settings.notifications.botGroupPlan.stepDone';
  return t(key)
    .replaceAll('{{name}}', () => event.botName)
    .replaceAll('{{task}}', () => event.task);
}

export function getNotificationImageLabel(): string {
  return t('settings.notifications.chat.image');
}
