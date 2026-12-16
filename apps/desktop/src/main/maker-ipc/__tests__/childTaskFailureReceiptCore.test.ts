import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { AgentEvent } from '@cindy/maker-core';
import { pluginPoolUnavailableMessage } from '@cindy/maker-shared/error-redaction';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTaskResponsibility } from '../botTaskResponsibility.js';
import { beginTeammateTaskCreation } from '../teammateRefusalReceipt.js';
import {
  CHILD_TASK_FAILURE_CLIENT_ID_PREFIX,
  childTaskFailureClientId,
  classifyChildTaskTerminalEventFailure,
  classifyChildTaskTerminalFailure,
  createDeferredChildTaskFailureTracker,
  deliverChildTaskFailureReceipt,
} from '../childTaskFailureReceiptCore.js';
import { admitTaskAction, assertTaskActionCurrent, TaskActionAuthorizationError } from '../taskActionAuthorization.js';
import { buildSessionDeepLink } from '../../sessionDeepLink.js';

describe('classifyChildTaskTerminalFailure', () => {
  it.each([
    [{ code: 'NO_MODEL', message: 'No model configured' }],
    [{ sdkError: 'model_not_found', message: 'Model does not exist' }],
    [{ modelAccessDenied: true, errorStatus: 403, message: 'Forbidden' }],
    [{ reason: 'model_unavailable', message: 'Selected model unavailable' }],
    ['[REMOTE_AGENT_MODEL_UNAVAILABLE] model is not offered'],
    ['[PROVIDER_ROUTE_UNAVAILABLE] no route available'],
    ['[MODEL_UNAVAILABLE] model is currently unavailable'],
    ['LAZY_CREATE_FAILED: [MODEL_UNAVAILABLE] cannot start'],
    ['LAZY_CREATE_FAILED: [MODEL_SELECTION_UNAVAILABLE] No subscription account is available'],
  ])('classifies model-unavailable failure %#', (error) => {
    expect(classifyChildTaskTerminalFailure(error)).toBe('model-unavailable');
  });

  it.each([
    [{ sdkError: 'billing_error', message: 'Insufficient credits' }],
    [{ reason: 'provider_quota_limit', message: 'Quota reached' }],
    [{ reason: 'request_budget_exceeded', message: 'Budget limit' }],
    [{ codexErrorInfo: 'usageLimitExceeded', message: 'Limit exceeded' }],
    [{ codexErrorInfo: 'sessionBudgetExceeded', message: 'Budget exceeded' }],
    [{ reason: 'acp-usage-limit', message: 'Account usage limit' }],
    [{ errorStatus: 402, message: 'Payment required' }],
    [{ message: "You've hit your 5-hour limit · resets 3pm" }],
    [{ message: '[REMOTE_AGENT_GROUP_USAGE_LIMIT] group exhausted' }],
    [{ message: '[SUBSCRIPTION_ACCOUNT_LIMITED] wait until reset' }],
    [{ usageLimit: true, message: 'Usage limit reached' }],
    [{ providerGroupUsageLimit: { resetAtMs: null }, message: 'Group quota exhausted' }],
    [{ message: 'You have run out of credits or need a Grok subscription' }],
    ['[INSUFFICIENT_BALANCE] balance depleted'],
    ['LAZY_CREATE_FAILED: ' + pluginPoolUnavailableMessage('quota')],
    [{ message: pluginPoolUnavailableMessage('quota', 1900000000000) }],
  ])('classifies quota-exceeded failure %#', (error) => {
    expect(classifyChildTaskTerminalFailure(error)).toBe('quota-exceeded');
  });

  it.each(['Usage limit reached. Link this workspace.', 'model_not_found'])(
    'does not reclassify an action-required terminal event from its diagnostic: %s',
    (message) => {
      const event = {
        type: 'error',
        source: 'acp',
        data: { isTerminal: true, reason: 'acp-action-required', message },
      } as unknown as AgentEvent;
      expect(classifyChildTaskTerminalEventFailure(event)).toBeNull();
    },
  );

  it('still classifies a failed event that only identifies the model error in its terminal status', () => {
    const event = {
      type: 'error',
      source: 'acp',
      data: { isTerminal: true, status: 'model_not_found' },
    } as unknown as AgentEvent;
    expect(classifyChildTaskTerminalEventFailure(event)).toBe('model-unavailable');
  });

  it('does not infer quota exhaustion from an ACP action-required message', () => {
    expect(classifyChildTaskTerminalFailure({
      reason: 'acp-action-required',
      message: "Your organization's quota has been reached. Please link this workspace.",
    })).toBeNull();
  });

  it.each([
    [{ reason: 'provider-safety-refusal', message: 'Blocked by safety policy' }],
    [{ sdkError: 'content_filter', message: 'Content filtered' }],
    [{ message: 'socket hang up', reason: 'upstream-stream-interrupted' }],
    [{ status: 'cancelled', stopReason: 'cancelled', result: '' }],
    [{ message: 'Tool execution failed' }],
    [pluginPoolUnavailableMessage('login')],
    [pluginPoolUnavailableMessage('verification')],
    [pluginPoolUnavailableMessage('cooling')],
  ])('returns null for non-matching or safety-refusal failure %#', (error) => {
    expect(classifyChildTaskTerminalFailure(error)).toBeNull();
  });

  it('classifies terminal error and unsuccessful done events without false-triggering on successful replies', () => {
    const successfulDone = {
      type: 'done',
      source: 'claude-code',
      data: { result: 'The error was model_not_found and insufficient_quota in logs.' },
    } as unknown as AgentEvent;
    expect(classifyChildTaskTerminalEventFailure(successfulDone)).toBeNull();

    const claudeErrorDone = {
      type: 'done',
      source: 'claude-code',
      data: { is_error: true, result: "You've hit your session limit" },
    } as unknown as AgentEvent;
    expect(classifyChildTaskTerminalEventFailure(claudeErrorDone)).toBe('quota-exceeded');

    const codexFailedDone = {
      type: 'done',
      source: 'codex',
      data: { raw: { id: 't1', status: 'failed' }, error: { message: 'model_not_found' } },
    } as unknown as AgentEvent;
    expect(classifyChildTaskTerminalEventFailure(codexFailedDone)).toBe('model-unavailable');

    const terminalError = {
      type: 'error',
      source: 'pi',
      data: { isTerminal: true, reason: 'provider_quota_limit', message: 'Quota exhausted' },
    } as unknown as AgentEvent;
    expect(classifyChildTaskTerminalEventFailure(terminalError)).toBe('quota-exceeded');
  });
});

