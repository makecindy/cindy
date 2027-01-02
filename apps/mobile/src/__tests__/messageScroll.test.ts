import { describe, expect, it, vi } from 'vitest';
import {
  buildMobileMessageRenderItems,
  type MobileMessageRenderItem,
} from '@/session/messageRenderModel';
import type { RemoteMessage } from '@/session/types';
import {
  estimateMobileEntryRowHeight,
  findMobileTurnQuestionLead,
  buildMessageLoadEarlierAction,
  buildSearchLoadEarlierAction,
  computeMobileFocusViewportOffset,
  createMobileFollowEndPinState,
  DEFAULT_NEAR_BOTTOM_THRESHOLD,
  evaluateMobileAnchorVerify,
  evaluateMobileFollowEndContentSizePin,
  findMobileRenderItemKeyByClientId,
  isNearMessageListBottom,
  isNearMobileMessageListBottom,
  isNearMessageListTop,
  isMobileMvcpSettling,
  mobileMessageListKeysSignature,
  mobileMvcpSettleDeadline,
  MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS,
  MOBILE_ANCHOR_VERIFY_MAX_WAIT_ROUNDS,
  MOBILE_ANCHOR_VERIFY_TOLERANCE,
  MOBILE_FOLLOW_END_PIN_HEIGHT_DEAD_ZONE,
  MOBILE_FOLLOW_END_PIN_MAX_REVERSALS_PER_WINDOW,
  MOBILE_FOLLOW_END_PIN_SUPPRESS_MS,
  MOBILE_FOLLOW_END_PIN_WINDOW_MS,
  MOBILE_MESSAGE_LIST_BOTTOM_PADDING,
  MOBILE_NEAR_BOTTOM_THRESHOLD,
  mobileMessageListEndOffset,
  mobileMessageListBottomPadding,
  mobileMessageListNearBottomThreshold,
  shouldAutoFollowMessages,
  shouldAutoLoadEarlier,
  shouldShowNewMessageIndicator,
  mobileLoadEarlierPrefetchThreshold,
  mobileMessageListTopPadding,
  mobileTopPaddingCompensationOffset,
  MOBILE_FOLLOW_REPIN_DIRECTION_DEAD_ZONE,
  MOBILE_FOLLOW_REPIN_END_TOLERANCE,
  MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE,
  MOBILE_MVCP_SETTLE_QUIET_MS,
  resolveMobileNearBottomOnScroll,
  resolveSessionContentBottomInset,
  shouldAnimateMobileFocusScroll,
  shouldPreserveMobileHistoryBrowseIntent,
  shouldRepinMobileFollowOnViewportExpand,
  shouldUnpinMobileFollowOnDrag,
} from '@/session/messageScroll';

