// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { useTranslation } from 'react-i18next';
import { isFirstHistoryDetailLoad } from '@cindy/maker-shared/message-window';
import { pickLiveWorkPreview, projectWorkTimeline } from '@cindy/maker-shared/work-activity-projection';
import { i18n } from '@/i18n';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import { useFoldableExpandedState, __test_internals } from '@/session/expandedBlockMemory';
import { ProcessDisclosureViewport, useProcessDisclosureViewport } from '@/session/useProcessDisclosureViewport';
import { TeammateProcess } from '@/session/TeammateProcess';
import { commandStepImages, latestWorkFoldImages } from '@cindy/maker-shared/tool-process-media';
import { userImageTileHeight } from '@cindy/maker-shared/user-image-strip';
import { workStepStatusKey } from '@/session/WorkTimeline';
import { buildMessageContentLayout } from '@/session/messageContentLayout';
import { buildMessageHierarchyLayout } from '@/session/messageHierarchyLayout';
import { summarizeWorkGroupPresentation } from '@/session/messagePresentation';
import {
  collectDeferredRunningMobileToolLines,
  mobileWorkActivityKey,
  mobileWorkFoldCounts,
  mobileWorkFoldRhythm,
  projectLiveMobileWorkActivities,
  projectMobileWorkActivities,
  projectRunningMobileToolActivities,
} from '@/session/workActivityProjection';
import { iconSize, iconStroke, lightColors, spacing } from '@/theme/tokens';
import { executeRenderer, rendererFunction, rendererSource } from './fixtures/messageRendererComponents';

function NativeView({ children, testID, onPress, disabled, onLayout, style }: any) {
  const flatten = (value: any): Record<string, unknown> => Array.isArray(value)
    ? Object.assign({}, ...value.map(flatten))
    : value && typeof value === 'object' ? value : {};
  const flattened = flatten(style);
  const resolvedStyle = typeof style === 'function' ? flatten(style({ pressed: false })) : flattened;
  const ref = onLayout ? () => onLayout({ nativeEvent: { layout: { width: 320, height: 44 } } }) : undefined;
  return React.createElement(onPress ? 'button' : 'div', {
    'data-testid': testID,
    onClick: onPress,
    disabled,
    ref,
    style: Object.keys(resolvedStyle).length > 0 ? resolvedStyle : undefined,
  }, children);
}

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => true,
    addEventListener: () => ({ remove() {} }),
  },
  Easing: { linear: (v: number) => v, bezier: () => (v: number) => v, out: (fn: (v: number) => number) => fn, quad: (v: number) => v * v },
  Animated: {
    View: (props: any) => NativeView(props),
    Value: class {
      setValue() {}
      interpolate({ outputRange }: any) {
        return outputRange[0];
      }
    },
    timing: () => ({ start: (done?: (result: { finished: boolean }) => void) => done?.({ finished: true }), stop() {} }),
  },
  View: (props: any) => NativeView(props),
  Pressable: (props: any) => NativeView(props),
  StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => style },
}));

vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'),
  useTheme: () => ({ colors: lightColors }),
  useThemedStyles: () => ({}),
}));

vi.mock('@/components/AppText', () => ({ Text: (props: any) => NativeView(props) }));
vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  ChevronRight: () => null,
  Layers: () => null,
  Sparkles: () => null,
  Terminal: () => null,
}));

function bodyStatement(name: string, functionName: string) {
  const statement = rendererFunction(functionName).body!.statements.find((candidate) => (
    ts.isVariableStatement(candidate) && candidate.declarationList.declarations.some((declaration) => (
      ts.isIdentifier(declaration.name) && declaration.name.text === name
    ))
  ));
  if (!statement) throw new Error(`Statement not found: ${functionName}.${name}`);
  return statement;
}

const TurnTopAnchorReleaseContext = React.createContext<((expanding: boolean | null, disclosureKey: string) => void) | null>(null);
const leaf = () => null;
const releaseTurnTopAnchorCode = bodyStatement('releaseTurnTopAnchor', 'MessageRenderer').getText(rendererSource);

