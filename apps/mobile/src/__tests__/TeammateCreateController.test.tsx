// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  account: 1,
  nativeMenu: true,
  button: null as any,
  menu: null as any,
  kindSheet: null as any,
  sheet: null as any,
  groupSheet: null as any,
  groupCreated: vi.fn(),
  created: vi.fn(),
  invite: vi.fn(),
  alert: vi.fn(),
}));

vi.mock('react-native', () => ({ Alert: { alert: h.alert } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.account }) }));
vi.mock('@/session/CompanionSettingsRow', () => ({ CompanionSettingsRow: (props: any) => createElement('button', {
  'data-testid': props.testID, onClick: props.onPress,
}, props.label) }));
vi.mock('@/platform/chrome/NativePullDownMenu', () => ({
  usesNativePullDownMenu: () => h.nativeMenu,
  NativePullDownMenu: (props: any) => { h.menu = props; return props.children; },
}));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: (props: any) => {
  if (props.testID === 'teammates.kindChooser') h.kindSheet = props;
  return props.visible ? createElement('div', { 'data-testid': props.testID }, props.children) : null;
} }));
vi.mock('@/session/CompanionProfileSheet', () => ({ CompanionCreateSheet: (props: any) => { h.sheet = props; return null; } }));
vi.mock('@/session/useTeammateRoster', () => ({ TEAMMATE_COLLECTION_ID: 'teammates' }));
vi.mock('@/session/BotGroupCreateSheet', () => ({ BotGroupCreateSheet: (props: any) => { h.groupSheet = props; return null; } }));

import { useTeammateCreateController } from '@/session/TeammateCreateController';
import { HomePopupsDismissedContext } from '@/session/homePopupState';

function Trigger(props: { onPress(): void }) { h.button = props; return null; }
function Create(props: Parameters<typeof useTeammateCreateController>[0]) {
  const create = useTeammateCreateController(props);
  return createElement('div', null, create.renderTrigger(createElement(Trigger, { onPress: create.press })), create.sheets);
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const hosts = [{ deviceId: 'mac', deviceName: 'Mac' }, { deviceId: 'pc', deviceName: 'PC' }];
let root: Root | undefined;
let node: HTMLDivElement | undefined;

async function render(targets = hosts, groupTargets: typeof hosts = [], extra: Record<string, unknown> = {}, dismissed = false) {
  if (!root) { node = document.createElement('div'); document.body.appendChild(node); root = createRoot(node); }
  await act(async () => root!.render(createElement(HomePopupsDismissedContext.Provider, { value: dismissed }, createElement(Create, {
    targets, groupTargets, preferredDeviceId: 'pc', onCreated: h.created, onGroupCreated: h.groupCreated, ...extra,
  }))));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.account = 1; h.nativeMenu = true; h.button = null; h.menu = null; h.kindSheet = null; h.sheet = null; h.groupSheet = null;
});
afterEach(() => { act(() => root?.unmount()); root = undefined; node?.remove(); node = undefined; });

it('opens the existing teammate form with the remembered device and exposes the device choice inside it', async () => {
  await render(hosts, hosts);
  expect(h.menu.actions.map((action: any) => action.title)).toEqual(['devices.companions.createTeammate', 'groupChat.create.title']);
  await act(async () => h.menu.onAction('bot'));
  expect(h.sheet.visible).toBe(true);
  expect(h.sheet.deviceId).toBe('pc');
  expect(h.sheet.deviceOptions.map((option: any) => option.deviceId)).toEqual(['pc', 'mac']);
  await act(async () => h.sheet.onDeviceChange('mac'));
  expect(h.sheet.deviceId).toBe('mac');
});

it('opens the existing group form and changes its host through the same inline device choice', async () => {
  await render([], hosts);
  expect(h.menu.actions.map((action: any) => action.id)).toEqual(['group']);
  await act(async () => h.menu.onAction('group'));
  expect(h.groupSheet.visible).toBe(true);
  expect(h.groupSheet.host.deviceId).toBe('pc');
  expect(h.groupSheet.deviceOptions.map((option: any) => option.deviceId)).toEqual(['pc', 'mac']);
  await act(async () => h.groupSheet.onDeviceChange('mac'));
  expect(h.groupSheet.host.deviceId).toBe('mac');
});

