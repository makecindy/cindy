// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagementCommand, ManagementField, ManagementItem } from '../../../../shared/settingsManagement';
import { CloudBotAuthorization } from '../CloudBotAuthorization';
import { createTrialCloudSettingsClient } from '../trialClient';
import { CLOUD_WECHAT_WORKING_DIR_SET } from '../../../../shared/cloudImSettings';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock('@/components/settings/HookConnectionsSection', async (original) => ({
  ...(await original<typeof import('@/components/settings/HookConnectionsSection')>()),
  HookConnectionsSection: () => null,
}));
const directoryPicker = vi.hoisted(() => ({
  select: null as ((path: string) => void) | null,
}));
vi.mock('@/components/new-chat/AddRemoteProjectDialog', () => ({
  AddRemoteProjectDialog: ({
    open,
    onProjectAdded,
  }: {
    open: boolean;
    onProjectAdded?: (added: { kind: 'device-link'; deviceId: string; path: string }) => void;
  }) => {
    directoryPicker.select = (path) =>
      onProjectAdded?.({ kind: 'device-link', deviceId: 'cloud-a', path });
    return open ? <div data-testid="directory-picker" /> : null;
  },
}));

const field = (name: string, kind: ManagementField['kind'] = 'text'): ManagementField => ({
  name,
  label: name,
  kind,
  required: true,
  maxLength: 512,
});

function page(item: ManagementItem) {
  return { kind: 'page' as const, section: 'bots' as const, offset: 0, items: [item] };
}

