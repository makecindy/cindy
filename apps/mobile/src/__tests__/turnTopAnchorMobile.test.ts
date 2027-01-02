import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as scrollModel from '@/session/messageScroll';
import { mobileRowIndexForItemKey } from '@/session/companionSilentTurns';
import { MOBILE_FOCUS_SETTLE_MAX_MS, resolveMobileHistoryAnchorOffset, stepMobileFocusSettle } from '@/session/messageHistoryAnchor';
import { createMobileTailFollower } from '@/session/messageTailFollower';
import {
  DEFAULT_TURN_TOP_PADDING_PX,
  doesMobileReplyOverflowViewport,
  evaluateMobileTurnTopAnchor,
  findMobileLatestTurnReply,
  mobileSplitReplyOpening,
  findMobileTurnQuestionLead,
  measureMobileTurnReplySpanHeightPx,
  shouldResetTurnTopOverride,
  visibleMarkdownTextForHeightEstimate,
  type MobileTurnReplyLike,
} from '@/session/messageScroll';
import {
  __test_internals as expandedBlockMemoryTest,
  isFoldableBlockExpanded,
} from '@/session/expandedBlockMemory';
import type { MobileMessageItem, MobileMessageRenderItem } from '@/session/messageRenderModel';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import { lineHeight, spacing } from '@/theme/tokens';

function makeMessageItem(
  key: string,
  role: 'user' | 'assistant' | 'tool_use' | 'thinking',
  body: string,
  extraMessage: Partial<NormalizedRemoteMessage> = {},
): MobileMessageItem {
  return {
    type: 'message',
    key,
    message: {
      key,
      role,
      kind: role === 'tool_use' ? 'tool' : role === 'thinking' ? 'thinking' : role,
      label: role,
      body,
      align: role === 'user' ? 'user' : 'agent',
      createdAt: '2026-03-30T00:00:00Z',
      source: {
        id: `id-${key}`,
        clientId: `cid-${key}`,
        role,
        content: body,
        createdAt: '2026-03-30T00:00:00Z',
      } as any,
      ...extraMessage,
    },
  };
}

function makeWorkGroupItem(key: string): MobileMessageRenderItem {
  return {
    type: 'work_group',
    key,
    children: [],
  };
}

function makeToolGroupItem(key: string): MobileMessageRenderItem {
  return {
    type: 'tool_group',
    key,
    tools: [],
  };
}

function makeSubagentGroupItem(key: string): MobileMessageRenderItem {
  return {
    type: 'subagent_group',
    key,
    header: { description: null, subagentType: null },
    childItems: [],
    summary: null,
    status: 'completed',
  };
}

function makeThinkingItem(key: string, body: string): MobileMessageRenderItem {
  return {
    type: 'thinking',
    key,
    redacted: false,
    message: {
      key,
      role: 'thinking',
      kind: 'thinking',
      label: 'thinking',
      body,
      align: 'agent',
      createdAt: '2026-03-30T00:00:00Z',
      source: {
        id: `id-${key}`,
        clientId: `cid-${key}`,
        role: 'thinking',
        content: body,
        createdAt: '2026-03-30T00:00:00Z',
      } as any,
    },
  };
}

describe('turnTopAnchorMobile', () => {
  describe('findMobileLatestTurnReply', () => {
    it('returns null for an empty list', () => {
      expect(findMobileLatestTurnReply([])).toBeNull();
    });

    it('returns null when there are only user messages', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'hello'),
      ];
      expect(findMobileLatestTurnReply(items)).toBeNull();
    });

    it('returns null if assistant content is empty or whitespace only', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'hello'),
        makeMessageItem('a1', 'assistant', '   \n  '),
      ];
      expect(findMobileLatestTurnReply(items)).toBeNull();
    });

    it('finds the assistant reply after the latest user message with accurate textLength and lineCount', () => {
      const body = 'First line\nSecond line\nThird line';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'hello'),
        makeMessageItem('a1', 'assistant', body),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a1',
        index: 1,
        textLength: body.length,
        lineCount: 3,
      });
    });

    it('skips tool groups, work groups, subagent groups and thinking items to locate the substantive reply', () => {
      const body = 'Here is the result after tool processing.';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'run tool'),
        makeThinkingItem('th1', 'thinking...'),
        makeWorkGroupItem('wg1'),
        makeToolGroupItem('tg1'),
        makeSubagentGroupItem('sg1'),
        makeMessageItem('a1', 'assistant', body),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a1',
        index: 5,
        textLength: body.length,
        lineCount: 1,
      });
    });

    it('skips progress assistant before work_group and picks final assistant', () => {
      const progressBody = 'Let me check the files...';
      const finalBody = 'Here is the final answer after tool completion.';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'investigate issue'),
        makeMessageItem('a-progress', 'assistant', progressBody),
        makeWorkGroupItem('wg1'),
        makeMessageItem('a-final', 'assistant', finalBody),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a-final',
        index: 3,
        textLength: finalBody.length,
        lineCount: 1,
      });
    });

    it('returns null when work_group is still running after progress assistant', () => {
      const progressBody = 'Let me check the files...';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'investigate issue'),
        makeMessageItem('a-progress', 'assistant', progressBody),
        makeWorkGroupItem('wg1'),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toBeNull();
    });

    it('selects the first substantive assistant reply after the LATEST user message across multiple turns', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'turn 1'),
        makeMessageItem('a1', 'assistant', 'reply 1'),
        makeMessageItem('u2', 'user', 'turn 2'),
        makeToolGroupItem('tg2'),
        makeMessageItem('a2', 'assistant', 'reply 2 part 1'),
        makeMessageItem('a3', 'assistant', 'reply 2 part 2'),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a2',
        index: 4,
        textLength: 'reply 2 part 1'.length + 'reply 2 part 2'.length,
        lineCount: 2,
      });
    });

    it('finds initial greeting assistant reply when no user message exists', () => {
      const body = 'Hello, how can I help you?';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('a0', 'assistant', body),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a0',
        index: 0,
        textLength: body.length,
        lineCount: 1,
      });
    });

    it('aggregates multiple consecutive split assistant paragraphs into textLength and lineCount', () => {
      const p1 = 'First paragraph of the answer.\nLine 2 of first paragraph.';
      const p2 = 'Second paragraph with more detail.';
      const p3 = 'Third concluding paragraph.';
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Explain topic'),
        makeMessageItem('a1', 'assistant', p1),
        makeMessageItem('a2', 'assistant', p2),
        makeMessageItem('a3', 'assistant', p3),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a1',
        index: 1,
        textLength: p1.length + p2.length + p3.length,
        lineCount: 2 + 1 + 1,
      });
    });

    it('only measures the opening of the same split answer, never the question or a previous turn', () => {
      const first = makeMessageItem('first', 'assistant', 'start');
      const last = makeMessageItem('last', 'assistant', 'end');
      const question = makeMessageItem('q', 'user', 'question');
      expect(mobileSplitReplyOpening([question, first, last], 2)).toEqual({ key: 'first', index: 1 });
      expect(mobileSplitReplyOpening([question, last], 1)).toBeUndefined();
      expect(mobileSplitReplyOpening([first, question, last], 2)).toBeUndefined();
      expect(mobileSplitReplyOpening([first, question], 1)).toBeUndefined();
      expect(mobileSplitReplyOpening([makeMessageItem('previous', 'assistant', 'old', { isTurnFinalAssistant: true }), last], 1)).toBeUndefined();
    });

    it('preserves synthetic continuation triggers as turn boundaries and selects latest turn reply', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'First question'),
        makeMessageItem('a1', 'assistant', 'First answer', { turnCompleted: true }),
        makeMessageItem('a2', 'assistant', 'Second continued answer', {
          isSynthetic: true,
        } as any),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a2',
        index: 2,
        textLength: 'Second continued answer'.length,
        lineCount: 1,
      });
    });

    it('treats intervening todo and plan items as work boundaries', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Task request'),
        makeMessageItem('a-progress', 'assistant', 'Starting plan...'),
        {
          type: 'todo',
          key: 'todo-item-1',
          todo: { id: 't1', title: 'Task item', status: 'pending' },
        } as any,
        makeMessageItem('a-final', 'assistant', 'Task completed successfully!'),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a-final',
        index: 3,
        textLength: 'Task completed successfully!'.length,
        lineCount: 1,
      });
    });

    it('does not treat turn-end tool_media as work boundary that overwrites reply', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Generate image'),
        makeToolGroupItem('tg1'),
        makeMessageItem('a-reply', 'assistant', 'Here is the generated image:'),
        {
          type: 'tool_media',
          key: 'turn-end-media-call-1',
          tools: [],
        } as any,
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a-reply',
        index: 2,
        textLength: 'Here is the generated image:'.length,
        lineCount: 1,
      });
    });

    it('classifies commentary assistant message as work, skipping it in favor of final answer', () => {
      const commentaryBody = Array.from({ length: 20 }, (_, i) => `Thinking commentary ${i}`).join('\n');
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'How does this work?'),
        {
          ...makeMessageItem('a-commentary', 'assistant', commentaryBody),
          message: {
            ...makeMessageItem('a-commentary', 'assistant', commentaryBody).message!,
            source: { agentMeta: { assistantPhase: 'commentary' } } as any,
          },
        },
        makeMessageItem('a-final', 'assistant', 'Here is the final explanation.'),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toEqual({
        key: 'a-final',
        index: 2,
        textLength: 'Here is the final explanation.'.length,
        lineCount: 1,
      });
    });

    it('returns null when turn only contains commentary assistant message', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'How does this work?'),
        {
          ...makeMessageItem('a-commentary', 'assistant', 'Thinking out loud...'),
          message: {
            ...makeMessageItem('a-commentary', 'assistant', 'Thinking out loud...').message!,
            source: { agentMeta: { assistantPhase: 'commentary' } } as any,
          },
        },
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result).toBeNull();
    });

    it('treats answered interaction rows as reply boundaries in mobile', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Do you want to proceed?'),
        makeMessageItem('a-preamble', 'assistant', 'Let me ask you first.'),
        makeMessageItem('ask1', 'ask_user' as any, '{"question":"Proceed?"}'),
        makeMessageItem('a-final', 'assistant', 'Thank you for answering, here is the full explanation.'),
      ];
      const result = findMobileLatestTurnReply(items);
      expect(result?.key).toBe('a-final');
    });
  });

  describe('visibleMarkdownTextForHeightEstimate', () => {
    it('strips Markdown reference link definitions', () => {
      const input = 'Here is text\n[1]: https://example.com/very/long/url "Title"\nMore text';
      const visible = visibleMarkdownTextForHeightEstimate(input);
      expect(visible).toBe('Here is text\n\nMore text');
    });

    it('replaces image syntax with alt text or empty', () => {
      const input = 'Image: ![a cute dog](https://example.com/dog.png) and ![](https://example.com/anon.png)';
      const visible = visibleMarkdownTextForHeightEstimate(input);
      expect(visible).toBe('Image: a cute dog and ');
    });

    it('replaces inline link syntax with label', () => {
      const input = `[ok](https://example.com/${'a'.repeat(600)})`;
      const visible = visibleMarkdownTextForHeightEstimate(input);
      expect(visible).toBe('ok');
    });

    it('preserves bare and autolink URLs fully for height estimation', () => {
      const url = `https://example.com/${'b'.repeat(200)}`;
      const input = `Visit ${url} today and <${url}>`;
      const visible = visibleMarkdownTextForHeightEstimate(input);
      expect(visible).toBe(`Visit ${url} today and ${url}`);
    });
  });

  describe('doesMobileReplyOverflowViewport', () => {
    it('returns false when viewportHeight <= 0, contentHeight <= viewportHeight, or unobscuredHeight <= 0', () => {
      expect(doesMobileReplyOverflowViewport({
        textLength: 1000,
        lineCount: 50,
        viewportHeight: 0,
        contentHeight: 2000,
      })).toBe(false);

      expect(doesMobileReplyOverflowViewport({
        textLength: 1000,
        lineCount: 50,
        viewportHeight: 800,
        contentHeight: 600,
      })).toBe(false);

      expect(doesMobileReplyOverflowViewport({
        textLength: 1000,
        lineCount: 50,
        viewportHeight: 800,
        contentHeight: 2000,
        topInsetPx: 450,
        bottomInsetPx: 450,
      })).toBe(false);
    });

    it('returns false for a short 2-line reply at the bottom of long conversation', () => {
      const result = doesMobileReplyOverflowViewport({
        textLength: 40,
        lineCount: 2,
        viewportHeight: 800,
        contentHeight: 3000,
      });
      expect(result).toBe(false);
    });

    it('returns false when reply streaming growth delta is provided for a short answer without overflow', () => {
      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 600,
        topInsetPx: 96,
        bottomInsetPx: 132,
      })).toBe(false);

      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 500,
        topInsetPx: 96,
        bottomInsetPx: 132,
      })).toBe(false);

      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 790,
      })).toBe(false);

      expect(doesMobileReplyOverflowViewport({
        textLength: 100,
        lineCount: 5,
        viewportHeight: 800,
        contentHeight: 2500,
        replyGrowthDeltaPx: 500,
      })).toBe(false);
    });

    it('returns true when estimated reply height exceeds unobscured height threshold', () => {
      const result = doesMobileReplyOverflowViewport({
        textLength: 800,
        lineCount: 40,
        viewportHeight: 800,
        contentHeight: 2000,
      });
      expect(result).toBe(true);
    });

    it('handles small viewport heights respecting the 120px minimum threshold', () => {
      expect(doesMobileReplyOverflowViewport({
        textLength: 150,
        lineCount: 7,
        viewportHeight: 130,
        contentHeight: 1000,
      })).toBe(true);

      expect(doesMobileReplyOverflowViewport({
        textLength: 20,
        lineCount: 1,
        viewportHeight: 130,
        contentHeight: 1000,
      })).toBe(false);
    });

    it('does not trigger top-anchor for compact markdown link with 600-char URL', () => {
      const longUrlReply = `[ok](https://example.com/${'a'.repeat(600)})`;
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Status check?'),
        makeMessageItem('a1', 'assistant', longUrlReply),
      ];

      const reply = findMobileLatestTurnReply(items)!;
      expect(reply).not.toBeNull();
      expect(reply.textLength).toBe(2);
      expect(reply.lineCount).toBe(1);

      const overflows = doesMobileReplyOverflowViewport({
        textLength: reply.textLength,
        lineCount: reply.lineCount,
        viewportHeight: 800,
        contentHeight: 2500,
        topInsetPx: 96,
        bottomInsetPx: 132,
      });

      expect(overflows).toBe(false);
    });

    it('does not overflow for unchanged 1-line reply even when list growth delta is large due to footer', () => {
      const result = doesMobileReplyOverflowViewport({
        textLength: 12,
        lineCount: 1,
        viewportHeight: 800,
        contentHeight: 3000,
        replyGrowthDeltaPx: 750,
      });
      expect(result).toBe(false);
    });

    it('respects measuredReplyHeightPx overriding character estimate cleanly', () => {
      expect(doesMobileReplyOverflowViewport({
        textLength: 40,
        lineCount: 2,
        viewportHeight: 800,
        contentHeight: 2500,
        measuredReplyHeightPx: 600,
        topInsetPx: 96,
        bottomInsetPx: 132,
      })).toBe(true);

      expect(doesMobileReplyOverflowViewport({
        textLength: 2000,
        lineCount: 80,
        viewportHeight: 800,
        contentHeight: 2500,
        measuredReplyHeightPx: 100,
        topInsetPx: 96,
        bottomInsetPx: 132,
      })).toBe(false);
    });
  });

  describe('evaluateMobileTurnTopAnchor state machine transitions', () => {
    const viewportHeight = 800;
    const contentHeight = 2500;

    it('follows bottom when reply is short and does not overflow', () => {
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: 'reply-1',
        replyIndex: 3,
        contentHeight,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: null,
        isOverflowingViewport: false,
      });

      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });

    it('anchors to reply top once when reply overflows viewport', () => {
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: 'reply-1',
        replyIndex: 3,
        contentHeight,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: null,
        isOverflowingViewport: true,
      });

      expect(decision).toEqual({
        action: 'anchor-reply-top',
        targetIndex: 3,
        nextAnchoredReplyKey: 'reply-1',
      });
    });

    it('holds reply top without repeated jumps once anchored', () => {
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: 'reply-1',
        replyIndex: 3,
        contentHeight: contentHeight + 200,
        viewportHeight,
        anchoredReplyKey: 'reply-1',
        explicitBottomOverrideKey: null,
        isOverflowingViewport: true,
      });

      expect(decision).toEqual({
        action: 'hold-reply-top',
        targetIndex: 3,
        nextAnchoredReplyKey: 'reply-1',
      });
    });

    it('yields to follow-bottom when user explicitly overrides for that reply (JumpToBottom)', () => {
      const decision = evaluateMobileTurnTopAnchor({
        replyKey: 'reply-1',
        replyIndex: 3,
        contentHeight: contentHeight + 400,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: 'reply-1',
        isOverflowingViewport: true,
      });

      expect(decision).toEqual({
        action: 'follow-bottom',
        targetIndex: null,
        nextAnchoredReplyKey: null,
      });
    });

    it('resets bottom override on a new user turn and allows anchoring the next reply', () => {
      const previousKey = 'reply-1';
      const nextKey = 'reply-2';

      expect(shouldResetTurnTopOverride(previousKey, nextKey)).toBe(true);
      expect(shouldResetTurnTopOverride(previousKey, previousKey)).toBe(false);

      const decision = evaluateMobileTurnTopAnchor({
        replyKey: nextKey,
        replyIndex: 7,
        contentHeight: 3500,
        viewportHeight,
        anchoredReplyKey: null,
        explicitBottomOverrideKey: null,
        isOverflowingViewport: true,
      });

      expect(decision).toEqual({
        action: 'anchor-reply-top',
        targetIndex: 7,
        nextAnchoredReplyKey: 'reply-2',
      });
    });

    it('retains DEFAULT_TURN_TOP_PADDING_PX constant value of 16', () => {
      expect(DEFAULT_TURN_TOP_PADDING_PX).toBe(16);
    });
  });

