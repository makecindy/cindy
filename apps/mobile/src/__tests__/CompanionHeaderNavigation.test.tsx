// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { act, createElement, Fragment, useMemo, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useHostManagedSession } from '@/session/hostManagedSession';
import type { RemoteResource } from '@cindy/device-link';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';

const h = vi.hoisted(() => ({
  desktopTopics: [] as string[],
  topicState: {} as Record<string, Record<string, unknown>>,
  sheetClosed: undefined as (() => void) | undefined,
  glance: {} as any, profile: {} as any, push: vi.fn(), dismiss: vi.fn(), returnHome: vi.fn(), screenOptions: [] as Array<Record<string, unknown>>,
  auth: { accountGeneration: 1, user: null },
  cloud: { supported: false, actors: [] as Array<{ kind: string; externalId: string; homeDeviceId: string | null }> },
  homeSheet: {} as any, barEdge: 'none',
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ barEdge: h.barEdge, width: 662, height: 942, insets: { top: 72, bottom: 0, left: 0, right: 0 } }) }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useWindowDimensions: () => ({ width: 662, height: 942 }),
  Keyboard: { dismiss: h.dismiss },
  View: ({ children, testID }: any) => createElement('div', { 'data-testid': testID }, children),
  Pressable: ({ children, onPress, testID, disabled }: any) => createElement('button', { onClick: onPress, disabled, 'data-testid': testID },
    typeof children === 'function' ? children({ pressed: false }) : children),
  StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 72, bottom: 0, left: 0, right: 0 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s, i18n: { language: 'en' } }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/components/AppText', () => ({ Text: ({ children, testID }: any) => createElement('span', { 'data-testid': testID }, children) }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: ({ online }: { online: boolean }) =>
  createElement('div', { 'data-testid': 'companion.avatar', 'data-online': String(online) }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }), useThemedStyles: (fn: any) => fn(tokens.lightColors) };
});
vi.mock('lucide-react-native', () => ({ ChevronLeft: () => null, Settings2: () => null, LayoutGrid: () => null, MessagesSquare: () => null }));
vi.mock('@/session/SessionSidebarToggle', () => ({ SessionSidebarToggle: () => null }));
vi.mock('@/session/HomeHeaderGlassButton', () => ({ HomeHeaderGlassButton: ({ onPress, testID, children, disabled }: any) =>
  createElement('button', { onClick: onPress, disabled, 'data-testid': testID }, children) }));
