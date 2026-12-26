// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useCallback, useEffect } from 'react';
import { MemoryRouter, useLocation, useSearchParams } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ImBotSection } from '../ImBotSection';
import { SettingsEscapeHarness } from './SettingsEscapeHarness';
import { SettingsSearchNavigationContext } from '../SettingsSearchNavigation';
import imBotSearch from '../ImBotSection.settings-search';

const authState = vi.hoisted(() => ({
  mode: 'cloud' as 'signed-out' | 'local' | 'cloud',
  dataOwnerId: 'owner-1' as string | null,
  isInitializing: false,
  ownerBoundaryPending: false,
}));
const officialFeishuVisible = vi.hoisted(() => ({ value: true }));
const officialWecomVisible = vi.hoisted(() => ({ value: false }));
const officialDingtalkVisible = vi.hoisted(() => ({ value: false }));
const officialShows = vi.hoisted(() => [] as unknown[]);
const wechatState = vi.hoisted(() => ({ configured: false }));
const telegramState = vi.hoisted(() => ({ configured: true }));
const feishuSave = vi.hoisted(() => vi.fn(async () => true));
const feishuLastState = vi.hoisted(() => ({
  service: 'feishu' as 'feishu' | 'lark',
  appId: '',
  appSecret: '',
}));
const registrationBegin = vi.hoisted(() =>
  vi.fn(async () => ({
    ok: true as const,
    verificationUrl: 'https://open.feishu.cn/page/cli?user_code=TEST-ONLY',
    userCode: 'TEST-ONLY',
    expiresIn: 30,
    runId: 7,
  })),
);

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    mode: authState.mode,
    dataOwnerId: authState.dataOwnerId,
    isInitializing: authState.isInitializing,
    ownerBoundaryPending: authState.ownerBoundaryPending,
    user: null,
  }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('qrcode', () => ({ toDataURL: vi.fn(async () => 'data:image/png;base64,test-only') }));
