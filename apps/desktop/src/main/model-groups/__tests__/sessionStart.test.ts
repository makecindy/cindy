import { describe, expect, it, vi } from 'vitest';

import type { ModelGroupResolveRequest, ModelGroupResolveResult } from '../../../shared/modelGroups';
import { modelGroupSwitchOfferModelLabel } from '../../../shared/modelGroupRouteNoteText';

vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { createModelGroupSessionStart, type ModelGroupSessionStartPorts } from '../sessionStart';

const routed = (agentDeviceId?: string): ModelGroupResolveResult => ({
  outcome: 'routed', decisionId: 'd1', groupName: 'Daily mode', modelName: 'GPT Astra', sourceName: 'Work',
  route: { agentKind: 'codex', providerId: 'openai-work', model: 'gpt-astra', effort: 'high', ...(agentDeviceId ? { agentDeviceId } : {}) },
  why: 'order', quota: null, trace: [{ state: 'picked', limitedUntilMs: null } as never],
});

function ports(result: ModelGroupResolveResult) {
  const calls = { resolve: [] as ModelGroupResolveRequest[], commit: vi.fn(), bind: vi.fn(), writeNote: vi.fn() };
  let token = 0;
  const value: ModelGroupSessionStartPorts = {
    resolve: async (request) => { calls.resolve.push(request); return result; },
    commit: calls.commit,
    bind: calls.bind,
    readBoundAccount: () => undefined,
    sourceNameFor: () => undefined,
    writeNote: calls.writeNote,
    t: (key, values) => (values ? `${key}:${JSON.stringify(values)}` : key),
    locale: () => 'en',
    locationName: () => 'Studio',
    now: () => 1_000,
    createToken: () => `tok-${(token += 1)}`,
  };
  return { value, calls };
}

