// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WindowGeometry } from '@/platform/windowGeometry';
import type { SubagentRunDetail } from '@cindy/maker-shared/subagent-workspace';

const state = vi.hoisted(() => ({
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  appState: 'active',
  geometry: null as WindowGeometry | null,
  platform: 'android',
  frame: null as { left: number; width: number; top: number; height: number } | null,
  paneWidth: 0,
  appStateListeners: new Set<(next: string) => void>(),
}));
vi.mock('lucide-react-native', () => ({ Check: () => null, ChevronDown: () => null, ChevronRight: () => null, CircleAlert: () => null, LoaderCircle: () => null, X: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: state.invoke }) }));
vi.mock('@/components/AppText', async () => {
  const React = await import('react');
  return {
    Text: ({ children, testID }: { children: React.ReactNode; testID?: string }) =>
      React.createElement('span', { 'data-testid': testID }, children),
    TextInput: ({ value, onChangeText, testID }: { value: string; onChangeText(v: string): void; testID?: string }) =>
      React.createElement('textarea', { 'data-testid': testID, value,
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => onChangeText(event.target.value) }),
  };
});
vi.mock('react-native', async () => {
  const React = await import('react');
  const box = ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children);
  return {
    Platform: { get OS() { return state.platform; } },
    useWindowDimensions: () => state.geometry ?? { width: 390, height: 844 },
    Modal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => visible ? box({ children }) : null,
    Animated: { View: box },
    KeyboardAvoidingView: box,
    ScrollView: ({ children, testID }: { children: React.ReactNode; testID?: string }) =>
      React.createElement('div', { 'data-testid': testID }, children),
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => true,
      addEventListener: () => ({ remove() {} }),
    },
    AppState: {
      get currentState() { return state.appState; },
      addEventListener: (_event: string, listener: (next: string) => void) => {
        state.appStateListeners.add(listener);
        return { remove: () => state.appStateListeners.delete(listener) };
      },
    },
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
    View: ({ children, style }: { children: React.ReactNode; style?: { position?: string; left?: number; width?: number; top?: number; height?: number } }) => {
      if (style?.position === 'absolute' && style.left !== undefined && style.width !== undefined && style.top !== undefined && style.height !== undefined) {
        state.frame = { left: style.left, width: style.width, top: style.top, height: style.height };
      }
      return box({ children });
    },
    Pressable: ({ children, onPress, testID }: { children: React.ReactNode; onPress(): void; testID?: string }) =>
      React.createElement('button', { 'data-testid': testID, onClick: onPress }, children),
  };
});
vi.mock('@/components/ErrorNotice', async () => {
  const React = await import('react');
  return { ErrorNotice: ({ message, actions }: { message: string; actions?: React.ReactNode }) =>
    React.createElement('div', { role: 'alert' }, message, actions) };
});
vi.mock('@/components/MobilePrimitives', async () => {
  const React = await import('react');
  return {
    MainWindowActionButton: ({ action }: { action: { label: string; disabled?: boolean; onPress?(): void; testID?: string } }) =>
      React.createElement('button', { 'data-testid': action.testID, disabled: action.disabled, onClick: action.onPress }, action.label),
    MainWindowOptionButton: ({ label, selected, onPress, testID }: { label: string; selected: boolean; onPress(): void; testID: string }) =>
      React.createElement('button', { 'data-testid': testID, 'aria-selected': selected, onClick: onPress }, label),
  };
});
vi.mock('../session/CompanionSheet', async importOriginal => {
  const React = await import('react');
  const { CompanionSheet } = await importOriginal<typeof import('../session/CompanionSheet')>();
  return { CompanionSheet: (props: React.ComponentProps<typeof CompanionSheet>) =>
    state.geometry ? React.createElement(CompanionSheet, props)
      : props.visible ? React.createElement('div', { 'data-prevent-dismiss': Boolean(props.preventDismiss) }, props.children) : null };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => state.geometry?.insets ?? { top: 0, left: 0, right: 0, bottom: 0 } }));
