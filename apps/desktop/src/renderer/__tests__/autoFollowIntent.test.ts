/**
 * autoFollowIntent 单测 — auto-follow 解除 / 恢复判定纯函数。
 *
 * 背景(2026-07 用户实报):流式输出期间上滚一格滚轮(~40px)距底仍 < 100px
 * 阈值,被距离判定认为「在底」,下一帧又被 pinToBottom 钉回,必须快速滚多行
 * 才能停止自动滚动。修复后解除跟随走事件意图(wheel / touch / 键盘),恢复
 * 跟随走「距离 + 向下方向」。三个纯函数的规则见 autoFollowIntent.ts 模块注释。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import {
  collectKnownUserMessageIds,
  findLastMatching,
  findLastMatchingId,
  resolveEffectiveNearBottom,
  resolveLastUserMessageObservation,
  bumpSendFollowCancelGeneration,
  readSendFollowCancelGeneration,
  shouldApplyFollowLatestRequest,
  shouldBumpSendFollowCancelOnScroll,
  shouldCommitFollowLatestRequest,
  tryRequestFollowLatest,
  requestFollowLatest,
  readFollowLatestRequestKey,
  resolveNearBottomOnScroll,
  resolveRenderPinDecision,
  resolveSendWindowHandoff,
  resolveWindowCoverageLossAction,
  selectTailUserMessageId,
  isVerticalScrollbarPress,
  shouldRepinOnDownIntent,
  shouldRepinOnWheel,
  shouldUnpinOnScrollbarDrag,
  shouldUnpinOnUpIntent,
  shouldUnpinOnWheel,
  REPIN_AT_BOTTOM_PX,
  UNPIN_MIN_SCROLLABLE_PX,
} from '../components/chat/autoFollowIntent';

/** 可滚容器的基准几何:内容 2000px,视口 800px。 */
const SCROLLABLE = { scrollHeight: 2000, clientHeight: 800 };

describe('shouldUnpinOnWheel', () => {
  it('向上滚动(deltaY < 0)且容器可滚 → 解除', () => {
    expect(shouldUnpinOnWheel({ deltaX: 0, deltaY: -40, ...SCROLLABLE })).toBe(true);
  });

  it('哪怕只上滚 1px 也解除 — 修复主诉求:一行即停,不看距离阈值', () => {
    expect(shouldUnpinOnWheel({ deltaX: 0, deltaY: -1, ...SCROLLABLE })).toBe(true);
  });

  it('向下滚动(deltaY > 0)→ 不解除', () => {
    expect(shouldUnpinOnWheel({ deltaX: 0, deltaY: 40, ...SCROLLABLE })).toBe(false);
  });

  it('deltaY === 0(纯水平滚动)→ 不解除', () => {
    expect(shouldUnpinOnWheel({ deltaX: -30, deltaY: 0, ...SCROLLABLE })).toBe(false);
  });

  it('水平为主轴的触控板平移(|deltaX| > |deltaY|)→ 不解除,防横滚抖动误伤', () => {
    expect(shouldUnpinOnWheel({ deltaX: -60, deltaY: -3, ...SCROLLABLE })).toBe(false);
    expect(shouldUnpinOnWheel({ deltaX: 60, deltaY: -3, ...SCROLLABLE })).toBe(false);
  });

  it('对角线滚动垂直分量不小于水平分量 → 解除(>= 边界)', () => {
    expect(shouldUnpinOnWheel({ deltaX: 40, deltaY: -40, ...SCROLLABLE })).toBe(true);
  });

  it('容器不可滚(scrollHeight === clientHeight)→ 不解除,避免永久失去跟随', () => {
    expect(
      shouldUnpinOnWheel({ deltaX: 0, deltaY: -40, scrollHeight: 800, clientHeight: 800 }),
    ).toBe(false);
  });

  it('sub-pixel 圆整(差 1px 内)仍视为不可滚', () => {
    expect(
      shouldUnpinOnWheel({
        deltaX: 0,
        deltaY: -40,
        scrollHeight: 800 + UNPIN_MIN_SCROLLABLE_PX,
        clientHeight: 800,
      }),
    ).toBe(false);
  });
});

