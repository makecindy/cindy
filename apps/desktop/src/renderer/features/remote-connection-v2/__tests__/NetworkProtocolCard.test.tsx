// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：NetworkProtocolCard（设置 → 远程连接协议卡）；当本机开启 Agent-Net
 *   但官方服务端拒绝身份时，展示明确原因文案、保持协议选中 Agent-Net、提供「重新加入 Agent-Net」
 *   按钮，并按 rejoin 返回的 rejoined / requires-approval 给出对应提示。
 * - Bug／规则依据：issue #16270 —— 被拒端（Mac）无任何界面提示导致长期静默回退 Device Link，
 *   对端（Win）开启 Agent-Net 后在断网重连时因防降级校验拒绝连接却误报离线。
 * - 现有覆盖缺口：此前无 NetworkProtocolCard 的身份被拒提示与重新加入交互单测。
 * - 最小失败输入：v2.enabled=true 且 identityRefused=true（含 reenrollment-approval 与 refused 两种原因），
 *   点击重新加入分别返回 rejoined 与 requires-approval。
 * - tier：unit（jsdom 组件，mock IPC 与 toast）。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: toastMock,
}));

import { NetworkProtocolCard } from '../NetworkProtocolCard';

describe('NetworkProtocolCard identity refusal visibility', () => {
  afterEach(() => {
    cleanup();
    toastMock.success.mockReset();
    toastMock.error.mockReset();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('shows reenrollment-approval reason and rejoins cleanly when server accepts', async () => {
    const rejoin = vi.fn(async () => ({ agentNet: 'rejoined' as const }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { rejoin },
    };

    render(
      <NetworkProtocolCard
        v2={{
          enabled: true,
          setEnabled: vi.fn(),
          changedBy: null,
          removed: false,
          identityRefused: true,
          identityRefusedReason: 'reenrollment-approval',
        }}
      />,
    );

    expect(screen.getByText('settings.remoteControl.v2.refusedNeedsApproval')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'settings.remoteControl.v2.refusedRejoin' });
    fireEvent.click(button);

    await waitFor(() => expect(rejoin).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('settings.devices.rejoin.done'));
  });

  it('guides the user to remove the stale device first when rejoin returns requires-approval', async () => {
    const rejoin = vi.fn(async () => ({ agentNet: 'requires-approval' as const }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { rejoin },
    };

    render(
      <NetworkProtocolCard
        v2={{
          enabled: true,
          setEnabled: vi.fn(),
          changedBy: null,
          removed: false,
          identityRefused: true,
          identityRefusedReason: 'refused',
        }}
      />,
    );

    expect(screen.getByText('settings.remoteControl.v2.refused')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.remoteControl.v2.refusedRejoin' }));

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        'settings.remoteControl.v2.refusedRejoinRequiresRemoval',
      ),
    );
  });
});
