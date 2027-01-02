// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const display = vi.hoisted(() => ({ screen: { width: 390, height: 844 }, window: { width: 390, height: 844 } }));
const h = vi.hoisted(() => ({ alert: vi.fn(), invoke: vi.fn(), read: vi.fn(), perform: vi.fn(), openLink: vi.fn(async () => {}), state: null as any }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' },
  t: (key: string, values?: Record<string, string>) => `${key.split('.').at(-1)}${values?.name ? `:${values.name}` : ''}` }) }));
vi.mock('react-native', () => ({
  Dimensions: { get: (kind: 'screen' | 'window') => display[kind] },
  Platform: { OS: 'android' }, StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 }, Alert: { alert: h.alert },
  View: ({ children }: any) => <div>{children}</div>,
  Pressable: ({ children, onPress, testID, disabled, accessibilityLabel }: any) => <button data-testid={testID} aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{children}</button>,
  ActivityIndicator: ({ accessibilityLabel }: any) => <span role="progressbar" aria-label={accessibilityLabel} />,
}));
vi.mock('lucide-react-native', () => ({ Search: () => null, X: () => null }));
vi.mock('@/session/CompanionSettingsRow', () => ({ CompanionSettingsRow: ({ label, onPress, disabled, busy, destructive, testID }: any) =>
  <button data-testid={testID} data-destructive={destructive ? 'true' : 'false'} data-busy={busy ? 'true' : 'false'} disabled={disabled || busy} onClick={onPress}>{label}</button> }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, style, testID }: any) => <span data-testid={testID} data-color={[style].flat(Infinity).filter(Boolean).reduce((color: string | undefined, item: any) => item.color ?? color, undefined)}>{children}</span>,
  TextInput: (p: any) => <input aria-label={p.accessibilityLabel} value={p.value} maxLength={p.maxLength} disabled={p.editable === false} onInput={e => p.onChangeText(e.currentTarget.value)} onChange={() => {}} />,
}));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: ({ action }: any) => <button disabled={!!action.disabled || !!action.busy} onClick={action.onPress}>{action.label}</button> }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }),
  useThemedStyles: (make: (colors: unknown) => unknown) => make(new Proxy({}, { get: (_target, key) => String(key) })) }));
vi.mock('@/device-link/remoteResources', async original => ({ ...await original<object>(), invokeRemoteResourceAction: (...args: unknown[]) => h.invoke(...args) }));
vi.mock('@/session/companionProfileData', async original => ({ ...await original<object>(), loadCompanionProfile: (...args: unknown[]) => h.read(...args) }));
vi.mock('@/session/ComposerNativeSection', () => ({ ComposerNativeSection: ({ title, children }: any) => <section aria-label={title}>{children}</section> }));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries(['accessibilityLabel', 'autocorrectionDisabled', 'buttonStyle', 'contentShape', 'disabled', 'font', 'foregroundStyle', 'frame', 'lineLimit', 'listRowInsets', 'textInputAutocapitalization', 'textSelection'].map(name => [name, (value: unknown) => ({ name, value })])),
  shapes: { rectangle: () => ({}) },
}));
vi.mock('@expo/ui/swift-ui', () => {
  const Container = ({ children }: any) => <div>{children}</div>;
  const mod = (props: any, name: string) => props.modifiers?.find((m: any) => m.name === name)?.value;
  return {
    HStack: Container, VStack: Container, Image: () => null, Spacer: () => null, ProgressView: () => <span>Loading</span>,
    Text: ({ children }: any) => <span>{children}</span>,
    Button: (props: any) => <button data-testid={props.testID} disabled={!!mod(props, 'disabled')} onClick={props.onPress}>{props.children}</button>,
    useNativeState: (initial: string) => {
      const state = useRef<any>(null);
      state.current ??= { value: initial, get() { return this.value; }, set(value: string) { this.value = value; } };
      return state.current;
    },
    TextField: (props: any) => <input aria-label={mod(props, 'accessibilityLabel')} defaultValue={props.text.get()} disabled={!!mod(props, 'disabled')}
      onInput={e => { props.text.value = e.currentTarget.value; props.onTextChange(e.currentTarget.value); }} />,
  };
});

