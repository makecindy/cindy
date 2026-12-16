import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('native message lifecycle contracts', () => {
it('uses LegendList virtualization with platform-scoped history anchoring', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8');
    const perfHarness = readFileSync(resolve(process.cwd(), 'app/listperf.tsx'), 'utf8');

    const listStart = source.search(/<LegendList\s/);
    expect(listStart).toBeGreaterThan(-1);
    const listEnd = source.indexOf('      />', listStart);
    expect(listEnd).toBeGreaterThan(listStart);
    const listSource = source.slice(listStart, listEnd);

    expect(listSource).toContain('data={listData}');
    expect(listSource).toContain('key={historyViewportKey}');
    expect(source).not.toContain('listData.slice(');
    expect(source).not.toContain('initialEntryBootstrapActive');
    expect(source).not.toContain('initialScrollOffset={');
    expect(source).not.toContain('MOBILE_INITIAL_TAIL_ITEM_COUNT');
    expect(source).not.toContain('MOBILE_TAIL_REVEAL_ITEM_COUNT');
    expect(source).toContain("const nativeEntry = Platform.OS === 'ios' && historyPositioning && !focusedItemKey;");
    expect(source).toContain('const saved = nativeEntry && shouldRestoreSavedPosition ? readingPosition?.read()?.anchor : undefined;');
    expect(listSource).toContain('initialScrollIndex={nativeInitialBookmark ?? undefined}');
    expect(source).toContain('items.length > 0 ? undefined : null');
    expect(source).toContain('if (nativeInitialTailRef.current === undefined && nativeEntry');
    expect(listSource).not.toMatch(/\binitialScrollAtEnd\s*=/);
    expect(source).toContain("if (nativeInitialTailRef.current?.pending) positionInitialTail('content');");
    expect(source).toContain("if (nativeInitialTailRef.current?.pending) positionInitialTail('scroll');");
    expect(listSource).toContain("Platform.OS === 'ios' && styles.messagesWithItemSeparator");
    expect(listSource).toContain("ItemSeparatorComponent={Platform.OS === 'ios' ? MobileMessageListSeparator : undefined}");
    expect(listSource).toContain('alignItemsAtEnd');
    expect(listSource).toContain('maintainScrollAtEnd');
    expect(listSource).toContain('maintainVisibleContentPosition={historyPrependNativeMvcpDisabled');
    expect(listSource).toContain('? false');
    expect(listSource).toContain(': { data: anchorVisibleRowsOnDataChange, size: true }}');
    expect(source).toContain(
      'const anchorVisibleRowsOnDataChange = isAwayFromBottom || readingOlderRef.current;',
    );
    expect(source).toContain('mobileHistoryPrependUsesAppOwnedAnchor(');
    expect(source).toContain('MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR');
    expect(source).toContain('captureMobileHistoryAnchor(');
    expect(source).toContain('resolveMobileMessageHistoryAnchorOffset(');
    expect(source).toContain('getCurrentHistoryTopOffsetAdjustment()');
    expect(source).toContain('onMetricsChange={handleListMetricsChange}');
    expect(source).toContain('mobileMessageHistoryAnchorIdentity(item as MobileMessageRenderItem)');
    expect(source).toContain('mobileMessageHistoryRowKeyByIdentity(');
    expect(source).toContain('scheduleHistoryAnchorRestore(transaction.generation)');
    const historyRestoreStart = source.indexOf('const scheduleHistoryAnchorRestore = useCallback');
    const historyRestoreStep = source.indexOf('const step = (', historyRestoreStart);
    const historyRestoreSetup = source.slice(historyRestoreStart, historyRestoreStep);
    expect(historyRestoreSetup).toContain('if (historyAnchorVerifyFrameRef.current !== null) return;');
    expect(historyRestoreSetup).not.toContain('cancelAnimationFrame(historyAnchorVerifyFrameRef.current)');
    expect(source).toContain('useLayoutEffect(() => {');
    expect(source).toContain('devRecycleItems = false,');
    expect(source).toContain('const recycleItems = __DEV__ ? devRecycleItems === true : false;');
    expect(perfHarness).toContain("const recycle = params.recycle === '1';");
    expect(listSource).toContain('recycleItems={recycleItems}');
    expect(listSource).toContain('getItemType={mobileMessageListItemType}');
    expect(source).toContain("return item.type === 'pending_send' ? 'message' : item.type;");
    expect(source).toContain('useRecyclingState');
    expect(listSource).toContain('onViewableItemsChanged={handleViewableItemsChanged}');
    expect(source).toContain('if (companion) handleCompanionViewableItems(info)');
    expect(listSource).toContain('onStartReached={handleStartReached}');
    expect(source).toContain('shouldAutoLoadEarlier({');
    expect(source).toContain('MOBILE_SCROLL_HISTORY_EVALUATION_INTERVAL_MS = 64');
    expect(source).toContain('now - lastScrollHistoryEvaluationAtRef.current');
    expect(source).toContain('nativeMetrics.offsetY > MOBILE_ANCHOR_VERIFY_TOLERANCE');
    expect(source).toContain('pendingScrollHistoryMetricsRef.current = nativeMetrics;');
    expect(source).toContain('attemptAutoLoadEarlierRef.current(pendingMetrics ?? undefined);');
    expect(source).toContain('if (hasNewMessagesRef.current === next) return;');
    expect(source).toContain('if (isAwayFromBottomRef.current === next) return;');
    expect(source).toContain('MAX_INITIAL_HISTORY_AUTOFILL_PAGES');
    expect(source).toContain('const initialAutoFillAllowed = listRevealed');
    expect(source).toContain('atStart: listState.isAtStart');
    expect(source).toContain('listState.isAtStart || nativeAtStart');
    expect(source).toContain('listState.isNearStart || nativeNearStart');
    expect(source).toContain('historyTouchTriggeredRef.current = true');
    expect(source).toContain('onTouchStart={handleHistoryTouchStart}');
    expect(source).toContain('onTouchMove={handleHistoryTouchMove}');
    expect(source).toContain('onTouchEnd={handleHistoryTouchEnd}');
    expect(source).toContain('onTouchCancel={handleHistoryTouchCancel}');
    expect(listSource).not.toContain('onTouchMove={handleHistoryTouchMove}');
    expect(source).toContain('if (readingOlderRef.current || queuedLoadEarlierRef.current) return;');
    expect(source).toContain('const firstItemKey = itemKeys[0] ?? null;');
    expect(source).toContain('const historyProgressKey = loadEarlierProgressKey ?? firstItemKey;');
    expect(source).toContain('initialHistoryAutofillRemainingRef.current -= 1');
    expect(source).toContain('onLoadEarlier?: () => void | Promise<void>');
    expect(source).toContain('readingOlderRef.current = true');
    expect(source).toContain('void Promise.resolve(result).then(');
    expect(source).toContain('transaction.promiseSettled = true');
    expect(source).toContain('transaction.startProgressKey !== historyProgressKey');
    expect(source).toContain('transaction.pageCommitted = true');
    expect(source).toContain('transaction.anchorStable = true');
    expect(source).toContain('loadingEarlierRef.current || !transaction.promiseSettled');
    expect(source).toContain('setLoadEarlierEvaluationVersion((version) => version + 1);');
    expect(source).toContain('[attemptAutoLoadEarlier, loadEarlierEvaluationVersion]');
    expect(source).toContain('mobileMessageHistoryOnlyExpandedFirstWorkGroup(');
    expect(source).toContain('regroupedHistoryContinuationRef.current = transaction.continueAfterRegroup');
    expect(source).toContain('const continueAfterRegroup = userScrolledForOlder');
    expect(source).toContain('if (continueAfterRegroup) {');
    expect(source).not.toContain('message.historyLoadConfirmation');
    expect(source).toContain('MOBILE_HISTORY_ANCHOR_VERIFY_MAX_FRAMES');
    expect(source).toContain('MOBILE_HISTORY_ANCHOR_VERIFY_MAX_MS');
    expect(source).toContain('Date.now() < currentTransaction.verifyDeadlineAt');
    expect(source).toContain('mobileHistoryAnchorCorrectionStatus(pendingCorrection');
    expect(source).toContain('nativeScrollEventSequenceRef.current += 1');
    expect(source).toContain('const currentOffset = scrollMetricsRef.current.offsetY;');
    expect(source).not.toContain('const currentOffset = listState.scroll;');
    expect(source).not.toContain('if (finalTarget !== null) scrollToOffsetProgrammatically(finalTarget, false);');
    expect(source).toContain('const restoreHistoryAnchorOnce = useCallback');
    expect(source).toContain('restoreHistoryAnchorOnce(transaction.generation)');
    expect(source).toContain('transaction.userControlledAfterCommit = true');
    expect(source).toContain('if (viewportTakenOver) transaction.userControlledDuringRequest = true;');
    expect(source).toContain('if (transaction.userControlledDuringRequest) {');
    const touchStartStart = source.indexOf('const handleHistoryTouchStart = useCallback');
    const touchStartEnd = source.indexOf('const maybeTriggerHistoryTouch', touchStartStart);
    const touchStartSource = source.slice(touchStartStart, touchStartEnd);
    expect(touchStartSource).toContain('handoffHistoryPrependToUser(false)');
    const triggerTouchStart = source.indexOf('const maybeTriggerHistoryTouch = useCallback');
    const triggerTouchEnd = source.indexOf('const handleHistoryTouchMove', triggerTouchStart);
    expect(source.slice(triggerTouchStart, triggerTouchEnd)).toContain('handoffHistoryPrependToUser();');
    const maybeFinishStart = source.indexOf('const maybeFinishHistoryPrependTransaction = useCallback');
    const maybeFinishEnd = source.indexOf('const handoffHistoryPrependToUser', maybeFinishStart);
    const maybeFinishSource = source.slice(maybeFinishStart, maybeFinishEnd);
    expect(maybeFinishSource).toContain('transaction.userHandoffPending');
    expect(maybeFinishSource).toContain('isDraggingRef.current');
    expect(maybeFinishSource).toContain('isMomentumScrollingRef.current');
    expect(maybeFinishSource).toContain('historyTouchStartYRef.current !== null');
    expect(source).toContain('transaction.userHandoffPending = true;');
    expect(source).toContain('currentTransaction.userHandoffPending = false;');
    expect(source).toContain('queuedLoadEarlierRef.current = true');
    expect(source).toContain('setHistoryPrependNativeMvcpDisabled(true)');
    expect(source).toMatch(
      /MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR\s+&& !historyPrependNativeMvcpDisabledRef\.current/,
    );
    expect(source).toContain('if (!historyPrependNativeMvcpDisabled) return;');
    expect(source).toContain('flushQueuedLoadEarlier();');
    expect(source).toContain('isMomentumScrollingRef.current');
    expect(listSource).toContain('onMomentumScrollBegin={handleMomentumScrollBegin}');
    expect(listSource).toContain('onMomentumScrollEnd={handleMomentumScrollEnd}');
    const beginLoadEarlierStart = source.indexOf('const beginLoadEarlier = useCallback');
    const beginLoadEarlierEnd = source.indexOf('const flushQueuedLoadEarlier', beginLoadEarlierStart);
    const beginLoadEarlierSource = source.slice(beginLoadEarlierStart, beginLoadEarlierEnd);
    const flushLoadEarlierStart = source.indexOf('const flushQueuedLoadEarlier = useCallback');
    const flushLoadEarlierEnd = source.indexOf('const requestLoadEarlier', flushLoadEarlierStart);
    const flushLoadEarlierSource = source.slice(flushLoadEarlierStart, flushLoadEarlierEnd);
    expect(beginLoadEarlierSource).toContain('if (userScrollForOlderRef.current)');
    expect(beginLoadEarlierSource).toContain('nearBottomRef.current = false');
    expect(flushLoadEarlierSource).toContain('isDraggingRef.current');
    expect(flushLoadEarlierSource).toContain('isMomentumScrollingRef.current');
    expect(flushLoadEarlierSource).toContain('historyTouchStartYRef.current !== null');
    const dragStart = source.indexOf('const handleScrollBeginDrag = useCallback');
    const dragEnd = source.indexOf('const handleScrollEndDrag', dragStart);
    const dragSource = source.slice(dragStart, dragEnd);
    expect(dragSource).not.toContain('readingOlderRef.current = false');
    expect(dragSource).toContain('isMomentumScrollingRef.current = false');
    expect(dragSource).toContain('handoffHistoryPrependToUser();');
    const touchStart = source.indexOf('const handleHistoryTouchStart = useCallback');
    const touchMove = source.indexOf('const maybeTriggerHistoryTouch', touchStart);
    expect(source.slice(touchStart, touchMove)).toContain('isMomentumScrollingRef.current = false');
    const scrollStart = source.indexOf('const handleScroll = useCallback');
    const scrollEnd = source.indexOf('const handleHistoryTouchStart', scrollStart);
    const scrollSource = source.slice(scrollStart, scrollEnd);
    expect(scrollSource.indexOf('if (readingOlderRef.current)'))
      .toBeLessThan(scrollSource.indexOf('resolveMobileNearBottomOnScroll({'));
    expect(scrollSource.slice(
      scrollSource.indexOf('if (readingOlderRef.current)'),
      scrollSource.indexOf('const wasNearBottom'),
    )).toContain('handoffHistoryPrependToUser();');
    expect(scrollSource.slice(
      scrollSource.indexOf('if (readingOlderRef.current)'),
      scrollSource.indexOf('const wasNearBottom'),
    )).toContain('return;');
    expect(scrollSource).toContain('shouldPreserveMobileHistoryBrowseIntent({');
    expect(scrollSource).toContain('userControllingScroll: isDragSample');
    const focusEffectStart = source.indexOf('if (!focusedItemKey || !focusRunKey) {');
    const focusEffectEnd = source.indexOf('const decision = evaluateMessageWindowUpdate({', focusEffectStart);
    expect(focusEffectStart).toBeGreaterThan(-1);
    expect(focusEffectEnd).toBeGreaterThan(focusEffectStart);
    const focusEffectSource = source.slice(focusEffectStart, focusEffectEnd);
    expect(focusEffectSource).toContain('userScrollForOlderRef.current = true');
    expect(focusEffectSource).toContain('lastAutoLoadEarlierKeyRef.current = null');
  });

it('hands the bounded initial reveal to the native animation driver', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8');
  const start = source.indexOf('if (initialAnchorDoneRef.current) return;');
  const end = source.indexOf('if (!historyActive) {', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const reveal = source.slice(start, end);
  expect(reveal).toContain('Animated.timing(initialRevealProgress, {');
  expect(reveal).toContain('useNativeDriver: true');
  expect(reveal).toContain('easing: Easing.step1');
  expect(reveal).not.toContain('setTimeout(');
});

it('resets identity-bound row state before a recycled cell displays another item', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8');
    const expandedStateSource = readFileSync(
      resolve(process.cwd(), 'src/session/expandedBlockMemory.ts'),
      'utf8',
    );
    const bubbleStart = source.indexOf('function MessageBubble');
    const bubbleEnd = source.indexOf('function copyActionLabel', bubbleStart);
    const bubbleSource = source.slice(bubbleStart, bubbleEnd);

    expect(bubbleSource).toContain('useRecyclingState<CopyMessageStatus');
    expect(bubbleSource).toContain('useRecyclingState(false)');
    expect(bubbleSource).toContain('useRecyclingState<{');
    expect(bubbleSource).toContain('useRecyclingState<string | null>(null)');
    expect(source).toContain('const [contentWidth, setContentWidth] = useRowState(0);');
    expect(source).toContain('<LegendListRowContext.Provider value>');
    for (const component of ['AttachmentStrip', 'MediaPreview', 'PendingAttachmentImage']) {
      const componentStart = source.indexOf(`function ${component}(`);
      const propsEnd = source.indexOf('}: {', componentStart);
      expect(componentStart).toBeGreaterThan(-1);
      expect(propsEnd).toBeGreaterThan(componentStart);
      expect(source.slice(componentStart, propsEnd)).toContain('usePreviewState = useRecyclingState');
    }
    expect(source).toContain('const [resolveState, setResolveState] = usePreviewState<MediaThumbnailResolveState>');
    expect(source).toContain('const [failedLocalUris, setFailedLocalUris] = usePreviewState<readonly string[]>([]);');
    expect(source.match(/const \[intrinsicSize, setIntrinsicSize\] = usePreviewState</g)).toHaveLength(2);
    expect(source.match(/usePreviewState=\{usePreviewState\}/g)).toHaveLength(2);
    const richMediaStart = source.indexOf('function RichAnswerMedia(');
    expect(richMediaStart).toBeGreaterThan(-1);
    expect(source.slice(0, richMediaStart)).not.toContain('usePreviewState={useState}');
    const richMediaSource = source.slice(richMediaStart);
    expect(richMediaSource).toContain('const previewKey = JSON.stringify([origin?.deviceId, origin?.sessionId, body.richStateKey ?? body.markdownImageCacheKey, node.id, url]);');
    expect(richMediaSource).toContain('<MediaPreview key={previewKey}');
    expect(richMediaSource).toContain('usePreviewState={useState}');
    const groupSource = readFileSync(
      resolve(process.cwd(), 'src/session/BotGroupMessageAttachments.tsx'), 'utf8',
    );
    expect(groupSource).toContain('usePreviewState={useState}');
    expect(source).toContain('const [recycledLocalExpanded, setRecycledLocalExpanded] = useRecyclingState(defaultExpanded);');
    expect(expandedStateSource).toContain('blockId ? store.subscribe(listener) : () => {}');
  });