describe('shouldRepinOnWheel', () => {
  it('向下滚动且已贴死底部 → 恢复', () => {
    expect(shouldRepinOnWheel({ deltaX: 0, deltaY: 40, distanceFromBottom: 0 })).toBe(true);
    expect(
      shouldRepinOnWheel({ deltaX: 0, deltaY: 1, distanceFromBottom: REPIN_AT_BOTTOM_PX }),
    ).toBe(true);
  });

  it('向上滚动 → 不恢复', () => {
    expect(shouldRepinOnWheel({ deltaX: 0, deltaY: -40, distanceFromBottom: 0 })).toBe(false);
  });

  it('距底超过贴死阈值(刚上滚一格的残留)→ 不恢复,防回弹翻回', () => {
    expect(shouldRepinOnWheel({ deltaX: 0, deltaY: 40, distanceFromBottom: 40 })).toBe(false);
    expect(
      shouldRepinOnWheel({ deltaX: 0, deltaY: 40, distanceFromBottom: REPIN_AT_BOTTOM_PX + 1 }),
    ).toBe(false);
  });

  it('水平为主轴的触控板平移 → 不恢复', () => {
    expect(shouldRepinOnWheel({ deltaX: 60, deltaY: 3, distanceFromBottom: 0 })).toBe(false);
  });
});

describe('shouldRepinOnDownIntent', () => {
  it('已贴死底部 → 恢复(方向由 caller 保证)', () => {
    expect(shouldRepinOnDownIntent({ distanceFromBottom: 0 })).toBe(true);
    expect(shouldRepinOnDownIntent({ distanceFromBottom: REPIN_AT_BOTTOM_PX })).toBe(true);
  });

  it('距底超过贴死阈值 → 不恢复', () => {
    expect(shouldRepinOnDownIntent({ distanceFromBottom: REPIN_AT_BOTTOM_PX + 1 })).toBe(false);
  });
});

describe('shouldUnpinOnScrollbarDrag', () => {
  it('指针按下且上移过死区 → 解除', () => {
    expect(
      shouldUnpinOnScrollbarDrag({
        pointerDown: true,
        scrollDelta: -2,
        directionDeadZonePx: 1,
      }),
    ).toBe(true);
  });

  it('只按下未移动 / 下移 → 不解除(点滑块不该掐死跟随)', () => {
    expect(
      shouldUnpinOnScrollbarDrag({
        pointerDown: true,
        scrollDelta: 0,
        directionDeadZonePx: 1,
      }),
    ).toBe(false);
    expect(
      shouldUnpinOnScrollbarDrag({
        pointerDown: true,
        scrollDelta: 40,
        directionDeadZonePx: 1,
      }),
    ).toBe(false);
    expect(
      shouldUnpinOnScrollbarDrag({
        pointerDown: true,
        scrollDelta: -1,
        directionDeadZonePx: 1,
      }),
    ).toBe(false);
  });

  it('指针未按下 → 不解除', () => {
    expect(
      shouldUnpinOnScrollbarDrag({
        pointerDown: false,
        scrollDelta: -40,
        directionDeadZonePx: 1,
      }),
    ).toBe(false);
  });
});

describe('isVerticalScrollbarPress', () => {
  it('点在容器自身且 offsetX 落在滚动条槽 → 进入拖拽', () => {
    expect(isVerticalScrollbarPress({ targetIsRoot: true, offsetX: 800, clientWidth: 784 })).toBe(
      true,
    );
    expect(isVerticalScrollbarPress({ targetIsRoot: true, offsetX: 784, clientWidth: 784 })).toBe(
      true,
    );
  });

  it('点在正文后代 / 容器内容区 → 不进入拖拽', () => {
    expect(isVerticalScrollbarPress({ targetIsRoot: false, offsetX: 800, clientWidth: 784 })).toBe(
      false,
    );
    expect(isVerticalScrollbarPress({ targetIsRoot: true, offsetX: 400, clientWidth: 784 })).toBe(
      false,
    );
  });
});

