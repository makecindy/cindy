// @vitest-environment jsdom
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AppState, Keyboard } from 'react-native';
import { GHOST_CARD_PENDING_UNCONFIRMED_MS } from '@cindy/maker-shared/ghost-card-action';
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetTaskPluginShortcutsForTest, useTaskPluginShortcuts } from "../plugins/useTaskPluginShortcuts";
import { OpenTaskPluginShortcut } from "../plugins/openTaskPluginShortcut";
import { PluginCardActions } from "../plugins/PluginCardActions";
import { pluginCardPlainText } from "../plugins/pluginCardText";
import { pendingGhostCardFormDelivery } from "@cindy/maker-shared/ghost-card-form";
import { MobileMailHtmlPreview } from '../plugins/MobileMailHtmlPreview';
import { pluginPreviewFixture, PREVIEW_FIXTURE_PLUGIN } from '../debug/pluginPreviewFixture';

vi.mock('../plugins/PluginModelPicker', () => ({ PluginModelPicker: ({ request, onAnswer }: any) =>
  createElement('button', { onClick: () => onAnswer({ ...request.initial, model: 'new-model' }) }, 'Select new model'),
}));

const previewModule = vi.hoisted(() => ({ retainsPreviewOnBackground: false }));
vi.mock('../../modules/cindy-html-preview/src/CindyHtmlPreviewModule', () => ({ default: previewModule }));
vi.mock('../plugins/PluginNativeIntent', () => ({ PluginNativeIntent: (props: any) => {
  h.preview = props;
  return createElement('button', { 'data-testid': 'plugin-preview', onClick: props.onClose }, props.intent.url);
} }));

