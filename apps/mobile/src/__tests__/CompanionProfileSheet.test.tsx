// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
const h = vi.hoisted(() => ({ account: 1, view: {} as any, create: {} as any, model: {} as any, primary: {} as any, picker: {} as any, importing: null as any, importMounts: 0, read: vi.fn(), openLink: vi.fn(), invoke: vi.fn(), close: vi.fn(), closed: vi.fn(), push: vi.fn(), created: vi.fn(), deleted: vi.fn(), alert: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, StyleSheet: { create: (v: unknown) => v }, View: 'div', Alert: { alert: h.alert }, Image: 'img', Pressable: 'button', ScrollView: 'div', Switch: 'input', ActivityIndicator: 'progress' }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: h.push }), useIsFocused: () => true }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-id' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('lucide-react-native', () => Object.fromEntries(['AudioLines', 'Brain', 'Camera', 'Clock3', 'FileText', 'Hand', 'History', 'Info', 'Link2', 'MessageCircle', 'Monitor', 'Settings2', 'Sparkles'].map(key => [key, () => null])));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.account }) }));
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: () => 'Remote reason' }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, openLink: h.openLink }) }));
vi.mock('@/device-link/remoteResources', async original => ({ ...await original<object>(), invokeRemoteResourceAction: (...args: unknown[]) => h.invoke(...args) }));
vi.mock('@/components/AppText', () => ({ Text: 'span', TextInput: 'input' }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/platform/chrome', () => ({ NativePullDownMenu: () => null, NativeSwitch: () => null, usesNativePullDownMenu: () => true }));
vi.mock('@/session/CompanionCardButton', () => ({
  CompanionCardActions: ({ children }: any) => createElement('div', {}, children),
  CompanionCardButton: ({ label, onPress, disabled }: any) => createElement('button', { onClick: onPress, disabled }, label),
}));
vi.mock('@/session/CompanionSettingsRow', () => ({ CompanionSettingsRow: () => null }));
vi.mock('@/session/CompanionChoice', () => ({ CompanionChoice: () => null }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: () => null }));
vi.mock('@/session/CompanionProfileArtifacts', () => ({ CompanionProfileArtifacts: () => null }));
vi.mock('@/session/CompanionChannelTasks', () => ({ CompanionChannelTasks: () => null }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/session/companionProfileData', async original => ({ ...await original<object>(), loadCompanionProfile: (...args: unknown[]) => h.read(...args) }));
vi.mock('@/session/CompanionProfileNativeView', () => ({ CompanionProfileNativeView: (p: any) => { h.view = p; return p.models; } }));
vi.mock('@/session/CompanionCreateNativeView', async () => {
  const { CompanionCreateNativeView } = await import('@/session/CompanionCreateNativeView.ios');
  return { CompanionCreateNativeView: (p: ComponentProps<typeof CompanionCreateNativeView>) => {
    h.create = p;
    return p.deviceOptions && p.deviceOptions.length > 1 ? createElement(CompanionCreateNativeView, p) : p.models ?? null;
  } };
});
vi.mock('@/session/ComposerSheet', () => ({ ComposerSheet: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/ComposerNativeSection', () => ({ ComposerNativeSection: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/CompanionNativeContent.ios', () => ({ CompanionNativeContent: () => null }));
vi.mock('@expo/ui/swift-ui', async () => {
  const { useRef } = await import('react');
  return {
    Button: ({ children, testID }: { children: ReactNode; testID?: string }) => createElement('button', { 'data-testid': testID }, children),
    HStack: ({ children }: { children: ReactNode }) => children,
    Picker: ({ label, selection, onSelectionChange, children }: {
      label: string;
      selection: string;
      onSelectionChange(value: string): void;
      children: Array<{ props: { children: string; modifiers: [string] } }>;
    }) => (
      <select aria-label={label} defaultValue={selection} onChange={event => onSelectionChange(event.currentTarget.value)}>
        {children.map(({ props }) => <option key={props.modifiers[0]} value={props.modifiers[0]}>{props.children}</option>)}
      </select>
    ),
    ProgressView: () => null,
    Spacer: () => null,
    Text: ({ children }: { children: ReactNode }) => children,
    TextField: () => null,
    useNativeState: (initial: string) => useRef({
      value: initial,
      get() { return this.value; },
      set(value: string) { this.value = value; },
    }).current,
  };
});
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries(['accessibilityLabel', 'buttonStyle', 'contentShape', 'disabled', 'font', 'foregroundStyle', 'frame', 'pickerStyle'].map(name => [name, () => ({})])),
  shapes: { rectangle: () => ({}) },
  tag: (id: string) => id,
}));
vi.mock('@/session/CompanionImportSheet', async () => {
  const { useEffect, useState } = await import('react');
  return { CompanionImportSheet: (p: any) => {
    const [mount] = useState(() => ++h.importMounts);
    h.importing = { ...p, mount };
    useEffect(() => () => { h.importing = null; }, []);
    return null;
  } };
});
vi.mock('@/session/CompanionModelChain', () => ({ readCompanionModelChain: (v: string) => JSON.parse(v || '[]'), CompanionModelChain: (p: any) => { h.model = p; if (!p.single) h.primary = p; return null; }, CompanionModelPicker: (p: any) => { h.picker = p; return null; } }));
vi.mock('@/voice-call/MobileVoiceSettingsSheet', () => ({ MobileVoiceSettingsSheet: () => null }));
import { CompanionProfileSheet, CompanionCreateSheet, clearCompanionProfileCache } from '@/session/CompanionProfileSheet';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const resource = { ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, display: { title: 'Cindy' }, links: [], revision: 'v1' };
const panel = { id: 'profile', values: { name: 'Cindy' }, action: { id: 'grant', label: 'Save', fields: [{ id: 'name', label: 'Name', kind: 'text' }] } };
let root: Root | undefined;
async function render(online = true) { root ??= createRoot(document.createElement('div')); await act(async () => root!.render(createElement(CompanionProfileSheet, { visible: true, resource, collectionId: 'teammates', deviceId: 'host', deviceName: 'Mac', online, onClose: h.close, onClosed: h.closed, onDeleted: h.deleted, onOpenSearch() {} }))); }
beforeEach(() => { vi.clearAllMocks(); h.account = 1; h.read.mockResolvedValue({ resource, panels: [panel, { ...panel, id: 'models', values: { modelChain: '[]', followsDefault: false }, action: { id: 'model-grant', fields: [{ id: 'modelChain', kind: 'multiline' }, { id: 'followsDefault', kind: 'toggle' }] } }] }); h.invoke.mockResolvedValue({ effects: [] }); });
afterEach(() => { act(() => root?.unmount()); root = undefined; });
it('keeps the draft and page when saving during dismissal fails', async () => {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Unsaved' }));
  h.invoke.mockRejectedValue(new Error('offline'));
  await act(async () => h.view.onClose());
  expect(h.close).not.toHaveBeenCalled(); expect(h.view.page).toBe('profile');
  expect(h.view.values.name).toBe('Unsaved'); expect(h.view.dirty).toBe(true); expect(h.view.error).toBe(true);
});
it('does not renew a dirty draft against a newer remote revision', async () => {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Local edit' }));
  h.read.mockResolvedValue({ resource: { ...resource, revision: 'v2' }, panels: [{ ...panel, values: { name: 'Desktop edit' } }] });
  await act(async () => h.view.onRetry());
  expect(h.view.conflict).toBe(true); expect(h.view.values.name).toBe('Local edit');
  await act(async () => h.view.onSubmit(h.view.panel)); expect(h.invoke).not.toHaveBeenCalled();
});
it('asks to discard a conflicted draft on back instead of ignoring the gesture', async () => {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Local edit' }));
  h.read.mockResolvedValue({ resource: { ...resource, revision: 'v2' }, panels: [{ ...panel, values: { name: 'Desktop edit' } }] });
  await act(async () => h.view.onRetry());
  const { Alert } = await import('react-native');
  await act(async () => h.view.onBack());
  expect(Alert.alert).toHaveBeenCalledOnce(); expect(h.invoke).not.toHaveBeenCalled();
  const discard = vi.mocked(Alert.alert).mock.calls[0][2]!.find(button => button.style === 'destructive')!;
  await act(async () => discard.onPress!());
  expect(h.view.page).toBe('home'); expect(h.close).not.toHaveBeenCalled();
  await act(async () => h.view.onOpen('profile'));
  expect(h.view.values.name).toBe('Desktop edit'); expect(h.view.conflict).toBe(false);
});
it('waits for native dismissal before presenting the model picker and preserves the draft on return', async () => {
  await render(); await act(async () => h.view.onOpen('models'));
  await act(async () => h.model.onPick(0));
  expect(h.view.visible).toBe(false); expect(h.picker.visible).toBe(false);
  await act(async () => h.view.onClosed()); expect(h.picker.visible).toBe(true); expect(h.closed).not.toHaveBeenCalled();
  await act(async () => h.picker.onSelect({ harness: 'pi', model: 'real-model', providerId: 'provider', effort: '', fastMode: false }));
  await act(async () => h.picker.onClose()); expect(h.view.visible).toBe(false);
  await act(async () => h.picker.onClosed());
  expect(h.view.visible).toBe(true); expect(h.view.page).toBe('models'); expect(h.view.dirty).toBe(true);
  expect(JSON.parse(h.view.values.modelChain)[0].model).toBe('real-model');
});
it('keeps a same-model picker selection dirty and submits the primary fields explicitly', async () => {
  const primary = { harness: 'pi', model: 'saved', providerId: 'provider', effort: '', fastMode: false };
  const values = { modelChain: JSON.stringify([primary]), followsDefault: false };
  h.read.mockResolvedValue({ resource, panels: [{ ...panel, id: 'models', acceptsModelSelection: true, values,
    action: { id: 'model-grant', fields: ['modelChain', 'followsDefault'].map(id => ({ id, kind: 'text' })) } }] });
  await render(); await act(async () => h.view.onOpen('models'));
  expect(h.view.dirty).toBe(false);
  await act(async () => h.model.onPick(0));
  await act(async () => h.view.onClosed());
  await act(async () => h.picker.onSelect(primary));
  await act(async () => h.picker.onClose()); await act(async () => h.picker.onClosed());
  expect(h.view.dirty).toBe(true);
  h.invoke.mockRejectedValueOnce(new Error('offline'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.view.dirty).toBe(true);
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke.mock.calls[1][2]).toMatchObject({ actionId: 'model-grant', input: values });
  expect(h.view.dirty).toBe(false);
});

it.each([false, true])('retains an unchanged primary selection on a legacy host (followsDefault=%s)', async followsDefault => {
  const primary = { harness: 'pi', model: 'saved', providerId: 'provider', effort: '', fastMode: false };
  const values = { modelChain: JSON.stringify([primary]), followsDefault };
  h.read.mockResolvedValue({ resource, panels: [{ ...panel, id: 'models', values,
    action: { id: 'model-grant', fields: ['modelChain', 'followsDefault'].map(id => ({ id, kind: 'text' })) } }] });
  await render(); await act(async () => h.view.onOpen('models'));
  await act(async () => h.model.onChange({ ...values }));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke).not.toHaveBeenCalled(); expect(h.view.dirty).toBe(true);
  expect(h.view.receipt).toBeNull();
  await act(async () => h.view.onBack());
  const { Alert } = await import('react-native');
  expect(Alert.alert).toHaveBeenCalledOnce();
  const discard = vi.mocked(Alert.alert).mock.calls[0][2]!.find(button => button.style === 'destructive')!;
  await act(async () => discard.onPress!());
  expect(h.view.page).toBe('home');
});

it('still saves an actual primary change to a legacy host', async () => {
  const primary = { harness: 'pi', model: 'saved', providerId: 'provider', effort: '', fastMode: false };
  const values = { modelChain: JSON.stringify([primary]), followsDefault: false };
  h.read.mockResolvedValue({ resource, panels: [{ ...panel, id: 'models', values,
    action: { id: 'model-grant', fields: ['modelChain', 'followsDefault'].map(id => ({ id, kind: 'text' })) } }] });
  await render(); await act(async () => h.view.onOpen('models'));
  const changed = { ...values, modelChain: JSON.stringify([{ ...primary, model: 'another' }]) };
  await act(async () => h.model.onChange(changed));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke.mock.calls[0][2]).toMatchObject({ input: changed });
  expect(h.view.dirty).toBe(false);
});

