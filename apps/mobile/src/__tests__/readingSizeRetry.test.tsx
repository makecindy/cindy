// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReadingSizeSetting } from '@/settings/ReadingAppearanceSettings';
import { GeometryContext } from '@/platform/geometryContext';
import { ThemeProvider } from '@/theme/ThemeProvider';
import type { WindowGeometry } from '@/platform/windowGeometry';

const h=vi.hoisted(() => ({
  map: new Map<string,string>(), writes:vi.fn<(key:string,value:string)=>Promise<void>>(),
  removes:vi.fn<(key:string)=>Promise<void>>(), alert:vi.fn(),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async (key: string) => h.map.get(key) ?? null, setItem: h.writes, removeItem: h.removes },
}));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const box = (type: string) => (p: any) => {
    const st=Object.assign({}, ...[p.style].flat(Infinity).filter(Boolean));
    return createElement(type, {
      'aria-label':p.accessibilityLabel, 'aria-checked':p.accessibilityState?.checked,
      'data-testid':p.testID,'data-wrap':st.flexWrap,'data-min-width':st.minWidth,
      onClick:p.onPress,role:p.accessibilityRole,
    }, p.children);
  };
  return {
    Alert:{alert:h.alert}, Appearance:{setColorScheme:()=>{}},Dimensions:{get:()=>({width:1024,height:800})},
    Platform:{OS:'android',select:(s:any)=>s.android??s.default},Pressable:box('button'),View:box('div'),Text:box('span'),TextInput:box('input'),
    StyleSheet:{create:(s:any)=>s},useColorScheme:()=> 'light',
  };
});
vi.mock('@/components/MobilePrimitives', () => ({ StatusDot: () => null }));
vi.mock('@/session/SettingsGroupRows', () => ({ SettingsSwitchRow: () => null, useSettingsRowStyles: () => ({}) }));
vi.mock('react-i18next', () => {
  const t=(key:string)=>key;
  return { useTranslation:()=>({i18n:{language:'fr-FR'},t}) };
});
const key='cindy.mobile.reading-scale.v1';
const radio=(node: HTMLElement, step:string)=>node.querySelector<HTMLButtonElement>(`[data-testid="settings.appearance.readingScale.${step}"]`)!;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  h.map.clear();h.writes.mockReset();h.removes.mockReset();h.alert.mockReset();
  h.writes.mockImplementation(async (key,value)=>{h.map.set(key,value);});
  h.removes.mockImplementation(async (key)=>{h.map.delete(key);});
});
afterEach(() => vi.restoreAllMocks());
async function setup() {
  const host=document.createElement('div'); document.body.append(host);
  const root=createRoot(host);
  const geometry=(width:number,height:number):WindowGeometry=>({
    width,height,regularWidth:width>=600,regularHeight:height>=600,
    insets:{top:0,right:0,bottom:0,left:0},barEdge:'none',regions:[],reservedRegionsSupported:false,
  });
  const draw=(width:number,height:number)=>act(async()=>root.render(
    <GeometryContext.Provider value={geometry(width,height)}><ThemeProvider><ReadingSizeSetting /></ThemeProvider></GeometryContext.Provider>
  ));
  const tearDown=async()=>{await act(async()=>root.unmount());host.remove();};
  await draw(1024,700);
  const xl=radio(host,'xl');
  xl.focus();
  await draw(248,320);
  expect(xl).toBe(radio(host,'xl'));
  expect(document.activeElement).toBe(xl);
  expect(xl.getAttribute('aria-checked')).toBe('false');
  return {host,xl,draw,tearDown};
}
it('commits the chosen radio selection exactly once and ignores an already saved selection after pane shrink',async()=>{
  const page=await setup();
  try {
    await act(async()=>page.xl.click());
    expect(h.writes).toHaveBeenCalledExactlyOnceWith(key,'xl');
    expect(h.map.get(key)).toBe('xl');
    expect(page.xl.getAttribute('aria-checked')).toBe('true');
    expect(page.xl.textContent).toBe(new Intl.NumberFormat('fr-FR',{style:'percent'}).format(1.25));
    await act(async()=>page.xl.click());
    expect(h.writes).toHaveBeenCalledTimes(1);
    expect(h.alert).not.toHaveBeenCalled();
    await page.draw(1024,700);
    expect(document.activeElement).toBe(page.xl);
  } finally { await page.tearDown(); }
});

type AlertAction = { text: string; style?: 'cancel'; onPress?: () => void };
function alertAction(text: string) {
  const buttons = h.alert.mock.calls.at(-1)?.[2] as AlertAction[] | undefined;
  const action = buttons?.find(button => button.text === text);
  expect(action?.onPress).toBeTypeOf('function');
  return action!.onPress!;
}
const retry = () => alertAction('session.screen.retry');

it('retries the same checked option only after an explicit save-failure action in the short panel', async () => {
  const page = await setup();
  try {
    h.writes.mockRejectedValueOnce(new Error('synthetic storage refusal'));
    await act(async () => page.xl.click());
    expect(page.xl.getAttribute('aria-checked')).toBe('true');
    expect(h.writes).toHaveBeenCalledExactlyOnceWith(key, 'xl');
    expect(h.map.get(key)).toBeUndefined();
    expect(h.alert).toHaveBeenCalledExactlyOnceWith('settings.appearance.readingScale.title',
      'settings.appearance.readingScale.saveFailed', expect.arrayContaining([
        expect.objectContaining({text: 'shared.cancel', style: 'cancel'}),
        expect.objectContaining({text: 'session.screen.retry', onPress: expect.any(Function)}),
      ]));
    const press = retry();
    await act(async () => { press(); press(); });
    expect(h.writes.mock.calls).toEqual([[key, 'xl'], [key, 'xl']]);
    expect(h.map.get(key)).toBe('xl');
    await act(async () => { press(); page.xl.click(); });
    expect(h.writes).toHaveBeenCalledTimes(2);
  } finally { await page.tearDown(); }
});

