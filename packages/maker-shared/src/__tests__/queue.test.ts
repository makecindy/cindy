import { describe, expect, it } from 'vitest';
import {
  buildQueuePanelSummary,
  buildQueueRowPresentation,
  EXECUTION_PAUSE_LOCK_ID,
  hasBlockingQueueInteractionLock,
  isAutoSentQueueItem,
  isExecutionPausedLocks,
  isHiddenPendingQueueClientId,
  isOrcaQueueItem,
  isQueueMoveAnchorStaleError,
  isQueueEffectivelyPaused,
  isStoredRowSteerBlocked,
  mapVisibleQueueTargetIndex,
  queueItemVisibleText,
  queueMoveAnchor,
  queueMoveTargetIndex,
  readQueueHoldReleaseTarget,
  readQueueMoveAnchor,
  SCHEDULED_RUN_CONTEXT_MARKER,
  stopOptionsForProjection,
  stripScheduledRunContext,
} from '../queue.js';
import {
  CONTINUE_AFTER_ERROR_PROMPT,
  REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX,
  UI_ACTION_TRIGGER_PREFIX,
} from '../syntheticTrigger.js';

function queued(clientId: string): { clientId: string } {
  return { clientId };
}

describe('shared queue presentation model', () => {
  it('projects collapsed plugin context in pending rows with or without images', () => {
    const body = 'Look here';
    const text = body + '\n\nWindow details';
    const pastedTextRanges = [{ start: body.length, end: text.length, display: 'Attached context' }];
    for (const files of [undefined, [{ name: 'window.png' }]]) {
      const item = { text, persistedContent: JSON.stringify({ text, pastedTextRanges }), files,
        sourcePlugin: { pluginId: 'example' }, chatMessage: { pastedTextRanges } };
      expect(queueItemVisibleText(item)).toBe(body + 'Attached context');
      expect(item.text).toContain('Window details');
    }
  });
  it('preserves and pauses queue only when Stop sees queued rows', () => {
    expect(stopOptionsForProjection({ pendingQueue: [] })).toBeUndefined();
    expect(stopOptionsForProjection({ pendingQueue: [queued('q-1')] })).toEqual({
      keepQueue: true,
      pauseQueue: true,
    });
  });

  it('summarizes queue panel state for normal, paused, stopped, and errored queues', () => {
    const rows = [queued('q-1'), queued('q-2'), queued('q-3'), queued('q-4')];

    expect(buildQueuePanelSummary({
      error: null,
      errorRetryText: null,
      pendingQueue: rows,
      queueAbortPending: false,
      queueExpanded: false,
      queuePaused: false,
    })).toEqual({
      detail: '4 条消息 · 按桌面端顺序发送',
      hiddenCount: 1,
      hint: '可调整顺序、插话、编辑或删除普通队列消息。',
      title: '待发送队列',
      visibleCount: 3,
    });

    expect(buildQueuePanelSummary({
      error: null,
      errorRetryText: null,
      pendingQueue: rows.slice(0, 2),
      queueAbortPending: false,
      queueExpanded: false,
      queuePaused: true,
    })).toMatchObject({
      detail: '2 条消息等待恢复',
      hint: '点“继续”后会按当前顺序继续发送到桌面端。',
      title: '队列已暂停',
    });

    expect(buildQueuePanelSummary({
      error: null,
      errorRetryText: null,
      pendingQueue: [],
      queueAbortPending: true,
      queueExpanded: false,
      queuePaused: false,
    })).toMatchObject({
      detail: '等待桌面端确认停止',
      title: '停止处理中',
      visibleCount: 0,
    });

    expect(buildQueuePanelSummary({
      error: 'send failed',
      errorRetryText: 'retry',
      pendingQueue: rows,
      queueAbortPending: false,
      queueExpanded: true,
      queuePaused: false,
    }, '协作模式手机版第一版为只读安全降级。')).toMatchObject({
      detail: '发送失败 · 可重试',
      hint: '协作模式手机版第一版为只读安全降级。',
      hiddenCount: 0,
      title: '队列需要处理',
      visibleCount: 4,
    });
  });

  it('matches the desktop pending queue insertion-index contract for up/down moves', () => {
    expect(queueMoveTargetIndex(0, 3, 'up')).toBeNull();
    expect(queueMoveTargetIndex(1, 3, 'up')).toBe(0);
    expect(queueMoveTargetIndex(1, 3, 'down')).toBe(3);
    expect(queueMoveTargetIndex(2, 3, 'down')).toBeNull();
    expect(queueMoveTargetIndex(-1, 3, 'up')).toBeNull();
    expect(queueMoveTargetIndex(3, 3, 'down')).toBeNull();
  });

  it('detects Orca queue origins so clients can keep collaboration rows read-only', () => {
    expect(isOrcaQueueItem({ origin: { kind: 'orca', leadSessionId: 'lead-1' } })).toBe(true);
    expect(isOrcaQueueItem({ origin: { kind: 'user' } })).toBe(false);
    expect(isOrcaQueueItem({ origin: undefined })).toBe(false);
  });

  it('builds row action availability from queue order and locks', () => {
    const projection = {
      steeringQueueClientIds: [],
      queueEditLocks: [],
      queueInteractionLocks: [],
    };
    const first = buildQueueRowPresentation({
      item: queued('q-1'),
      originalIndex: 0,
      projection,
      queueLength: 3,
    });
    expect(first).toMatchObject({
      editLocked: false,
      hint: null,
      interactionLocked: false,
      orcaOrigin: false,
      steering: false,
      title: '队列 1',
    });
    expect(first.actions.moveUp).toEqual({
      disabled: true,
      disabledReason: '已经是队列第一条。',
      targetIndex: null,
    });
    expect(first.actions.moveDown).toEqual({
      disabled: false,
      disabledReason: null,
      targetIndex: 2,
    });
    expect(first.actions.steer.disabled).toBe(false);

    const middle = buildQueueRowPresentation({
      item: queued('q-2'),
      originalIndex: 1,
      projection,
      queueLength: 3,
    });
    expect(middle.actions.moveUp.targetIndex).toBe(0);
    expect(middle.actions.moveDown.targetIndex).toBe(3);
  });

  it('offers pause or resume per row only when the host pauses single messages', () => {
    const projection = {
      steeringQueueClientIds: [],
      queueEditLocks: [],
      queueInteractionLocks: [],
      queueHoldPerMessage: true,
    };
    const plain = buildQueueRowPresentation({ item: queued('q-1'), originalIndex: 0, projection, queueLength: 2 });
    expect(plain.held).toBe(false);
    expect(plain.holdAction).toEqual({ kind: 'hold', disabled: false, disabledReason: null });

    const paused = buildQueueRowPresentation({
      item: { ...queued('q-2'), held: true },
      originalIndex: 1,
      projection,
      queueLength: 2,
    });
    expect(paused.held).toBe(true);
    expect(paused.holdAction).toEqual({ kind: 'release', disabled: false, disabledReason: null });
    expect(paused.actions.steer).toEqual({ disabled: true, disabledReason: '这条已暂停，先继续发送再插话。' });
    expect(paused.actions.moveUp.disabled).toBe(false);

    const busy = buildQueueRowPresentation({ busy: true, item: queued('q-1'), originalIndex: 0, projection, queueLength: 2 });
    expect(busy.holdAction).toMatchObject({ kind: 'hold', disabled: true });

    const legacy = buildQueueRowPresentation({
      item: queued('q-1'),
      originalIndex: 0,
      projection: { ...projection, queueHoldPerMessage: undefined },
      queueLength: 2,
    });
    expect(legacy.holdAction).toBeNull();
  });

  it('reads a single release target and rejects malformed ones', () => {
    expect(readQueueHoldReleaseTarget(undefined)).toBeUndefined();
    expect(readQueueHoldReleaseTarget({ expectedClearBoundaryMs: 1 })).toBeUndefined();
    expect(readQueueHoldReleaseTarget({ releaseClientId: 'q-1' })).toEqual({ releaseClientId: 'q-1' });
    expect(readQueueHoldReleaseTarget({ releaseClientId: '' })).toBe('invalid');
    expect(readQueueHoldReleaseTarget({ releaseClientId: 42 })).toBe('invalid');
  });

  it('uses a single base disabled reason for busy and read-only rows', () => {
    const busy = buildQueueRowPresentation({
      busy: true,
      item: queued('q-1'),
      originalIndex: 1,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: [],
        queueInteractionLocks: [],
      },
      queueLength: 3,
    });
    expect(busy.actions.edit).toEqual({
      disabled: true,
      disabledReason: '队列操作同步中，完成后再继续操作。',
    });
    expect(busy.actions.moveUp.disabledReason).toBe('队列操作同步中，完成后再继续操作。');

    const readOnly = buildQueueRowPresentation({
      busy: true,
      item: { ...queued('q-1'), origin: { kind: 'orca' } },
      originalIndex: 1,
      projection: {
        steeringQueueClientIds: ['q-1'],
        queueEditLocks: ['q-1'],
        queueInteractionLocks: ['drag'],
      },
      queueLength: 3,
      readOnlyReason: '协作模式手机版第一版为只读安全降级。',
    });
    expect(readOnly.hint).toBe('协作模式手机版第一版为只读安全降级。');
    expect(readOnly.actions.remove.disabledReason).toBe('协作模式手机版第一版为只读安全降级。');

    const busyOrca = buildQueueRowPresentation({
      busy: true,
      item: { ...queued('q-1'), origin: { kind: 'orca' } },
      originalIndex: 1,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: [],
        queueInteractionLocks: [],
      },
      queueLength: 3,
    });
    expect(busyOrca.actions.edit.disabledReason).toBe('队列操作同步中，完成后再继续操作。');
    expect(busyOrca.actions.remove.disabledReason).toBe('队列操作同步中，完成后再继续操作。');
  });

  it.each(['busy', 'read-only', 'steering', 'interaction'] as const)(
    'keeps cancellation blocked by %s even when the message is edit-locked', (block) => {
      const row = buildQueueRowPresentation({
        busy: block === 'busy',
        readOnlyReason: block === 'read-only' ? 'read-only' : null,
        item: queued('q-1'), originalIndex: 0, queueLength: 2,
        projection: {
          queueEditLocks: ['q-1'],
          steeringQueueClientIds: block === 'steering' ? ['q-1'] : [],
          queueInteractionLocks: block === 'interaction' ? ['drag'] : [],
        },
      });
      expect(row.actions.remove.disabled).toBe(true);
      expect(row.actions.remove.disabledReason).not.toBe('这条队列消息正在编辑中，完成后再操作。');
    },
  );

  it('explains steering, edit-lock, interaction-lock, and Orca row states', () => {
    const steering = buildQueueRowPresentation({
      item: queued('q-1'),
      originalIndex: 0,
      projection: {
        steeringQueueClientIds: ['q-1'],
        queueEditLocks: [],
        queueInteractionLocks: [],
      },
      queueLength: 2,
    });
    expect(steering.title).toBe('插话发送中');
    expect(steering.hint).toBe('插话正在发送到当前 turn，暂时不能编辑或移动。');
    expect(steering.actions.edit.disabledReason).toBe('插话正在发送到当前 turn，等待桌面端回流后再操作。');

    const editLocked = buildQueueRowPresentation({
      item: queued('q-1'),
      originalIndex: 0,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: ['q-1'],
        queueInteractionLocks: [],
      },
      queueLength: 2,
    });
    expect(editLocked.hint).toBe('这条消息正在编辑中，桌面端会暂停自动发送。');
    expect(editLocked.actions.edit.disabled).toBe(true);
    expect(editLocked.actions.steer.disabled).toBe(true);
    expect(editLocked.actions.remove).toEqual({ disabled: false, disabledReason: null });

    const interactionLocked = buildQueueRowPresentation({
      item: queued('q-1'),
      originalIndex: 0,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: [],
        queueInteractionLocks: ['drag'],
      },
      queueLength: 2,
    });
    expect(interactionLocked.hint).toBe('队列正在被排序或其它交互锁定，暂时不能编辑。');
    expect(interactionLocked.actions.steer.disabledReason).toBe('队列正在被其它操作锁定，完成后再操作。');

    const orca = buildQueueRowPresentation({
      item: { ...queued('q-2'), origin: { kind: 'orca', leadSessionId: 'lead-1' } },
      originalIndex: 1,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: [],
        queueInteractionLocks: [],
      },
      queueLength: 2,
    });
    expect(orca.title).toBe('协同队列 2');
    expect(orca.hint).toBeNull();
    expect(orca.actions.steer).toMatchObject({ disabled: false, disabledReason: null });
    expect(orca.actions.edit.disabledReason).toBe('协同消息不支持编辑。');
    expect(orca.actions.remove.disabled).toBe(false);
    expect(orca.actions.moveUp.disabled).toBe(false);
    expect(orca.actions.moveDown).toMatchObject({ disabled: true, disabledReason: '已经是队列最后一条。' });
  });

  it('locks edit and steer (but keeps remove and reorder) for synthetic trigger rows', () => {
    const projection = {
      steeringQueueClientIds: [],
      queueEditLocks: [],
      queueInteractionLocks: [],
    };
    const continueRow = buildQueueRowPresentation({
      item: { ...queued('q-1'), text: CONTINUE_AFTER_ERROR_PROMPT },
      originalIndex: 0,
      projection,
      queueLength: 2,
    });
    expect(continueRow.syntheticKind).toBe('continue');
    expect(continueRow.actions.edit.disabled).toBe(true);
    expect(continueRow.actions.steer.disabled).toBe(true);
    expect(continueRow.actions.edit.disabledReason).toBe('系统指令消息不支持编辑或插话发送。');
    expect(continueRow.actions.remove.disabled).toBe(false);
    expect(continueRow.actions.moveDown.disabled).toBe(false);
    expect(continueRow.hint).toBe('这是系统自动生成的指令，可以取消，但不能编辑或插话发送。');

    const genericRow = buildQueueRowPresentation({
      item: { ...queued('q-2'), text: `${UI_ACTION_TRIGGER_PREFIX} regenerate image` },
      originalIndex: 1,
      projection,
      queueLength: 2,
    });
    expect(genericRow.syntheticKind).toBe('generic');
    expect(genericRow.actions.edit.disabled).toBe(true);

    const normalRow = buildQueueRowPresentation({
      item: { ...queued('q-3'), text: '普通用户消息' },
      originalIndex: 0,
      projection,
      queueLength: 1,
    });
    expect(normalRow.syntheticKind).toBeNull();
    expect(normalRow.actions.edit.disabled).toBe(false);
  });

  it('allows task messages and automation prompts to steer and reorder while keeping plugin and hook prompts locked', () => {
    const projection = {
      steeringQueueClientIds: [],
      queueEditLocks: [],
      queueInteractionLocks: [],
    };
    for (const origin of [
      { kind: 'session', senderSessionId: 'caller', displayText: 'follow-up' },
      { kind: 'scheduler', scheduleId: 's', scheduleName: 'nightly' },
    ]) {
      const item = { ...queued('q-1'), text: 'follow-up', origin };
      expect(isAutoSentQueueItem(item)).toBe(true);
      const row = buildQueueRowPresentation({ item, originalIndex: 0, projection, queueLength: 2 });
      expect(row.actions.edit.disabled).toBe(true);
      expect(row.actions.steer.disabled).toBe(false);
      expect(row.actions.remove.disabled).toBe(false);
      expect(row.actions.moveDown.disabled).toBe(false);
    }
    expect(
      buildQueueRowPresentation({
        item: { ...queued('q-1'), text: 'hook prompt', origin: { kind: 'scheduler', scheduleId: 'hook:conn-1', scheduleName: 'Hook' } },
        originalIndex: 0,
        projection,
        queueLength: 2,
      }).actions.steer.disabled,
    ).toBe(true);
    expect(
      buildQueueRowPresentation({
        item: { ...queued('q-1'), text: 'silent prompt', origin: { kind: 'scheduler', scheduleId: 's', scheduleName: 'Script' }, steerBlocked: true },
        originalIndex: 0,
        projection,
        queueLength: 2,
      }).actions.steer.disabled,
    ).toBe(true);
    expect(isStoredRowSteerBlocked({ silent: true })).toBe(true);
    expect(isStoredRowSteerBlocked({ feishuCardReply: { cardId: 'c' } })).toBe(true);
    expect(isStoredRowSteerBlocked({ feishuGuestScope: 'mutating' })).toBe(true);
    expect(isStoredRowSteerBlocked({ peerInbox: { messageId: 'm' } })).toBe(true);
    expect(isStoredRowSteerBlocked({ channelGuestInput: true })).toBe(true);
    expect(isStoredRowSteerBlocked({})).toBe(false);
    const pluginItem = { ...queued('q-2'), text: 'run', sourcePlugin: { pluginId: 'ghost-github', name: 'GitHub' } };
    expect(isAutoSentQueueItem(pluginItem)).toBe(true);
    const pluginRow = buildQueueRowPresentation({ item: pluginItem, originalIndex: 0, projection, queueLength: 1 });
    expect(pluginRow.actions.edit.disabled).toBe(true);
    expect(pluginRow.actions.steer.disabled).toBe(true);
    expect(pluginRow.actions.remove.disabled).toBe(false);
    expect(isAutoSentQueueItem({ sourcePlugin: { name: 'no id' } })).toBe(false);
    expect(isAutoSentQueueItem({ origin: { kind: 'orca', senderLabel: 'Lead' } })).toBe(false);
    expect(isAutoSentQueueItem({})).toBe(false);
  });

  it('disables only steer when projection.steerUnsupported is true', () => {
    const row = buildQueueRowPresentation({
      item: { ...queued('q-1'), text: '普通消息' },
      originalIndex: 0,
      queueLength: 2,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: [],
        queueInteractionLocks: [],
        steerUnsupported: true,
      },
    });
    expect(row.actions.steer.disabled).toBe(true);
    expect(row.actions.steer.disabledReason).toContain('不支持插话');
    expect(row.actions.edit.disabled).toBe(false);
    expect(row.actions.moveDown.disabled).toBe(false);
    expect(row.actions.remove.disabled).toBe(false);
  });

  it('treats execution-pause as paused without locking queue row removal/edit/reorder', () => {
    expect(isExecutionPausedLocks([EXECUTION_PAUSE_LOCK_ID])).toBe(true);
    expect(hasBlockingQueueInteractionLock([EXECUTION_PAUSE_LOCK_ID])).toBe(false);
    expect(hasBlockingQueueInteractionLock([EXECUTION_PAUSE_LOCK_ID, 'profile-coexistence'])).toBe(true);
    expect(isQueueEffectivelyPaused({ queuePaused: false, queueInteractionLocks: [EXECUTION_PAUSE_LOCK_ID] })).toBe(true);
    expect(isQueueEffectivelyPaused({ queuePaused: false, queueInteractionLocks: ['session-rewind'] })).toBe(false);

    expect(buildQueuePanelSummary({
      error: null,
      errorRetryText: null,
      pendingQueue: [queued('q-1')],
      queueAbortPending: false,
      queueExpanded: false,
      queuePaused: false,
      queueInteractionLocks: [EXECUTION_PAUSE_LOCK_ID],
    })).toMatchObject({
      detail: '1 条消息等待恢复',
      title: '队列已暂停',
    });

    const pausedNormal = buildQueueRowPresentation({
      item: { ...queued('q-1'), text: '普通消息' },
      originalIndex: 0,
      queueLength: 2,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: [],
        queueInteractionLocks: [EXECUTION_PAUSE_LOCK_ID],
      },
    });
    expect(pausedNormal.interactionLocked).toBe(false);
    expect(pausedNormal.actions.steer.disabled).toBe(true);
    expect(pausedNormal.actions.edit.disabled).toBe(false);
    expect(pausedNormal.actions.moveDown.disabled).toBe(false);
    expect(pausedNormal.actions.remove.disabled).toBe(false);

    const pausedSynthetic = buildQueueRowPresentation({
      item: { ...queued('q-2'), text: CONTINUE_AFTER_ERROR_PROMPT },
      originalIndex: 0,
      queueLength: 1,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: [],
        queueInteractionLocks: [EXECUTION_PAUSE_LOCK_ID],
      },
    });
    expect(pausedSynthetic.interactionLocked).toBe(false);
    expect(pausedSynthetic.actions.remove.disabled).toBe(false);
    expect(pausedSynthetic.actions.edit.disabled).toBe(true);
    expect(pausedSynthetic.actions.steer.disabled).toBe(true);

    const coexistingLock = buildQueueRowPresentation({
      item: { ...queued('q-3'), text: '普通消息' },
      originalIndex: 0,
      queueLength: 2,
      projection: {
        steeringQueueClientIds: [],
        queueEditLocks: [],
        queueInteractionLocks: [EXECUTION_PAUSE_LOCK_ID, 'profile-coexistence'],
      },
    });
    expect(coexistingLock.interactionLocked).toBe(true);
    expect(coexistingLock.actions.remove.disabled).toBe(true);
    expect(coexistingLock.actions.edit.disabled).toBe(true);
    expect(coexistingLock.actions.moveDown.disabled).toBe(true);
    expect(coexistingLock.actions.steer.disabled).toBe(true);
  });
});