it('omits the device choice for a single capable device', async () => {
  await render([hosts[0]!], [hosts[1]!]);
  await act(async () => h.menu.onAction('bot'));
  expect(h.sheet.deviceId).toBe('mac');
  expect(h.sheet.deviceOptions).toHaveLength(1);
  await act(async () => h.menu.onAction('group'));
  expect(h.groupSheet.host.deviceId).toBe('pc');
  expect(h.groupSheet.deviceOptions).toHaveLength(1);
});

it('keeps the open form on an offline device and preserves the online alternatives', async () => {
  let pcOnline = true;
  const isOnline = (_kind: 'bot' | 'group', host: { deviceId: string }) => host.deviceId === 'mac' || pcOnline;
  await render(hosts, hosts, { isOnline });
  await act(async () => h.menu.onAction('group'));
  pcOnline = false;
  await render([hosts[1]!], hosts, { isOnline });
  expect(h.groupSheet.host.deviceId).toBe('pc');
  expect(h.groupSheet.online).toBe(false);
  expect(h.groupSheet.deviceOptions.map((option: any) => option.deviceId)).toEqual(['pc', 'mac']);
  await act(async () => h.groupSheet.onDeviceChange('mac'));
  expect(h.groupSheet.host.deviceId).toBe('mac');
  expect(h.groupSheet.online).toBe(true);
});

it('keeps the teammate form switchable when its current device goes offline', async () => {
  let pcOnline = true;
  const isOnline = (_kind: 'bot' | 'group', host: { deviceId: string }) => host.deviceId === 'mac' || pcOnline;
  await render(hosts, [], { isOnline });
  await act(async () => h.menu.onAction('bot'));
  pcOnline = false;
  await render([hosts[0]!], [], { isOnline });
  expect(h.sheet.deviceId).toBe('pc');
  expect(h.sheet.online).toBe(false);
  expect(h.sheet.deviceOptions.map((option: any) => option.deviceId)).toEqual(['pc', 'mac']);
  await act(async () => h.sheet.onDeviceChange('mac'));
  expect(h.sheet.deviceId).toBe('mac');
  expect(h.sheet.online).toBe(true);
});

it('uses the kind sheet as the non-native fallback before opening the existing form', async () => {
  h.nativeMenu = false;
  await render();
  await act(async () => h.button.onPress());
  expect(h.kindSheet.visible).toBe(true);
  await act(async () => (node!.querySelector('[data-testid="teammates.kindChooser.bot"]') as HTMLButtonElement).click());
  await act(async () => h.kindSheet.onClosed());
  expect(h.sheet.visible).toBe(true);
  expect(h.sheet.deviceId).toBe('pc');
});

it('keeps invitation as a first-level type', async () => {
  await render([], [], { onInvite: h.invite });
  expect(h.menu.actions.map((action: any) => action.id)).toEqual(['invite']);
  await act(async () => h.menu.onAction('invite'));
  expect(h.invite).toHaveBeenCalledTimes(1);
});

it('fences old menu and form callbacks after an account replacement', async () => {
  await render();
  const oldMenu = h.menu;
  await act(async () => oldMenu.onAction('bot'));
  const oldSheet = h.sheet;
  h.account++;
  await render();
  await act(async () => { oldMenu.onAction('group'); oldSheet.onCreated({ collectionId: 'teammates', kind: 'bot', id: 'confirmed' }); oldSheet.onClosed(); });
  expect(h.created).not.toHaveBeenCalled();
});