it('hides an older host\'s retired task model and saves only the primary change', async () => {
  const primary = { harness: 'claude', model: 'claude-opus-5-5', providerId: 'anthropic', effort: 'medium', fastMode: false };
  const next = { harness: 'codex', model: 'gpt-6-astra', providerId: 'openai:account', effort: 'high', fastMode: true };
  h.model = {}; h.primary = {};
  h.read.mockResolvedValue({ resource, panels: [{ ...panel, id: 'models',
    values: { modelChain: JSON.stringify([primary]), followsDefault: false, taskFollowsPrimary: false, taskModel: JSON.stringify([next]) },
    action: { id: 'model-grant', fields: ['modelChain', 'followsDefault', 'taskModel', 'taskFollowsPrimary'].map(id => ({ id, kind: 'text' })) } }] });
  await render(); await act(async () => h.view.onOpen('models'));
  expect(h.model).toBe(h.primary);
  await act(async () => h.model.onPick(0));
  await act(async () => h.view.onClosed());
  await act(async () => h.picker.onSelect(next));
  await act(async () => h.picker.onClose()); await act(async () => h.picker.onClosed());
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke).toHaveBeenCalledWith(expect.anything(), { deviceId: 'host', deviceName: 'Mac' }, expect.objectContaining({
    actionId: 'model-grant', input: { modelChain: JSON.stringify([next]), followsDefault: false },
  }), 'en');
});
it('ignores a late save response after changing accounts', async () => {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Old account draft' }));
  let done!: (v: unknown) => void; h.invoke.mockReturnValue(new Promise(resolve => { done = resolve; }));
  await act(async () => h.view.onClose());
  h.account++; await render();
  await act(async () => done({ effects: [{ kind: 'toast', message: 'Saved' }] }));
  expect(h.close).not.toHaveBeenCalled(); expect(h.view.page).toBe('home'); expect(h.view.receipt).toBeNull(); expect(h.view.dirty).toBe(false);
});

async function renderCreate(online = true, visible = true, extra: Record<string, unknown> = {}) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(CompanionCreateSheet, { visible, deviceId: 'host', deviceName: 'Mac', collectionId: 'teammates', online, onClose: h.close, onCreated: h.created, ...extra })));
}