describe('queueItemVisibleText', () => {
  it('shows the persisted body for session and scheduler items', () => {
    expect(queueItemVisibleText({
      text: '[来自 Cindy 的补充]\n\nplease review',
      persistedContent: 'please review',
      origin: { kind: 'session', senderSessionId: 'bot-task' },
    })).toBe('please review');
    expect(queueItemVisibleText({
      text: 'heartbeat prompt\n[silent-run protocol]',
      persistedContent: 'heartbeat prompt',
      origin: { kind: 'scheduler', scheduleId: 's' },
    })).toBe('heartbeat prompt');
  });

  it('strips only the trailing scheduled run context while preserving check output and webhook metadata', () => {
    const body = 'Check PR\n\nPre-run output:\nCI failed on job 1\n\n[Webhook trigger]\n{"pr":42}';
    const wrapped = `${body}${SCHEDULED_RUN_CONTEXT_MARKER}schedule: 「CI」(schedule_id: s1)\nfiredAtEpochMs: 1700000000000\n\n---\n[Silent scheduled run]\nCall schedule_notify_current_run.`;
    expect(stripScheduledRunContext(wrapped)).toBe(body);
    expect(stripScheduledRunContext('plain script prompt')).toBeNull();
    expect(stripScheduledRunContext(`mentions${SCHEDULED_RUN_CONTEXT_MARKER}without timestamp`)).toBeNull();
    expect(stripScheduledRunContext(`${SCHEDULED_RUN_CONTEXT_MARKER}firedAtEpochMs: 1700000000000`)).toBeNull();
  });

  it.each([
    ['the readable copy saved by the Host', '> Install?\n\nYes'],
    ['the envelope saved by a client', JSON.stringify({ text: '> Install?\n\nYes', images: [], files: [] })],
    ['a copy saved in the model format', undefined],
  ])('shows a question answer from %s', (_case, persistedContent) => {
    expect(queueItemVisibleText({
      clientId: 'question-reply:answered:q1:digest',
      text: '<send_user_message_question_reply>\n[{"questionItemId":"q1","question":"Install?","answer":"Yes"}]\n</send_user_message_question_reply>',
      ...(persistedContent ? { persistedContent } : {}),
    })).toBe('> Install?\n\nYes');
  });

  it('keeps an intentionally empty persisted body instead of exposing agent instructions', () => {
    expect(queueItemVisibleText({
      text: '[silent-run protocol] internal agent instructions',
      persistedContent: '',
      origin: { kind: 'session', senderSessionId: 'bot-task' },
    })).toBe('');
  });

  it('unwraps the host attachment envelope only when files are attached', () => {
    const origin = { kind: 'session', senderSessionId: 'caller' };
    expect(queueItemVisibleText({
      text: 'see attached',
      persistedContent: JSON.stringify({ text: 'see attached', images: [], files: [{ name: 'a.txt' }] }),
      files: [{ name: 'a.txt' }],
      origin,
    })).toBe('see attached');
    expect(queueItemVisibleText({ text: '{"text":"x"}', persistedContent: '{"text":"x"}', origin })).toBe('{"text":"x"}');
  });

  it('unwraps queued plugin ghostAgent envelopes without leaking metadata JSON', () => {
    const sourcePlugin = { pluginId: 'example-plugin', name: 'Example Plugin' };
    const ghostEnvelope = JSON.stringify({
      text: 'Approve plan and proceed',
      ghostAgent: {
        schemaVersion: 1,
        ghostId: 'example-plugin',
        ghostVersion: '1.0.0',
        mode: 'continue',
        trigger: 'user-action',
        promptTemplate: '{{user_message}}',
        userMessage: 'Approve plan and proceed',
        eventJson: '{"action":"approve"}',
      },
    });
    expect(queueItemVisibleText({
      text: 'Approve plan and proceed',
      persistedContent: ghostEnvelope,
      sourcePlugin,
    })).toBe('Approve plan and proceed');
    expect(queueItemVisibleText({
      text: 'edited text',
      persistedContent: JSON.stringify({ text: 'edited text', images: [], files: [], slashCommandRanges: [] }),
      files: [],
      sourcePlugin,
    })).toBe('edited text');
    expect(queueItemVisibleText({
      text: '{"text":"literal JSON"}',
      persistedContent: '{"text":"literal JSON"}',
      sourcePlugin,
    })).toBe('{"text":"literal JSON"}');
    expect(queueItemVisibleText({
      text: ghostEnvelope,
      persistedContent: ghostEnvelope,
      origin: { kind: 'session', senderSessionId: 'caller' },
    })).toBe(ghostEnvelope);
    expect(queueItemVisibleText({
      text: '{"text":',
      persistedContent: '{"text":',
      sourcePlugin,
    })).toBe('{"text":');
  });

  it('keeps the agent text for composer and Orca items', () => {
    expect(queueItemVisibleText({ text: 'hello', persistedContent: 'other' })).toBe('hello');
    expect(queueItemVisibleText({ text: 'wire', persistedContent: '{}', origin: { kind: 'orca', senderLabel: 'Lead' } })).toBe('wire');
  });
});

