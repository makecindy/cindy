// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubagentRunDetail } from '@cindy/maker-shared/subagent-workspace';

const state = vi.hoisted(() => ({
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  appState: 'active',
  appStateListeners: new Set<(next: string) => void>(),
}));
vi.mock('lucide-react-native', () => ({ Check: () => null, ChevronDown: () => null, ChevronRight: () => null, CircleAlert: () => null, LoaderCircle: () => null }));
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
  return {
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
    StyleSheet: { create: (styles: unknown) => styles },
    Animated: {
      View: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
      Value: class { setValue() {} interpolate() { return '0deg'; } },
      timing: () => ({ start: (done?: (result: { finished: boolean }) => void) => done?.({ finished: true }), stop() {} }),
    },
    Easing: { out: (curve: unknown) => curve, quad: (progress: number) => progress },
    View: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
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
vi.mock('../session/CompanionSheet', async () => {
  const React = await import('react');
  return { CompanionSheet: ({ visible, children, preventDismiss }: { visible: boolean; children: React.ReactNode; preventDismiss?: boolean }) =>
    visible ? React.createElement('div', { 'data-prevent-dismiss': Boolean(preventDismiss) }, children) : null };
});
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
    const control = [...host.querySelectorAll('button')].find(node => node.textContent?.includes(text));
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

function childDraftInput() {
  const field = () => host.querySelector<HTMLTextAreaElement>('[data-testid="piSubagent.draft"]')!;
  const edit = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field(), text);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
  return { field, edit };
}

it.each(['same-session', 'same-role', 'ambiguous'] as const)('restores only a uniquely identified child draft after a refresh (%s)', async mode => {
  const first = run.children![0]!;
  const sibling = { ...first, id: 'other' };
  let children = [first, sibling];
  state.invoke.mockImplementation(async (_device, channel) => {
    if (channel === 'local-db:subagent-runs:detail') return { supported: true, run: { ...run, children } };
    if (channel === 'maker:pi-subagent:control') return { ok: true, controlled: 1 };
    return { supported: true, entries: [] };
  });
  await mount();
  const select = (index: number) => act(() => host.querySelectorAll<HTMLButtonElement>('[data-testid="piSubagent.child"]')[index]!.click());
  const { field, edit } = childDraftInput();
  select(2);
  edit('Second');
  select(1);
  edit('First');
  await changeAppState('background');
  children = [
    { ...sibling, identityAliases: mode === 'ambiguous' ? [first.id] : [] },
    { ...first, id: 'next', identityAliases: mode === 'same-role' ? [] : [first.id] },
  ];
  await changeAppState('active');
  if (mode !== 'same-session') select(2);
  expect(field().value).toBe(mode === 'same-session' ? 'First' : '');
  if (mode === 'same-session') {
    await act(async () => button('piSubagent.followUp').click());
    expect(state.invoke.mock.calls.filter(call => call[1] === 'maker:pi-subagent:control').map(call => call[2]))
      .toEqual([[expect.objectContaining({ action: 'follow_up', childId: 'next', message: 'First' })]]);
    expect(field().value).toBe('');
  }
  select(1);
  expect(field().value).toBe('Second');
});

it.each([
  { accepted: true, edited: false, expected: '' },
  { accepted: true, edited: true, expected: 'Next draft' },
  { accepted: false, edited: false, expected: 'First' },
])('keeps drafts separate during a child ID change (accepted: $accepted, edited: $edited)', async ({ accepted, edited, expected }) => {
  vi.useFakeTimers();
  try {
    const first = run.children![0]!;
    let child = first;
    let finish!: () => void;
    const receipt = new Promise(resolve => { finish = () => resolve({ ok: accepted, controlled: accepted ? 1 : 0 }); });
    state.invoke.mockImplementation(async (_device, channel) => {
      if (channel === 'local-db:subagent-runs:detail') return { supported: true, run: { ...run, children: [child] } };
      if (channel === 'maker:pi-subagent:control') return receipt;
      return { supported: true, entries: [] };
    });
    await mount();
    const { field, edit } = childDraftInput();
    edit('First');
    act(() => button('piSubagent.followUp').click());
    child = { ...first, id: 'next', identityAliases: [first.id] };
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    if (edited) edit('Next draft');
    await act(async () => finish());
    expect(field().value).toBe(expected);
    expect(state.invoke.mock.calls.filter(call => call[1] === 'maker:pi-subagent:control').map(call => call[2]))
      .toEqual([[expect.objectContaining({ childId: first.id, message: 'First' })]]);
  } finally {
    vi.useRealTimers();
  }
});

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