vi.mock('react-native-webview', () => ({ WebView: forwardRef((props: any, ref) => {
  h.web = props;
  useImperativeHandle(ref, () => ({ injectJavaScript: h.inject }));
  return createElement('div', { 'data-testid': 'html-preview', 'data-html': props.source.html });
}) }));
vi.mock("@/auth/AuthContext", () => ({ useAuth: () => ({ getAccessToken: async () => 'test-token', accountGeneration: h.accountGeneration }) }));
vi.mock("../plugins/mobileMailAttachment", () => ({ pickMobileMailAttachment: (...args: unknown[]) => h.pick(...args) }));
vi.mock("@/session/useBotGroupRemoteMedia", () => ({ useBotGroupRemoteMedia: () => h.resolve }));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: () => null }));
vi.mock('lucide-react-native', async () => {
  const { createElement: el } = await import('react');
  const icon = (name: string) => () => el('i', { 'data-icon': name });
  return Object.fromEntries(['Settings', 'RotateCcw', 'ChevronDown', 'ExternalLink', 'GitBranch', 'GitPullRequest', 'GitMerge', 'GitPullRequestClosed', 'GitPullRequestDraft', 'Check', 'CircleMinus', 'CircleX', 'Clock', 'Bell', 'ChevronRight', 'CircleCheck', 'CircleDashed', 'CirclePause', 'CircleSlash', 'Copy', 'FileText', 'LoaderCircle', 'RefreshCw', 'CircleAlert', 'Info', 'WifiOff'].map((name) => [name, icon(name)]));
});

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  pick: vi.fn(),
  resolve: vi.fn(),
  inject: vi.fn(),
  web: {} as any,
  preview: {} as any,
  mode: 'light',
  focused: true,
  status: 'online',
  epoch: 1,
  peerEpoch: 0,
  accountGeneration: 1,
  authOwner: { accountKey: 'owner', generation: 0, switching: false },
  authListeners: new Set<() => void>(),
  appStateChange: (_state: string) => {},
}));
vi.mock("react-native", () => {
  const View = ({ children, accessibilityLabel, accessibilityRole }: { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string }) =>
    createElement("div", { 'aria-label': accessibilityLabel, role: accessibilityRole }, children);
  return {
    View,
    ScrollView: ({ children }: { children: ReactNode }) => createElement('div', { 'data-scroll': true }, children),
    KeyboardAvoidingView: View,
    ActivityIndicator: () => createElement("span", { role: "progressbar" }),
    Pressable: ({
      children,
      onPress,
      disabled,
      style,
      accessibilityLabel,
      accessibilityHint,
      accessibilityRole,
      accessibilityState,
    }: {
      children?: ReactNode;
      onPress(): void;
      disabled: boolean;
      style?: unknown;
      accessibilityLabel?: string;
      accessibilityHint?: string;
      accessibilityRole?: string;
      accessibilityState?: { checked?: boolean; expanded?: boolean; busy?: boolean; disabled?: boolean };
    }) => {
      const resolved = typeof style === 'function' ? style({ pressed: false }) : style;
      const flattened = (Array.isArray(resolved) ? resolved.flat(Infinity) : [resolved]).reduce<Record<string, unknown>>(
        (acc, item) => (item && typeof item === 'object' ? { ...acc, ...(item as Record<string, unknown>) } : acc),
        {},
      );
      const inlineStyle = typeof flattened.opacity === 'number' ? { opacity: String(flattened.opacity) } : undefined;
      return createElement("button", { onClick: onPress, disabled, style: inlineStyle, 'aria-label': accessibilityLabel,
        'aria-description': accessibilityHint, role: accessibilityRole, 'aria-busy': accessibilityState?.busy, 'aria-checked': accessibilityState?.checked,
        'aria-expanded': accessibilityState?.expanded, 'aria-disabled': accessibilityState?.disabled }, children);
    },
    Modal: ({
      children,
      visible,
      onRequestClose,
    }: {
      children?: ReactNode;
      visible: boolean;
      onRequestClose?: () => void;
    }) => (visible ? createElement("div", { role: 'dialog', onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === 'Escape') onRequestClose?.();
    } }, children) : null),
    Platform: { OS: "ios" },
    useWindowDimensions: () => ({ width: 400, height: 800 }),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1, absoluteFill: {} },
    AppState: {
      currentState: "active",
      addEventListener: (_event: string, listener: (state: string) => void) => {
        h.appStateChange = listener;
        return { remove: () => {} };
      },
    },
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn(async () => true) },
    Switch: ({ value, onValueChange, accessibilityLabel, accessibilityState, disabled }: { value: boolean; onValueChange(): void; accessibilityLabel?: string; accessibilityState?: { busy?: boolean }; disabled?: boolean }) =>
      createElement("input", { type: "checkbox", checked: value, onChange: onValueChange, disabled, "aria-label": accessibilityLabel, "aria-busy": accessibilityState?.busy }),
    AccessibilityInfo: { isReduceMotionEnabled: async () => true },
    Animated: {
      Value: class { interpolate() { return 0; } },
      View,
      loop: () => ({ start() {}, stop() {} }),
      timing: () => ({}),
    },
    Keyboard: { addListener: () => ({ remove: () => {} }), dismiss: vi.fn() },
  };
});
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children?: ReactNode }) =>
    createElement("span", {}, children),
  TextInput: ({
    value,
    onChangeText,
    editable,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText(value: string): void;
    editable?: boolean;
    accessibilityLabel?: string;
  }) =>
    createElement("textarea", {
      value,
      disabled: editable === false,
      "aria-label": accessibilityLabel,
      onInput: (event: React.FormEvent<HTMLTextAreaElement>) =>
        onChangeText(event.currentTarget.value),
      onChange: () => {},
    }),
}));
vi.mock("@/theme", async () => ({
  ...(await import("../theme/tokens")),
  useThemedStyles: (make: (colors: Record<string, string>) => Record<string, unknown>) =>
    make(new Proxy({ surface: '#181818', textPrimary: '#eeeeee' }, {
      get: (target, prop) => (typeof prop === 'string' && prop in target ? target[prop as keyof typeof target] : '#000000'),
    })),
  useTheme: () => ({ mode: h.mode, colors: { surface: '#181818', textPrimary: '#eeeeee' } }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("expo-router", () => ({ useIsFocused: () => h.focused }));
const changes = vi.hoisted(() => ({
  listen: vi.fn((_listener: (device: string, payload: unknown) => void) => () => {}),
  subscribe: vi.fn(async () => {}),
  unsubscribe: vi.fn(async () => {}),
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({
    invoke: h.invoke,
    status: h.status,
    connectionEpoch: h.epoch,
    getConnectionEpoch: () => h.epoch,
    getDevicePresenceEpoch: () => h.peerEpoch,
    onRemoteResourceChanged: changes.listen,
    subscribe: changes.subscribe,
    unsubscribe: changes.unsubscribe,
  }),
}));
vi.mock("@/auth/authOwnerGeneration", () => ({
  getMobileAuthOwner: () => h.authOwner,
  isMobileAuthOwnerCurrent: (owner: unknown) => owner === h.authOwner,
  subscribeMobileAuthOwner: (listener: () => void) => {
    h.authListeners.add(listener);
    return () => { h.authListeners.delete(listener); };
  },
}));
const parseFormSpy = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("@cindy/maker-shared/ghost-card-form", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cindy/maker-shared/ghost-card-form")>();
  return {
    ...actual,
    parseGhostCardForm: (...args: Parameters<typeof actual.parseGhostCardForm>) => {
      parseFormSpy.calls.push(args);
      return actual.parseGhostCardForm(...args);
    },
  };
});
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  h.mode = 'light';
  h.focused = true;
  h.epoch = 1;
  h.peerEpoch = 0;
  h.accountGeneration = 1;
  h.authOwner = { accountKey: 'owner', generation: 0, switching: false };
  h.status = 'online';
  __resetTaskPluginShortcutsForTest();
  previewModule.retainsPreviewOnBackground = false;
  vi.clearAllMocks();
});
it('shows desktop card text as plain text without its Markdown escapes', () => {
  expect(pluginCardPlainText('\\#7290 feat\\(mobile\\): a\\_b \\*c\\* 5\\.5\ncindy\\-demo/web \\\\ \\[x\\]')).toBe('#7290 feat(mobile): a_b *c* 5.5\ncindy-demo/web \\ [x]');
});

describe("rich plugin card hints", () => {
  it.each(['Settings', 'Auto follow', 'Follow task', 'Pick model'])('shows pending feedback for %s', async (label) => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    h.invoke.mockImplementation((_d: string, _c: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return pending;
      return Promise.resolve({ result: { pageId: 'page', confirms: [] } });
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c', text: 'PR summary\nSettings\nModel',
      data: { pluginId: 'cindy-github', revision: '1', items: [
        { id: 'prui:settings', label: 'Settings', disabled: false },
        { id: 'prset:follow', label: 'Auto follow', disabled: false, toggle: { on: false, title: 'Auto follow' } },
        { id: 'prset:modelTask', label: 'Follow task', disabled: false },
        { id: 'prset:model', label: 'Custom', disabled: false },
        { id: 'prset:modelPick', label: 'Pick model', disabled: false },
      ] },
    })));
    const control = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    await act(async () => control.click());
    expect(control.getAttribute('aria-busy')).toBe('true');
    expect(control.disabled).toBe(true);
    expect(container.querySelector('[role=progressbar]')).not.toBeNull();
    await act(async () => finish({ effects: [] }));
    expect(control.getAttribute('aria-busy')).toBe('false');
    expect(control.disabled).toBe(false);
    expect(container.querySelector('[role=progressbar]')).toBeNull();
  });

  it('answers a PR follow model request on the card that opened it', async () => {
    vi.useFakeTimers();
    const initial = { agentKind: 'codex', model: 'old-model', providerId: 'account', effort: 'high', fastMode: true };
    const request = { requestId: 'pick', ghostId: 'cindy-github', ghostName: 'GitHub', initial, expiresAt: Date.now() + 90_000 };
    h.invoke.mockImplementation(async (_device, _channel, [action]) => {
      if (action.actionId === 'open-interaction') return { result: { pageId: 'pr-page' } };
      if (action.actionId === 'poll') return { result: { confirms: [], modelPickers: [request] } };
      if (action.actionId === 'answer-model-picker') return { result: { accepted: true, handled: true } };
      return { effects: [] };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c', data: { pluginId: 'cindy-github', revision: '1',
        items: [{ id: 'prset:modelPick', label: 'Change model', disabled: false }] },
    })));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Change model"]')!.click());
    const picker = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Select new model');
    expect(picker).toBeDefined();
    await act(async () => picker!.click());
    expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({
      actionId: 'answer-model-picker', input: { pageId: 'pr-page', requestId: 'pick', route: { ...initial, model: 'new-model' } },
    })]);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(container.textContent).not.toContain('Select new model');
  });

  it.each(['success', 'failure', 'revision'] as const)('shows immediate publish feedback and clears on %s', async (outcome) => {
    let open!: (value: unknown) => void;
    let finish!: (value: unknown) => void;
    let fail!: (reason: Error) => void;
    const opened = new Promise(resolve => { open = resolve; });
    const delivered = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    h.invoke.mockImplementation((_d: string, _c: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return delivered;
      if (args[0].actionId === 'open-interaction') return opened;
      return Promise.resolve({ result: { confirms: [] } });
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const data = { pluginId: 'cindy-github', revision: '1', items: [
      { id: 'pr:publish', label: 'Publish PR', disabled: false, primary: true },
      { id: 'pr:draft', label: 'Draft', disabled: false },
    ] };
    const render = (revision: string) => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c', data: { ...data, revision },
    }));
    await act(async () => render('1'));
    const publish = container.querySelector<HTMLButtonElement>('[aria-label="Publish PR"]')!;
    await act(async () => { publish.click(); publish.click(); });
    expect(publish.getAttribute('aria-busy')).toBe('true');
    expect(publish.querySelector('[role=progressbar]')).not.toBeNull();
    expect(publish.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Draft"]')!.disabled).toBe(true);
    expect(h.invoke).toHaveBeenCalledTimes(1);
    await act(async () => open({ result: { pageId: 'page' } }));
    expect(publish.getAttribute('aria-busy')).toBe('true');
    if (outcome === 'revision') await act(async () => render('2'));
    await act(async () => {
      if (outcome === 'failure') fail(new Error('offline'));
      else finish({ effects: [] });
    });
    expect(publish.getAttribute('aria-busy')).toBe('false');
    expect(container.querySelector('[role=progressbar]')).toBeNull();
    expect(publish.disabled).toBe(outcome === 'failure');
    if (outcome === 'failure') expect(container.textContent).toContain('plugins.pageUnconfirmed');
  });

  it('groups merged PR settings and routes the model and disclosure controls to the host', async () => {
    h.invoke.mockImplementation(async (_d: string, _c: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return { effects: [] };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const data = { pluginId: 'cindy-github', revision: '1', items: [
      { id: 'prui:settings', label: 'Hide PR settings', disabled: false },
      { id: 'prset:archive', label: 'Archive', disabled: false, toggle: { on: true, title: 'Archive after merge' } },
      { id: 'prset:modelTask', label: 'Follow task', disabled: false },
      { id: 'prset:model', label: 'Custom (current)', disabled: false },
      { id: 'prset:modelPick', label: 'Change model: Sonnet', disabled: false,
        clearAction: { id: 'prset:clearModel', label: 'Use the task model', selected: false } },
    ] };
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c',
      text: '#42 Fix layout\no/r · Merged\nfeature → main\nPR settings\nFollow-up model', data })));
    expect(container.querySelector('[aria-expanded=true]')?.getAttribute('aria-label')).toBe('Hide PR settings');
    expect(container.querySelector('[role=radio][aria-checked=true]')?.textContent).toBe('Custom');
    expect(container.querySelector('[role=radio][aria-checked=true]')?.getAttribute('aria-label')).toBe('Custom (current)');
    expect(container.textContent?.indexOf('Archive after merge')).toBeLessThan(container.textContent!.indexOf('Follow-up model'));
    for (const [label, actionId] of [['Change model: Sonnet', 'prset:modelPick'], ['Use the task model', 'prset:clearModel'], ['Hide PR settings', 'prui:settings']]) {
      await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
      expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId })], expect.any(Object));
    }
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c',
      text: '#42 Fix layout\no/r · Merged\nPR settings\nFollow-up model\nUses the task model',
      data: { ...data, revision: '2', items: data.items.filter(item => item.id !== 'prset:modelPick') } })));
    expect(container.querySelector('[role=radio][aria-checked=true]')?.textContent).toBe('Follow task');
    expect(container.textContent?.indexOf('Archive after merge')).toBeLessThan(container.textContent!.indexOf('Uses the task model'));
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c',
      text: '#42 Fix layout\no/r · Merged',
      data: { ...data, revision: '3', items: [{ id: 'prui:settings', label: 'PR settings', disabled: false }] } })));
    expect(container.querySelector('[aria-expanded=false]')?.getAttribute('aria-label')).toBe('PR settings');
    expect(container.querySelector('[role=radio]')).toBeNull();
    expect(container.textContent).not.toContain('Follow-up model');
  });

  it('keeps collapsed PR cards compact even for older plugins and formats concise model controls inside PR settings', async () => {
    h.invoke.mockImplementation(async (_d: string, _c: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return { effects: [] };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const legacyAsk = {
      pluginId: 'cindy-github',
      revision: '1',
      items: [
        { id: 'prui:settings', label: 'PR 设置', disabled: false },
        { id: 'prset:modelTask', label: '跟随当前任务', disabled: false },
        { id: 'prset:model', label: '指定模型（当前）', disabled: false },
        { id: 'prset:modelPick', label: '更换模型（当前：GPT-6-Sol · OpenAI · demo@cindy.app）', disabled: false },
        { id: 'pr:draft', label: '发成草稿', disabled: false },
        { id: 'pr:publish', label: '发 PR', disabled: false, primary: true },
      ],
    };
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c',
      text: '要发 PR 吗？\nmakecindy/cindy\n自动跟进用的模型\nfix/plugin-account-verification → main · 23 个文件',
      data: legacyAsk,
    })));
    expect(container.querySelector('[aria-expanded=false]')?.getAttribute('aria-label')).toBe('PR 设置');
    expect(container.querySelector('[data-icon=GitBranch]')).not.toBeNull();
    expect(container.querySelectorAll('[role=radio]')).toHaveLength(0);
    expect(container.querySelector('[aria-label^="更换模型"]')).toBeNull();
    const collapsedText = container.textContent ?? '';
    expect(collapsedText).toContain('fix/plugin-account-verification → main · 23 个文件');
    expect(collapsedText).not.toContain('自动跟进用的模型');
    expect(collapsedText).not.toContain('跟随当前任务');
    expect(collapsedText).not.toContain('指定模型');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发 PR"]')!.click());
    expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId: 'pr:publish' })], expect.any(Object));

    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c',
      text: '要发 PR 吗？\nmakecindy/cindy\n自动跟进用的模型\n每次跟进用这个任务当时的模型\nfix/plugin-account-verification → main · 23 个文件',
      data: {
        ...legacyAsk,
        revision: '2',
        items: [
          { id: 'prui:settings', label: 'PR 设置', disabled: false },
          { id: 'prset:modelTask', label: '跟随当前任务（当前）', disabled: false },
          { id: 'prset:model', label: '指定模型', disabled: false },
          { id: 'pr:draft', label: '发成草稿', disabled: false },
          { id: 'pr:publish', label: '发 PR', disabled: false, primary: true },
        ],
      },
    })));
    const collapsedTaskText = container.textContent ?? '';
    expect(collapsedTaskText).toContain('fix/plugin-account-verification → main · 23 个文件');
    expect(collapsedTaskText).not.toContain('自动跟进用的模型');
    expect(collapsedTaskText).not.toContain('每次跟进用这个任务当时的模型');

    const openSettingsBase = {
      pluginId: 'cindy-github',
      revision: '3',
      items: [
        { id: 'prui:settings', label: '收起 PR 设置', disabled: false },
        { id: 'prset:follow', label: '发完自动跟进', disabled: false, toggle: { title: '发完自动跟进', hint: '后台修 CI', on: true } },
        { id: 'prset:modelTask', label: '跟随当前任务', disabled: false },
        { id: 'prset:model', label: '指定模型（当前）', disabled: false },
        { id: 'prset:modelPick', label: '更换模型（当前：GPT-6-Sol · OpenAI · demo@cindy.app）', disabled: false },
        { id: 'pr:draft', label: '发成草稿', disabled: false },
        { id: 'pr:publish', label: '发 PR', disabled: false, primary: true },
      ],
    };
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c',
      text: '要发 PR 吗？\nmakecindy/cindy\nfix/plugin-account-verification → main · 23 个文件\nPR 设置\n自动跟进用的模型',
      data: openSettingsBase,
    })));
    const radios = Array.from(container.querySelectorAll('[role=radio]'));
    expect(radios.map(el => el.textContent)).toEqual(['跟随当前任务', '指定模型']);
    expect(radios[1]?.getAttribute('aria-checked')).toBe('true');
    const picker = container.querySelector<HTMLButtonElement>('[aria-label="更换模型（当前：GPT-6-Sol · OpenAI · demo@cindy.app）"]')!;
    expect(picker.textContent).toContain('GPT-6-Sol');
    expect(picker.textContent).toContain('OpenAI · demo@cindy.app');
    expect(picker.textContent).not.toContain('更换模型');
    await act(async () => picker.click());
    expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId: 'prset:modelPick' })], expect.any(Object));

    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c',
      text: '要发 PR 吗？\nmakecindy/cindy\nfix/plugin-account-verification → main · 23 个文件\nPR 设置\n自动跟进用的模型',
      data: {
        ...openSettingsBase,
        revision: '4',
        items: openSettingsBase.items.map(item =>
          item.id === 'prset:modelPick'
            ? { ...item, displayParts: ['GPT-6-Sol · OpenAI · demo@cindy.app', '高'] }
            : item.id === 'prset:model'
              ? { ...item, displayParts: ['指定模型'] }
              : item,
        ),
      },
    })));
    expect(container.querySelector('[aria-label="更换模型（当前：GPT-6-Sol · OpenAI · demo@cindy.app）"]')?.textContent).toContain('高');
  });

  it('renders 3-scope PR settings natively and routes scope, reset, followMode and clear actions', async () => {
    h.invoke.mockImplementation(async (_d: string, _c: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return { effects: [] };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c',
      text: '#559 feat: scope settings\nxindong/xdt · 已发布\nPR 设置',
      data: {
        pluginId: 'cindy-github',
        revision: '1',
        prSettings: { title: 'PR 设置', lines: ['生效范围', '仅对 #559 生效，优先于 xindong/xdt',
          '这会影响所有任务。', '在自动化中管理现有调度。'] },
        items: [
          { id: 'prui:settings', label: '收起 PR 设置', disabled: false },
          { id: 'prset:scope:pr', label: '本 PR（当前）', selected: true, displayParts: ['本 PR'], disabled: false },
          { id: 'prset:scope:repo', label: '本仓库', displayParts: ['本仓库'], disabled: false },
          { id: 'prset:scope:global', label: '所有任务', displayParts: ['所有任务'], disabled: false },
          { id: 'prset:resetAll', label: '恢复继承 (1)', displayParts: ['恢复继承 (1)'], disabled: false },
          { id: 'prset:autoMerge', label: '全绿后自动合并', disabled: false, toggle: { on: false, title: '全绿后自动合并' } },
          { id: 'prset:autoMergeConfirm', label: '确认开启', primary: true, disabled: false },
          { id: 'prset:reset:autoMerge', label: '恢复「全绿后自动合并」继承', disabled: false },
          { id: 'prset:follow', label: '发完自动跟进', disabled: false, toggle: { on: true, title: '发完自动跟进' } },
          { id: 'prset:followMode:current', label: '当前任务（当前）', selected: true, displayParts: ['当前任务'], disabled: false },
          { id: 'prset:followMode:independent', label: '独立任务', displayParts: ['独立任务'], disabled: false },
          {
            id: 'prset:modelPick',
            label: '更换模型（当前：GPT-6.2-Sol）',
            displayParts: ['GPT-6.2-Sol', '超高'],
            clearAction: { id: 'prset:modelTask', label: '跟随当前任务', selected: false },
            disabled: false,
          },
          { id: 'pr:stop', label: '停止跟进', disabled: false },
        ],
      },
    })));
    expect(container.querySelectorAll('[role=tab]')).toHaveLength(3);
    expect(container.textContent).toContain('仅对 #559 生效，优先于 xindong/xdt');
    expect(container.textContent).toContain('在自动化中管理现有调度。');
    expect(container.textContent!.indexOf('这会影响所有任务。')).toBeLessThan(container.textContent!.indexOf('确认开启'));
    expect(container.textContent).toContain('这会影响所有任务。');
    for (const [selector, actionId] of [
      ['[aria-label="本仓库"]', 'prset:scope:repo'],
      ['[aria-label="恢复继承 (1)"]', 'prset:resetAll'],
      ['[aria-label="恢复「全绿后自动合并」继承"]', 'prset:reset:autoMerge'],
      ['[aria-label="独立任务"]', 'prset:followMode:independent'],
      ['[aria-label="跟随当前任务"]', 'prset:modelTask'],
    ] as const) {
      await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
      expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId })], expect.any(Object));
    }
  });

  it('offers the archive button and the cancellable auto-archive notice the host allows', async () => {
    const { taskAutoArchive } = await import('../plugins/taskAutoArchive');
    const requested = vi.fn();
    const offRequest = taskAutoArchive.onArchiveRequest(requested);
    const disable = taskAutoArchive.enable('s-archive');
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => { act(() => root.unmount()); disable(); offRequest(); };
    const card = (taskArchive?: { auto: boolean }) => act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's-archive', callId: 'c', text: '#9 Fix login',
      data: { pluginId: 'cindy-github', revision: '1', items: [], ...(taskArchive ? { taskArchive } : {}) } })));
    await card({ auto: true });
    expect(container.textContent).toContain('plugins.taskArchive.pending');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="plugins.taskArchive.now"]')!.click());
    expect(requested).toHaveBeenCalledWith('s-archive');
    expect(taskAutoArchive.isPending('s-archive')).toBe(true);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="plugins.taskArchive.cancel"]')!.click());
    expect(container.textContent).toContain('plugins.taskArchive.cancelled');
    expect(container.querySelector('[aria-label="plugins.taskArchive.cancel"]')).toBeNull();
    expect(container.querySelector('[aria-label="plugins.taskArchive.now"]')).not.toBeNull();
    expect(taskAutoArchive.isPending('s-archive')).toBe(false);
    await card();
    expect(container.querySelector('[aria-label="plugins.taskArchive.now"]')).toBeNull();
    expect(taskAutoArchive.getState('s-archive')).toBe('inactive');
    await card({ auto: false });
    expect(container.querySelector('[aria-label="plugins.taskArchive.now"]')).not.toBeNull();
    expect(container.textContent).not.toContain('plugins.taskArchive.pending');
    taskAutoArchive.setArmed('s-archive', 'c', true);
    taskAutoArchive.cancel('s-archive');
    act(() => root.unmount());
    const remount = createRoot(container);
    unmount = () => { act(() => remount.unmount()); disable(); offRequest(); };
    await act(async () => remount.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's-archive', callId: 'c', text: '#9 Fix login',
      data: { pluginId: 'cindy-github', revision: '1', items: [] } })));
    expect(taskAutoArchive.getState('s-archive')).toBe('inactive');
    await act(async () => remount.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's-archive', callId: 'c', text: '#9 Fix login',
      data: { pluginId: 'cindy-github', revision: '2', items: [], taskArchive: { auto: true } } })));
    expect(container.textContent).toContain('plugins.taskArchive.pending');
  });

  it('draws PR checks, a live state, a primary action, a link by its host and settings as switches', async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_d: string, _c: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const status = { ok: true, status: 'open', unresolvedCount: 2, checks: { total: 1, passed: 1, failed: 0, pending: 0, skipped: 0 }, mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' };
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c', data: {
      pluginId: 'github', revision: '1', form: null, live: '跟进中',
      prStatus: [{ key: 'o/r#9', fallback: ['CI 运行中'], status }],
      items: [
        { id: 'link:0', label: '#9 Fix login', url: 'https://github.com/o/r/pull/9', disabled: false },
        { id: 'pr:ready', label: '转为正式 PR', disabled: false, primary: true },
        { id: 'prset:rename', label: '关闭「自动改名」', disabled: false, toggle: { on: true, title: '自动改名', hint: '改成 PR 号' } },
      ],
    } })));
    const text = container.textContent ?? '';
    for (const part of ['plugins.prStatus.checksPassed', 'plugins.prStatus.threadsOpen', 'plugins.prStatus.mergeApproval', '跟进中', '自动改名', '改成 PR 号', 'plugins.openLinkHost', '转为正式 PR'])
      expect(text).toContain(part);
    expect(text).not.toContain('CI 运行中');
    expect(text).not.toContain('关闭「自动改名」');
    const toggle = container.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(toggle.checked).toBe(true);
    await act(async () => { toggle.click(); });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ actionId: 'prset:rename' }));
  });

  it('lays out the PR card like the Actions card: state icon column, link mark, follow-up state before the buttons', async () => {
    h.invoke.mockResolvedValue({ result: { confirms: [] } });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c',
      text: '#42 Fix login\nocto/repo\nfix/login → main', data: {
        pluginId: 'cindy-github', revision: '1', form: null, live: '跟进中',
        prStatus: [{ key: 'octo/repo#42', fallback: [], status: { ok: true, status: 'open' } }],
        items: [
          { id: 'link:0', label: '#42 Fix login', url: 'https://github.com/octo/repo/pull/42', disabled: false },
          { id: 'prui:settings', label: 'PR 设置', disabled: false },
          { id: 'pr:stop', label: '停止', disabled: false },
        ],
      } })));
    const title = container.querySelector('[role=link]')!;
    expect(title.querySelector('[data-icon=ExternalLink]')).not.toBeNull();
    expect(title.querySelector('[data-icon=GitPullRequest]')).toBeNull();
    expect(container.querySelector('[data-icon=GitPullRequest]')).not.toBeNull();
    const text = container.textContent ?? '';
    expect(text.indexOf('跟进中')).toBeGreaterThan(-1);
    expect(text.indexOf('跟进中')).toBeLessThan(text.indexOf('停止'));
  });

  it.each([false, true])('shows the right archive hint after a reply (saw open PR=%s)', async (sawOpen) => {
    const { taskAutoArchive } = await import('../plugins/taskAutoArchive');
    const sessionId = `archive-merge-evidence-${sawOpen}`;
    let disable = taskAutoArchive.enable(sessionId);
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => { act(() => root.unmount()); taskAutoArchive.setArmed(sessionId, 'c', false); disable(); };
    const render = (status: 'open' | 'merged') => act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId, callId: 'c', data: {
        pluginId: 'cindy-github', revision: status, items: [],
        prStatus: [{ key: 'o/r#9', fallback: [], status: { ok: true, status } }],
        ...(status === 'merged' ? { taskArchive: { auto: true } } : {}),
      },
    })));
    if (sawOpen) await render('open');
    taskAutoArchive.noteUserMessage(sessionId, null);
    taskAutoArchive.noteUserMessage(sessionId, 'reply');
    await render('merged');
    expect(container.textContent).toContain(sawOpen ? 'plugins.taskArchive.pending' : 'plugins.taskArchive.cancelled');
    await act(async () => {
      disable();
      disable = taskAutoArchive.enable(sessionId);
    });
    expect(container.textContent).toContain(sawOpen ? 'plugins.taskArchive.pending' : 'plugins.taskArchive.cancelled');
    if (!sawOpen) {
      await render('open');
      await render('merged');
      expect(container.textContent).toContain('plugins.taskArchive.pending');
    }
  });

  it('draws a PR link with its own status, never another PR\'s', async () => {
    h.invoke.mockImplementation(async () => ({ result: { confirms: [] } }));
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const merged = { ok: true, status: 'merged', unresolvedCount: 0, checks: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 } };
    const render = async (url: string) => {
      await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c', text: '#9 Fix login\n\no/r', data: {
        pluginId: 'github', revision: '1', form: null, prStatus: [{ key: 'o/r#10', fallback: [], status: merged }],
        items: [{ id: 'link:0', label: '#9 Fix login', url, disabled: false }],
      } })));
      return Array.from(container.querySelectorAll('i')).map((node) => node.getAttribute('data-icon'));
    };
    expect(await render('https://github.com/o/r/pull/9')).toContain('GitPullRequest');
    expect(await render('https://github.com/o/r/pull/9')).not.toContain('GitMerge');
    expect(await render('https://github.com/O/R/pull/10')).toContain('GitMerge');
  });

  it('draws the card text as a title that opens the card link, without a separate link button', async () => {
    h.invoke.mockImplementation(async () => ({ result: { confirms: [] } }));
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c',
      text: '#9 Fix login\n\no/r · 草稿', data: {
        pluginId: 'github', revision: '1', form: null,
        items: [
          { id: 'link:0', label: '#9 Fix login', url: 'https://github.com/o/r/pull/9', disabled: false },
          { id: 'pr:ready', label: '转为正式 PR', disabled: false, primary: true },
        ],
      } })));
    const text = container.textContent ?? '';
    expect(text.split('#9 Fix login')).toHaveLength(2);
    expect(text).toContain('o/r · 草稿');
    expect(text).not.toContain('plugins.openLinkHost');
    const { Alert, Linking } = await import('react-native');
    const title = [...container.querySelectorAll('button')].find((button) => button.textContent === '#9 Fix login')!;
    await act(async () => { title.click(); });
    expect(Linking.openURL).toHaveBeenCalledWith('https://github.com/o/r/pull/9');
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('opens non-GitHub external card links directly without confirmation alert', async () => {
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c',
      text: '站点已发布', data: {
        pluginId: 'xd-sites', revision: '1', form: null,
        items: [
          { id: 'link:0', label: '打开', url: 'https://powder-holiday.workers.xd-sites.com', disabled: false },
        ],
      } })));
    const { Alert, Linking } = await import('react-native');
    vi.mocked(Linking.openURL).mockClear();
    vi.mocked(Alert.alert).mockClear();
    const button = container.querySelector('button')!;
    await act(async () => { button.click(); });
    expect(Linking.openURL).toHaveBeenCalledExactlyOnceWith('https://powder-holiday.workers.xd-sites.com/');
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it.each([
    ['http://localhost:3777/editor', 'https://127.23.4.5:8080/', false],
    ['https://Editor.LOCALHOST./', 'http://[::1]:3000/', true],
    ['http://127.1/', 'http://0.0.0.0:8080/', true],
    ['http://[::ffff:127.0.0.1]/', 'http://[::]/', false],
  ] as const)('keeps computer-local title %s and button %s off the phone browser', async (titleUrl, buttonUrl, structured) => {
    const { Alert, Linking } = await import('react-native');
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const publicUrl = 'https://127.example.com/localhost?next=127.0.0.1';
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c', text: 'Editor',
      data: { pluginId: 'design', revision: '1',
        ...(structured ? { structured: { status: 'success' } } : {}),
        items: [
          { id: 'link:0', label: 'Editor', url: titleUrl, disabled: false },
          { id: 'link:1', label: 'Preview', url: buttonUrl, disabled: false },
          { id: 'link:2', label: 'Docs', url: publicUrl, disabled: false },
        ] },
    })));
    const link = (label: string) => container.querySelector<HTMLButtonElement>(`button[role="link"][aria-label*="${label}"]`)!;
    h.invoke.mockClear();
    await act(async () => link('Editor:').click());
    expect(Alert.alert).toHaveBeenCalledExactlyOnceWith('plugins.settingsComputerLink');
    await act(async () => link('Preview').click());
    expect(Alert.alert).toHaveBeenCalledTimes(2);
    expect(Alert.alert).toHaveBeenLastCalledWith('plugins.settingsComputerLink');
    expect(Linking.openURL).not.toHaveBeenCalled();
    await act(async () => link('Docs').click());
    expect(Linking.openURL).toHaveBeenCalledExactlyOnceWith(publicUrl);
    expect(Alert.alert).toHaveBeenCalledTimes(2);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('keeps external link buttons usable while the computer is offline or another action is pending', async () => {
    let finish!: (value: unknown) => void;
    h.invoke.mockImplementation((_d: string, _c: string, args: any[]) => args[0]?.actionId === 'retry_after_auth'
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ result: { pageId: 'page', confirms: [] } }));
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const render = (revision: string) => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c',
      text: '连接 TapTap Play 账号', data: {
        pluginId: 'taptap-play', revision, form: null,
        items: [
          { id: 'link:0', label: '打开授权页', url: 'https://play.taptap.com/authorize?code=ABCD-1234', disabled: false },
          { id: 'retry_after_auth', label: '我已确认，继续', disabled: false },
        ],
      } }));
    const link = () => container.querySelector<HTMLButtonElement>('button[role="link"]')!;
    const retry = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.getAttribute('aria-label') === '我已确认，继续')!;
    const { Linking } = await import('react-native');

    h.status = 'connecting';
    await act(async () => render('1'));
    expect(retry().disabled).toBe(true);
    expect(link().disabled).toBe(false);
    vi.mocked(Linking.openURL).mockClear();
    await act(async () => link().click());
    expect(Linking.openURL).toHaveBeenCalledExactlyOnceWith('https://play.taptap.com/authorize?code=ABCD-1234');

    h.status = 'online';
    await act(async () => render('2'));
    await act(async () => retry().click());
    expect(retry().disabled).toBe(true);
    expect(link().disabled).toBe(false);
    await act(async () => { finish({ result: { pageId: 'page', confirms: [] } }); });

    vi.mocked(Linking.openURL).mockRejectedValueOnce(new Error('no browser'));
    await act(async () => link().click());
    expect(container.textContent).toContain('plugins.actionFailed');
    expect(container.textContent).not.toContain('plugins.pageUnconfirmed');
    expect(link().disabled).toBe(false);
  });

  it('shows and labels the status when a structured card has nothing else in its header', async () => {
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c', text: '',
      data: { pluginId: 'any-plugin', revision: '1', items: [], structured: { status: 'success' } },
    })));
    const status = container.querySelector('[role="image"][aria-label="plugins.structuredStatusSuccess"]');