vi.mock('@/session/CompanionListRow', () => ({ CompanionTime: ({ iso }: { iso: string }) => createElement('time', null, iso) }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: ({ active }: any) => active ? createElement('i', { 'data-testid': 'ring' }) : null }));
vi.mock('@/session/useRemoteCompanionQuery', () => ({ useRemoteCompanionQuery: (_device: string, channel: string, args: string[], options?: { refreshKey?: number | string }) => {
  const topic = (id: string, rootSessionId: string) => ({ id, role: 'thread', status: 'active',
    threadRoot: { rootSessionId, rootClientId: 'same-message' }, ...h.topicState[id] });
  const sessions = useMemo(() => args[0] === 'bot' ? [topic('trip', 'previous'), topic('current', 's1'), ...h.desktopTopics.map(id => topic(id, 's1')),
    { ...topic('archived', 'previous'), status: 'archived' }] : [topic('unrelated', 's1')], [_device, args[0], options?.refreshKey]);
  return { online: true, value: channel === 'local-db:bots:get'
    ? { dmThreadsSupported: true, canonicalSessionId: 's1', sessions }
    : { id: args[0], source: 'bot', status: 'active', title: args[0] } };
} }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: { upsertDeviceSession: vi.fn() } }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children, visible, onClosed }: any) => {
  h.sheetClosed = onClosed;
  return visible ? children : null;
} }));
vi.mock('@/session/TopicRenameMenu', () => ({ TopicRenameMenu: ({ session, children }: any) => children({ title: session?.title?.trim() }) }));
vi.mock('@/session/CompanionGlanceSheet', () => ({ CompanionGlanceSheet: (props: unknown) => { h.glance = props; return null; } }));
vi.mock('expo-router', () => ({ useIsFocused: () => true, useRouter: () => ({ push: h.push }), Stack: {
  Screen: ({ options }: any) => { h.screenOptions.push(options); return typeof options.headerTitle === 'function'
    ? createElement('div', { 'data-testid': 'native-title' }, options.headerTitle()) : null; },
  Toolbar: Object.assign(({ children, placement }: any) => createElement('div', { 'data-toolbar': placement }, children), {
    View: ({ children }: any) => children,
    Button: ({ onPress, accessibilityLabel, disabled }: any) => createElement('button', { onClick: onPress, disabled, 'aria-label': accessibilityLabel }, accessibilityLabel),
  }),
} }));
vi.mock('@/session/CompanionProfileSheet', () => ({ CompanionProfileSheet: (props: unknown) => { h.profile = props; return null; } }));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({ returnHome: h.returnHome }) }));
vi.mock('@/chat/useCloudCompanion', () => ({ useCloudCompanionHome: () => h.cloud }));
vi.mock('@/session/CloudHomeSwitchSheet', () => ({ CloudHomeSwitchSheet: (props: unknown) => { h.homeSheet = props; return null; } }));
import { CompanionHeader } from '@/session/CompanionHeader';
import { stackGestureOptions } from '@/platform/stackScreenOptions';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root; let host: HTMLDivElement;
const resource = { ref: { kind: 'bot', collectionId: 'bots', id: 'bot' }, display: { title: 'Cindy' } } as RemoteResource;
const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
beforeEach(() => {
  h.desktopTopics = []; h.topicState = {};
  h.barEdge = 'none'; vi.clearAllMocks(); h.auth.accountGeneration = 1; h.profile = {}; h.glance = {}; h.screenOptions = [];
  h.cloud = { supported: false, actors: [] }; h.homeSheet = {};
  host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

it('hosts the companion identity and actions in the system bar while keeping their behavior', async () => {
  const onBack = vi.fn();
  await act(async () => root.render(<CompanionHeader nativeHeader sessionId="s1"
    resource={resource} deviceId="pc" deviceName="PC" online onBack={onBack} onSearch={() => {}} />));
  expect(host.querySelector('[data-toolbar="left"]')?.textContent).toContain('Cindy');
  expect(host.querySelector('[data-testid="companion.header"]')).toBeNull();
  await act(async () => button('companion.identity').click());
  expect(h.glance.visible).toBe(true);
  await act(async () => h.glance.onClose());
  await act(async () => button('companion.glance.open').click());
  expect(h.glance.visible).toBe(true);
  expect(h.profile.visible).toBe(false);
  await act(async () => button('companion.settings').click());
  expect(h.profile.visible).toBe(true);
  await act(async () => button('companion.back').click());
  expect(onBack).toHaveBeenCalledOnce();
});

it('refreshes topic membership when reopening the index in the same focused chat', async () => {
  await act(async () => root.render(<CompanionHeader topicsEnabled sessionId="s1" resource={resource}
    deviceId="pc" deviceName="PC" online onBack={() => {}} onSearch={() => {}} />));
  await act(async () => button('companion.threadsButton').click());
  await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === 'trip')!.click());
  h.desktopTopics.push('created-on-desktop');
  await act(async () => button('companion.threadsButton').click());
  expect([...host.querySelectorAll('button')].map(row => row.textContent)).toContain('created-on-desktop');
});

const topicHeader = (display: Record<string, unknown> = {}) => act(async () => root.render(<CompanionHeader topicsEnabled sessionId="s1"
  resource={{ ...resource, display: { ...resource.display, ...display } }} deviceId="pc" deviceName="PC" online onBack={() => {}} onSearch={() => {}} />));
