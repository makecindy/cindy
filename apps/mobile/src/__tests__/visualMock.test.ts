import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PLUGIN_COLLECTION, type DeviceView } from '@cindy/device-link';
import { getRemoteResource, listRemoteCollection, normalizeRemoteCollectionItems } from '@/device-link/remoteResources';
import { invokePlugin } from '@/plugins/pluginClient';
import { createPluginManagementClient } from '@/plugins/pluginManagementClient';
import { pluginConsentPresentation } from '@/plugins/pluginConsentPresentation';
import { projectHistoryView, historyViewLeaves, type HistoryViewPage } from '@cindy/maker-shared/message-window';
import { buildMobileMessageRenderItems } from '@/session/messageRenderModel';
import { deriveMyQuestions } from '@/session/myQuestions';
import type { RemoteMessage, RemoteSession } from '@/session/types';
import { UI_MOCK_PROJECTS } from '@cindy/maker-shared/ui-mock';
import { toDeviceListItems } from '@cindy/maker-shared/device-list';
import { resolveHomeAvatarConnection } from '@/session/homeAvatarConnection';
import { markdownPreviewFixture } from '@/debug/markdownPreviewFixture';
import type { FileBrowserReadFileResult, FileBrowserListAllFilesResult } from '@/device-link/mobileMakerTransport';

const config = vi.hoisted(() => ({ MOBILE_VISUAL_MOCK_REALDATA_URL: '' }));
vi.mock('@/config/env', () => config);
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: {
  setDeviceIdentity: vi.fn(), setDeviceSessions: vi.fn(), setMessages: vi.fn(),
  setInputProjection: vi.fn(), setPendingInteractions: vi.fn(), setActiveSessionSnapshots: vi.fn(),
  applySessionPatch: vi.fn(), applyMakerEvent: vi.fn(), setOrcaWorkerActivityHost: vi.fn(),
} }));
beforeEach(() => { vi.resetModules(); config.MOBILE_VISUAL_MOCK_REALDATA_URL = ''; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it('gives the home and drawer avatar a freshly confirmed computer in the default preview', async () => {
  const { createVisualMockDeviceLinkContext } = await import('@/debug/visualMock');
  const link = createVisualMockDeviceLinkContext();
  const { devices } = await link.readDeviceList({ fresh: true });
  expect(resolveHomeAvatarConnection(false, link.status, link.connectionIssue?.kind, toDeviceListItems(devices),
    link.getPresenceAvailability, link.getConnectionState)).toBe('connected');
});

it('serves showcase files without replacing legacy Markdown and media regression fixtures', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  for (const name of ['orbit-garden-zh', 'orbit-garden-en']) {
    const project = UI_MOCK_PROJECTS.find(item => item.name === name)!;
    const request = <T>(args: Record<string, unknown>) => link.invoke<T>(mock.VISUAL_MOCK_DEVICE_ID, 'file-browser:remote-op', [{ workdir: `/Users/demo/Projects/${project.name}`, ...args }]);
    expect(await request({ op: 'listDir', relPath: '' })).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'directory', name: 'reports', relPath: 'reports' }),
      expect.objectContaining({ type: 'file', name: 'README.md' }),
    ]));
    expect(await request({ op: 'listDir', relPath: 'reports' })).toEqual([
      expect.objectContaining({ type: 'file', name: 'playtest.md', relPath: 'reports/playtest.md' }),
    ]);
    const result = await request<FileBrowserReadFileResult>({ op: 'readFile', relPath: 'reports/playtest.md' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.content).toBe(project.files['reports/playtest.md']);
      expect(result.data.size).toBe(new TextEncoder().encode(result.data.content).byteLength);
    }
    expect(await request({ op: 'readFile', relPath: '../private.md' })).toMatchObject({ ok: false, code: 'READ_FAILED' });
    expect(await request({ op: 'listDir', relPath: '../' })).toEqual([]);
    const all = await request<FileBrowserListAllFilesResult>({ op: 'listAllFiles', cap: 2 });
    expect(all.files).toHaveLength(2);
    expect(all.truncated).toBe(true);
    expect(await request({ op: 'searchCollect', query: '24' })).toMatchObject({ matches: expect.arrayContaining([expect.objectContaining({ relPath: 'reports/playtest.md' })]) });
    expect(await request({ op: 'searchCollect', query: 'does-not-exist' })).toMatchObject({ matches: [], totalFiles: 0, totalMatches: 0, truncated: false });
    expect(await request({ op: 'searchCollect', query: 'orbit garden', caseSensitive: true })).toMatchObject({ matches: [], totalFiles: 0 });
    expect(await request({ op: 'searchCollect', query: 'orbit garden', maxMatches: 1 })).toMatchObject({ matches: [expect.any(Object)], totalFiles: 1, totalMatches: 1, truncated: true });
  }

  for (const name of ['cindy-demo', 'design-system']) {
    const request = (args: Record<string, unknown>) => link.invoke(mock.VISUAL_MOCK_DEVICE_ID,
      'file-browser:remote-op', [{ workdir: `/Users/demo/Projects/${name}`, ...args }]);
    expect(await request({ op: 'listDir', relPath: '' })).toEqual(expect.arrayContaining(
      ['README.md', 'visual-report.md', 'chart.png', 'demo.mp4'].map(relPath => expect.objectContaining({ type: 'file', relPath })),
    ));
    expect(await request({ op: 'readFile', relPath: 'README.md' })).toMatchObject({ ok: true, data: { content: markdownPreviewFixture } });
    expect(await request({ op: 'readFile', relPath: 'visual-report.md' })).toMatchObject({ ok: true, data: { content: expect.stringContaining('Swipe right') } });
    expect(await request({ op: 'thumbnail', relPath: 'chart.png' })).toMatchObject({ ok: true, dataBase64: expect.any(String) });
    expect(await request({ op: 'caps' })).toMatchObject({ ok: true, gzip: true });
    expect(await request({ op: 'listAllFiles' })).toMatchObject({ files: expect.arrayContaining(['apps/mobile/app/_layout.tsx']) });
    expect(await request({ op: 'searchCollect', query: 'DeviceLinkProvider' })).toMatchObject({ matches: expect.arrayContaining([
      expect.objectContaining({ relPath: 'apps/mobile/app/_layout.tsx', lineText: 'DeviceLinkProvider' }),
    ]) });
  }
});

it('serves an Agent plugin install task card with the Host-generated source', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const pending = await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:get-pending-interactions', ['visual-plugin-install-card']) as any[];
  expect(pending[0].request).toMatchObject({ toolName: 'cindy.plugin.install',
    input: { operation: 'install', origin: 'custom-market', source: { kind: 'git', sourceId: 'DemoLongMarketSource01' } } });
  const unverified = await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:get-pending-interactions', ['visual-plugin-install-card-unverified']) as any[];
  expect(unverified[0].request).toMatchObject({ toolName: 'cindy.plugin.install', input: { operation: 'install', origin: 'custom-market' } });
  expect(unverified[0].request.input).not.toHaveProperty('source');
  await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:resolve-interaction', ['visual-plugin-install-card-unverified-request', { behavior: 'deny' }]);
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:get-pending-interactions', ['visual-plugin-install-card-unverified'])).toEqual([]);
});
it('supplies valid demo plugin projections and confirms enable/disable through the real client', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const host = { deviceId: mock.VISUAL_MOCK_DEVICE_ID, deviceName: mock.VISUAL_MOCK_DEVICE_NAME };
  const items = normalizeRemoteCollectionItems(await listRemoteCollection(link.invoke, host, PLUGIN_COLLECTION), PLUGIN_COLLECTION);
  expect(items).toHaveLength(37);
  expect(items.filter(item => item.display.badges?.length)).toHaveLength(2);
  const ref = items[0].ref;
  await invokePlugin(link.invoke, host.deviceId, ref.id, 'disable');
  expect((await getRemoteResource(link.invoke, host, ref)).actions).toEqual([{ id: 'enable', label: 'Enable', disabled: false }]);
  await invokePlugin(link.invoke, host.deviceId, ref.id, 'enable');
  expect((await getRemoteResource(link.invoke, host, ref)).actions).toEqual([{ id: 'disable', label: 'Disable', disabled: false }]);
  await expect(invokePlugin(link.invoke, host.deviceId, ref.id, 'unexpected')).rejects.toThrow('UNSUPPORTED_DEMO_PLUGIN_ACTION');
});

