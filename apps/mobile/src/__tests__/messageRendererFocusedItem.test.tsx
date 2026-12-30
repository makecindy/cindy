// @vitest-environment jsdom
import { act, createElement, memo, startTransition, Suspense, useEffect, useImperativeHandle, useMemo, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { palettes } from '@/theme/tokens';

vi.mock('react-native-reanimated', async () => ({
  default: { View: (await import('react-native')).View },
}));
vi.mock('@/session/usePreviewChromeFrame', () => ({
  usePreviewChromeFrame: vi.fn(() => ({
    top: 0, bottom: 0, left: 12, right: 12, contentTop: 48,
    documentContentTop: 64, documentHeaderHeight: 64, sharedStatusRow: false,
  })),
}));
vi.mock('@/i18n/locales/es', () => ({ default: {} }));
vi.mock('@/i18n/locales/fr', () => ({ default: {} }));
vi.mock('@/i18n/locales/de', () => ({ default: {} }));
vi.mock('@/i18n/locales/pt-PT', () => ({ default: {} }));
vi.mock('@/i18n/locales/pt-BR', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-Hant-x-lzh', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-Hans-x-lzh', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-TW', () => ({ default: {} }));
vi.mock('@/i18n/locales/ja', () => ({ default: {} }));
vi.mock('@/i18n/locales/ko', () => ({ default: {} }));
vi.mock('@cindy/maker-shared', async () => ({
  ...await import('../../../../packages/maker-shared/src/filePresentation'),
  ...await import('../../../../packages/maker-shared/src/sessionPrRefs'),
  ...await import('../../../../packages/maker-shared/src/sharedTask'),
  ...await import('../../../../packages/maker-shared/src/outputLimitError'),
  ...await import('../../../../packages/maker-shared/src/taskTags'),
  ...await import('../../../../packages/maker-shared/src/userBubbleAppearance'),
  ...await import('../../../../packages/maker-shared/src/hostTurnIdentity'),
  ...await import('../../../../packages/maker-shared/src/botDmThread'),
}));
vi.mock('@/platform/gestureHandler', () => {
  const chain = (): unknown => new Proxy({}, { get: (_target, key) => (key === 'then' ? undefined : () => chain()) });
  return { GestureDetector: ({ children }: { children: unknown }) => children, Gesture: { LongPress: chain } };
});
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => null,
  requireNativeViewManager: () => () => null,
}));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/session/NativePreviewModal', () => ({ NativePreviewModal: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/PiSubagentControlSheet', () => ({ PiSubagentControlSheet: () => null }));
vi.mock('@/plugins/PluginNativeIntent', () => ({ PluginNativeIntent: () => null }));
vi.mock('@/plugins/PluginModelPicker', () => ({ PluginModelPicker: () => null }));

const h = vi.hoisted(() => ({
  extraData: undefined as unknown,
  renderItemCount: 0,
  recycleBySlot: false,
  rowTextRenders: new Map<string, number>(),
  mermaidActiveBySource: new Map<string, boolean>(),
}));

vi.mock('@/session/mermaidWebView', async () => {
  const { createElement } = await import('react');
  return {
    MermaidDiagramWebView: ({ active, source, testID }: { active?: boolean; source: string; testID?: string }) => {
      h.mermaidActiveBySource.set(source, Boolean(active));
      return createElement('div', {
        'data-testid': testID ?? 'mermaid.diagram',
        'data-active': String(Boolean(active)),
        'data-source': source,
      });
    },
    writeMermaidExportPngTemp: vi.fn(),
  };
});
vi.mock('@/session/mathWebView', () => ({ MathFormulaWebView: () => null }));