const {
  WorkGroupCard,
  ExpandedWorkThinkingRow,
  FoldablePanel,
  createReleaseTurnTopAnchor,
} = executeRenderer<{
  WorkGroupCard: React.ComponentType<any>;
  ExpandedWorkThinkingRow: React.ComponentType<any>;
  FoldablePanel: React.ComponentType<any>;
  createReleaseTurnTopAnchor: (
    anchoredTurnTopKeyRef: { current: string | null },
    anchoredTurnTopTargetIndexRef: { current: number | null },
    disclosureResizePendingRef?: { current: Map<string, { row: string; step: 'opening' | 'open' | 'closed' }> },
  ) => (expanding?: boolean | null, disclosureKey?: string) => void;
}>(
  [
    ['collectMobileFoldImages', 'WorkGroupCard', 'WorkLineRow', 'ExpandedWorkThinkingRow', 'FoldablePanel']
      .map((name) => rendererFunction(name).getText(rendererSource))
      .join('\n'),
    'function createReleaseTurnTopAnchor(anchoredTurnTopKeyRef, anchoredTurnTopTargetIndexRef, disclosureResizePendingRef = { current: new Map() }, disclosureViewportRef = { current: null }) {',
    releaseTurnTopAnchorCode,
    '  return releaseTurnTopAnchor;',
    '}',
    'return { WorkGroupCard, ExpandedWorkThinkingRow, FoldablePanel, createReleaseTurnTopAnchor };',
  ].join('\n'),
  {
    listDataRef: { current: [] },
    listRef: { current: null },
    useState: React.useState,
    useId: React.useId,
    useRef: React.useRef,
    useEffect: React.useEffect,
    useLayoutEffect: React.useLayoutEffect,
    useMemo: React.useMemo,
    useCallback: React.useCallback,
    useContext: React.useContext,
    memo: React.memo,
    useRecyclingState: React.useState,
    useRowStateHook: () => React.useState,
    useTranslation,
    useFoldableExpandedState,
    useTheme: () => ({ colors: lightColors }),
    useThemedStyles: () => ({}),
    makeStyles: leaf,
    stylesStatic: {},
    i18n,
    Platform: { OS: 'android' },
    StyleSheet: { flatten: (style: unknown) => style },
    useWindowDimensions: () => ({ fontScale: 1 }),
    View: NativeView,
    Text: NativeView,
    Pressable: NativeView,
    ScrollView: NativeView,
    MarkdownSelectableText: NativeView,
    MarkdownBody: ({ text }: { text: string }) => React.createElement('div', { 'data-testid': 'message.markdownBody' }, text),
    FoldableHeaderButton: ({ children, testID, onPress, expanded }: any) => React.createElement(
      'button',
      { 'data-testid': testID, onClick: onPress, 'aria-expanded': expanded },
      children,
    ),
    FoldBodyReveal: NativeView,
    playHaptic: vi.fn(),
    iconSize,
    iconStroke,
    FOLDABLE_HEADER_HIT_SLOP: { bottom: 10, left: 4, right: 4, top: 10 },
    ChevronDown: leaf,
    ChevronRight: leaf,
    Layers: leaf,
    Sparkles: leaf,
    CompactActivityIndicator: leaf,
    isFirstHistoryDetailLoad,
    WorkGroupElapsed: leaf,
    PluginInvocationHeader: leaf,
    WorkRhythmBar: leaf,
    WorkOverviewLine: leaf,
    WorkToolActivityRow: leaf,
    WorkStepText: NativeView,
    WorkTimelineHeading: NativeView,
    WorkTimelineTrack: leaf,
    workStepLayout: { header: {}, label: {} },
    workStepStatusKey,
    ThinkingInlineText: ({ content }: { content: string }) => content,
    Rail: NativeView,
    RenderItemView: leaf,
    CompanionChatContext: React.createContext({ active: false }),
    SelectionQuoteContext: React.createContext(null),
    MarkdownLinkActivationContext: React.createContext(null),
    ProcessDisclosureViewport,
    TurnTopAnchorReleaseContext,
    summarizeWorkGroupPresentation,
    mobilePresentationLocalizer,
    buildMessageHierarchyLayout,
    buildMessageContentLayout,
    projectWorkTimeline,
    pickLiveWorkPreview,
    mobileWorkActivityKey,
    mobileWorkFoldCounts,
    mobileWorkFoldRhythm,
    projectMobileWorkActivities,
    projectLiveMobileWorkActivities,
    projectRunningMobileToolActivities,
    collectDeferredRunningMobileToolLines,
    commandStepImages,
    latestWorkFoldImages,
    userImageTileHeight,
  },
);

