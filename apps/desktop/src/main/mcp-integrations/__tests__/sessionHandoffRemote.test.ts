import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DL_SESSION_HANDOFF_CHANNEL,
  DeviceLinkError,
  REMOTE_INVOKE_ALLOWLIST,
  resolveRemoteInvokeTimeoutMs,
  type InvokeResultPayload,
} from '@cindy/device-link';
import { creationOperation } from '../../../shared/remoteSessionCreation.js';
import { createRemoteSessionHandoff } from '../sessionHandoffRemote.js';
import { releaseRemoteTaskActionReceipt, validateRemoteTaskActionReceipt } from '../../maker-ipc/remoteTaskActionReceipt.js';
import { captureAgentRequest } from '../../maker-ipc/forwardedRequest.js';
import { matchesForwardedRequest } from '../../../shared/forwardedRequest.js';

const issued: string[] = [];
afterEach(() => { issued.splice(0).forEach(releaseRemoteTaskActionReceipt); });

const accepted = {
  ok: true,
  agentKind: 'codex',
  wakeKind: 'queued',
  targetTitle: 'remote',
  targetLastUserSendAt: null,
};
function setup(outcome: unknown = { ok: true, result: accepted }) {
  const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
    if ((args[0] as { action?: string }).action === 'task-action-capability') return { ok: true, result: { taskActionVersion: 1 } };
    issued.push((args[0] as { taskActionReceipt: string }).taskActionReceipt);
    if (outcome instanceof Error) throw outcome;
    return outcome as InvokeResultPayload;
  });
  const send = createRemoteSessionHandoff({ invoke, captureAccess: () => () => {} });
  return {
    invoke,
    send: () =>
      send(
        { deviceId: 'mbp', sessionId: 's9' },
        { message: 'hi', sender: async () => ({ sessionId: 'me', title: 'T' }) },
      ),
  };
}