vi.mock('react-native', async () => {
  const React = await import('react');
  const view = ({
    children, testID, accessibilityLabel, accessibilityState, onPress, disabled, ref,
  }: {
    children?: ReactNode; testID?: string; accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean };
    onPress?: () => void; disabled?: boolean; ref?: unknown;
  }) => {
    if (typeof children === 'string' && children.startsWith('row-token:')) {
      h.rowTextRenders.set(children, (h.rowTextRenders.get(children) ?? 0) + 1);
    }
    return React.createElement(
      'div',
      {
        ref,
        'data-testid': testID,
        'aria-label': accessibilityLabel,
        ...(accessibilityState?.expanded !== undefined ? { 'aria-expanded': String(accessibilityState.expanded) } : {}),
        ...(onPress ? { onClick: disabled ? undefined : onPress } : {}),
        ...(disabled ? { 'aria-disabled': true } : {}),
      },
      children,
    );
  };
  class Value {
    constructor(public value: number) {}
    interpolate() { return 0; }
    setValue() {}
    stopAnimation() {}
  }
  return {
    View: view,
    Text: view,
    Pressable: view,
    ScrollView: view,
    Modal: () => null,
    Image: Object.assign(view, { getSize() {} }),
    ActivityIndicator: view,
    Animated: {
      Value, View: view, Text: view,
      createAnimatedComponent: (c: unknown) => c,
      timing: () => ({ start(cb?: (r: { finished: boolean }) => void) { cb?.({ finished: true }); }, stop() {} }),
      loop: () => ({ start() {}, stop() {} }),
      sequence: () => ({ start() {}, stop() {} }),
    },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Platform: { OS: 'ios', select: (s: Record<string, unknown>) => s.ios ?? s.default },
    StyleSheet: { create: (s: unknown) => s, flatten: (s: unknown) => s, hairlineWidth: 1 },
    Easing: { linear: (n: number) => n, bezier: () => (n: number) => n },
    AccessibilityInfo: {
      isScreenReaderEnabled: () => Promise.resolve(false),
      isReduceMotionEnabled: () => Promise.resolve(true),
      addEventListener: () => ({ remove() {} }),
    },
    Alert: {},
    Linking: { openURL: vi.fn() },
    StatusBar: {},
    Dimensions: { get: () => ({ width: 402, height: 874, scale: 3, fontScale: 1 }), addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 402, height: 874, scale: 3, fontScale: 1 }),
  };
});

vi.mock('@legendapp/list/react-native', () => {
  const MemoizedCell = memo(function MemoizedCell({
    itemKey,
    data,
    extraData,
    renderItem,
    index,
    item,
  }: {
    itemKey: string;
    data: readonly unknown[];
    extraData: unknown;
    renderItem: (info: { item: unknown; index: number }) => ReactNode;
    index: number;
    item: unknown;
  }) {
    const rendered = useMemo(() => {
      h.renderItemCount += 1;
      return renderItem({ item, index });
    }, [itemKey, data, extraData]);
    return createElement('section', { 'data-item-key': itemKey }, rendered);
  });

  return {
    useSyncLayout: () => () => {},
    useRecyclingState: (initial: unknown) => useState(initial),
    useViewabilityAmount: () => {},
    useViewability: () => {},
    LegendList: ({
      data,
      extraData,
      renderItem,
      keyExtractor,
      ref,
      onLoad,
    }: {
      data: readonly { key: string }[];
      extraData?: unknown;
      renderItem: (info: { item: { key: string }; index: number }) => ReactNode;
      keyExtractor?: (item: { key: string }, index: number) => string;
      ref?: unknown;
      onLoad?: (info: { elapsedTimeInMs: number }) => void;
    }) => {
      h.extraData = extraData;
      useImperativeHandle(ref as never, () => ({
        getNativeScrollRef: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: 800 }) }),
        scrollToEnd() {},
        scrollToOffset() {},
        scrollToIndex() {},
        getState() { return undefined; },
      }));
      useEffect(() => { onLoad?.({ elapsedTimeInMs: 0 }); }, []);
      return createElement(
        'div',
        { 'data-testid': 'legendList.container' },
        data.map((item, index) => {
          const itemKey = keyExtractor ? keyExtractor(item, index) : item.key;
          return createElement(MemoizedCell, {
            key: h.recycleBySlot ? `slot-${index}` : itemKey,
            itemKey,
            data,
            extraData,
            renderItem: renderItem as (info: { item: unknown; index: number }) => ReactNode,
            index,
            item,
          });
        }),
      );
    },
  };
});

