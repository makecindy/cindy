// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resetBotGlobalModelChain: vi.fn(async (): Promise<void> => undefined),
  customized: true as boolean | null,
  setBotGlobalModelChain: vi.fn(async (_chain: unknown[]) => undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: () => <div data-testid="model-selector" />,
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({}) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useAvailableAgents: () => ({}) }));
vi.mock('../BotModelChainEditor', () => ({
  BotModelChainEditor: ({ onChange, onRestoreDefault }: { onChange: (value: unknown[]) => void; onRestoreDefault?: () => void }) => (
    <>
    <button type="button" onClick={() => onChange([{
      harness: 'pi',
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'high',
      fastMode: false,
    }])}>model-chain-editor</button>
    {onRestoreDefault && <button onClick={onRestoreDefault}>restore-default</button>}
    </>
  ),
}));
vi.mock('../botStore', () => ({
  isBotGlobalModelChainCustomized: () => mocks.customized,
  resetBotGlobalModelChain: () => mocks.resetBotGlobalModelChain(),
  getEffectiveBotModelChain: () => [{
    harness: 'pi',
    model: 'z-ai/glm-5.3-flash',
    providerId: 'xd',
    effort: 'high',
    fastMode: false,
  }],
  setBotGlobalModelChain: (chain: unknown[]) => mocks.setBotGlobalModelChain(chain),
  subscribeBotGlobalModel: () => () => {},
}));

import { BotsGlobalSettingsSection } from '../BotsGlobalSettingsSection';
import {
  BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY,
  _resetBotPendingTaskOpenTargetPreferenceForTests,
  getBotPendingTaskOpenTarget,
} from '../useBotPendingTaskOpenTargetPreference';

beforeEach(() => {
  mocks.setBotGlobalModelChain.mockClear();
  mocks.resetBotGlobalModelChain.mockReset();
  mocks.customized = true;
  _resetBotPendingTaskOpenTargetPreferenceForTests();
  localStorage.removeItem(BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY);
});

afterEach(() => {
  cleanup();
  _resetBotPendingTaskOpenTargetPreferenceForTests();
  localStorage.removeItem(BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY);
});

describe('设置 › 伙伴', () => {
  it('anchors the permission guide without a control', () => {
    const { container } = render(<BotsGlobalSettingsSection />);
    const guide = container.querySelector('#settings-bot-permissions');
    expect(guide?.textContent).toContain('bots.globalSettings.permissionsHint');
    expect(guide?.querySelector('button, input, select, [role="switch"]')).toBeNull();
  });

  it('不再摆没人消费的通知开关', () => {
    const { container } = render(<BotsGlobalSettingsSection />);

    const switches = screen.queryAllByRole('switch');
    expect(switches.map((item) => item.getAttribute('aria-label'))).toEqual(['bots.globalSettings.showReplyTarget']);
    fireEvent.click(switches[0]!);
    expect(localStorage.getItem('bots.chat.showReplyTarget')).toBe('true');
    fireEvent.click(switches[0]!);
    expect(localStorage.getItem('bots.chat.showReplyTarget')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(container.textContent).not.toContain('quietHours');
    expect(container.textContent).not.toContain('notifications.banner');
    expect(container.textContent).not.toContain('notifications.sound');
  });

  it('连假的通知状态文案也不保留', () => {
    const { container } = render(<BotsGlobalSettingsSection />);

    expect(container.textContent).not.toContain('bots.globalSettings.notifications.title');
    expect(container.textContent).not.toContain('bots.globalSettings.notifications.note');
  });

  it('不再摆导入/导出(portability 已整段砍除)', () => {
    const { container } = render(<BotsGlobalSettingsSection />);

    expect(container.textContent).not.toContain('bots.globalSettings.portability');
    expect(container.textContent).not.toContain('bots.portability');
  });

  it('does not offer the retired global model chain or reset action', () => {
    render(<BotsGlobalSettingsSection />);
    expect(screen.queryByText('model-chain-editor')).toBeNull();
    expect(screen.queryByText('restore-default')).toBeNull();
    expect(mocks.setBotGlobalModelChain).not.toHaveBeenCalled();
  });

  it('persists and syncs the default left-click open target for buddy pending tasks', () => {
    localStorage.removeItem('bots.sidebar.pendingTaskOpenTarget');
    render(<BotsGlobalSettingsSection />);

    const splitOption = screen.getByRole('radio', { name: 'bots.globalSettings.pendingTaskOpenTarget.options.split' });
    const mainOption = screen.getByRole('radio', { name: 'bots.globalSettings.pendingTaskOpenTarget.options.main' });
    expect(splitOption.getAttribute('aria-checked')).toBe('true');
    expect(mainOption.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(mainOption);
    expect(localStorage.getItem('bots.sidebar.pendingTaskOpenTarget')).toBe('main');
    expect(mainOption.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(splitOption);
    expect(localStorage.getItem('bots.sidebar.pendingTaskOpenTarget')).toBeNull();
    expect(splitOption.getAttribute('aria-checked')).toBe('true');

    localStorage.setItem('bots.sidebar.pendingTaskOpenTarget', 'main');
    fireEvent(window, new StorageEvent('storage', { key: 'bots.sidebar.pendingTaskOpenTarget', newValue: 'main' }));
    expect(mainOption.getAttribute('aria-checked')).toBe('true');

    localStorage.removeItem('bots.sidebar.pendingTaskOpenTarget');
    fireEvent(window, new StorageEvent('storage', { key: 'bots.sidebar.pendingTaskOpenTarget', newValue: null }));
    expect(splitOption.getAttribute('aria-checked')).toBe('true');
  });

  it('preserves the in-memory open target when localStorage writes throw while reads succeed', () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    try {
      render(<BotsGlobalSettingsSection />);
      const splitOption = screen.getByRole('radio', { name: 'bots.globalSettings.pendingTaskOpenTarget.options.split' });
      const mainOption = screen.getByRole('radio', { name: 'bots.globalSettings.pendingTaskOpenTarget.options.main' });
      expect(splitOption.getAttribute('aria-checked')).toBe('true');

      fireEvent.click(mainOption);
      expect(localStorage.getItem(BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY)).toBeNull();
      expect(getBotPendingTaskOpenTarget()).toBe('main');
      expect(mainOption.getAttribute('aria-checked')).toBe('true');
      expect(splitOption.getAttribute('aria-checked')).toBe('false');

      fireEvent(window, new StorageEvent('storage', { key: 'unrelated.key', newValue: 'x' }));
      expect(getBotPendingTaskOpenTarget()).toBe('main');
      expect(mainOption.getAttribute('aria-checked')).toBe('true');

      fireEvent(window, new StorageEvent('storage', { key: BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY, newValue: null }));
      expect(getBotPendingTaskOpenTarget()).toBe('split');
      expect(splitOption.getAttribute('aria-checked')).toBe('true');

      setItemSpy.mockRestore();
      fireEvent.click(mainOption);
      expect(localStorage.getItem(BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY)).toBe('main');
      expect(mainOption.getAttribute('aria-checked')).toBe('true');

      const removeItemSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
        throw new DOMException('SecurityError', 'SecurityError');
      });
      try {
        fireEvent.click(splitOption);
        expect(localStorage.getItem(BOT_PENDING_TASK_OPEN_TARGET_STORAGE_KEY)).toBe('main');
        expect(getBotPendingTaskOpenTarget()).toBe('split');
        expect(splitOption.getAttribute('aria-checked')).toBe('true');
      } finally {
        removeItemSpy.mockRestore();
      }
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