function remoteMessage(
  patch: Partial<RemoteMessage> & Pick<RemoteMessage, 'id' | 'role' | 'content'>,
): RemoteMessage {
  return {
    clientId: patch.id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function at(seconds: number): string {
  return `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`;
}

function toolUse(id: string, toolName: string, input: unknown, seconds: number): RemoteMessage {
  return remoteMessage({
    id,
    role: 'tool_use',
    toolUseId: id,
    content: { toolUseId: id, toolName, input },
    createdAt: at(seconds),
  });
}

function renderItems(messages: readonly RemoteMessage[]): MobileMessageRenderItem[] {
  return buildMobileMessageRenderItems(messages);
}

describe('messageScroll', () => {
  it('treats short content and threshold-close scroll as near bottom', () => {
    expect(isNearMessageListBottom({ contentHeight: 500, offsetY: 0, viewportHeight: 600 })).toBe(true);
    expect(isNearMessageListBottom({ contentHeight: 1000, offsetY: 850, viewportHeight: 100 })).toBe(true);
    expect(isNearMessageListBottom({ contentHeight: 1000, offsetY: 600, viewportHeight: 100 })).toBe(false);
  });

  it('treats a reader at the latest message as near bottom even with composer padding', () => {
    const metrics = {
      contentHeight: 1200,
      offsetY: 1200 - 600 - MOBILE_MESSAGE_LIST_BOTTOM_PADDING,
      viewportHeight: 600,
    };

    expect(MOBILE_NEAR_BOTTOM_THRESHOLD).toBeGreaterThan(MOBILE_MESSAGE_LIST_BOTTOM_PADDING);
    expect(isNearMessageListBottom(metrics)).toBe(false);
    expect(isNearMobileMessageListBottom(metrics)).toBe(true);
  });

  it('uses the measured bottom overlay height when it is larger than the fallback padding', () => {
    expect(mobileMessageListBottomPadding(320)).toBe(320);
    expect(mobileMessageListBottomPadding(80)).toBe(MOBILE_MESSAGE_LIST_BOTTOM_PADDING);
    expect(mobileMessageListBottomPadding(320, 16)).toBe(16);
    expect(mobileMessageListBottomPadding(320, 0)).toBe(0);
    expect(mobileMessageListBottomPadding(320, Number.NaN)).toBe(320);
    expect(mobileMessageListNearBottomThreshold(320)).toBe(DEFAULT_NEAR_BOTTOM_THRESHOLD + 320);

    const metrics = {
      contentHeight: 1400,
      offsetY: 1400 - 600 - 320,
      viewportHeight: 600,
    };

    expect(isNearMobileMessageListBottom(metrics)).toBe(false);
    expect(isNearMobileMessageListBottom(metrics, 320)).toBe(true);
  });

  it('computes a deterministic content-end offset for native scroll follow', () => {
    expect(mobileMessageListEndOffset({
      contentHeight: 1800,
      offsetY: 0,
      viewportHeight: 700,
    })).toBe(1100);
    expect(mobileMessageListEndOffset({
      contentHeight: 500,
      offsetY: 0,
      viewportHeight: 700,
    })).toBe(0);
  });

  it('keeps the history reading offset stable while the inline composer grows, then repins at the measured end', () => {
    const viewportHeight = 800;
    const bodyHeight = 2400;
    const singleLineComposerHeight = 120;
    const multilineComposerHeight = singleLineComposerHeight + 22 * 4;
    const metricsFor = (composerHeight: number, offsetY: number) => {
      const inset = resolveSessionContentBottomInset({
        bottomOverlayHeight: composerHeight,
        companionInlineInteraction: false,
        inlineFeedbackInteraction: false,
        shareSelectionActive: false,
        composerSlot: 'editable',
        nativeComposerFrameAvailable: true,
        inlineGap: 12,
      });
      const padding = mobileMessageListBottomPadding(composerHeight, inset);
      return { padding, metrics: { contentHeight: bodyHeight + padding, viewportHeight, offsetY } };
    };

    const singleLineEnd = mobileMessageListEndOffset(metricsFor(singleLineComposerHeight, 0).metrics);
    let nearBottom = resolveMobileNearBottomOnScroll({
      wasNearBottom: true,
      metrics: metricsFor(singleLineComposerHeight, singleLineEnd).metrics,
      scrollDelta: 0,
      bottomOverlayHeight: singleLineComposerHeight,
    });
    expect(nearBottom).toBe(true);

    const historyOffsetY = 900;
    nearBottom = resolveMobileNearBottomOnScroll({
      wasNearBottom: nearBottom,
      metrics: metricsFor(singleLineComposerHeight, historyOffsetY).metrics,
      scrollDelta: historyOffsetY - singleLineEnd,
      bottomOverlayHeight: singleLineComposerHeight,
    });
    expect(nearBottom).toBe(false);
    expect(shouldPreserveMobileHistoryBrowseIntent({
      historyBrowseIntent: true, userControllingScroll: false,
    })).toBe(true);

    const grown = metricsFor(multilineComposerHeight, historyOffsetY);
    expect(grown.padding).toBe(multilineComposerHeight);
    expect(grown.metrics.contentHeight - metricsFor(singleLineComposerHeight, historyOffsetY).metrics.contentHeight)
      .toBe(multilineComposerHeight - singleLineComposerHeight);
    expect(mobileMessageListEndOffset(grown.metrics) - historyOffsetY)
      .toBe(singleLineEnd - historyOffsetY + (multilineComposerHeight - singleLineComposerHeight));
    nearBottom = resolveMobileNearBottomOnScroll({
      wasNearBottom: nearBottom,
      metrics: grown.metrics,
      scrollDelta: 0,
      bottomOverlayHeight: multilineComposerHeight,
    });
    expect(nearBottom).toBe(false);
    expect(evaluateMobileAnchorVerify({
      attempts: 0,
      listVisible: true,
      preserveVisibleContentPosition: false,
      stickToLatest: nearBottom,
      userControllingScroll: false,
      waitRounds: 0,
      metrics: grown.metrics,
    })).toBe('settled');

    const grownEnd = mobileMessageListEndOffset(grown.metrics);
    nearBottom = resolveMobileNearBottomOnScroll({
      wasNearBottom: nearBottom,
      metrics: metricsFor(multilineComposerHeight, grownEnd).metrics,
      scrollDelta: grownEnd - historyOffsetY,
      bottomOverlayHeight: multilineComposerHeight,
    });
    expect(nearBottom).toBe(true);
    expect(grown.metrics.contentHeight - grown.padding - grownEnd)
      .toBe(viewportHeight - multilineComposerHeight);
    expect(evaluateMobileAnchorVerify({
      attempts: 0,
      listVisible: true,
      preserveVisibleContentPosition: false,
      stickToLatest: nearBottom,
      userControllingScroll: false,
      waitRounds: 0,
      metrics: metricsFor(multilineComposerHeight, grownEnd).metrics,
    })).toBe('settled');
  });

  it('reserves composer height plus inline gap whenever a companion inline card coexists with a visible composer', async () => {
    const { pendingInteractionsBlockRemoteComposer } = await import('@/session/interactionModel');
    const { buildSessionOperationLayout } = await import('@/session/sessionOperationLayout');
    const nonBlockingCases = [
      {
        label: 'collapsed ask_user_question',
        pending: [{ request: { kind: 'ask_user_question', requestId: 'ask-1' } }],
        collapsedIds: ['ask-1'],
      },
      {
        label: 'expanded phone_diagnostics',
        pending: [{ request: { kind: 'phone_diagnostics', requestId: 'diag-1' } }],
        collapsedIds: [],
      },
      {
        label: 'collapsed phone_diagnostics',
        pending: [{ request: { kind: 'phone_diagnostics', requestId: 'diag-1' } }],
        collapsedIds: ['diag-1'],
      },
      {
        label: 'plugin_publish_confirm',
        pending: [{ request: { kind: 'plugin_publish_confirm', requestId: 'pub-1' } }],
        collapsedIds: [],
      },
      {
        label: 'ghost_grant_confirm',
        pending: [{ request: { kind: 'ghost_grant_confirm', requestId: 'grant-1', remoteConfirmSupported: true } }],
        collapsedIds: [],
      },
      {
        label: 'plugin_setup',
        pending: [{ request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 } }],
        collapsedIds: [],
      },
    ];
    for (const scenario of nonBlockingCases) {
      const blocks = pendingInteractionsBlockRemoteComposer(scenario.pending, scenario.collapsedIds);
      const layout = buildSessionOperationLayout({
        hasCurrentSession: true,
        hasActivePendingInteraction: true,
        pendingInteractionBlocksComposer: blocks,
      });
      expect(layout.composerSlot, scenario.label).toBe('editable');
      for (const nativeComposerFrameAvailable of [false, true]) {
        const measured = resolveSessionContentBottomInset({
          bottomOverlayHeight: 96,
          companionInlineInteraction: true,
          inlineFeedbackInteraction: false,
          shareSelectionActive: false,
          composerSlot: layout.composerSlot,
          nativeComposerFrameAvailable,
          inlineGap: 12,
        });
        expect(mobileMessageListBottomPadding(96, measured), scenario.label).toBe(108);
        const unmeasured = resolveSessionContentBottomInset({
          bottomOverlayHeight: 0,
          companionInlineInteraction: true,
          inlineFeedbackInteraction: false,
          shareSelectionActive: false,
          composerSlot: layout.composerSlot,
          nativeComposerFrameAvailable,
          inlineGap: 12,
        });
        expect(mobileMessageListBottomPadding(0, unmeasured), scenario.label).toBe(MOBILE_MESSAGE_LIST_BOTTOM_PADDING + 12);
      }
    }

    const blockingCases = [
      { request: { kind: 'ask_user_question', requestId: 'ask-2' } },
      { request: { kind: 'permission', requestId: 'perm-1' } },
      { request: { kind: 'plan_review', requestId: 'plan-1' } },
    ];
    for (const item of blockingCases) {
      const blocks = pendingInteractionsBlockRemoteComposer([item], []);
      const layout = buildSessionOperationLayout({
        hasCurrentSession: true,
        hasActivePendingInteraction: true,
        pendingInteractionBlocksComposer: blocks,
      });
      expect(layout.composerSlot).toBe('pending-interaction');
      const inset = resolveSessionContentBottomInset({
        bottomOverlayHeight: 96,
        companionInlineInteraction: true,
        inlineFeedbackInteraction: false,
        shareSelectionActive: false,
        composerSlot: layout.composerSlot,
        nativeComposerFrameAvailable: false,
        inlineGap: 12,
      });
      expect(mobileMessageListBottomPadding(96, inset)).toBe(12);
    }

    expect(resolveSessionContentBottomInset({
      bottomOverlayHeight: Number.NaN,
      companionInlineInteraction: true,
      inlineFeedbackInteraction: false,
      shareSelectionActive: false,
      composerSlot: 'read-only',
      nativeComposerFrameAvailable: false,
      inlineGap: 12,
    })).toBe(MOBILE_MESSAGE_LIST_BOTTOM_PADDING + 12);
    expect(resolveSessionContentBottomInset({
      bottomOverlayHeight: -20,
      companionInlineInteraction: true,
      inlineFeedbackInteraction: false,
      shareSelectionActive: false,
      composerSlot: 'editable',
      nativeComposerFrameAvailable: false,
      inlineGap: 12,
    })).toBe(MOBILE_MESSAGE_LIST_BOTTOM_PADDING + 12);
  });

  it.each([
    ['android', false, 108],
    ['android', true, undefined],
    ['ios', false, undefined],
  ] as const)('reserves inline issue feedback clearance on %s (sharing: %s)', (platform, shareSelectionActive, expected) => {
    expect(resolveSessionContentBottomInset({
      bottomOverlayHeight: 96,
      companionInlineInteraction: true,
      inlineFeedbackInteraction: true,
      platform,
      shareSelectionActive,
      composerSlot: 'editable',
      nativeComposerFrameAvailable: false,
      inlineGap: 12,
    })).toBe(expected);
  });

  it('treats top overscroll as the automatic load-earlier trigger range', () => {
    expect(isNearMessageListTop({ offsetY: -20 })).toBe(true);
    expect(isNearMessageListTop({ offsetY: 96 })).toBe(true);
    expect(isNearMessageListTop({ offsetY: 120 })).toBe(false);
  });

  it('auto-follows initial load and new messages only when already near bottom', () => {
    expect(shouldAutoFollowMessages({
      previousLastKey: null,
      nextLastKey: 'm1',
      wasNearBottom: false,
    })).toBe(true);
    expect(shouldAutoFollowMessages({
      previousLastKey: 'm1',
      nextLastKey: 'm2',
      wasNearBottom: true,
    })).toBe(true);
    expect(shouldAutoFollowMessages({
      previousLastKey: 'm1',
      nextLastKey: 'm2',
      wasNearBottom: false,
    })).toBe(false);
  });

  it('shows the new-message indicator only for new tail messages while away from bottom', () => {
    expect(shouldShowNewMessageIndicator({
      previousLastKey: null,
      nextLastKey: 'm1',
      wasNearBottom: false,
    })).toBe(false);
    expect(shouldShowNewMessageIndicator({
      previousLastKey: 'm1',
      nextLastKey: 'm1',
      wasNearBottom: false,
    })).toBe(false);
    expect(shouldShowNewMessageIndicator({
      previousLastKey: 'm1',
      nextLastKey: 'm2',
      wasNearBottom: false,
    })).toBe(true);
  });

  it('re-exports load-earlier action models for the native renderer', () => {
    expect(buildMessageLoadEarlierAction({
      hasOlderMessages: true,
      loading: false,
      visibleMessageCount: 2,
    })).toMatchObject({
      disabled: false,
      label: '加载更早消息',
      visible: true,
    });

    expect(buildSearchLoadEarlierAction({
      hasHits: false,
      hasOlderMessages: true,
      loading: false,
      query: 'status',
    })).toMatchObject({
      label: '加载更早继续搜索',
      visible: true,
    });
  });

  it('maps client ids inside folded render items to the top-level scroll target', () => {
    const items = renderItems([
      remoteMessage({ id: 'user', role: 'user', content: 'run tests', createdAt: at(1) }),
      remoteMessage({
        id: 'thinking',
        role: 'thinking',
        content: { text: 'checking commands', durationMs: 1200, isRedacted: false },
        createdAt: at(2),
      }),
      toolUse('bash-1', 'Bash', { command: 'pnpm test:mobile' }, 3),
      remoteMessage({ id: 'answer', role: 'assistant', content: 'done', createdAt: at(8) }),
    ]);

    expect(findMobileRenderItemKeyByClientId(items, 'user')).toBe('message-user');
    expect(findMobileRenderItemKeyByClientId(items, 'thinking')).toBe('work-thinking');
    expect(findMobileRenderItemKeyByClientId(items, 'bash-1')).toBe('work-thinking');
    expect(findMobileRenderItemKeyByClientId(items, 'missing')).toBeNull();

    const imageTool = toolUse('img-tool-1', 'mcp__cindy__ghost_call', { prompt: 'cover' }, 4);
    const imageItems = renderItems([
      remoteMessage({ id: 'u-img', role: 'user', content: 'draw a cover', createdAt: at(1) }),
      imageTool,
      remoteMessage({
        id: 'img-res-1',
        role: 'tool_result',
        toolUseId: 'img-tool-1',
        content: JSON.stringify({
          ok: true,
          result: { xdt_image_url: `cindy-media://blobs/${'a'.repeat(64)}.png` },
        }),
        createdAt: at(5),
      }),
    ]);
    const mediaItem = imageItems.find((item) => item.type === 'tool_media');
    expect(mediaItem).toBeDefined();
    expect(findMobileRenderItemKeyByClientId(imageItems, 'img-tool-1')).toBe(mediaItem!.key);
  });
});

describe('mobileLoadEarlierPrefetchThreshold', () => {
  it('prefetches about two viewports before reaching the top', () => {
    expect(mobileLoadEarlierPrefetchThreshold(800)).toBe(1600);
    expect(mobileLoadEarlierPrefetchThreshold(931.5)).toBe(1863);
  });

  it('falls back to the legacy 96px threshold when viewport height is unknown', () => {
    expect(mobileLoadEarlierPrefetchThreshold(0)).toBe(96);
    expect(mobileLoadEarlierPrefetchThreshold(Number.NaN)).toBe(96);
    expect(mobileLoadEarlierPrefetchThreshold(-10)).toBe(96);
    expect(mobileLoadEarlierPrefetchThreshold(20)).toBe(96);
  });
});

describe('shouldAutoLoadEarlier', () => {
  const eligible = {
    actionDisabled: false,
    actionVisible: true,
    atEnd: false,
    atStart: true,
    progressKey: 'message-a',
    initialAutoFillAllowed: false,
    lastAttemptedProgressKey: null,
    nearStart: true,
    userScrolledForOlder: true,
  };

  it('fires when the user rests near the top with the affordance ready', () => {
    expect(shouldAutoLoadEarlier(eligible)).toBe(true);
  });

  it('recovers after a swallowed start-reached edge once loading finishes (level semantics)', () => {
    expect(shouldAutoLoadEarlier({ ...eligible, actionDisabled: true })).toBe(false);
    expect(shouldAutoLoadEarlier(eligible)).toBe(true);
  });

  it('recovers when the affordance lights up while already resting near the top', () => {
    expect(shouldAutoLoadEarlier({ ...eligible, actionVisible: false })).toBe(false);
    expect(shouldAutoLoadEarlier(eligible)).toBe(true);
  });

  it('does not cold-fill when the initial bounded budget is unavailable', () => {
    expect(shouldAutoLoadEarlier({ ...eligible, userScrolledForOlder: false })).toBe(false);
  });

  it('cold-fills a near-start window while the initial bounded budget is available', () => {
    expect(shouldAutoLoadEarlier({
      ...eligible,
      atEnd: true,
      initialAutoFillAllowed: true,
      userScrolledForOlder: false,
    })).toBe(true);
  });

  it('does not cold-fill after the initial window already fills the viewport', () => {
    expect(shouldAutoLoadEarlier({
      ...eligible,
      atEnd: true,
      atStart: false,
      initialAutoFillAllowed: true,
      userScrolledForOlder: false,
    })).toBe(false);
  });

  it('keeps user-driven history prefetch disabled while only pinned at the end', () => {
    expect(shouldAutoLoadEarlier({ ...eligible, atEnd: true, atStart: false })).toBe(false);
  });

  it('loads history after an explicit drag when a short window is both at-start and at-end', () => {
    expect(shouldAutoLoadEarlier({
      ...eligible,
      atEnd: true,
      atStart: true,
      userScrolledForOlder: true,
    })).toBe(true);
  });

  it('allows bounded cold-fill while a short initial window is both near-start and at-end', () => {
    expect(shouldAutoLoadEarlier({
      ...eligible,
      atEnd: true,
      atStart: true,
      initialAutoFillAllowed: true,
      userScrolledForOlder: false,
    })).toBe(true);
  });

  it('does not fire outside the prefetch zone', () => {
    expect(shouldAutoLoadEarlier({ ...eligible, nearStart: false })).toBe(false);
  });

  it('requires progress between attempts to avoid hammering a host that returns no new rows', () => {
    expect(shouldAutoLoadEarlier({ ...eligible, lastAttemptedProgressKey: 'message-a' })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...eligible, lastAttemptedProgressKey: 'message-z' })).toBe(true);
    expect(shouldAutoLoadEarlier({ ...eligible, progressKey: null })).toBe(false);
  });
});