vi.mock('lucide-react-native', () => Object.fromEntries(
  [
    'ArrowDown', 'CornerDownLeft', 'CornerDownRight', 'Terminal', 'Stethoscope',
    'Mail', 'CalendarDays', 'Folder', 'ChartColumn', 'Info', 'Clock', 'MapPin', 'Coffee', 'Image', 'Users', 'Star',
    'Database', 'FileArchive', 'FileAudio', 'FileChartColumn', 'FileCode', 'FileImage', 'FileSpreadsheet', 'FileText', 'FileVideo',
    'ArrowLeftRight', 'ArrowUp', 'Bot', 'Check', 'ChevronDown', 'ChevronRight', 'ChevronUp',
    'Circle', 'CircleAlert', 'CircleCheck', 'CircleDashed', 'CircleMinus', 'CircleStop', 'CircleX',
    'Copy', 'Ellipsis', 'Pencil', 'ExternalLink', 'File', 'Ghost', 'Layers', 'MessageSquare',
    'Monitor', 'Smartphone', 'ListTodo', 'LoaderCircle', 'PencilLine', 'RefreshCw', 'Play', 'Send',
    'Share', 'Sparkles', 'Split', 'Timer', 'Trash2', 'TriangleAlert', 'Undo2', 'X',
  ].map((name) => [name, () => null]),
));
vi.mock('react-native-svg', () => Object.fromEntries(
  ['default', 'Path', 'Rect', 'Ellipse', 'Polygon', 'Polyline', 'Line', 'Circle', 'Text', 'TSpan'].map((name) => [name, () => null]),
));
vi.mock('react-native-uitextview', async () => {
  const { Text } = await import('react-native');
  return { UITextView: (props: Record<string, unknown>) => createElement(Text, props) };
});
vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useFocusEffect: vi.fn(),
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    status: 'offline', connectionEpoch: 0,
    getPresenceAvailability: () => false, invoke: vi.fn(), openLink: vi.fn(),
  }),
  subscribeRemoteBotChanges: () => () => {},
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    monoFont: 'monospace',
    useTheme: () => ({ colors: palettes.light, mode: 'light' }),
    useThemedStyles: (make: (colors: typeof palettes.light) => unknown) => make(palettes.light),
  };
});
vi.mock('@/components/AppText', async () => ({
  Text: (await import('react-native')).Text,
  MAX_FONT_SIZE_MULTIPLIER: 2,
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/session/usePluginResultCard', () => ({
  usePluginResultCard: () => ({}),
  useSessionPluginResource: () => ({ title: 'Art' }),
}));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: vi.fn() }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children }: { children?: ReactNode }) => children,
  showActionMenu: vi.fn(),
  usesNativePullDownMenu: () => false,
  usesSystemActionMenu: () => false,
}));
vi.mock('@/session/MobileComposerInputRow', () => ({
  MobileComposerInputRow: () => null,
  MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT: 0,
  MOBILE_COMPOSER_CONTROL_SIZE: 44,
}));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/McpAppCard', () => ({ McpAppCard: () => null }));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: vi.fn(async () => ({})) }));
vi.mock('expo-sharing', () => ({ shareAsync: vi.fn(async () => {}) }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => {}) }));
vi.mock('@/session/mediaPlayerWebView', () => ({ RemoteMediaPlayerWebView: () => null }));
vi.mock('@/session/MessageActionSheet', () => ({ MessageActionSheet: () => null }));
vi.mock('@/session/AuthorizationMessageCard', () => ({ AuthorizationMessageCard: () => null }));
vi.mock('@/session/CompanionMessageActions', () => ({ CompanionMessageActions: () => null }));
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionMessageCard: () => null }));
vi.mock('@/session/PendingSendBubble', () => ({ PendingSendBubble: () => null }));
vi.mock('@/session/messageActions', async (original) => ({
  ...(await original<object>()),
  copyMessageText: vi.fn(),
  writeClipboardText: vi.fn(),
}));

