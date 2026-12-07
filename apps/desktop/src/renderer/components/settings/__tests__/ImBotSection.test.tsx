// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果: ImBotSection 主页每个聊天软件只出现一次; 点进去是这个软件的机器人列表(官方、自己的、
 *   伙伴专属各一行, 末尾「添加机器人」), 点一个机器人进它的设置页, 返回逐级退回; 设置搜索结果直接打开对应页面。
 * - 规则依据: 2026-11-24 用户选定方案 A(一个聊天软件一行, 点进去设置); 2026-11-30 产品定稿「一个平台一组机器人,
 *   每个机器人同一套设置」; 设置搜索落点契约(settingsSearchCatalog.guard)。
 * - 现有覆盖为何不够: 旧用例断言的是 11 张折叠卡的分区布局, 结构已整体替换; 「服务器频道」搜索结果过去只滚到
 *   没展开的卡上(新结构改为直接打开那一页), 需要回归。
 * - 飞书扫码入口(#14991): #13166 把本机个人飞书 / Lark 绑定改成扫码授权, 接线却只落在 FeishuBotSection 上,
 *   用户真正点击的入口(ImBotSection → FeishuBotSettings)仍只渲染手填凭证表单。已有扫码用例渲染的是
 *   FeishuBotSection, 没经过真实导航, 替不了入口验收。
 * - 最小失败输入 / tier: jsdom unit; 子渠道组件以测试替身渲染, 官方组件替身回报各渠道可见。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ImBotSection } from '../ImBotSection';
import { SettingsEscapeHarness } from './SettingsEscapeHarness';
import { SettingsSearchNavigationContext } from '../SettingsSearchNavigation';
import imBotSearch from '../ImBotSection.settings-search';

const authState = vi.hoisted(() => ({ mode: 'cloud' as 'signed-out' | 'local' | 'cloud' }));
const officialShows = vi.hoisted(() => [] as unknown[]);
const wechatState = vi.hoisted(() => ({ configured: false }));
const telegramState = vi.hoisted(() => ({ configured: true }));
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
  useAuth: () => ({ mode: authState.mode, dataOwnerId: 'owner-1', user: null }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
// 飞书扫码卡生成二维码走 qrcode; 这里只关心入口接线, 不生成真图。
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
      onSummary?.({ slack: visible, telegram: visible, feishu: visible, discord: visible, x: visible });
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
      return {
        service, setService, appId: '', setAppId: vi.fn(), appSecret: '', setAppSecret: vi.fn(), status: 'idle',
        errorMessage: null, hasSavedCreds: false, hasLoadedState: true, ownerOpenId: null, validationError: null,
        isSaving: false, isClearing: false, isReconnecting: false, save: vi.fn(), reconnect: vi.fn(), clear: vi.fn(),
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
    officialShows.length = 0;
    telegramState.configured = true;
    wechatState.configured = false;
    registrationBegin.mockClear();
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

  it('lists every chat app once, connected ones first; an app page lists its bots and each bot opens its own page', () => {
    renderWithSearch();

    // Telegram 既有官方机器人又有自己的机器人, 主页只出现一次; 已连接的排在「已连接」组。
    expect(appRows()).toEqual(['telegram', 'wechat', 'feishu', 'wecom', 'dingtalk', 'slack', 'discord', 'x']);
    expect(screen.getByRole('heading', { name: 'settings.imBot.list.connected' })).toBeTruthy();

    // 平台页: 只有连上的机器人(官方的没开就不列), 末尾「添加机器人」; 设置页不在这一层。
    fireEvent.click(document.querySelector('[data-im-bot-app="telegram"]')!);
    expect(botRows()).toEqual(['personal', 'add']);
    expect(screen.queryByTestId('personal-telegram')).toBeNull();
    expect(screen.queryByTestId('official-telegram')).toBeNull();

    fireEvent.click(document.querySelector('[data-im-bot-row="personal"]')!);
    expect(screen.getByTestId('personal-telegram')).toBeTruthy();
    fireEvent.click(backButton());
    expect(botRows()).toEqual(['personal', 'add']);

    // 添加: 官方机器人一行进官方那一页; 自己的机器人已经连了一个, 不能再点。
    fireEvent.click(document.querySelector('[data-im-bot-row="add"]')!);
    fireEvent.click(screen.getByText('settings.imBot.ways.official'));
    expect(screen.getByTestId('official-telegram')).toBeTruthy();

    fireEvent.click(backButton());
    fireEvent.click(backButton());
    expect(appRows()).toHaveLength(8);
    // 官方机器人始终只挂一份: 换页只换显示范围。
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
      // 升级前在「伙伴 → 消息平台」配好的飞书机器人会出现在「已连接」组，不会误落到「还可以连接」。
      expect(appRows().slice(0, 2)).toEqual(['feishu', 'telegram']);
      // 伙伴专属机器人在飞书的机器人列表里占一行, 写明交给谁。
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

  // Static search must lead to the editor even when the account has no official bot or IM plugin.
  it('opens the shared project editor from search in local mode', () => {
    authState.mode = 'local';
    renderWithSearch('imBot.projects');

    expect(screen.getByRole('heading', { name: 'settings.imBot.list.projects' })).toBeTruthy();
    expect(screen.getByTestId('official-projects')).toBeTruthy();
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

  // 2026-12-01 实机验收发现: 在机器人页解绑后停在填写表单, 标题还是旧机器人名。解绑(连着 → 没了)要回到机器人列表。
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

  // #14991: 本机个人飞书 / Lark 走扫码授权(#13166), 不再手填 App ID / App Secret。
  it('offers the QR authorization entry instead of the credential form when adding the personal bot', () => {
    renderWithSearch();
    fireEvent.click(document.querySelector('[data-im-bot-app="feishu"]')!);
    // 还没连上机器人时, 平台页直接给「添加自己的机器人」; 点它进填写页。
    fireEvent.click(screen.getByText('settings.imBot.ways.personalSetupTitle'));

    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeTruthy();
    // 手填凭证表单(输入框 + 「绑定」按钮)不再出现。
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.feishuBot.bind' })).toBeNull();
  });

  it('offers the same QR authorization entry from the settings search result', () => {
    renderWithSearch('imBot.feishu');

    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.feishuBot.bind' })).toBeNull();
  });

  it('starts the personal bot authorization from the settings entry', async () => {
    renderWithSearch('imBot.feishu');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });

    // 个人机器人的授权通道(feishuBot.registrationBegin), 不是伙伴连接的通道。
    expect(registrationBegin).toHaveBeenCalledWith('feishu');
    expect(screen.getByAltText('settings.feishuBot.qr.qrAlt')).toBeTruthy();
    expect(screen.getByText('TEST-ONLY')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('settings.feishuBot.qr.expiresIn');
  });
});