vi.mock('@/platform/AdaptiveWindowContext', async () => {
  const { createContext, createElement, useContext } = await import('react');
  const Viewport = createContext({ width: 0, height: 0 });
  return {
    useAdaptiveWindow: () => state.geometry,
    FloatingSheetContext: createContext(false),
    usePaneViewport: () => useContext(Viewport),
    PaneViewportProvider: ({ value, children }: { value: React.ContextType<typeof Viewport>; children: React.ReactNode }) => {
      state.paneWidth = value.width;
      return createElement(Viewport.Provider, { value }, children);
    },
  };
});
vi.mock('@/platform/gestureHandler', () => ({
  GestureHandlerRootView: ({ children }: { children: React.ReactNode }) => children,
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('react-native-reanimated', () => ({ default: { View: ({ children, testID }: { children: React.ReactNode; testID?: string }) =>
  <div data-testid={testID}>{children}</div> } }));
vi.mock('@/session/useContextSheetDrag', () => ({
  useContextSheetDrag: () => ({ gesture: { enabled: () => ({}) } }),
}));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/NativeBottomSheet', () => ({ NativeBottomSheet: () => null }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/session/useModalFadeLifecycle', () => ({ useModalFadeLifecycle: (visible: boolean) => ({
  mounted: visible, progress: { interpolate: () => 0 }, onShowStartIn() {},
}) }));
vi.mock('@/session/nativeModalPresentation', () => ({ useNativeSheetPresentation: () => ({
  markDismissed() {}, markShown() {},
}) }));
vi.mock('@/theme', () => {
  const colors = { textSecondary: '#444', textPrimary: '#111', border: '#aaa', surfaceElevated: '#fff', surfaceChip: '#eee' };
  return {
    useTheme: () => ({ colors }), iconSize: { sm: 12, md: 16 }, iconStroke: { regular: 1.5 },
    fontWeight: { regular: '400', medium: '500' },
    lineHeight: { caption: 18, bodySmall: 20 },
    radius: { pill: 99, container: 12 },
    spacing: { sm: 8, md: 12 },
    typeScale: { footnote: 13, bodySmall: 15 },
    useThemedStyles: (factory: (themeColors: Record<string, string>) => unknown) => factory(colors),
  };
});

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearPiSubagentSheetCache, PiSubagentControlSheet } from '@/session/PiSubagentControlSheet';

const run = {
  id: 'run-1', provider: 'pi', parentSessionId: 'parent', logicalAgentId: 'task-1',
  parentToolUseId: 'spawn-1', status: 'running', title: 'Research',
  children: [{ id: 'child-1', role: 'research', status: 'running', resultReady: false }],
  capabilities: { viewActivity: true, viewReturnedResult: true, viewFullTranscript: true,
    resume: true, steer: true, stop: true, parentContext: 'live' },
} as SubagentRunDetail;
const target = { provider: 'pi' as const, deviceId: 'desktop', sessionId: 'parent', runIdOrAlias: 'spawn-1' };
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  root = createRoot(host);
  state.geometry = null;
  state.platform = 'android';
  state.frame = null;
  state.paneWidth = 0;
  state.appState = 'active';
  state.appStateListeners.clear();
  state.invoke.mockReset();
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run } : { ok: true, controlled: 1 });
});
afterEach(() => { act(() => root.unmount()); vi.restoreAllMocks(); clearPiSubagentSheetCache(); setMobileAuthOwner(null); });

it('shows Codex tool progress as read-only activity', async () => {
  state.invoke.mockResolvedValue({ supported: true, run: {
    ...run, provider: 'codex', children: [], activity: [
      { sequence: 1, status: 'running', lastToolName: 'exec', summary: 'pnpm test' },
    ],
  } });
  await act(async () => root.render(<PiSubagentControlSheet target={{ ...target, provider: 'codex' }}
    visible parentIsPi={false} onClose={() => {}} onClosed={() => {}} />));
  expect(host.textContent).toContain('exec · pnpm test');
  expect(host.querySelector('[data-testid="piSubagent.draft"]')).toBeNull();
  expect(host.querySelector('[data-testid="piSubagent.stop"]')).toBeNull();
});

it('expands command output and reads the next page of child dialogue', async () => {
  state.invoke.mockImplementation(async (_device, channel, args) => {
    if (channel === 'local-db:subagent-runs:detail') return { supported: true, run: { ...run, provider: 'codex', status: 'completed', children: [] } };
    if (Array.isArray(args) && args[0]?.cursor) return { supported: true, tailCursor: '2', entries: [{ id: 'result', sequence: 2, role: 'subagent', content: 'Verified 42' }] };
    return { supported: true, nextCursor: '1', entries: [{ id: 'exec', sequence: 1, role: 'tool', toolName: 'exec', toolPhase: 'end', content: '42', toolInputJson: JSON.stringify(['/bin/zsh', '-lc', 'expr 17 + 25']) }] };
  });
  await act(async () => root.render(<PiSubagentControlSheet target={{ ...target, provider: 'codex' }}
    visible parentIsPi={false} onClose={() => {}} onClosed={() => {}} />));
  const press = async (text: string) => {
    const control = Array.from(host.querySelectorAll('button')).find(node => node.textContent?.includes(text));
    expect(control).toBeTruthy();
    await act(async () => control!.click());
  };
  expect(host.textContent).not.toContain('expr 17 + 25');
  await press('chat.agentActionRow.verb.ranCommand');
  expect(host.textContent).toContain('expr 17 + 25');
  expect(host.textContent).not.toContain('/bin/zsh');
  await press('devices.glance.showMore');
  expect(host.textContent).toContain('Verified 42');
});

