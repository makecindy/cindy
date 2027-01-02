import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { installGhostPageModelPicker } from '../ghostPageModelPicker.js';
import { createPluginWindowReplies, resolvePluginWindowReply } from '../pluginWindowRepliesCore.js';
import type { ProviderView } from '@cindy/model-providers';
import type { InstalledGhost } from '../../../shared/ghost.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { PluginTaskRoute } from '../../../shared/pluginTasks.js';
import type { PluginModelPickerRequest } from '../../../shared/pluginModelPicker.js';
import { GhostModelPicker, chooseModelPickerWindow, readPluginModelRouteCatalog, isGhostCardModelRouteAvailable, isPluginModelPickerRouteAvailable, isPluginRouteHarnessInstalled, setPluginRouteAgentStatusProvider } from '../ghostModelPicker.js';

import { createGhostNewTaskRouter } from '../ghostNewTaskRouteCore.js';
import type { GhostModelRoute, GhostControlPointResult } from '../../../shared/ghost.js';

const route: PluginTaskRoute = {
  agentKind: 'codex',
  providerId: 'mine',
  model: 'model',
  effort: 'high',
  fastMode: 'ultrafast',
};
function setup(supportsRouteTaskEffort = false) {
  let installation = 'owner-a:revision-1',
    now = 1_000;
  const ghost = { enabled: true, manifest: { name: 'Example' } } as InstalledGhost;
  const sent: PluginModelPickerRequest[] = [];
  const dismiss = vi.fn(),
    available = vi.fn(async () => true);
  let cancel!: () => void;
  const target = vi.fn(() => ({
    id: 7,
    supportsRemoteRoutes: true,
    dismiss,
    send: (request: PluginModelPickerRequest, close: () => void) => {
      sent.push(request);
      cancel = close;
      return true;
    },
  }));
  const picker = new GhostModelPicker({
    supportsRouteTaskEffort,
    getGhost: () => ghost,
    installation: () => installation,
    target,
    available,
    now: () => now,
  });
  return {
    picker,
    ghost,
    sent,
    dismiss,
    available,
    target,
    changeOwner: () => {
      installation = 'owner-b:revision-1';
    },
    advance: () => {
      now += 3_000;
    },
    close: () => cancel(),
  };
}
afterEach(() => vi.useRealTimers());

