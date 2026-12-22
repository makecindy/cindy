// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileGoalStatusPayload } from '@cindy/maker-shared/device-link-contract';
import { partnerSessionIdentityKey } from '@cindy/maker-shared/partner-workspace-tasks';
import { ContextSheetGoalCreateForm, ContextSheetGoalView } from '@/session/ContextSheetGoalView';
import {
  ContextSheetGoalCreateForm as NativeGoalCreateForm,
  ContextSheetGoalView as NativeGoalView,
} from '@/session/ContextSheetGoalView.ios';
import * as goalDraft from '@/session/contextSheetGoalDraft';
import { remoteSessionStore } from '@/session/remoteSessionStore';

type AnyProps = Record<string, any>;
const native = vi.hoisted(() => ({
  controls: new Map<string, AnyProps>(),
  menus: new Map<string, { onAction: (id: string) => void }>(),
}));
vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  Pressable: ({ children, onPress, testID, disabled, accessibilityState }: AnyProps) => (
    <button
      data-testid={testID}
      disabled={disabled}
      aria-busy={accessibilityState?.busy}
      aria-expanded={accessibilityState?.expanded}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  View: ({ children, testID }: AnyProps) => <div data-testid={testID}>{children}</div>,
}));
vi.mock('lucide-react-native', () => ({
  Check: () => null,
  ChevronDown: () => null,
  ChevronRight: () => null,
  ChevronsUpDown: () => null,
  CircleAlert: () => null,
  Info: () => null,
  X: () => null,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/theme', () => {
  const colors = new Proxy({}, { get: (_target, key) => String(key) });
  return {
    fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
    useTheme: () => ({ colors }),
    useThemedStyles: (factory: (c: unknown) => unknown) => factory(colors),
  };
});
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: AnyProps) => <span data-testid={testID}>{children}</span>,
  TextInput: ({ value, onChangeText, testID, accessibilityLabel }: AnyProps) => (
    <input
      aria-label={accessibilityLabel}
      data-testid={testID}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
      value={value ?? ''}
    />
  ),
}));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children, testID, onAction }: AnyProps) => {
    native.menus.set(testID, { onAction });
    return <div data-testid={testID}>{children}</div>;
  },
  usesNativePullDownMenu: () => true,
}));
vi.mock('@/platform/chrome/nativeGlassButtonStyle.ios', () => ({ useNativeGlassButtonStyle: () => [] }));
vi.mock('@/session/goalStatusLabel', () => ({
  GOAL_STATUS_LABEL: {},
  goalReasonText: () => null,
  goalStatusLabel: (status: string) => `status:${status}`,
}));
vi.mock('@expo/ui/swift-ui', async () => {
  const React = await import('react');
  const control = (p: AnyProps) => {
    if (p.testID) native.controls.set(p.testID, p);
    return React.createElement('div', { 'data-testid': p.testID }, p.children);
  };
  return {
    Section: control, VStack: control, HStack: control, RNHostView: control, Button: control,
    DisclosureGroup: control, Picker: control, ProgressView: control, Text: control, TextField: control,
    useNativeState: (initial: string) => React.useRef({
      value: initial,
      get() { return this.value; },
      set(value: string) { this.value = value; },
    }).current,
  };
});
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries(
    ['listRowBackground', 'listRowInsets', 'listRowSeparator', 'fixedSize', 'buttonBorderShape', 'controlSize', 'accessibilityHint', 'accessibilityLabel', 'buttonStyle', 'contentShape', 'disabled', 'font', 'foregroundStyle', 'frame', 'lineLimit', 'pickerStyle', 'tag', 'tint'].map(key => [key, (value: any) => ({ [key]: value })]),
  ),
  shapes: { rectangle: () => ({}) },
}));

const OBJECTIVE = 'Ship the login fix';
const ACTIVE_GOAL = { status: 'active', objective: '写完文档', turnsUsed: 1, tokensUsed: 5, maxTurns: null, budgetTokens: null, lastReason: null };
const STORE_GOAL: MobileGoalStatusPayload = {
  sessionId: '', status: 'active', objective: '写完文档', turnsUsed: 1, tokensUsed: 5, maxTurns: null, noProgressLimit: null,
  budgetTokens: null, usageResetAt: null, startedAt: 0, lastReason: null,
};
const storeGoal = (sessionId: string): MobileGoalStatusPayload => ({ ...STORE_GOAL, sessionId });
const taskKey = (deviceId: string | null | undefined, sessionId: string) =>
  partnerSessionIdentityKey({ id: sessionId, deviceLinkDeviceId: deviceId });
