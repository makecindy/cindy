// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({ useCodexRuntimeRoute: () => ({ authInjection: 'env-key' }) }));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({ isCodexSessionExpiredError: () => false, useCodexSessionExpiredPrompt: () => vi.fn() }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [], refetch: vi.fn() }) }));
vi.mock('@/hooks/useCodexAuth', () => ({ useCodexAuth: () => ({ state: { kind: 'disconnected' } }), isChatGptConnectionConnected: () => false }));

import { ErrorBanner } from '../ErrorBanner';
import { ErrorTailErrorBanner } from '../InterruptedTurnBanner';

afterEach(cleanup);

async function makeI18n(lng: 'zh-CN' | 'en' = 'zh-CN') {
  const i18n = createInstance();
  await i18n.init({ lng, resources: { 'zh-CN': { translation: zhCN }, en: { translation: en } } });
  return i18n;
}

describe('companion 413 request_too_large ErrorBanner recovery action', () => {
  it.each([
    'Upstream rejected this request as too large.',
    'Request body too large',
    'Payload Too Large',
    'Failed to buffer the request body: length limit exceeded',
    'request body too large: >73166403 bytes exceeds proxy limit of 33554432 bytes',
    'request body too large: 73170662 bytes exceeds proxy limit of 33554432 bytes',
    '413 {"error":{"type":"request_too_large","message":"request body exceeds limit"}}',
    '413 {"error":{"type":"proxy_error","reason":"request_body_too_large","message":"request body too large: 40000000 bytes exceeds proxy limit of 33554432 bytes"}}',
    '413 {"error":{"type":"proxy_error","reason":"recovered_body_too_large","message":"request body too large: 40000000 bytes exceeds proxy limit of 33554432 bytes"}}',
    '413 {"error":{"type":"proxy_error","reason":"attachment_recovery_unavailable","message":"request body too large: 40000000 bytes exceeds proxy limit of 33554432 bytes"}}',
    'PI_REQUEST_BODY_RECOVERY_EXHAUSTED: Error: Pi cannot compact the request rejected with a body size limit',
  ])('offers compact-and-recover on live and tail errors: %s', async error => {
    const i18n = await makeI18n('zh-CN');
    const onRetry = vi.fn();
    const onCompactAndRecover = vi.fn(async () => undefined);

    const { rerender } = render(
      <MemoryRouter>
        <I18nextProvider i18n={i18n}>
          <ErrorBanner
            error={error}
            agentKind="pi"
            sessionSource="bot"
            retryText="continue"
            onRetry={onRetry}
            onCompactAndRecover={onCompactAndRecover}
          />
        </I18nextProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText(zhCN.chat.errorBanner.companionRequestTooLarge)).toBeTruthy();
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.compactAndRecoverCompanion }));
    await waitFor(() => expect(onCompactAndRecover).toHaveBeenCalledTimes(1));
    expect(onRetry).not.toHaveBeenCalled();

    rerender(
      <MemoryRouter>
        <I18nextProvider i18n={i18n}>
          <ErrorTailErrorBanner
            errorText={error}
            agentKind="pi"
            sessionSource="bot"
            onContinue={onRetry}
            onDismiss={vi.fn()}
            onCompactAndRecover={onCompactAndRecover}
          />
        </I18nextProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText(zhCN.chat.errorBanner.companionRequestTooLarge)).toBeTruthy();
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: zhCN.chat.errorBanner.compactAndRecoverCompanion }));
    await waitFor(() => expect(onCompactAndRecover).toHaveBeenCalledTimes(2));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('shows post-recovery still-too-large guidance without generic retry', async () => {
    const i18n = await makeI18n('zh-CN');
    const error = '413 {"error":{"type":"request_too_large","message":"Request text exceeds the local 32 MiB request budget after image recovery."}}';

    render(
      <MemoryRouter>
        <I18nextProvider i18n={i18n}>
          <ErrorBanner
            error={error}
            agentKind="pi"
            sessionSource="bot"
            retryText="continue"
            onRetry={vi.fn()}
            onCompactAndRecover={vi.fn()}
          />
        </I18nextProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText(zhCN.chat.errorBanner.requestStillTooLarge)).toBeTruthy();
    expect(screen.queryByTitle(zhCN.chat.errorBanner.retryTitle)).toBeNull();
  });

  it('does not offer companion compact recovery for unrelated 413 or non-companion/remote sessions', async () => {
    const i18n = await makeI18n('zh-CN');
    const onCompactAndRecover = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <I18nextProvider i18n={i18n}>
          <ErrorBanner
            error="upload failed: HTTP 413 request_too_large"
            agentKind="pi"
            sessionSource="bot"
            onRetry={vi.fn()}
            onCompactAndRecover={onCompactAndRecover}
          />
        </I18nextProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: zhCN.chat.errorBanner.compactAndRecoverCompanion })).toBeNull();

    rerender(
      <MemoryRouter>
        <I18nextProvider i18n={i18n}>
          <ErrorBanner
            error='413 {"error":{"type":"request_too_large"}}'
            agentKind="pi"
            sessionSource="desktop"
            onRetry={vi.fn()}
            onCompactAndRecover={onCompactAndRecover}
          />
        </I18nextProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: zhCN.chat.errorBanner.compactAndRecoverCompanion })).toBeNull();

    rerender(
      <MemoryRouter>
        <I18nextProvider i18n={i18n}>
          <ErrorBanner
            error='413 {"error":{"type":"request_too_large"}}'
            agentKind="pi"
            sessionSource="bot"
            agentDeviceId="remote-device"
            onRetry={vi.fn()}
            onCompactAndRecover={onCompactAndRecover}
          />
        </I18nextProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: zhCN.chat.errorBanner.compactAndRecoverCompanion })).toBeNull();
    rerender(
      <MemoryRouter>
        <I18nextProvider i18n={i18n}>
          <ErrorBanner
            error='507 {"error":{"type":"proxy_error","reason":"attachment_recovery_storage_exhausted","message":"Not enough free disk space"}}'
            agentKind="pi"
            sessionSource="bot"
            onRetry={vi.fn()}
            onCompactAndRecover={onCompactAndRecover}
          />
        </I18nextProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: zhCN.chat.errorBanner.compactAndRecoverCompanion })).toBeNull();
    expect(onCompactAndRecover).not.toHaveBeenCalled();
  });
});