describe('plugin page picker bridge', () => {
  function page() {
    const h = setup();
    const guest = Object.assign(new EventEmitter(), {
      id: 42, ipc: Object.assign(new EventEmitter(), { handle: vi.fn() }),
      mainFrame: {}, isDestroyed: () => false, getZoomFactor: () => 1, focus: vi.fn(),
    });
    const host = Object.assign(new EventEmitter(), { id: 8, mainFrame: {}, isDestroyed: () => false, getZoomFactor: () => 1 });
    const replies = createPluginWindowReplies();
    const issueReply = (id: string, current: () => boolean) => replies.issue(host.mainFrame, 'picker', id, current, 90_000);
    const push = vi.fn();
    installGhostPageModelPicker({ guest: guest as unknown as WebContents, host: host as unknown as WebContents,
      instanceId: 'plugin', isCurrent: () => true, picker: () => h.picker, issueReply, push });
    const invoke = (options: unknown, frame = guest.mainFrame) => guest.ipc.handle.mock.calls[0][1](
      { sender: guest, senderFrame: frame }, options,
    ) as Promise<unknown>;
    const resolve = (document: object, raw: unknown) => resolvePluginWindowReply('ghosts:model-picker:resolve', raw, {
      document, replies, picker: (id, route, options) => h.picker.resolve(host.id, id, route, options),
      form: () => false, forge: () => false,
    });
    return { ...h, guest, host, push, invoke, resolve };
  }
  const anchor = { x: 12, y: 24, width: 140, height: 32 };
  it('uses the originating host and returns the full remote route through the guest request', async () => {
    const h = page();
    const result = h.invoke({ anchor });
    const presentation = h.push.mock.calls[0][1];
    expect(presentation).toMatchObject({ allowRemote: true, pageAnchor: { guestId: 42, rect: anchor } });
    expect(h.target).not.toHaveBeenCalled();
    const selected = { ...route, agentDeviceId: 'share:demo' };
    const reply = { requestId: presentation.requestId, route: selected };
    expect(await h.resolve({}, reply)).toEqual({ handled: false, accepted: false });
    expect(await h.resolve(h.host.mainFrame, reply)).toEqual({ handled: true, accepted: true });
    expect(await result).toEqual({ ok: true, route: selected });
    expect(h.guest.focus).toHaveBeenCalledOnce();
    expect(h.guest.listenerCount('did-start-navigation')).toBe(0);
  });
  it('rejects subframes, nonfinite anchors and arbitrary IPC options without showing a picker', async () => {
    const h = page();
    expect(await h.invoke({ anchor }, {})).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
    for (const value of [{ anchor: { ...anchor, x: NaN } }, { anchor, mobilePageId: 'another-page' },
      { anchor, allowRemote: 'yes' }, { anchor, clearOption: { label: '   ' } },
      { anchor, clearOption: { label: 'x'.repeat(81) } }, { anchor, clearOption: { label: 'ok', extra: 1 } }]) {
      expect(await h.invoke(value)).toMatchObject({ errorCode: 'INVALID_REQUEST' });
    }
    expect(h.push).not.toHaveBeenCalled();
  });
  it('supports optional clearOption on local page picker and rejects unauthorized clear replies', async () => {
    const h = page();
    const withoutClear = h.invoke({ anchor });
    const reqWithoutClear = h.push.mock.calls[0][1];
    expect(reqWithoutClear.clearOption).toBeUndefined();
    expect(await h.picker.resolve(8, reqWithoutClear.requestId, null, { cleared: true })).toEqual({
      handled: true,
      accepted: false,
    });
    expect(await h.picker.resolve(8, reqWithoutClear.requestId, null)).toEqual({ handled: true, accepted: true });
    expect(await withoutClear).toMatchObject({ ok: false, errorCode: 'CANCELLED' });

    const withClear = h.invoke({ anchor, clearOption: { label: ' 跟随当前任务 ', selected: true } });
    const reqWithClear = h.push.mock.calls[2][1];
    expect(reqWithClear.clearOption).toEqual({ label: '跟随当前任务', selected: true });
    expect(await h.picker.resolve(8, reqWithClear.requestId, route, { cleared: true })).toEqual({
      handled: true,
      accepted: false,
    });
    expect(await h.picker.resolve(8, reqWithClear.requestId, null, { cleared: true })).toEqual({
      handled: true,
      accepted: true,
    });
    expect(await withClear).toEqual({ ok: true, route: null, cleared: true });
  });
  it.each(['guest-navigation', 'host-navigation', 'page-scroll'])(
    'cancels %s without returning a route to a replacement document', async reason => {
      const h = page();
      const result = h.invoke({ anchor });
      if (reason === 'page-scroll') h.guest.ipc.emit('ghost-page:cancel-model-picker', { sender: h.guest, senderFrame: h.guest.mainFrame });
      else (reason === 'guest-navigation' ? h.guest : h.host).emit('did-start-navigation', {}, 'new-page', false, true);
      expect(await result).toMatchObject({ errorCode: 'CANCELLED' });
      expect(h.push).toHaveBeenLastCalledWith('ghosts:model-picker:dismissed', expect.anything());
      expect(h.guest.focus).not.toHaveBeenCalled();
    },
  );
});

