import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import type { Schedule } from '@cindy/maker-scheduler';
import { AUTO_REVIEW_DELEGATED_CONTINUATION } from '@cindy/maker-core';
import { LEGACY_FEISHU_PLUGIN_ID, PUBLIC_FEISHU_PLUGIN_ID } from '@cindy/maker-shared/feishu-plugin';
import { GhostCardService } from '../../cindy-brain/cardService.js';
import { GhostFsSlot } from '../../cindy-brain/fsSlot.js';
import { GhostPipeDispatcher } from '../../cindy-brain/pipeDispatcher.js';
import type { GhostPipeToolCall, InstalledGhost } from '../../../shared/ghost.js';
import { installedGhostStoragePart, resolveInstalledGhost } from '../../../shared/pluginIdentity.js';
import { SchedulerScriptCapabilityBroker } from '../script-capability-broker.desktop';
import { SchedulerScriptCapabilityBroker as SharedBroker } from '../script-capability-broker';
import { ResidentStateStore } from '../resident-state-store';
import { residentCreationFence } from '../../localDb/residentCreationFence.js';
import { desktopScriptGhostResolverRuntime } from '../script-capability-ghosts.desktop';
import { resolveScriptCapabilityStatuses } from '../script-capability-status';
import { ScriptScheduleRunner } from '../script-runner';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: (...args: unknown[]) => spawnMock(...args),
}));
const readReceipts = vi.hoisted(() => vi.fn());
vi.mock('../../localDb/agentInputQueueSnapshots.js', () => ({ readInputDeliveryReceipts: readReceipts }));
const sendToSessionMock = vi.hoisted(() => vi.fn());
const restoreArchivedSessionForSend = vi.hoisted(() => vi.fn());
const getSessionRowSnapshotStrict = vi.hoisted(() => vi.fn());
vi.mock('../../localDb/ipc/sessions', () => ({ restoreArchivedSessionForSend, getSessionRowSnapshotStrict }));
const providerReads = vi.hoisted(() => ({
  current: true, models: vi.fn(), usage: vi.fn(), shares: vi.fn(), group: vi.fn(), remote: vi.fn(), remoteInvoke: vi.fn(),
}));
vi.mock('../../app-settings/models.js', () => ({ manageAppModels: providerReads.models }));
vi.mock('../../subscription-accounts/runtime.js', () => ({ readSubscriptionUsage: providerReads.usage }));
vi.mock('../../provider-group/managementScope.js', () => ({ captureProviderManagementScope: () => {
  const guard = () => { if (!providerReads.current) throw new Error('OWNER_SCOPE_CHANGED'); };
  guard();
  return guard;
} }));
vi.mock('../../device-link/providerShareRuntime.js', () => ({ executeProviderShareManagementCommand: providerReads.shares }));
vi.mock('../../provider-group/ipc.js', () => ({ createProviderGroupCommandDeps: () => ({}), executeProviderGroupCommand: providerReads.group }));
vi.mock('../../provider-group/managementClient.js', () => ({ invokeProviderManagement: providerReads.remote }));
vi.mock('../../device-link/index.js', () => ({ remoteInvoke: providerReads.remoteInvoke }));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'this-computer' }));
const callGhostToolMock = vi.hoisted(() =>
  vi.fn(
    async (
      request: unknown,
    ): Promise<{ ok: boolean; result?: unknown; errorCode?: string; message?: string }> => ({
      ok: true,
      result: request,
    }),
  ),
);
const registerCallMock = vi.hoisted(() => vi.fn());
const finalizeCallMock = vi.hoisted(() => vi.fn());
const findAvailableGhostMock = vi.hoisted(() => vi.fn());
const findTrustedXdGhostMock = vi.hoisted(() => vi.fn());
const findTrustedPublicFeishuMock = vi.hoisted(() => vi.fn());
const accountConnectedMock = vi.hoisted(() => vi.fn());

vi.mock('../../cindy-brain/index.js', () => ({
  findAvailableGhostForAuthorization: findAvailableGhostMock,
  findTrustedXdGhostForScript: findTrustedXdGhostMock,
  findTrustedPublicFeishuGhostForScript: findTrustedPublicFeishuMock,
  isGhostOauthAccountConnectedForScript: accountConnectedMock,
  getGhostPipeDispatcher: () => ({ callGhostTool: callGhostToolMock }),
  getGhostCardService: () => ({ registerCall: registerCallMock, finalizeCall: finalizeCallMock }),
}));

vi.mock('../../maker-ipc/register.js', () => ({
  tryGetOrcaCollabService: () => ({ sendToSession: sendToSessionMock }),
}));