it('does not add demo plugins to an imported real-data preview', async () => {
  config.MOBILE_VISUAL_MOCK_REALDATA_URL = 'https://fixture.invalid/snapshot.json';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    schema: 'cindy-mobile-visual-realdata-v1', device: { deviceId: 'real-device', name: 'Snapshot' },
    sessions: [], messagesBySession: {},
  }) }));
  const mock = await import('@/debug/visualMock');
  const link = await mock.prepareVisualMockDeviceLinkContext();
  const host = { deviceId: 'real-device', deviceName: 'Snapshot' };
  expect(link.getDeviceConnections([host.deviceId, mock.VISUAL_MOCK_DEVICE_ID]).size).toBe(0);
  expect(mock.visualMockDevices(true)).toEqual(mock.visualMockDevices());
  expect(normalizeRemoteCollectionItems(await listRemoteCollection(link.invoke, host, PLUGIN_COLLECTION), PLUGIN_COLLECTION)).toEqual([]);
});

it('waits for all 1,000 imported tasks before seeding and publishing their device identity', async () => {
  vi.useFakeTimers();
  config.MOBILE_VISUAL_MOCK_REALDATA_URL = 'https://fixture.invalid/snapshot.json';
  let resolveFetch!: (value: unknown) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { resolveFetch = resolve; })));
  const mock = await import('@/debug/visualMock');
  const { remoteSessionStore: store } = await import('@/session/remoteSessionStore');
  const ready = mock.prepareVisualMockDeviceLinkContext();
  expect(mock.prepareVisualMockDeviceLinkContext()).toBe(ready);
  expect(store.setDeviceSessions).not.toHaveBeenCalled();
  const sessions = Array.from({ length: 1000 }, (_, i) => ({ id: `imported-${i}` }));
  resolveFetch({ ok: true, json: async () => ({ schema: 'cindy-mobile-visual-realdata-v1',
    device: { deviceId: 'real-device', name: 'Imported 1000' }, sessions, messagesBySession: {} }) });
  const link = await ready;
  expect(store.setDeviceSessions).toHaveBeenCalledExactlyOnceWith('real-device', 'Imported 1000', sessions);
  expect(store.setMessages).toHaveBeenCalledTimes(1000);
  expect(link.lastPresenceSnapshot).toMatchObject({ deviceId: 'real-device', deviceName: 'Imported 1000' });
  expect((await link.readDeviceList()).devices.find(device => device.deviceId === 'real-device')?.name).toBe('Imported 1000');
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['fetch', 'body'])('falls back when snapshot %s stalls and ignores a late response', async (phase) => {
  vi.useFakeTimers();
  config.MOBILE_VISUAL_MOCK_REALDATA_URL = 'https://fixture.invalid/snapshot.json';
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let resolveStalled!: (value: unknown) => void;
  const stalled = new Promise(resolve => { resolveStalled = resolve; });
  const fetchMock = vi.fn(() => phase === 'fetch' ? stalled : Promise.resolve({ ok: true, json: () => stalled }));
  vi.stubGlobal('fetch', fetchMock);
  const mock = await import('@/debug/visualMock');
  const { remoteSessionStore: store } = await import('@/session/remoteSessionStore');
  const ready = mock.prepareVisualMockDeviceLinkContext();
  await vi.advanceTimersByTimeAsync(mock.VISUAL_REALDATA_TIMEOUT_MS - 1);
  expect(store.setDeviceSessions).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const link = await ready;
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(link.lastPresenceSnapshot?.deviceId).toBe(mock.VISUAL_MOCK_DEVICE_ID);
  expect((await link.readDeviceList()).devices.some(device => device.deviceId === mock.VISUAL_MOCK_DEVICE_ID)).toBe(true);
  expect(store.setDeviceSessions).toHaveBeenCalledExactlyOnceWith(
    mock.VISUAL_MOCK_DEVICE_ID, mock.VISUAL_MOCK_DEVICE_NAME, expect.any(Array),
  );
  const sessions = await link.invoke<unknown[]>(mock.VISUAL_MOCK_DEVICE_ID, 'local-db:sessions:list');
  expect(sessions.length).toBeGreaterThan(0);
  const snapshot = { schema: 'cindy-mobile-visual-realdata-v1',
    device: { deviceId: 'late-device', name: 'Late import' }, sessions: [{ id: 'late-session' }], messagesBySession: {} };
  resolveStalled(phase === 'fetch' ? { ok: true, json: async () => snapshot } : snapshot);
  await vi.advanceTimersByTimeAsync(0);
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'local-db:sessions:list')).toEqual(sessions);
  expect(store.setDeviceSessions).toHaveBeenCalledTimes(1);
  expect(mock.createVisualMockDeviceLinkContext().lastPresenceSnapshot?.deviceId).toBe(mock.VISUAL_MOCK_DEVICE_ID);
  expect(mock.prepareVisualMockDeviceLinkContext()).toBe(ready);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['network', 'http', 'invalid'])('uses a consistent demo device after a %s failure', async (failure) => {
  vi.useFakeTimers();
  config.MOBILE_VISUAL_MOCK_REALDATA_URL = 'https://fixture.invalid/snapshot.json';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(() => failure === 'network' ? Promise.reject(new Error('offline'))
    : Promise.resolve({ ok: failure !== 'http', status: 503, json: async () => ({}) })));
  const mock = await import('@/debug/visualMock');
  const link = await mock.prepareVisualMockDeviceLinkContext();
  const { remoteSessionStore: store } = await import('@/session/remoteSessionStore');
  expect(link.lastPresenceSnapshot?.deviceId).toBe(mock.VISUAL_MOCK_DEVICE_ID);
  expect(store.setDeviceSessions).toHaveBeenCalledExactlyOnceWith(
    mock.VISUAL_MOCK_DEVICE_ID, mock.VISUAL_MOCK_DEVICE_NAME, expect.any(Array),
  );
  expect(vi.getTimerCount()).toBe(0);
});

it('supplies the task tag catalog required when opening session options', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'local-db:task-tags:execute', [{ action: 'list' }]))
    .toMatchObject({ tags: [], sessions: [] });
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'local-db:task-tags:execute',
    [{ action: 'get', sessionIds: ['session-primary'] }]))
    .toMatchObject({ tags: [], sessions: [{ sessionId: 'session-primary', tags: [] }] });
});

it('generates a rename draft without changing the demo task title', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const readSession = () => link.invoke<{ title: string }>(mock.VISUAL_MOCK_DEVICE_ID,
    'local-db:sessions:get', [mock.VISUAL_MOCK_SESSION_ID]);
  const original = await readSession();
  const draft = await link.invoke<{ title: string }>(mock.VISUAL_MOCK_DEVICE_ID,
    'maker:regenerate-title', [{ sessionId: mock.VISUAL_MOCK_SESSION_ID }]);
  expect(draft.title.trim()).not.toBe('');
  expect(draft.title).not.toBe(original.title);
  expect((await readSession()).title).toBe(original.title);
});