describe('mobile disclosure controls and turn-top anchor decoupling', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    __test_internals.reset();
    await i18n.changeLanguage('en');
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    if (root) act(() => root.unmount());
  });

  function mountViewport(
    renderChild: () => React.ReactNode,
    initialAnchor: { key: string | null; targetIndex: number | null } = { key: null, targetIndex: null },
  ) {
    const anchoredTurnTopKeyRef = { current: initialAnchor.key };
    const anchoredTurnTopTargetIndexRef = { current: initialAnchor.targetIndex };
    const nearBottomRef = { current: initialAnchor.key === null };
    const inspectSpy = vi.fn();
    const releaseSpy = vi.fn();
    const disclosureResizePendingRef = { current: new Map<string, { row: string; step: 'opening' | 'open' | 'closed' }>() };
    const state = {
      processLeadingSpace: null as number | null,
      alignItemsAtEnd: true,
      isAwayFromBottom: initialAnchor.key !== null,
    };

    function ViewportHarness() {
      const [processLeadingSpace, setProcessLeadingSpace] = React.useState<number | null>(null);
      const [isAwayFromBottom, setIsAwayFromBottom] = React.useState(initialAnchor.key !== null);
      const processViewport = useProcessDisclosureViewport(
        () => ({ offsetY: 0, contentHeight: 460, viewportHeight: 800 }),
        () => {
          setProcessLeadingSpace((previous) => previous ?? spacing.lg);
          nearBottomRef.current = false;
          anchoredTurnTopKeyRef.current = null;
          setIsAwayFromBottom(true);
        },
        () => setProcessLeadingSpace(null),
      );
      const trackedInspect = React.useCallback((shrinkingBy: number) => {
        inspectSpy(shrinkingBy);
        processViewport.inspect(shrinkingBy);
      }, [processViewport.inspect]);
      const releaseTurnTopAnchor = createReleaseTurnTopAnchor(
        anchoredTurnTopKeyRef,
        anchoredTurnTopTargetIndexRef,
        disclosureResizePendingRef,
      );
      const trackedRelease = React.useCallback((expanding: boolean | null, disclosureKey: string) => {
        releaseSpy(expanding, disclosureKey);
        releaseTurnTopAnchor(expanding, disclosureKey);
      }, [releaseTurnTopAnchor]);
      state.processLeadingSpace = processLeadingSpace;
      state.alignItemsAtEnd = processLeadingSpace === null;
      state.isAwayFromBottom = isAwayFromBottom;
      return React.createElement(
        ProcessDisclosureViewport.Provider,
        { value: trackedInspect },
        React.createElement(
          TurnTopAnchorReleaseContext.Provider,
          { value: trackedRelease },
          renderChild(),
        ),
      );
    }

    act(() => root.render(React.createElement(ViewportHarness)));
    return { anchoredTurnTopKeyRef, anchoredTurnTopTargetIndexRef, nearBottomRef, inspectSpy, releaseSpy, disclosureResizePendingRef, state };
  }

  it('keeps short-session alignment and bottom state intact for WorkGroupCard, ExpandedWorkThinkingRow, and FoldablePanel', () => {
    const onExpandSummary = vi.fn();
    const workItem = {
      type: 'work_group',
      key: 'wg-short',
      isStreaming: true,
      children: [{
        type: 'thinking',
        key: 'th-1',
        message: { role: 'thinking', kind: 'thinking', body: 'Line 1\nLine 2', source: {} },
      }],
    };
    const thinkingItem = {
      type: 'thinking',
      key: 'th-row',
      message: { role: 'thinking', kind: 'thinking', body: 'Thinking line 1\nThinking line 2', source: {} },
    };

    const h = mountViewport(() => React.createElement(
      React.Fragment,
      null,
      React.createElement(WorkGroupCard, {
        item: workItem,
        actions: { screenWidth: 402 },
        onExpandSummary,
      }),
      React.createElement(ExpandedWorkThinkingRow, { item: thinkingItem }),
      React.createElement(
        FoldablePanel,
        {
          blockId: 'fold-short',
          title: 'Details',
          layout: buildMessageHierarchyLayout({ screenWidth: 402, summaryCount: 1 }),
          testID: 'message.foldToggle',
        },
        React.createElement('span', null, 'Body'),
      ),
    ));

    const previewButton = host.querySelector<HTMLButtonElement>('[data-testid="message.workPreviewLine"]');
    const fallbackPreviewButton = previewButton ?? Array.from(host.querySelectorAll('button')).find((button) => (
      button.getAttribute('data-testid') !== 'message.workThinkingToggle'
      && button.getAttribute('data-testid') !== 'message.foldToggle'
    ));
    expect(fallbackPreviewButton).toBeDefined();
    act(() => fallbackPreviewButton!.click());
    expect(onExpandSummary).toHaveBeenCalledTimes(1);

    const thinkingButton = host.querySelector<HTMLButtonElement>('[data-testid="message.workThinkingToggle"]')!;
    act(() => thinkingButton.click());
    act(() => thinkingButton.click());

    const foldButton = host.querySelector<HTMLButtonElement>('[data-testid="message.foldToggle"]')!;
    act(() => foldButton.click());
    act(() => foldButton.click());
    const keys = h.releaseSpy.mock.calls.filter(([expanding]) => expanding !== null).map(([, key]) => key);
    expect(keys.every(key => typeof key === 'string' && key.length > 0)).toBe(true);
    expect(new Set(keys).size).toBe(3);

    expect(h.inspectSpy).not.toHaveBeenCalled();
    expect(h.state.processLeadingSpace).toBeNull();
    expect(h.state.alignItemsAtEnd).toBe(true);
    expect(h.state.isAwayFromBottom).toBe(false);
    expect(h.nearBottomRef.current).toBe(true);
  });

  it('releases active turn-top anchor from all 3 ordinary disclosure controls without suspending ProcessDisclosureViewport', () => {
    const controls = [
      {
        name: 'WorkGroupCard',
        render: () => React.createElement(WorkGroupCard, {
          item: {
            type: 'work_group',
            key: 'wg-anchored',
            isStreaming: true,
            children: [{
              type: 'thinking',
              key: 'th-a',
              message: { role: 'thinking', kind: 'thinking', body: 'Step 1\nStep 2', source: {} },
            }],
          },
          actions: { screenWidth: 402 },
          onExpandSummary: vi.fn(),
        }),
        click: () => host.querySelector<HTMLButtonElement>('button')!.click(),
      },
      {
        name: 'ExpandedWorkThinkingRow',
        render: () => React.createElement(ExpandedWorkThinkingRow, {
          item: {
            type: 'thinking',
            key: 'th-anchored',
            message: { role: 'thinking', kind: 'thinking', body: 'First line\nSecond line', source: {} },
          },
        }),
        click: () => host.querySelector<HTMLButtonElement>('[data-testid="message.workThinkingToggle"]')!.click(),
      },
      {
        name: 'FoldablePanel',
        render: () => React.createElement(
          FoldablePanel,
          {
            blockId: 'fold-anchored',
            title: 'Details',
            layout: buildMessageHierarchyLayout({ screenWidth: 402, summaryCount: 1 }),
            testID: 'message.foldToggle',
          },
          React.createElement('span', null, 'Body'),
        ),
        click: () => host.querySelector<HTMLButtonElement>('[data-testid="message.foldToggle"]')!.click(),
      },
    ];

    for (const control of controls) {
      const h = mountViewport(control.render, { key: 'a1', targetIndex: 0 });
      expect(h.anchoredTurnTopKeyRef.current).toBe('a1');
      expect(h.anchoredTurnTopTargetIndexRef.current).toBe(0);

      act(() => control.click());

      expect(h.anchoredTurnTopKeyRef.current).toBeNull();
      expect(h.anchoredTurnTopTargetIndexRef.current).toBeNull();
      expect(h.inspectSpy).not.toHaveBeenCalled();
      expect(h.state.processLeadingSpace).toBeNull();
      expect(h.state.alignItemsAtEnd).toBe(true);
    }
  });

  it('keeps expansion owned by the parent summary after its live preview unmounts', () => {
    const parentKey = 'work-summary-parent';
    const childKey = 'work-child';
    const h = mountViewport(() => React.createElement(WorkGroupCard, {
      item: {
        type: 'work_group', key: parentKey, isStreaming: true, openTail: 1,
        children: [{
          type: 'work_group', key: childKey, isStreaming: true, children: [],
          deferred: { lines: [{ kind: 'thinking', key: 'line-child', text: 'Live detail' }] },
        }],
      },
      actions: { screenWidth: 402 },
    }));
    const preview = host.querySelector<HTMLButtonElement>('[data-testid="message.workLine"]')!;
    expect(preview).not.toBeNull();
    act(() => preview.click());
    expect(h.releaseSpy).toHaveBeenCalledWith(null, `work-group:${childKey}`);
    expect(h.disclosureResizePendingRef.current.get(`work-group:${parentKey}`)?.step).toBe('opening');
    expect(h.disclosureResizePendingRef.current.has(`work-group:${childKey}`)).toBe(false);
    expect(host.querySelector('[data-testid="message.workLine"]')).toBeNull();
    const header = host.querySelector<HTMLButtonElement>('[data-testid="message.workGroupToggle"]')!;
    act(() => header.click());
    expect(h.disclosureResizePendingRef.current.get(`work-group:${parentKey}`)?.step).toBe('closed');
  });

  it('preserves ProcessDisclosureViewport invocation for TeammateProcess', () => {
    const h = mountViewport(() => (
      <TeammateProcess id="tp-1" title="Working">
        <span>Step</span>
      </TeammateProcess>
    ));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="message.teammateProcess"]')!;
    act(() => button.click());

    expect(h.inspectSpy).toHaveBeenCalledTimes(1);
    expect(h.state.processLeadingSpace).toBe(spacing.lg);
    expect(h.state.alignItemsAtEnd).toBe(false);
    expect(h.state.isAwayFromBottom).toBe(true);
  });

  it('re-expands a folded WorkGroupCard on repeated focus after focus clears and the user collapses it', () => {
    let setFocusKey!: React.Dispatch<React.SetStateAction<string | null>>;
    function FocusHarness() {
      const [focusKey, setKey] = React.useState<string | null>('jump:1:msg-a');
      setFocusKey = setKey;
      return React.createElement(WorkGroupCard, {
        item: {
          type: 'work_group',
          key: 'wg-refocus',
          isStreaming: false,
          children: [{
            type: 'thinking',
            key: 'th-refocus',
            message: { role: 'thinking', kind: 'thinking', body: 'Investigated issue', source: {} },
          }],
        },
        actions: { screenWidth: 402 },
        focusExpandKey: focusKey,
      });
    }

    mountViewport(() => React.createElement(FocusHarness));
    const toggle = () => host.querySelector<HTMLButtonElement>('[data-testid="message.workGroupToggle"]')!;
    expect(toggle().getAttribute('aria-expanded')).toBe('true');

    act(() => toggle().click());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');

    act(() => setFocusKey(null));
    expect(toggle().getAttribute('aria-expanded')).toBe('false');

    act(() => setFocusKey('jump:1:msg-a'));
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
  });
});
