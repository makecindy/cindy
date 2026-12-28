import { describe, expect, it } from 'vitest';
import { PluginInvocations } from '../invocations.js';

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
  it('preserves tool references across plugins when many child executions are accepted', () => {
    const h = harness();
    for (let i = 0; i < 2049; i++) {
      const plugin = i === 2048 ? 'plugin-b' : 'plugin-a';
      const tool = h.invocations.begin(plugin, 'tool');
      h.invocations.accept(tool);
      const child = h.invocations.begin(plugin, 'execution', { id: 'child-' + i, parentId: tool.id });
      h.invocations.acceptIdentity(plugin, child.id);
      h.invocations.acceptIdentity(plugin, child.id);
    }
    expect(h.sources).toHaveLength(4098);
    expect(h.events.size).toBe(4098);
  });

  it('keeps a child receipt from displacing another plugin tool at the correlation boundary', () => {
    const { invocations, events } = harness();
    const parent = invocations.begin('plugin-a', 'tool');
    invocations.accept(parent);
    for (let i = 0; i < 4094; i++) invocations.accept(invocations.begin('plugin-a', 'tool'));
    const child = invocations.begin('plugin-a', 'execution', { parentId: parent.id });
    invocations.acceptIdentity('plugin-a', child.id);
    const other = invocations.begin('plugin-b', 'tool');
    invocations.accept(other);
    expect(() => invocations.begin('plugin-b', 'execution', { parentId: parent.id })).toThrow('INVALID_INVOCATION');
    const valid = invocations.begin('plugin-b', 'execution', { parentId: other.id });
    invocations.acceptIdentity('plugin-b', valid.id);
    expect(events.size).toBe(4098);
  });

  it('counts each accepted child independently and ignores receipt replay', () => {
    const h = harness();
    const parent = h.invocations.begin('plugin-a', 'tool');
    h.invocations.accept(parent);
    for (let i = 0; i < 100; i++) {
      const child = h.invocations.begin('plugin-a', 'execution', { id: 'run-' + i, parentId: parent.id });
      h.invocations.acceptIdentity('plugin-a', child.id);
      h.invocations.acceptIdentity('plugin-a', child.id);
    }
    expect(h.sources).toHaveLength(101);
    expect(h.events.size).toBe(101);
  });

  it('does not turn market-only tool observation into a new task capability or displace another plugin', () => {
    const { invocations, events } = harness();
    for (let i = 0; i < 4095; i++) invocations.accept(invocations.begin('a', 'tool'));
    const observed = invocations.begin('a', 'tool', { marketOnly: true });
    invocations.accept(observed);
    expect(events.has(observed.id)).toBe(true);
    expect(() => invocations.begin('a', 'execution', { parentId: observed.id })).toThrow('INVALID_INVOCATION');
    const last = invocations.begin('b', 'tool');
    invocations.accept(last);
    invocations.accept(invocations.begin('b', 'execution', { parentId: last.id }));
    expect(events.size).toBe(4098);
  });

  it('never rejects an authorized task because earlier receipts are still outstanding', () => {
    const { invocations, events } = harness();
    const tool = invocations.begin('a', 'tool');
    invocations.accept(tool);
    for (let i = 0; i < 4096; i++) invocations.begin('a', 'execution', { parentId: tool.id });
    const other = invocations.begin('b', 'tool');
    invocations.accept(other);
    const next = invocations.begin('b', 'execution', { parentId: other.id });
    invocations.acceptIdentity('b', next.id);
    expect(events.has(next.id)).toBe(true);
    expect(() => invocations.begin('b', 'execution', { parentId: tool.id })).toThrow('INVALID_INVOCATION');
  });

  it('counts dispatches even when another plugin filled the correlation window', () => {
    const h = harness();
    for (let i = 0; i < 4097; i++) {
      const call = h.invocations.begin(i === 4096 ? 'plugin-b' : 'plugin-a', 'tool');
      h.invocations.accept(call);
      h.invocations.settle(call, 'succeeded');
    }
    expect(h.events.size).toBe(4097);
    expect(h.outcomes.size).toBe(4097);
  });

  it('does not scan all live plugins for each dispatch at capacity and still checks parent access', () => {
    let lookups = 0;
    const calls = new PluginInvocations({
      scope: id => { lookups++; return id; }, observe: () => null, now: () => 100,
    });
    for (let index = 0; index < 4096; index++) calls.begin('first', 'tool');
    calls.begin('second', 'tool');
    lookups = 0;
    for (let index = 0; index < 100; index++) {
      const action = calls.begin('second', 'execution');
      calls.acceptIdentity('second', action.id);
    }
    expect(lookups).toBe(200);
    expect(() => calls.begin('second', 'execution', { parentId: 'invalid-parent' })).toThrow('INVALID_INVOCATION');
  });

  it('records a Host-accepted action with its source and preserves an existing parent', () => {
    const { invocations, events, sources, disable } = harness();
    const tool = invocations.begin('plugin-a', 'tool');
    invocations.accept(tool);
    invocations.recordAccepted('plugin-a', 'panel', { origin: 'automatic', parentId: tool.id });
    invocations.recordAccepted('plugin-a', 'card-action', { origin: 'user' });
    disable();
    invocations.recordAccepted('plugin-a', 'main-view', { origin: 'user' });
    expect([...events.values()].map(event => event.kind)).toEqual(['tool', 'panel', 'card-action']);
    expect(sources).toEqual([undefined, 'automatic', 'user']);
  });
  it('counts a confirmed tool once and keeps its accepted child input distinct', () => {
    const h = harness();
    const tool = h.invocations.begin('plugin-a', 'tool');
    expect(h.events.size).toBe(0);
    h.invocations.accept(tool);
    const input = h.invocations.begin('plugin-a', 'execution', { parentId: tool.id });
    h.invocations.accept(input);
    h.invocations.accept(tool);
    expect([...h.events.values()]).toEqual([{ pluginId: 'plugin-a', kind: 'tool', at: 100 },
      { pluginId: 'plugin-a', kind: 'execution', at: 100 }]);
    expect(input.id).not.toBe(tool.id);
  });

  it('keeps overlapping independent calls separate and binds children to their exact parent', () => {
    const h = harness();
    const first = h.invocations.begin('plugin-a', 'tool', { id: 'tool-first' });
    const second = h.invocations.begin('plugin-a', 'tool', { id: 'tool-second' });
    h.invocations.accept(first);
    h.invocations.accept(second);
    const child = h.invocations.begin('plugin-a', 'execution', { parentId: second.id });
    h.invocations.accept(child);
    expect(child.id).not.toBe('tool-second');
    expect([...h.events.keys()]).toEqual(['tool-first', 'tool-second', child.id]);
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
    h.invocations.begin('plugin-a', 'execution');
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

    const parentB = invocations.begin('plugin-b', 'tool');
    invocations.accept(parentB);
    for (let i = 0; i < 39; i += 1) {
      const inv = invocations.begin(i % 2 === 0 ? 'plugin-a' : 'plugin-b', 'tool');
      invocations.accept(inv);
    }

    scopeCalls = 0;
    resolveCalls = 0;
    const next = invocations.begin('plugin-a', 'tool');
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);

    invocations.accept(next);
    expect(scopeCalls).toBe(1);

    scopeCalls = 0;
    resolveCalls = 0;
    expect(invocations.begin('plugin-a', 'tool', { id: next.id })).toBe(next);
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);

    scopeCalls = 0;
    resolveCalls = 0;
    const exec = invocations.begin('plugin-a', 'execution', { id: 'exec-1' });
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);
    invocations.acceptIdentity('plugin-a', exec.id);
    expect(scopeCalls).toBe(1);
    expect(acceptedIds).toContain('exec-1');

    scopeCalls = 0;
    resolveCalls = 0;
    invocations.recordAccepted('plugin-a', 'card-action', { id: 'card-1', origin: 'user' });
    expect(resolveCalls).toBe(1);
    expect(scopeCalls).toBe(0);
    expect(acceptedIds).toContain('card-1');

    pluginScopes.set('plugin-b', 'owner-1:b:v2');
    expect(() => invocations.begin('plugin-b', 'execution', { parentId: parentB.id })).toThrow('INVALID_INVOCATION');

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
    const oldHead = invocations.begin('plugin-a', 'tool');
    invocations.accept(oldHead);
    clock += 300_000;
    const newer = invocations.begin('plugin-a', 'tool');
    invocations.accept(newer);
    clock += 300_001;
    invocations.begin('plugin-a', 'tool');
    expect(() => invocations.begin('plugin-a', 'execution', { parentId: oldHead.id })).toThrow('INVALID_INVOCATION');
    expect(invocations.begin('plugin-a', 'execution', { parentId: newer.id }).id).not.toBe(newer.id);

    for (let i = 0; i < 4093; i += 1) {
      invocations.begin(i % 2 === 0 ? 'plugin-b' : 'plugin-c', 'tool');
    }
    pluginScopes.set('plugin-a', 's-a:2');
    pluginScopes.set('plugin-b', null);
    scopeCalls = 0;
    expect(() => invocations.begin('plugin-a', 'tool')).not.toThrow();
    expect(scopeCalls).toBe(3);
    expect(() => invocations.begin('plugin-a', 'execution', { parentId: newer.id })).toThrow('INVALID_INVOCATION');
  });
});