describe('shouldUnpinOnUpIntent', () => {
  it('容器可滚 → 解除(方向语义由 caller 的事件分支保证)', () => {
    expect(shouldUnpinOnUpIntent(SCROLLABLE)).toBe(true);
  });

  it('容器不可滚 → 不解除', () => {
    expect(shouldUnpinOnUpIntent({ scrollHeight: 800, clientHeight: 800 })).toBe(false);
    expect(
      shouldUnpinOnUpIntent({ scrollHeight: 800 + UNPIN_MIN_SCROLLABLE_PX, clientHeight: 800 }),
    ).toBe(false);
  });
});

describe('resolveNearBottomOnScroll', () => {
  const BASE = { thresholdPx: 100, directionDeadZonePx: 1 };

  it('距底超过阈值 + 明确上滚 / 已解除 → false(滚动条拖拽等无 wheel 路径的解除兜底)', () => {
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: true,
        distanceFromBottom: 100,
        scrollDelta: -40,
      }),
    ).toBe(false);
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: 500,
        scrollDelta: 40,
      }),
    ).toBe(false);
  });

  it('已在跟 + 距底越线但未上滚 → 保持跟随(发送后内容长高 / 迟到 pin 的 scroll 不得解除)', () => {
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: true,
        distanceFromBottom: 400,
        scrollDelta: 0,
      }),
    ).toBe(true);
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: true,
        distanceFromBottom: 400,
        scrollDelta: 80,
      }),
    ).toBe(true);
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: true,
        distanceFromBottom: 400,
        scrollDelta: -1,
      }),
    ).toBe(true);
  });

  it('阈值带内 + 原本在跟 → 保持跟随(布局钳位 / 滚动条微拖的被动上移不解除)', () => {
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: true,
        distanceFromBottom: 40,
        scrollDelta: -40,
      }),
    ).toBe(true);
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: true,
        distanceFromBottom: 0,
        scrollDelta: 0,
      }),
    ).toBe(true);
  });

  it('阈值带内 + 已解除 + 上滚事件 → 保持解除(修复核心:意图解除后紧跟的上滚 scroll 事件不得把跟随翻回去)', () => {
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: 40,
        scrollDelta: -40,
      }),
    ).toBe(false);
  });

  it('阈值带内 + 已解除 + 无明确方向(死区内)→ 保持解除', () => {
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: 40,
        scrollDelta: 0,
      }),
    ).toBe(false);
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: 40,
        scrollDelta: 1,
      }),
    ).toBe(false);
  });

  it('已贴死底部 + 已解除 + 非上滚(含 delta≈0)→ 恢复跟随', () => {
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: 0,
        scrollDelta: 0,
      }),
    ).toBe(true);
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: REPIN_AT_BOTTOM_PX,
        scrollDelta: 0,
      }),
    ).toBe(true);
  });

  it('已贴死底部 + 已解除 + 上滚 → 保持解除(1px 上滚解除后的 scroll 不得翻回)', () => {
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: 0,
        scrollDelta: -1,
      }),
    ).toBe(false);
  });

  it('阈值带内 + 已解除 + 明确向下 → 恢复跟随', () => {
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: 40,
        scrollDelta: 2,
      }),
    ).toBe(true);
    expect(
      resolveNearBottomOnScroll({
        ...BASE,
        wasNearBottom: false,
        distanceFromBottom: 99,
        scrollDelta: 400,
      }),
    ).toBe(true);
  });
});

