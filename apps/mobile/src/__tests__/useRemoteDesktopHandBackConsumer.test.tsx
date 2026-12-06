// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：经真实 useRemoteDesktopHandBackConsumer + composerAttachmentInbox
 *   入口，验证草稿恢复中、消息编辑提交中、已有发送在途中、以及 ref 级发送锁竞态时不会先删信箱
 *   导致交还指令静默丢失；发送恢复就绪后自动且仅发送一次；交还发送在途期间重复聚焦或重渲染
 *   不重发；切账号时丢弃旧账号指令。
 * - Bug／规则依据：PR #15383 评审指出原 useFocusEffect 先 drain 再调 send，遇到 send 早期返回
 *   时会静默丢失用户「交还 Agent」指令。
 * - 现有覆盖缺口：原有查看器单测只断言写入信箱，未覆盖真实会话消费入口在 send 繁忙/未就绪
 *   后的保留与单次重放。
 * - 最小失败输入：composerDraftHydrated=false / messageEditSubmitting=true / sending=true 时
 *   聚焦会话页，随后恢复就绪并多次重渲染/重聚焦。
 * - tier：unit（jsdom React 渲染，无真实网络或原生模块）。
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRemoteDesktopHandBackInbox,
  peekRemoteDesktopHandBack,
  queueRemoteDesktopHandBack,
} from '@/session/composerAttachmentInbox';
import {
  useRemoteDesktopHandBackConsumer,
  type UseRemoteDesktopHandBackConsumerParams,
} from '@/session/useRemoteDesktopHandBackConsumer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  clearRemoteDesktopHandBackInbox();
});

interface HarnessState {
  sessionId: string;
  accountKey: string | null;
  focused: boolean;
  canUseComposer: boolean;
  composerDraftHydrated: boolean;
  hasDevice: boolean;
  hasSession: boolean;
  sending: boolean;
  messageEditSubmitting: boolean;
  modelSheetOpen: boolean;
  sendHandBack: UseRemoteDesktopHandBackConsumerParams['sendHandBack'];
}

function mountConsumer(initial: Partial<HarnessState> = {}) {
  const defaultSend = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
    async (_text, callbacks) => {
      callbacks.onEntered();
      callbacks.onAccepted();
      return true;
    },
  );
  let state: HarnessState = {
    sessionId: 'sess-1',
    accountKey: 'user-1:1',
    focused: true,
    canUseComposer: true,
    composerDraftHydrated: true,
    hasDevice: true,
    hasSession: true,
    sending: false,
    messageEditSubmitting: false,
    modelSheetOpen: false,
    sendHandBack: defaultSend,
    ...initial,
  };

  function Harness({ value }: { value: HarnessState }) {
    useRemoteDesktopHandBackConsumer(value);
    return null;
  }

  const root = createRoot(document.createElement('div'));
  const rerender = (patch: Partial<HarnessState> = {}) => {
    state = { ...state, ...patch };
    act(() => {
      root.render(createElement(Harness, { value: state }));
    });
  };
  const unmount = () => {
    act(() => {
      root.unmount();
    });
  };
  cleanups.push(unmount);
  rerender();
  return { rerender, unmount, defaultSend, get state() { return state; } };
}

