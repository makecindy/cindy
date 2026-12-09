// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PluginGroupContinueOffer } from '../PluginGroupContinueOffer';
import { i18n } from '@/i18n';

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
  render(<PluginGroupContinueOffer sessionId="s" errorId="e" onContinue={onContinue} />);
  const button = await screen.findByRole('button', { name: i18n.t('providerGroup.pluginSwitchContinue', { label: 'Mini' }) });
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
  render(<PluginGroupContinueOffer sessionId="s" errorId="e" onContinue={onContinue} />);
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('button')).toBeNull();
  expect(onContinue).not.toHaveBeenCalled();
});
