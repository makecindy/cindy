// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { exists: (key: string) => key.startsWith('chat.remoteError.'), language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { ErrorMessageCard } from '@/components/chat/ErrorMessageCard';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';

const STREAM_RAW =
  'OpenAI API error (500): {"message":"litellm.APIError: Response API in-stream error","type":null,"param":null,"code":"500"}';

afterEach(cleanup);

describe('ErrorMessageCard', () => {
  // #10385, unit: recover a persisted no-model error via real settings navigation, only for the execution host.
  it.each([
    ['settings.tabs.providers', '/settings?tab=providers'],
    ['settings.sections.auxiliaryModels', '/settings?tab=model-groups&section=personalization.auxiliaryModels'],
  ])('opens %s from missing-model history', (label, destination) => {
    function Location() { const location = useLocation(); return <output>{location.pathname + location.search}</output>; }
    render(<MemoryRouter><ErrorMessageCard message="[AUTO_REVIEW_NO_AVAILABLE_MODEL] safe fallback" canConfigureAutoReview /><Location /></MemoryRouter>);
    expect(screen.getByText('chat.remoteError.AUTO_REVIEW_NO_AVAILABLE_MODEL')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(screen.getByText(destination)).toBeTruthy();
  });

  it('keeps local configuration actions out of remote or unknown execution hosts', () => {
    render(<ErrorMessageCard message="[AUTO_REVIEW_NO_AVAILABLE_MODEL] safe fallback" />);
    expect(screen.getByText('chat.remoteError.AUTO_REVIEW_NO_AVAILABLE_MODEL')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.tabs.providers' })).toBeNull();
  });
  // #10187, unit: persisted failures need the same specific recovery as live errors.
  it.each([
    ['LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer', 'REMOTE_AGENT_RESUME_UNAVAILABLE'],
    ['[REMOTE_AGENT_INVALID] invalid request', 'REMOTE_AGENT_INVALID'],
    ['[REMOTE_AGENT_INVALID] This conversation cannot be resumed on this computer.', 'REMOTE_AGENT_RESUME_UNAVAILABLE'],
  ])('preserves the cause of a persisted remote failure: %s', (message, code) => {
    render(<ErrorMessageCard message={message} />);
    expect(screen.getByText(`chat.remoteError.${code}`)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.retry')).toBeNull();
  });

  // Unit: a persisted startup failure must retain the same cause as the live banner.
  it('shows the bound account limit with its reset time in history', () => {
    render(<ErrorMessageCard message={"LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LIMITED] diagnostic\nresetAtMs=1900000000000"} />);
    expect(screen.getByText('chat.subscriptionAccountError.limitedUntil')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
  });

  // Historical execution failures must offer the same diagnosis as live failures.
  it('offers diagnosis only after expanding a persisted execution error', () => {
    const onDiagnose = vi.fn();
    render(<ErrorMessageCard message="provider failed api_key=private-test-value" onDiagnose={onDiagnose} />);
    expect(screen.queryByText('chat.errorBanner.diagnose')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.queryByText(/private-test-value/)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(onDiagnose).toHaveBeenCalledWith(expect.objectContaining({ details: 'provider failed api_key=private-test-value' }));
  });
  it('shows a blocked input explanation directly without treating it as a failed reply', () => {
    const message = 'Please remove the credential before sending: api_key=private-test-value';
    render(createElement(ErrorMessageCard, { kind: 'blocked-input', message }));
    expect(screen.getByText('Please remove the credential before sending: api_key=[REDACTED]')).toBeTruthy();
    expect(screen.queryByText(/private-test-value/)).toBeNull();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.networkShowRaw')).toBeNull();
  });

  it('uses the same model access guidance for persisted failures as the live banner', () => {
    render(createElement(ErrorMessageCard, {
      message: 'Failed to authenticate. API Error: 403 user not allowed to access model',
      reason: 'user_model_access_denied',
      providerId: 'custom-provider',
    }));
    expect(screen.getByText('chat.errorBanner.modelAccessDenied')).toBeTruthy();
    expect(screen.queryByText(/Failed to authenticate/)).toBeNull();
  });
  // #9861, unit/jsdom: the history card must retain raw details even when the
  // reopened task already confirmed that this failed reply has saved text.
  it.each([
    [false, 'chat.errorBanner.streamInterruptedNoRetry'],
    [true, 'chat.errorBanner.streamInterruptedSavedReply'],
  ] as const)('shows stream-interrupt copy plus a raw-error expander (saved text: %s)', (savedInterruptedReply, copy) => {
    render(
      createElement(ErrorMessageCard, {
        message: STREAM_RAW,
        reason: UPSTREAM_STREAM_INTERRUPTED_REASON,
        savedInterruptedReply,
      }),
    );

    expect(screen.getByText(copy)).toBeTruthy();
    expect(screen.queryByText(STREAM_RAW)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(STREAM_RAW)).toBeTruthy();
  });

  // Unit: after the user closes the banner, the dismissed tail failure keeps its retry entry
  // (user report 2026-11-29: an overloaded provider left a history card with no way to retry).
  // Before the fix the card ignored onRetry and always showed the NoRetry copy.
  it.each([
    ['overload', 'The plugin engine service is temporarily busy.', 'acp-overloaded', 'chat.errorBanner.overloadBusy'],
    ['stream interrupt', STREAM_RAW, UPSTREAM_STREAM_INTERRUPTED_REASON, 'chat.errorBanner.streamInterrupted'],
    ['network', 'fetch failed: ECONNRESET', undefined, 'chat.errorBanner.networkUnreachable'],
    ['upstream 5xx', '550 status code (no body)', undefined, 'chat.errorBanner.upstreamStatusError'],
  ])('offers retry on a dismissed %s tail failure', async (_kind, message, reason, copy) => {
    let finish!: () => void;
    const onRetry = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(createElement(ErrorMessageCard, { message, reason, onRetry }));
    expect(screen.getByText(copy)).toBeTruthy();
    const button = screen.getByRole('button', { name: /chat\.errorBanner\.retry$/ });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledOnce();
    await act(async () => finish());
  });

  // #9861 + #14138, unit/jsdom: dismissing the banner must keep the same
  // continuation action when the failed local Pi reply has saved text.
  // #9861 + #14138, unit/jsdom: the existing tests cover saved copy and retry
  // separately. Their combination must keep a working continuation action.
  it('continues a dismissed interrupted reply whose text was saved', async () => {
    const onRetry = vi.fn(async () => undefined);
    render(<ErrorMessageCard message={STREAM_RAW} reason={UPSTREAM_STREAM_INTERRUPTED_REASON} savedInterruptedReply onRetry={onRetry} />);

    expect(screen.getByText('chat.errorBanner.streamInterruptedSavedReply')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'chat.interruptedBanner.continueAction' }));
    });
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('does not add retry to failures whose recovery is not a retry', () => {
    const onRetry = vi.fn(async () => undefined);
    render(createElement(ErrorMessageCard, { message: 'OpenAI API error (400): invalid_prompt', onRetry }));
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /chat\.errorBanner\.retry$/ })).toBeNull();
  });

  it('localizes tool-loop terminal errors without exposing the internal category', () => {
    render(
      createElement(ErrorMessageCard, {
        message: '内部熔断详情：missing_required_field',
        reason: 'tool_use_loop_detected',
        toolLoop: { kind: 'contract', count: 3 },
      }),
    );

    expect(screen.getByText('logic.errors.toolUseLoopDetectedWithCount')).toBeTruthy();
    expect(screen.queryByText('内部熔断详情：missing_required_field')).toBeNull();
  });

  it('uses the count wording for consecutive-call loops', () => {
    render(
      createElement(ErrorMessageCard, {
        message: '内部熔断详情：consecutive',
        reason: 'tool_use_loop_detected',
        toolLoop: { kind: 'consecutive', count: 4 },
      }),
    );

    expect(screen.getByText('logic.errors.toolUseLoopDetectedConsecutiveWithCount')).toBeTruthy();
    expect(screen.queryByText('logic.errors.toolUseLoopDetectedWithCount')).toBeNull();
  });

  it('keeps unknown provider errors in details behind a localized summary', () => {
    const raw = 'OpenAI API error (400): invalid_prompt';
    render(createElement(ErrorMessageCard, { message: raw }));
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });

  // History rows of a subscription usage limit showed the same generic summary as the banner did.
  it('names an account usage limit in history and still offers the original', () => {
    const raw = "You've hit your session limit · resets 1:20am (Asia/Shanghai)";
    render(createElement(ErrorMessageCard, { message: raw }));
    expect(screen.getByText('chat.errorBanner.usageLimitReached')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });

  // Persisted plugin-engine account errors must stay localized instead of falling back to replyFailed.
  it.each([
    [
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.',
      'acp-usage-limit',
      'chat.errorBanner.usageLimitReached',
    ],
    [
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.',
      undefined,
      'chat.errorBanner.usageLimitReached',
    ],
    [
      'The plugin engine service is temporarily busy.',
      'acp-overloaded',
      'chat.errorBanner.overloadBusyNoRetry',
    ],
    [
      'Please sign in again.',
      'acp-auth-required',
      'chat.subscriptionAccountError.loginRequired',
    ],
    // Antigravity's Google account check is not a sign-in: "sign in again" sent users the wrong way.
    [
      'Google account verification is required.',
      'acp-auth-required',
      'chat.subscriptionAccountError.verificationRequired',
    ],
  ])('localizes persisted plugin-engine error (%s, reason=%s)', (raw, reason, expectedKey) => {
    render(createElement(ErrorMessageCard, { message: raw, reason }));
    expect(screen.getByText(expectedKey)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });

  it('localizes LiteLLM envelopes and still offers the original', () => {
    const raw =
      'OpenAI API error (400): {"message":"litellm.BadRequestError: XaiException - too long"}';
    render(createElement(ErrorMessageCard, { message: raw }));
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });

  it('shows the inner upstream message instead of the OpenAI JSON envelope', () => {
    const raw = `OpenAI API error (400): ${JSON.stringify({
      message: `litellm.BadRequestError: XaiException - ${JSON.stringify({
        error: {
          message: 'Upstream rejected the request!',
          type: 'invalid_request_error',
        },
      })}`,
      type: null,
      param: null,
      code: '400',
    })}`;
    render(createElement(ErrorMessageCard, { message: raw }));
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });
});


describe('output-limit guidance', () => {
  it.each([131064, 1000])('renders reasoning-aware usage and guidance (%s)', (reasoningTokens) => {
    render(createElement(ErrorMessageCard, { message: 'limit', reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens } }));
    const expected = reasoningTokens === 131064 ? 'logic.errors.outputLimitReasoning' : 'logic.errors.outputLimit';
    expect(screen.getByText(`logic.errors.outputLimitUsage ${expected}`)).toBeTruthy();
  });
});