it('requires a new explicit retry after a second failure, with no automatic writes', async () => {
  const page = await setup();
  try {
    h.writes.mockRejectedValueOnce(new Error('first refusal')).mockRejectedValueOnce(new Error('second refusal'));
    await act(async () => page.xl.click());
    const first = retry();
    await act(async () => first());
    expect(h.writes).toHaveBeenCalledTimes(2);
    expect(h.alert).toHaveBeenCalledTimes(2);
    const second = retry();
    await act(async () => first());
    expect(h.writes).toHaveBeenCalledTimes(2);
    expect(h.map.get(key)).toBeUndefined();
    await act(async () => second());
    expect(h.writes.mock.calls).toEqual([[key, 'xl'], [key, 'xl'], [key, 'xl']]);
    expect(h.map.get(key)).toBe('xl');
    expect(h.alert).toHaveBeenCalledTimes(2);
  } finally { await page.tearDown(); }
});

it('ignores the old alert after a newer size becomes active and persisted', async () => {
  const page = await setup();
  try {
    h.writes.mockRejectedValueOnce(new Error('synthetic storage refusal'));
    await act(async () => page.xl.click());
    const old = retry();
    await act(async () => radio(page.host, 'lg').click());
    await act(async () => old());
    expect(h.writes.mock.calls).toEqual([[key, 'xl'], [key, 'lg']]);
    expect(h.map.get(key)).toBe('lg');
    expect(radio(page.host,'lg').getAttribute('aria-checked')).toBe('true');
  } finally { await page.tearDown(); }
});

it('disables the old retry after Cancel, and after the settings component unmounts', async () => {
  const page = await setup();
  h.writes.mockRejectedValueOnce(new Error('on failed selection')).mockRejectedValueOnce(new Error('on second selection'));
  let closedRetry!: () => void;
  try {
    await act(async () => page.xl.click());
    const dismissedRetry = retry();
    await act(async () => alertAction('shared.cancel')());
    await act(async () => dismissedRetry());
    expect(h.writes).toHaveBeenCalledTimes(1);
    await act(async () => radio(page.host, 'lg').click());
    expect(h.writes).toHaveBeenCalledTimes(2);
    closedRetry = retry();
  } finally { await page.tearDown(); }
  const reopened = await setup();
  try {
    await act(async () => closedRetry());
    expect(h.writes.mock.calls).toEqual([[key, 'xl'], [key, 'lg']]);
    expect(h.map.get(key)).toBeUndefined();
  } finally { await reopened.tearDown(); }
});

it('does not show a failure for an in-flight write after a newer option is selected', async () => {
  const page = await setup();
  let reject!: (err: Error) => void;
  const deferred = new Promise<void>((_resolve,fail) => { reject = fail; });
  h.writes.mockReturnValueOnce(deferred);
  try {
    await act(async () => page.xl.click());
    expect(h.writes).toHaveBeenCalledExactlyOnceWith(key, 'xl');
    await act(async () => radio(page.host, 'lg').click());
    expect(radio(page.host,'lg').getAttribute('aria-checked')).toBe('true');
    await act(async () => reject(new Error('obsolete refusal')));
    expect(h.writes.mock.calls).toEqual([[key, 'xl'], [key, 'lg']]);
    expect(h.map.get(key)).toBe('lg');
    expect(h.alert).not.toHaveBeenCalled();
  } finally { await page.tearDown(); }
});

it('does not open an alert for an in-flight write that fails after leaving Appearance', async () => {
  const page = await setup();
  let reject!: (err: Error) => void;
  h.writes.mockReturnValueOnce(new Promise<void>((_resolve, fail) => { reject = fail; }));
  await act(async () => page.xl.click());
  expect(h.writes).toHaveBeenCalledExactlyOnceWith(key, 'xl');
  await page.tearDown();
  await act(async () => reject(new Error('closed screen refusal')));
  expect(h.alert).not.toHaveBeenCalled();
});

it('can still persist after the fault if the user changes to another radio and then returns',async()=>{
  const page=await setup();
  try {
    h.writes.mockRejectedValueOnce(new Error('synthetic storage refusal'));
    await act(async()=>page.xl.click());
    expect(h.map.get(key)).toBeUndefined();
    await act(async()=>radio(page.host,'lg').click());
    expect(h.map.get(key)).toBe('lg');
    await act(async()=>page.xl.click());
    expect(h.map.get(key)).toBe('xl');
    expect(h.writes.mock.calls).toEqual([[key,'xl'],[key,'lg'],[key,'xl']]);
  } finally { await page.tearDown(); }
});

it('reads the previous persisted size upon restarting ThemeProvider after the failure',async()=>{
  h.map.set(key,'lg');
  const first=await setup();
  try {
    expect(radio(first.host,'lg').getAttribute('aria-checked')).toBe('true');
    h.writes.mockRejectedValueOnce(new Error('synthetic storage refusal'));
    await act(async()=>first.xl.click());
    expect(first.xl.getAttribute('aria-checked')).toBe('true');
    expect(h.map.get(key)).toBe('lg');
  } finally { await first.tearDown(); }
  const reopened=await setup();
  try {
    expect(reopened.xl.getAttribute('aria-checked')).toBe('false');
    expect(radio(reopened.host,'lg').getAttribute('aria-checked')).toBe('true');
    expect(h.writes).toHaveBeenCalledTimes(1);
  } finally { await reopened.tearDown(); }
});