const badge = () => host.querySelector('[data-testid="companion.threadsUnread"]')?.textContent;
const topicRows = () => [...host.querySelectorAll('[data-testid^="companion.topic."]')].map(row => row.getAttribute('data-testid')!.slice('companion.topic.'.length));

it('keeps today’s topic button and rows while the computer sends no topic state', async () => {
  await topicHeader();
  expect(badge()).toBeUndefined();
  await act(async () => button('companion.threadsButton').click());
  expect(topicRows()).toEqual(['trip', 'current']);
  expect(button('companion.topic.trip').textContent).toBe('trip');
});

it.each([[2, 1, '3'], [0, 0, undefined], [100, 33, '99+'], [-1, 2, '2']])('shows the topic list’s own unread total on the button (%s + %s)', async (trip, current, shown) => {
  h.topicState = { trip: { unreadCount: trip }, current: { unreadCount: current }, archived: { unreadCount: 5 } };
  await topicHeader();
  expect(badge()).toBe(shown);
});

it('puts unread topics first, then the latest, with count and last sentence', async () => {
  h.desktopTopics.push('newest');
  h.topicState = {
    trip: { unreadCount: 0, lastMessagePreview: 'Booked', lastMessageAt: Date.parse('2026-01-02T00:00:00Z') },
    current: { unreadCount: 120, lastMessagePreview: '**Draft** two', lastMessageAt: Date.parse('2026-01-01T00:00:00Z') },
    newest: { unreadCount: 0, lastMessagePreview: null, lastMessageAt: Date.parse('2026-01-03T00:00:00Z') },
  };
  await topicHeader();
  await act(async () => button('companion.threadsButton').click());
  expect(topicRows()).toEqual(['current', 'newest', 'trip']);
  expect(button('companion.topic.current').textContent).toContain('99+');
  expect(button('companion.topic.current').textContent).toContain('Draft two');
  expect(button('companion.topic.trip').textContent).toContain('Booked');
  expect(button('companion.topic.trip').querySelector('[data-testid="companion.topicUnread"]')).toBeNull();
});

it('updates the open topic list and button when the teammate changes', async () => {
  h.topicState = { trip: { unreadCount: 0, lastMessageAt: 1 }, current: { unreadCount: 0, lastMessageAt: 2 } };
  await topicHeader({ topicUnreadCount: 0, topicTimestamp: 2 });
  await act(async () => button('companion.threadsButton').click());
  expect(topicRows()).toEqual(['current', 'trip']);
  h.topicState = { trip: { unreadCount: 1, lastMessageAt: 3 }, current: { unreadCount: 0, lastMessageAt: 2 } };
  await topicHeader({ topicUnreadCount: 1, topicTimestamp: 3 });
  expect(topicRows()).toEqual(['trip', 'current']);
  expect(badge()).toBe('1');
});

it.each(['resume', 'device', 'companion', 'account'])('selects a historical topic across main chats and fences dismissal (%s)', async change => {
  const chat = (deviceId: string, botId: string) => <CompanionHeader topicsEnabled sessionId="s1"
    resource={{ ...resource, ref: { ...resource.ref, id: botId } }} deviceId={deviceId} deviceName="PC"
    online onBack={() => {}} onSearch={() => {}} />;
  await act(async () => root.render(chat('pc', 'bot')));
  await act(async () => button('companion.threadsButton').click());
  const rows = [...host.querySelectorAll('button')];
  expect(rows.some(row => row.textContent === 'current')).toBe(true);
  expect(rows.some(row => row.textContent === 'unrelated')).toBe(false);
  expect(rows.some(row => row.textContent === 'archived')).toBe(false);
  await act(async () => rows.find(row => row.textContent === 'trip')!.click());
  expect(h.push).not.toHaveBeenCalled();
  const delayed = h.sheetClosed!;
  if (change === 'account') h.auth.accountGeneration++;
  if (change !== 'resume') await act(async () => root.render(chat(change === 'device' ? 'other-pc' : 'pc',
    change === 'companion' ? 'other-bot' : 'bot')));
  await act(async () => delayed());
  if (change !== 'resume') expect(h.push).not.toHaveBeenCalled();
  else expect(h.push).toHaveBeenCalledWith({ pathname: '/sessions/[sessionId]', params: {
    sessionId: 'trip', deviceId: 'pc', deviceName: 'PC', resourceId: 'bot', resourceKind: 'bot',
    resourceCollectionId: 'teammates', resourceThreadRootSessionId: 'previous', resourceThreadRootClientId: 'same-message',
  } });
});

