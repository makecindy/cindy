// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { i18n } from '@/i18n';
import { resolveMobileErrorExplain } from '@/session/chatErrorExplain';
import { remoteActionErrorI18nKey } from '@/session/agentErrorI18n';
import { InlineQueueSection } from '@/session/InlineQueueSection';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import { SessionTailBanner } from '@/session/SessionTailBanner';
import { resolveSessionTailBanner } from '@/session/sessionTailBannerModel';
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
const code = 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED';
const detail = 'This provider account has reached its 30-day token usage limit.';
const shapes = [
  ['plain', (code: string, detail: string) => `[${code}] ${detail}`],
  ['startup', (code: string, detail: string) => `LAZY_CREATE_FAILED: [${code}] ${detail}`],
  ['mixed with billing text', (code: string, detail: string) => `[${code}] ${detail} 402: insufficient_balance_error`],
] as const;
const cases = shapes.map(([shape, build]) => ({ shape, message: build(code, detail) }));

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const row = (message: string): RemoteMessage => ({ id: 'error', clientId: 'error', sessionId: 's', role: 'error',
  content: JSON.stringify({ message }), toolUseId: null, agentMeta: null, createdAt: '2026-09-23T04:13:00Z' });
const tailState = (message: string) => resolveSessionTailBanner({ messages: [row(message)], session: null,
  projection: { error: null, credentialSwitchWait: null }, isSessionStreaming: false, continuationInFlight: false,
  sessionMetadataSyncedForConnection: true, interruptAcked: false, hiddenErrorClientIds: new Set() })!;
const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label);
const queue = (projection: Partial<InputProjection>) => act(async () => root.render(
  <InlineQueueSection providerName="Example" projection={projection as InputProjection} onResume={vi.fn()}
    onRetryError={vi.fn()} onContinueAfterError={vi.fn()} onClearError={vi.fn()} />));
const tail = (message: string) => act(async () => root.render(
  <SessionTailBanner providerName="Example" state={tailState(message)} onContinue={vi.fn()} onDismiss={vi.fn()} />));

async function expectOwnGuidance(message: string) {
  expect(host.textContent).toContain(i18n.t(`session.remoteError.${code}`));
  expect(host.textContent).not.toContain('余额');
  expect(host.textContent).not.toContain(message);
  expect(host.querySelector('[data-testid="agentError.explain"]')).toBeNull();
  await act(async () => button(i18n.t('session.tail.showErrorDetails'))!.click());
  expect(host.textContent).toContain(message);
  expect(host.querySelector('[data-testid="agentError.explain"]')).toBeNull();
}

describe.each(cases)('same-account token limit ($shape)', ({ message }) => {
  it('explains the pause in the queue banner without offering a new retry', async () => {
    await queue({ error: message, errorRetryText: 'original input' });
    expect(button(i18n.t('message.queue.retrySend'))).toBeUndefined();
    await expectOwnGuidance(message);
  });

  it('explains the pause in the tail banner without offering to continue', async () => {
    expect(tailState(message)).toMatchObject({ retryable: false });
    await tail(message);
    expect(button(i18n.t('session.tail.continueTask'))).toBeUndefined();
    await expectOwnGuidance(message);
  });

  it('explains the pause in action errors', () => {
    const copy = i18n.t(`session.remoteError.${code}`);
    expect(i18n.t(remoteActionErrorI18nKey(message)!)).toBe(copy);
    expect(humanizeRemoteError(message)).toBe(copy);
  });

  it('explains the pause in saved history', () => {
    expect(normalizeRemoteMessages([row(message)])[0]!.body).toBe(i18n.t(`session.remoteError.${code}`));
  });
});

it('leaves the retry action an older computer sends untouched', async () => {
  const message = `[${code}] ${detail}`;
  await queue({ error: message, errorRetryText: 'original input', tailRecovery: { id: 'old', action: 'retry', targetClientId: 'a' } });
  expect(host.textContent).toContain(i18n.t(`session.remoteError.${code}`));
  expect(button(i18n.t('message.queue.retrySend'))).toBeDefined();
});

it.each(['queue', 'tail'] as const)('keeps the balance wording for an ordinary provider limit in the %s', async (surface) => {
  const message = 'Your usage limit is exhausted: insufficient balance';
  await (surface === 'queue' ? queue({ error: message, errorRetryText: 'original input' }) : tail(message));
  expect(button(i18n.t(surface === 'queue' ? 'message.queue.retrySend' : 'session.tail.continueTask'))).toBeDefined();
  expect(host.textContent).toContain(i18n.t('session.tail.providerQuotaExhaustedWithProvider', { provider: 'Example' }));
});

it.each(['queue', 'tail'])('shows a structured rate limit without billing guidance in the %s', async surface => {
  const message = 'OpenAI API error (429): {"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}';
  await (surface === 'queue' ? queue({ error: message, errorRetryText: 'original input' }) : tail(message));
  expect(host.textContent).toContain(i18n.t('session.tail.providerRateLimited'));
  expect(host.textContent).not.toContain(i18n.t('session.tail.providerQuotaExhaustedWithProvider', { provider: 'Example' }));
  expect(host.querySelector('[data-testid="agentError.explain"]')).toBeNull();
});

it('shows the release time reported by the computer without replacing the explanation', async () => {
  onTestFinished(() => { vi.useRealTimers(); });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 9, 19, 8, 0));
  await queue({ error: `[${code}] ${detail}`, errorRetryText: 'original input',
    usageLimitWait: { resumeAt: new Date(2026, 9, 20, 16, 0).getTime() } as InputProjection['usageLimitWait'] });
  expect(host.textContent).toContain(i18n.t(`session.remoteError.${code}`));
  expect(host.textContent).toContain(i18n.t('message.queue.usageLimitAutoContinueAt', { time: '10月20日 16:00' }));
  expect(button(i18n.t('message.queue.retrySend'))).toBeUndefined();
  expect(host.querySelector('[data-testid="agentError.explain"]')).toBeNull();
});

it('keeps the sharer limit without a retry entry', async () => {
  const message = '[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.';
  await queue({ error: message, errorRetryText: 'original input' });
  expect(button(i18n.t('message.queue.retrySend'))).toBeUndefined();
  expect(tailState(message)).toMatchObject({ retryable: false });
});

it('does not explain the sharer limit as an upstream provider quota exhaustion', async () => {
  const message = '[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.';
  expect(resolveMobileErrorExplain({ message, providerName: 'Example' }, i18n.t)).toBeNull();
  await queue({ error: message, errorRetryText: 'original input' });
  expect(host.querySelector('[data-testid="agentError.explain"]')).toBeNull();
  await tail(message);
  expect(host.querySelector('[data-testid="agentError.explain"]')).toBeNull();
});