function personalItem(
  channel: 'wecom' | 'telegram' | 'wechat',
  status: ManagementItem['status'],
  fields: ManagementField[],
): ManagementItem {
  const action = (intent: ManagementItem['actions'][number]['intent'], fields: ManagementField[] = []) => ({
    id: crypto.randomUUID(),
    intent,
    label: intent,
    fields,
    expiresAt: Date.now() + 300_000,
  });
  return {
    id: `bot:${channel}`,
    label: channel === 'telegram' ? 'Telegram' : channel === 'wechat' ? 'WeChat' : 'WeCom',
    group: 'management.personalBots',
    status,
    actions: [
      action('connect', fields),
      ...(status === 'connected'
        ? [action('reconnect'), action('disconnect')]
        : []),
    ],
  };
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});
afterEach(() => {
  cleanup();
  directoryPicker.select = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'visibilityState');
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('refreshing non-credential bot settings while keeping the credential draft', () => {
  it('refreshes the Telegram persona after the settings list refreshes', async () => {
    let persona = { botName: 'Cindy', soul: 'kind' };
    const setPersona = vi.fn((args: unknown[]) => {
      persona = args[0] as typeof persona;
      return { persona };
    });
    let listCalls = 0;
    let personaReads = 0;
    window.electronAPI = {
      deviceLink: {
        invoke: vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
          const request = args[0] as { call: string; args: unknown[] };
          if (request.call === 'maker:hook-control:get') return { ownerGeneration: 1, result: { hook: {} } };
          if (request.call === 'telegramBot:get-persona') {
            personaReads += 1;
            return { ownerGeneration: 1, result: persona };
          }
          if (request.call === 'telegramBot:set-persona') return { ownerGeneration: 1, result: setPersona(request.args) };
          if (request.call === 'telegramBot:get-behavior')
            return { ownerGeneration: 1, result: { emojiReactions: 'minimal', replyQuoteGroup: 'first', replyQuoteDm: 'off' } };
          if (request.call === 'telegramBot:list-groups') return { ownerGeneration: 1, result: { groups: [] } };
          throw new Error(`unexpected ${request.call}`);
        }),
      },
    } as never;
    const client = createTrialCloudSettingsClient();
    const original = client.manage;
    const manage = vi.spyOn(client, 'manage').mockImplementation(async (command: ManagementCommand) => {
      if (command.operation === 'list' && command.section === 'bots') {
        listCalls += 1;
        return page(personalItem('telegram', 'disconnected', [field('token', 'password'), field('ownerUserId')]));
      }
      return original(command);
    });
    const props = { client, deviceId: 'cloud-a', name: 'Cloud', online: true, active: true };
    const view = render(<CloudBotAuthorization {...props} refresh={0} />);
    fireEvent.click(await screen.findByText('settings.telegramBot.title'));
    expect(await screen.findByDisplayValue('Cindy')).toBeTruthy();
    const beforeList = listCalls;
    const beforeReads = personaReads;

    persona = { botName: 'Renamed', soul: 'new soul' };
    view.rerender(<CloudBotAuthorization {...props} refresh={1} />);
    await waitFor(() => expect(listCalls).toBeGreaterThan(beforeList));
    await waitFor(() => expect(personaReads).toBeGreaterThan(beforeReads));
    expect(await screen.findByDisplayValue('Renamed')).toBeTruthy();
    expect(screen.getByDisplayValue('new soul')).toBeTruthy();

    fireEvent.change(screen.getByDisplayValue('Renamed'), { target: { value: 'My Bot' } });
    await waitFor(
      () => expect(setPersona).toHaveBeenCalledWith([{ botName: 'My Bot', soul: 'new soul' }]),
      { timeout: 2000 },
    );
  });

  it('keeps the Telegram credential draft while refreshing its persona', async () => {
    let persona = { botName: 'Cindy', soul: 'kind' };
    window.electronAPI = {
      deviceLink: {
        invoke: vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
          const request = args[0] as { call: string; args: unknown[] };
          if (request.call === 'maker:hook-control:get') return { ownerGeneration: 1, result: { hook: {} } };
          if (request.call === 'telegramBot:get-persona') return { ownerGeneration: 1, result: persona };
          if (request.call === 'telegramBot:set-persona') return { ownerGeneration: 1, result: { persona: request.args[0] } };
          if (request.call === 'telegramBot:get-behavior')
            return { ownerGeneration: 1, result: { emojiReactions: 'minimal', replyQuoteGroup: 'first', replyQuoteDm: 'off' } };
          if (request.call === 'telegramBot:list-groups') return { ownerGeneration: 1, result: { groups: [] } };
          throw new Error(`unexpected ${request.call}`);
        }),
      },
    } as never;
    const client = createTrialCloudSettingsClient();
    const original = client.manage;
    const manage = vi.spyOn(client, 'manage').mockImplementation(async (command: ManagementCommand) => {
      if (command.operation === 'list' && command.section === 'bots') {
        return page(personalItem('telegram', 'disconnected', [field('token', 'password'), field('ownerUserId')]));
      }
      return original(command);
    });
    const props = { client, deviceId: 'cloud-a', name: 'Cloud', online: true, active: true };
    const view = render(<CloudBotAuthorization {...props} refresh={0} />);
    fireEvent.click(await screen.findByText('settings.telegramBot.title'));
    expect(await screen.findByDisplayValue('Cindy')).toBeTruthy();
    const token = screen.getByLabelText<HTMLInputElement>('settings.telegramBot.tokenLabel');
    fireEvent.change(token, { target: { value: 'draft-token' } });

    persona = { botName: 'Renamed', soul: 'new soul' };
    view.rerender(<CloudBotAuthorization {...props} refresh={1} />);
    expect(await screen.findByDisplayValue('Renamed')).toBeTruthy();
    expect((await screen.findByLabelText<HTMLInputElement>('settings.telegramBot.tokenLabel')).value).toBe('draft-token');
    expect(screen.getByDisplayValue('new soul')).toBeTruthy();
  });

  it('keeps the WeChat working directory mounted across a refresh while the picker is open', async () => {
    let workingDir = '/home/cindy/old';
    let listCalls = 0;
    let directoryReads = 0;
    let resolveWrite: ((settings: unknown) => void) | null = null;
    window.electronAPI = {
      deviceLink: {
        invoke: vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
          const request = args[0] as { call: string; args: unknown[] };
          if (request.call === 'maker:hook-control:get') return { ownerGeneration: 1, result: { hook: {} } };
          if (request.call === 'wechatBot:get-channel-settings') {
            directoryReads += 1;
            return {
              ownerGeneration: 1,
              result: { version: 1, workingDir, workingDirAvailable: true },
            };
          }
          if (request.call === CLOUD_WECHAT_WORKING_DIR_SET) {
            return new Promise((resolve) => {
              resolveWrite = (settings) => {
                workingDir = (settings as { workingDir: string }).workingDir;
                resolve({ ownerGeneration: 1, result: settings });
              };
            });
          }
          throw new Error(`unexpected ${request.call}`);
        }),
      },
    } as never;
    const client = createTrialCloudSettingsClient();
    const original = client.manage;
    vi.spyOn(client, 'manage').mockImplementation(async (command: ManagementCommand) => {
      if (command.operation === 'list' && command.section === 'bots') {
        listCalls += 1;
        return page(personalItem('wechat', 'connected', [field('botId'), field('secret', 'password')]));
      }
      return original(command);
    });
    const props = { client, deviceId: 'cloud-a', name: 'Cloud', online: true, active: true };
    const view = render(<CloudBotAuthorization {...props} refresh={0} />);
    fireEvent.click(await screen.findByText('settings.wechatBot.title'));
    expect(await screen.findByText('/home/cindy/old')).toBeTruthy();
    fireEvent.click(screen.getByTitle('/home/cindy/old').closest('button')!);
    expect(await screen.findByTestId('directory-picker')).toBeTruthy();
    expect(directoryPicker.select).not.toBeNull();
    const beforeList = listCalls;
    const beforeReads = directoryReads;
    view.rerender(<CloudBotAuthorization {...props} refresh={1} />);
    await waitFor(() => expect(listCalls).toBeGreaterThan(beforeList));
    await waitFor(() => expect(directoryReads).toBeGreaterThan(beforeReads));
    expect(screen.getByTestId('directory-picker')).toBeTruthy();
    await act(async () => {
      directoryPicker.select!('/home/cindy/new');
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveWrite).not.toBeNull());
    expect((screen.getByTitle('/home/cindy/old').closest('button') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      resolveWrite!({ version: 1, workingDir: '/home/cindy/new', workingDirAvailable: true });
      await Promise.resolve();
    });
    expect(await screen.findByText('/home/cindy/new')).toBeTruthy();
    expect(screen.queryByTestId('directory-picker')).toBeNull();
  });

  it('reads the Telegram groups again after the bot connects without a foreground refresh', async () => {
    let connected = false;
    window.electronAPI = {
      deviceLink: {
        invoke: vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
          const request = args[0] as { call: string; args: unknown[] };
          if (request.call === 'maker:hook-control:get') return { ownerGeneration: 1, result: { hook: {} } };
          if (request.call === 'telegramBot:get-persona') return { ownerGeneration: 1, result: { botName: 'Cindy', soul: 'kind' } };
          if (request.call === 'telegramBot:get-behavior')
            return { ownerGeneration: 1, result: { emojiReactions: 'minimal', replyQuoteGroup: 'first', replyQuoteDm: 'off' } };
          if (request.call === 'telegramBot:list-groups')
            return {
              ownerGeneration: 1,
              result: { groups: connected ? [{ chatId: '-1009', chatName: 'New bot group', activation: 'mention' }] : [] },
            };
          throw new Error(`unexpected ${request.call}`);
        }),
      },
    } as never;
    const client = createTrialCloudSettingsClient();
    const original = client.manage;
    vi.spyOn(client, 'manage').mockImplementation(async (command: ManagementCommand) => {
      if (command.operation === 'list' && command.section === 'bots') {
        return page(personalItem('telegram', connected ? 'connected' : 'disconnected', [field('token', 'password'), field('ownerUserId')]));
      }
      if (command.operation === 'run') {
        connected = true;
        return { kind: 'operation', operationId: command.operationId, phase: 'succeeded' };
      }
      return original(command);
    });
    render(<CloudBotAuthorization client={client} deviceId="cloud-a" name="Cloud" online active refresh={0} />);
    fireEvent.click(await screen.findByText('settings.telegramBot.title'));
    expect(await screen.findByDisplayValue('Cindy')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('settings.telegramBot.tokenLabel'), { target: { value: `123456789:${'a'.repeat(35)}` } });
    fireEvent.change(screen.getByLabelText('settings.telegramBot.ownerUserIdLabel'), { target: { value: '123456789' } });
    fireEvent.click(screen.getByText('settings.telegramBot.connect'));
    expect(await screen.findByText(/New bot group/)).toBeTruthy();
  });
});

