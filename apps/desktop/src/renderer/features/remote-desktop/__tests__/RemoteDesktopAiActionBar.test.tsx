/**
 * @vitest-environment jsdom
 *
 * 测试价值
 * - 生产入口与可观察结果：经真实 RemoteDesktopAiActionBar 组件与 applyScreenshotComposeRequest 入口，
 *   验证敏感 input-handoff 密码输入态下抓帧按钮强制禁用且不触发回调；非敏感态下抓帧与交还 Agent
 *   分别触发对应动作，且任务交接链路将远控画面与交还信号准确落到目标/当前任务草稿并保持原草稿不丢。
 * - Bug／规则依据：docs/product-rules/input-handoff.md（密码输入态不留痕红线）与
 *   docs/dev-rules/protocol-compatibility/remote-desktop-thumbnail-wall.md。
 * - 现有覆盖缺口：新增远控直连 AI 快捷介入动作条与 remote-frame / remote-hand-back 交接分支，
 *   现有 screenshotTaskHandoff.test.ts 未覆盖。
 * - 最小失败输入：sensitiveHandoffActive=true 时点击抓帧仍触发 onSendFrameToTask；
 *   remote-frame 未写入指定 targetSessionId 草稿；remote-hand-back 未触发自动发送。
 * - tier：unit（jsdom 组件渲染 + 真实 composerDraftStore / composerActionsBus）。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import {
  clearDraft,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';
import { takeComposerSubmitRequest } from '@/lib/composerActionsBus';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { applyScreenshotComposeRequest } from '@/features/region-screenshot/screenshotTaskHandoff';
import { RemoteDesktopAiActionBar } from '../RemoteDesktopAiActionBar';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
    }),
  };
});

describe('RemoteDesktopAiActionBar', () => {
  afterEach(() => {
    cleanup();
    clearDraft('session-42');
    clearDraft('session-active');
    takeComposerSubmitRequest('session-42');
    takeComposerSubmitRequest('session-active');
  });

  it('strictly disables frame capture during sensitive input-handoff while keeping hand-back actionable', async () => {
    const onSendFrame = vi.fn(async () => {});
    const onHandBack = vi.fn(async () => {});

    render(
      <Tooltip.Provider>
        <RemoteDesktopAiActionBar
          ready
          closing={false}
          sensitiveHandoffActive
          onSendFrameToTask={onSendFrame}
          onHandBackToAgent={onHandBack}
        />
      </Tooltip.Provider>,
    );

    const sendBtn = screen.getByTestId('remote-desktop-ai-send-frame') as HTMLButtonElement;
    const handBackBtn = screen.getByTestId('remote-desktop-ai-hand-back') as HTMLButtonElement;

    expect(sendBtn.disabled).toBe(true);
    fireEvent.click(sendBtn);
    expect(onSendFrame).not.toHaveBeenCalled();

    expect(handBackBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(handBackBtn);
    });
    expect(onHandBack).toHaveBeenCalledTimes(1);
  });

  it('triggers frame capture and hand-back in normal remote desktop mode', async () => {
    const onSendFrame = vi.fn(async () => {});
    const onHandBack = vi.fn(async () => {});

    render(
      <Tooltip.Provider>
        <RemoteDesktopAiActionBar
          ready
          closing={false}
          sensitiveHandoffActive={false}
          onSendFrameToTask={onSendFrame}
          onHandBackToAgent={onHandBack}
        />
      </Tooltip.Provider>,
    );

    const sendBtn = screen.getByTestId('remote-desktop-ai-send-frame') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(sendBtn);
    });
    expect(onSendFrame).toHaveBeenCalledTimes(1);
  });

  it('hands off remote-frame and remote-hand-back to the target or active session through screenshotTaskHandoff', () => {
    const navigate = vi.fn();
    setDataOwnerGeneration('owner-a', 1);
    setComposerDraftOwner('owner-a');
    const ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };

    saveDraft('session-42', {
      text: plainTextToTiptapDoc('existing draft note'),
      attachments: [],
    });

    applyScreenshotComposeRequest(
      {
        id: 'frame-1',
        ownerStamp,
        action: 'remote-frame',
        url: 'cindy-media://blobs/frame-1.png',
        filename: 'remote-frame.png',
        bytes: 12000,
        width: 640,
        height: 360,
        targetSessionId: 'session-42',
      },
      navigate,
      '/cc-agent/other',
    );

    expect(navigate).toHaveBeenCalledWith('/cc-agent/session-42');
    const draft = getDraft('session-42');
    expect(draft?.attachments).toHaveLength(1);
    expect(draft?.attachments[0]?.url).toBe('cindy-media://blobs/frame-1.png');

    applyScreenshotComposeRequest(
      {
        id: 'handback-1',
        ownerStamp,
        action: 'remote-hand-back',
        url: '',
        filename: '',
        bytes: 0,
        width: 0,
        height: 0,
      },
      navigate,
      '/cc-agent/session-active',
    );

    expect(navigate).toHaveBeenCalledWith('/cc-agent/session-active');
    const submitted = takeComposerSubmitRequest('session-active');
    expect(submitted?.storageKey).toBe('session-active');
  });

  it('renders both AI bar actions as direct toolbar items so flex wrapping avoids narrow-window overlap', () => {
    render(
      <Tooltip.Provider>
        <RemoteDesktopAiActionBar
          ready
          closing={false}
          sensitiveHandoffActive={false}
          onSendFrameToTask={vi.fn(async () => {})}
          onHandBackToAgent={vi.fn(async () => {})}
        />
      </Tooltip.Provider>,
    );
    const bar = screen.getByTestId('remote-desktop-ai-action-bar');
    expect(bar.className).toContain('remote-viewer-ai-bar');
    expect(bar.children.length).toBe(2);
    expect(screen.getByTestId('remote-desktop-ai-send-frame')).toBeTruthy();
    expect(screen.getByTestId('remote-desktop-ai-hand-back')).toBeTruthy();
  });

  it('hides frame capture when viewing a plugin live screen while keeping hand-back actionable', async () => {
    const onSendFrame = vi.fn(async () => {});
    const onHandBack = vi.fn(async () => {});

    render(
      <Tooltip.Provider>
        <RemoteDesktopAiActionBar
          ready
          closing={false}
          sensitiveHandoffActive={false}
          frameCaptureSupported={false}
          onSendFrameToTask={onSendFrame}
          onHandBackToAgent={onHandBack}
        />
      </Tooltip.Provider>,
    );

    expect(screen.queryByTestId('remote-desktop-ai-send-frame')).toBeNull();
    const handBackBtn = screen.getByTestId('remote-desktop-ai-hand-back') as HTMLButtonElement;
    expect(handBackBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(handBackBtn);
    });
    expect(onHandBack).toHaveBeenCalledTimes(1);
    expect(onSendFrame).not.toHaveBeenCalled();
  });
});
