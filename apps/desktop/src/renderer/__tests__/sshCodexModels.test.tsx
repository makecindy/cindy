// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSshCodexProviders } from '@/hooks/useSshCodexProviders';
import { loadSshSessionModelSelection } from '@/features/cc-agent/sshSessionModelSelection';
import { useSshCodexDraftSelection } from '@/features/cc-agent/useSshCodexDraftSelection';
import { sshNativeCodexProvider, sshModel } from '@/features/cc-agent/__tests__/sshModelFixtures';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { connectedProvidersForAgent } from '@cindy/model-providers';
import { mergeSshCodexCatalog } from '@/lib/sshCodexCatalog';
import { sshProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';

const list = vi.fn();
let statusChanged: (snapshot: RemoteHostSnapshot) => void;
beforeEach(() => {
  setDataOwnerGeneration('owner', 1);
  list.mockReset();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { remoteSsh: {
    listCodexModels: list,
    onStatusChanged: (callback: typeof statusChanged) => { statusChanged = callback; return vi.fn(); },
  } } });
});
afterEach(cleanup);
const providers = (model: string) => [sshNativeCodexProvider([sshModel(model)])];

it.each(['claude-code', 'pi'] as const)('does not re-enable suspended local %s routes when merging remote Codex', (agent) => {
  const local = { ...sshProvider('openai', [sshModel('local-model')], agent), suspended: true };
  const merged = mergeSshCodexCatalog([local], providers('remote-model'));
  expect(connectedProvidersForAgent(merged, agent)).toEqual([]);
  expect(connectedProvidersForAgent(merged, 'codex')[0].models.codex?.[0].id).toBe('remote-model');
});

describe('SSH Codex draft selection', () => {
  const catalog = [sshNativeCodexProvider([
    sshModel('remote-default', { supportsFastMode: true }),
    sshModel('other-model', { defaultEffort: 'low', supportsFastMode: true }),
  ])];

  it('uses remote defaults and retains explicit effort/Fast without persisting local preferences', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = renderHook(() => useSshCodexDraftSelection('a', catalog));
    expect(view.result.current.selection).toMatchObject({
      model: 'remote-default', effort: 'high', fastMode: false,
    });
    act(() => view.result.current.patch({ effort: 'low' }));
    view.rerender();
    expect(view.result.current.selection?.effort).toBe('low');
    act(() => view.result.current.patch({ fastMode: true }));
    expect(view.result.current.selection?.fastMode).toBe(true);
    act(() => view.result.current.patch({ model: 'other-model', effort: 'high', fastMode: 'ultrafast' }));
    expect(view.result.current.selection).toMatchObject({
      model: 'other-model', effort: 'high', fastMode: 'ultrafast',
    });
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });

  it('keeps a picker choice while its catalog loads, but does not reuse another host or account choice', () => {
    const view = renderHook(({ hostId, models }) => useSshCodexDraftSelection(hostId, models), {
      initialProps: { hostId: 'a', models: [] as typeof catalog },
    });
    act(() => view.result.current.patch({ model: 'other-model', effort: 'low', fastMode: true }));
    expect(view.result.current.selection).toBeNull();
    view.rerender({ hostId: 'a', models: catalog });
    expect(view.result.current.selection).toMatchObject({ model: 'other-model', effort: 'low', fastMode: true });
    view.rerender({ hostId: 'b', models: catalog });
    expect(view.result.current.selection).toMatchObject({ model: 'remote-default', effort: 'high', fastMode: false });
    act(() => view.result.current.patch({ effort: 'low', fastMode: true }));
    setDataOwnerGeneration('other', 2);
    view.rerender({ hostId: 'b', models: catalog });
    expect(view.result.current.selection).toMatchObject({ model: 'remote-default', effort: 'high', fastMode: false });
  });

  it('uses the remembered project choice until another project or explicit pick overrides it', () => {
    const preferred = { model: 'other-model', effort: 'low' as const, fastMode: true };
    const view = renderHook(
      ({ projectKey, chosen }: { projectKey: string; chosen: typeof preferred | null }) =>
        useSshCodexDraftSelection('a', catalog, { projectKey, preferred: chosen }),
      { initialProps: { projectKey: '/work/a', chosen: preferred as typeof preferred | null } },
    );
    expect(view.result.current.selection).toMatchObject({ model: 'other-model', effort: 'low', fastMode: true });
    view.rerender({ projectKey: '/work/b', chosen: null });
    expect(view.result.current.selection).toMatchObject({ model: 'remote-default', effort: 'high', fastMode: false });
    view.rerender({ projectKey: '/work/a', chosen: preferred });
    expect(view.result.current.selection).toMatchObject({ model: 'other-model', effort: 'low', fastMode: true });
    act(() => view.result.current.patch({ model: 'remote-default', effort: 'high', fastMode: false }));
    expect(view.result.current.selection).toMatchObject({ model: 'remote-default', effort: 'high', fastMode: false });
  });
});