it('remounts only the iOS device Picker on each canceled switch and discards the draft only on confirmation', async () => {
  const container = document.createElement('div');
  root = createRoot(container);
  const changeDevice = vi.fn();
  await renderCreate(true, true, { deviceOptions: [{ deviceId: 'host', deviceName: 'Mac' }, { deviceId: 'pc', deviceName: 'PC' }], onDeviceChange: changeDevice });
  const draft = { name: 'Draft', avatarImageBase64: 'draft-portrait' };
  await act(async () => h.create.onChange(draft));
  const devicePicker = () => container.querySelector<HTMLSelectElement>('select[aria-label="session.new.selectDevice"]')!;
  const submitButton = () => container.querySelector('[data-testid="companionCreate.submit"]');
  const originalSubmit = submitButton();
  const selectPc = () => act(async () => {
    const picker = devicePicker();
    picker.value = 'pc';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(originalSubmit).not.toBeNull();
  expect(devicePicker().value).toBe('host');
  for (const attempt of [1, 2]) {
    const previousPicker = devicePicker();
    await selectPc();
    expect(h.alert).toHaveBeenCalledTimes(attempt);
    expect(devicePicker()).toBe(previousPicker);
    expect(devicePicker().value).toBe('pc');
    const buttons = h.alert.mock.lastCall![2];
    await act(async () => buttons.find((button: any) => button.style === 'cancel').onPress());
    expect(devicePicker()).not.toBe(previousPicker);
    expect(devicePicker().value).toBe('host');
    expect(submitButton()).toBe(originalSubmit);
    expect(h.create.values).toEqual(draft);
    expect(h.create.deviceId).toBe('host');
    expect(changeDevice).not.toHaveBeenCalled();
  }
  await selectPc();
  expect(h.alert).toHaveBeenCalledTimes(3);
  const buttons = h.alert.mock.lastCall![2];
  await act(async () => buttons.find((button: any) => button.style === 'destructive').onPress());
  expect(changeDevice).toHaveBeenCalledWith('pc');
  expect(h.create.values.name).toBe('');
});
it('returns to native creation after closing import and remounts import only on a fresh entry', async () => {
  h.read.mockResolvedValue({ resource: { ...resource, actions: [{ id: 'open-agent-import', label: 'Import' }] }, panels: [panel] });
  await renderCreate(); await act(async () => h.create.onImport());
  await act(async () => h.create.onClosed());
  const mount = h.importing.mount;
  await renderCreate(false); await renderCreate(true);
  expect(h.importing.mount).toBe(mount);
  await act(async () => h.importing.onClose());
  await renderCreate(true, false); await renderCreate(true, true);
  expect(h.importing).toBeNull(); expect(h.create.visible).toBe(true);
  await act(async () => h.create.onImport()); await act(async () => h.create.onClosed());
  expect(h.importing.mount).not.toBe(mount);
});
it('keeps one selected portrait and creation intent through an ambiguous ACK and reconnect', async () => {
  await renderCreate(); const portrait = h.create.values.avatarImageBase64;
  expect(portrait.length).toBeGreaterThan(100); expect(portrait.length).toBeLessThan(55000);
  await act(async () => h.create.onChange({ ...h.create.values, name: '新伙伴' }));
  h.invoke.mockRejectedValueOnce(new Error('ACK lost'));
  await act(async () => h.create.onSubmit());
  expect(h.create.values).toEqual({ name: '新伙伴', avatarImageBase64: portrait });
  expect(h.create.error).toBe(true); expect(h.created).not.toHaveBeenCalled();
  await renderCreate(false); await renderCreate(true);
  h.invoke.mockResolvedValue({ effects: [{ kind: 'navigate', target: { kind: 'resource', ref: resource.ref } }] });
  await act(async () => h.create.onSubmit());
  expect(h.invoke.mock.calls[0][2].input).toEqual(h.invoke.mock.calls[1][2].input);
  expect(h.created).toHaveBeenCalledWith(resource.ref); expect(h.close).toHaveBeenCalledTimes(1);
});
it('ignores a creation receipt from a previous account', async () => {
  await renderCreate(); await act(async () => h.create.onChange({ ...h.create.values, name: 'New' }));
  let resolve!: (value: unknown) => void;
  h.invoke.mockReturnValue(new Promise(done => { resolve = done; }));
  await act(async () => h.create.onSubmit());
  h.account++; await renderCreate();
  await act(async () => resolve({ effects: [{ kind: 'navigate', target: { kind: 'resource', ref: resource.ref } }] }));
  expect(h.created).not.toHaveBeenCalled(); expect(h.close).not.toHaveBeenCalled(); expect(h.create.values.name).toBe('');
});
it('keeps a dirty skill draft when deletion confirmation is canceled', async () => {
  await render();
  const skill = { id: 'skill', values: { body: 'Original' }, action: { id: 'skill-save', label: 'Save', fields: [{ id: 'body', label: 'Content', kind: 'multiline' }] } };
  const remove = { id: 'remove', values: {}, action: { id: 'skill-remove', label: 'Delete', confirmation: { title: 'Delete' } } };
  h.read.mockResolvedValue({ resource: { ...resource, ref: { ...resource.ref, id: 'settings:bot/skills/learned' } }, panels: [skill, remove] });
  await act(async () => h.view.onEditor('settings:bot/skills/learned'));
  await act(async () => h.view.onChange({ body: 'Keep my draft' }));
  await act(async () => h.view.onConfirm(remove));
  await act(async () => h.view.onConfirm(null));
  expect(h.view.values.body).toBe('Keep my draft'); expect(h.view.dirty).toBe(true); expect(h.invoke).not.toHaveBeenCalled();
});

it('does not let a late older refresh overwrite the newer profile in the cache', async () => {
  setMobileAuthOwner('profile-cache-owner', 'global');
  const profile = (revision: string) => ({ resource: { ...resource, revision }, panels: [panel] });
  let resolveSlow: (value: unknown) => void = () => {};
  h.read.mockImplementationOnce(() => new Promise(resolve => { resolveSlow = resolve; }));
  await render();
  h.read.mockResolvedValueOnce(profile('v2'));
  await act(async () => h.view.onRetry());
  expect(h.view.data.resource.revision).toBe('v2');
  await act(async () => resolveSlow(profile('v1')));
  expect(h.view.data.resource.revision).toBe('v2');
  await act(async () => root!.unmount());
  root = undefined;
  h.read.mockImplementation(() => new Promise(() => undefined));
  await render();
  expect(h.view.data.resource.revision).toBe('v2');
  setMobileAuthOwner(null);
});

it('reopens the host link on refresh and keeps the unsaved draft', async () => {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Reconnect draft' }));
  h.openLink.mockRejectedValueOnce(new Error('LINK_NOT_OPEN'));
  await act(async () => h.view.onRetry());
  expect(h.view.error).toBe(true);
  const previousReads = h.read.mock.calls.length;
  await act(async () => h.view.onRetry());
  expect(h.openLink).toHaveBeenLastCalledWith('host');
  expect(h.read.mock.calls.length).toBe(previousReads + 1);
  expect(h.view.error).toBe(false);
  expect(h.view.values.name).toBe('Reconnect draft');
  expect(h.view.dirty).toBe(true);
});

it('dismisses after a successful delete and passes the Host receipt to the list', async () => {
  await render();
  h.invoke.mockResolvedValueOnce({ effects: [{ kind: 'toast', message: 'Buddy deleted' }] });
  await act(async () => h.view.onChange({ keepLocalProject: true }));
  await act(async () => h.view.onSubmit({
    id: 'delete',
    values: { keepLocalProject: false },
    action: { id: 'delete-grant', fields: [{ id: 'keepLocalProject', kind: 'toggle' }] },
  }, true));
  expect(h.invoke).toHaveBeenCalledWith(
    expect.any(Function),
    { deviceId: 'host', deviceName: 'Mac' },
    expect.objectContaining({
      actionId: 'delete-grant',
      input: { keepLocalProject: true },
    }),
    'en',
  );
  expect(h.close).toHaveBeenCalledOnce();
  expect(h.deleted).not.toHaveBeenCalled();
  await act(async () => h.view.onClosed());
  expect(h.deleted).toHaveBeenCalledOnce();
  const { Alert } = await import('react-native');
  expect(Alert.alert).toHaveBeenCalledExactlyOnceWith('Buddy deleted');
});

it('auto-fills confirmName when deleting against a legacy Host that still expects confirmName', async () => {
  await render();
  h.invoke.mockResolvedValueOnce({ effects: [{ kind: 'toast', message: 'Buddy deleted' }] });
  await act(async () => h.view.onSubmit({
    id: 'delete',
    values: {},
    action: { id: 'delete-grant', fields: [{ id: 'confirmName', kind: 'text' }] },
  }, true));
  expect(h.invoke).toHaveBeenCalledWith(
    expect.any(Function),
    { deviceId: 'host', deviceName: 'Mac' },
    expect.objectContaining({
      actionId: 'delete-grant',
      input: { confirmName: 'Cindy' },
    }),
    'en',
  );
});

it.each([
  ['changed buddy', new Error('[PRECONDITION_FAILED] the buddy changed'), 'deleteFailed', 'Remote reason'],
  ['wrong name', new Error('[INVALID_PARAMS] the full buddy name is required'), 'deleteFailed', 'Remote reason'],
  ['unknown result', new Error('[REMOTE_RESULT_UNKNOWN] the receipt was lost'), 'deleteUnconfirmed', 'devices.companionProfile.deleteReceiptMissing'],
  ['in-flight timeout', Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'the receipt was lost'), { inFlight: true }),
    'deleteUnconfirmed', 'devices.companionProfile.deleteReceiptMissing'],
])('explains %s without leaving or retrying', async (_scenario, error, title, reason) => {
  await render();
  h.invoke.mockRejectedValueOnce(error);
  await act(async () => h.view.onSubmit({ id: 'delete', values: {}, action: { id: 'delete-grant' } }, true));
  const { Alert } = await import('react-native');
  expect(Alert.alert).toHaveBeenCalledExactlyOnceWith(`devices.companionProfile.${title}`,
    `${reason}\n\ndevices.companionProfile.deleteCheckList`);
  expect(h.invoke).toHaveBeenCalledOnce();
  expect(h.close).not.toHaveBeenCalled();
});

const memoryForm = { id: 'memory', values: { memory: true, userContext: 'Prefers tea' }, action: { id: 'memory-grant', label: 'Save', fields: [{ id: 'memory', label: 'Remember', kind: 'toggle' }, { id: 'userContext', label: 'About me', kind: 'multiline' }] } };
const memoriesEntry = { id: 'memories', values: {}, entries: [{ id: 'memories', title: 'Saved Memories', resourceId: 'settings:bot/memory' }] };
it('opens the host saved-memories page from Memory and steps back to the toggle', async () => {
  h.read.mockResolvedValue({ resource, panels: [panel, memoryForm, memoriesEntry] });
  await render(); await act(async () => h.view.onOpen('memory'));
  expect(h.view.hasMemoryEntries).toBe(true);
  await act(async () => h.view.onOpen('memoryEntries'));
  expect(h.view.page).toBe('memoryEntries'); expect(h.view.memoryPage).toBeTruthy();
  expect(h.read).toHaveBeenLastCalledWith(h.invoke, 'host', { collectionId: 'teammates', kind: 'bot', id: 'settings:bot/memory' }, 'en', { query: '' });
  await act(async () => h.view.onBack());
  expect(h.view.page).toBe('memory');
});
it('keeps the upgrade path when the host has no saved-memories page', async () => {
  h.read.mockResolvedValue({ resource, panels: [panel, memoryForm] });
  await render(); await act(async () => h.view.onOpen('memory'));
  expect(h.view.hasMemoryEntries).toBe(false);
  expect(h.read.mock.calls.every(call => !String(call[2]?.id).includes('/memory'))).toBe(true);
});
it('saves a changed memory toggle before leaving for the saved-memories page', async () => {
  h.read.mockResolvedValue({ resource, panels: [panel, memoryForm, memoriesEntry] });
  await render(); await act(async () => h.view.onOpen('memory'));
  await act(async () => h.view.onChange({ ...memoryForm.values, memory: false }));
  h.invoke.mockRejectedValueOnce(new Error('offline'));
  await act(async () => h.view.onOpen('memoryEntries'));
  expect(h.view.page).toBe('memory'); expect(h.view.dirty).toBe(true);
  await act(async () => h.view.onOpen('memoryEntries'));
  expect(h.invoke.mock.calls.at(-1)?.[2]).toMatchObject({ actionId: 'memory-grant', input: { memory: false } });
  expect(h.view.page).toBe('memoryEntries');
});

it('explains a rename collision instead of an ambiguous save failure', async () => {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Aster' }));
  h.invoke.mockRejectedValueOnce(new Error('[ALREADY_EXISTS] teammate name'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.view.error).toBe(true);
  expect(h.view.errorLabel).toBe('devices.companionProfile.nameTaken');
  expect(h.view.values.name).toBe('Aster');
  await act(async () => h.view.onChange({ name: 'Aster 2' }));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.view.errorLabel).toBeUndefined();
});

it('turns a stale save into the existing conflict choice and keeps the draft', async () => {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Local edit' }));
  h.read.mockResolvedValue({ resource: { ...resource, revision: 'v2' }, panels: [{ ...panel, values: { name: 'Desktop edit' } }] });
  h.invoke.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] resource changed'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.view.conflict).toBe(true); expect(h.view.error).toBe(false);
  expect(h.view.values.name).toBe('Local edit');
});