+    expect(status?.querySelector('[data-icon="CircleCheck"]')).toBeTruthy();
  });

  it('draws structure hints natively and keeps every control on its card action', async () => {
    h.invoke.mockImplementation(async (_device: string, _channel: string, [action]: any[]) => {
      if (action.actionId === 'open-interaction') return { result: { pageId: 'page' } };
      if (action.actionId === 'poll') return { result: { confirms: [] } };
      return { effects: [] };
    });
    const items = [
      { id: 'link:0', label: 'Release', url: 'https://github.com/o/r/actions/runs/1', disabled: false },
      { id: 'x:settings', label: '设置', disabled: false, icon: 'settings', iconOnly: true },
      { id: 'x:more', label: '收起详情', disabled: false, disclosure: 'open' },
      { id: 'x:job:1', label: 'build', disabled: false, zone: 'details' },
      { id: 'x:refresh', label: '刷新', disabled: false, icon: 'refresh-cw', zone: 'details' },
      { id: 'x:scope:repo', label: 'o/r', disabled: false, selected: true, zone: 'details' },
      { id: 'x:scope:all', label: '所有仓库', disabled: false, zone: 'details' },
      { id: 'x:notify', label: '发版时自动开通知', disabled: false, zone: 'details', toggle: { on: false, title: '发版时自动开通知' } },
      { id: 'x:model', label: '选择模型', disabled: false, zone: 'details', modelSelect: true,
        clearAction: { id: 'x:model:clear', label: '跟随当前任务', selected: false } },
      { id: 'x:model-default', label: '选择总结模型', disabled: false, zone: 'details', modelSelect: true,
        clearAction: { id: 'x:model-default:clear', label: '跟随默认模型', selected: true } },
      { id: 'x:poll', label: '刷新运行', disabled: false, icon: 'refresh-cw', iconOnly: true },
      { id: 'link:9', label: '查看失败日志', url: 'https://github.com/o/r/actions/runs/1/job/2', disabled: false, icon: 'file-text', primary: true },
      { id: 'x:follow', label: '开启通知', disabled: false, icon: 'bell', bogus: true, zone: 'elsewhere' },
      { id: 'x:rerun', label: '重新运行', disabled: false, zone: 'details' },
      { id: 'link:11', label: '打开任务', url: 'cindy://sessions/abc', disabled: false },
      { id: 'link:12', label: '打开构建产物', url: 'https://example.com/artifact', disabled: false, zone: 'details', displayParts: ['构建产物'] },
    ];
    const structured = {
      status: 'failure',
      progress: { segments: ['success', 'failure', 'queued'], lines: ['失败 · 3 个作业中 1 个失败'], end: '用时 8 分' },
      callout: ['build 失败', '卡在「Compile」'],
      details: [
        { row: { status: 'failure', lines: ['build', '第 2/3 步 · Compile'], end: '2 分', level: 1, action: 'x:job:1', open: true } },
        { row: { status: 'success', lines: ['Checkout'], end: '18 秒', level: 2 } },
        { text: '#1 · 16:05 检查' },
        { action: 'link:12' },
        { text: '下次更新前保留' },
        { action: 'x:refresh' },
        { action: 'x:scope:repo' },
        { action: 'x:scope:all' },
        { action: 'x:notify' },
        { action: 'x:model' },
        { action: 'x:model-default' },
      ],
    };
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const render = (data: Record<string, unknown>) => act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'c', text: 'Release\no/r · main',
      data: { pluginId: 'any-plugin', revision: '1', items, ...data },
    })));
    await render({ structured });
    const byLabel = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    const text = container.textContent ?? '';
    for (const part of ['o/r · main', '失败 · 3 个作业中 1 个失败', '用时 8 分', 'build 失败', '卡在「Compile」', '第 2/3 步 · Compile', 'Checkout', '18 秒', '#1 · 16:05 检查']) expect(text).toContain(part);
    expect(byLabel('Release: plugins.openLinkHost').getAttribute('role')).toBe('link');
    const progressRow = byLabel('失败 · 3 个作业中 1 个失败, 用时 8 分');
    expect(progressRow.getAttribute('aria-description')).toBe('收起详情');
    expect(progressRow.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[role="image"][aria-label="plugins.structuredStatusFailure"]')).not.toBeNull();
    expect(container.querySelector('[role="image"][aria-label="plugins.structuredStatusSuccess"]')).not.toBeNull();
    expect(byLabel('重新运行')).not.toBeNull();
    expect(byLabel('打开任务').querySelector('[data-icon="ExternalLink"]')).toBeNull();
    expect(byLabel('查看失败日志').querySelector('[data-icon="FileText"]')).not.toBeNull();
    expect(byLabel('打开构建产物').textContent).toBe('构建产物');
    expect(text.indexOf('构建产物')).toBeLessThan(text.indexOf('下次更新前保留'));
    expect(byLabel('build').getAttribute('aria-expanded')).toBe('true');
    expect(byLabel('o/r').getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('input[aria-label="发版时自动开通知"]')).not.toBeNull();
    expect(byLabel('跟随当前任务')).not.toBeNull();
    expect(byLabel('选择模型').compareDocumentPosition(byLabel('跟随当前任务')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(byLabel('跟随默认模型')).toBeNull();
    expect(byLabel('刷新运行').textContent).toBe('');
    expect(byLabel('开启通知').textContent).toBe('开启通知');
    const footer = [...container.querySelectorAll('button')].map(button => button.getAttribute('aria-label'));
    expect(footer.indexOf('查看失败日志')).toBeGreaterThan(footer.indexOf('开启通知'));

    await act(async () => byLabel('build').click());
    expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId: 'x:job:1' })], expect.anything());
    await render({ structured, revision: 'after-job' });
    await act(async () => byLabel('跟随当前任务').click());
    expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId: 'x:model:clear' })], expect.anything());

    h.status = 'offline';
    await render({ structured, revision: '2' });
    expect(byLabel('build').disabled).toBe(true);
    expect(byLabel('设置').disabled).toBe(true);
    expect(byLabel('跟随当前任务').disabled).toBe(true);
    expect(byLabel('查看失败日志').disabled).toBe(false);
    expect(byLabel('失败 · 3 个作业中 1 个失败, 用时 8 分').disabled).toBe(true);
    expect(byLabel('失败 · 3 个作业中 1 个失败, 用时 8 分').style.opacity).toBe('');
    const { Linking } = await import('react-native');
    await act(async () => byLabel('查看失败日志').click());
    expect(Linking.openURL).toHaveBeenCalledWith('https://github.com/o/r/actions/runs/1/job/2');

    h.status = 'online';
    await render({ structured: { ...structured, details: [...structured.details, { row: { lines: [false], level: 1 } }] }, revision: '3' });
    expect(container.textContent).not.toContain('build 失败');
    expect(byLabel('收起详情')).not.toBeNull();
  });
});

