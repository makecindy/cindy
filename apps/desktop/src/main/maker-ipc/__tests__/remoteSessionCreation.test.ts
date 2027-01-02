import { describe, expect, it, vi } from 'vitest';

import {
  createRemoteSessionOpener,
  probeInheritedRemoteAcpCreation,
  resolveInheritedRemoteAcpCreation,
} from '../remoteSessionCreation.js';

function baseDeps() {
  const openSessionCommit = vi.fn(async () => undefined);
  const broadcastCreated = vi.fn();
  const discardWorktree = vi.fn(async () => undefined);
  const rollbackUnsentSession = vi.fn(async () => true);
  const openSession = vi.fn(async (req: { id: string; body: Record<string, unknown> }, commit?: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<void>) => {
    const row = {
      id: req.id,
      title: req.body.title ?? null,
      model: req.body.model ?? 'sonnet',
      providerId: req.body.providerId ?? null,
      effort: req.body.effort ?? '',
      fastMode: req.body.fastMode ?? false,
      workspaceKind: req.body.workspaceKind ?? 'project',
      workingDir: req.body.workingDir ?? '/repo',
      agentDeviceId: req.body.agentDeviceId ?? null,
    };
    if (commit) {
      await commit(row, () => undefined);
    }
    return { row };
  });

  return {
    openSession,
    openSessionCommit,
    broadcastCreated,
    discardWorktree,
    rollbackUnsentSession,
  };
}

describe('createRemoteSessionOpener', () => {
  it('stops on caller abort during slow prepareWorktree, avoids creating session, and discards late orphan worktree', async () => {
    const mocks = baseDeps();
    let resolveWorktree!: (value: { ok: true; path: string; baseRef?: string }) => void;
    let markWorktreeStarted!: () => void;
    const worktreeStarted = new Promise<void>((resolve) => {
      markWorktreeStarted = resolve;
    });
    let passedSignal: AbortSignal | undefined;

    const create = createRemoteSessionOpener({
      openSession: mocks.openSession as never,
      openSessionCommit: mocks.openSessionCommit,
      captureOwner: () => () => undefined,
      withSessionLock: (_id, run) => run(),
      sessionExists: async () => false,
      resolveProject: async () => ({ ok: true, projectDir: '/repo' }),
      validateDirectory: async (dir) => ({ ok: true, dir }),
      resolveExecution: async () => ({
        agentKind: 'claude-code',
        model: 'sonnet',
        fastMode: false,
      }),
      prepareWorktree: (_id, _dir, _baseRef, signal) => {
        passedSignal = signal;
        markWorktreeStarted();
        return new Promise((resolve) => {
          resolveWorktree = resolve;
        });
      },
      discardWorktree: mocks.discardWorktree,
      broadcastCreated: mocks.broadcastCreated,
    });

    const controller = new AbortController();
    const pending = create(
      '11111111-1111-4111-8111-111111111111',
      {
        title: 'Slow remote create',
        useWorktree: true,
        baseRef: 'origin/main',
        permissionMode: 'bypassPermissions',
      },
      async () => undefined,
      { signal: controller.signal },
    );

    await worktreeStarted;
    controller.abort();

    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });
    expect(passedSignal?.aborted).toBe(true);
    expect(mocks.openSession).not.toHaveBeenCalled();
    expect(mocks.broadcastCreated).not.toHaveBeenCalled();

    resolveWorktree({ ok: true, path: '/repo/.cindy-worktrees/late-orphan', baseRef: 'origin/main' });
    await vi.waitFor(() => {
      expect(mocks.discardWorktree).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
        '/repo/.cindy-worktrees/late-orphan',
        expect.any(Function),
      );
    });
  });

  it('routes baseRef through beginAsyncWorktree and rejects invalid baseRef without default fallback', async () => {
    const mocks = baseDeps();
    const prepareWorktree = vi.fn();
    const onLocalSessionAllocationChanged = vi.fn();
    const beginAsyncWorktree = vi.fn(async ({ sessionId, sourceRef }: { sessionId: string; sourceRef?: string }) => {
      expect(onLocalSessionAllocationChanged).toHaveBeenLastCalledWith(sessionId);
      if (sourceRef === 'origin/missing') {
        return { state: 'failed' as const, message: 'The remote has no such branch.' };
      }
      return { state: 'provisioning' as const };
    });

    const create = createRemoteSessionOpener({
      openSession: mocks.openSession as never,
      openSessionCommit: mocks.openSessionCommit,
      captureOwner: () => () => undefined,
      withSessionLock: (_id, run) => run(),
      sessionExists: async () => false,
      resolveProject: async () => ({ ok: true, projectDir: '/repo' }),
      validateDirectory: async (dir) => ({ ok: true, dir }),
      resolveExecution: async () => ({
        agentKind: 'codex',
        model: 'gpt-5',
        fastMode: false,
      }),
      prepareWorktree,
      discardWorktree: mocks.discardWorktree,
      preflightWorktree: async () => ({ ok: true, baseRepo: '/repo' }),
      beginAsyncWorktree,
      rollbackUnsentSession: mocks.rollbackUnsentSession,
      broadcastCreated: mocks.broadcastCreated,
    });

    const controller = new AbortController();
    const ok = await create(
      '22222222-2222-4222-8222-222222222222',
      {
        title: 'Async baseRef',
        useWorktree: true,
        baseRef: 'origin/main',
        permissionMode: 'bypassPermissions',
      },
      async () => undefined,
      { signal: controller.signal, onLocalSessionAllocationChanged },
    );
    expect(ok).toMatchObject({
      ok: true,
      targetSessionId: '22222222-2222-4222-8222-222222222222',
      worktreeStatus: 'provisioning',
    });
    expect(prepareWorktree).not.toHaveBeenCalled();
    expect(beginAsyncWorktree).toHaveBeenCalledWith({
      sessionId: '22222222-2222-4222-8222-222222222222',
      baseRepo: '/repo',
      workingDir: '/repo',
      sourceRef: 'origin/main',
      signal: controller.signal,
    });
    expect(mocks.broadcastCreated).toHaveBeenCalledTimes(1);

    const invalid = await create(
      '33333333-3333-4333-8333-333333333333',
      {
        title: 'Invalid baseRef',
        useWorktree: true,
        baseRef: 'origin/missing',
        permissionMode: 'bypassPermissions',
      },
      async () => undefined,
      { onLocalSessionAllocationChanged },
    );
    expect(invalid).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    if (invalid.ok) throw new Error('expected failure');
    expect(invalid.message).toContain('origin/missing');
    expect(mocks.rollbackUnsentSession).toHaveBeenCalledWith('33333333-3333-4333-8333-333333333333');
    expect(onLocalSessionAllocationChanged).toHaveBeenLastCalledWith(null);
    expect(mocks.broadcastCreated).toHaveBeenCalledTimes(1);
  });
});

