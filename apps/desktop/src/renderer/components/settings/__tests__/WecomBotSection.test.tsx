// @vitest-environment jsdom
// Unit: the native WeCom card through its production entry. ImBotSection.test mocks this card
// away, so collapse/expand of its body is covered only here.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { WecomBotSection, WecomBotSettings } from '../WecomBotSection';

const idleConfig = { status: { kind: 'idle' }, botId: null, ownerUserId: null };
const wecomBot = {
  getStatus: vi.fn(async (): Promise<unknown> => idleConfig),
  setConfig: vi.fn<() => Promise<unknown>>(),
  onStatusChange: vi.fn(() => () => {}),
  registrationBegin: vi.fn(async () => ({ ok: false, error: 'noop' })),
  registrationCancel: vi.fn(async () => undefined),
  onRegistrationStatus: vi.fn(() => () => {}),
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('../ImDefaultSettingsSection', () => ({ ImDefaultSettingsSection: () => null }));
vi.mock('../ImChannelSettingsCard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ImChannelSettingsCard')>()),
  useImChannelSettingsSummary: () => [null, vi.fn()],
}));
vi.mock('../ImChatSettingsSection', () => ({ ImChatSettingsCard: () => null }));
vi.mock('../ImChannelProjectRows', () => ({ ImBotDefaultsCard: () => null }));
vi.mock('../ImReplyTargetField', () => ({
  ImReplyTargetField: () => null,
  useImReplyTarget: () => ({ supported: false, companionBotId: null }),
}));

beforeEach(() => {
  wecomBot.getStatus.mockReset().mockResolvedValue(idleConfig);
  wecomBot.setConfig.mockReset();
  vi.stubGlobal('electronAPI', {
    wecomBot,
    wecomGroupNotification: { getState: vi.fn(async () => ({ configured: false, enabled: false })) },
  });
});

afterEach(() => vi.unstubAllGlobals());

it('keeps the unsaved group webhook URL and the read state across collapse and expand', async () => {
  const getState = vi.fn(async () => ({ configured: false, enabled: false }));
  vi.stubGlobal('electronAPI', { wecomBot, wecomGroupNotification: { getState } });
  const card = (expanded: boolean) => <WecomBotSection expanded={expanded} onToggle={vi.fn()} />;
  const view = await act(async () => render(card(true)));
  const field = () => screen.queryByLabelText('settings.notifications.wecomGroupLabel') as HTMLInputElement | null;
  fireEvent.change(field()!, { target: { value: 'https://example.invalid/hook' } });

  view.rerender(card(false));
  expect(field()).toBeNull();
  view.rerender(card(true));

  expect(field()!.value).toBe('https://example.invalid/hook');
  expect(getState).toHaveBeenCalledTimes(1);
});

it('defaults unconfigured WecomBotSettings to QR onboarding and lets the user toggle to manual Bot ID/Secret', async () => {
  render(<WecomBotSettings />);
  expect(await screen.findByText('settings.wecomBot.qr.begin')).toBeTruthy();

  fireEvent.click(screen.getByText('settings.wecomBot.qr.switchToManual'));
  expect(screen.getByLabelText('settings.wecomBot.botIdLabel')).toBeTruthy();
  expect(screen.getByLabelText('settings.wecomBot.secretLabel')).toBeTruthy();

  fireEvent.click(screen.getByText('settings.wecomBot.qr.switchToQr'));
  expect(screen.getByText('settings.wecomBot.qr.begin')).toBeTruthy();
});

// Unit regression for PR #15698: one typed character used to remove the manual form.
it('keeps the manual form mounted until the host confirms it saved both credentials', async () => {
  wecomBot.setConfig
    .mockResolvedValueOnce({ ...idleConfig, saveErrorStatus: { kind: 'error' } })
    .mockResolvedValueOnce({ ...idleConfig, botId: 'aib_1234567890abcd', status: { kind: 'connecting' } });
  render(<WecomBotSettings />);
  fireEvent.click(await screen.findByText('settings.wecomBot.qr.switchToManual'));
  fireEvent.change(screen.getByLabelText('settings.wecomBot.botIdLabel'), {
    target: { value: 'aib_1234567890abcd' },
  });
  fireEvent.change(screen.getByLabelText('settings.wecomBot.secretLabel'), {
    target: { value: 'test-secret' },
  });
  fireEvent.click(screen.getByText('settings.wecomBot.connect'));
  expect(wecomBot.setConfig).toHaveBeenCalledWith({ botId: 'aib_1234567890abcd', secret: 'test-secret' });
  await waitFor(() => {
    expect((screen.getByText('settings.wecomBot.connect') as HTMLButtonElement).disabled).toBe(false);
  });
  fireEvent.click(screen.getByText('settings.wecomBot.connect'));
  expect(await screen.findByText('aib_1234••••abcd')).toBeTruthy();
});

it('keeps the saved credentials card with reconnect and error details when credentials exist but connection fails', async () => {
  wecomBot.getStatus.mockResolvedValue({
    ...idleConfig,
    botId: 'aib_1234567890abcd',
    status: { kind: 'error', reason: 'network down' },
  });

  render(<WecomBotSettings />);
  expect(await screen.findByText('aib_1234••••abcd')).toBeTruthy();
  expect(screen.getByText('settings.wecomBot.saved.errorHeading')).toBeTruthy();
  expect(screen.getByText('settings.wecomBot.saved.reconnect')).toBeTruthy();
  expect(screen.getByText('settings.imBot.rows.notifications')).toBeTruthy();
});