import { MessageRenderer } from '@/session/MessageRenderer';
import { buildMobileMessageRenderItems } from '@/session/messageRenderModel';
import type { RemoteMessage } from '@/session/types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const makeMsg = (id: string, index: number, content = `row-token:${id}`, role: 'user' | 'assistant' = 'user'): RemoteMessage => ({
  id,
  clientId: id,
  sessionId: 's-1',
  role,
  content,
  toolUseId: null,
  agentMeta: null,
  createdAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`,
});

let host: HTMLDivElement;
let root: Root;

const focusedRowKeys = () =>
  Array.from(host.querySelectorAll('[data-testid="message.focusedItem"]'))
    .map((el) => el.closest('[data-item-key]')?.getAttribute('data-item-key') ?? null);

beforeEach(() => {
  h.extraData = undefined;
  h.renderItemCount = 0;
  h.recycleBySlot = false;
  h.rowTextRenders.clear();
  h.mermaidActiveBySource.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

it('highlights immediately on first frame when focusedItemKey is already set, updates only affected rows on A->B jump and clear, and keeps extraData stable', async () => {
  const items = buildMobileMessageRenderItems(
    Array.from({ length: 6 }, (_, i) => makeMsg(`m${i}`, i)),
    { isSessionStreaming: false },
  );

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      focusedItemKey: items[1]!.key,
      focusedRequestKey: 'jump:1:m1',
    }));
  });
  expect(focusedRowKeys()).toEqual([items[1]!.key]);

  const stableExtraData = h.extraData;
  h.renderItemCount = 0;
  h.rowTextRenders.clear();

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      focusedItemKey: items[4]!.key,
      focusedRequestKey: 'jump:2:m4',
    }));
  });
  expect(focusedRowKeys()).toEqual([items[4]!.key]);
  expect(h.extraData).toBe(stableExtraData);
  expect(h.renderItemCount).toBe(0);
  expect(h.rowTextRenders.get('row-token:m1')).toBe(1);
  expect(h.rowTextRenders.get('row-token:m4')).toBe(1);
  for (const untouched of ['row-token:m0', 'row-token:m2', 'row-token:m3', 'row-token:m5']) {
    expect(h.rowTextRenders.get(untouched) ?? 0).toBe(0);
  }

  h.renderItemCount = 0;
  h.rowTextRenders.clear();

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      focusedItemKey: null,
      focusedRequestKey: null,
    }));
  });
  expect(focusedRowKeys()).toEqual([]);
  expect(h.extraData).toBe(stableExtraData);
  expect(h.renderItemCount).toBe(0);
  expect(h.rowTextRenders.get('row-token:m4')).toBe(1);
  for (const untouched of ['row-token:m0', 'row-token:m1', 'row-token:m2', 'row-token:m3', 'row-token:m5']) {
    expect(h.rowTextRenders.get(untouched) ?? 0).toBe(0);
  }
});

it('does not switch highlight early while a concurrent startTransition suspends, and switches only after commit', async () => {
  const items = buildMobileMessageRenderItems(
    [makeMsg('m0', 0), makeMsg('m1', 1), makeMsg('m2', 2)],
    { isSessionStreaming: false },
  );
  let pending: Promise<void> | null = null;
  let release: (() => void) | null = null;
  let jumpToTarget: ((key: string | null) => void) | null = null;

  function SuspendingSibling({ target }: { target: string | null }) {
    if (target === items[2]!.key && pending) throw pending;
    return createElement('span', { 'data-testid': 'sibling.target' }, target ?? 'none');
  }

  function Harness() {
    const [target, setTarget] = useState<string | null>(items[0]!.key);
    jumpToTarget = (next) => {
      startTransition(() => setTarget(next));
    };
    return createElement(
      Suspense,
      { fallback: createElement('span', { 'data-testid': 'fallback' }, 'loading') },
      createElement(MessageRenderer, {
        items,
        sessionId: 's-1',
        scrollResetKey: 's-1',
        focusedItemKey: target,
        focusedRequestKey: target,
      }),
      createElement(SuspendingSibling, { target }),
    );
  }

  await act(async () => { root.render(createElement(Harness)); });
  expect(focusedRowKeys()).toEqual([items[0]!.key]);
  expect(host.querySelector('[data-testid="sibling.target"]')?.textContent).toBe(items[0]!.key);

  pending = new Promise<void>((resolve) => {
    release = () => {
      pending = null;
      resolve();
    };
  });

  await act(async () => { jumpToTarget?.(items[2]!.key); });
  expect(host.querySelector('[data-testid="sibling.target"]')?.textContent).toBe(items[0]!.key);
  expect(focusedRowKeys()).toEqual([items[0]!.key]);

  await act(async () => { jumpToTarget?.(items[0]!.key); });
  expect(focusedRowKeys()).toEqual([items[0]!.key]);

  await act(async () => { jumpToTarget?.(items[2]!.key); });
  expect(focusedRowKeys()).toEqual([items[0]!.key]);

  await act(async () => {
    release?.();
    await Promise.resolve();
  });
  expect(host.querySelector('[data-testid="sibling.target"]')?.textContent).toBe(items[2]!.key);
  expect(focusedRowKeys()).toEqual([items[2]!.key]);
});

it('tracks focus accurately across recycled item slots and when focus is set before the target row mounts', async () => {
  h.recycleBySlot = true;
  const initialItems = buildMobileMessageRenderItems(
    [makeMsg('m0', 0), makeMsg('m1', 1)],
    { isSessionStreaming: false },
  );

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items: initialItems,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      focusedItemKey: 'message-m2',
      focusedRequestKey: 'jump:1:m2',
    }));
  });
  expect(focusedRowKeys()).toEqual([]);

  const expandedItems = buildMobileMessageRenderItems(
    [makeMsg('m2', 2), makeMsg('m0', 0)],
    { isSessionStreaming: false },
  );

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items: expandedItems,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      focusedItemKey: 'message-m2',
      focusedRequestKey: 'jump:1:m2',
    }));
  });
  expect(focusedRowKeys()).toEqual(['message-m2']);

  const recycledItems = buildMobileMessageRenderItems(
    [makeMsg('m3', 3), makeMsg('m2', 2)],
    { isSessionStreaming: false },
  );

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items: recycledItems,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      focusedItemKey: 'message-m2',
      focusedRequestKey: 'jump:1:m2',
    }));
  });
  expect(focusedRowKeys()).toEqual(['message-m2']);

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items: recycledItems,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      focusedItemKey: 'message-m3',
      focusedRequestKey: 'jump:2:m3',
    }));
  });
  expect(focusedRowKeys()).toEqual(['message-m3']);
});

it('does not leak focus across session switches even when the next session reuses the same item key', async () => {
  const sessionAItems = buildMobileMessageRenderItems(
    [makeMsg('shared-id', 0, 'row-token:a0'), makeMsg('m1', 1, 'row-token:a1')],
    { isSessionStreaming: false },
  );
  const sessionBItems = buildMobileMessageRenderItems(
    [makeMsg('shared-id', 0, 'row-token:b0'), makeMsg('m2', 1, 'row-token:b2')],
    { isSessionStreaming: false },
  );

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items: sessionAItems,
      sessionId: 'session-a',
      scrollResetKey: 'session-a',
      focusedItemKey: sessionAItems[0]!.key,
      focusedRequestKey: 'jump:1:shared-id',
    }));
  });
  expect(focusedRowKeys()).toEqual([sessionAItems[0]!.key]);

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items: sessionBItems,
      sessionId: 'session-b',
      scrollResetKey: 'session-b',
      focusedItemKey: null,
      focusedRequestKey: null,
    }));
  });
  expect(focusedRowKeys()).toEqual([]);

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items: sessionBItems,
      sessionId: 'session-b',
      scrollResetKey: 'session-b',
      focusedItemKey: sessionBItems[1]!.key,
      focusedRequestKey: 'jump:2:m2',
    }));
  });
  expect(focusedRowKeys()).toEqual([sessionBItems[1]!.key]);
});

it('updates heavyContentVisible with focus changes and avoids extra redraws during streaming updates', async () => {
  const diagramSource = 'graph TD\nA-->B';
  const items = buildMobileMessageRenderItems(
    [
      makeMsg('m0', 0, 'row-token:m0', 'user'),
      makeMsg('m1', 1, `\`\`\`mermaid\n${diagramSource}\n\`\`\``, 'assistant'),
      makeMsg('m2', 2, 'row-token:m2', 'user'),
    ],
    { isSessionStreaming: true },
  );

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      isSessionStreaming: true,
      companionWorkingLabel: 'Thinking…',
      focusedItemKey: null,
      focusedRequestKey: null,
    }));
  });
  expect(h.mermaidActiveBySource.get(diagramSource)).toBe(false);

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      isSessionStreaming: true,
      companionWorkingLabel: 'Thinking…',
      focusedItemKey: items[1]!.key,
      focusedRequestKey: 'jump:1:m1',
    }));
  });
  expect(focusedRowKeys()).toEqual([items[1]!.key]);
  expect(h.mermaidActiveBySource.get(diagramSource)).toBe(true);

  const stableExtraData = h.extraData;
  h.renderItemCount = 0;
  h.rowTextRenders.clear();

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      isSessionStreaming: true,
      companionWorkingLabel: 'Writing answer…',
      focusedItemKey: items[1]!.key,
      focusedRequestKey: 'jump:1:m1',
    }));
  });
  expect(h.extraData).toBe(stableExtraData);
  expect(h.renderItemCount).toBe(0);
  expect(h.rowTextRenders.get('row-token:m0') ?? 0).toBe(0);
  expect(h.rowTextRenders.get('row-token:m2') ?? 0).toBe(0);

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-1',
      scrollResetKey: 's-1',
      isSessionStreaming: true,
      companionWorkingLabel: 'Writing answer…',
      focusedItemKey: null,
      focusedRequestKey: null,
    }));
  });
  expect(focusedRowKeys()).toEqual([]);
  expect(h.mermaidActiveBySource.get(diagramSource)).toBe(false);
});