vi.mock('@/features/bots/botStore', () => ({ useBotProfiles: () => [] }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('../ImPluginEntrances', () => ({
  useImEntrancePlugins: () => [],
  ImPluginEntrancesCard: () => null,
}));
vi.mock('../HookConnectionsSection', () => ({
  HookConnectionsSection: ({ show, onSummary }: { show?: string; onSummary?: (summary: unknown) => void }) => {
    officialShows.push(show);
    useEffect(() => {
      const visible = { visible: true, enabled: false, linked: false, tone: 'attention', label: 'off' };
      const feishu = { ...visible, visible: officialFeishuVisible.value };
      const wecom = { ...visible, visible: officialWecomVisible.value };
      const dingtalk = { ...visible, visible: officialDingtalkVisible.value };
      onSummary?.({ slack: visible, telegram: visible, feishu, discord: visible, wecom, dingtalk, x: visible });
    }, [onSummary]);
    return show && show !== 'list' ? <div data-testid={`official-${show}`} /> : null;
  },
}));
const offStatus = { configured: false, tone: 'off', labelKey: 'off' };
vi.mock('../WechatBotSection', () => ({
  WechatBotSettings: () => <div data-testid="personal-wechat" />,
  useWechatListStatus: () => wechatState.configured
    ? { configured: true, tone: 'connected', labelKey: 'settings.wechatBot.status.connected', companionBotId: 'fixture-companion' }
    : { ...offStatus, companionBotId: null },
}));
vi.mock('../WecomBotSection', () => ({ WecomBotSettings: () => null, useWecomListStatus: () => offStatus }));
vi.mock('../DingTalkBotSection', () => ({ DingTalkBotSettings: () => null, useDingTalkListStatus: () => offStatus }));
vi.mock('../TelegramBotSection', () => ({
  TelegramBotSettings: () => <div data-testid="personal-telegram" />,
  useTelegramListStatus: () => ({ configured: telegramState.configured, tone: 'connected', labelKey: 'settings.telegramBot.status.connected' }),
}));
vi.mock('../DiscordBotSection', async () => {
  const { useImBotNav } = await import('../ImBotPageParts');
  return {
    DiscordBotSettings: () => <div data-testid={`personal-discord-${useImBotNav().page ?? 'main'}`} />,
    useDiscordListStatus: () => offStatus,
  };
});
vi.mock('@/hooks/useFeishuBot', async () => {
  const { useState } = await import('react');
  return {
    useFeishuBot: () => {
      const [service, setService] = useState<'feishu' | 'lark'>('feishu');
      const [appId, setAppId] = useState('');
      const [appSecret, setAppSecret] = useState('');
      feishuLastState.service = service;
      feishuLastState.appId = appId;
      feishuLastState.appSecret = appSecret;
      return {
        service, setService, appId, setAppId, appSecret, setAppSecret, status: 'idle',
        errorMessage: null, hasSavedCreds: false, hasLoadedState: true, ownerOpenId: null, validationError: null,
        isSaving: false, isClearing: false, isReconnecting: false, save: feishuSave, reconnect: vi.fn(), clear: vi.fn(),
      };
    },
  };
});

function renderWithSearch(entryId?: string) {
  const entry = entryId ? imBotSearch.entries.find((item) => item.id === entryId)! : null;
  return render(
    <SettingsSearchNavigationContext.Provider value={{ entry, activation: entry ? 1 : 0 }}>
      <ImBotSection targetGroup={null} />
    </SettingsSearchNavigationContext.Provider>,
  );
}

const appRows = () => [...document.querySelectorAll('[data-im-bot-app]')].map((row) => row.getAttribute('data-im-bot-app'));
const botRows = () => [...document.querySelectorAll('[data-im-bot-row]')].map((row) => row.getAttribute('data-im-bot-row'));
const backButton = () => screen.getByRole('button', { name: 'settings.imBot.nav.backTo' });

describe('ImBotSection', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        feishuBot: {
          onRegistrationStatus: vi.fn(() => () => {}),
          registrationCancel: vi.fn(async () => ({ ok: true })),
          registrationBegin,
        },
      },
    });
    authState.mode = 'cloud';
    authState.dataOwnerId = 'owner-1';
    authState.isInitializing = false;
    authState.ownerBoundaryPending = false;
    officialFeishuVisible.value = true;
    officialWecomVisible.value = false;
    officialDingtalkVisible.value = false;
    officialShows.length = 0;
    telegramState.configured = true;
    wechatState.configured = false;
    registrationBegin.mockClear();
    feishuSave.mockClear();
    feishuLastState.service = 'feishu';
    feishuLastState.appId = '';
    feishuLastState.appSecret = '';
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  });

  it('keeps the personal connection and reply target alongside the client takeover restriction', () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    wechatState.configured = true;
    renderWithSearch();

    const row = document.querySelector('[data-im-bot-app="wechat"]')!;
    expect(row.textContent).toContain('settings.wechatBot.status.connected');
    expect(row.textContent).toContain('settings.imBot.replyTarget.summary');
    expect(row.textContent).toContain('newChat.takeoverMask.desktopOnly');
  });

  it('directs configured WeChat users back to the existing bot instead of offering a dedicated buddy bot', () => {
    wechatState.configured = true;
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="wechat"]')!);
    fireEvent.click(document.querySelector('[data-im-bot-row="add"]')!);

    expect(screen.getByText('settings.imBot.ways.wechatOnlyOne').closest('[aria-disabled="true"]')).toBeTruthy();
    expect(screen.queryByText('settings.imBot.ways.personalOnlyOne')).toBeNull();
    fireEvent.click(backButton());
    fireEvent.click(document.querySelector('[data-im-bot-row="personal"]')!);
    expect(screen.getByTestId('personal-wechat')).toBeTruthy();
  });

  it('still opens WeChat setup from the scan prompt before connecting', () => {
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="wechat"]')!);
    fireEvent.click(screen.getByText('settings.imBot.ways.personalSetupHint.wechat'));
    expect(screen.getByTestId('personal-wechat')).toBeTruthy();
  });

  it('lists every chat app once, connected ones first; an app page lists its bots and each bot opens its own page', () => {
    renderWithSearch();

    expect(appRows()).toEqual(['telegram', 'wechat', 'feishu', 'wecom', 'dingtalk', 'slack', 'discord', 'x']);
    expect(screen.getByRole('heading', { name: 'settings.imBot.list.connected' })).toBeTruthy();

    fireEvent.click(document.querySelector('[data-im-bot-app="telegram"]')!);
    expect(botRows()).toEqual(['personal', 'add']);
    expect(screen.queryByTestId('personal-telegram')).toBeNull();
    expect(screen.queryByTestId('official-telegram')).toBeNull();

    fireEvent.click(document.querySelector('[data-im-bot-row="personal"]')!);
    expect(screen.getByTestId('personal-telegram')).toBeTruthy();
    fireEvent.click(backButton());
    expect(botRows()).toEqual(['personal', 'add']);

    fireEvent.click(document.querySelector('[data-im-bot-row="add"]')!);
    expect(screen.getByText('settings.imBot.ways.personalOnlyOne')).toBeTruthy();
    fireEvent.click(screen.getByText('settings.imBot.ways.official'));
    expect(screen.getByTestId('official-telegram')).toBeTruthy();

    fireEvent.click(backButton());
    fireEvent.click(backButton());
    expect(appRows()).toHaveLength(8);
    expect(new Set(officialShows)).toEqual(new Set(['list', 'telegram']));
  });

  it('steps back one subpage on Escape instead of exiting settings, and surfaces existing companion-dedicated bots under Connected', async () => {
    const prevApi = (window as { electronAPI?: unknown }).electronAPI;
    (window as { electronAPI?: unknown }).electronAPI = {
      botImConnection: {
        list: vi.fn(async () => ({
          connections: [{
            id: 'a1b2c3d4e5f6',
            botId: 'bot-xiaoxue',
            channel: 'feishu',
            createdAt: 1,
            botContextId: 'cli_demo1234',
            status: { kind: 'connected' },
            identity: { username: null, ownerUserId: 'ou_1' },
          }],
        })),
        onChanged: () => () => {},
      },
    };
    try {
      render(
        <SettingsEscapeHarness>
          <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
            <ImBotSection targetGroup={null} />
          </SettingsSearchNavigationContext.Provider>
        </SettingsEscapeHarness>,
      );
      await act(async () => {});
      expect(appRows().slice(0, 2)).toEqual(['feishu', 'telegram']);
      fireEvent.click(document.querySelector('[data-im-bot-app="feishu"]')!);
      expect(botRows()).toEqual(['add']);
      expect(document.body.textContent).toContain('settings.imBot.replyTarget.summary');
      fireEvent.keyDown(document.body, { key: 'Escape' });

      fireEvent.click(document.querySelector('[data-im-bot-app="telegram"]')!);
      fireEvent.click(document.querySelector('[data-im-bot-row="personal"]')!);
      expect(screen.getByTestId('personal-telegram')).toBeTruthy();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(botRows()).toEqual(['personal', 'add']);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(appRows()).toHaveLength(8);
    } finally {
      (window as { electronAPI?: unknown }).electronAPI = prevApi;
    }
  });

  it('hides official-only apps in local mode', () => {
    authState.mode = 'local';
    renderWithSearch();

    expect(appRows()).not.toContain('slack');
    expect(appRows()).not.toContain('x');
    expect(appRows()).toContain('telegram');
  });

  it('opens the shared project editor from search in local mode', () => {
    authState.mode = 'local';
    renderWithSearch('imBot.projects');

    expect(screen.getByRole('heading', { name: 'settings.imBot.list.projects' })).toBeTruthy();
    expect(screen.getByTestId('official-projects')).toBeTruthy();
  });

  it('keeps the WeCom page to the personal bot while the organization bot endpoint is not published', () => {
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="wecom"]')!);

    expect(screen.queryByText('settings.imBot.ways.official')).toBeNull();
    expect(screen.getByText('settings.imBot.ways.personalSetupTitle')).toBeTruthy();
    expect(screen.queryByTestId('official-wecom')).toBeNull();
  });

  it('offers the official WeCom (organization) bot beside the personal bot once published', () => {
    officialWecomVisible.value = true;
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="wecom"]')!);

    expect(screen.getByText('settings.imBot.ways.personalSetupTitle')).toBeTruthy();
    fireEvent.click(screen.getByText('settings.imBot.ways.official'));
    expect(screen.getByTestId('official-wecom')).toBeTruthy();
    expect(officialShows).toContain('wecom');
  });

  it('keeps the DingTalk page to the personal bot while the organization bot endpoint is not published', () => {
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="dingtalk"]')!);

    expect(screen.queryByText('settings.imBot.ways.official')).toBeNull();
    expect(screen.queryByTestId('official-dingtalk')).toBeNull();
  });

  it('offers the official DingTalk (organization) bot beside the personal bot once published', () => {
    officialDingtalkVisible.value = true;
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="dingtalk"]')!);

    fireEvent.click(screen.getByText('settings.imBot.ways.official'));
    expect(screen.getByTestId('official-dingtalk')).toBeTruthy();
    expect(officialShows).toContain('dingtalk');
  });

  it('opens the official DingTalk (organization) page from its search result', () => {
    officialDingtalkVisible.value = true;
    renderWithSearch('imBot.cindy.dingtalk');

    expect(screen.getByTestId('official-dingtalk')).toBeTruthy();
  });

  it('opens the official WeCom (organization) page from its search result', () => {
    officialWecomVisible.value = true;
    renderWithSearch('imBot.cindy.wecom');

    expect(screen.getByTestId('official-wecom')).toBeTruthy();
  });

  it('opens the deeper page a search result points at', () => {
    renderWithSearch('imBot.discord.channels');

    expect(screen.getByTestId('personal-discord-channels')).toBeTruthy();
  });

  it('preselects Lark when opened from the Lark search result', () => {
    authState.mode = 'local';
    renderWithSearch('imBot.lark');

    expect(screen.getByRole('radio', { name: 'settings.feishuBot.services.lark' }).getAttribute('aria-checked')).toBe('true');
  });

  it('opens the setup form with Lark chosen from the Lark search result when the official Feishu bot is also offered', async () => {
    renderWithSearch('imBot.lark');

    await act(async () => {});
    expect(screen.getByRole('radio', { name: 'settings.feishuBot.services.lark' }).getAttribute('aria-checked')).toBe('true');
  });

  it('returns to the bot list after the bot on the open page is unbound', () => {
    const view = renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="telegram"]')!);
    fireEvent.click(document.querySelector('[data-im-bot-row="personal"]')!);
    expect(screen.getByTestId('personal-telegram')).toBeTruthy();

    telegramState.configured = false;
    view.rerender(
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
        <ImBotSection targetGroup={null} />
      </SettingsSearchNavigationContext.Provider>,
    );
    expect(screen.queryByTestId('personal-telegram')).toBeNull();
    expect(screen.getByText('settings.imBot.bots.emptyTitle')).toBeTruthy();
  });

  it('offers the QR authorization entry instead of the credential form when adding the personal bot', () => {
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="feishu"]')!);
    fireEvent.click(screen.getByText('settings.imBot.ways.personalSetupTitle'));

    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.feishuBot.bind' })).toBeNull();
  });

  it('offers the same QR authorization entry from the settings search result', () => {
    renderWithSearch('imBot.feishu');

    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.feishuBot.bind' })).toBeNull();
  });

  it('switches to manual Feishu credentials from the platform personal setup entry and saves via feishuBot', async () => {
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="feishu"]')!);
    fireEvent.click(screen.getByText('settings.imBot.ways.personalSetupTitle'));

    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.switchToManual' }));
    fireEvent.change(screen.getByLabelText('settings.feishuBot.appIdLabel'), {
      target: { value: 'cli_0123456789abcdef' },
    });
    fireEvent.change(screen.getByLabelText('settings.feishuBot.appSecretLabel'), {
      target: { value: 'sec_personal' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.bind' }));
    });

    expect(feishuSave).toHaveBeenCalledTimes(1);
    expect(feishuLastState).toEqual({
      service: 'feishu',
      appId: 'cli_0123456789abcdef',
      appSecret: 'sec_personal',
    });
    expect(registrationBegin).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.switchToQr' }));
    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeTruthy();
  });

  it('switches to manual Lark credentials directly from the unbound settings search entry', async () => {
    renderWithSearch('imBot.lark');
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.switchToManual' }));
    expect(screen.getByRole('radio', { name: 'settings.feishuBot.services.lark' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.change(screen.getByLabelText('settings.feishuBot.appIdLabel'), {
      target: { value: 'cli_abcdef0123456789' },
    });
    fireEvent.change(screen.getByLabelText('settings.feishuBot.appSecretLabel'), {
      target: { value: 'sec_lark' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.bind' }));
    });

    expect(feishuSave).toHaveBeenCalledTimes(1);
    expect(feishuLastState).toEqual({
      service: 'lark',
      appId: 'cli_abcdef0123456789',
      appSecret: 'sec_lark',
    });
    expect(registrationBegin).not.toHaveBeenCalled();
  });

  it('starts the personal bot authorization from the settings entry', async () => {
    renderWithSearch('imBot.feishu');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });

    expect(registrationBegin).toHaveBeenCalledWith('feishu');
    expect(screen.getByAltText('settings.feishuBot.qr.qrAlt')).toBeTruthy();
    expect(screen.getByText('TEST-ONLY')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('settings.feishuBot.qr.expiresIn');
  });

  it('opens the official Feishu bot page directly from the deep-link target and consumes the one-shot target', async () => {
    const onConsumeTarget = vi.fn();
    render(
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
        <ImBotSection targetGroup="cindy" targetApp="feishu" onConsumeTarget={onConsumeTarget} />
      </SettingsSearchNavigationContext.Provider>,
    );
    await act(async () => {});
    expect(screen.getByTestId('official-feishu')).toBeTruthy();
    expect(onConsumeTarget).toHaveBeenCalledTimes(1);
    fireEvent.click(backButton());
    expect(screen.queryByTestId('official-feishu')).toBeNull();
    expect(screen.getByText('settings.imBot.bots.emptyTitle')).toBeTruthy();
  });

  it('keeps a deep-link target until the account boundary is ready', async () => {
    const onConsumeTarget = vi.fn();
    authState.dataOwnerId = null;
    authState.isInitializing = true;
    const view = render(
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
        <ImBotSection targetGroup="cindy" targetApp="feishu" onConsumeTarget={onConsumeTarget} />
      </SettingsSearchNavigationContext.Provider>,
    );

    expect(screen.getByTestId('official-feishu')).toBeTruthy();
    expect(onConsumeTarget).not.toHaveBeenCalled();

    authState.dataOwnerId = 'owner-1';
    authState.isInitializing = false;
    view.rerender(
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
        <ImBotSection targetGroup="cindy" targetApp="feishu" onConsumeTarget={onConsumeTarget} />
      </SettingsSearchNavigationContext.Provider>,
    );
    await act(async () => {});

    expect(screen.getByTestId('official-feishu')).toBeTruthy();
    expect(onConsumeTarget).toHaveBeenCalledTimes(1);
  });

  it('consumes the one-shot deep-link target when the settings route first mounts', async () => {
    function UrlProbe() {
      const location = useLocation();
      return <span data-testid="settings-url">{location.search}</span>;
    }

    function DeepLinkHost() {
      const [searchParams, setSearchParams] = useSearchParams();
      const consumeTarget = useCallback(() => {
        const next = new URLSearchParams(searchParams);
        next.delete('imApp');
        next.delete('imGroup');
        setSearchParams(next, { replace: true });
      }, [searchParams, setSearchParams]);
      const targetApp = searchParams.get('imApp') === 'feishu' ? 'feishu' as const : null;
      const targetGroup = searchParams.get('imGroup') === 'cindy' ? 'cindy' as const : null;
      return (
        <>
          <UrlProbe />
          <ImBotSection targetGroup={targetGroup} targetApp={targetApp} onConsumeTarget={consumeTarget} />
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={['/settings?tab=im-bot&imGroup=cindy&imApp=feishu']}>
        <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
          <DeepLinkHost />
        </SettingsSearchNavigationContext.Provider>
      </MemoryRouter>,
    );
    await act(async () => {});

    expect(screen.getByTestId('official-feishu')).toBeTruthy();
    expect(screen.getByTestId('settings-url').textContent).toBe('?tab=im-bot');
  });

  it('falls back to the Feishu platform page when official Feishu is unavailable for the deep-link target', async () => {
    officialFeishuVisible.value = false;
    render(
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
        <ImBotSection targetGroup="cindy" targetApp="feishu" />
      </SettingsSearchNavigationContext.Provider>,
    );
    await act(async () => {});
    expect(screen.queryByTestId('official-feishu')).toBeNull();
    expect(screen.getByText('settings.imBot.bots.emptyTitle')).toBeTruthy();

    authState.mode = 'local';
    officialFeishuVisible.value = true;
    render(
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
        <ImBotSection targetGroup="cindy" targetApp="feishu" />
      </SettingsSearchNavigationContext.Provider>,
    );
    await act(async () => {});
    expect(screen.queryByTestId('official-feishu')).toBeNull();
  });

  it('auto-opens the companion connection dialog in Settings when targeted by imConn, preserving Telegram groups and removal', async () => {
    const remove = vi.fn(async () => ({ connections: [], archivedSessionIds: [] }));
    const listGroups = vi.fn(async () => ({
      connectionId: 'tg-1',
      groups: [{ chatId: '-1001', chatName: 'Release Room', activation: 'mention' }],
    }));
    Object.assign(window, {
      electronAPI: {
        botImConnection: {
          list: vi.fn(async () => ({
            connections: [
              {
                id: 'tg-1',
                botId: 'bot-1',
                channel: 'telegram',
                createdAt: 1,
                botContextId: '111',
                status: { kind: 'connected', appId: '111' },
                identity: { username: 'mia_bot', ownerUserId: '42' },
              },
            ],
          })),
          listGroups,
          setGroupActivation: vi.fn(async () => ({ connectionId: 'tg-1', groups: [] })),
          remove,
          onChanged: () => () => undefined,
        },
      },
    });
    render(
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0 }}>
        <ImBotSection targetGroup={null} targetApp="telegram" targetConnectionId="tg-1" />
      </SettingsSearchNavigationContext.Provider>,
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('@mia_bot');
    expect(await screen.findByText('Release Room')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'bots.channels.removeAria' })).toBeTruthy();
  });
});
