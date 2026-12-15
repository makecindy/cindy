import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '@/session/mobileColdStartCache';
import { createSessionResume } from '@/session/mobileSessionResume';
import { accountVaultKey } from '@cindy/auth-client';

const owner = accountVaultKey('global', 'example');
const route = { deviceId: 'studio', sessionId: 'task-1' };
const entries = new Map<string, string>();
async function boot(account = owner, relay = 'official') {
  await cache.activateColdStartScope('', '');
  const resume = createSessionResume();
  cache.installColdStartStorage({
    getItem: async k => entries.get(k) ?? null,
    setItem: async (k, v) => { entries.set(k, v); },
    removeItem: async k => { entries.delete(k); }, getAllKeys: async () => [...entries.keys()],
  });
  await cache.activateColdStartScope(account, relay);
  return { cache, resume };
}
type Resume = Awaited<ReturnType<typeof boot>>['resume'];
function iconLaunch(resume: Resume) {
  for (const source of ['push', 'link', 'share'] as const) resume.resolveResumeSource(source, false);
  return resume.claimLastSession(true);
}
beforeEach(async () => {
  vi.useFakeTimers(); entries.clear();
  const { cache, resume } = await boot();
  resume.rememberFocusedSession(route.deviceId, route.sessionId);
  await cache.flushColdStartCache();
  await cache.activateColdStartScope('', '');
});
afterEach(async () => { await cache.activateColdStartScope('', ''); vi.useRealTimers(); });

const home = ts.createSourceFile('HomeSurface.tsx', readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function runHomeAction(name: string, resume: Resume) {
  let handler: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(home) === name && node.initializer && ts.isCallExpression(node.initializer)) {
      handler = node.initializer.arguments[0];
    }
    if (ts.isJsxAttribute(node) && node.name.getText(home) === name && node.initializer && ts.isJsxExpression(node.initializer)) {
      handler = node.initializer.expression;
    }
    if (!handler) ts.forEachChild(node, visit);
  }
  visit(home);
  if (!handler) throw new Error(`Missing Home action: ${name}`);
  const bindings = {
    finishColdStartNavigation: resume.finishColdStartNavigation,
    pendingMenuActionRef: { current: null }, chromeMenuOpen: false, playHaptic: vi.fn(),
    setChromeMenuOpen: vi.fn(), setDeviceMenuOpen: vi.fn(),
    homeDisplayActionPatch: (id: string) => id === 'group.project' ? { groupByProject: true } : null,
    displayMenuState: {}, applyDisplayView: vi.fn(),
    scrollRestored: { current: false }, swipeRegistry: { closeOpenRow: vi.fn() }, searchQuery: '', setSearchOpen: vi.fn(),
    homeScrollY: { value: 0 }, setHeaderFrosted: vi.fn(),
    selectedDeviceId: route.deviceId, viewSession: { read: () => route.deviceId, write: vi.fn() },
  };
  const body = ts.transpileModule(`const action = ${handler.getText(home)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const action = new Function(...Object.keys(bindings), body + '\nreturn action;')(...Object.values(bindings));
  action(name === 'onListScroll' ? { nativeEvent: { contentOffset: { y: 48 } } } : 'group.project');
}

it.each(['openChromeMenu', 'openDeviceMenu', 'handleDisplayAction', 'onScrollBeginDrag', 'onListScroll'])(
  'honors %s while the last cold-start check is pending without erasing the saved task', async name => {
    const { resume } = await boot();
    resume.resolveResumeSource('push', false);
    resume.resolveResumeSource('link', false);
    expect(resume.claimLastSession(true)).toBeNull();
    runHomeAction(name, resume);
    resume.resolveResumeSource('share', false);
    expect(resume.claimLastSession(true)).toEqual(name === 'onListScroll' ? route : null);
    expect(iconLaunch((await boot()).resume)).toEqual(route);
  },
);

it('waits for all cold inputs, restores once, and clears on an explicit return to the home list', async () => {
  const { cache, resume } = await boot();
  resume.enterSessionList();
  resume.resolveResumeSource('push', false);
  resume.resolveResumeSource('link', false);
  expect(resume.claimLastSession(true)).toBeNull();
  resume.resolveResumeSource('share', false);
  expect(resume.claimLastSession(true)).toEqual(route);
  expect(resume.claimLastSession(true)).toBeNull();
  resume.confirmRestoredSession(route.deviceId, route.sessionId);
  resume.enterSessionList();
  await cache.flushColdStartCache();
  expect(iconLaunch((await boot()).resume)).toBeNull();
});
it.each(['push', 'link', 'share'] as const)('gives a late explicit %s entry priority over the stored route', async source => {
  const { resume } = await boot();
  for (const other of ['push', 'link', 'share'] as const) if (other !== source) resume.resolveResumeSource(other, false);
  expect(resume.claimLastSession(true)).toBeNull();
  resume.resolveResumeSource(source, true);
  expect(resume.claimLastSession(true)).toBeNull();
});
it('keeps any explicit initial screen and subsequent home visits in place', async () => {
  const { resume } = await boot();
  expect(resume.claimLastSession(false)).toBeNull();
  expect(iconLaunch(resume)).toBeNull();
});
it('skips another realm or relay, retains across 2 hours, and discards the record at the 24-hour boundary', async () => {
  expect(iconLaunch((await boot(accountVaultKey('cn', 'example'))).resume)).toBeNull();
  expect(iconLaunch((await boot(owner, 'another-relay')).resume)).toBeNull();
  const baseTime = Date.now();
  vi.setSystemTime(baseTime + 2 * 60 * 60_000);
  expect(iconLaunch((await boot()).resume)).toEqual(route);
  vi.setSystemTime(baseTime + cache.LAST_SESSION_WINDOW_MS);
  const { cache: expiredCache, resume } = await boot();
  expect(iconLaunch(resume)).toBeNull();
  await expiredCache.flushColdStartCache();
  expect(entries.size).toBe(0);
});
it('a confirmed missing target silently returns once and cannot reopen after a second launch', async () => {
  const { cache, resume } = await boot();
  expect(iconLaunch(resume)).toEqual(route);
  expect(resume.discardMissingSession('another-device', route.sessionId)).toBe(false);
  expect(resume.discardMissingSession(route.deviceId, route.sessionId)).toBe(true);
  expect(resume.discardMissingSession(route.deviceId, route.sessionId)).toBe(false);
  await cache.flushColdStartCache();
  expect(iconLaunch((await boot()).resume)).toBeNull();
});