describe('mobileMessageListTopPadding', () => {
  it('clears the absolute top chrome plus a breathing gap', () => {
    expect(mobileMessageListTopPadding(104)).toBe(112);
    expect(mobileMessageListTopPadding(50.4)).toBe(59);
  });

  it('adds nothing when the chrome height is unknown', () => {
    expect(mobileMessageListTopPadding(undefined)).toBe(0);
    expect(mobileMessageListTopPadding(0)).toBe(0);
    expect(mobileMessageListTopPadding(Number.NaN)).toBe(0);
  });
});

describe('mobileTopPaddingCompensationOffset', () => {
  const midReadBase = {
    offsetY: 2400,
    stickToLatest: false,
    preserveVisibleContentPosition: false,
    listVisible: true,
  };

  it('keeps the viewport in place when top padding grows or shrinks mid-read', () => {
    expect(mobileTopPaddingCompensationOffset({
      ...midReadBase, previousTopPadding: 112, nextTopPadding: 160,
    })).toBe(2448);
    expect(mobileTopPaddingCompensationOffset({
      ...midReadBase, previousTopPadding: 160, nextTopPadding: 112,
    })).toBe(2352);
  });

  it('clamps the compensated offset at zero', () => {
    expect(mobileTopPaddingCompensationOffset({
      ...midReadBase, offsetY: 20, previousTopPadding: 160, nextTopPadding: 112,
    })).toBe(0);
  });

  it('skips compensation whenever another positioning mechanism owns the viewport', () => {
    const change = { previousTopPadding: 112, nextTopPadding: 160 };
    expect(mobileTopPaddingCompensationOffset({
      ...midReadBase, ...change, stickToLatest: true,
    })).toBeNull();
    expect(mobileTopPaddingCompensationOffset({
      ...midReadBase, ...change, preserveVisibleContentPosition: true,
    })).toBeNull();
    expect(mobileTopPaddingCompensationOffset({
      ...midReadBase, ...change, listVisible: false,
    })).toBeNull();
  });

  it('does not compensate at the very top or when padding is unchanged', () => {
    expect(mobileTopPaddingCompensationOffset({
      ...midReadBase, offsetY: 0, previousTopPadding: 112, nextTopPadding: 160,
    })).toBeNull();
    expect(mobileTopPaddingCompensationOffset({
      ...midReadBase, previousTopPadding: 112, nextTopPadding: 112,
    })).toBeNull();
  });
});

