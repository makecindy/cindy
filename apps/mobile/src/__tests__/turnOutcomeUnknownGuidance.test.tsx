// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON } from '@cindy/maker-shared/error-redaction';
import { i18n } from '@/i18n';
import { InlineQueueSection } from '@/session/InlineQueueSection';
import { SessionTailBanner } from '@/session/SessionTailBanner';
import { findRetryableDismissedErrorTailClientId, resolveSessionTailBanner } from '@/session/sessionTailBannerModel';
import type { InputProjection, RemoteMessage } from '@/session/types';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress, disabled, testID, accessibilityState }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean; testID?: string; accessibilityState?: { expanded?: boolean };
  }) => createElement(tag, { onClick: onPress, disabled, 'data-testid': testID, 'aria-expanded': accessibilityState?.expanded }, children);
  return { View: view('div'), Text: view('span'), Pressable: view('button'), ActivityIndicator: () => null,
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ Clock3: () => null, Pause: () => null, Play: () => null, CircleAlert: () => null, Split: () => null, X: () => null, ChevronRight: () => null, ChevronDown: () => null, Stethoscope: () => null, Info: () => null }));
vi.mock('@/session/NoticeExplainSheet', async () => {
  const { createElement, useState } = await import('react');
  const { i18n: mobileI18n } = await import('@/i18n');
  return {
    NoticeExplainSheet: ({ visible, content }: { visible: boolean; content: { title: string; summary: string } }) =>
      visible ? createElement('div', { 'data-testid': 'notice-explain-details' }, content.title, ' ', content.summary) : null,
    NoticeExplainButton: ({ content, label }: { content: { title: string; summary: string }; label?: string }) => {
      const [open, setOpen] = useState(false);
      return createElement(
        'div',
        null,
        createElement('button', { 'data-testid': 'agentError.explain', onClick: () => setOpen(true) }, label ?? mobileI18n.t('message.modelMismatch.infoLink')),
        open ? createElement('div', { 'data-testid': 'notice-explain-details' }, content.title, ' ', content.summary) : null,
      );
    },
  };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const row = (role: 'user' | 'error', createdAt: string, content: object): RemoteMessage => ({
  id: role, clientId: role, sessionId: 's', role, content: JSON.stringify(content), toolUseId: null, agentMeta: null, createdAt,
});
const expectOnlyExplanation = (attachments: boolean) => {
  const text = host.textContent ?? '';
  expect(text).toContain('这条消息可能已经执行。请先看看有没有改动；需要再做一次时，复制原文重新发送。');
  expect(text.includes('附件需要重新添加。')).toBe(attachments);
  expect(text).not.toContain(i18n.t('message.queue.retrySend'));
  expect(text).not.toContain(i18n.t('session.tail.continueTask'));
};

it.each([false, true])('explains an unknown outcome live and after a restart without a resend control (attachments=%s)', async attachments => {
  const images = attachments ? [{ url: 'image' }] : [];
  for (const tailRecovery of [{ id: 'tail', action: 'dismiss' as const }, undefined]) {
    await act(async () => root.render(<InlineQueueSection
      projection={{ error: TURN_OUTCOME_UNKNOWN_MESSAGE, errorReason: TURN_OUTCOME_UNKNOWN_REASON, tailRecovery,
        recovery: { kind: 'active-turn', item: { chatMessage: { images } } } } as unknown as InputProjection}
      onResume={vi.fn()} onRetryError={vi.fn()} onContinueAfterError={vi.fn()} onClearError={vi.fn()} />));
    expectOnlyExplanation(attachments);
  }

  const messages = [
    row('user', '2026-12-01T00:00:00Z', { text: 'original', images }),
    row('error', '2026-12-01T00:01:00Z', { message: TURN_OUTCOME_UNKNOWN_MESSAGE, reason: TURN_OUTCOME_UNKNOWN_REASON }),
  ];
  const state = resolveSessionTailBanner({ messages, session: null, projection: { error: null, credentialSwitchWait: null },
    isSessionStreaming: false, continuationInFlight: false, sessionMetadataSyncedForConnection: true,
    interruptAcked: false, hiddenErrorClientIds: new Set() })!;
  expect(state).toMatchObject({ retryable: false });
  await act(async () => root.render(<SessionTailBanner state={state} onContinue={vi.fn()} onDismiss={vi.fn()} />));
  expectOnlyExplanation(attachments);
  expect(findRetryableDismissedErrorTailClientId(messages, new Set(['error']))).toBeNull();
});

it('keeps an older phone without this reason readable', () => {
  expect(i18n.t('session.remoteError.REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE')).toContain('不要重复发送');
});