describe('invalidating a stale bot connection snapshot', () => {
  const makeClient = (initialStatus: ManagementItem['status'] = 'connected') => {
    let status: ManagementItem['status'] = initialStatus;
    let listCalls = 0;
    const client = createTrialCloudSettingsClient();
    const original = client.manage;
    vi.spyOn(client, 'manage').mockImplementation(async (command: ManagementCommand) => {
      if (command.operation === 'list' && command.section === 'bots') {
        listCalls += 1;
        return page(personalItem('wecom', status, [field('botId'), field('secret', 'password')]));
      }
      return original(command);
    });
    return {
      client,
      setStatus: (next: ManagementItem['status']) => {
        status = next;
      },
      listCalls: () => listCalls,
    };
  };

  const setup = (rereadFails: () => boolean) => {
    let statusReads = 0;
    window.electronAPI = {
      deviceLink: {
        invoke: vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
          const request = args[0] as { call: string; args: unknown[] };
          if (request.call === 'maker:hook-control:get') return { ownerGeneration: 1, result: { hook: {} } };
          if (request.call === 'wecomBot:get-status') {
            statusReads += 1;
            if (rereadFails()) throw new Error('[IPC_ERROR] transient read failure');
            return { ownerGeneration: 1, result: { status: { kind: 'connected', appId: 'bot-1' } } };
          }
          throw new Error(`unexpected ${request.call}`);
        }),
      },
    } as never;
    return { reads: () => statusReads };
  };

  it('falls back to the refreshed list status when the bot status reread fails', async () => {
    let failReread = false;
    const state = makeClient();
    const device = setup(() => failReread);
    const props = { client: state.client, deviceId: 'cloud-a', name: 'Cloud', online: true, active: true };
    const view = render(<CloudBotAuthorization {...props} refresh={0} />);
    fireEvent.click(await screen.findByText('settings.wecomBot.title'));
    await waitFor(() => expect(device.reads()).toBe(1));
    await waitFor(() => expect(screen.queryByLabelText('settings.wecomBot.botIdLabel')).toBeNull());

    state.setStatus('disconnected');
    failReread = true;
    const beforeList = state.listCalls();
    const beforeReads = device.reads();
    view.rerender(<CloudBotAuthorization {...props} refresh={1} />);
    await waitFor(() => expect(state.listCalls()).toBeGreaterThan(beforeList));
    await waitFor(() => expect(device.reads()).toBeGreaterThan(beforeReads));
    expect(await screen.findByLabelText('settings.wecomBot.botIdLabel')).toBeTruthy();
  });

  it('keeps the credential draft while the refreshed list reread fails', async () => {
    const state = makeClient('disconnected');
    setup(() => true);
    const props = { client: state.client, deviceId: 'cloud-a', name: 'Cloud', online: true, active: true };
    const view = render(<CloudBotAuthorization {...props} refresh={0} />);
    fireEvent.click(await screen.findByText('settings.wecomBot.title'));
    const botId = await screen.findByLabelText<HTMLInputElement>('settings.wecomBot.botIdLabel');
    const secret = screen.getByLabelText<HTMLInputElement>('settings.wecomBot.secretLabel');
    fireEvent.change(botId, { target: { value: 'draft-bot' } });
    fireEvent.change(secret, { target: { value: 'draft-secret' } });
    const beforeList = state.listCalls();
    view.rerender(<CloudBotAuthorization {...props} refresh={1} />);
    await waitFor(() => expect(state.listCalls()).toBeGreaterThan(beforeList));
    expect(screen.getByLabelText<HTMLInputElement>('settings.wecomBot.botIdLabel').value).toBe('draft-bot');
    expect(screen.getByLabelText<HTMLInputElement>('settings.wecomBot.secretLabel').value).toBe('draft-secret');
  });
});