it('pages the my-questions fixture and excludes messages from other senders', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const load = (before?: string) => link.invoke<HistoryViewPage<RemoteMessage>>(
    mock.VISUAL_MOCK_DEVICE_ID, 'local-db:messages:view', ['ui-mock-my-questions', { before }]);
  const latest = await load();
  expect(latest.hasMore).toBe(true);
  expect(latest.nextCursor).toBeTruthy();
  const older = await load(latest.nextCursor!);
  expect(older.hasMore).toBe(false);
  const rows = (page: HistoryViewPage<RemoteMessage>) => historyViewLeaves(page.items)
    .flatMap(item => item.type === 'messages' ? item.messages : []);
  const allCurrent = deriveMyQuestions(buildMobileMessageRenderItems(rows(latest)));
  const currentQuestions = allCurrent.filter(q => q.isOwn);
  expect(allCurrent.filter(q => !q.isOwn)).toHaveLength(2);
  expect(allCurrent.some(q => /定时检查登录页稳定性/.test(q.preview))).toBe(false);
  const allQuestions = deriveMyQuestions(buildMobileMessageRenderItems([...rows(older), ...rows(latest)])).filter(q => q.isOwn);
  expect(currentQuestions).toEqual(expect.arrayContaining([
    expect.objectContaining({ preview: '白屏截图.png', attachmentKind: 'image' }),
    expect.objectContaining({ preview: '登录页排查记录.md', attachmentKind: 'file' }),
  ]));
  expect(currentQuestions.some(q => /Worker 的回报|插件来信|已完成桌面侧回归/.test(q.preview))).toBe(false);
  expect(allQuestions.length).toBeGreaterThan(currentQuestions.length);
  expect(allQuestions.slice(-currentQuestions.length).map(q => q.clientId)).toEqual(currentQuestions.map(q => q.clientId));
});

it('projects imported history rows without falling back to synthetic messages', async () => {
  config.MOBILE_VISUAL_MOCK_REALDATA_URL = 'https://fixture.invalid/snapshot.json';
  const rows: RemoteMessage[] = [{ id: 'real-message', clientId: 'real-message',
    sessionId: 'imported', role: 'user', toolUseId: null, agentMeta: null,
    content: 'Imported snapshot content', createdAt: '2026-09-19T00:00:00.000Z' }];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    schema: 'cindy-mobile-visual-realdata-v1', device: { deviceId: 'real-device', name: 'Snapshot' },
    selectedSessionId: 'imported', sessions: [], messagesBySession: { imported: rows },
  }) }));
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  for (const args of [[], ['imported']]) {
    expect(await link.invoke('real-device', 'local-db:messages:view', args)).toEqual({
      version: 1, items: projectHistoryView(rows, false), hasMore: false, nextCursor: null,
    });
  }
  expect(await link.invoke('real-device', 'local-db:messages:view', ['missing'])).toEqual({
    version: 1, items: [], hasMore: false, nextCursor: null,
  });
});

it('seeds the mock computer as a host that pushes Orca Worker activity', async () => {
  const mock = await import('@/debug/visualMock');
  const { remoteSessionStore } = await import('@/session/remoteSessionStore');
  mock.seedVisualMockStore();
  expect(remoteSessionStore.setOrcaWorkerActivityHost).toHaveBeenCalledWith(mock.VISUAL_MOCK_DEVICE_ID, true);
});

it('previews generation speed and linked PRs in the composer', async () => {
  const mock = await import('@/debug/visualMock');
  const { remoteSessionStore } = await import('@/session/remoteSessionStore');
  mock.seedVisualMockStore();
  expect(remoteSessionStore.applyMakerEvent).toHaveBeenCalledWith('visual-running', {
    type: 'status',
    data: expect.objectContaining({ isRunning: true, tokenSpeed: expect.objectContaining({ rate: 42, streaming: true }) }),
  }, undefined, mock.VISUAL_MOCK_DEVICE_ID);
  const link = mock.createVisualMockDeviceLinkContext();
  for (const sessionId of ['visual-prompt-recommendation', 'visual-running']) {
    const refs = await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'git-context:pr-refs:list', [sessionId]);
    expect(refs).toEqual(expect.arrayContaining([expect.objectContaining({ prNumber: 4670, sessionId })]));
    const statuses = await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'git-context:pr-status', [{ sessionId, queries: refs }]);
    expect(statuses).toContainEqual(expect.objectContaining({
      prNumber: 4670, checks: { total: 5, passed: 3, failed: 1, pending: 1, skipped: 0 },
    }));
  }
  const checks = await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'git-context:github-read', [{
    method: 'get_pr_details', args: { pr: { repo: 'example/project', number: 4670 }, kind: 'checks' },
  }]);
  expect(checks).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ conclusion: 'FAILURE' })]) });
});

it('provides a completed preview task and recommendation without a real prediction', async () => {
  const mock = await import('@/debug/visualMock');
  mock.seedVisualMockStore();
  const { getMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
  expect(getMobileAuthOwner().accountId).toBe(mock.visualMockUser.id);
  const link = mock.createVisualMockDeviceLinkContext();
  const session = await link.invoke<{ lastTurnEndedAt: number }>(mock.VISUAL_MOCK_DEVICE_ID,
    'local-db:sessions:get', ['visual-prompt-recommendation']);
  expect(session.lastTurnEndedAt).toBeGreaterThan(0);
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:predict-prompt', [
    { sessionId: 'visual-prompt-recommendation', cacheOnly: true },
  ])).toEqual({ prompt: '继续跟进 PR #4670' });
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:predict-prompt', [
    { sessionId: 'session-primary', cacheOnly: true },
  ])).toEqual({ prompt: null });
});