it('offers the conflict choice when an editor save is stale, instead of failing silently', async () => {
  await render();
  const skillRef = { ...resource.ref, id: 'settings:bot/skills/learned' };
  const skill = { id: 'skill', values: { body: 'Original' }, action: { id: 'skill-save', label: 'Save', fields: [{ id: 'body', label: 'Content', kind: 'multiline' }] } };
  h.read.mockResolvedValue({ resource: { ...resource, ref: skillRef }, panels: [skill] });
  await act(async () => h.view.onEditor('settings:bot/skills/learned'));
  await act(async () => h.view.onChange({ body: 'My edit' }));
  h.read.mockResolvedValue({ resource: { ...resource, ref: skillRef, revision: 'v2' }, panels: [{ ...skill, values: { body: 'Desktop edit' } }] });
  h.invoke.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] resource changed'));
  const reads = h.read.mock.calls.length;
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.read.mock.calls.length).toBe(reads + 1);
  expect(h.view.conflict).toBe(true); expect(h.view.error).toBe(false);
  expect(h.view.values.body).toBe('My edit');
});

it('resends the exact unconfirmed teammate and only unlocks edits after a host rejection', async () => {
  await renderCreate();
  await act(async () => h.create.onChange({ ...h.create.values, name: 'Nova' }));
  h.invoke.mockRejectedValueOnce(new Error('TIMEOUT'));
  await act(async () => h.create.onSubmit());
  expect(h.create.locked).toBe(true);
  await act(async () => h.create.onChange({ ...h.create.values, name: 'Nova 2' }));
  expect(h.create.values.name).toBe('Nova');
  h.invoke.mockRejectedValueOnce(new Error('[INVALID_PARAMS] Invalid teammate editor input'));
  await act(async () => h.create.onSubmit());
  expect(h.invoke.mock.calls[1][2].input).toEqual(h.invoke.mock.calls[0][2].input);
  expect(h.create.locked).toBe(false);
  await act(async () => h.create.onChange({ ...h.create.values, name: 'Nova 2' }));
  expect(h.create.values.name).toBe('Nova 2');
});

it('blocks a duplicate name before submitting and keeps the form after a failed attempt', async () => {
  const cache = await import('@/device-link/remoteResourceAvailability');
  cache.readRemoteCollectionCache(':1', 'teammates');
  cache.writeRemoteCollectionCache(':1', 'teammates', [{ key: 'k', host: { deviceId: 'host', deviceName: 'Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'aster' }, revision: '1', links: [], display: { title: 'Ａster' } } } as any]);
  await renderCreate();
  await act(async () => h.create.onChange({ ...h.create.values, name: ' aster ' }));
  expect(h.create.duplicate).toBe(true);
  await act(async () => h.create.onSubmit());
  expect(h.invoke).not.toHaveBeenCalled();
  await act(async () => h.create.onChange({ ...h.create.values, name: 'Nova' }));
  expect(h.create.duplicate).toBe(false);
  h.invoke.mockRejectedValueOnce(new Error('[ALREADY_EXISTS] hidden teammate'));
  await act(async () => h.create.onSubmit());
  expect(h.create.nameTaken).toBe(true); expect(h.create.error).toBe(true);
  expect(h.create.panel).toBeDefined(); expect(h.create.values.name).toBe('Nova');
  cache.writeRemoteCollectionCache(':1', 'teammates', []);
});

it('preserves creation drafts across the model picker and sends only an explicit route', async () => {
  h.read.mockResolvedValue({ resource, panels: [{ ...panel, creationModelChain: '[]' }] });
  await renderCreate();
  await act(async () => h.create.onChange({ ...h.create.values, name: 'Nova' }));
  const portrait = h.create.values.avatarImageBase64;
  expect(h.create.modelMissing).toBe(true);
  await act(async () => h.create.onSubmit());
  expect(h.invoke).not.toHaveBeenCalled();
  await act(async () => h.model.onPick(0));
  expect(h.create.visible).toBe(false); expect(h.picker.visible).toBe(false);
  await act(async () => h.create.onClosed()); expect(h.picker.visible).toBe(true);
  const route = { harness: 'pi', model: 'available', providerId: 'provider', effort: '', fastMode: false };
  await act(async () => h.picker.onSelect(route));
  await act(async () => h.picker.onClose()); await act(async () => h.picker.onClosed());
  expect(h.create.values).toMatchObject({ name: 'Nova', avatarImageBase64: portrait });
  expect(h.create.modelMissing).toBe(false);
  h.invoke.mockRejectedValueOnce(new Error('timeout'));
  await act(async () => h.create.onSubmit());
  const sent = h.invoke.mock.calls[0][2].input;
  expect(sent.modelChain).toBe(JSON.stringify([route]));
  expect(h.create.locked).toBe(true);
  await act(async () => h.create.onSubmit());
  expect(h.invoke.mock.calls[1][2].input).toEqual(sent);
});


it.each([undefined, JSON.stringify([{ harness: 'pi', model: 'default', providerId: 'provider' }])])(
  'preserves default creation for host model metadata %s', async creationModelChain => {
    h.read.mockResolvedValue({ resource, panels: [{ ...panel, creationModelChain }] });
    await renderCreate();
    await act(async () => h.create.onChange({ ...h.create.values, name: 'Nova' }));
    expect(h.create.modelMissing).toBe(false);
    await act(async () => h.create.onSubmit());
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke.mock.calls[0][2].input).not.toHaveProperty('modelChain');
  },
);

it('opens the original IM task on its computer after the settings sheet closes', async () => {
  await render();
  await act(async () => h.view.channels.props.onOpenTask('channel-original'));
  expect(h.close).toHaveBeenCalledOnce();
  expect(h.push).not.toHaveBeenCalled();
  await act(async () => h.view.onClosed());
  expect(h.push).toHaveBeenCalledWith({ pathname: '/sessions/[sessionId]', params: { sessionId: 'channel-original', deviceId: 'host' } });
  expect(h.invoke).not.toHaveBeenCalled();
});

it('opens per-buddy wallpaper settings after dismissing the sheet without requiring the host', async () => {
  await render();
  expect(h.view.wallpaperValue).toBe('settings.appearance.wallpaper.followApp');
  expect(typeof h.view.onOpenWallpaper).toBe('function');
  await act(async () => h.view.onOpenWallpaper());
  expect(h.close).toHaveBeenCalledOnce();
  expect(h.push).not.toHaveBeenCalled();
  await act(async () => h.view.onClosed());
  expect(h.push).toHaveBeenCalledWith({
    pathname: '/settings/wallpaper',
    params: { companionKey: 'remote:host:bot', companionName: 'Cindy' },
  });
});

const never = () => new Promise(() => undefined);
const savedToast = { effects: [{ kind: 'toast', message: 'Saved' }] };
const profileAt = (revision: string, name: string, actionId: string) => ({
  resource: { ...resource, revision, display: { title: name } },
  panels: [{ ...panel, values: { name }, action: { ...panel.action, id: actionId } }],
});
async function saveProfileName(name: string) {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name }));
  h.invoke.mockResolvedValueOnce(savedToast);
  await act(async () => h.view.onSubmit(h.view.panel));
}

it('unlocks a saved page and shows the saved value while the follow-up read is still pending', async () => {
  await render();
  h.read.mockImplementation(never);
  await saveProfileName('Nova');
  expect(h.view.busy).toBe(false); expect(h.view.dirty).toBe(false); expect(h.view.receipt).toBe('Saved');
  expect(h.view.values.name).toBe('Nova'); expect(h.view.name).toBe('Nova');
  await act(async () => h.view.onBack());
  expect(h.view.page).toBe('home'); expect(h.view.name).toBe('Nova');
  await act(async () => h.view.onClose());
  expect(h.close).toHaveBeenCalledOnce();
});

it('leaves right after the write when closing with a draft', async () => {
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Nova' }));
  h.invoke.mockResolvedValueOnce(savedToast); h.read.mockImplementation(never);
  await act(async () => h.view.onClose());
  expect(h.invoke).toHaveBeenCalledOnce(); expect(h.close).toHaveBeenCalledOnce();
});

it('keeps the receipt and the saved value when the follow-up read fails', async () => {
  await render();
  h.read.mockRejectedValue(new Error('TIMEOUT'));
  await saveProfileName('Nova');
  expect(h.view.busy).toBe(false); expect(h.view.error).toBe(false); expect(h.view.receipt).toBe('Saved');
  expect(h.view.values.name).toBe('Nova'); expect(h.view.name).toBe('Nova');
});

it('ignores a follow-up read that fails after switching accounts', async () => {
  await render();
  let fail!: (cause: Error) => void;
  h.read.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  await saveProfileName('Nova');
  h.account++; await render();
  await act(async () => fail(new Error('TIMEOUT')));
  expect(h.view.error).toBe(false); expect(h.view.receipt).toBeNull(); expect(h.view.name).toBe('Cindy');
});

it('reads a fresh action before saving again instead of replaying the spent one', async () => {
  await render();
  h.read.mockImplementationOnce(never);
  await saveProfileName('Nova');
  await act(async () => h.view.onChange({ name: 'Nova 2' }));
  h.read.mockResolvedValue(profileAt('v2', 'Nova', 'grant-2'));
  h.invoke.mockResolvedValueOnce(savedToast);
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke.mock.calls.map(call => call[2].actionId)).toEqual(['grant', 'grant-2']);
  expect(h.invoke.mock.calls[1][2].input).toEqual({ name: 'Nova 2' });
  expect(h.view.conflict).toBe(false); expect(h.view.error).toBe(false);
});

it('keeps the second draft and does not write when the fresh action cannot be read', async () => {
  await render();
  h.read.mockRejectedValue(new Error('TIMEOUT'));
  await saveProfileName('Nova');
  await act(async () => h.view.onChange({ name: 'Nova 2' }));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke).toHaveBeenCalledOnce(); expect(h.view.busy).toBe(false);
  expect(h.view.error).toBe(true); expect(h.view.dirty).toBe(true); expect(h.view.values.name).toBe('Nova 2');
});

