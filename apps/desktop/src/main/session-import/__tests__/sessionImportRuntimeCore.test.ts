import { beforeEach, expect, it, vi } from 'vitest';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../appSessionState.js';
import { setNewMakerDraftCache, type NewMakerDraftSnapshot } from '../../maker-host/newMakerDefaultsCache.js';
import { pickPluginEngineRoute } from '../executor.js';
import { createSessionImportRuntimeCore, readsHostImportHistory } from '../sessionImportRuntimeCore.js';
import type { ImportJobView } from '../types.js';

function draft(selectedRoute?: NewMakerDraftSnapshot['selectedRoute']) {
  setNewMakerDraftCache({
    selectedRoute, lastByVendor: { cc: { model: 'local', permissionMode: 'ask' } },
    fastModeByModel: {}, effortByModel: {},
  }, activeOwnerScopeKey());
}

beforeEach(() => {
  commitVolatileAppSession('cloud', 'importer', true);
  draft();
});

function fixture() {
  const preferred = vi.fn(async () => ({ model: 'preferred', providerId: 'selected' }));
  const fallback = vi.fn(async () => ({ model: 'fallback', providerId: null }));
  const listPluginEngineViews = vi.fn(async () => []);
  const codex = { source: 'local' };
  const media = { source: 'media' };
  const sendProgress = vi.fn();
  const sessionCreated = vi.fn();
  const runtime = createSessionImportRuntimeCore({
    preferred, fallback, listPluginEngineViews, sendProgress, sessionCreated,
    codex: () => codex, media: () => media, modelProvider: (provider, model) => provider + '/' + model,
    appPath: name => name === 'userData' ? '/profile' : null,
    dialogues: () => ['/workspace'],
    readsHostHistory: () => true,
    allocateDialogueWorkspace: async (sessionId) => `/workspace/${sessionId}`,
  });
  return { runtime, preferred, fallback, listPluginEngineViews, codex, media, sendProgress, sessionCreated };
}

const route = { harness: 'codex', model: 'chosen', providerId: 'source', effort: 'medium', fastMode: false } as const;

it('resolves plugin routes first only for non-native imports', async () => {
  const f = fixture();
  const acp = { agentKind: 'acp', model: 'm', providerId: 'plugin', effort: 'low', permissionMode: 'ask', harnessLabel: 'Test' } as const;
  const pick = vi.fn(() => acp);
  const preferred = () => true;
  expect(await f.runtime.resolveRoute(undefined, preferred, pick)).toBe(acp);
  expect(pick).toHaveBeenCalledWith(preferred, undefined, []);
  expect(f.fallback).not.toHaveBeenCalled();
  expect(await f.runtime.resolveRoute('pi', undefined, pick)).toMatchObject({ agentKind: 'pi', model: 'fallback' });
  expect(pick).toHaveBeenCalledTimes(1);
});

it.each([
  undefined,
  { providerId: 'acp-plugin:demo:demo', modelId: 'extra', deviceId: 'peer' },
])('skips plugin lookup without a source preference or local plugin draft (%j)', async selectedPluginEngine => {
  setNewMakerDraftCache({
    selectedPluginEngine, lastByVendor: {}, fastModeByModel: {}, effortByModel: {},
  }, activeOwnerScopeKey());
  const f = fixture();
  expect(await f.runtime.resolveRoute(undefined, undefined, pickPluginEngineRoute)).toMatchObject({
    agentKind: 'cc', model: 'fallback',
  });
  expect(f.listPluginEngineViews).not.toHaveBeenCalled();
});

it('waits for the selected local plugin model before picking an import route', async () => {
  const selectedPluginEngine = { providerId: 'acp-plugin:demo:demo', modelId: 'extra' };
  setNewMakerDraftCache({
    selectedPluginEngine, lastByVendor: {}, fastModeByModel: {}, effortByModel: {},
  }, activeOwnerScopeKey());
  const f = fixture();
  const views = Promise.withResolvers<never[]>();
  f.listPluginEngineViews.mockReturnValueOnce(views.promise);
  const pick = vi.fn(() => null);
  const pending = f.runtime.resolveRoute(undefined, undefined, pick);
  views.resolve([]);
  await pending;
  expect(pick).toHaveBeenCalledWith(undefined, selectedPluginEngine, []);
  expect(f.listPluginEngineViews).toHaveBeenCalledWith(selectedPluginEngine.providerId, 'extra');
});

it('uses the selected local route and preserves effort when providers fall back', async () => {
  draft(route);
  const f = fixture();
  expect(await f.runtime.resolveRoute(undefined, undefined, () => null)).toMatchObject({
    agentKind: 'codex', model: 'preferred', effort: 'medium', providerId: 'selected',
  });
  expect(f.preferred).toHaveBeenCalledWith('codex', 'source', 'chosen');
  f.preferred.mockRejectedValueOnce(new Error('offline'));
  expect(await f.runtime.resolveRoute('codex', undefined, () => null)).toMatchObject({
    agentKind: 'codex', model: 'fallback', providerId: null, effort: 'medium',
  });
});

it('ignores remote device selections and retains draft defaults without engines or a provider', async () => {
  draft({ ...route, agentDeviceId: 'peer' });
  const f = fixture();
  f.listPluginEngineViews.mockImplementation(() => { throw new Error('engine unavailable'); });
  f.fallback.mockRejectedValueOnce(new Error('offline'));
  const pick = vi.fn(() => null);
  expect(await f.runtime.resolveRoute(undefined, undefined, pick)).toMatchObject({
    agentKind: 'cc', model: 'local', permissionMode: 'ask', effort: 'high',
  });
  expect(pick).toHaveBeenCalledWith(undefined, undefined, []);
  expect(f.preferred).not.toHaveBeenCalled();
});

it('keeps progress, creation, scan roots, media and Codex bound to the original instance', async () => {
  const f = fixture();
  const other = fixture();
  const stamp = getActiveDataOwnerPushStamp();
  const view: ImportJobView = { requestId: 'job', status: 'running', startedAt: 1, finishedAt: null, items: [] };
  f.runtime.sendProgress(view, stamp);
  f.runtime.sessionCreated('one', { includeArchived: true });
  expect(f.sendProgress).toHaveBeenCalledWith(view, stamp);
  expect(f.sessionCreated).toHaveBeenCalledWith('one', { includeArchived: true });
  expect(other.sendProgress).not.toHaveBeenCalled();
  expect(other.sessionCreated).not.toHaveBeenCalled();
  expect(await f.runtime.codex()).toBe(f.codex);
  expect(await f.runtime.media()).toBe(f.media);
  expect(await f.runtime.modelProvider('provider', 'model')).toBe('provider/model');
  expect(f.runtime.scanPaths()).toEqual({ userData: '/profile', appData: null, dialogues: ['/workspace'], readsHostHistory: true });
});

it('keeps isolated development sandboxes away from other tools’ local history unless explicitly allowed', () => {
  expect(readsHostImportHistory({}, false)).toBe(true);
  expect(readsHostImportHistory({ XDT_ISOLATED: '0' }, false)).toBe(true);
  expect(readsHostImportHistory({ XDT_ISOLATED: '1' }, false)).toBe(false);
  expect(readsHostImportHistory({ XDT_ISOLATED: '1', XDT_ISOLATED_HOST_HISTORY: '1' }, false)).toBe(true);
  expect(readsHostImportHistory({ XDT_ISOLATED: '1' }, true)).toBe(true);
});
