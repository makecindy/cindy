// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { ACP_ENTERPRISE_MODEL_RELAY_REVOKED_MESSAGE, ACP_ENTERPRISE_MODEL_RELAY_REVOKED_REASON, ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE } from '@cindy/maker-shared/error-redaction';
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
  // Unit: the host-known terminal must be localized and must not offer resending the old prompt.
  it('explains enterprise model revocation without offering retry', () => {
    render(<ErrorMessageCard reason={ACP_ENTERPRISE_MODEL_RELAY_REVOKED_REASON}
      message={ACP_ENTERPRISE_MODEL_RELAY_REVOKED_MESSAGE} onRetry={vi.fn()} />);
    expect(screen.getByText('chat.errorBanner.enterpriseModelRelayRevoked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /chat\.errorBanner\.retry$/ })).toBeNull();
  });

  // #14989 · unit: persisted update interruptions must name the cause before expanding details.
  // Same exit reason with ordinary exit text must keep the existing unclassified summary.
  it.each([
    { update: true, reason: 'acp-agent-exited', prefix: '' },
    { update: false, reason: 'acp-agent-exited', prefix: '' },
    { update: true, reason: 'LAZY_CREATE_FAILED', prefix: '' },
    { update: true, reason: 'REHYDRATE_FAILED', prefix: 'REHYDRATE_FAILED: ' },
  ])('shows only confirmed update cause in the main history summary ($prefix$reason)', ({ update, reason, prefix }) => {
    render(<ErrorMessageCard reason={reason} message={prefix + (update
      ? ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE : 'The agent process ended unexpectedly.')} />);
    expect(screen.getByText(update
      ? 'chat.errorBanner.acpPluginUpdateInterrupted' : 'chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(update
      ? 'chat.errorBanner.replyFailed' : 'chat.errorBanner.acpPluginUpdateInterrupted')).toBeNull();
  });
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
  it('shows friendly stream-interrupt copy plus a raw-error expander', () => {
    render(
      createElement(ErrorMessageCard, {
        message: STREAM_RAW,
        reason: UPSTREAM_STREAM_INTERRUPTED_REASON,
      }),
    );

    expect(screen.getByText('chat.errorBanner.streamInterruptedNoRetry')).toBeTruthy();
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
    ['certificate', 'Connection error.: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)', 'pi-gateway-drop', 'providerError.CERT_ERROR'],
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
    // Google #3501: the account lacks a license; a bare "sign in again" hid the admin / account choice.
    [
      'The Google account has no valid license for this product.',
      'acp-auth-required',
      'chat.subscriptionAccountError.licenseRequired',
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

// Unit: the reason mapping is also what keeps a bridge closure from being
// re-attributed to another cause. The upstream-status heuristic only applies
// when no reason copy exists, so removing the mapping flips this case to the
// upstream-status copy. Smallest failing input: a persisted row that carries
// the bridge reason together with a message the status heuristic recognises.
describe('bridge closure reason is not re-attributed', () => {
  it('keeps the reason copy instead of the upstream-status copy', () => {
    const raw = 'Claude Code stream ended during bridge turn. Turn ended — please resend. 550 status code (no body)';
    render(createElement(ErrorMessageCard, { message: raw, reason: 'bridge_stream_closed' }));
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(/chat\.errorBanner\.upstreamStatusError/)).toBeNull();
  });
});
