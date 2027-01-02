// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatUnavailableModelGroup } from '@cindy/maker-shared/error-redaction';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(), confirmThree: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ErrorBanner } from '../ErrorBanner';

const held = (reasons: Parameters<typeof formatUnavailableModelGroup>[1]) => `[MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('', reasons)}`;
const show = (error: string, onUseReservedQuota?: () => Promise<void>) => {
  const onRetry = vi.fn();
  render(
    <MemoryRouter>
      <ErrorBanner error={error} agentKind="cc" providerId="anthropic" inputNotDispatched retryText="hello"
        onRetry={onRetry} onCancel={() => {}} onUseReservedQuota={onUseReservedQuota} />
    </MemoryRouter>,
  );
  return onRetry;
};
const button = () => screen.queryByRole('button', { name: 'subscriptionAccounts.reserve.use' });

afterEach(cleanup);

describe('error card when only reserved quota is left', () => {
  it.each(['belowReserve', 'quotaUnreadable'] as const)('sends the message again only after the reserve was opened (%s)', async reason => {
    let open!: () => void;
    const use = vi.fn(() => new Promise<void>(resolve => { open = resolve; }));
    const onRetry = show(held([reason]), use);
    fireEvent.click(button()!);
    expect(use).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    open();
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
  });

  it('does not send when the reserve could not be opened', async () => {
    const use = vi.fn(async () => { throw new Error('offline'); });
    const onRetry = show(held(['belowReserve']), use);
    fireEvent.click(button()!);
    await waitFor(() => expect(use).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('is not offered to people without the account, or for other errors', () => {
    show(held(['belowReserve']));
    expect(button()).toBeNull();
    cleanup();
    show(held(['paused']), async () => {});
    expect(button()).toBeNull();
  });
});