describe("native plugin card deliberate actions", () => {
  it('recovers the latest mail draft after automatic and manual retries without replaying edits', async () => {
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const onChange = vi.fn();
    await act(async () => root.render(createElement(MobileMailHtmlPreview, { html: '<p>Hello</p>', deviceId: 'device', onChange })));
    const first = h.web;
    const edit = (text: string) => ({ nativeEvent: { data: JSON.stringify({ type: 'mail-text', documentId: 0, id: '0', text }) } });
    act(() => first.onMessage(edit('Edited')));
    const node = container.querySelector('[data-testid="html-preview"]');
    act(() => first.onRenderProcessGone({ nativeEvent: { didCrash: false } }));
    expect(container.querySelector('[data-testid="html-preview"]')).not.toBe(node);
    expect(h.web.source.html).toContain('Edited');
    act(() => { first.onMessage(edit('Late')); first.onRenderProcessGone(); });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="html-preview"]')).not.toBeNull();
    const second = h.web;
    act(() => second.onMessage(edit('Latest draft')));
    act(() => second.onRenderProcessGone({ nativeEvent: { didCrash: true } }));
    expect(container.querySelector('[data-testid="html-preview"]')).toBeNull();
    expect(container.textContent).toContain('files.preview.readFailed');
    const retry = [...container.querySelectorAll('button')].find(button => button.textContent === 'message.attachmentPreview.retry')!;
    act(() => { retry.click(); retry.click(); });
    const third = h.web;
    expect(third).not.toBe(second);
    expect(third.source.html).toContain('Latest draft');
    expect(container.textContent).not.toContain('files.preview.readFailed');
    h.inject.mockClear();
    act(() => {
      first.onRenderProcessGone();
      second.onRenderProcessGone();
      second.onLoadEnd();
      second.onMessage(edit('Late'));
    });
    expect(h.inject).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(h.web).toBe(third);
    act(() => third.onMessage(edit('Continued')));
    expect(onChange).toHaveBeenLastCalledWith('<p>Continued</p>', 'Continued');
    act(() => third.onRenderProcessGone());
    expect(container.querySelector('[data-testid="html-preview"]')).toBeNull();
    expect(container.textContent).toContain('files.preview.readFailed');
  });

  it('manually reopens a failed read-only mail preview with the original HTML', async () => {
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(MobileMailHtmlPreview, { html: '<p>Read this</p>', deviceId: 'device' })));
    expect(h.web.source.html).toContain('Read this');
    act(() => h.web.onRenderProcessGone());
    act(() => h.web.onRenderProcessGone());
    expect(container.querySelector('[data-testid="html-preview"]')).toBeNull();
    expect(container.textContent).toContain('files.preview.readFailed');
    act(() => [...container.querySelectorAll('button')].find(button => button.textContent === 'message.attachmentPreview.retry')!.click());
    expect(h.web.source.html).toContain('Read this');
    expect(h.web.source.html).not.toContain('data-cindy-mail-run');
    expect(container.querySelector('[data-testid="html-preview"]')).not.toBeNull();
  });

  it('recovers a read-only mail preview after iOS content process termination and retries manually after the second loss', async () => {
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(MobileMailHtmlPreview, { html: '<p>Read this</p>', deviceId: 'device' })));
    const first = h.web;
    expect(typeof first.onContentProcessDidTerminate).toBe('function');
    act(() => first.onLoadEnd());
    expect(first.onShouldStartLoadWithRequest({ url: 'about:blank' })).toBe(false);
    act(() => first.onContentProcessDidTerminate({ nativeEvent: {} }));
    const second = h.web;
    expect(second).not.toBe(first);
    expect(second.source.html).toContain('Read this');
    expect(second.onShouldStartLoadWithRequest({ url: 'about:blank' })).toBe(true);
    act(() => { first.onContentProcessDidTerminate(); first.onRenderProcessGone(); first.onLoadEnd(); });
    expect(h.web).toBe(second);
    expect(second.onShouldStartLoadWithRequest({ url: 'about:blank' })).toBe(true);
    act(() => second.onLoadEnd());
    expect(second.onShouldStartLoadWithRequest({ url: 'about:blank' })).toBe(false);
    act(() => second.onContentProcessDidTerminate({ nativeEvent: {} }));
    expect(container.querySelector('[data-testid="html-preview"]')).toBeNull();
    expect(container.textContent).toContain('files.preview.readFailed');
    act(() => [...container.querySelectorAll('button')].find(button => button.textContent === 'message.attachmentPreview.retry')!.click());
    expect(h.web).not.toBe(second);
    expect(h.web.source.html).toContain('Read this');
    expect(h.web.onShouldStartLoadWithRequest({ url: 'about:blank' })).toBe(true);
    expect(container.querySelector('[data-testid="html-preview"]')).not.toBeNull();
  });

  it('autosaves direct HTML typing through the shared card without reloading the editing document', async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_d: string, _c: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const key = '12345678-1234-1234-1234-123456789abc';
    const html = '<style>p{color:red}</style><p>Hello</p><img src="cid:card">';
    const fields = [...['to','cc','bcc','subject','body'].map(name => ({ name, label: name, value: '', kind: 'hidden' })),
      { name: 'bodyHtml', label: 'HTML', kind: 'mail-html', value: html }];
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'text', data: {
      pluginId: 'mail', revision: '1', form: fields, changeAction: `mail:change:${key}`, items: [],
      mail: { key, accountId: 'a', draftId: 'd', from: '', fields, state: 'draft', status: 'Draft', sendLabel: 'Send', fromLabel: 'From', attachments: [] },
    } })));
    const source = h.web.source;
    expect(source.html).toContain("script-src 'none'");
    expect(container.textContent).not.toContain('plugins.mailEditText');
    expect(container.querySelector('textarea')).toBeNull();
    const message = (data: unknown) => h.web.onMessage({ nativeEvent: { data: JSON.stringify(data) } });
    await act(async () => {
      message({ type: 'mail-text', documentId: 99, id: '0', text: 'stale' });
      message({ type: 'mail-text', documentId: 0, id: '99', text: 'forged' });
    });
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => {
      message({ type: 'mail-text', documentId: 0, id: '0', text: '你好\nCherry' });
    });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ formValues: expect.objectContaining({
      body: '你好\nCherry', bodyHtml: '<style>p{color:red}</style><p>你好<br>Cherry</p><img src="cid:card">',
    }) }) }));
    expect(h.web.source).toBe(source);
    expect(h.web.source.html).toContain("script-src 'none'");
  });
  it('opens an image and hides its attachment tile after insertion while retaining its MIME part and head styles', async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] })), open = vi.fn();
    h.invoke.mockImplementation(async (_d: string, _c: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`, key = '12345678-1234-1234-1234-123456789abc';
    const fields = [...['to','cc','bcc','subject','body'].map(name => ({ name, label: name, value: '' })),
      { name: 'bodyHtml', label: 'HTML', kind: 'hidden', value: '<style>.card{color:red}</style><p>Keep</p>' },
      { name: 'attachmentItems', label: 'Files', kind: 'mail-attachments', value: JSON.stringify([
        { key: 'image', filename: 'photo.png', mimeType: 'image/png', previewUrl: url, bytes: 1000 },
        { key: 'pdf', filename: 'notes.pdf', mimeType: 'application/pdf' },
      ]) }];
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'image', onOpenAttachment: open, data: {
      pluginId: 'mail', revision: '1', form: fields, changeAction: `mail:change:${key}`, items: [],
      mail: { key, accountId: 'a', draftId: 'd', from: '', fields, state: 'draft', status: 'Draft', sendLabel: 'Send', fromLabel: 'From', attachments: [] },
    } })));
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent?.includes('photo.png'))!.click());
    expect(open).toHaveBeenCalledWith(url, 'photo.png');
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === 'plugins.mailInsertImage')!.click());
    const inserted = dispatch.mock.calls.at(-1)![0] as any;
    expect(inserted.input.formValues.bodyHtml).toContain('src="cid:image-1@cindy.local"');
    expect(inserted.input.formValues.bodyHtml).not.toContain('cindy-media:');
    expect(JSON.parse(inserted.input.formValues.attachmentItems)).toHaveLength(2);
    expect(container.textContent).not.toContain('plugins.mailInsertImage');
    expect(container.textContent).not.toContain('photo.png');
    expect(container.textContent).toContain('notes.pdf');
    expect(inserted.input.formValues.bodyHtml).toContain('<style>.card{color:red}</style>');
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === '×')!.click());
    const removed = (dispatch.mock.calls.at(-1)![0] as any).input.formValues;
    expect(JSON.parse(removed.attachmentItems).map((file: any) => file.key)).toEqual(['image']);
    expect(removed.bodyHtml).toBe(inserted.input.formValues.bodyHtml);
    expect(container.textContent).not.toContain('notes.pdf');
  });
  it('resolves inline images for an inert phone preview and keeps the saved CID HTML intact', async () => {
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const html = '<p>Hello</p><img src="cid:logo">';
    h.resolve.mockResolvedValue({ url: 'data:image/png;base64,aGVsbG8=', previewable: true });
    await act(async () => root.render(createElement(MobileMailHtmlPreview, {
      html, deviceId: 'device', images: [{ cid: 'logo', url: `cindy-media://blobs/${'a'.repeat(64)}.png` }],
    })));
    const preview = container.querySelector('[data-testid="html-preview"]')!;
    expect(h.inject.mock.calls.some(([script]) => script.includes('data:image/png;base64,aGVsbG8='))).toBe(true);
    expect(preview.getAttribute('data-html')).toContain("script-src 'none'");
    expect(preview.getAttribute('data-html')).not.toMatch(/data-cindy-mail-run|pre-wrap/);
    expect(html).toContain('src="cid:logo"');
    expect(h.invoke).not.toHaveBeenCalled();
  });
  it('repaints native reading colors on theme changes without replacing the document or changing mail', async () => {
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const html = '<p style="background:rgb(249,154,60);color:black">Ticket</p><section style="background:linear-gradient(#fff,#eee);color:#000">Gradient</section>';
    const render = () => act(async () => root.render(createElement(MobileMailHtmlPreview, { html, deviceId: 'device' })));
    await render();
    const source = h.web.source;
    const frame = document.createElement('iframe'); document.body.append(frame);
    try {
      const doc = frame.contentDocument!;
      doc.open(); doc.write(source.html); doc.close();
      const view = Object.assign(doc.defaultView!, { ReactNativeWebView: { postMessage: () => undefined } });
      h.inject.mockImplementation(script => new Function('document', 'window', 'getComputedStyle', 'requestAnimationFrame', 'setTimeout', script)(doc, view, view.getComputedStyle.bind(view), () => 0, () => 0));
      for (const mode of ['dark', 'light', 'dark']) {
        h.mode = mode;
        await render();
        expect(h.web.source).toBe(source);
        expect(doc.querySelector('p')!.style.backgroundColor).toBe(mode === 'dark' ? 'rgb(129, 71, 14)' : 'rgb(249, 154, 60)');
        expect(doc.querySelector('section')!.style.backgroundImage).toBe(mode === 'dark' ? 'none' : 'linear-gradient(rgb(255, 255, 255), rgb(238, 238, 238))');
        expect(doc.querySelector('[data-cindy-mail-run]')).toBeNull();
      }
      expect(h.invoke).not.toHaveBeenCalled();
    } finally { h.inject.mockReset(); frame.remove(); }
  });
  it('uploads from the phone then attaches to the same card; cancellation never dispatches', async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const key = '12345678-1234-1234-1234-123456789abc';
    const fields = [...['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name })),
      { name: 'attachmentItems', label: 'Files', value: '[]', kind: 'mail-attachments' }];
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'upload', data: {
      pluginId: 'mail', revision: '1', form: fields, mailUpload: true, changeAction: `mail:change:${key}`, items: [],
      mail: { accountId: 'a', draftId: 'd', key, from: 'a@example.test', fields, state: 'draft', status: 'Draft',
        sendLabel: 'Send', fromLabel: 'From', attachments: [] },
    } })));
    const button = () => [...container.querySelectorAll('button')].find(b => b.textContent === 'plugins.mailAttach')!;
    h.pick.mockResolvedValueOnce(null);
    await act(async () => button().click());
    expect(dispatch).not.toHaveBeenCalled();
    const upload = { url: 'xdt-attach-oss://test-reference', name: 'plan.pdf' };
    h.pick.mockImplementationOnce(async ({ deliver }: { deliver(file: typeof upload): Promise<boolean> }) => {
      await deliver(upload);
      return upload;
    });
    await act(async () => button().click());
    expect(h.pick).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'device', isActive: expect.any(Function) }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ actionId: `mail:attach:${key}`,
      input: expect.objectContaining({ mailAttachment: upload, formValues: expect.objectContaining({ subject: 'subject' }) }) }));
  });
  it('deletes without saving fields and replaces the editor with a compact status and subject', async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const key = '12345678-1234-1234-1234-123456789abc';
    const fields = ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name }));
    const id = `mail:delete:${key}`;
    const render = (state: 'draft' | 'deleted') => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 's', callId: 'delete', data: {
        pluginId: 'mail', revision: state, form: fields, items: [{ id, label: 'Delete draft', disabled: false }],
        mail: { accountId: 'a', draftId: 'd', key, from: 'a@example.test', fields, state, status: state,
          sendLabel: 'Send', fromLabel: 'From', deleteLabel: 'Delete draft', attachments: [] },
      },
    }));
    await act(async () => render('draft'));
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Delete draft')!.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ actionId: id }));
    expect(dispatch.mock.calls[0][0]).not.toHaveProperty('input.formValues');
    await act(async () => render('deleted'));
    expect(container.querySelectorAll('textarea,button')).toHaveLength(0);
    expect(container.textContent).toContain('deleted');
    expect(container.textContent).toContain('subject');
    expect(container.textContent).not.toContain('body');
    expect(container.textContent).not.toContain('a@example.test');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each(['cancel', 'now'])('allows %s during a locked send countdown without resubmitting fields', async (operation) => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const key = '12345678-1234-1234-1234-123456789abc';
    const fields = ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name }));
    const id = `mail:${operation}:${key}`;
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'waiting', data: {
      pluginId: 'mail', revision: '1', form: fields, items: [{ id, label: operation, disabled: false }],
      mail: { accountId: 'a', draftId: 'd', key, from: 'a@example.test', fields, state: 'sending', status: 'Waiting',
        sendLabel: 'Send', fromLabel: 'From', attachments: [], pendingSend: { deadline: Date.now() + 10000, label: '{seconds}s', cancelLabel: 'cancel', sendNowLabel: 'now' } },
    } })));
    expect([...container.querySelectorAll('textarea')].every(el => el.disabled)).toBe(true);
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === operation)!.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ actionId: id }));
    expect(dispatch.mock.calls[0][0]).not.toHaveProperty('input.formValues');
  });
  it('allows cancel while syncing before sending without unlocking inputs or resubmitting fields', async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const key = '12345678-1234-1234-1234-123456789abc';
    const fields = ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name }));
    const id = `mail:cancel:${key}`;
    await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'preparing', data: {
      pluginId: 'mail', revision: '1', form: fields, items: [{ id, label: 'Undo', disabled: false }],
      mail: { accountId: 'a', draftId: 'd', key, from: 'a@example.test', fields, state: 'sending', status: 'Syncing draft before sending…',
        sendLabel: 'Send', fromLabel: 'From', cancelLabel: 'Undo', attachments: [] },
    } })));
    expect([...container.querySelectorAll('textarea')].every(el => el.disabled)).toBe(true);
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Undo')!.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ actionId: id }));
    expect(dispatch.mock.calls[0][0]).not.toHaveProperty('input.formValues');
  });
  it("publishes edits without a click and keeps newer typing through an autosave card update", async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(
      async (_device: string, _channel: string, args: any[]) => {
        if (args[0].collectionId === "plugin-results")
          return dispatch(args[0].input);
        if (args[0].actionId === "open-interaction")
          return { result: { pageId: "page" } };
        return { result: { confirms: [] } };
      },
    );
    const container = document.createElement("div"),
      root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const renderCard = (revision: string, value: string) =>
      root.render(
        createElement(PluginCardActions, {
          deviceId: "device",
          sessionId: "edit-task",
          callId: "card",
          data: {
            pluginId: "practice",
            revision,
            changeAction: "change:one",
            form: [
              {
                name: "to",
                label: "To",
                value: "Jane <jane@example.test>, Rigo <rigo@example.test>",
                kind: "recipients",
                row: "recipients",
              },
              {
                name: "cc",
                label: "Cc",
                value: "Emma <emma@example.test>",
                kind: "recipients",
                row: "recipients",
              },
              { name: "bcc", label: "Bcc", value: "Hidden <hidden@example.test>", kind: "recipients", collapsed: true },
              { name: "body", label: "Message", value, multiline: true },
            ],
            items: [
              { id: "send", label: "Send", submit: true, disabled: false },
            ],
          },
        }),
      );
    await act(async () => renderCard("one", "Initial"));
    expect(container.querySelector('button[aria-label="Bcc: plugins.expandFields (1)"]')?.textContent).toBe("+1");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "plugins.expandFields")!
        .click(),
    );
    expect(
      [...container.querySelectorAll("span")].filter(
        (el) => el.textContent === "To",
      ),
    ).toHaveLength(1);
    expect(container.querySelector('textarea[aria-label="Bcc"]')).toBeTruthy();
    const cc = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Cc"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(cc, "Latest <latest@example.test>");
      cc.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const input = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(input, "Latest edit");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const barrier = pendingGhostCardFormDelivery(
        JSON.stringify(["device", "edit-task"]),
      );
      expect(barrier).toBeDefined();
      expect(await barrier).toBe(true);
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        formChange: true,
        formValues: expect.objectContaining({
          body: "Latest edit",
          cc: "Latest <latest@example.test>",
          bcc: "Hidden <hidden@example.test>",
        }),
      }),
    );
    expect(input.disabled).toBe(false);
    await act(async () => renderCard("two", "Older autosave receipt"));
    expect(input.value).toBe("Latest edit");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "Send")!
        .click(),
    );
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        formKey: "change:one",
        formValues: expect.objectContaining({
          body: "Latest edit",
          cc: "Latest <latest@example.test>",
          bcc: "Hidden <hidden@example.test>",
        }),
      }),
    );
  });
  it("submits edited text and holds all fields until the card revision changes", async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(
      async (_device: string, _channel: string, args: any[]) => {
        if (args[0].collectionId === "plugin-results")
          return dispatch(args[0].input);
        if (args[0].actionId === "open-interaction")
          return { result: { pageId: "page" } };
        if (args[0].actionId === "poll") return { result: { confirms: [] } };
        return { effects: [] };
      },
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    unmount = () => {
      act(() => root.unmount());
      container.remove();
    };
    const renderCard = (revision: string, value: string) =>
      root.render(
        createElement(PluginCardActions, {
          deviceId: "device",
          sessionId: "session",
          callId: "call",
          data: {
            pluginId: "practice",
            revision,
            form: [{ name: "body", label: "Message", value, multiline: true }],
            items: [
              { id: "send", label: "Send", disabled: false, submit: true },
            ],
          },
        }),
      );
    await act(async () => renderCard("one", "Initial"));
    expect(container.textContent).not.toContain("Bcc");
    const input = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(input, "Edited\n\nMessage");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => renderCard("one", "Initial"));
    expect(container.textContent).not.toContain("Bcc");
    expect(input.value).toBe("Edited\n\nMessage");
    const button = container.querySelector("button")!;
    await act(async () => button.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ formValues: { body: "Edited\n\nMessage" } }),
    );
    expect(button.disabled).toBe(true);
    expect(input.disabled).toBe(true);
    await act(async () => button.click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    await act(async () => renderCard("two", "Saved reply"));
    expect(input.value).toBe("Saved reply");
    expect(input.disabled).toBe(false);
    expect(button.disabled).toBe(false);
  });
  it.each(['transient', 'expired'])('keeps acknowledged actions usable after a %s poll failure', async (failure) => {
    vi.useFakeTimers();
    let opens = 0, polls = 0;
    const dispatch = vi.fn(async () => ({ effects: [] }));
    h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
      const request = args[0];
      if (request.collectionId === 'plugin-results') return dispatch();
      if (request.actionId === 'open-interaction') return { result: { pageId: `page-${++opens}` } };
      if (request.actionId === 'poll') {
        if (++polls === 1) throw new Error(failure === 'expired' ? '[NOT_FOUND] Plugin page is no longer available' : 'poll timed out');
        return { result: { confirms: [] } };
      }
      return { effects: [] };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 'session', callId: 'call',
      data: { pluginId: 'practice', revision: 'unchanged', items: [{ id: 'refresh', label: 'Refresh', disabled: false }] },
    })));
    const button = container.querySelector('button')!;
    await act(async () => button.click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(dispatch).toHaveBeenCalledTimes(1);
    await act(async () => button.click());
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(opens).toBe(failure === 'expired' ? 2 : 1);
    expect(button.disabled).toBe(false);
  });

  it.each([false, true])(
    "releases only a known successful delivery (unknown=%s)",
    async (unknown) => {
      const dispatch = vi.fn(async () => {
        if (unknown) throw new Error("lost receipt");
        return { effects: [] };
      });
      h.invoke.mockImplementation(
        async (_device: string, _channel: string, args: any[]) => {
          if (args[0].collectionId === "plugin-results") return dispatch();
          if (args[0].actionId === "open-interaction")
            return { result: { pageId: "page" } };
          if (args[0].actionId === "poll") return { result: { confirms: [] } };
          return { effects: [] };
        },
      );
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      unmount = () => {
        act(() => root.unmount());
        container.remove();
      };
      await act(async () =>
        root.render(
          createElement(PluginCardActions, {
            deviceId: "device",
            sessionId: "session",
            callId: "call",
            data: {
              pluginId: "practice",
              revision: "unchanged",
              items: [{ id: "again", label: "Again", disabled: false }],
            },
          }),
        ),
      );
      const button = container.querySelector("button")!;
      await act(async () => button.click());
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(button.disabled).toBe(unknown);
      expect(button.style.opacity).toBe(unknown ? '0.45' : '');
      await act(async () => button.click());
      expect(dispatch).toHaveBeenCalledTimes(unknown ? 1 : 2);
    },
  );

  it('keeps actions retryable with actionFailed when open-interaction fails before dispatch', async () => {
    let allowOpen = false;
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') {
        if (!allowOpen) throw new Error('[NOT_FOUND] Plugin page is no longer available');
        return { result: { pageId: 'mail-page' } };
      }
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const key = '12345678-1234-1234-1234-123456789abc';
    const fields = ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name, multiline: name === 'body' }));
    const sendId = `mail:send:${key}`;
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 'mail-retry', callId: 'draft-1',
      data: {
        pluginId: 'google-gmail', revision: '1', form: fields, changeAction: `mail:change:${key}`,
        items: [{ id: sendId, label: 'Send', disabled: false, submit: true }],
        mail: { accountId: 'a', draftId: 'd', key, from: 'a@example.test', fields, state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From', attachments: [] },
      },
    })));
    const sendButton = () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Send')!;
    await act(async () => sendButton().click());
    expect(dispatch).not.toHaveBeenCalled();
    expect(container.textContent).toContain('plugins.actionFailed');
    expect(container.textContent).not.toContain('plugins.pageUnconfirmed');
    expect(sendButton().disabled).toBe(false);
    expect(sendButton().style.opacity).toBe('');
    const body = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="body"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(body, 'Updated body');
      body.dispatchEvent(new Event('input', { bubbles: true }));
      expect(await pendingGhostCardFormDelivery(JSON.stringify(['device', 'mail-retry']))).toBe(false);
    });
    expect(container.textContent).not.toContain('plugins.pageUnconfirmed');
    expect(sendButton().disabled).toBe(false);
    allowOpen = true;
    await act(async () => sendButton().click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      actionId: sendId,
      input: expect.objectContaining({
        pageId: 'mail-page',
        formValues: expect.objectContaining({ body: 'Updated body' }),
      }),
    }));
    expect(container.textContent).not.toContain('plugins.actionFailed');
    expect(container.textContent).not.toContain('plugins.pageUnconfirmed');
    await act(async () => {
      expect(await pendingGhostCardFormDelivery(JSON.stringify(['device', 'mail-retry']))).toBeUndefined();
    });
    expect(sendButton().disabled).toBe(true);
    expect(sendButton().style.opacity).toBe('0.45');
  });

  it('keeps Send and Send now processing until the computer reports, then explains a slow or unconfirmed click', async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'mail-page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const key = '22345678-1234-1234-1234-123456789abc';
    const fields = ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name }));
    const sendId = `mail:send:${key}`;
    const cancelId = `mail:cancel:${key}`;
    const nowId = `mail:now:${key}`;
    const baseMail = { accountId: 'a', draftId: 'd', key, from: 'a@example.test', fields, sendLabel: 'Send', fromLabel: 'From', attachments: [] };
    const button = (text: string) => [...container.querySelectorAll('button')].find(b => b.textContent === text);
    const draft = (pending: unknown) => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 'mail-smooth', callId: 'draft-smooth',
      data: {
        pluginId: 'google-gmail', revision: '1', form: fields, changeAction: `mail:change:${key}`, pending,
        items: [{ id: sendId, label: 'Send', pendingLabel: 'Sending…', disabled: false, submit: true }],
        mail: { ...baseMail, state: 'draft', status: 'Synced to Gmail' },
      },
    }));

    await act(async () => draft(null));
    await act(async () => button('Send')!.click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(button('Send')).toBeUndefined();
    expect(button('Sending…')!.disabled).toBe(true);
    expect(container.textContent).toContain('Synced to Gmail');
    await act(async () => draft({ clickId: 'phonesend01', actionId: sendId, label: 'Sending…', phase: 'pending' }));
    expect(button('Sending…')!.disabled).toBe(true);

    const pendingSend = { deadline: Date.now() + 10000, label: 'Sending in {seconds}s', cancelLabel: 'Undo', sendNowLabel: 'Send now' };
    const countdown = (pending: unknown) => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 'mail-smooth', callId: 'draft-smooth',
      data: {
        pluginId: 'google-gmail', revision: '2', form: fields, pending,
        items: [
          { id: cancelId, label: 'Undo', disabled: false },
          { id: nowId, label: 'Send now', pendingLabel: 'Sending…', disabled: false },
        ],
        mail: { ...baseMail, state: 'sending', status: 'Sending in 10s', pendingSend },
      },
    }));
    await act(async () => countdown(null));
    expect(button('Send now')!.disabled).toBe(false);
    await act(async () => button('Send now')!.click());
    expect(button('Sending…')!.disabled).toBe(true);
    expect(button('Undo')!.disabled).toBe(true);

    await act(async () => countdown({ clickId: 'phonenow001', actionId: nowId, label: 'Sending…', phase: 'slow' }));
    expect(button('Sending…')!.disabled).toBe(true);
    expect(container.textContent).toContain('plugins.actionSlow');

    await act(async () => countdown({ clickId: 'phonenow001', actionId: nowId, label: 'Sending…', phase: 'unconfirmed' }));
    expect(button('Send now')!.disabled).toBe(false);
    expect(button('Undo')!.disabled).toBe(false);
    expect(container.textContent).toContain('plugins.actionUnconfirmed');
    expect(container.textContent).not.toContain('plugins.actionSlow');
  });

  it('on a computer that does not report clicks keeps the earlier behavior: a plain button frees once delivered', async () => {
    const dispatch = vi.fn(async (_input: unknown) => ({ effects: [] }));
    h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
      if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
      if (args[0].actionId === 'open-interaction') return { result: { pageId: 'legacy-page' } };
      return { result: { confirms: [] } };
    });
    const container = document.createElement('div'), root = createRoot(container);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(createElement(PluginCardActions, {
      deviceId: 'device', sessionId: 'legacy-click', callId: 'legacy-card',
      data: { pluginId: 'cindy-github', revision: '1', items: [{ id: 'pr:publish', label: 'Publish', pendingLabel: 'Publishing…', disabled: false }] },
    })));
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Publish')!.click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect([...container.querySelectorAll('button')].find(b => b.textContent === 'Publish')!.disabled).toBe(false);
  });
});

