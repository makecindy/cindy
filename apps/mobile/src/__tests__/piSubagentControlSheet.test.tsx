// @vitest-environment jsdom
/**
 * Test value: a failed remote stop keeps the host's running state and its exact
 * stop target; an absent old channel asks for an update, while an active-run
 * UNSUPPORTED_CAPABILITY does not. The wire adapter test does not exercise the
 * user's actual sheet. Minimal failure: reject one stop after the tap; unit UI tier.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubagentRunDetail } from '@cindy/maker-shared/subagent-workspace';

const state = vi.hoisted(() => ({ invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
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
    StyleSheet: { create: (styles: unknown) => styles },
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
  return { MainWindowActionButton: ({ action }: { action: { label: string; disabled?: boolean; onPress?(): void; testID?: string } }) =>
    React.createElement('button', { 'data-testid': action.testID, disabled: action.disabled, onClick: action.onPress }, action.label) };
});
vi.mock('../session/CompanionSheet', async () => {
  const React = await import('react');
  return { CompanionSheet: ({ visible, children }: { visible: boolean; children: React.ReactNode }) =>
    visible ? React.createElement('div', null, children) : null };
});
vi.mock('@/theme', () => {
  const colors = { textSecondary: '#444', textPrimary: '#111', border: '#aaa', surfaceElevated: '#fff', surfaceChip: '#eee' };
  return {
    fontWeight: { regular: '400', medium: '500' },
    lineHeight: { caption: 18, bodySmall: 20 },
    radius: { pill: 99, container: 12 },
    spacing: { sm: 8, md: 12 },
    typeScale: { footnote: 13, bodySmall: 15 },
    useThemedStyles: (factory: (themeColors: Record<string, string>) => unknown) => factory(colors),
  };
});

import { PiSubagentControlSheet } from '@/session/PiSubagentControlSheet';

const run = {
  id: 'run-1', provider: 'pi', parentSessionId: 'parent', logicalAgentId: 'task-1',
  parentToolUseId: 'spawn-1', status: 'running', title: 'Research',
  children: [{ id: 'child-1', role: 'research', status: 'running', resultReady: false }],
  capabilities: { viewActivity: true, viewReturnedResult: true, viewFullTranscript: true,
    resume: true, steer: true, stop: true, parentContext: 'live' },
} as SubagentRunDetail;
const target = { deviceId: 'desktop', sessionId: 'parent', runIdOrAlias: 'spawn-1' };
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  root = createRoot(host);
  state.invoke.mockReset();
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:subagent-runs:detail'
    ? { supported: true, run } : { ok: true, controlled: 1 });
});
afterEach(() => { act(() => root.unmount()); vi.restoreAllMocks(); });

async function mount() {
  await act(async () => root.render(<PiSubagentControlSheet target={target} visible parentIsPi onClose={() => {}} onClosed={() => {}} />));
}
function button(testId: string) {
  const found = host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`Missing ${testId}`);
  return found;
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
  expect(host.textContent).toContain('message.piSubagentControl.upgrade');
  expect(button('piSubagent.stop').disabled).toBe(false);
  expect(host.textContent).toContain('message.renderer.statusRunning');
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
