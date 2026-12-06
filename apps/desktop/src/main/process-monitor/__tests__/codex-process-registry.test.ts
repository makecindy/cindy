import { beforeEach, describe, expect, it } from 'vitest';

import {
  _resetCodexProcessRegistryForTests,
  registerAgentProcess,
  registerCodexProcessRole,
  resolveAgentProcessRegistration,
  resolveCodexProcessRole,
} from '../codex-process-registry.js';

beforeEach(() => {
  _resetCodexProcessRegistryForTests();
});

describe('codex process registry', () => {
  it('登记角色并在 disposer 时清理', () => {
    const dispose = registerCodexProcessRole(101, 'task-host');
    expect(resolveCodexProcessRole(101)).toBe('task-host');
    dispose();
    dispose();
    expect(resolveCodexProcessRole(101)).toBeNull();
  });

  it('PID 复用后旧 disposer 不会删除新登记', () => {
    const disposeOld = registerCodexProcessRole(101, 'task-host');
    const disposeNew = registerCodexProcessRole(101, 'control-plane-service');
    disposeOld();
    expect(resolveCodexProcessRole(101)).toBe('control-plane-service');
    disposeNew();
    expect(resolveCodexProcessRole(101)).toBeNull();
  });

  it('同一 PID 的每次实际 spawn 都获得不同 generation，旧 disposer 不影响新实例', () => {
    const disposeOld = registerAgentProcess(202, 'claude', 'task-host');
    const oldRegistration = resolveAgentProcessRegistration(202);
    const disposeNew = registerAgentProcess(202, 'claude', 'task-host');
    const newRegistration = resolveAgentProcessRegistration(202);

    expect(oldRegistration).toMatchObject({ kind: 'claude', role: 'task-host' });
    expect(newRegistration).toMatchObject({ kind: 'claude', role: 'task-host' });
    expect(newRegistration?.instanceId).not.toBe(oldRegistration?.instanceId);

    disposeOld();
    expect(resolveAgentProcessRegistration(202)).toEqual(newRegistration);
    disposeNew();
    expect(resolveAgentProcessRegistration(202)).toBeNull();
  });

  it('resident 脚本执行体以 script 类型和自动化名登记，撤销后从面板数据消失', () => {
    const dispose = registerAgentProcess(205, 'script', 'control-plane-service', null, undefined, '夜间巡检');
    expect(resolveAgentProcessRegistration(205)).toMatchObject({ kind: 'script', label: '夜间巡检' });
    dispose();
    expect(resolveAgentProcessRegistration(205)).toBeNull();
  });

  it('登记的宿主 sessionId 随登记可查;未传时为 null,换 spawn 时随新值替换', () => {
    registerAgentProcess(203, 'pi', 'task-host');
    expect(resolveAgentProcessRegistration(203)?.sessionId).toBeNull();

    registerAgentProcess(204, 'pi', 'task-host', 'session-a');
    expect(resolveAgentProcessRegistration(204)?.sessionId).toBe('session-a');
    registerAgentProcess(204, 'pi', 'task-host', 'session-b');
    expect(resolveAgentProcessRegistration(204)?.sessionId).toBe('session-b');
  });
});
