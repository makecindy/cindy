import { describe, expect, it } from 'vitest';
import { PluginInvocations } from '../invocations.js';

/*
 * 生产入口与结果：宿主调用关联确认后生成一条事件，子步骤和重试不增量。
 * 依据：通用调用统计 scope；现有工具派发测试不覆盖主动执行关联。
 * 最小失败输入：同一调用的工具派发与投递各确认一次；伪造跨插件父调用。
 * tier：unit，注入身份/时钟/事件账本，不启动 Electron 或真实任务。
 */
function harness() {
  let epoch = 'owner-1';
  let clock = 100;
  let sequence = 0;
  let historyCurrent = true;
  let enabled = true;
  const events = new Map<string, { pluginId: string; kind: string; at: number }>();
  const sources: unknown[] = [];
  const outcomes = new Map<string, string>();
  const invocations = new PluginInvocations({
    scope: pluginId => enabled ? `${epoch}:${pluginId}:approved-1` : null,
    id: () => `host-${++sequence}`,
    now: () => clock,
    observe: (pluginId, source) => {
      const owner = epoch;
      return {
        isCurrent: () => owner === epoch && historyCurrent,
        accepted: (id, kind, at) => {
          events.set(id, { pluginId, kind, at });
          sources.push(source.origin);
        },
        settled: (id, outcome) => outcomes.set(id, outcome),
      };
    },
  });
  return { invocations, events, outcomes, sources, changeOwner: () => { epoch = 'owner-2'; },
    clear: () => { historyCurrent = false; },
    disable: () => { enabled = false; },
    expire: () => { clock += 600_001; } };
}

