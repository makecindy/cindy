// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isFirstHistoryDetailLoad } from '@cindy/maker-shared/message-window';
import { pickLiveWorkPreview, projectWorkTimeline } from '@cindy/maker-shared/work-activity-projection';
import { formatToolRowText } from '@cindy/maker-shared/message-presentation';
import { backgroundBashResultIndicatesRunning } from '@cindy/maker-shared/agent-task';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { WorkStepText, WorkTimelineHeading, WorkTimelineTrack, workStepLayout, workStepStatusKey } from '@/session/WorkTimeline';
import { ToolActivityRow } from '@/session/ToolActivityRow';
import { useTranslation } from 'react-i18next';
import { commandStepImages, generatedImageStepImages, latestWorkFoldImages, readFailedImageDelivery, readToolProcessText, toolStepPreviewMedia } from '@cindy/maker-shared/tool-process-media';
import { userImageTileHeight } from '@cindy/maker-shared/user-image-strip';
import { formatCollabToolResultText } from '@cindy/maker-shared/tool-use-descriptor';
import { i18n } from '@/i18n';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import { mobileToolRowWording } from '@/i18n/toolWording';
import { useFoldableExpandedState, __test_internals } from '@/session/expandedBlockMemory';
import { summarizeToolRowPresentation, summarizeWorkGroupPresentation } from '@/session/messagePresentation';
import { collectDeferredRunningMobileToolLines, mobileWorkActivityKey, mobileWorkFoldCounts, mobileWorkFoldRhythm, projectLiveMobileWorkActivities, projectMobileWorkActivities, projectRunningMobileToolActivities } from '@/session/workActivityProjection';
import { buildMessageHierarchyLayout } from '@/session/messageHierarchyLayout';
import { buildMessageContentLayout } from '@/session/messageContentLayout';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import { buildMediaPayload, buildToolResultPayload, summarizeMessagePayloadPreview } from '@/session/messagePayload';
import type { RemoteMessage } from '@/session/types';
import { iconSize, iconStroke, lightColors } from '@/theme/tokens';
import { executeRenderer, rendererFunction, rendererSource } from './fixtures/messageRendererComponents';

