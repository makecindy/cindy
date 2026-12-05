// @vitest-environment jsdom
// Unit: the native WeCom card through its production entry. ImBotSection.test mocks this card
// away, so collapse/expand of its body is covered only here.
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { WecomBotSection, WecomBotSettings } from '../WecomBotSection';

const mockBotState = vi.hoisted(() => ({
  botId: '',
  setBotId: vi.fn(),
  secret: '',
  setSecret: vi.fn(),
  ownerUserId: '',
  status: { kind: 'idle' } as WecomBotTransportStatus,
  lifecycleAnnouncement: true,
  setLifecycleAnnouncement: vi.fn(),
  hasSavedCreds: false,
  validationError: null as string | null,
  isSaving: false,
  isReconnecting: false,
  isDisconnecting: false,
  canConnect: false,
  canReconnect: false,
  connect: vi.fn(),
  reconnect: vi.fn(),
  disconnect: vi.fn(),
}));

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
vi.mock('@/hooks/useWecomBot', () => ({
  useWecomBot: () => mockBotState,
}));

beforeEach(() => {
  mockBotState.botId = '';
  mockBotState.ownerUserId = '';
  mockBotState.status = { kind: 'idle' };
  mockBotState.hasSavedCreds = false;
  mockBotState.isReconnecting = false;
  mockBotState.reconnect.mockReset();
});

it('keeps the unsaved group webhook URL and the read state across collapse and expand', () => {
  const getState = vi.fn(async () => ({ configured: false, enabled: false }));
  vi.stubGlobal('electronAPI', { wecomGroupNotification: { getState } });
  const card = (expanded: boolean) => <WecomBotSection expanded={expanded} onToggle={vi.fn()} />;
  const view = render(card(true));
  const field = () => screen.queryByLabelText('settings.notifications.wecomGroupLabel') as HTMLInputElement | null;
  fireEvent.change(field()!, { target: { value: 'https://example.invalid/hook' } });

  view.rerender(card(false));
  expect(field()).toBeNull();
  view.rerender(card(true));

  expect(field()!.value).toBe('https://example.invalid/hook');
  expect(getState).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

it('defaults unconfigured WecomBotSettings to QR onboarding and lets the user toggle to manual Bot ID/Secret', () => {
  vi.stubGlobal('electronAPI', {
    wecomBot: {
      registrationBegin: vi.fn(async () => ({ ok: false, error: 'noop' })),
      registrationCancel: vi.fn(async () => undefined),
      onRegistrationStatus: vi.fn(() => () => {}),
    },
    wecomGroupNotification: { getState: vi.fn(async () => ({ configured: false, enabled: false })) },
  });

  render(<WecomBotSettings />);
  expect(screen.getByText('settings.wecomBot.qr.begin')).toBeTruthy();

  fireEvent.click(screen.getByText('settings.wecomBot.qr.switchToManual'));
  expect(screen.getByLabelText('settings.wecomBot.botIdLabel')).toBeTruthy();
  expect(screen.getByLabelText('settings.wecomBot.secretLabel')).toBeTruthy();

  fireEvent.click(screen.getByText('settings.wecomBot.qr.switchToQr'));
  expect(screen.getByText('settings.wecomBot.qr.begin')).toBeTruthy();
  vi.unstubAllGlobals();
});

it('keeps the saved credentials card with reconnect and error details when credentials exist but connection fails', () => {
  mockBotState.botId = 'aib_1234567890abcd';
  mockBotState.hasSavedCreds = true;
  mockBotState.status = { kind: 'error', reason: 'network down' };
  vi.stubGlobal('electronAPI', {
    wecomGroupNotification: { getState: vi.fn(async () => ({ configured: false, enabled: false })) },
  });

  render(<WecomBotSettings />);
  expect(screen.getByText('aib_1234••••abcd')).toBeTruthy();
  expect(screen.getByText('settings.wecomBot.saved.errorHeading')).toBeTruthy();
  expect(screen.getByText('settings.wecomBot.saved.reconnect')).toBeTruthy();
  expect(screen.getByText('settings.imBot.rows.notifications')).toBeTruthy();
  vi.unstubAllGlobals();
});
