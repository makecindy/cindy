/** Test value: new public request/resolve round trip, not covered by the read-only catalog tests.
 * Protects plugin-security §3/§5 and Electron §5: minimal foreign-window answer, account switch
 * during async validation, revoked source and closed page must never deliver a route. Tier: unit.
 * No Electron, user data, network or real waits; routing source is read once as a fixture.
 * Standalone wall time: 1.09s (2026-11-02).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { installGhostPageModelPicker } from '../ghostPageModelPicker.js';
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
function setup() {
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

// Test value: the approved page's real IPC handler must address its own host, default to all
// sources and revoke in-flight requests on navigation. The logic-page tests don't cover guest
// frame/anchor validation. Minimal input: one attached guest and a same-ID remote provider. Tier: unit.
describe('plugin page picker bridge', () => {
  function page() {
    const h = setup();
    const guest = Object.assign(new EventEmitter(), {
      id: 42, ipc: Object.assign(new EventEmitter(), { handle: vi.fn() }),
      mainFrame: {}, isDestroyed: () => false, getZoomFactor: () => 1, focus: vi.fn(),
    });
    const host = Object.assign(new EventEmitter(), { id: 8, isDestroyed: () => false, getZoomFactor: () => 1 });
    const push = vi.fn();
    installGhostPageModelPicker({ guest: guest as unknown as WebContents, host: host as unknown as WebContents,
      instanceId: 'plugin', isCurrent: () => true, picker: () => h.picker, push });
    const invoke = (options: unknown, frame = guest.mainFrame) => guest.ipc.handle.mock.calls[0][1](
      { sender: guest, senderFrame: frame }, options,
    ) as Promise<unknown>;
    return { ...h, guest, host, push, invoke };
  }
  const anchor = { x: 12, y: 24, width: 140, height: 32 };
  it('uses the originating host and returns the full remote route through the guest request', async () => {
    const h = page();
    const result = h.invoke({ anchor });
    const presentation = h.push.mock.calls[0][1];
    expect(presentation).toMatchObject({ allowRemote: true, pageAnchor: { guestId: 42, rect: anchor } });
    expect(h.target).not.toHaveBeenCalled();
    const selected = { ...route, agentDeviceId: 'share:demo' };
    expect(await h.picker.resolve(7, presentation.requestId, selected)).toEqual({ handled: false, accepted: false });
    expect(await h.picker.resolve(8, presentation.requestId, selected)).toEqual({ handled: true, accepted: true });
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

  // #8964: cancellation must win over an already-running remote availability check.
  // Existing cancellation cases resolve before validation starts. Tier: unit, no real waiting.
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

  // Regression: the inherited directory-picker cooldown blocked normal rapid close/reopen
  // and switching between the page popover and dialog. Keep the clock fixed to catch it. Tier: unit.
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

// Rule: the card dropdown also offers other computers and shared providers. A remote pick must be a
// location that is currently offered, and the model must be in that location's remotely callable catalog.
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
  // Remote engines are judged by the remote catalog, not by what is installed here.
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
    localPluginEngines: () => [localEngine],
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
  expect(await isGhostCardModelRouteAvailable({ ...acpRoute, model: 'gemini-remote', agentDeviceId: 'mac-mini' }, sources)).toBe(true);
  expect(await isGhostCardModelRouteAvailable({ ...acpRoute, model: 'gemini-4-neon', agentDeviceId: 'mac-mini' }, sources)).toBe(false);
  expect(await isGhostCardModelRouteAvailable({ ...acpRoute, model: 'gemini-remote', agentDeviceId: 'offline-mac' }, sources)).toBe(false);
});

// Unit: after a first successful pick, "choose a model" on a PR card stopped opening the picker.
// The request went to a pre-warmed hidden app window (still an app window) and timed out unseen.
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

// Rule: a plugin model must never stop the message. A Harness that is not installed makes the send
// gate block with a dialog, so the route falls back; a failed check is left to that gate.
it('reports a routed Harness as missing only when the host says so', async () => {
  setPluginRouteAgentStatusProvider(async (agent) => ({ binaryReady: agent !== 'codex' }));
  expect(await isPluginRouteHarnessInstalled('codex')).toBe(false);
  expect(await isPluginRouteHarnessInstalled('pi')).toBe(true);
  setPluginRouteAgentStatusProvider(async () => { throw new Error('status failed'); });
  expect(await isPluginRouteHarnessInstalled('codex')).toBe(true);
  setPluginRouteAgentStatusProvider(async () => ({ binaryReady: false }));
  expect(await isPluginRouteHarnessInstalled('claude-code')).toBe(true);
});

// Characterize the Desktop new-task decision (PR #8460). The ports stand in for
// the installed plugin, the shared gateway and real catalog I/O. Tier: unit.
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

// Bug: plugin routing validated only the local catalog; a share with the same provider/model
// could either disappear or run locally. Exact source catalog is observable through acceptance.
// Existing availability fixtures cover only local views. Minimal input: share route + local namesake.
// Tier: unit; no network or Electron.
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

// Old callers use this picker to create local plugin tasks. Remote answers are accepted only
// after explicit opt-in, so adding route sources cannot change their execution contract. Tier: unit.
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
