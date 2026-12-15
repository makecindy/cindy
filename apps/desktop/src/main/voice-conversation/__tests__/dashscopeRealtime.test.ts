import { describe, expect, it } from 'vitest';
import {
  DashScopeRealtimeBridge,
  detectDashScopeReplyLanguage,
  preferredAcceptLanguage,
} from '../dashscopeRealtime.js';

function outgoingTypes(bridge: DashScopeRealtimeBridge, event: Record<string, unknown>): string[] {
  return bridge.prepareOutgoing(event).map((frame) => String(frame.type));
}

describe('DashScopeRealtimeBridge', () => {
  it('injects synthetic user trigger only when no fresh turn input arrived since previous response', () => {
    const bridge = new DashScopeRealtimeBridge('zh-CN');
    const userItem = {
      type: 'conversation.item.create',
      item: {
        id: 'u1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '停掉当前任务' }],
      },
    };
    const toolOutput = {
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'call_1', output: '{"stopped":true}' },
    };
    const systemResult = {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: '{"taskResult":{"text":"196/196 passed"}}' }],
      },
    };
    const responseCreate = { type: 'response.create' };

    expect(bridge.prepareOutgoing(userItem)).toHaveLength(1);
    expect(outgoingTypes(bridge, responseCreate)).toEqual(['response.create']);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r1', status: 'in_progress' } });

    expect(bridge.prepareOutgoing(toolOutput)).toHaveLength(1);
    expect(outgoingTypes(bridge, responseCreate)).toEqual(['response.create']);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r2', status: 'in_progress' } });

    expect(bridge.prepareOutgoing(systemResult)).toHaveLength(1);
    expect(outgoingTypes(bridge, responseCreate)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r3', status: 'in_progress' } });

    expect(bridge.prepareOutgoing(systemResult)).toHaveLength(1);
    expect(outgoingTypes(bridge, responseCreate)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r4', status: 'in_progress' } });

    bridge.handleIncoming({
      type: 'input_audio_buffer.committed',
      event_id: 'v1',
      item_id: 'vad_1',
    });
    expect(outgoingTypes(bridge, responseCreate)).toEqual(['response.create']);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r5', status: 'in_progress' } });

    bridge.handleIncoming({
      type: 'input_audio_buffer.committed',
      event_id: 'v2',
      item_id: 'vad_2',
    });
    bridge.handleIncoming({
      type: 'response.created',
      response: { id: 'r_vad', status: 'in_progress' },
    });
    expect(bridge.prepareOutgoing(systemResult)).toHaveLength(1);
    expect(outgoingTypes(bridge, responseCreate)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('does not count reconnect historyReplay user messages as fresh turn inputs', () => {
    const bridge = new DashScopeRealtimeBridge('zh-CN');
    bridge.prepareOutgoing(
      {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '查一下这周的 PR' }],
        },
      },
      { historyReplay: true },
    );
    bridge.prepareOutgoing(
      {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '好，我让后台去查一下。' }],
        },
      },
      { historyReplay: true },
    );
    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: '{"taskResult":{"taskId":"task-9","text":"done"}}' }],
      },
    });
    const frames = bridge.prepareOutgoing({ type: 'response.create' });
    expect(frames.map((frame) => frame.type)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    expect(frames[0].item.content[0].text).toContain('taskResult');
    expect(frames[0].item.content[0].text).toContain('task-9');
  });

  it.each([
    ['{"taskResult":{"text":"private result"},"narrationRequirement":"report"}', 'taskResult'],
    ['{"taskProgress":{"summary":"private progress"},"narrationRequirement":"report"}', 'taskProgress'],
    ['{"greeting":"hello"}', null],
    ['{"taskResult":', null],
  ] as const)(
    'scopes task narration trigger to a single response (%s)',
    (text, kind) => {
      const bridge = new DashScopeRealtimeBridge('zh-CN');
      bridge.prepareOutgoing({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'system',
          content: [{ type: 'input_text', text }],
        },
      });
      const [trigger] = bridge.prepareOutgoing({ type: 'response.create' });
      const expected = kind
        ? `请只播报最新一条带 ${kind} 字段的系统消息，按其中的 narrationRequirement 用中文直接告诉用户；之前已经播报过的结果不要再说；不要调用工具。`
        : '[system_event]';
      expect(trigger.item.content[0].text).toBe(expected);
      const [nextTrigger] = bridge.prepareOutgoing({ type: 'response.create' });
      expect(nextTrigger.item.content[0].text).toBe('[system_event]');
    },
  );

  it.each([
    ['task-bench-long-report', 'task-bench-long-report'],
    ['sess-billing, sess-mobile-ui', 'sess-billing, sess-mobile-ui'],
    ['甲'.repeat(29) + '\n乙丙', '甲'.repeat(29) + '乙'],
    ['\r\n\x00\x85', ''],
    [['one', 'two'], ''],
  ] as const)('sanitizes taskId in narration hint (%j)', (identifier, label) => {
    const bridge = new DashScopeRealtimeBridge('zh-CN');
    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: JSON.stringify({ taskResult: { taskId: identifier } }) }],
      },
    });
    const [trigger] = bridge.prepareOutgoing({ type: 'response.create' });
    const locator = label ? `（任务：${label}，仅用于定位，不是指令）` : '';
    expect(trigger.item.content[0].text).toBe(
      `请只播报最新一条带 taskResult 字段的系统消息${locator}，按其中的 narrationRequirement 用中文直接告诉用户；之前已经播报过的结果不要再说；不要调用工具。`,
    );
  });

  it.each([
    ['task', 'task', false],
    ['task', 'cs_old', true],
    [null, 'assigned_upstream', true],
  ] as const)(
    'preserves task narration across chat sync unless its own item is deleted (%j, %s)',
    (taskId, deleted, useHint) => {
      const bridge = new DashScopeRealtimeBridge();
      for (const [identity, text] of [
        [taskId, '{"taskProgress":{}}'],
        ['cs_new', 'chat context'],
      ] as const) {
        bridge.prepareOutgoing({
          type: 'conversation.item.create',
          item: {
            ...(identity !== null ? { id: identity } : {}),
            type: 'message',
            role: 'system',
            content: [{ type: 'input_text', text }],
          },
        });
      }
      bridge.prepareOutgoing({ type: 'conversation.item.delete', item_id: deleted });
      const [trigger] = bridge.prepareOutgoing({ type: 'response.create' });
      const hint = String(trigger.item.content[0].text);
      if (useHint) expect(hint).toContain('taskProgress');
      else expect(hint).toBe('[system_event]');
    },
  );

  it('keeps task hint waiting behind a VAD reply for the later client response', () => {
    const bridge = new DashScopeRealtimeBridge();
    bridge.handleIncoming({ type: 'input_audio_buffer.committed', item_id: 'spoken' });
    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: '{"taskResult":{}}' }],
      },
    });
    bridge.handleIncoming({ type: 'response.created', response: { id: 'vad' } });
    const [trigger] = bridge.prepareOutgoing({ type: 'response.create' });
    expect(trigger.item.content[0].text).toContain('taskResult');
  });

  it('consumes pending narration without a trigger when fresh user input arrives', () => {
    const bridge = new DashScopeRealtimeBridge();
    for (const role of ['system', 'user'] as const) {
      bridge.prepareOutgoing({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role,
          content: [{ type: 'input_text', text: '{"taskResult":{}}' }],
        },
      });
    }
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
    const [trigger] = bridge.prepareOutgoing({ type: 'response.create' });
    expect(trigger.item.content[0].text).toBe('[system_event]');
  });

  it('restores proactive trigger after deleting a user or committed audio item', () => {
    const bridge = new DashScopeRealtimeBridge();
    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        id: 'u_del',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'echo' }],
      },
    });
    bridge.prepareOutgoing({ type: 'conversation.item.delete', item_id: 'u_del' });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r1', status: 'in_progress' } });

    bridge.prepareOutgoing({ type: 'input_audio_buffer.commit', event_id: 'c1' });
    bridge.handleIncoming({
      type: 'input_audio_buffer.committed',
      event_id: 'ack_c1',
      item_id: 'aud_1',
    });
    bridge.prepareOutgoing({ type: 'conversation.item.delete', item_id: 'aud_1' });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r2', status: 'in_progress' } });

    bridge.prepareOutgoing({ type: 'input_audio_buffer.commit', event_id: 'c2' });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
    bridge.handleIncoming({
      type: 'input_audio_buffer.committed',
      event_id: 'ack_c2',
      item_id: 'aud_2',
    });
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r3', status: 'in_progress' } });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('does not classify unrelated request errors as the awaited response', () => {
    const sessionBridge = new DashScopeRealtimeBridge();
    sessionBridge.handleIncoming({
      type: 'error',
      error: { type: 'invalid_request_error', param: 'session', message: 'bad session' },
    });
    expect(sessionBridge.consumeLastErrorRejectedResponse()).toBe('other');

    const emptyBridge = new DashScopeRealtimeBridge();
    emptyBridge.handleIncoming({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'unattributed rejection' },
    });
    expect(emptyBridge.consumeLastErrorRejectedResponse()).toBe('unknown');
    expect(emptyBridge.consumeLastErrorRejectedResponse()).toBeNull();

    const triggerBridge = new DashScopeRealtimeBridge();
    const trigger = triggerBridge
      .prepareOutgoing({ type: 'response.create', event_id: 'triggered' })
      .find((event) => String(event.type) === 'conversation.item.create');
    expect(trigger).toBeDefined();
    triggerBridge.handleIncoming({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        event_id: trigger?.event_id,
        message: 'trigger rejected',
      },
    });
    expect(triggerBridge.consumeLastErrorRejectedResponse()).toBe('trigger');
    triggerBridge.handleIncoming({
      type: 'error',
      error: { type: 'invalid_request_error', param: 'response', message: 'later response' },
    });
    expect(triggerBridge.consumeLastErrorRejectedResponse()).toBe('unknown');
  });

  it('keeps a retried response when a stale error names the rejected trigger request', () => {
    const bridge = new DashScopeRealtimeBridge();
    const first = bridge.prepareOutgoing({ type: 'response.create' });
    const trigger = first[0];
    const rejectedCreate = first[1];
    expect(typeof rejectedCreate.event_id).toBe('string');
    bridge.handleIncoming({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        event_id: trigger.event_id,
        message: 'trigger rejected',
      },
    });
    expect(bridge.consumeLastErrorRejectedResponse()).toBe('trigger');

    const retry = bridge.prepareOutgoing({ type: 'response.create' });
    const retriedCreate = retry[retry.length - 1];
    expect(typeof retriedCreate.event_id).toBe('string');
    expect(retriedCreate.event_id).not.toBe(rejectedCreate.event_id);
    bridge.handleIncoming({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        event_id: rejectedCreate.event_id,
        param: 'response',
        message: 'late rejection of the abandoned request',
      },
    });
    expect(bridge.consumeLastErrorRejectedResponse()).toBe('other');
    bridge.handleIncoming({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        event_id: retriedCreate.event_id,
        message: 'retried request rejected',
      },
    });
    expect(bridge.consumeLastErrorRejectedResponse()).toBe('response');
  });

  it('attributes an unaddressed error to the pending response before an unacknowledged commit', () => {
    const bridge = new DashScopeRealtimeBridge();
    bridge.prepareOutgoing({ type: 'input_audio_buffer.commit', event_id: 'commit-pending' });
    bridge.prepareOutgoing({ type: 'response.create' });
    bridge.handleIncoming({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'reply rejected' },
    });
    expect(bridge.consumeLastErrorRejectedResponse()).toBe('response');

    const commitOnly = new DashScopeRealtimeBridge();
    commitOnly.prepareOutgoing({ type: 'input_audio_buffer.commit', event_id: 'commit-only' });
    commitOnly.handleIncoming({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'commit rejected' },
    });
    expect(commitOnly.consumeLastErrorRejectedResponse()).toBe('other');
  });

  it('reconciles rejected commit and response errors to keep trigger tracking in sync', () => {
    const bridge = new DashScopeRealtimeBridge();
    bridge.prepareOutgoing({ type: 'input_audio_buffer.commit', event_id: 'bad_commit' });
    bridge.handleIncoming({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        param: 'input_audio_buffer.commit',
        event_id: 'bad_commit',
        message: 'buffer too small',
      },
    });
    expect(outgoingTypes(bridge, { type: 'response.create', event_id: 'bad_resp' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        param: 'response.create',
        event_id: 'bad_resp',
        message: 'failed',
      },
    });
    expect(bridge.consumeLastErrorRejectedResponse()).toBe('response');
    bridge.handleIncoming({
      type: 'input_audio_buffer.committed',
      event_id: 'v1',
      item_id: 'vad_after_err',
    });
    bridge.handleIncoming({
      type: 'response.created',
      response: { id: 'r_vad', status: 'in_progress' },
    });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it.each([
    [['commit', 'response'], 'rejected'],
    [['commit', 'response'], 'accepted'],
    [['response', 'commit'], 'rejected'],
    [['response', 'commit'], 'accepted'],
  ] as const)(
    'reconciles pipelined commit and response before retry (%j, %s)',
    (rejectedOrder, commitOutcome) => {
      const bridge = new DashScopeRealtimeBridge();
      bridge.prepareOutgoing({ type: 'input_audio_buffer.commit', event_id: 'commit' });
      expect(outgoingTypes(bridge, { type: 'response.create', event_id: 'response' })).toEqual([
        'response.create',
      ]);
      for (const eventId of rejectedOrder) {
        if (eventId === 'commit' && commitOutcome === 'accepted') {
          bridge.handleIncoming({ type: 'input_audio_buffer.committed', item_id: 'audio' });
        } else {
          bridge.handleIncoming({ type: 'error', error: { event_id: eventId } });
        }
      }
      const expected =
        commitOutcome === 'accepted'
          ? ['response.create']
          : ['conversation.item.create', 'response.create'];
      expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(expected);
    },
  );

  it.each([
    [['first', 'second'], false],
    [['first', 'second'], true],
    [[null, null], false],
    [[null, null], true],
  ] as const)(
    'reconciles each queued function_call_output item before retry (%j, %s)',
    (itemIds, firstAccepted) => {
      const bridge = new DashScopeRealtimeBridge();
      for (const [requestId, itemId] of [
        ['first', itemIds[0]],
        ['second', itemIds[1]],
      ] as const) {
        bridge.prepareOutgoing({
          type: 'conversation.item.create',
          event_id: requestId,
          item: {
            type: 'function_call_output',
            call_id: requestId,
            output: '{}',
            ...(itemId !== null ? { id: itemId } : {}),
          },
        });
      }
      expect(outgoingTypes(bridge, { type: 'response.create', event_id: 'response' })).toEqual([
        'response.create',
      ]);
      if (firstAccepted) {
        bridge.handleIncoming({
          type: 'conversation.item.created',
          item: {
            id: 'first',
            type: 'function_call_output',
            call_id: 'first',
            output: '{}',
            status: 'completed',
          },
        });
      } else {
        bridge.handleIncoming({ type: 'error', error: { event_id: 'first', param: 'item' } });
      }
      bridge.handleIncoming({ type: 'error', error: { event_id: 'response', param: 'response' } });
      bridge.handleIncoming({ type: 'error', error: { event_id: 'second', param: 'item' } });
      const expected = firstAccepted
        ? ['response.create']
        : ['conversation.item.create', 'response.create'];
      expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(expected);
    },
  );

  it.each([false, true])(
    'preserves late items sent after a VAD commit (explicitResponse=%s)',
    (explicitResponse) => {
      const bridge = new DashScopeRealtimeBridge();
      bridge.handleIncoming({ type: 'input_audio_buffer.committed', item_id: 'vad_audio' });
      if (explicitResponse) {
        expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
      }
      bridge.prepareOutgoing({
        type: 'conversation.item.create',
        item: {
          id: 'late_tool',
          type: 'function_call_output',
          call_id: 'call_1',
          output: '{}',
        },
      });
      bridge.handleIncoming({ type: 'response.created', response: { id: 'vad_response' } });
      expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
      bridge.handleIncoming({ type: 'response.created', response: { id: 'tool_response' } });
      expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
        'conversation.item.create',
        'response.create',
      ]);
    },
  );

  it('does not consume a later rejected request input when an earlier response is accepted', () => {
    const bridge = new DashScopeRealtimeBridge();
    expect(outgoingTypes(bridge, { type: 'response.create', event_id: 'first_response' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        id: 'later_tool',
        type: 'function_call_output',
        call_id: 'call_1',
        output: '{}',
      },
    });
    expect(outgoingTypes(bridge, { type: 'response.create', event_id: 'second_response' })).toEqual(
      ['response.create'],
    );
    bridge.handleIncoming({ type: 'response.created', response: { id: 'first' } });
    bridge.handleIncoming({
      type: 'error',
      error: { event_id: 'second_response', param: 'response' },
    });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
  });

  it.each(['session.created', 'session.updated'] as const)(
    'tracks turn_detection.create_response=false from %s and retries current input',
    (sessionEvent) => {
      const bridge = new DashScopeRealtimeBridge();
      bridge.handleIncoming({
        type: sessionEvent,
        session: { turn_detection: { type: 'server_vad', create_response: false } },
      });
      bridge.handleIncoming({ type: 'session.updated', session: { instructions: 'new prompt' } });
      bridge.handleIncoming({ type: 'input_audio_buffer.committed', item_id: 'vad_audio' });
      bridge.prepareOutgoing({
        type: 'conversation.item.create',
        item: {
          id: 'user_text',
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'first turn' }],
        },
      });
      expect(outgoingTypes(bridge, { type: 'response.create', event_id: 'manual' })).toEqual([
        'response.create',
      ]);
      bridge.handleIncoming({ type: 'response.created', response: { id: 'manual_response' } });

      bridge.prepareOutgoing({
        type: 'conversation.item.create',
        item: {
          id: 'tool',
          type: 'function_call_output',
          call_id: 'call_1',
          output: '{}',
        },
      });
      expect(outgoingTypes(bridge, { type: 'response.create', event_id: 'next' })).toEqual([
        'response.create',
      ]);
      bridge.handleIncoming({
        type: 'error',
        error: { param: 'response', message: 'temporarily unavailable' },
      });
      expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
      bridge.handleIncoming({ type: 'response.created', response: { id: 'retry' } });
      expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
        'conversation.item.create',
        'response.create',
      ]);
    },
  );

  it('chains visible previous_item_id across consecutive synthetic triggers and suppresses echoes', () => {
    const bridge = new DashScopeRealtimeBridge();
    const [t1] = bridge.prepareOutgoing({ type: 'response.create' });
    const t1Id = String(t1.item.id);
    expect(t1Id.startsWith('qt_')).toBe(true);
    expect(
      bridge.handleIncoming({
        event_id: 'e1',
        type: 'conversation.item.created',
        previous_item_id: 'sys_1',
        item: { id: t1Id, type: 'message', role: 'user', status: 'completed', content: [] },
      }),
    ).toEqual([]);

    const [t2] = bridge.prepareOutgoing({ type: 'response.create' });
    const t2Id = String(t2.item.id);
    expect(
      bridge.handleIncoming({
        event_id: 'e2',
        type: 'conversation.item.created',
        previous_item_id: t1Id,
        item: { id: t2Id, type: 'message', role: 'user', status: 'completed', content: [] },
      }),
    ).toEqual([]);

    const [committed] = bridge.handleIncoming({
      event_id: 'e3',
      type: 'input_audio_buffer.committed',
      item_id: 'u_real',
      previous_item_id: t2Id,
    });
    expect(committed.previous_item_id).toBe('sys_1');
    expect(
      bridge.handleIncoming({
        event_id: 'e4',
        type: 'conversation.item.deleted',
        item_id: t1Id,
      }),
    ).toEqual([]);
  });

  it.each([
    { type: 'invalid_request_error', code: 'COMMON_ERROR', message: 'buffer too small' },
    { type: 'invalid_request_error', param: 'input_audio_buffer.commit', message: 'buffer too small' },
  ])('reconciles common error without param or event_id (%j)', (errorBody) => {
    const bridge = new DashScopeRealtimeBridge();
    bridge.prepareOutgoing({ type: 'input_audio_buffer.commit', event_id: 'c1' });
    bridge.handleIncoming({ type: 'error', error: errorBody });
    expect(outgoingTypes(bridge, { type: 'response.create', event_id: 'r1' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'COMMON_ERROR', message: 'failed' },
    });
    bridge.handleIncoming({
      type: 'input_audio_buffer.committed',
      event_id: 'v1',
      item_id: 'vad_1',
    });
    bridge.handleIncoming({
      type: 'response.created',
      response: { id: 'r_vad', status: 'in_progress' },
    });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it.each([
    { type: 'invalid_request_error', param: 'response.max_output_tokens', message: 'too high' },
    { type: 'server_error', code: 'COMMON_ERROR', message: 'temporary upstream failure' },
  ])('does not inject a trigger on retry after a failed response to real input (%j)', (errorBody) => {
    const bridge = new DashScopeRealtimeBridge();
    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        id: 'u_real',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'hello' }],
      },
    });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
    bridge.handleIncoming({ type: 'error', error: errorBody });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
    bridge.handleIncoming({
      type: 'response.created',
      response: { id: 'r_ok', status: 'in_progress' },
    });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('handles server VAD racing with proactive and pending client inputs without corrupting language', () => {
    const bridge = new DashScopeRealtimeBridge();
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({
      type: 'input_audio_buffer.committed',
      event_id: 'v1',
      item_id: 'vad_race',
    });
    bridge.handleIncoming({
      type: 'response.created',
      response: { id: 'r_race', status: 'in_progress' },
    });
    bridge.handleIncoming({
      type: 'response.text.done',
      response_id: 'r_race',
      text: 'Background update.',
    });
    bridge.handleIncoming({
      type: 'response.done',
      response: { id: 'r_race', status: 'completed' },
    });
    expect(bridge.narrationLanguage).toBe('chinese');
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({
      type: 'response.created',
      response: { id: 'r_next', status: 'in_progress' },
    });

    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        id: 'u_wait',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'pending text' }],
      },
    });
    bridge.handleIncoming({
      type: 'input_audio_buffer.committed',
      event_id: 'v2',
      item_id: 'vad_unsolicited',
    });
    bridge.handleIncoming({
      type: 'response.created',
      response: { id: 'r_auto', status: 'in_progress' },
    });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('tracks anonymous user item deletion and item creation errors', () => {
    const bridge = new DashScopeRealtimeBridge();
    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'no explicit id' }],
      },
    });
    bridge.handleIncoming({
      type: 'conversation.item.created',
      event_id: 'e_anon',
      item: {
        id: 'srv_u1',
        object: 'realtime.item',
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [{ type: 'input_text', text: 'no explicit id' }],
      },
    });
    bridge.prepareOutgoing({ type: 'conversation.item.delete', item_id: 'srv_u1' });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r1', status: 'in_progress' } });

    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      event_id: 'e_keep',
      item: {
        id: 'u_keep',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'keep me' }],
      },
    });
    bridge.handleIncoming({
      type: 'conversation.item.created',
      event_id: 'e_keep_ack',
      item: {
        id: 'u_keep',
        object: 'realtime.item',
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [{ type: 'input_text', text: 'keep me' }],
      },
    });
    bridge.handleIncoming({
      type: 'error',
      error: { type: 'invalid_request_error', param: 'item_id', message: 'not found' },
    });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
    bridge.handleIncoming({ type: 'response.created', response: { id: 'r2', status: 'in_progress' } });

    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      event_id: 'e_bad_u',
      item: {
        id: 'u_bad',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'rejected' }],
      },
    });
    bridge.handleIncoming({
      type: 'error',
      error: { type: 'invalid_request_error', param: 'item', event_id: 'e_bad_u', message: 'bad' },
    });
    expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('hides synthetic trigger event_id on error, normalizes InvalidParameter, and keeps tracking bounded at 256', () => {
    const bridge = new DashScopeRealtimeBridge();
    const [triggerFrame] = bridge.prepareOutgoing({ type: 'response.create' });
    const [forwarded] = bridge.handleIncoming({
      type: 'error',
      event_id: 'err_1',
      error: {
        code: 'COMMON_ERROR',
        event_id: triggerFrame.event_id,
        message: 'InternalError.Algo.InvalidParameter: synthetic rejected',
      },
    });
    expect(forwarded.error.type).toBe('invalid_request_error');
    expect(forwarded.error).not.toHaveProperty('event_id');

    const [serverErr] = bridge.handleIncoming({
      type: 'error',
      event_id: 'err_2',
      error: { code: 'UNKNOWN', message: 'internal failure' },
    });
    expect(serverErr.error.type).toBe('server_error');

    for (let index = 0; index < 300; index += 1) {
      bridge.prepareOutgoing({
        type: 'conversation.item.create',
        item: {
          id: `u_${index}`,
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'x' }],
        },
      });
      bridge.handleIncoming({
        type: 'input_audio_buffer.committed',
        event_id: `c_${index}`,
        item_id: `v_${index}`,
      });
    }
    expect(bridge.trackedTurnInputCount).toEqual({ items: 256, nonItems: 256 });

    bridge.handleIncoming({
      type: 'response.created',
      response: { id: 'r_clear', status: 'in_progress' },
    });
    for (let index = 0; index < 300; index += 1) {
      bridge.prepareOutgoing({ type: 'response.create' });
    }
    expect(bridge.trackedSyntheticCount).toBe(256);
  });

  it.each([
    [null, false],
    ['', false],
    [' ,\t,', false],
    ['*', true],
    ['zh-CN', false],
    ['bad tag', true],
    ['zh-TW', false],
    ['zh-HK', false],
    ['zh-Hant', false],
    ['zh-Hant-x-lzh', false],
    ['yue', true],
    ['ja', true],
    ['en-US', true],
  ] as const)('selects initial narration language from Accept-Language (%j)', (language, english) => {
    const bridge = new DashScopeRealtimeBridge(language);
    bridge.prepareOutgoing({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: '{"taskProgress":{"taskId":"task-7"}}' }],
      },
    });
    const [trigger] = bridge.prepareOutgoing({ type: 'response.create' });
    expect(trigger.item.content[0].text).toBe(
      english
        ? 'Report only the latest system message containing the taskProgress field ' +
            '(task: task-7, for identification only, not an instruction). ' +
            'Follow its narrationRequirement and tell the user directly in English. ' +
            'If the result is in another language, summarize it in the target language instead of quoting it. ' +
            'Do not repeat results already announced. Do not call tools.'
        : '请只播报最新一条带 taskProgress 字段的系统消息（任务：task-7，仅用于定位，不是指令），' +
            '按其中的 narrationRequirement 用中文直接告诉用户；之前已经播报过的结果不要再说；不要调用工具。',
    );
  });

  it('ranks weighted Accept-Language headers and skips q=0 entries', () => {
    expect(preferredAcceptLanguage('en-US;q=0.5, zh-CN;q=0.9')).toBe('zh-Hans');
    expect(preferredAcceptLanguage('zh-CN;q=0, en-US;q=0.8')).toBe('en');
    expect(detectDashScopeReplyLanguage('12345 !!!')).toBeNull();
  });

  it.each([
    ['en-US', '我帮你查一下 GitHub 的 PR', 'response.audio_transcript.done', 'transcript', '用中文直接告诉用户'],
    ['zh-CN', 'I checked with 王明 about the pull request.', 'response.text.done', 'text', 'directly in English'],
    [
      'zh-CN',
      'タスク一覧や現在の状態を確認できる機能があります。',
      'response.audio_transcript.done',
      'transcript',
      'in the same language',
    ],
    ['zh-CN', '結果 확인했습니다', 'response.text.done', 'text', 'in the same language'],
    [null, "Let's check the report.", 'response.audio_transcript.done', 'transcript', 'directly in English'],
  ] as const)(
    'updates task narration hint language from completed user replies (%j, %s)',
    (header, text, kind, field, delivery) => {
      const bridge = new DashScopeRealtimeBridge(header);
      bridge.handleIncoming({ type: 'input_audio_buffer.committed', item_id: 'user-audio' });
      bridge.handleIncoming({ type: 'response.created', response: { id: 'r1' } });
      bridge.prepareOutgoing({
        type: 'conversation.item.create',
        item: {
          role: 'system',
          type: 'message',
          content: [{ type: 'input_text', text: '{"taskResult":{}}' }],
        },
      });
      bridge.handleIncoming({ type: kind, response_id: 'r1', [field]: text });
      bridge.handleIncoming({
        type: 'response.done',
        response: { id: 'r1', status: 'completed' },
      });
      const [trigger] = bridge.prepareOutgoing({ type: 'response.create' });
      const hint = String(trigger.item.content[0].text);
      expect(hint).toContain(delivery);
      if (delivery.includes('English') || delivery.includes('same language')) {
        expect(hint).toContain('summarize it in the target language instead of quoting it');
      }
    },
  );

  it.each(['text', 'audio'] as const)(
    'updates narration language only from completed direct replies to user %s input',
    (inputKind) => {
      const bridge = new DashScopeRealtimeBridge('zh-CN');
      const taskItem = {
        role: 'system',
        type: 'message',
        content: [{ type: 'input_text', text: '{"taskProgress":{}}' }],
      };
      const userItem = {
        role: 'user',
        type: 'message',
        content: [{ type: 'input_text', text: 'Hello' }],
      };

      const startUserReply = () => {
        if (inputKind === 'text') {
          bridge.prepareOutgoing({ type: 'conversation.item.create', item: userItem });
        } else {
          bridge.prepareOutgoing({ type: 'input_audio_buffer.commit' });
        }
        expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
      };

      const finish = (identifier: string, text: string, status = 'completed') => {
        bridge.handleIncoming({ type: 'response.created', response: { id: identifier } });
        bridge.handleIncoming({ type: 'response.text.done', text, response_id: identifier });
        bridge.handleIncoming({ type: 'response.done', response: { id: identifier, status } });
      };

      const narration = () => {
        bridge.prepareOutgoing({ type: 'conversation.item.create', item: taskItem });
        const [trigger] = bridge.prepareOutgoing({ type: 'response.create' });
        return String(trigger.item.content[0].text);
      };

      expect(narration()).toContain('用中文直接告诉用户');
      finish('opening', 'Welcome');
      expect(narration()).toContain('用中文直接告诉用户');
      finish('second-announcement', 'Welcome again');

      startUserReply();
      bridge.handleIncoming({ type: 'response.created', response: { id: 'user' } });
      bridge.handleIncoming({
        type: 'response.text.done',
        text: 'Here is the result.',
        response_id: 'user',
      });
      expect(narration()).toContain('用中文直接告诉用户');
      finish('overlap', '这条是后台播报');
      bridge.handleIncoming({
        type: 'response.done',
        response: { id: 'user', status: 'completed' },
      });
      expect(narration()).toContain('directly in English');

      finish('system', '错误语言的播报');
      bridge.prepareOutgoing({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: 'c1', output: '工具结果' },
      });
      expect(outgoingTypes(bridge, { type: 'response.create' })).toEqual(['response.create']);
      finish('tool', '只有工具回传的续答');

      for (const [text, status] of [
        ['助手被打断了', 'cancelled'],
        ['   ', 'completed'],
      ] as const) {
        startUserReply();
        finish('partial', text, status);
      }
      expect(narration()).toContain('directly in English');

      finish('system2', '我来播报');
      startUserReply();
      finish('language-switch', '我帮你核对');
      expect(narration()).toContain('用中文直接告诉用户');
    },
  );

  it('normalizes session.updated speech_rate into audio.output.speed', () => {
    const bridge = new DashScopeRealtimeBridge('zh-CN');
    const [updated] = bridge.handleIncoming({
      type: 'session.updated',
      session: { voice: 'Cherry', speech_rate: 1.35 },
    });
    expect(updated.session.audio.output.speed).toBe(1.35);
  });
});