it('goes back from the chat instead of opening a drawer, opens 近况 from the avatar and the profile from settings', async () => {
  const onBack = vi.fn(), onSearch = vi.fn();
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="PC" online onBack={onBack} onSearch={onSearch} />));
  await act(async () => button('companion.back').click());
  expect(h.dismiss).toHaveBeenCalledOnce();
  expect(onBack).toHaveBeenCalledOnce();
  await act(async () => button('companion.identity').click());
  expect(h.glance).toMatchObject({ visible: true, botId: 'bot', deviceId: 'pc', sessionId: 's1' });
  expect(h.profile.visible).toBe(false);
  await act(async () => h.glance.onClose());
  await act(async () => button('companion.glance.open').click());
  expect(h.glance).toMatchObject({ visible: true, botId: 'bot', deviceId: 'pc', sessionId: 's1' });
  expect(h.profile.visible).toBe(false);
  await act(async () => h.glance.onClose());
  await act(async () => button('companion.settings').click());
  expect(h.profile.visible).toBe(true);
  await act(async () => h.profile.onOpenSearch());
  expect(onSearch).not.toHaveBeenCalled();
  await act(async () => h.profile.onClosed());
  expect(onSearch).toHaveBeenCalledOnce();
});

it('shows the computer and whether it is online, and breathes while the companion works', async () => {
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="Office iMac" online={false} working onBack={() => {}} onSearch={() => {}} />));
  expect(host.textContent).toContain('devices.resources.hostOffline · Office iMac');
  expect(host.querySelector('[data-testid="ring"]')).not.toBeNull();
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="Office iMac" online onBack={() => {}} onSearch={() => {}} />));
  expect(host.textContent).toContain('Office iMac');
  expect(host.textContent).not.toContain('devices.resources.hostOffline');
  expect(host.querySelector('[data-testid="ring"]')).toBeNull();
});

it('allows profile inspection from the header', async () => {
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="PC" online onBack={() => {}} onSearch={() => {}} />));
  expect(button('companion.settings').disabled).toBe(false);
  expect(button('companion.identity').disabled).toBe(false);
  await act(async () => button('companion.settings').click());
  expect(h.profile.visible).toBe(true);
  await act(async () => button('companion.identity').click());
  expect(h.glance.visible).toBe(true);
});

it('keeps the header optimistic while the avatar waits for a usable connection', async () => {
  for (const avatarOnline of [false, true]) {
    await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="PC" online avatarOnline={avatarOnline} onBack={() => {}} onSearch={() => {}} />));
    expect(host.querySelector('[data-testid="companion.avatar"]')?.getAttribute('data-online')).toBe(String(avatarOnline));
    expect(host.textContent).not.toContain('devices.resources.hostOffline');
  }
});