it('hides empty recipient add controls in sent mail but keeps existing addresses readable', async () => {
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const fields = [
    { name: 'to', label: 'To', value: 'to@example.test', kind: 'recipients' as const },
    { name: 'cc', label: 'Cc', value: '', kind: 'recipients' as const },
    { name: 'bcc', label: 'Bcc', value: 'hidden@example.test', kind: 'recipients' as const, collapsed: true },
    { name: 'subject', label: 'Subject', value: 'Sent mail' },
    { name: 'body', label: 'Message', value: 'Sent body', multiline: true },
  ];
  await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'sent', data: {
    pluginId: 'mail', revision: '1', form: fields, items: [],
    mail: { accountId: 'a', draftId: 'd', key: '12345678-1234-1234-1234-123456789abc', from: 'a@example.test', fields,
      state: 'sent', status: 'Sent', sendLabel: 'Send', fromLabel: 'From', attachments: [] },
  } })));
  expect(container.textContent).not.toContain('Cc');
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Bcc: plugins.expandFields (1)"]')!.click());
  expect(container.querySelector('textarea[aria-label="Cc"]')).toBeNull();
  const bcc = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Bcc"]')!;
  expect(bcc.value).toBe('hidden@example.test');
  expect(bcc.disabled).toBe(true);
  expect(h.invoke).not.toHaveBeenCalled();
});

it('hides superseded mail entirely instead of showing another draft-updated card', async () => {
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const fields = ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name === 'body' ? 'Historical body' : name }));
  await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'old', data: {
    pluginId: 'mail', revision: '1', form: fields, items: [{ id: 'send', label: 'Send', disabled: false }],
    mail: { accountId: 'a', draftId: 'd', key: '12345678-1234-1234-1234-123456789abc', from: 'a@example.test', fields,
      state: 'draft', status: 'Saved', sendLabel: 'Send', fromLabel: 'From', attachments: [], supersededBy: 'new' },
  } })));
  expect(container.innerHTML).toBe('');
  expect(h.invoke).not.toHaveBeenCalled();
});