it.each([
  ['group', () => h.groupSheet, 'old-group', h.groupCreated],
  ['bot', () => h.sheet, { collectionId: 'teammates', kind: 'bot', id: 'old-bot' }, h.created],
] as const)('does not jump to a %s created after its form was forced shut once the form is reopened and closed', async (kind, sheet, receipt, opened) => {
  await render(hosts, hosts);
  await act(async () => h.menu.onAction(kind));
  const submitting = sheet();
  await render(hosts, hosts, {}, true);
  await act(async () => sheet().onClosed());
  await act(async () => { submitting.onCreated(receipt); submitting.onClose(); });
  await render(hosts, hosts);
  await act(async () => h.menu.onAction(kind));
  await act(async () => { sheet().onClose(); sheet().onClosed(); });
  expect(opened).not.toHaveBeenCalled();
});

it('still opens the created group when its form closes normally', async () => {
  await render(hosts, hosts);
  await act(async () => h.menu.onAction('group'));
  await act(async () => { h.groupSheet.onCreated('new-group'); h.groupSheet.onClose(); });
  await act(async () => h.groupSheet.onClosed());
  expect(h.groupCreated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceId: 'pc' }), 'new-group');
});

it.each([
  ['group', () => h.groupSheet, 'fresh-group', h.groupCreated],
  ['bot', () => h.sheet, { collectionId: 'teammates', kind: 'bot', id: 'fresh-bot' }, h.created],
] as const)('ignores a delayed onClosed from an earlier %s form after a newer form opens, so the newer creation still opens', async (kind, sheet, receipt, opened) => {
  await render(hosts, hosts);
  await act(async () => h.menu.onAction(kind));
  const previousSheet = sheet();
  await render(hosts, hosts, {}, true);
  await render(hosts, hosts, {}, false);
  await act(async () => h.menu.onAction(kind));
  const currentSheet = sheet();
  await act(async () => previousSheet.onClosed());
  await act(async () => { currentSheet.onCreated(receipt); currentSheet.onClose(); });
  await act(async () => currentSheet.onClosed());
  expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceId: 'pc' }), receipt);
});

it('keeps a reopened group form visible and submittable when a stale creation invokes onCreated and onClose', async () => {
  await render(hosts, hosts);
  await act(async () => h.menu.onAction('group'));
  const staleSheet = h.groupSheet;
  await render(hosts, hosts, {}, true);
  await act(async () => h.groupSheet.onClosed());
  await render(hosts, hosts, {}, false);
  await act(async () => h.menu.onAction('group'));
  expect(h.groupSheet.visible).toBe(true);

  await act(async () => { staleSheet.onCreated('stale-group'); staleSheet.onClose(); });
  expect(h.groupSheet.visible).toBe(true);
  expect(h.groupCreated).not.toHaveBeenCalled();

  await act(async () => { h.groupSheet.onCreated('fresh-group'); h.groupSheet.onClose(); });
  expect(h.groupSheet.visible).toBe(false);
  await act(async () => h.groupSheet.onClosed());
  expect(h.groupCreated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceId: 'pc' }), 'fresh-group');
});

it('keeps a reopened group form closable when a late onClosed arrives on the latest callback while visible', async () => {
  await render(hosts, hosts);
  await act(async () => h.menu.onAction('group'));
  await render(hosts, hosts, {}, true);
  await render(hosts, hosts, {}, false);
  await act(async () => h.menu.onAction('group'));
  expect(h.groupSheet.visible).toBe(true);

  await act(async () => h.groupSheet.onClosed());
  expect(h.groupSheet.visible).toBe(true);

  await act(async () => { h.groupSheet.onCreated('fresh-group'); h.groupSheet.onClose(); });
  expect(h.groupSheet.visible).toBe(false);
  await act(async () => h.groupSheet.onClosed());
  expect(h.groupCreated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceId: 'pc' }), 'fresh-group');
});

it('navigates normally when onClose and onClosed fire synchronously in the same dismiss tick', async () => {
  await render(hosts, hosts);
  await act(async () => h.menu.onAction('group'));
  await act(async () => {
    h.groupSheet.onCreated('sync-group');
    h.groupSheet.onClose();
    h.groupSheet.onClosed();
  });
  expect(h.groupSheet.visible).toBe(false);
  expect(h.groupCreated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceId: 'pc' }), 'sync-group');
});