describe('a mode picks the first source of a new task and is settled when its first turn is dispatched', () => {
  it('creates the task on its saved model when routing itself fails', async () => {
    const { value } = ports(routed());
    const start = createModelGroupSessionStart({ ...value, resolve: async () => { throw new Error('catalog read failed'); } });
    await expect(start.prepare('daily', { keptModelName: 'gpt-saved' })).resolves.toBeNull();
    await expect(start.prepare('daily', { keptModelName: 'gpt-saved', throwOnResolveError: true })).rejects.toThrow('catalog read failed');
  });

  it('gives the entry the picked source and settles only at dispatch, under that message, once', async () => {
    const { value, calls } = ports(routed('desk-2'));
    const start = createModelGroupSessionStart(value);
    const prepared = await start.prepare('daily', { keptModelName: 'gpt-saved' });
    expect(calls.resolve[0]).toEqual({ selection: { type: 'route', id: 'daily' } });
    expect(prepared).toEqual({
      route: { agentKind: 'codex', model: 'gpt-astra', providerId: 'openai-work', effort: 'high', agentDeviceId: 'desk-2' },
      token: 'tok-1',
    });
    start.dispatched('task-1', 'msg-1');
    expect(calls.commit).not.toHaveBeenCalled();
    start.attach('task-1', prepared!.token);
    expect(calls.bind).toHaveBeenCalledWith('task-1', { type: 'route', id: 'daily' }, 'codex\u0000openai-work\u0000gpt-astra\u0000desk-2');
    expect(calls.commit).not.toHaveBeenCalled();
    start.dispatched('task-1', 'msg-1');
    expect(calls.commit).toHaveBeenCalledWith('d1');
    expect(calls.bind).toHaveBeenCalledOnce();
    const [, note, options] = calls.writeNote.mock.calls[0]!;
    expect(note).toMatchObject({ pluginName: 'Daily mode', outcome: 'routed', source: 'model-group' });
    expect(options).toEqual({ clientId: 'model-group-route:task-1:d1', anchorClientId: 'msg-1' });
    start.dispatched('task-1', 'msg-2');
    expect(calls.commit).toHaveBeenCalledOnce();
    expect(calls.writeNote).toHaveBeenCalledOnce();
  });

  it('binds the requested task effort even when this source resolved it to another tier', async () => {
    const { value, calls } = ports(routed('desk-2'));
    const start = createModelGroupSessionStart(value);
    const context = { effort: 'xhigh', taskEffort: true as const };
    const prepared = await start.prepare('daily', { keptModelName: 'gpt-saved', context });
    expect(prepared?.route?.effort).toBe('high');
    expect(calls.resolve).toEqual([{ selection: { type: 'route', id: 'daily' }, context }]);
    start.attach('task-1', prepared!.token);
    expect(calls.bind).toHaveBeenCalledExactlyOnceWith(
      'task-1', { type: 'route', id: 'daily' }, 'codex\u0000openai-work\u0000gpt-astra\u0000desk-2',
      { taskEffort: true, taskEffortLevel: 'xhigh' },
    );
  });

  it('names the computer or account the inner group or pool assigned, only for a local source', async () => {
    const run = async (result: ModelGroupResolveResult, innerChoice: ModelGroupSessionStartPorts['innerChoice']) => {
      const { value, calls } = ports(result);
      const start = createModelGroupSessionStart({ ...value, innerChoice });
      start.attach('task-1', (await start.prepare('daily', { keptModelName: 'gpt-saved' }))!.token);
      start.dispatched('task-1', 'msg-1');
      await vi.waitFor(() => expect(calls.writeNote).toHaveBeenCalledOnce());
      return calls.writeNote.mock.calls[0]![1].modelName as string;
    };
    const asked = vi.fn(async () => 'work@example.com');
    expect(await run(routed(), asked)).toMatch(/ · work@example\.com$/);
    expect(asked).toHaveBeenCalledWith('task-1', { providerId: 'openai-work', model: 'gpt-astra' });
    expect(await run(routed(), async () => null)).not.toContain('work@example.com');
    const remote = vi.fn(async () => 'never');
    expect(await run(routed('desk-2'), remote)).not.toContain('never');
    expect(remote).not.toHaveBeenCalled();
  });

  it('keeps the saved model when nothing is usable and says so; a deleted mode changes nothing', async () => {
    const kept = ports({ outcome: 'unavailable', groupName: 'Daily mode', trace: [] });
    const start = createModelGroupSessionStart(kept.value);
    const prepared = await start.prepare('daily', { keptModelName: 'gpt-saved' });
    expect(prepared).toEqual({ token: 'tok-1', unavailable: { outcome: 'unavailable', groupName: 'Daily mode', trace: [] } });
    start.attach('task-1', prepared!.token);
    start.dispatched('task-1', 'msg-1');
    expect(kept.calls.bind).not.toHaveBeenCalled();
    expect(kept.calls.writeNote.mock.calls[0]![1]).toMatchObject({ outcome: 'kept', modelName: 'gpt-saved' });

    const missing = ports({ outcome: 'missing', groupName: 'Gone', trace: [] });
    expect(await createModelGroupSessionStart(missing.value).prepare('gone', { keptModelName: 'gpt-saved' })).toBeNull();
  });

  it('picks only local sources for an entry that runs on this computer, and checks admission without a token', async () => {
    const { value, calls } = ports(routed());
    const start = createModelGroupSessionStart(value);
    await start.prepare('daily', { keptModelName: 'gpt-saved', localOnly: true });
    expect(calls.resolve[0]).toEqual({ selection: { type: 'route', id: 'daily' }, location: { agentDeviceId: null } });
    expect(await start.canRoute('daily')).toBe(true);
    expect(calls.resolve[1]).toEqual({ selection: { type: 'route', id: 'daily' }, dryRun: true });
    expect(await start.exists('daily')).toBe(true);
    expect(await createModelGroupSessionStart(ports({ outcome: 'missing', groupName: 'Gone', trace: [] }).value).exists('gone')).toBe(false);
  });

  it('pins the picked local accountId on attach and skips innerChoice when already flattened', async () => {
    const pinned: Array<{ sessionId: string; route: { providerId: string; accountId?: string } }> = [];
    const innerChoice = vi.fn(async () => 'should-not-run');
    const base = ports({
      outcome: 'routed',
      decisionId: 'dec-flat',
      groupName: 'OpenAI',
      route: { agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6.2' },
      modelName: 'GPT-6.2',
      sourceName: 'OpenAI · second@example.com',
      why: 'expiring',
      quota: null,
      trace: [],
    });
    const start = createModelGroupSessionStart({
      ...base.value,
      pinLocalSource: (sessionId, route) => { pinned.push({ sessionId, route }); },
      innerChoice,
    });
    const prepared = await start.prepare('src:openai-gpt', { keptModelName: 'gpt-saved' });
    expect(prepared?.route).toMatchObject({ providerId: 'openai', accountId: 'second' });
    start.attach('s-flat', prepared!.token);
    expect(pinned).toEqual([{ sessionId: 's-flat', route: { providerId: 'openai', accountId: 'second' } }]);
    expect(base.calls.bind.mock.calls[0]?.[2]).toContain('acct:second');
    start.dispatched('s-flat', 'user-1');
    expect(innerChoice).not.toHaveBeenCalled();
    expect(base.calls.writeNote.mock.calls[0]?.[1]?.modelName).toBe('GPT-6.2 · OpenAI · second@example.com · Codex');
  });

  it('keeps the account the task is already bound to when the route picks another one', async () => {
    const pinned: Array<{ sessionId: string; route: { providerId: string; accountId?: string } }> = [];
    const base = ports({
      outcome: 'routed',
      decisionId: 'dec-late',
      groupName: 'OpenAI',
      route: { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', accountId: 'second', model: 'dsh-v1' },
      modelName: 'DSH',
      sourceName: 'OpenAI · second@example.com',
      why: 'expiring',
      quota: null,
      trace: [],
    });
    const start = createModelGroupSessionStart({
      ...base.value,
      pinLocalSource: (sessionId, route) => { pinned.push({ sessionId, route }); },
      readBoundAccount: () => 'first',
    });
    const prepared = await start.prepare('src:openai-gpt', { keptModelName: 'gpt-saved' });
    start.attach('s-late', prepared!.token);
    expect(base.calls.bind.mock.calls[0]?.[2]).toContain('acct:first');
    expect(pinned).toEqual([{ sessionId: 's-late', route: { providerId: 'acp-plugin:dsh:dsh', accountId: 'first' } }]);
  });

  it('names the account the task is already bound to, not the one the route picked', async () => {
    const base = ports({
      outcome: 'routed',
      decisionId: 'dec-adopted',
      groupName: 'OpenAI',
      route: { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', accountId: 'second', model: 'dsh-v1' },
      modelName: 'DSH',
      sourceName: 'OpenAI · second@example.com',
      why: 'expiring',
      quota: { usedPercent: 10, resetAtMs: 5_000, windowMs: 1_000 },
      trace: [{ state: 'picked', why: 'expiring', quota: { usedPercent: 10, resetAtMs: 5_000, windowMs: 1_000 }, limitedUntilMs: 5_000 } as never],
    });
    const start = createModelGroupSessionStart({
      ...base.value,
      readBoundAccount: () => 'first',
      sourceNameFor: ({ accountId }) => `OpenAI · ${accountId}@example.com`,
    });
    const prepared = await start.prepare('src:openai-gpt', { keptModelName: 'gpt-saved' });
    start.attach('s-adopted', prepared!.token);
    start.dispatched('s-adopted', 'user-1');
    const note = base.calls.writeNote.mock.calls[0]?.[1];
    expect(note?.modelName).toBe('DSH · OpenAI · first@example.com');
    expect(note?.modelName).not.toContain('second@example.com');
    expect(note?.reason).not.toMatch(/10%|% left|remaining/i);
    expect(base.calls.commit).toHaveBeenCalledWith('dec-adopted', expect.objectContaining({
      route: expect.objectContaining({ accountId: 'first' }),
      sourceName: 'OpenAI · first@example.com',
      quota: null,
      trace: [expect.objectContaining({ state: 'picked', quota: null, limitedUntilMs: null })],
    }));
  });

  it('drops the picked account label when the bound account has no name of its own', async () => {
    const base = ports({
      outcome: 'routed',
      decisionId: 'dec-unnamed',
      groupName: 'OpenAI',
      route: { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', accountId: 'second', model: 'dsh-v1' },
      modelName: 'DSH',
      sourceName: 'OpenAI · second@example.com',
      why: 'expiring',
      quota: null,
      trace: [],
    });
    const start = createModelGroupSessionStart({
      ...base.value,
      readBoundAccount: () => 'first',
      sourceNameFor: () => undefined,
    });
    const prepared = await start.prepare('src:openai-gpt', { keptModelName: 'gpt-saved' });
    start.attach('s-unnamed', prepared!.token);
    start.dispatched('s-unnamed', 'user-1');
    expect(base.calls.writeNote.mock.calls[0]?.[1]?.modelName).not.toContain('second@example.com');
    expect(base.calls.commit).toHaveBeenCalledWith('dec-unnamed', expect.objectContaining({
      route: expect.objectContaining({ accountId: 'first' }),
      sourceName: '',
    }));
  });

  it('binds the bound account even when naming it fails', async () => {
    const base = ports({
      outcome: 'routed',
      decisionId: 'dec-name-fail',
      groupName: 'OpenAI',
      route: { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', accountId: 'second', model: 'dsh-v1' },
      modelName: 'DSH',
      sourceName: 'OpenAI · second@example.com',
      why: 'expiring',
      quota: null,
      trace: [],
    });
    const start = createModelGroupSessionStart({
      ...base.value,
      readBoundAccount: () => 'first',
      sourceNameFor: () => { throw new Error('engine list unavailable'); },
    });
    const prepared = await start.prepare('src:openai-gpt', { keptModelName: 'gpt-saved' });
    expect(() => start.attach('s-name-fail', prepared!.token)).not.toThrow();
    expect(base.calls.bind.mock.calls[0]?.[2]).toContain('acct:first');
  });

  it('keeps the route account when the attach starts a fresh execution', async () => {
    const base = ports({
      outcome: 'routed',
      decisionId: 'dec-fresh',
      groupName: 'OpenAI',
      route: { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', accountId: 'second', model: 'dsh-v1' },
      modelName: 'DSH',
      sourceName: 'OpenAI · second@example.com',
      why: 'expiring',
      quota: null,
      trace: [],
    });
    const start = createModelGroupSessionStart({
      ...base.value,
      readBoundAccount: () => 'first',
      sourceNameFor: ({ accountId }) => `OpenAI · ${accountId}@example.com`,
    });
    const prepared = await start.prepare('src:openai-gpt', { keptModelName: 'gpt-saved' });
    start.attach('s-fresh', prepared!.token, undefined, { freshExecution: true });
    expect(base.calls.bind.mock.calls[0]?.[2]).toContain('acct:second');
    start.dispatched('s-fresh', 'user-1');
    expect(base.calls.writeNote.mock.calls[0]?.[1]?.modelName).toBe('DSH · OpenAI · second@example.com');
    expect(base.calls.commit).toHaveBeenCalledWith('dec-fresh');
  });

  it('leaves a route without an account to the engine pool even when the task is already bound', async () => {
    const base = ports({
      outcome: 'routed',
      decisionId: 'dec-pool',
      groupName: 'OpenAI',
      route: { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'dsh-v1' },
      modelName: 'DSH',
      sourceName: 'OpenAI',
      why: 'expiring',
      quota: null,
      trace: [],
    });
    const start = createModelGroupSessionStart({
      ...base.value,
      readBoundAccount: () => 'first',
    });
    const prepared = await start.prepare('src:openai-gpt', { keptModelName: 'gpt-saved' });
    start.attach('s-pool', prepared!.token);
    expect(base.calls.bind.mock.calls[0]?.[2]).not.toContain('acct:');
  });

  it('keeps the route account when reading the bound account fails', async () => {
    const base = ports({
      outcome: 'routed',
      decisionId: 'dec-read-fail',
      groupName: 'OpenAI',
      route: { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', accountId: 'second', model: 'dsh-v1' },
      modelName: 'DSH',
      sourceName: 'OpenAI · second@example.com',
      why: 'expiring',
      quota: null,
      trace: [],
    });
    const start = createModelGroupSessionStart({
      ...base.value,
      readBoundAccount: () => { throw new Error('binding file unreadable'); },
    });
    const prepared = await start.prepare('src:openai-gpt', { keptModelName: 'gpt-saved' });
    start.attach('s-read-fail', prepared!.token);
    expect(base.calls.bind.mock.calls[0]?.[2]).toContain('acct:second');
  });

  it('formats switch-offer labels with the remote computer or share location name', () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      key === 'newChat.modelSelector.unified.railRemoteProvider'
        ? `${values?.provider} · ${values?.device}`
        : key;
    const locationName = (id: string) => (id === 'share:s1' ? '来自 Dash 的分享' : 'Mac mini');
    expect(modelGroupSwitchOfferModelLabel(
      { modelName: 'Fable 5.2', sourceName: 'Anthropic · sub2@huang.co' },
      locationName,
      t,
    )).toBe('Fable 5.2 · Anthropic · sub2@huang.co');
    expect(modelGroupSwitchOfferModelLabel(
      { modelName: 'Fable 5.2', sourceName: 'Anthropic', agentDeviceId: 'dev-mini' },
      locationName,
      t,
    )).toBe('Fable 5.2 · Anthropic · Mac mini');
    expect(modelGroupSwitchOfferModelLabel(
      { modelName: 'Fable 5.2', sourceName: 'Anthropic', agentDeviceId: 'share:s1' },
      locationName,
      t,
    )).toBe('Fable 5.2 · Anthropic · 来自 Dash 的分享');
    expect(modelGroupSwitchOfferModelLabel(
      { modelName: 'Gemini 4 Neon', sourceName: 'Google Gemini', agentDeviceId: 'share:remote-1' },
      () => 'Google Gemini · Bob',
      t,
    )).toBe('Gemini 4 Neon · Google Gemini · Bob');
  });

  it('retries the next healthy candidate via retryNext after attach and preserves binding on unavailable fallbackRoute', async () => {
    const first: ModelGroupResolveResult = {
      outcome: 'routed',
      decisionId: 'd-first',
      groupName: 'Sol',
      modelName: 'Sol',
      sourceName: 'Local',
      route: { agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6.2-sol' },
      why: 'order',
      quota: null,
      trace: [],
    };
    const second: ModelGroupResolveResult = {
      outcome: 'routed',
      decisionId: 'd-second',
      groupName: 'Sol',
      modelName: 'Sol',
      sourceName: 'Company Studio',
      route: { agentKind: 'codex', providerId: 'openai', agentDeviceId: 'studio', model: 'gpt-6.2-sol' },
      why: 'order',
      quota: null,
      trace: [],
    };
    const discardDecision = vi.fn();
    const recordFailure = vi.fn();
    const bind = vi.fn();
    let resolveCount = 0;
    const base = ports(first);
    const start = createModelGroupSessionStart({
      ...base.value,
      bind,
      discardDecision,
      recordFailure,
      resolve: async (_req, limits) => {
        resolveCount += 1;
        if (resolveCount === 1) return first;
        expect(limits?.autoSwitchCandidate?.({
          agentKind: 'codex', providerId: 'openai', accountId: 'a2', model: 'gpt-6.2-sol',
        })).toBe(false);
        expect(limits?.autoSwitchCandidate?.(second.route)).toBe(true);
        return second;
      },
    });
    const prepared = await start.prepare('sol-group', { keptModelName: 'gpt-saved', scheduled: true });
    expect(prepared?.route).toMatchObject({ providerId: 'openai', accountId: 'a1', agentDeviceId: null });
    start.attach('sched-1', prepared!.token);
    expect(bind).toHaveBeenCalledTimes(1);

    const retried = await start.retryNext(prepared!.token, new Set(), {
      accountUnavailable: true,
      connectionUnreachable: true,
    });
    expect(retried?.route).toMatchObject({ providerId: 'openai', agentDeviceId: 'studio', model: 'gpt-6.2-sol' });
    expect(discardDecision).toHaveBeenCalledWith('d-first');
    expect(recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai', accountId: 'a1', agentDeviceId: null }),
      expect.objectContaining({ accountUnavailable: true, connectionUnreachable: true }),
    );
    expect(bind).toHaveBeenCalledTimes(2);
    expect(bind).toHaveBeenLastCalledWith(
      'sched-1',
      { type: 'route', id: 'sol-group' },
      'codex\u0000openai\u0000gpt-6.2-sol\u0000studio',
    );
    start.dispatched('sched-1', 'msg-1');
    expect(base.calls.commit).toHaveBeenCalledWith('d-second');

    const unavailableBind = vi.fn();
    const unavailableStart = createModelGroupSessionStart({
      ...ports({ outcome: 'unavailable', groupName: 'Sol', trace: [] }).value,
      bind: unavailableBind,
    });
    const unavailablePrepared = await unavailableStart.prepare('sol-group', { keptModelName: 'gpt-saved' });
    unavailableStart.attach('sched-2', unavailablePrepared!.token, {
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-saved',
      agentDeviceId: null,
    });
    expect(unavailableBind).toHaveBeenCalledWith(
      'sched-2',
      { type: 'route', id: 'sol-group' },
      'codex\u0000openai\u0000gpt-saved',
    );
  });

  const guarded = async (result: ModelGroupResolveResult, options: { guard?: boolean; revision?: string } = {}) => {
    const { value, calls } = ports(result);
    const discardDecision = vi.fn();
    const state = { revision: options.revision };
    const start = createModelGroupSessionStart({ ...value, discardDecision, bindingRevision: () => state.revision });
    const { token } = (await start.prepare('daily', { keptModelName: 'gpt-saved' }))!;
    start.attach('task-1', token);
    if (options.guard !== false) start.settleOnlyWhileBound('task-1', token);
    return { start, state, calls, discardDecision };
  };

  it.each([['changed', 'r2'], ['missing', undefined]])('drops a guarded pick when its binding is %s', async (_label, next) => {
    const { start, state, calls, discardDecision } = await guarded(routed(), { revision: 'r1' });
    state.revision = next;
    start.dispatched('task-1', 'msg-1');
    state.revision = 'r1';
    start.dispatched('task-1', 'msg-2');
    expect(discardDecision).toHaveBeenCalledExactlyOnceWith('d1');
    expect(calls.commit).not.toHaveBeenCalled();
    expect(calls.writeNote).not.toHaveBeenCalled();
  });

  it('settles a guarded pick once while its binding is unchanged', async () => {
    const { start, calls, discardDecision } = await guarded(routed(), { revision: 'r1' });
    start.dispatched('task-1', 'msg-1');
    expect(calls.commit).toHaveBeenCalledExactlyOnceWith('d1');
    expect(calls.writeNote).toHaveBeenCalledOnce();
    expect(discardDecision).not.toHaveBeenCalled();
  });

  it('drops a guarded pick whose binding was never saved, but still explains a kept model', async () => {
    const unsaved = await guarded(routed());
    unsaved.start.dispatched('task-1', 'msg-1');
    expect(unsaved.calls.commit).not.toHaveBeenCalled();
    const kept = await guarded({ outcome: 'unavailable', groupName: 'Daily mode', trace: [] });
    kept.start.dispatched('task-1', 'msg-1');
    expect(kept.calls.writeNote.mock.calls[0]![1]).toMatchObject({ outcome: 'kept', modelName: 'gpt-saved' });
  });

  it('leaves tasks that did not ask for the guard unchanged', async () => {
    const { start, state, calls } = await guarded(routed(), { guard: false, revision: 'r1' });
    state.revision = 'r2';
    start.dispatched('task-1', 'msg-1');
    expect(calls.commit).toHaveBeenCalledExactlyOnceWith('d1');
    expect(calls.writeNote).toHaveBeenCalledOnce();
  });

  it('keeps an attached decision committable when finally calls discard(token) after attach', async () => {
    const discardDecision = vi.fn();
    const base = ports({
      outcome: 'routed',
      groupName: 'Ordered',
      decisionId: 'd-attached',
      route: { agentKind: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:agy:agy', agentDeviceId: 'share:B' },
      modelName: 'Neon',
      sourceName: 'ACP',
      why: 'order',
      quota: null,
      trace: [],
    });
    const start = createModelGroupSessionStart({ ...base.value, discardDecision });
    const prepared = await start.prepare('ordered', { keptModelName: 'gemini-4-neon' });
    start.attach('sess-attached', prepared!.token);
    start.discard(prepared!.token);
    expect(discardDecision).not.toHaveBeenCalled();

    start.dispatched('sess-attached', 'msg-attached');
    expect(base.calls.commit).toHaveBeenCalledTimes(1);
    expect(base.calls.commit).toHaveBeenCalledWith('d-attached');
  });
});