it('keeps a card preview through notification center and acknowledges it after reconnecting', async () => {
  vi.useFakeTimers();
  const intent = { id: 'preview-1', kind: 'preview', pluginId: 'design', ghostName: 'Design', url: 'http://localhost:1234/draft' };
  h.invoke.mockImplementation(async (_device, _channel, [request]) => ({ result:
    request.actionId === 'open-interaction' ? { pageId: 'card-page' } :
    request.actionId === 'poll' ? { confirms: [], intents: [intent] } : {} }));
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const render = () => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 's', callId: 'c',
    data: { pluginId: 'design', revision: '1', items: [{ id: 'preview', label: 'Open draft', disabled: false }] },
  }));
  await act(async () => render());
  await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Open draft')!.click());
  const preview = container.querySelector<HTMLButtonElement>('[data-testid="plugin-preview"]');
  expect(preview?.textContent).toBe(intent.url);
  const calls = h.invoke.mock.calls.length;
  previewModule.retainsPreviewOnBackground = true;
  await act(async () => h.appStateChange('inactive'));
  await act(async () => h.appStateChange('background'));
  await act(async () => { h.status = 'stopped'; render(); });
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(h.invoke.mock.calls).toHaveLength(calls);
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBe(preview);
  await act(async () => h.appStateChange('active'));
  expect(h.preview.reconnecting).toBe(true);
  const early = h.preview.readPreview(intent.url, 0);
  const settled = vi.fn();
  void early.then(settled, settled);
  await act(async () => { await Promise.resolve(); });
  expect(settled).not.toHaveBeenCalled();
  const receipt = Promise.withResolvers<unknown>();
  h.invoke.mockImplementationOnce(() => receipt.promise);
  await act(async () => { h.status = 'online'; render(); });
  expect(h.preview.reconnecting).toBe(true);
  expect(settled).not.toHaveBeenCalled();
  await act(async () => receipt.resolve({ result: { confirms: [], intents: [intent] } }));
  expect(h.preview.reconnecting).toBe(false);
  await early;
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBe(preview);
  await h.preview.readPreview(intent.url, 49152, 'revision');
  expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({
    actionId: 'preview:fetch', resourceRef: { collectionId: 'plugins', kind: 'plugin', id: 'design' },
    input: { pageId: 'card-page', intentId: 'preview-1', url: intent.url, offset: 49152, revision: 'revision' },
  })]);
  await act(async () => preview!.click());
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBeNull();
  expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({
    actionId: 'intent:ack', input: { pageId: 'card-page', intentId: 'preview-1' },
  })]);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBeNull();
});

it('keeps a card preview when its resume confirmation poll fails before the timeout', async () => {
  vi.useFakeTimers();
  const intent = { id: 'preview-1', kind: 'preview', pluginId: 'design', ghostName: 'Design', url: 'http://localhost:1234/draft' };
  let failPoll = false;
  h.invoke.mockImplementation(async (_device, _channel, [request]) => {
    if (request.actionId === 'poll' && failPoll) { failPoll = false; throw new Error('Disconnected'); }
    return { result: request.actionId === 'open-interaction' ? { pageId: 'card-page' } :
      request.actionId === 'poll' ? { confirms: [], intents: [intent] } : {} };
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  await act(async () => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 's', callId: 'c',
    data: { pluginId: 'design', revision: '1', items: [{ id: 'preview', label: 'Open draft', disabled: false }] },
  })));
  await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Open draft')!.click());
  const preview = container.querySelector('[data-testid="plugin-preview"]');
  expect(preview).not.toBeNull();
  previewModule.retainsPreviewOnBackground = true;
  await act(async () => h.appStateChange('inactive'));
  await act(async () => h.appStateChange('background'));
  failPoll = true;
  await act(async () => h.appStateChange('active'));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(h.preview.reconnecting).toBe(true);
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBe(preview);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(h.preview.reconnecting).toBe(false);
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBe(preview);
});

async function openCardPreview(root: ReturnType<typeof createRoot>, container: HTMLElement) {
  await act(async () => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 's', callId: 'c',
    data: { pluginId: 'design', revision: '1', items: [{ id: 'preview', label: 'Open draft', disabled: false }] },
  })));
  await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Open draft')!.click());
}

it('keeps a card preview when an in-flight poll fails as the app goes to the background', async () => {
  vi.useFakeTimers();
  const intent = { id: 'preview-1', kind: 'preview', pluginId: 'design', ghostName: 'Design', url: 'http://localhost:1234/draft' };
  const stale = Promise.withResolvers<unknown>();
  let holdPoll = false;
  h.invoke.mockImplementation(async (_device, _channel, [request]) => {
    if (request.actionId === 'poll' && holdPoll) { holdPoll = false; return stale.promise; }
    return { result: request.actionId === 'open-interaction' ? { pageId: 'card-page' } :
      request.actionId === 'poll' ? { confirms: [], intents: [intent] } : {} };
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  await openCardPreview(root, container);
  const preview = container.querySelector('[data-testid="plugin-preview"]');
  expect(preview).not.toBeNull();
  previewModule.retainsPreviewOnBackground = true;
  holdPoll = true;
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => {
    h.appStateChange('background');
    stale.reject(new Error('Disconnected'));
    await stale.promise.catch(() => undefined);
  });
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBe(preview);
});

it('waits silently for active before fetching a card preview resource requested during inactive', async () => {
  vi.useFakeTimers();
  const intent = { id: 'preview-1', kind: 'preview', pluginId: 'design', ghostName: 'Design', url: 'http://localhost:1234/draft' };
  h.invoke.mockImplementation(async (_device, _channel, [request]) => ({ result:
    request.actionId === 'open-interaction' ? { pageId: 'card-page' } :
    request.actionId === 'poll' ? { confirms: [], intents: [intent] } :
    request.actionId === 'preview:fetch' ? { status: 200, mime: 'text/plain', base64: '', revision: 'rev-1' } : {} }));
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const previousState = AppState.currentState;
  const setAppState = (state: 'active' | 'inactive') => act(async () => {
    AppState.currentState = state;
    h.appStateChange(state);
  });
  try {
    await openCardPreview(root, container);
    previewModule.retainsPreviewOnBackground = true;
    await setAppState('inactive');
    expect(h.preview.reconnecting).toBe(false);
    const controller = new AbortController();
    const pending = h.preview.readPreview(intent.url, 0, undefined, undefined, controller.signal);
    const settled = vi.fn();
    void pending.then(settled, settled);
    await act(async () => { await Promise.resolve(); });
    expect(settled).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId: 'preview:fetch' })]);
    await setAppState('active');
    await pending;
    expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({
      actionId: 'preview:fetch',
      input: { pageId: 'card-page', intentId: 'preview-1', url: intent.url, offset: 0 },
    })]);
    await setAppState('inactive');
    const cancelledController = new AbortController();
    const cancelled = h.preview.readPreview(intent.url, 49152, 'rev-1', undefined, cancelledController.signal);
    const cancelledOutcome = vi.fn();
    void cancelled.then(cancelledOutcome, cancelledOutcome);
    cancelledController.abort();
    await act(async () => { await Promise.resolve(); });
    expect(cancelledOutcome).toHaveBeenCalledWith(expect.objectContaining({ message: 'PLUGIN_PAGE_CLOSED' }));
    const fetchCount = h.invoke.mock.calls.filter(([, , [request]]) => request.actionId === 'preview:fetch').length;
    await setAppState('active');
    expect(h.invoke.mock.calls.filter(([, , [request]]) => request.actionId === 'preview:fetch')).toHaveLength(fetchCount);
  } finally {
    AppState.currentState = previousState;
  }
});

it('does not fetch a preview resource that was cancelled while waiting for the resume receipt', async () => {
  vi.useFakeTimers();
  const intent = { id: 'preview-1', kind: 'preview', pluginId: 'design', ghostName: 'Design', url: 'http://localhost:1234/draft' };
  h.invoke.mockImplementation(async (_device, _channel, [request]) => ({ result:
    request.actionId === 'open-interaction' ? { pageId: 'card-page' } :
    request.actionId === 'poll' ? { confirms: [], intents: [intent] } : {} }));
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  await openCardPreview(root, container);
  previewModule.retainsPreviewOnBackground = true;
  await act(async () => h.appStateChange('inactive'));
  await act(async () => h.appStateChange('background'));
  const receipt = Promise.withResolvers<unknown>();
  h.invoke.mockImplementationOnce(() => receipt.promise);
  await act(async () => h.appStateChange('active'));
  expect(h.preview.reconnecting).toBe(true);
  const controller = new AbortController();
  const cancelled = h.preview.readPreview(intent.url, 0, undefined, undefined, controller.signal);
  const outcome = vi.fn();
  void cancelled.then(outcome, outcome);
  controller.abort();
  await act(async () => { await Promise.resolve(); });
  expect(outcome).toHaveBeenCalledWith(expect.objectContaining({ message: 'PLUGIN_PAGE_CLOSED' }));
  await act(async () => receipt.resolve({ result: { confirms: [], intents: [intent] } }));
  expect(h.preview.reconnecting).toBe(false);
  expect(h.invoke).not.toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId: 'preview:fetch' })]);
});

it.each(['background', 'blur', 'offline'])('waits for a fresh preview receipt after %s', async (reason) => {
  vi.useFakeTimers();
  let holdPoll = false;
  let resumePoll: ((value: unknown) => void) | undefined;
  h.invoke.mockImplementation(async (_device, channel, args) => {
    if (holdPoll && args[0].actionId === 'poll') return new Promise(resolve => { resumePoll = resolve; });
    return pluginPreviewFixture(channel, args);
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const render = () => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 'qa-preview', callId: 'qa-preview-card',
    data: { pluginId: PREVIEW_FIXTURE_PLUGIN, revision: '1', items: [{ id: 'editor', label: 'Open draft', disabled: false }] },
  }));
  await act(async () => render());
  await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Open draft')!.click());
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(container.querySelector('[data-testid="plugin-preview"]')).not.toBeNull();
  await act(async () => {
    if (reason === 'background') h.appStateChange('background');
    if (reason === 'blur') h.focused = false;
    if (reason === 'offline') h.status = 'offline';
    render();
  });
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBeNull();
  holdPoll = true;
  await act(async () => {
    h.appStateChange('active');
    h.focused = true;
    h.status = 'online';
    render();
  });
  expect(resumePoll).toBeDefined();
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBeNull();
  await act(async () => resumePoll!(pluginPreviewFixture('maker:remote-resources:invoke', [{
    resourceRef: { id: PREVIEW_FIXTURE_PLUGIN }, actionId: 'poll',
  }])));
  expect(!!container.querySelector('[data-testid="plugin-preview"]')).toBe(reason === 'offline');
});

it.each([false, true])('opens a task link that matches the card title in app (structured: %s)', async structured => {
  h.invoke.mockImplementation(async () => ({ result: { confirms: [] } }));
  const onOpenSessionLink = vi.fn();
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'device', sessionId: 's', callId: 'c', onOpenSessionLink, text: '打开原任务',
    data: { pluginId: 'github', revision: '1', form: null,
      ...(structured ? { structured: { status: 'success' } } : {}),
      items: [{ id: 'link:0', label: '打开原任务', url: 'cindy://session/original-task', disabled: false }] } })));
  const { Alert, Linking } = await import('react-native');
  vi.mocked(Linking.openURL).mockClear();
  vi.mocked(Alert.alert).mockClear();
  h.invoke.mockClear();
  const button = [...container.querySelectorAll('button')].find(button => button.textContent === '打开原任务')!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
  expect(onOpenSessionLink).toHaveBeenCalledWith('cindy://session/original-task');
  expect(Linking.openURL).not.toHaveBeenCalled();
  expect(Alert.alert).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

it('opens a cross-device card task link in app without showing a link host or invoking the plugin', async () => {
  h.invoke.mockImplementation(async () => ({ result: { confirms: [] } }));
  const onOpenSessionLink = vi.fn();
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const url = 'cindy://session/remote-task?device=studio';
  await act(async () => root.render(createElement(PluginCardActions, { deviceId: 'macbook', sessionId: 's', callId: 'c', onOpenSessionLink, text: '#17970',
    data: { pluginId: 'github', revision: '1', form: null,
      items: [{ id: 'link:0', label: '打开跟进任务 ↗', url, disabled: false }] } })));
  const { Alert, Linking } = await import('react-native');
  vi.mocked(Linking.openURL).mockClear();
  vi.mocked(Alert.alert).mockClear();
  h.invoke.mockClear();
  const button = [...container.querySelectorAll('button')].find(button => button.textContent === '打开跟进任务 ↗')!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
  expect(onOpenSessionLink).toHaveBeenCalledWith(url);
  expect(Linking.openURL).not.toHaveBeenCalled();
  expect(Alert.alert).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

it.each(['slow', 'unconfirmed'] as const)('shows plugin notifications alongside %s status and clears them on revision change', async phase => {
  vi.useFakeTimers();
  const noticeText = '这张 PR 卡片的本地状态已过期，请让 Agent 刷新卡片，或直接在 GitHub 操作';
  let polls = 0;
  h.invoke.mockImplementation(async (_device, _channel, [action]) => {
    if (action.actionId === 'open-interaction') return { result: { pageId: 'pr-page' } };
    if (action.actionId === 'poll') {
      polls += 1;
      return {
        result: {
          confirms: [],
          notifications: polls === 1 ? [{ id: 'n1', text: noticeText }] : [],
        },
      };
    }
    return { effects: [] };
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const render = (revision: string, pending?: unknown) => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 's', callId: 'c',
    data: { pluginId: 'cindy-github', revision, ...(pending ? { pending } : {}), items: [{ id: 'pr:publish', label: '发 PR', disabled: false, primary: true }] },
  }));
  await act(async () => render('1'));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发 PR"]')!.click());
  await act(async () => render('1', { clickId: 'noticeclick01', actionId: 'pr:publish', phase }));
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(container.textContent).toContain(phase === 'slow' ? 'plugins.actionSlow' : 'plugins.actionUnconfirmed');
  expect(container.textContent).toContain(noticeText);
  await act(async () => render('2'));
  expect(container.textContent).not.toContain(noticeText);
});

it.each(['revision', 'click', 'form submit'] as const)('preserves notice delivery when an in-flight poll overlaps a new %s', async change => {
  vi.useFakeTimers();
  let resolvePoll!: (reply: unknown) => void;
  let finishEdit!: () => void;
  const dispatch = vi.fn();
  h.invoke.mockImplementation(async (_device, _channel, [action]) => {
    if (action.actionId === 'open-interaction') return { result: { pageId: 'pr-page' } };
    if (action.actionId === 'poll') return new Promise(resolve => { resolvePoll = resolve; });
    if (action.actionId === 'edit') return new Promise(resolve => { finishEdit = () => resolve({ effects: [] }); });
    dispatch(action.actionId);
    return { effects: [] };
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const render = (revision: string) => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 's', callId: 'c',
    data: { pluginId: 'cindy-github', revision, changeAction: 'edit', form: [{ name: 'body', label: '正文', value: '', multiline: true }],
      items: [{ id: 'pr:publish', label: '发 PR', disabled: false }, { id: 'send', label: '发送', submit: true, disabled: false }] },
  }));
  const click = () => container.querySelector<HTMLButtonElement>('[aria-label="发 PR"]')!.click();
  await act(async () => render('1'));
  await act(async () => click());
  expect(resolvePoll).toBeDefined();
  await act(async () => {
    if (change === 'revision') render('2');
    else if (change === 'click') click();
    else {
      const field = container.querySelector<HTMLTextAreaElement>('[aria-label="正文"]')!;
      field.value = 'updated';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  if (change === 'form submit') {
    expect(finishEdit).toBeDefined();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click());
  }
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => resolvePoll({ result: { confirms: [], notifications: [{ id: 'first', text: 'First reply' }] } }));
  expect(dispatch).toHaveBeenCalledTimes(change === 'click' ? 2 : 1);
  if (change === 'revision') expect(container.textContent).toContain('First reply');
  else expect(container.textContent).not.toContain('First reply');
  if (change === 'form submit') {
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => resolvePoll({ result: { confirms: [], notifications: [{ id: 'queued', text: 'Previous reply' }] } }));
    expect(container.textContent).not.toContain('Previous reply');
    expect(dispatch).not.toHaveBeenCalledWith('send');
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => finishEdit());
    expect(dispatch).not.toHaveBeenCalledWith('send');
    await act(async () => resolvePoll({ result: { confirms: [], notifications: [] } }));
    expect(dispatch).toHaveBeenCalledWith('send');
  }
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => resolvePoll({ result: { confirms: [], notifications: [{ id: 'new', text: 'New notice' }] } }));
  expect(container.textContent).toContain('New notice');
});