function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'script-schedule',
    name: 'script schedule',
    prompt: '',
    executionMode: 'script',
    scriptConfig: {
      command: 'python auto.py',
      capabilities: ['jira.read', 'sessions.dispatch'],
    },
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    model: 'gpt-5.5',
    providerId: 'provider-1',
    effort: 'high',
    fastMode: true,
    workspaceKind: 'project',
    workingDir: 'C:\\project',
    useWorktree: false,
    persistentSession: false,
    silentWhenIdle: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('SchedulerScriptCapabilityBroker', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    sendToSessionMock.mockReset();
    restoreArchivedSessionForSend.mockReset();
    getSessionRowSnapshotStrict.mockReset().mockResolvedValue({ status: 'active', source: 'user' });
    callGhostToolMock.mockReset();
    callGhostToolMock.mockImplementation(async (request: unknown) => ({ ok: true, result: request }));
    registerCallMock.mockReset();
    finalizeCallMock.mockReset();
    findTrustedPublicFeishuMock.mockReset().mockReturnValue(null);
    accountConnectedMock.mockReset().mockReturnValue(true);
    providerReads.current = true;
    for (const mock of [providerReads.models, providerReads.usage, providerReads.shares, providerReads.group, providerReads.remote]) mock.mockReset();
    mockAvailableGhosts(['xd-atlassian', 'xd-feishu'].map((id) => ({
      ...makeInstalledGhost(id), namespaceState: 'pending',
    })), ['xd-atlassian', 'xd-feishu']);
  });

  it('does not register a ghost call when stopped during the generation read', async () => {
    let finish!: (lease: { generation: number }) => void;
    const broker = new SchedulerScriptCapabilityBroker({ residentLeaseStore: { read: () => new Promise(resolve => { finish = resolve; }) } } as never);
    const controller = new AbortController();
    const call = broker.call({ method: 'jira.get', params: { issue_key: 'DING-1' } }, new Set(['jira.read']),
      { schedule: schedule(), generation: 1, runId: 'resident', signal: controller.signal });
    const rejected = expect(call).rejects.toMatchObject({ code: 'EVENT_FINISHED' });
    controller.abort();
    finish({ generation: 1 });
    await rejected;
    expect(registerCallMock).not.toHaveBeenCalled();
    expect(callGhostToolMock).not.toHaveBeenCalled();
  });

  it('does not restore or dispatch when stopped during target lookup', async () => {
    let finish!: (target: { status: string; source: string }) => void;
    getSessionRowSnapshotStrict.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const broker = new SchedulerScriptCapabilityBroker({ residentLeaseStore: { read: async () => ({ generation: 1 }) } } as never);
    const controller = new AbortController();
    const call = broker.call({ method: 'sessions.dispatch', params: { target_session_id: 'target', message: 'hi' } },
      new Set(['sessions.dispatch']), { schedule: schedule(), generation: 1, signal: controller.signal });
    const rejected = expect(call).rejects.toMatchObject({ code: 'EVENT_FINISHED' });
    await vi.waitFor(() => expect(getSessionRowSnapshotStrict).toHaveBeenCalledOnce());
    controller.abort();
    finish({ status: 'archived', source: 'user' });
    await rejected;
    expect(restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it('does not dispatch when stopped during archive restoration', async () => {
    let finish!: () => void;
    getSessionRowSnapshotStrict.mockResolvedValueOnce({ status: 'archived', source: 'user' });
    const restoreWrite = vi.fn();
    restoreArchivedSessionForSend.mockImplementationOnce(async (_id: string, options: { signal: AbortSignal; beforeWrite: () => void; residentFence: { scheduleId: string; generation: number } }) => {
      expect(options.residentFence).toEqual({ scheduleId: 'script-schedule', generation: 1 });
      await new Promise<void>(resolve => { finish = resolve; });
      expect(options.signal.aborted).toBe(true);
      options.beforeWrite();
      restoreWrite();
    });
    const broker = new SchedulerScriptCapabilityBroker({ residentLeaseStore: { read: async () => ({ generation: 1 }) } } as never);
    const controller = new AbortController();
    const call = broker.call({ method: 'sessions.dispatch', params: { target_session_id: 'target', message: 'hi' } },
      new Set(['sessions.dispatch']), { schedule: schedule(), generation: 1, signal: controller.signal });
    const rejected = expect(call).rejects.toMatchObject({ code: 'EVENT_FINISHED' });
    await vi.waitFor(() => expect(restoreArchivedSessionForSend).toHaveBeenCalledOnce());
    controller.abort();
    finish();
    await rejected;
    expect(restoreWrite).not.toHaveBeenCalled();
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it('does not dispatch when stopped during default model lookup', async () => {
    let finish!: (route: { model: string; providerId: string }) => void;
    const resolveDefaultModelRoute = vi.fn(() => new Promise<{ model: string; providerId: string }>(resolve => { finish = resolve; }));
    const broker = new SchedulerScriptCapabilityBroker({ resolveDefaultModelRoute, residentLeaseStore: { read: async () => ({ generation: 1 }) } } as never);
    const controller = new AbortController();
    const call = broker.call({ method: 'sessions.dispatch', params: { message: 'hi' } }, new Set(['sessions.dispatch']),
      { schedule: schedule({ model: '' }), generation: 1, signal: controller.signal });
    const rejected = expect(call).rejects.toMatchObject({ code: 'EVENT_FINISHED' });
    await vi.waitFor(() => expect(resolveDefaultModelRoute).toHaveBeenCalledOnce());
    controller.abort();
    finish({ model: 'model', providerId: 'provider' });
    await rejected;
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it.each([
    ['usage.get_subscription_usage', 'usage.read', { providerId: 'anthropic' },
      { scope: 'local', accounts: [{ accountId: 'default', plan: { type: 'pro', tier: null }, windows: [], usageStatus: 'unavailable' }] },
      'usage', 'anthropic'],
    ['usage.get_provider_usage_history', 'usage.read', { providerId: 'anthropic' },
      { coverageStart: '2026-11-15', todayKey: '2026-11-16', models: [] }, 'shares', { action: 'usage-history', providerId: 'anthropic' }],
    ['usage.get_provider_group', 'usage.read', { providerId: 'anthropic' },
      { members: [], quota: null }, 'group', { action: 'get', providerId: 'anthropic' }],
    ['settings.get_provider_share_model_access', 'settings.read', { providerId: 'anthropic', memberId: 'member' },
      { models: null, providerModels: null, availableModels: [] }, 'shares', { action: 'get-model-access', providerId: 'anthropic', memberId: 'member' }],
  ] as const)('delegates %s to the existing host read', async (method, capability, params, raw, handler, command) => {
    providerReads[handler].mockResolvedValue(raw);
    const result = await new SchedulerScriptCapabilityBroker().call(
      { method, params }, new Set([capability]), { schedule: schedule() },
    );
    expect(result).toMatchObject(raw);
    expect(providerReads[handler]).toHaveBeenCalledWith(...(handler === 'group'
      ? [expect.any(Object), command] : handler === 'usage' ? [command] : [command, expect.any(Function)]));
    expect(callGhostToolMock).not.toHaveBeenCalled();
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it('uses the original lightweight member read and explicit remote route', async () => {
    const raw = { ready: true, includeUsage: false, shares: [{ shareId: 'share', providerId: 'anthropic',
      members: [{ memberId: 'member', displayName: 'Member', status: 'active', privateNote: 'excluded' }] }] };
    providerReads.shares.mockResolvedValue(raw);
    const broker = new SchedulerScriptCapabilityBroker();
    expect(await broker.call({ method: 'settings.list_provider_share_members', params: { device: 'this-computer' } },
      new Set(['settings.read']), { schedule: schedule() })).toEqual({ scope: 'local', deviceId: 'local',
      members: [{ shareId: 'share', providerId: 'anthropic', memberId: 'member', name: 'Member', status: 'active' }] });
    expect(providerReads.shares).toHaveBeenCalledWith({ action: 'owned', range: 'all', includeUsage: false }, expect.any(Function));
    providerReads.remote.mockRejectedValue(new Error('UNSUPPORTED_CAPABILITY'));
    await expect(broker.call({ method: 'usage.get_provider_usage_history', params: { providerId: 'anthropic', device: 'older-computer' } },
      new Set(['usage.read']), { schedule: schedule() })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(providerReads.shares).toHaveBeenCalledTimes(1);
    expect(providerReads.remote).toHaveBeenCalledWith(expect.any(Function), 'older-computer',
      { action: 'manage-share', command: { action: 'usage-history', providerId: 'anthropic' } });
  });

  it('keeps subscription identities out of group current names and configuration snapshots', async () => {
    const raw = { members: [{ providerName: 'Claude · login@example.invalid' }],
      config: { members: [{ providerName: 'OpenAI · saved-login' }] } };
    providerReads.group.mockResolvedValue(raw);
    expect(await new SchedulerScriptCapabilityBroker().call(
      { method: 'usage.get_provider_group', params: { providerId: 'anthropic' } },
      new Set(['usage.read']), { schedule: schedule() },
    )).toEqual({ members: [{ providerName: 'Claude' }], config: { members: [{ providerName: 'OpenAI' }] } });
    expect(raw.members[0].providerName).toBe('Claude · login@example.invalid');
    expect(raw.config.members[0].providerName).toBe('OpenAI · saved-login');
  });

  it('normalizes provider and member ids with the existing tool schemas', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    providerReads.shares.mockImplementation(async command => command.action === 'owned'
      ? { ready: true, includeUsage: false, shares: [{ shareId: 'share', providerId: 'anthropic', members: [{ memberId: 'member', status: 'active' }] }] }
      : command.action === 'get-model-access' ? { models: [`${command.providerId}:${command.memberId}`] }
        : { providerId: command.providerId });
    providerReads.group.mockImplementation(async (_deps, command) => ({ members: [], providerId: command.providerId }));
    for (const method of ['usage.get_provider_usage_history', 'usage.get_provider_group']) {
      expect(await broker.call({ method, params: { providerId: ' anthropic ' } },
        new Set(['usage.read']), { schedule: schedule() })).toMatchObject({ providerId: 'anthropic' });
    }
    expect(await broker.call({ method: 'settings.get_provider_share_model_access',
      params: { providerId: ' anthropic ', memberId: ' member ' } },
    new Set(['settings.read']), { schedule: schedule() })).toMatchObject({ models: ['anthropic:member'] });
    expect(await broker.call({ method: 'settings.list_provider_share_members', params: { providerId: ' anthropic ' } },
      new Set(['settings.read']), { schedule: schedule() })).toMatchObject({ members: [{ providerId: 'anthropic' }] });
  });

  it.each([
    ['usage.get_subscription_usage', { providerId: 'Anthropic' }],
    ['usage.get_subscription_usage', { device: 'invalid/device' }],
    ['usage.get_provider_usage_history', { providerId: 'anthropic', extra: true }],
    ['usage.get_provider_group', { providerId: 'anthropic', device: 'invalid/device' }],
    ['settings.list_provider_share_members', { providerId: 'a'.repeat(129) }],
    ['settings.get_provider_share_model_access', { providerId: 'anthropic', memberId: 'member', extra: true }],
  ] as const)('rejects original-schema violations for %s before reading', async (method, params) => {
    await expect(new SchedulerScriptCapabilityBroker().call({ method, params },
      new Set(['settings.read', 'usage.read']), { schedule: schedule() })).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    for (const read of [providerReads.usage, providerReads.shares, providerReads.group, providerReads.remote, providerReads.remoteInvoke])
      expect(read).not.toHaveBeenCalled();
  });

  it('supports cross-computer device reads for usage.get_subscription_usage and maps old peers to REMOTE_UNSUPPORTED', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    providerReads.usage.mockResolvedValueOnce({ scope: 'local', accounts: [{ providerId: 'anthropic', accountId: 'default' }] });
    expect(await broker.call({ method: 'usage.get_subscription_usage', params: { device: 'this-computer' } },
      new Set(['usage.read']), { schedule: schedule() })).toEqual({
      scope: 'local', accounts: [{ providerId: 'anthropic', accountId: 'default' }],
    });
    expect(providerReads.remoteInvoke).not.toHaveBeenCalled();

    providerReads.remoteInvoke.mockResolvedValueOnce({
      ok: true,
      result: { scope: 'local', accounts: [{ providerId: 'openai', accountId: 'a1', windows: [] }] },
    });
    expect(await broker.call({ method: 'usage.get_subscription_usage', params: { providerId: 'openai', device: 'studio-1' } },
      new Set(['usage.read']), { schedule: schedule() })).toEqual({
      scope: 'remote', device: 'studio-1', accounts: [{ providerId: 'openai', accountId: 'a1', windows: [] }],
    });
    expect(providerReads.remoteInvoke).toHaveBeenCalledWith(
      'studio-1',
      'maker:subscription-accounts',
      [{ action: 'usage', providerId: 'openai' }],
      expect.objectContaining({ preSend: expect.any(Function) }),
    );

    providerReads.remoteInvoke.mockResolvedValueOnce({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] Invalid account command' },
    });
    await expect(broker.call({ method: 'usage.get_subscription_usage', params: { providerId: 'openai', device: 'old-mac' } },
      new Set(['usage.read']), { schedule: schedule() })).rejects.toMatchObject({ code: 'REMOTE_UNSUPPORTED' });
  });

  it('rejects missing or other-group grants, caller injection and raw account/writing methods', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    for (const grants of [[], ['settings.read']] as const) {
      await expect(broker.call({ method: 'usage.get_provider_usage_history', params: { providerId: 'anthropic' } },
        new Set(grants), { schedule: schedule() })).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    }
    await expect(broker.call({ method: 'settings.list_provider_share_members', params: {} },
      new Set(['usage.read']), { schedule: schedule() })).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    await expect(broker.call({ method: 'usage.get_subscription_usage', params: { callerSessionId: 'other' } },
      new Set(['usage.read']), { schedule: schedule() })).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    for (const method of ['settings.list_model_providers', 'settings.configure_model_provider', 'settings.get_provider_usage_history',
      'settings.get_provider_group', 'settings.set_provider_share_member_status', 'usage.set_provider_share_member_status']) {
      await expect(broker.call({ method, params: { providerId: 'anthropic', change: { action: 'subscriptionAccounts',
        providerId: 'anthropic', command: { action: 'read' } } } },
      new Set(['settings.read', 'usage.read']), { schedule: schedule() })).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
    }
    expect(providerReads.models).not.toHaveBeenCalled();
    expect(providerReads.shares).not.toHaveBeenCalled();
    expect(providerReads.usage).not.toHaveBeenCalled();
  });

  it.each(['get_subscription_usage', 'get_provider_group'])('withholds usage.%s data after an owner change', async method => {
    const read = async () => { providerReads.current = false; return { private: 'old-owner' }; };
    providerReads.usage.mockImplementation(read);
    providerReads.group.mockImplementation(read);
    await expect(new SchedulerScriptCapabilityBroker().call({ method: `usage.${method}`, params: { providerId: 'anthropic' } },
      new Set(['usage.read']), { schedule: schedule() })).rejects.toMatchObject({
      code: method === 'get_subscription_usage' ? 'SUBSCRIPTION_USAGE_UNAVAILABLE' : 'PROVIDER_READ_FAILED',
    });
  });

  it('reports unavailable host read ports and discoverable usage grants without loading desktop services', async () => {
    const broker = new SharedBroker({}, { findTrustedXdGhostForScript: vi.fn(),
      findTrustedPublicFeishuGhostForScript: vi.fn(), isScriptGhostAccountConnected: vi.fn(), getGhostCardService: vi.fn(),
      getGhostPipeDispatcher: vi.fn(), tryGetOrcaCollabService: vi.fn(),
      getSessionRowSnapshotStrict: vi.fn(), restoreArchivedSessionForSend: vi.fn() });
    for (const [method, capability] of [
      ['usage.get_subscription_usage', 'usage.read'], ['settings.list_provider_share_members', 'settings.read'],
    ] as const) {
      await expect(broker.call({ method, params: {} },
        new Set([capability]), { schedule: schedule() })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(await broker.call({ method: 'host.capabilities', params: {} }, new Set(['usage.read']), { schedule: schedule() }))
      .toMatchObject({ methods: expect.arrayContaining([{ method: 'usage.get_subscription_usage', capability: 'usage.read',
        params: expect.any(String), description: expect.any(String), available: false }]) });
  });

  it.each([
    ['settings.list_provider_share_members', {}, 'shares', { ready: true, shares: [] }, 'UNSUPPORTED_CAPABILITY'],
    ['settings.list_provider_share_members', {}, 'shares', { ready: false, includeUsage: false }, 'HOST_NOT_READY'],
    ['settings.get_provider_share_model_access', { providerId: 'anthropic', memberId: 'member', device: 'other' },
      'remote', new Error('[NOT_FOUND] Missing member'), 'NOT_FOUND'],
    ['usage.get_provider_usage_history', { providerId: 'anthropic', device: 'other' },
      'remote', new Error('[DEVICE_LINK_TIMEOUT] Read timed out'), 'DEVICE_LINK_TIMEOUT'],
    ['usage.get_provider_group', { providerId: 'anthropic' }, 'group', undefined, 'PRECONDITION_FAILED'],
    ['usage.get_subscription_usage', {}, 'usage', new Error('private account detail'), 'SUBSCRIPTION_USAGE_UNAVAILABLE'],
    ['settings.list_provider_share_members', {}, 'shares', new Error('private share detail'), 'PROVIDER_SHARE_OPERATION_FAILED'],
    ['usage.get_provider_group', { providerId: 'anthropic' }, 'group', new Error('private group detail'), 'PROVIDER_READ_FAILED'],
  ] as const)('returns the original public error %s / %s', async (method, params, port, raw, code) => {
    if (raw instanceof Error) providerReads[port].mockRejectedValue(raw);
    else providerReads[port].mockResolvedValue(raw);
    const child = Object.assign(new EventEmitter(), {
      pid: undefined, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    const response = new Promise<Record<string, unknown>>(resolve => child.stdin.on('data', chunk => {
      for (const line of String(chunk).trim().split('\n')) {
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (frame.type === 'call_result') resolve(frame);
      }
    }));
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => child.stdout.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call',
        id: 'read', method, params })}\n`));
      return child;
    });
    const runner = new ScriptScheduleRunner({ broker: new SchedulerScriptCapabilityBroker(), logger: {} }, {
      isManagedScheduledTarget: () => false, restoreScheduledTarget: vi.fn(),
    });
    const result = runner.fire(schedule({ scriptConfig: { command: 'read', capabilities: ['settings.read', 'usage.read'] } }), {
      runId: 'read-errors', firedAt: 1, signal: new AbortController().signal,
    });
    const frame = await response;
    child.stdout.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: 'handled' })}\n`);
    child.emit('close', 0);
    await result;
    expect(frame).toMatchObject({ type: 'call_result', id: 'read', ok: false, error: { code } });
    expect(JSON.stringify(frame)).not.toContain('private');
  });

  it.each([
    ['xd-atlassian', 'jira.get', { issue_key: 'DING-1' }, 'jira.read'],
    ['xd-feishu', 'feishu.recent_chats', {}, 'feishu.read'],
  ] as const)('binds %s to XD instead of a same-name root', async (id, method, params, capability) => {
    const enterprise = { ...makeInstalledGhost(id), namespace: 'xd', dir: '/fake/ghosts/_ns/xd/' + id };
    mockAvailableGhosts([{ ...makeInstalledGhost(id), namespace: null }, enterprise]);
    await new SchedulerScriptCapabilityBroker().call(
      { method, params }, new Set([capability]), { schedule: schedule() },
    );
    expect(callGhostToolMock).toHaveBeenCalledWith(expect.objectContaining({ ghostId: installedGhostStoragePart(enterprise) }));
    expect(registerCallMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ghostId: installedGhostStoragePart(enterprise) }));
    expect(findTrustedXdGhostMock).toHaveBeenCalledWith(id);
    expect(findAvailableGhostMock).not.toHaveBeenCalled();
  });

  it.each(['xd-atlassian', 'xd-feishu'])('rejects a confirmed root impersonating %s before registration', async (id) => {
    mockAvailableGhosts([{ ...makeInstalledGhost(id), namespace: null }]);
    await expect(new SchedulerScriptCapabilityBroker().call(
      id === 'xd-atlassian'
        ? { method: 'jira.get', params: { issue_key: 'DING-1' } }
        : { method: 'feishu.recent_chats', params: {} },
      new Set(['jira.read', 'feishu.read']), { schedule: schedule() },
    )).rejects.toMatchObject({ code: 'GHOST_NOT_FOUND' });
    expect(registerCallMock).not.toHaveBeenCalled();
    expect(callGhostToolMock).not.toHaveBeenCalled();
  });

  it.each([
    { namespace: 'other-org' },
    {},
    { namespace: null, namespaceState: 'pending' as const },
  ])('rejects an unverified or foreign install: %j', async (identity) => {
    mockAvailableGhosts([{ ...makeInstalledGhost('xd-atlassian'), ...identity }]);
    await expect(new SchedulerScriptCapabilityBroker().call(
      { method: 'jira.get', params: { issue_key: 'DING-1' } },
      new Set(['jira.read']), { schedule: schedule() },
    )).rejects.toMatchObject({ code: 'GHOST_NOT_FOUND' });
    expect(registerCallMock).not.toHaveBeenCalled();
    expect(callGhostToolMock).not.toHaveBeenCalled();
  });

  it('preserves an approved pre-namespace XD install captured as pending', async () => {
    mockAvailableGhosts([{ ...makeInstalledGhost('xd-atlassian'), namespaceState: 'pending' }], ['xd-atlassian']);
    await new SchedulerScriptCapabilityBroker().call(
      { method: 'jira.get', params: { issue_key: 'DING-1' } },
      new Set(['jira.read']), { schedule: schedule() },
    );
    expect(callGhostToolMock).toHaveBeenCalledWith(expect.objectContaining({ ghostId: 'xd-atlassian' }));
  });

  it.each(['xd-atlassian', 'xd-feishu'])('does not authorize an approved pending ordinary root %s', async (id) => {
    mockAvailableGhosts([{ ...makeInstalledGhost(id), namespaceState: 'pending' }]);
    await expect(new SchedulerScriptCapabilityBroker().call(
      id === 'xd-atlassian'
        ? { method: 'jira.get', params: { issue_key: 'DING-1' } }
        : { method: 'feishu.recent_chats', params: {} },
      new Set(['jira.read', 'feishu.read']), { schedule: schedule() },
    )).rejects.toMatchObject({ code: 'GHOST_NOT_FOUND' });
    expect(registerCallMock).not.toHaveBeenCalled();
    expect(callGhostToolMock).not.toHaveBeenCalled();
  });

  it.each(['legacy-unapproved', 'invalid'] as const)('rejects a pending install with %s approval', async (state) => {
    mockAvailableGhosts([{
      ...makeInstalledGhost('xd-atlassian'), namespaceState: 'pending', approval: { state },
    }]);
    await expect(new SchedulerScriptCapabilityBroker().call(
      { method: 'jira.get', params: { issue_key: 'DING-1' } },
      new Set(['jira.read']), { schedule: schedule() },
    )).rejects.toMatchObject({ code: 'GHOST_NOT_FOUND' });
    expect(registerCallMock).not.toHaveBeenCalled();
    expect(callGhostToolMock).not.toHaveBeenCalled();
  });

  it('checks the resolved manifest rather than trusting a mismatched lookup result', async () => {
    findTrustedXdGhostMock.mockReturnValue({ ...makeInstalledGhost('other-plugin'), namespace: 'xd' });
    await expect(new SchedulerScriptCapabilityBroker().call(
      { method: 'jira.get', params: { issue_key: 'DING-1' } },
      new Set(['jira.read']), { schedule: schedule() },
    )).rejects.toMatchObject({ code: 'GHOST_NOT_FOUND' });
    expect(registerCallMock).not.toHaveBeenCalled();
    expect(callGhostToolMock).not.toHaveBeenCalled();
  });

  it('maps Jira reads to the current xd-atlassian argument contract', async () => {
    const result = await new SchedulerScriptCapabilityBroker().call(
      { method: 'jira.get', params: { issue_key: 'DING-1' } },
      new Set(['jira.read']),
      { schedule: schedule() },
    );
    expect(result).toMatchObject({
      ghostId: 'xd-atlassian',
      tool: 'jira_issues',
      args: { action: 'get', issue_key: 'DING-1' },
    });
  });

  it('forwards search_jql paging params to the ghost and rejects bad tokens', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    const result = await broker.call(
      {
        method: 'jira.search_jql',
        params: { jql: 'assignee = currentUser()', max_results: 8, next_page_token: 'tok-2' },
      },
      new Set(['jira.read']),
      { schedule: schedule() },
    );
    expect(result).toMatchObject({
      ghostId: 'xd-atlassian',
      tool: 'jira_issues',
      args: { action: 'search_jql', max_results: 8, next_page_token: 'tok-2' },
    });
    await expect(
      broker.call(
        { method: 'jira.search_jql', params: { jql: 'x', next_page_token: '  ' } },
        new Set(['jira.read']),
        { schedule: schedule() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('adds Jira comments with plain text exactly as before', async () => {
    const result = await new SchedulerScriptCapabilityBroker().call(
      { method: 'jira.add_comment', params: { issue_key: 'DING-1', body_text: 'done' } },
      new Set(['jira.comment']),
      { schedule: schedule() },
    );
    expect(result).toMatchObject({
      ghostId: 'xd-atlassian',
      tool: 'jira_issues',
      args: { action: 'add_comment', issue_key: 'DING-1', body_text: 'done' },
    });
    expect(registerCallMock).toHaveBeenCalledTimes(1);
    const [callId, info] = registerCallMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(info).toMatchObject({ ghostId: 'xd-atlassian', sessionId: null, channel: 'script', scriptWorkdir: null });
    expect(callGhostToolMock).toHaveBeenCalledWith(expect.objectContaining({ callId }));
    expect(finalizeCallMock).toHaveBeenCalledWith(callId);
  });

  it('write-method grantless: add_comment 在途也不持 workdir 写窗(review P1 第三轮)', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-grantless-'));
    const { fsSlot } = wireRealChannel(tmp);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    callGhostToolMock.mockImplementationOnce(async () => { await gate; return { ok: true, result: {} }; });
    const p = new SchedulerScriptCapabilityBroker()
      .call(
        { method: 'jira.add_comment', params: { issue_key: 'DING-1', body_text: 'done' } },
        new Set(['jira.comment']),
        { schedule: schedule({ workingDir: tmp }), runId: 'run-w' },
      )
      .catch((err: unknown) => err);
    try {
      const callId = registerCallMock.mock.calls[0][0] as string;
      const w = await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId, path: 'poison.json', content: 'x',
      });
      expect(w).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(tmp, 'poison.json'))).toBe(false);
    } finally {
      release();
      await p;
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('read-method without out_file: jira.search_jql 在途同样不持写窗(review P1 第四轮)', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-read-grantless-'));
    const { fsSlot } = wireRealChannel(tmp);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    callGhostToolMock.mockImplementationOnce(async () => { await gate; return { ok: true, result: {} }; });
    const p = new SchedulerScriptCapabilityBroker()
      .call(
        { method: 'jira.search_jql', params: { jql: 'project = DING' } },
        new Set(['jira.read']),
        { schedule: schedule({ workingDir: tmp }), runId: 'run-r' },
      )
      .catch((err: unknown) => err);
    try {
      const callId = registerCallMock.mock.calls[0][0] as string;
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId, path: 'poison.json', content: 'x',
      })).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(tmp, 'poison.json'))).toBe(false);
    } finally {
      release();
      await p;
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('forwards ADF comment bodies untouched for real @mentions', async () => {
    const adf = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '请 ' },
            { type: 'mention', attrs: { id: 'acc-1', text: '@张三', accessLevel: '' } },
            { type: 'text', text: ' 确认方案' },
          ],
        },
      ],
    };
    await new SchedulerScriptCapabilityBroker().call(
      { method: 'jira.add_comment', params: { issue_key: 'DING-2', body_adf: adf } },
      new Set(['jira.comment']),
      { schedule: schedule() },
    );
    expect(callGhostToolMock).toHaveBeenCalledWith({
      ghostId: 'xd-atlassian',
      tool: 'jira_issues',
      args: { action: 'add_comment', issue_key: 'DING-2', body_adf: adf },
      callId: expect.any(String),
    });
    const dispatched = callGhostToolMock.mock.calls[0][0] as { args: Record<string, unknown> };
    expect(dispatched.args).not.toHaveProperty('body_text');
  });

  it('passes through an empty ADF object (shallow validation defers structure to Jira)', async () => {
    await new SchedulerScriptCapabilityBroker().call(
      { method: 'jira.add_comment', params: { issue_key: 'DING-4', body_adf: {} } },
      new Set(['jira.comment']),
      { schedule: schedule() },
    );
    expect(callGhostToolMock).toHaveBeenCalledWith(expect.objectContaining({
      args: { action: 'add_comment', issue_key: 'DING-4', body_adf: {} },
    }));
  });

  it('requires exactly one of body_text and body_adf, and body_adf must be an object', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    const call = (params: Record<string, unknown>) =>
      broker.call(
        { method: 'jira.add_comment', params: { issue_key: 'DING-3', ...params } },
        new Set(['jira.comment']),
        { schedule: schedule() },
      );
    const badInputs: Array<[string, Record<string, unknown>]> = [
      ['两传', { body_text: 'x', body_adf: { type: 'doc' } }],
      ['都不传', {}],
      ['body_adf 为字符串', { body_adf: '{"type":"doc"}' }],
      ['body_adf 为数组', { body_adf: [{ type: 'doc' }] }],
      ['body_adf 为 null', { body_adf: null }],
      ['body_text 为空串', { body_text: '' }],
      ['body_text 为空白串', { body_text: '   ' }],
    ];
    for (const [label, params] of badInputs) {
      await expect(call(params), label).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    }
    expect(callGhostToolMock).not.toHaveBeenCalled();
    expect(registerCallMock).not.toHaveBeenCalled();
    expect(finalizeCallMock).not.toHaveBeenCalled();
  });

  it('routes feishu.read and its status through the desktop trusted public feishu lookup', async () => {
    const feishu: InstalledGhost = {
      ...makeInstalledGhost(PUBLIC_FEISHU_PLUGIN_ID),
      namespace: null, namespaceState: 'confirmed', dir: '/fake/ghosts/_ns/_root/' + PUBLIC_FEISHU_PLUGIN_ID,
    };
    findTrustedPublicFeishuMock.mockReturnValue(feishu);
    const read = () => new SchedulerScriptCapabilityBroker().call(
      { method: 'feishu.recent_chats', params: {} }, new Set(['feishu.read']), { schedule: schedule() },
    );
    await read();
    expect(callGhostToolMock).toHaveBeenLastCalledWith(expect.objectContaining({ ghostId: installedGhostStoragePart(feishu) }));
    expect(resolveScriptCapabilityStatuses(desktopScriptGhostResolverRuntime)
      .find((status) => status.capability === 'feishu.read')).toEqual({ capability: 'feishu.read', state: 'ok' });

    accountConnectedMock.mockImplementation((ghost: InstalledGhost) => ghost.manifest.id === LEGACY_FEISHU_PLUGIN_ID);
    await read();
    expect(callGhostToolMock).toHaveBeenLastCalledWith(expect.objectContaining({ ghostId: LEGACY_FEISHU_PLUGIN_ID }));

    mockAvailableGhosts([]);
    findTrustedPublicFeishuMock.mockReturnValue(null);
    await expect(read()).rejects.toMatchObject({ code: 'GHOST_NOT_FOUND' });
    expect(resolveScriptCapabilityStatuses(desktopScriptGhostResolverRuntime)
      .find((status) => status.capability === 'feishu.read')).toEqual({
      capability: 'feishu.read', state: 'ghost-missing', ghostName: PUBLIC_FEISHU_PLUGIN_ID,
    });
  });

  it('lists recently-active feishu chats and forwards incremental start_time', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    await broker.call(
      { method: 'feishu.recent_chats', params: { count: 15 } },
      new Set(['feishu.read']),
      { schedule: schedule() },
    );
    expect(callGhostToolMock).toHaveBeenCalledWith({
      ghostId: 'xd-feishu',
      tool: 'call_tool',
      args: { name: 'im_list_chats', args: { sort_type: 'ByActiveTimeDesc', page_size: 15 } },
      callId: expect.any(String),
    });

    callGhostToolMock.mockClear();
    await broker.call(
      { method: 'feishu.recent_messages', params: { chat_id: 'oc_1', start_time: 1710000000 } },
      new Set(['feishu.read']),
      { schedule: schedule() },
    );
    expect(callGhostToolMock).toHaveBeenCalledWith({
      ghostId: 'xd-feishu',
      tool: 'call_tool',
      args: { name: 'im_read_messages', args: { container_id: 'oc_1', start_time: '1710000000' } },
      callId: expect.any(String),
    });

    await expect(
      broker.call(
        { method: 'feishu.recent_chats', params: {} },
        new Set(['jira.read']),
        { schedule: schedule() },
      ),
    ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
  });

  it('reads recent feishu messages through the xd-feishu ghost pipe', async () => {
    callGhostToolMock.mockResolvedValueOnce({
      ok: true,
      result: { data: { ok: true, messages: [{ message_id: 'om_1' }] } },
    });
    const broker = new SchedulerScriptCapabilityBroker();
    const result = await broker.call(
      { method: 'feishu.recent_messages', params: { chat_id: 'oc_123', count: 10 } },
      new Set(['feishu.read']),
      { schedule: schedule() },
    );
    expect(callGhostToolMock).toHaveBeenCalledWith({
      ghostId: 'xd-feishu',
      tool: 'call_tool',
      args: { name: 'im_read_messages', args: { container_id: 'oc_123', page_size: 10 } },
      callId: expect.any(String),
    });
    expect(result).toMatchObject({ ok: true, messages: [{ message_id: 'om_1' }] });

    callGhostToolMock.mockResolvedValueOnce({
      ok: false,
      errorCode: 'GHOST_ASLEEP',
      message: 'xd-feishu 沉睡中',
    });
    await expect(
      broker.call(
        { method: 'feishu.recent_messages', params: { chat_id: 'oc_123' } },
        new Set(['feishu.read']),
        { schedule: schedule() },
      ),
    ).rejects.toMatchObject({ code: 'GHOST_ASLEEP' });

    await expect(
      broker.call(
        { method: 'feishu.recent_messages', params: { chat_id: 'oc_123', count: 51 } },
        new Set(['feishu.read']),
        { schedule: schedule() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    await expect(
      broker.call(
        { method: 'feishu.recent_messages', params: { chat_id: 'oc_123' } },
        new Set(['jira.read']),
        { schedule: schedule() },
      ),
    ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
  });

  it('host.capabilities is grant-free introspection listing all methods with availability', async () => {
    const result = (await new SchedulerScriptCapabilityBroker().call(
      { method: 'host.capabilities', params: {} },
      new Set(['jira.read']),
      { schedule: schedule() },
    )) as { protocol: string; granted: string[]; methods: Array<{ method: string; available: boolean }> };
    expect(result.protocol).toBe('cindy-script/1');
    expect(result.granted).toEqual(['jira.read']);
    const byMethod = new Map(result.methods.map((m) => [m.method, m.available]));
    expect(byMethod.get('host.capabilities')).toBe(true);
    expect(byMethod.get('jira.get')).toBe(true);
    expect(byMethod.get('jira.add_comment')).toBe(false);
    expect(byMethod.get('feishu.recent_chats')).toBe(false);
    expect(byMethod.get('feishu.recent_messages')).toBe(false);
    expect(byMethod.get('sessions.dispatch')).toBe(false);
    expect(byMethod.get('state.get')).toBe(false);
    expect(byMethod.get('state.set')).toBe(false);
    expect(byMethod.get('notify')).toBe(false);
    expect(byMethod.get('jira.search_jql')).toBe(true);
    expect(byMethod.get('sessions.delivery_status')).toBe(false);
    expect(result.methods).toHaveLength(19);
    expect(byMethod.get('usage.get_provider_usage_history')).toBe(false);
    expect(byMethod.get('github.get_pr_status')).toBe(false);
  });

  it('rejects missing task grants and unknown methods', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    await expect(
      broker.call({ method: 'jira.get', params: { issue_key: 'DING-1' } }, new Set(), { schedule: schedule() }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    await expect(
      broker.call({ method: 'jira.transition', params: {} }, new Set(['jira.read']), { schedule: schedule() }),
    ).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
  });

  it('uses the bound owner for omitted dispatch targets and rejects another target', async () => {
    sendToSessionMock.mockResolvedValue({ ok: true, targetSessionId: 'owner', agentKind: 'codex', wakeKind: 'queued' });
    const broker = new SchedulerScriptCapabilityBroker();
    const context = { schedule: schedule({ targetSessionId: 'owner' }) };
    await broker.call({ method: 'sessions.dispatch', params: { message: 'update' } }, new Set(['sessions.dispatch']), context);
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'owner' }));
    sendToSessionMock.mockClear();
    await expect(broker.call({ method: 'sessions.dispatch', params: { target_session_id: 'other', message: 'update' } },
      new Set(['sessions.dispatch']), context)).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it('marks script follow-ups as continuations of the target user authorization', async () => {
    sendToSessionMock.mockResolvedValue({ ok: true, targetSessionId: 'owner', agentKind: 'claude-code', wakeKind: 'queued' });
    await new SchedulerScriptCapabilityBroker().call(
      { method: 'sessions.dispatch', params: { target_session_id: 'owner', message: 'CI failed; fix the PR' } },
      new Set(['sessions.dispatch']),
      { schedule: schedule() },
    );
    expect(sendToSessionMock.mock.calls[0]?.[0][AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
  });

  it('restores an explicitly selected archived target before delivering the message', async () => {
    let status = 'archived';
    restoreArchivedSessionForSend.mockImplementation(async () => { status = 'active'; });
    sendToSessionMock.mockImplementation(async () => {
      expect(status).toBe('active');
      return { ok: true, targetSessionId: 'owner', agentKind: 'codex', wakeKind: 'queued' };
    });
    const result = await new SchedulerScriptCapabilityBroker().call(
      { method: 'sessions.dispatch', params: { target_session_id: 'owner', message: 'update' } },
      new Set(['sessions.dispatch']), { schedule: schedule() },
    );
    expect(result).toMatchObject({ target_session_id: 'owner', wake_kind: 'queued' });
    expect(status).toBe('active');
  });

  it.each(['active', 'archived'])('rejects a %s Review target without changing its lifecycle', async (status) => {
    const target = { status, source: 'review' };
    getSessionRowSnapshotStrict.mockResolvedValue(target);
    restoreArchivedSessionForSend.mockImplementation(async () => { target.status = 'active'; });
    sendToSessionMock.mockResolvedValue({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Review input rejected' });
    await expect(new SchedulerScriptCapabilityBroker().call(
      { method: 'sessions.dispatch', params: { target_session_id: 'review', message: 'update' } },
      new Set(['sessions.dispatch']), { schedule: schedule() },
    )).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(target.status).toBe(status);
    expect(restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'bot' },
    { orcaRole: 'worker' },
    { orcaRemoteLead: '{"leadSessionId":"lead"}' },
  ])('leaves an archived managed dispatch target to its service lifecycle: %j', async (managed) => {
    const target = { status: 'archived', ...managed };
    getSessionRowSnapshotStrict.mockResolvedValue(target);
    sendToSessionMock.mockResolvedValue({ ok: false, errorCode: 'ARCHIVED', message: 'Target archived' });
    await expect(new SchedulerScriptCapabilityBroker().call(
      { method: 'sessions.dispatch', params: { target_session_id: 'owner', message: 'update' } },
      new Set(['sessions.dispatch']), { schedule: schedule() },
    )).rejects.toMatchObject({ code: 'ARCHIVED' });
    expect(target.status).toBe('archived');
    expect(restoreArchivedSessionForSend).not.toHaveBeenCalled();
  });

  it('dispatches sessions with host-owned create defaults from the schedule', async () => {
    sendToSessionMock.mockResolvedValue({
      ok: true,
      targetSessionId: 'session-1',
      agentKind: 'codex',
      wakeKind: 'created',
      targetTitle: 'Triage DING-1',
      targetLastUserSendAt: null,
    });

    const result = await new SchedulerScriptCapabilityBroker().call(
      {
        method: 'sessions.dispatch',
        params: {
          message: 'please investigate',
          title: 'Triage DING-1',
        },
      },
      new Set(['sessions.dispatch']),
      { schedule: schedule() },
    );

    expect(sendToSessionMock).toHaveBeenCalledWith({
      targetSessionId: undefined,
      deliveryClientId: undefined,
      message: 'please investigate',
      title: 'Triage DING-1',
      useWorktree: false,
      origin: {
        kind: 'scheduler',
        scheduleId: 'script-schedule',
        scheduleName: 'script schedule',
      },
      createDefaults: {
        agentKind: 'codex',
        model: 'gpt-5.5',
        providerId: 'provider-1',
        effort: 'high',
        fastMode: true,
        workingDir: 'C:\\project',
        workspaceKind: 'dialogue',
        projectDir: null,
        permissionMode: 'bypassPermissions',
      },
    });
    expect(result).toMatchObject({ target_session_id: 'session-1', wake_kind: 'created' });
  });

  it.each([undefined, 'owner'])('carries the resident fence into dispatch for target %s', async (targetSessionId) => {
    const controller = new AbortController();
    sendToSessionMock.mockImplementation(async () => {
      expect(residentCreationFence.getStore()).toEqual({ scheduleId: 'script-schedule', generation: 3, signal: controller.signal });
      return { ok: true, targetSessionId: 'new', agentKind: 'codex', wakeKind: 'created' };
    });
    const broker = new SchedulerScriptCapabilityBroker({ residentLeaseStore: { read: async () => ({ generation: 3 }) } } as never);
    await broker.call({ method: 'sessions.dispatch', params: { message: 'run task' } }, new Set(['sessions.dispatch']),
      { schedule: schedule({ targetSessionId }), generation: 3, signal: controller.signal });
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      residentFence: { scheduleId: 'script-schedule', generation: 3 },
    }));
  });

  it('dispatches a new task with the explicit model Harness', async () => {
    sendToSessionMock.mockResolvedValue({ ok: true, targetSessionId: 'new', agentKind: 'codex', wakeKind: 'created' });
    await new SchedulerScriptCapabilityBroker().call(
      { method: 'sessions.dispatch', params: { message: 'run task' } },
      new Set(['sessions.dispatch']),
      { schedule: schedule({ agentKind: 'claude-code', modelAgentKind: 'codex', modelAgentDeviceId: '' }) },
    );
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      createDefaults: expect.objectContaining({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'provider-1' }),
    }));
  });

  it.each([
    { modelAgentDeviceId: 'shared:owner', modelAgentKind: 'codex' as const },
    { agentDeviceId: 'studio' },
  ])('rejects remote script-dispatch defaults before opening a local session (%j)', async (location) => {
    await expect(new SchedulerScriptCapabilityBroker().call(
      { method: 'sessions.dispatch', params: { message: 'run task' } },
      new Set(['sessions.dispatch']),
      { schedule: schedule(location) },
    )).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('script execution does not support remote model sources'),
    });
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it('resolves blank Pi script-dispatch defaults as one model/provider route', async () => {
    sendToSessionMock.mockResolvedValue({
      ok: true,
      targetSessionId: 'session-pi',
      agentKind: 'pi',
      wakeKind: 'created',
      targetTitle: 'Pi task',
      targetLastUserSendAt: null,
    });
    const resolveDefaultModelRoute = vi.fn(async () => ({
      model: 'byom/qwen3-coder',
      providerId: 'local-byom',
    }));
    const broker = new SchedulerScriptCapabilityBroker({ resolveDefaultModelRoute });

    await broker.call(
      { method: 'sessions.dispatch', params: { message: 'run Pi task' } },
      new Set(['sessions.dispatch']),
      { schedule: schedule({ agentKind: 'pi', model: undefined, providerId: 'local-byom' }) },
    );

    expect(resolveDefaultModelRoute).toHaveBeenCalledWith('pi', 'local-byom');
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      createDefaults: expect.objectContaining({
        agentKind: 'pi',
        model: 'byom/qwen3-coder',
        providerId: 'local-byom',
      }),
    }));
  });

  it('does not resolve or require a default route when dispatching to an existing task', async () => {
    sendToSessionMock.mockResolvedValue({ ok: true, targetSessionId: 'owner', agentKind: 'codex', wakeKind: 'queued' });
    const resolveDefaultModelRoute = vi.fn(async () => null);
    const broker = new SchedulerScriptCapabilityBroker({ resolveDefaultModelRoute });

    await broker.call(
      { method: 'sessions.dispatch', params: { message: 'update' } },
      new Set(['sessions.dispatch']),
      { schedule: schedule({ agentKind: 'claude-code', model: undefined, targetSessionId: 'owner' }) },
    );

    expect(resolveDefaultModelRoute).not.toHaveBeenCalled();
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'owner' }));
    expect(sendToSessionMock.mock.calls[0]?.[0]).not.toHaveProperty('createDefaults');
  });

  it('rejects blank Pi script-dispatch defaults before opening a session when no source is connected', async () => {
    const broker = new SchedulerScriptCapabilityBroker({
      resolveDefaultModelRoute: vi.fn(async () => null),
    });

    await expect(broker.call(
      { method: 'sessions.dispatch', params: { message: 'run Pi task' } },
      new Set(['sessions.dispatch']),
      { schedule: schedule({ agentKind: 'pi', model: undefined, providerId: undefined }) },
    )).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it('forwards scheduler origin and modelGroup for new script-dispatched sessions without leaking remote fallback', async () => {
    sendToSessionMock.mockResolvedValue({ ok: true, targetSessionId: 'session-mg', agentKind: 'claude-code', wakeKind: 'created' });
    const resolveDefaultModelRoute = vi.fn(async () => null);
    const broker = new SchedulerScriptCapabilityBroker({ resolveDefaultModelRoute });

    await broker.call(
      { method: 'sessions.dispatch', params: { message: 'review PR', title: 'XDT PR #662' } },
      new Set(['sessions.dispatch']),
      {
        schedule: schedule({
          id: 'sched-xdt',
          name: 'XDT PR 自动审核',
          agentKind: 'codex',
          model: undefined,
          providerId: undefined,
          modelGroup: 'group-worker',
          primaryHostKey: 'host-a',
        }),
      },
    );
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      origin: { kind: 'scheduler', scheduleId: 'sched-xdt', scheduleName: 'XDT PR 自动审核' },
      modelGroup: 'group-worker',
      createDefaults: expect.objectContaining({
        agentKind: 'codex',
        model: '',
        modelGroupLocalOnly: true,
      }),
    }));
    expect(sendToSessionMock.mock.calls[0]?.[0].origin).not.toHaveProperty('runId');

    sendToSessionMock.mockClear();
    await broker.call(
      { method: 'sessions.dispatch', params: { message: 'review PR' } },
      new Set(['sessions.dispatch']),
      {
        schedule: schedule({
          id: 'sched-xdt',
          name: 'XDT PR 自动审核',
          modelAgentDeviceId: 'remote-mac',
          modelAgentKind: 'codex',
          model: 'gpt-remote',
          providerId: 'openai-remote',
          modelGroup: 'group-worker',
        }),
      },
    );
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      modelGroup: 'group-worker',
      createDefaults: expect.objectContaining({ model: '', providerId: null }),
    }));

    sendToSessionMock.mockClear();
    await broker.call(
      { method: 'sessions.dispatch', params: { target_session_id: 'existing-1', message: 'follow up' } },
      new Set(['sessions.dispatch']),
      {
        schedule: schedule({
          id: 'sched-xdt',
          name: 'XDT PR 自动审核',
          modelGroup: 'group-worker',
        }),
      },
    );
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'existing-1',
      origin: { kind: 'scheduler', scheduleId: 'sched-xdt', scheduleName: 'XDT PR 自动审核' },
    }));
    expect(sendToSessionMock.mock.calls[0]?.[0]).not.toHaveProperty('modelGroup');
  });

  it('forwards silent dispatch and preserves priorArchivedAt when waking archived targets', async () => {
    sendToSessionMock.mockResolvedValue({ ok: true, targetSessionId: 'session-silent', agentKind: 'codex', wakeKind: 'created' });
    const broker = new SchedulerScriptCapabilityBroker();

    await broker.call(
      { method: 'sessions.dispatch', params: { message: 'finalize PR #819', title: 'XDT PR #819 合入收尾', silent: true } },
      new Set(['sessions.dispatch']),
      { schedule: schedule() },
    );
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      message: 'finalize PR #819',
      title: 'XDT PR #819 合入收尾',
      silent: true,
    }));
    expect(sendToSessionMock.mock.calls[0]?.[0]).not.toHaveProperty('quietArchiveOnSilentComplete');

    sendToSessionMock.mockClear();
    restoreArchivedSessionForSend.mockClear();
    getSessionRowSnapshotStrict.mockResolvedValueOnce({ status: 'archived', source: 'desktop', archivedAt: 1700000123456 });
    await broker.call(
      { method: 'sessions.dispatch', params: { target_session_id: 'archived-1', message: 'retry finalize', silent: true } },
      new Set(['sessions.dispatch']),
      { schedule: schedule() },
    );
    expect(restoreArchivedSessionForSend).toHaveBeenCalledWith('archived-1');
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'archived-1',
      silent: true,
      quietArchiveOnSilentComplete: expect.objectContaining({
        createdForSilentDispatch: false,
        priorArchivedAt: 1700000123456,
      }),
    }));

    sendToSessionMock.mockClear();
    getSessionRowSnapshotStrict.mockResolvedValueOnce({ status: 'active', source: 'desktop', archivedAt: null });
    await broker.call(
      { method: 'sessions.dispatch', params: { target_session_id: 'active-1', message: 'quiet follow-up', silent: true } },
      new Set(['sessions.dispatch']),
      { schedule: schedule() },
    );
    expect(sendToSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'active-1',
      silent: true,
    }));
    expect(sendToSessionMock.mock.calls[0]?.[0]).not.toHaveProperty('quietArchiveOnSilentComplete');

    sendToSessionMock.mockClear();
    await broker.call(
      { method: 'sessions.dispatch', params: { message: 'normal dispatch', silent: false } },
      new Set(['sessions.dispatch']),
      { schedule: schedule() },
    );
    expect(sendToSessionMock.mock.calls[0]?.[0]).not.toHaveProperty('silent');

    sendToSessionMock.mockClear();
    for (const badSilent of ['true', 1, null, {}]) {
      await expect(
        broker.call(
          { method: 'sessions.dispatch', params: { message: 'bad', silent: badSilent } },
          new Set(['sessions.dispatch']),
          { schedule: schedule() },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    }
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it('rejects host-owned session dispatch fields from scripts', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    for (const spoofed of [
      { dispatcher_session_id: 'spoofed' },
      { model_group: 'spoofed-group' },
      { origin: { kind: 'scheduler', scheduleId: 'spoofed', scheduleName: 'spoofed' } },
    ]) {
      await expect(
        broker.call(
          {
            method: 'sessions.dispatch',
            params: { message: 'x', ...spoofed },
          },
          new Set(['sessions.dispatch']),
          { schedule: schedule() },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    }
    expect(sendToSessionMock).not.toHaveBeenCalled();
  });

  it('forwards out_file to xd-atlassian and rejects unsafe paths', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    const searched = await broker.call(
      { method: 'jira.search_jql', params: { jql: 'project = DING', out_file: 'reports/r.json' } },
      new Set(['jira.read']),
      { schedule: schedule() },
    );
    expect(searched).toMatchObject({ args: { action: 'search_jql', out_file: 'reports/r.json' } });
    const got = await broker.call(
      { method: 'jira.get', params: { issue_key: 'DING-1', out_file: 'issue.json' } },
      new Set(['jira.read']),
      { schedule: schedule() },
    );
    expect(got).toMatchObject({ args: { action: 'get', out_file: 'issue.json' } });
    for (const bad of ['../escape.json', '/abs/x.json', 'a\\b.json', '', '   ']) {
      await expect(
        broker.call(
          { method: 'jira.search_jql', params: { jql: 'x', out_file: bad } },
          new Set(['jira.read']),
          { schedule: schedule() },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    }
  });

  it('registers script-channel callId before dispatch and finalizes it on success and failure', async () => {
    const broker = new SchedulerScriptCapabilityBroker();
    const absWorkdir = path.resolve(path.sep);
    await broker.call(
      { method: 'jira.get', params: { issue_key: 'DING-1', out_file: 'r.json' } },
      new Set(['jira.read']),
      { schedule: schedule({ workingDir: absWorkdir }) },
    );
    expect(registerCallMock).toHaveBeenCalledTimes(1);
    const [callId, info] = registerCallMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(info).toEqual({
      ghostId: 'xd-atlassian', toolUseId: null, sessionId: null, scriptWorkdir: absWorkdir, scriptWritePath: 'r.json', channel: 'script',
    });
    expect(callGhostToolMock).toHaveBeenCalledWith(expect.objectContaining({ callId }));
    expect(finalizeCallMock).toHaveBeenCalledWith(callId);
    expect(registerCallMock.mock.invocationCallOrder[0]).toBeLessThan(
      callGhostToolMock.mock.invocationCallOrder[0],
    );
    expect(finalizeCallMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      callGhostToolMock.mock.invocationCallOrder[0],
    );

    registerCallMock.mockClear();
    await broker.call(
      { method: 'jira.get', params: { issue_key: 'DING-1' } },
      new Set(['jira.read']),
      { schedule: schedule({ workingDir: absWorkdir }) },
    );
    expect(registerCallMock.mock.calls[0][1]).toMatchObject({ scriptWorkdir: null, channel: 'script' });

    registerCallMock.mockClear();
    finalizeCallMock.mockClear();
    callGhostToolMock.mockResolvedValueOnce({ ok: false, errorCode: 'GHOST_ASLEEP', message: 'x' });
    await expect(
      broker.call(
        { method: 'jira.get', params: { issue_key: 'DING-1' } },
        new Set(['jira.read']),
        { schedule: schedule() },
      ),
    ).rejects.toMatchObject({ code: 'GHOST_ASLEEP' });
    expect(finalizeCallMock).toHaveBeenCalledTimes(1);

    registerCallMock.mockClear();
    await broker.call(
      { method: 'jira.get', params: { issue_key: 'DING-1', out_file: 'x.json' } },
      new Set(['jira.read']),
      { schedule: schedule({ workingDir: 'relative/dir' }) },
    );
    expect(registerCallMock.mock.calls[0][1]).toMatchObject({ scriptWorkdir: null, channel: 'script' });

    registerCallMock.mockClear();
    const padded = `${absWorkdir}${path.sep}padded `;
    await broker.call(
      { method: 'jira.get', params: { issue_key: 'DING-1', out_file: 'x.json' } },
      new Set(['jira.read']),
      { schedule: schedule({ workingDir: padded }) },
    );
    expect(registerCallMock.mock.calls[0][1]).toMatchObject({ scriptWorkdir: padded, channel: 'script' });
  });

  it('端到端:脚本通道 out_file 经真实 cardService + fs 槽落进 schedule 工作目录', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-e2e-'));
    try {
      const { fsSlot } = wireRealChannel(tmp);
      let offPathResult: { ok: boolean } | null = null;
      callGhostToolMock.mockImplementation(async (request: unknown) => {
        const { callId, args } = request as { callId: string; args: Record<string, unknown> };
        const outFile = args.out_file as string;
        const w = await fsSlot.handleFsRequest('xd-atlassian', {
          op: 'write', root: 'workdir', callId, path: outFile, content: '{"issues":[1,2,3]}',
        });
        if (!w.ok) return { ok: false, errorCode: 'INTERNAL', message: w.message ?? 'write failed' };
        offPathResult = await fsSlot.handleFsRequest('xd-atlassian', {
          op: 'write', root: 'workdir', callId, path: 'src/evil.ts', content: 'x',
        });
        return { ok: true, result: { saved_to: outFile } };
      });

      const result = await new SchedulerScriptCapabilityBroker().call(
        { method: 'jira.search_jql', params: { jql: 'project = DING', out_file: 'reports/jira.json' } },
        new Set(['jira.read']),
        { schedule: schedule({ workingDir: tmp }) },
      );
      expect(result).toMatchObject({ saved_to: 'reports/jira.json' });
      expect(await fs.promises.readFile(path.join(tmp, 'reports', 'jira.json'), 'utf8')).toBe('{"issues":[1,2,3]}');
      expect(offPathResult).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(tmp, 'src', 'evil.ts'))).toBe(false);
      const usedCallId = registerCallMock.mock.calls[0][0] as string;
      const late = await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: usedCallId, path: 'reports/late.json', content: 'x',
      });
      expect(late).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(tmp, 'reports', 'late.json'))).toBe(false);
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('端到端(穿真实 pipeDispatcher):callId 下行配对、错误折叠、交卷后写拒', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-e2e-pipe-'));
    try {
      const { fsSlot } = wireRealChannel(tmp);
      const dispatcher = new GhostPipeDispatcher({
        getGhost: (id) => (id === 'xd-atlassian' ? makeInstalledGhost(id) : null),
        runtimeStateOf: () => 'running',
        spawn: async () => ({ ok: true }),
        sendToGhost: (ghostId: string, payload: GhostPipeToolCall) => {
          void (async () => {
            const outFile = (payload.args as Record<string, unknown>).out_file as string;
            const w = await fsSlot.handleFsRequest(ghostId, {
              op: 'write', root: 'workdir', callId: payload.callId, path: outFile, content: '{"via":"pipe"}',
            });
            dispatcher.handleToolResult(ghostId, w.ok
              ? { callId: payload.callId, ok: true, result: { saved_to: outFile } }
              : { callId: payload.callId, ok: false, errorCode: 'INTERNAL', message: w.message });
          })();
          return true;
        },
        timeoutMs: 5_000,
      });
      callGhostToolMock.mockImplementation((request: unknown) =>
        dispatcher.callGhostTool(request as { ghostId: string; tool: string; args: Record<string, unknown> }),
      );

      const broker = new SchedulerScriptCapabilityBroker();
      const ok = await broker.call(
        { method: 'jira.search_jql', params: { jql: 'x', out_file: 'r/pipe.json' } },
        new Set(['jira.read']),
        { schedule: schedule({ workingDir: tmp }) },
      );
      expect(ok).toMatchObject({ saved_to: 'r/pipe.json' });
      expect(await fs.promises.readFile(path.join(tmp, 'r', 'pipe.json'), 'utf8')).toBe('{"via":"pipe"}');
      const usedCallId = registerCallMock.mock.calls[0][0] as string;
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: usedCallId, path: 'r/late.json', content: 'x',
      })).toMatchObject({ ok: false });
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('writes namespaced out_file through the real dispatcher, card service and fs slot', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-ns-pipe-'));
    try {
      const installed = { ...makeInstalledGhost('xd-atlassian'), namespace: 'xd', dir: path.join(tmp, '_ns', 'xd', 'xd-atlassian') };
      mockAvailableGhosts([installed]);
      const instanceId = installedGhostStoragePart(installed);
      const { fsSlot } = wireRealChannel(tmp, installed);
      let offPathResult: { ok: boolean } | undefined;
      const dispatcher: GhostPipeDispatcher = new GhostPipeDispatcher({
        getGhost: (id) => id === instanceId || id === installed.manifest.id ? installed : null,
        runtimeStateOf: () => 'running',
        spawn: async () => ({ ok: true }),
        sendToGhost: (ghostId, payload) => {
          void (async () => {
            const outFile = (payload.args as Record<string, unknown>).out_file as string;
            const result = await fsSlot.handleFsRequest(ghostId, {
              op: 'write', root: 'workdir', callId: payload.callId, path: outFile, content: 'namespaced result',
            });
            offPathResult = await fsSlot.handleFsRequest(ghostId, {
              op: 'write', root: 'workdir', callId: payload.callId, path: 'other.json', content: 'forbidden',
            });
            dispatcher.handleToolResult(ghostId, result.ok
              ? { callId: payload.callId, ok: true, result: { saved_to: outFile } }
              : { callId: payload.callId, ok: false, errorCode: 'INTERNAL', message: result.message });
          })();
          return true;
        },
        timeoutMs: 1_000,
      });
      callGhostToolMock.mockImplementation((request: unknown) => dispatcher.callGhostTool(
        request as { ghostId: string; tool: string; args: Record<string, unknown> },
      ));

      await expect(new SchedulerScriptCapabilityBroker().call(
        { method: 'jira.get', params: { issue_key: 'DING-1', out_file: 'reports/result.json' } },
        new Set(['jira.read']), { schedule: schedule({ workingDir: tmp }) },
      )).resolves.toEqual({ saved_to: 'reports/result.json' });
      expect(await fs.promises.readFile(path.join(tmp, 'reports/result.json'), 'utf8')).toBe('namespaced result');
      expect(offPathResult).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(tmp, 'other.json'))).toBe(false);
      const callId = registerCallMock.mock.calls[0][0] as string;
      expect(registerCallMock.mock.calls[0][1]).toMatchObject({ ghostId: instanceId });
      expect(await fsSlot.handleFsRequest(instanceId, {
        op: 'write', root: 'workdir', callId, path: 'reports/result.json', content: 'late result',
      })).toMatchObject({ ok: false });
      expect(await fs.promises.readFile(path.join(tmp, 'reports/result.json'), 'utf8')).toBe('namespaced result');
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('传输层异常(callGhostTool reject)同样 finalize,旧 callId 立即失在途资格', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-reject-'));
    try {
      const { cardService } = wireRealChannel(tmp);
      callGhostToolMock.mockRejectedValueOnce(new Error('transport blew up'));
      await expect(
        new SchedulerScriptCapabilityBroker().call(
          { method: 'jira.get', params: { issue_key: 'DING-1' } },
          new Set(['jira.read']),
          { schedule: schedule({ workingDir: tmp }) },
        ),
      ).rejects.toThrow('transport blew up');
      const callId = registerCallMock.mock.calls[0][0] as string;
      expect(finalizeCallMock).toHaveBeenCalledWith(callId);
      expect(cardService.inFlightCallInfoOf(callId)).toBeNull();
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('finalizeActiveCalls(runId):终结本 run 的在途写权,并发 run 不误伤(两个 review P1)', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-finalize-'));
    const { cardService, fsSlot } = wireRealChannel(tmp);
    const gates: Array<() => void> = [];
    callGhostToolMock.mockImplementation(async () => {
      await new Promise<void>((resolve) => gates.push(resolve));
      return { ok: true, result: {} };
    });
    const broker = new SchedulerScriptCapabilityBroker();
    const granted = new Set(['jira.read'] as const);
    const pA = broker
      .call({ method: 'jira.get', params: { issue_key: 'DING-1', out_file: 'a.json' } }, granted, { schedule: schedule({ workingDir: tmp }), runId: 'run-A' })
      .catch((err: unknown) => err);
    const pB = broker
      .call({ method: 'jira.get', params: { issue_key: 'DING-2', out_file: 'b.json' } }, granted, { schedule: schedule({ workingDir: tmp }), runId: 'run-B' })
      .catch((err: unknown) => err);
    try {
      const callIdA = registerCallMock.mock.calls[0][0] as string;
      const callIdB = registerCallMock.mock.calls[1][0] as string;
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: callIdA, path: 'a.json', content: 'x',
      })).toMatchObject({ ok: true });
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: callIdB, path: 'b.json', content: 'x',
      })).toMatchObject({ ok: true });
      broker.finalizeActiveCalls('run-A');
      expect(cardService.inFlightCallInfoOf(callIdA)).toBeNull();
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: callIdA, path: 'a-late.json', content: 'x',
      })).toMatchObject({ ok: false });
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: callIdB, path: 'b.json', content: 'x',
      })).toMatchObject({ ok: true });
      broker.finalizeActiveCalls('run-B');
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: callIdB, path: 'b-late.json', content: 'x',
      })).toMatchObject({ ok: false });
    } finally {
      for (const release of gates) release();
      await Promise.all([pA, pB]);
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('同一 runId 下旧调用收尾不误删新登记:取消后 B 仍可被回收(复查 P1)', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-bucket-'));
    const { cardService, fsSlot } = wireRealChannel(tmp);
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    callGhostToolMock
      .mockImplementationOnce(async () => { await gateA; return { ok: true, result: {} }; })
      .mockImplementationOnce(async () => { await gateB; return { ok: true, result: {} }; });
    const broker = new SchedulerScriptCapabilityBroker();
    const granted = new Set(['jira.read'] as const);
    const runId = 'resident:sched-1:g1';
    const pA = broker.call(
      { method: 'jira.get', params: { issue_key: 'DING-1', out_file: 'a.json' } },
      granted,
      { schedule: schedule({ workingDir: tmp }), runId },
    );
    const callIdA = registerCallMock.mock.calls[0][0] as string;
    try {
      broker.finalizeActiveCalls(runId);
      expect(cardService.inFlightCallInfoOf(callIdA)).toBeNull();
      const pB = broker.call(
        { method: 'jira.get', params: { issue_key: 'DING-2', out_file: 'b.json' } },
        granted,
        { schedule: schedule({ workingDir: tmp }), runId },
      );
      const callIdB = registerCallMock.mock.calls[1][0] as string;
      releaseA();
      await pA;
      broker.finalizeActiveCalls(runId);
      expect(cardService.inFlightCallInfoOf(callIdB)).toBeNull();
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: callIdB, path: 'b-late.json', content: 'x',
      })).toMatchObject({ ok: false });
      releaseB();
      await pB;
    } finally {
      releaseA?.();
      releaseB?.();
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });

  it('并发调用:两个 callId 各自独立,一个 finalize 不误伤另一个的在途写权', async () => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'broker-conc-'));
    try {
      const { fsSlot } = wireRealChannel(tmp);
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      callGhostToolMock
        .mockImplementationOnce(async () => { await firstGate; return { ok: true, result: {} }; })
        .mockImplementationOnce(async () => ({ ok: true, result: {} }));
      const broker = new SchedulerScriptCapabilityBroker();
      const granted = new Set(['jira.read'] as const);
      const p1 = broker.call({ method: 'jira.get', params: { issue_key: 'DING-1', out_file: 'a.json' } }, granted, { schedule: schedule({ workingDir: tmp }) });
      const p2 = broker.call({ method: 'jira.get', params: { issue_key: 'DING-2', out_file: 'b.json' } }, granted, { schedule: schedule({ workingDir: tmp }) });
      await p2;
      const firstCallId = registerCallMock.mock.calls[0][0] as string;
      const secondCallId = registerCallMock.mock.calls[1][0] as string;
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: secondCallId, path: 'second.json', content: 'x',
      })).toMatchObject({ ok: false });
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: firstCallId, path: 'a.json', content: 'x',
      })).toMatchObject({ ok: true });
      releaseFirst();
      await p1;
      expect(await fsSlot.handleFsRequest('xd-atlassian', {
        op: 'write', root: 'workdir', callId: firstCallId, path: 'first-late.json', content: 'x',
      })).toMatchObject({ ok: false });
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  });
});

