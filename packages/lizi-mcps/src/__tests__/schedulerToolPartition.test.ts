import { describe, expect, it } from 'vitest';
import { SCHEDULER_TASK_ACTION_TOOL_NAMES, SCHEDULER_UNPROTECTED_TOOL_NAMES } from '@cindy/maker-shared';
import { registerSchedulerTools } from '../cindy_schedulerMcpServer.js';
import { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from '../types.js';

const sessionContext = { agentKind: 'claude-code', workingDir: '' } as LiziMcpSessionContext;

function allCapabilities(): SchedulerMcpDeps {
  const handler: ProxyHandler<(...args: unknown[]) => unknown> = {
    get: () => probe,
    has: () => true,
    apply: () => probe,
  };
  const probe = new Proxy(function capability() {
    return probe;
  }, handler);
  return probe as unknown as SchedulerMcpDeps;
}

function registeredToolNames(): string[] {
  const registry = new SchedulerToolRegistry();
  registerSchedulerTools(registry, allCapabilities(), () => sessionContext);
  return registry.list().map(tool => tool.name).sort();
}

describe('scheduler tool authorization partition', () => {
  it('classifies every registered scheduler tool exactly once', () => {
    const partitioned = [...SCHEDULER_TASK_ACTION_TOOL_NAMES, ...SCHEDULER_UNPROTECTED_TOOL_NAMES].sort();

    expect(new Set(partitioned).size).toBe(partitioned.length);
    expect(partitioned).toEqual(registeredToolNames());
  });

  it('keeps schedule_restart under explicit authorization', () => {
    expect(SCHEDULER_TASK_ACTION_TOOL_NAMES).toContain('schedule_restart');
    expect(SCHEDULER_UNPROTECTED_TOOL_NAMES).not.toContain('schedule_restart');
  });
});