const makeWorkGroupItems = (prefix: string) => {
  const detailToken = 'Used tool_use';
  const messages: RemoteMessage[] = [
    makeMsg(`${prefix}-u0`, 0, `row-token:${prefix}-u0`, 'user'),
    {
      id: `${prefix}-tu1`,
      clientId: `${prefix}-tu1`,
      sessionId: `s-${prefix}`,
      role: 'tool_use',
      content: JSON.stringify({ name: 'Read', input: { file_path: `/tmp/${prefix}-target.ts` } }),
      toolUseId: `${prefix}-call-1`,
      agentMeta: null,
      createdAt: '2026-01-01T00:00:02Z',
    },
    {
      id: `${prefix}-tr1`,
      clientId: `${prefix}-tr1`,
      sessionId: `s-${prefix}`,
      role: 'tool_result',
      content: 'ok',
      toolUseId: `${prefix}-call-1`,
      agentMeta: null,
      createdAt: '2026-01-01T00:00:03Z',
    },
    makeMsg(`${prefix}-a1`, 4, `row-token:${prefix}-a1`, 'assistant'),
  ];
  const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: false });
  const workItem = items.find((item) => item.type === 'work_group');
  expect(workItem).toBeDefined();
  return { items, workItem: workItem!, detailToken };
};

