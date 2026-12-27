// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import {
  captureSideChatsCacheScope, clearSideChatsCache, putCachedSideChats,
  readSideChatPanel, removeCachedSideChatRow, updateSideChatPanel,
} from '../session/sideChatsCache';
import { useSideChatPanel, useSideChatReturn, type SideChatPanel } from '../session/useSideChatPanel';
import type { RemoteSession } from '../session/types';

const local = vi.hoisted(() => ({ generation: 1, scans: 0, sessions: [] as RemoteSession[] }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountKey: 'owner', generation: local.generation }),
  isMobileAuthOwnerCurrent: (owner: { generation: number }) => owner.generation === local.generation,
  subscribeMobileAuthOwner: () => () => {},
}));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => null,
  getSelfHostedRelayRouteGeneration: () => 1,
  subscribeSelfHostedRelayRoute: () => () => {},
}));
vi.mock('../session/mobileColdStartCache', () => ({ coldStartRelayKey: () => 'official' }));
vi.mock('../session/remoteSessionStore', () => ({ remoteSessionStore: { getSessions: () => { local.scans++; return local.sessions; } } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_: string, args: { index: number }) => 'Q' + args.index }) }));

const main = { id: 'main', status: 'active', deviceLinkDeviceId: 'phone' } as RemoteSession;
const child = { ...main, source: 'side-chat', id: 'child', parentSessionId: main.id, createdAt: new Date(1).toISOString() };
const newer = { ...child, id: 'newer', createdAt: new Date(2).toISOString() };
let root: ReturnType<typeof createRoot>;
let panel: SideChatPanel | null;
function Probe({ session, width, focused }: { session: RemoteSession; width: number; focused: boolean }) {
  panel = useSideChatPanel(true, 'phone', session, width, 390, focused);
  return null;
}
const render = (session = main, width = 800, focused = true) => act(async () => {
  root.render(<Probe session={session} width={width} focused={focused} />);
});
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  revokedDevicesStore.clearAll();
  clearSideChatsCache();
  local.sessions = [main, child, newer, { ...newer, id: 'foreign', deviceLinkDeviceId: 'other' }];
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('opens a known follow-up on rotation, remembers the chosen pane and restores a single-column view', async () => {
  await render(main, 390);
  expect(panel).toBeNull();
  await render();
  expect(panel?.selected.row.id).toBe('newer');
  expect(panel?.tabs.map(tab => tab.row.id)).toEqual(['child', 'newer']);
  await render(child);
  expect(panel?.offset).toBe(480);
  await act(async () => {
    panel?.remember(child);
    panel?.update({ width: 335, pinned: new Set(['newer']), labels: new Map([['child', 'Details']]) });
  });
  await render();
  expect(panel?.selected.label).toBe('Details');
  expect(panel?.activeWidth).toBe(335);
  expect(panel?.tabs[0].row.id).toBe('newer');
  await act(async () => panel?.update({ expanded: true }));
  expect(panel?.activeWidth).toBe(800);
  await render(child);
  expect(panel?.offset).toBe(0);
  await act(async () => panel?.update({ expanded: false }));
  expect(panel?.offset).toBe(335);
  expect(panel?.activeWidth).toBe(465);
  await render(main, 390);
  expect(panel).toBeNull();
  await render();
  expect(panel?.activeWidth).toBe(335);
});

it('remembers the active follow-up for native back without letting an unfocused route steal selection', async () => {
  await render();
  expect(panel?.selected.row.id).toBe(newer.id);
  await render(child);
  await render(newer, 800, false);
  await render();
  expect(panel?.selected.row.id).toBe(child.id);
  expect(panel?.mainActive).toBe(true);
  await render(newer);
  await render(main, 390);
  await render();
  expect(panel?.selected.row.id).toBe(newer.id);
});

it('does not scan the session catalog for every update while dragging the divider', async () => {
  await render();
  const scans = local.scans;
  for (const width of [400, 420, 440]) await act(async () => panel?.update({ width }));
  expect(panel?.activeWidth).toBe(440);
  expect(local.scans).toBe(scans);
});

