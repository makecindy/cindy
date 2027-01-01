import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const readTextLf = (...args: Parameters<typeof readFileSync>): string =>
  String(readFileSync(...args)).replace(/\r\n/g, '\n');

describe('mobile session header desktop-first surface', () => {
  it('preserves title status in the iOS branch, not only in the legacy header', () => {
    const source = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    const start = source.indexOf('nativeHeader ? <SessionHeaderNativeTitle');
    const nativeBranch = source.slice(start, source.indexOf('/> : (', start));
    expect(start).toBeGreaterThan(-1);
    for (const prop of ['syncing={syncing}', 'syncingImmediately={syncingImmediately}',
      'automation={automation}', 'notice={notice}']) {
      expect(nativeBranch).toContain(prop);
    }
    expect(nativeBranch).not.toContain('pinned=');
    const native = readTextLf(resolve(process.cwd(), 'src/session/SessionHeaderNativeControls.ios.tsx'), 'utf8');
    expect(native).toContain('<QuietSyncIndicator active={syncing} immediate={syncingImmediately} />');
    expect(native).not.toContain('<Pin');
    expect(native).toContain('testID="session.headerAutomation"');
    expect(native).toContain('testID="session.headerNotice"');
    expect(native).toContain('flexShrink: 1');
  });

  it('releases the new-session handoff heavy topic when the session screen unmounts', () => {
    const source = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    const layout = readTextLf(resolve(process.cwd(), 'src/session/SessionTaskLayout.tsx'), 'utf8');
    const gate = readTextLf(resolve(process.cwd(), 'src/session/CindyMakeSessionGate.tsx'), 'utf8');

    expect(source).toContain('<SessionTaskLayout>');
    expect(layout).toMatch(/<CindyMakeSessionGate\b[^>]*\bownsSessionSubscription[\s>]/);
    expect(gate).toContain('useEffect(() => () => {');
    expect(gate).toContain('if (!ownsSessionSubscription || !deviceId || !sessionId) return;');
    expect(gate).toMatch(
      /unsubscribe\(`session:\$\{sessionId\}`, deviceId, \['sessions', `session:\$\{sessionId\}`\]\)/,
    );
  });

  it('keeps queue state as an icon attention signal instead of extra mobile-only counters', () => {
    const source = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');

    expect(source).not.toContain('sessionHeaderActionBadge');
    expect(source).not.toContain('sessionHeaderIconBadge');
    expect(source).not.toContain('sessionHeaderIconBadgeText');
    expect(source).not.toContain('badge={');
    expect(source).not.toContain("if (queueCount > 0) return `队列 ${queueCount}`;");
    expect(source).toContain('if (!session) return null;');
    expect(source).toContain('const canShowSyncingIndicator = localNetworkStatus !== \'unavailable\' && !showConnectionBanner && !showCachedHistoryNotice');
    expect(source).toContain('<QuietSyncIndicator active={syncing} immediate={syncingImmediately} />');
    expect(source).not.toContain("if (syncing) return i18n.t('session.screen.syncing');");
    expect(source).toContain("if (queuePaused) return i18n.t('session.screen.queuePausedNotice');\n  return null;");
    expect(source).toContain('attention ? (');
  });

  it('keeps the visible header chrome compact while preserving full settings access', () => {
    const source = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');

    expect(source).toContain('const goBackOneLevel = useGuardedBack();');
    expect(source).toContain('const returnsToTaskList = sessionReturnsToTaskList(');
    expect(source).toContain('const goBackToHome = returnsToTaskList ? backToTaskList : goBackOneLevel;');
    expect(source).toContain("import { useGuardedBack } from '@/utils/useGuardedBack';");
    expect(source).toContain('onBack={sessionListDrawerOverlayMounted ? closeSessionListDrawer : deferredGoBackToHome}');
    expect(source).toContain('<Icon color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />');
    expect(source).toContain('testID="session.controlsToggle"');
    expect(source).toContain('const insets = adaptiveWindow.insets;');
    expect(source).toContain('<View style={styles.safeArea} testID="session.screen">');
    expect(source).not.toContain('<SafeAreaView style={styles.safeArea} testID="session.screen">');
    expect(source).not.toContain("import { BlurView } from 'expo-blur';");
    expect(source).toContain("import { BlurBackdrop, FLOATING_CHROME_BLUR_INTENSITY } from '@/session/BlurBackdrop';");
    expect(source).not.toContain('<TranslucentBackdrop />');
    expect(source).not.toContain('colors.chatHeaderSurface');
    expect(source).toContain('safeArea: { flex: 1, backgroundColor: colors.surface }');
    const chromeStyle = source.slice(source.indexOf('  sessionChrome: {'), source.indexOf('  sessionChromeContent: {'));
    expect(chromeStyle).toContain("backgroundColor: 'transparent'");
    expect(source).toContain('<BlurBackdrop intensity={50} overlayColor={colors.surfaceTranslucent} />');
    expect(source).toContain('<SessionChromeLayer');
    expect(source).toContain("topInset={Platform.OS === 'android' ? 0 : messageListTopOverlayHeight}");
    expect(source).toContain("const androidFrostedComposer = Platform.OS === 'android' && !companionChat;");
    expect(source).toContain('bottomInset={androidFrostedComposer ? 0 : bottomOverlayHeight}');
    expect(source).toContain('height={keyboardAreaHeight ?? windowDimensions.height}');
    expect(source).toContain('<View onLayout={handleKeyboardAreaLayout} pointerEvents="none" style={StyleSheet.absoluteFill} />');
    expect(source).toContain('testID="session.composerFrost"');
    expect(source).toContain('<View ref={topOverlayRef} onLayout={handleTopOverlayLayout} pointerEvents="box-none" style={styles.sessionChrome} testID="session.chrome">');
    const topChromeLayer = source.slice(source.indexOf('<SessionChromeLayer'), source.indexOf('<View ref={topOverlayRef}'));
    expect(topChromeLayer).toContain('height={topChromeHeight}');
    expect(source).toContain("aboveSystemBar={Platform.OS === 'ios'}");
    expect(source).not.toContain('systemBarHidden');
    expect(chromeStyle).toContain("position: 'absolute'");
    expect(chromeStyle).toContain("overflow: Platform.OS === 'ios' ? 'visible' : 'hidden'");
    expect(source).toContain('sessionChromeContent: {');
    expect(source).not.toContain("colors.glassTint");
    expect(source).not.toContain("colors.glassHighlight");
    expect(source).toContain("sessionHeaderBar: {\n    alignItems: 'center',\n    backgroundColor: 'transparent'");
    expect(source).toContain("borderBottomColor: colors.chatHeaderDivider");
    expect(source).toContain('minHeight: 50');
    expect(source).toContain("import { ScreenBackButton } from '@/components/MobilePrimitives';");
    expect(source).toContain('<ScreenBackButton');
    expect(source).toContain('testID="session.backButton"');
    expect(source).toContain("sessionHeaderBackButton: {\n    flexShrink: 0,\n  }");
    expect(source).toContain("sessionHeaderIconButton: {\n    alignItems: 'center',\n    borderRadius: radius.pill,\n    height: 38,");
    expect(source).toContain('fontWeight: fontWeight.medium');
    expect(source).not.toContain('size={20} strokeWidth={2}');
    expect(source).not.toContain('minHeight: 54');
  });

  it('keeps narrow navigation back-only and the persistent Home column', () => {
    const source = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8')
      + readTextLf(resolve(process.cwd(), 'src/session/useConversationTaskDrawer.ts'), 'utf8');
    const layout = readTextLf(resolve(process.cwd(), 'src/session/SessionTaskLayout.tsx'), 'utf8');

    expect(source).toContain('onOpenSessionList={!paneLayout.persistent && wideSessionNav.enabled ? openSessionListDrawer : undefined}');
    expect(source).toContain('setSessionListDrawerOverlayMounted(true);');
    expect(source).toContain('setSessionListDrawerOpen(true);');
    expect(source).toContain('session.sessionListButton');
    expect(source).toContain("import { buildWideSessionNavLayout } from '@/session/wideSessionNav';");
    expect(source).toContain("import { useConversationTaskDrawer } from '@/session/useConversationTaskDrawer';");
    expect(source).toContain('switchDrawerSessionInPlace,');
    expect(source).toContain("from '@/session/sessionDrawerNavigation';");
    expect(source).toContain('iosPad: Platform.OS === \'ios\' && Platform.isPad,');
    expect(source).toContain('platform: Platform.OS,');
    expect(source).toContain('{systemBack || listOnly ? null : nativeHeader ? (');
    expect(source).toContain('onBack={sessionListDrawerOverlayMounted ? closeSessionListDrawer : deferredGoBackToHome}');
    expect(source).toContain('const handleDrawerSelectSession = useCallback((item: RemoteSessionListItem) => {');
    const drawerSelectionStart = source.indexOf('const handleDrawerSelectSession = useCallback');
    const drawerSelectionEnd = source.indexOf('const guardedPush = useGuardedPush();', drawerSelectionStart);
    expect(drawerSelectionStart).toBeGreaterThan(-1);
    expect(drawerSelectionEnd).toBeGreaterThan(drawerSelectionStart);
    const drawerSelectionSource = source.slice(drawerSelectionStart, drawerSelectionEnd);
    expect(drawerSelectionSource).toContain('switchDrawerSessionInPlace(navigation, destination);');
    expect(drawerSelectionSource).not.toContain('router.replace');
    expect(drawerSelectionSource).not.toContain("pathname: '/sessions/[sessionId]'");
    expect(source).toContain('const pendingDrawerNavigationRef = useRef<(() => void) | null>(null);');
    expect(source).toContain('const sessionListDrawerClosingRef = useRef(false);');
    expect(source).toContain('const [sessionListDrawerOverlayMounted, setSessionListDrawerOverlayMounted] = useState(false);');
    expect(source).toContain('const queueDrawerNavigation = useCallback((action: () => boolean | void) => {');
    expect(source).toContain('const closeSessionListDrawer = useCallback(() => {\n    if (!sessionListDrawerOverlayMounted) return;\n    if (sessionListDrawerClosingRef.current) return;\n    sessionListDrawerClosingRef.current = true;');
    expect(source).toContain('onClosed={handleSessionListDrawerClosed}');
    expect(source).toContain('const action = pendingDrawerNavigationRef.current;\n    sessionListDrawerClosingRef.current = false;\n    setSessionListDrawerOpen(false);\n    setSessionListDrawerOverlayMounted(false);');
    expect(source).toContain('pendingDrawerNavigationRef.current = null;\n    action();');
    expect(source).toContain(
      'queueDrawerNavigation(() => {\n      beforeSessionSwitchRef.current?.();\n      switchDrawerSessionInPlace(navigation, destination);',
    );
    expect(source).toMatch(/queueDrawerNavigation\(\(\) => \{\s+guardedPush\(\{ pathname: '\/sessions\/new'/);
    expect(source).not.toContain('handleDrawerGoHome');
    expect(source).toContain('if (!enabled && sessionListDrawerOverlayMounted) closeSessionListDrawer();');
    expect(source).toContain("if (Platform.OS !== 'android' || !sessionListDrawerOverlayMounted || sessionListDrawerOpen) return;");
    expect(source).toContain("BackHandler.addEventListener('hardwareBackPress', () => true)");
    expect(source).toContain('}, [sessionListDrawerOpen, sessionListDrawerOverlayMounted]);');
    expect(source).toContain('accessibilityElementsHidden={sessionListDrawerOverlayMounted}');
    expect(source).toContain("importantForAccessibility={sessionListDrawerOverlayMounted ? 'no-hide-descendants' : 'auto'}");
    expect(layout).toContain('persistent={paneLayout.persistent}');
    expect(source).toContain('{!paneLayout.persistent || sessionListDrawerOverlayMounted ? (');
    expect(source).toContain('if (enabled) sessionListDrawerWidthRef.current = width;');
    expect(layout).toContain('width={paneLayout.sidebarWidth}');
    expect(source).toContain('width={sessionListDrawerWidthRef.current}');
    expect(source).toContain("navigation.setOptions({ animation: 'none' });");
    expect(source).toContain("if (Platform.OS !== 'ios') { queueDrawerNavigation(goHomeFromDrawer); return; }");
    expect(source).toContain('const backToTaskList = useTaskListBack();');
    expect(source).toContain('const goHomeFromDrawer = backToTaskList;');
    expect(source).toContain('if (!sessionListDrawerOpenCommittedRef.current) {');
    expect(source).toContain(
      "Alert.alert(t('devices.list.error.sessionDeviceNotFound'));\n      return;\n    }\n    const switchSession = () => queueDrawerNavigation(() => {",
    );
  });

  it('keeps a local upload draft or clears transient attachments before switching session params', () => {
    const source = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    const boundaryStart = source.indexOf('discardSessionComposerAttachmentStateRef.current = () => {');
    const boundaryEnd = source.indexOf('useEffect(() => () => {\n    discardSessionComposerAttachmentStateRef.current();', boundaryStart);
    expect(boundaryStart).toBeGreaterThan(-1);
    expect(boundaryEnd).toBeGreaterThan(boundaryStart);
    const boundary = source.slice(boundaryStart, boundaryEnd);

    expect(boundary).toContain('const currentAttachments = [...attachmentsRef.current];');
    expect(boundary).toContain('for (const attachment of currentAttachments)');
    expect(boundary).toContain('for (const attachment of editing?.stashedAttachments ?? [])');
    expect(boundary).toContain('attachmentsRef.current = [];');
    expect(boundary).toContain('setAttachments([]);');
    expect(boundary).toContain('setAttachmentPreviews({});');
    expect(boundary).toContain('setMediaAssetAttachments({});');
    expect(boundary).toContain('attachmentsRef.current = [];');
    expect(boundary).toContain('setComposerPreviewAttachmentId(null);');
    expect(boundary).toContain('composerAnnotationsRef.current?.forgetAllAttachments();');
    expect(boundary).toContain('discardMobileUploadedAttachment(attachment');
    expect(boundary).toContain('const deferQueueEditAttachments = !!editing;');
    expect(boundary).toContain('queueEditScopeExitAttachmentsRef.current = {');
    expect(boundary).toContain('if (!deferQueueEditAttachments) {');

    const drawerSelectionStart = source.indexOf('const handleDrawerSelectSession = useCallback');
    const drawerSelectionEnd = source.indexOf('const guardedPush = useGuardedPush();', drawerSelectionStart);
    expect(drawerSelectionStart).toBeGreaterThan(-1);
    expect(drawerSelectionEnd).toBeGreaterThan(drawerSelectionStart);
    const drawerSelection = source.slice(drawerSelectionStart, drawerSelectionEnd);
    const prepareAt = drawerSelection.indexOf('beforeSessionSwitchRef.current?.();');
    const switchAt = drawerSelection.indexOf('switchDrawerSessionInPlace(navigation, destination);');
    expect(prepareAt).toBeGreaterThan(-1);
    expect(switchAt).toBeGreaterThan(prepareAt);
    const beforeSwitch = source.slice(boundaryEnd, source.indexOf('beforeSessionSwitchRef.current = discard;', boundaryEnd));
    expect(beforeSwitch).toContain('cancelPendingAttachmentCreation(sessionId, deviceId);');
    const retainAt = beforeSwitch.indexOf('if (!canKeepUploadDraft())');
    const invalidateAt = beforeSwitch.indexOf('discardAllPendingUploadsForScopeChange();');
    expect(retainAt).toBeGreaterThan(-1);
    expect(invalidateAt).toBeGreaterThan(retainAt);
    expect(beforeSwitch.lastIndexOf('discardSessionComposerAttachmentStateRef.current();')).toBeGreaterThan(invalidateAt);
    expect(source).toContain('draftOwner: !isScopedPeer(deviceId) ? outboxOwner : undefined');
    expect(source).toContain('!queueEditingRef.current && !messageEditingRef.current');
    expect(source).toContain('else uploadsBeforeHydration.current.add(attachment.id);');
    expect(source).toContain('if (uploadsBeforeHydration.current.has(attachment.id)) {');
    expect(source).toContain('syncedComposerDraft.syncUploadedAttachment(attachment, () => takeUploadedSource(attachment.id));');
    expect(source).toContain('getUploadedIncomingShareOrder,');
    expect(source).toContain('getAttachmentIncomingShareOrder(attachment.id)');
    expect(source.indexOf('attachmentsRef.current = remainingAttachments;')).toBeLessThan(
      source.indexOf('applyComposerDocument(documentAfterOptimisticClear);'),
    );
    expect(source).toContain('updateLocalComposerDraftAttachments(deviceId, sessionId, (current) =>');

    expect(source).toMatch(/<ResizableComposerInputRow\s+resize=\{composerResize\}\s+key=\{sessionId\}/);
    const draftScopeStart = source.indexOf('const activeComposerDraftScopeKey = composerDraftScopeKey(sessionId, routeDraft);');
    const draftScopeEnd = source.indexOf('const quotes = useSessionQuotes(sessionId);', draftScopeStart);
    const draftScope = source.slice(draftScopeStart, draftScopeEnd);
    expect(draftScopeStart).toBeGreaterThan(-1);
    expect(draftScopeEnd).toBeGreaterThan(draftScopeStart);
    expect(draftScope).toContain('if (composerDraftStateKey !== activeComposerDraftScopeKey) {');
    expect(draftScope).toContain('const nextScope = readImmediateComposerDraftScope(sessionId, routeDraft);');
    expect(draftScope).toContain('setComposerDraftSource(createComposerDraftSource(nextScope.document));');
    expect(draftScope).toContain('draftRef.current = nextDraft;');
    expect(draftScope).toContain('setComposerDraftHydrated(false);');
    expect(draftScope).toContain('appliedRouteDraftRef.current = null;');
    expect(draftScope).toContain('composerDocumentRef.current = nextScope.document;');
    expect(draftScope).toContain('draftRef.current = nextDraft;');

    const immediateScopeStart = source.indexOf('function readImmediateComposerDraftScope(');
    const immediateScopeEnd = source.indexOf('function composerDraftScopeKey(', immediateScopeStart);
    const immediateScope = source.slice(immediateScopeStart, immediateScopeEnd);
    expect(immediateScope).toContain('const useRouteDraft = !!routeDraft && storedDocument?.nodes.length === 0;');
    expect(immediateScope).toContain('(useRouteDraft ? routeDraft : readComposerDraftSync(sessionId)) || routeDraft');
    expect(immediateScope).toContain('readComposerDocumentDraftSync(sessionId);');
    expect(immediateScope).toContain('const quotes = getQuotes(sessionId);');
    expect(immediateScope).toContain('resolveOrderedQuoteDraft(sessionId, visibleText, quotes);');

    const hydrationStart = source.indexOf('useEffect(() => {\n    const key = activeComposerDraftScopeKey;');
    const hydrationEnd = source.indexOf('useEffect(() => {\n    if (!composerDraftHydrated', hydrationStart);
    const hydration = source.slice(hydrationStart, hydrationEnd);
    expect(hydration).toContain('const immediateScope = readImmediateComposerDraftScope(sessionId, routeDraft);');
    expect(hydration).toContain('if (cancelled || appliedRouteDraftRef.current !== key) return;');
    expect(hydration).toContain('if (visibleDocument !== immediateDocumentSnapshot');
    const queueCleanupStart = source.indexOf('useEffect(() => () => {\n    const editing = queueEditingRef.current;');
    const queueCleanupEnd = source.indexOf(
      'useEffect(() => {\n    if (canUseRemoteSessionControls)',
      queueCleanupStart,
    );
    expect(queueCleanupStart).toBeGreaterThan(-1);
    expect(queueCleanupEnd).toBeGreaterThan(queueCleanupStart);
    const queueCleanup = source.slice(queueCleanupStart, queueCleanupEnd);
    expect(queueCleanup).toContain('attachmentsRef.current = [];\n      setAttachments([]);');
    expect(queueCleanup).not.toContain('setAttachments([...editing.stashedAttachments])');
    expect(queueCleanup).toContain('const scopeExitSnapshot = queueEditScopeExitAttachmentsRef.current;');
    expect(queueCleanup).toContain('const discardQueueEditTransientAttachmentResources =\n        discardQueueEditTransientAttachmentResourcesRef.current;');
    expect(queueCleanup).toContain('discardQueueEditTransientAttachmentResources?.(editing, attachmentsSnapshot);');

    const scopedCleanupStart = source.indexOf('const discardQueueEditTransientAttachmentResources = useCallback');
    const scopedCleanupEnd = source.indexOf('const discardQueueEditTransientAttachments = useCallback', scopedCleanupStart);
    const scopedCleanup = source.slice(scopedCleanupStart, scopedCleanupEnd);
    expect(scopedCleanupStart).toBeGreaterThan(-1);
    expect(scopedCleanupEnd).toBeGreaterThan(scopedCleanupStart);
    expect(scopedCleanup).toContain('remoteSessionStore.getInputProjection(sessionId)');
    expect(scopedCleanup).toContain('discardMobileUploadedAttachment(attachment');
    expect(scopedCleanup).not.toContain('discardAllPendingUploads');
    expect(scopedCleanup).not.toContain('setAttachmentPreviews');
    expect(scopedCleanup).not.toContain('setMediaAssetAttachments');

    const localCleanupStart = scopedCleanupEnd;
    const localCleanupEnd = source.indexOf('useEffect(() => {\n    discardQueueEditTransientAttachmentResourcesRef.current', localCleanupStart);
    const localCleanup = source.slice(localCleanupStart, localCleanupEnd);
    expect(localCleanup).toContain('discardAllPendingUploads();');
    expect(localCleanup).toContain('discardQueueEditTransientAttachmentResources(editing, attachmentsAtExit);');
    expect(localCleanup).toContain('setAttachmentPreviews');
    expect(localCleanup).toContain('setMediaAssetAttachments');
  });

  it('keeps pending history access as a lightweight control without message counters', () => {
    const source = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    const start = source.indexOf('function MessageHistoryToggle');
    const end = source.indexOf('function readRouteParam', start);
    const toggleSource = source.slice(start, end);

    expect(toggleSource).toContain("expanded ? t('session.screen.collapseHistory') : t('session.screen.expandHistory')");
    expect(source).toContain('borderRadius: radius.pill');
    expect(toggleSource).not.toContain('messageCount');
    expect(toggleSource).not.toContain('历史消息已展开');
    expect(toggleSource).not.toContain('历史消息已折叠');
    expect(toggleSource).not.toContain('当前先处理上方请求');
    expect(toggleSource).not.toContain('条消息');
  });
});