describe('Codex remote compact proxy limit', () => {
  const budgetMessage = 'Request text exceeds the local 32 MiB request budget after image recovery.';
  it.each([
    ['zh-CN', '>258724529', '44040192', undefined],
    ['en', '322142586', '44040192', undefined],
    ['zh-CN', '>33554432', '33554432', budgetMessage],
    ['en', '>33554432', '33554432', JSON.stringify({ error: { type: 'request_too_large', message: budgetMessage } })],
  ] as const)(
    'offers continuation instead of replay on live and persisted failures in %s for %s', async (language, observed, limit, body) => {
      const i18n = await makeI18n(language);
      const error = 'Error running remote compact task: unexpected status 413 Payload Too Large: ' +
        (body ?? `request body too large: ${observed} bytes exceeds proxy limit of ${limit} bytes`);
      const onRetry = vi.fn();
      const onContinue = vi.fn(async () => undefined);
      const { rerender } = render(
        <MemoryRouter><I18nextProvider i18n={i18n}>
          <ErrorBanner error={error} agentKind="codex" sessionSource="desktop"
            retryText="repeat action" onRetry={onRetry} onContinueAfterError={onContinue} />
        </I18nextProvider></MemoryRouter>,
      );
      const check = () => {
        expect(screen.getByText(text => text.includes(observed) && text.replace(observed, '').includes(limit))).toBeTruthy();
        expect(screen.queryByTitle(i18n.t('chat.errorBanner.retryTitle'))).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.interruptedBanner.continueAction') }));
      };
      check();
      await waitFor(() => expect(onContinue).toHaveBeenCalledOnce());
      rerender(
        <MemoryRouter><I18nextProvider i18n={i18n}>
          <ErrorTailErrorBanner errorText={error} agentKind="codex" sessionSource="desktop"
            onContinue={onContinue} onDismiss={vi.fn()} />
        </I18nextProvider></MemoryRouter>,
      );
      check();
      await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(2));
      expect(onRetry).not.toHaveBeenCalled();
    },
  );
});