it('reopens with the transcript page it already read, without waiting for another read', async () => {
  setMobileAuthOwner('owner');
  clearPiSubagentSheetCache();
  const completed = { ...run, provider: 'codex', status: 'completed', children: [] };
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run: completed }
    : { supported: true, tailCursor: '1', entries: [{ id: 'a', sequence: 1, role: 'subagent', content: 'Cached page text' }] });
  const codexTarget = { ...target, provider: 'codex' as const, runIdOrAlias: 'cache-reopen' };
  await act(async () => root.render(<PiSubagentControlSheet target={codexTarget}
    visible parentIsPi={false} onClose={() => {}} onClosed={() => {}} />));
  expect(host.textContent).toContain('Cached page text');
  act(() => root.unmount());

  state.invoke.mockImplementation(() => new Promise(() => {}));
  root = createRoot(host);
  await act(async () => root.render(<PiSubagentControlSheet target={codexTarget}
    visible parentIsPi={false} onClose={() => {}} onClosed={() => {}} />));
  expect(host.textContent).toContain('Cached page text');
});

it('keeps visible Claude history on a read failure and retries the revised transcript', async () => {
  let revision = 'before';
  let fail = false;
  const cursors: unknown[] = [];
  state.invoke.mockImplementation(async (_device, channel, args) => {
    if (channel === 'local-db:subagent-runs:detail') return { supported: true, run: {
      ...run, provider: 'claude-code', status: 'completed', transcriptRevision: revision, children: [],
    } };
    cursors.push(Array.isArray(args) ? args[0]?.cursor : undefined);
    if (fail) throw new Error('read timed out');
    return { supported: true, tailCursor: '5', entries: [
      { id: 'same', sequence: 5, role: 'subagent', content: revision === 'before' ? 'Initial summary' : 'Full result' },
    ] };
  });
  await act(async () => root.render(<PiSubagentControlSheet target={{ ...target, provider: 'claude-code' }}
    visible parentIsPi={false} onClose={() => {}} onClosed={() => {}} />));
  expect(host.textContent).toContain('Initial summary');
  await changeAppState('background');
  revision = 'after';
  fail = true;
  await changeAppState('active');
  expect(host.textContent).toContain('Initial summary');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('message.piSubagentControl.loadFailed');
  fail = false;
  await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(host.textContent).toContain('Full result');
  expect(host.textContent).not.toContain('Initial summary');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await changeAppState('background');
  await changeAppState('active');
  expect(cursors).toEqual([undefined, undefined, undefined]);
});

async function mount() {
  await act(async () => root.render(<PiSubagentControlSheet target={target} visible parentIsPi onClose={() => {}} onClosed={() => {}} />));
}
function button(testId: string) {
  const found = host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`Missing ${testId}`);
  return found;
}
function detailReads() {
  return state.invoke.mock.calls.filter(call => call[1] === 'local-db:subagent-runs:detail').length;
}
async function changeAppState(next: string) {
  await act(async () => {
    state.appState = next;
    for (const listener of state.appStateListeners) listener(next);
  });
}

it('preserves the running status and exact stop control after a failed receipt', async () => {
  await mount();
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run } : Promise.reject(Object.assign(new Error('stale'), { code: 'UNSUPPORTED_CAPABILITY' })));
  await act(async () => button('piSubagent.stop').click());
  expect(host.textContent).toContain('message.renderer.statusRunning');
  expect(button('piSubagent.stop').disabled).toBe(false);
  expect(host.textContent).toContain('message.piSubagentControl.controlFailed');
  expect(host.textContent).not.toContain('message.piSubagentControl.upgrade');
  expect(state.invoke.mock.calls.filter(call => call[1] === 'maker:pi-subagent:control')).toHaveLength(1);
});