describe('shouldUnpinMobileFollowOnDrag', () => {
  const metricsAt = (offsetY: number) => ({ contentHeight: 2000, offsetY, viewportHeight: 800 });

  it('拖动中相对起点上移超过死区 → 解除(主诉求:小幅上滑即停,不看近底阈值)', () => {
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: 1200, metrics: metricsAt(1191),
    })).toBe(true);
  });

  it('拖动中按住不动 / 死区内抖动 → 不解除', () => {
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: 1200, metrics: metricsAt(1200),
    })).toBe(false);
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: 1200, metrics: metricsAt(1200 - MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE),
    })).toBe(false);
  });

  it('拖动中向下(offset 增大,含 iOS 底部 bounce)→ 不解除', () => {
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: 1200, metrics: metricsAt(1230),
    })).toBe(false);
  });

  it('iOS 底部过滚区回退 / 回弹到末端 → 不解除;越过末端超过死区才解除', () => {
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: 1245, metrics: metricsAt(1210),
    })).toBe(false);
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: 1245, metrics: metricsAt(1200),
    })).toBe(false);
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: 1245, metrics: metricsAt(1200 - MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE),
    })).toBe(false);
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: 1245, metrics: metricsAt(1200 - MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE - 1),
    })).toBe(true);
  });

  it('非拖动期(惯性 / 程序化滚动)→ 不解除', () => {
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: false, dragStartOffsetY: 1200, metrics: metricsAt(1100),
    })).toBe(false);
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true, dragStartOffsetY: null, metrics: metricsAt(1100),
    })).toBe(false);
  });

  it('内容未撑满一屏 → 不解除(解除后无法用「滑回底部」恢复)', () => {
    expect(shouldUnpinMobileFollowOnDrag({
      dragging: true,
      dragStartOffsetY: 40,
      metrics: { contentHeight: 600, offsetY: 0, viewportHeight: 800 },
    })).toBe(false);
  });
});