function ShortcutTask({ id }: { id: string }) {
  const { shortcuts, overlay } = useTaskPluginShortcuts({ deviceId: 'device', sessionId: id, enabled: true });
  return <>{shortcuts.map(s => <button key={s.id} onClick={s.onPress}>{s.label}</button>)}{overlay}</>;
}

it('stops shortcut retries, pushes and foreground reads on a legacy link until the epoch changes', async () => {
  vi.useFakeTimers();
  h.invoke.mockRejectedValue(new Error('[NOT_FOUND] Card does not exist'));
  const root = createRoot(document.createElement('div'));
  unmount = () => act(() => root.unmount());
  const show = () => act(async () => root.render(<ShortcutTask id="task" />));
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await show();
  await tick(12_000);
  for (let i = 0; i < 2; i++) {
    changes.listen.mock.lastCall![0]('device', { collectionId: 'plugin-results' });
    await tick(201);
    h.appStateChange('background');
    h.appStateChange('active');
    await tick(201);
  }
  expect(h.invoke).toHaveBeenCalledTimes(1);
  h.focused = false;
  await show();
  h.focused = true;
  await show();
  expect(h.invoke).toHaveBeenCalledTimes(1);
  h.epoch++;
  await show();
  await tick(12_000);
  expect(h.invoke).toHaveBeenCalledTimes(2);
  await tick(5 * 60_000);
  expect(h.invoke).toHaveBeenCalledTimes(2);
  h.appStateChange('active');
  await tick(201);
  expect(h.invoke).toHaveBeenCalledTimes(3);
});

it('keeps transient shortcut retries and ignores old link failures after reconnect', async () => {
  vi.useFakeTimers();
  const old = Promise.withResolvers<unknown>();
  h.invoke.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error('[TIMEOUT] read failed'))
    .mockRejectedValue(Object.assign(new Error('Task shortcuts unavailable'), { code: 'NOT_FOUND' }));
  const root = createRoot(document.createElement('div'));
  unmount = () => act(() => root.unmount());
  const show = () => act(async () => root.render(<ShortcutTask id="task" />));
  await show();
  h.epoch++;
  await show();
  old.reject(new Error('[NOT_FOUND] Card does not exist'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
  expect(h.invoke).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  expect(h.invoke).toHaveBeenCalledTimes(3);
});

it('reuses peer-level shortcut cooldown across task switches on a legacy peer until reconnect, peer reset, or TTL expiry', async () => {
  vi.useFakeTimers();
  const item = { id: 'play', label: 'Play', disabled: false, taskShortcut: { icon: 'gamepad', title: 'Moon' } };
  const block = { id: 'call', primitive: 'plugin-card-actions', fallbackMarkdown: '',
    data: { pluginId: 'studio', revision: 'rev', items: [item] } };
  const shortcutsReply = (id: string) => ({
    ref: { collectionId: 'plugin-results', kind: 'card', id },
    display: { title: 'Games' },
    revision: '1',
    blocks: [block],
  });
  h.invoke.mockRejectedValue(new Error('[NOT_FOUND] Card does not exist'));
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const show = (id: string) => act(async () => root.render(<ShortcutTask id={id} />));
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await show('task-a');
  await show('task-b');
  await show('task-a');
  expect(h.invoke).toHaveBeenCalledTimes(1);
  await tick(5 * 60_000 - 1);
  await show('task-b');
  expect(h.invoke).toHaveBeenCalledTimes(1);
  await tick(1);
  await show('task-c');
  expect(h.invoke).toHaveBeenCalledTimes(2);

  h.invoke.mockResolvedValueOnce(shortcutsReply('task-c'));
  h.peerEpoch += 1;
  await show('task-c');
  expect(h.invoke).toHaveBeenCalledTimes(3);
  expect(container.textContent).toBe('Play · Moon');

  h.invoke.mockRejectedValueOnce(new Error('[NOT_FOUND] Task shortcuts unavailable'));
  await show('task-d');
  await show('task-e');
  expect(h.invoke).toHaveBeenCalledTimes(4);

  h.invoke.mockResolvedValueOnce(shortcutsReply('task-e'));
  h.epoch += 1;
  await show('task-e');
  expect(h.invoke).toHaveBeenCalledTimes(5);
  expect(container.textContent).toBe('Play · Moon');

  h.invoke.mockRejectedValue(new Error('[NOT_FOUND] Card does not exist'));
  h.epoch -= 1;
  await show('task-f');
  await show('task-g');
  expect(h.invoke).toHaveBeenCalledTimes(6);
});

it('drops late legacy shortcut refusals after peer reset or account switch and excludes task-specific or transient failures', async () => {
  vi.useFakeTimers();
  const item = { id: 'play', label: 'Play', disabled: false, taskShortcut: { icon: 'gamepad', title: 'Moon' } };
  const block = { id: 'call', primitive: 'plugin-card-actions', fallbackMarkdown: '',
    data: { pluginId: 'studio', revision: 'rev', items: [item] } };
  const shortcutsReply = (id: string) => ({
    ref: { collectionId: 'plugin-results', kind: 'card', id },
    display: { title: 'Games' },
    revision: '1',
    blocks: [block],
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const show = (id: string) => act(async () => root.render(<ShortcutTask id={id} />));

  const oldPeerReq = Promise.withResolvers<unknown>();
  h.invoke.mockReturnValueOnce(oldPeerReq.promise)
    .mockResolvedValueOnce(shortcutsReply('task-b'));
  await show('task-a');
  h.peerEpoch += 1;
  oldPeerReq.reject(new Error('[NOT_FOUND] Card does not exist'));
  await act(async () => { await Promise.resolve(); });
  await show('task-b');
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Play · Moon');

  h.invoke.mockRejectedValueOnce(new Error('[NOT_FOUND] Card does not exist'))
    .mockResolvedValueOnce(shortcutsReply('task-c'));
  await show('task-c');
  expect(h.invoke).toHaveBeenCalledTimes(3);
  h.accountGeneration += 1;
  h.authOwner = { accountKey: 'owner-2', generation: 1, switching: false };
  await act(async () => { for (const fn of h.authListeners) fn(); });
  await show('task-c');
  expect(h.invoke).toHaveBeenCalledTimes(4);
  expect(container.textContent).toBe('Play · Moon');

  const oldAccountReq = Promise.withResolvers<unknown>();
  h.invoke.mockReturnValueOnce(oldAccountReq.promise)
    .mockResolvedValueOnce({ ref: { collectionId: 'plugin-results', kind: 'card', id: 'task-d' }, display: { title: 'Games' }, revision: '1', blocks: [] })
    .mockResolvedValueOnce(shortcutsReply('task-e'));
  await show('task-d');
  h.accountGeneration += 1;
  h.authOwner = { accountKey: 'owner-3', generation: 2, switching: false };
  await act(async () => { for (const fn of h.authListeners) fn(); });
  oldAccountReq.reject(new Error('[NOT_FOUND] Card does not exist'));
  await act(async () => { await Promise.resolve(); });
  await show('task-e');
  expect(h.invoke).toHaveBeenCalledTimes(7);
  expect(container.textContent).toBe('Play · Moon');

  h.invoke.mockRejectedValueOnce(new Error('[NOT_FOUND] Task unavailable'))
    .mockRejectedValueOnce(new Error('[TIMEOUT] read failed'))
    .mockResolvedValueOnce(shortcutsReply('task-h'));
  await show('task-f');
  await show('task-g');
  await show('task-h');
  expect(h.invoke).toHaveBeenCalledTimes(10);
  expect(container.textContent).toBe('Play · Moon');
});

it('does not let a late refusal from a switched-away task override a newer success on the same peer', async () => {
  vi.useFakeTimers();
  const item = { id: 'play', label: 'Play', disabled: false, taskShortcut: { icon: 'gamepad', title: 'Moon' } };
  const block = { id: 'call', primitive: 'plugin-card-actions', fallbackMarkdown: '',
    data: { pluginId: 'studio', revision: 'rev', items: [item] } };
  const shortcutsReply = (id: string) => ({
    ref: { collectionId: 'plugin-results', kind: 'card', id },
    display: { title: 'Games' },
    revision: '1',
    blocks: [block],
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const show = (id: string) => act(async () => root.render(<ShortcutTask id={id} />));
  const late = Promise.withResolvers<unknown>();
  h.invoke.mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(shortcutsReply('task-b'))
    .mockResolvedValueOnce(shortcutsReply('task-c'));
  await show('task-a');
  await show('task-b');
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Play · Moon');
  late.reject(new Error('[NOT_FOUND] Card does not exist'));
  await act(async () => { await Promise.resolve(); });
  expect(container.textContent).toBe('Play · Moon');
  await show('task-c');
  expect(h.invoke).toHaveBeenCalledTimes(3);
  expect(container.textContent).toBe('Play · Moon');
});

it('keeps cancel outside the scrolling shortcut title and multi-line notice', async () => {
  vi.stubEnv('EXPO_PUBLIC_CINDY_PLUGIN_DEMOS', '1');
  h.invoke.mockImplementation(async (_device, channel, args) => pluginPreviewFixture(channel, args));
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  await act(async () => root.render(<ShortcutTask id="ui-mock-my-questions" />));
  await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Long notice')!.click());
  const dialog = container.querySelector('[role="dialog"]')!;
  const scroll = dialog.querySelector('[data-scroll]')!;
  expect(scroll.textContent).toContain('Long notice');
  expect(scroll.textContent).toContain('59\n60');
  const cancel = dialog.querySelector('button')!;
  expect(scroll.contains(cancel)).toBe(false);
  await act(async () => cancel.click());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});

it.each(['waiting', 'failed', 'unconfirmed', 'offline'])('cancels the shortcut while %s without replaying it or showing a late preview', async state => {
  vi.useFakeTimers();
  vi.stubEnv('EXPO_PUBLIC_CINDY_PLUGIN_DEMOS', '1');
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const poll = Promise.withResolvers<unknown>();
  const dispatch = vi.fn();
  h.invoke.mockImplementation(async (_device, channel, args) => {
    if (args[0].actionId === 'poll' && dispatch.mock.calls.length === 1 && state !== 'failed') return poll.promise;
    if (args[0].collectionId === 'plugin-results') dispatch(args[0].actionId);
    return pluginPreviewFixture(channel, args);
  });
  const show = (id = 'ui-mock-my-questions') => act(async () => root.render(<ShortcutTask id={id} />));
  const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent === label);
  await show();
  const label = state === 'failed' ? 'Unavailable preview' : 'Pending preview';
  await act(async () => button(label)!.click());
  expect(Keyboard.dismiss).toHaveBeenCalledOnce();
  if (state === 'offline') {
    h.status = 'offline';
    await show();
  }
  if (state === 'unconfirmed') await act(async () => { await vi.advanceTimersByTimeAsync(GHOST_CARD_PENDING_UNCONFIRMED_MS); });
  const dialog = container.querySelector('[role="dialog"]')!;
  expect(dialog?.textContent).toContain(label);
  if (state === 'waiting') expect(dialog.querySelector('[role="progressbar"]')).not.toBeNull();
  else expect(dialog.textContent).toContain(state === 'unconfirmed' ? 'plugins.pageUnconfirmed' : 'plugins.actionFailed');
  expect(dialog.contains(button('plugins.cancel')!)).toBe(true);
  await act(async () => {
    if (state === 'offline') dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    else button('plugins.cancel')!.click();
  });
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  h.status = 'online';
  await show();
  const intent = { id: 'late', kind: 'preview', pluginId: PREVIEW_FIXTURE_PLUGIN, url: 'http://localhost:1234/late' };
  await act(async () => poll.resolve({ result: { confirms: [], intents: [intent] } }));
  expect(container.querySelector('[data-testid="plugin-preview"]')).toBeNull();
  expect(dispatch.mock.calls).toEqual(state === 'failed' ? [] : [['wait']]);
  await act(async () => button('Pending preview')!.click());
  expect(container.querySelector('[role="progressbar"]')).not.toBeNull();
  expect(dispatch).toHaveBeenCalledTimes(state === 'failed' ? 1 : 2);
  await show('other');
  expect(container.textContent).toBe('');
});

it('opens the current task shortcut once through the card lease and removes stopped previews', async () => {
  vi.useFakeTimers();
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const intent = { id: 'game', kind: 'preview', pluginId: 'studio', ghostName: 'Studio', url: 'http://localhost:1234/game' };
  const item = { id: 'play', label: 'Play', disabled: false, taskShortcut: { icon: 'gamepad', title: 'Moon' } };
  const block = { id: 'call', primitive: 'plugin-card-actions', fallbackMarkdown: '',
    data: { pluginId: 'studio', revision: 'rev', items: [item] } };
  let running = true;
  h.invoke.mockImplementation(async (_device, _channel, [request]) => {
    if (request.query === 'task-shortcuts') return { ref: request.ref, display: { title: 'Games' }, revision: '1',
      blocks: running && request.ref.id === 'task' ? [block,
        { ...block, id: 'invalid', data: { ...block.data, items: [{ ...item, url: 'https://example.com' }] } }] : [] };
    return { result: request.actionId === 'open-interaction' ? { pageId: 'game-page' } :
      request.actionId === 'poll' ? { confirms: [], intents: [intent] } : {} };
  });
  await act(async () => root.render(<ShortcutTask id="task" />));
  expect(container.textContent).toBe('Play · Moon');
  await act(async () => { const tap = container.querySelector('button')!; tap.click(); tap.click(); });
  expect(container.querySelector('[data-testid="plugin-preview"]')?.textContent).toBe(intent.url);
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  const dispatched = h.invoke.mock.calls.filter(([, , [r]]) => r.actionId === 'play');
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]![2][0]).toMatchObject({ resourceRef: { id: JSON.stringify(['task', 'call']) },
    input: { revision: 'rev', pageId: 'game-page' } });
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="plugin-preview"]')!.click());
  expect(container.textContent).toBe('Play · Moon');
  running = false;
  const notify = changes.listen.mock.lastCall?.[0] as unknown as (device: string, payload: unknown) => void;
  await act(async () => {
    notify('device', { collectionId: 'plugin-results', resourceRefs: [{ kind: 'card', id: JSON.stringify(['task', 'call']) }] });
    await vi.advanceTimersByTimeAsync(201);
  });
  expect(container.textContent).toBe('');
  running = true;
  await act(async () => root.render(<ShortcutTask id="other" />));
  expect(container.textContent).toBe('');
});

it('parses an unchanged card payload once across re-renders', async () => {
  parseFormSpy.calls.length = 0;
  h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
    if (args[0].collectionId === 'plugin-results') return { effects: [] };
    return { result: { confirms: [] } };
  });
  const data = {
    pluginId: 'practice',
    revision: 'one',
    form: [{ name: 'body', label: 'Message', value: 'Initial', multiline: true }],
    items: [{ id: 'send', label: 'Send', disabled: false, submit: true }],
  };
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const render = () => act(async () => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 'session', callId: 'call', data,
  })));
  await render();
  await render();
  await render();
  expect(parseFormSpy.calls.filter(([form]) => form === data.form)).toHaveLength(1);
});