it.each([
  ['the value that was just saved', 'Nova', false],
  ['a different value from the computer', 'Desktop edit', true],
])('keeps a new draft when the follow-up read returns %s', async (_case, remote, conflict) => {
  await render();
  let finish!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await saveProfileName('Nova');
  await act(async () => h.view.onChange({ name: 'Nova 2' }));
  await act(async () => finish(profileAt('v2', remote, 'grant-2')));
  expect(h.view.values.name).toBe('Nova 2'); expect(h.view.dirty).toBe(true); expect(h.view.conflict).toBe(conflict);
});

it('offers the conflict choice when saving again finds a different value on the computer', async () => {
  await render();
  h.read.mockImplementationOnce(never);
  await saveProfileName('Nova');
  await act(async () => h.view.onChange({ name: 'Nova 2' }));
  h.read.mockResolvedValue(profileAt('v2', 'Desktop edit', 'grant-2'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke).toHaveBeenCalledOnce(); expect(h.view.busy).toBe(false);
  expect(h.view.conflict).toBe(true); expect(h.view.values.name).toBe('Nova 2');
});

it('confirms with the refreshed action when the follow-up read lands behind an open confirmation', async () => {
  const restart = (id: string) => ({ id: 'restart', values: {}, action: { id, label: 'Restart', confirmation: { title: 'Restart' } } });
  h.read.mockResolvedValueOnce({ resource, panels: [panel, restart('restart-1')] });
  await render();
  let finish!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await saveProfileName('Nova');
  await act(async () => h.view.onBack());
  await act(async () => h.view.onConfirm(h.view.data.panels.find((item: { id: string }) => item.id === 'restart')));
  const refreshed = profileAt('v2', 'Nova', 'grant-2');
  await act(async () => finish({ ...refreshed, panels: [...refreshed.panels, restart('restart-2')] }));
  expect(h.view.confirmation.id).toBe('restart');
  await act(async () => h.view.onSubmit(h.view.confirmation, true));
  expect(h.invoke.mock.calls.at(-1)?.[2]).toMatchObject({ actionId: 'restart-2', input: {} });
});

const skillsId = 'settings:bot/skills';
const learnedId = `${skillsId}/learned`;
const skillForm = { id: 'skill', values: { body: 'Original' }, action: { id: 'skill-save', label: 'Save', fields: [{ id: 'body', label: 'Content', kind: 'multiline' }] } };
const skillRemove = { id: 'remove', values: {}, action: { id: 'skill-remove', label: 'Delete' } };
const editorAt = (id: string, panels: unknown[], revision = 'v1') => ({ resource: { ...resource, ref: { ...resource.ref, id }, revision }, panels });
const skillList = (...ids: string[]) => editorAt(skillsId, [{ id: 'skills', values: {}, entries: ids.map(id => ({ id, title: id, resourceId: `${skillsId}/${id}` })) }]);

it.each([
  ['is still pending', never],
  ['fails', () => Promise.reject(new Error('TIMEOUT'))],
])('unlocks a saved sub-editor when the follow-up read %s', async (_case, followUp) => {
  await render();
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm]));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  h.invoke.mockResolvedValueOnce(savedToast); h.read.mockImplementation(followUp);
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.view.busy).toBe(false); expect(h.view.error).toBe(false); expect(h.view.receipt).toBe('Saved');
  expect(h.view.page).toBe('editor'); expect(h.view.values.body).toBe('Edited'); expect(h.view.dirty).toBe(false);
  await act(async () => h.view.onClose());
  expect(h.close).toHaveBeenCalledOnce();
});

it('reads a fresh sub-editor action before saving it again', async () => {
  await render();
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm]));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  h.invoke.mockResolvedValue(savedToast); h.read.mockImplementationOnce(never);
  await act(async () => h.view.onSubmit(h.view.panel));
  await act(async () => h.view.onChange({ body: 'Edited twice' }));
  h.read.mockResolvedValue(editorAt(learnedId, [{ ...skillForm, values: { body: 'Edited' }, action: { ...skillForm.action, id: 'skill-save-2' } }], 'v2'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke.mock.calls.map(call => call[2].actionId)).toEqual(['skill-save', 'skill-save-2']);
  expect(h.invoke.mock.calls[1][2]).toMatchObject({ resourceRef: { id: learnedId }, input: { body: 'Edited twice' } });
});

it.each([
  ['is still pending', never],
  ['fails', () => Promise.reject(new Error('TIMEOUT'))],
])('returns to the list without a removed skill when the list read %s', async (_case, followUp) => {
  setMobileAuthOwner('skill-remove-owner', 'global');
  await render();
  h.read.mockResolvedValueOnce(skillList('learned', 'other'));
  await act(async () => h.view.onEditor(skillsId));
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm, skillRemove]));
  await act(async () => h.view.onEditor(learnedId));
  h.invoke.mockResolvedValueOnce(savedToast); h.read.mockImplementation(followUp);
  await act(async () => h.view.onSubmit(skillRemove, true));
  expect(h.view.busy).toBe(false); expect(h.view.error).toBe(false); expect(h.view.receipt).toBe('Saved');
  expect(h.view.editor.resource.ref.id).toBe(skillsId); expect(h.view.panel).toBeUndefined();
  expect(h.view.editor.panels[0].entries.map((entry: { id: string }) => entry.id)).toEqual(['other']);
  setMobileAuthOwner(null);
});

it('offers a retry with the receipt when the list with a new skill cannot be read', async () => {
  await render();
  const newId = `${skillsId}/new`;
  h.read.mockResolvedValueOnce(editorAt(newId, [skillForm]));
  await act(async () => h.view.onEditor(newId));
  await act(async () => h.view.onChange({ body: 'Brand new' }));
  h.invoke.mockResolvedValueOnce(savedToast); h.read.mockRejectedValue(new Error('TIMEOUT'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.view.busy).toBe(false); expect(h.view.loading).toBe(false);
  expect(h.view.receipt).toBe('Saved'); expect(h.view.error).toBe(true); expect(h.view.panel).toBeUndefined();
  h.read.mockResolvedValue(skillList('brand-new'));
  await act(async () => h.view.onRetry());
  expect(h.view.error).toBe(false); expect(h.view.editor.resource.ref.id).toBe(skillsId);
  expect(h.invoke).toHaveBeenCalledOnce();
});

it('catches up the home page after leaving a saved sub-editor early', async () => {
  await render();
  const avatarId = 'settings:bot/avatar';
  h.read.mockResolvedValueOnce(editorAt(avatarId, [{ id: 'avatar', values: { avatarImageBase64: '' }, action: { id: 'avatar-save', label: 'Save', fields: [{ id: 'avatarImageBase64', label: 'Avatar', kind: 'text' }] } }]));
  await act(async () => h.view.onEditor(avatarId));
  await act(async () => h.view.onChange({ avatarImageBase64: 'portrait' }));
  h.invoke.mockResolvedValueOnce(savedToast); h.read.mockImplementationOnce(never);
  await act(async () => h.view.onSubmit(h.view.panel));
  h.read.mockResolvedValue(profileAt('v2', 'Cindy', 'grant-2'));
  await act(async () => h.view.onBack());
  expect(h.view.page).toBe('home'); expect(h.view.data.resource.revision).toBe('v2'); expect(h.view.error).toBe(false);
});

const deferRead = () => {
  let finish!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  return (value: unknown) => act(async () => finish(value));
};
const reconnect = async () => { await render(false); await render(); };
const newSkillId = `${skillsId}/new`;
async function saveNewSkill() {
  await render();
  h.read.mockResolvedValueOnce(editorAt(newSkillId, [skillForm]));
  await act(async () => h.view.onEditor(newSkillId));
  await act(async () => h.view.onChange({ body: 'Brand new' }));
  h.invoke.mockResolvedValueOnce(savedToast);
  const finishList = deferRead();
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.view.loading).toBe(true);
  return finishList;
}

it('shows the list with a new skill when the computer reconnects before the list arrives', async () => {
  const finishList = await saveNewSkill();
  await reconnect();
  await finishList(skillList('brand-new'));
  expect(h.view.loading).toBe(false); expect(h.view.editor.panels[0].entries[0].id).toBe('brand-new');
  await act(async () => h.view.onBack());
  await act(async () => h.view.onOpen('profile'));
  expect(h.view.page).toBe('profile'); expect(h.view.loading).toBe(false);
});

it('does not keep other pages loading after leaving the new skill list while offline', async () => {
  const finishList = await saveNewSkill();
  await render(false);
  await act(async () => h.view.onBack());
  await render();
  await finishList(skillList('brand-new'));
  await act(async () => h.view.onOpen('profile'));
  expect(h.view.page).toBe('profile'); expect(h.view.loading).toBe(false); expect(h.view.panel.id).toBe('profile');
});

it('finishes opening a sub-editor when the computer reconnects during the read', async () => {
  await render();
  const finishEditor = deferRead();
  await act(async () => h.view.onEditor(learnedId));
  await reconnect();
  await finishEditor(editorAt(learnedId, [skillForm]));
  expect(h.view.loading).toBe(false); expect(h.view.panel.id).toBe('skill'); expect(h.view.values.body).toBe('Original');
});

it('does not let a sub-editor read that lands after leaving replace another page draft', async () => {
  await render();
  const finishEditor = deferRead();
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onBack());
  await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Nova' }));
  await finishEditor(editorAt(learnedId, [skillForm]));
  expect(h.view.loading).toBe(false); expect(h.view.values).toEqual({ name: 'Nova' });
});