function View({ children, testID, onPress, disabled, accessibilityValue, onLayout, style }: any) {
  const ref = onLayout && motion.layout !== false ? () => onLayout({ nativeEvent: { layout: { width: 120 } } }) : undefined;
  const flatten = (value: any): Record<string, unknown> => Array.isArray(value)
    ? Object.assign({}, ...value.map(flatten))
    : value && typeof value === 'object' ? value : {};
  const flattened = flatten(style);
  return React.createElement(onPress ? 'button' : 'div', { 'data-testid': testID, onClick: onPress, disabled,
    'aria-valuetext': accessibilityValue?.text, ref,
    style: Object.keys(flattened).length > 0 ? flattened : undefined }, children);
}
const motion = vi.hoisted(() => ({
  reduced: true, listeners: new Set<(reduced: boolean) => void>(),
  start: vi.fn(), stop: vi.fn(), land: vi.fn(),
  layout: true,
  check: vi.fn(() => null),
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => motion.reduced,
    addEventListener: (_event: string, listener: (reduced: boolean) => void) => {
      motion.listeners.add(listener);
      return { remove: () => motion.listeners.delete(listener) };
    },
  },
  Easing: { linear: (v: number) => v, bezier: () => (v: number) => v },
  Animated: {
    View: (props: any) => View(props),
    Value: class { setValue() {} interpolate({ outputRange }: any) { return outputRange[0]; } },
    timing: (_value: unknown, config: any) => ({
      config, start: (done?: (result: { finished: boolean }) => void) => { motion.land(config); done?.({ finished: true }); }, stop() {},
    }),
    loop: ({ config }: any) => ({ start: () => motion.start(config), stop: () => motion.stop(config.duration) }),
  },
  View: (props: any) => View(props), Pressable: (props: any) => View(props), StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'), useTheme: () => ({ colors: lightColors }),
  useThemedStyles: () => ({}),
}));
vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/components/AppText', () => ({ Text: (props: any) => View(props) }));
vi.mock('lucide-react-native', () => ({ Check: motion.check, ChevronDown: () => null, ChevronRight: () => null, CircleAlert: () => null, LoaderCircle: () => null }));
const leaf = () => null;
const child = vi.fn(({ item }: any) => React.createElement('span', null, item.key));
const mediaPreview = vi.fn(({ media, onOpen }: any) => React.createElement(
  'button', { 'data-testid': 'process-media', 'data-url': media.url, onClick: onOpen }, 'Open image',
));
const source = ['ToolActionRow', 'ToolResultPreview', 'WorkToolActivityRow', 'collectMobileFoldImages', 'WorkGroupCard', 'WorkLineRow', 'mediaLabel'].map(name => rendererFunction(name).getText(rendererSource)).join(String.fromCharCode(10));
const components = executeRenderer<Record<string, React.ComponentType<any>>>(source + '; return { ToolActionRow, WorkToolActivityRow, WorkGroupCard, WorkStepText };', {
  useState: React.useState, useRef: React.useRef, useEffect: React.useEffect, useLayoutEffect: React.useLayoutEffect, useMemo: React.useMemo,
  useCallback: React.useCallback, useContext: React.useContext, TurnTopAnchorReleaseContext: React.createContext(null), CompanionChatContext: React.createContext({ active: false }),
  GeneratedImagesShownOutsideContext: React.createContext(false), generatedImageStepImages,
  backgroundBashResultIndicatesRunning, parseMessageToolUse,
  useTranslation, useFoldableExpandedState, summarizeWorkGroupPresentation, summarizeToolRowPresentation, mobileToolRowWording,
  mobilePresentationLocalizer, buildMessageHierarchyLayout, buildMessageContentLayout,
  commandStepImages, latestWorkFoldImages, userImageTileHeight, readFailedImageDelivery, readToolProcessText, toolStepPreviewMedia, formatCollabToolResultText,
  buildMediaPayload, buildToolResultPayload, summarizeMessagePayloadPreview,
  TOOL_RESULT_PREVIEW_MAX_CHARS: 520, GeneratedImageRetry: leaf, MediaPreview: mediaPreview,
  ToolActivityRow, View, Text: View, Pressable: View, useTheme: () => ({ colors: lightColors }),
  useThemedStyles: () => ({}), makeStyles: leaf, iconSize, iconStroke,
  ChevronDown: leaf, ChevronRight: leaf, Layers: leaf, ToolRowStatusIcon: leaf,
  CompactActivityIndicator: () => React.createElement('progress'), isFirstHistoryDetailLoad, WorkGroupElapsed: leaf, PluginInvocationHeader: leaf,
  WorkRhythmBar: leaf, WorkOverviewLine: leaf,
  Rail: View, RenderItemView: child, ExpandedWorkThinkingRow: child,
  MessageContentOpenButton: View,
  projectWorkTimeline, pickLiveWorkPreview, mobileWorkActivityKey, mobileWorkFoldCounts, mobileWorkFoldRhythm, projectMobileWorkActivities, projectLiveMobileWorkActivities, projectRunningMobileToolActivities, collectDeferredRunningMobileToolLines,
  WorkStepText, WorkTimelineHeading, WorkTimelineTrack, workStepLayout, workStepStatusKey, formatToolRowText,
  ThinkingInlineText: ({ content }: { content: string }) => content,
  FoldablePanel: ({ children, collapsedBody, controlledExpanded, onControlledToggle, testID, heading }: any) =>
    React.createElement('div', null,
      React.createElement('button', { 'data-testid': testID, onClick: onControlledToggle }, heading ?? 'toggle'),
      controlledExpanded ? children : collapsedBody),
});
function mount(name: string, props: any) {
  const host = document.createElement('div'), root = createRoot(host);
  const update = (next: any) => act(() => root.render(React.createElement(components[name], next)));
  update(props);
  return { host, update, unmount: () => act(() => root.unmount()) };
}
function setReducedMotion(reduced: boolean) {
  act(() => {
    motion.reduced = reduced;
    motion.listeners.forEach(listener => listener(reduced));
  });
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __test_internals.reset(); child.mockClear(); mediaPreview.mockClear();
  setReducedMotion(true); motion.layout = true;
  motion.start.mockClear(); motion.stop.mockClear(); motion.land.mockClear();
  await i18n.changeLanguage('zh-CN');
});