describe('resolveRenderPinDecision', () => {
  it('explicit tail send takes ownership from a restored history anchor', () => {
    expect(
      resolveRenderPinDecision({
        restoring: true,
        newUserSend: true,
        sentFromThisRenderer: true,
        nearBottom: false,
      }),
    ).toEqual({ clearRestoring: true, pinToBottom: true });
  });

  it('restored history remains anchored until an explicit user send', () => {
    expect(
      resolveRenderPinDecision({
        restoring: true,
        newUserSend: false,
        sentFromThisRenderer: false,
        nearBottom: false,
      }),
    ).toEqual({ clearRestoring: false, pinToBottom: false });
  });

  it('keeps ordinary near-bottom auto-follow behavior', () => {
    expect(
      resolveRenderPinDecision({
        restoring: false,
        newUserSend: false,
        sentFromThisRenderer: false,
        nearBottom: true,
      }),
    ).toEqual({ clearRestoring: false, pinToBottom: true });
    expect(
      resolveRenderPinDecision({
        restoring: false,
        newUserSend: false,
        sentFromThisRenderer: false,
        nearBottom: false,
      }),
    ).toEqual({ clearRestoring: false, pinToBottom: false });
  });

  // #2194: IM 渠道 / 手机端 / 定时任务注入的 user 消息没有本端发送意图，
  // 不应夺走视口——按普通新内容处理（贴底才跟随）。
  it('externally injected user message does not steal a scrolled-up viewport', () => {
    expect(
      resolveRenderPinDecision({
        restoring: false,
        newUserSend: true,
        sentFromThisRenderer: false,
        nearBottom: false,
      }),
    ).toEqual({ clearRestoring: false, pinToBottom: false });
  });

  it('externally injected user message still follows while near the bottom', () => {
    expect(
      resolveRenderPinDecision({
        restoring: false,
        newUserSend: true,
        sentFromThisRenderer: false,
        nearBottom: true,
      }),
    ).toEqual({ clearRestoring: false, pinToBottom: true });
  });

  it('externally injected user message does not take ownership from a restored anchor', () => {
    expect(
      resolveRenderPinDecision({
        restoring: true,
        newUserSend: true,
        sentFromThisRenderer: false,
        nearBottom: false,
      }),
    ).toEqual({ clearRestoring: false, pinToBottom: false });
  });
});

describe('selectTailUserMessageId', () => {
  type Item = { type: 'message'; id: string; role: 'user' | 'assistant' };
  const userMessageId = (item: Item | undefined) => (item?.role === 'user' ? item.id : null);
  const oldUser: Item = { type: 'message', id: 'old-user', role: 'user' };
  const newUser: Item = { type: 'message', id: 'new-user', role: 'user' };
  const assistant: Item = { type: 'message', id: 'assistant-tail', role: 'assistant' };

  it('uses the real tail when a bounded window does not cover the end', () => {
    expect(
      selectTailUserMessageId({
        windowCoversEnd: false,
        visibleItems: [oldUser],
        allItems: [oldUser, newUser],
        userMessageId,
      }),
    ).toBe('new-user');
  });

  it('walks back past a real assistant tail to the latest user send', () => {
    expect(
      selectTailUserMessageId({
        windowCoversEnd: false,
        visibleItems: [oldUser],
        allItems: [oldUser, newUser, assistant],
        userMessageId,
      }),
    ).toBe('new-user');
  });

  it('ignores an older visible-tail user when the real tail has no later user', () => {
    expect(
      selectTailUserMessageId({
        windowCoversEnd: false,
        visibleItems: [oldUser],
        allItems: [assistant],
        userMessageId,
      }),
    ).toBeNull();
  });

  it('uses the latest visible user even when the covered tail is assistant', () => {
    expect(
      selectTailUserMessageId({
        windowCoversEnd: true,
        visibleItems: [oldUser, newUser, assistant],
        allItems: [oldUser, newUser, assistant],
        userMessageId,
      }),
    ).toBe('new-user');
  });
});

describe('findLastMatchingId', () => {
  it('returns the last matching id walking from the tail', () => {
    expect(
      findLastMatchingId([{ id: 'a' }, { id: 'b' }, { id: 'c' }], (item) =>
        item.id === 'c' ? null : item.id,
      ),
    ).toBe('b');
    expect(findLastMatchingId([{ id: 'a' }], () => null)).toBeNull();
    expect(
      findLastMatching([{ id: 'a' }, { id: 'b' }], (item) => (item.id === 'b' ? item : null))?.id,
    ).toBe('b');
  });
});