it('reports only an absent channel as an update, keeping the stop entry available', async () => {
  await mount();
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run } : Promise.reject(Object.assign(new Error('old device'), { code: 'CHANNEL_NOT_ALLOWED' })));
  await act(async () => button('piSubagent.stop').click());
  expect(host.textContent).toContain('message.piSubagentControl.remoteStopUnsupported');
  expect(button('piSubagent.stop').disabled).toBe(false);
  expect(host.textContent).toContain('message.renderer.statusRunning');
});

it.each(['DEVICE_OFFLINE', 'INVOKE_TIMEOUT'])('reports %s separately and leaves the run running', async (code) => {
  await mount();
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run } : Promise.reject(Object.assign(new Error('transport error'), { code })));
  await act(async () => button('piSubagent.stop').click());
  expect(host.textContent).toContain('message.piSubagentControl.remoteStopUnreachable');
  expect(host.textContent).toContain('message.renderer.statusRunning');
  expect(button('piSubagent.stop').disabled).toBe(false);
});

it('explains why an ended child of a running parent has no control entry', async () => {
  state.invoke.mockImplementation(async () => ({ supported: true, run: {
    ...run, children: [{ ...run.children![0], status: 'completed' }],
  } }));
  await mount();
  expect(host.textContent).toContain('message.piSubagentControl.childEndedControlHint');
  expect(host.querySelector('[data-testid="piSubagent.stop"]')).toBeNull();
});

it('keeps the sheet dismissible while a control request is in flight', async () => {
  let finishStop: ((value: unknown) => void) | undefined;
  await mount();
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run } : new Promise(resolve => { finishStop = resolve; }));
  act(() => button('piSubagent.stop').click());
  expect(host.firstElementChild?.getAttribute('data-prevent-dismiss')).toBe('false');
  await act(async () => finishStop?.({ ok: true, controlled: 1 }));
});

it('does not clear a direction while the Host has not accepted it', async () => {
  await mount();
  const draft = host.querySelector<HTMLTextAreaElement>('[data-testid="piSubagent.draft"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(draft, 'Follow this up');
    draft.dispatchEvent(new Event('input', { bubbles: true }));
  });
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run } : { ok: false, controlled: 0 });
  await act(async () => button('piSubagent.followUp').click());
  expect(host.querySelector<HTMLTextAreaElement>('[data-testid="piSubagent.draft"]')?.value).toBe('Follow this up');
  expect(host.textContent).toContain('message.piSubagentControl.controlFailed');
});

it('stops detail reads in the background and refreshes on return', async () => {
  let releaseSlowRead: ((value: unknown) => void) | undefined;
  let readCount = 0;
  state.invoke.mockImplementation(async (_device, channel) => {
    if (channel !== 'local-db:subagent-runs:detail') return { ok: true, controlled: 1 };
    readCount++;
    if (readCount === 2) return new Promise(resolve => { releaseSlowRead = resolve; });
    return { supported: true, run };
  });
  await mount();
  expect(detailReads()).toBe(1);
  // real-wait: let the production one-second poll enter its slow Device Link read.
  await new Promise(resolve => setTimeout(resolve, 1_100));
  expect(detailReads()).toBe(2);
  await changeAppState('background');
  await act(async () => { releaseSlowRead?.({ supported: true, run: { ...run, status: 'completed' } }); });
  expect(host.textContent).toContain('message.renderer.statusRunning');
  // real-wait: prove the actual timer stays stopped for a full poll interval in the background.
  await new Promise(resolve => setTimeout(resolve, 1_100));
  expect(detailReads()).toBe(2);
  await changeAppState('active');
  expect(detailReads()).toBe(3);
  expect(host.textContent).toContain('message.renderer.statusRunning');
});

it('waits for an in-flight poll before refreshing after a control write', async () => {
  let releaseSlowRead: ((value: unknown) => void) | undefined;
  let readCount = 0;
  state.invoke.mockImplementation(async (_device, channel) => {
    if (channel !== 'local-db:subagent-runs:detail') return { ok: true, controlled: 1 };
    readCount++;
    if (readCount === 2) return new Promise(resolve => { releaseSlowRead = resolve; });
    return { supported: true, run: readCount === 3 ? { ...run, status: 'completed' } : run };
  });
  await mount();
  // real-wait: let the production poll begin before sending a concurrent control write.
  await new Promise(resolve => setTimeout(resolve, 1_100));
  expect(detailReads()).toBe(2);
  await act(async () => button('piSubagent.stop').click());
  expect(detailReads()).toBe(2);
  await act(async () => { releaseSlowRead?.({ supported: true, run }); });
  await vi.waitFor(() => expect(detailReads()).toBe(3));
  expect(host.textContent).toContain('message.renderer.statusCompleted');
});