describe('deliverChildTaskFailureReceipt', () => {
  let sql: Database.Database;
  let root: string;
  const send = vi.fn<Parameters<typeof deliverChildTaskFailureReceipt>[1]['send']>();
  const assertCurrent = vi.fn();
  const isSharedTask = vi.fn<(id: string) => boolean>();
  const isBotShadowed = vi.fn<(botId: string) => boolean>();

  const deliver = (
    failureKind: 'model-unavailable' | 'quota-exceeded' = 'quota-exceeded',
    execution: { instanceId: string; generation: number } | { undispatchedClientId: string } = {
      instanceId: 'inst-1',
      generation: 1,
    },
  ) =>
    deliverChildTaskFailureReceipt(
      { sessionId: 'child', failureKind, execution },
      {
        db: {
          queryOne: async <T>(query: string, params: unknown[] = []) =>
            sql.prepare(query).get(...params) as T | undefined,
        },
        root,
        deviceId: 'dev-1',
        isSharedTask,
        isBotShadowed,
        assertCurrent,
        send,
      },
    );

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'child-task-failure-'));
    sql = new Database(':memory:');
    sql.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT, status TEXT DEFAULT 'active',
        hidden_at, orca_role, orca_remote_lead, remote_host_id, created_by_session);
      CREATE TABLE bot_profiles(id TEXT, status TEXT, canonical_session_id TEXT);
      CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, archived_at);
      INSERT INTO sessions(id,source) VALUES('child','desktop'),('desktop-opener','desktop'),('bot-opener','bot'),('bot-canonical','bot');
      INSERT INTO bot_profiles VALUES('teammate','active','bot-canonical');
      INSERT INTO bot_session_links VALUES('bot-opener','teammate','thread',NULL),('bot-canonical','teammate','canonical',NULL);
      UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"desktop-opener"}' WHERE id='child';
    `);
    send.mockReset().mockImplementation(async (input) => {
      await input.authorizationGuard.validate();
      return { ok: true };
    });
    assertCurrent.mockReset();
    isSharedTask.mockReset().mockReturnValue(false);
    isBotShadowed.mockReset().mockReturnValue(false);
  });

  afterEach(async () => {
    sql.close();
    await rm(root, { force: true, recursive: true });
  });

  it('notifies an active local desktop opener with minimal reason, deep link, and stable clientId', async () => {
    expect(await deliver('model-unavailable')).toBe(true);
    const [receipt] = send.mock.calls[0]!;
    expect(receipt.targetSessionId).toBe('desktop-opener');
    expect(receipt.clientId.startsWith(CHILD_TASK_FAILURE_CLIENT_ID_PREFIX)).toBe(true);
    expect(receipt.message).toContain('模型不可用');
    expect(receipt.message).toContain(buildSessionDeepLink('child', { deviceId: 'dev-1' }));

    expect(await deliver('quota-exceeded', { instanceId: 'inst-1', generation: 1 })).toBe(true);
    expect(send.mock.calls[1]![0].clientId).toBe(receipt.clientId);
    expect(send.mock.calls[1]![0].message).toContain('额度已耗尽');

    expect(await deliver('quota-exceeded', { instanceId: 'inst-1', generation: 2 })).toBe(true);
    expect(send.mock.calls[2]![0].clientId).not.toBe(receipt.clientId);

    const undispatchedId = childTaskFailureClientId('child', { undispatchedClientId: 'msg-1' });
    expect(undispatchedId.startsWith(CHILD_TASK_FAILURE_CLIENT_ID_PREFIX)).toBe(true);
    expect(undispatchedId).not.toBe(receipt.clientId);
  });

  it('waits for pending bot task creation and delivers to verified bot canonical session', async () => {
    sql.exec(`UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"bot-opener","botId":"teammate"}' WHERE id='child'`);
    const finish = beginTeammateTaskCreation('child');
    const pending = deliver('quota-exceeded');
    try {
      await setTaskResponsibility(root, 'teammate', 'child', true, () => {}, { created: true });
      expect(send).not.toHaveBeenCalled();
    } finally {
      finish();
    }
    expect(await pending).toBe(true);
    expect(send.mock.calls[0]![0].targetSessionId).toBe('bot-canonical');
  });

  it.each([
    ['ordinary task without origin', "UPDATE sessions SET created_by_session=NULL WHERE id='child'"],
    ['orca worker child', "UPDATE sessions SET orca_role='worker' WHERE id='child'"],
    ['remote orca worker child', "UPDATE sessions SET orca_remote_lead='lead' WHERE id='child'"],
    ['self-origin child', `UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"child"}' WHERE id='child'`],
    ['remote computer opener', `UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"other::opener","deviceId":"other"}' WHERE id='child'`],
    ['archived desktop opener', "UPDATE sessions SET status='archived' WHERE id='desktop-opener'"],
    ['deleted desktop opener', "UPDATE sessions SET status='deleted' WHERE id='desktop-opener'"],
    ['hidden desktop opener', "UPDATE sessions SET hidden_at=1 WHERE id='desktop-opener'"],
    ['ssh remote desktop opener', "UPDATE sessions SET remote_host_id='ssh-1' WHERE id='desktop-opener'"],
    ['archived child', "UPDATE sessions SET status='archived' WHERE id='child'"],
  ])('skips delivery when %s', async (_label, change) => {
    sql.exec(change);
    expect(await deliver('model-unavailable')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('blocks delivery when bot responsibility is missing, revoked, bot is paused/shadowed, or task is shared', async () => {
    sql.exec(`UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"bot-opener","botId":"teammate"}' WHERE id='child'`);
    expect(await deliver()).toBe(false);
    expect(send).not.toHaveBeenCalled();

    await setTaskResponsibility(root, 'teammate', 'child', true, () => {}, { created: true });
    await setTaskResponsibility(root, 'teammate', 'child', false, () => {});
    expect(await deliver()).toBe(false);
    expect(send).not.toHaveBeenCalled();

    await setTaskResponsibility(root, 'teammate', 'child', true, () => {}, { created: true });
    isBotShadowed.mockReturnValue(true);
    expect(await deliver()).toBe(false);
    isBotShadowed.mockReturnValue(false);

    isSharedTask.mockImplementation((id) => id === 'bot-canonical');
    expect(await deliver()).toBe(false);
    isSharedTask.mockImplementation((id) => id === 'child');
    expect(await deliver()).toBe(false);
    isSharedTask.mockReturnValue(false);

    sql.exec(`UPDATE sessions SET created_by_session='{"kind":"session","sessionId":"desktop-opener"}' WHERE id='child'`);
    isSharedTask.mockImplementation((id) => id === 'desktop-opener');
    expect(await deliver()).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('re-validates source availability before queue acceptance and delivers after creator action expires', async () => {
    send.mockImplementationOnce(async (input) => {
      sql.exec("UPDATE sessions SET status='archived' WHERE id='desktop-opener'");
      await input.authorizationGuard.validate();
      return { ok: true };
    });
    await expect(deliver('model-unavailable')).rejects.toThrow('CREATOR_CHANGED');

    sql.exec("UPDATE sessions SET status='active' WHERE id='desktop-opener'");
    let creatorTurnActive = true;
    const action = await admitTaskAction(
      { sessionId: 'desktop-opener', server: 'cindy_helper', tool: 'send_to_session', args: { message: 'Run child' } },
      {
        key: 'creator-turn',
        ownerInput: true,
        delegated: false,
        assertCurrent: async () => {
          if (!creatorTurnActive) throw new TaskActionAuthorizationError();
        },
      },
    );
    if (!action.ok || !action.run) throw new Error('Expected scoped action');
    const accepted = vi.fn();
    send.mockImplementation(async (input) => {
      await assertTaskActionCurrent();
      await input.authorizationGuard.validate();
      accepted(input.targetSessionId);
      return { ok: true };
    });
    await action.run(async () => {
      creatorTurnActive = false;
      await expect(assertTaskActionCurrent()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
      expect(await deliver('quota-exceeded')).toBe(true);
      await expect(assertTaskActionCurrent()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    });
    expect(accepted).toHaveBeenCalledExactlyOnceWith('desktop-opener');
  });

  it('tracks deferred usage-limit child task failures with at-most-once take semantics', () => {
    const tracker = createDeferredChildTaskFailureTracker<string>();
    const owner = { sessionId: 'child', instanceId: 'i1', generation: 1 } as never;
    const recoveryLease = {};
    tracker.defer('child', { owner, failureKind: 'quota-exceeded', db: 'db-1', recoveryLease });
    expect(tracker.take('child')).toEqual({ owner, failureKind: 'quota-exceeded', db: 'db-1', recoveryLease });
    expect(tracker.take('child')).toBeUndefined();
    tracker.defer('child', { owner, failureKind: 'model-unavailable', db: 'db-1', recoveryLease });
    tracker.clearAll();
    expect(tracker.take('child')).toBeUndefined();
  });
});