import { parseCompanionProfileData } from '@/session/companionProfileData';
import { useCompanionMemory } from '@/session/useCompanionMemory';
import { CompanionMemoryPage } from '@/session/CompanionMemoryPage';
import { CompanionMemoryPage as NativeCompanionMemoryPage } from '@/session/CompanionMemoryPage.ios';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Memory = { stem: string; type: 'user' | 'feedback'; title: string; body: string; revision: number };
const kinds = { user: 'About you', feedback: 'Your preferences' };
let memories: Memory[] = [];
let grantId = 0;
const grants = new Map<string, { stem: string; operation: 'entry' | 'remove'; revision: number }>();
const ref = (id: string) => ({ collectionId: 'teammates', kind: 'bot', id });
function hostResource(id: string, query = '') {
  if (id === 'settings:bot/memory') {
    const shown = memories.filter(item => !query || item.title.includes(query) || item.body.includes(query));
    const blocks: unknown[] = [{ id: 'search', primitive: 'search', fallbackMarkdown: '', data: { query, placeholder: 'Search memories' } }];
    for (const type of ['user', 'feedback'] as const) {
      const items = shown.filter(item => item.type === type);
      if (items.length) blocks.push({ id: `memory-${type}`, primitive: 'list', title: kinds[type], fallbackMarkdown: '', data: { count: items.length,
        entries: items.map(item => ({ id: item.stem, title: item.title, subtitle: item.body, timestamp: Date.UTC(2026, 0, 2), resourceId: `settings:bot/memory/${item.stem}` })) } });
    }
    return { ref: ref(id), revision: 'list', display: { title: 'Saved Memories' }, links: [], blocks };
  }
  const memory = memories.find(item => `settings:bot/memory/${item.stem}` === id);
  if (!memory) throw new Error('[NOT_FOUND] Memory not found');
  const entry = `grant-${++grantId}`; const remove = `grant-${++grantId}`;
  grants.set(entry, { stem: memory.stem, operation: 'entry', revision: memory.revision });
  grants.set(remove, { stem: memory.stem, operation: 'remove', revision: memory.revision });
  return { ref: ref(id), revision: String(memory.revision), display: { title: memory.title, subtitle: kinds[memory.type], timestamp: Date.UTC(2026, 0, 2) }, links: [],
    actions: [{ id: entry, label: 'Edit', fields: [{ id: 'title', label: 'Title', kind: 'text', required: true }, { id: 'body', label: 'Content', kind: 'multiline', required: true }] },
      { id: remove, label: 'Delete Memory', tone: 'destructive', confirmation: { title: 'Delete this memory?', body: `Sora will no longer refer to “${memory.title}”.`, confirmLabel: 'Delete' } }],
    blocks: [{ id: 'entry', primitive: 'form', title: 'Edit', fallbackMarkdown: memory.body, data: { actionId: entry, values: { title: memory.title, body: memory.body } } },
      { id: 'remove', primitive: 'action', fallbackMarkdown: 'Delete Memory', data: { actionId: remove } }] };
}
const teammateWrites = (stem: string, body: string) => { const memory = memories.find(item => item.stem === stem)!; memory.body = body; memory.revision++; };

let root: Root; let container: HTMLDivElement;
function Harness({ platform, memoryEnabled = true }: { platform: string; memoryEnabled?: boolean }) {
  const memory = useCompanionMemory({ invoke: vi.fn() as never, openLink: h.openLink, deviceId: 'host', deviceName: 'Mac', collectionId: 'teammates',
    resourceKind: 'bot', listResourceId: 'settings:bot/memory', online: true, active: true, binding: 'account-1' });
  h.state = memory;
  const Page = platform === 'ios' ? NativeCompanionMemoryPage : CompanionMemoryPage;
  return <Page memory={memory} online botName="Sora" memoryEnabled={memoryEnabled} />;
}
const settle = () => act(async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
async function render(platform: string, memoryEnabled = true) { await act(async () => root.render(<Harness platform={platform} memoryEnabled={memoryEnabled} />)); await settle(); }
const buttons = () => [...container.querySelectorAll('button')];
const shown = (text: string) => container.textContent!.includes(text)
  || [...container.querySelectorAll('section')].some(section => section.getAttribute('aria-label')?.includes(text));
async function click(text: string) {
  const button = buttons().find(node => node.textContent === text || node.dataset.testid === text);
  if (!button) throw new Error(`Missing ${text}`);
  await act(async () => { button.click(); }); await settle();
}
async function type(label: string, value: string) {
  const field = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!field) throw new Error(`Missing ${label}`);
  await act(async () => { field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })); });
}
async function openEditor(platform: string, stem = 'user_coffee') {
  await render(platform); await click(`companionMemory.${stem}`); await click('memoryEdit');
}