describe('resolveEffectiveNearBottom', () => {
  it('uses the scroll-event decision when the window covers the end', () => {
    expect(
      resolveEffectiveNearBottom({
        windowCoversEnd: true,
        nowNearBottom: true,
        wasNearBottom: false,
      }),
    ).toBe(true);
    expect(
      resolveEffectiveNearBottom({
        windowCoversEnd: true,
        nowNearBottom: false,
        wasNearBottom: true,
      }),
    ).toBe(false);
  });

  it('does not start following at the bottom of a historical slice', () => {
    expect(
      resolveEffectiveNearBottom({
        windowCoversEnd: false,
        nowNearBottom: true,
        wasNearBottom: false,
      }),
    ).toBe(false);
  });

  it('keeps an explicit follow while the window has not yet switched back to the tail', () => {
    expect(
      resolveEffectiveNearBottom({
        windowCoversEnd: false,
        nowNearBottom: true,
        wasNearBottom: true,
      }),
    ).toBe(true);
  });

  it('still drops follow when the user scrolls away during a stale-slice handoff', () => {
    expect(
      resolveEffectiveNearBottom({
        windowCoversEnd: false,
        nowNearBottom: false,
        wasNearBottom: true,
      }),
    ).toBe(false);
  });
});

describe('shouldApplyFollowLatestRequest', () => {
  it('applies only when the completing send still belongs to the visible session', () => {
    expect(shouldApplyFollowLatestRequest('session-a', 'session-a')).toBe(true);
    expect(shouldApplyFollowLatestRequest('session-a', 'session-b')).toBe(false);
  });

  it('ignores a late send after the user left the source session', () => {
    expect(shouldApplyFollowLatestRequest('session-a', 'session-b')).toBe(false);
    expect(shouldApplyFollowLatestRequest(null, 'session-b')).toBe(false);
    expect(shouldApplyFollowLatestRequest('session-a', null)).toBe(false);
    expect(shouldApplyFollowLatestRequest(undefined, 'session-b')).toBe(false);
  });
});

describe('shouldCommitFollowLatestRequest', () => {
  it('commits only when the send still belongs to this session and the user did not scroll away', () => {
    expect(
      shouldCommitFollowLatestRequest({
        sourceSessionId: 'session-a',
        currentSessionId: 'session-a',
        startGeneration: 3,
        currentGeneration: 3,
      }),
    ).toBe(true);
  });

  it('drops a failed-send leftover after the user scrolled or switched sessions', () => {
    expect(
      shouldCommitFollowLatestRequest({
        sourceSessionId: 'session-a',
        currentSessionId: 'session-a',
        startGeneration: 3,
        currentGeneration: 4,
      }),
    ).toBe(false);
    expect(
      shouldCommitFollowLatestRequest({
        sourceSessionId: 'session-a',
        currentSessionId: 'session-b',
        startGeneration: 3,
        currentGeneration: 3,
      }),
    ).toBe(false);
  });
});

describe('send follow cancel generation', () => {
  it('isolates cancel generation per session so another pane cannot cancel this send', () => {
    const aStart = readSendFollowCancelGeneration('session-a');
    const bStart = readSendFollowCancelGeneration('session-b');
    bumpSendFollowCancelGeneration('session-b');
    expect(readSendFollowCancelGeneration('session-a')).toBe(aStart);
    expect(readSendFollowCancelGeneration('session-b')).toBe(bStart + 1);
  });

  it('bumps only when leaving the tail, not on leftover up-scroll while already away', () => {
    expect(
      shouldBumpSendFollowCancelOnScroll({
        wasNearBottom: true,
        effectiveNearBottom: false,
        scrollDelta: -40,
        directionDeadZonePx: 2,
      }),
    ).toBe(true);
    expect(
      shouldBumpSendFollowCancelOnScroll({
        wasNearBottom: false,
        effectiveNearBottom: false,
        scrollDelta: -40,
        directionDeadZonePx: 2,
      }),
    ).toBe(false);
    expect(
      shouldBumpSendFollowCancelOnScroll({
        wasNearBottom: true,
        effectiveNearBottom: true,
        scrollDelta: -1,
        directionDeadZonePx: 2,
      }),
    ).toBe(false);
  });
});