it('keeps a live step on its motion tone before layout starts the beam', () => {
  setReducedMotion(false);
  motion.layout = false;
  const secondary = document.createElement('div'), primary = document.createElement('div');
  secondary.style.color = lightColors.textSecondary;
  primary.style.color = lightColors.textPrimary;
  const h = mount('WorkStepText', { live: true, style: { fontSize: 14 }, children: 'Reading' });
  try {
    const text = Array.from(h.host.querySelectorAll('div'))
      .find((element) => element.textContent === 'Reading' && element.children.length === 0)!;
    expect(getComputedStyle(text).color).toBe(getComputedStyle(secondary).color);
    expect(getComputedStyle(text).color).not.toBe(getComputedStyle(primary).color);
    expect(h.host.textContent).toBe('Reading');
  } finally { h.unmount(); }
});
const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
function decodedReadImageTool() {
  const base = { sessionId: 'image-task', toolUseId: 'read-image', agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z' };
  const rows: RemoteMessage[] = [
    { ...base, id: 'read', clientId: 'read', role: 'tool_use',
      content: { toolName: 'Read', input: { file_path: '/project/capture.png' } } },
    { ...base, id: 'result', clientId: 'result', role: 'tool_result', content: {
      text: '[Image: source: /provider/tool-results/capture.png]',
      cindy_process_media: [{ kind: 'image', url }],
    } },
  ];
  return normalizeRemoteMessages(rows)[0];
}
describe('message detail lifecycle', () => {
  it('moves the visible live marker, stops its two native cycles, and lands only on witnessed completion', () => {
    const tool = (key: string, status: 'done' | 'running') => ({
      kind: 'tool', key, toolName: 'Read', descriptor: { kind: 'file', action: 'read', filePath: key, fileName: key }, status,
    });
    const props = (running: boolean, pending: boolean) => ({
      actions: { screenWidth: 390, isSessionStreaming: running },
      item: { key: 'work-timeline', type: 'work_group', children: [], isStreaming: running, durationMs: 1200,
        deferred: { expanded: false, setVisible: () => undefined,
          lines: [tool('slow', pending ? 'running' : 'done'), { ...tool('fast', 'done'), emptyResult: true }] } },
    });
    setReducedMotion(false);
    const h = mount('WorkGroupCard', props(true, true));
    const current = () => h.host.querySelector('[data-testid$=".live"]')?.closest('button');
    try {
      expect(current()?.textContent).toContain('slow');
      expect(motion.start.mock.calls.map(([cfg]) => cfg.duration).sort()).toEqual([1100, 2400]);
      expect(motion.start.mock.calls.every(([cfg]) => cfg.useNativeDriver && cfg.isInteraction === false)).toBe(true);
      h.update(props(true, false));
      expect(current()?.textContent).toContain('fast');
      expect(current()?.getAttribute('aria-valuetext')).toBe(i18n.t('chat.agentActionRow.noContent'));

      motion.stop.mockClear();
      setReducedMotion(true);
      expect(motion.stop.mock.calls.map(([ms]) => ms).sort()).toEqual([1100, 2400]);
      expect(current()?.textContent).toContain('fast');
      h.update(props(false, false));
      expect(current()).toBeUndefined();
      expect(motion.land).not.toHaveBeenCalled();

      setReducedMotion(false);
      h.update(props(true, false));
      h.update(props(false, false));
      expect(motion.land).toHaveBeenCalledOnce();
    } finally { h.unmount(); }
    const history = mount('WorkGroupCard', props(false, false));
    try { expect(motion.land).toHaveBeenCalledOnce(); } finally { history.unmount(); }
  });

  it('opens a saved tool image from a decoded history result', () => {
    const tool = decodedReadImageTool();
    const onOpenPayload = vi.fn(), onResolveRemoteMedia = vi.fn();
    const h = mount('ToolActionRow', { tool, contentLayout: {},
      actions: { onOpenPayload, onResolveRemoteMedia },
      row: { label: 'Read', status: 'done', hasError: false },
    });
    try {
      const button = h.host.querySelector<HTMLButtonElement>('[data-testid="process-media"]');
      expect(button?.getAttribute('data-url')).toBe(url);
      expect(mediaPreview.mock.lastCall?.[0].onResolveRemoteMedia).toBe(onResolveRemoteMedia);
      act(() => button!.click());
      expect(onOpenPayload).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'media', media: { kind: 'image', url, previewable: false },
      }));
    } finally { h.unmount(); }
  });

  it('lets images in expanded work details fetch their thumbnails without a tap', () => {
    const onResolveRemoteMedia = vi.fn();
    const item: any = { type: 'work_group', key: 'work-media', isStreaming: false, durationMs: 0,
      children: [{ type: 'tool_group', key: 'tools', tools: [decodedReadImageTool()] }] };
    const h = mount('WorkGroupCard', { item, actions: { onOpenPayload: vi.fn(), onResolveRemoteMedia } });
    try {
      expect(mediaPreview).not.toHaveBeenCalled();
      act(() => h.host.querySelector<HTMLButtonElement>('[data-testid="message.workGroupToggle"]')!.click());
      expect(mediaPreview.mock.lastCall?.[0]).toMatchObject({ media: { url }, onResolveRemoteMedia });
    } finally { h.unmount(); }
  });

  it('keeps folded work lazy and retains projected lines until expanded details arrive', () => {
    const release = vi.fn();
    const setVisible = vi.fn(() => release);
    const item: any = { type: 'work_group', key: 'work', children: [{ type: 'message', key: 'detail' }],
      isStreaming: true, durationMs: 0, deferred: { owner: 'host', key: 'work', setVisible,
        awaitingDetails: true, lines: [{ key: 'line', kind: 'thinking', text: 'Reading' }] } };
    const h = mount('WorkGroupCard', { item, actions: {} });
    try {
      expect(child).not.toHaveBeenCalled(); expect(h.host.textContent).toContain('Reading');
      act(() => h.host.querySelector('button')!.click());
      expect(setVisible).toHaveBeenLastCalledWith(true, true);
      expect(h.host.textContent).toContain('Reading'); expect(child).not.toHaveBeenCalled();
      h.update({ item: { ...item, deferred: { ...item.deferred, awaitingDetails: false } }, actions: {} });
      expect(h.host.textContent).toContain('detail'); expect(h.host.textContent).not.toContain('Reading');
    } finally { h.unmount(); }
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('shows loading only until an expanded group has details, then refreshes them in place', () => {
    const item = (deferred: object): any => ({ type: 'work_group', key: 'work-refresh', isStreaming: false, durationMs: 0,
      children: [{ type: 'message', key: 'detail' }],
      deferred: { owner: 'host', key: 'work-refresh', setVisible: () => undefined, ...deferred } });
    const h = mount('WorkGroupCard', { item: item({ loading: true, awaitingDetails: true }), actions: {} });
    try {
      act(() => h.host.querySelector('button')!.click());
      expect(h.host.querySelector('progress')).not.toBeNull();
      h.update({ item: item({ loading: false, awaitingDetails: false }), actions: {} });
      const settled = h.host.innerHTML;
      h.update({ item: item({ loading: true, awaitingDetails: false }), actions: {} });
      expect(h.host.innerHTML).toBe(settled);
    } finally { h.unmount(); }
  });

  it('reveals generic tool input when structured detail is absent and remembers row folding', () => {
    const props = { actions: {}, contentLayout: {}, row: { label: 'Custom tool', status: 'done', hasError: false },
      tool: { key: 'custom', body: 'original input summary' } };
    let h = mount('ToolActionRow', props);
    try {
      expect(h.host.textContent).not.toContain('original input summary');
      act(() => h.host.querySelector('button')!.click());
      expect(h.host.textContent).toContain('original input summary');
      h.update({ ...props, row: { ...props.row, detail: 'structured input' } });
      expect(h.host.textContent).toContain('structured input');
      expect(h.host.textContent).not.toContain('original input summary');
    } finally { h.unmount(); }
    h = mount('ToolActionRow', props);
    try { expect(h.host.textContent).toContain('original input summary'); } finally { h.unmount(); }
  });

  it.each([
    ['running', undefined, 'message.renderer.statusRunning'],
    ['done', 'finished', 'message.renderer.statusCompleted'],
    ['done', 'exit code: 1', 'message.renderer.statusFailed'],
  ] as const)('exposes a standalone group tool row status: %s / %s', (status, result, expected) => {
    const use: RemoteMessage = {
      id: 'list-use', clientId: 'list-use', role: 'tool_use', sessionId: 'group-task',
      toolUseId: 'list-tool', content: { toolName: 'Bash', input: { command: 'echo example' } },
      agentMeta: null, createdAt: '2026-01-01T00:00:00.000Z',
    };
    const [normalized] = normalizeRemoteMessages(result === undefined ? [use] : [use, {
      ...use, id: 'list-result', clientId: 'list-result', role: 'tool_result', content: result,
    }]);
    const props = { actions: { isSessionStreaming: status === 'running' }, contentLayout: {},
      activity: { kind: 'tool', key: 'list-use', status, message: { normalized } } };
    const h = mount('WorkToolActivityRow', props);
    try {
      const button = h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolRowToggle"]')!;
      expect(button.getAttribute('aria-valuetext')).toBe(i18n.t(expected));
      act(() => button.click());
      expect(button.getAttribute('aria-valuetext')).toBe(i18n.t(expected));
    } finally { h.unmount(); }
  });

  it.each([
    ['ordinary completed', 'done', undefined, 'returned', 'message.renderer.statusCompleted'],
    ['ordinary running', 'running', undefined, '', 'message.renderer.statusCompleted'],
    ['timeline completed', 'done', { state: 'completed', live: false, last: true }, 'returned', 'message.renderer.statusCompleted'],
    ['timeline running', 'running', { state: 'running', live: true, last: true }, '', 'chat.agentActionRow.noContent'],
  ] as const)('keeps a host-marked Pi result unknown until an exact receipt: %s', (_, status, node, receiptText, lateStatus) => {
    const use: RemoteMessage = {
      id: 'pi-use', clientId: 'pi-use', sessionId: 'fixture-session', role: 'tool_use',
      toolUseId: 'pi-fixture', content: { toolName: 'Bash', input: { command: 'printf fixture' } },
      agentMeta: null, createdAt: '2026-01-01T00:00:00.000Z',
    };
    const marked: RemoteMessage = { ...use, agentMeta: { piToolResultUnconfirmed: true } };
    const receipt: RemoteMessage = {
      ...use, id: 'pi-result', clientId: 'pi-result', role: 'tool_result', content: receiptText,
    };
    const ordinary = normalizeRemoteMessages([use], { preserveSourceOrder: true })[0]!;
    const unknown = normalizeRemoteMessages([marked], { preserveSourceOrder: true })[0]!;
    const confirmed = normalizeRemoteMessages([marked, receipt], { preserveSourceOrder: true })[0]!;
    const props = (normalized: typeof ordinary, late = false) => ({
      actions: { isSessionStreaming: !late && status === 'running' }, contentLayout: {},
      activity: { kind: 'tool', key: 'pi-use', status: late ? 'done' : status, message: { normalized } },
      node: late && node ? { state: receiptText ? 'completed' : 'empty', live: false, last: true } : node,
    });
    const h = mount('WorkToolActivityRow', props(ordinary));
    const button = () => h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolRowToggle"]')!;
    const buttons = () => h.host.querySelectorAll('button').length;
    try {
      const initialStatus = status === 'running' ? 'message.renderer.statusRunning' : 'message.renderer.statusCompleted';
      expect(button().getAttribute('aria-valuetext')).toBe(i18n.t(initialStatus));
      const initialButtons = buttons();
      const initialDisabled = button().disabled;
      motion.check.mockClear();
      h.update(props(unknown));
      expect(button().getAttribute('aria-valuetext')).toBe('结果未知');
      expect(h.host.textContent).toContain('结果未知');
      expect(motion.check).not.toHaveBeenCalled();
      expect(buttons()).toBe(initialButtons);
      expect(button().disabled).toBe(initialDisabled);
      if (node) {
        expect(h.host.querySelector('[data-testid="message.workStep.empty"]')).not.toBeNull();
        expect(h.host.querySelector('[data-testid$=".live"]')).toBeNull();
      }
      h.update(props(confirmed, true));
      expect(button().getAttribute('aria-valuetext')).toBe(i18n.t(lateStatus));
      expect(h.host.textContent).not.toContain('结果未知');
      expect(buttons()).toBe(initialButtons);
      expect(button().disabled).toBe(initialDisabled);
      if (node) {
        const state = receiptText ? 'completed' : 'empty';
        expect(h.host.querySelector('[data-testid="message.workStep.' + state + '"]')).not.toBeNull();
      } else {
        expect(motion.check).toHaveBeenCalled();
      }
    } finally { h.unmount(); }
  });

  it('offers the group full-input action only inside the expanded tool row', () => {
    const onOpenInput = vi.fn();
    const props = { actions: {}, onOpenInput, contentLayout: {},
      row: { label: 'Bash', detail: 'x'.repeat(200), status: 'done', hasError: false },
      tool: { key: 'bash', body: 'input summary' } };
    const h = mount('ToolActionRow', props);
    const inputButton = () => h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolInputPayloadButton"]');
    try {
      expect(inputButton()).toBeNull();
      act(() => h.host.querySelector('button')!.click());
      expect(inputButton()).not.toBeNull();
      act(() => inputButton()!.click());
      expect(onOpenInput).toHaveBeenCalledOnce();
      h.update({ ...props, onOpenInput: undefined });
      expect(inputButton()).toBeNull();
    } finally { h.unmount(); }
  });

  it('humanizes legacy collab result lines in both Mobile inline preview and opened detail payload', () => {
    const uuid = '019d8f44-1111-7222-8333-444444444444';
    const onOpenPayload = vi.fn();
    const h = mount('ToolActionRow', {
      actions: { onOpenPayload },
      contentLayout: { toolResultMaxLines: 6 },
      row: { label: '等待 Subagent', status: 'done', hasError: false },
      tool: {
        key: 'collab-legacy',
        label: 'collab:wait',
        body: 'collab:wait()',
        secondaryBody: `${uuid}: completed\nscout: running`,
      },
    });
    try {
      act(() => h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolRowToggle"]')!.click());
      expect(h.host.textContent).toContain('已完成');
      expect(h.host.textContent).toContain('scout: 运行中');
      expect(h.host.textContent).not.toContain(uuid);
      expect(h.host.textContent).not.toContain('completed');
      expect(h.host.textContent).not.toContain('collab:wait()');

      const previewButton = h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolPayloadButton"]');
      expect(previewButton).not.toBeNull();
      act(() => previewButton!.click());
      expect(onOpenPayload).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'text',
        body: '已完成\nscout: 运行中',
      }));
      expect(onOpenPayload.mock.calls[0]?.[0]?.body).not.toContain(uuid);
    } finally { h.unmount(); }
  });

  it('keeps folded running tools visible on WorkGroupCard even when deferred lines are empty and avoids tail duplication', () => {
    const runningTool = {
      key: 'bg-grep',
      kind: 'tool',
      role: 'tool_use',
      label: 'Bash',
      body: 'grep -rn "timeout" .',
      toolSettled: false,
      source: { id: 'bg-grep', clientId: 'bg-grep', sessionId: 's', role: 'tool_use',
        content: { toolUseId: 'bg-grep', toolName: 'Bash', input: { command: 'grep -rn "timeout" .' } },
        toolUseId: 'bg-grep', agentMeta: null, createdAt: '2026-01-01T00:00:01.000Z' },
    };
    const doneTool = {
      key: 'done-read',
      kind: 'tool',
      role: 'tool_use',
      label: 'Read',
      body: 'main.ts',
      secondaryBody: 'ok',
      toolSettled: true,
      source: { id: 'done-read', clientId: 'done-read', sessionId: 's', role: 'tool_use',
        content: { toolUseId: 'done-read', toolName: 'Read', input: { file_path: 'main.ts' } },
        toolUseId: 'done-read', agentMeta: null, createdAt: '2026-01-01T00:00:00.000Z' },
    };
    const tailTool = {
      key: 'tail-cmd',
      kind: 'tool',
      role: 'tool_use',
      label: 'Bash',
      body: 'pnpm test',
      toolSettled: false,
      source: { id: 'tail-cmd', clientId: 'tail-cmd', sessionId: 's', role: 'tool_use',
        content: { toolUseId: 'tail-cmd', toolName: 'Bash', input: { command: 'pnpm test' } },
        toolUseId: 'tail-cmd', agentMeta: null, createdAt: '2026-01-01T00:00:02.000Z' },
    };

    const item: any = {
      type: 'work_group',
      key: 'work-running',
      isStreaming: false,
      hasRunningTools: true,
      durationMs: 5000,
      deferred: { owner: 'host', key: 'work-running', lines: [] },
      children: [{ type: 'tool_group', key: 'tg-1', tools: [doneTool, runningTool] }],
    };
    const h = mount('WorkGroupCard', { item, actions: {} });
    try {
      expect(h.host.textContent).toContain('搜索 timeout');
      expect(h.host.textContent).not.toContain('main.ts');
      act(() => h.host.querySelector<HTMLButtonElement>('[data-testid="message.workGroupToggle"]')!.click());
      expect(h.host.textContent).toContain('main.ts');
      expect(h.host.textContent?.match(/搜索 timeout/g)?.length).toBe(1);
    } finally { h.unmount(); }

    const summaryItem: any = {
      type: 'work_group',
      key: 'work-summary-running',
      isStreaming: true,
      hasRunningTools: true,
      openTail: 1,
      durationMs: 8000,
      deferred: { owner: 'host', key: 'work-summary-running', lines: [] },
      children: [
        {
          type: 'work_group',
          key: 'work-phase-1',
          isStreaming: false,
          hasRunningTools: true,
          durationMs: 3000,
          children: [{ type: 'tool_group', key: 'tg-phase-1', tools: [runningTool] }],
        },
        {
          type: 'work_group',
          key: 'work-phase-2',
          isStreaming: true,
          durationMs: 1000,
          children: [{ type: 'tool_group', key: 'tg-phase-2', tools: [tailTool] }],
        },
      ],
    };
    const s = mount('WorkGroupCard', { item: summaryItem, actions: {} });
    try {
      expect(s.host.textContent).toContain('搜索 timeout');
      expect(s.host.querySelector('[data-testid="message.workFoldTail"]')?.textContent).toContain('运行测试');
      expect(s.host.textContent?.match(/运行测试/g)?.length).toBe(1);
    } finally { s.unmount(); }

    const unloadedDeferredItem: any = {
      type: 'work_group',
      key: 'work-unloaded-running',
      isStreaming: false,
      hasRunningTools: true,
      durationMs: 5000,
      deferred: {
        owner: 'host',
        key: 'work-unloaded-running',
        hasRunningTools: true,
        lines: [{
          kind: 'tool',
          key: 'bg-line',
          toolName: 'Bash',
          descriptor: { kind: 'command', toolName: 'Bash', command: 'grep -rn "timeout" .', intent: { action: 'search', target: 'timeout' } },
          status: 'running',
        }],
      },
      children: [],
    };
    const u = mount('WorkGroupCard', { item: unloadedDeferredItem, actions: {} });
    try {
      expect(u.host.textContent).toContain('搜索 timeout');
    } finally { u.unmount(); }
  });
});


