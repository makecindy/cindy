import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry, type XdtHelperToolResult } from '../lizi_xdtHelperToolRegistry.js';
import {
  registerGetSessionContextWindowTool,
  registerSetSessionContextWindowTool,
  registerSetSessionRuntimeTool,
  type SessionContextWindowSnapshot,
  type SessionControlDeps,
} from '../xdt-helper/session_control.js';

function parse(result: XdtHelperToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== 'text') throw new Error('missing text payload');
  return JSON.parse(first.text) as Record<string, unknown>;
}

const view: SessionContextWindowSnapshot = {
  harness: 'claude-code',
  model: 'claude-opus-4-6',
  providerId: 'anthropic',
  available: true,
  currentWindow: 400_000,
  defaultWindow: 400_000,
  maxWindow: 1_000_000,
  customized: false,
  budget: null,
  modelLimit: null,
  options: [
    { tokens: 400_000, kind: 'default', percent: 40 },
    { tokens: 700_000, kind: 'percent', percent: 70 },
    { tokens: 1_000_000, kind: 'percent', percent: 100 },
  ],
  compactionPercent: 80,
};

function setup(sessionId: string | null = 'caller-session') {
  const deps: SessionControlDeps = {
    getSessionContext: () => ({ sessionId: sessionId ?? undefined, agentKind: 'codex', workingDir: '/repo' }),
    getSessionContextWindow: vi.fn(async () => ({ ok: true as const, contextWindow: view })),
    setSessionContextWindow: vi.fn(async ({ window }) => ({
      ok: true as const,
      changed: true,
      effectiveBoundary: 'next_send' as const,
      contextWindow: { ...view, currentWindow: window === 'max' ? 1_000_000 : 700_000, customized: true },
    })),
    setSessionRuntime: vi.fn(async () => ({
      ok: true as const,
      status: 'applied' as const,
      generation: 4,
      detached: true,
      effectiveProfile: { agentKind: 'claude-code' as const, model: 'claude-opus-4-6', providerId: 'anthropic', effort: 'high', fastMode: false },
      pendingMutation: null,
    })),
  } as unknown as SessionControlDeps;
  const registry = new XdtHelperToolRegistry();
  registerGetSessionContextWindowTool(registry, deps);
  registerSetSessionContextWindowTool(registry, deps);
  registerSetSessionRuntimeTool(registry, deps);
  return { deps, registry };
}

describe('cindy_helper task context window tools', () => {
  it('reads the current task window with the same presets as the context ring', async () => {
    const { deps, registry } = setup();
    expect(parse(await registry.call('get_session_context_window', {}))).toMatchObject({
      ok: true,
      session_id: 'caller-session',
      current_window: 400_000,
      max_window: 1_000_000,
      presets: [{ tokens: 400_000, kind: 'default' }, { tokens: 700_000, kind: 'percent' }, { tokens: 1_000_000, kind: 'percent' }],
      compaction_percent: 80,
    });
    expect(deps.getSessionContextWindow).toHaveBeenCalledWith({ targetSessionId: 'caller-session' });
  });

  it('forwards cross-computer targets with the caller identity', async () => {
    const { deps, registry } = setup();
    const result = parse(await registry.call('set_session_context_window', { session_id: 'mac-2::task-9', window: 'max' }));
    expect(result).toMatchObject({ ok: true, changed: true, effective_boundary: 'next_send', current_window: 1_000_000 });
    expect(deps.setSessionContextWindow).toHaveBeenCalledWith({
      callerSessionId: 'caller-session', targetSessionId: 'mac-2::task-9', window: 'max',
    });
  });

  it('rejects malformed windows before reaching the host', async () => {
    const { deps, registry } = setup();
    for (const window of [500, 1.5, 'huge', 200_000_000]) {
      const bad = await registry.call('set_session_context_window', { window });
      expect(bad.isError).toBe(true);
    }
    expect(deps.setSessionContextWindow).not.toHaveBeenCalled();
  });

  it('requires a session when there is no bound task', async () => {
    const { registry } = setup(null);
    expect(parse(await registry.call('get_session_context_window', {}))).toMatchObject({ ok: false, errorCode: 'NO_SESSION_CONTEXT' });
  });

  it('maps host failures such as an old remote peer', async () => {
    const { deps, registry } = setup();
    vi.mocked(deps.getSessionContextWindow!).mockResolvedValueOnce({
      ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'peer is too old',
    } as never);
    expect(parse(await registry.call('get_session_context_window', { session_id: 'mac-2::t' })))
      .toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
  });

  it('is absent when the host does not provide the capability', () => {
    const registry = new XdtHelperToolRegistry();
    registerGetSessionContextWindowTool(registry, { getSessionContext: () => ({ agentKind: 'codex', workingDir: '' }) } as unknown as SessionControlDeps);
    expect(registry.has('get_session_context_window')).toBe(false);
  });
});

describe('set_session_runtime model_group=null (leave smart routing)', () => {
  it('sends the detach alone and reports detached', async () => {
    const { deps, registry } = setup();
    expect(parse(await registry.call('set_session_runtime', { model_group: null, expected_generation: 4 })))
      .toMatchObject({ ok: true, detached: true, generation: 4 });
    expect(deps.setSessionRuntime).toHaveBeenCalledWith({
      targetSessionId: 'caller-session', expectedGeneration: 4, patch: { modelGroup: null },
    });
  });

  it('rejects combining the detach with other fields', async () => {
    const { deps, registry } = setup();
    const bad = parse(await registry.call('set_session_runtime', { model_group: null, effort: 'high', expected_generation: 4 }));
    expect(bad).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(deps.setSessionRuntime).not.toHaveBeenCalled();
  });
});