describe('Host-owned plugin invocations', () => {
  it('records a Host-accepted action with its source and preserves an existing parent', () => {
    const { invocations, events, sources, disable } = harness();
    const tool = invocations.begin('plugin-a', 'tool');
    invocations.accept(tool);
    invocations.recordAccepted('plugin-a', 'panel', { origin: 'automatic', parentId: tool.id });
    invocations.recordAccepted('plugin-a', 'card-action', { origin: 'user' });
    disable();
    invocations.recordAccepted('plugin-a', 'main-view', { origin: 'user' });
    expect([...events.values()].map(event => event.kind)).toEqual(['tool', 'card-action']);
    expect(sources).toEqual([undefined, 'user']);
  });
  it('counts a confirmed tool once and keeps its child input in the same invocation', () => {
    const h = harness();
    const tool = h.invocations.begin('plugin-a', 'tool');
    expect(h.events.size).toBe(0);
    h.invocations.accept(tool);
    const input = h.invocations.begin('plugin-a', 'execution', { parentId: tool.id });
    h.invocations.accept(input);
    h.invocations.accept(tool);
    expect([...h.events.values()]).toEqual([{ pluginId: 'plugin-a', kind: 'tool', at: 100 }]);
    expect(input.id).toBe(tool.id);
  });

  it('keeps overlapping independent calls separate and binds children to their exact parent', () => {
    const h = harness();
    const first = h.invocations.begin('plugin-a', 'tool', { id: 'tool-first' });
    const second = h.invocations.begin('plugin-a', 'tool', { id: 'tool-second' });
    h.invocations.accept(first);
    h.invocations.accept(second);
    const child = h.invocations.begin('plugin-a', 'execution', { parentId: second.id });
    h.invocations.accept(child);
    expect(child.id).toBe('tool-second');
    expect([...h.events.keys()]).toEqual(['tool-first', 'tool-second']);
  });

  it('rejects unknown, unconfirmed and cross-plugin parent identities without recording', () => {
    const h = harness();
    const parent = h.invocations.begin('plugin-a', 'tool');
    for (const [pluginId, parentId] of [['plugin-a', 'forged'], ['plugin-a', parent.id], ['plugin-b', parent.id]]) {
      expect(() => h.invocations.begin(pluginId!, 'execution', { parentId })).toThrow('INVALID_INVOCATION');
    }
    h.invocations.accept(parent);
    expect(() => h.invocations.begin('plugin-b', 'execution', { parentId: parent.id })).toThrow('INVALID_INVOCATION');
    expect(h.events.size).toBe(1);
  });

  it('never records a late input after account scope changes', () => {
    const h = harness();
    const pending = h.invocations.begin('plugin-a', 'tool');
    h.changeOwner();
    expect(() => h.invocations.accept(pending)).toThrow('INVALID_INVOCATION');
    expect(h.events.size).toBe(0);
  });

  it('expires correlation instead of attaching new input to an old invocation', () => {
    const h = harness();
    const parent = h.invocations.begin('plugin-a', 'tool');
    h.invocations.accept(parent);
    h.expire();
    expect(() => h.invocations.begin('plugin-a', 'execution', { parentId: parent.id })).toThrow('INVALID_INVOCATION');
    expect(h.events.size).toBe(1);
  });

  it('keeps an accepted invocation when its later work is cancelled', () => {
    const h = harness();
    const root = h.invocations.begin('plugin-a', 'execution');
    h.invocations.accept(root);
    h.invocations.settle(root, 'cancelled');
    expect(h.events.size).toBe(1);
  });

  it('settles an in-flight tool after its parent-correlation window expires', () => {
    const h = harness();
    const tool = h.invocations.begin('plugin-a', 'tool');
    h.invocations.accept(tool);
    h.expire();
    h.invocations.begin('plugin-a', 'execution'); // Prunes expired correlation entries.
    h.invocations.settle(tool, 'succeeded');
    expect(h.outcomes.get(tool.id)).toBe('succeeded');
    expect(() => h.invocations.settle({ ...tool }, 'failed')).toThrow('INVALID_INVOCATION');
    h.changeOwner();
    expect(() => h.invocations.settle(tool, 'failed')).toThrow('INVALID_INVOCATION');
  });

  it('does not associate a new input with a cleared usage history', () => {
    const h = harness();
    const root = h.invocations.begin('plugin-a', 'tool');
    h.invocations.accept(root);
    h.clear();
    expect(() => h.invocations.begin('plugin-a', 'execution', { parentId: root.id })).toThrow('INVALID_INVOCATION');
  });

  it('retains cancellation outcome when disabling prevents further calls', () => {
    const h = harness();
    const tool = h.invocations.begin('plugin-a', 'tool');
    h.invocations.accept(tool);
    h.disable();
    expect(() => h.invocations.begin('plugin-a', 'execution', { parentId: tool.id })).toThrow('INVALID_INVOCATION');
    h.invocations.settle(tool, 'cancelled');
    expect(h.outcomes.get(tool.id)).toBe('cancelled');
    expect(h.events.size).toBe(1);
  });

  /* 测试价值（GLOBAL-54SD-M26R：PluginInvocations.begin 不得按活跃表长度 O(K) 扫全表 scope，acceptIdentity 不得重复核验）
   * - 生产入口与可观察结果：PluginInvocations.begin / acceptIdentity / recordAccepted；活跃调用积累后每次 begin
   *   仅做 O(1) 次 scope/resolve，acceptIdentity 仅核验一次 scope，同时其他插件 scope 失效时仍拒绝父关联并在满额时去重回收。
   * - Bug／规则依据：线上性能报告 GLOBAL-54SD-M26R（begin 全表扫 scope 引发 8.86s 主线程阻塞）；plugin-security-and-authoring.md §3。
   * - 现有覆盖缺口：原用例未断言 scope/resolve 调用次数随活跃条目增长的复杂度，也未覆盖 acceptIdentity 单次核验与满额去重驱逐。
   * - 最小失败输入：先登记 40 条活跃调用再调用 begin('plugin-a', 'tool')，以及调用 acceptIdentity；改前 begin 触发 41 次 scope、acceptIdentity 触发 2 次。
   * - tier：unit（纯内存依赖注入，无 I/O 或 Electron）。
   * - 实测耗时：<0.05s。
   */
  it('keeps begin O(1) as active invocations grow, deduplicates acceptIdentity, and still enforces cross-plugin invalidation', () => {
    const pluginScopes = new Map<string, string | null>([
      ['plugin-a', 'owner-1:a:v1'],
      ['plugin-b', 'owner-1:b:v1'],
    ]);
    let scopeCalls = 0;
    let resolveCalls = 0;
    let clock = 100;
    let seq = 0;
    const acceptedIds: string[] = [];
    const invocations = new PluginInvocations({
      scope: pluginId => {
        scopeCalls += 1;
        return pluginScopes.get(pluginId) ?? null;
      },
      resolve: pluginId => {
        resolveCalls += 1;
        const scope = pluginScopes.get(pluginId) ?? null;
        if (!scope) return null;
        return {
          scope,
          observe: () => ({
            isCurrent: () => true,
            accepted: id => { acceptedIds.push(id); },
            settled: () => {},
          }),
        };
      },
      observe: () => {
        throw new Error('observe should not be called separately when resolve is provided');
      },
      now: () => clock,
      id: () => `inv-${++seq}`,
    });

    // Accumulate 40 live entries across two plugins within the 10-minute lifetime window.
    const parentB = invocations.begin('plugin-b', 'tool');
    invocations.accept(parentB);
    for (let i = 0; i < 39; i += 1) {
      const inv = invocations.begin(i % 2 === 0 ? 'plugin-a' : 'plugin-b', 'tool');
      invocations.accept(inv);
    }

    // One new begin + accept must stay O(1) instead of rescanning all 40 live entries.
    scopeCalls = 0;
    resolveCalls = 0;
    const next = invocations.begin('plugin-a', 'tool');
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);

    invocations.accept(next);
    expect(scopeCalls).toBe(1);

    // Repeating begin with the same live id must reuse the resolved scope without another scope() call.
    scopeCalls = 0;
    resolveCalls = 0;
    expect(invocations.begin('plugin-a', 'tool', { id: next.id })).toBe(next);
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);

    // acceptIdentity must check scope once (not twice via current() -> accept() -> current()).
    scopeCalls = 0;
    resolveCalls = 0;
    const exec = invocations.begin('plugin-a', 'execution', { id: 'exec-1' });
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);
    invocations.acceptIdentity('plugin-a', exec.id);
    expect(scopeCalls).toBe(1);
    expect(acceptedIds).toContain('exec-1');

    // recordAccepted reuses resolve without calling scope() separately.
    scopeCalls = 0;
    resolveCalls = 0;
    invocations.recordAccepted('plugin-a', 'card-action', { id: 'card-1', origin: 'user' });
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);
    expect(acceptedIds).toContain('card-1');

    // Invalidating plugin-b's scope must still fail closed on parent lookup even without eager sweep.
    pluginScopes.set('plugin-b', 'owner-1:b:v2');
    expect(() => invocations.begin('plugin-b', 'execution', { parentId: parentB.id })).toThrow('INVALID_INVOCATION');

    // Expired entries are still pruned in pure memory without calling scope().
    clock += 600_001;
    scopeCalls = 0;
    resolveCalls = 0;
    invocations.begin('plugin-a', 'tool');
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);
  });

  it('pops expired head entries in O(1) and sweeps stale entries deduplicated per pluginId only at capacity', () => {
    const pluginScopes = new Map<string, string | null>([
      ['plugin-a', 's-a:1'],
      ['plugin-b', 's-b:1'],
      ['plugin-c', 's-c:1'],
    ]);
    let scopeCalls = 0;
    let clock = 100;
    let seq = 0;
    const invocations = new PluginInvocations({
      scope: pluginId => {
        scopeCalls += 1;
        return pluginScopes.get(pluginId) ?? null;
      },
      observe: () => ({ isCurrent: () => true, accepted: () => {}, settled: () => {} }),
      now: () => clock,
      id: () => `cap-${++seq}`,
    });
    // Head-pop expiry: oldest expired entries are removed while stopping at the first live entry.
    const oldHead = invocations.begin('plugin-a', 'tool');
    invocations.accept(oldHead);
    clock += 300_000;
    const newer = invocations.begin('plugin-a', 'tool');
    invocations.accept(newer);
    clock += 300_001; // oldHead expired (600_001ms old), newer still live (300_001ms old).
    invocations.begin('plugin-a', 'tool');
    expect(() => invocations.begin('plugin-a', 'execution', { parentId: oldHead.id })).toThrow('INVALID_INVOCATION');
    expect(invocations.begin('plugin-a', 'execution', { parentId: newer.id }).id).toBe(newer.id);

    // Fill to MAX_ENTRIES (4096) across plugin-a, plugin-b and plugin-c.
    for (let i = 0; i < 4094; i += 1) {
      invocations.begin(i % 2 === 0 ? 'plugin-b' : 'plugin-c', 'tool');
    }
    // Change plugin-a scope and invalidate plugin-b: next begin('plugin-a') hits capacity
    // and sweeps both stale plugin-a entries (reusing resolved scope) and plugin-b once per pluginId.
    pluginScopes.set('plugin-a', 's-a:2');
    pluginScopes.set('plugin-b', null);
    scopeCalls = 0;
    expect(() => invocations.begin('plugin-a', 'tool')).not.toThrow();
    // 1 for plugin-a itself + 1 for plugin-b + 1 for plugin-c = 3 (not 4097).
    expect(scopeCalls).toBe(3);
    expect(() => invocations.begin('plugin-a', 'execution', { parentId: newer.id })).toThrow('INVALID_INVOCATION');
  });
});