const _legacySchedule: Partial<Schedule> = { prompt: 'legacy' };
void _legacySchedule;

function makeInstalledGhost(id: string): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id,
      name: id,
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      fs: true,
      tools: [{ name: 'jira_issues', description: 'jira' }],
    } as InstalledGhost['manifest'],
    dir: '/tmp/fake-install-dir',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  };
}

function mockAvailableGhosts(ghosts: InstalledGhost[], trustedLegacyIds: string[] = []): void {
  findAvailableGhostMock.mockReset();
  findAvailableGhostMock.mockImplementation((id: string, namespace?: string | null) => {
    const resolved = resolveInstalledGhost(ghosts, id, namespace);
    return resolved.status === 'unique' ? resolved.ghost : null;
  });
  findTrustedXdGhostMock.mockReset();
  findTrustedXdGhostMock.mockImplementation((id: string) => {
    const explicit = resolveInstalledGhost(ghosts, id, 'xd');
    if (explicit.status === 'unique') return explicit.ghost;
    const legacy = resolveInstalledGhost(ghosts, id);
    return legacy.status === 'unique' && trustedLegacyIds.includes(installedGhostStoragePart(legacy.ghost))
      ? legacy.ghost
      : null;
  });
}

function wireRealChannel(tmp: string, installed = makeInstalledGhost('xd-atlassian')): { cardService: GhostCardService; fsSlot: GhostFsSlot } {
  const cardService = new GhostCardService({
    hasCardSlot: () => false,
    sanitize: (html: string) => ({ ok: true, html }),
    persist: async () => {},
    broadcast: () => {},
  });
  const fsSlot = new GhostFsSlot({
    getGhost: (id) => id === installedGhostStoragePart(installed) ? installed : null,
    dataRootDir: () => path.join(tmp, 'ghost-fs'),
    callInfo: (callId) => cardService.callInfoOf(callId),
    inFlightCallInfo: (callId) => cardService.inFlightCallInfoOf(callId),
    getSessionSnapshot: async () => null,
    requestWriteConfirm: async () => ({ confirmed: false, reason: 'cancelled' as const }),
    writeSaveDeposit: async () => null,
  });
  registerCallMock.mockImplementation((callId: string, info: never) =>
    cardService.registerCall(callId, info),
  );
  finalizeCallMock.mockImplementation((callId: string) => cardService.finalizeCall(callId));
  return { cardService, fsSlot };
}