describe('shouldRepinMobileFollowOnViewportExpand', () => {
  it.each([
    { name: '键盘收起前微滑离底 42px，收起后贴底 → 恢复跟随', input: { previousViewportHeight: 608, nextViewportHeight: 956, contentHeight: 142106, offsetY: 141456 }, expected: true },
    { name: '键盘收起后原生已 clamp 到新末端 (dist=0) → 恢复跟随', input: { previousViewportHeight: 608, nextViewportHeight: 956, contentHeight: 142106, offsetY: 141150 }, expected: true },
    { name: '刻意上滑停在较早历史，收键盘后仍远离底部 → 保持解除', input: { previousViewportHeight: 608, nextViewportHeight: 956, contentHeight: 142106, offsetY: 140500 }, expected: false },
    { name: '键盘弹起导致视口缩小 → 不恢复', input: { previousViewportHeight: 956, nextViewportHeight: 608, contentHeight: 142106, offsetY: 141150 }, expected: false },
    { name: '视口高度未变化 → 不恢复', input: { previousViewportHeight: 956, nextViewportHeight: 956, contentHeight: 142106, offsetY: 141150 }, expected: false },
    { name: '初始视口未知 → 不恢复', input: { previousViewportHeight: 0, nextViewportHeight: 956, contentHeight: 142106, offsetY: 141150 }, expected: false },
  ])('$name', ({ input, expected }) => {
    expect(shouldRepinMobileFollowOnViewportExpand(input)).toBe(expected);
  });
});

describe('resolveMobileNearBottomOnScroll', () => {
  const metricsAt = (offsetY: number) => ({ contentHeight: 2000, offsetY, viewportHeight: 800 });

  it('距底超出阈值 + 明确上滑 / 已解除 → false(原有离底解除行为不变)', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true, metrics: metricsAt(900), scrollDelta: -40,
    })).toBe(false);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(500), scrollDelta: 40,
    })).toBe(false);
  });

  it('已在跟 + 距底越线但未上滑 → 保持跟随(发送后内容长高不得解除)', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true, metrics: metricsAt(900), scrollDelta: 0,
    })).toBe(true);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true, metrics: metricsAt(500), scrollDelta: 80,
    })).toBe(true);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true, metrics: metricsAt(500), scrollDelta: -1,
    })).toBe(true);
  });

  it('阈值带内 + 原本在跟 → 保持跟随(贴底期间程序化 scrollToEnd 的增量不改状态)', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true, metrics: metricsAt(1000), scrollDelta: -20,
    })).toBe(true);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true, metrics: metricsAt(1200), scrollDelta: 0,
    })).toBe(true);
  });

  it('阈值带内 + 已解除 + 上滑事件 → 保持解除(修复核心:解除后同手势的上滑不得翻回跟随)', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1100), scrollDelta: -30,
    })).toBe(false);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1100), scrollDelta: 0,
    })).toBe(false);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1100), scrollDelta: MOBILE_FOLLOW_REPIN_DIRECTION_DEAD_ZONE,
    })).toBe(false);
  });

  it('已解除 + 明确向下 + 真正到底 → 恢复跟随', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1200), scrollDelta: 2,
    })).toBe(true);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1200 - MOBILE_FOLLOW_REPIN_END_TOLERANCE), scrollDelta: 2,
    })).toBe(true);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1240), scrollDelta: 6,
    })).toBe(true);
  });

  it('已解除 + 停在距底几行处的向下微调/抬手位移 → 保持解除(不在近底阈值带内恢复)', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1130), scrollDelta: 3,
    })).toBe(false);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1200 - MOBILE_FOLLOW_REPIN_END_TOLERANCE - 1), scrollDelta: 2,
    })).toBe(false);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false, metrics: metricsAt(1000), scrollDelta: 3, bottomOverlayHeight: 400,
    })).toBe(false);
  });

  it('bottomOverlayHeight 放大阈值(与 isNearMobileMessageListBottom 同口径)', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true, metrics: metricsAt(750), scrollDelta: -20, bottomOverlayHeight: 400,
    })).toBe(true);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true, metrics: metricsAt(650), scrollDelta: -20, bottomOverlayHeight: 400,
    })).toBe(false);
  });

  it('内容未撑满一屏 → 恒为跟随', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false,
      metrics: { contentHeight: 600, offsetY: 0, viewportHeight: 800 },
      scrollDelta: -10,
    })).toBe(true);
  });

  it('命令式滚动 settling 时忽略瞬时 metrics', () => {
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: true,
      metrics: metricsAt(500),
      scrollDelta: -700,
      programmaticScrollInFlight: true,
    })).toBe(true);
    expect(resolveMobileNearBottomOnScroll({
      wasNearBottom: false,
      metrics: metricsAt(1200),
      scrollDelta: 300,
      programmaticScrollInFlight: true,
    })).toBe(false);
  });
});