it('coalesces retries while a detail read is still in flight', async () => {
  let releaseSlowRead: ((value: unknown) => void) | undefined;
  let readCount = 0;
  state.invoke.mockImplementation(async (_device, channel) => {
    if (channel !== 'local-db:subagent-runs:detail') return { ok: true, controlled: 1 };
    readCount++;
    if (readCount === 1) throw new Error('temporary read failure');
    if (readCount === 2) return new Promise(resolve => { releaseSlowRead = resolve; });
    return { supported: true, run };
  });
  await mount();
  const retry = Array.from(host.querySelectorAll('button')).find(item => item.textContent === 'chat.retry');
  expect(retry).toBeTruthy();
  await act(async () => { retry?.click(); retry?.click(); });
  expect(detailReads()).toBe(2);
  await act(async () => { releaseSlowRead?.({ supported: true, run }); });
  await vi.waitFor(() => expect(detailReads()).toBe(3));
  expect(host.textContent).toContain('message.renderer.statusRunning');
});

function transcriptWindow(width: number, hinge?: number, height = 670): WindowGeometry {
  return { width, height, insets: { left: 4, right: 8, top: 20, bottom: 26 }, barEdge: 'none',
    regularWidth: width >= 600, regularHeight: height >= 600, reservedRegionsSupported: true,
    regions: hinge === undefined ? [] : [{ kind: 'division', x: hinge, y: 0, width: 24, height }] };
}
it('keeps an expanded child transcript visible when a trailing pane collapses against a hinge', async () => {
  state.geometry = transcriptWindow(1100, 535);
  const codex = { ...target, provider: 'codex' as const };
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run: { ...run, provider: 'codex', status: 'completed', children: [] } }
    : { supported: true, tailCursor: '1', entries: [{ id: 'exec', sequence: 1, role: 'tool', toolName: 'exec', toolPhase: 'end', content: 'Retained tool output', toolInputJson: JSON.stringify(['echo fixture']) }] });
  const render = () => act(async () => root.render(<PiSubagentControlSheet target={codex} visible parentIsPi={false}
    onClose={() => {}} onClosed={() => {}} />));
  await render();
  expect(state.frame).toMatchObject({ left: 579, width: 493 });
  const sheet = host.querySelector('[data-testid="piSubagent.sheet"]')!;
  const logScroll = sheet.querySelector('[data-testid="piSubagent.sheet.scroll"]')!;
  const tool = Array.from(host.querySelectorAll('button')).find(node => node.textContent?.includes('chat.agentActionRow.verb.ranCommand'))!;
  await act(async () => tool.click());
  expect(host.textContent).toContain('Retained tool output');
  const reads = detailReads();
  state.geometry = transcriptWindow(760, 700);
  await render();
  const moved = state.frame!;
  expect(moved.width).toBeGreaterThan(240);
  expect(moved.left + moved.width).toBeLessThanOrEqual(700);
  expect(state.paneWidth).toBe(moved.width);
  expect(host.querySelector('[data-testid="piSubagent.sheet"]')).toBe(sheet);
  expect(sheet.querySelector('[data-testid="piSubagent.sheet.scroll"]')).toBe(logScroll);
  expect(logScroll.textContent).toContain('Retained tool output');
  expect(logScroll.contains(tool)).toBe(true);
  expect(detailReads()).toBe(reads);
  state.geometry = transcriptWindow(760, 65);
  await render();
  expect(state.frame!.left).toBeGreaterThanOrEqual(89);
  expect(host.contains(tool)).toBe(true);
});

it.each(['android', 'ios'])('keeps the ordinary %s phone presentation for subagent details', async platform => {
  state.platform = platform;
  state.geometry = { ...transcriptWindow(390, undefined, 844), insets: { left: 0, right: 0, top: 20, bottom: 26 } };
  await mount();
  expect(state.frame).toBeNull();
  expect(state.paneWidth).toBe(390);
});

it('does not apply Android fold placement to the iOS subagent sheet', async () => {
  state.platform = 'ios';
  state.geometry = transcriptWindow(760, 700);
  await mount();
  expect(state.frame).toMatchObject({ left: 738, width: 0 });
});