function backgroundBashRows(status?: 'failed' | 'completed' | 'stopped' | 'unknown', options: {
  background?: boolean; includeReceipt?: boolean; receipt?: string; receiptIsError?: boolean; mcp?: boolean;
} = {}): RemoteMessage[] {
  const toolUseId = 'toolu-background';
  const taskId = 'job-history';
  const base = { sessionId: 'background-history', toolUseId, createdAt: '2026-12-21T08:00:00.000Z' };
  const agentMeta = status === undefined ? null : {
    agentTaskStatus: status,
    backgroundBashResult: { taskId, ...(status === 'failed' ? { summary: 'exit code 3' } : status === 'completed' ? { summary: 'exit code 0' } : {}) },
  };
  const call: RemoteMessage = {
    ...base, id: 'call', clientId: 'call', role: 'tool_use', agentMeta,
    content: { toolUseId, toolName: 'Bash', input: { command: 'check-build', run_in_background: options.background ?? true },
      ...(options.mcp ? { mcpToolName: 'mcp__sample__Bash' } : {}) },
  };
  return options.includeReceipt === false ? [call] : [
    call,
    { ...base, id: 'receipt', clientId: 'receipt', role: 'tool_result',
      agentMeta: options.receiptIsError === undefined ? null : { toolResultIsError: options.receiptIsError },
      content: options.receipt ?? 'Command running in background with ID: job-history.' },
  ];
}