it.each([true, false])('keeps the sub-editor error to its own read (editor read fails=%s)', async editorFails => {
  await render();
  let failHome!: (cause: Error) => void;
  await render(false);
  h.read.mockImplementationOnce(() => new Promise((_resolve, reject) => { failHome = reject; }));
  await render();
  if (editorFails) h.read.mockRejectedValueOnce(new Error('TIMEOUT'));
  else h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm]));
  await act(async () => h.view.onEditor(learnedId));
  expect(h.view.error).toBe(editorFails);
  await act(async () => failHome(new Error('TIMEOUT')));
  expect(h.view.error).toBe(editorFails);
  await reconnect();
  expect(h.view.error).toBe(editorFails);
});

it('still catches up the home page when an older home read lands after a sub-editor save', async () => {
  await render();
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm]));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  let written!: (value: unknown) => void;
  h.invoke.mockImplementationOnce(() => new Promise(resolve => { written = resolve; }));
  await act(async () => h.view.onSubmit(h.view.panel));
  await render(false);
  const finishOldHome = deferRead();
  await render();
  h.read.mockImplementationOnce(never);
  await act(async () => written(savedToast));
  await finishOldHome(profileAt('v1', 'Cindy', 'grant'));
  h.read.mockResolvedValue(profileAt('v2', 'Cindy', 'grant-2'));
  await act(async () => h.view.onBack());
  await act(async () => h.view.onBack());
  expect(h.view.data.resource.revision).toBe('v2');
});

const route = { harness: 'pi', model: 'saved', providerId: 'provider', effort: 'low', fastMode: false };
const profileWithRoute = (revision: string, saved: object, actionId: string) => ({
  resource: { ...resource, revision },
  panels: [panel, { id: 'models', acceptsModelSelection: true, values: { modelChain: JSON.stringify([saved]), followsDefault: false },
    action: { id: actionId, label: 'Save', fields: [{ id: 'modelChain', kind: 'multiline' }, { id: 'followsDefault', kind: 'toggle' }] } }],
});
it.each([
  ['effort', { effort: 'high' }],
  ['fast mode', { fastMode: true }],
  ['computer', { agentDeviceId: 'other-pc' }],
  ['model group', { modelGroup: 'group-1' }],
])('offers the conflict choice when only the %s of the model changed on the computer', async (_case, changed) => {
  h.read.mockResolvedValueOnce(profileWithRoute('v1', route, 'model-1'));
  await render();
  h.read.mockImplementationOnce(never);
  await saveProfileName('Nova');
  await act(async () => h.view.onBack());
  await act(async () => h.view.onOpen('models'));
  await act(async () => h.model.onChange({ modelChain: JSON.stringify([{ ...route, model: 'picked' }]), followsDefault: false }));
  h.read.mockResolvedValue(profileWithRoute('v2', { ...route, ...changed }, 'model-2'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke).toHaveBeenCalledOnce(); expect(h.view.conflict).toBe(true); expect(h.view.busy).toBe(false);
});

it.each([
  ['the same route', { ...route }, { ...route }],
  ['another candidate of the same model group', { ...route, modelGroup: 'group-1' }, { ...route, model: 'other', effort: 'high', modelGroup: 'group-1' }],
])('saves the model again when the computer returns %s', async (_case, before, after) => {
  h.read.mockResolvedValueOnce(profileWithRoute('v1', before, 'model-1'));
  await render();
  h.read.mockImplementationOnce(never);
  await saveProfileName('Nova');
  await act(async () => h.view.onBack());
  await act(async () => h.view.onOpen('models'));
  await act(async () => h.model.onChange({ modelChain: JSON.stringify([{ ...route, model: 'picked' }]), followsDefault: false }));
  h.read.mockResolvedValue(profileWithRoute('v2', after, 'model-2'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.view.conflict).toBe(false); expect(h.invoke.mock.calls.map(call => call[2].actionId)).toEqual(['grant', 'model-2']);
});

it.each([
  ['changed on the computer', 'Desktop edit', true],
  ['unchanged', 'Edited', false],
])('checks a just-saved skill that is %s before deleting it', async (_case, body, conflict) => {
  await render();
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm, skillRemove]));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  h.invoke.mockResolvedValue(savedToast); h.read.mockImplementationOnce(never);
  await act(async () => h.view.onSubmit(h.view.panel));
  h.read.mockResolvedValue(editorAt(learnedId, [{ ...skillForm, values: { body } }, { ...skillRemove, action: { ...skillRemove.action, id: 'skill-remove-2' } }], 'v2'));
  await act(async () => h.view.onSubmit(skillRemove, true));
  expect(h.view.conflict).toBe(conflict); expect(h.view.busy).toBe(false);
  expect(h.invoke.mock.calls.map(call => call[2].actionId)).toEqual(conflict ? ['skill-save'] : ['skill-save', 'skill-remove-2']);
});

it('reads a fresh action after a saved sub-editor is closed and reopened', async () => {
  setMobileAuthOwner('editor-reopen-owner', 'global');
  await render();
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm]));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  h.invoke.mockResolvedValue(savedToast); h.read.mockImplementationOnce(never);
  await act(async () => h.view.onSubmit(h.view.panel));
  await act(async () => h.view.onClose());
  await act(async () => root!.unmount()); root = undefined;
  const finishHome = deferRead();
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Nova' }));
  await finishHome(profileAt('v2', 'Cindy', 'grant-2'));
  expect(h.view.conflict).toBe(false); expect(h.view.values.name).toBe('Nova');
  h.read.mockResolvedValue(profileAt('v2', 'Cindy', 'grant-2'));
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke.mock.calls.map(call => call[2].actionId)).toEqual(['skill-save', 'grant-2']);
  setMobileAuthOwner(null);
});

it('keeps an active skill draft when a cached editor background refresh arrives', async () => {
  setMobileAuthOwner('profile-stale-load-owner', 'global');
  clearCompanionProfileCache();
  try {
    const skillId = 'settings:bot/skills/learned';
    const skillRef = { ...resource.ref, id: skillId };
    const makeSkill = (revision: string, body: string) => ({
      resource: { ...resource, ref: skillRef, revision, display: { title: 'Learned' } },
      panels: [
        { id: 'skill', values: { body }, action: { id: 'skill-save', label: 'Save', fields: [{ id: 'body', label: 'Content', kind: 'multiline' }] } },
        { id: 'remove', values: {}, action: { id: 'skill-remove', label: 'Delete', confirmation: { title: 'Delete' } } },
      ],
    });
    await render();
    h.read.mockResolvedValueOnce(makeSkill('v1', 'Original'));
    await act(async () => h.view.onEditor(skillId));
    expect(h.view.values.body).toBe('Original');
    await act(async () => h.view.onOpen('home'));

    let resolveSame!: (value: unknown) => void;
    h.read.mockImplementationOnce(() => new Promise(resolve => { resolveSame = resolve; }));
    await act(async () => h.view.onEditor(skillId));
    expect(h.view.loading).toBe(false);
    expect(h.view.values.body).toBe('Original');
    await act(async () => h.view.onChange({ body: 'Local skill edit' }));
    await act(async () => resolveSame(makeSkill('v1', 'Original')));
    expect(h.view.values.body).toBe('Local skill edit');
    expect(h.view.dirty).toBe(true);
    expect(h.view.conflict).toBe(false);

    await act(async () => h.view.onOpen('home'));
    let resolveChanged!: (value: unknown) => void;
    h.read.mockImplementationOnce(() => new Promise(resolve => { resolveChanged = resolve; }));
    await act(async () => h.view.onEditor(skillId));
    await act(async () => h.view.onChange({ body: 'Another local edit' }));
    await act(async () => resolveChanged(makeSkill('v2', 'Desktop edit')));
    expect(h.view.values.body).toBe('Another local edit');
    expect(h.view.dirty).toBe(true);
    expect(h.view.conflict).toBe(true);

    const { Alert } = await import('react-native');
    await act(async () => h.view.onDiscard(true));
    const discard = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!.find(button => button.style === 'destructive')!;
    await act(async () => discard.onPress!());
    expect(h.view.values.body).toBe('Desktop edit');
    expect(h.view.dirty).toBe(false);
    expect(h.view.conflict).toBe(false);
  } finally {
    clearCompanionProfileCache();
    setMobileAuthOwner(null);
  }
});

it('updates an untouched cached editor when background refresh arrives first and uses it as the edit baseline', async () => {
  setMobileAuthOwner('profile-stale-load-owner', 'global');
  clearCompanionProfileCache();
  try {
    const skillId = 'settings:bot/skills/learned';
    const skillRef = { ...resource.ref, id: skillId };
    const makeSkill = (revision: string, body: string) => ({
      resource: { ...resource, ref: skillRef, revision, display: { title: 'Learned' } },
      panels: [
        { id: 'skill', values: { body }, action: { id: 'skill-save', label: 'Save', fields: [{ id: 'body', label: 'Content', kind: 'multiline' }] } },
      ],
    });
    await render();
    h.read.mockResolvedValueOnce(makeSkill('v1', 'Original'));
    await act(async () => h.view.onEditor(skillId));
    await act(async () => h.view.onOpen('home'));

    let resolveRefresh!: (value: unknown) => void;
    h.read.mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
    await act(async () => h.view.onEditor(skillId));
    expect(h.view.values.body).toBe('Original');

    await act(async () => resolveRefresh(makeSkill('v2', 'Remote v2')));
    expect(h.view.values.body).toBe('Remote v2');
    expect(h.view.dirty).toBe(false);
    expect(h.view.conflict).toBe(false);

    await act(async () => h.view.onChange({ body: 'Remote v2 edited' }));
    expect(h.view.dirty).toBe(true);
    h.read.mockResolvedValueOnce(makeSkill('v3', 'Remote v2 edited'));
    await act(async () => h.view.onSubmit(h.view.panel));
    expect(h.invoke.mock.calls[0][2]).toMatchObject({
      actionId: 'skill-save',
      input: { body: 'Remote v2 edited' },
    });
  } finally {
    clearCompanionProfileCache();
    setMobileAuthOwner(null);
  }
});