function MinimizableTask({ id = 'task', keep = true, card }: { id?: string; keep?: boolean; card?: unknown }) {
  const { shortcuts, overlay, open, minimized } = useTaskPluginShortcuts({
    deviceId: 'device', sessionId: id, enabled: true, keepMinimized: keep });
  return <>
    {shortcuts.map(s => <button key={s.id} data-shortcut={s.label} onClick={s.onPress}>{s.label}</button>)}
    {card ? <OpenTaskPluginShortcut.Provider value={open}>
      <div data-inline=""><PluginCardActions data={card} deviceId="device" sessionId={id} callId="call" /></div>
    </OpenTaskPluginShortcut.Provider> : null}
    {minimized ? <div data-bar={minimized.title}>
      <button data-resume="" disabled={minimized.disabled} onClick={minimized.onResume}>resume</button>
      <button data-end="" onClick={minimized.onClose}>end</button>
    </div> : null}
    {overlay}
  </>;
}

function minimizeFixture() {
  vi.useFakeTimers();
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const item = (id: string, title: string) => ({ id, label: 'Play', disabled: false, taskShortcut: { icon: 'gamepad', title } });
  const card = (id: string, title: string) => ({ pluginId: 'studio', revision: 'rev', items: [item(id, title)] });
  const block = (callId: string, id: string, title: string) => ({ id: callId, primitive: 'plugin-card-actions',
    fallbackMarkdown: '', data: card(id, title) });
  const state = { polls: 0, opened: [] as string[], closed: 0, missing: false };
  h.invoke.mockImplementation(async (_device, _channel, [request]) => {
    if (request.query === 'task-shortcuts') return { ref: request.ref, display: { title: 'Games' }, revision: '1',
      blocks: [block('call', 'moon', 'Moon'), block('other', 'sun', 'Sun')] };
    if (request.actionId === 'open-interaction') return { result: { pageId: 'page-' + state.opened.length } };
    if (request.actionId === 'close-interaction') state.closed++;
    if (request.actionId === 'poll') {
      state.polls++;
      if (state.missing) throw new Error('[NOT_FOUND] Page closed');
      const id = state.opened.at(-1);
      return { result: { confirms: [], intents: id ? [{ id: 'game-' + id, kind: 'preview', pluginId: 'studio',
        ghostName: 'Studio', url: 'http://localhost:1234/' + id }] : [] } };
    }
    if (['moon', 'sun'].includes(request.actionId)) state.opened.push(request.actionId);
    return { result: {} };
  });
  const show = (props: Parameters<typeof MinimizableTask>[0] = {}) =>
    act(async () => root.render(<MinimizableTask {...props} />));
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
  const preview = () => container.querySelector('[data-testid="plugin-preview"]')?.textContent;
  const bar = () => container.querySelector('[data-bar]')?.getAttribute('data-bar');
  return { container, state, card, show, tick, click, preview, bar };
}

it('keeps a minimized game open while chatting and returns to the same game', async () => {
  const { state, show, tick, click, preview, bar } = minimizeFixture();
  await show();
  await click('[data-shortcut="Play · Moon"]');
  await tick(1100);
  expect(preview()).toContain('/moon');
  expect(bar()).toBeUndefined();
  await act(async () => h.preview.onMinimize());
  expect(bar()).toBe('Moon');
  expect(h.preview.minimized).toBe(true);
  await tick(100);
  const polls = state.polls;
  await tick(29_000);
  expect(state.polls).toBe(polls);
  await tick(62_000);
  expect(state.polls).toBeGreaterThanOrEqual(polls + 2);
  expect(state.polls).toBeLessThanOrEqual(polls + 4);
  h.focused = false;
  await show();
  expect(preview()).toContain('/moon');
  h.focused = true;
  await show();
  await click('[data-resume]');
  expect(bar()).toBeUndefined();
  expect(h.preview.minimized).toBe(false);
  expect(state.opened).toEqual(['moon']);
});

it('returns to the minimized game from its shortcut and replaces it with another one', async () => {
  const { state, show, tick, click, preview, bar } = minimizeFixture();
  await show();
  await click('[data-shortcut="Play · Moon"]');
  await tick(1100);
  await act(async () => h.preview.onMinimize());
  await click('[data-shortcut="Play · Moon"]');
  expect(bar()).toBeUndefined();
  expect(state.opened).toEqual(['moon']);
  await act(async () => h.preview.onMinimize());
  await click('[data-shortcut="Play · Sun"]');
  await tick(1100);
  expect(state.opened).toEqual(['moon', 'sun']);
  expect(preview()).toContain('/sun');
  expect(bar()).toBeUndefined();
});

it.each(['end', 'page closed', 'task switch', 'unmounted overlay'])('ends a minimized game on %s', async reason => {
  const { container, state, show, tick, click, preview, bar } = minimizeFixture();
  const keep = reason !== 'unmounted overlay';
  await show({ keep });
  await click('[data-shortcut="Play · Moon"]');
  await tick(1100);
  await act(async () => h.preview.onMinimize());
  expect(bar()).toBe('Moon');
  if (reason === 'end') await click('[data-end]');
  if (reason === 'page closed') {
    state.missing = true;
    await tick(31_000);
  }
  if (reason === 'task switch') await show({ id: 'another', keep });
  if (reason === 'unmounted overlay') {
    h.focused = false;
    await show({ keep });
  }
  expect(preview()).toBeUndefined();
  expect(bar()).toBeUndefined();
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});

it('opens a card game above the message list so the list can recycle its card', async () => {
  const { container, state, card, show, tick, preview, bar } = minimizeFixture();
  const data = card('moon', 'Moon');
  await show({ card: data });
  await act(async () => container.querySelector<HTMLButtonElement>('[data-inline] button')!.click());
  await tick(1100);
  expect(state.opened).toEqual(['moon']);
  expect(container.querySelector('[data-inline] [data-testid="plugin-preview"]')).toBeNull();
  await act(async () => h.preview.onMinimize());
  await show();
  expect(preview()).toContain('/moon');
  expect(bar()).toBe('Moon');
});

it('shows an error, disables sending stale body on oversized or NUL HTML edits, and recovers when shortened', async () => {
  const dispatch = vi.fn(async (_input: { actionId: string; input: { formValues: Record<string, string> } }) => ({ effects: [] }));
  h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
    if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
    if (args[0].actionId === 'open-interaction') return { result: { pageId: 'mail-limit-page' } };
    return { result: { confirms: [] } };
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const key = '12345678-1234-1234-1234-123456789138';
  const html = '<p>First</p><p>Second</p>';
  const fields = [
    ...['to', 'cc', 'bcc', 'subject'].map(name => ({ name, label: name, value: '', kind: 'hidden' as const })),
    { name: 'body', label: 'body', value: 'First\n\nSecond', kind: 'hidden' as const },
    { name: 'bodyHtml', label: 'HTML', kind: 'mail-html' as const, value: html },
  ];
  await act(async () => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 's-limit', callId: 'mail-limit',
    data: {
      pluginId: 'mail', revision: '1', form: fields, changeAction: `mail:change:${key}`,
      items: [
        { id: `mail:delete:${key}`, label: 'Delete draft', disabled: false },
        { id: `mail:send:${key}`, label: 'Send', disabled: false, submit: true, primary: true },
      ],
      mail: { key, accountId: 'a', draftId: 'd', from: 'sender@example.test', fields, state: 'draft', status: 'Draft', sendLabel: 'Send', fromLabel: 'From', attachments: [] },
    },
  })));
  const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent === label)!;
  const message = (data: unknown) => h.web.onMessage({ nativeEvent: { data: JSON.stringify(data) } });

  await act(async () => {
    message({ type: 'mail-text-error', documentId: 0, id: '0', error: 'tooLong' });
  });
  expect(container.textContent).toContain('plugins.mailBodyTooLong');
  expect(button('Send').disabled).toBe(true);
  expect(button('Delete draft').disabled).toBe(false);
  await act(async () => { button('Send').click(); });
  expect(dispatch).not.toHaveBeenCalled();

  await act(async () => {
    message({ type: 'mail-text', documentId: 0, id: '0', text: 'bad\0char' });
  });
  expect(container.textContent).toContain('plugins.mailBodyInvalidCharacter');
  expect(button('Send').disabled).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();

  const halfA = 'a'.repeat(10000);
  const halfB = 'b'.repeat(7000);
  await act(async () => {
    message({ type: 'mail-text', documentId: 0, id: '0', text: halfA });
  });
  expect(container.textContent).not.toContain('plugins.mailBodyTooLong');
  expect(container.textContent).not.toContain('plugins.mailBodyInvalidCharacter');
  expect(button('Send').disabled).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);

  dispatch.mockClear();
  await act(async () => {
    message({ type: 'mail-text', documentId: 0, id: '1', text: halfB });
  });
  expect(container.textContent).toContain('plugins.mailBodyTooLong');
  expect(button('Send').disabled).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();

  await act(async () => {
    message({ type: 'mail-text', documentId: 0, id: '0', text: 'Short first' });
  });
  expect(container.textContent).not.toContain('plugins.mailBodyTooLong');
  expect(button('Send').disabled).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][0].input.formValues.body).toBe(`Short first\n\n${halfB}`);

  dispatch.mockClear();
  await act(async () => { button('Send').click(); });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][0].actionId).toBe(`mail:send:${key}`);
  expect(dispatch.mock.calls[0][0].input.formValues.body).toBe(`Short first\n\n${halfB}`);
});

it('blocks mobile send when serialized HTML exceeds 64,000 characters and allows exact boundary', async () => {
  const dispatch = vi.fn(async (_input: { actionId: string; input: { formValues: Record<string, string> } }) => ({ effects: [] }));
  h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
    if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
    if (args[0].actionId === 'open-interaction') return { result: { pageId: 'mail-html-page' } };
    return { result: { confirms: [] } };
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const key = '12345678-1234-1234-1234-123456789139';
  const styleText = 'p{color:#111}'.repeat(4800);
  const initialHtml = `<style>${styleText}</style><p>Hi</p>`;
  const fields = [
    ...['to', 'cc', 'bcc', 'subject'].map(name => ({ name, label: name, value: '', kind: 'hidden' as const })),
    { name: 'body', label: 'body', value: 'Hi', kind: 'hidden' as const },
    { name: 'bodyHtml', label: 'HTML', kind: 'mail-html' as const, value: initialHtml },
  ];
  await act(async () => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 's-html-limit', callId: 'mail-html-limit',
    data: {
      pluginId: 'mail', revision: '1', form: fields, changeAction: `mail:change:${key}`,
      items: [{ id: `mail:send:${key}`, label: 'Send', disabled: false, submit: true, primary: true }],
      mail: { key, accountId: 'a', draftId: 'd', from: 'sender@example.test', fields, state: 'draft', status: 'Draft', sendLabel: 'Send', fromLabel: 'From', attachments: [] },
    },
  })));
  const sendButton = () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Send')!;
  const message = (data: unknown) => h.web.onMessage({ nativeEvent: { data: JSON.stringify(data) } });
  const overhead = initialHtml.length - 'Hi'.length;
  const exactHtmlLimitText = 'b'.repeat(64000 - overhead);

  await act(async () => {
    message({ type: 'mail-text', documentId: 0, id: '0', text: exactHtmlLimitText });
  });
  expect(container.textContent).not.toContain('plugins.mailBodyTooLong');
  expect(sendButton().disabled).toBe(false);
  expect(dispatch.mock.calls.at(-1)![0].input.formValues.bodyHtml.length).toBe(64000);

  dispatch.mockClear();
  await act(async () => {
    message({ type: 'mail-text', documentId: 0, id: '0', text: exactHtmlLimitText + 'x' });
  });
  expect(container.textContent).toContain('plugins.mailBodyTooLong');
  expect(sendButton().disabled).toBe(true);
  await act(async () => { sendButton().click(); });
  expect(dispatch).not.toHaveBeenCalled();

  await act(async () => {
    message({ type: 'mail-text', documentId: 0, id: '0', text: exactHtmlLimitText });
  });
  expect(container.textContent).not.toContain('plugins.mailBodyTooLong');
  expect(sendButton().disabled).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('allows passive subject autosave without blocking chat delivery while HTML body is invalid, yet still blocks Send', async () => {
  const dispatch = vi.fn(async (_input: { actionId: string; input: { formChange?: boolean; formValues: Record<string, string> } }) => ({ effects: [] }));
  h.invoke.mockImplementation(async (_device: string, _channel: string, args: any[]) => {
    if (args[0].collectionId === 'plugin-results') return dispatch(args[0]);
    if (args[0].actionId === 'open-interaction') return { result: { pageId: 'mail-passive-page' } };
    return { result: { confirms: [] } };
  });
  const container = document.createElement('div'), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  const key = '12345678-1234-1234-1234-123456789140';
  const fields = [
    ...['to', 'cc', 'bcc'].map(name => ({ name, label: name, value: '', kind: 'hidden' as const })),
    { name: 'subject', label: 'Subject', value: 'Old subject' },
    { name: 'body', label: 'body', value: 'Original', kind: 'hidden' as const },
    { name: 'bodyHtml', label: 'HTML', kind: 'mail-html' as const, value: '<p>Original</p>' },
  ];
  await act(async () => root.render(createElement(PluginCardActions, {
    deviceId: 'device', sessionId: 's-passive-guard', callId: 'mail-passive-guard',
    data: {
      pluginId: 'mail', revision: '1', form: fields, changeAction: `mail:change:${key}`,
      items: [{ id: `mail:send:${key}`, label: 'Send', disabled: false, submit: true, primary: true }],
      mail: { key, accountId: 'a', draftId: 'd', from: 'sender@example.test', fields, state: 'draft', status: 'Draft', sendLabel: 'Send', fromLabel: 'From', attachments: [] },
    },
  })));
  const sendButton = () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Send')!;
  const subjectInput = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Subject"]')!;
  const message = (data: unknown) => h.web.onMessage({ nativeEvent: { data: JSON.stringify(data) } });

  await act(async () => {
    message({ type: 'mail-text-error', documentId: 0, id: '0', error: 'tooLong' });
  });
  expect(container.textContent).toContain('plugins.mailBodyTooLong');
  expect(sendButton().disabled).toBe(true);

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(subjectInput, 'Updated subject');
    subjectInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const barrier = pendingGhostCardFormDelivery(JSON.stringify(['device', 's-passive-guard']));
  expect(barrier === undefined ? true : await barrier).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0][0].actionId).toBe(`mail:change:${key}`);
  expect(dispatch.mock.calls[0][0].input.formChange).toBe(true);
  expect(dispatch.mock.calls[0][0].input.formValues.subject).toBe('Updated subject');

  dispatch.mockClear();
  expect(container.textContent).toContain('plugins.mailBodyTooLong');
  expect(sendButton().disabled).toBe(true);
  await act(async () => { sendButton().click(); });
  expect(dispatch).not.toHaveBeenCalled();
});
