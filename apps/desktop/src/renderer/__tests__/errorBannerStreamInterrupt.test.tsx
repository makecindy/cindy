// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

const { useCodexRuntimeRouteMock, tMock } = vi.hoisted(() => ({
  useCodexRuntimeRouteMock: vi.fn(),
  tMock: vi.fn((key: string) => key),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: tMock, i18n: { exists: (key: string) => key.startsWith('chat.remoteError.MCP_APPROVAL_AUTO_BLOCKED'), language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: useCodexRuntimeRouteMock,
}));

vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  isCodexSessionExpiredError: () => false,
  useCodexSessionExpiredPrompt: () => vi.fn(),
}));

import { ErrorBanner } from '@/components/chat/ErrorBanner';
import { ErrorMessageCard } from '@/components/chat/ErrorMessageCard';
import { classifyCodexError } from '../../../../../packages/maker-core/src/agents/codex/translator.js';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';

const STREAM_RAW =
  'OpenAI API error (500): {"message":"litellm.APIError: Response API in-stream error","type":null,"param":null,"code":"500"}';
const CLAUDE_STREAM_RAW = 'API Error: Server error mid-response. The response above may be incomplete.';

beforeEach(() => {
  useCodexRuntimeRouteMock.mockReturnValue({ authInjection: 'env-key' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MCP fixed cause guidance', () => {
  it.each([
    ['User instructions changed; retry against the current request.', 'INSTRUCTIONS_CHANGED'],
    ['Plugin or task Auto authorization is no longer active.', 'AUTHORIZATION_INACTIVE'],
    ['Command review needs concrete command text.', 'MISSING_EVIDENCE'],
    ['Unrecognized reviewer text api_key=private-test-value', null],
  ])('shows %s in live and history', (cause, suffix) => {
    const error = `[MCP_APPROVAL_AUTO_BLOCKED] Automatic approval review blocked this tool call. No user rejection was received. ${cause}`;
    const key = `chat.remoteError.MCP_APPROVAL_AUTO_BLOCKED${suffix ? `_${suffix}` : ''}`;
    const onRetry = vi.fn();
    for (const surface of ['live', 'history']) {
      const view = render(surface === 'live'
        ? <ErrorBanner error={error} onRetry={onRetry} agentKind="codex" />
        : <ErrorMessageCard message={error} />);
      expect(screen.getByText(key)).toBeTruthy();
      expect(screen.queryByText(/private-test-value/)).toBeNull();
      expect(screen.queryByText(error)).toBeNull();
      fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
      expect(screen.queryByText(/private-test-value/)).toBeNull();
      if (suffix) expect(screen.getByText(error)).toBeTruthy();
      expect(onRetry).not.toHaveBeenCalled();
      view.unmount();
    }
  });
});

describe('Pi extension disk diagnostics', () => {
  it.each(['502.00 MiB', '503.60 MiB', '504.99 GiB', '529.00 GiB'])('keeps %s out of the failure summary', (size) => {
    const error = 'LAZY_CREATE_FAILED: pi process exited (code=1, signal=null)\nPi startup stderr:\n'
      + 'Failed to load extension: EDQUOT: unknown error, write\n'
      + `- free space on that volume: ${size}\n- write probe: ok`;
    const onRetry = vi.fn();
    for (const surface of ['live', 'history']) {
      const view = render(surface === 'live'
        ? <ErrorBanner error={error} agentKind="pi" inputNotDispatched retryText="hello" onRetry={onRetry} />
        : <ErrorMessageCard message={error} onRetry={onRetry} />);
      expect(screen.getByText(surface === 'live' ? 'chat.errorBanner.messageNotSent' : 'chat.errorBanner.replyFailed')).toBeTruthy();
      fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
      expect(screen.getByText(/free space on that volume/).textContent).toContain(size);
      expect(onRetry).not.toHaveBeenCalled();
      view.unmount();
    }
  });
});

describe('ErrorBanner — LiteLLM 流中断', () => {
  it('Claude Code 终态断流错误显示供应商提示与重试，遗留错误卡显示不可重试文案并保留原文', () => {
    const onRetry = vi.fn();
    const view = render(
      <ErrorBanner
        error={CLAUDE_STREAM_RAW}
        retryText="retry-token"
        onRetry={onRetry}
        agentKind="cc"
        providerId="anthropic"
      />,
    );

    expect(screen.getByText('chat.errorBanner.streamInterruptedWithProvider')).toBeTruthy();
    expect(tMock).toHaveBeenCalledWith('chat.errorBanner.streamInterruptedWithProvider', { provider: 'Anthropic' });
    fireEvent.click(screen.getByTitle('chat.errorBanner.retryTitle'));
    expect(onRetry).toHaveBeenCalledWith('retry-token');
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(CLAUDE_STREAM_RAW)).toBeTruthy();
    view.unmount();

    render(<ErrorMessageCard message={CLAUDE_STREAM_RAW} providerId="anthropic" />);

    expect(screen.getByText('chat.errorBanner.streamInterruptedNoRetryWithProvider')).toBeTruthy();
    expect(tMock).toHaveBeenCalledWith('chat.errorBanner.streamInterruptedNoRetryWithProvider', { provider: 'Anthropic' });
    expect(screen.queryByRole('button', { name: /chat\.errorBanner\.retry$/ })).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(CLAUDE_STREAM_RAW)).toBeTruthy();
  });

  it('有 retryText 时用人话、保留 Retry、展开仍是未改写原文', () => {
    const onRetry = vi.fn();

    render(
      createElement(ErrorBanner, {
        error: STREAM_RAW,
        errorReason: UPSTREAM_STREAM_INTERRUPTED_REASON,
        retryText: 'retry-token',
        onRetry,
        agentKind: 'pi',
      }),
    );

    expect(screen.getByText('chat.errorBanner.streamInterrupted')).toBeTruthy();
    expect(screen.queryByText(STREAM_RAW)).toBeNull();

    fireEvent.click(screen.getByTitle('chat.errorBanner.retryTitle'));
    expect(onRetry).toHaveBeenCalledWith('retry-token');

    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(STREAM_RAW)).toBeTruthy();
  });

  it('没有 retryText 时用人话且不显示 Retry', () => {
    render(
      createElement(ErrorBanner, {
        error: STREAM_RAW,
        onRetry: vi.fn(),
        agentKind: 'pi',
      }),
    );

    expect(screen.getByText('chat.errorBanner.streamInterruptedNoRetry')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
  });

  it('Codex 提前闭流展示 streamInterrupted、保留重试与可读历史恢复，且不劫持 Reconnecting 进度', () => {
    const streamClosed = 'stream disconnected before completion: stream closed before response.completed';
    const onRetry = vi.fn();
    const onForkStripEncrypted = vi.fn();

    const view = render(
      createElement(ErrorBanner, {
        error: streamClosed,
        retryText: 'retry-token',
        onRetry,
        onForkStripEncrypted,
        agentKind: 'codex',
      }),
    );

    expect(screen.getByText('chat.errorBanner.streamInterrupted')).toBeTruthy();
    expect(screen.getByText('chat.errorBanner.readableHistoryRecoveryDescription')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'chat.errorBanner.readableHistoryRecovery' })).toBeTruthy();
    expect(screen.getByTestId('notice-explain-trigger')).toBeTruthy();
    view.unmount();

    const card = render(createElement(ErrorMessageCard, { message: streamClosed, onRetry }));
    expect(screen.getByText('chat.errorBanner.streamInterrupted')).toBeTruthy();
    expect(screen.getByRole('button', { name: /chat\.errorBanner\.retry$/ })).toBeTruthy();
    card.unmount();

    render(
      createElement(ErrorBanner, {
        error: `Reconnecting... 1/5 (${streamClosed})`,
        isRecoverable: true,
        onRetry,
        agentKind: 'codex',
      }),
    );
    expect(screen.getByText('chat.errorBanner.networkReconnecting')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.streamInterruptedNoRetry')).toBeNull();
  });

  it('Codex 流内终态失败展示 streamInterrupted 与重试，并保留原始错误详情', () => {
    const inStreamFailed = 'The request failed during streaming.';
    const onRetry = vi.fn();

    const view = render(
      createElement(ErrorBanner, {
        error: inStreamFailed,
        retryText: 'retry-token',
        onRetry,
        agentKind: 'codex',
      }),
    );

    expect(screen.getByText('chat.errorBanner.streamInterrupted')).toBeTruthy();
    expect(screen.queryByText(inStreamFailed)).toBeNull();
    expect(screen.getByTestId('notice-explain-trigger')).toBeTruthy();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(inStreamFailed)).toBeTruthy();
    view.unmount();

    const card = render(createElement(ErrorMessageCard, { message: inStreamFailed, onRetry }));
    expect(screen.getByText('chat.errorBanner.streamInterrupted')).toBeTruthy();
    expect(screen.getByRole('button', { name: /chat\.errorBanner\.retry$/ })).toBeTruthy();
    card.unmount();
  });

  it.each([
    'stream disconnected before completion: stream closed before response.completed',
    'The request failed during streaming.',
  ])('renders the status-bearing Codex terminal error as a network failure: %s', rawMessage => {
    const { message, errorStatus, reason } = classifyCodexError({
      message: rawMessage,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
    });
    expect(errorStatus).toBe(502);
    expect(reason).toBeUndefined();
    expect(message).toBe(`${rawMessage} (HTTP 502)`);
    render(createElement(ErrorBanner, {
      error: message,
      retryText: 'retry-token',
      onRetry: vi.fn(),
      agentKind: 'codex',
    }));

    expect(screen.getByText('chat.errorBanner.networkUnreachable')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.streamInterrupted')).toBeNull();
  });
});