it('deletes an offline fixture without resurrecting it in later directory reads', async () => {
  const mock = await import('@/debug/visualMock');
  const path = `/api/device-link/devices/${mock.VISUAL_MOCK_OFFLINE_DEVICE_ID}`;
  expect(
    await mock.visualMockApiFetch(path, { baseUrl: '', method: 'DELETE' }),
  ).toEqual({
    deviceId: mock.VISUAL_MOCK_OFFLINE_DEVICE_ID,
    deleted: true,
  });
  const result = await mock.visualMockApiFetch<{ devices: DeviceView[] }>(
    '/api/device-link/devices',
  );
  expect(
    result.devices.some(
      (device) => device.deviceId === mock.VISUAL_MOCK_OFFLINE_DEVICE_ID,
    ),
  ).toBe(false);
  expect(mock.visualMockDevices()).toEqual(result.devices);
  await expect(
    mock.visualMockApiFetch(path, { baseUrl: '', method: 'DELETE' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('scopes connection samples and rename actions to the management directory', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const list = () => mock.visualMockApiFetch<{ devices: DeviceView[] }>('/api/device-link/devices', undefined, true);
  const target = (await list()).devices.find(d => d.deviceId === 'visual-manage-windows')!;
  expect(target.platform).toBe('win32');
  expect(link.getDeviceConnections([target.deviceId]).get(target.deviceId)).toEqual({ path: 'direct', transport: 'webrtc', rttMs: 156 });
  await mock.visualMockApiFetch('/api/device-link/devices/' + target.deviceId, {
    method: 'PATCH', baseUrl: '', body: { name: 'New studio' },
  }, true);
  expect((await list()).devices.find(d => d.deviceId === target.deviceId)?.name).toBe('New studio');
  expect((await link.readDeviceList()).devices.some(d => d.deviceId === target.deviceId)).toBe(false);
});

it('rejects online deletion and partial ID matches without losing devices', async () => {
  const mock = await import('@/debug/visualMock');
  const before = mock.visualMockDevices();
  const path = `/api/device-link/devices/${mock.VISUAL_MOCK_DEVICE_ID}`;
  await expect(
    mock.visualMockApiFetch(path, { baseUrl: '', method: 'DELETE' }),
  ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  await expect(
    mock.visualMockApiFetch(`${path}-extra`, { baseUrl: '', method: 'DELETE' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(mock.visualMockDevices()).toEqual(before);
});

it('persists a renamed fixture in later directory reads', async () => {
  const mock = await import('@/debug/visualMock');
  const path = `/api/device-link/devices/${mock.VISUAL_MOCK_DEVICE_ID}`;
  expect(
    await mock.visualMockApiFetch(path, {
      baseUrl: '',
      method: 'PATCH',
      body: { name: '  Office Mac  ' },
    }),
  ).toEqual({
    deviceId: mock.VISUAL_MOCK_DEVICE_ID,
    name: 'Office Mac',
  });
  const result = await mock.visualMockApiFetch<{ devices: DeviceView[] }>(
    '/api/device-link/devices',
  );
  expect(
    result.devices.find(
      (device) => device.deviceId === mock.VISUAL_MOCK_DEVICE_ID,
    )?.name,
  ).toBe('Office Mac');
});
it('returns task preferences through the same action result envelope as the real Host', async () => {
  const { pluginVisualFixture } = await import('@/debug/pluginVisualFixture');
  const { REMOTE_RESOURCE_INVOKE_CHANNEL } = await import('@cindy/device-link');
  expect(pluginVisualFixture(REMOTE_RESOURCE_INVOKE_CHANNEL, [{
    resourceRef: { collectionId: 'plugins', id: '8' }, actionId: 'task-settings:get',
  }])).toMatchObject({ effects: [], result: { revision: 'demo-prefs', config: {}, permissionModes: ['ask', 'auto'] } });
});
it('allows preview deep links only for explicit development visual mock fixtures', async () => {
  const { pluginVisualPreview } = await import('@/debug/pluginVisualFixture');
  vi.stubGlobal('__DEV__', false);
  vi.stubEnv('EXPO_PUBLIC_CINDY_MOBILE_VISUAL_MOCK', '1');
  expect(pluginVisualPreview('1-settings')).toBeUndefined();
  vi.stubGlobal('__DEV__', true);
  expect(pluginVisualPreview('1-settings')).toEqual({ id: '1', settings: true });
  expect(pluginVisualPreview('real-plugin')).toBeUndefined();
  expect(pluginVisualPreview('99')).toBeUndefined();
  vi.stubEnv('EXPO_PUBLIC_CINDY_MOBILE_VISUAL_MOCK', '0');
  expect(pluginVisualPreview('1')).toBeUndefined();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('persists worktree default and repo-scoped source branch preferences across mock reads', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const baseRepo = '/Users/demo/Projects/orbit-garden-zh';
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:get-new-maker-defaults', ['claude-code'])).toEqual({
    worktreeEnabled: false,
  });
  await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:apply-new-maker-worktree-pref', [{ worktreeEnabled: true }]);
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:get-new-maker-defaults', ['claude-code'])).toEqual({
    worktreeEnabled: true,
  });
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:get-new-maker-worktree-branch-pref', [{ baseRepo }])).toBeNull();
  const first = await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:apply-new-maker-worktree-branch-pref', [
    { baseRepo, sourceBranch: 'feat/mobile-worktree' },
  ]);
  expect(first).toEqual({ baseRepo, sourceBranch: 'feat/mobile-worktree', revision: 1 });
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:get-new-maker-worktree-branch-pref', [{ baseRepo }])).toEqual(first);
  const second = await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, 'maker:apply-new-maker-worktree-branch-pref', [
    { baseRepo, sourceBranch: 'main' },
  ]);
  expect(second).toEqual({ baseRepo, sourceBranch: 'main', revision: 2 });
});

it('opens the group advertised in the ordinary mock sidebar', async () => {
  const mock = await import('@/debug/visualMock');
  const { BOT_GROUP_REMOTE_COLLECTION_ID } = await import('@cindy/maker-shared/botGroupChat');
  const { botGroupChatDataFromResource, BOT_GROUP_CLIENT_PRIMITIVES } = await import('@/session/botGroupRemote');
  const link = mock.createVisualMockDeviceLinkContext();
  const host = { deviceId: mock.VISUAL_MOCK_DEVICE_ID, deviceName: mock.VISUAL_MOCK_DEVICE_NAME };
  const rows = normalizeRemoteCollectionItems(await listRemoteCollection(link.invoke, host, BOT_GROUP_REMOTE_COLLECTION_ID), BOT_GROUP_REMOTE_COLLECTION_ID);
  const row = rows.find(row => row.ref.id === 'visual-switch-group');
  expect(row).toBeDefined();
  const resource = await getRemoteResource(link.invoke, host, row!.ref, 'zh-CN', BOT_GROUP_CLIENT_PRIMITIVES);
  const group = botGroupChatDataFromResource(resource);
  expect(group?.id).toBe(row!.ref.id);
  expect(group?.messages).toHaveLength(24);
  expect(group?.messages.at(-1)?.content).toContain('最后一条模拟消息');
  const other = rows.find(row => row.ref.id === 'visual-switch-group-second');
  expect(other).toBeDefined();
  const second = botGroupChatDataFromResource(await getRemoteResource(link.invoke, host, other!.ref, 'zh-CN', BOT_GROUP_CLIENT_PRIMITIVES));
  expect(second?.id).not.toBe(group?.id);
  expect(second?.messages.at(-1)?.content).toContain('第二个群');
  expect(second?.messages.some(message => group?.messages.some(first => first.id === message.id))).toBe(false);
});

it('derives mock project folders from repository URLs and display names', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const { PROJECT_ALIASES_GET_CHANNEL, PROJECT_SETTINGS_SET_CHANNEL } = await import('@cindy/maker-shared/project-alias-sync');
  type Snapshot = import('@cindy/maker-shared/project-alias-sync').HostProjectAliasesSnapshot;
  const { ownerStamp, creationRoot } = await link.invoke<Snapshot>(mock.VISUAL_MOCK_DEVICE_ID, PROJECT_ALIASES_GET_CHANNEL, []);
  const create = async (name: string, repositoryUrl?: string) => {
    const result = await link.invoke<Snapshot>(mock.VISUAL_MOCK_DEVICE_ID, PROJECT_SETTINGS_SET_CHANNEL, [
      { create: true, projectKey: 'local:', field: 'profile', value: { name }, repositoryUrl, ...ownerStamp },
    ]);
    return result.createdProjectKey;
  };

  expect(await create('Alias', ' https://example.com/org/--Demo--App.GIT/// ')).toBe(`local:${creationRoot}/Demo--App`);
  expect(await create('Alias', 'git@example.com:lib_v1.2.git')).toBe(`local:${creationRoot}/lib_v1.2`);
  expect(await create('---My   Project---')).toBe(`local:${creationRoot}/My-Project`);
  expect(await create('---')).toBe(`local:${creationRoot}/project-1`);
  expect(await create('Alias', '///')).toBe(`local:${creationRoot}/project-2`);
});

it('round-trips project profiles and changes image identity on replacement', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const contracts = await import('@cindy/maker-shared/project-alias-sync');
  const initial = await link.invoke<import('@cindy/maker-shared/project-alias-sync').HostProjectAliasesSnapshot>(mock.VISUAL_MOCK_DEVICE_ID, contracts.PROJECT_ALIASES_GET_CHANNEL, []);
  const projectKey = 'local:/Users/demo/Projects/cindy-demo';
  const save = (icon: string | null) => link.invoke<import('@cindy/maker-shared/project-alias-sync').HostProjectAliasesSnapshot>(mock.VISUAL_MOCK_DEVICE_ID, contracts.PROJECT_SETTINGS_SET_CHANNEL, [{projectKey, field: 'profile', value: {name: 'Cindy', icon}, ...initial.ownerStamp}]);
  const first = await save('data:image/png;base64,AAAA');
  const second = await save('data:image/png;base64,BBBB');
  expect(contracts.parseHostProjectAliasesSnapshot(second)?.settingsVersion).toBe(contracts.HOST_PROJECT_SETTINGS_VERSION);
  expect(second.creationRoot).toBe('/Users/demo/Projects');
  expect(second.icons?.[projectKey]).not.toBe(first.icons?.[projectKey]);
  expect(second.aliases).toContainEqual({projectKey, alias: 'Cindy'});
  const created = await link.invoke<import('@cindy/maker-shared/project-alias-sync').HostProjectAliasesSnapshot>(
    mock.VISUAL_MOCK_DEVICE_ID,
    contracts.PROJECT_SETTINGS_SET_CHANNEL,
    [{ create: true, projectKey: 'local:', field: 'profile', value: { name: 'Alpha', directories: [{ path: '/repo/xdt-maker/packages', access: 'write' }] }, ...initial.ownerStamp }],
  );
  expect(created.createdProjectKey).toBe('local:/Users/demo/Projects/Alpha');
  expect(created.directories?.['local:/Users/demo/Projects/Alpha']).toEqual([{ path: '/repo/xdt-maker/packages', access: 'write' }]);
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, contracts.PROJECT_ICON_IMAGE_CHANNEL, [{projectKey}])).toBe('data:image/png;base64,BBBB');
  await save(null);
  expect(await link.invoke(mock.VISUAL_MOCK_DEVICE_ID, contracts.PROJECT_ICON_IMAGE_CHANNEL, [{projectKey}])).toBe(null);
});