beforeEach(() => {
  display.screen = display.window;
  vi.clearAllMocks(); grants.clear(); grantId = 0;
  memories = [
    { stem: 'user_coffee', type: 'user', title: 'Coffee', body: 'Black, no sugar.', revision: 1 },
    { stem: 'feedback_short', type: 'feedback', title: 'Short replies', body: 'Lead with the answer.', revision: 1 },
    { stem: 'feedback_sources', type: 'feedback', title: 'Cite sources', body: 'Link every quote.', revision: 1 },
  ];
  h.read.mockImplementation(async (_invoke: unknown, _device: string, target: { id: string }, _locale: string, options?: { query?: string }) =>
    parseCompanionProfileData(hostResource(target.id, options?.query), ref(target.id)));
  h.invoke.mockImplementation(async (_invoke: unknown, _target: unknown, request: { actionId: string; input: Record<string, string> }) => {
    const grant = grants.get(request.actionId); const memory = memories.find(item => item.stem === grant?.stem);
    if (!grant || !memory || memory.revision !== grant.revision) throw new Error('[INTERNAL] remote resource provider failed');
    grants.delete(request.actionId);
    h.perform(grant.operation, request.input);
    if (grant.operation === 'remove') memories = memories.filter(item => item !== memory);
    else { Object.assign(memory, request.input); memory.revision++; }
    return { effects: [{ kind: 'toast', message: grant.operation === 'remove' ? 'Memory deleted' : 'Memory saved' }] };
  });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

it.each(['android', 'ios'])('groups memories by kind and searches through host retrieval on %s', async platform => {
  await render(platform);
  expect(shown('About you')).toBe(true); expect(shown('Your preferences')).toBe(true);
  expect(container.textContent).toContain('Lead with the answer.');
  if (platform === 'ios') expect(container.querySelector('section[aria-label="Your preferences 2"]')).not.toBeNull();
  await type('memorySearch', 'Link');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); }); await settle();
  expect(h.read).toHaveBeenLastCalledWith(expect.anything(), 'host', ref('settings:bot/memory'), 'en', { query: 'Link' });
  expect(container.textContent).toContain('Cite sources'); expect(container.textContent).not.toContain('Coffee');
  await type('memorySearch', 'nothing matches');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); }); await settle();
  expect(container.textContent).toContain('memoryNoResults');
});

const advanceSearch = (ms = 300) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function searchWithoutMatches(platform = 'android') {
  await render(platform);
  vi.useFakeTimers();
  const input = container.querySelector<HTMLInputElement>('input[aria-label="memorySearch"]')!;
  input.focus();
  await type('memorySearch', 'nothing matches');
  await advanceSearch();
  expect(shown('memoryNoResults')).toBe(true);
  expect(document.activeElement).toBe(input);
  h.read.mockClear();
  return input;
}

it.each(['keyboard', 'clear button'])('keeps Android tablet memory search focused when clearing no results via %s', async method => {
  display.screen = { width: 1280, height: 800 };
  const input = await searchWithoutMatches();
  if (method === 'keyboard') await type('memorySearch', '');
  else await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="companionMemory.searchClear"]')!.click(); });
  await advanceSearch(299);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('');
  expect(shown('memoryEmpty')).toBe(false);
  expect(h.read).not.toHaveBeenCalled();

  await type('memorySearch', 'Link');
  await advanceSearch();
  expect(h.read).toHaveBeenCalledOnce();
  expect(h.read.mock.calls[0][4]).toEqual({ query: 'Link' });
  expect(document.activeElement).toBe(input);
  expect(shown('Cite sources')).toBe(true);
  expect(shown('Coffee')).toBe(false);
  expect(h.invoke).not.toHaveBeenCalled();
});

it('waits for the unfiltered list before declaring Android tablet memory empty', async () => {
  display.screen = { width: 600, height: 960 };
  const input = await searchWithoutMatches();
  let finish!: () => void;
  const read = h.read.getMockImplementation()!;
  h.read.mockImplementationOnce((...args) => new Promise(resolve => { finish = () => resolve(read(...args)); }));
  await type('memorySearch', '');
  await advanceSearch();
  expect(h.read.mock.calls[0][4]).toEqual({ query: '' });
  expect(shown('memoryEmpty')).toBe(false);
  expect(container.querySelector('[role="progressbar"]')).not.toBeNull();
  expect(document.activeElement).toBe(input);

  memories = [];
  await act(async () => { finish(); });
  expect(shown('memoryEmpty')).toBe(true);
  expect(container.querySelector('[role="progressbar"]')).toBeNull();
  expect(container.querySelector('input')).toBeNull();
});