describe('tryRequestFollowLatest', () => {
  it('bumps only the source session when generation is unchanged', () => {
    const sessionA = `follow-a-${Date.now()}`;
    const sessionB = `follow-b-${Date.now()}`;
    const startA = readSendFollowCancelGeneration(sessionA);
    expect(
      tryRequestFollowLatest({
        sourceSessionId: sessionA,
        currentSessionId: sessionA,
        startGeneration: startA,
      }),
    ).toBe(true);
    expect(readFollowLatestRequestKey(sessionA)).toBe(1);
    expect(readFollowLatestRequestKey(sessionB)).toBe(0);
    bumpSendFollowCancelGeneration(sessionA);
    expect(
      tryRequestFollowLatest({
        sourceSessionId: sessionA,
        currentSessionId: sessionA,
        startGeneration: startA,
      }),
    ).toBe(false);
    expect(readFollowLatestRequestKey(sessionA)).toBe(1);
  });

  it('does not bump session A when the visible session is already B', () => {
    const sessionA = `follow-switch-a-${Date.now()}`;
    const sessionB = `follow-switch-b-${Date.now()}`;
    const startA = readSendFollowCancelGeneration(sessionA);
    expect(
      tryRequestFollowLatest({
        sourceSessionId: sessionA,
        currentSessionId: sessionB,
        startGeneration: startA,
      }),
    ).toBe(false);
    expect(readFollowLatestRequestKey(sessionA)).toBe(0);
    expect(readFollowLatestRequestKey(sessionB)).toBe(0);
  });

  it('requestFollowLatest explicitly bumps the target session regardless of prior scroll cancel generation', () => {
    const sessionA = `follow-explicit-a-${Date.now()}`;
    const sessionB = `follow-explicit-b-${Date.now()}`;
    bumpSendFollowCancelGeneration(sessionA);
    requestFollowLatest(sessionA);
    expect(readFollowLatestRequestKey(sessionA)).toBe(1);
    expect(readFollowLatestRequestKey(sessionB)).toBe(0);
  });
});

describe('resolveSendWindowHandoff', () => {
  it('local send leaves any anchored window so later tail items keep following', () => {
    expect(
      resolveSendWindowHandoff({
        isNewUserSend: true,
        sentFromThisRenderer: true,
        hasWindowAnchor: true,
        windowCoversEnd: true,
      }),
    ).toEqual({ clearWindowAnchor: true, deferPinToNextRender: false });
    expect(
      resolveSendWindowHandoff({
        isNewUserSend: true,
        sentFromThisRenderer: true,
        hasWindowAnchor: true,
        windowCoversEnd: false,
      }),
    ).toEqual({ clearWindowAnchor: true, deferPinToNextRender: true });
  });

  it('does not touch the default tail window or an external injection', () => {
    expect(
      resolveSendWindowHandoff({
        isNewUserSend: true,
        sentFromThisRenderer: true,
        hasWindowAnchor: false,
        windowCoversEnd: true,
      }),
    ).toEqual({ clearWindowAnchor: false, deferPinToNextRender: false });
    expect(
      resolveSendWindowHandoff({
        isNewUserSend: true,
        sentFromThisRenderer: false,
        hasWindowAnchor: true,
        windowCoversEnd: false,
      }),
    ).toEqual({ clearWindowAnchor: false, deferPinToNextRender: false });
    expect(
      resolveSendWindowHandoff({
        isNewUserSend: false,
        sentFromThisRenderer: true,
        hasWindowAnchor: true,
        windowCoversEnd: true,
      }),
    ).toEqual({ clearWindowAnchor: false, deferPinToNextRender: false });
  });
});