it('keeps snooze metadata through fixture list reload and clears it on wake', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const request = <T>(channel: string, args: unknown[]) => link.invoke<T>(mock.VISUAL_MOCK_DEVICE_ID, channel, args);
  const rows = await request<RemoteSession[]>('local-db:sessions:list', ['all']);
  const row = rows.find(item => item.title === '反馈手机上的问题')!;
  expect(row).toBeDefined();
  const until = new Date(Date.now() + 3_600_000).toISOString();
  const saved = await request<RemoteSession>('local-db:sessions:patch-meta', [row.id, { snoozedUntil: until }]);
  expect(saved).toMatchObject({ snoozedUntil: until, snoozedAt: expect.any(String) });
  expect((await request<RemoteSession[]>('local-db:sessions:list', ['all'])).find(item => item.id === row.id))
    .toMatchObject({ snoozedUntil: until, snoozedAt: saved.snoozedAt });
  await request('local-db:sessions:patch-meta', [row.id, { snoozedUntil: null }]);
  expect((await request<RemoteSession[]>('local-db:sessions:list', ['all'])).find(item => item.id === row.id))
    .toMatchObject({ snoozedUntil: null, snoozedAt: null });
});

it('serves the market demo consents in the Host shape, including updates that add or do not add the high-risk item', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const client = createPluginManagementClient({ invoke: link.invoke, deviceId: mock.VISUAL_MOCK_DEVICE_ID, isCurrent: () => true });
  let id = 0;
  const consentOf = async (pluginId: string, installedKey?: string) => {
    const detail = await client.detail(pluginId);
    const snapshot = await client.snapshot('installed');
    const installed = installedKey ? snapshot.ghosts.find((ghost) => ghost.instanceKey === installedKey) : undefined;
    const operationId = `op-${++id}`;
    await client.begin({ operationId, kind: 'install', detail, ...(installed ? { installed } : {}) });
    return { operationId, consent: (await client.operation(operationId)).consent! };
  };
  const keys = (items: Array<{ key: string }>) => items.map((item) => item.key);
  const official = await consentOf('demo-market/demo-device-simulator');
  expect(official.consent).toMatchObject({ origin: 'market', trust: 'cindy-official', installationSource: { kind: 'official' } });
  expect(official.consent.communityMarket).toBeUndefined();
  expect(keys((official.consent.facts as any).permissions)[0]).toBe('node:execute');
  expect(keys((official.consent.facts as any).permissions).some((key) => key.startsWith('tool:'))).toBe(false);
  expect(keys(((await consentOf('demo-market/demo-agenda')).consent.facts as any).permissions)).not.toContain('node:execute');
  expect((await consentOf('demo-market/demo-shift-calendar')).consent).toMatchObject({ origin: 'market', communityMarket: true });
  const custom = await consentOf('demo-market/demo-repo-tools');
  expect(custom.consent).toMatchObject({ origin: 'custom-market', originLabel: 'Demo Git Market', trust: 'unverified',
    installationSource: { kind: 'third-party' }, originSource: { kind: 'git', repository: 'github.com/demo-org/demo-git-market' } });
  const longRepo = (await consentOf('demo-market/demo-long-repo-tools')).consent;
  expect(longRepo.originSource).toMatchObject({ kind: 'git', ref: 'release/2026-11' });
  expect(pluginConsentPresentation(longRepo, (key: string) => key).highRisk!.lines).toHaveLength(5);
  expect((await consentOf('demo-market/demo-folder-tools')).consent.originSource).toEqual({ kind: 'local', sourceId: 'DemoFolderMarketSrc001' });
  expect((await client.detail('demo-market/demo-legacy-tools')).sourceIdentity).toBeUndefined();
  const legacyUpdate = await consentOf('demo-market/demo-legacy-sync', '_root__demo-legacy-sync');
  expect(legacyUpdate.consent).toMatchObject({ origin: 'custom-market', originLabel: 'Demo Legacy Market', facts: { kind: 'update' } });
  expect(legacyUpdate.consent.originSource).toBeUndefined();
  expect(keys((custom.consent.facts as any).permissions)[0]).toBe('node:execute');
  const weather = await consentOf('demo-market/demo-weather-board', '_root__demo-weather-board');
  expect(weather.consent.facts).toMatchObject({ kind: 'update', previousVersion: '1.3.0', version: '1.4.2', unchangedCount: 1 });
  expect(keys((weather.consent.facts as any).added)).toEqual(['node:execute', 'notify']);
  const secretSync = await consentOf('demo-market/demo-secret-sync', '_root__demo-secret-sync');
  expect(keys((secretSync.consent.facts as any).added)).toEqual(['node:secret:api-token:node/worker.cjs:sync']);
  expect(keys(((await consentOf('demo-market/demo-auto-agent')).consent.facts as any).permissions))
    .toEqual(['agent:errand', 'agent:background', 'agent:user-action', 'notify']);
  const vaultConsent = (await consentOf('demo-market/demo-vault-bridge')).consent;
  const vault = vaultConsent.facts as any;
  expect(vault.permissions.filter((entry: any) => entry.key.startsWith('node:secret:'))).toHaveLength(4);
  expect(vault.permissions[1].detail.split('\n')).toHaveLength(16);
  const vaultSummary = pluginConsentPresentation(vaultConsent, (key: string) => key).highRisk!;
  expect(vaultSummary.lines).toEqual(['plugins.management.permissions.nodeRuntime', 'plugins.management.permissions.nodeSecretCount',
    'plugins.management.permissions.nodeResident', 'plugins.management.permissions.agentBackground', 'plugins.management.permissions.agentErrand']);
  const vaultUpgrade = (await consentOf('demo-market/demo-vault-upgrade', '_root__demo-vault-upgrade')).consent;
  expect(vaultUpgrade.facts).toMatchObject({ kind: 'update', previousVersion: '1.3.0' });
  expect(pluginConsentPresentation(vaultUpgrade, (key: string) => key).highRisk!.lines).toEqual(vaultSummary.lines);
  const moved = (await consentOf('demo-market/demo-moved-source', '_root__demo-moved-source')).consent;
  expect(moved).toMatchObject({ origin: 'custom-market', originSourceChanged: true, facts: { kind: 'install' } });
  const movedView = pluginConsentPresentation(moved, (key: string) => key);
  expect(movedView.originSourceChanged).toBe('plugins.notice.consentSource.originSourceChanged');
  expect(movedView.highRisk!.lines).toEqual(['plugins.management.permissions.nodeRuntime', 'plugins.management.permissions.agentBackground']);
  expect(movedView.permissions).toHaveLength(3);
  const movedFolder = (await consentOf('demo-market/demo-moved-folder', '_root__demo-moved-folder')).consent;
  expect(movedFolder).toMatchObject({ origin: 'custom-market', originSource: { kind: 'local' }, originSourceChanged: true, facts: { kind: 'install' } });
  expect(pluginConsentPresentation(movedFolder, (key: string) => key).originSourceChanged).toBe('plugins.notice.consentSource.sourceChangedIsolated');
  const movedLong = (await consentOf('demo-market/demo-moved-long-repo', '_root__demo-moved-long-repo')).consent;
  expect(movedLong).toMatchObject({ origin: 'custom-market', originSourceChanged: true, facts: { kind: 'install' },
    originSource: { kind: 'git', ref: 'release/2026-11' } });
  const movedLongView = pluginConsentPresentation(movedLong, (key: string) => key);
  expect(movedLongView.originSourceChanged).toBe('plugins.notice.consentSource.originSourceChanged');
  expect(movedLongView.highRisk!.lines).toHaveLength(5);
  const reading = await consentOf('demo-market/demo-reading-list', '_root__demo-reading-list');
  expect(keys((reading.consent.facts as any).added)).toEqual(['notify']);
  await client.answer(weather.operationId, weather.consent.requestId, true);
  for (let poll = 0; poll < 4; poll++) await client.operation(weather.operationId);
  expect((await client.operation(weather.operationId)).phase).toBe('succeeded');
  expect((await client.snapshot('installed')).ghosts.find((ghost) => ghost.instanceKey === '_root__demo-weather-board')?.manifest.version).toBe('1.4.2');
  expect((await client.detail('demo-market/demo-weather-board')).installState).toBe('installed');
});