it.each(['android', 'ios'])('retains the existing memory search visibility on %s phones', async platform => {
  await searchWithoutMatches(platform);
  await type('memorySearch', '');
  expect(container.querySelector('input')).toBeNull();
  await advanceSearch();
  expect(container.querySelector('input')).not.toBeNull();
  expect(shown('Coffee')).toBe(true);
});

it.each(['android', 'ios'])('never overwrites a newer teammate write and saves mine only after I choose on %s', async platform => {
  await openEditor(platform);
  await type('Content', 'Oat latte.');
  teammateWrites('user_coffee', 'Espresso, written by Sora.');
  await click(platform === 'ios' ? 'companionMemory.done' : 'memoryDone');
  expect(h.perform).not.toHaveBeenCalled();
  expect(h.state.saveState).toBe('conflict');
  expect(shown('memoryChanged:Sora')).toBe(true); expect(container.textContent).toContain('Espresso, written by Sora.');
  expect(h.state.draft.body).toBe('Oat latte.');
  await click(platform === 'ios' ? 'companionMemory.keepMine' : 'memoryKeepMine');
  expect(h.perform).toHaveBeenCalledOnce(); expect(h.perform).toHaveBeenCalledWith('entry', { body: 'Oat latte.' });
  expect(memories[0].body).toBe('Oat latte.'); expect(h.state.saveState).toBe('saved'); expect(h.state.dirty).toBe(false);
});

it.each(['android', 'ios'])('can take the teammate’s latest version instead of my draft on %s', async platform => {
  await openEditor(platform);
  await type('Content', 'Oat latte.');
  teammateWrites('user_coffee', 'Espresso, written by Sora.');
  await click(platform === 'ios' ? 'companionMemory.done' : 'memoryDone');
  await click(platform === 'ios' ? 'companionMemory.useLatest' : 'memoryUseLatest');
  expect(h.perform).not.toHaveBeenCalled();
  expect(h.state.draft.body).toBe('Espresso, written by Sora.'); expect(h.state.dirty).toBe(false);
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Content"]')!.value).toBe('Espresso, written by Sora.');
});

it.each(['android', 'ios'])('deletes only after confirmation and not over a newer teammate write on %s', async platform => {
  await render(platform); await click('companionMemory.feedback_sources');
  await click(platform === 'ios' ? 'companionMemory.delete' : 'Delete Memory');
  const [title, body, choices] = h.alert.mock.calls[0];
  expect([title, body]).toEqual(['Delete this memory?', 'Sora will no longer refer to “Cite sources”.']);
  teammateWrites('feedback_sources', 'Changed on the computer.');
  await act(async () => { choices[1].onPress(); }); await settle();
  expect(h.perform).not.toHaveBeenCalled(); expect(container.textContent).toContain('memoryChanged:Sora');
  expect(container.textContent).toContain('Changed on the computer.');
  await click(platform === 'ios' ? 'companionMemory.delete' : 'Delete Memory');
  await act(async () => { h.alert.mock.calls[1][2][1].onPress(); }); await settle();
  expect(h.perform).toHaveBeenCalledWith('remove', {});
  expect(h.state.view).toBe('list'); expect(container.textContent).not.toContain('Cite sources'); expect(container.textContent).toContain('Memory deleted');
});

it('reconciles a lost save acknowledgement by reading instead of replaying', async () => {
  await openEditor('android');
  const perform = h.invoke.getMockImplementation()!;
  h.invoke.mockImplementationOnce(async (...args: any[]) => { await perform(...args); throw new Error('request timed out'); });
  await type('Content', 'Oat latte.'); await click('memoryDone');
  expect(h.invoke).toHaveBeenCalledOnce(); expect(memories[0].body).toBe('Oat latte.');
  expect(h.state.view).toBe('detail'); expect(container.textContent).toContain('Oat latte.');
});

it('keeps the draft after an ordinary failure and steps back through edit, detail and list', async () => {
  await openEditor('android');
  h.invoke.mockRejectedValueOnce(new Error('[INTERNAL] remote resource provider failed'));
  await type('Content', 'Oat latte.'); await click('memoryDone');
  expect(h.state.saveState).toBe('error'); expect(h.state.draft.body).toBe('Oat latte.'); expect(h.state.view).toBe('edit');
  let handled = false;
  await act(async () => { handled = await h.state.back(); }); await settle();
  expect(handled).toBe(true); expect(memories[0].body).toBe('Oat latte.'); expect(h.state.view).toBe('detail');
  await act(async () => { handled = await h.state.back(); }); await settle();
  expect(handled).toBe(true); expect(h.state.view).toBe('list');
  await act(async () => { handled = await h.state.back(); });
  expect(handled).toBe(false);
});