it('expands a mounted WorkGroupCard on jump and re-expands after manual collapse on repeated jump to the same row', async () => {
  const { items, workItem, detailToken } = makeWorkGroupItems('wg-repeat');
  const toggle = () => host.querySelector<HTMLElement>('[data-testid="message.workGroupToggle"]');

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-wg-repeat',
      scrollResetKey: 's-wg-repeat',
      focusedItemKey: null,
      focusedRequestKey: null,
    }));
  });
  expect(focusedRowKeys()).toEqual([]);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(host.textContent ?? '').not.toContain(detailToken);

  const stableExtraData = h.extraData;
  h.renderItemCount = 0;
  h.rowTextRenders.clear();

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-wg-repeat',
      scrollResetKey: 's-wg-repeat',
      focusedItemKey: workItem.key,
      focusedRequestKey: 'jump:1',
    }));
  });
  expect(focusedRowKeys()).toEqual([workItem.key]);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent ?? '').toContain(detailToken);
  expect(h.extraData).toBe(stableExtraData);
  expect(h.renderItemCount).toBe(0);
  expect(h.rowTextRenders.get('row-token:wg-repeat-u0') ?? 0).toBe(0);
  expect(h.rowTextRenders.get('row-token:wg-repeat-a1') ?? 0).toBe(0);

  await act(async () => {
    toggle()!.click();
  });
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(host.textContent ?? '').not.toContain(detailToken);

  h.renderItemCount = 0;
  h.rowTextRenders.clear();

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-wg-repeat',
      scrollResetKey: 's-wg-repeat',
      focusedItemKey: workItem.key,
      focusedRequestKey: 'jump:2',
    }));
  });
  expect(focusedRowKeys()).toEqual([workItem.key]);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent ?? '').toContain(detailToken);
  expect(h.extraData).toBe(stableExtraData);
  expect(h.renderItemCount).toBe(0);
  expect(h.rowTextRenders.get('row-token:wg-repeat-u0') ?? 0).toBe(0);
  expect(h.rowTextRenders.get('row-token:wg-repeat-a1') ?? 0).toBe(0);
});