const draftKey = (deviceId: string, sessionId: string) => {
  const build = goalDraft.goalFormDraftKey;
  expect(build).toBeTypeOf('function');
  return build(deviceId, sessionId);
};
const base = () => ({ busy: false, error: null, onSetGoal });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let host: HTMLDivElement;
let onSetGoal: ReturnType<typeof vi.fn>;
const mount = (node: ReactNode) => {
  host = document.createElement('div');
  root = createRoot(host);
  act(() => root!.render(node));
};
const unmount = () => {
  act(() => root!.unmount());
  root = null;
  native.controls.clear();
};
const mountForm = (props: AnyProps) => mount(createElement(ContextSheetGoalCreateForm, { ...base(), ...props } as never));
const mountView = (props: AnyProps) => mount(createElement(ContextSheetGoalView, {
  ...base(), onClearGoal: vi.fn(), onPauseGoal: vi.fn(), onResumeGoal: vi.fn(), ...props,
} as never));
const mountNativeForm = (props: AnyProps) => mount(createElement(NativeGoalCreateForm, { ...base(), ...props } as never));
const mountNativeView = (props: AnyProps) => mount(createElement(NativeGoalView, {
  ...base(), onClearGoal: vi.fn(), onPauseGoal: vi.fn(), onResumeGoal: vi.fn(), ...props,
} as never));
const byId = (testID: string) => host.querySelector(`[data-testid="${testID}"]`) as HTMLElement | null;
beforeEach(() => {
  native.controls.clear();
  native.menus.clear();
  onSetGoal = vi.fn();
  remoteSessionStore.clear();
});
afterEach(() => { if (root) unmount(); });

describe('ContextSheetGoalView.tsx (non-iOS form) keeps the goal draft across unmounts', () => {
  const input = () => byId('contextSheet.goalObjectiveInput') as HTMLInputElement;
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const click = (testID: string) => act(() => (byId(testID) as HTMLButtonElement).click());

  it('restores the typed objective when remounted with the same draft key', () => {
    mountForm({ draftKey: 's1' });
    type(OBJECTIVE);
    expect(input().value).toBe(OBJECTIVE);
    unmount();
    mountForm({ draftKey: 's1' });
    expect(input().value).toBe(OBJECTIVE);
  });

  it('keeps the advanced limits with the draft but not the open state', () => {
    mountForm({ draftKey: 's2' });
    type(OBJECTIVE);
    click('contextSheet.goalAdvancedToggle');
    act(() => native.menus.get('contextSheet.goalMaxTurnsOptions.menu')!.onAction('20'));
    unmount();
    mountForm({ draftKey: 's2' });
    expect(input().value).toBe(OBJECTIVE);
    expect(byId('contextSheet.goalAdvancedToggle')!.getAttribute('aria-expanded')).toBe('false');
    click('contextSheet.goalStartButton');
    expect(onSetGoal).toHaveBeenCalledExactlyOnceWith({
      objective: OBJECTIVE,
      limits: { maxTurns: 20, budgetTokens: null, noProgressLimit: 3 },
    });
  });

  it('starts from initial under a different draft key or without one', () => {
    mountForm({ draftKey: 's3' });
    type(OBJECTIVE);
    unmount();
    mountForm({ draftKey: 's3-other', initial: { objective: 'from composer' } });
    expect(input().value).toBe('from composer');
    unmount();
    mountForm({ initial: { objective: 'from composer' } });
    expect(input().value).toBe('from composer');
  });

  it('stores nothing before the first change, so a newer initial objective still wins', () => {
    mountForm({ draftKey: 's4', initial: { objective: 'from composer A' } });
    expect(input().value).toBe('from composer A');
    unmount();
    mountForm({ draftKey: 's4', initial: { objective: 'from composer B' } });
    expect(input().value).toBe('from composer B');
  });

  it('mounting the view with an active goal clears the draft', () => {
    mountForm({ draftKey: 's5' });
    type(OBJECTIVE);
    unmount();
    mountView({ draftKey: 's5', goal: null });
    expect(input().value).toBe(OBJECTIVE);
    unmount();
    mountView({ draftKey: 's5', goal: ACTIVE_GOAL });
    expect(byId('contextSheet.goalObjectiveText')!.textContent).toBe('写完文档');
    expect(byId('contextSheet.goalObjectiveInput')).toBeNull();
    unmount();
    mountView({ draftKey: 's5', goal: null });
    expect(input().value).toBe('');
  });

  it('a successful onSetGoal clears the draft', () => {
    mountView({ draftKey: 's6', goal: null });
    type(OBJECTIVE);
    unmount();
    mountView({ draftKey: 's6', goal: null });
    expect(input().value).toBe(OBJECTIVE);
    click('contextSheet.goalStartButton');
    expect(onSetGoal).toHaveBeenCalledExactlyOnceWith({ objective: OBJECTIVE });
    unmount();
    mountView({ draftKey: 's6', goal: null });
    expect(input().value).toBe('');
  });

  it('submits without limits after a restore when the limits were never touched', () => {
    mountForm({ draftKey: 's7' });
    type(OBJECTIVE);
    unmount();
    mountForm({ draftKey: 's7' });
    expect(input().value).toBe(OBJECTIVE);
    click('contextSheet.goalStartButton');
    expect(onSetGoal).toHaveBeenCalledExactlyOnceWith({ objective: OBJECTIVE });
  });

  it('keeps drafts apart when two hosts expose the same task id', () => {
    mountForm({ draftKey: draftKey('host-a', 'shared') });
    type(OBJECTIVE);
    unmount();
    mountForm({ draftKey: draftKey('host-b', 'shared') });
    expect(input().value).toBe('');
    click('contextSheet.goalStartButton');
    expect(onSetGoal).not.toHaveBeenCalled();
    unmount();
    mountView({ draftKey: draftKey('host-b', 'shared'), goal: ACTIVE_GOAL });
    unmount();
    mountForm({ draftKey: draftKey('host-a', 'shared') });
    expect(input().value).toBe(OBJECTIVE);
  });

  it('drops the objective and the custom limits when a goal is set and cleared while the form is unmounted', () => {
    mountForm({ draftKey: taskKey('host-a', 's8') });
    type(OBJECTIVE);
    click('contextSheet.goalAdvancedToggle');
    act(() => native.menus.get('contextSheet.goalMaxTurnsOptions.menu')!.onAction('20'));
    unmount();
    mountForm({ draftKey: taskKey('host-a', 's8') });
    expect(input().value).toBe(OBJECTIVE);
    unmount();
    remoteSessionStore.setGoalStatus('s8', storeGoal('s8'));
    remoteSessionStore.setGoalStatus('s8', null);
    mountForm({ draftKey: taskKey('host-a', 's8') });
    expect(input().value).toBe('');
    type('Fresh objective');
    click('contextSheet.goalStartButton');
    expect(onSetGoal).toHaveBeenCalledExactlyOnceWith({ objective: 'Fresh objective' });
  });

  it('keeps the draft when a status read finds no goal', () => {
    mountForm({ draftKey: taskKey('host-a', 's9') });
    type(OBJECTIVE);
    unmount();
    remoteSessionStore.setGoalStatus('s9', null);
    mountForm({ draftKey: taskKey('host-a', 's9') });
    expect(input().value).toBe(OBJECTIVE);
  });
});

