// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WechatBotSection } from '../WechatBotSection';
import { SETTINGS_SEARCH_ENTRIES } from '../settingsSearchCatalog';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  authorize: vi.fn(),
  cancelAuthorization: vi.fn(),
  unbind: vi.fn(),
  chooseWorkingDirectory: vi.fn(),
  resetWorkingDirectory: vi.fn(),
  setSyncDesktopReplies: vi.fn(),
  setLongTaskProcessingNotice: vi.fn(),
  setCompanion: vi.fn(),
  syncDesktopReplies: false as boolean | undefined,
  longTaskProcessingNotice: true as boolean | undefined,
  companionBotId: undefined as string | undefined,
  state: {
    phase: 'disconnected',
    bound: false,
    queuedTasks: 0,
  } as WechatBotState,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('@/hooks/useWechatBot', () => ({
  useWechatBot: () => ({
    state: mocks.state,
    channelSettings: {
      version: 1,
      workingDir: null,
      workingDirAvailable: true,
      companionBotId: mocks.companionBotId,
      syncDesktopReplies: mocks.syncDesktopReplies,
      longTaskProcessingNotice: mocks.longTaskProcessingNotice,
    },
    isAuthorizing: false,
    isUnbinding: false,
    isUpdatingWorkingDir: false,
    authorize: mocks.authorize,
    cancelAuthorization: mocks.cancelAuthorization,
    unbind: mocks.unbind,
    chooseWorkingDirectory: mocks.chooseWorkingDirectory,
    resetWorkingDirectory: mocks.resetWorkingDirectory,
    setSyncDesktopReplies: mocks.setSyncDesktopReplies,
    isUpdatingSyncDesktopReplies: false,
    setLongTaskProcessingNotice: mocks.setLongTaskProcessingNotice,
    isUpdatingLongTaskProcessingNotice: false,
    setCompanion: mocks.setCompanion,
    isUpdatingCompanion: false,
  }),
}));

vi.mock('../ImDefaultSettingsSection', () => ({
  ImDefaultSettingsSection: () => <div data-testid="defaults" />,
}));

vi.mock('../ImChannelSettingsCard', async (importOriginal) => ({
  ...await importOriginal<typeof import('../ImChannelSettingsCard')>(),
  useImChannelSettingsSummary: () => [null, vi.fn()],
}));

vi.mock('../ImChannelProjectRows', () => ({
  ImChannelProjectRows: () => null,
  usePersonalChannelProject: () => ({ state: null }),
}));

vi.mock('../ImReplyTargetField', () => ({
  ImReplyTargetField: () => null,
}));

const searchTarget = SETTINGS_SEARCH_ENTRIES.find((entry) => entry.id === 'imBot.wechat')!.targetId;