it('applies archive overrides consistently to shared and synthetic mock fixtures', async () => {
  const mock = await import('@/debug/visualMock');
  const link = mock.createVisualMockDeviceLinkContext();
  const request = <T>(channel: string, args: unknown[]) => link.invoke<T>(mock.VISUAL_MOCK_DEVICE_ID, channel, args);
  await request('local-db:sessions:patch-meta', ['session-orca-lead', { status: 'archived' }]);
  await request('local-db:sessions:patch-meta', ['session-primary', { status: 'archived' }]);
  const active = await request<RemoteSession[]>('local-db:sessions:list', ['active']);
  const archived = await request<RemoteSession[]>('local-db:sessions:list', ['archived']);
  expect(active.some(item => item.id === 'session-orca-lead' || item.id === 'session-primary')).toBe(false);
  expect(archived.map(item => item.id)).toEqual(expect.arrayContaining(['session-orca-lead', 'session-primary']));
});

it('advertises current desktop capabilities and protocol versions across mock channels', async () => {
  const mock = await import('@/debug/visualMock');
  const {
    COMPANION_CLOUD_CAPS_CHANNEL,
    COMPANION_CLOUD_VERSION,
    DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
    MODEL_FAVORITES_APPLY,
    MODEL_FAVORITES_GET,
    ORCA_EXECUTION_DEVICES_CHANNEL,
    TASK_MIGRATION_CHANNEL,
    companionCloudCapsVersion,
    parseModelFavorites,
  } = await import('@cindy/device-link');
  const { normalizeMobileAgentCapabilities } = await import('@cindy/maker-shared/agent-capabilities');
  const { PROJECT_ALIASES_LIST_CHANNEL, parseHostProjectAliases } = await import('@cindy/maker-shared/mobile-home');
  const { SIDEBAR_GET_PROJECT_ORDER_CHANNEL, SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL, parseSyncedProjectOrderSnapshot } = await import('@cindy/maker-shared/project-order-sync');
  const { resolveWorktreeEligibility } = await import('@/session/newSessionWorktree');
  const { parseOrcaExecutionDevices } = await import('@/session/orcaTeam');

  const link = mock.createVisualMockDeviceLinkContext();
  const invoke = <T>(channel: string, args: unknown[] = []) => link.invoke<T>(mock.VISUAL_MOCK_DEVICE_ID, channel, args);

  const caps = normalizeMobileAgentCapabilities(await invoke('maker:get-capabilities', ['claude-code']));
  expect(caps).toMatchObject({
    hasFastMode: true,
    planModeSupported: true,
    supportsSessionAgentSwitch: true,
    supportsModelWindowSwitchGuard: true,
    supportsRemoteModelWindowRebuild: true,
    supportsOrcaWorkerPermissionMode: true,
    supportsOrcaWorkerUpdate: true,
    supportsOrcaWorkerAgentDevice: true,
    supportsOrcaWorkerModelGroup: true,
    supportsSideChatChildId: true,
    supportsOrcaAgentRelocation: true,
    supportsOrcaRemoteWorkerAgentRelocation: true,
    supportsScheduleAgentDeviceSelection: true,
    supportsScheduleModelGroup: true,
    supportsScheduleDesktopNotification: true,
  });
  expect(caps?.permissionModes.some((mode) => mode.id === 'plan')).toBe(false);

  const worktreeDetect = await invoke<import('@/device-link/mobileMakerTransport').MobileWorktreeDetectCwdResult>(
    'worktree:detect-cwd',
    [{ cwd: '/Users/demo/Projects/orbit-garden-zh' }],
  );
  expect(resolveWorktreeEligibility(worktreeDetect, '/Users/demo/Projects/orbit-garden-zh')).toEqual({
    status: 'eligible',
    baseRepo: '/Users/demo/Projects/orbit-garden-zh',
    sourceBranch: 'main',
  });
  const nestedDetect = await invoke<import('@/device-link/mobileMakerTransport').MobileWorktreeDetectCwdResult>(
    'worktree:detect-cwd',
    [{ cwd: '/repo/xdt-maker/apps/mobile' }],
  );
  expect(resolveWorktreeEligibility(nestedDetect, '/repo/xdt-maker/apps/mobile')).toEqual({
    status: 'eligible',
    baseRepo: '/repo/xdt-maker',
    sourceBranch: 'main',
  });
  const insideWorktreeDetect = await invoke<import('@/device-link/mobileMakerTransport').MobileWorktreeDetectCwdResult>(
    'worktree:detect-cwd',
    [{ cwd: '/repo/xdt-maker/.cindy-worktrees/demo-1' }],
  );
  expect(resolveWorktreeEligibility(insideWorktreeDetect, '/repo/xdt-maker/.cindy-worktrees/demo-1')).toEqual({
    status: 'ineligible',
    reason: 'alreadyInWorktree',
  });
  const nonRepoDetect = await invoke<import('@/device-link/mobileMakerTransport').MobileWorktreeDetectCwdResult>(
    'worktree:detect-cwd',
    [{ cwd: '/Users/demo/Projects' }],
  );
  expect(resolveWorktreeEligibility(nonRepoDetect, '/Users/demo/Projects')).toEqual({
    status: 'ineligible',
    reason: 'notGitRepo',
  });
  await expect(invoke('worktree:list-branches', [{ baseRepo: '/Users/demo/Projects' }])).rejects.toMatchObject({
    code: 'NOT_GIT_REPO',
  });
  expect(await invoke('worktree:create', [{
    sessionId: 's-non-repo',
    baseRepo: '/Users/demo/Projects',
    name: 'demo-bad',
    sourceBranch: 'main',
  }])).toMatchObject({ ok: false, error: { kind: 'not_git_repo' } });

  for (const workdir of ['/Users/demo/Projects/cindy-demo', '/Users/demo/Projects/orbit-garden-zh']) {
    expect(await invoke('file-browser:remote-op', [{ workdir, op: 'caps' }])).toEqual({
      ok: true,
      gzip: true,
      showIgnoredDirs: true,
      completeDirectoryListing: true,
      fileRead: true,
      dirExport: true,
      folderAttachment: true,
    });
  }

  expect(await invoke(DL_SESSION_REFERENCE_CAPABILITY_CHANNEL)).toEqual({ supported: true, version: 1 });
  expect(await invoke('maker:fork', [{ action: 'capabilities' }])).toEqual({ forkRequestVersion: 1, historyHandoff: true });
  const history = await invoke<RemoteMessage[]>('local-db:messages:list', ['ui-mock-rich-answer', { limit: 100 }]);
  const anchor = history.findIndex(row => row.role === 'assistant' && !!row.clientId);
  expect(anchor).toBeGreaterThanOrEqual(0);
  const forkReq = {
    version: 1 as const,
    requestId: '11111111-1111-4111-8111-111111111111',
    sourceSessionId: 'ui-mock-rich-answer',
    messageClientId: history[anchor]!.clientId,
  };
  expect(await invoke('maker:fork', [{ ...forkReq, action: 'status' }])).toEqual({ state: 'not-sent' });
  const forkCreated = await invoke<import('@cindy/maker-shared/fork-request').ForkReceipt<import('@/session/types').RemoteSession>>(
    'maker:fork',
    [{ ...forkReq, action: 'create' }],
  );
  expect(forkCreated).toMatchObject({
    state: 'complete',
    outcome: 'native',
    session: { parentSessionId: 'ui-mock-rich-answer', forkedAtMessageId: forkReq.messageClientId },
  });
  expect(await invoke('maker:fork', [{ ...forkReq, action: 'status' }])).toEqual(forkCreated);
  expect(await invoke('maker:fork', [{ ...forkReq, action: 'create' }])).toEqual(forkCreated);
  expect(await invoke('local-db:sessions:get', [forkCreated.session!.id])).toMatchObject({
    id: forkCreated.session!.id,
    parentSessionId: 'ui-mock-rich-answer',
  });
  const childId = forkCreated.session!.id;
  expect((await invoke<RemoteSession[]>('local-db:sessions:list', ['active'])).some(row => row.id === childId)).toBe(true);
  const childHistory = await invoke<RemoteMessage[]>('local-db:messages:list', [childId, { limit: 100 }]);
  expect(childHistory.map(row => [row.sessionId, row.clientId])).toEqual(
    history.slice(0, anchor + 1).map(row => [childId, row.clientId]),
  );
  const handoffReceipt = await invoke<import('@cindy/maker-shared/fork-request').ForkReceipt<import('@/session/types').RemoteSession>>(
    'maker:fork',
    [{
      version: 1,
      action: 'create',
      requestId: '22222222-2222-4222-8222-222222222222',
      sourceSessionId: 'ui-mock-rich-answer',
      messageClientId: forkReq.messageClientId,
      target: { agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', agentDeviceId: null },
    }],
  );
  expect(handoffReceipt).toMatchObject({
    state: 'complete',
    outcome: 'history-handoff',
    session: { agentKind: 'codex', model: 'gpt-5.4', parentSessionId: 'ui-mock-rich-answer' },
  });
  await expect(invoke('maker:fork', [{ ...forkReq, action: 'status', messageClientId: 'other-msg' }])).rejects.toMatchObject({
    code: 'INVALID_PARAMS',
  });
  expect(await invoke('model-groups:resolve', [{ existingSession: true }])).toMatchObject({
    supportsDeferredSessionSelection: true,
  });
  const migrationCaps = await invoke<{ supported?: boolean; teamMigration?: boolean; externalTranscripts?: boolean; copyEstimate?: boolean; projects?: string[] }>(
    TASK_MIGRATION_CHANNEL,
    [{ action: 'caps' }],
  );
  expect(migrationCaps).toMatchObject({
    supported: true,
    teamMigration: true,
    externalTranscripts: true,
    copyEstimate: true,
  });
  expect(migrationCaps.projects?.length).toBeGreaterThan(0);
  expect(migrationCaps.projects?.some((dir) => dir.includes('/dialogues/'))).toBe(false);
  expect(companionCloudCapsVersion(await invoke(COMPANION_CLOUD_CAPS_CHANNEL))).toBe(COMPANION_CLOUD_VERSION);
  const execDevices = parseOrcaExecutionDevices(await invoke(ORCA_EXECUTION_DEVICES_CHANNEL));
  expect(execDevices.length).toBeGreaterThan(0);
  expect(execDevices.every((device) => device.supported && device.supportsAgentDevice && device.supportsModelGroup)).toBe(true);

  expect(parseModelFavorites(await invoke(MODEL_FAVORITES_GET))).toEqual([]);
  const addedFavs = parseModelFavorites(await invoke(MODEL_FAVORITES_APPLY, [{
    kind: 'add',
    item: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5', agent: 'cc', effort: 'high' },
  }]));
  expect(addedFavs).toHaveLength(1);
  expect(parseSyncedProjectOrderSnapshot(await invoke(SIDEBAR_GET_PROJECT_ORDER_CHANNEL))).toMatchObject({
    authoritative: true,
    available: true,
  });
  const key = 'local:/Users/demo/Projects/design-system';
  const changePin = (pinned: boolean) => invoke(SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL, [{ projectPin: { projectKey: key, pinned } }]);
  await changePin(true);
  expect(parseSyncedProjectOrderSnapshot(await invoke(SIDEBAR_GET_PROJECT_ORDER_CHANNEL)).pinnedProjectKeys).toContain(key);
  expect(parseSyncedProjectOrderSnapshot(await link.invoke('another', SIDEBAR_GET_PROJECT_ORDER_CHANNEL, [])).pinnedProjectKeys).toEqual([]);
  await changePin(false);
  expect(parseHostProjectAliases(mock.VISUAL_MOCK_DEVICE_ID, await invoke(PROJECT_ALIASES_LIST_CHANNEL))).toBeInstanceOf(Map);

  const appsDir = await invoke<import('@/device-link/mobileMakerTransport').RemoteDirectoryListResult>(
    'fs:list-dir',
    [{ path: '/repo/xdt-maker/apps' }],
  );
  expect(appsDir.resolvedPath).toBe('/repo/xdt-maker/apps');
  expect(appsDir.parent).toBe('/repo/xdt-maker');
  expect(appsDir.entries.map((entry) => entry.name)).toEqual(['desktop', 'mobile']);

  const newProjectDir = '/Users/demo/Projects/new-project';
  expect(await invoke('fs:stat-path', [{ path: '/repo/xdt-maker/visual-report.md' }])).toEqual({
    kind: 'file',
    resolvedPath: '/repo/xdt-maker/visual-report.md',
  });
  expect(await invoke('fs:stat-path', [{ path: newProjectDir }])).toEqual({
    kind: 'missing',
    resolvedPath: newProjectDir,
  });
  expect(await invoke('fs:mkdir-p', [{ path: newProjectDir }])).toEqual({ resolvedPath: newProjectDir });
  expect(await invoke('fs:stat-path', [{ path: newProjectDir }])).toEqual({
    kind: 'dir',
    resolvedPath: newProjectDir,
  });
  const projectsDir = await invoke<import('@/device-link/mobileMakerTransport').RemoteDirectoryListResult>(
    'fs:list-dir',
    [{ path: '/Users/demo/Projects' }],
  );
  expect(projectsDir.entries.some((entry) => entry.name === 'new-project')).toBe(true);
});

it('switches a task onto a smart route the way the Host does: resolve, stage for the next send, then read it back', async () => {
  const mock = await import('@/debug/visualMock');
  const { remoteSessionStore } = await import('@/session/remoteSessionStore');
  const link = mock.createVisualMockDeviceLinkContext();
  const invoke = <T>(channel: string, args: unknown[] = []) => link.invoke<T>(mock.VISUAL_MOCK_DEVICE_ID, channel, args);
  const sessionId = 'ui-mock-rich-answer';
  const selection = { type: 'route', id: 'auto:anthropic::claude-opus-5-5' };

  expect(await invoke('model-groups:resolve', [{ selection, dryRun: true }])).not.toHaveProperty('outcome');
  expect(await invoke('model-groups:resolve', [{ selection, existingSession: true, context: { effort: 'xhigh' } }])).toMatchObject({
    outcome: 'routed',
    groupName: 'Anthropic',
    route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'xhigh' },
    modelName: 'Opus 5.5',
    supportsDeferredSessionSelection: true,
  });
  expect(await invoke('model-groups:resolve', [{ selection: { type: 'route', id: 'gone' } }])).toMatchObject({ outcome: 'missing' });

  expect(await invoke('model-groups:get-session-binding', [{ sessionId }])).toBeNull();
  expect(await invoke('model-groups:bind-session', [{ sessionId, selection, deferSelection: { effort: 'high', taskEffort: true } }]))
    .toEqual({ deferred: true });
  const staged = {
    selection, routeName: 'Anthropic', parentId: 'auto:anthropic', parentName: 'Anthropic',
    isSourceRoute: true, autoSwitch: true, pendingSwitch: true, deferredEffort: 'high',
  };
  expect(await invoke('model-groups:get-session-binding', [{ sessionId }])).toEqual(staged);
  expect(remoteSessionStore.applySessionPatch).toHaveBeenLastCalledWith(
    mock.VISUAL_MOCK_DEVICE_ID, sessionId, { modelGroupBinding: staged, agentSwitchIntent: null, pluginEngineSwitchIntent: null });
  expect(await invoke<RemoteSession>('local-db:sessions:get', [sessionId])).toMatchObject({ modelGroupBinding: staged });

  await invoke('maker:set-effort', [sessionId, 'low', { taskChoice: true }]);
  expect(await invoke('model-groups:get-session-binding', [{ sessionId }])).toMatchObject({ pendingSwitch: true, deferredEffort: 'low' });
  await invoke('maker:set-effort', [sessionId, '', { taskChoice: true }]);
  const { deferredEffort: _effort, ...route } = staged;
  expect(await invoke('model-groups:get-session-binding', [{ sessionId }])).toEqual(route);

  await invoke('maker:set-model', [sessionId, 'claude-haiku-5-5', 'anthropic']);
  expect(await invoke('model-groups:get-session-binding', [{ sessionId }])).toBeNull();
  expect(remoteSessionStore.applySessionPatch).toHaveBeenLastCalledWith(
    mock.VISUAL_MOCK_DEVICE_ID, sessionId, { modelGroupBinding: null, agentSwitchIntent: null, pluginEngineSwitchIntent: null });
  expect(await invoke('model-groups:get-session-binding', [{ sessionId: 'visual-pending' }])).toMatchObject({ isSourceRoute: true });
  expect(await invoke('model-groups:unbind-session', [{ sessionId: 'visual-pending' }])).toEqual({ ok: true, unbound: true });
  expect(await invoke('model-groups:unbind-session', [{ sessionId: 'visual-pending' }])).toEqual({ ok: true, unbound: false });
  expect(await invoke<RemoteSession>('local-db:sessions:get', ['visual-pending'])).toMatchObject({ modelGroupBinding: null });
});