describe('ContextSheetGoalView.ios.tsx (iOS native form) keeps the goal draft across unmounts', () => {
  const control = (id: string) => native.controls.get(`contextSheet.${id}`)!;
  const typeNative = (value: string) => act(() => {
    control('goalObjectiveInput').text.set(value);
    control('goalObjectiveInput').onTextChange(value);
  });
  const objective = () => control('goalObjectiveInput').text.get() as string;

  it('restores the typed objective when remounted with the same draft key', () => {
    mountNativeForm({ draftKey: 'n1' });
    typeNative(OBJECTIVE);
    expect(objective()).toBe(OBJECTIVE);
    unmount();
    mountNativeForm({ draftKey: 'n1' });
    expect(objective()).toBe(OBJECTIVE);
  });

  it('starts from initial under a different draft key', () => {
    mountNativeForm({ draftKey: 'n2' });
    typeNative(OBJECTIVE);
    unmount();
    mountNativeForm({ draftKey: 'n2-other', initial: { objective: 'from composer' } });
    expect(objective()).toBe('from composer');
  });

  it('mounting the view with an active goal clears the draft', () => {
    mountNativeForm({ draftKey: 'n3' });
    typeNative(OBJECTIVE);
    unmount();
    mountNativeView({ draftKey: 'n3', goal: null });
    expect(objective()).toBe(OBJECTIVE);
    unmount();
    mountNativeView({ draftKey: 'n3', goal: ACTIVE_GOAL });
    expect(control('goalObjectiveText').children).toBe('写完文档');
    expect(byId('contextSheet.goalObjectiveInput')).toBeNull();
    unmount();
    mountNativeView({ draftKey: 'n3', goal: null });
    expect(objective()).toBe('');
  });

  it('a successful onSetGoal clears the draft', () => {
    mountNativeView({ draftKey: 'n4', goal: null });
    typeNative(OBJECTIVE);
    unmount();
    mountNativeView({ draftKey: 'n4', goal: null });
    expect(objective()).toBe(OBJECTIVE);
    act(() => control('goalStartButton').onPress());
    expect(onSetGoal).toHaveBeenCalledExactlyOnceWith({ objective: OBJECTIVE });
    unmount();
    mountNativeView({ draftKey: 'n4', goal: null });
    expect(objective()).toBe('');
  });

  it('submits without limits after a restore when the limits were never touched', () => {
    mountNativeForm({ draftKey: 'n5' });
    typeNative(OBJECTIVE);
    unmount();
    mountNativeForm({ draftKey: 'n5' });
    expect(objective()).toBe(OBJECTIVE);
    act(() => control('goalStartButton').onPress());
    expect(onSetGoal).toHaveBeenCalledExactlyOnceWith({ objective: OBJECTIVE });
  });

  it('keeps drafts apart when two hosts expose the same task id', () => {
    mountNativeForm({ draftKey: draftKey('host-a', 'shared-native') });
    typeNative(OBJECTIVE);
    unmount();
    mountNativeForm({ draftKey: draftKey('host-b', 'shared-native') });
    expect(objective()).toBe('');
    unmount();
    mountNativeView({ draftKey: draftKey('host-b', 'shared-native'), goal: ACTIVE_GOAL });
    unmount();
    mountNativeForm({ draftKey: draftKey('host-a', 'shared-native') });
    expect(objective()).toBe(OBJECTIVE);
  });

  it('drops the draft when a goal is set and cleared while the form is unmounted', () => {
    mountNativeForm({ draftKey: taskKey('host-a', 'n6') });
    typeNative(OBJECTIVE);
    unmount();
    mountNativeForm({ draftKey: taskKey('host-a', 'n6') });
    expect(objective()).toBe(OBJECTIVE);
    unmount();
    remoteSessionStore.setGoalStatus('n6', storeGoal('n6'));
    remoteSessionStore.setGoalStatus('n6', null);
    mountNativeForm({ draftKey: taskKey('host-a', 'n6') });
    expect(objective()).toBe('');
  });

  it('keeps the draft when a status read finds no goal', () => {
    mountNativeForm({ draftKey: taskKey('host-a', 'n7') });
    typeNative(OBJECTIVE);
    unmount();
    remoteSessionStore.setGoalStatus('n7', null);
    mountNativeForm({ draftKey: taskKey('host-a', 'n7') });
    expect(objective()).toBe(OBJECTIVE);
  });
});