const source = ts.createSourceFile('MessageRenderer.tsx', readFileSync(
  resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const renderer = source.statements.find((node): node is ts.FunctionDeclaration => (
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageRenderer'
));
const callbackNames = [
  'markProgrammaticScroll', 'clearProgrammaticScroll', 'markMobileMvcpSettle',
  'isUserControllingScroll', 'revealPositionedHistory', 'getTailFollower', 'resumeDisclosureFollow', 'scrollToEndProgrammatically', 'runStickToLatestVerify',
  'repinAfterViewportExpand', 'reconcileDisclosureViewportShrink', 'normalizeMessageScrollMetrics', 'holdForOpenDisclosure',
  'scrollToOffsetProgrammatically', 'scrollToIndexProgrammatically',
  'scrollToBottom', 'handleJumpToBottom', 'handleFollowLatestRequest', 'checkTurnTopAnchor', 'releaseTurnTopAnchor', 'takeOverEntryPosition', 'handleScroll',
  'maybeTriggerHistoryTouch',
  'handleScrollBeginDrag', 'handleScrollEndDrag',
  'handleHistoryTouchStart', 'handleHistoryTouchEnd', 'handleHistoryTouchCancel',
  'handleMomentumScrollBegin', 'handleMomentumScrollEnd',
  'handleContentSize', 'handleListLayout', 'handleMessageListLayout', 'handleItemSizeChanged', 'reconcileReopeningAnchor', 'keepInlineKeyboard', 'handleLoadEarlierPress',
] as const;
type CallbackName = typeof callbackNames[number];
const declarations = renderer!.body!.statements.filter((node) => (
  ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => (
    ts.isIdentifier(declaration.name) && callbackNames.includes(declaration.name.text as CallbackName)
  ))
));
const constants = source.statements.filter((node) => (
  ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => (
    ts.isIdentifier(declaration.name) && /^MOBILE_PROGRAMMATIC_.*_MS$/.test(declaration.name.text)
  ))
));
const compiled = ts.transpileModule([
  ...constants.map((node) => node.getText(source)),
  ...declarations.map((node) => node.getText(source)),
  `return { ${callbackNames.join(', ')} };`,
].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const focusOwnershipNames = new Set(['focusRunKey', 'focusedItemKeyRef', 'focusOwnershipKey', 'focusOwnershipKeyRef']);
const focusOwnershipStatements = renderer!.body!.statements.filter((node) => (
  (ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) => (
    ts.isIdentifier(declaration.name) && focusOwnershipNames.has(declaration.name.text)
  ))) || (ts.isExpressionStatement(node) && node.getText(source).startsWith('focusedItemKeyRef.current ='))
  || (ts.isIfStatement(node) && node.expression.getText(source).startsWith('focusOwnershipKeyRef.current'))
));
const renderFocusOwnership = new Function('useRef', 'focusedItemKey', 'focusedRequestKey', 'historyViewportKey',
  ts.transpileModule(focusOwnershipStatements.map((node) => node.getText(source)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText);

const focusAndSendEffects = renderer!.body!.statements.flatMap((node) => {
  if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return [];
  const call = node.expression;
  const text = call.arguments[0]?.getText(source) ?? '';
  return (call.expression.getText(source) === 'useLayoutEffect' && text.includes('followedLocalSendKeysRef.current'))
    || (call.expression.getText(source) === 'useEffect' && text.includes('lastAppliedFocusKeyRef.current === focusRunKey'))
    ? [text] : [];
});
const compiledFocusAndSendEffects = ts.transpileModule(`return [${focusAndSendEffects.join(',')}];`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const messageWindowUpdateEffects = renderer!.body!.statements.flatMap((node) => {
  if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)
    || node.expression.expression.getText(source) !== 'useEffect') return [];
  const text = node.expression.arguments[0]?.getText(source) ?? '';
  return text.includes('evaluateMessageWindowUpdate({') ? [text] : [];
});
const compiledMessageWindowUpdateEffects = ts.transpileModule(`return [${messageWindowUpdateEffects.join(',')}];`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function productionHarness(options: {
  realTailFollower?: boolean;
  topOverlayHeight?: number;
  bottomOverlayHeight?: number;
  listBottomPadding?: number;
  viewportHeight?: number;
  positionAtIndex?: (index: number) => number | undefined;
  positionByKey?: (key: string) => number | undefined;
  sizeAtIndex?: (index: number) => number | undefined;
  sizes?: Map<string, number>;
  contentLength?: () => number;
  resolveAnchorOffset?: (anchor: any) => number | null;
  scrollToIndexImpl?: (params: any) => Promise<void> | undefined;
} = {}) {
  const ref = <T>(current: T) => ({ current });
  const viewportHeight = options.viewportHeight ?? 800;
  const topOverlayHeight = options.topOverlayHeight ?? 96;
  const bottomOverlayHeight = options.bottomOverlayHeight ?? 132;
  const listBottomPadding = options.listBottomPadding ?? bottomOverlayHeight;

  const listDataRef = ref<MobileMessageRenderItem[]>([]);
  const detachedReadingRef = ref(false);
  const previousItemKeysRef = ref<readonly string[]>([]);
  const scrollMetricsRef = ref({
    viewportHeight,
    contentHeight: 900,
    offsetY: 100,
  });

  const topOverlayHeightRef = ref<number | undefined>(topOverlayHeight);
  const bottomOverlayHeightRef = ref<number | undefined>(bottomOverlayHeight);
  const listTopPaddingRef = ref(topOverlayHeight);
  const listBottomPaddingRef = ref(listBottomPadding);

  const nearBottomRef = ref(true);
  const anchoredTurnTopKeyRef = ref<string | null>(null);
  const anchoredTurnTopTargetIndexRef = ref<number | null>(null);
  const disclosureResizePendingRef = ref(new Map<string, { row: string; step: 'opening' | 'open' | 'closed' }>());
  const disclosureFollowSuspendedRef = ref(false);
  const disclosureViewportRef = ref<scrollModel.MessageScrollMetrics | null>(null);
  const focusedItemKeyRef = ref<string | null>(null);
  const focusRefs: { current: unknown }[] = [focusedItemKeyRef];
  let focusRendered = false;
  const renderFocus = (key: string | null, request: string, session = 'session') => {
    if (!focusRendered) focusedItemKeyRef.current = key;
    focusRendered = true;
    let index = 0;
    renderFocusOwnership((initial: unknown) => {
      const slot = index++;
      return focusRefs[slot] ??= ref(initial);
    }, key, request, session);
  };
  const explicitBottomOverrideKeyRef = ref<string | null>(null);
  const replyBaselineContentHeightRef = ref<{ key: string; height: number } | null>(null);

  const isDraggingRef = ref(false);
  const isMomentumScrollingRef = ref(false);
  const dragStartOffsetYRef = ref<number | null>(null);
  const pendingViewportExpandPreviousHeightRef = ref(0);
  const historyTouchStartYRef = ref<number | null>(null);
  const historyTouchTriggeredRef = ref(false);
  const userScrollForOlderRef = ref(false);
  const lastAutoLoadEarlierKeyRef = ref<string | null>(null);
  const programmaticScrollGenerationRef = ref(0);
  const programmaticScrollTimerRef = ref<unknown>(null);
  const programmaticScrollInFlightRef = ref(false);
  const programmaticAnimatedScrollInFlightRef = ref(false);
  const programmaticScrollSettleAtRef = ref(0);
  const mvcpSettleAtRef = ref(0);
  const historyActiveRef = ref(true);
  const historyPositioningRef = ref(true);
  const readingOlderRef = ref(false);
  const inlineEditorCountRef = ref(0);
  const nativeScrollEventSequenceRef = ref(0);
  const historyPrependTransactionRef = ref(null);
  const historyAnchorVerifyFrameRef = ref<number | null>(null);
  const queuedLoadEarlierRef = ref(false);
  const acknowledgeCompanionReadRef = ref(vi.fn());
  const reopeningAnchorRef = ref<any>(null);
  const itemsForStructureRef = ref<unknown[]>([]);
  const entryBookmarkRef = ref(null);
  const readingTailRef = ref<{ clientId: string } | undefined>(undefined);
  const readingPositionActiveRef = ref(() => true);
  const initialAnchorDoneRef = ref(true);

  const mockTailFollower = {
    contentChanged: vi.fn(),
    reset: vi.fn(),
    requestEnd: vi.fn((animated?: boolean) => {
      mockListRef.current.scrollToEnd({ animated });
    }),
    reconcile: vi.fn(),
  };
  const tailFollowerRef = ref<any>(options.realTailFollower ? null : mockTailFollower);

  const mockListRef = ref({
    getState: () => ({
      scrollLength: scrollMetricsRef.current.viewportHeight,
      contentLength: options.contentLength ? options.contentLength() : scrollMetricsRef.current.contentHeight,
      scroll: scrollMetricsRef.current.offsetY,
      data: listDataRef.current,
      sizeAtIndex: options.sizeAtIndex ?? (() => 100),
      ...(options.sizes ? { sizes: options.sizes } : {}),
      ...(options.positionAtIndex ? { positionAtIndex: options.positionAtIndex } : {}),
      ...(options.positionByKey ? { positionByKey: options.positionByKey } : {}),
    }),
    scrollToEnd: vi.fn((_opts?: { animated?: boolean }) => {
      scrollMetricsRef.current.offsetY = scrollMetricsRef.current.contentHeight - scrollMetricsRef.current.viewportHeight;
    }),
    scrollToIndex: vi.fn((params?: any) => options.scrollToIndexImpl?.(params)),
    scrollToOffset: vi.fn(),
  });

  const setIsAwayFromBottom = vi.fn();
  const setHasNewMessages = vi.fn();
  const checkTurnTopAnchorRef = ref<any>(null);
  const localSendTimes = new Map<string, number>();
  const scheduledFrames: Array<() => void> = [];
  const scheduleFrame = (cb: FrameRequestCallback) => {
    scheduledFrames.push(() => cb(0));
    return scheduledFrames.length;
  };
  const flushFrames = () => {
    while (scheduledFrames.length > 0) scheduledFrames.shift()!();
  };
  const flushFrame = () => {
    for (const run of scheduledFrames.splice(0)) run();
  };

  const coveredHeight = ref(0);
  const questionStopTime = { value: 0 };

  const environment: Record<string, any> = {
    ...scrollModel,
    Platform: { OS: 'android' },
    chatKeyboard: { coveredHeight, questionStopTime },
    keyboardCoverRef: ref(0),
    spacing,
    lineHeight,
    requestAnimationFrame: scheduleFrame,
    cancelAnimationFrame: vi.fn(),
    listData: listDataRef.current,
    listDataRef,
    previousItemKeysRef,
    topOverlayHeight,
    topOverlayHeightRef,
    bottomOverlayHeight,
    bottomOverlayHeightRef,
    listTopPaddingRef,
    listBottomPaddingRef,
    opensAwayFromEndRef: { current: false },
    scrollMetricsRef,
    nearBottomRef,
    anchoredTurnTopKeyRef,
    anchoredTurnTopTargetIndexRef,
    disclosureResizePendingRef,
    disclosureFollowSuspendedRef,
    disclosureViewportRef,
    followingDisclosureKeyRef: ref<string | null>(null),
    createMobileTailFollower,
    expandedBlockMemory: { isFoldableBlockExpanded },
    focusedItemKeyRef,
    explicitBottomOverrideKeyRef,
    replyBaselineContentHeightRef,
    isDraggingRef,
    isMomentumScrollingRef,
    dragStartOffsetYRef,
    pendingViewportExpandPreviousHeightRef,
    historyTouchStartYRef,
    historyTouchTriggeredRef,
    userScrollForOlderRef,
    openedRowHoldsHistoryRef: ref(false),
    foldedAwayRef: ref(false),
    lastAutoLoadEarlierKeyRef,
    programmaticScrollGenerationRef,
    programmaticScrollTimerRef,
    programmaticScrollInFlightRef,
    programmaticAnimatedScrollInFlightRef,
    programmaticScrollSettleAtRef,
    mvcpSettleAtRef,
    legendListScrollPendingRef: ref(false),
    historyPrependNativeMvcpDisabledRef: ref(false),
    CANCEL_LEGEND_LIST_SCROLL_SENTINEL: {},
    historyActiveRef,
    historyPositioningRef,
    onUserScrollBeginRef: ref(undefined),
    readingOlderRef,
    inlineEditorCountRef,
    setInlineEditorCount: vi.fn(),
    nativeScrollEventSequenceRef,
    historyPrependTransactionRef,
    historyAnchorVerifyFrameRef,
    queuedLoadEarlierRef,
    acknowledgeCompanionReadRef,
    reopeningAnchorRef,
    reopeningFrameRef: ref<number | null>(null),
    releaseYieldingHome: vi.fn(), loadNewerNearEnd: vi.fn(), requestLoadNewer: vi.fn(), loadingNewerRef: { current: null }, focusOwnershipKeyRef: { current: 'jump' }, lastLoadNewerKeyRef: { current: null }, detachedReadingRef, detachedReading: false, previousWindowDetachedRef: { current: false },
    stepMobileFocusSettle,
    MOBILE_FOCUS_SETTLE_MAX_MS,
    itemsForStructureRef,
    readingPositionActiveRef,
    remoteDeviceId: 'remote-device',
    scrollResetKey: 'session',
    reopeningPosition: undefined,
    captureCurrentHistoryAnchor: vi.fn(() => null),
    getCurrentHistoryTopOffsetAdjustment: vi.fn(() => 0),
    resolveMobileMessageHistoryAnchorOffset: vi.fn((anchor: any) =>
      options.resolveAnchorOffset ? options.resolveAnchorOffset(anchor) : 600,
    ),
    initialAnchorDoneRef,
    initialRevealAnimationRef: ref(null),
    initialRevealProgress: { setValue: vi.fn() },
    setSilentTurnsRevealedAtRef: { current: vi.fn() }, mobileRowIndexForItemKey,
    setListRevealed: vi.fn(),
    tailFollowerRef,
    listRef: mockListRef, listMetricsRef: ref({ footerSize: 0, headerSize: 0 }),
    setIsAwayFromBottom,
    setHasNewMessages,
    setPreviousUserTarget: vi.fn(),
    refreshPreviousUserTarget: vi.fn(),
    attemptAutoLoadEarlier: vi.fn(),
    handoffHistoryPrependToUser: vi.fn(),
    scheduleHistoryPrependUserHandoffSettle: vi.fn(),
    scheduleAndroidHistoryPrependCommitCheck: vi.fn(),
    noteAndroidNativeMvcpActivity: vi.fn(),
    restoreSidebarPosition: vi.fn(),
    scheduleQueuedLoadEarlierFlush: vi.fn(),
    scheduleStickyShareCheck: vi.fn(),
    scheduleHistoryAnchorRestore: vi.fn(),
    cancelHistoryPrependTransaction: vi.fn(),
    requestLoadEarlier: vi.fn(),
    mobileDebugEnabled: () => false,
    mobileDebugLog: vi.fn(),
    sampleScrollDebug: () => false,
    useCallback: (cb: any) => cb,
    useStableCallback: (cb: any) => cb,
    usePositionBoundHandler: (_position: unknown, run: any) => (event: unknown) => run(event, true),
    processViewport: {
      inspecting: ref(false),
      scroll: vi.fn(() => false),
      resume: vi.fn(),
    },
    richContent: { onScroll: vi.fn() },
    readingPosition: { write: vi.fn() },
    saveCurrentReadingPosition: vi.fn(),
    refreshReadingPositionAfterResize: vi.fn(),
    messageListVisibility: { viewportChanged() {} },
    shareSelectionActiveRef: ref(false),
    entryBookmarkRef, companionEntryReleasedRef: ref(false),
    WAITING_FOR_ENTRY_BOOKMARK: Symbol('waiting-for-entry-bookmark'),
    readingTailRef,
    MOBILE_ANCHOR_VERIFY_TOLERANCE: 4,
    checkTurnTopAnchorRef,
    localSendStartedAt: (itemKey: string) => localSendTimes.get(itemKey) ?? null,
    LOCAL_SEND_FRESH_MS: 15_000,
  };

  const callbacks = new Function(...Object.keys(environment), compiled)(
    ...Object.values(environment),
  ) as Record<CallbackName, (...args: unknown[]) => any>;

  checkTurnTopAnchorRef.current = callbacks.checkTurnTopAnchor;
  const lastAppliedFocusKeyRef = ref<string | null>(null);
  const followedLocalSendKeysRef = ref(new Set<string>());
  const runFocusAndSendEffects = (key: string, request: string) => {
    const bindings = {
      ...environment, ...callbacks, listData: listDataRef.current,
      historyActive: true, historyPositioning: true, focusedItemKey: key,
      focusRunKey: `${request}:${key}`, lastAppliedFocusKeyRef, followedLocalSendKeysRef,
      localSendStartedAt: (itemKey: string) => localSendTimes.get(itemKey) ?? null,
      LOCAL_SEND_FRESH_MS: 15_000, listRevealed: true,
      initialRevealGenerationRef: ref(0), initialRevealAnimationRef: ref(null),
    };
    const effects = new Function(...Object.keys(bindings), compiledFocusAndSendEffects)(...Object.values(bindings));
    for (const effect of effects) effect();
  };

  const runMessageWindowUpdateEffect = () => {
    const bindings = {
      evaluateMessageWindowUpdate: scrollModel.evaluateMessageWindowUpdate,
      disclosureResizePendingRef,
      previousItemKeysRef,
      detachedReading: false,
      previousWindowDetachedRef: { current: false },
      nearBottomRef,
      userScrollForOlderRef,
      setIsAwayFromBottom,
      setHasNewMessages,
      focusedItemKey: null,
      checkTurnTopAnchorRef,
      scrollMetricsRef,
      runStickToLatestVerify: callbacks.runStickToLatestVerify,
      initialAnchorDoneRef,
      historyPositioningRef,
      itemKeys: listDataRef.current.map((item) => item.key),
    };
    const effects = new Function(...Object.keys(bindings), compiledMessageWindowUpdateEffects)(...Object.values(bindings));
    for (const effect of effects) effect();
  };

  const scrollEvent = (offsetY: number, contentHeight = scrollMetricsRef.current.contentHeight) => ({
    nativeEvent: {
      contentSize: { height: contentHeight },
      contentOffset: { y: offsetY },
      layoutMeasurement: { height: viewportHeight },
    },
  });

  return {
    callbacks,
    coveredHeight,
    questionStopTime,
    bottomOverlayHeightRef,
    listBottomPaddingRef,
    opensAwayFromEndRef: { current: false },
    listDataRef,
    detachedReadingRef,
    previousItemKeysRef,
    scrollMetricsRef,
    nearBottomRef,
    anchoredTurnTopKeyRef,
    anchoredTurnTopTargetIndexRef,
    reopeningAnchorRef,
    historyPositioningRef,
    focusedItemKeyRef,
    readingOlderRef,
    renderFocus,
    localSendTimes,
    runFocusAndSendEffects,
    runMessageWindowUpdateEffect,
    explicitBottomOverrideKeyRef,
    replyBaselineContentHeightRef,
    inlineEditorCountRef,
    isDraggingRef,
    isMomentumScrollingRef,
    historyTouchStartYRef,
    userScrollForOlderRef,
    mockTailFollower,
    mockListRef,
    setIsAwayFromBottom,
    setHasNewMessages,
    checkTurnTopAnchorRef,
    scrollEvent,
    flushFrames,
    flushFrame,
  };
}

  describe('real production MessageRenderer callbacks', () => {
    afterEach(() => vi.unstubAllGlobals());
    it('anchors once below top chrome when reply grows past unobscured viewport and holds on further growth', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} with detailed explanation`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];

      h.callbacks.handleContentSize(400, 1500);

      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).toHaveBeenCalledWith(true);
      expect(h.mockTailFollower.contentChanged).not.toHaveBeenCalled();

      h.callbacks.handleContentSize(400, 1700);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockTailFollower.contentChanged).not.toHaveBeenCalled();
    });

    it('keeps following through a keyboard open and close, then stops at the question once the same reply fills the screen', () => {
      const sizes = new Map([['u1', 60], ['a1', 420]]);
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800, sizes });
      h.listDataRef.current = [makeMessageItem('u1', 'user', 'Question'), makeMessageItem('a1', 'assistant', 'Answer')];
      const layout = (covered: number) => {
        h.coveredHeight.current = covered;
        h.callbacks.handleMessageListLayout({ nativeEvent: { layout: { height: 800 - covered } } });
      };
      h.callbacks.handleContentSize(400, 1200);
      layout(300);
      h.callbacks.handleContentSize(400, 1220);
      expect([h.nearBottomRef.current, h.anchoredTurnTopKeyRef.current]).toEqual([true, null]);
      layout(0);
      h.callbacks.handleContentSize(400, 1240);
      expect([h.nearBottomRef.current, h.anchoredTurnTopKeyRef.current]).toEqual([true, null]);
      expect(h.mockListRef.current.scrollToIndex).not.toHaveBeenCalled();
      sizes.set('a1', 900);
      h.callbacks.handleContentSize(400, 1700);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ index: 0, viewPosition: 0 }));
    });

    it.each([
      ['short question', '问题', 60, false],
      ['question that wraps over many lines', '阅读位置'.repeat(55), 360, false],
      ['question measured before the steps below it', '阅读位置'.repeat(55), 300, true],
    ])('stops once at a %s while the list still guesses tall rows', (_name, question, height, questionFirst) => {
      const sizes = new Map<string, number>();
      const h = productionHarness({
        topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800, sizes,
        positionAtIndex: (index) => (sizes.size > 2 ? [0, height, height + 48][index] : index * 800),
      });
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', question), makeWorkGroupItem('w1'),
        makeMessageItem('a1', 'assistant', '一段会折行的正文。\n'.repeat(60)),
      ];
      if (questionFirst) sizes.set('u1', height);
      h.callbacks.handleContentSize(400, 3200);
      sizes.set('u1', height).set('w1', 48).set('a1', 1600);
      h.callbacks.handleContentSize(400, height + 1648);
      expect(h.mockListRef.current.scrollToIndex.mock.calls.map(([target]: any[]) => target.index)).toEqual([0]);
      expect(h.anchoredTurnTopTargetIndexRef.current).toBe(0);
    });

    it('keeps one stop at a long question while the step below it is measured and positions catch up', () => {
      const sizes = new Map<string, number>([['u1', 330]]);
      let positions = [0, 330, 546];
      const h = productionHarness({
        topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800, sizes, positionAtIndex: (index) => positions[index],
      });
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', '阅读位置'.repeat(55)), makeWorkGroupItem('w1'),
        makeMessageItem('a1', 'assistant', '一段会折行的正文。\n'.repeat(60)),
      ];
      h.callbacks.handleContentSize(400, 3200);
      sizes.set('w1', 64).set('a1', 1600);
      h.callbacks.handleContentSize(400, 2150);
      positions = [0, 330, 394];
      h.callbacks.handleContentSize(400, 1994);
      expect(h.mockListRef.current.scrollToIndex.mock.calls.map(([target]: any[]) => target.index)).toEqual([0]);
      expect(h.anchoredTurnTopTargetIndexRef.current).toBe(0);
    });

    it('tells the keyboard about a stop at the question before the list scrolls there', () => {
      const sizes = new Map([['u1', 48], ['a1', 200]]);
      const stops: number[] = [];
      const h = productionHarness({
        viewportHeight: 800, sizes, scrollToIndexImpl: async () => { stops.push(h.questionStopTime.value); },
      });
      h.listDataRef.current = [makeMessageItem('u1', 'user', 'Question'), makeMessageItem('a1', 'assistant', 'Answer')];
      h.callbacks.handleContentSize(400, 1200);
      expect([h.questionStopTime.value, stops]).toEqual([0, []]);
      sizes.set('a1', 900);
      h.callbacks.handleContentSize(400, 1700);
      expect(stops).toEqual([h.questionStopTime.value]);
      expect(stops[0]).toBeGreaterThan(0);
    });

    it('stops at the reply when the open keyboard leaves no room below the question', () => {
      const sizes = new Map([['u1', 320], ['a1', 100]]);
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800, sizes });
      h.listDataRef.current = [makeMessageItem('u1', 'user', 'Question'), makeMessageItem('a1', 'assistant', 'Answer')];
      h.callbacks.handleContentSize(400, 1200);
      h.coveredHeight.current = 300;
      h.callbacks.handleMessageListLayout({ nativeEvent: { layout: { height: 500 } } });
      expect(h.mockListRef.current.scrollToIndex).not.toHaveBeenCalled();
      sizes.set('a1', 300);
      h.callbacks.handleContentSize(400, 1400);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ index: 1, viewPosition: 0 }));
    });

    it('moves from the question to the reply when the keyboard would hide all of it', () => {
      const sizes = new Map([['u1', 320], ['a1', 300]]);
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800, sizes });
      h.listDataRef.current = [makeMessageItem('u1', 'user', 'Question'), makeMessageItem('a1', 'assistant', 'Answer')];
      h.callbacks.handleContentSize(400, 1400);
      expect(h.anchoredTurnTopTargetIndexRef.current).toBe(0);
      h.coveredHeight.current = 300;
      h.callbacks.handleMessageListLayout({ nativeEvent: { layout: { height: 500 } } });
      expect([h.anchoredTurnTopKeyRef.current, h.anchoredTurnTopTargetIndexRef.current]).toEqual(['a1', 1]);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({ index: 1, viewPosition: 0 }));
    });

    it('stays at the question when the keyboard opens and the reply still shows below it', () => {
      const sizes = new Map([['u1', 210], ['a1', 400]]);
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800, sizes });
      h.listDataRef.current = [makeMessageItem('u1', 'user', 'Question'), makeMessageItem('a1', 'assistant', 'Answer')];
      h.callbacks.handleContentSize(400, 1400);
      h.coveredHeight.current = 300;
      h.callbacks.handleMessageListLayout({ nativeEvent: { layout: { height: 500 } } });
      sizes.set('a1', 440);
      h.callbacks.handleContentSize(400, 1440);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ index: 0, viewPosition: 0 }));
    });

    describe('when the native list starts moving long after the task opened', () => {
      afterEach(() => vi.useRealTimers());
      const openTask = (positioned?: Promise<void>) => {
        vi.useFakeTimers();
        const h = productionHarness({
          topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800, scrollToIndexImpl: () => positioned,
        });
        const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} with detailed explanation`).join('\n');
        h.listDataRef.current = [makeMessageItem('u1', 'user', 'Question'), makeMessageItem('a1', 'assistant', longBody)];
        const nativeScrollTo = vi.fn();
        const readState = h.mockListRef.current.getState;
        Object.assign(h.mockListRef.current, {
          getState: () => ({ ...readState(), scroll: 600 }),
          getNativeScrollRef: () => ({ scrollTo: nativeScrollTo }),
        });
        const frames = (count: number) => {
          for (let frame = 0; frame < count; frame++) {
            vi.advanceTimersByTime(16);
            h.flushFrame();
          }
        };
        h.callbacks.handleContentSize(400, 2600);
        frames(1);
        expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledOnce();
        return { h, nativeScrollTo, frames };
      };
      const stopShortAfter = ({ h, frames }: ReturnType<typeof openTask>, delay: number) => {
        vi.advanceTimersByTime(delay);
        h.callbacks.handleItemSizeChanged({ itemKey: 'a1' });
        frames(4);
        h.callbacks.handleScroll(h.scrollEvent(960, 2600));
      };

      it.each(['missed', 'arrived', 'touched', 'older', 'hidden', 'expired', 'late-touch', 'late-older'] as const)(
        'verifies native position after the index promise settles without a scroll event (%s)', async state => {
          let settle!: () => void;
          const task = openTask(new Promise<void>(done => { settle = done; }));
          task.frames(4);
          expect(task.nativeScrollTo).not.toHaveBeenCalled();
          if (state === 'touched') task.h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 400 } });
          if (state === 'arrived') task.h.scrollMetricsRef.current.offsetY = 600;
          if (state === 'older') task.h.readingOlderRef.current = true;
          if (state === 'hidden') task.h.historyPositioningRef.current = false;
          if (state === 'expired') vi.advanceTimersByTime(scrollModel.MOBILE_TURN_TOP_ANCHOR_MAX_MS);
          settle();
          await Promise.resolve();
          task.frames(2);
          expect(task.nativeScrollTo).not.toHaveBeenCalled();
          if (state === 'late-touch') task.h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 400 } });
          if (state === 'late-older') task.h.readingOlderRef.current = true;
          task.frames(10);
          if (state === 'missed') expect(task.nativeScrollTo).toHaveBeenCalledExactlyOnceWith({ y: 600, animated: false });
          else expect(task.nativeScrollTo).not.toHaveBeenCalled();
        });

      it('still moves on to the reply top when it stops partway', () => {
        const task = openTask();
        stopShortAfter(task, 1685);
        task.frames(3);
        expect(task.nativeScrollTo).toHaveBeenCalledExactlyOnceWith({ y: 600, animated: false });
        task.h.callbacks.handleScroll(task.h.scrollEvent(600, 2600));
        expect(task.h.reopeningAnchorRef.current).toBeNull();
        task.h.callbacks.handleScroll(task.h.scrollEvent(960, 2600));
        task.frames(10);
        expect(task.nativeScrollTo).toHaveBeenCalledOnce();
      });

      it('stays where it is once the total time is over', () => {
        const task = openTask();
        stopShortAfter(task, scrollModel.MOBILE_TURN_TOP_ANCHOR_MAX_MS);
        task.frames(10);
        expect(task.nativeScrollTo).not.toHaveBeenCalled();
        expect(task.h.reopeningAnchorRef.current).toBeNull();
      });

      it.each(['touched before it moves', 'touched after it stops', 'dragged', 'coasting', 'hidden'] as const)(
        'stays where it is when the list is %s', (reader) => {
          const task = openTask();
          const { h } = task;
          if (reader === 'touched before it moves') h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 400 } });
          if (reader === 'dragged') h.callbacks.handleScrollBeginDrag(h.scrollEvent(960, 2600));
          if (reader === 'coasting') h.callbacks.handleMomentumScrollBegin();
          if (reader === 'hidden') h.historyPositioningRef.current = false;
          stopShortAfter(task, 1685);
          if (reader === 'touched after it stops') h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 400 } });
          task.frames(10);
          expect(task.nativeScrollTo).not.toHaveBeenCalled();
        });
    });

    it('clears anchor and tracks bottom on manual scroll-to-bottom via real handleScroll', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} with detailed explanation`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1500);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);

      h.reopeningAnchorRef.current = null;
      h.callbacks.clearProgrammaticScroll();
      h.callbacks.handleScroll(h.scrollEvent(700, 1500));

      expect(h.explicitBottomOverrideKeyRef.current).toBe('a1');
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);

      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockTailFollower.contentChanged).toHaveBeenCalledTimes(1);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('clicking handleJumpToBottom overrides current reply and scrolls to end', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} with detailed explanation`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1500);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');

      h.callbacks.handleJumpToBottom();

      expect(h.explicitBottomOverrideKeyRef.current).toBe('a1');
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.mockTailFollower.requestEnd).toHaveBeenCalledWith(true, true);
    });

    it('releases stale pre-tool top-anchor when tool arrives and follows bottom on subsequent short reply', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const preambleBody = Array.from({ length: 30 }, (_, i) => `Preamble paragraph ${i + 1}`).join('\n');

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1500);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a-preamble');
      expect(h.nearBottomRef.current).toBe(false);

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
        makeWorkGroupItem('wg1'),
      ];

      h.callbacks.handleContentSize(400, 1600);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.setIsAwayFromBottom).toHaveBeenCalledWith(false);

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
        makeWorkGroupItem('wg1'),
        makeMessageItem('a-final', 'assistant', 'Analysis complete. All 3 tests passed.'),
      ];

      h.callbacks.handleContentSize(400, 1650);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.mockTailFollower.contentChanged).toHaveBeenCalled();
    });

    it('defers top anchoring while user owns scrolling and anchors only after scroll release', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 40 }, (_, i) => `Guide paragraph ${i + 1}`).join('\n');

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please write a comprehensive guide.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.isDraggingRef.current = true;
      const draggingAction = h.callbacks.checkTurnTopAnchor(1500);
      expect(draggingAction).toBe('follow-bottom');
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.mockListRef.current.scrollToIndex).not.toHaveBeenCalled();

      h.isDraggingRef.current = false;
      const releasedAction = h.callbacks.checkTurnTopAnchor(1500);
      expect(releasedAction).toBe('anchor-reply-top');
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalled();
    });

    it('does not re-enable following or scroll away when focusing an older row after anchoring', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}`).join('\n');

      h.listDataRef.current = [
        makeMessageItem('u0', 'user', 'Historical message'),
        makeMessageItem('a0', 'assistant', 'Historical reply'),
        makeMessageItem('u1', 'user', 'Analyze the code'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1500);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);

      h.focusedItemKeyRef.current = 'u0';
      h.userScrollForOlderRef.current = true;

      h.listDataRef.current = [
        makeMessageItem('u0', 'user', 'Historical message'),
        makeMessageItem('a0', 'assistant', 'Historical reply'),
        makeMessageItem('u1', 'user', 'Analyze the code'),
        makeMessageItem('a1', 'assistant', longBody),
        makeWorkGroupItem('wg1'),
      ];

      h.callbacks.handleContentSize(400, 1600);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).not.toHaveBeenCalledWith(false);
    });

    it('anchors final answer and skips commentary in real callback flow', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const commentaryBody = Array.from({ length: 30 }, (_, i) => `Commentary row ${i}`).join('\n');
      const finalBody = Array.from({ length: 40 }, (_, i) => `Final answer paragraph ${i}`).join('\n');

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Please investigate the issue'),
        {
          ...makeMessageItem('a-commentary', 'assistant', commentaryBody),
          message: {
            ...makeMessageItem('a-commentary', 'assistant', commentaryBody).message!,
            source: { agentMeta: { assistantPhase: 'commentary' } } as any,
          },
        },
        makeMessageItem('a-final', 'assistant', finalBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1600);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a-final');
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 2,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('preserves reply override on followLatestRequestKey and does not bounce back up to old answer top', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} with extensive detail`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Explain quantum computing in detail.'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1600);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Explain quantum computing in detail.'),
        makeMessageItem('a1', 'assistant', longBody),
        {
          ...makeMessageItem('cmd1', 'assistant', 'Context snapshot generated'),
          message: {
            ...makeMessageItem('cmd1', 'assistant', 'Context snapshot generated').message,
            systemCardType: 'context',
          },
        },
      ];

      h.callbacks.handleFollowLatestRequest('follow-req-1');
      expect(h.explicitBottomOverrideKeyRef.current).toBe('a1');
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();

      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();

      const nextLongBody = Array.from({ length: 40 }, (_, i) => `Next answer paragraph ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Explain quantum computing in detail.'),
        makeMessageItem('a1', 'assistant', longBody),
        {
          ...makeMessageItem('cmd1', 'assistant', 'Context snapshot generated'),
          message: {
            ...makeMessageItem('cmd1', 'assistant', 'Context snapshot generated').message,
            systemCardType: 'context',
          },
        },
        makeMessageItem('u2', 'user', 'What about cryptography?'),
        makeMessageItem('a2', 'assistant', nextLongBody),
      ];

      h.callbacks.handleContentSize(400, 2600);
      expect(h.explicitBottomOverrideKeyRef.current).toBeNull();
      expect(h.anchoredTurnTopKeyRef.current).toBe('a2');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(2);
    });

    it('suppresses following and top-anchoring while inline editor is active', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const preambleBody = Array.from({ length: 30 }, (_, i) => `Preamble paragraph ${i + 1}`).join('\n');

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the code repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1500);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a-preamble');
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);

      h.inlineEditorCountRef.current = 1;

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the code repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
        makeWorkGroupItem('wg1'),
      ];

      h.callbacks.handleContentSize(400, 1600);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(false);

      const finalBody = Array.from({ length: 40 }, (_, i) => `Final answer paragraph ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Analyze the code repository'),
        makeMessageItem('a-preamble', 'assistant', preambleBody),
        makeWorkGroupItem('wg1'),
        makeMessageItem('a-final', 'assistant', finalBody),
      ];

      h.callbacks.handleContentSize(400, 2200);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('preserves top-anchoring when a small drag ends while still near bottom', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      h.nearBottomRef.current = true;
      h.scrollMetricsRef.current.contentHeight = 800;
      h.scrollMetricsRef.current.offsetY = 0;

      const shortBody = 'Brief intro line';
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Hello'),
        makeMessageItem('a1', 'assistant', shortBody),
      ];

      h.callbacks.handleScrollBeginDrag({
        nativeEvent: {
          contentOffset: { x: 0, y: 10 },
          contentSize: { width: 400, height: 800 },
          layoutMeasurement: { width: 400, height: 800 },
        },
      } as any);

      expect(h.isDraggingRef.current).toBe(true);
      expect(h.userScrollForOlderRef.current).toBe(true);

      h.callbacks.handleScrollEndDrag({
        nativeEvent: {
          contentOffset: { x: 0, y: 12 },
          contentSize: { width: 400, height: 800 },
          layoutMeasurement: { width: 400, height: 800 },
        },
      } as any);

      expect(h.isDraggingRef.current).toBe(false);
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.userScrollForOlderRef.current).toBe(false);

      const longBody = Array.from({ length: 45 }, (_, i) => `Paragraph line ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Hello'),
        makeMessageItem('a1', 'assistant', longBody),
      ];

      h.callbacks.handleContentSize(400, 1800);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('reevaluates deferred top-anchoring when a stationary touch ends', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      h.nearBottomRef.current = true;
      h.scrollMetricsRef.current.contentHeight = 800;
      h.scrollMetricsRef.current.offsetY = 0;

      const longBody = Array.from({ length: 60 }, (_, i) => `Paragraph line ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Hello'),
        makeMessageItem('a1', 'assistant', longBody),
      ];

      h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 200 } } as any);
      expect(h.historyTouchStartYRef.current).toBe(200);

      h.callbacks.handleContentSize(400, 2400);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);

      h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 200 } } as any);
      expect(h.historyTouchStartYRef.current).toBeNull();
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('reevaluates deferred top-anchoring when momentum scrolling ends', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      h.nearBottomRef.current = true;
      h.scrollMetricsRef.current.contentHeight = 800;
      h.scrollMetricsRef.current.offsetY = 0;

      const longBody = Array.from({ length: 60 }, (_, i) => `Paragraph line ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Hello'),
        makeMessageItem('a1', 'assistant', longBody),
      ];

      h.callbacks.handleMomentumScrollBegin();
      expect(h.isMomentumScrollingRef.current).toBe(true);

      h.callbacks.handleContentSize(400, 2400);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);

      h.callbacks.handleMomentumScrollEnd();
      expect(h.isMomentumScrollingRef.current).toBe(false);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('retries deferred anchoring after a small drag ends without momentum', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      h.nearBottomRef.current = true;
      h.scrollMetricsRef.current.contentHeight = 800;
      h.scrollMetricsRef.current.offsetY = 0;

      const longBody = Array.from({ length: 60 }, (_, i) => `Paragraph line ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Hello'),
        makeMessageItem('a1', 'assistant', longBody),
      ];

      h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 200 } } as any);
      h.callbacks.handleScrollBeginDrag({
        nativeEvent: {
          contentOffset: { x: 0, y: 4 },
          contentSize: { width: 400, height: 800 },
          layoutMeasurement: { width: 400, height: 800 },
        },
      } as any);

      h.callbacks.handleContentSize(400, 2400);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();

      h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 204 } } as any);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();

      h.callbacks.handleScrollEndDrag({
        nativeEvent: {
          contentOffset: { x: 0, y: 4 },
          contentSize: { width: 400, height: 2400 },
          layoutMeasurement: { width: 400, height: 800 },
        },
      } as any);

      expect(h.isDraggingRef.current).toBe(false);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('includes inline markdown images in overflow calculation', () => {
      const markdownImages = Array.from({ length: 6 }, (_, i) => `![img${i}](https://example.com/pic${i}.png)`).join('\n\n');
      const item = makeMessageItem('a-images', 'assistant', `Here are the charts:\n\n${markdownImages}`);
      const reply = findMobileLatestTurnReply([makeMessageItem('u1', 'user', 'Show charts'), item]);
      expect(reply?.imageCount).toBe(6);
      const overflows = doesMobileReplyOverflowViewport({
        textLength: reply!.textLength,
        lineCount: reply!.lineCount,
        imageCount: reply!.imageCount,
        viewportHeight: 800,
        contentHeight: 1200,
        topInsetPx: 96,
        bottomInsetPx: 132,
      });
      expect(overflows).toBe(true);
    });
    it('preserves markdown link destinations inside fenced code blocks', () => {
      const codeBlock = '```markdown\n[example](https://example.com/' + 'a'.repeat(5000) + ')\n```';
      const visible = visibleMarkdownTextForHeightEstimate(codeBlock);
      expect(visible.length).toBeGreaterThan(5000);
    });

    it('does not count image syntax inside fenced code blocks as rendered images', () => {
      const codeWithImages = '```markdown\n' + Array.from({ length: 6 }, (_, i) => `![doc${i}](https://example.com/pic${i}.png)`).join('\n') + '\n```';
      const item = makeMessageItem('a-code', 'assistant', `Here is code:\n\n${codeWithImages}`);
      const reply = findMobileLatestTurnReply([makeMessageItem('u1', 'user', 'Show snippet'), item]);
      expect(reply?.imageCount ?? 0).toBe(0);
    });
    it('preserves code blocks containing markdown table pipes without slicing them', () => {
      const codeTable = '```markdown\n| ' + 'x'.repeat(120) + ' | ' + 'y'.repeat(120) + ' |\n```';
      const visible = visibleMarkdownTextForHeightEstimate(codeTable);
      expect(visible.length).toBeGreaterThan(240);
    });

    it('extracts visible text props from cindy-ui blocks', () => {
      const cindyUi = '```cindy-ui\n{"seq":1,"op":"create","id":"t1","kind":"markdown","props":{"text":"' + 'Line of text\\n'.repeat(50) + '"}}\n```';
      const visible = visibleMarkdownTextForHeightEstimate(cindyUi);
      expect(visible.split('\n').length).toBeGreaterThan(40);
    });

    it('anchors to the question across a compact collapsed work_group so question and reply opening both stay visible', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 30 }, (_, i) => `Result line ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Check the build logs'),
        makeWorkGroupItem('wg1'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1700);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('falls back to anchoring the reply opening when the user question itself is too tall', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const hugeQuestion = Array.from({ length: 30 }, (_, i) => `Pasted log line ${i + 1}`).join('\n');
      const longBody = Array.from({ length: 30 }, (_, i) => `Reply paragraph ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', hugeQuestion),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 2200);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 1,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('anchors to the reply directly when no user question precedes the reply', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longGreeting = Array.from({ length: 30 }, (_, i) => `Welcome line ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('a0', 'assistant', longGreeting),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1600);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a0');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('findMobileTurnQuestionLead ignores synthetic triggers and completed prior turns', () => {
      const synthItems: MobileMessageRenderItem[] = [
        makeMessageItem('u-synth', 'user', 'trigger', { isSyntheticTrigger: true }),
        makeMessageItem('a1', 'assistant', 'Automated response'),
      ];
      expect(findMobileTurnQuestionLead(synthItems, 1)).toBeNull();

      const bgItems: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Run task'),
        makeMessageItem('a1', 'assistant', 'Done', { turnCompleted: true }),
        makeMessageItem('a2', 'assistant', 'Follow-up delivery'),
      ];
      expect(findMobileTurnQuestionLead(bgItems, 2)).toBeNull();

      const imageQuestion = makeMessageItem('u-img', 'user', 'What is this?', {
        attachments: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }] as any,
      } as any);
      const lead = findMobileTurnQuestionLead([imageQuestion, makeMessageItem('a1', 'assistant', 'Answer')], 1);
      expect(lead?.questionKey).toBe('u-img');
      expect(lead?.questionIndex).toBe(0);
      expect(lead!.leadHeightPx).toBeGreaterThan(140);
      expect(lead!.leadHeightPx).toBeLessThan(260);
    });

    it('estimates pending_send text and thumbs/files accurately and falls back to reply top when tall', () => {
      const makePendingSend = (key: string, text: string, thumbsCount = 0, fileCount = 0): MobileMessageRenderItem => ({
        type: 'pending_send',
        key,
        clientId: key,
        text,
        sentInlineTokens: [],
        phase: 'accepted',
        queueIndex: null,
        thumbs: Array.from({ length: thumbsCount }, (_, i) => ({ uri: `file://thumb-${i}.png` } as any)),
        fileCount,
        attachmentCount: thumbsCount + fileCount,
        uploadedCount: thumbsCount + fileCount,
      } as any);

      const longBody = Array.from({ length: 30 }, (_, i) => `Reply line ${i + 1}`).join('\n');

      const shortPending = makePendingSend('ps-short', 'Quick question');
      const shortLead = findMobileTurnQuestionLead([shortPending, makeMessageItem('a1', 'assistant', longBody)], 1);
      expect(shortLead?.questionKey).toBe('ps-short');
      expect(shortLead!.leadHeightPx).toBeLessThan(120);

      const tallPendingText = Array.from({ length: 24 }, (_, i) => `Pasted pending line ${i + 1}`).join('\n');
      const tallPending = makePendingSend('ps-tall', tallPendingText);
      const tallLead = findMobileTurnQuestionLead([tallPending, makeMessageItem('a1', 'assistant', longBody)], 1);
      expect(tallLead!.leadHeightPx).toBeGreaterThan(600);

      const thumbsPending = makePendingSend('ps-thumbs', 'Look at these images', 4, 2);
      const thumbsLead = findMobileTurnQuestionLead([thumbsPending, makeMessageItem('a1', 'assistant', longBody)], 1);
      expect(thumbsLead!.leadHeightPx).toBeGreaterThan(220);
      expect(thumbsLead!.leadHeightPx).toBeLessThan(320);

      const thumbsH = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      thumbsH.listDataRef.current = [thumbsPending, makeMessageItem('a1', 'assistant', longBody)];
      thumbsH.scrollMetricsRef.current.contentHeight = 900;
      thumbsH.scrollMetricsRef.current.offsetY = 100;
      thumbsH.callbacks.handleContentSize(400, 1800);
      expect(thumbsH.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));

      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      h.listDataRef.current = [tallPending, makeMessageItem('a1', 'assistant', longBody)];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;
      h.callbacks.handleContentSize(400, 2200);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 1,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('falls back to reply top for expanded work_group when unmeasured or measured oversized, and allows compact measured expanded group', () => {
      expandedBlockMemoryTest.reset();
      const longBody = Array.from({ length: 30 }, (_, i) => `Final line ${i + 1}`).join('\n');
      const expandedWork = {
        ...makeWorkGroupItem('wg-expanded'),
        deferred: { expanded: true },
        children: Array.from({ length: 20 }, (_, i) => makeThinkingItem(`th-${i}`, `step ${i}`)),
      } as MobileMessageRenderItem;

      const unmeasuredH = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      unmeasuredH.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Short question'),
        expandedWork,
        makeMessageItem('a1', 'assistant', longBody),
      ];
      unmeasuredH.callbacks.handleContentSize(400, 2200);
      expect(unmeasuredH.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 2,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));

      const rememberedWork = makeWorkGroupItem('wg-remembered');
      expandedBlockMemoryTest.setExpanded('wg-remembered', true);
      try {
        const rememberedH = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
        rememberedH.listDataRef.current = [
          makeMessageItem('u1', 'user', 'Short question'),
          rememberedWork,
          makeMessageItem('a1', 'assistant', longBody),
        ];
        rememberedH.callbacks.handleContentSize(400, 2200);
        expect(rememberedH.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
          index: 2,
          viewPosition: 0,
          viewOffset: 112,
          animated: false,
        }));
      } finally {
        expandedBlockMemoryTest.reset();
      }

      const measuredOversizedH = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        positionAtIndex: (idx) => (idx === 0 ? 100 : idx === 2 ? 1000 : 180),
      });
      measuredOversizedH.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Short question'),
        expandedWork,
        makeMessageItem('a1', 'assistant', longBody),
      ];
      measuredOversizedH.callbacks.handleContentSize(400, 2400);
      expect(measuredOversizedH.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 2,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));

      const compactExpandedWork = {
        ...makeWorkGroupItem('wg-compact-expanded'),
        deferred: { expanded: true },
        children: [makeThinkingItem('th-only', 'quick check')],
      } as MobileMessageRenderItem;
      const measuredCompactH = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        positionAtIndex: (idx) => (idx === 0 ? 100 : idx === 2 ? 260 : 170),
      });
      measuredCompactH.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Short question'),
        compactExpandedWork,
        makeMessageItem('a1', 'assistant', longBody),
      ];
      measuredCompactH.callbacks.handleContentSize(400, 2000);
      expect(measuredCompactH.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('resumes following a measured reply when the bottom sheet closes without changing the anchor index', () => {
      const sizes = new Map([['q', 70], ['a', 495]]);
      const h = productionHarness({ topOverlayHeight: 82, bottomOverlayHeight: 444, viewportHeight: 951, sizes });
      h.listDataRef.current = [makeMessageItem('q', 'user', 'question'), makeMessageItem('a', 'assistant', 'answer')];
      h.callbacks.handleContentSize(669, 72_049);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a');
      expect(h.anchoredTurnTopTargetIndexRef.current).toBe(0);
      expect(h.nearBottomRef.current).toBe(false);
      h.bottomOverlayHeightRef.current = h.listBottomPaddingRef.current = 215;
      h.callbacks.handleContentSize(669, 71_820);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.reopeningAnchorRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.mockTailFollower.contentChanged).toHaveBeenCalledTimes(1);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('rechecks the end if a later row measurement resolves the overflow without a content size event', () => {
      const sizes = new Map([['q', 70], ['a', 800]]);
      const h = productionHarness({ topOverlayHeight: 82, bottomOverlayHeight: 153, viewportHeight: 951, sizes });
      h.listDataRef.current = [makeMessageItem('q', 'user', 'question'), makeMessageItem('a', 'assistant', 'answer')];
      h.callbacks.handleContentSize(669, 48_249);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a');
      sizes.set('a', 240);
      h.callbacks.handleItemSizeChanged({ itemKey: 'a', previous: 0, size: 0 });
      h.callbacks.handleItemSizeChanged({ itemKey: 'a', previous: 0, size: 0 });
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.mockTailFollower.reconcile).toHaveBeenCalledTimes(1);
    });

    it.each(['long', 'unmeasured', 'browsing', 'editing', 'dragging', 'bookmark'] as const)(
      'retains the reading position when a sheet closes with %s content or ownership', mode => {
        const sizes = new Map([['q', 70], ['a', 495]]);
        const h = productionHarness({ topOverlayHeight: 82, bottomOverlayHeight: 444, viewportHeight: 951, sizes });
        h.listDataRef.current = [makeMessageItem('q', 'user', 'question'), makeMessageItem('a', 'assistant', 'answer')];
        h.callbacks.handleContentSize(669, 72_049);
        expect(h.nearBottomRef.current).toBe(false);
        if (mode === 'long') sizes.set('a', 1_400);
        if (mode === 'unmeasured') sizes.delete('a');
        if (mode === 'browsing') h.userScrollForOlderRef.current = true;
        if (mode === 'editing') h.inlineEditorCountRef.current = 1;
        if (mode === 'dragging') h.isDraggingRef.current = true;
        if (mode === 'bookmark') {
          h.anchoredTurnTopKeyRef.current = null;
          h.reopeningAnchorRef.current = { anchor: { key: 'q', viewportOffset: 70 }, corrections: 0, expires: Date.now() + 1000 };
        }
        h.bottomOverlayHeightRef.current = h.listBottomPaddingRef.current = 215;
        h.callbacks.handleContentSize(669, 71_820);
        expect(h.nearBottomRef.current).toBe(false);
        expect(h.mockListRef.current.scrollToEnd).not.toHaveBeenCalled();
        expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      },
    );

    it('re-scrolls from question anchor to reply opening when viewport shrinks on rotation', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const mediumQuestion = Array.from({ length: 10 }, (_, i) => `Question detail line ${i + 1}`).join('\n');
      const longBody = Array.from({ length: 30 }, (_, i) => `Answer paragraph ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', mediumQuestion),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 2000);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));

      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 480 } } } as any);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(2);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({
        index: 1,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('restores bottom follow when viewport shrink drops question anchor and the reply itself still fits', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const mediumQuestion = Array.from({ length: 15 }, (_, i) => `Q${i + 1}`).join('\n');
      const shortReply = Array.from({ length: 6 }, (_, i) => `Reply ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', mediumQuestion),
        makeMessageItem('a1', 'assistant', shortReply),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1200);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenLastCalledWith(expect.objectContaining({
        index: 0,
      }));

      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 540 } } } as any);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.setIsAwayFromBottom).toHaveBeenLastCalledWith(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('honors authoritative measured height for an auto-collapsed long mobile question', () => {
      const h = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        positionAtIndex: (idx) => (idx === 0 ? 100 : idx === 1 ? 420 : undefined),
      });
      const collapsedLongQuestion = Array.from({ length: 30 }, (_, i) => `Long question line ${i + 1}`).join('\n');
      const longBody = Array.from({ length: 30 }, (_, i) => `Answer paragraph ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', collapsedLongQuestion),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 1800);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('treats a collapsed streaming work_group as a compact preview rather than fully expanded', () => {
      const longBody = Array.from({ length: 30 }, (_, i) => `Streamed final line ${i + 1}`).join('\n');
      const streamingCollapsedWork = {
        ...makeWorkGroupItem('wg-streaming-collapsed'),
        isStreaming: true,
        children: Array.from({ length: 20 }, (_, i) => makeThinkingItem(`th-s-${i}`, `step ${i}`)),
      } as MobileMessageRenderItem;

      const h = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        positionAtIndex: (idx) => (idx === 0 ? 100 : idx === 2 ? 260 : 160),
      });
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Short question'),
        streamingCollapsedWork,
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.callbacks.handleContentSize(400, 2000);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it.each([
      { contentHeight: 460, offsetY: 0 },
      { contentHeight: 1200, offsetY: 400 },
    ])('preserves overflowing disclosure position and restores follow after collapse from $contentHeight', ({ contentHeight, offsetY }) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('wg1')];
      h.scrollMetricsRef.current = { contentHeight, viewportHeight: 800, offsetY };

      h.callbacks.releaseTurnTopAnchor();
      h.callbacks.handleContentSize(400, contentHeight + 40);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      expect(h.scrollMetricsRef.current.offsetY).toBe(offsetY);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.userScrollForOlderRef.current).toBe(true);
      expect(h.setIsAwayFromBottom).toHaveBeenLastCalledWith(true);

      h.callbacks.handleContentSize(400, 2000);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();

      h.callbacks.releaseTurnTopAnchor(false);
      h.callbacks.handleContentSize(400, 460);
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.userScrollForOlderRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).toHaveBeenLastCalledWith(false);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 1000 });
      h.callbacks.getTailFollower().reset();
    });

    it('clears the new-message indicator when disclosure collapse restores following without a native scroll', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 1800);
      h.setHasNewMessages(true);
      h.callbacks.releaseTurnTopAnchor(false, 'a');
      h.callbacks.handleContentSize(400, 600);
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.setIsAwayFromBottom).toHaveBeenLastCalledWith(false);
      expect(h.setHasNewMessages).toHaveBeenLastCalledWith(false);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it('keeps a reading window detached when a card opened in the latest view is collapsed', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [
        makeMessageItem('user-1', 'user', 'First question'),
        makeWorkGroupItem('work'),
        makeMessageItem('assistant-1', 'assistant', 'First reply'),
      ];
      h.previousItemKeysRef.current = h.listDataRef.current.map(item => item.key);
      h.checkTurnTopAnchorRef.current = () => null;
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 400 };

      h.callbacks.releaseTurnTopAnchor(true, 'work');
      h.callbacks.handleContentSize(400, 1600);
      h.detachedReadingRef.current = true;
      h.callbacks.releaseTurnTopAnchor(false, 'work');
      h.callbacks.handleContentSize(400, 1200);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it.each(['immediate', 'staged'])('restores a pinned long conversation after %s collapse and follows a remote reply', (resize) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [
        makeMessageItem('user-1', 'user', 'First question'),
        makeWorkGroupItem('work'),
        makeMessageItem('assistant-1', 'assistant', 'First reply'),
      ];
      h.previousItemKeysRef.current = h.listDataRef.current.map(item => item.key);
      h.checkTurnTopAnchorRef.current = () => null;
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 400 };

      h.callbacks.releaseTurnTopAnchor(true, 'work');
      h.callbacks.handleContentSize(400, 1600);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.userScrollForOlderRef.current).toBe(true);

      h.callbacks.releaseTurnTopAnchor(false, 'work');
      if (resize === 'staged') {
        h.callbacks.handleContentSize(400, 1450);
        expect(h.nearBottomRef.current).toBe(false);
        expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      }
      h.callbacks.handleContentSize(400, 1200);
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.userScrollForOlderRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).toHaveBeenLastCalledWith(false);
      expect(h.setHasNewMessages).toHaveBeenLastCalledWith(false);

      h.listDataRef.current.push(makeMessageItem('remote-reply', 'assistant', 'Remote reply'));
      h.runMessageWindowUpdateEffect();
      h.callbacks.handleContentSize(400, 1300);
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.setHasNewMessages).not.toHaveBeenCalledWith(true);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 500 });
      h.callbacks.getTailFollower().reset();
    });

    it.each(['content-first', 'keys-first'])('follows a remote message that outgrows a fitting disclosure with %s delivery', (delivery) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [
        makeMessageItem('user-1', 'user', 'Short question'),
        makeWorkGroupItem('work'),
        makeMessageItem('assistant-1', 'assistant', 'Done'),
      ];
      h.previousItemKeysRef.current = h.listDataRef.current.map(item => item.key);
      h.checkTurnTopAnchorRef.current = () => null;
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };

      h.callbacks.releaseTurnTopAnchor(true, 'work', 'work');
      h.callbacks.handleItemSizeChanged({ itemKey: 'work', previous: 100, size: 240 });
      h.callbacks.handleContentSize(400, 600);
      expect(h.nearBottomRef.current).toBe(true);

      h.listDataRef.current.push(makeMessageItem('remote-question', 'user', 'Remote question'));
      if (delivery === 'keys-first') h.runMessageWindowUpdateEffect();
      h.callbacks.handleContentSize(400, 900);
      if (delivery === 'content-first') h.runMessageWindowUpdateEffect();
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.userScrollForOlderRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).not.toHaveBeenCalledWith(true);
      expect(h.setHasNewMessages).not.toHaveBeenCalledWith(true);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 100 });
      h.callbacks.getTailFollower().reset();
    });

    it.each(['keys-first', 'content-first'])('preserves an expanded long disclosure when a remote reply arrives before its resize is measured with %s delivery', (delivery) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [
        makeMessageItem('user-1', 'user', 'First question'),
        makeWorkGroupItem('work'),
        makeMessageItem('assistant-1', 'assistant', 'First reply'),
      ];
      h.previousItemKeysRef.current = h.listDataRef.current.map(item => item.key);
      h.checkTurnTopAnchorRef.current = () => null;
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 400 };

      h.callbacks.releaseTurnTopAnchor(true, 'work');
      h.listDataRef.current.push(makeMessageItem('remote-reply', 'assistant', 'Remote reply'));
      if (delivery === 'keys-first') h.runMessageWindowUpdateEffect();
      h.callbacks.handleContentSize(400, 1900);
      if (delivery === 'content-first') h.runMessageWindowUpdateEffect();
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.userScrollForOlderRef.current).toBe(true);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it.each([
      ['content-first', 0, 'nothing', false], ['keys-first', 0, 'nothing', false],
      ['content-first', 5_000, 'nothing', false], ['keys-first', 5_000, 'nothing', false],
      ['content-first', 0, 'assistant-1', false], ['content-first', 5_000, 'assistant-1', false],
      ['content-first', 0, 'work', true], ['keys-first', 0, 'work', true],
      ['content-first', 5_000, 'work', true], ['keys-first', 5_000, 'work', true],
    ])('with %s delivery, a message landing %s ms after opening a disclosure while %s grew and still fit leaves following=%s', (delivery, wait, grown, follows) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [
        makeMessageItem('user-1', 'user', 'First question'),
        makeWorkGroupItem('work'),
        makeMessageItem('assistant-1', 'assistant', 'First reply'),
      ];
      h.previousItemKeysRef.current = h.listDataRef.current.map(item => item.key);
      h.checkTurnTopAnchorRef.current = () => null;
      h.scrollMetricsRef.current = { contentHeight: 700, viewportHeight: 800, offsetY: 0 };

      h.callbacks.releaseTurnTopAnchor(true, 'work', 'work');
      if (grown !== 'nothing') h.callbacks.handleItemSizeChanged({ itemKey: grown, previous: 100, size: 140 });
      h.callbacks.handleContentSize(400, 700);
      now.mockReturnValue(1_000_000 + wait);
      h.listDataRef.current.push(makeMessageItem('new', 'assistant', 'Reply'));
      if (delivery === 'keys-first') h.runMessageWindowUpdateEffect();
      h.callbacks.handleContentSize(400, 1300);
      if (delivery === 'content-first') h.runMessageWindowUpdateEffect();
      expect(h.nearBottomRef.current).toBe(follows);
      if (follows) expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 500 });
      else {
        expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
        expect(h.setIsAwayFromBottom).toHaveBeenLastCalledWith(true);
      }
      h.callbacks.getTailFollower().reset();
      now.mockRestore();
    });

    it('keeps a reader who scrolled back during disclosure in place when the card collapses', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true, viewportHeight: 800 });
      h.listDataRef.current = [makeWorkGroupItem('work')];
      h.previousItemKeysRef.current = ['work'];
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 400 };
      h.callbacks.releaseTurnTopAnchor(true, 'work');
      h.callbacks.handleContentSize(400, 1600);
      h.callbacks.handleScrollBeginDrag(h.scrollEvent(400));
      h.callbacks.handleScroll(h.scrollEvent(380));
      h.callbacks.handleScrollEndDrag(h.scrollEvent(380));
      h.callbacks.releaseTurnTopAnchor(false, 'work');
      h.callbacks.handleContentSize(400, 1200);
      h.listDataRef.current.push(makeMessageItem('new', 'assistant', 'Reply'));
      h.runMessageWindowUpdateEffect();
      h.callbacks.handleContentSize(400, 1400);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.userScrollForOlderRef.current).toBe(true);
      expect(h.setHasNewMessages).toHaveBeenLastCalledWith(true);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it.each([false, null])('preserves one disclosure expansion when another disclosure closes with intent=%s', (otherIntent) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a'), makeWorkGroupItem('b')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 500);
      h.callbacks.releaseTurnTopAnchor(otherIntent, 'b');
      h.callbacks.handleContentSize(400, 460);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.scrollMetricsRef.current.offsetY).toBe(0);
      h.callbacks.releaseTurnTopAnchor(false, 'a');
      h.callbacks.handleContentSize(400, 460);
      expect(h.nearBottomRef.current).toBe(true);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 1000 });
      h.callbacks.getTailFollower().reset();
    });

    it('retains other pending panels after an overflow and releases removed panel ownership', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a'), makeWorkGroupItem('b')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.releaseTurnTopAnchor(true, 'b');
      h.callbacks.handleContentSize(400, 1800);
      h.callbacks.releaseTurnTopAnchor(false, 'b');
      h.callbacks.handleContentSize(400, 460);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.releaseTurnTopAnchor(null, 'a');
      h.nearBottomRef.current = true;
      h.callbacks.handleContentSize(400, 2000);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 1200 });
      h.callbacks.getTailFollower().reset();
    });

    it.each(['layout-first', 'scroll-first'])('keeps the bottom visible after a %s keyboard resize without losing deferred disclosure inspection', (order) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('wg1')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };

      h.callbacks.releaseTurnTopAnchor();
      h.callbacks.handleContentSize(400, 700);
      if (order === 'scroll-first') h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 700 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 250 });
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.setIsAwayFromBottom).not.toHaveBeenCalledWith(true);

      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).toHaveBeenLastCalledWith(true);
      h.callbacks.getTailFollower().reset();
    });

    it.each(['focus', 'editor', 'history', 'drag', 'touch'])('does not correct a scroll-first viewport shrink while %s owns it', (owner) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 700, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      if (owner === 'focus') h.focusedItemKeyRef.current = 'selected';
      if (owner === 'editor') h.inlineEditorCountRef.current = 1;
      if (owner === 'history') h.readingOlderRef.current = true;
      if (owner === 'drag') h.isDraggingRef.current = true;
      if (owner === 'touch') h.historyTouchStartYRef.current = 100;
      h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 700 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it('does not tail-seek when native content growth accompanies the shrinking viewport', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 700, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 1800 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      expect(h.nearBottomRef.current).toBe(false);
      h.callbacks.getTailFollower().reset();
    });

    it.each([false, true])('uses authoritative list height after stale native metrics, staleBeforeShrink=%s', (staleBeforeShrink) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      const getState = h.mockListRef.current.getState;
      h.mockListRef.current.getState = () => ({ ...getState(), contentLength: 700 + spacing.lg });
      if (staleBeforeShrink) h.callbacks.handleScroll(h.scrollEvent(0, 460));
      h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 460 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 450 },
      } });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 250 });
      h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 700 }, contentOffset: { y: 250 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      h.callbacks.getTailFollower().reset();
    });

    it.each(['content', 'native', 'native-touch'])('advances fitting disclosure growth before a keyboard shrink through %s', (delivery) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      if (delivery === 'native-touch') h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 100 } });
      if (delivery === 'content') h.callbacks.handleContentSize(400, 720);
      else h.callbacks.handleScroll(h.scrollEvent(0, 720));
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      if (delivery === 'native-touch') h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 100 } });
      h.callbacks.handleContentSize(400, 720);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 270 });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      expect(h.nearBottomRef.current).toBe(true);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      expect(h.nearBottomRef.current).toBe(false);
      h.callbacks.getTailFollower().reset();
    });

    it.each(['layout', 'scroll', 'touch'])('corrects list-first fitting disclosure growth through %s', (delivery) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      const getState = h.mockListRef.current.getState;
      let contentLength = 720 + spacing.lg;
      h.mockListRef.current.getState = () => ({ ...getState(), contentLength });
      if (delivery === 'touch') h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 100 } });
      if (delivery === 'scroll') h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 700 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      if (delivery === 'touch') {
        expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
        h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 100 } });
      }
      h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 720 }, contentOffset: { y: 270 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleContentSize(400, 720);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 270 });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      expect(h.nearBottomRef.current).toBe(true);
      contentLength = 1800;
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      expect(h.nearBottomRef.current).toBe(false);
      h.callbacks.getTailFollower().reset();
    });

    it.each(['layout', 'scroll', 'touch'])('retains disclosure growth invalidation before content sizing through %s', (delivery) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      h.callbacks.handleScroll(h.scrollEvent(0, 1800));
      if (delivery === 'touch') h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 100 } });
      if (delivery === 'scroll') h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 1800 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      if (delivery === 'touch') h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 100 } });
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      expect(h.nearBottomRef.current).toBe(false);
      h.callbacks.getTailFollower().reset();
    });

    it.each([false, true])('preserves authoritative detail growth before a stale fitting callback, existingBaseline=%s', (existingBaseline) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      if (existingBaseline) h.callbacks.handleContentSize(400, 700);
      const getState = h.mockListRef.current.getState;
      h.mockListRef.current.getState = () => ({ ...getState(), contentLength: 1800 });
      h.callbacks.handleContentSize(400, 700);
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      h.callbacks.handleScroll({ nativeEvent: {
        contentSize: { height: 700 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      expect(h.nearBottomRef.current).toBe(false);
      h.callbacks.getTailFollower().reset();
    });

    it.each(['end', 'cancel'])('retries a stationary-touch disclosure shrink on touch %s', (exit) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 100 } });
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.handleContentSize(400, 700);
      if (exit === 'end') h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 100 } });
      else h.callbacks.handleHistoryTouchCancel();
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 250 });
      h.callbacks.handleContentSize(400, 700);
      expect(h.nearBottomRef.current).toBe(true);
      h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 100 } });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      expect(h.nearBottomRef.current).toBe(false);
      h.callbacks.getTailFollower().reset();
    });

    it.each(['list-growth', 'content-growth', 'focus', 'drag'])('does not replay a deferred touch correction after %s changes ownership or content', (change) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 100 } });
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      if (change === 'list-growth') {
        const getState = h.mockListRef.current.getState;
        h.mockListRef.current.getState = () => ({ ...getState(), contentLength: 1800 });
      }
      if (change === 'content-growth') h.callbacks.handleContentSize(400, 1800);
      if (change === 'focus') h.focusedItemKeyRef.current = 'selected';
      if (change === 'drag') h.callbacks.handleScrollBeginDrag({ nativeEvent: {
        contentSize: { height: 700 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 450 },
      } });
      h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 100 } });
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it.each([
      ['collapse', 'layout-first'],
      ['collapse', 'scroll-first'],
      ['unmount', 'layout-first'],
      ['unmount', 'scroll-first'],
    ] as const)('drops stale fitting disclosure baseline after %s so a later %s keyboard shrink keeps the bottom visible', (endMode, order) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a'), makeWorkGroupItem('b')];
      h.previousItemKeysRef.current = ['a', 'b'];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };

      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      if (endMode === 'collapse') {
        h.callbacks.releaseTurnTopAnchor(false, 'a');
        h.callbacks.handleContentSize(400, 460);
      } else {
        h.callbacks.releaseTurnTopAnchor(null, 'a');
      }

      h.listDataRef.current.push(makeMessageItem('remote-reply', 'assistant', 'Remote reply'));
      h.runMessageWindowUpdateEffect();
      h.callbacks.handleContentSize(400, 1200);
      h.mockListRef.current.scrollToOffset.mockClear();
      h.callbacks.releaseTurnTopAnchor(true, 'b');

      if (order === 'scroll-first') {
        h.callbacks.handleScroll({ nativeEvent: {
          contentSize: { height: 1200 }, contentOffset: { y: 400 }, layoutMeasurement: { height: 450 },
        } });
      }
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 750 });
      expect(h.nearBottomRef.current).toBe(true);
      h.callbacks.getTailFollower().reset();
    });

    it('keeps incoming focus when the mount layout effect replays a recent local send', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness();
      h.listDataRef.current = [makeMessageItem('selected', 'user', 'Earlier'), makeMessageItem('recent', 'user', 'Sent')];
      h.localSendTimes.set('recent', Date.now());
      h.renderFocus('selected', 'focus-1');
      h.runFocusAndSendEffects('selected', 'focus-1');
      expect(h.mockListRef.current.scrollToEnd).not.toHaveBeenCalled();
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
      expect(h.focusedItemKeyRef.current).toBe('selected');
      h.callbacks.clearProgrammaticScroll();
    });

    it('still follows a new local send after focus has already been applied', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness();
      h.listDataRef.current = [makeMessageItem('selected', 'user', 'Earlier')];
      h.renderFocus('selected', 'focus-1');
      h.runFocusAndSendEffects('selected', 'focus-1');
      h.listDataRef.current.push(makeMessageItem('recent', 'user', 'Sent'));
      h.localSendTimes.set('recent', Date.now());
      h.runFocusAndSendEffects('selected', 'focus-1');
      expect(h.mockListRef.current.scrollToEnd).toHaveBeenCalledTimes(1);
      expect(h.focusedItemKeyRef.current).toBeNull();
      h.callbacks.clearProgrammaticScroll();
    });

    it.each([false, true])('does not resume disclosure follow after the user takes over browsing, initiallySuspended=%s', (initiallySuspended) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 400 };
      if (initiallySuspended) {
        h.callbacks.releaseTurnTopAnchor(true, 'a');
        h.callbacks.handleContentSize(400, 1800);
      }
      h.callbacks.handleScrollBeginDrag(h.scrollEvent(400));
      h.callbacks.handleScroll(h.scrollEvent(200), true);
      h.callbacks.handleScrollEndDrag(h.scrollEvent(200));
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.userScrollForOlderRef.current).toBe(true);
      h.callbacks.releaseTurnTopAnchor(false, 'a');
      h.callbacks.handleContentSize(400, 700);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.userScrollForOlderRef.current).toBe(true);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it.each(['touch', 'load-earlier'])('does not resume a disclosure-owned suspension after %s takes over', (entry) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 1800);
      if (entry === 'touch') {
        h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 100 } });
        h.callbacks.maybeTriggerHistoryTouch(200);
        h.callbacks.handleHistoryTouchEnd({ nativeEvent: { pageY: 200 } });
      } else h.callbacks.handleLoadEarlierPress();
      h.callbacks.releaseTurnTopAnchor(false, 'a');
      h.callbacks.handleContentSize(400, 700);
      expect(h.nearBottomRef.current).toBe(false);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it.each(['drag', 'momentum'])('retires focused ownership after manually following through %s', (delivery) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeMessageItem('selected', 'assistant', 'Earlier message'), makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 0 };
      h.renderFocus('selected', 'focus-1');
      h.runFocusAndSendEffects('selected', 'focus-1');
      h.callbacks.handleScrollBeginDrag(h.scrollEvent(0, 1200));
      if (delivery === 'momentum') {
        h.callbacks.handleScrollEndDrag(h.scrollEvent(0, 1200));
        h.callbacks.handleMomentumScrollBegin();
      }
      h.callbacks.handleScroll(h.scrollEvent(400, 1200));
      if (delivery === 'momentum') h.callbacks.handleMomentumScrollEnd(h.scrollEvent(400, 1200));
      else h.callbacks.handleScrollEndDrag(h.scrollEvent(400, 1200));
      expect(h.nearBottomRef.current).toBe(true);
      h.renderFocus('selected', 'focus-1');
      h.callbacks.releaseTurnTopAnchor(false, 'a');
      h.callbacks.handleContentSize(400, 460);
      h.callbacks.handleScroll(h.scrollEvent(0, 460));
      h.callbacks.clearProgrammaticScroll();
      h.mockListRef.current.scrollToOffset.mockClear();
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 250 });
      expect(h.focusedItemKeyRef.current).toBeNull();
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      expect(h.nearBottomRef.current).toBe(false);
      h.renderFocus('selected', 'focus-2');
      expect(h.focusedItemKeyRef.current).toBe('selected');
      h.callbacks.getTailFollower().reset();
    });

    it('preserves focused ownership during a programmatic native scroll toward the tail', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeMessageItem('selected', 'assistant', 'Earlier message'), makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 0 };
      h.renderFocus('selected', 'focus-1');
      h.runFocusAndSendEffects('selected', 'focus-1');
      h.callbacks.handleScroll(h.scrollEvent(400, 1200));
      expect(h.focusedItemKeyRef.current).toBe('selected');
      expect(h.nearBottomRef.current).toBe(false);
      h.callbacks.getTailFollower().reset();
    });

    it.each(['jump', 'follow-request'])('restores keyboard correction after explicit %s overrides a focused message', (entry) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('a')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.renderFocus('selected', 'focus-1');
      h.nearBottomRef.current = false;
      h.userScrollForOlderRef.current = true;
      if (entry === 'jump') h.callbacks.handleJumpToBottom();
      else h.callbacks.handleFollowLatestRequest('send-1');
      h.renderFocus('selected', 'focus-1');
      h.callbacks.clearProgrammaticScroll();
      h.mockListRef.current.scrollToOffset.mockClear();
      h.callbacks.releaseTurnTopAnchor(true, 'a');
      h.callbacks.handleContentSize(400, 700);
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 250 });
      expect(h.focusedItemKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(1);
      h.callbacks.getTailFollower().reset();
    });

    it('reclaims focused ownership for a new request and viewport session after explicit follow', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.renderFocus('selected', 'focus-1');
      h.callbacks.handleJumpToBottom();
      h.renderFocus('selected', 'focus-1');
      expect(h.focusedItemKeyRef.current).toBeNull();
      h.renderFocus('selected', 'focus-2');
      expect(h.focusedItemKeyRef.current).toBe('selected');
      h.callbacks.handleJumpToBottom();
      h.renderFocus('selected', 'focus-2', 'another-session');
      expect(h.focusedItemKeyRef.current).toBe('selected');
      h.renderFocus(null, 'focus-2', 'another-session');
      expect(h.focusedItemKeyRef.current).toBeNull();
      h.callbacks.getTailFollower().reset();
    });

    it.each([true, false])('preserves inline-editor ownership during disclosure resize with expanding=%s', (expanding) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('wg1')];
      h.scrollMetricsRef.current = { contentHeight: 460, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor();
      h.callbacks.handleContentSize(400, 700);
      const releaseKeyboard = h.callbacks.keepInlineKeyboard();
      if (!expanding) h.callbacks.releaseTurnTopAnchor(false);
      h.callbacks.handleContentSize(400, 720);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).toHaveBeenLastCalledWith(true);
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      expect(h.inlineEditorCountRef.current).toBe(1);
      releaseKeyboard();
      expect(h.inlineEditorCountRef.current).toBe(0);
      h.callbacks.getTailFollower().reset();
    });

    it('does not correct the viewport for an active inline editor with a stale following flag', () => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('wg1')];
      h.scrollMetricsRef.current = { contentHeight: 700, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor();
      const releaseKeyboard = h.callbacks.keepInlineKeyboard();
      h.nearBottomRef.current = true;
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      releaseKeyboard();
      h.callbacks.getTailFollower().reset();
    });

    it.each(['focus', 'history'])('does not repin a collapsed disclosure while %s owns the viewport', (owner) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeMessageItem('selected', 'assistant', 'Selected earlier message'), makeWorkGroupItem('wg1')];
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 400 };
      h.nearBottomRef.current = false;
      h.userScrollForOlderRef.current = true;
      if (owner === 'focus') h.focusedItemKeyRef.current = 'selected';
      else h.readingOlderRef.current = true;
      h.callbacks.releaseTurnTopAnchor(false, 'wg1');
      h.callbacks.handleContentSize(400, 700);
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.userScrollForOlderRef.current).toBe(true);
      h.scrollMetricsRef.current.offsetY = 0;
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it.each(['focus', 'history'])('does not correct a shrinking viewport while %s owns it despite a stale following flag', (owner) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeWorkGroupItem('wg1')];
      h.scrollMetricsRef.current = { contentHeight: 700, viewportHeight: 800, offsetY: 0 };
      h.callbacks.releaseTurnTopAnchor(true, 'wg1');
      if (owner === 'focus') h.focusedItemKeyRef.current = 'selected';
      else h.readingOlderRef.current = true;
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 450 } } });
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it.each(['layout', 'scroll', 'drag-end'])('preserves selected-message ownership through viewport expansion via %s', (path) => {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      const h = productionHarness({ realTailFollower: true });
      h.listDataRef.current = [makeMessageItem('selected', 'assistant', 'Selected earlier message'), makeWorkGroupItem('wg1')];
      h.scrollMetricsRef.current = { contentHeight: 1200, viewportHeight: 800, offsetY: 400 };
      h.nearBottomRef.current = false;
      h.userScrollForOlderRef.current = true;
      h.focusedItemKeyRef.current = 'selected';
      h.callbacks.releaseTurnTopAnchor(false, 'wg1');
      h.callbacks.handleContentSize(400, 700);
      h.scrollMetricsRef.current.offsetY = 0;
      if (path === 'scroll') {
        h.callbacks.handleScroll({ nativeEvent: {
          contentSize: { height: 700 }, contentOffset: { y: 0 }, layoutMeasurement: { height: 900 },
        } });
      } else {
        h.isDraggingRef.current = path === 'drag-end';
        h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 900 } } });
        h.isDraggingRef.current = false;
        if (path === 'drag-end') h.callbacks.repinAfterViewportExpand();
      }
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.userScrollForOlderRef.current).toBe(true);
      h.callbacks.handleContentSize(400, 1800);
      expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      h.callbacks.getTailFollower().reset();
    });

    it('keeps short-session bottom follow intact when releaseTurnTopAnchor runs', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longQuestion = Array.from({ length: 20 }, (_, i) => `Placeholder line ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', longQuestion),
        makeMessageItem('a1', 'assistant', '好的'),
      ];
      h.scrollMetricsRef.current.contentHeight = 460;
      h.scrollMetricsRef.current.offsetY = 0;

      h.callbacks.releaseTurnTopAnchor();
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.anchoredTurnTopTargetIndexRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.userScrollForOlderRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).not.toHaveBeenCalled();

      h.callbacks.handleContentSize(400, 720);
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.setIsAwayFromBottom).not.toHaveBeenCalled();

      h.callbacks.releaseTurnTopAnchor();
      h.callbacks.handleContentSize(400, 460);
      expect(h.nearBottomRef.current).toBe(true);
      expect(h.userScrollForOlderRef.current).toBe(false);
      expect(h.setIsAwayFromBottom).not.toHaveBeenCalled();
    });

    it('releases active turn-top anchor on manual disclosure without re-anchoring on subsequent layout updates', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 30 }, (_, i) => `Answer paragraph ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Question text'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 2000);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.anchoredTurnTopTargetIndexRef.current).toBe(0);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);

      h.callbacks.releaseTurnTopAnchor();
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.anchoredTurnTopTargetIndexRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(false);

      h.callbacks.handleContentSize(400, 2400);
      h.callbacks.handleListLayout({ nativeEvent: { layout: { height: 520 } } } as any);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.anchoredTurnTopTargetIndexRef.current).toBeNull();
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('installs a turn-top reopening anchor and ignores stray non-user bottom scroll events until settled', () => {
      let resolvedOffset = 320;
      const h = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        resolveAnchorOffset: () => resolvedOffset,
      });
      const longBody = Array.from({ length: 30 }, (_, i) => `Completed paragraph ${i + 1}`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u0', 'user', 'Earlier question'),
        makeMessageItem('a0', 'assistant', 'Earlier answer'),
        makeMessageItem('u1', 'user', 'Latest question'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 2000;
      h.scrollMetricsRef.current.offsetY = 1150;

      h.callbacks.handleContentSize(400, 2100);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.reopeningAnchorRef.current).toEqual(expect.objectContaining({
        source: 'turn-top',
        anchor: expect.objectContaining({ key: 'u1', viewportOffset: 112 }),
      }));
      expect(h.nearBottomRef.current).toBe(false);

      h.callbacks.clearProgrammaticScroll();
      h.callbacks.handleScroll(h.scrollEvent(1300, 2100));
      expect(h.explicitBottomOverrideKeyRef.current).toBeNull();
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);

      resolvedOffset = 488;
      h.flushFrames();
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledWith({
        offset: 488,
        animated: false,
      });

      h.callbacks.handleScroll(h.scrollEvent(488, 2100));
      expect(h.reopeningAnchorRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.explicitBottomOverrideKeyRef.current).toBeNull();
    });

    describe('when the first scroll lands on an estimated turn top', () => {
      function openTurn(echo = 858) {
        let measured = false;
        let questionTop = 970;
        const positionAtIndex = (index: number) => [0, 600, questionTop, questionTop + 68, questionTop + 120][index];
        const items = [
          makeMessageItem('q0', 'user', 'Earlier question'),
          makeMessageItem('a0', 'assistant', 'Earlier answer'),
          makeMessageItem('q', 'user', 'Latest question'),
          makeSubagentGroupItem('tasks'),
          makeMessageItem('a', 'assistant', 'A long answer.\n'.repeat(40)),
        ];
        const h = productionHarness({
          positionAtIndex,
          sizeAtIndex: index => index === 2 && !measured ? undefined : 68,
          resolveAnchorOffset: anchor => resolveMobileHistoryAnchorOffset(anchor, {
            data: items, positionAtIndex, positionByKey: () => undefined,
          }),
        });
        h.listDataRef.current = items;
        h.callbacks.handleContentSize(400, 2600);
        expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledExactlyOnceWith({
          index: 2, viewOffset: 112, viewPosition: 0, animated: false,
        });
        h.callbacks.handleScroll(h.scrollEvent(echo, 2600));
        h.flushFrame();
        const measure = (growth: number) => {
          measured = true;
          questionTop = 970 + growth;
          h.callbacks.handleItemSizeChanged({ itemKey: 'a0', previous: 370, size: 370 + growth });
          h.callbacks.handleContentSize(400, 2600 + growth);
          h.flushFrame();
        };
        return { h, measure };
      }

      it.each([858, 800])('corrects the latest question after an initial offset of %i', echo => {
        const { h, measure } = openTurn(echo);
        measure(920);
        h.callbacks.handleContentSize(400, 3520);
        h.flushFrame();
        expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 1778, animated: false });
        h.callbacks.handleScroll(h.scrollEvent(1778, 3520));
        h.callbacks.handleContentSize(400, 3520);
        h.flushFrames();
        expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledOnce();
        expect(h.reopeningAnchorRef.current).toBeNull();
        expect(h.nearBottomRef.current).toBe(false);
      });

      it('finishes without another native event when measurement confirms the estimate', () => {
        const { h, measure } = openTurn();
        measure(0);
        h.flushFrames();
        expect(h.reopeningAnchorRef.current).toBeNull();
        expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      });

      it('still corrects if the preceding row changes just after the question measures', () => {
        const { h, measure } = openTurn();
        measure(0);
        measure(920);
        expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: 1778, animated: false });
      });

      it.each(['hidden', 'older', 'coasting'])('does not move a list that is now %s', state => {
        const { h, measure } = openTurn();
        if (state === 'hidden') h.historyPositioningRef.current = false;
        if (state === 'older') h.readingOlderRef.current = true;
        if (state === 'coasting') h.callbacks.handleMomentumScrollBegin();
        measure(920);
        h.flushFrames();
        expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      });

      it('leaves a reader in control when they touch the list before measurement', () => {
        const { h, measure } = openTurn();
        h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 400 } });
        measure(920);
        h.flushFrames();
        expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
        expect(h.reopeningAnchorRef.current).toBeNull();
      });
    });

    it('clears turn-top reopening anchor immediately when user jumps to bottom or expands disclosure', () => {
      const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}`).join('\n');

      const h1 = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      h1.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Question'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h1.scrollMetricsRef.current.contentHeight = 900;
      h1.scrollMetricsRef.current.offsetY = 100;
      h1.callbacks.handleContentSize(400, 1600);
      expect(h1.reopeningAnchorRef.current?.source).toBe('turn-top');
      h1.callbacks.releaseTurnTopAnchor();
      expect(h1.reopeningAnchorRef.current).toBeNull();

      const h2 = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      h2.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Question'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h2.scrollMetricsRef.current.contentHeight = 900;
      h2.scrollMetricsRef.current.offsetY = 100;
      h2.callbacks.handleContentSize(400, 1600);
      expect(h2.reopeningAnchorRef.current?.source).toBe('turn-top');
      h2.callbacks.handleJumpToBottom();
      expect(h2.reopeningAnchorRef.current).toBeNull();
      expect(h2.explicitBottomOverrideKeyRef.current).toBe('a1');
    });

    it('measureMobileTurnReplySpanHeightPx computes exact span height only when all reply segments are known', () => {
      const items: MobileMessageRenderItem[] = [
        makeMessageItem('u1', 'user', 'Show chart'),
        makeMessageItem('a1', 'assistant', 'Part 1'),
        makeMessageItem('a2', 'assistant', 'Part 2'),
      ];
      expect(measureMobileTurnReplySpanHeightPx(items, 1, undefined)).toBeNull();
      expect(measureMobileTurnReplySpanHeightPx(items, 1, { sizes: new Map([['a1', 300]]) })).toBeNull();

      const fullSizes = new Map([['a1', 300], ['a2', 260]]);
      expect(measureMobileTurnReplySpanHeightPx(items, 1, { sizes: fullSizes })).toBe(560);
      expect(
        measureMobileTurnReplySpanHeightPx(items, 1, {
          sizes: fullSizes,
          positionAtIndex: (idx) => (idx === 1 ? 200 : idx === 2 ? 520 : 0),
        }),
      ).toBe(580);
    });

    it('anchors to question via handleItemSizeChanged when rich answer measures taller than short text estimate', () => {
      const sizes = new Map<string, number>([['u1', 60]]);
      let contentLength = 900;
      const h = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        sizes,
        contentLength: () => contentLength,
      });
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Plot revenue chart'),
        makeMessageItem('a1', 'assistant', 'Chart summary:\n```cindy-ui\n{"seq":1,"op":"create","id":"c","kind":"chart"}\n```'),
      ];
      h.scrollMetricsRef.current.contentHeight = 900;
      h.scrollMetricsRef.current.offsetY = 100;

      h.callbacks.handleContentSize(400, 900);
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.nearBottomRef.current).toBe(true);

      sizes.set('a1', 640);
      contentLength = 1500;
      h.callbacks.handleItemSizeChanged({ itemKey: 'a1', previous: 0, size: 0 });
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.nearBottomRef.current).toBe(false);
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('uses the larger of bottomOverlayHeight and listBottomPadding for unobscured readable height', () => {
      const sizes = new Map<string, number>([['u1', 80], ['a1', 500]]);
      const h = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        listBottomPadding: 12,
        viewportHeight: 800,
        sizes,
      });
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Compact question'),
        makeMessageItem('a1', 'assistant', 'Short text with tall table'),
      ];
      h.scrollMetricsRef.current.contentHeight = 1100;
      h.scrollMetricsRef.current.offsetY = 300;

      h.callbacks.handleContentSize(400, 1100);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('uses knownSizes fallback for question lead when positionAtIndex is unavailable and skips re-anchoring during disclosure resize', () => {
      const sizes = new Map<string, number>([['u1', 70], ['wg-known', 120], ['a1', 620]]);
      const expandedWork = {
        ...makeWorkGroupItem('wg-known'),
        deferred: { expanded: true },
        children: [makeThinkingItem('th-1', 'step 1')],
      } as MobileMessageRenderItem;

      const h = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        sizes,
      });
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Check status'),
        expandedWork,
        makeMessageItem('a1', 'assistant', 'Summary'),
      ];
      h.scrollMetricsRef.current.contentHeight = 1400;
      h.scrollMetricsRef.current.offsetY = 600;

      h.callbacks.handleItemSizeChanged({ itemKey: 'a1', previous: 0, size: 0 });
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
      }));

      h.callbacks.releaseTurnTopAnchor(true, 'work-group:wg-known');
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      h.callbacks.handleItemSizeChanged({ itemKey: 'wg-known', previous: 0, size: 0 });
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    });

    it('does not blacklist a newly streaming reply when send follow-latest fires after reply starts', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 40 }, (_, i) => `Section ${i + 1} with thorough explanation`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Previous question'),
        makeMessageItem('a1', 'assistant', longBody),
        makeMessageItem('message-send-2', 'user', 'Follow-up question'),
        makeMessageItem('a2', 'assistant', 'First line of reply'),
      ];
      h.scrollMetricsRef.current.contentHeight = 1700;
      h.scrollMetricsRef.current.offsetY = 900;

      h.callbacks.handleFollowLatestRequest('send:3:message-send-2');
      expect(h.explicitBottomOverrideKeyRef.current).toBeNull();
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();

      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Previous question'),
        makeMessageItem('a1', 'assistant', longBody),
        makeMessageItem('message-send-2', 'user', 'Follow-up question'),
        makeMessageItem('a2', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 2900;
      h.callbacks.handleContentSize(400, 2900);

      expect(h.anchoredTurnTopKeyRef.current).toBe('a2');
      expect(h.explicitBottomOverrideKeyRef.current).toBeNull();
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 2,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('does not unpin an already-anchored reply when a late send follow-latest callback fires', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} detailed answer`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('message-send-3', 'user', 'Explain distributed consensus'),
        makeMessageItem('a3', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 1800;
      h.scrollMetricsRef.current.offsetY = 1000;

      h.callbacks.handleContentSize(400, 1800);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a3');
      h.mockTailFollower.requestEnd.mockClear();

      h.callbacks.handleFollowLatestRequest('send:4:message-send-3');
      expect(h.anchoredTurnTopKeyRef.current).toBe('a3');
      expect(h.explicitBottomOverrideKeyRef.current).toBeNull();
      expect(h.mockTailFollower.requestEnd).not.toHaveBeenCalled();
    });

    it('still overrides the previous turn when send follow-latest fires before the new user item renders', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} from previous turn`).join('\n');
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'First question'),
        makeMessageItem('a1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 1800;
      h.scrollMetricsRef.current.offsetY = 1000;

      h.callbacks.handleContentSize(400, 1800);
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.reopeningAnchorRef.current?.source).toBe('turn-top');

      h.callbacks.handleFollowLatestRequest('send:5:message-send-new');
      expect(h.explicitBottomOverrideKeyRef.current).toBe('a1');
      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.reopeningAnchorRef.current).toBeNull();
      expect(h.mockTailFollower.requestEnd).toHaveBeenCalledWith(true, true);
    });

    it('anchors to question top instead of slamming to bottom when local send and long reply arrive in the same batch', () => {
      const h = productionHarness({ topOverlayHeight: 96, bottomOverlayHeight: 132, viewportHeight: 800 });
      const longBody = Array.from({ length: 40 }, (_, i) => `Batched line ${i + 1} with details`).join('\n');
      h.localSendTimes.set('message-batch-1', Date.now());
      h.listDataRef.current = [
        makeMessageItem('message-batch-1', 'user', 'Batch question'),
        makeMessageItem('a-batch-1', 'assistant', longBody),
      ];
      h.scrollMetricsRef.current.contentHeight = 1800;
      h.scrollMetricsRef.current.offsetY = 1000;

      h.runFocusAndSendEffects('', 'focus-0');
      expect(h.anchoredTurnTopKeyRef.current).toBe('a-batch-1');
      expect(h.explicitBottomOverrideKeyRef.current).toBeNull();
      expect(h.mockTailFollower.requestEnd).not.toHaveBeenCalled();
      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({
        index: 0,
        viewPosition: 0,
        viewOffset: 112,
        animated: false,
      }));
    });

    it('reconciles upward focus jump across unmeasured tall replies without clearing on initial estimated scroll echo', () => {
      let targetMeasured = false;
      let resolvedOffset = 858;
      const h = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        sizeAtIndex: (index) => (index === 2 && targetMeasured ? 68 : undefined),
        resolveAnchorOffset: () => resolvedOffset,
      });
      h.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Question 1'),
        makeMessageItem('a1', 'assistant', 'Long reply 1'),
        makeMessageItem('u2', 'user', 'Question 2'),
        makeMessageItem('a2', 'assistant', 'Long reply 2'),
        makeMessageItem('u3', 'user', 'Question 3'),
        makeMessageItem('a3', 'assistant', 'Long reply 3'),
      ];
      h.scrollMetricsRef.current.contentHeight = 5200;
      h.scrollMetricsRef.current.offsetY = 4400;
      h.renderFocus('u2', 'nav-jump-1');
      h.runFocusAndSendEffects('u2', 'nav-jump-1');

      expect(h.mockListRef.current.scrollToIndex).toHaveBeenCalledWith({
        index: 2,
        viewPosition: 0,
        viewOffset: 142,
        animated: false,
      });
      expect(h.reopeningAnchorRef.current).toEqual(expect.objectContaining({
        source: 'focus',
        anchor: expect.objectContaining({ key: 'u2', viewportOffset: 142 }),
      }));

      h.scrollMetricsRef.current.offsetY = 858;
      h.callbacks.handleScroll(h.scrollEvent(858, 5200));
      expect(h.reopeningAnchorRef.current?.source).toBe('focus');

      resolvedOffset = 2400;
      h.callbacks.handleItemSizeChanged({ itemKey: 'a1', previous: 0, size: 0 });
      h.flushFrame();
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({
        offset: 2400,
        animated: false,
      });

      h.scrollMetricsRef.current.offsetY = 2400;
      targetMeasured = true;
      resolvedOffset = 3100;
      h.callbacks.handleItemSizeChanged({ itemKey: 'u2', previous: 0, size: 0 });
      h.flushFrame();
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenLastCalledWith({
        offset: 3100,
        animated: false,
      });

      const callCount = h.mockListRef.current.scrollToOffset.mock.calls.length;
      h.scrollMetricsRef.current.offsetY = 3100;
      h.callbacks.handleItemSizeChanged({ itemKey: 'a2', previous: 0, size: 0 });
      h.flushFrame();
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(callCount);
      h.flushFrames();
      expect(h.mockListRef.current.scrollToOffset).toHaveBeenCalledTimes(callCount);
      expect(h.reopeningAnchorRef.current).toBeNull();
    });

    it.each(['touch', 'drag', 'disclosure', 'jump-to-bottom'] as const)(
      'releases focus anchor immediately on %s without fighting the user',
      (gesture) => {
        let resolvedOffset = 1200;
        const h = productionHarness({
          topOverlayHeight: 96,
          bottomOverlayHeight: 132,
          viewportHeight: 800,
          sizeAtIndex: () => undefined,
          resolveAnchorOffset: () => resolvedOffset,
        });
        h.listDataRef.current = [
          makeMessageItem('u1', 'user', 'Question 1'),
          makeMessageItem('a1', 'assistant', 'Reply 1'),
          makeMessageItem('u2', 'user', 'Question 2'),
          makeMessageItem('a2', 'assistant', 'Reply 2'),
        ];
        h.scrollMetricsRef.current.contentHeight = 4000;
        h.scrollMetricsRef.current.offsetY = 3200;
        h.renderFocus('u1', `nav-release-${gesture}`);
        h.runFocusAndSendEffects('u1', `nav-release-${gesture}`);
        expect(h.reopeningAnchorRef.current?.source).toBe('focus');
        h.mockListRef.current.scrollToOffset.mockClear();

        if (gesture === 'touch') {
          h.callbacks.handleHistoryTouchStart({ nativeEvent: { pageY: 420 } });
        } else if (gesture === 'drag') {
          h.callbacks.handleScrollBeginDrag(h.scrollEvent(1200, 4000));
        } else if (gesture === 'disclosure') {
          h.callbacks.releaseTurnTopAnchor();
        } else {
          h.callbacks.handleJumpToBottom();
        }

        expect(h.reopeningAnchorRef.current).toBeNull();
        resolvedOffset = 1800;
        h.callbacks.handleItemSizeChanged({ itemKey: 'a1', previous: 0, size: 0 });
        h.flushFrames();
        expect(h.mockListRef.current.scrollToOffset).not.toHaveBeenCalled();
      },
    );

    it('animates nearby measured focus jump and arms focus anchor only after promise settles unless user dragged', async () => {
      let resolveFirst!: () => void;
      const firstPromise = new Promise<void>((resolve) => { resolveFirst = resolve; });
      const h1 = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        sizeAtIndex: () => 80,
        resolveAnchorOffset: () => 1800,
        scrollToIndexImpl: () => firstPromise,
      });
      h1.listDataRef.current = [
        makeMessageItem('u1', 'user', 'Question 1'),
        makeMessageItem('a1', 'assistant', 'Reply 1'),
        makeMessageItem('u2', 'user', 'Question 2'),
        makeMessageItem('a2', 'assistant', 'Reply 2'),
      ];
      h1.scrollMetricsRef.current.contentHeight = 3200;
      h1.scrollMetricsRef.current.offsetY = 2300;
      h1.renderFocus('u2', 'nav-near-1');
      h1.runFocusAndSendEffects('u2', 'nav-near-1');

      expect(h1.mockListRef.current.scrollToIndex).toHaveBeenCalledWith({
        index: 2,
        viewPosition: 0,
        viewOffset: 142,
        animated: true,
      });
      expect(h1.reopeningAnchorRef.current).toBeNull();

      resolveFirst();
      await Promise.resolve();
      await Promise.resolve();
      expect(h1.reopeningAnchorRef.current?.source).toBe('focus');

      let resolveSecond!: () => void;
      const secondPromise = new Promise<void>((resolve) => { resolveSecond = resolve; });
      const h2 = productionHarness({
        topOverlayHeight: 96,
        bottomOverlayHeight: 132,
        viewportHeight: 800,
        sizeAtIndex: () => 80,
        resolveAnchorOffset: () => 1800,
        scrollToIndexImpl: () => secondPromise,
      });
      h2.listDataRef.current = h1.listDataRef.current;
      h2.scrollMetricsRef.current.contentHeight = 3200;
      h2.scrollMetricsRef.current.offsetY = 2300;
      h2.renderFocus('u2', 'nav-near-2');
      h2.runFocusAndSendEffects('u2', 'nav-near-2');

      h2.callbacks.handleScrollBeginDrag(h2.scrollEvent(2100, 3200));
      resolveSecond();
      await Promise.resolve();
      await Promise.resolve();
      expect(h2.reopeningAnchorRef.current).toBeNull();
    });
  });
});