it('keeps a model picked for the next message, as the Host does when it advertises window rebuilds', async () => {
  const mock = await import('@/debug/visualMock');
  const { remoteSessionStore } = await import('@/session/remoteSessionStore');
  const link = mock.createVisualMockDeviceLinkContext();
  const invoke = <T>(channel: string, args: unknown[] = []) => link.invoke<T>(mock.VISUAL_MOCK_DEVICE_ID, channel, args);
  const sessionId = 'ui-mock-rich-answer';
  const running = await invoke<RemoteSession>('local-db:sessions:get', [sessionId]);
  expect(await invoke('maker:get-session-agent-switch-intent', [sessionId])).toBeNull();

  const intent = { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: 'aggregator', effort: 'high' };
  expect(await invoke('maker:switch-session-agent', [sessionId, 'codex', 'gpt-5.5', 'aggregator', 'high', false])).toEqual({ deferred: true });
  expect(await invoke('maker:get-session-agent-switch-intent', [sessionId])).toEqual(intent);
  expect(await invoke<RemoteSession>('local-db:sessions:get', [sessionId])).toMatchObject({ agentSwitchIntent: intent, model: running.model });
  expect(remoteSessionStore.applySessionPatch).toHaveBeenLastCalledWith(
    mock.VISUAL_MOCK_DEVICE_ID, sessionId, { modelGroupBinding: null, agentSwitchIntent: intent, pluginEngineSwitchIntent: null });

  const engineId = 'acp-plugin:visual-antigravity:agy';
  expect(await invoke('maker:switch-session-agent', [sessionId, 'acp', 'gemini-4-neon', engineId, 'high', null])).toEqual({ deferred: true });
  expect(await invoke('maker:get-session-agent-switch-intent', [sessionId]))
    .toEqual({ targetAgentKind: 'acp', model: 'gemini-4-neon', providerId: engineId, effort: 'high' });
  expect(await invoke<RemoteSession>('local-db:sessions:get', [sessionId])).toMatchObject({
    agentSwitchIntent: null,
    pluginEngineSwitchIntent: { providerId: engineId, model: 'gemini-4-neon', effort: 'high' },
  });

  const selection = { type: 'route', id: 'auto:openai::gpt-6-sol' };
  await invoke('model-groups:bind-session', [{ sessionId, selection, deferSelection: {} }]);
  expect(await invoke('maker:get-session-agent-switch-intent', [sessionId])).toBeNull();
  await invoke('maker:switch-session-agent', [sessionId, 'codex', 'gpt-5.5', 'aggregator', 'high', false]);
  expect(await invoke('model-groups:get-session-binding', [{ sessionId }])).toBeNull();

  const runningAgent = running.agentKind === 'cc' ? 'claude-code' : running.agentKind;
  expect(await invoke('maker:switch-session-agent', [sessionId, runningAgent, running.model, running.providerId ?? null, null, false])).toEqual({});
  expect(await invoke('maker:get-session-agent-switch-intent', [sessionId])).toBeNull();
});

