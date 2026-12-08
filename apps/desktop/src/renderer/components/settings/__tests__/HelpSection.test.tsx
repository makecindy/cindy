// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  officialCommunityGroupAddress,
  officialCommunityGroupShareUrl,
} from '@cindy/maker-shared/official-community-group';
import { CURRENT_CINDY_REGION } from '../../../../shared/brandRegion';

const authUserRef = vi.hoisted(() => ({ current: null as { id: string } | null }));
const requestPublicGroup = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ error: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => authUserRef.current,
}));
vi.mock('@/features/bots/ChatInviteHost', () => ({
  requestPublicGroup,
}));
vi.mock('@/lib/toast', () => ({
  toast,
}));

import { HelpSection } from '../HelpSection';

const openExternal = vi.fn();

/**
 * 测试价值
 * - 生产入口与可观察结果：HelpSection；帮助页「Cindy 反馈交流群」卡在已登录时调用 requestPublicGroup('cindy') 原地加入，
 *   未登录时回退用系统浏览器打开对应区域 /g/cindy 链接并在失败时弹 toast。
 * - Bug／规则依据：产品需求（帮助页与日志反馈形成官方交流群闭环）。
 * - 现有覆盖缺口：HelpSection 此前无独立行为单测。
 * - 最小失败输入：已登录误跳浏览器，或未登录点击未打开区域分享链接。
 * - tier：unit（jsdom）。
 */
describe('HelpSection community group card', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authUserRef.current = null;
    openExternal.mockResolvedValue({ success: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'darwin',
      openExternal,
    };
  });

  afterEach(() => cleanup());

  it('opens the official community group in-app when signed in', () => {
    authUserRef.current = { id: 'user-1' };
    render(<HelpSection onAskHelp={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.help.joinCommunity' }));
    expect(requestPublicGroup).toHaveBeenCalledExactlyOnceWith(
      officialCommunityGroupAddress(CURRENT_CINDY_REGION),
    );
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('falls back to opening the regional share link externally when signed out', async () => {
    render(<HelpSection onAskHelp={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.help.joinCommunity' }));
    await waitFor(() =>
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(
        officialCommunityGroupShareUrl(CURRENT_CINDY_REGION),
      ),
    );
    expect(requestPublicGroup).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows an error toast when external open fails while signed out', async () => {
    openExternal.mockResolvedValueOnce({ success: false });
    render(<HelpSection onAskHelp={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.help.joinCommunity' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.social.openFailed'));
  });
});