describe('resolveInheritedRemoteAcpCreation', () => {
  const targetEngines = [
    {
      providerId: 'acp-plugin:_root__alpha:main',
      available: true,
      models: [
        { id: 'default' },
        { id: 'alpha-pro', efforts: ['low', 'medium', 'high'], speeds: ['standard', 'fast'] },
        { id: 'alpha-lite', efforts: ['low'] },
      ],
    },
  ];

  it('inherits exact or unambiguous cross-namespace ACP engine, model, and compatible effort', () => {
    expect(resolveInheritedRemoteAcpCreation({
      source: {
        agentKind: 'acp',
        providerId: 'acp-plugin:_ns__local__alpha:main',
        model: 'alpha-pro',
        effort: 'high',
      },
      pluginEngines: targetEngines,
    })).toEqual({
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__alpha:main',
      model: 'alpha-pro',
      effort: 'high',
    });

    expect(resolveInheritedRemoteAcpCreation({
      source: {
        agentKind: 'acp',
        providerId: 'acp-plugin:_ns__local__alpha:main',
        model: 'alpha-lite',
        effort: 'high',
      },
      pluginEngines: targetEngines,
    })).toEqual({
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__alpha:main',
      model: 'alpha-lite',
    });
  });

  it('falls back to default model when caller model is absent or disabled, and returns undefined when default is disallowed', () => {
    expect(resolveInheritedRemoteAcpCreation({
      source: {
        agentKind: 'acp',
        providerId: 'acp-plugin:_root__alpha:main',
        model: 'alpha-removed',
        effort: 'high',
      },
      pluginEngines: targetEngines,
    })).toEqual({
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__alpha:main',
      model: 'default',
    });

    expect(resolveInheritedRemoteAcpCreation({
      source: {
        agentKind: 'acp',
        providerId: 'acp-plugin:_root__alpha:main',
        model: 'alpha-removed',
        effort: 'high',
      },
      pluginEngines: [{
        providerId: 'acp-plugin:_root__alpha:main',
        available: true,
        models: [{ id: 'alpha-pro', efforts: ['high'] }],
      }],
    })).toBeUndefined();
  });

  it('skips auto-inheritance on explicit routing overrides, ambiguous targets, non-ACP callers, or incompatible fast/effort', () => {
    const baseSource = {
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__alpha:main',
      model: 'alpha-pro',
      effort: 'high',
    };
    for (const overrides of [
      { agentKind: 'codex' },
      { model: 'gpt-5' },
      { providerId: 'acp-plugin:other:main' },
      { modelGroup: 'group-1' },
      { agentDeviceId: 'other-pc' },
      { effort: 'ultra' as const },
      { fast: 'ultrafast' as const },
    ]) {
      expect(resolveInheritedRemoteAcpCreation({
        source: baseSource,
        overrides,
        pluginEngines: targetEngines,
      })).toBeUndefined();
    }

    expect(resolveInheritedRemoteAcpCreation({
      source: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'high' },
      pluginEngines: targetEngines,
    })).toBeUndefined();

    expect(resolveInheritedRemoteAcpCreation({
      source: { agentKind: 'acp', providerId: 'acp-plugin:_ns__org__alpha:main', model: 'alpha-pro' },
      pluginEngines: [
        ...targetEngines,
        { providerId: 'acp-plugin:_ns__local__alpha:main', available: true, models: [{ id: 'alpha-pro' }] },
      ],
    })).toBeUndefined();

    expect(resolveInheritedRemoteAcpCreation({
      source: { agentKind: 'acp', providerId: 'acp-plugin:_ns__local__alpha:main~1a2b3c4d', model: 'alpha-pro' },
      pluginEngines: targetEngines,
    })).toBeUndefined();

    expect(resolveInheritedRemoteAcpCreation({
      source: { agentKind: 'acp', providerId: 'acp-plugin:_ns__acme__alpha:main', model: 'alpha-pro' },
      pluginEngines: targetEngines,
    })).toBeUndefined();

    expect(resolveInheritedRemoteAcpCreation({
      source: { agentKind: 'acp', providerId: 'acp-plugin:_ns__acme__alpha:main', model: 'alpha-pro' },
      pluginEngines: [{ providerId: 'acp-plugin:_ns__other__alpha:main', available: true, models: [{ id: 'alpha-pro' }] }],
    })).toBeUndefined();

    expect(resolveInheritedRemoteAcpCreation({
      source: { agentKind: 'acp', providerId: 'acp-plugin:_ns__acme__alpha:main', model: 'alpha-pro' },
      pluginEngines: [{ providerId: 'acp-plugin:_ns__local__alpha:main', available: true, models: [{ id: 'alpha-pro' }] }],
    })).toBeUndefined();
  });

  it('retries without snapshotOnly on UNSUPPORTED_CAPABILITY and silently falls back when catalog is unavailable', async () => {
    const readRemotePluginEngines = vi.fn(async ({ snapshotOnly }: { snapshotOnly: boolean }) => (
      snapshotOnly
        ? { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' }
        : { ok: true, pluginEngines: targetEngines }
    ));
    await expect(probeInheritedRemoteAcpCreation({
      source: { agentKind: 'acp', providerId: 'acp-plugin:_ns__local__alpha:main', model: 'alpha-pro', effort: 'medium' },
      readRemotePluginEngines,
    })).resolves.toEqual({
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__alpha:main',
      model: 'alpha-pro',
      effort: 'medium',
    });
    expect(readRemotePluginEngines).toHaveBeenCalledTimes(2);

    const unavailable = vi.fn(async () => ({ ok: true, pluginEngineCatalogUnavailable: true, pluginEngines: targetEngines }));
    await expect(probeInheritedRemoteAcpCreation({
      source: { agentKind: 'acp', providerId: 'acp-plugin:_root__alpha:main', model: 'alpha-pro' },
      readRemotePluginEngines: unavailable,
    })).resolves.toBeUndefined();
  });
});