it.each(['target', 'phone'])('publishes simulated %s reconnect events to the device provider', async (scenario) => {
  vi.stubEnv('EXPO_PUBLIC_CINDY_MOBILE_PEER_UPDATE_RECONNECT', scenario);
  try {
    const mock = await import('@/debug/visualMock');
    const { PEER_APP_UPDATE_CHANNEL } = await import('@cindy/device-link');
    const deviceId = mock.VISUAL_MOCK_DEVICE_ID;
    const events: Array<[string, boolean | null, number | undefined, number]> = [];
    const unsubscribe = mock.subscribeVisualPeerReconnect(() => {
      const link = mock.createVisualMockDeviceLinkContext();
      events.push([link.status, link.getPresenceAvailability(deviceId), link.getDevicePresenceEpoch?.(deviceId), link.connectionEpoch]);
    });
    vi.useFakeTimers();
    try {
      const link = mock.createVisualMockDeviceLinkContext();
      await link.invoke(deviceId, PEER_APP_UPDATE_CHANNEL, [{ action: 'install', expectedVersion: '2.4.0' }]);
      await vi.advanceTimersByTimeAsync(7_000);
      await expect(link.invoke(deviceId, PEER_APP_UPDATE_CHANNEL, [{ action: 'status', forceRefresh: true }])).rejects.toMatchObject({
        code: scenario === 'phone' ? 'NOT_CONNECTED' : 'DEVICE_OFFLINE',
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(events).toEqual(scenario === 'phone'
        ? [['connecting', true, 1, 2], ['online', true, 1, 3]]
        : [['online', false, 2, 1], ['online', true, 3, 1]]);
      expect(await link.invoke(deviceId, PEER_APP_UPDATE_CHANNEL, [{ action: 'status', forceRefresh: true }])).toMatchObject({
        state: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', channelChecked: true,
      });
    } finally {
      unsubscribe();
    }
  } finally {
    vi.unstubAllEnvs();
  }
}, 30_000);