describe('resolveWindowCoverageLossAction', () => {
  it('hands an automatically expanded window back to the tail when append breaks coverage', () => {
    expect(
      resolveWindowCoverageLossAction({
        hasWindowAnchor: true,
        wasCoveringEnd: true,
        windowCoversEnd: false,
        wasFollowingTail: true,
      }),
    ).toBe('handoff-to-tail');
  });

  it('preserves an active history anchor when append breaks coverage away from the tail', () => {
    expect(
      resolveWindowCoverageLossAction({
        hasWindowAnchor: true,
        wasCoveringEnd: true,
        windowCoversEnd: false,
        wasFollowingTail: false,
      }),
    ).toBe('preserve-anchor');
  });
});

describe('resolveLastUserMessageObservation', () => {
  it('seeds a restored user tail hydrated after mount without treating it as a send', () => {
    expect(
      resolveLastUserMessageObservation({
        restoring: true,
        tailUserMessageId: 'historical-user',
        previousTailUserMessageId: null,
      }),
    ).toEqual({
      baselineUserMessageId: 'historical-user',
      isNewUserSend: false,
    });
  });

  it('still detects a later user send after the restored baseline', () => {
    expect(
      resolveLastUserMessageObservation({
        restoring: true,
        tailUserMessageId: 'new-user',
        previousTailUserMessageId: 'historical-user',
      }),
    ).toEqual({
      baselineUserMessageId: 'historical-user',
      isNewUserSend: true,
    });
  });

  it('treats a rollback to a previously seen user tail as baseline, not a new send', () => {
    expect(
      resolveLastUserMessageObservation({
        restoring: false,
        tailUserMessageId: 'user-1',
        previousTailUserMessageId: 'user-2',
        knownUserMessageIds: new Set(['user-1', 'user-2']),
      }),
    ).toEqual({
      baselineUserMessageId: 'user-1',
      isNewUserSend: false,
    });
  });

  it('does not treat remount rewind to an older already-loaded user as a send', () => {
    const messages = [
      { role: 'user' as const, clientId: 'user-1' },
      { role: 'assistant' as const, clientId: 'a1' },
      { role: 'user' as const, clientId: 'user-2' },
    ];
    const known = collectKnownUserMessageIds(messages, (message) =>
      message.role === 'user' ? message.clientId : null,
    );
    expect(known).toEqual(new Set(['user-1', 'user-2']));
    expect(
      resolveLastUserMessageObservation({
        restoring: false,
        tailUserMessageId: 'user-1',
        previousTailUserMessageId: 'user-2',
        knownUserMessageIds: known,
      }),
    ).toEqual({
      baselineUserMessageId: 'user-1',
      isNewUserSend: false,
    });
  });
});