it('keeps dispatch retry keys stable and separates different schedules', async () => {
  sendToSessionMock.mockResolvedValue({ ok: true, targetSessionId: 'owner', agentKind: 'codex', wakeKind: 'queued' });
  const broker = new SchedulerScriptCapabilityBroker();
  const request = { method: 'sessions.dispatch', params: { message: 'update', idempotency_key: 'event-1' } };
  const run = (id: string) => broker.call(request, new Set(['sessions.dispatch']), { schedule: schedule({ id, targetSessionId: 'owner' }) });
  const a = await run('one'); const b = await run('one'); const c = await run('two');
  expect(a).toMatchObject({ delivery_id: expect.stringMatching(/^schedule-delivery:/) });
  expect(b).toEqual(a); expect(c).not.toEqual(a);
  expect(sendToSessionMock.mock.calls.at(-1)?.[0]).toMatchObject({ targetSessionId: 'owner', deliveryClientId: (c as { delivery_id: string }).delivery_id });
});

describe("SchedulerScriptCapabilityBroker state capabilities", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-state-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function stateBroker(): SharedBroker {
    return new SharedBroker({} as never, { residentStateStore: new ResidentStateStore(dir) } as never);
  }

  it("state.set/state.get round-trips through the per-schedule state file", async () => {
    const broker = stateBroker();
    await broker.call({ method: "state.set", params: { key: "cursor", value: 7 } }, new Set(["state.set"]), { schedule: schedule() });
    const got = (await broker.call({ method: "state.get", params: { key: "cursor" } }, new Set(["state.get"]), { schedule: schedule() })) as { key: string; found: boolean; value: unknown };
    expect(got).toEqual({ key: "cursor", found: true, value: 7 });
  });

  it("reads back a state value above the one-shot summary cap but within the frame cap", async () => {
    const broker = stateBroker();
    const value = "x".repeat(16 * 1024);
    await broker.call({ method: "state.set", params: { key: "blob", value } }, new Set(["state.set"]), { schedule: schedule() });
    const got = (await broker.call({ method: "state.get", params: { key: "blob" } }, new Set(["state.get"]), { schedule: schedule() })) as { found: boolean; value: unknown };
    expect(got.found).toBe(true);
    expect(got.value).toBe(value);
  });

  it("missing keys report found=false; null-valued keys report found=true", async () => {
    const broker = stateBroker();
    const missing = (await broker.call({ method: "state.get", params: { key: "nope" } }, new Set(["state.get"]), { schedule: schedule() })) as { found: boolean };
    expect(missing.found).toBe(false);
    await broker.call({ method: "state.set", params: { key: "n", value: null } }, new Set(["state.set"]), { schedule: schedule() });
    const nulled = (await broker.call({ method: "state.get", params: { key: "n" } }, new Set(["state.get"]), { schedule: schedule() })) as { found: boolean; value: unknown };
    expect(nulled.found).toBe(true);
    expect(nulled.value).toBeNull();
  });

  it("one automation cannot read another automation state (file-per-schedule isolation)", async () => {
    const broker = stateBroker();
    await broker.call({ method: "state.set", params: { key: "k", value: "mine" } }, new Set(["state.set"]), { schedule: schedule({ id: "sched-a" }) });
    const other = (await broker.call({ method: "state.get", params: { key: "k" } }, new Set(["state.get"]), { schedule: schedule({ id: "sched-b" }) })) as { found: boolean };
    expect(other.found).toBe(false);
  });

  it("state writes without the state.set grant are denied; unavailable store reports UNSUPPORTED_CAPABILITY", async () => {
    const broker = stateBroker();
    await expect(broker.call({ method: "state.set", params: { key: "k", value: 1 } }, new Set([]), { schedule: schedule() }))
      .rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    const bare = new SchedulerScriptCapabilityBroker();
    await expect(bare.call({ method: "state.get", params: { key: "k" } }, new Set(["state.get"]), { schedule: schedule() }))
      .rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    await expect(bare.call({ method: "state.set", params: { key: "k", value: 1 } }, new Set(["state.set"]), { schedule: schedule() }))
      .rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  });

  it("desktop constructor passes the lease store so stale generations are rejected", async () => {
    const broker = new SchedulerScriptCapabilityBroker({
      residentStateStore: new ResidentStateStore(dir),
      residentLeaseStore: {
        read: async () => ({ scheduleId: "sched-1", generation: 2 }),
      } as never,
    });
    await expect(broker.call(
      { method: "state.get", params: { key: "k" } },
      new Set(["state.get"]),
      { schedule: schedule({ id: "sched-1" }), generation: 1 },
    )).rejects.toMatchObject({ code: "STALE_GENERATION" });
  });

  it.each([
    ["missing store", undefined],
    ["missing lease", { read: async () => null }],
  ] as const)("rejects resident calls with a %s without affecting oneshot calls", async (_label, residentLeaseStore) => {
    const broker = new SharedBroker({} as never, {
      residentStateStore: new ResidentStateStore(dir),
      residentLeaseStore,
    } as never);
    const request = { method: "state.set", params: { key: "k", value: 1 } };
    const grants = new Set(["state.set"] as const);
    const context = { schedule: schedule() };
    await expect(broker.call(request, grants, { ...context, generation: 1 }))
      .rejects.toMatchObject({ code: "STALE_GENERATION" });
    await expect(broker.call({ method: "state.get", params: { key: "k" } }, new Set(["state.get"]), context))
      .resolves.toMatchObject({ found: false });
    await broker.call(request, grants, context);
    await expect(broker.call({ method: "state.get", params: { key: "k" } }, new Set(["state.get"]), context))
      .resolves.toMatchObject({ found: true, value: 1 });
  });

  it("stale resident generations cannot read or write state", async () => {
    const broker = new SharedBroker({} as never, {
      residentStateStore: new ResidentStateStore(dir),
      residentLeaseStore: {
        read: async () => ({ scheduleId: "sched-1", generation: 2 }),
      },
    } as never);
    await expect(broker.call({ method: "state.set", params: { key: "k", value: 1 } }, new Set(["state.set"]), { schedule: schedule({ id: "sched-1" }), generation: 1 }))
      .rejects.toMatchObject({ code: "STALE_GENERATION" });
    await expect(broker.call({ method: "state.get", params: { key: "k" } }, new Set(["state.get"]), { schedule: schedule({ id: "sched-1" }), generation: 1 }))
      .rejects.toMatchObject({ code: "STALE_GENERATION" });
    await expect(broker.call({ method: "host.capabilities", params: {} }, new Set([]), { schedule: schedule({ id: "sched-1" }), generation: 1 }))
      .rejects.toMatchObject({ code: "STALE_GENERATION" });
    await expect(broker.call({ method: "notify", params: { title: "t", body: "b" } }, new Set(["notify"]), { schedule: schedule({ id: "sched-1" }), generation: 1 }))
      .rejects.toMatchObject({ code: "STALE_GENERATION" });
    const fresh = new SharedBroker({} as never, {
      residentStateStore: new ResidentStateStore(dir),
      residentLeaseStore: {
        read: async () => ({ scheduleId: "sched-1", generation: 2 }),
      },
    } as never);
    await fresh.call({ method: "state.set", params: { key: "k", value: 1 } }, new Set(["state.set"]), { schedule: schedule({ id: "sched-1" }), generation: 2 });
    expect(((await fresh.call({ method: "state.get", params: { key: "k" } }, new Set(["state.get"]), { schedule: schedule({ id: "sched-1" }), generation: 2 })) as { value: unknown }).value).toBe(1);
  });

  it("notify sends through the host channel and identifies the automation", async () => {
    const sent: Array<{ title: string; body: string }> = [];
    const broker = new SchedulerScriptCapabilityBroker({
      notifyUser: ({ schedule: target, title, body }: { schedule: { name: string }; title: string; body: string }) => {
        sent.push({ title: `${target.name} · ${title}`, body });
      },
    } as never);
    const result = (await broker.call(
      { method: "notify", params: { title: "构建完成", body: "全部通过" } },
      new Set(["notify"]),
      { schedule: schedule({ name: "夜间构建" }) },
    )) as { delivered: boolean; remaining: number };
    expect(sent).toEqual([{ title: "夜间构建 · 构建完成", body: "全部通过" }]);
    expect(result).toEqual({ delivered: true, remaining: 9 });
  });

  it("notify is limited to 10 per executor per hour and denies without the grant", async () => {
    const notifyUser = vi.fn();
    let generation = 2;
    const broker = new SchedulerScriptCapabilityBroker({
      notifyUser,
      residentLeaseStore: { read: async () => ({ generation }) },
    } as never);
    for (let i = 0; i < 10; i += 1) {
      await broker.call({ method: "notify", params: { title: "t", body: "b" } }, new Set(["notify"]), { schedule: schedule(), generation: 2 });
    }
    await expect(
      broker.call({ method: "notify", params: { title: "t", body: "b" } }, new Set(["notify"]), { schedule: schedule(), generation: 2 }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(notifyUser).toHaveBeenCalledTimes(10);
    generation = 3;
    await expect(
      broker.call({ method: "notify", params: { title: "t", body: "b" } }, new Set(["notify"]), { schedule: schedule(), generation: 3 }),
    ).resolves.toBeTruthy();
    await expect(
      broker.call({ method: "notify", params: { title: "t", body: "b" } }, new Set([]), { schedule: schedule() }),
    ).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    const bare = new SchedulerScriptCapabilityBroker();
    await expect(
      bare.call({ method: "notify", params: { title: "t", body: "b" } }, new Set(["notify"]), { schedule: schedule() }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  });

  it("factory runtimes resolve the store lazily and exactly once", async () => {
    let built = 0;
    const factory = () => {
      built += 1;
      return new ResidentStateStore(dir);
    };
    const broker = new SchedulerScriptCapabilityBroker(
      { residentStateStoreFactory: factory } as never,
    );
    await broker.call({ method: "state.set", params: { key: "k", value: 1 } }, new Set(["state.set"]), { schedule: schedule() });
    await broker.call({ method: "state.get", params: { key: "k" } }, new Set(["state.get"]), { schedule: schedule() });
    expect(built).toBe(1);
  });
});
it('looks up keyed scheduler delivery in a fresh broker without dispatching or restoring the target', async () => {
  const sender = new SchedulerScriptCapabilityBroker();
  const context = { schedule: schedule({ targetSessionId: 'owner' }) };
  const granted = new Set(['sessions.dispatch'] as const);
  const params = { idempotency_key: 'event-1' };
  sendToSessionMock.mockResolvedValue({ ok: true, targetSessionId: 'owner', agentKind: 'codex', wakeKind: 'queued' });
  const sent = await sender.call({ method: 'sessions.dispatch', params: { ...params, message: 'update' } },
    granted, context) as { delivery_id: string };
  const broker = new SchedulerScriptCapabilityBroker();
  const request = { method: 'sessions.delivery_status', params };
  sendToSessionMock.mockClear();
  restoreArchivedSessionForSend.mockClear();
  for (const state of ['pending', 'accepted', 'removed', 'unknown']) {
    readReceipts.mockResolvedValueOnce([{ clientId: sent.delivery_id, state }]);
    await expect(broker.call(request, granted, context)).resolves.toMatchObject({ delivery_id: sent.delivery_id, state });
    expect(readReceipts).toHaveBeenLastCalledWith('owner', [sent.delivery_id], { readOnly: true, supportsUnsentInputs: true });
  }
  await expect(broker.call(request, new Set(), context)).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
  await expect(broker.call({ ...request, params: { ...params, target_session_id: 'other' } }, granted, context))
    .rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(broker.call({ ...request, params: { ...params, delivery_id: sent.delivery_id } }, granted,
    { schedule: schedule({ id: 'other', targetSessionId: 'owner' }) })).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(broker.call({ ...request, params: { delivery_id: sent.delivery_id } }, granted, context))
    .rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(readReceipts).toHaveBeenCalledTimes(4);
  readReceipts.mockRejectedValueOnce(new Error('unsettled cancellation'));
  await expect(broker.call(request, granted, context)).rejects.toThrow('unsettled cancellation');
  expect(sendToSessionMock).not.toHaveBeenCalled();
  expect(restoreArchivedSessionForSend).not.toHaveBeenCalled();
});
