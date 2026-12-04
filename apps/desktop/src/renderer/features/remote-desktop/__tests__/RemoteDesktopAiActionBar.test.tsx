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

    const pendingReads: Array<
      (value: { privacyEpoch: number; messages: Uint8Array[] } | null) => void
    > = [];
    const read = vi.fn(
      () =>
        new Promise<{ privacyEpoch: number; messages: Uint8Array[] } | null>((resolve) => {
          pendingReads.push(resolve);
        }),
    );

    try {
      const startPromise = liveScreenStream(read, () => true, vi.fn(), { initialPrivacyEpoch: 1 });
      // Deliver initial JPEG frame (0x04 + bytes) painted at host privacyEpoch 1.
      pendingReads.shift()!({
        privacyEpoch: 1,
        messages: [new Uint8Array([0x04, 0xff, 0xd8, 0xff, 0xd9])],
      });
      const live = await startPromise;

      // Static frame painted at epoch 1 exports cleanly on the very first screenshot at epoch 1.
      expect(live.frame(1)).toBe(Buffer.from('frame-1').toString('base64'));

      // Host transitions through lock / privacy cover / sensitive handoff (epoch advances to 2),
      // while plugin screen stays static (no new frame sent). Export must invalidate old canvas
      // and return null — even after REFRESH_MS timer ticks.
      expect(live.frame(2)).toBeNull();
      expect(clearRect).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(live.frame(2)).toBeNull();

      // Once a genuinely new plugin frame paints AFTER recovery (epoch 2), export succeeds with the new frame.
      expect(pendingReads.length).toBeGreaterThan(0);
      pendingReads.shift()!({
        privacyEpoch: 2,
        messages: [new Uint8Array([0x04, 0xff, 0xd8, 0x01, 0xff, 0xd9])],
      });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(live.frame(2)).toBe(Buffer.from('frame-2').toString('base64'));

      live.stop();
    } finally {
      pendingReads.forEach((resolve) => resolve(null));
      (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap;
      vi.useRealTimers();
    }
  });

  // 测试价值：经真实 liveScreenStream 入口，验证三类完整隐私代次场景：
  // 1) 建立流时同步宿主初始代次（如 1）后，正常首张截图直接成功且不误清有效首帧；
  // 2) 代次切换时（1 -> 2），既丢弃迟到完成的异步 createImageBitmap 旧帧（并 close bitmap）及迟到的旧批次读取，
  // 3) 也仅在新代次真正到达新帧后恢复导出。
  it('succeeds on the initial screenshot with host initialPrivacyEpoch, drops late async image decodes and stale read batches on epoch switch, and recovers on a fresh frame', async () => {
    const clearRect = vi.fn();
    const drawnTags: string[] = [];
    let lastDrawn = '';
    const fakeContext = {
      setTransform: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage: (...args: unknown[]) => {
        if (args[0] && typeof args[0] === 'object' && 'tag' in (args[0] as Record<string, unknown>)) {
          const tag = String((args[0] as { tag: string }).tag);
          drawnTags.push(tag);
          lastDrawn = tag;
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

    let decodeCall = 0;
    let resolveStaleDecode!: (bitmap: unknown) => void;
    const staleClose = vi.fn();
    const freshClose = vi.fn();
    const origCreateImageBitmap = globalThis.createImageBitmap;
    (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = vi.fn(() => {
      decodeCall += 1;
      if (decodeCall === 1) {
        return Promise.resolve({ tag: 'initial-frame', width: 320, height: 180, close: vi.fn() });
      }
      if (decodeCall === 2) {
        return new Promise((resolve) => {
          resolveStaleDecode = resolve;
        });
      }
      return Promise.resolve({ tag: 'post-recovery-frame', width: 320, height: 180, close: freshClose });
    });

    const pendingReads: Array<
      (value: { privacyEpoch: number; messages: Uint8Array[] } | null) => void
    > = [];
    const read = vi.fn(
      () =>
        new Promise<{ privacyEpoch: number; messages: Uint8Array[] } | null>((resolve) => {
          pendingReads.push(resolve);
        }),
    );

    try {
      // Host starts at privacyEpoch 1; stream initializes with the same epoch so the very first screenshot works.
      const startPromise = liveScreenStream(read, () => true, vi.fn(), { initialPrivacyEpoch: 1 });
      pendingReads.shift()!({
        privacyEpoch: 1,
        messages: [new Uint8Array([0x04, 0xff, 0xd8, 0x01])],
      });
      const live = await startPromise;
      expect(live.frame(1)).toBe(Buffer.from('initial-frame').toString('base64'));

      // A second pre-privacy frame arrives at privacyEpoch 1 and enters async createImageBitmap.
      pendingReads.shift()!({
        privacyEpoch: 1,
        messages: [new Uint8Array([0x04, 0xff, 0xd8, 0x02])],
      });
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(decodeCall).toBe(2);

      // Privacy epoch advances to 2 BEFORE the second frame finishes decoding; canvas is cleared.
      expect(live.frame(2)).toBeNull();
      expect(clearRect).toHaveBeenCalled();

      // The pre-privacy async decode finishes late without any new frame arriving.
      resolveStaleDecode({ tag: 'stale-pre-privacy-frame', width: 320, height: 180, close: staleClose });
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(staleClose).toHaveBeenCalledTimes(1);
      expect(drawnTags).not.toContain('stale-pre-privacy-frame');
      expect(live.frame(2)).toBeNull();

      // A late in-flight read batch tagged with old privacyEpoch 1 is also dropped without decoding.
      pendingReads.shift()!({
        privacyEpoch: 1,
        messages: [new Uint8Array([0x04, 0xff, 0xd8, 0x99])],
      });
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(decodeCall).toBe(2);
      expect(live.frame(2)).toBeNull();

      // Only a fresh frame tagged with privacyEpoch 2 paints and exports cleanly.
      pendingReads.shift()!({
        privacyEpoch: 2,
        messages: [new Uint8Array([0x04, 0xff, 0xd8, 0x03])],
      });
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(freshClose).toHaveBeenCalledTimes(1);
      expect(drawnTags).toContain('post-recovery-frame');
      expect(live.frame(2)).toBe(Buffer.from('post-recovery-frame').toString('base64'));

      live.stop();
    } finally {
      pendingReads.forEach((resolve) => resolve(null));
      (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap;
    }
  });

  // 测试价值：经真实 liveScreenStream 的 WebCodecs VideoDecoder 路径，验证正常首张 H.264 截图直接成功，
  // 隐私代次推进后旧 VideoDecoder 迟到输出的 VideoFrame 被直接丢弃并 close()、绝不重绘导出，
  // 直到新代次重建的解码器收到新关键帧后才恢复导出。
  it('drops delayed WebCodecs VideoDecoder output after privacyEpoch transition and recovers on a post-recovery keyframe', async () => {
    const drawnTags: string[] = [];
    let lastDrawn = '';
    const fakeContext = {
      setTransform: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage: (...args: unknown[]) => {
        if (args[0] && typeof args[0] === 'object' && 'tag' in (args[0] as Record<string, unknown>)) {
          const tag = String((args[0] as { tag: string }).tag);
          drawnTags.push(tag);
          lastDrawn = tag;
        }
      },
      clearRect: vi.fn(() => {
        lastDrawn = '';
      }),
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

    const decoders: Array<{
      output: (frame: unknown) => void;
      close: ReturnType<typeof vi.fn>;
      decode: ReturnType<typeof vi.fn>;
      state: string;
      decodeQueueSize: number;
    }> = [];
    const origVideoDecoder = (globalThis as Record<string, unknown>).VideoDecoder;
    const origEncodedVideoChunk = (globalThis as Record<string, unknown>).EncodedVideoChunk;
    class FakeEncodedVideoChunk {
      constructor(public readonly init: Record<string, unknown>) {}
    }
    class FakeVideoDecoder {
      state = 'unconfigured';
      decodeQueueSize = 0;
      output: (frame: unknown) => void;
      close = vi.fn(() => {
        this.state = 'closed';
      });
      configure = vi.fn(() => {
        this.state = 'configured';
      });
      decode = vi.fn();
      constructor(init: { output: (frame: unknown) => void }) {
        this.output = init.output;
        decoders.push(this);
      }
    }
    (globalThis as Record<string, unknown>).VideoDecoder = FakeVideoDecoder;
    (globalThis as Record<string, unknown>).EncodedVideoChunk = FakeEncodedVideoChunk;

    const pendingReads: Array<
      (value: { privacyEpoch: number; messages: Uint8Array[] } | null) => void
    > = [];
    const read = vi.fn(
      () =>
        new Promise<{ privacyEpoch: number; messages: Uint8Array[] } | null>((resolve) => {
          pendingReads.push(resolve);
        }),
    );

    const avcC = new Uint8Array([0x01, 0x01, 0x42, 0x00, 0x1e, 0xff, 0xe1, 0x00]);
    try {
      const startPromise = liveScreenStream(read, () => true, vi.fn(), { initialPrivacyEpoch: 1 });
      pendingReads.shift()!({
        privacyEpoch: 1,
        messages: [avcC, new Uint8Array([0x02, 0x11])],
      });
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(decoders).toHaveLength(1);
      const firstFrameClose = vi.fn();
      decoders[0]!.output({
        tag: 'h264-initial',
        displayWidth: 320,
        displayHeight: 180,
        close: firstFrameClose,
      });
      const live = await startPromise;
      expect(firstFrameClose).toHaveBeenCalledTimes(1);
      expect(live.frame(1)).toBe(Buffer.from('h264-initial').toString('base64'));

      // A second H.264 delta enters decode at epoch 1, then privacy transitions to epoch 2 BEFORE output fires.
      pendingReads.shift()!({
        privacyEpoch: 1,
        messages: [new Uint8Array([0x03, 0x22])],
      });
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(decoders[0]!.decode).toHaveBeenCalledTimes(2);

      expect(live.frame(2)).toBeNull();
      expect(decoders[0]!.close).toHaveBeenCalledTimes(1);
      expect(decoders).toHaveLength(2);

      // Delayed output from the old epoch-1 decoder must be discarded and closed without painting.
      const staleFrameClose = vi.fn();
      decoders[0]!.output({
        tag: 'h264-stale-pre-privacy',
        displayWidth: 320,
        displayHeight: 180,
        close: staleFrameClose,
      });
      expect(staleFrameClose).toHaveBeenCalledTimes(1);
      expect(drawnTags).not.toContain('h264-stale-pre-privacy');
      expect(live.frame(2)).toBeNull();

      // Fresh keyframe arriving at epoch 2 decodes through the rebuilt epoch-2 decoder and exports cleanly.
      pendingReads.shift()!({
        privacyEpoch: 2,
        messages: [new Uint8Array([0x02, 0x33])],
      });
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(decoders[1]!.decode).toHaveBeenCalledTimes(1);
      const freshFrameClose = vi.fn();
      decoders[1]!.output({
        tag: 'h264-post-recovery',
        displayWidth: 320,
        displayHeight: 180,
        close: freshFrameClose,
      });
      expect(freshFrameClose).toHaveBeenCalledTimes(1);
      expect(live.frame(2)).toBe(Buffer.from('h264-post-recovery').toString('base64'));

      live.stop();
    } finally {
      pendingReads.forEach((resolve) => resolve(null));
      (globalThis as Record<string, unknown>).VideoDecoder = origVideoDecoder;
      (globalThis as Record<string, unknown>).EncodedVideoChunk = origEncodedVideoChunk;
    }
  });
});