describe('SSH Codex model discovery', () => {
  it.each([false, true])('retries initial discovery on first ready even when rejection is late (%s)', async (late) => {
    let reject!: (error: Error) => void;
    list.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }))
      .mockResolvedValue(providers('connected-model'));
    const view = renderHook(() => useSshCodexProviders('a'));
    if (!late) await act(async () => reject(new Error('connecting')));
    act(() => {
      statusChanged({ config: { id: 'a' }, status: 'ready' } as RemoteHostSnapshot);
      statusChanged({ config: { id: 'a' }, status: 'ready' } as RemoteHostSnapshot);
    });
    if (late) await act(async () => reject(new Error('connecting')));
    await waitFor(() => expect(view.result.current.status).toBe('ready'));
    expect(view.result.current.providers[0]?.models.codex?.[0].id).toBe('connected-model');
    expect(list).toHaveBeenCalledTimes(2);
  });
  it('keeps the catalog on repeated ready snapshots and reloads once on reconnect', async () => {
    list.mockResolvedValue(providers('remote-model'));
    const view = renderHook(() => useSshCodexProviders('a'));
    const status = (value: string) => statusChanged({ config: { id: 'a' }, status: value } as RemoteHostSnapshot);
    act(() => { status('ready'); status('ready'); });
    await waitFor(() => expect(view.result.current.status).toBe('ready'));
    const catalog = view.result.current.providers;
    act(() => { status('ready'); status('ready'); });
    expect(list).toHaveBeenCalledTimes(1);
    expect(view.result.current.providers).toBe(catalog);
    expect(view.result.current.status).toBe('ready');
    act(() => { status('disconnected'); status('connecting'); status('ready'); status('ready'); });
    await waitFor(() => expect(view.result.current.status).toBe('ready'));
    expect(list).toHaveBeenCalledTimes(2);
    act(() => view.result.current.refresh());
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
  });
  it('ignores late results from a previous host and invalidates on disconnect', async () => {
    let finish!: (value: ReturnType<typeof providers>) => void;
    list.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue(providers('host-b'));
    const view = renderHook(({ hostId }) => useSshCodexProviders(hostId), { initialProps: { hostId: 'a' } });
    view.rerender({ hostId: 'b' });
    await waitFor(() => expect(view.result.current.providers[0]?.models.codex?.[0].id).toBe('host-b'));
    await act(async () => { finish(providers('host-a')); });
    expect(view.result.current.providers[0].models.codex?.[0].id).toBe('host-b');
    act(() => statusChanged({ config: { id: 'b' }, status: 'disconnected' } as RemoteHostSnapshot));
    expect(view.result.current.status).toBe('error');
    expect(view.result.current.providers).toEqual([]);
    act(() => statusChanged({ config: { id: 'b' }, status: 'ready' } as RemoteHostSnapshot));
    await waitFor(() => expect(view.result.current.status).toBe('ready'));
  });
  it('drops a previous account response and allows explicit retry after a read failure', async () => {
    let finish!: (value: ReturnType<typeof providers>) => void;
    list.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue(providers('new'));
    const view = renderHook(() => useSshCodexProviders('a'));
    setDataOwnerGeneration('other', 2);
    view.rerender();
    await waitFor(() => expect(view.result.current.status).toBe('error'));
    await act(async () => finish(providers('old')));
    expect(view.result.current.providers).toEqual([]);
    act(() => view.result.current.refresh());
    await waitFor(() => expect(view.result.current.providers[0]?.models.codex?.[0].id).toBe('new'));
  });
  it('creates with the host default even if the controller has only a gateway or a failed catalog', async () => {
    list.mockResolvedValue(providers('remote-native'));
    const selection = await loadSshSessionModelSelection('builder', {
      providers: [], loading: false, loadFailed: true, agentKind: 'codex',
      preferred: { model: 'codex/local-model', providerId: 'xd', effort: 'medium', fastMode: true },
    });
    expect(list).toHaveBeenCalledWith('builder');
    expect(selection).toEqual({ ok: true, model: 'remote-native', providerId: 'openai', effort: 'high', fastMode: false });
  });
  it.each([
    [null, 'remote-default'], [null, 'also-available'],
    ['openai', 'remote-default'], ['openai', 'also-available'],
  ] as const)('ignores controller preferences for native source %s and model %s', async (providerId, model) => {
    list.mockResolvedValue([sshNativeCodexProvider([
      sshModel('remote-default', { supportsFastMode: true }),
      sshModel('also-available', { supportsFastMode: true }),
    ])]);
    const getPresetEffort = vi.fn(() => 'low' as const);
    const getPresetFast = vi.fn(() => true);
    const selection = await loadSshSessionModelSelection('builder', {
      providers: [], loading: false, loadFailed: false, agentKind: 'codex',
      preferred: { model, providerId, effort: 'low', fastMode: true },
      getPresetEffort, getPresetFast,
    });
    expect(selection).toEqual({
      ok: true, model: 'remote-default', providerId: 'openai', effort: 'high', fastMode: false,
    });
    expect(getPresetEffort).not.toHaveBeenCalled();
    expect(getPresetFast).not.toHaveBeenCalled();
  });
  it('honors a remembered project Codex model only when explicitly requested', async () => {
    list.mockResolvedValue([sshNativeCodexProvider([
      sshModel('remote-default'), sshModel('remembered', { supportsFastMode: true }),
    ])]);
    const args = {
      providers: [], loading: false, loadFailed: false, agentKind: 'codex' as const,
      preferred: { model: 'remembered', providerId: 'openai', effort: 'low' as const, fastMode: true },
    };
    expect(await loadSshSessionModelSelection('builder', { ...args, honorCodexPreferred: true }))
      .toEqual({ ok: true, model: 'remembered', providerId: 'openai', effort: 'low', fastMode: true });
    expect(await loadSshSessionModelSelection('builder', args))
      .toEqual({ ok: true, model: 'remote-default', providerId: 'openai', effort: 'high', fastMode: false });
    expect(await loadSshSessionModelSelection('builder', {
      ...args, preferred: { ...args.preferred, model: 'retired' }, honorCodexPreferred: true,
    })).toEqual({ ok: true, model: 'remote-default', providerId: 'openai', effort: 'low', fastMode: false });
  });
  it('fails creation without falling back to local models', async () => {
    list.mockRejectedValue(new Error('remote unavailable'));
    expect(await loadSshSessionModelSelection('builder', {
      providers: providers('controller-native'), loading: false, loadFailed: false, agentKind: 'codex',
      preferred: { model: 'controller-native', effort: 'low', fastMode: false },
    })).toEqual({ ok: false, reason: 'catalog-error' });
  });
});