describe('MessageStream send-window handoff wiring', () => {
  it.each([true, false])('upward intent ends restoration and cancels follow only when pinned (%s)', (nearBottom) => {
    const source = ts.createSourceFile('MessageStream.tsx',
      readFileSync(resolve(__dirname, '../components/chat/MessageStream.tsx'), 'utf8'),
      ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const component = source.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'MessageStream');
    const declaration = component?.body?.statements
      .filter(ts.isVariableStatement)
      .flatMap((node) => Array.from(node.declarationList.declarations))
      .find((node) => node.name.getText(source) === 'unpinAutoFollowForUserUpIntent');
    if (!declaration?.initializer || !ts.isCallExpression(declaration.initializer)) {
      throw new Error('Upward-intent callback not found');
    }
    const callback = declaration.initializer.arguments[0];
    const code = ts.transpileModule(`(${callback.getText(source)})();`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const bindings = {
      restoringRef: { current: true },
      isNearBottomRef: { current: nearBottom },
      sessionId: `up-intent-${nearBottom}`,
      bumpSendFollowCancelGeneration,
      setIsNearBottom: vi.fn(),
    };
    const startGeneration = readSendFollowCancelGeneration(bindings.sessionId);
    const unpin = new Function(...Object.keys(bindings), code);
    unpin(...Object.values(bindings));
    expect(bindings.restoringRef.current).toBe(false);
    expect(bindings.isNearBottomRef.current).toBe(false);
    expect(readSendFollowCancelGeneration(bindings.sessionId)).toBe(startGeneration + Number(nearBottom));
    if (nearBottom) expect(bindings.setIsNearBottom).toHaveBeenCalledExactlyOnceWith(false);
    else expect(bindings.setIsNearBottom).not.toHaveBeenCalled();
    // Leftover upward input away from the tail must not cancel another send.
    unpin(...Object.values(bindings));
    expect(readSendFollowCancelGeneration(bindings.sessionId)).toBe(startGeneration + Number(nearBottom));
  });

  it('clears any anchored window on a local send and only defers pin for stale slices', () => {
    const source = readFileSync(resolve(__dirname, '../components/chat/MessageStream.tsx'), 'utf8');
    expect(source).toContain('resolveSendWindowHandoff({');
    expect(source).toContain('resolveWindowCoverageLossAction({');
    expect(source).toContain("if (coverageLossAction === 'handoff-to-tail')");
    expect(source).toContain("if (coverageLossAction === 'preserve-anchor')");
    expect(source).toContain('if (windowHandoff.clearWindowAnchor)');
    expect(source).toContain('windowHandoffBlocked = false');
    expect(source).toContain('if (clearHistoryWindowAnchor())');
    expect(source).toContain('decision.pinToBottom &&');
    expect(source).toContain('!windowHandoff.deferPinToNextRender &&');
    expect(source).toContain('!windowHandoffBlocked');
    expect(source).toContain('pinToBottom(true);');
    expect(source).not.toContain('realTailUserSendOutsideWindow');
    expect(source).toContain('followLatestRequestKey');
    expect(source).toContain('subscribeFollowLatestRequests');
    expect(source).toContain('readFollowLatestRequestKey(sessionId)');
    expect(source).toContain('pinToBottom();');
    expect(source).toContain('shouldBumpSendFollowCancelOnScroll({');
    expect(source).toContain('knownUserMessageIds: knownUserMessageIdsRef.current');
    expect(source).toContain('collectKnownUserMessageIds(messages,');
    expect(source).toContain('if (!ownsHardwareScrollActions) return;');
    expect(source).toContain(
      'useNavigationKeyListener(clearChipJumpSuppression, ownsHardwareScrollActions)',
    );
    expect(source).toContain('newUserSend: false');
    expect(source).toContain('cancelFocusJump({ consumeDeferredDelete: true });');
  });

  it('session view requests follow-latest at send dispatch, not after accept', () => {
    const source = readFileSync(
      resolve(__dirname, '../features/cc-agent/CCAgentSessionView.tsx'),
      'utf8',
    );
    expect(source).toContain('tryRequestFollowLatest({');
    expect(source).toContain(
      'const followStartGeneration = readSendFollowCancelGeneration(sessionId);',
    );
    expect(source).toContain('if (sessionId) requestFollowLatest(sessionId, followStartGeneration);');
    expect(source).toMatch(
      /if \(sessionId\) requestFollowLatest\(sessionId, followStartGeneration\);\s*const accepted = await sendMessage\(/,
    );
    expect(source).toMatch(
      /if \(sessionId\) requestFollowLatest\(sessionId, followStartGeneration\);\s*const accepted = await steerMessage\(/,
    );
    expect(source).not.toMatch(
      /const accepted = await sendMessage\([\s\S]{0,400}requestFollowLatest\(sessionId, followStartGeneration\)/,
    );
  });

  it('edit-resend and blocked resend request follow-latest at dispatch', () => {
    const source = readFileSync(
      resolve(__dirname, '../components/chat/UserMessageEditBox.tsx'),
      'utf8',
    );
    expect(source).toContain('tryRequestFollowLatest({');
    expect(source).toContain(
      'const followStartGeneration = readSendFollowCancelGeneration(sessionId);',
    );
    expect(source).toMatch(
      /tryRequestFollowLatest\(\{[\s\S]*?\}\);\s*if \(onCommitOverride\)/,
    );
  });
});