describe('runtime-selection-cancelled 本地化', () => {
  const fallback =
    'Deferred model switch was cancelled because safe context rebuild is unsupported. The previous model remains active.';
  const reason = 'runtime-selection-cancelled';
  const key = 'newChat.chatInput.switchFailed';

  it('live ErrorBanner uses the stable localized reason instead of the English fallback', () => {
    render(
      createElement(ErrorBanner, {
        error: fallback,
        errorReason: reason,
        onRetry: vi.fn(),
        agentKind: 'pi',
      }),
    );

    expect(screen.getByText(key)).toBeTruthy();
    expect(screen.queryByText(fallback)).toBeNull();
  });

  it('persisted ErrorMessageCard uses the same localized reason instead of the English fallback', () => {
    render(createElement(ErrorMessageCard, { message: fallback, reason }));

    expect(screen.getByText(key)).toBeTruthy();
    expect(screen.queryByText(fallback)).toBeNull();
  });
});

describe('ErrorBanner — Codex oversized history', () => {
  it('hides Retry locally and does not show a strip-fork button', () => {
    render(
      createElement(ErrorBanner, {
        error: 'oversized',
        errorReason: 'codex_history_oversized',
        retryText: 'retry-token',
        onRetry: vi.fn(),
        onForkStripEncrypted: vi.fn(),
        agentKind: 'codex',
      }),
    );
    expect(screen.getByText('logic.errors.codexHistoryOversized')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.forkStripOversizedHistoryTitle')).toBeNull();
  });

  it('hides Retry on SSH sessions and does not offer a local strip-fork', () => {
    render(
      createElement(ErrorBanner, {
        error: 'oversized',
        errorReason: 'codex_history_oversized',
        retryText: 'retry-token',
        onRetry: vi.fn(),
        onForkStripEncrypted: vi.fn(),
        agentKind: 'codex',
        remoteHostId: 'ssh-1',
      }),
    );
    expect(screen.getByText('logic.errors.codexHistoryOversizedRemote')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.forkStripOversizedHistoryTitle')).toBeNull();
  });

  it('hides Retry on device-link and does not show a strip-fork button', () => {
    render(
      createElement(ErrorBanner, {
        error: 'oversized',
        errorReason: 'codex_history_oversized',
        retryText: 'retry-token',
        onRetry: vi.fn(),
        onForkStripEncrypted: vi.fn(),
        agentKind: 'codex',
        deviceLinkDeviceId: 'device-1',
      }),
    );
    expect(screen.getByText('logic.errors.codexHistoryOversized')).toBeTruthy();
    expect(screen.queryByText('logic.errors.codexHistoryOversizedRemote')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.forkStripOversizedHistoryTitle')).toBeNull();
  });
});

const XAI_REJECTED_RAW = `OpenAI API error (400): ${JSON.stringify({
  message: `litellm.BadRequestError: XaiException - ${JSON.stringify({
    error: { message: 'Upstream rejected the request!', type: 'invalid_request_error' },
  })}`,
  type: null,
  param: null,
  code: '400',
})}`;


describe('ErrorBanner — LiteLLM 外壳拆封', () => {
  it('展示上游内层原文，协议外壳可展开', () => {
    render(
      createElement(ErrorBanner, {
        error: XAI_REJECTED_RAW,
        retryText: 'retry-token',
        onRetry: vi.fn(),
        agentKind: 'pi',
      }),
    );

    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(XAI_REJECTED_RAW)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(XAI_REJECTED_RAW)).toBeTruthy();
  });
});
