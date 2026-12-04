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
import { liveScreenStream } from '../liveScreenStream';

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

  it('invalidates static liveScreenStream canvas frames across privacy epoch transitions until a fresh frame actually paints', async () => {
    vi.useFakeTimers();
    const clearRect = vi.fn();
    const drawImage = vi.fn();
    let lastDrawn = '';
    const fakeContext = {
      setTransform: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage: (...args: unknown[]) => {
        drawImage(...args);
        if (args[0] && typeof args[0] === 'object' && 'tag' in (args[0] as Record<string, unknown>)) {
          lastDrawn = String((args[0] as { tag: string }).tag);
        }
      },
      clearRect: (...args: unknown[]) => {
        clearRect(...args);
        lastDrawn = '';
      },
      save: vi.fn(),
      restore: vi.fn(),
      globalCompositeOperation: 'source-over',
    };
    const fakeTrack = { requestFrame: vi.fn(), stop: vi.fn() };
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      if (tagName.toLowerCase() === 'canvas') {
        return {
          width: 2,
          height: 2,
          getContext: () => fakeContext,
          captureStream: () => ({ getVideoTracks: () => [fakeTrack] }),
          toDataURL: () => `data:image/jpeg;base64,${Buffer.from(lastDrawn).toString('base64')}`,
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tagName);
    }) as typeof document.createElement);

    let frameSeq = 0;
    const origCreateImageBitmap = globalThis.createImageBitmap;
    (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = vi.fn(async () => ({
      tag: `frame-${++frameSeq}`,
      width: 320,
      height: 180,
      close: vi.fn(),
    }));

    const pendingReads: Array<(value: Uint8Array[] | null) => void> = [];
    const read = vi.fn(
      () =>
        new Promise<Uint8Array[] | null>((resolve) => {
          pendingReads.push(resolve);
        }),
    );

    try {
      const startPromise = liveScreenStream(read, () => true, vi.fn());
      // Deliver initial JPEG frame (0x04 + bytes) painted at privacyEpoch 0.
      pendingReads.shift()!([new Uint8Array([0x04, 0xff, 0xd8, 0xff, 0xd9])]);
      const live = await startPromise;

      // Static frame painted at epoch 0 exports cleanly at epoch 0.
      expect(live.frame(0)).toBe(Buffer.from('frame-1').toString('base64'));

      // Host transitions through lock / privacy cover / sensitive handoff (epoch advances to 2),
      // while plugin screen stays static (no new frame sent). Export must invalidate old canvas
      // and return null — even after REFRESH_MS timer ticks.
      expect(live.frame(2)).toBeNull();
      expect(clearRect).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(live.frame(2)).toBeNull();

      // Once a genuinely new plugin frame paints AFTER recovery, export succeeds with the new frame.
      expect(pendingReads.length).toBeGreaterThan(0);
      pendingReads.shift()!([new Uint8Array([0x04, 0xff, 0xd8, 0x01, 0xff, 0xd9])]);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(live.frame(2)).toBe(Buffer.from('frame-2').toString('base64'));

      live.stop();
    } finally {
      pendingReads.forEach((resolve) => resolve(null));
      (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap;
      vi.useRealTimers();
    }
  });
});