it('asks before discarding an unsavable draft when leaving', async () => {
  await openEditor('android');
  await type('Content', '   ');
  let left: Promise<boolean> | undefined;
  await act(async () => { left = h.state.flush(); }); await settle();
  expect(h.alert).toHaveBeenCalledOnce(); expect(h.invoke).not.toHaveBeenCalled();
  await act(async () => { h.alert.mock.calls[0][2][0].onPress(); });
  await expect(left).resolves.toBe(false);
  expect(h.state.draft.body).toBe('   ');
});

it('shows a memory that disappeared as missing rather than as a failure', async () => {
  await render('android');
  memories = memories.filter(item => item.stem !== 'user_coffee');
  await click('companionMemory.user_coffee');
  expect(h.state.missing).toBe(true); expect(container.textContent).toContain('memoryMissing');
});

it('uses a spinner while a memory loads and an iOS-style search field with a clear button', async () => {
  await render('android');
  const search = container.querySelector<HTMLInputElement>('input[aria-label="memorySearch"]')!;
  expect(search.hasAttribute('maxlength')).toBe(false);
  expect(container.querySelector('[data-testid="companionMemory.searchClear"]')).toBeNull();
  await type('memorySearch', 'Link');
  const clear = container.querySelector<HTMLButtonElement>('[data-testid="companionMemory.searchClear"]')!;
  expect(clear.getAttribute('aria-label')).toBe('clearA11y');
  await act(async () => { clear.click(); }); await settle();
  expect(h.state.query).toBe('');
  let finish!: () => void;
  const read = h.read.getMockImplementation()!;
  h.read.mockImplementationOnce((...args: any[]) => new Promise(done => { finish = () => done(read(...args)); }));
  const entry = container.querySelector<HTMLButtonElement>('[data-testid="companionMemory.user_coffee"]')!;
  await act(async () => { entry.click(); });
  expect(container.querySelector('[role="progressbar"]')!.getAttribute('aria-label')).toBe('loading');
  expect(container.textContent).not.toContain('loading');
  await act(async () => finish()); await settle();
  expect(container.textContent).toContain('Black, no sugar.');
});

it('greys only the titles when memory is off and keeps title, preview and date in one row', async () => {
  await render('android', false);
  const title = container.querySelector('[data-testid="companionMemory.user_coffee.title"]')!;
  expect(title.getAttribute('data-color')).toBe('textSecondary');
  const row = container.querySelector('[data-testid="companionMemory.user_coffee"]')!;
  const preview = [...row.querySelectorAll('span')].find(node => node.textContent === 'Black, no sugar.')!;
  expect(preview.getAttribute('data-color')).toBe('textSecondary');
  expect(title.parentElement).toBe(preview.parentElement);
  expect(row.lastElementChild!.textContent).not.toBe('');
  expect(row.lastElementChild!.contains(title)).toBe(false);
  await render('android', true);
  expect(container.querySelector('[data-testid="companionMemory.user_coffee.title"]')!.getAttribute('data-color')).toBe('textPrimary');
});

it('offers Edit, Delete and Done as text rows with the delete row in the destructive colour', async () => {
  await render('android'); await click('companionMemory.user_coffee');
  const edit = container.querySelector<HTMLButtonElement>('[data-testid="companionMemory.edit"]')!;
  const remove = container.querySelector<HTMLButtonElement>('[data-testid="companionMemory.delete"]')!;
  expect(edit.textContent).toBe('memoryEdit'); expect(edit.dataset.destructive).toBe('false');
  expect(remove.textContent).toBe('Delete Memory'); expect(remove.dataset.destructive).toBe('true');
  await click('companionMemory.edit');
  const done = container.querySelector<HTMLButtonElement>('[data-testid="companionMemory.done"]')!;
  expect(done.textContent).toBe('memoryDone'); expect(done.disabled).toBe(false);
});