describe('WechatBotSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state = {
      phase: 'disconnected',
      bound: false,
      queuedTasks: 0,
    };
    mocks.confirm.mockResolvedValue(true);
    mocks.authorize.mockResolvedValue(true);
    mocks.unbind.mockResolvedValue(true);
    mocks.companionBotId = undefined;
    mocks.syncDesktopReplies = false;
    mocks.longTaskProcessingNotice = true;
    mocks.setCompanion.mockResolvedValue(true);
    mocks.setSyncDesktopReplies.mockResolvedValue(true);
    mocks.setLongTaskProcessingNotice.mockResolvedValue(true);
  });

  it('adopts an already connected WeChat account without reauthorizing it', async () => {
    mocks.state = { phase: 'connected', bound: true, queuedTasks: 0 };
    render(<WechatBotSection expanded onToggle={vi.fn()} companion={{ id: 'bot-cindy', name: 'Cindy' }} />);
    expect(screen.queryByTestId('defaults')).toBeNull();
    expect(document.getElementById(`${searchTarget}-trigger`)).toBeNull();
    expect(screen.getByRole('region').getAttribute('id')).toBe('companion-im-wechat-panel');
    fireEvent.click(screen.getByRole('button', { name: 'settings.wechatBot.companion.useExisting' }));
    await waitFor(() => expect(mocks.setCompanion).toHaveBeenCalledWith('bot-cindy'));
    expect(mocks.authorize).not.toHaveBeenCalled();
    expect(mocks.unbind).not.toHaveBeenCalled();
  });

  it("for a teammate on another computer keeps assignment and unbind here but sends authorization to that computer", () => {
    mocks.state = { phase: 'connected', bound: true, queuedTasks: 0 };
    mocks.companionBotId = 'bot-cindy';
    const { rerender } = render(<WechatBotSection expanded onToggle={vi.fn()} companion={{ id: 'bot-cindy', name: 'Cindy' }}
      host={{ name: 'Studio', api: {} as never }} />);
    expect(screen.queryByRole('button', { name: 'settings.wechatBot.actions.rebind' })).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.wechatBot.actions.unbind' })).toBeTruthy();
    mocks.state = { phase: 'disconnected', bound: false, queuedTasks: 0 };
    rerender(<WechatBotSection expanded onToggle={vi.fn()} companion={{ id: 'bot-cindy', name: 'Cindy' }}
      host={{ name: 'Studio', api: {} as never }} />);
    expect(screen.queryByRole('button', { name: 'settings.wechatBot.actions.connect' })).toBeNull();
    expect(screen.getByText('bots.remoteSettings.finishOnHost')).toBeTruthy();
  });

  it('does not expose authorization or unbind controls for another teammate', () => {
    mocks.state = { phase: 'connected', bound: true, queuedTasks: 0 };
    mocks.companionBotId = 'bot-other';
    render(<WechatBotSection expanded onToggle={vi.fn()} companion={{ id: 'bot-cindy', name: 'Cindy' }} />);
    expect(screen.getByText('settings.wechatBot.companion.other')).toBeTruthy();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button').getAttribute('aria-controls')).toBe('companion-im-wechat-panel');
  });

  it('does not open authorization if assigning the teammate fails', async () => {
    mocks.setCompanion.mockResolvedValue(false);
    render(<WechatBotSection expanded onToggle={vi.fn()} companion={{ id: 'bot-cindy', name: 'Cindy' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.wechatBot.actions.connect' }));
    await waitFor(() => expect(mocks.setCompanion).toHaveBeenCalledWith('bot-cindy'));
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it('preserves the personal search target and explains authorization before starting it', async () => {
    const onToggle = vi.fn();
    render(<WechatBotSection expanded onToggle={onToggle} />);
    const trigger = document.getElementById(`${searchTarget}-trigger`);
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute('aria-controls')).toBe(`${searchTarget}-panel`);
    expect(document.getElementById(`${searchTarget}-panel`)?.getAttribute('role')).toBe('region');
    fireEvent.click(trigger!);
    expect(onToggle).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: 'settings.wechatBot.actions.connect' }));

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]?.[0]).toMatchObject({
      title: 'settings.wechatBot.authorization.title',
      confirmText: 'settings.wechatBot.authorization.confirm',
      autoFocusConfirm: true,
    });
    expect(mocks.authorize).toHaveBeenCalledTimes(1);
  });

  it('uses the replacement warning for an existing binding', async () => {
    mocks.state = {
      phase: 'connected',
      bound: true,
      queuedTasks: 0,
    };
    render(<WechatBotSection expanded onToggle={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.wechatBot.actions.rebind' }));

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]?.[0]).toMatchObject({
      title: 'settings.wechatBot.authorization.rebindTitle',
      description: 'settings.wechatBot.authorization.rebindDescription',
    });
  });

  it('allows an in-flight scan to be cancelled', () => {
    mocks.state = {
      phase: 'waiting_confirmation',
      bound: false,
      queuedTasks: 0,
    };
    render(<WechatBotSection expanded onToggle={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.wechatBot.waiting.cancel' }));

    expect(mocks.cancelAuthorization).toHaveBeenCalledTimes(1);
  });

  it('exposes desktop reply sync only when the host API reports the setting', async () => {
    mocks.state = { phase: 'connected', bound: true, queuedTasks: 0 };
    const { rerender } = render(<WechatBotSection expanded onToggle={vi.fn()} />);
    const toggle = await screen.findByRole('switch', { name: 'settings.wechatBot.syncDesktopReplies.title' });
    expect((toggle as HTMLButtonElement).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setSyncDesktopReplies).toHaveBeenCalledWith(true));

    mocks.syncDesktopReplies = true;
    rerender(<WechatBotSection expanded onToggle={vi.fn()} />);
    expect((screen.getByRole('switch', { name: 'settings.wechatBot.syncDesktopReplies.title' }) as HTMLButtonElement)
      .getAttribute('aria-checked')).toBe('true');

    rerender(<WechatBotSection expanded onToggle={vi.fn()}
      host={{ name: 'Studio', api: {} as never }} />);
    expect(screen.queryByRole('switch', { name: 'settings.wechatBot.syncDesktopReplies.title' })).toBeNull();

    mocks.syncDesktopReplies = undefined;
    rerender(<WechatBotSection expanded onToggle={vi.fn()} />);
    expect(screen.queryByRole('switch', { name: 'settings.wechatBot.syncDesktopReplies.title' })).toBeNull();
  });

  it('defaults the personal long-task notice to on for older hosts and hides it in remote teammate settings', async () => {
    mocks.state = { phase: 'connected', bound: true, queuedTasks: 0 };
    const name = 'settings.wechatBot.longTaskProcessingNotice.title';
    const { rerender } = render(<WechatBotSection expanded onToggle={vi.fn()} />);
    const toggle = await screen.findByRole('switch', { name });
    expect((toggle as HTMLButtonElement).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setLongTaskProcessingNotice).toHaveBeenCalledWith(false));

    mocks.longTaskProcessingNotice = false;
    rerender(<WechatBotSection expanded onToggle={vi.fn()} />);
    expect((screen.getByRole('switch', { name }) as HTMLButtonElement).getAttribute('aria-checked')).toBe('false');

    rerender(<WechatBotSection expanded onToggle={vi.fn()}
      host={{ name: 'Studio', api: {} as never }} />);
    expect(screen.queryByRole('switch', { name })).toBeNull();

    mocks.longTaskProcessingNotice = undefined;
    rerender(<WechatBotSection expanded onToggle={vi.fn()} />);
    const legacy = screen.getByRole('switch', { name });
    expect(legacy.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(legacy);
    expect(mocks.setLongTaskProcessingNotice).toHaveBeenCalledTimes(2);
    expect(legacy.getAttribute('aria-checked')).toBe('true');
  });

  it('confirms unbind while retaining existing Cindy history', async () => {
    mocks.state = {
      phase: 'needs_reauth',
      bound: true,
      queuedTasks: 0,
    };
    render(<WechatBotSection expanded onToggle={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.wechatBot.actions.unbind' }));

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]?.[0]).toMatchObject({
      title: 'settings.wechatBot.unbind.title',
      description: 'settings.wechatBot.unbind.description',
    });
    expect(mocks.unbind).toHaveBeenCalledTimes(1);
  });
});
