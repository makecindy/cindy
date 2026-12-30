import { describe, it, expect, vi } from 'vitest';

import {
  createGhostErrandRunner,
  type GhostErrandRunnerDeps,
  type GhostErrandSessionRow,
} from '../ghostErrandRunner';
import { clampPluginTaskPermissionMode } from '../../cindy-brain/pluginTaskPrefsStore';
import type { AgentEvent } from '@cindy/maker-core';

type FakeStatus = 'active' | 'aborting' | 'closed' | 'error';

function fakeSession(id: string): {
  session: {
    id: string;
    onEvent(listener: (ev: AgentEvent) => void): () => void;
    onStatusChange(listener: (status: FakeStatus) => void): () => void;
  };
  emit: (ev: AgentEvent) => void;
  setStatus: (status: FakeStatus) => void;
} {
  const listeners = new Set<(ev: AgentEvent) => void>();
  const statusListeners = new Set<(status: FakeStatus) => void>();
  return {
    session: {
      id,
      onEvent(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onStatusChange(listener) {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    },
    emit: (ev) => listeners.forEach((l) => l(ev)),
    setStatus: (status) => statusListeners.forEach((l) => l(status)),
  };
}

const textEvent = (text: string): AgentEvent =>
  ({ type: 'text', source: 'codex', data: { text, isFinal: true } }) as unknown as AgentEvent;
const doneEvent = (): AgentEvent => ({ type: 'done', data: {} }) as unknown as AgentEvent;

const ACTIVE_ROW: GhostErrandSessionRow = {
  status: 'active',
  agentKind: 'cc',
  model: 'claude-x',
  permissionMode: 'plan',
  workingDir: '/dialogues/x',
  workspaceKind: 'dialogue',
};

function makeDeps(overrides: Partial<GhostErrandRunnerDeps> = {}): {
  deps: GhostErrandRunnerDeps;
  emitters: Map<string, ReturnType<typeof fakeSession>>;
  writes: Array<[string, string | null]>;
} {
  const emitters = new Map<string, ReturnType<typeof fakeSession>>();
  const writes: Array<[string, string | null]> = [];
  const ensureEmitter = (id: string) => {
    let e = emitters.get(id);
    if (!e) {
      e = fakeSession(id);
      emitters.set(id, e);
    }
    return e;
  };
  const deps: GhostErrandRunnerDeps = {
    readConfig: () => ({}),
    readSessionId: () => null,
    writeSessionId: (ghostId, sessionId) => {
      writes.push([ghostId, sessionId]);
    },
    getSessionRow: async () => ACTIVE_ROW,
    createSession: vi.fn(async () => 'sess-new'),
    getGhostName: () => '帮手',
    resolveExecution: async (cfg, _caller, row) => ({
      agentKind: cfg.agentKind === 'cc' ? 'claude-code' : cfg.agentKind ?? (row?.agentKind === 'codex' ? 'codex' : row?.agentKind === 'pi' ? 'pi' : 'claude-code'),
      model: cfg.model ?? row?.model ?? 'claude-x', providerId: cfg.providerId ?? row?.providerId,
      effort: cfg.effort ?? undefined, fastMode: cfg.fastMode ?? row?.fastMode ?? false,
    }),
    captureOwner: () => () => {},
    normalizeWorkingDir: (dir) => dir.replace(/\/+$/, ''),
    isUserPickedDir: () => false,
    isSessionBusy: () => false,
    dispatch: vi.fn(async () => ({ ok: true as const, wakeKind: 'resumed' as const })),
    getObservableSession: (id) => ensureEmitter(id).session,
    onSilentStopSettled: () => () => undefined,
    readLatestAssistantText: async () => null,
    log: { info: () => undefined, warn: () => undefined },
    sleep: async () => undefined,
    ...overrides,
  };
  return { deps, emitters, writes };
}

const REQUEST = {
  ghostId: 'helper',
  ghostVersion: '1.0.0',
  origin: 'user-action' as const,
  message: '干活',
};

describe('权限档钳制', () => {
  it('普通任务使用 ask；保留旧 plan 和用户显式选择的完全访问', () => {
    expect(clampPluginTaskPermissionMode(undefined)).toBe('ask');
    expect(clampPluginTaskPermissionMode(undefined, 'plan')).toBe('plan');
    expect(clampPluginTaskPermissionMode('bypassPermissions')).toBe('bypassPermissions');
    expect(clampPluginTaskPermissionMode('unknown', 'plan')).toBe('plan');
    expect(clampPluginTaskPermissionMode('ask')).toBe('ask');
    expect(clampPluginTaskPermissionMode('acceptEdits')).toBe('acceptEdits');
    expect(clampPluginTaskPermissionMode('auto')).toBe('auto');
  });
});

describe('Pi 代办路由', () => {
  it('使用通用任务配置创建 Pi 会话', async () => {
    const createSession = vi.fn(async () => 'sess-pi');
    const resolveExecution = vi.fn(async () => ({ agentKind: 'pi' as const, model: 'gpt-5.5', fastMode: false }));
    const { deps, emitters } = makeDeps({
      readConfig: () => ({ agentKind: 'pi' }),
      createSession,
      resolveExecution,
    });
    const runner = createGhostErrandRunner(deps);
    const pending = runner(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-pi')).toBe(true));
    emitters.get('sess-pi')!.emit(doneEvent());
    await pending;

    expect(resolveExecution).toHaveBeenCalledWith({ agentKind: 'pi' }, undefined, undefined);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'pi', model: 'gpt-5.5' }),
    );
  });
});

