import { describe, expect, it } from 'vitest';

import { createSubagentLiveCardTracker } from '../subagent-live-cards.js';
import { readCodexSubagentSpawnRegistration } from '../translator.js';

function v2SpawnItem(id: string, agentThreadId: string, agentPath?: string, model?: string) {
  return {
    type: 'subAgentActivity',
    id,
    kind: 'started',
    agentThreadId,
    ...(agentPath ? { agentPath } : {}),
    ...(model ? { model } : {}),
  };
}

function v1SpawnItem(id: string, receiverThreadIds: string[], model?: string) {
  return {
    type: 'collabAgentToolCall',
    id,
    tool: 'spawnAgent',
    senderThreadId: 'root-1',
    receiverThreadIds,
    prompt: 'survey the repo rules',
    ...(model ? { model } : {}),
  };
}

function toolItem(id: string, type = 'commandExecution') {
  return { item: { id, type } };
}

describe('readCodexSubagentSpawnRegistration', () => {
  it('maps V2 subAgentActivity to its child thread', () => {
    expect(readCodexSubagentSpawnRegistration(v2SpawnItem('i-1', 't-child', '/root/scout', 'gpt-5.6-terra'))).toEqual({
      taskId: 'i-1',
      childThreadIds: ['t-child'],
      agentPath: '/root/scout',
      model: 'gpt-5.6-terra',
    });
  });

  it('maps V1 collab spawn to every receiver thread', () => {
    expect(readCodexSubagentSpawnRegistration(v1SpawnItem('i-2', ['t-a', 't-b'], 'codex/gpt-5.5'))).toEqual({
      taskId: 'i-2',
      childThreadIds: ['t-a', 't-b'],
      model: 'codex/gpt-5.5',
    });
  });

  it('ignores non-spawn collab tools and non-started activity', () => {
    expect(
      readCodexSubagentSpawnRegistration({
        type: 'collabAgentToolCall',
        id: 'i-3',
        tool: 'wait',
        receiverThreadIds: ['t-a'],
      }),
    ).toBeNull();
    expect(
      readCodexSubagentSpawnRegistration({ ...v2SpawnItem('i-4', 't-c'), kind: 'interacted' }),
    ).toBeNull();
    expect(readCodexSubagentSpawnRegistration({ type: 'commandExecution', id: 'i-5' })).toBeNull();
    expect(readCodexSubagentSpawnRegistration(null)).toBeNull();
  });

  it('ignores spawn items without any resolvable child thread', () => {
    expect(readCodexSubagentSpawnRegistration({ type: 'subAgentActivity', id: 'i-6', kind: 'started' })).toBeNull();
    expect(readCodexSubagentSpawnRegistration({ ...v1SpawnItem('i-7', []) })).toBeNull();
  });
});