describe('useRemoteDesktopHandBackConsumer', () => {
  it('preserves queued hand-back during draft hydration, edit submit, and concurrent send, then sends exactly once when ready', async () => {
    const sentTexts: string[] = [];
    const sendHandBack = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
      async (text, callbacks) => {
        callbacks.onEntered();
        sentTexts.push(text);
        callbacks.onAccepted();
        return true;
      },
    );

    queueRemoteDesktopHandBack('sess-1', {
      accountKey: 'user-1:1',
      text: '已手动处理完成，请继续',
    });

    // 1) Focus arrives while draft is still hydrating.
    const harness = mountConsumer({
      composerDraftHydrated: false,
      messageEditSubmitting: true,
      sending: true,
      sendHandBack,
    });
    expect(sendHandBack).not.toHaveBeenCalled();
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')?.text).toBe('已手动处理完成，请继续');

    // 2) Draft finishes hydrating, but message edit submission is still running.
    harness.rerender({ composerDraftHydrated: true });
    expect(sendHandBack).not.toHaveBeenCalled();
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).not.toBeNull();

    // 3) Edit submit finishes, but another send is still in flight.
    harness.rerender({ messageEditSubmitting: false });
    expect(sendHandBack).not.toHaveBeenCalled();
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).not.toBeNull();

    // 4) In-flight send completes -> hand-back fires ONCE and inbox is consumed.
    harness.rerender({ sending: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sendHandBack).toHaveBeenCalledTimes(1);
    expect(sentTexts).toEqual(['已手动处理完成，请继续']);
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).toBeNull();

    // 5) Subsequent blur/focus and re-renders never resend.
    harness.rerender({ focused: false });
    harness.rerender({ focused: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sendHandBack).toHaveBeenCalledTimes(1);
  });

  it('keeps the entry when send() returns early on a ref-level busy lock and retries once busy state clears', async () => {
    let refBusy = true;
    const acceptedTexts: string[] = [];
    const sendHandBack = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
      async (text, callbacks) => {
        // Simulates `[sessionId].tsx` lines 7226-7246 early return before `onMessageEntered`.
        if (refBusy) return undefined;
        callbacks.onEntered();
        acceptedTexts.push(text);
        callbacks.onAccepted();
        return true;
      },
    );

    queueRemoteDesktopHandBack('sess-1', {
      accountKey: 'user-1:1',
      text: '继续执行任务',
    });

    const harness = mountConsumer({ sendHandBack });
    await act(async () => {
      await Promise.resolve();
    });
    // First attempt returned early without entering -> inbox MUST retain the signal.
    expect(sendHandBack).toHaveBeenCalledTimes(1);
    expect(acceptedTexts).toHaveLength(0);
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')?.text).toBe('继续执行任务');

    // Concurrent send finishes (`sending` flips true -> false) and ref lock releases.
    harness.rerender({ sending: true });
    refBusy = false;
    harness.rerender({ sending: false });
    await act(async () => {
      await Promise.resolve();
    });

    expect(sendHandBack).toHaveBeenCalledTimes(2);
    expect(acceptedTexts).toEqual(['继续执行任务']);
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).toBeNull();
  });

  it('does not double-send when focus or props churn while the hand-back send itself is awaiting durable commit', async () => {
    let resolveCommit!: () => void;
    const sendHandBack = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
      async (_text, callbacks) => {
        callbacks.onEntered();
        await new Promise<void>((resolve) => {
          resolveCommit = resolve;
        });
        callbacks.onAccepted();
        return true;
      },
    );

    queueRemoteDesktopHandBack('sess-1', {
      accountKey: 'user-1:1',
      text: '登录已完成',
    });

    const harness = mountConsumer({ sendHandBack });
    expect(sendHandBack).toHaveBeenCalledTimes(1);
    // Entry remains in inbox until durable commit confirms acceptance.
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).not.toBeNull();

    // Re-focus while still awaiting commit MUST NOT start a duplicate send.
    harness.rerender({ focused: false });
    harness.rerender({ focused: true });
    expect(sendHandBack).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCommit();
      await Promise.resolve();
    });
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).toBeNull();

    // Another focus after completion MUST NOT resend.
    harness.rerender({ focused: false });
    harness.rerender({ focused: true });
    expect(sendHandBack).toHaveBeenCalledTimes(1);
  });

  it('preserves the entry without tight-looping when send() rejects due to a hidden model sheet, then delivers after sheet closes', async () => {
    let modelHidden = true;
    const delivered: string[] = [];
    const sendHandBack = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
      async (text, callbacks) => {
        callbacks.onEntered();
        if (modelHidden) return false;
        delivered.push(text);
        callbacks.onAccepted();
        return true;
      },
    );

    queueRemoteDesktopHandBack('sess-1', {
      accountKey: 'user-1:1',
      text: '可以继续了',
    });

    const harness = mountConsumer({ sendHandBack });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sendHandBack).toHaveBeenCalledTimes(1);
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')?.text).toBe('可以继续了');

    // `send()` toggling `sending: true -> false` after rejection must NOT tight-loop.
    harness.rerender({ sending: true });
    harness.rerender({ sending: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sendHandBack).toHaveBeenCalledTimes(1);

    // User opens model sheet, picks a valid model, and closes sheet -> retries and delivers once.
    harness.rerender({ modelSheetOpen: true });
    modelHidden = false;
    harness.rerender({ modelSheetOpen: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sendHandBack).toHaveBeenCalledTimes(2);
    expect(delivered).toEqual(['可以继续了']);
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).toBeNull();
  });

  it('discards cross-account hand-back signals without sending', async () => {
    queueRemoteDesktopHandBack('sess-1', {
      accountKey: 'user-1:1',
      text: '旧账号指令',
    });

    const harness = mountConsumer({ accountKey: 'user-2:1' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(harness.defaultSend).not.toHaveBeenCalled();
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).toBeNull();
  });

  it('delivers exactly once across unmount and remount while durable outbox persistence is pending', async () => {
    // Case A: Instance 1 enters durable outbox persistence -> unmounts -> Instance 2 mounts
    // while persistence is still pending -> Instance 2 must NOT send a duplicate ->
    // persistence resolves -> accepted count === 1 and inbox is empty.
    let resolvePersist!: () => void;
    const committed: Array<{ text: string; clientId: string }> = [];
    const send1 = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
      async (text, callbacks) => {
        callbacks.onEntered();
        await new Promise<void>((resolve) => {
          resolvePersist = resolve;
        });
        committed.push({ text, clientId: callbacks.clientId });
        callbacks.onAccepted();
        return true;
      },
    );
    const send2 = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
      async (text, callbacks) => {
        callbacks.onEntered();
        committed.push({ text, clientId: callbacks.clientId });
        callbacks.onAccepted();
        return true;
      },
    );

    queueRemoteDesktopHandBack('sess-1', {
      accountKey: 'user-1:1',
      text: '已人工操作完，继续',
    });

    const firstMount = mountConsumer({ sendHandBack: send1 });
    expect(send1).toHaveBeenCalledTimes(1);

    // Unmount first session screen instance while durable outbox persistence is still pending.
    firstMount.unmount();

    // Remount target session screen while first commit is still pending: shared inbox claim blocks duplicate.
    const secondMount = mountConsumer({ sendHandBack: send2 });
    await act(async () => {
      await Promise.resolve();
    });
    expect(send2).not.toHaveBeenCalled();

    // Pending outbox persistence completes -> consumes shared inbox entry; second mount never resends.
    await act(async () => {
      resolvePersist();
      await Promise.resolve();
    });
    expect(committed).toHaveLength(1);
    expect(committed[0]?.text).toBe('已人工操作完，继续');
    expect(send2).not.toHaveBeenCalled();
    expect(peekRemoteDesktopHandBack('sess-1', 'user-1:1')).toBeNull();
    secondMount.rerender({ focused: false });
    secondMount.rerender({ focused: true });
    expect(send2).not.toHaveBeenCalled();
    secondMount.unmount();

    // Case B: Instance 1 unmounts while persistence is pending, Instance 2 mounts, then
    // Instance 1 fails before committing -> claim releases and wakes Instance 2, which
    // delivers ONCE using the EXACT SAME stable idempotent clientId.
    let rejectPersist!: (err: Error) => void;
    const seenClientIds: string[] = [];
    const acceptedAfterFail: Array<{ text: string; clientId: string }> = [];
    const failingSend1 = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
      async (_text, callbacks) => {
        seenClientIds.push(callbacks.clientId);
        callbacks.onEntered();
        await new Promise<void>((_resolve, reject) => {
          rejectPersist = reject;
        });
        return false;
      },
    );
    const recoverySend2 = vi.fn<UseRemoteDesktopHandBackConsumerParams['sendHandBack']>(
      async (text, callbacks) => {
        seenClientIds.push(callbacks.clientId);
        callbacks.onEntered();
        acceptedAfterFail.push({ text, clientId: callbacks.clientId });
        callbacks.onAccepted();
        return true;
      },
    );

    queueRemoteDesktopHandBack('sess-2', {
      accountKey: 'user-1:1',
      text: '失败后由新实例恢复交还',
    });

    const mountA = mountConsumer({ sessionId: 'sess-2', sendHandBack: failingSend1 });
    expect(failingSend1).toHaveBeenCalledTimes(1);
    mountA.unmount();

    const mountB = mountConsumer({ sessionId: 'sess-2', sendHandBack: recoverySend2 });
    await act(async () => {
      await Promise.resolve();
    });
    expect(recoverySend2).not.toHaveBeenCalled();

    await act(async () => {
      rejectPersist(new Error('storage busy'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(recoverySend2).toHaveBeenCalledTimes(1);
    expect(acceptedAfterFail).toHaveLength(1);
    expect(seenClientIds).toHaveLength(2);
    expect(seenClientIds[0]).toBe(seenClientIds[1]);
    expect(peekRemoteDesktopHandBack('sess-2', 'user-1:1')).toBeNull();
    mountB.unmount();
  });
});