function holdFollowUpRead() {
  const read = h.read.getMockImplementation()!;
  let release!: () => void;
  h.read.mockImplementationOnce(read);
  h.read.mockImplementationOnce((...args: any[]) => new Promise((resolve, reject) => { release = () => { read(...args).then(resolve, reject); }; }));
  return async () => { await act(async () => release()); await settle(); };
}
async function saveWithHeldRead(platform = 'android') {
  await openEditor(platform);
  const release = holdFollowUpRead();
  await type('Content', 'Oat latte.');
  await click('companionMemory.done');
  expect(memories[0].body).toBe('Oat latte.');
  return release;
}

it.each(['android', 'ios'])('leaves the editor with the saved memory while the follow-up read is pending on %s', async platform => {
  await saveWithHeldRead(platform);
  expect(h.state.busy).toBe(false); expect(h.state.view).toBe('detail');
  expect(container.textContent).toContain('Oat latte.'); expect(container.textContent).toContain('Memory saved');
});

it.each(['back', 'flush'] as const)('settles %s once the memory is written', async leave => {
  await openEditor('android');
  holdFollowUpRead();
  await type('Content', 'Oat latte.');
  const left = vi.fn();
  await act(async () => { void h.state[leave]().then(left); }); await settle();
  expect(left).toHaveBeenCalledWith(true); expect(h.state.busy).toBe(false); expect(h.state.detail.body).toBe('Oat latte.');
});

it('saves again with a fresh action and ignores the earlier read', async () => {
  const release = await saveWithHeldRead();
  await click('memoryEdit'); await type('Content', 'Flat white.'); await click('memoryDone');
  expect(h.invoke.mock.calls.map(call => call[2].actionId)).toHaveLength(2);
  expect(new Set(h.invoke.mock.calls.map(call => call[2].actionId)).size).toBe(2);
  expect(h.state.saveState).toBe('idle'); expect(memories[0].body).toBe('Flat white.');
  teammateWrites('user_coffee', 'Late answer.');
  await release();
  expect(h.state.detail.body).toBe('Flat white.');
});

it('deletes a just-saved memory without mistaking my own save for a teammate write', async () => {
  const release = await saveWithHeldRead();
  await click('Delete Memory');
  await act(async () => { h.alert.mock.calls[0][2][1].onPress(); }); await settle();
  expect(h.perform).toHaveBeenLastCalledWith('remove', {}); expect(h.state.view).toBe('list');
  await release();
  expect(h.state.view).toBe('list'); expect(h.state.detail).toBeNull();
});

it('still refuses to delete a just-saved memory that a teammate changed', async () => {
  await saveWithHeldRead();
  await click('Delete Memory');
  teammateWrites('user_coffee', 'Espresso, written by Sora.');
  await act(async () => { h.alert.mock.calls[0][2][1].onPress(); }); await settle();
  expect(h.perform).toHaveBeenCalledOnce(); expect(h.state.changed).toBe(true);
  expect(container.textContent).toContain('Espresso, written by Sora.');
});

it('keeps a new draft when the late read returns the memory I saved', async () => {
  const release = await saveWithHeldRead();
  await click('memoryEdit'); await type('Content', 'Flat white.');
  await release();
  expect(h.state.draft.body).toBe('Flat white.'); expect(h.state.dirty).toBe(true); expect(h.state.saveState).toBe('idle');
  await click('memoryDone');
  expect(memories[0].body).toBe('Flat white.'); expect(h.state.view).toBe('detail');
});

it('keeps a new draft and never overwrites a teammate write found by the late read', async () => {
  const release = await saveWithHeldRead();
  await click('memoryEdit'); await type('Content', 'Flat white.');
  teammateWrites('user_coffee', 'Espresso, written by Sora.');
  await release();
  expect(h.state.draft.body).toBe('Flat white.');
  await click('memoryDone');
  expect(h.perform).toHaveBeenCalledOnce(); expect(memories[0].body).toBe('Espresso, written by Sora.');
  expect(h.state.saveState).toBe('conflict'); expect(h.state.draft.body).toBe('Flat white.');
});

it('ignores the earlier read after a second save whose acknowledgement was lost', async () => {
  const release = await saveWithHeldRead();
  const perform = h.invoke.getMockImplementation()!;
  h.invoke.mockImplementationOnce(async (...args: any[]) => { await perform(...args); throw new Error('request timed out'); });
  await click('memoryEdit'); await type('Content', 'Flat white.'); await click('memoryDone');
  expect(h.state.view).toBe('detail'); expect(h.state.detail.body).toBe('Flat white.');
  teammateWrites('user_coffee', 'Late answer.');
  await release();
  expect(h.state.detail.body).toBe('Flat white.');
});