describe('cross-device send_to_session sender', () => {
  // Unit regression: a failed read-only capability probe cannot have created a task,
  // whether returned or thrown. The same IPC error after create stays uncertain.
  it.each(['probe-return', 'probe-throw', 'create-return'] as const)(
    'classifies creation failure at the actual send phase (%s)', async phase => {
      const failure = { ok: false as const, error: { code: 'IPC_ERROR' as const, message: 'Error: [PRECONDITION_FAILED] Task visibility is not ready' } };
      const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
        if ((args[0] as { action?: string }).action === 'task-action-capability') {
          if (phase === 'probe-throw') throw new Error(failure.error.message);
          return phase === 'probe-return' ? failure : { ok: true, result: { taskActionVersion: 1, ordinaryCreateVersion: 1 } };
        }
        issued.push((args[0] as { taskActionReceipt: string }).taskActionReceipt);
        return failure;
      });
      const send = createRemoteSessionHandoff({ invoke, captureAccess: () => () => {} });
      expect(await send({ deviceId: 'mbp', sessionId: 'new-id' }, {
        message: 'hi', sender: async () => ({ sessionId: 'me' }), create: async () => ({ permissionMode: 'ask' }),
      })).toMatchObject({ ok: false, errorCode: phase === 'create-return' ? 'DELIVERY_UNKNOWN' : 'REMOTE_UNAVAILABLE' });
      expect(invoke).toHaveBeenCalledTimes(phase === 'create-return' ? 2 : 1);
      if (phase !== 'create-return') expect(invoke.mock.calls[0]![2][0]).toEqual({ action: 'task-action-capability', sessionId: 'new-id' });
    },
  );

  // Unit regression: the destination can explicitly reject a budget model before
  // persistence. Preserve its remedy and release the unused authorization receipt.
  it('preserves an explicit budget-model creation rejection', async () => {
    const rejection = { ok: false as const, errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE', message: 'Connect Cindy AI to use this model' };
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability')
        return { ok: true, result: { taskActionVersion: 1, ordinaryCreateVersion: 1 } };
      issued.push((args[0] as { taskActionReceipt: string }).taskActionReceipt);
      return { ok: true, result: rejection };
    });
    const send = createRemoteSessionHandoff({ invoke, captureAccess: () => () => {} });
    const create = { permissionMode: 'ask' as const, model: 'codex/test-budget-model' };
    expect(await send({ deviceId: 'mbp', sessionId: 'new-id' }, {
      message: 'hi', sender: async () => ({ sessionId: 'me' }), create: async () => create,
    })).toEqual(rejection);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await validateRemoteTaskActionReceipt('mbp', { receiptId: issued.at(-1)!, sessionId: 'me', targetSessionId: 'new-id',
      message: 'hi', operation: creationOperation(create) })).toBe(false);
  });

  // Unit/protocol: creation must negotiate before mutation, bind all options to its
  // receipt and preserve the receipt until the queued first message is consumed.
  it.each([
    ['older host', false, undefined, false, 'Fix login'],
    ['current host', true, undefined, false, undefined],
    ['explicit title on an older host', false, 'Ticket 42', false, 'Ticket 42'],
    ['explicit title on a current host', true, 'Ticket 42', false, 'Ticket 42'],
    ['plugin on an older host', false, undefined, true, undefined],
  ] as const)('negotiates ordinary creation and binds its exact title without retrying (%s)', async (_case, autoTitle, title, plugin, expectedTitle) => {
    const create = { permissionMode: 'ask' as const, projectDir: '/remote/project', model: 'selected', ...(title ? { title } : {}) };
    const expectedCreate = { ...create, ...(expectedTitle ? { title: expectedTitle } : {}) };
    const message = 'Fix\n  login';
    const sender = plugin ? { kind: 'plugin' as const, pluginId: 'dashboard' } : { sessionId: 'me' };
    let supported = false;
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      const wire = args[0] as { action?: string; taskActionReceipt: string; create?: unknown };
      if (wire.action === 'task-action-capability') return { ok: true, result: {
        taskActionVersion: 1, ordinaryCreateVersion: supported ? 1 : undefined, pluginCaller: 1,
        ...(autoTitle ? { ordinaryCreateAutoTitle: 1 } : {}),
      } };
      issued.push(wire.taskActionReceipt);
      expect(wire.action).toBe('create');
      expect(wire.create).toEqual(expectedCreate);
      return { ok: true, result: { ...accepted, wakeKind: 'created', targetSessionId: 'new-id', model: 'selected', workingDir: '/remote/project' } };
    });
    const send = createRemoteSessionHandoff({ invoke, captureAccess: () => () => {} });
    const run = () => send({ deviceId: 'mbp', sessionId: 'new-id' }, {
      message, sender: async () => sender, create: async () => create,
    });
    expect(await run()).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(invoke).toHaveBeenCalledOnce();
    supported = true;
    expect(await run()).toMatchObject({ ok: true, wakeKind: 'created', model: 'selected' });
    expect(invoke).toHaveBeenCalledTimes(3);
    const receipt = { receiptId: issued.at(-1)!, ...(plugin ? { pluginId: 'dashboard' } : { sessionId: 'me' }), targetSessionId: 'new-id', message };
    expect(await validateRemoteTaskActionReceipt('mbp', { ...receipt, operation: creationOperation(expectedCreate) })).toBe(true);
    expect(await validateRemoteTaskActionReceipt('mbp', receipt)).toBe(false);
    expect(await validateRemoteTaskActionReceipt('mbp', { ...receipt, operation: creationOperation({ ...expectedCreate, permissionMode: 'bypassPermissions' }) })).toBe(false);
    expect(await validateRemoteTaskActionReceipt('mbp', { ...receipt, operation: creationOperation({ ...expectedCreate, title: 'Changed' }) })).toBe(false);
  });

  // 2026-11-27: plugin-engine remote creation negotiates ordinaryCreatePluginEngine before mutating,
  // and remote jump/create accepts agentKind="acp" replies without degrading to DELIVERY_UNKNOWN.
  it('negotiates plugin-engine creation capability and accepts acp handoff replies', async () => {
    const create = {
      permissionMode: 'ask' as const,
      agentKind: 'acp' as const,
      providerId: 'acp-plugin:antigravity:antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh' as const,
    };
    let supportsPlugin = false;
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      const wire = args[0] as { action?: string; taskActionReceipt: string };
      if (wire.action === 'task-action-capability') {
        return {
          ok: true,
          result: {
            taskActionVersion: 1,
            ordinaryCreateVersion: 1,
            ...(supportsPlugin ? { ordinaryCreatePluginEngine: 1 } : {}),
          },
        };
      }
      issued.push(wire.taskActionReceipt);
      return {
        ok: true,
        result: {
          ok: true,
          agentKind: 'acp',
          wakeKind: wire.action === 'create' ? 'created' : 'queued',
          targetSessionId: 'new-acp-id',
          model: 'gemini-4-neon',
          providerId: create.providerId,
          effort: 'xhigh',
          fastMode: false,
          workingDir: '/remote/project',
          targetTitle: 'Neon task',
          targetLastUserSendAt: null,
        },
      };
    });
    const send = createRemoteSessionHandoff({ invoke, captureAccess: () => () => {} });
    // Old peer without ordinaryCreatePluginEngine fails before sending any creation request.
    expect(await send({ deviceId: 'mbp', sessionId: 'new-acp-id' }, {
      message: 'Fix bug', sender: async () => ({ sessionId: 'me' }), create: async () => create,
    })).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(invoke).toHaveBeenCalledOnce();

    supportsPlugin = true;
    expect(await send({ deviceId: 'mbp', sessionId: 'new-acp-id' }, {
      message: 'Fix bug', sender: async () => ({ sessionId: 'me' }), create: async () => create,
    })).toMatchObject({
      ok: true, wakeKind: 'created', agentKind: 'acp', providerId: create.providerId, model: 'gemini-4-neon', effort: 'xhigh',
    });

    // Jump to an existing remote acp task also succeeds cleanly.
    expect(await send({ deviceId: 'mbp', sessionId: 'existing-acp' }, {
      message: 'Follow up', sender: async () => ({ sessionId: 'me' }),
    })).toMatchObject({ ok: true, wakeKind: 'queued', agentKind: 'acp' });
  });

  // Unit/protocol (2026-11-28): `create.baseRef` is a new key in a strict schema. A destination
  // without `ordinaryCreateBaseRef` must be refused before anything is sent, never left to cut
  // the worktree from its default branch. The receipt carries the base and provider computer
  // that took effect; a destination that reports no provider stays unknown instead of "local".
  // No earlier case sends a base or reads these fields. Minimal input: one create per capability.
  it.each([
    ['older destination', false],
    ['current destination', true],
  ] as const)('sends a worktree base only to a destination that understands it (%s)', async (_case, supported) => {
    const create = { permissionMode: 'ask' as const, useWorktree: true, baseRef: 'origin/release/2.x' };
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      const wire = args[0] as { action?: string; taskActionReceipt: string; create?: unknown };
      if (wire.action === 'task-action-capability') return { ok: true, result: {
        taskActionVersion: 1, ordinaryCreateVersion: 1, ordinaryCreateAutoTitle: 1,
        ...(supported ? { ordinaryCreateBaseRef: 1 } : {}),
      } };
      issued.push(wire.taskActionReceipt);
      expect(wire.create).toEqual(create);
      return { ok: true, result: { ...accepted, wakeKind: 'created', targetSessionId: 'new-id', model: 'selected',
        workingDir: '/remote/repo/.cindy-worktrees/task', worktreePath: '/remote/repo/.cindy-worktrees/task',
        worktreeBaseRef: 'refs/remotes/origin/release/2.x', worktreeBaseStaleReason: 'fetch-failed', agentDeviceId: null } };
    });
    const send = createRemoteSessionHandoff({ invoke, captureAccess: () => () => {} });
    const result = await send({ deviceId: 'mbp', sessionId: 'new-id' }, {
      message: 'Fix login', sender: async () => ({ sessionId: 'me' }), create: async () => create,
    });
    if (!supported) {
      expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
      expect(invoke).toHaveBeenCalledOnce();
      return;
    }
    expect(result).toMatchObject({ ok: true, wakeKind: 'created', worktreeBaseRef: 'refs/remotes/origin/release/2.x',
      worktreeBaseStaleReason: 'fetch-failed', agentDeviceId: null });
    // The base is part of the operation the destination rechecks against this computer.
    const receipt = { receiptId: issued.at(-1)!, sessionId: 'me', targetSessionId: 'new-id', message: 'Fix login' };
    expect(await validateRemoteTaskActionReceipt('mbp', { ...receipt, operation: creationOperation(create) })).toBe(true);
    expect(await validateRemoteTaskActionReceipt('mbp', { ...receipt, operation: creationOperation({ ...create, baseRef: 'main' }) })).toBe(false);
  });

  it('leaves the provider computer unknown when an older destination does not report it', async () => {
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      const wire = args[0] as { action?: string; taskActionReceipt: string };
      if (wire.action === 'task-action-capability') return { ok: true, result: {
        taskActionVersion: 1, ordinaryCreateVersion: 1, ordinaryCreateAutoTitle: 1 } };
      issued.push(wire.taskActionReceipt);
      return { ok: true, result: { ...accepted, wakeKind: 'created', targetSessionId: 'new-id', model: 'selected',
        workingDir: '/remote/project' } };
    });
    const result = await createRemoteSessionHandoff({ invoke, captureAccess: () => () => {} })(
      { deviceId: 'mbp', sessionId: 'new-id' },
      { message: 'Fix login', sender: async () => ({ sessionId: 'me' }), create: async () => ({ permissionMode: 'ask' as const }) });
    expect(result).toMatchObject({ ok: true, wakeKind: 'created' });
    expect(result).not.toHaveProperty('agentDeviceId');
    expect(result).not.toHaveProperty('worktreeBaseRef');
  });

  // 2026-11-05: a newer receiver takes the agent's own text with a checked hand-off; an older one
  // still verifies the quoted envelope, so it keeps receiving exactly what it received before.
  // Unit: real capture and sender against both capability answers.
  it.each([
    [{ taskActionVersion: 1, plainRequestBody: 1 }, 'plain'],
    [{ taskActionVersion: 1 }, 'legacy'],
  ] as const)('chooses the body the receiver can verify (%j)', async (capability, expected) => {
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability') return { ok: true, result: capability };
      issued.push((args[0] as { taskActionReceipt: string }).taskActionReceipt);
      return { ok: true, result: accepted };
    });
    const captureRequest = (sessionId: string, message: string, target?: { sessionId?: string }) => captureAgentRequest(sessionId, message,
      { clientId: 'owner-input', authoredText: '修好就合进去' }, async () => [], true, true, target?.sessionId);
    const send = createRemoteSessionHandoff({ invoke, captureAccess: () => () => {}, captureRequest });
    expect(await send({ deviceId: 'mbp', sessionId: 's9' },
      { message: 'Fix #12 and merge it.', sender: async () => ({ sessionId: 'me', title: 'T' }) })).toEqual(accepted);
    const wire = invoke.mock.calls.at(-1)![2][0] as { message: string; requestSource: Parameters<typeof matchesForwardedRequest>[0] };
    expect(matchesForwardedRequest(wire.requestSource, wire.message)).toBe(true);
    if (expected === 'plain') {
      expect(wire.message).toBe('Fix #12 and merge it.');
      expect(wire.requestSource).toEqual({ sessionId: 'me', clientId: 'owner-input', plainBody: true, delegatedText: 'Fix #12 and merge it.' });
    } else {
      expect(wire.message).toContain('修好就合进去');
      expect(wire.requestSource).toEqual({ userText: '修好就合进去', sessionId: 'me', clientId: 'owner-input', ownerVerified: true });
    }
  });

  // #6399, unit: the existing result-code matrix did not inspect receipt lifetime.
  // Known-unsent attempts must not exhaust the 256 live delivery slots; unknown
  // attempts and accepted queued messages must remain verifiable by the receiver.
  it.each([
    [Object.assign(new DeviceLinkError('DEVICE_OFFLINE', ''), { inFlight: false }), false],
    [new Error('[DEVICE_LINK_CONTROL_DISABLED] off'), false],
    [{ ok: false, error: { code: 'DEVICE_OFFLINE', message: '' } }, false],
    [{ ok: true, result: { ok: false, errorCode: 'ARCHIVED' } }, false],
    [Object.assign(new DeviceLinkError('NOT_CONNECTED', ''), { inFlight: true }), true],
    [Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', ''), { inFlight: true }), true],
    [new DeviceLinkError('INVOKE_TIMEOUT', ''), true],
    [{ ok: false, error: { code: 'BACKPRESSURE', message: 'receipt query overloaded' } }, true],
    [new Error('unknown transport failure'), true],
    [{ ok: true, result: accepted }, true],
    [{ ok: true, result: { ...accepted, wakeKind: 'future-mode' } }, true],
    [{ ok: true, result: { ...accepted, wakeKind: 'resumed' } }, false],
  ])('retains a receipt only while delivery may need it (%#)', async (outcome, retained) => {
    await setup(outcome).send();
    expect(await validateRemoteTaskActionReceipt('mbp', {
      receiptId: issued.at(-1)!, sessionId: 'me', targetSessionId: 's9', message: 'hi',
    })).toBe(retained);
  });

  it('keeps sending after more than 256 proven pre-send failures', async () => {
    const s = setup(Object.assign(new DeviceLinkError('DEVICE_OFFLINE', ''), { inFlight: false }));
    for (let attempt = 0; attempt < 260; attempt++) {
      expect(await s.send()).toMatchObject({ ok: false, errorCode: 'REMOTE_DEVICE_OFFLINE' });
    }
    expect(s.invoke).toHaveBeenCalledTimes(520);
  });

  it('sends one request on the same-account handoff channel and returns the remote acceptance', async () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(DL_SESSION_HANDOFF_CHANNEL)).toBe(true);
    // 慢恢复的任务不能被默认 30s 误报成结果未知。
    expect(resolveRemoteInvokeTimeoutMs(DL_SESSION_HANDOFF_CHANNEL)).toBe(65_000);
    const s = setup();
    expect(await s.send()).toEqual(accepted);
    expect(s.invoke).toHaveBeenCalledTimes(2);
    expect(s.invoke).toHaveBeenCalledWith(
      'mbp',
      DL_SESSION_HANDOFF_CHANNEL,
      [{ sessionId: 's9', message: 'hi', sender: { sessionId: 'me', title: 'T' }, taskActionReceipt: expect.any(String) }],
      { preSend: expect.any(Function) },
    );
  });

  it('says an older computer does not support it instead of failing silently', async () => {
    for (const outcome of [
      { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'no' } },
      new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'no'),
    ]) {
      const result = await setup(outcome).send();
      expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
      expect(result.ok === false && result.message).toContain('没有发出');
    }
  });

  it('reports a task that moved away as not delivered, with where it continues', async () => {
    const moved = setup({ ok: true, result: {
      ok: false, errorCode: 'TASK_MOVED', message: 'TASK_MOVED: continues on "Studio"',
      movedTo: { deviceId: 'studio', sessionId: 'continued', deviceName: 'Studio' },
    } });
    // Not "may have been delivered": the old copy took nothing, so the sender may send again.
    expect(await moved.send()).toEqual({
      ok: false, errorCode: 'TASK_MOVED', message: 'TASK_MOVED: continues on "Studio"',
      movedTo: { deviceId: 'studio', sessionId: 'continued', deviceName: 'Studio' },
    });
    const malformed = setup({ ok: true, result: {
      ok: false, errorCode: 'TASK_MOVED', message: 'moved', movedTo: { deviceId: 'a::b', sessionId: 'x' },
    } });
    expect(await malformed.send()).toEqual({ ok: false, errorCode: 'TASK_MOVED', message: 'moved' });
    const moving = setup({ ok: true, result: { ok: false, errorCode: 'TASK_MOVING', message: 'TASK_MOVING: try again' } });
    expect(await moving.send()).toEqual({ ok: false, errorCode: 'TASK_MOVING', message: 'TASK_MOVING: try again' });
  });

  it('separates not-sent failures from an unknown delivery', async () => {
    const cases: Array<[unknown, string]> = [
      [new DeviceLinkError('DEVICE_OFFLINE', ''), 'REMOTE_DEVICE_OFFLINE'],
      [new DeviceLinkError('REMOTE_DISABLED', ''), 'REMOTE_DISABLED'],
      [new Error('[DEVICE_LINK_CONTROL_DISABLED] off'), 'REMOTE_DISABLED'],
      [new DeviceLinkError('LINK_NOT_OPEN', ''), 'REMOTE_UNAVAILABLE'],
      [
        {
          ok: false,
          // 隧道层的 NOT_FOUND 也可能来自 handler 完成后的复核：无法证明没投递。
          error: { code: 'IPC_ERROR', message: 'Error: [NOT_FOUND] Session does not exist' },
        },
        'DELIVERY_UNKNOWN',
      ],
      // 目标任务不存在由 handler 以数据返回，是确定结果。
      [{ ok: true, result: { ok: false, errorCode: 'NOT_FOUND', message: 'gone' } }, 'NOT_FOUND'],
      [{ ok: true, result: { ok: false, errorCode: 'ARCHIVED', message: 'archived' } }, 'ARCHIVED'],
      [
        // Agent 没能启动时消息可能已记入目标任务，不能原样透传成可直接重试的错误。
        { ok: true, result: { ok: false, errorCode: 'AGENT_NOT_READY', message: 'x' } },
        'DELIVERY_UNKNOWN',
      ],
      // 已发出但没有可信回执:可能已送达,不能说「没有发出」。
      [new DeviceLinkError('INVOKE_TIMEOUT', ''), 'DELIVERY_UNKNOWN'],
      [
        Object.assign(new DeviceLinkError('NOT_CONNECTED', ''), { inFlight: true }),
        'DELIVERY_UNKNOWN',
      ],
      [
        {
          ok: false,
          error: { code: 'IPC_ERROR', message: 'Error: [INTERNAL] owner check failed' },
        },
        'DELIVERY_UNKNOWN',
      ],
      [
        { ok: true, result: { ok: true, agentKind: 'weird', wakeKind: 'queued' } },
        'DELIVERY_UNKNOWN',
      ],
      [{ ok: true, result: 'nope' }, 'DELIVERY_UNKNOWN'],
      // 目标电脑的内部错误可能发生在消息已记入任务之后。
      [
        { ok: true, result: { ok: false, errorCode: 'INTERNAL', message: 'x' } },
        'DELIVERY_UNKNOWN',
      ],
      [
        { ok: true, result: { ok: false, errorCode: 'SOMETHING_NEW', message: 'x' } },
        'DELIVERY_UNKNOWN',
      ],
    ];
    for (const [outcome, errorCode] of cases) {
      const s = setup(outcome);
      expect(await s.send()).toMatchObject({ ok: false, errorCode });
      // 任何失败都不自动重发。
      expect(s.invoke).toHaveBeenCalledTimes(2);
    }
  });

  it('does not send when the account scope is already changing', async () => {
    const invoke = vi.fn();
    const send = createRemoteSessionHandoff({
      invoke,
      captureAccess: () => {
        throw new Error('changing');
      },
    });
    expect(
      await send(
        { deviceId: 'mbp', sessionId: 's9' },
        { message: 'hi', sender: async () => ({ sessionId: 'me' }) },
      ),
    ).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('holds one account record across the sender lookup, the send and the reply', async () => {
    let owner = 1;
    const captureAccess = () => {
      const captured = owner;
      return () => {
        if (captured !== owner) throw new Error('Owner changed');
      };
    };
    const target = { deviceId: 'mbp', sessionId: 's9' };
    // 读来源期间切换账号：还没发出。
    const beforeSend = vi.fn(async (): Promise<InvokeResultPayload> => ({
      ok: true,
      result: accepted,
    }));
    const early = await createRemoteSessionHandoff({ invoke: beforeSend, captureAccess })(target, {
      message: 'hi',
      sender: async () => {
        owner += 1;
        return { sessionId: 'me', title: 'old account title' };
      },
    });
    expect(early).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    expect(beforeSend).not.toHaveBeenCalled();
    // 发出后、回执前切换账号：结果未知，且不返回上一个账号的任务信息。
    const inFlight = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability') return { ok: true, result: { taskActionVersion: 1 } };
      issued.push((args[0] as { taskActionReceipt: string }).taskActionReceipt);
      owner += 1;
      return { ok: true, result: { ...accepted, targetTitle: 'old account task' } };
    });
    const late = await createRemoteSessionHandoff({ invoke: inFlight, captureAccess })(target, {
      message: 'hi',
      sender: async () => ({ sessionId: 'me' }),
    });
    expect(late).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
    expect(JSON.stringify(late)).not.toContain('old account task');
  });

  // Unit/protocol: silent=true must fail closed with REMOTE_UNSUPPORTED against older peers lacking
  // silentDelivery: 1 (without sending the message) and send silent: true when supported.
  it('gates silent=true behind silentDelivery capability and forwards it when supported', async () => {
    const oldPeer = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, plainRequestBody: 1 } };
      }
      return { ok: true, result: accepted };
    });
    const sendOld = createRemoteSessionHandoff({ invoke: oldPeer, captureAccess: () => () => {} });
    const refused = await sendOld(
      { deviceId: 'mbp', sessionId: 's9' },
      { message: 'quiet ping', sender: async () => ({ sessionId: 'me' }), silent: true },
    );
    expect(refused).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(oldPeer).toHaveBeenCalledTimes(1);

    const newPeer = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, plainRequestBody: 1, silentDelivery: 1 } };
      }
      issued.push((args[0] as { taskActionReceipt: string }).taskActionReceipt);
      return { ok: true, result: accepted };
    });
    const sendNew = createRemoteSessionHandoff({ invoke: newPeer, captureAccess: () => () => {} });
    expect(await sendNew(
      { deviceId: 'mbp', sessionId: 's9' },
      { message: 'quiet ping', sender: async () => ({ sessionId: 'me' }), silent: true },
    )).toEqual(accepted);
    expect(newPeer.mock.calls[1]?.[2][0]).toMatchObject({ sessionId: 's9', message: 'quiet ping', silent: true });
  });

  // 2026-12-02 回归：跨电脑 send_to_session(device, model_group) 由 ordinaryCreateModelGroup: 1 门控；
  // 旧接收端返回 REMOTE_UNSUPPORTED 不发创建请求，新接收端按 modelGroup 创建并透传回执中的 modelGroup。
  it('gates remote creation with modelGroup on ordinaryCreateModelGroup capability', async () => {
    const oldInvoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      if ((args[0] as { action?: string }).action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, ordinaryCreateVersion: 1 } };
      }
      throw new Error('old peer should not receive create with modelGroup');
    });
    const oldSend = createRemoteSessionHandoff({ invoke: oldInvoke, captureAccess: () => () => {} });
    expect(await oldSend({ deviceId: 'old-mac', sessionId: 'new-1' }, {
      message: '请用专家处理',
      sender: async () => ({ sessionId: 'me' }),
      create: async () => ({ permissionMode: 'ask', modelGroup: 'expert' }),
    })).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(oldInvoke).toHaveBeenCalledTimes(1);

    const newInvoke = vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      const req = args[0] as { action?: string; create?: { modelGroup?: string }; taskActionReceipt?: string };
      if (req.action === 'task-action-capability') {
        return { ok: true, result: { taskActionVersion: 1, ordinaryCreateVersion: 1, ordinaryCreateModelGroup: 1 } };
      }
      issued.push(req.taskActionReceipt!);
      expect(req.create?.modelGroup).toBe('expert');
      return {
        ok: true,
        result: { ...accepted, targetSessionId: 'new-2', wakeKind: 'created', modelGroup: 'expert' },
      };
    });
    const newSend = createRemoteSessionHandoff({ invoke: newInvoke, captureAccess: () => () => {} });
    expect(await newSend({ deviceId: 'new-mac', sessionId: 'new-2' }, {
      message: '请用专家处理',
      sender: async () => ({ sessionId: 'me' }),
      create: async () => ({ permissionMode: 'ask', modelGroup: 'expert' }),
    })).toMatchObject({ ok: true, wakeKind: 'created', modelGroup: 'expert' });
    expect(newInvoke).toHaveBeenCalledTimes(2);
  });
});
