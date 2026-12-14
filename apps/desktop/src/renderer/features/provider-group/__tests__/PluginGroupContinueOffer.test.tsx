// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { pluginGroupContinueErrorId, usePluginGroupContinueOffer } from '../PluginGroupContinueOffer';
import { ErrorTailErrorBanner } from '@/components/chat/InterruptedTurnBanner';
import { ErrorBanner } from '@/components/chat/ErrorBanner';
import { i18n } from '@/i18n';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: 'env-key' }),
}));

function ErrorTail({ onContinue }: { onContinue(): Promise<void> }) {
  const providerGroupSwitch = usePluginGroupContinueOffer({ sessionId: 's', errorId: 'e', onContinue });
  return <ErrorTailErrorBanner errorText="The subscription account requires sign-in." errorReason="acp-auth-required"
    agentKind="acp" onContinue={onContinue} onDismiss={() => {}} providerGroupSwitch={providerGroupSwitch} />;
}

afterEach(() => {
  cleanup();
  delete (window as { electronAPI?: unknown }).electronAPI;
});

it('offers a single explicit switch and continues only after the server accepts it', async () => {
  const memberKey = 'device:mini:acp-plugin:_root__example:ag';
  const command = vi.fn(async (request: { action: string }) => request.action === 'rebalance-suggestion'
    ? { kind: 'plugin-switch', memberKey, label: 'Mini' } : { ok: true });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { providerGroup: { command } } });
  const onContinue = vi.fn(async () => {});
  render(<ErrorTail onContinue={onContinue} />);
  const button = await screen.findByRole('button', { name: i18n.t('providerGroup.pluginSwitchContinue', { label: 'Mini' }) });
  const retry = screen.getByRole('button', { name: i18n.t('chat.errorBanner.retry') });
  const details = screen.getByRole('button', { name: i18n.t('chat.errorBanner.networkShowRaw') });
  expect(button.parentElement).toBe(retry.parentElement);
  expect(button.parentElement).toBe(details.parentElement);
  expect(button.getAttribute('title')).toBe(i18n.t('providerGroup.pluginSwitchContinue', { label: 'Mini' }));
  expect(onContinue).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledTimes(1);
  fireEvent.click(button);
  await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  expect(command).toHaveBeenLastCalledWith({ action: 'rebalance-decision', sessionId: 's', memberKey, remember: false });
});

it('does not show an automatic cross-computer offer if no eligible member has been found', async () => {
  const command = vi.fn(async () => null);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { providerGroup: { command } } });
  const onContinue = vi.fn(async () => {});
  render(<ErrorTail onContinue={onContinue} />);
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('button', { name: i18n.t('chat.errorBanner.retry') })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Mini/ })).toBeNull();
  expect(onContinue).not.toHaveBeenCalled();
});

it('leaves normal recovery actions available when the switch is rejected', async () => {
  const command = vi.fn(async (request: { action: string }) => request.action === 'rebalance-suggestion'
    ? { kind: 'plugin-switch', memberKey: 'device:mini:acp-plugin:example:ag', label: 'Mini' } : { ok: false });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { providerGroup: { command } } });
  const onContinue = vi.fn(async () => {});
  render(<ErrorTail onContinue={onContinue} />);
  const button = await screen.findByRole('button', { name: i18n.t('providerGroup.pluginSwitchContinue', { label: 'Mini' }) });
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByRole('button', { name: button.textContent ?? '' })).toBeNull());
  expect(onContinue).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.errorBanner.retry') }));
  expect(onContinue).toHaveBeenCalledOnce();
});

it('offers an explicit switch on the stopped live error as soon as its persisted error matches, without resending the original prompt', async () => {
  const memberKey = 'device:mini:acp-plugin:example:ag';
  const command = vi.fn(async (request: { action: string }) => request.action === 'rebalance-suggestion'
    ? { kind: 'plugin-switch', memberKey, label: 'Mini' } : { ok: true });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { providerGroup: { command } } });
  const retry = vi.fn();
  const continueTask = vi.fn(async () => {});
  function LiveError({ liveErrorId, liveStopped }: { liveErrorId: string; liveStopped: boolean }) {
    const errorId = pluginGroupContinueErrorId({
      pluginEngineTask: true, tailErrorId: 'persisted', tailInterrupted: false,
      showTail: false, liveErrorId, liveStopped,
    });
    const providerGroupSwitch = usePluginGroupContinueOffer({ sessionId: 's', errorId, onContinue: continueTask });
    return <ErrorBanner error="You have exhausted your quota" errorReason="acp-usage-limit"
      agentKind="acp" retryText="original prompt" onRetry={retry} providerGroupSwitch={providerGroupSwitch}
      usageLimitWait={{ resumeAt: Date.now() + 3600000 }} onCancelUsageLimitWait={() => {}} />;
  }
  const view = render(<LiveError liveErrorId="other" liveStopped />);
  expect(command).not.toHaveBeenCalled();
  view.rerender(<LiveError liveErrorId="persisted" liveStopped={false} />);
  expect(command).not.toHaveBeenCalled();
  view.rerender(<LiveError liveErrorId="persisted" liveStopped />);
  const button = await screen.findByRole('button', { name: i18n.t('providerGroup.pluginSwitchContinue', { label: 'Mini' }) });
  expect(continueTask).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(continueTask).toHaveBeenCalledOnce());
  expect(retry).not.toHaveBeenCalled();
  expect(command).toHaveBeenLastCalledWith({ action: 'rebalance-decision', sessionId: 's', memberKey, remember: false });
});
