// @vitest-environment jsdom

import {
  EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
  PluginUiProvider,
  type PluginUiEntry,
  type PluginUiMessageCandidates,
} from '@/cindy-brain/PluginUiContributions';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), ghosts: [] as PluginUiEntry['ghost'][] }));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => mocks.ghosts }));
vi.mock('@/cindy-brain/PluginUiView', () => ({ PluginUiView: () => <div>Contributed body</div> }));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mocks.navigate };
});
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));

import i18n from '@/i18n';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import type { MessageAutomationOrigin } from '@/lib/ccAgent.types';

import { prepareShareMessageClone } from '@/lib/shareConversationImage';

function renderMessage(options: {
  content: string;
  automationOrigin?: MessageAutomationOrigin;
  simplifiedBotConversation?: boolean;
  embedded?: boolean;
  pluginUi?: PluginUiMessageCandidates;
  pendingActions?: React.ReactNode;
}) {
  const inner = (
    <MemoryRouter>
      <PluginUiProvider>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <UserMessage
              pluginUi={options.pluginUi ?? EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content={options.content}
              workingDir=""
              sessionId="sess-1"
              messageClientId="client-1"
              automationOrigin={options.automationOrigin}
              simplifiedBotConversation={options.simplifiedBotConversation}
              pendingActions={options.pendingActions}
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </PluginUiProvider>
    </MemoryRouter>
  );
  return render(
    options.embedded
      ? <SessionNavigationModeProvider mode="sidebar-embedded">{inner}</SessionNavigationModeProvider>
      : inner,
  );
}

beforeEach(async () => {
  mocks.navigate.mockReset();
  mocks.ghosts = [];
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

describe('UserMessage scheduled automation collapse', () => {
  it('collapses scheduled automation requests into a left-aligned pill in companion sessions and expands on click', () => {
    const promptText = '每天 08:30 汇总昨天 GitHub 与邮件重点，按紧急度排序输出摘要。';
    const { container } = renderMessage({
      content: promptText,
      automationOrigin: {
        kind: 'scheduler',
        scheduleId: 'sched-daily',
        scheduleName: '晨间日报',
      },
      simplifiedBotConversation: true,
    });

    const row = container.firstElementChild;
    expect(row?.className).toContain('justify-start');
    expect(row?.className).toContain('pl-[38px]');

    const pill = screen.getByTestId('automation-request-pill');
    expect(pill.getAttribute('aria-expanded')).toBe('false');
    expect(pill.textContent).toContain('由自动化「晨间日报」发送');
    expect(screen.getByTestId('automation-request-body').classList.contains('hidden')).toBe(true);

    fireEvent.click(pill);
    expect(pill.getAttribute('aria-expanded')).toBe('true');
    const body = screen.getByTestId('automation-request-body');
    expect(body.classList.contains('hidden')).toBe(false);
    expect(body.textContent).toContain(promptText);

    const openBtn = screen.getByTestId('automation-request-open');
    fireEvent.click(openBtn);
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/scheduled?focus=sched-daily');

    fireEvent.click(pill);
    expect(pill.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('automation-request-body').classList.contains('hidden')).toBe(true);
  });

  it('keeps a pending session handoff collapsed as a task letter pill with its queue status visible', () => {
    const { container } = renderMessage({
      content: '胶囊复现测试1/6第一句\n第二行全文',
      automationOrigin: {
        kind: 'session',
        senderSessionId: 'task-1',
        senderSessionTitle: '豆包的任务',
        senderMessageClientId: 'msg-1',
      },
      simplifiedBotConversation: true,
      pendingActions: <span>排队中（测试）</span>,
    });
    const row = container.firstElementChild;
    expect(row?.className).toContain('justify-start');
    expect(container.querySelector('[data-plugin-appearance-region]')).toBeNull();
    const pill = screen.getByRole('button', { name: /豆包的任务/ });
    expect(pill.getAttribute('aria-expanded')).toBe('false');
    expect(pill.textContent).toContain('回信');
    expect(pill.textContent).toContain('胶囊复现测试1/6第一句');
    expect(screen.getByText('排队中（测试）')).toBeTruthy();
    expect(container.textContent).not.toContain('第二行全文');
    fireEvent.click(pill);
    expect(container.textContent).toContain('第二行全文');
    expect(screen.getByText('排队中（测试）')).toBeTruthy();
  });

  it('shows user plugin actions when the left-aligned request is expanded', async () => {
    vi.stubGlobal('electronAPI', {
      maker: {
        mcpApps: vi.fn(async () => ({ updates: [] })),
        onPluginUiState: vi.fn(() => () => {}),
      },
    });
    const ghost: PluginUiEntry['ghost'] = {
      enabled: true,
      dir: '/fixture',
      approval: { state: 'approved', revision: 'one' },
      manifest: {
        schemaVersion: 3,
        id: 'review-fixture',
        name: 'Review fixture',
        kind: 'chip',
        entry: 'index.js',
        version: '1',
        tools: [],
      },
    };
    const entry = (role: 'user' | 'assistant', title: string): PluginUiEntry => ({
      ghost,
      instanceId: ghost.manifest.id,
      contribution: { id: role, position: 'message.menu', title, tool: 'inspect', match: { roles: [role] } },
    });
    renderMessage({
      content: '汇总最近一次构建的结果',
      automationOrigin: { kind: 'scheduler', scheduleId: 'sched-build' },
      simplifiedBotConversation: true,
      pluginUi: {
        ...EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        userMenu: [entry('user', 'User plugin action')],
        assistantMenu: [entry('assistant', 'Assistant plugin action')],
      },
    });

    fireEvent.click(screen.getByTestId('automation-request-pill'));
    const more = await screen.findByRole('button', { name: '更多消息操作' });
    fireEvent.keyDown(more, { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: /User plugin action/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Assistant plugin action/ })).toBeNull();
  });

  it('keeps contributed body views available without changing the exported request', async () => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    const promptText = '检查构建结果';
    mocks.ghosts = [{
      enabled: true,
      dir: '/fixture',
      approval: { state: 'approved', revision: 'one' },
      uiCapabilityApproved: true,
      manifest: {
        schemaVersion: 3,
        id: 'body-fixture',
        name: 'Body fixture',
        kind: 'chip',
        entry: 'index.js',
        version: '1',
        tools: [],
        mcpApps: {
          ui: { resources: [{ uri: 'ui://body', file: 'body.html' }], tools: {} },
          host: {
            views: [{ id: 'body', title: 'Inspect', resourceUri: 'ui://body' }],
            contributions: [{ id: 'body', title: 'Inspect', position: 'message.body', view: 'body', match: { roles: ['user'] } }],
          },
        },
      },
    }];
    const { container } = renderMessage({
      content: promptText,
      automationOrigin: { kind: 'scheduler', scheduleId: 'sched-build' },
      pluginUi: { ...EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, messageBody: true },
    });

    expect(screen.queryByRole('combobox', { name: '显示方式' })).toBeNull();
    fireEvent.click(screen.getByTestId('automation-request-pill'));
    const select = await screen.findByRole('combobox', { name: '显示方式' });
    fireEvent.click(select);
    fireEvent.keyDown(await screen.findByRole('option', { name: /Inspect/ }), { key: 'Enter' });
    expect(await screen.findByText('Contributed body')).toBeTruthy();
    const clone = prepareShareMessageClone(container.firstElementChild as HTMLElement);
    expect(clone?.querySelector('[data-testid="automation-request-body"]')?.textContent).toBe(promptText);
    expect(clone?.textContent).not.toContain('Contributed body');
  });

  it('exports a selected automation request while the chat row is still collapsed', () => {
    const promptText = '汇总最近一次构建的结果';
    const { container } = renderMessage({
      content: promptText,
      automationOrigin: { kind: 'scheduler', scheduleId: 'sched-build' },
      simplifiedBotConversation: true,
    });

    const row = container.firstElementChild as HTMLElement;
    const caption = screen.getByTestId('automation-request-pill');
    expect(caption.getAttribute('aria-expanded')).toBe('false');

    const clone = prepareShareMessageClone(row);
    const exportBody = clone?.querySelector('[data-testid="automation-request-body"]');
    expect(exportBody?.textContent).toBe(promptText);
    expect(exportBody?.classList.contains('hidden')).toBe(false);
    expect(clone?.querySelector('[data-testid="automation-request-pill"]')).toBeNull();
    expect(screen.getByTestId('automation-request-body').classList.contains('hidden')).toBe(true);

    fireEvent.click(caption);
    const expandedClone = prepareShareMessageClone(row);
    expect(expandedClone?.querySelector('[data-testid="automation-request-open"]')).toBeNull();
    expect(expandedClone?.querySelector('[data-testid="automation-request-body"]')?.textContent).toBe(promptText);
  });

  it('collapses scheduled automation requests in regular task sessions without companion avatar inset', () => {
    const { container } = renderMessage({
      content: '每小时检查一次构建状态',
      automationOrigin: {
        kind: 'scheduler',
        scheduleId: 'sched-ci',
      },
      simplifiedBotConversation: false,
    });

    const row = container.firstElementChild;
    expect(row?.className).toContain('justify-start');
    expect(row?.className).not.toContain('pl-[38px]');

    const pill = screen.getByTestId('automation-request-pill');
    expect(pill.textContent).toContain('由自动化发送');
    expect(screen.getByTestId('automation-request-body').classList.contains('hidden')).toBe(true);
  });

  it('hides the open-automation link inside sidebar-embedded session views', () => {
    renderMessage({
      content: '嵌入式会话里的自动化提示词',
      automationOrigin: {
        kind: 'scheduler',
        scheduleId: 'sched-embed',
        scheduleName: '巡检',
      },
      embedded: true,
    });

    fireEvent.click(screen.getByTestId('automation-request-pill'));
    expect(screen.getByTestId('automation-request-body').textContent).toContain('嵌入式会话里的自动化提示词');
    expect(screen.queryByTestId('automation-request-open')).toBeNull();
  });

  it('does not collapse normal user messages, hook schedulers, or session origins', () => {
    renderMessage({ content: '帮我看下今天日历' });
    expect(screen.queryByTestId('automation-request-pill')).toBeNull();
    expect(screen.getByText('帮我看下今天日历')).toBeTruthy();

    cleanup();
    renderMessage({
      content: '外部通道触发',
      automationOrigin: {
        kind: 'scheduler',
        scheduleId: 'hook:feishu-1',
        scheduleName: '飞书监听',
      },
    });
    expect(screen.queryByTestId('automation-request-pill')).toBeNull();
    expect(screen.getByText('外部通道触发')).toBeTruthy();

    cleanup();
    renderMessage({
      content: '来自其他任务的回传',
      automationOrigin: {
        kind: 'session',
        senderSessionId: 'sess-other',
        senderSessionTitle: '子任务',
      },
    });
    expect(screen.queryByTestId('automation-request-pill')).toBeNull();
    expect(screen.getByText('来自其他任务的回传')).toBeTruthy();
  });
});