const source = ts.createSourceFile('screen.tsx', readFileSync(
  resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const page = source.statements.find((n): n is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(n) && n.name?.text === 'SessionScreenContent')!;
const statements = page.body!.statements;
const declaration = (name: string) => statements.findIndex(n => ts.isVariableStatement(n)
  && n.declarationList.declarations.some(d => d.name.getText(source) === name));
const stateStart = declaration('companionChat');
const stateEnd = declaration('lastAckKeyRef');
if (stateStart < 0 || stateEnd <= stateStart) throw new Error('Missing companion page state');
const header = statements[declaration('headerNode')];
const printer = ts.createPrinter();
function relevantJsx(node: ts.Node): string {
  const result = ts.transform(node, [context => root => {
    const visit: ts.Visitor = child => {
      if (ts.isJsxSelfClosingElement(child) && child.tagName.getText(source) === 'Stack.Screen') {
        return ts.factory.createJsxSelfClosingElement(ts.factory.createIdentifier('StackScreen'), undefined, child.attributes);
      }
      if (ts.isJsxSelfClosingElement(child) && child.tagName.getText(source) === 'SessionHeaderBar') {
        return ts.factory.createJsxSelfClosingElement(ts.factory.createIdentifier('span'), undefined, ts.factory.createJsxAttributes([]));
      }
      return ts.visitEachChild(child, visit, context);
    };
    return ts.visitNode(root, visit) as typeof root;
  }]);
  const text = printer.printNode(ts.EmitHint.Unspecified, result.transformed[0], source);
  result.dispose(); return text;
}
const moduleConstant = (name: string) => source.statements.find(n => ts.isVariableStatement(n)
  && n.declarationList.declarations.some(d => d.name.getText(source) === name))!.getText(source);
const compiled = ts.transpileModule(`${moduleConstant('COMPANION_NATIVE_HEADER_OPTIONS')}
function PageHost({ bindings }) {
  const { auth, deviceId, sessionId, companionResource, companionEntry, shareSelectionActive, setSearchOpen, deferredGoBackToHome, companionWorkingLabel, sidebarToggle } = bindings;
  const companionThreadOptions = { enabled: true };
  const currentSession = bindings.currentSession ?? null;
  const t = (key) => key, companionPortrait = () => null, companionName = 'Cindy';
  const isSideChatSheet = false;
  const adaptiveWindow = { barEdge: bindings.barEdge ?? 'none' };
  const horizontalSystemHeader = bindings.nativeHeader ?? false;
  const companionSettingsRequest = bindings.companionSettingsRequest;
  const deviceName = 'PC', setCompanionTopicsCovering = undefined, remoteUnavailableReason = null, companionOnline = true, companionAvatarOnline = true, sessionListDrawerOverlayMounted = false, stackGestureEnabled = true;
  ${statements.slice(stateStart, stateEnd).map(n => n.getText(source)).join('\n')}
  ${statements[declaration('companionHeaderShown')].getText(source)}
  ${relevantJsx(header)}
  return <div data-testid="page-route">{headerNode}</div>;
}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
function StackScreen({ options }: { options: Record<string, unknown> }) { h.screenOptions.push(options); return null; }
const PageHost = new Function('React', 'useState', 'useHostManagedSession', 'CompanionHeader', 'StackScreen', 'stackGestureOptions', 'ChatIdentityHeader', 'projectDraftSessionTitle',
  `${compiled}; return PageHost;`)({ createElement, Fragment }, useState, useHostManagedSession, CompanionHeader, StackScreen, stackGestureOptions,
  ({ title }: { title: string }) => <h1>{title}</h1>, projectDraftSessionTitle);
const pageBindings = () => ({ auth: h.auth, deviceId: 'pc', sessionId: 'session-a', shareSelectionActive: false, nativeHeader: false,
  companionEntry: { ready: true } as { ready: boolean; threadRootSessionId?: string },
  currentSession: null as { title: string; titleSource?: 'default' | 'auto' | 'user' | null } | null,
  companionResource: { ref: { kind: 'bot', collectionId: 'bots', id: 'bot-a' }, display: { title: 'Cindy' } } as RemoteResource | null,
  setSearchOpen: vi.fn(), deferredGoBackToHome: vi.fn(), companionWorkingLabel: null as string | null });
const showPage = (bindings: ReturnType<typeof pageBindings>) => act(async () => { root.render(<PageHost bindings={bindings} />); });

it('titles an opened topic with its current name', async () => {
  const bindings = pageBindings();
  bindings.companionEntry.threadRootSessionId = 'main';
  const title = () => host.querySelector('h1')?.textContent;
  await showPage(bindings);
  expect(title()).toBe('groupChat.thread.title');
  bindings.currentSession = { title: 'New Maker', titleSource: 'default' };
  await showPage({ ...bindings });
  expect(title()).toBe('groupChat.thread.title');
  bindings.currentSession = { title: 'New Maker', titleSource: 'user' };
  await showPage({ ...bindings });
  expect(title()).toBe('New Maker');
  bindings.currentSession = { title: 'Travel budget' };
  await showPage({ ...bindings });
  expect(title()).toBe('Travel budget');
  bindings.currentSession = { title: 'Travel plan' };
  await showPage({ ...bindings });
  expect(title()).toBe('Travel plan');
});

it.each([false, true])('keeps profile controls stable across entry validation, with Back and working breath (native=%s)', async nativeHeader => {
  const bindings = pageBindings(); bindings.nativeHeader = nativeHeader; bindings.companionEntry.ready = false;
  await showPage(bindings);
  expect(host.textContent).toContain('Cindy');
  expect(button('companion.settings').disabled).toBe(false);
  expect(button('companion.identity').disabled).toBe(false);
  await act(async () => button('companion.settings').click());
  expect(h.profile.visible).toBe(true);
  expect(h.profile.online).toBe(true);
  bindings.companionEntry.ready = true; bindings.companionWorkingLabel = 'Thinking…';
  await showPage(bindings);
  expect(button('companion.settings').disabled).toBe(false);
  expect(host.querySelector('[data-testid="ring"]')).not.toBeNull();
  bindings.companionEntry.ready = false;
  await showPage(bindings);
  expect(button('companion.settings').disabled).toBe(false);
  expect(button('companion.identity').disabled).toBe(false);
  expect(h.glance.onCheckTodos).toBeUndefined();
  await act(async () => button('companion.back').click());
  expect(bindings.deferredGoBackToHome).toHaveBeenCalledOnce();
  expect(h.screenOptions).toContainEqual(expect.objectContaining({ headerShown: nativeHeader, headerTitle: '' }));
  if (nativeHeader) expect(h.screenOptions.some(options => options.headerShown === false)).toBe(false);
});

it('shows the ordinary task header on non-companion pages and while sharing', async () => {
  const bindings = pageBindings(); bindings.companionResource = null;
  await showPage(bindings);
  expect(host.querySelector('[data-testid="companion.header"]')).toBeNull();
  bindings.companionResource = pageBindings().companionResource; bindings.shareSelectionActive = true;
  await showPage(bindings);
  expect(host.querySelector('[data-testid="companion.header"]')).toBeNull();
  expect(h.screenOptions.some((options) => options.headerShown === false)).toBe(false);
});

it('opens learning links in the existing profile sheet on the requested page', async () => {
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="PC" online onBack={() => {}} onSearch={() => {}}
    settingsRequest={{ page: 'memory', sequence: 1 }} />));
  expect(h.profile).toMatchObject({ visible: true, initialPage: 'memory' });
  await act(async () => h.profile.onClose());
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="PC" online onBack={() => {}} onSearch={() => {}}
    settingsRequest={{ page: 'capabilities', sequence: 2 }} />));
  expect(h.profile).toMatchObject({ visible: true, initialPage: 'capabilities' });
});

it('routes glance tasks to their original task on the selected computer', async () => {
  const props = { resource, deviceId: 'pc', deviceName: 'PC', online: true, sessionId: 's1', onBack: vi.fn(), onSearch: vi.fn() };
  await act(async () => root.render(<CompanionHeader {...props} />));
  await act(async () => button('companion.identity').click());
  expect(h.glance).toMatchObject({ visible: true });
  await act(async () => h.glance.onOpenTask('child-1'));
  expect(h.push).toHaveBeenLastCalledWith({ pathname: '/sessions/[sessionId]', params: { sessionId: 'child-1', deviceId: 'pc' } });
  await act(async () => h.glance.onOpenTask('child-remote', 'other-pc'));
  expect(h.push).toHaveBeenLastCalledWith({ pathname: '/sessions/[sessionId]', params: { sessionId: 'child-remote', deviceId: 'other-pc' } });
});


it('names the main computer of a cloud companion and lets the profile change it', async () => {
  h.cloud = { supported: true, actors: [{ kind: 'bot', externalId: 'bot', homeDeviceId: 'pc' }] };
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="Office iMac" online onBack={() => {}} onSearch={() => {}} />));
  expect(host.textContent).toContain('devices.cloudCompanion.runsOn');
  await act(async () => button('companion.settings').click());
  await act(async () => h.profile.onOpenHome());
  expect(h.homeSheet.visible).toBe(false);
  await act(async () => h.profile.onClosed());
  expect(h.homeSheet.visible).toBe(true);
  expect(h.homeSheet).toMatchObject({ botId: 'bot', homeDeviceId: 'pc', homeName: 'Office iMac' });
  await act(async () => h.homeSheet.onMoved({ deviceId: 'mac', name: 'Mac', online: true }));
  expect(h.returnHome).toHaveBeenCalledOnce();
  expect(h.glance.cloudHome).toBe(true);
  await act(async () => h.glance.onSwitchHome());
  expect(h.homeSheet.visible).toBe(true);
});

it('omits runsOn when a cloud companion computer name is unknown and resolves from cloud deviceNames when available', async () => {
  h.cloud = { supported: true, actors: [{ kind: 'bot', externalId: 'bot', homeDeviceId: 'pc' }] };
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="another computer" online onBack={() => {}} onSearch={() => {}} />));
  expect(host.textContent).not.toContain('devices.cloudCompanion.runsOn');
  expect(host.textContent).not.toContain('another computer');
  h.cloud = {
    supported: true,
    actors: [{ kind: 'bot', externalId: 'bot', homeDeviceId: 'pc' }],
    deviceNames: new Map([['pc', 'Company Mac Studio']]),
  } as typeof h.cloud;
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="" online onBack={() => {}} onSearch={() => {}} />));
  expect(host.textContent).toContain('devices.cloudCompanion.runsOn');
  expect(h.homeSheet.homeName).toBe('Company Mac Studio');
});

it('offers no computer change for a companion without a known main computer', async () => {
  await act(async () => root.render(<CompanionHeader sessionId="s1" resource={resource} deviceId="pc" deviceName="PC" online onBack={() => {}} onSearch={() => {}} />));
  await act(async () => button('companion.settings').click());
  expect(h.profile.onOpenHome).toBeUndefined();
});

it('moves companion Back and Settings into the system rail and restores them on unfolding', async () => {
  const back = vi.fn();
  const content = () => <CompanionHeader nativeHeader resource={resource} deviceId="pc" deviceName="PC" online
    sessionId="s1" onBack={back} onSearch={() => {}} />;
  h.barEdge = 'right';
  await act(async () => root.render(content()));
  expect(host.querySelector('[data-testid="companion.back"]')).toBeNull();
  expect(host.querySelector('[data-testid="companion.settings"]')).toBeNull();
  expect(host.querySelector('[data-testid="companion.identity"]')).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-toolbar="left"] button')!.click());
  expect(back).toHaveBeenCalledOnce();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-toolbar="right"] button')!.click());
  expect(h.profile.visible).toBe(true);
  h.barEdge = 'none';
  await act(async () => root.render(content()));
  expect(host.querySelector('[data-testid="companion.back"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="companion.settings"]')).not.toBeNull();
});