describe('Host plugin model picker', () => {
  it('round trips the requested task effort separately from the concrete source effort', async () => {
    const h = setup(true);
    const initial = { ...route, modelGroup: 'writing', routeTaskEffort: 'xhigh' };
    const result = h.picker.request('plugin', { initial });
    const req = h.sent[0];
    expect(req).toMatchObject({ supportsRouteTaskEffort: true, initial });
    for (const invalid of [{ ...route, routeTaskEffort: 'high' }, { ...initial, routeTaskEffort: 'invalid' }]) {
      expect(await h.picker.resolve(7, req.requestId, invalid)).toEqual({ handled: true, accepted: false });
    }
    expect(h.available).not.toHaveBeenCalled();
    await h.picker.resolve(7, req.requestId, initial);
    expect(await result).toEqual({ ok: true, route: initial });
  });

  it('returns a complete configuration only to the originating installation after its Host window answers', async () => {
    const h = setup(),
      result = h.picker.request('plugin', { initial: route });
    const id = h.sent[0].requestId;
    expect(await h.picker.resolve(99, id, route)).toEqual({ handled: false, accepted: false });
    expect(await h.picker.resolve(7, 'other-request', route)).toEqual({
      handled: false,
      accepted: false,
    });
    expect(await h.picker.resolve(7, id, route)).toEqual({ handled: true, accepted: true });
    expect(await result).toEqual({ ok: true, route });
    expect(h.dismiss).toHaveBeenCalledWith(id);
    expect(await h.picker.resolve(7, id, route)).toEqual({ handled: false, accepted: false });
  });

  it('keeps the picker open when a source disappears and accepts a later valid selection', async () => {
    const h = setup(),
      result = h.picker.request('plugin');
    const id = h.sent[0].requestId;
    expect(await h.picker.resolve(7, id, { ...route, apiKey: 'private' })).toEqual({
      handled: true,
      accepted: false,
    });
    h.available.mockResolvedValueOnce(false);
    expect(await h.picker.resolve(7, id, route)).toEqual({ handled: true, accepted: false });
    expect(h.dismiss).not.toHaveBeenCalled();
    await h.picker.resolve(7, id, { ...route, providerId: 'replacement' });
    expect(await result).toEqual({ ok: true, route: { ...route, providerId: 'replacement' } });
  });

  it.each(['installation', 'page'] as const)(
    'does not deliver a route when %s changes during validation',
    async (boundary) => {
      const h = setup(),
        result = h.picker.request('plugin');
      const target = h.target.mock.results[0].value as { isCurrent?: () => boolean };
      h.available.mockImplementationOnce(async () => {
        if (boundary === 'installation') h.changeOwner();
        else target.isCurrent = () => false;
        return true;
      });
      expect(await h.picker.resolve(7, h.sent[0].requestId, route)).toEqual({
        handled: true,
        accepted: false,
      });
      expect(await result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    },
  );

  it.each(['cancel', 'page-abort', 'window-close', 'timeout'] as const)(
    'settles %s without returning a configuration',
    async (reason) => {
      vi.useFakeTimers();
      const h = setup(),
        controller = new AbortController();
      const result = h.picker.request('plugin', {}, () => true, controller.signal);
      if (reason === 'cancel') await h.picker.resolve(7, h.sent[0].requestId, null);
      else if (reason === 'page-abort') controller.abort();
      else if (reason === 'window-close') h.close();
      else vi.advanceTimersByTime(90_000);
      expect(await result).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
      expect(h.dismiss).toHaveBeenCalledWith(h.sent[0].requestId);
    },
  );

  it('discards a remote selection that finishes validation after cancellation', async () => {
    const h = setup();
    let finishValidation!: (value: boolean) => void;
    h.available.mockImplementationOnce(() => new Promise((done) => { finishValidation = done; }));
    const result = h.picker.request('plugin', { allowRemote: true });
    const id = h.sent[0].requestId;
    const selection = h.picker.resolve(7, id, { ...route, agentDeviceId: 'share:fixture' });
    expect(await h.picker.resolve(7, id, null)).toEqual({ handled: true, accepted: true });
    expect(await result).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    finishValidation(true);
    expect(await selection).toEqual({ handled: false, accepted: false });
    expect(h.dismiss).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('rejects malformed, disabled and concurrent requests but allows immediate reopening', async () => {
    const h = setup();
    expect(
      await h.picker.request('plugin', { initial: { ...route, endpoint: 'private' } }),
    ).toMatchObject({ errorCode: 'INVALID_REQUEST' });
    h.ghost.enabled = false;
    expect(await h.picker.request('plugin')).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
    h.ghost.enabled = true;
    const pending = h.picker.request('plugin');
    expect(await h.picker.request('other')).toMatchObject({ errorCode: 'BUSY' });
    h.picker.cancel();
    await pending;
    const reopened = h.picker.request('plugin');
    expect(h.sent).toHaveLength(2);
    await h.picker.resolve(7, h.sent[1].requestId, route);
    expect(await reopened).toEqual({ ok: true, route });
    h.target.mockReturnValueOnce(null as never);
    expect(await h.picker.request('plugin')).toMatchObject({ errorCode: 'UNAVAILABLE' });
  });

  it('forwards an explicit mobile origin without falling back to a local window', async () => {
    const h = setup();
    h.target.mockReturnValueOnce(null as never);
    expect(await h.picker.request('plugin', { mobilePageId: 'expired-phone-page' })).toMatchObject({
      errorCode: 'UNAVAILABLE',
    });
    expect(h.target).toHaveBeenCalledExactlyOnceWith('plugin', 'expired-phone-page');
  });
});

it('validates effort and Fast against the exact connected model and available engine', () => {
  const provider = {
    id: 'mine',
    source: 'user',
    connected: true,
    agents: ['codex'],
    routing: { codex: { enabled: true } },
    models: {
      codex: [
        {
          id: 'model',
          mode: 'chat',
          efforts: ['high'],
          supportsFastMode: true,
          supportsUltrafastMode: true,
        },
      ],
    },
  } as unknown as ProviderView;
  expect(isPluginModelPickerRouteAvailable(route, [provider], ['codex'])).toBe(true);
  for (const candidate of [
    { ...route, providerId: 'other' },
    { ...route, effort: 'low' },
  ])
    expect(isPluginModelPickerRouteAvailable(candidate, [provider], ['codex'])).toBe(false);
  expect(isPluginModelPickerRouteAvailable(route, [provider], [])).toBe(false);
  provider.models.codex![0].supportsUltrafastMode = false;
  expect(isPluginModelPickerRouteAvailable(route, [provider], ['codex'])).toBe(false);
  provider.connected = false;
  expect(
    isPluginModelPickerRouteAvailable({ ...route, fastMode: false }, [provider], ['codex']),
  ).toBe(false);
});

it('checks a card model at its own location: local catalog, or the offered remote location', async () => {
  const view = (models: string[]) => ({
    id: 'mine', source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: models.map((id) => ({ id, mode: 'chat', efforts: ['high'], supportsFastMode: true, supportsUltrafastMode: true })) },
  }) as unknown as ProviderView;
  const remoteViews = vi.fn(async (id: string) => [view(id === 'mac-mini' ? ['remote-model'] : [])]);
  const sources = {
    localViews: async () => [view(['model'])],
    localAgents: () => ['codex'],
    locations: async () => ({ locations: [{ agentDeviceId: 'mac-mini' }, { agentDeviceId: 'share:abc' }] }),
    remoteViews,
  };
  expect(await isGhostCardModelRouteAvailable(route, sources)).toBe(true);
  expect(await isGhostCardModelRouteAvailable({ ...route, model: 'remote-model', agentDeviceId: 'mac-mini' }, sources)).toBe(true);
  expect(await isGhostCardModelRouteAvailable({ ...route, model: 'remote-model', agentDeviceId: 'mac-mini' }, { ...sources, localAgents: () => [] })).toBe(true);
  expect(await isGhostCardModelRouteAvailable({ ...route, agentDeviceId: 'mac-mini' }, sources)).toBe(false);
  expect(await isGhostCardModelRouteAvailable({ ...route, model: 'remote-model', agentDeviceId: 'offline-mac' }, sources)).toBe(false);
  expect(remoteViews).not.toHaveBeenCalledWith('offline-mac');
  expect(await isGhostCardModelRouteAvailable({ ...route, agentDeviceId: 'mac-mini' }, { ...sources, locations: null })).toBe(false);
});

it('checks local and remote plugin-engine (acp) card and picker routes against offered plugin engines', async () => {
  const localEngine: PluginEngineView = {
    key: 'antigravity:agy',
    providerId: 'acp-plugin:antigravity:agy',
    ghostId: 'antigravity',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
    permissionModes: [],
    defaultPermissionMode: 'ask',
  };
  const remoteEngine: PluginEngineView = {
    ...localEngine,
    models: [{ id: 'gemini-remote', displayName: 'Gemini Remote', efforts: ['high'] }],
  };
  const acpRoute = {
    agentKind: 'acp' as const,
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    effort: 'high',
    fastMode: false as const,
  };
  const sources = {
    localViews: async () => [],
    localAgents: () => [],
    localPluginEngines: vi.fn(async () => [localEngine]),
    locations: async () => ({ locations: [{ agentDeviceId: 'mac-mini' }] }),
    remoteViews: async () => [],
    remotePluginEngines: vi.fn(async () => [remoteEngine]),
  };
  expect(isPluginModelPickerRouteAvailable(acpRoute, [], [], [localEngine])).toBe(true);
  expect(isPluginModelPickerRouteAvailable({ ...acpRoute, fastMode: true }, [], [], [localEngine])).toBe(false);
  expect(isPluginModelPickerRouteAvailable({ ...acpRoute, effort: 'xhigh' }, [], [], [localEngine])).toBe(false);
  expect(isPluginModelPickerRouteAvailable({ ...acpRoute, model: 'missing' }, [], [], [localEngine])).toBe(false);
  expect(isPluginModelPickerRouteAvailable(acpRoute, [], [], [{ ...localEngine, suspended: true }])).toBe(false);
  expect(await isGhostCardModelRouteAvailable(acpRoute, sources)).toBe(true);
  expect(sources.localPluginEngines).toHaveBeenCalledWith(acpRoute.providerId, acpRoute.model);
  expect(await isGhostCardModelRouteAvailable({ ...acpRoute, model: 'gemini-remote', agentDeviceId: 'mac-mini' }, sources)).toBe(true);
  expect(await isGhostCardModelRouteAvailable({ ...acpRoute, model: 'gemini-4-neon', agentDeviceId: 'mac-mini' }, sources)).toBe(false);
  expect(await isGhostCardModelRouteAvailable({ ...acpRoute, model: 'gemini-remote', agentDeviceId: 'offline-mac' }, sources)).toBe(false);
});

describe('chooseModelPickerWindow', () => {
  it('uses the focused window only when usable, otherwise the first visible app window', () => {
    const hidden = { id: 'prewarmed', usable: false }, main = { id: 'main', usable: true };
    const usable = (w: { usable: boolean }) => w.usable;
    expect(chooseModelPickerWindow(hidden, [hidden, main], usable)).toBe(main);
    expect(chooseModelPickerWindow(null, [hidden, main], usable)).toBe(main);
    expect(chooseModelPickerWindow(main, [hidden, main], usable)).toBe(main);
    expect(chooseModelPickerWindow(null, [hidden], usable)).toBeUndefined();
  });
});

it('reports a routed Harness as missing only when the host says so', async () => {
  setPluginRouteAgentStatusProvider(async (agent) => ({ binaryReady: agent !== 'codex' }));
  expect(await isPluginRouteHarnessInstalled('codex')).toBe(false);
  expect(await isPluginRouteHarnessInstalled('pi')).toBe(true);
  setPluginRouteAgentStatusProvider(async () => { throw new Error('status failed'); });
  expect(await isPluginRouteHarnessInstalled('codex')).toBe(true);
  setPluginRouteAgentStatusProvider(async () => ({ binaryReady: false }));
  expect(await isPluginRouteHarnessInstalled('claude-code')).toBe(true);
});

it.each([
  ['local with supported effort', undefined, 'high', true, true, true, 'route', 'routed', 'high'],
  ['unavailable effort is dropped', undefined, 'max', true, true, true, 'route', 'routed', undefined],
  ['keeps the exact device', 'device-b', 'high', true, true, true, 'route', 'routed', 'high'],
  ['keeps the exact share', 'share:fixture', 'high', true, true, true, 'route', 'routed', 'high'],
  ['missing remote Harness', 'share:fixture', 'high', false, true, true, 'route', 'unavailable-route', undefined],
  ['revoked device with a local namesake', 'device-b', 'high', true, false, true, 'route', 'unavailable-route', undefined],
  ['withdrawn plugin model', undefined, undefined, true, true, false, 'route', 'failed', undefined],
  ['no opinion', undefined, undefined, true, true, true, 'allow', 'no-opinion', undefined],
  ['dispatch failed', undefined, undefined, true, true, true, 'block', 'failed', undefined],
] as const)('new-task decision: %s', async (_name, device, effort, binaryReady, offered, published, action, outcome, expectedEffort) => {
  const target: GhostModelRoute = { agentKind: 'pi', providerId: 'mine', model: 'model',
    ...(device && { agentDeviceId: device }), ...(effort && { effort }) };
  const view = (name: string) => ({
    id: 'mine', source: 'user', connected: true, agents: ['pi'], routing: { pi: { enabled: true } },
    models: { pi: [{ id: 'model', name, mode: 'chat', efforts: ['high'] }] },
  }) as unknown as ProviderView;
  const ghost = {
    enabled: true, manifest: { id: 'plugin', name: 'Example' },
    approval: { state: 'approved', revision: 'fixture-revision' },
  } as InstalledGhost;
  const verdict = { action, route: target, ghostName: 'Example', ghostId: 'plugin', reason: 'fixture' } as GhostControlPointResult;
  const localStatus = vi.fn(async () => ({ binaryReady }));
  const remoteStatus = vi.fn(async () => ({ binaryReady }));
  setPluginRouteAgentStatusProvider(localStatus);
  const ports = {
    ownerScope: () => 'owner',
    findPlugin: () => ghost,
    readPublishedModels: () => published ? [{ id: 'auto' }] : [],
    screen: vi.fn(async () => verdict),
    localViews: async () => [view('Local model')],
    localAgents: () => ['pi'],
    remoteViews: vi.fn(async () => offered ? [view('Remote model')] : []),
    harnessInstalled: (agent: 'claude-code' | 'codex' | 'pi', deviceId?: string) =>
      isPluginRouteHarnessInstalled(agent, deviceId, remoteStatus),
    recordUsage: vi.fn(),
    warn() {},
  };
  const run = createGhostNewTaskRouter(ports);
  const base = { agentKind: 'pi', providerId: 'mine', model: 'model' } as const;
  const result = await run('plugin', { modelId: 'auto', route: base, text: 'fixture', attachmentCount: 0 });
  if (outcome === 'routed') {
    expect(result).toEqual({ outcome, pluginName: 'Example', modelName: device ? 'Remote model' : 'Local model',
      reason: 'fixture', route: { ...base, ...(device && { agentDeviceId: device }), ...(expectedEffort && { effort: expectedEffort }) } });
  } else {
    expect(result).toEqual({ outcome: 'kept', pluginName: 'Example', why: outcome, modelName: 'Local model' });
  }
  expect(ports.screen).toHaveBeenCalledTimes(published ? 1 : 0);
  expect(ports.recordUsage).toHaveBeenCalledTimes(outcome === 'routed' ? 1 : 0);
  expect(ports.remoteViews.mock.calls).toEqual(device ? [[device]] : []);
  expect(remoteStatus.mock.calls).toEqual(device ? [[device, 'pi']] : []);
  expect(localStatus).toHaveBeenCalledTimes(!device && action === 'route' && published ? 1 : 0);
});

it('reads only the selected share and never falls back to a local namesake', async () => {
  const local = vi.fn(async () => [{ id: 'local' }] as ProviderView[]);
  const remote = vi.fn(async () => [] as ProviderView[]);
  expect(await readPluginModelRouteCatalog({ agentDeviceId: 'share:fixture' }, {
    local, remote, localAgents: () => ['codex'],
  })).toMatchObject({ views: [] });
  expect(remote).toHaveBeenCalledWith('share:fixture');
  expect(local).not.toHaveBeenCalled();
  expect(await readPluginModelRouteCatalog({ agentDeviceId: 'share:fixture' }, {
    local, localAgents: () => ['codex'],
  })).toMatchObject({ views: [] });
  remote.mockRejectedValueOnce(new Error('share revoked'));
  await expect(readPluginModelRouteCatalog({ agentDeviceId: 'share:fixture' }, {
    local, remote, localAgents: () => ['codex'],
  })).rejects.toThrow('share revoked');
  expect(local).not.toHaveBeenCalled();
});

it('requires remote opt-in and keeps the complete share location in the accepted reply', async () => {
  const h = setup();
  const remote = { ...route, agentDeviceId: 'share:fixture' };
  const localResult = h.picker.request('plugin');
  expect(await h.picker.resolve(7, h.sent[0].requestId, remote)).toEqual({ handled: true, accepted: false });
  h.close();
  await localResult;
  h.advance();
  const remoteResult = h.picker.request('plugin', { allowRemote: true, initial: remote });
  expect(h.sent[1].allowRemote).toBe(true);
  expect(await h.picker.resolve(7, h.sent[1].requestId, remote)).toEqual({ handled: true, accepted: true });
  expect(await remoteResult).toEqual({ ok: true, route: remote });
});

describe('decision model picker bridge', () => {
  const anchor = { x: 10, y: 20, width: 160, height: 32 };
  const localItem = {
    model: 'gpt-6-luna',
    providerId: 'openai',
    name: 'GPT-6 Luna · OpenAI',
    modelName: 'GPT-6 Luna',
    groupName: 'OpenAI',
    source: 'own' as const,
    subscription: true,
    agentKind: 'codex' as const,
  };
  const cindyItem = {
    model: 'typesafe/jev-1.14',
    providerId: 'xd',
    name: 'Jev 1.14',
    modelName: 'Jev 1.14',
    groupName: 'Cindy AI',
    source: 'cindy' as const,
    subscription: false,
    agentKind: 'codex' as const,
  };
  const remoteItem = {
    model: 'gpt-6.2-sol',
    providerId: 'openai-host',
    name: 'GPT-6.2-Sol · Team OpenAI',
    modelName: 'GPT-6.2-Sol',
    groupName: 'Team OpenAI',
    source: 'remote' as const,
    subscription: true,
    agentKind: 'codex' as const,
    agentDeviceId: 'share:team',
    deviceName: 'Team OpenAI · Alice',
    shared: true,
  };

  function decisionPage(approved = true) {
    let installation = 'owner-a:rev-1';
    let localModels = [localItem, cindyItem];
    let liveRemoteModels: (typeof remoteItem)[] = [remoteItem];
    let resolveRemote!: (items: typeof remoteItem[]) => void;
    let firstRemoteCall = true;
    const listRemoteDecisionModels = vi.fn((deviceId?: string) => {
      if (firstRemoteCall && deviceId === undefined) {
        firstRemoteCall = false;
        return new Promise<typeof remoteItem[]>((resolve) => { resolveRemote = resolve; });
      }
      return Promise.resolve(
        deviceId === undefined
          ? liveRemoteModels
          : liveRemoteModels.filter((item) => item.agentDeviceId === deviceId),
      );
    });
    const ghost = {
      enabled: true,
      manifest: {
        id: 'plugin',
        name: 'Feishu Pro',
        cindy: { models: approved ? ['decisions'] : [] },
      },
      approval: { state: 'approved' },
      approvedCindyModelActions: approved ? ['decisions'] : [],
    } as unknown as InstalledGhost;
    const picker = new GhostModelPicker({
      getGhost: () => ghost,
      installation: () => installation,
      target: () => null,
      available: async () => true,
      listLocalDecisionModels: () => localModels,
      listRemoteDecisionModels,
    });
    const guest = Object.assign(new EventEmitter(), {
      id: 55,
      ipc: Object.assign(new EventEmitter(), { handle: vi.fn() }),
      mainFrame: {},
      isDestroyed: () => false,
      getZoomFactor: () => 1,
      focus: vi.fn(),
    });
    const host = Object.assign(new EventEmitter(), {
      id: 9,
      mainFrame: {},
      isDestroyed: () => false,
      getZoomFactor: () => 1,
    });
    const push = vi.fn();
    const replies = createPluginWindowReplies();
    const issueReply = vi.fn((id: string, current: () => boolean) => replies.issue(host.mainFrame, 'picker', id, current, 90_000));
    installGhostPageModelPicker({
      guest: guest as unknown as WebContents,
      host: host as unknown as WebContents,
      instanceId: 'plugin',
      isCurrent: () => true,
      picker: () => picker,
      issueReply,
      push,
    });
    const invoke = (options: unknown) =>
      guest.ipc.handle.mock.calls[0][1]({ sender: guest, senderFrame: guest.mainFrame }, options) as Promise<unknown>;
    return {
      picker,
      guest,
      host,
      push,
      replies,
      issueReply,
      invoke,
      listRemoteDecisionModels,
      finishRemote: (items: typeof remoteItem[]) => {
        liveRemoteModels = items;
        resolveRemote(items);
      },
      setRemoteModels: (next: typeof remoteItem[]) => { liveRemoteModels = next; },
      setLocalModels: (next: typeof localModels) => { localModels = next; },
      changeOwner: () => { installation = 'owner-b:rev-1'; },
    };
  }

  it('denies decision model picker when plugin lacks decisions approval', async () => {
    const h = decisionPage(false);
    expect(await h.invoke({ kind: 'decisions', anchor })).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
    expect(h.push).not.toHaveBeenCalled();
  });

  it('validates extraOptions, initial, and remote opt-out strictly', async () => {
    const h = decisionPage(true);
    for (const bad of [
      { kind: 'decisions', anchor, extraOptions: 'bad' },
      { kind: 'decisions', anchor, extraOptions: [{ id: 'a', label: 'A' }, { id: 'a', label: 'Dup' }] },
      { kind: 'decisions', anchor, extraOptions: [{ id: 'a', label: '   ' }] },
      { kind: 'decisions', anchor, extraOptions: Array.from({ length: 9 }, (_, i) => ({ id: `x${i}`, label: `X${i}` })) },
      { kind: 'decisions', anchor, initial: { model: '' } },
      { kind: 'decisions', anchor, allowRemote: false, initial: { model: 'm', providerId: 'p', agentDeviceId: 'share:team' } },
    ]) {
      expect(await h.invoke(bad)).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
    }
    expect(h.push).not.toHaveBeenCalled();
  });

  it('opens immediately with local models, streams remote models in place, and resolves selected remote model', async () => {
    const h = decisionPage(true);
    const pending = h.invoke({
      kind: 'decisions',
      anchor,
      allowRemote: true,
      extraOptions: [
        { id: 'jev', label: 'jev · 自己的 TypeSafe Key', description: '使用自有 Key', selected: true },
      ],
    });
    expect(h.push).toHaveBeenCalledTimes(1);
    const first = h.push.mock.calls[0][1];
    expect(first).toMatchObject({
      kind: 'decisions',
      allowRemote: true,
      remoteLoading: true,
      models: [localItem, cindyItem],
      extraOptions: [{ id: 'jev', label: 'jev · 自己的 TypeSafe Key', description: '使用自有 Key', selected: true }],
      pageAnchor: { guestId: 55, rect: anchor },
    });
    h.finishRemote([remoteItem]);
    await vi.waitFor(() => expect(h.push).toHaveBeenCalledTimes(2));
    const updated = h.push.mock.calls[1][1];
    expect(updated).toMatchObject({
      kind: 'decisions',
      requestId: first.requestId,
      remoteLoading: false,
      models: [localItem, cindyItem, remoteItem],
    });
    expect(h.issueReply).toHaveBeenCalledExactlyOnceWith(first.requestId, expect.any(Function));
    expect(
      await resolvePluginWindowReply('ghosts:model-picker:resolve', {
        requestId: first.requestId,
        route: null,
        decisionChoice: {
          kind: 'model',
          model: remoteItem.model,
          providerId: remoteItem.providerId,
          agentDeviceId: remoteItem.agentDeviceId,
        },
      }, {
        document: h.host.mainFrame, replies: h.replies,
        picker: (id, route, options) => h.picker.resolve(h.host.id, id, route, options),
        form: () => false, forge: () => false,
      }),
    ).toEqual({ handled: true, accepted: true });
    expect(await pending).toEqual({
      ok: true,
      selection: {
        model: remoteItem.model,
        providerId: remoteItem.providerId,
        name: remoteItem.name,
        source: 'remote',
        subscription: true,
        agentDeviceId: remoteItem.agentDeviceId,
        deviceName: remoteItem.deviceName,
        shared: true,
      },
    });
  });

  it('re-validates local models live and accepts only declared extraOptions and clearOption', async () => {
    const h = decisionPage(true);
    const pending = h.invoke({
      kind: 'decisions',
      anchor,
      allowRemote: false,
      extraOptions: [{ id: 'oneshot', label: '快问快答', selected: false }],
      clearOption: { label: '恢复默认', selected: false },
    });
    const req = h.push.mock.calls[0][1];
    expect(h.listRemoteDecisionModels).not.toHaveBeenCalled();
    expect(req.remoteLoading).toBeUndefined();
    h.setLocalModels([cindyItem]);
    expect(
      await h.picker.resolve(9, req.requestId, null, {
        decisionChoice: { kind: 'model', model: localItem.model, providerId: localItem.providerId },
      }),
    ).toEqual({ handled: true, accepted: false });
    expect(
      await h.picker.resolve(9, req.requestId, null, {
        decisionChoice: { kind: 'extra', id: 'unknown' },
      }),
    ).toEqual({ handled: true, accepted: false });
    expect(
      await h.picker.resolve(9, req.requestId, null, {
        decisionChoice: { kind: 'extra', id: 'oneshot' },
      }),
    ).toEqual({ handled: true, accepted: true });
    expect(await pending).toEqual({ ok: true, selection: null, extraOptionId: 'oneshot' });
  });

  it('drops stale remote updates when owner changes mid-pick', async () => {
    const h = decisionPage(true);
    const pending = h.invoke({ kind: 'decisions', anchor, allowRemote: true });
    expect(h.push).toHaveBeenCalledTimes(1);
    h.changeOwner();
    h.finishRemote([remoteItem]);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(h.push).toHaveBeenLastCalledWith('ghosts:model-picker:dismissed', expect.anything());
  });

  it('rechecks remote decision models live before accepting and rejects revoked or owner-changed selections', async () => {
    const h = decisionPage(true);
    const pending = h.invoke({ kind: 'decisions', anchor, allowRemote: true });
    const req = h.push.mock.calls[0][1];
    h.finishRemote([remoteItem]);
    await vi.waitFor(() => expect(h.push).toHaveBeenCalledTimes(2));

    h.setRemoteModels([]);
    expect(
      await h.picker.resolve(9, req.requestId, null, {
        decisionChoice: {
          kind: 'model',
          model: remoteItem.model,
          providerId: remoteItem.providerId,
          agentDeviceId: remoteItem.agentDeviceId,
        },
      }),
    ).toEqual({ handled: true, accepted: false });
    expect(h.listRemoteDecisionModels).toHaveBeenLastCalledWith(remoteItem.agentDeviceId);

    let finishRecheck!: (items: typeof remoteItem[]) => void;
    h.listRemoteDecisionModels.mockImplementationOnce(
      () => new Promise<typeof remoteItem[]>((resolve) => { finishRecheck = resolve; }),
    );
    const recheckPromise = h.picker.resolve(9, req.requestId, null, {
      decisionChoice: {
        kind: 'model',
        model: remoteItem.model,
        providerId: remoteItem.providerId,
        agentDeviceId: remoteItem.agentDeviceId,
      },
    });
    h.changeOwner();
    finishRecheck([remoteItem]);
    expect(await recheckPromise).toEqual({ handled: true, accepted: false });
    expect(await pending).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });
});