describe('evaluateMobileFollowEndContentSizePin (贴底补滚振荡断路器)', () => {
  const allow = { shouldScroll: true, suppressionStarted: false, trippedNow: false };
  const deny = { shouldScroll: false, suppressionStarted: false, trippedNow: false };
  const floodUntilTripped = (
    state: ReturnType<typeof createMobileFollowEndPinState>,
    startAt: number,
  ): { decision: ReturnType<typeof evaluateMobileFollowEndContentSizePin>; now: number } => {
    let now = startAt;
    let decision = evaluateMobileFollowEndContentSizePin(state, { now, contentHeight: 900 });
    for (let step = 0; step <= MOBILE_FOLLOW_END_PIN_MAX_REVERSALS_PER_WINDOW; step += 1) {
      now += 16;
      decision = evaluateMobileFollowEndContentSizePin(state, {
        now,
        contentHeight: step % 2 === 0 ? 1200 : 900,
      });
    }
    return { decision, now };
  };

  it('首次补滚放行并登记高度', () => {
    const state = createMobileFollowEndPinState();
    expect(evaluateMobileFollowEndContentSizePin(state, { now: 1000, contentHeight: 900 }))
      .toEqual(allow);
    expect(state.lastPinnedHeight).toBe(900);
  });

  it('高度死区内的重复回调不放行(浮点/舍入噪声、同值重复)', () => {
    const state = createMobileFollowEndPinState();
    evaluateMobileFollowEndContentSizePin(state, { now: 1000, contentHeight: 900 });
    for (const height of [900, 901, 899, 900 + MOBILE_FOLLOW_END_PIN_HEIGHT_DEAD_ZONE]) {
      expect(evaluateMobileFollowEndContentSizePin(state, { now: 1016, contentHeight: height }))
        .toEqual(deny);
    }
    expect(state.reversalTimestamps).toHaveLength(0);
    expect(state.lastObservedHeight).toBe(900);
  });

  it('帧级单调快速增长永不跳闸(快流式/冷开分批渲染是合法路径,review P1 核心)', () => {
    const state = createMobileFollowEndPinState();
    let height = 900;
    let now = 1000;
    for (let index = 0; index < 120; index += 1) {
      now += 16;
      height += 24;
      expect(evaluateMobileFollowEndContentSizePin(state, { now, contentHeight: height }))
        .toEqual(allow);
    }
    expect(state.suppressedUntil).toBe(0);
  });

  it('高度收缩(rewind/删消息/折叠)照常放行,单次翻转不跳闸', () => {
    const state = createMobileFollowEndPinState();
    evaluateMobileFollowEndContentSizePin(state, { now: 1000, contentHeight: 2000 });
    expect(evaluateMobileFollowEndContentSizePin(state, { now: 1100, contentHeight: 1400 }))
      .toEqual(allow);
    expect(evaluateMobileFollowEndContentSizePin(state, { now: 1200, contentHeight: 1424 }))
      .toEqual(allow);
    expect(state.suppressedUntil).toBe(0);
  });

  it('窗口内方向翻转到达上限 → 跳闸:suppressionStarted + 首次 trippedNow,停止放行', () => {
    const state = createMobileFollowEndPinState();
    const { decision, now } = floodUntilTripped(state, 1000);
    expect(decision).toEqual({ shouldScroll: false, suppressionStarted: true, trippedNow: true });
    expect(state.suppressedUntil).toBe(now + MOBILE_FOLLOW_END_PIN_SUPPRESS_MS);
  });

  it('断路期间一律不放行且不延长断路;振荡停息 + 到期后恢复放行', () => {
    const state = createMobileFollowEndPinState();
    const { now: trippedAt } = floodUntilTripped(state, 1000);
    const suppressedUntil = state.suppressedUntil;
    expect(evaluateMobileFollowEndContentSizePin(state, { now: trippedAt + 16, contentHeight: 1200 }))
      .toEqual(deny);
    expect(state.suppressedUntil).toBe(suppressedUntil);
    expect(evaluateMobileFollowEndContentSizePin(state, {
      now: suppressedUntil + 1,
      contentHeight: 1500,
    })).toEqual(allow);
  });

  it('断路期间振荡持续记账:断路一闭合立即重新跳闸,且不再重复报告 trippedNow', () => {
    const state = createMobileFollowEndPinState();
    const { now: trippedAt } = floodUntilTripped(state, 1000);
    let now = trippedAt;
    let toggle = true;
    while (now < state.suppressedUntil - 16) {
      now += 16;
      expect(evaluateMobileFollowEndContentSizePin(state, {
        now,
        contentHeight: toggle ? 900 : 1200,
      }).shouldScroll).toBe(false);
      toggle = !toggle;
    }
    const reopened = evaluateMobileFollowEndContentSizePin(state, {
      now: state.suppressedUntil + 1,
      contentHeight: toggle ? 900 : 1200,
    });
    expect(reopened).toEqual({ shouldScroll: false, suppressionStarted: true, trippedNow: false });
  });

  it('稀疏翻转被滚动窗口过滤,永不跳闸(正常阅读/折叠节奏)', () => {
    const state = createMobileFollowEndPinState();
    let now = 1000;
    for (let index = 0; index < MOBILE_FOLLOW_END_PIN_MAX_REVERSALS_PER_WINDOW * 3; index += 1) {
      now += MOBILE_FOLLOW_END_PIN_WINDOW_MS + 100;
      const decision = evaluateMobileFollowEndContentSizePin(state, {
        now,
        contentHeight: index % 2 === 0 ? 900 : 1200,
      });
      expect(decision).toEqual(allow);
    }
    expect(state.suppressedUntil).toBe(0);
    expect(state.reversalTimestamps.length).toBeLessThan(MOBILE_FOLLOW_END_PIN_MAX_REVERSALS_PER_WINDOW);
  });

  it('窗口边界:恰好等于 windowStart 的旧翻转被严格剔除', () => {
    const state = createMobileFollowEndPinState();
    evaluateMobileFollowEndContentSizePin(state, { now: 1000, contentHeight: 900 });
    evaluateMobileFollowEndContentSizePin(state, { now: 1016, contentHeight: 1200 });
    evaluateMobileFollowEndContentSizePin(state, { now: 2000, contentHeight: 900 });
    expect(state.reversalTimestamps).toEqual([2000]);
    evaluateMobileFollowEndContentSizePin(state, { now: 3000, contentHeight: 1200 });
    expect(state.reversalTimestamps).toEqual([3000]);
  });
});

