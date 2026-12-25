import { beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { PendingInteraction } from '@/session/types';

function interaction(requestId: string): PendingInteraction {
  return { request: { kind: 'permission', requestId, title: `req-${requestId}` } };
}

function pluginSetup(requestId: string, revision: number): PendingInteraction {
  return { request: { kind: 'plugin_setup', requestId, revision } };
}

describe('optimistic interaction dismiss', () => {
  beforeEach(() => {
    remoteSessionStore.clear();
  });

  it('begin 当帧撤卡,权威快照与 push 重放在确认前都不能复活它', () => {
    remoteSessionStore.setPendingInteractions('s1', [interaction('r1'), interaction('r2')]);
    remoteSessionStore.beginOptimisticInteractionDismiss('s1', 'r1');
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2']);

    remoteSessionStore.applyInteractionRequest('s1', interaction('r1'));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2']);

    remoteSessionStore.setPendingInteractions('s1', [interaction('r1'), interaction('r2'), interaction('r3')]);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2', 'r3']);
  });

  it('被抑制的 push 重放不能 finalize 当前 assistant 流', () => {
    vi.useFakeTimers();
    try {
      remoteSessionStore.applyRemotePush('dev-1', 'maker:event', {
        sessionId: 's1',
        event: { type: 'text', data: { text: 'hello', isFinal: false } },
      });
      vi.runOnlyPendingTimers();

      remoteSessionStore.setPendingInteractions('s1', [interaction('r1')]);
      remoteSessionStore.beginOptimisticInteractionDismiss('s1', 'r1');
      remoteSessionStore.applyInteractionRequest('s1', interaction('r1'));

      expect(remoteSessionStore.getMessages('s1')).toMatchObject([{
        content: 'hello',
        agentMeta: { isStreaming: true },
      }]);

      remoteSessionStore.applyRemotePush('dev-1', 'maker:event', {
        sessionId: 's1',
        event: { type: 'text', data: { text: ' world', isFinal: false } },
      });
      vi.runOnlyPendingTimers();

      expect(remoteSessionStore.getMessages('s1')).toMatchObject([{
        content: 'hello world',
        agentMeta: { isStreaming: true },
      }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settle confirmed 转延长抑制:早发晚到的旧快照(仍含该卡)被滤,不闪回', () => {
    remoteSessionStore.setPendingInteractions('s1', [interaction('r1')]);
    remoteSessionStore.beginOptimisticInteractionDismiss('s1', 'r1');
    remoteSessionStore.settleOptimisticInteractionDismiss('s1', 'r1', { kind: 'confirmed' });
    expect(remoteSessionStore.getPendingInteractions('s1')).toEqual([]);

    remoteSessionStore.setPendingInteractions('s1', [interaction('r1'), interaction('r2')]);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2']);
    remoteSessionStore.applyInteractionRequest('s1', interaction('r1'));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2']);
  });

  it('延长抑制按「缺席即过期」回收:一轮不含该卡的快照后,同 id 新请求可正常写入', () => {
    remoteSessionStore.setPendingInteractions('s1', [interaction('r1')]);
    remoteSessionStore.beginOptimisticInteractionDismiss('s1', 'r1');
    remoteSessionStore.settleOptimisticInteractionDismiss('s1', 'r1', { kind: 'confirmed' });

    remoteSessionStore.setPendingInteractions('s1', [interaction('r2')]);
    remoteSessionStore.applyInteractionRequest('s1', interaction('r1'));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId).sort()).toEqual(['r1', 'r2']);
  });

  it('interaction-dismissed push 不提前回收:push 之后晚到的在途旧快照仍被滤', () => {
    remoteSessionStore.setPendingInteractions('s1', [interaction('r1')]);
    remoteSessionStore.beginOptimisticInteractionDismiss('s1', 'r1');
    remoteSessionStore.settleOptimisticInteractionDismiss('s1', 'r1', { kind: 'confirmed' });
    remoteSessionStore.applyRemotePush('dev-1', 'maker:interaction-dismissed', { sessionId: 's1', requestId: 'r1' });

    remoteSessionStore.setPendingInteractions('s1', [interaction('r1'), interaction('r2')]);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2']);

    remoteSessionStore.setPendingInteractions('s1', [interaction('r2')]);
    remoteSessionStore.applyInteractionRequest('s1', interaction('r1'));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId).sort()).toEqual(['r1', 'r2']);
  });

  it('settle restore 复原原卡供重试', () => {
    const original = interaction('r1');
    remoteSessionStore.setPendingInteractions('s1', [original]);
    remoteSessionStore.beginOptimisticInteractionDismiss('s1', 'r1');
    expect(remoteSessionStore.getPendingInteractions('s1')).toEqual([]);

    remoteSessionStore.settleOptimisticInteractionDismiss('s1', 'r1', { kind: 'restore', item: original });
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r1']);
  });

  it('非乐观提交把 revision 下限抬过本次决定:旧快照被滤,被控端推进后的新 revision 放行', () => {
    remoteSessionStore.setPendingInteractions('s1', [pluginSetup('setup-1', 3)]);
    remoteSessionStore.markInteractionRevisionResolved('s1', 'setup-1', 3);
    remoteSessionStore.applyRemotePush('dev-1', 'maker:interaction-dismissed', { sessionId: 's1', requestId: 'setup-1' });
    expect(remoteSessionStore.getPendingInteractions('s1')).toEqual([]);

    remoteSessionStore.setPendingInteractions('s1', [pluginSetup('setup-1', 3), interaction('r2')]);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2']);
    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 2));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2']);

    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 4));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId).sort())
      .toEqual(['r2', 'setup-1']);
  });

  it('revision 下限只升不降:缺席一轮快照后,更旧的 revision 仍拿不回覆盖权', () => {
    remoteSessionStore.setPendingInteractions('s1', [pluginSetup('setup-1', 3)]);
    remoteSessionStore.markInteractionRevisionResolved('s1', 'setup-1', 3);
    remoteSessionStore.setPendingInteractions('s1', []);
    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 3));
    expect(remoteSessionStore.getPendingInteractions('s1')).toEqual([]);
  });

  it('被接受的快照抬高下限:晚到的旧 revision 不能把新卡换回旧卡', () => {
    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 6));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.revision)).toEqual([6]);

    remoteSessionStore.setPendingInteractions('s1', [pluginSetup('setup-1', 4)]);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.revision)).toEqual([6]);
    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 4));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.revision)).toEqual([6]);

    remoteSessionStore.setPendingInteractions('s1', [pluginSetup('setup-1', 7)]);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.revision)).toEqual([7]);
  });

  it('抬高下限时把已经躺在列表里的过期版本一起清掉', () => {
    remoteSessionStore.setPendingInteractions('s1', [pluginSetup('setup-1', 3), interaction('r2')]);
    remoteSessionStore.markInteractionRevisionResolved('s1', 'setup-1', 3);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId)).toEqual(['r2']);

    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 4));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.requestId).sort())
      .toEqual(['r2', 'setup-1']);
  });

  it('连 revision 都没有的快照不能覆盖已进入 revision 语义的那份', () => {
    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 5));
    const withoutRevision: PendingInteraction = { request: { kind: 'plugin_setup', requestId: 'setup-1' } };
    remoteSessionStore.applyInteractionRequest('s1', withoutRevision);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.revision)).toEqual([5]);
    remoteSessionStore.setPendingInteractions('s1', [withoutRevision]);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.revision)).toEqual([5]);

    remoteSessionStore.setPendingInteractions('s2', [interaction('r1')]);
    remoteSessionStore.applyInteractionRequest('s2', { request: { kind: 'permission', requestId: 'r1', title: 'updated' } });
    expect(remoteSessionStore.getPendingInteractions('s2').map((i) => i.request.title)).toEqual(['updated']);
  });

  it('非法 revision(负数 / 小数)不参与新旧比较,也不能登记下限', () => {
    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 4));
    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', -1));
    remoteSessionStore.applyInteractionRequest('s1', pluginSetup('setup-1', 2.5));
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.revision)).toEqual([4]);

    remoteSessionStore.markInteractionRevisionResolved('s1', 'setup-1', -1);
    remoteSessionStore.markInteractionRevisionResolved('s1', 'setup-1', 2.5);
    remoteSessionStore.setPendingInteractions('s1', [pluginSetup('setup-1', 4)]);
    expect(remoteSessionStore.getPendingInteractions('s1').map((i) => i.request.revision)).toEqual([4]);
  });

  it('抑制按 (sessionId, requestId) 隔离:不影响其它会话的同名 request', () => {
    remoteSessionStore.setPendingInteractions('s1', [interaction('r1')]);
    remoteSessionStore.beginOptimisticInteractionDismiss('s1', 'r1');
    remoteSessionStore.setPendingInteractions('s2', [interaction('r1')]);
    expect(remoteSessionStore.getPendingInteractions('s2').map((i) => i.request.requestId)).toEqual(['r1']);
  });
});