it('ignores a late avatar editor load after returning to edit profile fields', async () => {
  setMobileAuthOwner('profile-stale-load-owner', 'global');
  clearCompanionProfileCache();
  try {
    const richProfile = {
      id: 'profile',
      values: { name: 'Cindy', bio: 'Helper', persona: 'Kind' },
      action: {
        id: 'profile-save',
        label: 'Save',
        fields: [
          { id: 'name', label: 'Name', kind: 'text' },
          { id: 'bio', label: 'Bio', kind: 'text' },
          { id: 'persona', label: 'Persona', kind: 'multiline' },
        ],
      },
    };
    const avatarEntry = { id: 'avatar', values: {}, entries: [{ id: 'avatar', title: 'Avatar', resourceId: 'settings:bot/avatar' }] };
    const avatarData = {
      resource: { ...resource, ref: { ...resource.ref, id: 'settings:bot/avatar' }, revision: 'a1', display: { title: 'Avatar' } },
      panels: [{ id: 'avatar', values: { avatarImageBase64: 'cG9ydHJhaXQ=' }, action: { id: 'avatar-save', label: 'Save', fields: [{ id: 'avatarImageBase64', label: 'Avatar', kind: 'text' }] } }],
    };
    let resolveAvatar!: (value: unknown) => void;
    let avatarCalls = 0;
    h.read.mockImplementation((_invoke: unknown, _device: string, target: { id: string }) => {
      if (target.id === 'settings:bot/avatar') {
        avatarCalls += 1;
        if (avatarCalls === 1) return new Promise(resolve => { resolveAvatar = resolve; });
        return new Promise(() => undefined);
      }
      return Promise.resolve({ resource, panels: [richProfile, avatarEntry] });
    });

    await render();
    await act(async () => h.view.onOpen('profile'));
    await act(async () => h.view.onOpen('avatar'));
    expect(h.view.page).toBe('editor');
    await act(async () => h.view.onBack());
    await act(async () => h.view.onOpen('profile'));
    expect(h.view.loading).toBe(false);
    await act(async () => h.view.onChange({ name: 'Cindy Renamed', bio: 'Helper', persona: 'Kind' }));
    await act(async () => resolveAvatar(avatarData));

    expect(h.view.page).toBe('profile');
    expect(h.view.values).toEqual({ name: 'Cindy Renamed', bio: 'Helper', persona: 'Kind' });
    expect(h.view.dirty).toBe(true);
    expect(h.view.error).toBe(false);
    await act(async () => h.view.onSubmit(h.view.panel));
    expect(h.invoke.mock.calls[0][2].input).toEqual({ name: 'Cindy Renamed' });

    await act(async () => h.view.onOpen('avatar'));
    expect(h.view.page).toBe('editor');
    expect(h.view.loading).toBe(false);
    expect(h.view.values.avatarImageBase64).toBe('cG9ydHJhaXQ=');
  } finally {
    clearCompanionProfileCache();
    setMobileAuthOwner(null);
  }
});

it('ignores late editor errors and prevents an older abandoned editor request from overwriting newer cache', async () => {
  setMobileAuthOwner('profile-stale-load-owner', 'global');
  clearCompanionProfileCache();
  try {
    const skillId = 'settings:bot/skills/learned';
    const makeSkill = (revision: string, body: string) => ({
      resource: { ...resource, ref: { ...resource.ref, id: skillId }, revision, display: { title: 'Learned' } },
      panels: [{ id: 'skill', values: { body }, action: { id: 'skill-save', label: 'Save', fields: [{ id: 'body', label: 'Content', kind: 'multiline' }] } }],
    });
    await render();

    let rejectFirst!: (reason: unknown) => void;
    h.read.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }));
    await act(async () => h.view.onEditor(skillId));
    await act(async () => h.view.onBack());
    await act(async () => h.view.onOpen('profile'));
    await act(async () => rejectFirst(new Error('network')));
    expect(h.view.page).toBe('profile');
    expect(h.view.error).toBe(false);

    let resolveOlder!: (value: unknown) => void;
    h.read.mockImplementationOnce(() => new Promise(resolve => { resolveOlder = resolve; }));
    await act(async () => h.view.onEditor(skillId));
    await act(async () => h.view.onBack());
    h.read.mockResolvedValueOnce(makeSkill('v2', 'Newer body'));
    await act(async () => h.view.onEditor(skillId));
    expect(h.view.values.body).toBe('Newer body');

    await act(async () => resolveOlder(makeSkill('v1', 'Stale body')));
    expect(h.view.values.body).toBe('Newer body');
    await act(async () => h.view.onOpen('home'));
    h.read.mockImplementationOnce(() => new Promise(() => undefined));
    await act(async () => h.view.onEditor(skillId));
    expect(h.view.values.body).toBe('Newer body');
  } finally {
    clearCompanionProfileCache();
    setMobileAuthOwner(null);
  }
});

it('keeps a dirty cached profile draft on background refresh and flags remote changes', async () => {
  setMobileAuthOwner('profile-stale-load-owner', 'global');
  clearCompanionProfileCache();
  try {
    const makeRoot = (revision: string, name: string) => ({
      resource: { ...resource, revision },
      panels: [{ ...panel, values: { name } }],
    });
    h.read.mockResolvedValueOnce(makeRoot('v1', 'Cindy'));
    await render();
    await act(async () => root!.unmount());
    root = undefined;

    let resolveRefresh!: (value: unknown) => void;
    h.read.mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
    await render();
    await act(async () => h.view.onOpen('profile'));
    expect(h.view.values.name).toBe('Cindy');
    await act(async () => h.view.onChange({ name: 'Local profile edit' }));

    await act(async () => resolveRefresh(makeRoot('v2', 'Desktop profile edit')));
    expect(h.view.values.name).toBe('Local profile edit');
    expect(h.view.dirty).toBe(true);
    expect(h.view.conflict).toBe(true);
  } finally {
    clearCompanionProfileCache();
    setMobileAuthOwner(null);
  }
});

it('keeps the delete keepLocalProject toggle when a late skill editor load arrives', async () => {
  setMobileAuthOwner('profile-stale-load-owner', 'global');
  clearCompanionProfileCache();
  try {
    const deletePanel = {
      id: 'delete',
      values: { keepLocalProject: false },
      action: {
        id: 'delete-grant',
        label: 'Delete',
        tone: 'destructive',
        fields: [{ id: 'keepLocalProject', label: 'Keep local project', kind: 'toggle' }],
        confirmation: { title: 'Delete buddy' },
      },
    };
    const skillId = 'settings:bot/skills/learned';
    const skillData = {
      resource: { ...resource, ref: { ...resource.ref, id: skillId }, revision: 's1', display: { title: 'Learned' } },
      panels: [{ id: 'skill', values: { body: 'Skill body' }, action: { id: 'skill-save', label: 'Save', fields: [{ id: 'body', label: 'Content', kind: 'multiline' }] } }],
    };
    let resolveSkill!: (value: unknown) => void;
    h.read.mockImplementation((_invoke: unknown, _device: string, target: { id: string }) => {
      if (target.id === skillId) {
        return new Promise(resolve => { resolveSkill = resolve; });
      }
      return Promise.resolve({ resource, panels: [panel, deletePanel] });
    });

    await render();
    await act(async () => h.view.onEditor(skillId));
    await act(async () => h.view.onBack());
    expect(h.view.page).toBe('home');
    await act(async () => h.view.onConfirm(deletePanel));
    await act(async () => h.view.onChange({ keepLocalProject: true }));
    expect(h.view.values.keepLocalProject).toBe(true);

    await act(async () => resolveSkill(skillData));
    expect(h.view.confirmation?.id).toBe('delete');
    expect(h.view.values.keepLocalProject).toBe(true);

    h.invoke.mockResolvedValueOnce({ effects: [{ kind: 'toast', message: 'Buddy deleted' }] });
    await act(async () => h.view.onSubmit(deletePanel, true));
    expect(h.invoke.mock.calls[0][2]).toMatchObject({
      actionId: 'delete-grant',
      input: { keepLocalProject: true },
    });
  } finally {
    clearCompanionProfileCache();
    setMobileAuthOwner(null);
  }
});

it('keeps the saved value when a home read issued before saving lands afterwards', async () => {
  await render();
  const finishOlder = deferRead();
  await reconnect();
  h.read.mockImplementationOnce(never);
  await saveProfileName('Nova');
  await finishOlder(profileAt('v1', 'Cindy', 'grant'));
  expect(h.view.name).toBe('Nova'); expect(h.view.values.name).toBe('Nova');
  expect(h.view.dirty).toBe(false); expect(h.view.conflict).toBe(false);
});

it('keeps the saved sub-editor value when the background read of a cached editor lands after saving', async () => {
  setMobileAuthOwner('saved-cached-editor-owner', 'global');
  await render();
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm]));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onBack());
  const finishOlder = deferRead();
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  h.invoke.mockResolvedValueOnce(savedToast); h.read.mockImplementation(never);
  await act(async () => h.view.onSubmit(h.view.panel));
  await finishOlder(editorAt(learnedId, [skillForm]));
  expect(h.view.values.body).toBe('Edited'); expect(h.view.dirty).toBe(false); expect(h.view.conflict).toBe(false);
  await act(async () => h.view.onBack());
  await act(async () => h.view.onEditor(learnedId));
  expect(h.view.values.body).toBe('Edited');
  setMobileAuthOwner(null);
});