describe('createSubagentLiveCardTracker', () => {
  it('preserves child dialogue across out-of-order spawn and keeps private reasoning out', () => {
    const tracker = createSubagentLiveCardTracker();
    const item = (type: string, id: string, fields = {}) => ({ item: { type, id, ...fields } });
    expect(tracker.handleDescendantNotification('child', 'item/completed', item('agentMessage', 'a', { text: 'checking' }))).toBeNull();
    expect(tracker.noteSpawnItem(v2SpawnItem('spawn', 'child'))?.subagentTranscript).toMatchObject([
      { childId: 'child', role: 'subagent', content: 'checking' },
    ]);
    const delta = tracker.handleDescendantNotification('child', 'item/agentMessage/delta', { itemId: 'answer', delta: '4' });
    const final = tracker.handleDescendantNotification('child', 'item/completed', item('agentMessage', 'answer', { text: '42' }));
    expect(delta?.subagentTranscript?.[0]).toMatchObject({ content: '4', id: final?.subagentTranscript?.[0].id });
    expect(tracker.handleDescendantNotification('child', 'item/completed', item('reasoning', 'b', { text: 'hidden' }))).toBeNull();
    const completed = tracker.handleDescendantNotification('child', 'item/completed',
      item('commandExecution', 'c', { command: 'expr 17 + 25', aggregatedOutput: '42', exitCode: 0 }));
    expect(completed?.subagentTranscript).toMatchObject([{ childId: 'child', toolName: 'exec', toolPhase: 'end', content: '42' }]);
  });

  it('aggregates tokens / tool uses / duration onto the spawn card taskId', () => {
    let clock = 1_000;
    const tracker = createSubagentLiveCardTracker({ now: () => clock });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child', '/root/scout'));

    clock = 3_500;
    const afterTool = tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-1'));
    expect(afterTool).toEqual({
      taskId: 'card-1',
      status: 'running',
      agentPath: '/root/scout',
      totalTokens: 0,
      toolUses: 1,
      durationMs: 2_500,
      lastToolName: 'exec',
      recentActivities: [{ id: 'x-1', toolName: 'exec', status: 'running' }],
    });

    const afterUsage = tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
      tokenUsage: { total: { totalTokens: 12_345 } },
    });
    expect(afterUsage?.totalTokens).toBe(12_345);
    expect(afterUsage?.toolUses).toBe(1);
  });

  it('subtracts forked parent history from the token count shown on a subagent card', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });

    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'restored-parent-turn',
        tokenUsage: {
          total: { totalTokens: 10_000 },
          last: { totalTokens: 900 },
        },
      }),
    ).toBeNull();
    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'))).toBeNull();

    tracker.handleDescendantNotification('t-child', 'turn/started', {
      turn: { id: 'child-turn-1' },
    });
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: {
          total: { totalTokens: 10_120 },
          last: { totalTokens: 120 },
        },
      })?.totalTokens,
    ).toBe(120);

    tracker.handleDescendantNotification('t-child', 'turn/started', {
      turn: { id: 'child-turn-2' },
    });
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-2',
        tokenUsage: {
          total: { totalTokens: 10_310 },
          last: { totalTokens: 190 },
        },
      })?.totalTokens,
    ).toBe(310);
  });

  it('infers the spawn baseline from last-turn usage when no restored snapshot arrives', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    tracker.handleDescendantNotification('t-child', 'item/started', {
      turnId: 'child-turn-1',
      item: { id: 'message-1', type: 'agentMessage' },
    });

    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: {
          total: { totalTokens: 8_250 },
          last: { totalTokens: 250 },
        },
      })?.totalTokens,
    ).toBe(250);
  });

  it('counts delayed first usage from an earlier observed live turn without a restored snapshot', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    tracker.handleDescendantNotification('t-child', 'turn/started', {
      turn: { id: 'child-turn-1' },
    });
    tracker.handleDescendantNotification('t-child', 'turn/started', {
      turn: { id: 'child-turn-2' },
    });

    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: {
          total: { totalTokens: 8_250 },
          last: { totalTokens: 250 },
        },
      })?.totalTokens,
    ).toBe(250);
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-2',
        tokenUsage: {
          total: { totalTokens: 8_400 },
          last: { totalTokens: 150 },
        },
      })?.totalTokens,
    ).toBe(400);
  });

  it('keeps legacy total-only token payloads as absolute snapshots', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    tracker.handleDescendantNotification('t-child', 'item/started', {
      turnId: 'child-turn-1',
      item: { id: 'child-tool-1', type: 'commandExecution' },
    });

    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: { total: { totalTokens: 4_242 } },
      })?.totalTokens,
    ).toBe(4_242);
  });

  it('keeps the original spawn baseline when restored snapshots are duplicated out of order', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));

    tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
      turnId: 'restored-parent-turn',
      tokenUsage: { total: { totalTokens: 1_000 }, last: { totalTokens: 100 } },
    });
    tracker.handleDescendantNotification('t-child', 'turn/started', {
      turn: { id: 'child-turn-1' },
    });
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: { total: { totalTokens: 1_000 }, last: { totalTokens: 0 } },
      }),
    ).toBeNull();

    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'older-parent-turn',
        tokenUsage: { total: { totalTokens: 900 }, last: { totalTokens: 90 } },
      }),
    ).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: { total: { totalTokens: 1_100 }, last: { totalTokens: 100 } },
      })?.totalTokens,
    ).toBe(100);
  });

  it('keeps cumulative usage monotonic when a prior live turn reports late', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
      turnId: 'restored-parent-turn',
      tokenUsage: { total: { totalTokens: 1_000 }, last: { totalTokens: 100 } },
    });
    tracker.handleDescendantNotification('t-child', 'turn/started', {
      turn: { id: 'child-turn-1' },
    });
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: { total: { totalTokens: 1_100 }, last: { totalTokens: 100 } },
      })?.totalTokens,
    ).toBe(100);

    tracker.handleDescendantNotification('t-child', 'turn/started', {
      turn: { id: 'child-turn-2' },
    });
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: { total: { totalTokens: 1_150 }, last: { totalTokens: 50 } },
      })?.totalTokens,
    ).toBe(150);
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-1',
        tokenUsage: { total: { totalTokens: 1_100 }, last: { totalTokens: 100 } },
      }),
    ).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        turnId: 'child-turn-2',
        tokenUsage: { total: { totalTokens: 1_300 }, last: { totalTokens: 150 } },
      })?.totalTokens,
    ).toBe(300);
  });

  it('uses an unlocked Cindy fallback only until the child thread reports its model', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0, subagentModelFallback: 'gpt-5.6-terra' });
    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'))).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'turn/started', {})).toMatchObject({
      taskId: 'card-1',
      model: 'gpt-5.6-terra',
    });

    expect(tracker.noteDescendantThread('t-child', 'root-thread', 'codex/gpt-5.5')).toMatchObject({
      model: 'codex/gpt-5.5',
    });
  });

  it('keeps a proxy-locked model when Codex reports its inherited parent model', () => {
    const tracker = createSubagentLiveCardTracker({
      now: () => 0,
      subagentModelFallback: 'z-ai/glm-5.2',
      lockSubagentModel: true,
    });
    expect(tracker.noteSpawnItem(
      v1SpawnItem('card-locked', ['t-child']),
      'deepseek/deepseek-v4-pro',
    )).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'turn/started', {})).toMatchObject({
      taskId: 'card-locked',
      model: 'z-ai/glm-5.2',
    });

    expect(
      tracker.noteDescendantThread(
        't-child',
        'root-thread',
        'deepseek/deepseek-v4-pro',
      ),
    ).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'turn/completed', {
      turn: { id: 'turn-child', status: 'completed' },
    })).toMatchObject({
      taskId: 'card-locked',
      model: 'z-ai/glm-5.2',
      status: 'completed',
    });
  });

  it('freezes the parent model for a spawn without a configured or explicit child model', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(tracker.noteSpawnItem(
      v2SpawnItem('card-1', 't-child'),
      'provider-a/model-parent',
    )).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'turn/started', {})).toMatchObject({
      taskId: 'card-1',
      model: 'provider-a/model-parent',
    });

    expect(
      tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'), 'provider-b/model-next'),
    ).toMatchObject({ model: 'provider-a/model-parent' });
    expect(tracker.noteSpawnItem(
      v2SpawnItem('card-2', 't-child-2'),
      'provider-b/model-next',
    )).toBeNull();
    expect(tracker.handleDescendantNotification('t-child-2', 'turn/started', {})).toMatchObject({
      model: 'provider-b/model-next',
    });
  });

  it('keeps explicit and configured child defaults ahead of parent inheritance', () => {
    const configured = createSubagentLiveCardTracker({
      now: () => 0,
      subagentModelFallback: 'provider-config/model-child',
    });
    expect(configured.noteSpawnItem(
      v2SpawnItem('card-config', 't-config'),
      'provider-parent/model-root',
    )).toBeNull();
    expect(configured.handleDescendantNotification('t-config', 'turn/started', {})).toMatchObject({
      model: 'provider-config/model-child',
    });
    expect(configured.noteSpawnItem(
      v2SpawnItem('card-explicit', 't-explicit', undefined, 'provider-explicit/model-child'),
      'provider-parent/model-root',
    )).toBeNull();
    expect(configured.handleDescendantNotification('t-explicit', 'turn/started', {})).toMatchObject({
      model: 'provider-explicit/model-child',
    });
  });

  it('inherits a nested spawn from its direct parent and lets runtime observation override it', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-parent', 't-parent'), 'provider-a/model-root');
    expect(
      tracker.noteDescendantThread('t-grandchild', 't-parent', undefined, false, true),
    ).toMatchObject({ model: 'provider-a/model-root' });

    expect(
      tracker.noteDescendantThread('t-grandchild', 't-parent', 'provider-b/model-actual'),
    ).toMatchObject({ model: null });
    expect(
      tracker.noteDescendantThread('t-parent', 'root-thread', 'provider-b/model-actual'),
    ).toMatchObject({ model: 'provider-b/model-actual' });
  });

  it('does not let a late nested spawn fallback replace an observed runtime model', () => {
    const tracker = createSubagentLiveCardTracker({
      now: () => 0,
      subagentModelFallback: 'provider-config/model-child',
    });
    tracker.noteSpawnItem(v2SpawnItem('card-parent', 't-parent'));
    tracker.noteDescendantThread('t-parent', 'root-thread', 'provider-runtime/model-actual');
    tracker.noteDescendantThread('t-grandchild', 't-parent', 'provider-runtime/model-actual');

    expect(
      tracker.noteDescendantThread('t-grandchild', 't-parent', undefined, false, true),
    ).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-grandchild', 'turn/started', {
        turn: { id: 'grandchild-turn' },
      }),
    ).toMatchObject({ model: 'provider-runtime/model-actual' });
  });

  it('preserves a buffered runtime model when lower-priority nested spawn metadata arrives later', () => {
    const tracker = createSubagentLiveCardTracker({
      now: () => 0,
      subagentModelFallback: 'provider-config/model-child',
    });
    tracker.noteDescendantThread('t-grandchild', 't-parent', 'provider-runtime/model-actual');
    tracker.noteDescendantThread('t-grandchild', 't-parent', undefined, false, true);
    tracker.noteSpawnItem(v2SpawnItem('card-parent', 't-parent'));

    expect(
      tracker.handleDescendantNotification('t-grandchild', 'turn/started', {
        turn: { id: 'grandchild-turn' },
      }),
    ).toMatchObject({ model: null });
    expect(
      tracker.noteDescendantThread('t-parent', 'root-thread', 'provider-runtime/model-actual'),
    ).toMatchObject({ model: 'provider-runtime/model-actual' });
  });

  it('preserves nested inheritance when lineage arrives before the parent spawn item', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(
      tracker.noteDescendantThread('t-grandchild', 't-parent', undefined, false, true),
    ).toBeNull();
    expect(tracker.noteSpawnItem(
      v2SpawnItem('card-parent', 't-parent'),
      'provider-a/model-root',
    )).toBeNull();
    expect(tracker.handleDescendantNotification('t-grandchild', 'turn/started', {})).toMatchObject({
      model: 'provider-a/model-root',
    });
  });

  it('emits an observed model that arrived before a quiet spawn item', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(
      tracker.noteDescendantThread('t-child', 'root-thread', 'codex/gpt-5.5'),
    ).toBeNull();
    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'))).toMatchObject({
      taskId: 'card-1',
      model: 'codex/gpt-5.5',
    });
  });

  it('retains an observed nested model when lineage arrives before attachment', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0, subagentModelFallback: 'gpt-5.6-terra' });
    tracker.noteSpawnItem(v2SpawnItem('card-parent', 't-parent', undefined, 'codex/gpt-5.5'));
    expect(
      tracker.noteDescendantThread('t-grandchild', 't-parent', 'codex/gpt-5.5'),
    ).toMatchObject({ model: 'codex/gpt-5.5' });
  });

  it('hides the aggregate model badge until every thread has reported a consistent model', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0, subagentModelFallback: 'gpt-5.6-terra' });
    expect(tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a', 't-b']))).toBeNull();
    expect(tracker.handleDescendantNotification('t-a', 'turn/started', {})).toMatchObject({
      model: 'gpt-5.6-terra',
    });

    const partial = tracker.noteDescendantThread('t-a', 'root-1', 'codex/gpt-5.5');
    expect(partial).not.toBeNull();
    expect(partial?.model).toBeNull();

    expect(tracker.noteDescendantThread('t-b', 'root-1', 'codex/gpt-5.5')).toMatchObject({
      model: 'codex/gpt-5.5',
    });
  });

  it('hides the aggregate model badge when receiver threads report different models', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0, subagentModelFallback: 'gpt-5.6-terra' });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a', 't-b']));
    expect(tracker.noteDescendantThread('t-a', 'root-1', 'codex/gpt-5.5')).toMatchObject({
      model: null,
    });
    const conflicting = tracker.noteDescendantThread('t-b', 'root-1', 'gpt-5.6-terra');
    expect(conflicting).toBeNull();
  });

  it('clears an observed model when a quiet descendant joins the card', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0, subagentModelFallback: 'gpt-5.6-terra' });
    tracker.noteSpawnItem(v2SpawnItem('card-parent', 't-parent'));
    expect(
      tracker.noteDescendantThread('t-parent', 'root-thread', 'codex/gpt-5.5'),
    ).toMatchObject({ model: 'codex/gpt-5.5' });

    expect(tracker.noteDescendantThread('t-grandchild', 't-parent')).toMatchObject({
      taskId: 'card-parent',
      status: 'running',
      model: null,
    });
  });

  it('counts a tool item once even when both phases arrive', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    expect(tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-1'))?.toolUses).toBe(1);
    expect(tracker.handleDescendantNotification('t-child', 'item/completed', toolItem('x-1'))).toMatchObject({
      toolUses: 1,
      recentActivities: [{ id: 'x-1', toolName: 'exec', status: 'completed' }],
    });
    expect(tracker.handleDescendantNotification('t-child', 'item/completed', toolItem('x-1'))).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-child', 'item/completed', toolItem('x-2', 'imageView'))?.toolUses,
    ).toBe(2);
  });

  it('does not count non-tool items as tool uses', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    for (const type of ['agentMessage', 'reasoning', 'plan', 'userMessage', 'subAgentActivity']) {
      expect(tracker.handleDescendantNotification('t-child', 'item/started', toolItem(`x-${type}`, type))).toBeNull();
    }
  });

  it('maps turn status onto the card status', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));

    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('completed');
    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'failed' } })?.status,
    ).toBe('failed');
    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'interrupted' } })?.status,
    ).toBe('stopped');
    expect(tracker.handleDescendantNotification('t-child', 'turn/started', { turn: { id: 'tr-2' } })?.status)
      .toBe('running');
  });

  it('aggregates every receiver of one V1 spawn into a single shared card', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a', 't-b']));

    expect(tracker.handleDescendantNotification('t-a', 'item/started', toolItem('x-1'))).toMatchObject({
      taskId: 'card-v1',
      toolUses: 1,
    });
    expect(tracker.handleDescendantNotification('t-b', 'item/started', toolItem('x-2'))).toMatchObject({
      taskId: 'card-v1',
      toolUses: 2,
    });

    tracker.handleDescendantNotification('t-a', 'thread/tokenUsage/updated', {
      turnId: 'restored-a',
      tokenUsage: { total: { totalTokens: 1_000 }, last: { totalTokens: 80 } },
    });
    tracker.handleDescendantNotification('t-b', 'thread/tokenUsage/updated', {
      turnId: 'restored-b',
      tokenUsage: { total: { totalTokens: 2_000 }, last: { totalTokens: 90 } },
    });
    tracker.handleDescendantNotification('t-a', 'turn/started', { turn: { id: 'live-a' } });
    tracker.handleDescendantNotification('t-b', 'turn/started', { turn: { id: 'live-b' } });

    expect(
      tracker.handleDescendantNotification('t-a', 'thread/tokenUsage/updated', {
        turnId: 'live-a',
        tokenUsage: { total: { totalTokens: 1_100 }, last: { totalTokens: 100 } },
      })?.totalTokens,
    ).toBe(100);
    expect(
      tracker.handleDescendantNotification('t-b', 'thread/tokenUsage/updated', {
        turnId: 'live-b',
        tokenUsage: { total: { totalTokens: 2_040 }, last: { totalTokens: 40 } },
      })?.totalTokens,
    ).toBe(140);
    expect(
      tracker.handleDescendantNotification('t-a', 'thread/tokenUsage/updated', {
        turnId: 'live-a',
        tokenUsage: { total: { totalTokens: 1_130 }, last: { totalTokens: 30 } },
      })?.totalTokens,
    ).toBe(170);
  });

  it('keeps a multi-receiver card running until every receiver is terminal', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a', 't-b']));

    expect(
      tracker.handleDescendantNotification('t-a', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('running');
    expect(
      tracker.handleDescendantNotification('t-b', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('completed');
  });

  it('reports the worst terminal outcome across receivers, regardless of arrival order', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a', 't-b', 't-c']));
    tracker.handleDescendantNotification('t-c', 'turn/completed', { turn: { status: 'interrupted' } });
    tracker.handleDescendantNotification('t-a', 'turn/completed', { turn: { status: 'completed' } });
    expect(
      tracker.handleDescendantNotification('t-b', 'turn/completed', { turn: { status: 'failed' } })?.status,
    ).toBe('failed');
  });

  it('replays child notifications that arrived before the spawn item was registered', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });

    expect(tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-1'))).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        tokenUsage: { total: { totalTokens: 500 } },
      }),
    ).toBeNull();

    const replayed = tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child', '/root/scout'));
    expect(replayed).toMatchObject({
      taskId: 'card-1',
      agentPath: '/root/scout',
      status: 'running',
      toolUses: 1,
      totalTokens: 500,
    });
    expect(tracker.handleDescendantNotification('t-child', 'item/completed', toolItem('x-1'))).toMatchObject({
      toolUses: 1,
      recentActivities: [{ id: 'x-1', toolName: 'exec', status: 'completed' }],
    });
    expect(tracker.handleDescendantNotification('t-child', 'item/completed', toolItem('x-1'))).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-2'))?.toolUses).toBe(2);
  });

  it('replays an early terminal notification instead of leaving the card stuck running', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'failed' } });
    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'))?.status).toBe('failed');
  });

  it('re-asserts the live aggregate when the same spawn is noted again (V1 completed phase)', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a', 't-b']));
    tracker.handleDescendantNotification('t-a', 'item/started', toolItem('x-1'));
    tracker.handleDescendantNotification('t-a', 'thread/tokenUsage/updated', {
      tokenUsage: { total: { totalTokens: 700 } },
    });

    const reasserted = tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a', 't-b']));
    expect(reasserted).toMatchObject({
      taskId: 'card-v1',
      status: 'running',
      toolUses: 1,
      totalTokens: 700,
    });

    tracker.handleDescendantNotification('t-a', 'turn/completed', { turn: { status: 'failed' } });
    tracker.handleDescendantNotification('t-b', 'turn/completed', { turn: { status: 'completed' } });
    expect(tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a', 't-b']))?.status).toBe('failed');
  });

  it('re-asserts running for a fresh completed-only spawn whose agents are still active', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    const completedOnly = {
      ...v1SpawnItem('card-v1', ['t-a']),
      status: 'completed',
      agentsStates: { 't-a': { status: 'running' } },
    };

    expect(tracker.noteSpawnItem(completedOnly, undefined, 'completed')).toMatchObject({
      taskId: 'card-v1',
      status: 'running',
    });
  });

  it('persists the real terminal state for a fresh completed-only spawn (shutdown closure)', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    const completedOnly = {
      ...v1SpawnItem('card-v1', ['t-a']),
      status: 'completed',
      agentsStates: { 't-a': { status: 'completed' } },
    };

    expect(tracker.noteSpawnItem(completedOnly, undefined, 'completed')).toMatchObject({
      taskId: 'card-v1',
      status: 'completed',
    });
    expect(tracker.drainRunningForShutdown()).toHaveLength(0);

    const failedOnly = {
      ...v1SpawnItem('card-v2', ['t-b']),
      status: 'completed',
      agentsStates: { 't-b': { status: 'failed' } },
    };
    expect(tracker.noteSpawnItem(failedOnly, undefined, 'completed')).toMatchObject({
      taskId: 'card-v2',
      status: 'failed',
    });
    expect(tracker.drainRunningForShutdown()).toHaveLength(0);

    const doneOnly = {
      ...v1SpawnItem('card-v3', ['t-c']),
      status: 'completed',
      agentsStates: { 't-c': { status: 'done' } },
    };
    expect(tracker.noteSpawnItem(doneOnly, undefined, 'completed')).toMatchObject({
      taskId: 'card-v3',
      status: 'completed',
    });
    expect(tracker.drainRunningForShutdown()).toHaveLength(0);
  });

  it('persists agentsStates terminal status after an earlier started phase', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a']), undefined, 'started');

    const completed = {
      ...v1SpawnItem('card-v1', ['t-a']),
      status: 'completed',
      agentsStates: { 't-a': { status: 'done' } },
    };
    expect(tracker.noteSpawnItem(completed, undefined, 'completed')).toMatchObject({
      taskId: 'card-v1',
      status: 'completed',
    });
    expect(tracker.drainRunningForShutdown()).toHaveLength(0);
  });

  it('does not guess an unknown terminal label for a completed-only spawn', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    const completedOnly = {
      ...v1SpawnItem('card-v1', ['t-a']),
      status: 'completed',
      agentsStates: { 't-a': { status: 'frobnicated' } },
    };

    expect(tracker.noteSpawnItem(completedOnly, undefined, 'completed')).toBeNull();
    expect(tracker.drainRunningForShutdown()).toMatchObject([
      expect.objectContaining({ taskId: 'card-v1', status: 'stopped' }),
    ]);
  });

  it('never overwrites a failed spawn terminal state with a running aggregate', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a']));
    tracker.handleDescendantNotification('t-a', 'item/started', toolItem('x-1'));

    expect(
      tracker.noteSpawnItem({ ...v1SpawnItem('card-v1', ['t-a']), status: 'failed' }),
    ).toBeNull();

    expect(tracker.handleDescendantNotification('t-a', 'item/started', toolItem('x-2'))?.status)
      .toBe('failed');
  });

  it('still re-asserts the aggregate when the spawn itself succeeded', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a']));
    tracker.handleDescendantNotification('t-a', 'item/started', toolItem('x-1'));
    expect(
      tracker.noteSpawnItem({ ...v1SpawnItem('card-v1', ['t-a']), status: 'completed' }),
    ).toMatchObject({ taskId: 'card-v1', status: 'running', toolUses: 1 });
  });

  it('returns null for a fresh spawn with nothing buffered, and for non-spawn items', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'))).toBeNull();
    expect(tracker.noteSpawnItem({ type: 'commandExecution', id: 'x' })).toBeNull();
  });

  it('does not buffer notifications it would never consume', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.handleDescendantNotification('t-child', 'thread/status/changed', { status: 'idle' });
    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'))).toBeNull();
  });

  it('ignores unknown threads, unknown methods and malformed payloads', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    expect(tracker.handleDescendantNotification('t-other', 'item/started', toolItem('x-1'))).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'thread/status/changed', {})).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {})).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
        tokenUsage: { total: { totalTokens: Number.NaN } },
      }),
    ).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'item/started', { item: { type: 'commandExecution' } }))
      .toBeNull();
  });

  it('keeps counters across both spawn phases but rebinds on re-spawn', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-1'));
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    expect(tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-2'))?.toolUses).toBe(2);

    tracker.noteSpawnItem(v2SpawnItem('card-2', 't-child'));
    const rebound = tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-3'));
    expect(rebound?.taskId).toBe('card-2');
    expect(rebound?.toolUses).toBe(1);
  });

  it('bounds tracked threads, evicting settled cards first', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0, maxTrackedCards: 2 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-done'));
    tracker.handleDescendantNotification('t-done', 'turn/completed', { turn: { status: 'completed' } });
    tracker.noteSpawnItem(v2SpawnItem('card-2', 't-live'));
    tracker.noteSpawnItem(v2SpawnItem('card-3', 't-new'));

    expect(tracker.size).toBe(2);
    expect(tracker.handleDescendantNotification('t-done', 'item/started', toolItem('x-1'))).toBeNull();
    expect(tracker.handleDescendantNotification('t-live', 'item/started', toolItem('x-2'))?.taskId).toBe('card-2');
    expect(tracker.handleDescendantNotification('t-new', 'item/started', toolItem('x-3'))?.taskId).toBe('card-3');
  });

  it('folds nested subagents into the ancestor card via lineage', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child', '/root/scout'));

    expect(tracker.noteDescendantThread('t-grand', 't-child')).toBeNull();
    expect(tracker.handleDescendantNotification('t-grand', 'item/started', toolItem('g-1'))).toMatchObject({
      taskId: 'card-1',
      toolUses: 1,
    });
    tracker.noteDescendantThread('t-great', 't-grand');
    expect(tracker.handleDescendantNotification('t-great', 'item/started', toolItem('gg-1'))?.toolUses).toBe(2);

    tracker.handleDescendantNotification('t-child', 'thread/tokenUsage/updated', {
      tokenUsage: { total: { totalTokens: 100 } },
    });
    expect(
      tracker.handleDescendantNotification('t-grand', 'thread/tokenUsage/updated', {
        tokenUsage: { total: { totalTokens: 30 } },
      })?.totalTokens,
    ).toBe(130);

    tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } });
    tracker.handleDescendantNotification('t-grand', 'turn/completed', { turn: { status: 'completed' } });
    expect(
      tracker.handleDescendantNotification('t-great', 'turn/completed', { turn: { status: 'failed' } })?.status,
    ).toBe('failed');
  });

  it('replays a nested thread\'s notifications buffered before its lineage was known', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));

    expect(tracker.handleDescendantNotification('t-grand', 'item/started', toolItem('g-1'))).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-grand', 'turn/completed', { turn: { status: 'failed' } }),
    ).toBeNull();

    const replayed = tracker.noteDescendantThread('t-grand', 't-child');
    expect(replayed).toMatchObject({ taskId: 'card-1', toolUses: 1 });
    expect(replayed?.status).toBe('running');
    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('failed');
  });

  it('keeps receiver ids from a failed nested spawn terminal', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));

    tracker.handleDescendantNotification('t-grand', 'item/started', toolItem('g-1'));
    expect(tracker.noteDescendantThread('t-grand', 't-child', undefined, true)).toMatchObject({
      status: 'running',
      toolUses: 1,
    });

    expect(tracker.handleDescendantNotification('t-grand', 'turn/started', {})).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('failed');
    expect(
      tracker.handleDescendantNotification('t-grand', 'turn/completed', { turn: { status: 'completed' } }),
    ).toBeNull();
  });

  it('counts delayed usage from a failed nested child turn without an item notification', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    expect(tracker.noteDescendantThread('t-grand', 't-child', undefined, true)).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-grand', 'turn/started', {
        turn: { id: 'failed-child-turn' },
      }),
    ).toBeNull();

    expect(
      tracker.handleDescendantNotification('t-grand', 'thread/tokenUsage/updated', {
        turnId: 'failed-child-turn',
        tokenUsage: {
          total: { totalTokens: 1_250 },
          last: { totalTokens: 250 },
        },
      }),
    ).toMatchObject({ status: 'running', totalTokens: 250 });
    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', {
        turn: { status: 'completed' },
      }),
    ).toMatchObject({ status: 'failed', totalTokens: 250 });
  });

  it('ignores lineage for threads unrelated to any subagent card', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(tracker.noteDescendantThread('t-x', 't-unknown')).toBeNull();
    expect(tracker.noteDescendantThread('', 't-child')).toBeNull();
    expect(tracker.noteDescendantThread('t-same', 't-same')).toBeNull();
    expect(tracker.size).toBe(0);
  });

  it('locks the failed spawn terminal state against late turn lifecycle notifications', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v1SpawnItem('card-v1', ['t-a']));
    expect(tracker.noteSpawnItem({ ...v1SpawnItem('card-v1', ['t-a']), status: 'failed' })).toBeNull();

    expect(tracker.handleDescendantNotification('t-a', 'turn/started', {})?.status).toBe('failed');
    expect(
      tracker.handleDescendantNotification('t-a', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('failed');
    expect(
      tracker.handleDescendantNotification('t-a', 'thread/tokenUsage/updated', {
        tokenUsage: { total: { totalTokens: 512 } },
      }),
    ).toMatchObject({ status: 'failed', totalTokens: 512 });
  });

  it('keeps the failed latch for threads that only register after the failure', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(tracker.noteSpawnItem({ ...v1SpawnItem('card-v1', ['t-a', 't-b']), status: 'failed' })).toBeNull();
    expect(tracker.handleDescendantNotification('t-b', 'turn/started', {})?.status).toBe('failed');
    expect(tracker.noteDescendantThread('t-grand', 't-a')?.status ?? 'failed').toBe('failed');
    expect(
      tracker.handleDescendantNotification('t-grand', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('failed');
  });

  it('buffers lineage whose parent is not attributed yet, then recursively attaches it', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });

    expect(tracker.noteDescendantThread('t-grand', 't-child')).toBeNull();
    expect(tracker.handleDescendantNotification('t-grand', 'item/started', toolItem('g-1'))).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-grand', 'thread/tokenUsage/updated', {
        tokenUsage: { total: { totalTokens: 300 } },
      }),
    ).toBeNull();

    const registered = tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    expect(registered).toMatchObject({ taskId: 'card-1', toolUses: 1, totalTokens: 300 });

    expect(
      tracker.handleDescendantNotification('t-grand', 'item/started', toolItem('g-2')),
    ).toMatchObject({ toolUses: 2 });
    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('running');
    expect(
      tracker.handleDescendantNotification('t-grand', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('completed');
  });

  it('recursively attaches a multi-generation lineage chain buffered before registration', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(tracker.noteDescendantThread('t-great', 't-grand')).toBeNull();
    expect(tracker.noteDescendantThread('t-grand', 't-child')).toBeNull();
    tracker.handleDescendantNotification('t-great', 'item/started', toolItem('gg-1'));

    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'))).toMatchObject({
      taskId: 'card-1',
      toolUses: 1,
    });
    expect(
      tracker.handleDescendantNotification('t-great', 'item/started', toolItem('gg-2')),
    ).toMatchObject({ toolUses: 2 });
    tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } });
    expect(
      tracker.handleDescendantNotification('t-grand', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('running');
    expect(
      tracker.handleDescendantNotification('t-great', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('completed');
  });

  it('survives a cyclic lineage claim without recursing forever', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteDescendantThread('t-b', 't-a');
    tracker.noteDescendantThread('t-a', 't-b');
    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-a'))).toBeNull();
    expect(tracker.handleDescendantNotification('t-b', 'item/started', toolItem('c-1'))).toMatchObject({
      taskId: 'card-1',
      toolUses: 1,
    });
  });

  it('re-opens a card that already looked completed when a late descendant joins', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('completed');
    expect(tracker.noteDescendantThread('t-grand', 't-child')?.status).toBe('running');
  });

  it('bounds the unattributed lineage buffer', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    for (let i = 0; i < 200; i += 1) tracker.noteDescendantThread(`c-${i}`, `p-${i}`);
    for (let i = 0; i < 200; i += 1) tracker.noteDescendantThread(`x-${i}`, 'p-shared');
    expect(tracker.size).toBe(0);
  });

  it('keeps tool item dedup ids after the card settles (turn/completed may precede item/completed)', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    expect(
      tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-1')),
    ).toMatchObject({ toolUses: 1 });

    expect(
      tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } })?.status,
    ).toBe('completed');

    expect(tracker.handleDescendantNotification('t-child', 'item/completed', toolItem('x-1'))).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-2')),
    ).toMatchObject({ toolUses: 2 });
  });

  it('re-emits replayed usage when the spawn itself failed', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.handleDescendantNotification('t-a', 'item/started', toolItem('x-1'));
    tracker.handleDescendantNotification('t-a', 'thread/tokenUsage/updated', {
      tokenUsage: { total: { totalTokens: 1234 } },
    });

    const failed = tracker.noteSpawnItem({ ...v1SpawnItem('card-v1', ['t-a']), status: 'failed' });
    expect(failed).toMatchObject({ taskId: 'card-v1', status: 'failed', toolUses: 1, totalTokens: 1234 });
  });

  it('still emits nothing when a failed spawn had no buffered usage to replay', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(tracker.noteSpawnItem({ ...v1SpawnItem('card-v1', ['t-a']), status: 'failed' })).toBeNull();
    tracker.noteSpawnItem(v1SpawnItem('card-v2', ['t-b']));
    expect(tracker.noteSpawnItem({ ...v1SpawnItem('card-v2', ['t-b']), status: 'failed' })).toBeNull();
  });

  it('counts every tool item type the real codex protocol defines, and only those', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    const toolTypes = [
      'commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch',
      'fileChange', 'imageView', 'imageGeneration', 'collabAgentToolCall', 'sleep',
    ];
    toolTypes.forEach((type, i) => {
      expect(
        tracker.handleDescendantNotification('t-child', 'item/started', toolItem(`t-${i}`, type)),
      ).toMatchObject({ toolUses: i + 1 });
    });
    for (const type of ['userMessage', 'agentMessage', 'reasoning', 'plan', 'hookPrompt',
      'enteredReviewMode', 'exitedReviewMode', 'contextCompaction', 'subAgentActivity']) {
      expect(tracker.handleDescendantNotification('t-child', 'item/started', toolItem(`n-${type}`, type)))
        .toBeNull();
    }

    expect(
      tracker.handleDescendantNotification('t-child', 'item/started', {
        item: { id: 'sleep-dur', type: 'sleep', durationMs: 45_000 },
      }),
    ).toMatchObject({
      recentActivities: expect.arrayContaining([
        { id: 'sleep-dur', toolName: 'sleep', detail: '45s', status: 'running' },
      ]),
    });
  });


  it('counts a child tool whose first visible phase is item/updated', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    expect(
      tracker.handleDescendantNotification('t-child', 'item/updated', toolItem('long-1')),
    ).toMatchObject({ toolUses: 1 });
    expect(tracker.handleDescendantNotification('t-child', 'item/updated', toolItem('long-1'))).toBeNull();
    expect(tracker.handleDescendantNotification('t-child', 'item/completed', toolItem('long-1'))).toMatchObject({
      toolUses: 1,
      recentActivities: [{ id: 'long-1', toolName: 'exec', status: 'completed' }],
    });
    expect(tracker.handleDescendantNotification('t-child', 'item/completed', toolItem('long-1'))).toBeNull();
    expect(
      tracker.handleDescendantNotification('t-child', 'item/updated', toolItem('long-2')),
    ).toMatchObject({ toolUses: 2 });
  });

  it('extracts redacted tool activity details, surfaces failures, and caps recentActivities', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child', '/root/scout'));

    const startedCmd = tracker.handleDescendantNotification('t-child', 'item/started', {
      item: {
        id: 'cmd-1',
        type: 'commandExecution',
        command: "/bin/zsh -lc 'curl -H \"Authorization: Bearer secret-tok-123\" https://user:pass@api.example.com --token tok-999'",
        status: 'inProgress',
      },
    });
    expect(startedCmd?.lastToolName).toBe('exec');
    expect(startedCmd?.lastToolSummary).toContain('curl');
    expect(startedCmd?.lastToolSummary).not.toContain('secret-tok-123');
    expect(startedCmd?.lastToolSummary).not.toContain('user:pass');
    expect(startedCmd?.lastToolSummary).not.toContain('tok-999');

    const failedCmd = tracker.handleDescendantNotification('t-child', 'item/completed', {
      item: {
        id: 'cmd-1',
        type: 'commandExecution',
        status: 'failed',
        exitCode: 2,
        aggregatedOutput: 'Error: failed with api_key=sk-live1234567890\nstack line 2',
      },
    });
    expect(failedCmd?.toolUses).toBe(1);
    expect(failedCmd?.recentActivities?.[0]).toMatchObject({
      id: 'cmd-1',
      toolName: 'exec',
      status: 'failed',
    });
    expect(failedCmd?.recentActivities?.[0].error).toContain('Error: failed');
    expect(failedCmd?.recentActivities?.[0].error).not.toContain('sk-live1234567890');

    const mcp = tracker.handleDescendantNotification('t-child', 'item/completed', {
      item: {
        id: 'mcp-1',
        type: 'mcpToolCall',
        server: 'cindy_docs',
        tool: 'read_sheet',
        arguments: { path: '/repo/data/report.xlsx', token: 'secret-val' },
        status: 'failed',
        error: { message: 'Permission denied for Bearer abcdef123' },
      },
    });
    expect(mcp?.lastToolName).toBe('mcp:cindy_docs:read_sheet');
    expect(mcp?.recentActivities?.at(-1)).toMatchObject({
      id: 'mcp-1',
      toolName: 'mcp:cindy_docs:read_sheet',
      detail: 'report.xlsx',
      status: 'failed',
    });
    expect(mcp?.recentActivities?.at(-1)?.error).not.toContain('abcdef123');

    const fc = tracker.handleDescendantNotification('t-child', 'item/completed', {
      item: {
        id: 'fc-1',
        type: 'fileChange',
        status: 'completed',
        changes: [
          { path: '/repo/src/a.ts' },
          { path: '/repo/src/b.ts' },
          { path: '/repo/src/c.ts' },
        ],
      },
    });
    expect(fc?.lastToolName).toBe('file_change');
    expect(fc?.lastToolSummary).toBe('a.ts, b.ts (+1)');

    const ws = tracker.handleDescendantNotification('t-child', 'item/started', {
      item: {
        id: 'ws-1',
        type: 'webSearch',
        action: { type: 'search', query: 'codex app server multi agent' },
      },
    });
    expect(ws?.lastToolName).toBe('web_search');
    expect(ws?.lastToolSummary).toBe('codex app server multi agent');

    for (let i = 0; i < 6; i += 1) {
      tracker.handleDescendantNotification('t-child', 'item/started', {
        item: { id: `extra-${i}`, type: 'commandExecution', command: `echo ${i}` },
      });
    }
    const afterExtra = tracker.handleDescendantNotification('t-child', 'item/started', {
      item: { id: 'extra-6', type: 'commandExecution', command: 'echo 6' },
    });
    expect(afterExtra?.recentActivities).toHaveLength(6);
    expect(afterExtra?.recentActivities?.[0].id).toBe('extra-1');
    expect(tracker.handleDescendantNotification('t-child', 'item/completed', {
      item: { id: 'cmd-1', type: 'commandExecution', status: 'completed' },
    })).toBeNull();
  });

  it('redacts equals-form and attached short-flag credentials in subagent activity summaries', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-sec', 't-sec', '/root/fetcher'));

    const cases = [
      { id: 'c1', cmd: 'curl --user=alice:hunter2 https://example.com', secret: 'hunter2' },
      { id: 'c2', cmd: 'curl -ualice:pass9876 https://example.com', secret: 'pass9876' },
      { id: 'c3', cmd: 'curl --proxy-user=bob:proxyPass1 https://example.com', secret: 'proxyPass1' },
      { id: 'c4', cmd: 'curl --header="Authorization: Bearer tokSecret1" https://example.com', secret: 'tokSecret1' },
      { id: 'c5', cmd: 'curl -HAuthorization:BearerAttached9 https://example.com', secret: 'BearerAttached9' },
      { id: 'c6', cmd: 'gh api --token=ghp_eqSecret999 repos/o/r', secret: 'ghp_eqSecret999' },
      { id: 'c7', cmd: 'mysql -u root -pDbPass42 mydb', secret: 'DbPass42' },
    ];
    for (const entry of cases) {
      const update = tracker.handleDescendantNotification('t-sec', 'item/started', {
        item: { id: entry.id, type: 'commandExecution', command: entry.cmd },
      });
      expect(update?.lastToolSummary).toBeDefined();
      expect(update?.lastToolSummary).not.toContain(entry.secret);
      expect(update?.recentActivities?.at(-1)?.detail).not.toContain(entry.secret);
    }
  });

  it('resolves running subagents for empty-receiver collab:wait and excludes finished ones', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', '019d8f44-1111-7222-8333-444444444444', '/root/scout'));
    tracker.noteSpawnItem(v2SpawnItem('card-2', '019d8f44-2222-7222-8333-444444444444', '/root/reviewer'));

    const active = tracker.resolveCollabTargets([]);
    expect(active.targets).toEqual(['scout', 'reviewer']);
    expect(active.targetCount).toBe(2);

    tracker.handleDescendantNotification('019d8f44-1111-7222-8333-444444444444', 'turn/completed', {
      turn: { status: 'completed' },
    });
    const remaining = tracker.resolveCollabTargets([]);
    expect(remaining.targets).toEqual(['reviewer']);
    expect(remaining.targetCount).toBe(1);

    const explicit = tracker.resolveCollabTargets([
      '019d8f44-1111-7222-8333-444444444444',
      '019d8f44-9999-7222-8333-444444444444',
    ]);
    expect(explicit.targets).toEqual(['scout']);
    expect(explicit.targetCount).toBe(2);
    expect(explicit.namesByThreadId.get('019d8f44-1111-7222-8333-444444444444')).toBe('scout');
  });

  it('buffers a pre-registration item/updated instead of dropping it', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    expect(tracker.handleDescendantNotification('t-child', 'item/updated', toolItem('early-1'))).toBeNull();
    expect(tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'))).toMatchObject({ toolUses: 1 });
  });


  it('emits a terminal snapshot for still-running cards at shutdown', () => {
    let clock = 1_000;
    const tracker = createSubagentLiveCardTracker({ now: () => clock });
    tracker.noteSpawnItem(v2SpawnItem('card-run', 't-a'));
    tracker.handleDescendantNotification('t-a', 'item/started', toolItem('x-1'));
    tracker.noteSpawnItem(v2SpawnItem('card-done', 't-b'));
    tracker.handleDescendantNotification('t-b', 'turn/completed', { turn: { status: 'completed' } });

    clock = 5_000;
    const drained = tracker.drainRunningForShutdown();
    expect(drained).toHaveLength(1);
    expect(drained[0]).toMatchObject({ taskId: 'card-run', status: 'stopped', toolUses: 1 });
    expect(tracker.drainRunningForShutdown()).toHaveLength(0);
  });

  it('closes out a card whose child threads never registered', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem({ ...v1SpawnItem('card-empty', ['t-x']), receiverThreadIds: ['t-x'] });
    const drained = tracker.drainRunningForShutdown();
    expect(drained).toHaveLength(1);
    expect(drained[0].status).toBe('stopped');
  });

  it('dates the card from the first buffered evidence, not from registration time', () => {
    let clock = 1_000;
    const tracker = createSubagentLiveCardTracker({ now: () => clock });
    tracker.handleDescendantNotification('t-late', 'item/started', toolItem('early-1'));

    clock = 61_000;
    const registered = tracker.noteSpawnItem(v2SpawnItem('card-late', 't-late'));
    expect(registered?.durationMs).toBe(60_000);
  });

  it('falls back to now() when there is no earlier evidence', () => {
    let clock = 7_000;
    const tracker = createSubagentLiveCardTracker({ now: () => clock });
    tracker.noteSpawnItem(v2SpawnItem('card-fresh', 't-fresh'));
    clock = 7_500;
    expect(
      tracker.handleDescendantNotification('t-fresh', 'item/started', toolItem('y-1'))?.durationMs,
    ).toBe(500);
  });

  it('clear() drops all tracking (session close)', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child'));
    tracker.clear();
    expect(tracker.size).toBe(0);
    expect(tracker.handleDescendantNotification('t-child', 'item/started', toolItem('x-1'))).toBeNull();
  });

  it('reopens tracked cards only on confirmed followup_task completion and emits deltas for recovered cards', () => {
    let clock = 1_000;
    const tracker = createSubagentLiveCardTracker({ now: () => clock });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child', '/root/tester'));
    tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'failed' } });
    expect(tracker.getRunningChildThreadIds()).toEqual([]);

    expect(tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-fail',
      tool: 'sendInput',
      status: 'inProgress',
      receiverThreadIds: ['t-child'],
    }, 'started')).toEqual([]);
    expect(tracker.getRunningChildThreadIds()).toEqual([]);
    expect(tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-fail',
      tool: 'sendInput',
      status: 'failed',
      receiverThreadIds: ['t-child'],
    }, 'completed')).toEqual([]);
    expect(tracker.getRunningChildThreadIds()).toEqual([]);
    expect(tracker.hasRunning).toBe(false);

    const reopened = tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-1',
      tool: 'sendInput',
      status: 'completed',
      receiverThreadIds: ['t-child'],
    }, 'completed');
    expect(reopened).toHaveLength(1);
    expect(reopened[0]).toMatchObject({ taskId: 'card-1', status: 'running' });
    expect(reopened[0].usageDelta).toBeUndefined();
    expect(tracker.getRunningChildThreadIds()).toEqual(['t-child']);
    expect(tracker.getCardThreadIds('card-1')).toEqual(['t-child']);
    expect(tracker.isRecoveredFollowupCard('card-1')).toBe(false);

    tracker.clear();
    expect(tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-2-fail',
      tool: 'sendInput',
      status: 'inProgress',
      receiverThreadIds: ['t-reopened'],
    }, 'started')).toEqual([]);
    expect(tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-2-fail',
      tool: 'sendInput',
      status: 'failed',
      receiverThreadIds: ['t-reopened'],
    }, 'completed')).toEqual([]);
    expect(tracker.hasRunning).toBe(false);

    clock = 2_000;
    const recovered = tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-2',
      tool: 'sendInput',
      status: 'completed',
      receiverThreadIds: ['t-reopened'],
    }, 'completed');
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      taskId: 't-reopened',
      status: 'running',
      usageDelta: { totalTokens: 0, toolUses: 0, durationMs: 0 },
    });
    expect(tracker.isRecoveredFollowupCard('t-reopened')).toBe(true);
    expect(tracker.getCardThreadIds('t-reopened')).toEqual(['t-reopened']);
    expect(tracker.getRunningChildThreadIds()).toEqual(['t-reopened']);

    clock = 4_000;
    const afterTool = tracker.handleDescendantNotification('t-reopened', 'item/started', toolItem('followup-tool-1'));
    expect(afterTool).toMatchObject({
      toolUses: 1,
      durationMs: 2_000,
      usageDelta: { totalTokens: 0, toolUses: 1, durationMs: 2_000 },
    });
    const afterUsage = tracker.handleDescendantNotification('t-reopened', 'thread/tokenUsage/updated', {
      tokenUsage: { total: { totalTokens: 500 } },
    });
    expect(afterUsage).toMatchObject({
      totalTokens: 500,
      toolUses: 1,
      usageDelta: { totalTokens: 500, toolUses: 0, durationMs: 0 },
    });
    clock = 4_500;
    const afterDone = tracker.handleDescendantNotification('t-reopened', 'turn/completed', {
      turn: { status: 'completed' },
    });
    expect(afterDone).toMatchObject({
      status: 'completed',
      usageDelta: { totalTokens: 0, toolUses: 0, durationMs: 500 },
    });
  });

  it('reports current thread status through getThreadStatus', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-parent', 't-child', '/root/lead'));
    expect(tracker.getThreadStatus('t-child')).toBe('running');
    expect(tracker.getThreadStatus('t-missing')).toBeUndefined();
    tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } });
    expect(tracker.getThreadStatus('t-child')).toBe('completed');
    expect(tracker.hasRunning).toBe(false);
  });

  it('preserves a newer child terminal when sendInput completion arrives after the child already finished', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem(v2SpawnItem('card-1', 't-child', '/root/tester'));
    tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { status: 'completed' } });

    expect(tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-fast',
      tool: 'sendInput',
      status: 'inProgress',
      receiverThreadIds: ['t-child'],
      agentsStates: {},
    }, 'started')).toEqual([]);
    tracker.handleDescendantNotification('t-child', 'turn/started', { turn: { id: 'c-2' } });
    tracker.handleDescendantNotification('t-child', 'turn/completed', { turn: { id: 'c-2', status: 'completed' } });

    expect(tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-fast',
      tool: 'sendInput',
      status: 'completed',
      receiverThreadIds: ['t-child'],
      agentsStates: {},
    }, 'completed')).toEqual([]);
    expect(tracker.getThreadStatus('t-child')).toBe('completed');
    expect(tracker.hasRunning).toBe(false);
  });

  it('clears spawn-failure latches when a confirmed follow-up already reports a terminal completed state', () => {
    const tracker = createSubagentLiveCardTracker({ now: () => 0 });
    tracker.noteSpawnItem({
      type: 'collabAgentToolCall',
      id: 'spawn-failed-card',
      tool: 'spawnAgent',
      status: 'failed',
      receiverThreadIds: ['t-failed-child'],
    }, 'completed');
    expect(tracker.getThreadStatus('t-failed-child')).toBe('failed');

    const updates = tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-after-failed-spawn',
      tool: 'sendInput',
      status: 'completed',
      receiverThreadIds: ['t-failed-child'],
      agentsStates: {
        't-failed-child': { status: 'completed' },
      },
    }, 'completed');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      taskId: 'spawn-failed-card',
      status: 'completed',
    });
    expect(tracker.getThreadStatus('t-failed-child')).toBe('completed');
    expect(tracker.hasRunning).toBe(false);

    tracker.noteDescendantThread('t-untracked-failed', 't-parent-missing', undefined, true);
    const recovered = tracker.noteFollowupItem({
      type: 'collabAgentToolCall',
      id: 'followup-recover-after-pending-failure',
      tool: 'sendInput',
      status: 'completed',
      receiverThreadIds: ['t-untracked-failed'],
      agentsStates: {
        't-untracked-failed': { status: 'completed' },
      },
    }, 'completed');
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      taskId: 't-untracked-failed',
      status: 'completed',
    });
    expect(tracker.getThreadStatus('t-untracked-failed')).toBe('completed');
  });
});