it('measures mounted shareable messages for manual sharing sticky selection', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8');
    const readerStart = source.indexOf('const runStickyShareCheck');
    const readerEnd = source.indexOf('const scheduleStickyShareCheck', readerStart);
    expect(readerStart).toBeGreaterThan(-1);
    expect(readerEnd).toBeGreaterThan(readerStart);
    const readerSource = source.slice(readerStart, readerEnd);

    expect(source).toContain('shareableMessageViewsRef = useRef(new Map<string, ViewInstance>())');
    expect(source).toContain('onShareableMessageViewChange?: (clientId: string, view: ViewInstance | null) => void');
    expect(source).toContain('ref={shareableMessage ? handleShareableMessageViewChange : undefined}');
    expect(readerSource).toContain('shareableMessageViewsRef.current.entries()');
    expect(readerSource).not.toContain("token.item.type !== 'message'");
    expect(source).toContain(
      'itemVisiblePercentThreshold: MESSAGE_LIST_VISIBLE_PERCENT_THRESHOLD',
    );
  });

it('renders message bodies natively with in-place per-block selectable text', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8');
    const flowSource = readFileSync(resolve(process.cwd(), 'e2e/maestro/message_selection.yaml'), 'utf8');
    const bubbleStart = source.indexOf('function MessageBubble');
    const bubbleEnd = source.indexOf('function copyActionLabel', bubbleStart);
    const bubbleSource = source.slice(bubbleStart, bubbleEnd);
    const markdownBodyStart = source.indexOf('function MarkdownBody');
    const markdownBodyEnd = source.indexOf('function renderInline', markdownBodyStart);
    const markdownBodySource = source.slice(markdownBodyStart, markdownBodyEnd);

    expect(source).toContain('const canSelectVisibleText = canUseCompletedActions && copyText.trim().length > 0;');
    expect(source).toContain('const bubbleTextSelectable = canSelectVisibleText;');
    expect(bubbleSource).toContain('selectable={bubbleTextSelectable}');
    expect(bubbleSource).toContain('<MarkdownSelectableText selectable={bubbleTextSelectable} style={styles.detailText}>');

    const selectableTextSource = readFileSync(resolve(process.cwd(), 'src/session/MarkdownSelectableText.tsx'), 'utf8');
    expect(selectableTextSource).toContain("from 'react-native-uitextview'");
    expect(selectableTextSource).toContain('function MarkdownSelectableText({');
    expect(selectableTextSource).toContain("if ((selectable || paragraphLayout) && allowIosUITextView && Platform.OS === 'ios') {");
    expect(selectableTextSource).toContain('uiTextView');
    expect(selectableTextSource).toContain('function MarkdownSelectableSpan(');
    expect(source).toContain('const SpanText = ctx.SpanText ?? MessageBodyText;');
    expect(markdownBodySource).toContain('(blockSelectable || paragraphLayout) && (allowIosUITextView || paragraphLayout) && Platform.OS === \'ios\'');

    expect(bubbleSource).not.toContain('<Pressable');
    expect(bubbleSource).not.toContain('onLongPress');
    expect(bubbleSource).not.toContain('<GestureDetector');

    expect(markdownBodySource).toContain('testID="message.markdownBody"');
    expect(markdownBodySource).toContain("const measuresSettledWidth = pinContentWidth && Platform.OS === 'ios';");
    expect(markdownBodySource).toContain('nextSettledContentWidth');
    expect(markdownBodySource).toContain('collapsable={false}');
    expect(markdownBodySource).toMatch(
      /onLayout=\{measuresSettledWidth \|\| measureTableBootstrap \? event => \{\s+if \(measuresSettledWidth\) handleSettledWidthLayout\(event\);/,
    );
    expect(markdownBodySource).toContain("const measureTableBootstrap = Platform.OS === 'android' && androidTableSelection;");
    expect(markdownBodySource).toMatch(
      /if \(measureTableBootstrap && !showTableDocument\) \{[\s\S]*?setNativeBodySize\(/,
    );
    expect(markdownBodySource).toContain('pinContentWidth');
    expect(markdownBodySource).toContain('pinSettledWidth');
    expect(markdownBodySource).toContain("pinContentWidth ? { alignSelf: 'stretch' } : null");
    expect(markdownBodySource).toMatch(
      /\{!showTableDocument \? \(\s*<View\s+collapsable=\{false\}\s+style=\{\[\s+pinSettledWidth \? \{ width: contentWidth, maxWidth: '100%' \} : null,/,
    );
    expect(markdownBodySource).toContain(
      "key={`${group.key}:${pinSettledWidth ? contentWidth : 'hug'}`}",
    );
    expect(markdownBodySource).not.toContain('SelectableMarkdownWebView');
    expect(source).not.toContain('SelectableMarkdownWebView');
    expect(source).not.toContain('MessageTextSelectionModal');
    expect(source).not.toContain('InlineSelectableMessageText');

    expect(markdownBodySource).toContain('const inlinesSelectable = useCallback((inlines: readonly MobileMarkdownInline[]) => (');
    expect(markdownBodySource).toContain("inline.type === 'image' && imageRendersPreview(inline)");
    expect(markdownBodySource).toContain('isMobileMarkdownImageDirectUrl(inline.url) || managedImagePreviewUrl(inline.url) !== null');
    expect(markdownBodySource).toContain('selectable={inlinesSelectable(block.inlines)}');

    expect(markdownBodySource).toContain('ANDROID_SELECTABLE_TEXT_RUN_GROUPING_OPTIONS');
    expect(markdownBodySource).toContain("...(Platform.OS === 'android' ? ANDROID_SELECTABLE_TEXT_RUN_GROUPING_OPTIONS : {})");
    expect(markdownBodySource).toMatch(/const textRunGroupingOptions = useMemo[(][\s\S]*?imageRendersPreview,/);
    expect(markdownBodySource).not.toContain("selectable === true && Platform.OS === 'android'");
    expect(markdownBodySource).toContain('groupMobileMarkdownSelectableBlocks(blocks, textRunGroupingOptions)');
    expect(markdownBodySource).toContain('testID="message.markdownTextRun"');
    expect(markdownBodySource).toContain("lineHeight: layout.markdownBodyGap");
    expect(markdownBodySource).toContain('!block.textRunContinuation');
    expect(markdownBodySource).toContain('isTextRunContinuationGroup(group)');
    expect(markdownBodySource).toContain('height: layout.markdownBodyGap');
    expect(markdownBodySource).not.toContain('{ gap: layout.markdownBodyGap }');
    expect(source).toContain('mobileMarkdownImageAltChipText(inline.alt)');
    expect(markdownBodySource).toContain('selectable={inlinesSelectable(cell)}');
    expect(markdownBodySource).toContain('selectable={selectable === true}');

    expect(source).not.toContain('estimateSelectableUserBubbleWidth');

    expect(source).not.toContain('scrollEnabled={!textSelectionActive}');

    expect(flowSource).toContain('id: "message.markdownBody"');
    expect(flowSource).toContain('text: "^Copy$"');
    expect(flowSource).toMatch(/- tapOn:\r?\n    text: "\^Copy\$"/);
    expect(flowSource).not.toContain('message.textSelectionModal');
    expect(flowSource).not.toContain('message.selectableMarkdownBody');
  });
});