it.each([
  ['the value that was just saved', 'Edited', false],
  ['a different value from the computer', 'Desktop edit', true],
])('keeps a new sub-editor draft when the follow-up read returns %s', async (_case, remote, conflict) => {
  await render();
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm]));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  h.invoke.mockResolvedValueOnce(savedToast);
  const finish = deferRead();
  await act(async () => h.view.onSubmit(h.view.panel));
  await act(async () => h.view.onChange({ body: 'Edited twice' }));
  await finish(editorAt(learnedId, [{ ...skillForm, values: { body: remote } }], 'v2'));
  expect(h.view.values.body).toBe('Edited twice'); expect(h.view.dirty).toBe(true); expect(h.view.conflict).toBe(conflict);
});

it('does not show the first saved value when its read lands after a second save', async () => {
  await render();
  const finishFirst = deferRead();
  await saveProfileName('Nova');
  await act(async () => h.view.onChange({ name: 'Nova 2' }));
  h.read.mockResolvedValueOnce(profileAt('v2', 'Nova', 'grant-2')).mockImplementation(never);
  h.invoke.mockResolvedValueOnce(savedToast);
  await act(async () => h.view.onSubmit(h.view.panel));
  await finishFirst(profileAt('v2', 'Nova', 'grant-2'));
  expect(h.view.name).toBe('Nova 2'); expect(h.view.values.name).toBe('Nova 2');
  expect(h.view.dirty).toBe(false); expect(h.view.conflict).toBe(false);
});

it('takes untouched fields from the follow-up read while keeping the new draft', async () => {
  const about = (revision: string, name: string, bio: string) => ({
    resource: { ...resource, revision },
    panels: [{ ...panel, values: { name, bio }, action: { ...panel.action, fields: [...panel.action.fields, { id: 'bio', label: 'Bio', kind: 'text' }] } }],
  });
  h.read.mockResolvedValueOnce(about('v1', 'Cindy', 'Helper'));
  await render();
  await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Nova', bio: 'Helper' }));
  h.invoke.mockResolvedValue(savedToast);
  const finish = deferRead();
  await act(async () => h.view.onSubmit(h.view.panel));
  await act(async () => h.view.onChange({ name: 'Nova 2', bio: 'Helper' }));
  await finish(about('v2', 'Nova', 'Desktop bio'));
  expect(h.view.values).toEqual({ name: 'Nova 2', bio: 'Desktop bio' }); expect(h.view.conflict).toBe(false);
  h.read.mockResolvedValue(about('v2', 'Nova', 'Desktop bio'));
  await act(async () => h.view.onRetry());
  expect(h.view.conflict).toBe(false); expect(h.view.dirty).toBe(true);
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke.mock.calls[1][2].input).toEqual({ name: 'Nova 2' });
});

it('does not let a home read issued during a sub-editor write replace the saved cache', async () => {
  setMobileAuthOwner('during-write-owner', 'global');
  await render();
  h.read.mockResolvedValueOnce(editorAt(learnedId, [skillForm]));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  let accept!: (value: unknown) => void;
  h.invoke.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
  await act(async () => { void h.view.onSubmit(h.view.panel); });
  const finishHome = deferRead();
  await reconnect();
  h.read.mockImplementation(never);
  await act(async () => accept(savedToast));
  await finishHome(profileAt('v1', 'Cindy', 'grant'));
  await act(async () => h.view.onClose());
  await act(async () => root!.unmount()); root = undefined;
  await render(); await act(async () => h.view.onOpen('profile'));
  await act(async () => h.view.onChange({ name: 'Nova' }));
  h.read.mockResolvedValue(profileAt('v2', 'Cindy', 'grant-2'));
  h.invoke.mockResolvedValueOnce(savedToast);
  await act(async () => h.view.onSubmit(h.view.panel));
  expect(h.invoke.mock.calls.map(call => call[2].actionId)).toEqual(['skill-save', 'grant-2']);
  setMobileAuthOwner(null);
});

const skillWith = (body: string, grant: string, revision = 'v1', disabled = false) => editorAt(learnedId, [
  { ...skillForm, values: { body }, action: { ...skillForm.action, disabled } },
  { ...skillRemove, action: { ...skillRemove.action, id: grant, confirmation: { title: 'Delete Skill' } } },
], revision);
const removePanel = () => h.view.editor.panels.find((item: { id: string }) => item.id === 'remove');
const sentActions = () => h.invoke.mock.calls.map(call => call[2].actionId);
async function confirmRemovalBehindSave() {
  await render();
  h.read.mockResolvedValueOnce(skillWith('Original', 'remove-1'));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onChange({ body: 'Edited' }));
  h.invoke.mockResolvedValueOnce(savedToast);
  const finish = deferRead();
  await act(async () => h.view.onSubmit(h.view.panel));
  await act(async () => h.view.onConfirm(removePanel()));
  return finish;
}

it('does not delete a skill that changed while its removal was being confirmed after a save', async () => {
  const finish = await confirmRemovalBehindSave();
  await finish(skillWith('Desktop edit', 'remove-2', 'v2'));
  h.read.mockResolvedValue(skillWith('Desktop edit', 'remove-3', 'v2'));
  await act(async () => h.view.onSubmit(h.view.confirmation, true));
  expect(sentActions()).toEqual(['skill-save']);
  expect(h.view.confirmation).toBeNull(); expect(h.view.conflict).toBe(true); expect(h.view.busy).toBe(false);
});

it('does not delete a skill that changed behind the confirmation of a cached editor', async () => {
  setMobileAuthOwner('cached-removal-owner', 'global');
  await render();
  h.read.mockResolvedValueOnce(skillWith('Original', 'remove-1'));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onBack());
  const finish = deferRead();
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onConfirm(removePanel()));
  await finish(skillWith('Desktop edit', 'remove-2', 'v2'));
  h.read.mockResolvedValue(skillWith('Desktop edit', 'remove-3', 'v2'));
  await act(async () => h.view.onSubmit(h.view.confirmation, true));
  expect(sentActions()).toEqual([]);
  expect(h.view.confirmation).toBeNull(); expect(h.view.conflict).toBe(true);
  setMobileAuthOwner(null);
});

it('deletes an unchanged skill with the authorization read at confirmation time', async () => {
  const finish = await confirmRemovalBehindSave();
  await finish(skillWith('Edited', 'remove-2', 'v2'));
  h.read.mockResolvedValue(skillWith('Edited', 'remove-3', 'v2'));
  h.invoke.mockResolvedValueOnce(savedToast);
  await act(async () => h.view.onSubmit(h.view.confirmation, true));
  expect(sentActions()).toEqual(['skill-save', 'remove-3']);
  expect(h.view.conflict).toBe(false);
});

it('sends no removal when the confirmation is canceled after the skill changed', async () => {
  const finish = await confirmRemovalBehindSave();
  await finish(skillWith('Desktop edit', 'remove-2', 'v2'));
  await act(async () => h.view.onConfirm(null));
  expect(h.view.confirmation).toBeNull(); expect(sentActions()).toEqual(['skill-save']);
  expect(h.view.values.body).toBe('Desktop edit');
  h.read.mockResolvedValue(skillWith('Desktop edit', 'remove-3', 'v2'));
  h.invoke.mockResolvedValueOnce(savedToast);
  await act(async () => h.view.onConfirm(removePanel()));
  await act(async () => h.view.onSubmit(h.view.confirmation, true));
  expect(sentActions()).toEqual(['skill-save', 'remove-3']);
});

it('deletes an unchanged skill whose edit form is disabled', async () => {
  await render();
  h.read.mockResolvedValue(skillWith('Original', 'remove-1', 'v1', true));
  await act(async () => h.view.onEditor(learnedId));
  h.invoke.mockResolvedValueOnce(savedToast);
  await act(async () => h.view.onConfirm(removePanel()));
  await act(async () => h.view.onSubmit(h.view.confirmation, true));
  expect(sentActions()).toEqual(['remove-1']); expect(h.view.conflict).toBe(false);
});

it('does not delete a previewed skill whose content changed outside its visible fields', async () => {
  const preview = (revision: string) => editorAt(learnedId, [
    { id: 'capability', text: 'Preview', values: { enabled: true }, action: { id: 'capability-save', label: 'Save', fields: [{ id: 'enabled', label: 'Use', kind: 'toggle' }] } },
    { ...skillRemove, action: { ...skillRemove.action, confirmation: { title: 'Delete Skill' } } },
  ], revision);
  await render();
  h.read.mockResolvedValueOnce(preview('v1'));
  await act(async () => h.view.onEditor(learnedId));
  await act(async () => h.view.onConfirm(removePanel()));
  h.read.mockResolvedValue(preview('v2'));
  await act(async () => h.view.onSubmit(h.view.confirmation, true));
  expect(sentActions()).toEqual([]); expect(h.view.conflict).toBe(true);
});

it('flags a draft when the follow-up read still returns the value from before the save', async () => {
  await render();
  const finish = deferRead();
  await saveProfileName('Nova');
  await act(async () => h.view.onChange({ name: 'Nova 2' }));
  await finish(profileAt('v1', 'Cindy', 'grant-2'));
  expect(h.view.values.name).toBe('Nova 2'); expect(h.view.dirty).toBe(true); expect(h.view.conflict).toBe(true);
});