function backgroundBashPresentation(rows: RemoteMessage[], withTimeline: boolean) {
  const [tool] = normalizeRemoteMessages(rows);
  const activity = projectMobileWorkActivities([{ type: 'tool_group', key: 'background-tools', tools: [tool] }], false).activities[0];
  if (!activity || activity.kind !== 'tool') throw new Error('Missing background tool display activity');
  const node = withTimeline ? projectWorkTimeline([activity], false).get(activity.key) : undefined;
  const props = { actions: {}, contentLayout: buildMessageContentLayout({ screenWidth: 390 }),
    ...(withTimeline
      ? { activity, node }
      : { tool, row: summarizeToolRowPresentation(tool, { wording: mobileToolRowWording }) }) };
  return { tool, activity, node, props, component: withTimeline ? 'WorkToolActivityRow' : 'ToolActionRow' };
}

describe('persisted background Bash outcome presentation', () => {
  it.each([false, true])('displays a separately known background failure without relabeling its successful launch receipt (timeline=%s)', withTimeline => {
    const rows = backgroundBashRows('failed');
    const view = backgroundBashPresentation(rows, withTimeline);
    const noticeText = '后台任务失败';
    expect(view.tool.agentTaskStatus).toBe('failed');
    expect(view.tool.toolResultIsError).toBeUndefined();
    expect(view.tool.toolSettled).toBe(true);
    expect(view.tool.secondaryBody).toBe('Command running in background with ID: job-history.');
    expect(view.activity.toolResultIsError).toBeUndefined();
    if (withTimeline) expect(view.node?.state).toBe('completed');
    const h = mount(view.component, view.props);
    try {
      const toggle = h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolRowToggle"]')!;
      expect(toggle.getAttribute('aria-valuetext')).toBe(i18n.t('message.renderer.statusCompleted'));
      expect(h.host.querySelector('[data-testid="message.backgroundBashFailed"]')?.textContent).toBe(noticeText);
      expect(h.host.textContent).not.toContain('Command running in background with ID: job-history.');
      expect(h.host.querySelectorAll('button')).toHaveLength(1);
      act(() => toggle.click());
      expect(h.host.querySelector('[data-testid="message.backgroundBashFailed"]')?.textContent).toBe(noticeText);
      expect(h.host.textContent).toContain('Command running in background with ID: job-history.');
      expect(toggle.getAttribute('aria-valuetext')).toBe(i18n.t('message.renderer.statusCompleted'));
      expect(rows[1].agentMeta).toBeNull();
    } finally { h.unmount(); }
  });

  it.each([
    ['completed', { status: 'completed' as const, options: {} }],
    ['stopped', { status: 'stopped' as const, options: {} }],
    ['launch receipt only', { status: undefined, options: {} }],
    ['unknown status', { status: 'unknown' as const, options: {} }],
    ['foreground Bash', { status: 'failed' as const, options: { background: false } }],
    ['missing receipt', { status: 'failed' as const, options: { includeReceipt: false } }],
    ['ordinary receipt', { status: 'failed' as const, options: { receipt: 'Process exited with code 0' } }],
    ['MCP tool', { status: 'failed' as const, options: { mcp: true } }],
  ])('does not add a background failure notice for %s', (_name, { status, options }) => {
    const view = backgroundBashPresentation(backgroundBashRows(status, options), false);
    const h = mount(view.component, view.props);
    try {
      expect(h.host.querySelector('[data-testid="message.backgroundBashFailed"]')).toBeNull();
    } finally { h.unmount(); }
  });

  it('updates only the background failure notice when a later persisted status arrives with the same launch receipt', async () => {
    const initial = backgroundBashPresentation(backgroundBashRows(), true);
    const terminal = backgroundBashPresentation(backgroundBashRows('failed'), true);
    const h = mount(initial.component, initial.props);
    try {
      const toggle = () => h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolRowToggle"]')!;
      const notice = () => h.host.querySelector('[data-testid="message.backgroundBashFailed"]');
      act(() => toggle().click());
      const priorButtons = h.host.querySelectorAll('button').length;
      expect(notice()).toBeNull();
      expect(h.host.textContent).toContain('Command running in background with ID: job-history.');
      h.update(terminal.props);
      expect(notice()?.textContent).toBe('后台任务失败');
      expect(h.host.querySelectorAll('button')).toHaveLength(priorButtons);
      expect(toggle().getAttribute('aria-valuetext')).toBe(i18n.t('message.renderer.statusCompleted'));
      expect(h.host.textContent).toContain('Command running in background with ID: job-history.');
      await act(async () => { await i18n.changeLanguage('en'); });
      expect(notice()?.textContent).toBe('Background command failed');
      expect(toggle().getAttribute('aria-valuetext')).toBe(i18n.t('message.renderer.statusCompleted'));
    } finally { h.unmount(); }
  });

  it.each([
    ['explicit failure', { receiptIsError: true }],
    ['existing failure text', { receipt: 'Command running in background with ID: job-history.\n<tool_use_error>Failed</tool_use_error>' }],
  ])('preserves a failed launch presentation without a separate background-failure notice for %s', (_name, options) => {
    const view = backgroundBashPresentation(backgroundBashRows('failed', options), true);
    expect(view.node?.state).toBe('error');
    const h = mount(view.component, view.props);
    try {
      const toggle = h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolRowToggle"]')!;
      expect(toggle.getAttribute('aria-valuetext')).toBe(i18n.t('message.renderer.statusFailed'));
      expect(h.host.querySelector('[data-testid="message.backgroundBashFailed"]')).toBeNull();
      act(() => toggle.click());
      expect(h.host.textContent).toContain('Command running in background with ID: job-history.');
      expect(toggle.getAttribute('aria-valuetext')).toBe(i18n.t('message.renderer.statusFailed'));
    } finally { h.unmount(); }
  });

  it('keeps an explicitly successful launch receipt successful when the persisted background task later failed', () => {
    const view = backgroundBashPresentation(backgroundBashRows('failed', { receiptIsError: false }), true);
    expect(view.tool.toolResultIsError).toBe(false);
    expect(view.activity.toolResultIsError).toBe(false);
    expect(view.node?.state).toBe('completed');
    const h = mount(view.component, view.props);
    try {
      const toggle = h.host.querySelector<HTMLButtonElement>('[data-testid="message.toolRowToggle"]')!;
      expect(toggle.getAttribute('aria-valuetext')).toBe(i18n.t('message.renderer.statusCompleted'));
      expect(h.host.querySelector('[data-testid="message.backgroundBashFailed"]')?.textContent).toBe('后台任务失败');
    } finally { h.unmount(); }
  });

});