describe('evaluateMobileAnchorVerify (落底校验/补滚有界重试环——冷开锚定与贴底跟随共用同一判定)', () => {
  const metricsAt = (offsetY: number) => ({ contentHeight: 2000, offsetY, viewportHeight: 800 });
  const baseInput = {
    attempts: 0,
    listVisible: true,
    preserveVisibleContentPosition: false,
    stickToLatest: true,
    userControllingScroll: false,
    waitRounds: 0,
  };

  it('未处于贴底跟随意图(用户已解除/翻到旧消息)→ 直接 settled,不发起补滚', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput, stickToLatest: false, metrics: metricsAt(0),
    })).toBe('settled');
  });

  it('列表尚未可见(如切换会话中)→ 直接 settled', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput, listVisible: false, metrics: metricsAt(0),
    })).toBe('settled');
  });

  it('已落在容差带内 → settled(容差边界 offsetY === endOffset - TOLERANCE 视为已达)', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput, metrics: metricsAt(1200),
    })).toBe('settled');
    expect(evaluateMobileAnchorVerify({
      ...baseInput, metrics: metricsAt(1200 - MOBILE_ANCHOR_VERIFY_TOLERANCE),
    })).toBe('settled');
  });

  it('偏移仍差着容差带 → retry(容差边界外 1px 即触发重试)', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput, metrics: metricsAt(1200 - MOBILE_ANCHOR_VERIFY_TOLERANCE - 1),
    })).toBe('retry');
    expect(evaluateMobileAnchorVerify({
      ...baseInput, metrics: metricsAt(0),
    })).toBe('retry');
  });

  it('rejects overshoot beyond the end while allowing two-sided rounding tolerance', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput, metrics: metricsAt(1200 + MOBILE_ANCHOR_VERIFY_TOLERANCE),
    })).toBe('settled');
    for (const offsetY of [1200 + MOBILE_ANCHOR_VERIFY_TOLERANCE + 1, 1800]) {
      expect(evaluateMobileAnchorVerify({ ...baseInput, metrics: metricsAt(offsetY) })).toBe('retry');
      expect(evaluateMobileAnchorVerify({
        ...baseInput, attempts: MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS, metrics: metricsAt(offsetY),
      })).toBe('give-up');
    }
  });

  it('corrects a stale offset after content shrinks below the viewport', () => {
    const metrics = { contentHeight: 400, viewportHeight: 800, offsetY: 600 };
    expect(evaluateMobileAnchorVerify({ ...baseInput, metrics })).toBe('retry');
    expect(evaluateMobileAnchorVerify({
      ...baseInput, metrics: { ...metrics, offsetY: 0 },
    })).toBe('settled');
  });

  it('waits through native bounce and resumes correction only after gesture ownership ends', () => {
    const metrics = metricsAt(1800);
    expect(evaluateMobileAnchorVerify({
      ...baseInput, userControllingScroll: true, metrics,
    })).toBe('wait');
    expect(evaluateMobileAnchorVerify({
      ...baseInput, userControllingScroll: true, waitRounds: MOBILE_ANCHOR_VERIFY_MAX_WAIT_ROUNDS, metrics,
    })).toBe('give-up');
    expect(evaluateMobileAnchorVerify({ ...baseInput, metrics })).toBe('retry');
    expect(evaluateMobileAnchorVerify({
      ...baseInput, stickToLatest: false, metrics,
    })).toBe('settled');
  });

  it('重试次数达到上限后仍未落底 → give-up(不无限重试)', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput, attempts: MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS, metrics: metricsAt(0),
    })).toBe('give-up');
    expect(evaluateMobileAnchorVerify({
      ...baseInput, attempts: MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS - 1, metrics: metricsAt(0),
    })).toBe('retry');
  });

  it('mVCP 仍开着(preserveVisibleContentPosition)→ wait,不在其吸收滚动的窗口内瞎重试', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput, preserveVisibleContentPosition: true, metrics: metricsAt(0),
    })).toBe('wait');
  });

  it('原生 metrics 尚未结算(contentHeight/viewportHeight <= 0)→ wait,而非误判为已落空', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput, metrics: { contentHeight: 0, offsetY: 0, viewportHeight: 800 },
    })).toBe('wait');
    expect(evaluateMobileAnchorVerify({
      ...baseInput, metrics: { contentHeight: 2000, offsetY: 0, viewportHeight: 0 },
    })).toBe('wait');
  });

  it('等待轮数达到上限仍无有效 metrics/仍在 mVCP 中 → give-up(不无限期挂着)', () => {
    expect(evaluateMobileAnchorVerify({
      ...baseInput,
      preserveVisibleContentPosition: true,
      waitRounds: MOBILE_ANCHOR_VERIFY_MAX_WAIT_ROUNDS,
      metrics: metricsAt(0),
    })).toBe('give-up');
    expect(evaluateMobileAnchorVerify({
      ...baseInput,
      preserveVisibleContentPosition: true,
      waitRounds: MOBILE_ANCHOR_VERIFY_MAX_WAIT_ROUNDS - 1,
      metrics: metricsAt(0),
    })).toBe('wait');
  });
});

