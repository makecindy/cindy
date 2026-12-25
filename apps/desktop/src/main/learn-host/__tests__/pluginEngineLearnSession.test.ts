import { describe, expect, it, vi } from 'vitest';

import { createPluginEngineLearnSession } from '../pluginEngineLearnSession';

describe('createPluginEngineLearnSession', () => {
  const opts = { id: 'learn-1', workingDir: '/staging/learn-1', title: 'Learn' };
  const provider = 'acp-plugin:agy:agy';

  function fixture(admitted = { model: 'gemini-3-pro', effort: 'high', permissionMode: 'default' }) {
    const order: string[] = [];
    const deps = {
      maker: { createSession: vi.fn(async () => { order.push('create'); return { id: opts.id } as never; }) },
      admitPluginEngine: vi.fn(async () => admitted),
      assertCurrent: vi.fn<() => void>(),
      setSessionProvider: vi.fn(() => { order.push('provider'); }),
    };
    return { deps, order };
  }

  it('distills on the same plugin engine and model, asking for each action', async () => {
    const { deps, order } = fixture();
    await createPluginEngineLearnSession(deps, opts, { model: 'gemini-3-pro', effort: 'high' }, provider);
    expect(deps.admitPluginEngine).toHaveBeenCalledWith({ providerId: provider, model: 'gemini-3-pro', effort: 'high',
      permissionMode: 'default' });
    expect(deps.maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      id: 'learn-1', agentKind: 'acp', providerId: provider, model: 'gemini-3-pro', effort: 'high',
      permissionMode: 'default', fastMode: false, workingDir: '/staging/learn-1',
    }));
    expect(order).toEqual(['provider', 'create']);
  });

  it('never distills with full access, even when the engine would start there', async () => {
    const { deps } = fixture({ model: 'm', effort: '', permissionMode: 'bypassPermissions' });
    await expect(createPluginEngineLearnSession(deps, opts, {}, provider)).rejects.toThrow('plugin engine');
    expect(deps.setSessionProvider).not.toHaveBeenCalled();
    expect(deps.maker.createSession).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'owner changed'])('stops before binding a provider when admission fails: %s', async reason => {
    const { deps } = fixture();
    deps.admitPluginEngine.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (reason === 'unavailable') throw new Error(reason);
      deps.assertCurrent.mockImplementation(() => { throw new Error(reason); });
      return { model: 'm', effort: 'high', permissionMode: 'default' };
    });
    await expect(createPluginEngineLearnSession(deps, opts, {}, provider)).rejects.toThrow(reason);
    expect(deps.setSessionProvider).not.toHaveBeenCalled();
    expect(deps.maker.createSession).not.toHaveBeenCalled();
  });

  it('keeps an engine on another computer there, without checking this computer’s engines', async () => {
    const { deps } = fixture();
    await createPluginEngineLearnSession(deps, opts, { model: 'gemini-3-pro', agentDeviceId: 'studio' }, provider);
    expect(deps.admitPluginEngine).not.toHaveBeenCalled();
    expect(deps.maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', agentDeviceId: 'studio', permissionMode: 'default',
    }));
  });
});