it('drops a closed tab and keeps the surviving tab after refreshing the host list', async () => {
  const scope = captureSideChatsCacheScope('phone')!;
  putCachedSideChats(scope, 'phone', 'main', { rows: [child, newer], confirmedHostIds: ['child', 'newer'] });
  updateSideChatPanel(scope, 'main', { selectedId: 'newer', labels: new Map([['newer', 'Plan']]), pinned: new Set(['newer']) });
  await render();
  expect(panel?.selected.label).toBe('Plan');
  await act(async () => removeCachedSideChatRow('phone', 'main', 'newer', scope));
  expect(panel?.selected.row.id).toBe('child');
  expect(panel?.tabs).toHaveLength(1);
  expect(panel?.prefs.pinned?.size).toBe(0);
  expect(panel?.prefs.labels?.size).toBe(0);
});

it('does not recycle a closed number or renumber the remaining follow-ups', async () => {
  const scope = captureSideChatsCacheScope('phone')!;
  putCachedSideChats(scope, 'phone', 'main', { rows: [child, newer], confirmedHostIds: ['child', 'newer'] });
  await render();
  expect(panel?.tabs.map(tab => tab.label)).toEqual(['Q1', 'Q2']);
  await act(async () => removeCachedSideChatRow('phone', 'main', 'child', scope));
  expect(panel?.tabs.map(tab => tab.label)).toEqual(['Q2']);
  const next = { ...newer, id: 'next' };
  await act(async () => putCachedSideChats(scope, 'phone', 'main', {
    rows: [next, newer], confirmedHostIds: ['next', 'newer'],
  }));
  expect(panel?.tabs.map(tab => tab.label)).toEqual(['Q2', 'Q3']);
});

it('delivers one unsent quote to the ready original main composer even across a rotation', async () => {
  const onQuote = vi.fn();
  function Receiver({ deviceId, sessionId, ready }: { deviceId: string; sessionId: string; ready: boolean }) {
    useSideChatReturn(deviceId, sessionId, ready, onQuote);
    return null;
  }
  const mount = (deviceId: string, sessionId: string, ready: boolean) => act(async () => {
    root.render(<StrictMode><Receiver deviceId={deviceId} sessionId={sessionId} ready={ready} /></StrictMode>);
  });
  const scope = captureSideChatsCacheScope('phone')!;
  updateSideChatPanel(scope, 'main', { pendingQuote: { text: 'answer', sourceId: child.id, createdAt: Date.now() } });
  await mount('other', 'main', true);
  await mount('phone', 'child', true);
  await mount('phone', 'main', false);
  expect(onQuote).not.toHaveBeenCalled();
  await mount('phone', 'main', true);
  await mount('phone', 'main', false);
  await mount('phone', 'main', true);
  expect(onQuote).toHaveBeenCalledExactlyOnceWith({ text: 'answer' });
  expect(readSideChatPanel('phone', 'main')?.panel?.pendingQuote).toBeUndefined();
});

it('ignores a pending handoff after expiration, device revocation or an account switch', async () => {
  const onQuote = vi.fn();
  function Receiver() {
    useSideChatReturn('phone', 'main', true, onQuote);
    return null;
  }
  const scope = captureSideChatsCacheScope('phone')!;
  const pendingQuote = { text: 'private', sourceId: child.id, createdAt: Date.now() };
  updateSideChatPanel(scope, 'main', { pendingQuote: { ...pendingQuote, createdAt: Date.now() - 61000 } });
  await act(async () => root.render(<Receiver />));
  expect(onQuote).not.toHaveBeenCalled();
  expect(readSideChatPanel('phone', 'main')?.panel?.pendingQuote).toBeUndefined();
  act(() => root.render(null));
  updateSideChatPanel(scope, 'main', { pendingQuote });
  revokedDevicesStore.markRevoked('phone');
  revokedDevicesStore.clearRevoked('phone');
  updateSideChatPanel(scope, 'main', { pendingQuote });
  expect(readSideChatPanel('phone', 'main')).toBeNull();
  updateSideChatPanel(captureSideChatsCacheScope('phone')!, 'main', { pendingQuote });
  local.generation++;
  await act(async () => root.render(<Receiver />));
  expect(readSideChatPanel('phone', 'main')).toBeNull();
  expect(onQuote).not.toHaveBeenCalled();
});