describe('mobile mVCP settle quiet window', () => {
  it('keeps verification waiting through the quiet window after a data or size change', () => {
    const settleAt = mobileMvcpSettleDeadline(0, 1_000);
    expect(settleAt).toBe(1_000 + MOBILE_MVCP_SETTLE_QUIET_MS);
    expect(isMobileMvcpSettling(1_000, settleAt)).toBe(true);
    expect(isMobileMvcpSettling(settleAt - 1, settleAt)).toBe(true);
    expect(isMobileMvcpSettling(settleAt, settleAt)).toBe(false);
  });

  it('extends an in-flight settle window when streaming content changes again', () => {
    const firstDeadline = mobileMvcpSettleDeadline(0, 1_000);
    const extendedDeadline = mobileMvcpSettleDeadline(firstDeadline, 1_080);
    expect(extendedDeadline).toBe(1_080 + MOBILE_MVCP_SETTLE_QUIET_MS);
  });

  it('treats reused keys as the same list identity even when the items array is new', () => {
    expect(mobileMessageListKeysSignature(['u1', 'a1'])).toBe(
      mobileMessageListKeysSignature(['u1', 'a1']),
    );
    expect(mobileMessageListKeysSignature(['u1', 'a1'])).not.toBe(
      mobileMessageListKeysSignature(['u1', 'a1', 'a2']),
    );
  });
});

describe('mobile focus jump positioning helpers', () => {
  it('places focused questions below top overlay chrome with bounded readable lead', () => {
    expect(computeMobileFocusViewportOffset({
      topOverlayHeight: 116,
      bottomOverlayHeight: 96,
      viewportHeight: 874,
    })).toBe(164);
    expect(computeMobileFocusViewportOffset({
      topOverlayHeight: 88,
      bottomOverlayHeight: 100,
      viewportHeight: 388,
    })).toBe(104);
    expect(computeMobileFocusViewportOffset({
      topOverlayHeight: 96,
      bottomOverlayHeight: 132,
      viewportHeight: 0,
    })).toBe(112);
  });

  it('animates only short jumps to already-measured targets after reveal', () => {
    expect(shouldAnimateMobileFocusScroll({
      listRevealed: true,
      initialRevealAnimating: false,
      targetMeasured: true,
      currentOffset: 1000,
      estimatedTargetOffset: 400,
      viewportHeight: 800,
    })).toBe(true);
    expect(shouldAnimateMobileFocusScroll({
      listRevealed: true,
      initialRevealAnimating: false,
      targetMeasured: false,
      currentOffset: 1000,
      estimatedTargetOffset: 400,
      viewportHeight: 800,
    })).toBe(false);
    expect(shouldAnimateMobileFocusScroll({
      listRevealed: true,
      initialRevealAnimating: false,
      targetMeasured: true,
      currentOffset: 3000,
      estimatedTargetOffset: 400,
      viewportHeight: 800,
    })).toBe(false);
    expect(shouldAnimateMobileFocusScroll({
      listRevealed: false,
      initialRevealAnimating: false,
      targetMeasured: true,
      currentOffset: 1000,
      estimatedTargetOffset: 900,
      viewportHeight: 800,
    })).toBe(false);
  });
});

describe('estimateMobileEntryRowHeight', () => {
  const row = (body: string) => ({ key: body.slice(0, 4), type: 'message', message: { kind: 'assistant', body } }) as unknown as MobileMessageRenderItem;
  const long = row('一段会折行的正文。\n'.repeat(400));

  it('keeps the old guess for empty and short histories', () => {
    expect(estimateMobileEntryRowHeight([])).toBe(100);
    expect(estimateMobileEntryRowHeight([row('好'), row('完成')])).toBe(100);
  });

  it('follows the rows that fill the opening screen, not older ones', () => {
    const short = Array.from({ length: 40 }, () => row('好'));
    expect(estimateMobileEntryRowHeight([long, ...short])).toBe(100);
    expect(estimateMobileEntryRowHeight([...short, long])).toBe(200);
    expect(estimateMobileEntryRowHeight([...short, ...Array.from({ length: 6 }, () => row('好')), long])).toBe(200);
    expect(estimateMobileEntryRowHeight([...short, long, ...Array.from({ length: 6 }, () => row('好'))])).toBe(137);
  });

  it('does not read folded reports as long replies', () => {
    const report = { ...long, message: { ...(long as any).message, orcaCard: {} } } as unknown as MobileMessageRenderItem;
    expect(estimateMobileEntryRowHeight(Array.from({ length: 10 }, () => report))).toBe(120);
  });

  it.each([['brackets', '['], ['blank lines', '\n'], ['long links', '[a](https://example.com/path)']])(
    'stops reading a huge message of %s after one screen', (_name, unit) => {
      const item = row(unit.repeat(200_000));
      const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
      let height: number;
      let reads: number;
      try {
        height = estimateMobileEntryRowHeight([item]);
        reads = charCodeAt.mock.calls.length;
      } finally {
        charCodeAt.mockRestore();
      }
      expect(height).toBe(200);
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThan(2_000);
    });
});

describe('question lead before its rows are measured', () => {
  const items = buildMobileMessageRenderItems([
    { id: 'q', role: 'user', content: '阅读位置'.repeat(55) }, { id: 'r', role: 'assistant', content: '回复' },
  ].map((message, index) => ({ ...message, clientId: message.id, sessionId: 's', toolUseId: null, agentMeta: null,
    createdAt: new Date(1_700_000_000_000 + index).toISOString() })) as RemoteMessage[]);
  const lead = (knownSizes: Map<string, number>, guess: number) => findMobileTurnQuestionLead(items, 1, {
    knownSizes, getMeasuredPositionAtIndex: (index) => index * guess,
  })!.leadHeightPx;

  it.each([100, 800])('does not depend on the height the list guesses for it (%i)', (guess) => {
    expect(lead(new Map(), guess)).toBe(116);
    expect(lead(new Map([[items[0].key, guess]]), guess)).toBe(guess);
  });
});