describe('专属会话建/复用', () => {
  it('keeps using a plugin engine task after its speed is changed in the task view', async () => {
    const providerId = 'acp-plugin:example:engine';
    const { deps, emitters } = makeDeps({
      readSessionId: () => 'sess-old',
      getSessionRow: async () => ({ ...ACTIVE_ROW, agentKind: 'acp', providerId, model: 'm', fastMode: true }),
      resolveExecution: async () => ({ agentKind: 'acp', providerId, model: 'm', fastMode: false }),
    });
    const pending = createGhostErrandRunner(deps)(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-old')).toBe(true));
    emitters.get('sess-old')!.emit(doneEvent());
    await pending;
    expect(deps.createSession).not.toHaveBeenCalled();
  });

  it.each([
    { location: undefined, expectedSession: 'sess-old' },
    { location: null, expectedSession: 'sess-new' },
    { location: 'another-computer', expectedSession: 'sess-new' },
  ])('respects the saved location $location without changing legacy reuse', async ({ location, expectedSession }) => {
    const { deps, emitters } = makeDeps({
      readConfig: () => ({ agentKind: 'cc', providerId: 'same-provider', model: 'claude-x', agentDeviceId: location }),
      readSessionId: () => 'sess-old',
      getSessionRow: async () => ({ ...ACTIVE_ROW, providerId: 'same-provider', agentDeviceId: 'other-computer' }),
      resolveExecution: async () => ({ agentKind: 'claude-code', providerId: 'same-provider', model: 'claude-x',
        fastMode: false, ...(typeof location === 'string' ? { agentDeviceId: location } : {}) }),
    });
    const pending = createGhostErrandRunner(deps)(REQUEST);
    await vi.waitFor(() => expect(emitters.size).toBe(1));
    const actualSession = [...emitters.keys()][0];
    emitters.get(actualSession)!.emit(doneEvent());
    expect(await pending).toMatchObject({ ok: true, sessionId: expectedSession });
    expect(deps.createSession).toHaveBeenCalledTimes(expectedSession === 'sess-old' ? 0 : 1);
  });

  it('无映射时创建会话并写映射,onSession 尽早回报,投递成功才 onDispatched', async () => {
    const { deps, emitters, writes } = makeDeps();
    const runner = createGhostErrandRunner(deps);
    const seen: string[] = [];
    const dispatched: string[] = [];
    const p = runner(REQUEST, {
      onSession: (sid) => seen.push(sid),
      onDispatched: (sid) => dispatched.push(sid),
    });
    await vi.waitFor(() => {
      expect(emitters.has('sess-new')).toBe(true);
    });
    expect(seen).toEqual(['sess-new']);
    expect(dispatched).toEqual(['sess-new']);
    const e = emitters.get('sess-new')!;
    e.emit(textEvent('答案'));
    e.emit(doneEvent());
    const r = await p;
    expect(r).toMatchObject({ ok: true, sessionId: 'sess-new', text: '答案', agentKind: 'cc' });
    expect(writes).toContainEqual(['helper', 'sess-new']);
  });

  it('映射有效且配置匹配时复用,不再创建', async () => {
    const createSession = vi.fn(async () => 'should-not-happen');
    const { deps, emitters } = makeDeps({
      readSessionId: () => 'sess-old',
      createSession,
    });
    const runner = createGhostErrandRunner(deps);
    const p = runner(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-old')).toBe(true));
    const e = emitters.get('sess-old')!;
    e.emit(textEvent('ok'));
    e.emit(doneEvent());
    expect(await p).toMatchObject({ ok: true, sessionId: 'sess-old' });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('关键配置变了(权限档不匹配)→ 解除映射并重建', async () => {
    const { deps, emitters, writes } = makeDeps({
      readConfig: () => ({ permissionMode: 'auto' }),
      readSessionId: () => 'sess-old',
      getSessionRow: async (id) => (id === 'sess-old' ? ACTIVE_ROW : ACTIVE_ROW),
    });
    const runner = createGhostErrandRunner(deps);
    const p = runner(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-new')).toBe(true));
    const e = emitters.get('sess-new')!;
    e.emit(doneEvent());
    await p;
    expect(writes).not.toContainEqual(['helper', null]);
    expect(writes).toContainEqual(['helper', 'sess-new']);
  });

  it('配置目录经规范化再比对(尾斜杠不导致重建)', async () => {
    const createSession = vi.fn(async () => 'should-not-happen');
    const { deps, emitters } = makeDeps({
      readConfig: () => ({ workingDir: '/proj/demo/' }),
      readSessionId: () => 'sess-proj',
      getSessionRow: async () => ({
        ...ACTIVE_ROW,
        workspaceKind: 'project',
        workingDir: '/proj/demo',
      }),
      createSession,
    });
    const runner = createGhostErrandRunner(deps);
    const p = runner(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-proj')).toBe(true));
    emitters.get('sess-proj')!.emit(doneEvent());
    await p;
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe('插件转述目录(request.workingDir)', () => {
  it('台账里的目录:建会话带上该目录;归一化后的同目录会话可复用', async () => {
    const createSession = vi.fn(async () => 'sess-repo');
    const { deps, emitters } = makeDeps({
      createSession,
      isUserPickedDir: (ghostId, dir) => ghostId === 'helper' && dir === '/proj/repo',
    });
    const runner = createGhostErrandRunner(deps);
    const p = runner({ ...REQUEST, workingDir: '/proj/repo/' });
    await vi.waitFor(() => expect(emitters.has('sess-repo')).toBe(true));
    emitters.get('sess-repo')!.emit(doneEvent());
    await p;
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/proj/repo' }),
    );

    const createAgain = vi.fn(async () => 'should-not-happen');
    const second = makeDeps({
      createSession: createAgain,
      isUserPickedDir: () => true,
      readSessionId: () => 'sess-repo',
      getSessionRow: async () => ({
        ...ACTIVE_ROW,
        workspaceKind: 'project',
        workingDir: '/proj/repo',
      }),
    });
    const runner2 = createGhostErrandRunner(second.deps);
    const p2 = runner2({ ...REQUEST, workingDir: '/proj/repo' });
    await vi.waitFor(() => expect(second.emitters.has('sess-repo')).toBe(true));
    second.emitters.get('sess-repo')!.emit(doneEvent());
    await p2;
    expect(createAgain).not.toHaveBeenCalled();
  });

  it('台账里没有的目录 → INVALID_REQUEST,不建会话不投递', async () => {
    const createSession = vi.fn(async () => 'should-not-happen');
    const dispatch = vi.fn(async () => ({ ok: true as const, wakeKind: 'resumed' as const }));
    const { deps } = makeDeps({ createSession, dispatch, isUserPickedDir: () => false });
    const runner = createGhostErrandRunner(deps);
    const r = await runner({ ...REQUEST, workingDir: '/anywhere/else' });
    expect(r).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(createSession).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('用户在「AI 代办」卡配置了目录 → 用户配置优先,转述字段忽略(不查台账)', async () => {
    const createSession = vi.fn(async () => 'sess-cfg');
    const isUserPickedDir = vi.fn(() => false);
    const { deps, emitters } = makeDeps({
      readConfig: () => ({ workingDir: '/user/configured' }),
      createSession,
      isUserPickedDir,
    });
    const runner = createGhostErrandRunner(deps);
    const p = runner({ ...REQUEST, workingDir: '/ghost/says' });
    await vi.waitFor(() => expect(emitters.has('sess-cfg')).toBe(true));
    emitters.get('sess-cfg')!.emit(doneEvent());
    await p;
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/user/configured' }),
    );
    expect(isUserPickedDir).not.toHaveBeenCalled();
  });
});

describe('分会话钥匙(sessionKey)', () => {
  it('带钥匙:按 ghostId+key 读映射,新建后按同一把钥匙写映射', async () => {
    const readSessionId = vi.fn(() => null);
    const keyedWrites: Array<[string, string | null, string | undefined]> = [];
    const { deps, emitters } = makeDeps({
      readSessionId,
      writeSessionId: (ghostId, sessionId, sessionKey) => {
        keyedWrites.push([ghostId, sessionId, sessionKey]);
      },
    });
    const runner = createGhostErrandRunner(deps);
    const p = runner({ ...REQUEST, sessionKey: 'pr-123' });
    await vi.waitFor(() => expect(emitters.has('sess-new')).toBe(true));
    const e = emitters.get('sess-new')!;
    e.emit(textEvent('ok'));
    e.emit(doneEvent());
    await p;
    expect(readSessionId).toHaveBeenCalledWith('helper', 'pr-123');
    expect(keyedWrites).toContainEqual(['helper', 'sess-new', 'pr-123']);
  });

  it('钥匙间投递失败解除映射时同样带钥匙(不误伤共用间映射)', async () => {
    const keyedWrites: Array<[string, string | null, string | undefined]> = [];
    const { deps } = makeDeps({
      readSessionId: () => 'sess-1',
      writeSessionId: (ghostId, sessionId, sessionKey) => {
        keyedWrites.push([ghostId, sessionId, sessionKey]);
      },
      dispatch: async () => ({ ok: false as const, errorCode: 'ARCHIVED', message: '归档了' }),
    });
    const r = await createGhostErrandRunner(deps)({ ...REQUEST, sessionKey: 'pr-9' });
    expect(r).toMatchObject({ ok: false, errorCode: 'SESSION_UNAVAILABLE' });
    expect(keyedWrites).toContainEqual(['helper', null, 'pr-9']);
  });

  it('不带钥匙:读写映射的 sessionKey 一律是 undefined(旧行为不变)', async () => {
    const readSessionId = vi.fn(() => null);
    const keyedWrites: Array<[string, string | null, string | undefined]> = [];
    const { deps, emitters } = makeDeps({
      readSessionId,
      writeSessionId: (ghostId, sessionId, sessionKey) => {
        keyedWrites.push([ghostId, sessionId, sessionKey]);
      },
    });
    const runner = createGhostErrandRunner(deps);
    const p = runner(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-new')).toBe(true));
    emitters.get('sess-new')!.emit(doneEvent());
    await p;
    expect(readSessionId).toHaveBeenCalledWith('helper', undefined);
    expect(keyedWrites).toContainEqual(['helper', 'sess-new', undefined]);
  });
});

describe('忙检与投递', () => {
  it('会话正忙 → BUSY,不投递', async () => {
    const dispatch = vi.fn();
    const { deps } = makeDeps({
      readSessionId: () => 'sess-1',
      isSessionBusy: () => true,
      dispatch: dispatch as unknown as GhostErrandRunnerDeps['dispatch'],
    });
    const seen: string[] = [];
    const dispatched: string[] = [];
    expect(
      await createGhostErrandRunner(deps)(REQUEST, {
        onSession: (sid) => seen.push(sid),
        onDispatched: (sid) => dispatched.push(sid),
      }),
    ).toMatchObject({
      ok: false,
      errorCode: 'BUSY',
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(seen).toEqual(['sess-1']);
    expect(dispatched).toEqual([]);
  });

  it('投递返回 queued(竞态窗口)→ 如实报 BUSY', async () => {
    const { deps } = makeDeps({
      readSessionId: () => 'sess-1',
      dispatch: async () => ({ ok: true as const, wakeKind: 'queued' as const }),
    });
    const dispatched: string[] = [];
    expect(
      await createGhostErrandRunner(deps)(REQUEST, {
        onDispatched: (sid) => dispatched.push(sid),
      }),
    ).toMatchObject({
      ok: false,
      errorCode: 'BUSY',
    });
    expect(dispatched).toEqual([]);
  });

  it('投递成功但会话进程不可观察 → SESSION_UNAVAILABLE,不 onDispatched', async () => {
    const { deps } = makeDeps({
      readSessionId: () => 'sess-1',
      getObservableSession: () => null,
    });
    const dispatched: string[] = [];
    expect(
      await createGhostErrandRunner(deps)(REQUEST, {
        onDispatched: (sid) => dispatched.push(sid),
      }),
    ).toMatchObject({
      ok: false,
      errorCode: 'SESSION_UNAVAILABLE',
    });
    expect(dispatched).toEqual([]);
  });

  it('投递失败映射:NOT_FOUND/ARCHIVED → SESSION_UNAVAILABLE 并解除映射', async () => {
    const { deps, writes } = makeDeps({
      readSessionId: () => 'sess-1',
      dispatch: async () => ({ ok: false as const, errorCode: 'ARCHIVED', message: '归档了' }),
    });
    expect(await createGhostErrandRunner(deps)(REQUEST)).toMatchObject({
      ok: false,
      errorCode: 'SESSION_UNAVAILABLE',
    });
    expect(writes).toContainEqual(['helper', null]);
  });
});

describe('收口与取文', () => {
  it('观察器无文本时回落 DB 最新 assistant 消息', async () => {
    const { deps, emitters } = makeDeps({
      readSessionId: () => 'sess-1',
      readLatestAssistantText: async () => 'DB 里的答案',
    });
    const runner = createGhostErrandRunner(deps);
    const p = runner(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-1')).toBe(true));
    emitters.get('sess-1')!.emit(doneEvent());
    expect(await p).toMatchObject({ ok: true, text: 'DB 里的答案' });
  });

  it('终态错误 → TURN_FAILED', async () => {
    const { deps, emitters } = makeDeps({ readSessionId: () => 'sess-1' });
    const runner = createGhostErrandRunner(deps);
    const p = runner(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-1')).toBe(true));
    emitters.get('sess-1')!.emit(
      { type: 'error', data: { message: '模型炸了', isTerminal: true } } as unknown as AgentEvent,
    );
    expect(await p).toMatchObject({ ok: false, errorCode: 'TURN_FAILED' });
  });

  it('超时 → TIMEOUT', async () => {
    const { deps, emitters } = makeDeps({ readSessionId: () => 'sess-1' });
    const runner = createGhostErrandRunner({ ...deps, turnTimeoutMs: 20 });
    const p = runner(REQUEST);
    await vi.waitFor(() => expect(emitters.has('sess-1')).toBe(true));
    expect(await p).toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
  });
});

 describe('model admission and recovery before legacy execution', () => {
   it('retains a failed task mapping and never dispatches an unavailable route', async () => {
     const { deps, writes } = makeDeps({ readSessionId: () => 'old',
       resolveExecution: async () => { throw Error('供应商未连接，请重新选择'); } });
     expect(await createGhostErrandRunner(deps)(REQUEST)).toMatchObject({ ok: false, errorCode: 'SESSION_UNAVAILABLE' });
     expect(deps.createSession).not.toHaveBeenCalled();
     expect(deps.dispatch).not.toHaveBeenCalled();
     expect(writes).toEqual([]);
   });
   it('retains the old history mapping when replacement creation fails', async () => {
     const { deps, writes } = makeDeps({ readSessionId: () => 'old',
       readConfig: () => ({ model: 'new-model' }), createSession: vi.fn(async () => { throw Error('create failed'); }) });
     expect(await createGhostErrandRunner(deps)(REQUEST)).toMatchObject({ ok: false });
     expect(writes).toEqual([]);
     expect(deps.dispatch).not.toHaveBeenCalled();
   });
   it('keeps user-repaired Codex tasks and their history when app defaults change', async () => {
     const repaired = { ...ACTIVE_ROW, agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' };
     const { deps, emitters, writes } = makeDeps({ readSessionId: () => 'repaired', getSessionRow: async () => repaired });
     const result = createGhostErrandRunner(deps)({ ...REQUEST, sourceSessionId: 'caller' });
     await vi.waitFor(() => expect(emitters.has('repaired')).toBe(true));
     emitters.get('repaired')!.emit(doneEvent());
     expect(await result).toMatchObject({ ok: true, sessionId: 'repaired', model: 'gpt-6-astra' });
     expect(deps.createSession).not.toHaveBeenCalled();
     expect(writes).toEqual([]);
   });
   it('does not send after the user changes a validated task route', async () => {
     let reads = 0;
     const { deps } = makeDeps({ readSessionId: () => 'old', getSessionRow: async () =>
       ++reads === 1 ? ACTIVE_ROW : { ...ACTIVE_ROW, model: 'changed-model' } });
     expect(await createGhostErrandRunner(deps)(REQUEST)).toMatchObject({ ok: false, errorCode: 'SESSION_UNAVAILABLE' });
     expect(deps.dispatch).not.toHaveBeenCalled();
   });
 });

it('does not dispatch when plugin permission changes during model admission', async () => {
  let permissionMode: 'auto' | 'plan' = 'auto';
  const { deps } = makeDeps({
    readConfig: () => ({ permissionMode }),
    resolveExecution: async () => {
      permissionMode = 'plan';
      return { agentKind: 'claude-code', model: 'claude-x', fastMode: false };
    },
  });
  const result = await createGhostErrandRunner(deps)(REQUEST);
  expect(result).toMatchObject({ ok: false, errorCode: 'SESSION_UNAVAILABLE' });
  expect(deps.createSession).not.toHaveBeenCalled();
  expect(deps.dispatch).not.toHaveBeenCalled();
});