describe('goal form draft store', () => {
  const DRAFT = { objective: OBJECTIVE, limits: { maxTurns: 20, budgetTokens: null, noProgressLimit: 3 }, limitsTouched: true };

  it('builds the draft key from the device and the task like the task identity', () => {
    const build = goalDraft.goalFormDraftKey;
    expect(build).toBeTypeOf('function');
    expect(build('host-a', 'shared')).toBe(taskKey('host-a', 'shared'));
    expect(build('host-b', 'shared')).not.toBe(build('host-a', 'shared'));
    expect(build('host-a', 'other')).not.toBe(build('host-a', 'shared'));
    expect(build(null, 'solo')).toBe(taskKey(null, 'solo'));
    expect(build(undefined, 'solo')).toBe(taskKey(undefined, 'solo'));
  });

  it('drops every stored draft of a task when a goal is stored for it, under any host key, and no other task', () => {
    goalDraft.writeGoalFormDraft(taskKey('host-a', 'g1'), DRAFT);
    goalDraft.writeGoalFormDraft(taskKey('host:b', 'g1'), DRAFT);
    goalDraft.writeGoalFormDraft(taskKey(null, 'g1'), DRAFT);
    goalDraft.writeGoalFormDraft(taskKey('host-a', 'g2'), DRAFT);
    goalDraft.writeGoalFormDraft(taskKey('host-a', 'ag1'), DRAFT);
    remoteSessionStore.setGoalStatus('g1', storeGoal('g1'));
    expect(goalDraft.readGoalFormDraft(taskKey('host-a', 'g1'))).toBeNull();
    expect(goalDraft.readGoalFormDraft(taskKey('host:b', 'g1'))).toBeNull();
    expect(goalDraft.readGoalFormDraft(taskKey(null, 'g1'))).toBeNull();
    expect(goalDraft.readGoalFormDraft(taskKey('host-a', 'g2'))).toEqual(DRAFT);
    expect(goalDraft.readGoalFormDraft(taskKey('host-a', 'ag1'))).toEqual(DRAFT);
    goalDraft.clearGoalFormDraft(taskKey('host-a', 'g2'));
    goalDraft.clearGoalFormDraft(taskKey('host-a', 'ag1'));
  });

  it('drops every draft together with the rest of the per-account session state', () => {
    goalDraft.writeGoalFormDraft(taskKey('host-a', 'g3'), DRAFT);
    goalDraft.writeGoalFormDraft(taskKey('host-b', 'g4'), DRAFT);
    remoteSessionStore.clear();
    expect(goalDraft.readGoalFormDraft(taskKey('host-a', 'g3'))).toBeNull();
    expect(goalDraft.readGoalFormDraft(taskKey('host-b', 'g4'))).toBeNull();
  });
});