describe('hidden pending queue items and reorder index mapping', () => {
  it('marks remote-exec background wakeups and answered card replies as hidden', () => {
    expect(isHiddenPendingQueueClientId(`${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}batch-1`)).toBe(true);
    expect(isHiddenPendingQueueClientId('question-reply:answered:req-1')).toBe(true);
    expect(isHiddenPendingQueueClientId('question-reply:req-1')).toBe(false);
    expect(isHiddenPendingQueueClientId('user-msg-1')).toBe(false);
    expect(isHiddenPendingQueueClientId(null)).toBe(false);
  });

  it('maps visible insertion indices back to the full queue across hidden entries and preserves move semantics', () => {
    const h1 = queued(`${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}1`);
    const h2 = queued('question-reply:answered:req-1');
    const h3 = queued(`${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}2`);
    const a = queued('a');
    const b = queued('b');
    const c = queued('c');

    expect(mapVisibleQueueTargetIndex([h1, a, b], [a, b], -1)).toBe(0);
    expect(mapVisibleQueueTargetIndex([], [], 0)).toBe(0);
    expect(mapVisibleQueueTargetIndex([h1], [], 0)).toBe(1);
    expect(mapVisibleQueueTargetIndex([h1, a, b], [a, b], 0)).toBe(1);
    expect(mapVisibleQueueTargetIndex([h1, a, b], [a, b], 2)).toBe(3);
    expect(mapVisibleQueueTargetIndex([a, b, h3], [a, b], 2)).toBe(2);

    const applyVisibleMoveRaw = (full: { clientId: string }[], id: string, visibleTarget: number) => {
      const visible = full.filter((item) => !isHiddenPendingQueueClientId(item.clientId));
      const rawTarget = mapVisibleQueueTargetIndex(full, visible, visibleTarget);
      const from = full.findIndex((item) => item.clientId === id);
      const next = full.filter((item) => item.clientId !== id);
      next.splice(rawTarget > from ? rawTarget - 1 : rawTarget, 0, full[from]);
      return next.map((item) => item.clientId);
    };
    const applyVisibleMove = (full: { clientId: string }[], id: string, visibleTarget: number) =>
      applyVisibleMoveRaw(full, id, visibleTarget).filter((id) => !isHiddenPendingQueueClientId(id));
    const full = [h1, a, h2, b, h3, c];
    expect(applyVisibleMove(full, 'a', 2)).toEqual(['b', 'a', 'c']);
    expect(applyVisibleMove(full, 'a', 3)).toEqual(['b', 'c', 'a']);
    expect(applyVisibleMove(full, 'b', 0)).toEqual(['b', 'a', 'c']);
    expect(applyVisibleMove(full, 'b', 3)).toEqual(['a', 'c', 'b']);
    expect(applyVisibleMove(full, 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(applyVisibleMove(full, 'c', 1)).toEqual(['a', 'c', 'b']);
    expect(applyVisibleMoveRaw([a, b, h3], 'a', 2)).toEqual(['b', 'a', h3.clientId]);
  });

  it('names the row a move jumps over so the host can place it against its current queue', () => {
    const full = ['a', 'b', 'c', 'd'].map(queued);

    expect(queueMoveAnchor(full, 'c', 1)).toEqual({ beforeClientId: 'b' });
    expect(queueMoveAnchor(full, 'c', -3)).toEqual({ beforeClientId: 'a' });
    expect(queueMoveAnchor(full, 'a', 2)).toEqual({ afterClientId: 'b' });
    expect(queueMoveAnchor(full, 'a', 99)).toEqual({ afterClientId: 'd' });
    expect(queueMoveAnchor(full, 'b', 1)).toBeUndefined();
    expect(queueMoveAnchor(full, 'b', 2)).toBeUndefined();
    expect(queueMoveAnchor(full, 'gone', 0)).toBeUndefined();
    expect(queueMoveAnchor(full, 'a', Number.NaN)).toBeUndefined();
    expect(queueMoveAnchor(['legacy item', 'b'].map(queued), 'b', 0)).toBeUndefined();
    expect(queueMoveAnchor(['a', 'x'.repeat(257)].map(queued), 'a', 2)).toBeUndefined();
  });

  it('reads a move anchor from options and flags malformed ones', () => {
    expect(readQueueMoveAnchor(undefined)).toBeUndefined();
    expect(readQueueMoveAnchor({ expectedClearBoundaryMs: 1 })).toBeUndefined();
    expect(readQueueMoveAnchor({ beforeClientId: 'b', expectedClearBoundaryMs: 1 })).toEqual({ beforeClientId: 'b' });
    expect(readQueueMoveAnchor({ afterClientId: 'b' })).toEqual({ afterClientId: 'b' });
    expect(readQueueMoveAnchor({ beforeClientId: 'a', afterClientId: 'b' })).toBe('invalid');
    expect(readQueueMoveAnchor({ beforeClientId: '' })).toBe('invalid');
    expect(readQueueMoveAnchor({ beforeClientId: ' b' })).toBe('invalid');
    expect(readQueueMoveAnchor({ beforeClientId: 'x'.repeat(257) })).toBe('invalid');
    expect(readQueueMoveAnchor(Object.create({ beforeClientId: 'b' }))).toBeUndefined();
    expect(readQueueMoveAnchor({ beforeClientId: undefined })).toBeUndefined();
    expect(readQueueMoveAnchor({ afterClientId: 3 })).toBe('invalid');
  });

  it('recognises the host rejection for a vanished move anchor through Device Link error text', () => {
    expect(isQueueMoveAnchorStaleError(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: b is no longer queued'))).toBe(true);
    expect(isQueueMoveAnchorStaleError('[PRECONDITION_FAILED] REMOTE_OPTIMISTIC_INPUT_CLEARED')).toBe(false);
    expect(isQueueMoveAnchorStaleError(null)).toBe(false);
  });

  it('excludes hidden entries from buildQueuePanelSummary counts', () => {
    const summary = buildQueuePanelSummary({
      error: null,
      errorRetryText: null,
      pendingQueue: [
        queued(`${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}1`),
        queued('a'),
        queued('question-reply:answered:req-1'),
      ],
      queueAbortPending: false,
      queueExpanded: false,
      queuePaused: false,
    });
    expect(summary.visibleCount).toBe(1);
    expect(summary.hiddenCount).toBe(0);
    expect(summary.detail).toContain('1 条消息');
  });
});
