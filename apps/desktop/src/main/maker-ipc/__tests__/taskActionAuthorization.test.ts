import { issueAttachmentRef } from '../teammateAttachmentRefs.js';
import { createTaskActionConfirmation } from '../taskActionConfirmation.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AutoReviewDecision, PermissionMode, SendOrigin } from '@cindy/maker-core';
import { getDesktopMcpToolApprovalPolicy } from '../../maker-host/mcp-tool-approval-policy.js';
import { withToolCallAuthority } from '../../../../../../packages/lizi-mcps/src/tool-call-authority.js';
import { createOrcaMcpServer, createWorkerBatchStore, type OrcaMcpDeps } from '../../../../../../packages/lizi-mcps/src/orca/index.js';
import { createDbTransportError, DB_RPC_CANCELLED, DB_TRANSPORT_NOT_SENT, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../localDb/client/DbTransport.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import type { SupportedLocale } from '../../../shared/locale.js';
import {
  acceptTaskActionRecoveryCopy,
  admitPluginTaskAction,
  assertTaskActionCurrent,
  admitTaskAction,
  TaskActionAuthorizationError,
  bindTaskActionInput,
  copyLocalTaskActionDeliveryBaseline,
  copyTaskActionDeliveryCallbacks,
  preserveLocalTaskActionDeliveryGuard,
  createTaskActionAuthorizer,
  type DirectGroupAttachmentSummarizer,
  getConfirmationAttachments,
  localTaskActionAuthDigest,
  readPersistedLocalTaskActionAuth,
  settleTaskActionInput,
  notifyRecordedTaskActionDispatchRejected,
  taskActionInputGuard,
  taskActionInputEditGuard,
  hasTaskActionAuthorization,
  readTaskActionDispatchReceipt,
  isTaskActionAdmittedByReceiptRoute,
  TASK_ACTION_TOOLS,
  ORCA_TASK_ACTION_TOOLS,
  captureTaskActionSyncGuard,
  captureTaskActionGuard,
  captureTaskActionDeliveryGuard,
  isTaskActionRevoked,
  runTaskActionRewindBoundary,
} from '../taskActionAuthorization.js';
import { createSessionControlService, type SessionControlServiceDeps } from '../sessionControlService.js';

function fixture(ownerInput = false, delegated = false) {
  let current = true;
  const confirm = vi.fn(async () => true);
  const authorize = createTaskActionAuthorizer({
    capture: async () => ({
      key: 'accepted-input',
      ownerInput,
      delegated,
      assertCurrent: async () => {
        if (!current) throw new Error('revoked');
      },
    }),
    confirm,
  });
  return {
    authorize,
    confirm,
    revoke: () => {
      current = false;
    },
  };
}
const call = (tool = 'steer_session') => ({
  sessionId: 'companion',
  server: 'cindy_helper' as const,
  tool,
  args: { task_id: 'task', message: 'Continue the approved work' },
});
const input = (): AgentInputQueuedMessage => ({
  clientId: 'queued',
  text: 'Approved body',
  persistedContent: 'Approved body',
  model: 'model',
  effort: '',
  permissionMode: 'bypassPermissions',
  workingDir: '/tmp/test',
  chatMessage: { clientId: 'queued', role: 'user', content: 'Approved body' },
  createOpts: { agentKind: 'codex', workingDir: '/tmp/test', model: 'model' },
  origin: {
    kind: 'session',
    senderSessionId: 'companion',
    senderBotId: 'bot',
    displayText: 'Approved body',
  },
});

describe('Host task action authorization', () => {
  it('admits project access once and refuses effects without a valid decision', async () => {
    const changes = [
      { ...call('create_project'), args: { repository_url: 'https://gitlab.com/team/private' } },
      {
        ...call('update_project_info'),
        args: { field: 'profile', value: { directories: [{ path: '/private', access: 'write' }] } },
      },
    ];
    for (const request of changes) {
      const effects = vi.fn(async () => 'saved');
      const unattended = fixture();
      expect(await withToolCallAuthority(unattended.authorize, request, effects)).toMatchObject({
        isError: true,
      });
      expect(effects).not.toHaveBeenCalled();
      const user = fixture(true);
      const decision = await user.authorize(request);
      expect(user.confirm).toHaveBeenCalledWith('companion', request.tool, request.args);
      if (!decision.ok || !decision.run) throw new Error('missing project admission');
      await expect(decision.run(effects)).resolves.toBe('saved');
      await expect(decision.run(effects)).rejects.toThrow('AUTHORIZATION_EXPIRED');
      expect(effects).toHaveBeenCalledTimes(1);
    }
  });
  it('keeps Guide reads/validation read-only and admits saves and clears through the task gate', async () => {
    const h = fixture();
    for (const action of ['get', 'validate']) expect(await withToolCallAuthority(h.authorize,
      { ...call('manage_media_guide'), args: { change: { action } } }, async () => 'read')).toBe('read');
    const write = vi.fn();
    for (const action of ['save', 'clear']) {
      expect(await withToolCallAuthority(h.authorize, { ...call('manage_media_guide'), args: { change: { action } } }, write)).toMatchObject({ isError: true });
    }
    expect(write).not.toHaveBeenCalled();
  });
  it('keeps provider settings reads free and admits their writes through the task gate', async () => {
    const h = fixture();
    for (const [tool, action] of [['configure_provider_group', 'get'], ['configure_provider_group', 'candidates'], ['configure_provider_policy', 'get']]) {
      expect(await withToolCallAuthority(h.authorize, { ...call(tool), args: { providerId: 'anthropic', change: { action } } },
        async () => 'read')).toBe('read');
    }
    const write = vi.fn();
    for (const [tool, action] of [['configure_provider_group', 'save'], ['configure_provider_group', 'delete'], ['configure_provider_policy', 'set'], ['configure_provider_policy', 'candidates']]) {
      expect(await withToolCallAuthority(h.authorize, { ...call(tool), args: { providerId: 'anthropic', change: { action } } }, write))
        .toMatchObject({ isError: true });
    }
    expect(write).not.toHaveBeenCalled();
  });
  it('keeps smart route reads free and admits every route write through the task gate', async () => {
    const h = fixture();
    for (const action of ['list', 'get']) {
      expect(await withToolCallAuthority(h.authorize, { ...call('manage_custom_routes'), args: { change: { action } } },
        async () => 'read')).toBe('read');
    }
    const write = vi.fn();
    for (const action of ['create', 'update', 'delete', 'setNote', 'createMerged', 'updateMerged', 'deleteMerged']) {
      expect(await withToolCallAuthority(h.authorize, { ...call('manage_custom_routes'), args: { change: { action } } }, write))
        .toMatchObject({ isError: true });
    }
    expect(write).not.toHaveBeenCalled();
  });
  it('admits workspace relocation mutations while keeping preview and status read-only', async () => {
    const h = fixture();
    for (const action of ['preview', 'status']) {
      expect(await withToolCallAuthority(h.authorize, { ...call('teammate_workspace_migration'), args: { action } }, async () => 'read')).toBe('read');
    }
    const write = vi.fn();
    for (const action of ['request', 'cancel']) {
      expect(await withToolCallAuthority(h.authorize, { ...call('teammate_workspace_migration'), args: { action } }, write)).toMatchObject({ isError: true });
    }
    expect(write).not.toHaveBeenCalled();
  });
  it('authorizes teammate management writes and deletion while leaving read actions open', async () => {
    const h = fixture();
    for (const [tool, operation] of [
      ['control_teammate', { action: 'project_repository' }],
      ['manage_teammate_profile', { action: 'get' }],
      ['manage_teammate_capabilities', { action: 'list_skills' }],
      ['manage_teammate_memory', { action: 'list' }],
      ['manage_teammate_voice', { action: 'inspect' }],
      ['manage_teammate_channels', { action: 'list' }],
    ] as const) {
      expect(await withToolCallAuthority(h.authorize, { ...call(tool), args: { teammate_id: 'b1', operation } }, async () => 'read')).toBe('read');
    }
    const write = vi.fn();
    for (const [tool, args] of [
      ['delete_teammate', { teammate_id: 'b1', confirm_name: 'Grok' }],
      ['control_teammate', { teammate_id: 'b1', operation: { action: 'pause' } }],
      ['manage_teammate_profile', { teammate_id: 'b1', operation: { action: 'update', expected_version: 1, name: 'X' } }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'delete_skill', slug: 's1' } }],
      ['manage_teammate_memory', { teammate_id: 'b1', operation: { action: 'delete', filename: 'user_a.md', expected_updated_at: '1' } }],
      ['manage_teammate_voice', { teammate_id: 'b1', operation: { action: 'apply', revision: 'a'.repeat(64), sentence_playback: true } }],
      ['manage_teammate_channels', { teammate_id: 'b1', operation: { action: 'remove_connection', connection_id: 'c1' } }],
    ] as const) {
      expect(await withToolCallAuthority(h.authorize, { ...call(tool), args }, write)).toMatchObject({ isError: true });
    }
    expect(write).not.toHaveBeenCalled();
  });
  it('permits observation and notification, but rejects every alternate task-write entrance before effects', async () => {
    const h = fixture();
    const queue: string[] = [];
    let route = 'original';
    for (const tool of TASK_ACTION_TOOLS) {
      const result = await withToolCallAuthority(h.authorize, call(tool), async () => {
        queue.push('unauthorized');
        route = 'changed';
        return { ok: true };
      });
      expect(result).toMatchObject({ isError: true });
    }
    for (const tool of ORCA_TASK_ACTION_TOOLS) {
      expect(
        await withToolCallAuthority(
          h.authorize,
          { ...call(tool), server: 'cindy_orca' },
          async () => {
            queue.push('unauthorized');
          },
        ),
      ).toMatchObject({ isError: true });
    }
    expect(queue).toEqual([]);
    expect(route).toBe('original');
    expect(h.confirm).not.toHaveBeenCalled();
    for (const tool of ['get_task_digest', 'schedule_notify_current_run']) {
      expect(
        await withToolCallAuthority(h.authorize, call(tool), async () => 'read-or-remind'),
      ).toBe('read-or-remind');
    }
  });

  it('binds a real confirmation to one exact invocation and consumes it once', async () => {
    const h = fixture(true);
    const request = call();
    const decision = await h.authorize(request);
    expect(h.confirm).toHaveBeenCalledWith('companion', request.tool, request.args);
    if (!decision.ok || !decision.run) throw new Error('missing Host grant');
    const operation = vi.fn(async () => 'sent');
    expect(await decision.run(operation)).toBe('sent');
    await expect(decision.run(operation)).rejects.toThrow('AUTHORIZATION_EXPIRED');
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it.each(['task_id', 'message'] as const)(
    'rejects a changed %s after confirmation',
    async (key) => {
      const h = fixture(true),
        request = call();
      const decision = await h.authorize(request);
      request.args[key] = 'different';
      const operation = vi.fn(async () => 'sent');
      if (!decision.ok || !decision.run) throw new Error('missing Host grant');
      await expect(decision.run(operation)).rejects.toThrow('AUTHORIZATION_EXPIRED');
      expect(operation).not.toHaveBeenCalled();
    },
  );

  it.each([
    [new Error('HOST_NOT_READY'), 'HOST_NOT_READY', 'The host is not ready to check this action yet.'],
    [new TaskActionAuthorizationError('The active input changed.'), 'TASK_ACTION_AUTHORIZATION_EXPIRED', 'The active input changed.'],
  ] as const)('preserves the host diagnosis when admission fails: %s', async (error, errorCode, message) => {
    expect(await admitTaskAction(call(), { key: 'input', ownerInput: true, delegated: false,
      assertCurrent: async () => { throw error; } })).toEqual({ ok: false, errorCode, message });
  });

  it.each([DB_TRANSPORT_OUTCOME_UNKNOWN, DB_RPC_CANCELLED, DB_TRANSPORT_NOT_SENT])(
    'reports %s as an unavailable check for helper actions too', async code => {
      const action = vi.fn(async () => 'changed');
      const authorize = createTaskActionAuthorizer({ capture: async () => ({
        key: 'input', ownerInput: true, delegated: true,
        assertCurrent: async () => { throw createDbTransportError(code, 'database check failed'); },
      }), confirm: vi.fn() });
      const result = await withToolCallAuthority(authorize, call(), action);
      expect(result).toMatchObject({ isError: true });
      expect(JSON.parse((result as { content: Array<{ text: string }> }).content[0].text)).toMatchObject({
        ok: false, errorCode: 'HOST_NOT_READY',
      });
      expect(action).not.toHaveBeenCalled();
    },
  );

  it.each([new Error('database timeout'), Object.assign(new Error('query failed'), { code: 'SQLITE_ERROR' })])(
    'does not promise DB recovery for an unclassified admission failure: %s', async error => {
      const decision = await admitTaskAction(call(), { key: 'input', ownerInput: true, delegated: false,
        assertCurrent: async () => { throw error; } });
      expect(decision).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
    },
  );

  it('does not let approval racing with revocation execute', async () => {
    const h = fixture(true);
    h.confirm.mockImplementation(async () => {
      h.revoke();
      return true;
    });
    expect(await h.authorize(call())).toMatchObject({
      ok: false,
      errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
    });
  });

  it('reuses an already confirmed scope without another confirmation', async () => {
    const h = fixture(false, true);
    expect(
      await withToolCallAuthority(
        h.authorize,
        call('send_to_session'),
        async () => 'continued',
      ),
    ).toBe('continued');
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('checks delayed input again, rejects target/content changes and cannot restore authority from JSON', async () => {
    const h = fixture(true),
      queued = input();
    await withToolCallAuthority(h.authorize, call(), async () => {
      bindTaskActionInput('target', queued);
    });
    await expect(taskActionInputGuard('target', queued)!()).resolves.toBeUndefined();
    await expect(taskActionInputGuard('another', queued)!()).rejects.toThrow(
      'AUTHORIZATION_EXPIRED',
    );
    await expect(
      taskActionInputGuard('target', { ...queued, text: 'different' })!(),
    ).rejects.toThrow('AUTHORIZATION_EXPIRED');
    await expect(
      taskActionInputGuard('target', JSON.parse(JSON.stringify(queued)))!(),
    ).rejects.toThrow('AUTHORIZATION_REQUIRED');
    h.revoke();
    await expect(taskActionInputGuard('target', queued)!()).rejects.toThrow('revoked');
  });

  it('holds restored remote queue rows, but delivers local teammate and ordinary user rows', async () => {
    expect(taskActionInputGuard('target', input())).toBeUndefined();
    const remote = { ...input(), origin: { ...input().origin!, senderSessionId: 'mac::companion' } } as AgentInputQueuedMessage;
    await expect(taskActionInputGuard('target', remote)!()).rejects.toThrow('AUTHORIZATION_REQUIRED');
    expect(taskActionInputGuard('target', { ...input(), origin: undefined })).toBeUndefined();
  });
});

const hostFacts = vi.hoisted(() => ({ getDb: vi.fn(), boundaryPending: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ tryGetDbClient: hostFacts.getDb }));
vi.mock('../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: hostFacts.boundaryPending,
}));
import { orcaTeams } from '../../localDb/schema.js';
import {
  createDesktopTaskActionAuthorizer,
  createRestoredLocalTaskActionDeliveryGuard,
} from '../taskActionHost.js';
import { beginChannelToolScope } from '../../im/shared/channelToolScope.js';
import { markSharedGuestSteer } from '../../maker-host/sharedGuestTurnRegistry.js';
import { peerSourcePlugin } from '@cindy/maker-shared/message-source';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.js';
import { readTaskActionInput } from '../taskActionInput.js';
import * as credentialGrants from '../../remote-agent/executor/credentialGrants.js';

const releases: Array<() => void> = [];
afterEach(() => {
  releases.splice(0).forEach((release) => release());
});
function desktopFixture(kind: 'private' | 'group' | 'automatic' = 'group', getUiLocale?: () => SupportedLocale,
  sharedTaskGuestsMayDelegate?: () => boolean,
  summarizeDirectGroupAttachments?: DirectGroupAttachmentSummarizer) {
  const caller = {
    source: 'bot',
    role: kind === 'group' ? 'group' : 'canonical',
    botId: 'bot' as string | null,
    botStatus: 'active',
    status: 'active',
    archivedAt: null,
    clearedAt: null,
  };
  const rows = {
    team: null as null | { id: string },
  };
  const db = {
    drizzle: {
      select: () => {
        let table: unknown;
        const query = {
          from: (value: unknown) => {
            table = value;
            return query;
          },
          leftJoin: () => query,
          innerJoin: () => query,
          where: () => query,
          limit: async () =>
            table === orcaTeams
              ? rows.team
                ? [rows.team]
                : []
              : [{ ...caller }],
        };
        return query;
      },
    },
  };
  hostFacts.getDb.mockReturnValue(db);
  hostFacts.boundaryPending.mockReturnValue(false);
  const activeInput = {
    permission: undefined as undefined | {
      permissionMode: string;
      planModeEnabled: boolean;
      isCurrent(): boolean;
    },
    orcaSenderSessionId: undefined as string | undefined,
    dispatcherSessionId: undefined as string | undefined,
    key: 'owner-request',
    ownerInput: kind === 'private',
    automatic: kind !== 'private',
    boundary: 'runtime-1',
    clearBoundaryMs: null as number | null,
  };
  const confirm = vi.fn(async () => true);
  const runtime = {
    instanceId: 'instance-1',
    stablePermissionModeState: { mode: 'auto' as PermissionMode, generation: 1 },
    stablePlanModeState: { enabled: false, generation: 1 },
    getCurrentTurnOrigin: (): SendOrigin | null => null,
    reviewHostPermissionAction: vi.fn(async (): Promise<AutoReviewDecision> => ({ verdict: 'allow' })),
  };
  const getSession = vi.fn((): typeof runtime | undefined => runtime);
  const authorize = createDesktopTaskActionAuthorizer({
    input: () => ({ ...activeInput }), confirm, getSession, getUiLocale, sharedTaskGuestsMayDelegate,
    ...(summarizeDirectGroupAttachments ? { summarizeDirectGroupAttachments } : {}),
  });
  return { authorize, confirm, activeInput, caller, rows, runtime, getSession };
}
const ownerWrites = [
  ['cindy_helper', 'send_to_session'],
  ['cindy_helper', 'set_session_runtime'],
  ['cindy_orca', 'create_worker'],
  ['cindy_orca', 'send_to_worker'],
  ['cindy_orca', 'switch_focus'],
] as const;

describe('shared task guest delegation', () => {
  function guestFixture(enabled = true) {
    const setting = vi.fn(() => enabled);
    const h = desktopFixture('automatic', undefined, setting);
    Object.assign(h.caller, { botId: null, source: 'desktop', role: 'canonical' });
    Object.assign(h.activeInput, { accountScoped: false });
    h.activeInput.permission = { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => true };
    const guest = { id: 'companion', instanceId: h.runtime.instanceId };
    const release = markSharedGuestSteer(guest);
    releases.push(release);
    return { ...h, setting, release, guest };
  }

  it.each([undefined, 'existing-task', 'device::existing-task'])('applies the owner setting to send_to_session targeting %s', async target => {
    const h = guestFixture(false);
    const request = { ...call('send_to_session'), args: { message: 'Work', ...(target ? { target_session_id: target } : {}) } };
    const send = vi.fn(async () => {
      await assertTaskActionCurrent();
      return 'sent';
    });
    expect(await withToolCallAuthority(h.authorize, request, send)).toMatchObject({ isError: true });
    expect(send).not.toHaveBeenCalled();
    h.setting.mockReturnValue(true);
    expect(await withToolCallAuthority(h.authorize, request, send)).toBe('sent');
    expect(send).toHaveBeenCalledOnce();
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('keeps other actions, imported sessions, plan mode and stale permissions blocked', async () => {
    const h = guestFixture();
    for (const request of [call('steer_session'), call('set_session_runtime'),
      { ...call('create_worker'), server: 'cindy_orca' as const }]) {
      expect(await h.authorize(request)).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_REQUIRED' });
    }
    const send = call('send_to_session');
    h.activeInput.permission!.planModeEnabled = true;
    expect(await h.authorize(send)).toMatchObject({ ok: false });
    h.activeInput.permission!.planModeEnabled = false;
    h.activeInput.permission!.isCurrent = () => false;
    expect(await h.authorize(send)).toMatchObject({ ok: false });
    h.activeInput.permission!.isCurrent = () => true;
    h.caller.source = 'shared';
    expect(await h.authorize(send)).toMatchObject({ ok: false });
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'next guest', 'owner', 'input', 'permission', 'channel'])('expires an admitted send on %s', async change => {
    const h = guestFixture();
    const decision = await h.authorize(call('send_to_session'));
    if (!decision.ok || !decision.run) throw new Error('Expected a guarded dispatch');
    if (change === 'disabled') h.setting.mockReturnValue(false);
    if (change === 'owner' || change === 'next guest') h.release();
    if (change === 'next guest') releases.push(markSharedGuestSteer(h.guest));
    if (change === 'input') h.activeInput.key = 'new input';
    if (change === 'permission') h.activeInput.permission!.isCurrent = () => false;
    if (change === 'channel') releases.push(beginChannelToolScope({
      sessionId: h.guest.id, sessionInstanceId: h.guest.instanceId,
      scope: { channel: 'wechat', botId: 'bot', laneUserId: 'visitor', chatId: 'chat',
        chatKind: 'direct', requesterIsOwner: false, companion: false },
    }));
    const send = vi.fn(async () => 'sent');
    await expect(decision.run(send)).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    expect(send).not.toHaveBeenCalled();
  });

  it('rechecks queued guest sends after revocation and never restores them as owner sends', async () => {
    const h = guestFixture();
    const item = input();
    expect(await withToolCallAuthority(h.authorize, call('send_to_session'), async () => {
      bindTaskActionInput('target', item);
      return 'queued';
    })).toBe('queued');
    const guard = taskActionInputGuard('target', item);
    expect(readPersistedLocalTaskActionAuth('target', item)).toBeUndefined();
    await expect(guard!()).resolves.toBeUndefined();
    h.setting.mockReturnValue(false);
    await expect(guard!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });
});

describe('self rewind admission across its own Stop', () => {
  async function selfRewindFixture() {
    const h = desktopFixture();
    let running = true;
    let locked = false;
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async () => { throw new Error('unexpected send'); },
      steerToAgent: async () => {},
      abortSession: async () => { running = false; },
      isTurnRunning: () => running,
      isLiveTurnRunning: () => running,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'claude-code',
      getSdkSessionId: async () => 'sdk',
      createUserMessage: vi.fn<AgentInputCoordinatorDeps['createUserMessage']>(),
      touchUserSend: vi.fn<AgentInputCoordinatorDeps['touchUserSend']>(),
      emitProjection: () => {},
    });
    await coordinator.steer('companion', input());
    Object.defineProperty(h.activeInput, 'key', { get: () => JSON.stringify({
      input: coordinator.getAcceptedInputProvenance('companion'),
      executing: !!coordinator.getAcceptedInputProvenance('companion') || running,
    }) });
    Object.defineProperty(h.activeInput, 'rewind', { enumerable: true, get: () => ({
      generation: coordinator.getGeneration('companion'),
      signal: coordinator.getInputAbortSignal('companion'),
      locked,
      idle: !coordinator.getAcceptedInputProvenance('companion') && !running,
    }) });
    h.activeInput.permission = { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => true };
    expect(coordinator.getAcceptedInputProvenance('companion')).not.toBeNull();
    const writeHistory = vi.fn(async () => ({ rewound: true }));
    const request = { sessionId: 'companion', server: 'cindy_helper' as const, tool: 'rewind_session',
      args: { session_id: 'companion', message_client_id: 'message-1', stop_if_running: true } };
    const stop = async () => {
      locked = true;
      coordinator.setInteractionLock('companion', 'session-rewind', true, { preserveOnStop: true });
      await runTaskActionRewindBoundary('companion', 'message-1', 'stop', () =>
        coordinator.stop('companion', { keepQueue: true, pauseQueue: true }));
      await coordinator.waitForRewindBoundaryIdle('companion', 1_000);
    };
    const commit = async () => {
      await assertTaskActionCurrent();
      return writeHistory();
    };
    return { ...h, coordinator, request, stop, commit, writeHistory };
  }

  it('retains the exact rewind while the coordinator stops its admitting input', async () => {
    const h = await selfRewindFixture();
    await expect(withToolCallAuthority(h.authorize, h.request, async () => {
      await h.stop();
      return h.commit();
    })).resolves.toEqual({ rewound: true });
    expect(h.writeHistory).toHaveBeenCalledTimes(1);
  });

  const revocations = ['permission', 'plan', 'owner', 'owner-boundary', 'clear', 'delete', 'paused',
    'instance', 'target', 'message', 'permission-ABA'] as const;
  for (const phase of ['before-stop', 'after-stop'] as const) {
    it.each(revocations)('keeps %s revocation effective ' + phase, async reason => {
      const h = await selfRewindFixture();
      await expect(withToolCallAuthority(h.authorize, h.request, async () => {
        if (phase === 'after-stop') await h.stop();
        if (reason === 'permission') h.runtime.stablePermissionModeState.generation++;
        if (reason === 'plan') h.runtime.stablePlanModeState.generation++;
        if (reason === 'owner') hostFacts.getDb.mockReturnValue({});
        if (reason === 'owner-boundary') hostFacts.boundaryPending.mockReturnValue(true);
        if (reason === 'clear') h.coordinator.clearSession('companion');
        if (reason === 'delete') h.caller.status = 'deleted';
        if (reason === 'paused') h.caller.botStatus = 'paused';
        if (reason === 'instance') h.getSession.mockReturnValue({ ...h.runtime });
        if (reason === 'target') h.request.args.session_id = 'other';
        if (reason === 'message') h.request.args.message_client_id = 'other';
        if (reason === 'permission-ABA') {
          h.runtime.stablePermissionModeState.generation += 2;
          credentialGrants.forgetCredentialGrants('companion');
        }
        if (phase === 'before-stop') await h.stop();
        return h.commit();
      })).rejects.toThrow();
      expect(h.writeHistory).not.toHaveBeenCalled();
    });
  }

  it.each(['before', 'after'] as const)('does not adopt an ordinary Stop %s its own Stop', async phase => {
    const h = await selfRewindFixture();
    await expect(withToolCallAuthority(h.authorize, h.request, async () => {
      if (phase === 'after') await h.stop();
      h.coordinator.stop('companion', { keepQueue: true });
      await h.coordinator.waitForRewindBoundaryIdle('companion', 1_000);
      if (phase === 'before') await h.stop();
      return h.commit();
    })).rejects.toThrow();
    expect(h.writeHistory).not.toHaveBeenCalled();
  });

  it('rejects another accepted input before its own Stop and preserves that input', async () => {
    const h = await selfRewindFixture();
    await expect(withToolCallAuthority(h.authorize, h.request, async () => {
      expect(await h.coordinator.steer('companion', { ...input(), clientId: 'new-input' })).toBe(true);
      await h.stop();
      return h.commit();
    })).rejects.toThrow();
    expect(h.coordinator.getAcceptedInputProvenance('companion')?.clientId).toBe('new-input');
    expect(h.writeHistory).not.toHaveBeenCalled();
  });

  it('keeps a new steer outside the existing rewind input lock', async () => {
    const h = await selfRewindFixture();
    await withToolCallAuthority(h.authorize, h.request, async () => {
      await h.stop();
      expect(await h.coordinator.steer('companion', { ...input(), clientId: 'new-input' })).toBe(false);
      await h.commit();
    });
    expect(h.writeHistory).toHaveBeenCalledTimes(1);
  });

  it.each(['target', 'message'] as const)('rejects a boundary for a different actual %s before stopping', async field => {
    const h = await selfRewindFixture();
    const stop = vi.fn(() => h.coordinator.stop('companion'));
    await expect(withToolCallAuthority(h.authorize, h.request, () => Promise.resolve(runTaskActionRewindBoundary(
      field === 'target' ? 'other' : 'companion', field === 'message' ? 'other' : 'message-1', 'stop', stop,
    )))).rejects.toThrow();
    expect(stop).not.toHaveBeenCalled();
    expect(h.writeHistory).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure', 'cancel'] as const)('releases the same revocation subscription on %s', async outcome => {
    const h = await selfRewindFixture();
    const watch = credentialGrants.watchCredentialGrantRevocation;
    const notified = vi.fn();
    const spy = vi.spyOn(credentialGrants, 'watchCredentialGrantRevocation').mockImplementation((id, revoke) =>
      watch(id, () => { notified(); revoke(); }));
    let lateGuard: (() => Promise<void>) | undefined;
    try {
      const result = withToolCallAuthority(h.authorize, h.request, async () => {
        await h.stop();
        lateGuard = captureTaskActionGuard();
        if (outcome !== 'success') throw Object.assign(new Error(outcome), { name: outcome === 'cancel' ? 'AbortError' : 'Error' });
        return h.commit();
      });
      if (outcome === 'success') await result;
      else await expect(result).rejects.toThrow(outcome);
      expect(spy).toHaveBeenCalledTimes(1);
      credentialGrants.forgetCredentialGrants('companion');
      expect(notified).not.toHaveBeenCalled();
      await expect(lateGuard!()).rejects.toThrow('AUTHORIZATION_EXPIRED');
    } finally { spy.mockRestore(); }
  });
});

function scheduledFixture(summarizeDirectGroupAttachments?: DirectGroupAttachmentSummarizer) {
  const h = desktopFixture('automatic', undefined, undefined, summarizeDirectGroupAttachments);
  h.caller.botId = null;
  h.caller.source = 'scheduler';
  const origin: SendOrigin = { kind: 'scheduler', runId: 'run-1' };
  h.runtime.getCurrentTurnOrigin = () => origin;
  return h;
}

describe('Owner-delegated scheduled task actions', () => {
  const scheduledSend = () => ({
    ...call('send_to_session'),
    args: { target_session_id: 'target', message: 'Dispatch the new PR feedback' },
  });

  it.each(['companion', 'scheduled', 'revoked'] as const)('keeps a %s batch under its original admission', async kind => {
    const h = kind === 'scheduled' ? scheduledFixture() : desktopFixture('private');
    let allowed = true;
    h.activeInput.permission = { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => allowed };
    vi.useFakeTimers();
    const created: string[] = [];
    const host: Partial<OrcaMcpDeps> = {
      authorizeCall: h.authorize, getWorkerBatchStore: createWorkerBatchStore(() => h),
      requiresActiveBatchTurn: () => captureTaskActionGuard() !== undefined,
      listWorkers: async () => ({ ok: true, workers: [] }),
      createWorker: async ({ label }) => {
        const guard = captureTaskActionGuard();
        if (!guard) throw new Error('missing batch admission');
        await guard();
        await new Promise(resolve => setTimeout(resolve, 20_000));
        await guard();
        created.push(label);
        return { ok: true, workerId: label, workerSessionId: label, dispatched: true };
      },
    };
    const server = createOrcaMcpServer(host as OrcaMcpDeps, { sessionId: 'companion', agentKind: 'codex', workingDir: '/fixture' });
    const handlers = (server as unknown as {
      _registeredTools: Record<string, { handler(args: unknown): Promise<{ content: {text: string}[] }> }>;
    })._registeredTools;
    let turnEnded = false;
    try {
      const response = handlers.create_workers.handler({ workers: ['first', 'second'].map(label => ({
        label, agent: 'codex', role: 'developer', initial_task: 'Review changes',
      })) }).then(reply => {
        turnEnded = true;
        h.activeInput.key = 'idle';
        h.runtime.getCurrentTurnOrigin = () => null;
        return JSON.parse(reply.content[0].text);
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(turnEnded).toBe(false);
      const progress = await handlers.list_workers.handler({});
      expect(JSON.parse(progress.content[0].text).creation_batches[0].status).toBe('in_progress');
      if (kind === 'revoked') allowed = false;
      await vi.advanceTimersByTimeAsync(25_000);
      if (kind === 'revoked') {
        expect(await response).toMatchObject({ ok: false });
        expect(created).toEqual([]);
      } else {
        expect(await response).toMatchObject({ ok: true, success_count: 2 });
        expect(created).toEqual(['first', 'second']);
      }
      expect(turnEnded).toBe(true);
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  });

  it('reuses a live scheduled permission flow without invoking the recovery reviewer', async () => {
    const h = scheduledFixture();
    h.activeInput.permission = {
      permissionMode: 'auto', planModeEnabled: false, isCurrent: () => true,
    };
    expect(await withToolCallAuthority(h.authorize, scheduledSend(), async () => 'sent')).toBe('sent');
    expect(h.runtime.reviewHostPermissionAction).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it.each(['direct', 'queued', 'bound'] as const)('delivers an approved %s scheduled dispatch without another confirmation', async route => {
    const h = scheduledFixture();
    if (route === 'bound') h.caller.source = 'desktop';
    h.activeInput.automatic = route === 'queued';
    const request = scheduledSend();
    const queued = input();
    const result = await withToolCallAuthority(h.authorize, request, async () => {
      bindTaskActionInput('target', queued);
      return 'sent';
    });
    expect(result).toBe('sent');
    h.runtime.getCurrentTurnOrigin = () => null;
    await expect(taskActionInputGuard('target', queued)!()).resolves.toBeUndefined();
    expect(h.runtime.reviewHostPermissionAction).toHaveBeenCalledWith({
      kind: 'other',
      description: JSON.stringify({
        toolName: 'mcp__cindy_helper__send_to_session',
        input: request.args,
        context: { source: 'scheduler', phase: 'triggered-continuation' },
      }),
    });
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it.each(['bot', 'forwarded', 'missing-runtime', 'plan'] as const)('does not infer consent from %s scheduled metadata', async source => {
    const h = scheduledFixture();
    if (source === 'bot') h.caller.botId = 'bot';
    if (source === 'forwarded') h.runtime.getCurrentTurnOrigin = () => null;
    if (source === 'missing-runtime') h.getSession.mockReturnValue(undefined);
    if (source === 'plan') h.runtime.stablePlanModeState.enabled = true;
    const effect = vi.fn(async () => 'sent');
    expect(await withToolCallAuthority(h.authorize, scheduledSend(), effect)).toMatchObject({ isError: true });
    expect(effect).not.toHaveBeenCalled();
    expect(h.runtime.reviewHostPermissionAction).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it.each(['block', 'ask', 'cancel'] as const)('respects a normal %s permission decision', async verdict => {
    const h = scheduledFixture();
    h.runtime.reviewHostPermissionAction.mockResolvedValue({ verdict: verdict === 'cancel' ? 'ask' : verdict });
    h.confirm.mockResolvedValue(verdict !== 'cancel');
    const effect = vi.fn(async () => 'sent');
    const result = await withToolCallAuthority(h.authorize, scheduledSend(), effect);
    if (verdict === 'ask') expect(result).toBe('sent');
    else expect(result).toMatchObject({ isError: true });
    expect(effect).toHaveBeenCalledTimes(verdict === 'ask' ? 1 : 0);
    expect(h.confirm).toHaveBeenCalledTimes(verdict === 'block' ? 0 : 1);
  });

  it.each(['message', 'target_session_id'] as const)('rejects %s rewritten while the permission review is pending', async key => {
    const h = scheduledFixture();
    const request = scheduledSend();
    h.runtime.reviewHostPermissionAction.mockImplementation(async () => {
      request.args[key] = 'unreviewed';
      return { verdict: 'allow' };
    });
    const effect = vi.fn(async () => 'sent');
    const result = await withToolCallAuthority(h.authorize, request, effect);
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('TASK_ACTION_AUTHORIZATION_EXPIRED');
    expect(effect).not.toHaveBeenCalled();
  });

  it.each([
    ['permission', 'delivered'],
    ['plan', 'delivered'],
    ['instance', 'delivered'],
    ['input', 'delivered'],
    ['boundary', 'retryable'],
    ['owner', 'revoked'],
  ] as const)('invalidates admission after %s changes; delayed delivery is %s', async (changed, outcome) => {
    const h = scheduledFixture();
    const queued = input();
    const guard = await withToolCallAuthority(h.authorize, scheduledSend(), async () => {
      bindTaskActionInput('target', queued);
      return captureTaskActionSyncGuard()!;
    });
    if (typeof guard !== 'function') throw new Error('Expected an admitted delivery guard');
    await expect(taskActionInputGuard('target', queued)!()).resolves.toBeUndefined();
    expect(() => guard()).not.toThrow();
    if (changed === 'permission') h.runtime.stablePermissionModeState.generation++;
    if (changed === 'plan') h.runtime.stablePlanModeState.generation++;
    if (changed === 'instance') h.getSession.mockReturnValue({ ...h.runtime });
    if (changed === 'boundary') hostFacts.boundaryPending.mockReturnValue(true);
    if (changed === 'owner') hostFacts.getDb.mockReturnValue({});
    if (changed === 'input') h.activeInput.boundary = 'replacement-runtime';
    expect(() => guard()).toThrow('AUTHORIZATION_EXPIRED');
    const rejection = await taskActionInputGuard('target', queued)!().then(() => null, (error: unknown) => ({ error }));
    if (outcome === 'delivered') expect(rejection).toBeNull();
    else expect(rejection && isTaskActionRevoked(rejection.error)).toBe(outcome === 'revoked');
  });

  it.each([
    { name: 'cleared in memory after admission', dbClearedAt: null, memoryAfter: 2_000, expired: true },
    { name: 'older persisted boundary loaded late', dbClearedAt: 1_000, memoryAfter: 1_000, expired: false },
  ])('queued delivery when $name (expired=$expired)', async ({ dbClearedAt, memoryAfter, expired }) => {
    const h = scheduledFixture();
    Object.assign(h.caller, { clearedAt: dbClearedAt });
    const queued = input();
    await withToolCallAuthority(h.authorize, scheduledSend(), async () => bindTaskActionInput('target', queued));
    h.activeInput.clearBoundaryMs = memoryAfter;
    const delivery = expect(taskActionInputGuard('target', queued)!());
    if (expired) await delivery.rejects.toThrow('AUTHORIZATION_EXPIRED');
    else await delivery.resolves.toBeUndefined();
  });

  it.each([
    [new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'), true],
    [new Error('TASK_ACTION_AUTHORIZATION_REQUIRED'), true],
    [new Error('OWNER_SCOPE_CHANGED'), true],
    [Object.assign(new Error('revoked'), { code: 'GROUP_AUTHORIZATION_REQUIRED' }), true],
    [Object.assign(new Error('transport'), { code: 'GROUP_AUTHORIZATION_UNAVAILABLE' }), false],
    [new Error('DbClient not ready'), false],
  ])('classifies %s as revoked=%s', (error, revoked) => {
    expect(isTaskActionRevoked(error)).toBe(revoked);
  });

  it.each(['permission', 'account-transition', 'turn'] as const)('does not act or prompt if %s changes during review', async changed => {
    const h = scheduledFixture();
    h.runtime.reviewHostPermissionAction.mockImplementation(async () => {
      if (changed === 'permission') h.runtime.stablePermissionModeState.generation++;
      if (changed === 'account-transition') hostFacts.boundaryPending.mockReturnValue(true);
      if (changed === 'turn') h.runtime.getCurrentTurnOrigin = () => ({ kind: 'scheduler', runId: 'run-2' });
      return { verdict: 'ask' };
    });
    const effect = vi.fn(async () => 'sent');
    const result = await withToolCallAuthority(h.authorize, scheduledSend(), effect);
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain(changed === 'account-transition' ? 'HOST_NOT_READY' : 'TASK_ACTION_AUTHORIZATION_EXPIRED');
    expect(effect).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });
});

describe('Desktop owner input task actions', () => {
  it.each(['bypassPermissions', 'auto', 'ask', 'default', 'acceptEdits'])(
    'honors the live %s permission flow for helper and Orca without another confirmation', async permissionMode => {
      const h = desktopFixture('private');
      h.activeInput.permission = {
        permissionMode, planModeEnabled: false, isCurrent: () => true,
      };
      for (const [server, tool] of ownerWrites) {
        expect(getDesktopMcpToolApprovalPolicy({ serverName: server, toolName: tool }))
          .toBe('prompt-each-time');
        expect(await withToolCallAuthority(h.authorize, { ...call(tool), server }, async () => {
          expect(hasTaskActionAuthorization('companion')).toBe(true);
          const queued = input();
          bindTaskActionInput('target', queued);
          await taskActionInputGuard('target', queued)!();
          return 'changed';
        })).toBe('changed');
      }
      expect(h.confirm).not.toHaveBeenCalled();
    },
  );

  it.each(['unknown', 'plan', 'active-plan', 'stale', 'shared'])(
    'does not admit a runtime permission decision from %s state', async state => {
      const h = desktopFixture('automatic');
      h.activeInput.permission = {
        permissionMode: ['unknown', 'plan'].includes(state) ? state : 'auto',
        planModeEnabled: state === 'active-plan', isCurrent: () => state !== 'stale',
      };
      if (state === 'shared') h.caller.source = 'shared';
      const effect = vi.fn(async () => 'changed');
      expect(await withToolCallAuthority(h.authorize, call('set_session_runtime'), effect))
        .toMatchObject({ isError: true });
      expect(effect).not.toHaveBeenCalled();
      expect(h.confirm).not.toHaveBeenCalled();
    },
  );

  it.each(['bypassPermissions', 'auto', 'ask'])(
    'revokes the %s admission before execution but keeps its queued message when live permissions change', async permissionMode => {
      const h = desktopFixture('private');
      let current = true;
      h.activeInput.permission = {
        permissionMode, planModeEnabled: false, isCurrent: () => current,
      };
      const queued = input();
      const decision = await h.authorize(call('set_session_runtime'));
      const syncGuard = await withToolCallAuthority(h.authorize, call('send_to_session'), async () => {
        bindTaskActionInput('target', queued);
        return captureTaskActionSyncGuard()!;
      });
      if (!decision.ok || !decision.run || typeof syncGuard !== 'function') throw new Error('Missing admission');
      current = false;
      const effect = vi.fn(async () => 'changed');
      await expect(decision.run(effect)).rejects.toThrow('AUTHORIZATION_EXPIRED');
      await expect(taskActionInputGuard('target', queued)!()).resolves.toBeUndefined();
      expect(() => syncGuard()).toThrow('AUTHORIZATION_EXPIRED');
      expect(effect).not.toHaveBeenCalled();
    },
  );

  function orcaServer(h: ReturnType<typeof desktopFixture>) {
    const switchFocus = vi.fn(async () => ({ ok: true as const, workerId: 'worker' }));
    const unused = async (): Promise<never> => { throw new Error('Unexpected Orca operation'); };
    const sendToWorker = vi.fn<OrcaMcpDeps['sendToWorker']>(unused);
    const server = createOrcaMcpServer(
      {
        authorizeCall: h.authorize, switchFocus,
        startTeam: unused, createWorker: unused, listWorkers: unused,
        sendToWorker, interruptWorker: unused, listWorkerQueuedMessages: unused,
        updateWorkerQueuedMessage: unused, cancelWorkerQueuedMessage: unused,
        mergeWorkerQueuedMessages: unused, steerWorkerQueuedMessage: unused,
        moveWorkerQueuedMessage: unused,
        holdWorkerQueuedMessage: unused, releaseOwnQueueHold: unused,
        idleWorker: unused, endTeam: unused,
        archiveWorker: unused, updateWorker: unused, setWorkerRuntime: unused, listAvailableModels: unused,
        getWorkspaceInfo: unused,
        getWorkerStatus: unused, readWorker: unused,
      },
      { sessionId: 'companion', agentKind: 'codex', workingDir: '/tmp/test' },
    );
    const handlers = (server as unknown as {
      _registeredTools: Record<string, { handler(args: unknown): Promise<{ content: { text: string }[] }> }>;
    })._registeredTools;
    return { server, handlers, sendToWorker, switchFocus };
  }

  it.each([DB_TRANSPORT_OUTCOME_UNKNOWN, DB_RPC_CANCELLED, DB_TRANSPORT_NOT_SENT])(
    'keeps %s fail-closed across capture, admission and execution on the MCP wire', async code => {
      for (const phase of [1, 2, 3]) {
        const h = desktopFixture('private', () => 'zh-CN');
        const { server, sendToWorker } = orcaServer(h);
        const db = hostFacts.getDb();
        const failure = createDbTransportError(code, 'database check unavailable');
        expect(isTaskActionRevoked(failure)).toBe(false);
        const select = db.drizzle.select;
        let reads = 0;
        db.drizzle.select = () => {
          const query = select();
          const limit = query.limit;
          query.limit = async () => {
            if (++reads === phase) throw failure;
            return limit();
          };
          return query;
        };
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'task-admission-regression', version: '1.0' });
        try {
          await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
          const result = await client.callTool({ name: 'send_to_worker', arguments: { target_session_id: 'worker', message: 'hello' } });
          expect(result.isError).toBe(true);
          const content = result.content as Array<{ type: string; text: string }>;
          if (phase === 3) {
            expect(content).toEqual([{ type: 'text', text: failure.message }]);
          } else {
            expect(JSON.parse(content[0].text)).toMatchObject({
              ok: false,
              errorCode: phase === 1 ? 'CAPABILITY_NOT_AVAILABLE' : 'HOST_NOT_READY',
              data: { hint: expect.stringMatching(phase === 1 ? /暂时无法确认/ : /未执行.*暂时无法校验权限.*新回合/s) },
            });
          }
          expect(sendToWorker).not.toHaveBeenCalled();
          expect(h.confirm).not.toHaveBeenCalled();
          hostFacts.getDb.mockReturnValue(db);
          h.activeInput.key = 'new-owner-request';
          sendToWorker.mockResolvedValue({ ok: true, workerId: 'worker', workerSessionId: 'worker-session', agentKind: 'codex', wakeKind: 'queued',
            targetTitle: null, targetLastUserSendAt: null });
          const recovered = await client.callTool({ name: 'send_to_worker', arguments: { target_session_id: 'worker', message: 'hello' } });
          expect(recovered.isError).not.toBe(true);
          expect(JSON.parse((recovered.content as Array<{ text: string }>)[0].text)).toMatchObject({ ok: true });
          expect(sendToWorker).toHaveBeenCalledTimes(1);
        } finally { await client.close(); await server.close(); }
      }
    },
  );

  it.each([
    [undefined, /not executed.*cannot check.*new turn/is],
    ['ja', /not executed.*cannot check.*new turn/is],
    ['zh-CN', /未执行.*暂时无法校验权限.*新回合/s],
    ['zh-TW', /未執行.*暫時無法校驗權限.*新回合/s],
    ['zh-Hans-x-lzh', /未执行.*暂时无法校验权限.*新回合/s],
    ['zh-Hant-x-lzh', /未執行.*暫時無法校驗權限.*新回合/s],
  ] as const)('localizes a known DB admission failure for %s without exposing DB details', async (locale, hint) => {
    const h = desktopFixture('private', locale && (() => locale));
    const { server, handlers, sendToWorker } = orcaServer(h);
    const db = hostFacts.getDb();
    hostFacts.getDb.mockReturnValueOnce(db).mockImplementationOnce(() => {
      throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'private database diagnostic');
    });
    try {
      const result = await handlers.send_to_worker.handler({ target_session_id: 'worker', message: 'hello' });
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        ok: false, errorCode: 'HOST_NOT_READY', data: { hint: expect.stringMatching(hint) },
      });
      expect(result.content[0].text).not.toContain('private database diagnostic');
      expect(sendToWorker).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  it.each([
    [undefined, /not sent.*new turn/is],
    ['ja', /not sent.*new turn/is],
    ['zh-CN', /未发送.*新回合/s],
    ['zh-TW', /未送出.*新回合/s],
    ['zh-Hans-x-lzh', /未发送.*新回合/s],
    ['zh-Hant-x-lzh', /未送出.*新回合/s],
  ] as const)(
    'explains an unadmitted send_to_worker using the host locale %s', async (locale, hint) => {
      const h = desktopFixture('private', locale && (() => locale));
      const { server, handlers, sendToWorker } = orcaServer(h);
      const db = hostFacts.getDb();
      hostFacts.getDb.mockReturnValueOnce(db).mockImplementationOnce(() => { throw new Error('check unavailable'); });
      try {
        const result = await handlers.send_to_worker.handler({ target_session_id: 'worker', message: 'hello' });
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', data: { hint: expect.stringMatching(hint) },
        });
        expect(sendToWorker).not.toHaveBeenCalled();
      } finally { await server.close(); }
    },
  );

  it('guards switch_focus through the registered Orca entry without adding an owner confirmation', async () => {
    const h = desktopFixture('automatic');
    const { server, handlers, switchFocus } = orcaServer(h);
    const handler = handlers.switch_focus.handler;
    try {
      expect(await handler({ worker_id_or_label: 'worker' })).toMatchObject({ isError: true });
      expect(switchFocus).not.toHaveBeenCalled();
      h.activeInput.key = 'explicit-owner-request';
      h.activeInput.ownerInput = true;
      h.activeInput.automatic = false;
      expect(await handler({ worker_id_or_label: 'worker' })).not.toMatchObject({ isError: true });
      expect(switchFocus).toHaveBeenCalledExactlyOnceWith({
        leadSessionId: 'companion', workerIdOrLabel: 'worker',
      });
      expect(h.confirm).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it.each(['input', 'account'] as const)('invalidates a captured synchronous guard on %s replacement', async change => {
    const h = desktopFixture('private');
    const decision = await h.authorize(call('archive_sessions'));
    if (!decision.ok || !decision.run) throw new Error('Expected owner admission');
    const guard = await decision.run(async () => captureTaskActionSyncGuard()!);
    expect(() => guard()).not.toThrow();
    if (change === 'input') h.activeInput.key = 'replacement';
    if (change === 'account') hostFacts.boundaryPending.mockReturnValue(true);
    expect(() => guard()).toThrow();
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it(
    'accepts private owner input without a second confirmation, including downstream authorization',
    async () => {
      const h = desktopFixture('private');
      for (const [server, tool] of ownerWrites) {
        const result = await withToolCallAuthority(
          h.authorize,
          { ...call(tool), server },
          async () => {
            expect(hasTaskActionAuthorization('companion')).toBe(true);
            const queued = input();
            bindTaskActionInput('target', queued);
            await expect(taskActionInputGuard('target', queued)!()).resolves.toBeUndefined();
            return 'accepted';
          },
        );
        expect(result).toBe('accepted');
      }
      expect(h.confirm).not.toHaveBeenCalled();
      expect(hasTaskActionAuthorization('companion')).toBe(false);
    },
  );

  it('keeps automatic/forwarded input without a live permission flow restricted', async () => {
    const h = desktopFixture('automatic');
    const effect = vi.fn(async () => 'changed');
    for (const [server, tool] of ownerWrites)
      expect(
        await withToolCallAuthority(h.authorize, { ...call(tool), server }, effect),
      ).toMatchObject({ isError: true });
    expect(
      await withToolCallAuthority(h.authorize, call('get_task_digest'), async () => 'observed'),
    ).toBe('observed');
    expect(effect).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });
});

describe('Existing execution authority', () => {
  it.each(['source-only', 'cleared', 'deleted', 'bot-paused', 'archived'] as const)
  ('retains delivery scope across source-input rollover while rejecting %s revocation', async changed => {
    const h = desktopFixture('private');
    const decision = await h.authorize(call('send_to_session'));
    if (!decision.ok || !decision.run) throw new Error('missing admission');
    const guards = await decision.run(async () => ({
      mutation: captureTaskActionGuard()!, delivery: captureTaskActionDeliveryGuard()!,
    }));
    h.activeInput.key = 'next-owner-input';
    await expect(guards.mutation()).rejects.toThrow('AUTHORIZATION_EXPIRED');
    if (changed === 'cleared') Object.assign(h.caller, { clearedAt: 1 });
    if (changed === 'deleted') h.caller.status = 'deleted';
    if (changed === 'bot-paused') h.caller.botStatus = 'paused';
    if (changed === 'archived') Object.assign(h.caller, { archivedAt: 1 });
    if (changed === 'source-only') await expect(guards.delivery()).resolves.toBeUndefined();
    else await expect(guards.delivery()).rejects.toThrow('AUTHORIZATION_EXPIRED');
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('continues an ordinary Lead on a verified Worker report only within its active team', async () => {
    const h = desktopFixture('automatic');
    h.caller.botId = null;
    h.caller.source = 'desktop';
    h.activeInput.orcaSenderSessionId = 'worker-session';
    h.rows.team = { id: 'owned-active-team' };
    for (const tool of ['create_worker', 'send_to_worker', 'switch_focus', 'end_team']) {
      expect(
        await withToolCallAuthority(
          h.authorize,
          { ...call(tool), server: 'cindy_orca' },
          async () => 'continued',
        ),
      ).toBe('continued');
    }
    expect(await h.authorize(call('send_to_session'))).toMatchObject({ ok: false });
    const decision = await h.authorize({ ...call('send_to_worker'), server: 'cindy_orca' });
    h.rows.team = null;
    if (!decision.ok || !decision.run) throw new Error('missing scoped admission');
    const write = vi.fn(async () => 'changed');
    await expect(decision.run(write)).rejects.toThrow('AUTHORIZATION_EXPIRED');
    expect(await h.authorize({ ...call('create_worker'), server: 'cindy_orca' })).toMatchObject({
      ok: false,
    });
    h.rows.team = { id: 'owned-active-team' };
    h.activeInput.orcaSenderSessionId = undefined;
    expect(await h.authorize({ ...call('create_worker'), server: 'cindy_orca' })).toMatchObject({
      ok: false,
    });
    expect(write).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });
});

describe('dispatch receipt route', () => {
  const dispatched = () => {
    const h = desktopFixture('automatic');
    h.caller.botId = null;
    h.caller.source = 'desktop';
    h.activeInput.dispatcherSessionId = 'dispatcher';
    return h;
  };
  const reply = (args: Record<string, unknown>) => ({
    sessionId: 'companion', server: 'cindy_helper' as const, tool: 'send_to_session', args,
  });

  it('admits a reply to the dispatching task without a live permission flow and tags it as a receipt', async () => {
    const h = dispatched();
    for (const [target, status] of [['dispatcher', 'done'], ['local::dispatcher', 'blocked']] as const) {
      const seen = await withToolCallAuthority(h.authorize,
        reply({ target_session_id: target, message: 'Finished', receipt_status: status, delivery: 'queue', silent: false }),
        async () => ({
          receipt: readTaskActionDispatchReceipt('dispatcher', 'companion'),
          otherTarget: readTaskActionDispatchReceipt('elsewhere', 'companion'),
          otherSender: readTaskActionDispatchReceipt('dispatcher', 'someone-else'),
        }));
      expect(seen).toEqual({ receipt: { status }, otherTarget: undefined, otherSender: undefined });
    }
    expect(await withToolCallAuthority(h.authorize, reply({ target_session_id: 'dispatcher', message: 'Plain reply' }),
      async () => readTaskActionDispatchReceipt('dispatcher', 'companion'))).toEqual({});
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('keeps every other target, tool and extra argument behind the normal gate with a concrete reason', async () => {
    const h = dispatched();
    const effect = vi.fn(async () => 'changed');
    for (const request of [
      reply({ target_session_id: 'another-task', message: 'Hi' }),
      reply({ message: 'New work' }),
      reply({ target_session_id: 'device-2::dispatcher', message: 'Hi' }),
      reply({ target_session_id: 'dispatcher', message: 'Files', file_paths: ['/tmp/a'] }),
      reply({ target_session_id: 'dispatcher', message: 'Later', expires_at: '2026-12-01T10:00:00+08:00' }),
      { ...reply({ session_id: 'dispatcher', message: 'Change course' }), tool: 'steer_session' },
      { ...reply({ session_id: 'dispatcher' }), tool: 'stop_session_turn' },
    ]) {
      const decision = await h.authorize(request);
      expect(decision).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_REQUIRED' });
      expect(await withToolCallAuthority(h.authorize, request, effect)).toMatchObject({ isError: true });
    }
    const denied = await h.authorize(reply({ target_session_id: 'another-task', message: 'Hi' }));
    expect(denied).toMatchObject({ ok: false });
    if (denied.ok) throw new Error('expected denial');
    expect(denied.message).toContain('The task permission state is not available right now');
    expect(denied.message).toContain('target_session_id "dispatcher"');
    expect(effect).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('rejects a receipt status outside a reply to the dispatching task before any effect', async () => {
    const h = dispatched();
    const effect = vi.fn(async () => 'changed');
    for (const request of [
      reply({ target_session_id: 'another-task', message: 'Done', receipt_status: 'done' }),
      reply({ target_session_id: 'dispatcher', message: 'Done', receipt_status: 'maybe' }),
    ]) {
      expect(await h.authorize(request)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(await withToolCallAuthority(h.authorize, request, effect)).toMatchObject({ isError: true });
    }
    h.activeInput.dispatcherSessionId = undefined;
    h.activeInput.ownerInput = true;
    h.activeInput.automatic = false;
    const owner = await h.authorize(reply({ target_session_id: 'dispatcher', message: 'Done', receipt_status: 'done' }));
    expect(owner).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    if (owner.ok) throw new Error('expected rejection');
    expect(owner.message).toContain('this turn was not started by another task');
    expect(effect).not.toHaveBeenCalled();
  });

  it('expires the receipt admission once the dispatched input is no longer active', async () => {
    const h = dispatched();
    const decision = await h.authorize(reply({ target_session_id: 'dispatcher', message: 'Finished' }));
    if (!decision.ok || !decision.run) throw new Error('missing receipt admission');
    h.activeInput.key = 'next-input';
    const effect = vi.fn(async () => 'sent');
    await expect(decision.run(effect)).rejects.toThrow('AUTHORIZATION_EXPIRED');
    expect(effect).not.toHaveBeenCalled();
  });

  it.each([
    ['teammate', (h: ReturnType<typeof desktopFixture>) => { h.caller.botId = 'bot'; h.caller.source = 'bot'; }],
    ['automation', (h: ReturnType<typeof desktopFixture>) => { h.caller.source = 'scheduler'; }],
  ] as const)('opens the receipt route for Self Zone %s tasks', async (_kind, adjust) => {
    const h = dispatched();
    adjust(h);
    const effect = vi.fn(async () => 'sent');
    expect(await withToolCallAuthority(h.authorize, reply({ target_session_id: 'dispatcher', message: 'Finished' }), effect))
      .toBe('sent');
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('does not open the receipt route for shared tasks', async () => {
    const h = dispatched();
    h.caller.source = 'shared';
    const effect = vi.fn(async () => 'sent');
    expect(await withToolCallAuthority(h.authorize, reply({ target_session_id: 'dispatcher', message: 'Finished' }), effect))
      .toMatchObject({ isError: true });
    expect(effect).not.toHaveBeenCalled();
  });

  it('keeps an eligible reply on the receipt route when a permission snapshot changes after admission', async () => {
    const h = dispatched();
    let current = true;
    h.activeInput.permission = { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => current };
    const receipt = await h.authorize(reply({ target_session_id: 'dispatcher', message: 'Finished', receipt_status: 'done' }));
    const ordinary = await h.authorize(reply({ target_session_id: 'dispatcher', message: 'Finished', file_paths: ['/tmp/log'] }));
    if (!receipt.ok || !receipt.run || !ordinary.ok || !ordinary.run) throw new Error('missing admission');
    current = false;
    await expect(receipt.run(async () => ({
      receipt: readTaskActionDispatchReceipt('dispatcher', 'companion'),
      route: isTaskActionAdmittedByReceiptRoute(),
    }))).resolves.toEqual({ receipt: { status: 'done' }, route: true });
    const effect = vi.fn(async () => 'sent');
    await expect(ordinary.run(effect)).rejects.toThrow('AUTHORIZATION_EXPIRED');
    expect(effect).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('keeps the receipt tag when ordinary permissions admit the reply', async () => {
    const h = dispatched();
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    expect(await withToolCallAuthority(h.authorize,
      reply({ target_session_id: 'dispatcher', message: 'Failed', receipt_status: 'failed', file_paths: ['/tmp/log'] }),
      async () => [readTaskActionDispatchReceipt('dispatcher', 'companion'), isTaskActionAdmittedByReceiptRoute()]))
      .toEqual([{ status: 'failed' }, false]);
  });

  it.each([
    [{ permissionMode: 'auto', planModeEnabled: true, isCurrent: () => true }, 'Plan mode is on for this task.'],
    [{ permissionMode: 'plan', planModeEnabled: false, isCurrent: () => true }, 'The task permission mode "plan" does not cover task actions in automatic turns.'],
    [{ permissionMode: 'auto', planModeEnabled: false, isCurrent: () => false }, 'The task permission or plan mode is changing.'],
  ])('names the reason an automatic turn was blocked', async (permission, reason) => {
    const h = dispatched();
    h.activeInput.permission = permission;
    const decision = await h.authorize(reply({ target_session_id: 'another-task', message: 'Hi' }));
    if (decision.ok) throw new Error('expected denial');
    expect(decision.message).toContain(`Reason: ${reason}`);
  });

  it('names a shared task as the reason', async () => {
    const h = dispatched();
    h.caller.source = 'shared';
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const decision = await h.authorize(reply({ target_session_id: 'another-task', message: 'Hi' }));
    if (decision.ok) throw new Error('expected denial');
    expect(decision.message).toContain('This is a shared task');
  });
});

describe('teammate turn principal', () => {
  const live = (h: ReturnType<typeof desktopFixture>, permissionMode = 'bypassPermissions') => {
    h.activeInput.permission = { permissionMode, planModeEnabled: false, isCurrent: () => true };
  };
  const helper = (tool: string, args: Record<string, unknown>) => ({
    sessionId: 'companion', server: 'cindy_helper' as const, tool, args,
  });
  const ownerTaskWrites = [
    helper('send_to_session', { target_session_id: 'owner-task', message: 'Add a requirement' }),
    helper('steer_session', { session_id: 'owner-task', message: 'Change course' }),
    helper('stop_session_turn', { session_id: 'owner-task' }),
    helper('set_session_runtime', { session_id: 'owner-task', model: 'other' }),
    helper('send_to_session', { message: 'New work' }),
    helper('archive_sessions', { session_ids: ['owner-task'] }),
  ];

  it.each(['bypassPermissions', 'auto', 'ask'])('uses ordinary permissions without an extra provenance gate under %s', async mode => {
    const h = desktopFixture('automatic');
    live(h, mode);
    for (const request of [...ownerTaskWrites, { ...call('create_worker'), server: 'cindy_orca' as const }]) {
      const effect = vi.fn(async () => 'changed');
      const result = await withToolCallAuthority(h.authorize, request, effect);
      expect(result).toBe('changed');
      expect(effect).toHaveBeenCalledTimes(1);
    }
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('uses normal permissions for Orca writes without a second team allowlist', async () => {
    const h = desktopFixture('automatic');
    live(h);
    h.activeInput.orcaSenderSessionId = 'worker-session';
    h.rows.team = { id: 'team' };
    const orca = (tool: string) => ({ ...call(tool), server: 'cindy_orca' as const });
    expect(await withToolCallAuthority(h.authorize, orca('send_to_worker'), async () => 'changed')).toBe('changed');
    expect(await withToolCallAuthority(h.authorize, orca('start_team'), async () => 'changed')).toBe('changed');
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('admits verified owner IM speakers and former teammate-only actions under ordinary permissions', async () => {
    const h = desktopFixture('automatic');
    live(h, 'auto');
    releases.push(beginChannelToolScope({
      sessionId: 'companion', sessionInstanceId: 'instance-1',
      scope: { channel: 'wecom', botId: 'bot', laneUserId: 'user', chatId: 'chat', chatKind: 'group', requesterIsOwner: true, companion: true },
    }));
    for (const request of [
      ownerTaskWrites[0],
      helper('send_to_session', { message: 'Start a Full Access task' }),
      { sessionId: 'companion', server: 'cindy_scheduler' as const, tool: 'schedule_resume', args: { id: 'paused' } },
    ]) expect(await withToolCallAuthority(h.authorize, request, async () => 'changed')).toBe('changed');
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('denies non-owner IM speakers on companions from running task actions under ordinary permissions', async () => {
    const h = desktopFixture('automatic');
    live(h, 'auto');
    releases.push(beginChannelToolScope({
      sessionId: 'companion', sessionInstanceId: 'instance-1',
      scope: { channel: 'wecom', botId: 'bot', laneUserId: 'user', chatId: 'chat', chatKind: 'group', requesterIsOwner: false, companion: true },
    }));
    for (const request of [
      ownerTaskWrites[0],
      helper('send_to_session', { message: 'Start a Full Access task' }),
      { sessionId: 'companion', server: 'cindy_scheduler' as const, tool: 'schedule_resume', args: { id: 'paused' } },
    ]) {
      const result = await withToolCallAuthority(h.authorize, request, async () => 'changed');
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toContain('TASK_ACTION_AUTHORIZATION_REQUIRED');
    }
    expect(h.confirm).not.toHaveBeenCalled();
  });
});

describe('independent Desktop tool invocation', () => {
  it('rechecks an ordinary call without inheriting stale authorization or forcing its queue', async () => {
    const outer = fixture(true);
    const h = desktopFixture('private');
    h.caller.botId = null;
    h.caller.source = 'desktop';
    await withToolCallAuthority(outer.authorize, call('archive_sessions'), async () => {
      outer.revoke();
      const result = await withToolCallAuthority(h.authorize, {
        ...call('send_to_session'), sessionId: 'ordinary-task',
      }, async () => {
        await assertTaskActionCurrent();
        expect(hasTaskActionAuthorization()).toBe(false);
        return 'sent';
      });
      expect(result).toBe('sent');
      await expect(assertTaskActionCurrent()).rejects.toThrow('revoked');
    });
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('keeps concurrent admitted callers separate across awaits', async () => {
    const h = desktopFixture('private');
    let release!: () => void;
    const bothEntered = new Promise<void>((resolve) => { release = resolve; });
    let entered = 0;
    await Promise.all(['first-task', 'second-task'].map((sessionId) =>
      withToolCallAuthority(h.authorize, { ...call('send_to_session'), sessionId }, async () => {
        if (++entered === 2) release();
        await bothEntered;
        await assertTaskActionCurrent();
        expect(hasTaskActionAuthorization(sessionId)).toBe(true);
        expect(hasTaskActionAuthorization(sessionId === 'first-task' ? 'second-task' : 'first-task')).toBe(false);
      }),
    ));
    expect(entered).toBe(2);
    expect(hasTaskActionAuthorization()).toBe(false);
  });

  it('does not use a valid outer grant to bypass rejection of the current caller', async () => {
    const outer = fixture(true);
    const h = desktopFixture('automatic');
    const effect = vi.fn(async () => 'sent');
    await withToolCallAuthority(outer.authorize, call('archive_sessions'), async () => {
      const result = await withToolCallAuthority(h.authorize, call('send_to_session'), effect);
      expect(JSON.stringify(result)).toContain('TASK_ACTION_AUTHORIZATION_REQUIRED');
      expect(effect).not.toHaveBeenCalled();
      expect(hasTaskActionAuthorization('companion')).toBe(true);
    });
  });
});

describe('restorable local task action delivery authorization', () => {
  it('captures local baseline for non-group desktop sessions and re-verifies against live DB across restarts', async () => {
    const h = desktopFixture('automatic');
    h.caller.role = 'canonical';
    h.caller.botId = null;
    h.caller.source = 'desktop';
    h.caller.clearedAt = 1_700_000_000_000 as unknown as null;
    h.activeInput.clearBoundaryMs = 1_700_000_000_000;
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const queued = input();
    queued.origin = { kind: 'session', senderSessionId: 'sender-task', displayText: 'Approved body' };

    await withToolCallAuthority(h.authorize, { ...call('send_to_session'), sessionId: 'sender-task' }, async () => {
      bindTaskActionInput('target-task', queued);
    });

    const persistedAuth = readPersistedLocalTaskActionAuth('target-task', queued);
    expect(persistedAuth).toMatchObject({
      senderSessionId: 'sender-task',
      senderClearedAt: 1_700_000_000_000,
      senderClearBoundaryMs: 1_700_000_000_000,
    });
    expect(persistedAuth?.textDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(readPersistedLocalTaskActionAuth('other-target', queued)).toBeUndefined();
    expect(readPersistedLocalTaskActionAuth('target-task', { ...queued, text: 'tampered' })).toBeUndefined();

    const restoredItem = JSON.parse(JSON.stringify(queued)) as AgentInputQueuedMessage;
    let senderClearBoundaryMs: number | null = 1_700_000_000_000;
    const restoredGuard = createRestoredLocalTaskActionDeliveryGuard('target-task', persistedAuth!, {
      getSenderClearBoundaryMs: () => senderClearBoundaryMs,
    });
    expect(restoredGuard).toBeDefined();
    bindTaskActionInput('target-task', restoredItem, restoredGuard);
    expect(readPersistedLocalTaskActionAuth('target-task', restoredItem)).toEqual(persistedAuth);
    await expect(taskActionInputGuard('target-task', restoredItem)!()).resolves.toBeUndefined();

    const retryCopy: AgentInputQueuedMessage = {
      ...restoredItem,
      clientId: 'retry-copy-id',
      chatMessage: { ...restoredItem.chatMessage, clientId: 'retry-copy-id' },
    };
    const propagated = taskActionInputGuard('target-task', restoredItem);
    expect(propagated).toBeDefined();
    bindTaskActionInput('target-task', retryCopy, propagated);
    const retryAuth = readPersistedLocalTaskActionAuth('target-task', retryCopy);
    expect(retryAuth?.senderSessionId).toBe('sender-task');
    expect(retryAuth?.textDigest).not.toBe(persistedAuth?.textDigest);

    const acceptedCopy = acceptTaskActionRecoveryCopy(restoredItem, { ...restoredItem });
    expect(readPersistedLocalTaskActionAuth('target-task', acceptedCopy)).toBeUndefined();

    senderClearBoundaryMs = 1_700_000_000_001;
    await expect(taskActionInputGuard('target-task', restoredItem)!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it.each(['deleted', 'cleared', 'bot-paused', 'bot-archived', 'bot-unlinked', 'bot-omitted', 'group-role', 'orca-changed', 'owner-changed'] as const)(
    'revokes restored local task action guard when %s occurs',
    async (mutation) => {
      const h = desktopFixture('automatic');
      h.caller.role = 'canonical';
      h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
      if (mutation === 'orca-changed') {
        h.caller.botId = null;
        h.caller.source = 'desktop';
        h.activeInput.permission = undefined;
        h.activeInput.orcaSenderSessionId = 'worker-1';
        h.rows.team = { id: 'team-1' };
      }
      if (mutation === 'bot-omitted') {
        h.caller.botId = null;
        h.caller.source = 'desktop';
      }
      const queued = input();
      await withToolCallAuthority(
        h.authorize,
        mutation === 'orca-changed'
          ? { sessionId: 'lead-task', server: 'cindy_orca' as const, tool: 'send_to_worker', args: { message: 'go' } }
          : { ...call('send_to_session'), sessionId: 'companion' },
        async () => {
          bindTaskActionInput('target', queued);
        },
      );
      const auth = readPersistedLocalTaskActionAuth('target', queued);
      expect(auth).toBeDefined();
      const restored = JSON.parse(JSON.stringify(queued)) as AgentInputQueuedMessage;
      const guard = createRestoredLocalTaskActionDeliveryGuard('target', auth!, { getSenderClearBoundaryMs: () => null });
      expect(guard).toBeDefined();
      bindTaskActionInput('target', restored, guard);

      if (mutation === 'deleted') h.caller.status = 'deleted';
      if (mutation === 'cleared') h.caller.clearedAt = 1_700_000_123_000 as unknown as null;
      if (mutation === 'bot-paused') h.caller.botStatus = 'paused';
      if (mutation === 'bot-archived') h.caller.archivedAt = 1_700_000_123_000 as unknown as null;
      if (mutation === 'bot-unlinked') h.caller.botId = null;
      if (mutation === 'bot-omitted') {
        h.caller.botId = 'bot';
        h.caller.botStatus = 'paused';
      }
      if (mutation === 'group-role') h.caller.role = 'group';
      if (mutation === 'orca-changed') h.rows.team = { id: 'team-2' };
      if (mutation === 'owner-changed') hostFacts.getDb.mockReturnValue({});

      const err = await taskActionInputGuard('target', restored)!().then(() => null, (error: unknown) => error);
      expect(err).toBeInstanceOf(TaskActionAuthorizationError);
      expect(isTaskActionRevoked(err)).toBe(true);
    },
  );

  it('keeps transient account boundary pending non-revoking and rejects restore while DB is unavailable or switched', async () => {
    const h = desktopFixture('automatic');
    h.caller.role = 'canonical';
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const queued = input();
    await withToolCallAuthority(h.authorize, call('send_to_session'), async () => {
      bindTaskActionInput('target', queued);
    });
    const auth = readPersistedLocalTaskActionAuth('target', queued)!;
    const restored = JSON.parse(JSON.stringify(queued)) as AgentInputQueuedMessage;
    const activeDb = hostFacts.getDb();
    const guard = createRestoredLocalTaskActionDeliveryGuard('target', auth, {
      getSenderClearBoundaryMs: () => null,
      expectedDb: activeDb,
    });
    bindTaskActionInput('target', restored, guard);

    hostFacts.boundaryPending.mockReturnValue(true);
    const err = await taskActionInputGuard('target', restored)!().then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('HOST_NOT_READY');
    expect(isTaskActionRevoked(err)).toBe(false);
    expect(() => createRestoredLocalTaskActionDeliveryGuard('target', auth, {
      getSenderClearBoundaryMs: () => null,
      expectedDb: activeDb,
    })).toThrow('HOST_NOT_READY');

    hostFacts.boundaryPending.mockReturnValue(false);
    hostFacts.getDb.mockReturnValue(null);
    expect(() => createRestoredLocalTaskActionDeliveryGuard('target', auth, {
      getSenderClearBoundaryMs: () => null,
      expectedDb: activeDb,
    })).toThrow('HOST_NOT_READY');

    hostFacts.getDb.mockReturnValue({});
    expect(() => createRestoredLocalTaskActionDeliveryGuard('target', auth, {
      getSenderClearBoundaryMs: () => null,
      expectedDb: activeDb,
    })).toThrow('OWNER_SCOPE_CHANGED');
  });

  it('keeps the persisted digest of queued task messages stable and binds the group reply flag', () => {
    const baseline = { senderSessionId: 'sender-a', senderClearedAt: null, senderClearBoundaryMs: null };
    const queued: AgentInputQueuedMessage = {
      clientId: 'queued-before-upgrade',
      text: 'Approved body',
      persistedContent: 'Approved body',
      chatMessage: { clientId: 'queued-before-upgrade', role: 'user', content: 'Approved body' },
      origin: { kind: 'session', senderSessionId: 'sender-a', displayText: 'Approved body' },
      taskActionRequiresAuthorization: true,
    } as AgentInputQueuedMessage;
    const flagged: AgentInputQueuedMessage = {
      ...queued,
      origin: { kind: 'session', senderSessionId: 'sender-a', displayText: 'Approved body', groupReplyUnavailable: true },
    };
    const digest = localTaskActionAuthDigest('target', queued, baseline);
    expect(digest).toBe('230465bd26aa2574e82de82c24c9fe7035874d376177aa0ff5f88dacc7791cd7');
    expect(localTaskActionAuthDigest('target', flagged, baseline)).not.toBe(digest);
  });

  it('rejects digest mismatch when baseline sender or item metadata is altered and excludes botTaskCoordination', async () => {
    const h = desktopFixture('automatic');
    h.caller.role = 'canonical';
    h.caller.botId = null;
    h.caller.source = 'desktop';
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const queued = input();
    queued.origin = { kind: 'session', senderSessionId: 'sender-a', displayText: 'Approved body' };
    await withToolCallAuthority(h.authorize, { ...call('send_to_session'), sessionId: 'sender-a' }, async () => {
      bindTaskActionInput('target', queued);
    });
    const auth = readPersistedLocalTaskActionAuth('target', queued)!;
    expect(localTaskActionAuthDigest('target', queued, { ...auth, senderSessionId: 'sender-b' })).not.toBe(auth.textDigest);
    expect(localTaskActionAuthDigest('target', { ...queued, silent: true }, auth)).not.toBe(auth.textDigest);
    expect(readPersistedLocalTaskActionAuth('target', { ...queued, silent: true })).toBeUndefined();
    for (const tampered of [
      { ...queued, persistedContent: 'tampered persisted content' },
      { ...queued, sessionRefs: [{ sessionId: 'other-task' }] },
      { ...queued, mentions: [{ type: 'file' as const, name: 'other', path: '/other' }] },
      { ...queued, chatMessage: { ...queued.chatMessage, content: 'tampered rich content' } },
      { ...queued, origin: { ...queued.origin, displayText: 'tampered visible text' } },
    ]) {
      expect(localTaskActionAuthDigest('target', tampered, auth)).not.toBe(auth.textDigest);
      expect(readPersistedLocalTaskActionAuth('target', tampered)).toBeUndefined();
    }

    const withInlineImage: AgentInputQueuedMessage = {
      ...input(),
      chatMessage: {
        ...input().chatMessage,
        images: [{ base64: 'aW1hZ2U=', mimeType: 'image/png' } as never],
      },
      origin: { kind: 'session', senderSessionId: 'sender-a', displayText: 'Approved body' },
    };
    await withToolCallAuthority(h.authorize, { ...call('send_to_session'), sessionId: 'sender-a' }, async () => {
      bindTaskActionInput('target', withInlineImage);
    });
    expect(readPersistedLocalTaskActionAuth('target', withInlineImage)).toBeUndefined();
    await expect(taskActionInputGuard('target', withInlineImage)!()).resolves.toBeUndefined();

    const coordinated: AgentInputQueuedMessage = {
      ...input(),
      botTaskCoordination: {
        kind: 'wake',
        taskId: 'task-1',
        botId: 'bot-1',
        runId: 'run-1',
        originDeviceId: 'peer',
      } as unknown as NonNullable<AgentInputQueuedMessage['botTaskCoordination']>,
      origin: { kind: 'session', senderSessionId: 'peer::sender', displayText: 'Approved body' },
    };
    await withToolCallAuthority(h.authorize, { ...call('send_to_session'), sessionId: 'sender-a' }, async () => {
      bindTaskActionInput('target', coordinated);
    });
    expect(readPersistedLocalTaskActionAuth('target', coordinated)).toBeUndefined();
  });

  it('rebinds an edited local item to the full delivery guard instead of a weaker closure', async () => {
    const h = desktopFixture('automatic');
    h.caller.role = 'canonical';
    h.caller.botId = null;
    h.caller.source = 'desktop';
    h.activeInput.clearBoundaryMs = 1_700_000_000_000;
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const queued = input();
    queued.origin = { kind: 'session', senderSessionId: 'sender-task', displayText: 'Approved body' };
    await withToolCallAuthority(h.authorize, { ...call('send_to_session'), sessionId: 'sender-task' }, async () => {
      bindTaskActionInput('target-task', queued);
    });
    const originalAuth = readPersistedLocalTaskActionAuth('target-task', queued)!;
    const edited = {
      ...queued,
      text: 'Edited body',
      persistedContent: 'Edited body',
      chatMessage: { ...queued.chatMessage, content: 'Edited body' },
    };
    const onSettled = vi.fn(async () => {});
    const onRecordedDispatchRejected = vi.fn();
    const rebind = taskActionInputEditGuard('target-task', edited);
    expect(rebind).toBeDefined();
    bindTaskActionInput('target-task', edited, preserveLocalTaskActionDeliveryGuard(async () => {
      await rebind!();
    }, Object.assign(rebind!, { onSettled, onRecordedDispatchRejected })));
    const editedAuth = readPersistedLocalTaskActionAuth('target-task', edited)!;
    expect(editedAuth.textDigest).not.toBe(originalAuth.textDigest);
    await expect(taskActionInputGuard('target-task', edited)!()).resolves.toBeUndefined();
    h.activeInput.clearBoundaryMs = 1_700_000_000_001;
    await expect(taskActionInputGuard('target-task', edited)!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await settleTaskActionInput(edited);
    expect(onSettled).toHaveBeenCalledOnce();
    notifyRecordedTaskActionDispatchRejected(edited);
    expect(onRecordedDispatchRejected).toHaveBeenCalledOnce();
  });

  it('does not rebind an item without a local delivery baseline', () => {
    const queued = input();
    queued.origin = { kind: 'session', senderSessionId: 'peer::sender', displayText: 'Approved body' };
    bindTaskActionInput('target-task', queued, async () => {});
    expect(taskActionInputEditGuard('target-task', { ...queued, text: 'Edited body' })).toBeUndefined();
  });

  it('preserves delivery callbacks when rebuilding a task-action guard', async () => {
    const onSettled = vi.fn(async () => {});
    const onRecordedDispatchRejected = vi.fn();
    const queued = input();
    const guard = Object.assign(async () => {}, { onSettled, onRecordedDispatchRejected });
    bindTaskActionInput('target', queued, guard);

    const rebuilt = taskActionInputGuard('target', queued)!;
    await settleTaskActionInput(queued);
    notifyRecordedTaskActionDispatchRejected(queued);
    await rebuilt();

    expect(onSettled).toHaveBeenCalledOnce();
    expect(onRecordedDispatchRejected).toHaveBeenCalledOnce();
  });

  it('preserves delivery callbacks when copying a live guard', async () => {
    const onSettled = vi.fn(async () => {});
    const onRecordedDispatchRejected = vi.fn();
    const source = Object.assign(async () => {}, { onSettled, onRecordedDispatchRejected });
    const wrapped = copyTaskActionDeliveryCallbacks(
      Object.assign(async () => {}, { onSettled, onRecordedDispatchRejected }),
      source,
    );
    await wrapped.onSettled?.();
    wrapped.onRecordedDispatchRejected?.();
    expect(onSettled).toHaveBeenCalledOnce();
    expect(onRecordedDispatchRejected).toHaveBeenCalledOnce();
  });

  it('preserves local task action baseline across Host controlSession retry only when no external beforeMutation or plugin is present', async () => {
    const h = desktopFixture('automatic');
    h.caller.role = 'canonical';
    h.caller.botId = null;
    h.caller.source = 'desktop';
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const capturedGuards: Array<Parameters<typeof bindTaskActionInput>[2]> = [];
    const control = createSessionControlService({
      sessionExists: async () => true,
      getLiveSession: () => null,
      assertExternalInputAllowed: async () => {},
      runSessionAction: async ({ beforeDelivery }: { beforeDelivery?: Parameters<typeof bindTaskActionInput>[2] }) => {
        capturedGuards.push(beforeDelivery);
        return { ok: true, result: {} };
      },
    } as unknown as SessionControlServiceDeps);

    await withToolCallAuthority(h.authorize, { ...call('control_session'), sessionId: 'sender-a' }, async () => {
      await control.controlSession({
        targetSessionId: 'target',
        action: 'retry',
        beforeMutation: async () => {},
        preserveLocalTaskActionBaseline: true,
      });
      await control.controlSession({
        targetSessionId: 'target',
        action: 'retry',
        beforeMutation: async () => {},
      });
    });

    const hostRetryItem = input();
    const externalRetryItem = input();
    bindTaskActionInput('target', hostRetryItem, capturedGuards[0]);
    bindTaskActionInput('target', externalRetryItem, capturedGuards[1]);
    expect(readPersistedLocalTaskActionAuth('target', hostRetryItem)?.senderSessionId).toBe('sender-a');
    expect(readPersistedLocalTaskActionAuth('target', externalRetryItem)).toBeUndefined();
  });

  it('does not emit restorable local auth for group-lane, plugin, remote, or custom-wrapped guards', async () => {
    const h = desktopFixture('group');
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const groupItem = input();
    await withToolCallAuthority(h.authorize, call('send_to_session'), async () => {
      bindTaskActionInput('target', groupItem);
    });
    expect(readPersistedLocalTaskActionAuth('target', groupItem)).toBeUndefined();

    const pluginItem = input();
    const pluginDecision = admitPluginTaskAction(
      {
        sessionId: undefined,
        caller: { kind: 'plugin', pluginId: 'ext-plugin', dataOwnerId: 'owner', ownerGeneration: 1 },
        server: 'cindy_helper',
        tool: 'send_to_session',
        args: {},
      },
      () => {},
    );
    expect(pluginDecision.ok).toBe(true);
    if (!pluginDecision.ok || !pluginDecision.run) throw new Error('expected plugin grant');
    await pluginDecision.run(async () => {
      bindTaskActionInput('target', pluginItem);
    });
    expect(readPersistedLocalTaskActionAuth('target', pluginItem)).toBeUndefined();

    const hLocal = desktopFixture('automatic');
    hLocal.caller.role = 'canonical';
    hLocal.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const remoteItem: AgentInputQueuedMessage = {
      ...input(),
      clientId: 'remote-task-action:receipt-1',
      origin: { kind: 'session', senderSessionId: 'peer::sender', displayText: 'Approved body' },
    };
    const customWrappedItem = input();
    await withToolCallAuthority(hLocal.authorize, call('send_to_session'), async () => {
      bindTaskActionInput('target', remoteItem);
      const liveGuard = captureTaskActionDeliveryGuard()!;
      bindTaskActionInput('target', customWrappedItem, async () => { await liveGuard(); });
    });
    expect(readPersistedLocalTaskActionAuth('target', remoteItem)).toBeUndefined();
    expect(readPersistedLocalTaskActionAuth('target', customWrappedItem)).toBeUndefined();

    const reboundItem = input();
    await withToolCallAuthority(hLocal.authorize, call('send_to_session'), async () => {
      bindTaskActionInput('target', reboundItem);
    });
    expect(readPersistedLocalTaskActionAuth('target', reboundItem)).toBeDefined();
    bindTaskActionInput('target', reboundItem, async () => {});
    expect(readPersistedLocalTaskActionAuth('target', reboundItem)).toBeUndefined();
  });

  it('directs a guest avatar request to the group assistant or the caller’s own buddy', async () => {
    const h = desktopFixture('automatic');
    Object.assign(h.caller, { role: 'group', routeKey: 'group:g1:access:tools:1:policy:auto' });
    h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    const result = await withToolCallAuthority(h.authorize, call('set_group_avatar'), async () => 'changed');
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('自己的伙伴');
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('denies runtime-permission bypass and receiptRoute for Cloud Group guest and Plugin IM guest lanes while allowing owner lanes', async () => {
    const pluginHash = 'f'.repeat(64);
    for (const guestLane of [
      { role: 'group', routeKey: 'group:g1:access:tools:1:policy:auto' },
      { role: 'group', routeKey: 'group:g1:access:chat:1' },
      { role: 'group', routeKey: 'group:g1:unknown' },
      { role: 'channel', routeKey: `im:plugin:abcdef123456:guest:${pluginHash}` },
    ]) {
      const h = desktopFixture('automatic');
      h.caller.role = guestLane.role;
      Object.assign(h.caller, { routeKey: guestLane.routeKey });
      h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
      h.activeInput.dispatcherSessionId = 'target';
      h.confirm.mockResolvedValue(false);
      const result = await withToolCallAuthority(
        h.authorize,
        {
          ...call('send_to_session'),
          args: { target_session_id: 'target', message: 'reply', receipt_status: 'done' },
        },
        async () => 'sent',
      );
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toContain('TASK_ACTION_AUTHORIZATION_REQUIRED');
      expect(h.confirm).not.toHaveBeenCalled();
    }

    for (const ownerLane of [
      { role: 'group', routeKey: 'group:g1' },
      { role: 'group', routeKey: 'group:g1:plan:p1' },
      { role: 'group', routeKey: 'group:g1:access:owner:1' },
      { role: 'channel', routeKey: `im:plugin:abcdef123456:owner:${pluginHash}` },
    ]) {
      const h = desktopFixture('automatic');
      h.caller.role = ownerLane.role;
      Object.assign(h.caller, { routeKey: ownerLane.routeKey });
      h.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
      h.confirm.mockResolvedValue(false);
      const result = await withToolCallAuthority(h.authorize, call('send_to_session'), async () => 'sent');
      expect(result).toBe('sent');
      expect(h.confirm).not.toHaveBeenCalled();
    }
  });

  it('denies shared-task guests, non-account-scoped coordinator guests, and non-owner or revoked channel scopes on desktop tasks', async () => {
    for (const automatic of [true, false]) {
      const hShared = desktopFixture(automatic ? 'automatic' : 'private');
      hShared.caller.botId = null;
      hShared.caller.source = 'desktop';
      hShared.caller.role = 'canonical';
      hShared.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
      hShared.confirm.mockResolvedValue(false);
      const releaseSharedGuest = markSharedGuestSteer({ id: 'companion', instanceId: 'instance-1' });
      try {
        const sharedResult = await withToolCallAuthority(hShared.authorize, call('send_to_session'), async () => 'sent');
        expect(sharedResult).toMatchObject({ isError: true });
        expect(JSON.stringify(sharedResult)).toContain('TASK_ACTION_AUTHORIZATION_REQUIRED');
        expect(hShared.confirm).not.toHaveBeenCalled();
      } finally {
        releaseSharedGuest();
      }
      const ownerAfterRelease = await withToolCallAuthority(hShared.authorize, call('send_to_session'), async () => 'sent');
      expect(ownerAfterRelease).toBe('sent');
    }

    const hUnscoped = desktopFixture('automatic');
    hUnscoped.caller.botId = null;
    hUnscoped.caller.source = 'desktop';
    hUnscoped.caller.role = 'canonical';
    Object.assign(hUnscoped.activeInput, { accountScoped: false });
    hUnscoped.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    hUnscoped.confirm.mockResolvedValue(false);
    const unscopedResult = await withToolCallAuthority(hUnscoped.authorize, call('send_to_session'), async () => 'sent');
    expect(unscopedResult).toMatchObject({ isError: true });
    expect(JSON.stringify(unscopedResult)).toContain('TASK_ACTION_AUTHORIZATION_REQUIRED');
    expect(hUnscoped.confirm).not.toHaveBeenCalled();

    for (const automatic of [true, false]) {
      const hChannelGuest = desktopFixture(automatic ? 'automatic' : 'private');
      hChannelGuest.caller.botId = null;
      hChannelGuest.caller.source = 'feishu';
      hChannelGuest.caller.role = 'canonical';
      hChannelGuest.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
      hChannelGuest.confirm.mockResolvedValue(false);
      const releaseGuestChannel = beginChannelToolScope({
        sessionId: 'companion',
        sessionInstanceId: 'instance-1',
        scope: {
          channel: 'wechat',
          botId: 'bot-wx',
          laneUserId: 'wx-guest',
          chatId: 'wx-guest',
          chatKind: 'direct',
          requesterIsOwner: false,
          companion: false,
        },
      });
      try {
        const guestChannelResult = await withToolCallAuthority(hChannelGuest.authorize, call('send_to_session'), async () => 'sent');
        expect(guestChannelResult).toMatchObject({ isError: true });
        expect(JSON.stringify(guestChannelResult)).toContain('TASK_ACTION_AUTHORIZATION_REQUIRED');
        expect(hChannelGuest.confirm).not.toHaveBeenCalled();
      } finally {
        releaseGuestChannel();
      }
    }

    let scopeValid = true;
    const hChannelRevoke = desktopFixture('automatic');
    hChannelRevoke.caller.botId = null;
    hChannelRevoke.caller.source = 'wechat';
    hChannelRevoke.caller.role = 'canonical';
    Object.assign(hChannelRevoke.activeInput, { accountScoped: false });
    hChannelRevoke.activeInput.permission = { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true };
    hChannelRevoke.confirm.mockResolvedValue(false);
    releases.push(
      beginChannelToolScope({
        sessionId: 'companion',
        sessionInstanceId: 'instance-1',
        scope: {
          channel: 'wechat',
          botId: 'bot-wx',
          laneUserId: 'wx-owner',
          chatId: 'wx-owner',
          chatKind: 'direct',
          requesterIsOwner: true,
          companion: false,
          assertCurrent: () => {
            if (!scopeValid) throw new Error('WECHAT_SCOPE_CHANGED');
          },
        },
      }),
    );
    await expect(
      withToolCallAuthority(hChannelRevoke.authorize, call('send_to_session'), async () => {
        scopeValid = false;
        await assertTaskActionCurrent();
        return 'sent';
      }),
    ).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it('keeps AgentInputCoordinator.isActiveInputAccountScoped false for cloud group guests, plugin IM guest relays, and peer-inbox plugins', async () => {
    const makeCoord = () =>
      new AgentInputCoordinator({
        closeSessionForRebuild: async () => {},
        sendToAgent: async () => {
          throw new Error('unexpected send');
        },
        steerToAgent: async () => {},
        abortSession: async () => {},
        isTurnRunning: () => true,
        isLiveTurnRunning: () => true,
        hasPendingInteraction: () => false,
        getAgentKind: () => 'claude-code',
        getSdkSessionId: async () => 'sdk',
        createUserMessage: vi.fn<AgentInputCoordinatorDeps['createUserMessage']>(),
        touchUserSend: vi.fn<AgentInputCoordinatorDeps['touchUserSend']>(),
        emitProjection: () => {},
      });

    const cases: Array<{ name: string; item: AgentInputQueuedMessage; expected: boolean; deniedSurface?: string }> = [
      {
        name: 'cloud-group-guest-companion',
        deniedSurface: 'cloud-group',
        item: { ...input(), clientId: 'bot-group:g1:t1:b1', channelGuestInput: true, autoReviewUserText: '' },
        expected: false,
      },
      {
        name: 'cloud-group-guest-retry',
        deniedSurface: 'cloud-group',
        item: { ...input(), clientId: 'retry-1', retrySourceClientId: 'bot-group:g1:t1:b1', channelGuestInput: true, autoReviewUserText: '' },
        expected: false,
      },
      {
        name: 'cloud-group-guest-assistant',
        deniedSurface: 'cloud-group',
        item: {
          ...input(),
          clientId: 'group-cindy:g1:1',
          channelGuestInput: true,
          autoReviewUserText: undefined,
          origin: {
            kind: 'session',
            senderSessionId: '',
            displayText: 'guest msg',
            groupRequest: { groupId: 'g1', groupName: 'G', speakerId: 'u2', speakerName: 'Guest', messageId: 'm1' },
          },
        },
        expected: false,
      },
      {
        name: 'plugin-im-guest-relay',
        deniedSurface: 'im-bot',
        item: {
          ...input(),
          sourcePlugin: {
            pluginId: 'ext-wechat',
            name: 'WeChat',
            relay: { platform: 'wechat', chatType: 'group', sender: { id: 'u2', name: 'Guest', isOwner: false } },
          },
        },
        expected: false,
      },
      {
        name: 'peer-inbox-plugin',
        item: {
          ...input(),
          sourcePlugin: peerSourcePlugin('actor-9', 'Other Cindy'),
        },
        expected: false,
      },
      {
        name: 'peer-inbox-plugin-reply',
        item: {
          ...input(),
          sourcePlugin: peerSourcePlugin('actor-9', 'Other Cindy', true),
        },
        expected: false,
      },
      {
        name: 'cloud-group-owner-attachment-only',
        item: { ...input(), clientId: 'bot-group:g1:t2:b1', autoReviewUserText: '' },
        expected: true,
      },
      {
        name: 'local-group-owner-companion',
        item: { ...input(), clientId: 'bot-group:g1:t3:b1', autoReviewUserText: undefined },
        expected: true,
      },
      {
        name: 'cloud-group-owner-companion',
        item: { ...input(), clientId: 'bot-group:g1:t4:b1', autoReviewUserText: 'owner request' },
        expected: true,
      },
      {
        name: 'plugin-im-owner-relay',
        item: {
          ...input(),
          sourcePlugin: {
            pluginId: 'ext-wechat',
            name: 'WeChat',
            relay: { platform: 'wechat', chatType: 'direct', sender: { id: 'u1', name: 'Owner', isOwner: true } },
          },
        },
        expected: true,
      },
      {
        name: 'ordinary-self-turn',
        item: { ...input(), clientId: 'self-1', autoReviewUserText: 'run task' },
        expected: true,
      },
    ];

    for (const testCase of cases) {
      const coord = makeCoord();
      const sessionId = `sess-${testCase.name}`;
      await coord.steer(sessionId, testCase.item);
      expect(coord.isActiveInputAccountScoped(sessionId), testCase.name).toBe(testCase.expected);
      if (testCase.deniedSurface) {
        const h = desktopFixture('automatic');
        h.caller.botId = null;
        h.caller.source = 'desktop';
        Object.assign(h.activeInput, readTaskActionInput(sessionId, () => undefined, coord));
        const decision = await h.authorize({ ...call('send_to_session'), sessionId });
        expect(decision, testCase.name).toMatchObject({
          ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_REQUIRED',
          message: expect.stringContaining(`External surface "${testCase.deniedSurface}"`),
        });
      }
    }
  });
});

describe('group attachment confirmation', () => {
  async function prepare(tool: string, groupId: string, isExternal: boolean | undefined, onLookup?: () => void) {
    const thread = tool === 'reply_group_thread';
    const target = { sessionId: 'companion', teammateId: 'partner', groupId, threadRootId: thread ? 'root' : undefined };
    const receipt = await issueAttachmentRef({
      ...target, source: { kind: 'private', name: 'report.pdf', read: async () => Buffer.from('%PDF-1.4') },
      lookup: async (sessionId, group, message) => {
        onLookup?.();
        return { ...target, sessionId, groupId: group, groupName: group, isExternal, threadTitle: message ? 'Report' : undefined };
      },
    });
    if (!receipt.ok) throw new Error(receipt.errorCode);
    return { ...call(tool), args: { group_id: groupId, ...(thread ? { target_message_id: 'root' } : {}),
      attachment_refs: [receipt.ref], isExternal: false } };
  }

  describe.each(['send_group_message', 'reply_group_thread'])('scheduled attachment %s', tool => {
    it('refuses an external group without a raw confirmation', async () => {
      const h = scheduledFixture();
      h.runtime.reviewHostPermissionAction.mockResolvedValue({ verdict: 'ask' });
      expect(await h.authorize(await prepare(tool, 'outside', true))).toMatchObject({ ok: false, errorCode: 'EXTERNAL_GROUP' });
      expect(h.confirm).not.toHaveBeenCalled();
    });

    it.each(['ask', 'allow'] as const)('shows only the attachment summary after %s', async verdict => {
      const h = scheduledFixture();
      h.runtime.reviewHostPermissionAction.mockResolvedValue({ verdict });
      const request = await prepare(tool, 'inside', false);
      expect(await withToolCallAuthority(h.authorize, request, async () => 'sent')).toBe('sent');
      expect(h.runtime.reviewHostPermissionAction).toHaveBeenCalledTimes(1);
      expect(h.confirm).toHaveBeenCalledTimes(1);
      const args = vi.mocked(h.confirm).mock.calls[0] as unknown[];
      expect(args[2]).toEqual(request.args);
      expect(getConfirmationAttachments(args[2])).toMatchObject({ groupName: 'inside', totalBytes: 8 });
    });

    it('never prompts after the scheduled turn expires during review', async () => {
      const h = scheduledFixture();
      h.runtime.reviewHostPermissionAction.mockImplementation(async () => {
        h.runtime.getCurrentTurnOrigin = () => null;
        return { verdict: 'ask' };
      });
      expect(await h.authorize(await prepare(tool, 'inside', false))).toMatchObject({
        ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
      });
      expect(h.confirm).not.toHaveBeenCalled();
    });

    it('does not prompt if the turn expires while loading the destination', async () => {
      const h = scheduledFixture();
      const request = await prepare(tool, 'inside', false, () => { h.runtime.getCurrentTurnOrigin = () => null; });
      expect(await h.authorize(request)).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
      expect(h.confirm).not.toHaveBeenCalled();
    });

    it('respects a blocked review and cancellation of the attachment prompt', async () => {
      const h = scheduledFixture();
      const request = await prepare(tool, 'inside', false);
      h.runtime.reviewHostPermissionAction.mockResolvedValueOnce({ verdict: 'block' }).mockResolvedValueOnce({ verdict: 'ask' });
      expect(await h.authorize(request)).toMatchObject({ ok: false });
      expect(h.confirm).not.toHaveBeenCalled();
      h.confirm.mockResolvedValue(false);
      expect(await h.authorize(request)).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
      expect(h.confirm).toHaveBeenCalledTimes(1);
    });
  });

  it.each(['send_group_message', 'reply_group_thread'])('confirms %s in a private desktop turn and rechecks the input after consent', async tool => {
    const h = desktopFixture('private');
    const request = await prepare(tool, 'internal', false);
    const send = vi.fn(async () => {
      await assertTaskActionCurrent();
      return hasTaskActionAuthorization(request.sessionId);
    });
    h.confirm.mockResolvedValueOnce(false);
    expect(await h.authorize(request)).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    expect(await withToolCallAuthority(h.authorize, request, send)).toBe(true);
    h.confirm.mockImplementationOnce(async () => {
      h.activeInput.key = 'changed';
      return true;
    });
    expect(await withToolCallAuthority(h.authorize, request, send)).toMatchObject({ isError: true });
    expect(h.confirm).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['send_group_message', 'reply_group_thread'])('requires consent for delegated %s only with files', async tool => {
    const h = fixture(false, true);
    const send = vi.fn(async () => 'sent');
    const request = await prepare(tool, 'internal', false);
    h.confirm.mockResolvedValue(false);
    expect(await h.authorize(request)).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    expect(await withToolCallAuthority(h.authorize, request, send)).toMatchObject({ isError: true });
    expect(send).not.toHaveBeenCalled();
    expect(h.confirm).toHaveBeenCalledTimes(2);
    h.confirm.mockResolvedValue(true);
    expect(await withToolCallAuthority(h.authorize, request, send)).toBe('sent');
    expect(await withToolCallAuthority(h.authorize, call(tool), send)).toBe('sent');
    expect(await withToolCallAuthority(h.authorize, { ...request, args: { attachment_refs: [] } }, send)).toBe('sent');
    expect(h.confirm).toHaveBeenCalledTimes(3);
  });

  it.each([true, undefined])('refuses external or unknown group status %s before prompting', async external => {
    const h = fixture(false, true);
    for (const tool of ['send_group_message', 'reply_group_thread']) {
      expect(await h.authorize(await prepare(tool, 'unsafe', external))).toMatchObject({ ok: false, errorCode: 'EXTERNAL_GROUP' });
    }
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('keeps trusted summaries separate from raw arguments across concurrent confirmations', async () => {
    const runHostInteraction = vi.fn(async (_request: unknown) => ({ kind: 'permission', behavior: 'allow' }));
    const confirm = createTaskActionConfirmation({
      getSession: () => ({ onStatusChange: () => () => {}, runHostInteraction }) as unknown as import('@cindy/maker-core').Session,
      t: key => key,
    });
    const authorize = createTaskActionAuthorizer({
      capture: async () => ({ key: 'task', delegated: false, ownerInput: true, assertCurrent: async () => {} }),
      confirm: (id, tool, input) => confirm(id, tool, input, { server: 'cindy_helper' }),
    });
    const requests = await Promise.all([prepare('send_group_message', 'A', false), prepare('reply_group_thread', 'B', false)]);
    for (const result of await Promise.all(requests.map(request => authorize(request)))) expect(result.ok).toBe(true);
    for (const { args } of requests) {
      expect(runHostInteraction).toHaveBeenCalledWith(expect.objectContaining({
        input: args, metadata: { hostOwnedConfirmation: 'task_action', attachmentSummary: {
          groupName: args.group_id, isExternal: false, threadTitle: args.target_message_id ? 'Report' : undefined,
          files: [{ name: 'report.pdf', size: 8 }], totalBytes: 8,
        } },
      }), expect.any(Function));
    }
  });

  describe.each(['send_group_message', 'reply_group_thread'])('direct attachments %s', tool => {
    const baseArgs = {
      group_id: 'group-1',
      ...(tool === 'reply_group_thread' ? { target_message_id: 'msg-1' } : {}),
      text: '附上图表',
    };
    const makeSummarizer = (onSummarize?: () => void): DirectGroupAttachmentSummarizer =>
      vi.fn(async (_sessionId: string, thread: boolean, args: Record<string, unknown>) => {
        onSummarize?.();
        if (args.group_id === 'outside') {
          return { ok: false as const, errorCode: 'EXTERNAL_GROUP', message: 'external group' };
        }
        if ((args.attachments as string[])[0] === '../secret.txt') {
          return { ok: false as const, errorCode: 'PERMISSION_DENIED', message: 'outside workdir' };
        }
        return {
          ok: true as const,
          summary: {
            groupName: '产品研发群',
            isExternal: false,
            ...(thread ? { threadTitle: '发版复盘' } : {}),
            files: [{ name: 'chart.png', size: 512 }],
            totalBytes: 512,
          },
        };
      });

    it('requires confirmation without a task scope, blocks on denial or summary failure, and fails closed without a summarizer', async () => {
      const confirm = vi.fn<(sessionId: string, tool: string, args: unknown) => Promise<boolean>>(async () => true);
      const summarizeDirectGroupAttachments = makeSummarizer();
      const authorize = createTaskActionAuthorizer({
        capture: async () => null,
        confirm,
        summarizeDirectGroupAttachments,
      });
      const effect = vi.fn(async () => 'sent');

      expect(await withToolCallAuthority(authorize, { ...call(tool), args: baseArgs }, effect)).toBe('sent');
      expect(confirm).not.toHaveBeenCalled();
      expect(effect).toHaveBeenCalledTimes(1);

      expect(await withToolCallAuthority(authorize, {
        ...call(tool),
        args: { ...baseArgs, group_id: 'outside', attachments: ['chart.png'] },
      }, effect)).toMatchObject({ isError: true });
      expect(await authorize({
        ...call(tool),
        args: { ...baseArgs, group_id: 'outside', attachments: ['chart.png'] },
      })).toMatchObject({ ok: false, errorCode: 'EXTERNAL_GROUP' });
      expect(confirm).not.toHaveBeenCalled();
      expect(effect).toHaveBeenCalledTimes(1);

      confirm.mockResolvedValueOnce(false);
      expect(await withToolCallAuthority(authorize, {
        ...call(tool),
        args: { ...baseArgs, attachments: ['chart.png'] },
      }, effect)).toMatchObject({ isError: true });
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(effect).toHaveBeenCalledTimes(1);

      expect(await withToolCallAuthority(authorize, {
        ...call(tool),
        args: { ...baseArgs, attachments: ['chart.png'] },
      }, effect)).toBe('sent');
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(effect).toHaveBeenCalledTimes(2);
      expect(getConfirmationAttachments(confirm.mock.calls[1]![2])).toEqual({
        groupName: '产品研发群',
        isExternal: false,
        ...(tool === 'reply_group_thread' ? { threadTitle: '发版复盘' } : {}),
        files: [{ name: 'chart.png', size: 512 }],
        totalBytes: 512,
      });

      const noSummarizerConfirm = vi.fn(async () => true);
      const failClosedAuthorize = createTaskActionAuthorizer({
        capture: async () => null,
        confirm: noSummarizerConfirm,
      });
      expect(await failClosedAuthorize({
        ...call(tool),
        args: { ...baseArgs, attachments: ['chart.png'] },
      })).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE' });
      expect(noSummarizerConfirm).not.toHaveBeenCalled();

      let accountStillCurrent = true;
      const accountSwitchConfirm = vi.fn(async () => {
        accountStillCurrent = false;
        return true;
      });
      const accountSwitchAuthorize = createTaskActionAuthorizer({
        capture: async () => null,
        confirm: accountSwitchConfirm,
        summarizeDirectGroupAttachments: async () => ({
          ok: true as const,
          summary: {
            groupName: '产品研发群',
            isExternal: false,
            ...(tool === 'reply_group_thread' ? { threadTitle: '发版复盘' } : {}),
            files: [{ name: 'chart.png', size: 512 }],
            totalBytes: 512,
          },
          assertCurrent: () => {
            if (!accountStillCurrent) throw new Error('OWNER_SCOPE_CHANGED');
          },
        }),
      });
      expect(await accountSwitchAuthorize({
        ...call(tool),
        args: { ...baseArgs, attachments: ['chart.png'] },
      })).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
      expect(accountSwitchConfirm).toHaveBeenCalledTimes(1);
    });

    it('requires confirmation with a trusted summary in delegated turns and fails closed on invalid attachments', async () => {
      const confirm = vi.fn<(sessionId: string, tool: string, args: unknown) => Promise<boolean>>(async () => true);
      const summarizeDirectGroupAttachments = makeSummarizer();
      const authorize = createTaskActionAuthorizer({
        capture: async () => ({ key: 'task', delegated: true, ownerInput: false, assertCurrent: async () => {} }),
        confirm,
        summarizeDirectGroupAttachments,
      });
      const effect = vi.fn(async () => 'sent');

      expect(await authorize({ ...call(tool), args: { ...baseArgs, attachments: ['../secret.txt'] } })).toMatchObject({
        ok: false,
        errorCode: 'PERMISSION_DENIED',
      });
      expect(await authorize({ ...call(tool), args: { ...baseArgs, group_id: 'outside', attachments: ['chart.png'] } })).toMatchObject({
        ok: false,
        errorCode: 'EXTERNAL_GROUP',
      });
      expect(confirm).not.toHaveBeenCalled();

      confirm.mockResolvedValueOnce(false);
      expect(await withToolCallAuthority(authorize, { ...call(tool), args: { ...baseArgs, attachments: ['chart.png'] } }, effect))
        .toMatchObject({ isError: true });
      expect(effect).not.toHaveBeenCalled();

      expect(await withToolCallAuthority(authorize, { ...call(tool), args: { ...baseArgs, attachments: ['chart.png'] } }, effect))
        .toBe('sent');
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(effect).toHaveBeenCalledTimes(1);
      expect(getConfirmationAttachments(confirm.mock.calls[1]![2])).toMatchObject({
        groupName: '产品研发群',
        isExternal: false,
        ...(tool === 'reply_group_thread' ? { threadTitle: '发版复盘' } : {}),
        files: [{ name: 'chart.png', size: 512 }],
        totalBytes: 512,
      });
    });

    it('requires confirmation for scheduled direct attachments even when auto-review allows and rejects external groups before prompting', async () => {
      const h = scheduledFixture(makeSummarizer());
      h.runtime.reviewHostPermissionAction.mockResolvedValue({ verdict: 'allow' });
      const effect = vi.fn(async () => 'sent');

      expect(await h.authorize({
        ...call(tool),
        args: { ...baseArgs, group_id: 'outside', attachments: ['chart.png'] },
      })).toMatchObject({ ok: false, errorCode: 'EXTERNAL_GROUP' });
      expect(h.confirm).not.toHaveBeenCalled();

      const request = {
        ...call(tool),
        args: { ...baseArgs, attachments: ['chart.png'] },
      };
      h.confirm.mockResolvedValueOnce(false);
      expect(await withToolCallAuthority(h.authorize, request, effect)).toMatchObject({ isError: true });
      expect(effect).not.toHaveBeenCalled();

      expect(await withToolCallAuthority(h.authorize, request, effect)).toBe('sent');
      expect(h.confirm).toHaveBeenCalledTimes(2);
      expect(effect).toHaveBeenCalledTimes(1);
      const confirmedArgs = h.confirm.mock.calls[1] as unknown[];
      expect(getConfirmationAttachments(confirmedArgs[2])).toMatchObject({
        groupName: '产品研发群',
        isExternal: false,
        ...(tool === 'reply_group_thread' ? { threadTitle: '发版复盘' } : {}),
      });

      const expiring = scheduledFixture(makeSummarizer(() => {
        expiring.runtime.getCurrentTurnOrigin = () => null;
      }));
      expiring.runtime.reviewHostPermissionAction.mockResolvedValue({ verdict: 'allow' });
      expect(await expiring.authorize(request)).toMatchObject({
        ok: false,
        errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
      });
      expect(expiring.confirm).not.toHaveBeenCalled();
    });
  });
});