async function typeDraft(value: string) {
  const draft = host.querySelector<HTMLTextAreaElement>('[data-testid="piSubagent.draft"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(draft, value);
    draft.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function controlActions() {
  return state.invoke.mock.calls.filter(call => call[1] === 'maker:pi-subagent:control')
    .map(call => (call[2] as Array<{ action: string }>)[0]!.action);
}
async function mountWithPendingReplies(current: SubagentRunDetail = run) {
  const controls: Array<(value: unknown) => void> = [];
  const reads: Array<{ resolve(value: unknown): void; reject(cause: Error): void }> = [];
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run: current } : { supported: true, entries: [] });
  await mount();
  state.invoke.mockImplementation((_device, channel) => new Promise((resolve, reject) => {
    if (channel === 'maker:pi-subagent:control') controls.push(resolve);
    else if (channel === 'local-db:subagent-runs:detail') reads.push({ resolve, reject });
    else resolve({ supported: true, entries: [] });
  }));
  return { controls, reads };
}

it.each([['steer', 'steer'], ['followUp', 'follow_up']])('allows stop once %s is accepted, without waiting for the refresh', async (id, action) => {
  const { controls, reads } = await mountWithPendingReplies();
  await typeDraft('Check the tests too');
  await act(async () => button(`piSubagent.${id}`).click());
  expect(button('piSubagent.stop').disabled).toBe(true);
  await act(async () => button('piSubagent.stop').click());
  expect(controlActions()).toEqual([action]);

  await act(async () => controls[0]!({ ok: true, controlled: 1 }));
  expect(reads).toHaveLength(1);
  expect(host.querySelector<HTMLTextAreaElement>('[data-testid="piSubagent.draft"]')?.value).toBe('');
  expect(button('piSubagent.stop').disabled).toBe(false);
  await act(async () => button('piSubagent.stop').click());
  expect(controlActions()).toEqual([action, 'stop']);

  await act(async () => controls[1]!({ ok: true, controlled: 1 }));
  await act(async () => reads[0]!.resolve({ supported: true, run: { ...run, status: 'failed' } }));
  expect(host.textContent).toContain('message.renderer.statusRunning');
  expect(reads).toHaveLength(2);
  await act(async () => reads[1]!.resolve({ supported: true, run: { ...run, status: 'stopped' } }));
  expect(host.textContent).toContain('message.renderer.statusStopped');
});

it('reports a failed refresh after an accepted direction as a load failure only', async () => {
  const { controls, reads } = await mountWithPendingReplies();
  await typeDraft('Check the tests too');
  await act(async () => button('piSubagent.steer').click());
  await act(async () => controls[0]!({ ok: true, controlled: 1 }));
  await act(async () => reads[0]!.reject(new Error('read timed out')));
  expect(host.textContent).toContain('message.piSubagentControl.loadFailed');
  expect(host.textContent).not.toContain('message.piSubagentControl.controlFailed');
});

it('keeps a pending refresh out of the run opened next', async () => {
  const { controls, reads } = await mountWithPendingReplies();
  await typeDraft('Check the tests too');
  await act(async () => button('piSubagent.steer').click());
  await act(async () => controls[0]!({ ok: true, controlled: 1 }));
  await act(async () => root.render(<PiSubagentControlSheet target={{ ...target, runIdOrAlias: 'spawn-2' }}
    visible parentIsPi onClose={() => {}} onClosed={() => {}} />));
  await act(async () => reads[1]!.resolve({ supported: true, run: { ...run, id: 'run-2' } }));
  await act(async () => reads[0]!.resolve({ supported: true, run: { ...run, status: 'failed' } }));
  expect(host.textContent).toContain('message.renderer.statusRunning');
});

it.each([
  ['stop', run],
  ['resume', { ...run, status: 'completed' } as SubagentRunDetail],
])('keeps %s locked until the refresh shows the new run status', async (action, current) => {
  const { controls, reads } = await mountWithPendingReplies(current);
  if (action === 'resume') await typeDraft('Continue');
  await act(async () => button(`piSubagent.${action}`).click());
  await act(async () => controls[0]!({ ok: true, controlled: 1 }));
  if (action === 'resume') await typeDraft('Continue again');
  expect(button(`piSubagent.${action}`).disabled).toBe(true);
  await act(async () => reads[0]!.resolve({ supported: true, run: current }));
  await vi.waitFor(() => expect(button(`piSubagent.${action}`).disabled).toBe(false));
  expect(controlActions()).toEqual([action]);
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
  const retry = [...host.querySelectorAll('button')].find(item => item.textContent === 'chat.retry');
  expect(retry).toBeTruthy();
  await act(async () => { retry?.click(); retry?.click(); });
  expect(detailReads()).toBe(2);
  await act(async () => { releaseSlowRead?.({ supported: true, run }); });
  await vi.waitFor(() => expect(detailReads()).toBe(3));
  expect(host.textContent).toContain('message.renderer.statusRunning');
});