it('re-highlights and re-expands the same mounted WorkGroupCard after focus is cleared and jumped again', async () => {
  const { items, workItem, detailToken } = makeWorkGroupItems('wg-clear');
  const toggle = () => host.querySelector<HTMLElement>('[data-testid="message.workGroupToggle"]');

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-wg-clear',
      scrollResetKey: 's-wg-clear',
      focusedItemKey: null,
      focusedRequestKey: null,
    }));
  });
  expect(focusedRowKeys()).toEqual([]);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(host.textContent ?? '').not.toContain(detailToken);

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-wg-clear',
      scrollResetKey: 's-wg-clear',
      focusedItemKey: workItem.key,
      focusedRequestKey: 'jump:1',
    }));
  });
  expect(focusedRowKeys()).toEqual([workItem.key]);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent ?? '').toContain(detailToken);

  await act(async () => {
    toggle()!.click();
  });
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(host.textContent ?? '').not.toContain(detailToken);

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-wg-clear',
      scrollResetKey: 's-wg-clear',
      focusedItemKey: null,
      focusedRequestKey: null,
    }));
  });
  expect(focusedRowKeys()).toEqual([]);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(host.textContent ?? '').not.toContain(detailToken);

  await act(async () => {
    root.render(createElement(MessageRenderer, {
      items,
      sessionId: 's-wg-clear',
      scrollResetKey: 's-wg-clear',
      focusedItemKey: workItem.key,
      focusedRequestKey: 'jump:1',
    }));
  });
  expect(focusedRowKeys()).toEqual([workItem.key]);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent ?? '').toContain(detailToken);
});
