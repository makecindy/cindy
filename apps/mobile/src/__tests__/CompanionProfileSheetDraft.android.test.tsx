// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  account: 1, sheet: {} as any, inputs: {} as Record<string, any>, buttons: {} as Record<string, any>, pressables: {} as Record<string, any>,
  alert: vi.fn(), read: vi.fn(), openLink: vi.fn(), invoke: vi.fn(), close: vi.fn(),
}));
vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  return {
    Platform: { OS: 'android' }, StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 }, View: 'div', Alert: { alert: h.alert }, Image: 'img', ScrollView: 'div', Switch: () => null,
    ActivityIndicator: () => null,
    Pressable: (p: any) => {
      if (p.accessibilityLabel) h.pressables[p.accessibilityLabel] = p;
      if (p.testID) h.pressables[p.testID] = p;
      return el('div', null, typeof p.children === 'function' ? p.children({ pressed: false }) : p.children);
    },
  };
});
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), useIsFocused: () => true }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-id' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('lucide-react-native', () => Object.fromEntries(['AudioLines','Brain','Camera','Check','ChevronRight','Clock3','FileText','Hand','History','Info','Link2','MessageCircle','Monitor','Search','Settings2','Sparkles','UserRound'].map(key => [key, () => null])));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.account }) }));
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: () => 'Remote reason' }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, openLink: h.openLink }) }));
vi.mock('@/device-link/remoteResources', () => ({ invokeRemoteResourceAction: (...args: unknown[]) => h.invoke(...args) }));
vi.mock('@/components/AppText', () => ({ Text: 'span', TextInput: (p: any) => { h.inputs[p.accessibilityLabel] = p; return null; } }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: (p: any) => {
  h.buttons[p.action.label] = p.action;
  return createElement('button', { 'data-action': p.action.label });
} }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/platform/chrome', () => ({ NativePullDownMenu: () => null, NativeSwitch: () => null, usesNativePullDownMenu: () => false }));
vi.mock('@/session/CompanionSettingsRow', () => ({ CompanionSettingsRow: (p: any) => { if (p.testID) h.pressables[p.testID] = p; return null; } }));
vi.mock('@/session/CompanionSheet', async () => {
  const { createElement: el } = await import('react');
  return { CompanionSheet: (p: any) => { h.sheet = p; return el('div', null, p.children); } };
});
vi.mock('@/session/CompanionProfileArtifacts', () => ({ CompanionProfileArtifacts: () => null }));
vi.mock('@/session/CompanionChannelTasks', () => ({ CompanionChannelTasks: () => null }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/session/companionProfileData', async original => ({ ...await original<object>(), loadCompanionProfile: (...args: unknown[]) => h.read(...args) }));
vi.mock('@/session/CompanionChoice', () => ({ CompanionChoice: () => null }));
vi.mock('@/session/CompanionMemoryPage', () => ({ CompanionMemoryPage: () => null }));
vi.mock('@/session/useCompanionMemory', () => ({ useCompanionMemory: () => ({ busy: false, dirty: false, flush: async () => true, back: async () => false }) }));
vi.mock('@/session/CompanionPortraitPicker', async original => ({ ...await original<object>(), CompanionPortraitPicker: () => null }));
vi.mock('@/session/CompanionProfileNativeView', () => ({ CompanionProfileNativeView: () => { throw new Error('iOS view on Android'); } }));
vi.mock('@/voice-call/MobileVoiceSettingsSheet', () => ({ MobileVoiceSettingsSheet: () => null }));
vi.mock('@/session/CompanionCreateNativeView', () => ({ CompanionCreateNativeView: () => { throw new Error('iOS view on Android'); } }));
vi.mock('@/session/CompanionModelChain', () => ({ readCompanionModelChain: () => [], CompanionModelChain: () => null, CompanionModelPicker: () => null }));
import { CompanionProfileSheet } from '@/session/CompanionProfileSheet';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const resource = { ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, display: { title: 'Cindy' }, links: [], revision: 'v1' };
const profilePanel = (disabled = false) => ({ id: 'profile', values: { name: 'Cindy' },
  action: { id: 'grant', label: 'Save', disabled, fields: [{ id: 'name', label: 'Name', kind: 'text' }] } });
let root: Root | undefined;
let container: HTMLElement;
async function render(online = true, deviceId = 'host', target = resource, visible = true) {
  if (!root) { container = document.createElement('div'); root = createRoot(container); }
  await act(async () => root!.render(createElement(CompanionProfileSheet, { visible, resource: target, collectionId: 'teammates', deviceId, deviceName: 'Fixture computer', online, onClose: h.close, onOpenSearch() {} } as any)));
}
async function openProfile() {
  await act(async () => h.pressables['companionProfile.profile'].onPress());
}
function alertButton(label: string) {
  const buttons = h.alert.mock.calls.at(-1)?.[2] as { text: string; onPress?: () => void }[];
  return buttons.find(button => button.text === label)!;
}
beforeEach(() => {
  vi.clearAllMocks(); h.inputs = {}; h.buttons = {}; h.pressables = {};
  h.read.mockResolvedValue({ resource, panels: [profilePanel()] });
  h.invoke.mockResolvedValue({ effects: [] });
});
afterEach(() => { act(() => root?.unmount()); root = undefined; });

it('keeps a host-disabled action read-only like iOS', async () => {
  h.read.mockResolvedValue({ resource, panels: [profilePanel(true)] });
  await render(); await openProfile();
  expect(h.inputs.Name.editable).toBe(false);
  expect(h.sheet.trailingAction).toMatchObject({ label: 'devices.common.save', disabled: true });
});

it('asks to discard an offline draft on back instead of trapping the page', async () => {
  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Unsaved'));
  await render(false);
  await act(async () => h.sheet.onBack());
  expect(h.alert).toHaveBeenCalledOnce(); expect(h.invoke).not.toHaveBeenCalled();
  alertButton('devices.common.cancel').onPress?.();
  expect(h.inputs.Name.value).toBe('Unsaved'); expect(h.sheet.onBack).toBeDefined();
  await act(async () => h.sheet.onBack());
  await act(async () => alertButton('devices.companions.automation.discard').onPress!());
  expect(h.sheet.onBack).toBeUndefined(); expect(h.close).not.toHaveBeenCalled();
});

it('closes after discarding an offline draft, and still saves an online draft first', async () => {
  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Unsaved'));
  await render(false);
  await act(async () => h.sheet.onClose());
  await act(async () => alertButton('devices.companions.automation.discard').onPress!());
  expect(h.close).toHaveBeenCalledOnce(); expect(h.invoke).not.toHaveBeenCalled();

  h.close.mockClear(); h.alert.mockClear();
  await render(true); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Saved on close'));
  await act(async () => h.sheet.onClose());
  expect(h.alert).not.toHaveBeenCalled();
  expect(h.invoke.mock.calls[0][2].input).toEqual({ name: 'Saved on close' });
  expect(h.close).toHaveBeenCalledOnce();
});

it('keeps the acknowledged ordinary draft visible when only the confirming read fails, without a second write', async () => {
  await render();
  await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Acknowledged name'));
  let readFailed!: (reason: Error) => void;
  h.read.mockReturnValueOnce(new Promise((_resolve, reject) => { readFailed = reject; }));
  let acknowledge!: (result: unknown) => void;
  h.invoke.mockReturnValueOnce(new Promise(resolve => { acknowledge = resolve; }));
  await act(async () => h.sheet.trailingAction.onPress());

  expect(h.inputs.Name.value).toBe('Acknowledged name');
  expect(h.inputs.Name.editable).toBe(false);
  expect(h.sheet.trailingAction.busy).toBe(true);
  await act(async () => { acknowledge({ effects: [{ kind: 'toast', message: 'Saved name' }] }); });
  expect(h.inputs.Name.value).toBe('Acknowledged name');
  expect(h.inputs.Name.editable).toBe(false);
  await act(async () => { readFailed(new Error('Synthetic follow-up read unavailable')); });
  expect(h.buttons['devices.resources.retry']).toBeDefined();
  expect(h.inputs.Name.value).toBe('Acknowledged name');
  expect(h.inputs.Name.editable).toBe(false);
  expect(h.sheet.trailingAction.disabled).toBe(true);
  expect(h.invoke).toHaveBeenCalledTimes(1);

  let resolveRetry!: (value: unknown) => void;
  h.read.mockReturnValueOnce(new Promise(resolve => { resolveRetry = resolve; }));
  await act(async () => h.buttons['devices.resources.retry'].onPress());
  expect(h.inputs.Name.value).toBe('Acknowledged name');
  expect(h.inputs.Name.editable).toBe(false);
  await act(async () => { resolveRetry({ resource: { ...resource, revision: 'v2' },
    panels: [{ ...profilePanel(), values: { name: 'Saved canonical name' } }] }); });
  expect(h.inputs.Name.value).toBe('Saved canonical name');
  expect(h.inputs.Name.editable).toBe(true);
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

it('ordinary failed write keeps the draft and refresh only re-reads until a deliberate save', async () => {
  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Not yet saved'));
  h.invoke.mockRejectedValueOnce(new Error('Synthetic action did not complete'));
  await act(async () => h.sheet.trailingAction.onPress());
  expect(h.inputs.Name.value).toBe('Not yet saved');
  expect(h.inputs.Name.editable).toBe(true);
  expect(h.sheet.trailingAction.disabled).toBe(false);
  expect(h.buttons['devices.resources.retry']).toBeDefined();
  expect(h.invoke).toHaveBeenCalledTimes(1);
  const reads = h.read.mock.calls.length;
  await act(async () => h.buttons['devices.resources.retry'].onPress());
  expect(h.read).toHaveBeenCalledTimes(reads + 1);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.inputs.Name.value).toBe('Not yet saved');
});

it.each(['device', 'buddy'] as const)('a delayed ordinary write receipt for an old %s cannot update the new form', async (switchTarget) => {
  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Former device draft'));
  let settle!: (result: unknown) => void;
  h.invoke.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
  await act(async () => h.sheet.trailingAction.onPress());
  expect(h.invoke).toHaveBeenCalledTimes(1);

  const next = { ...resource, ref: { ...resource.ref, id: switchTarget === 'buddy' ? 'new-bot' : resource.ref.id }, revision: 'v2' };
  h.read.mockResolvedValue({ resource: next, panels: [{ ...profilePanel(), values: { name: 'Current buddy name' } }] });
  await render(true, switchTarget === 'device' ? 'host-b' : 'host', next);
  await openProfile();
  expect(h.inputs.Name.value).toBe('Current buddy name');
  const reads = h.read.mock.calls.length;
  await act(async () => { settle({ effects: [{ kind: 'toast', message: 'Old saved draft' }] }); });
  expect(h.inputs.Name.value).toBe('Current buddy name');
  expect(h.read).toHaveBeenCalledTimes(reads);
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

it.each(['back', 'close'] as const)('can %s after acknowledgment without writing again or leaking its preview on reopen', async (exit) => {
  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Acknowledged name'));
  h.invoke.mockResolvedValueOnce({ effects: [{ kind: 'toast', message: 'Saved name' }] });
  h.read.mockRejectedValueOnce(new Error('Synthetic follow-up read unavailable'));
  await act(async () => h.sheet.trailingAction.onPress());
  expect(h.inputs.Name.value).toBe('Acknowledged name');

  await act(async () => exit === 'back' ? h.sheet.onBack() : h.sheet.onClose());
  expect(h.alert).not.toHaveBeenCalled();
  expect(h.invoke).toHaveBeenCalledTimes(1);
  if (exit === 'back') expect(h.sheet.onBack).toBeUndefined();
  else expect(h.close).toHaveBeenCalledOnce();

  h.read.mockResolvedValue({ resource: { ...resource, revision: 'v2' },
    panels: [{ ...profilePanel(), values: { name: 'Latest on reopen' } }] });
  h.buttons = {};
  if (exit === 'close') {
    await render(true, 'host', resource, false);
    await render(true);
  }
  await openProfile();
  if (exit === 'back') {
    expect(h.inputs.Name.value).toBe('Acknowledged name');
    expect(h.inputs.Name.editable).toBe(false);
    expect(h.buttons['devices.resources.retry']).toBeDefined();
    await act(async () => h.buttons['devices.resources.retry'].onPress());
    expect(h.inputs.Name.value).toBe('Latest on reopen');
    expect(h.inputs.Name.editable).toBe(true);
  } else {
    expect(h.inputs.Name.value).toBe('Latest on reopen');
    expect(h.inputs.Name.editable).toBe(true);
    expect(container.querySelector('[data-action="devices.resources.retry"]')).toBeNull();
  }
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

const pendingProfileReceipt = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
};
const namedProfile = (name: string, revision: string) => ({
  resource: { ...resource, revision },
  panels: [{ ...profilePanel(), values: { name } }],
});

it.each(['before receipt', 'after confirming failure', 'after confirming success'] as const)(
  'a pre-receipt reconnect read does not replace an accepted Android profile (%s)', async order => {
    const ack = pendingProfileReceipt<{ effects: unknown[] }>();
    const reconnect = pendingProfileReceipt<ReturnType<typeof namedProfile>>();
    const confirming = pendingProfileReceipt<ReturnType<typeof namedProfile>>();
    h.read.mockReset().mockResolvedValueOnce(namedProfile('Original', 'v1'))
      .mockReturnValueOnce(reconnect.promise).mockReturnValueOnce(confirming.promise);
    h.invoke.mockReturnValueOnce(ack.promise);

    await render(); await openProfile();
    await act(async () => h.inputs.Name.onChangeText('Accepted during reconnect'));
    await act(async () => h.sheet.trailingAction.onPress());
    await render(false); await render(true);
    expect(h.read).toHaveBeenCalledTimes(2);

    if (order === 'before receipt') await act(async () => reconnect.resolve(namedProfile('Original', 'v1')));
    await act(async () => ack.resolve({ effects: [] }));
    expect(h.read).toHaveBeenCalledTimes(3);
    if (order === 'after confirming success') {
      await act(async () => confirming.resolve(namedProfile('Canonical after receipt', 'v2')));
      expect(h.inputs.Name.value).toBe('Canonical after receipt');
    } else {
      await act(async () => confirming.reject(new Error('Fixture confirming read failed')));
      expect(h.inputs.Name.value).toBe('Accepted during reconnect');
    }
    if (order !== 'before receipt') await act(async () => reconnect.resolve(namedProfile('Original', 'v1')));

    expect(h.inputs.Name.value).toBe(order === 'after confirming success' ? 'Canonical after receipt' : 'Accepted during reconnect');
    expect(h.inputs.Name.editable).toBe(order === 'after confirming success');
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.read).toHaveBeenCalledTimes(3);
  },
);

it('a later post-receipt read may replace an older confirming read without replaying the write', async () => {
  const confirming = pendingProfileReceipt<ReturnType<typeof namedProfile>>();
  const latest = pendingProfileReceipt<ReturnType<typeof namedProfile>>();
  h.read.mockReset().mockResolvedValueOnce(namedProfile('Original', 'v1'))
    .mockReturnValueOnce(confirming.promise).mockReturnValueOnce(latest.promise);
  h.invoke.mockResolvedValueOnce({ effects: [] });
  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Accepted value'));
  await act(async () => h.sheet.trailingAction.onPress());
  await render(false); await render(true);

  await act(async () => latest.resolve(namedProfile('Updated after acceptance', 'v3')));
  expect(h.inputs.Name.value).toBe('Updated after acceptance');
  await act(async () => confirming.resolve(namedProfile('Earlier accepted version', 'v2')));
  expect(h.inputs.Name.value).toBe('Updated after acceptance');
  expect(h.inputs.Name.editable).toBe(true);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.read).toHaveBeenCalledTimes(3);
});

it('a pending old acknowledgment cannot target the same Buddy after its form is hidden and opened again', async () => {
  const ack = pendingProfileReceipt<{ effects: unknown[] }>();
  h.read.mockReset().mockResolvedValueOnce(namedProfile('Previous view', 'v1')).mockResolvedValueOnce(namedProfile('Fresh view', 'v2'));
  h.invoke.mockReturnValueOnce(ack.promise);

  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Closed window draft'));
  await act(async () => h.sheet.trailingAction.onPress());
  await render(true, 'host', resource, false);
  await render(true);
  expect(h.sheet.onBack).toBeUndefined();
  await act(async () => ack.resolve({ effects: [{ kind: 'toast', message: 'Old receipt' }] }));
  expect(container.textContent).not.toContain('Old receipt');
  expect(h.read).toHaveBeenCalledTimes(2);
  await openProfile();

  expect(h.inputs.Name.value).toBe('Fresh view');
  expect(h.inputs.Name.editable).toBe(true);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain('Old receipt');
});

it.each(['canonical read succeeds', 'canonical read fails', 'write rejected'] as const)(
  'a reconnect conflict is cleared only when the same Android profile write is accepted (%s)', async outcome => {
    const ack = pendingProfileReceipt<{ effects: unknown[] }>();
    const reconnect = pendingProfileReceipt<ReturnType<typeof namedProfile>>();
    const confirming = pendingProfileReceipt<ReturnType<typeof namedProfile>>();
    h.read.mockReset().mockResolvedValueOnce(namedProfile('Original', 'v1'))
      .mockReturnValueOnce(reconnect.promise).mockReturnValueOnce(confirming.promise);
    h.invoke.mockReturnValueOnce(ack.promise);

    await render(); await openProfile();
    await act(async () => h.inputs.Name.onChangeText('Submitted name'));
    await act(async () => h.sheet.trailingAction.onPress());
    await render(false); await render(true);
    await act(async () => reconnect.resolve(namedProfile('Intervening host name', 'v2')));

    const discard = () => container.querySelector('[data-action="devices.companionProfile.discardAndReload"]');
    const retry = () => container.querySelector('[data-action="devices.resources.retry"]');
    expect(discard()).not.toBeNull();
    expect(h.buttons['devices.companionProfile.discardAndReload'].disabled).toBe(true);
    if (outcome === 'write rejected') {
      await act(async () => ack.reject(new Error('Fixture write rejected')));
      expect(discard()).not.toBeNull();
      expect(h.inputs.Name.value).toBe('Submitted name');
      expect(h.buttons['devices.companionProfile.discardAndReload'].disabled).toBe(false);
      await act(async () => h.buttons['devices.companionProfile.discardAndReload'].onPress());
      await act(async () => alertButton('devices.companions.automation.discard').onPress!());
      expect(discard()).toBeNull();
      expect(h.inputs.Name.value).toBe('Intervening host name');
      expect(h.read).toHaveBeenCalledTimes(2);
    } else {
      await act(async () => ack.resolve({ effects: [] }));
      if (outcome === 'canonical read succeeds') {
        await act(async () => confirming.resolve(namedProfile('Canonical saved name', 'v3')));
        expect(h.inputs.Name.value).toBe('Canonical saved name');
        expect(retry()).toBeNull();
      } else {
        await act(async () => confirming.reject(new Error('Fixture confirming read unavailable')));
        expect(h.inputs.Name.value).toBe('Submitted name');
        expect(h.inputs.Name.editable).toBe(false);
        expect(retry()).not.toBeNull();
      }
      expect(discard()).toBeNull();
      expect(h.read).toHaveBeenCalledTimes(3);
    }
    expect(h.invoke).toHaveBeenCalledTimes(1);
  },
);