function mockModelDetail(detail: unknown) {
  state.invoke.mockImplementation(async (_device, channel) => {
    if (channel === 'local-db:subagent-runs:detail') return { supported: true, run: detail };
    if (channel === 'local-db:subagent-runs:transcript') return { supported: true, entries: [] };
    throw new Error('Unexpected request in model display fixture');
  });
}
const detailModelText = () => host.querySelector('[data-testid="piSubagent.model"]')?.textContent;
const unknownDetailModel = 'message.systemCard.modelLabel: message.usageCost.unknownModel';

it('subagent detail model uses only the single Pi child recorded model without another request', async () => {
  mockModelDetail({
    ...run, model: 'parent-model-not-the-child',
    children: [{ ...run.children![0], model: '  fixture-child-model  ' }],
  });
  await mount();
  expect(detailModelText()).toBe('message.systemCard.modelLabel: fixture-child-model');
  expect(host.textContent).not.toContain('parent-model-not-the-child');
  expect(detailReads()).toBe(1);
  expect(state.invoke.mock.calls.every(call =>
    call[1] === 'local-db:subagent-runs:detail' || call[1] === 'local-db:subagent-runs:transcript',
  )).toBe(true);
});

it('subagent detail model follows only the locally selected Pi child and keeps the overview unknown', async () => {
  mockModelDetail({
    ...run, model: 'aggregate-model-not-a-child',
    children: [
      { ...run.children![0], id: 'first', title: 'First fixture child', model: 'fixture-model-a' },
      { ...run.children![0], id: 'second', title: 'Second fixture child', model: 'fixture-model-b' },
      { ...run.children![0], id: 'third', title: 'Unrecorded fixture child' },
    ],
  });
  await mount();
  const requests = state.invoke.mock.calls.length;
  expect(detailModelText()).toBe(unknownDetailModel);
  const choose = async (label: string) => {
    const item = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="piSubagent.child"]')]
      .find(option => option.textContent === label);
    expect(item).toBeTruthy();
    await act(async () => item!.click());
  };
  await choose('First fixture child');
  expect(detailModelText()).toBe('message.systemCard.modelLabel: fixture-model-a');
  await choose('Second fixture child');
  expect(detailModelText()).toBe('message.systemCard.modelLabel: fixture-model-b');
  await choose('Unrecorded fixture child');
  expect(detailModelText()).toBe(unknownDetailModel);
  await choose('message.piSubagentControl.overview');
  expect(detailModelText()).toBe(unknownDetailModel);
  expect(host.textContent).not.toContain('aggregate-model-not-a-child');
  expect(state.invoke.mock.calls).toHaveLength(requests);
});

it.each([
  ['missing', undefined],
  ['null', null],
  ['blank', '   '],
])('subagent detail model leaves an %s Pi model unrecorded', async (_label, model) => {
  mockModelDetail({
    ...run, model: 'parent-model-not-a-fallback',
    children: [{ ...run.children![0], model }],
  });
  await mount();
  expect(detailModelText()).toBe(unknownDetailModel);
  expect(host.textContent).not.toContain('parent-model-not-a-fallback');
});

it('subagent detail model does not infer a non-Pi model from run or child metadata', async () => {
  mockModelDetail({
    ...run, provider: 'codex', model: 'unproven-run-model',
    children: [{ ...run.children![0], model: 'unproven-child-model' }],
  });
  await act(async () => root.render(<PiSubagentControlSheet target={{ ...target, provider: 'codex' }}
    visible parentIsPi={false} onClose={() => {}} onClosed={() => {}} />));
  expect(detailModelText()).toBe(unknownDetailModel);
  expect(host.textContent).not.toContain('unproven-run-model');
  expect(host.textContent).not.toContain('unproven-child-model');
  expect(host.querySelector('[data-testid="piSubagent.stop"]')).toBeNull();
});
