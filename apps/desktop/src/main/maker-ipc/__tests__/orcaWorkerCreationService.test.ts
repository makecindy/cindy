import type { ModelGroupSessionStart } from '../../model-groups/sessionStart';
import { remoteAgentInvoker } from '../../remote-agent/controller/runClient';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { OwnerSessionStorage } from '../../localDb/sessionStorageAdapter';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { linkBotToCollabSession } from '../../localDb/orcaTeamStore.js';
import * as schema from '../../localDb/schema.js';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readHostCollaborationSettings } from '../../maker-host/collaborationSettingsCore.js';
import { resolveAgentCredentialMode, type AgentKind, type SessionMeta } from '@cindy/maker-core';
import { beginComputerDriverMaintenance, pauseComputerDriverMaintenanceForClientUpgrade } from '../../host-platform/computer-maintenance-lease';
import { describe, expect, it, vi } from 'vitest';
import { remoteWorkerProjectFailure } from '../../../renderer/features/cc-agent/collaborationErrors';
import { throwOrcaServiceFailure } from '../orcaServiceFailure';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES } from '../../../shared/orca-worker-project';

import {
  buildNoProviderMessage,
  buildOrcaLeadSessionSnapshot,
  createOrcaWorkerCreationService,
  orcaWorkerTitle,
  providerRouteRequiresExplicitSelection,
  type OrcaWorkerCreationDeps,
  type OrcaWorkerCreateParams,
  type OrcaWorkerModelCapabilities,
  type OrcaWorkerProviderRoutingContext,
  type OrcaWorkerProviderSnapshot,
} from '../orcaWorkerCreationService';
import { type DispatchWorkerTaskResult, type OrcaWorkerStatus } from '../orcaTeamService';
import type { MakerSessionCreateOpts } from '../sessionRequest';
import { CredentialModeSwitchBusyError } from '../../maker-host/codex-credential-switch';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';
import { deviceAvailableModels, deviceWorkerRoutingContext, sshCodexWorkerRoutingContext } from '../orcaProviderRoutingContext';
import type { ProviderView } from '@cindy/model-providers';
import { resolveSessionGitDir, resolveWorkerInheritedDirectory } from '../../git-context/sessionDirResolver';
import { admitPluginEngineSwitchTarget } from '../pluginEngineSessionAdmission';
import type { PluginEngineView } from '../../../shared/pluginEngines';

vi.mock('electron-store', () => ({ default: class {} }));

describe('SSH Codex Worker catalog', () => {
  it.each([undefined, 'remote-next', 'controller-only'])('uses remote membership and defaults for %s', async (model) => {
    const models = ['remote-default', 'remote-lead', 'remote-next'].map((id) => ({
      id, efforts: ['low'], defaultEffort: 'low', supportsFastMode: false,
    }));
    const routing = sshCodexWorkerRoutingContext([{ name: 'Remote', models: { codex: models } } as ProviderView]);
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({ id: 'lead-1', agentKind: 'codex' as const, workspaceKind: 'project' as const,
        workingDir: '/srv/repo', model: 'remote-lead', effort: 'low', permissionMode: 'default',
        fastMode: false, providerId: 'openai', remoteHostId: 'remote-builder' })),
      getProviderRoutingContext: vi.fn(async () => routing),
      getWorkerDefaults: vi.fn(() => ({ model: 'controller-only', providerId: 'xd', effort: 'high' })),
    });
    const result = await service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'codex', model });
    expect(deps.getProviderRoutingContext).toHaveBeenCalledWith('codex', 'remote-builder');
    expect(deps.getAvailableModels).not.toHaveBeenCalled();
    expect(deps.getWorkerDefaults).not.toHaveBeenCalled();
    if (model === 'controller-only') {
      expect(result.ok).toBe(false);
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
    } else {
      expect(result.ok).toBe(true);
      expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
        model: model ?? 'remote-lead', providerId: 'openai', remoteHostId: 'remote-builder', effort: 'low', fastMode: false,
      }));
    }
  });
});

describe('orcaWorkerTitle', () => {
  it('names the role once when the label repeats it', () => {
    expect(orcaWorkerTitle('reader', 'reader')).toBe('Worker · reader');
    expect(orcaWorkerTitle('Reviewer', 'reviewer')).toBe('Worker · Reviewer');
    expect(orcaWorkerTitle('developer', 'developer-2')).toBe('Worker · developer · developer-2');
    expect(orcaWorkerTitle('转写', 'transcribe')).toBe('Worker · 转写 · transcribe');
  });
});

describe('Worker running on another device (execution device)', () => {
  const remoteDeps = (overrides: Partial<OrcaWorkerCreationDeps> = {}) => createDeps({
    openRemoteWorker: vi.fn(async (input) => ({
      ok: true as const,
      proxySessionId: 'proxy-1',
      remoteSessionId: 'remote-1',
      proxySession: {
        title: input.title, agentKind: input.agent === 'claude-code' ? 'cc' : input.agent,
        model: input.model ?? 'device-default-model', effort: input.effort ?? null,
        permissionMode: input.permissionMode, fastMode: input.fast === true,
      },
      agent: input.agent,
      model: input.model ?? 'device-default-model',
      workingDir: input.workingDir ?? '/Users/demo/Cindy/dialogues/remote-1',
    })),
    recordRemoteWorker: vi.fn(async () => undefined),
    discardRemoteWorker: vi.fn(async () => undefined),
    ...overrides,
  });

  it('applies the Lead computer default to remote AI assignments without reading local Worker memory', async () => {
    const choice = { agent: 'codex', model: 'remote-only', effort: 'high' } as const;
    const { deps, service } = remoteDeps({
      readCollaborationSettings: () => ({ workerSoftLimit: 3, workerHardLimit: 5, remoteWorkerModel: choice }),
      getCreationSelection: vi.fn(),
    });
    const request = { leadSessionId: 'lead-1', role: 'developer', label: 'build', useCreationPrefs: true, executionDeviceId: 'other' };
    expect(await service.createWorker(request)).toMatchObject({
      ok: true, resolved: choice, defaults: { source: 'remote-default' },
    });
    expect(deps.openRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'other', ...choice }));
    expect(deps.getCreationSelection).not.toHaveBeenCalled();
    expect(deps.getProviderRoutingContext).not.toHaveBeenCalled();
  });

  it('keeps the execution computer policy until a remote default is set and never retries a rejected default', async () => {
    const request = { leadSessionId: 'lead-1', role: 'developer', label: 'build',
      executionDeviceId: 'other', useCreationPrefs: true, agent: 'codex' as const };
    const original = remoteDeps();
    expect(await original.service.createWorker(request)).toMatchObject({
      ok: true, defaults: { source: 'original-policy' }, resolved: { model: 'device-default-model', effort: null },
    });
    const rejection = { ok: false, errorCode: 'INVALID_PARAMS', message: 'effort unavailable' } as const;
    const { service, deps } = remoteDeps({
      readCollaborationSettings: () => ({ workerSoftLimit: 3, workerHardLimit: 5,
        remoteWorkerModel: { agent: 'codex', model: 'remote-only', effort: 'high' } }),
      openRemoteWorker: vi.fn(async () => rejection),
    });
    expect(await service.createWorker(request)).toEqual(rejection);
    expect(deps.openRemoteWorker).toHaveBeenCalledOnce();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it.each([
    [{ agent: 'codex', effort: 'low' }, { agent: 'codex', model: 'remote-only', effort: 'low' }],
    [{ agent: 'codex', model: 'remote-only' }, { agent: 'codex', model: 'remote-only', effort: 'high' }],
    [{ agent: 'pi', model: 'specific' }, { agent: 'pi', model: 'specific', effort: null }],
    [{ agent: 'codex', model: 'saved', useCreationPrefs: false }, { model: 'saved', effort: null }],
    [{ agent: 'codex', botId: 'companion' }, { model: 'device-default-model', effort: null }],
    [{ modelGroup: 'team-route' }, { model: 'device-default-model', effort: null }],
  ] as const)('respects remote overrides %j', async (overrides, expected) => {
    const { service } = remoteDeps({
      readCollaborationSettings: () => ({ workerSoftLimit: 3, workerHardLimit: 5,
        remoteWorkerModel: { agent: 'codex', model: 'remote-only', effort: 'high' } }),
    });
    expect(await service.createWorker({ leadSessionId: 'lead-1', role: 'developer', label: 'build',
      executionDeviceId: 'other', useCreationPrefs: true, ...overrides })).toMatchObject({ ok: true, resolved: expected });
  });

  it('creates the task on the device, records a proxy worker and skips local model admission', async () => {
    const { deps, service } = remoteDeps();
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: '转写', label: 'transcribe', agent: 'claude-code',
      executionDeviceId: 'mac-mini', workingDir: '/Users/demo/Interviews', model: 'only-on-device',
    });
    expect(result).toMatchObject({
      ok: true,
      workerSessionId: 'proxy-1',
      workingDir: '/Users/demo/Interviews',
      resolved: { agent: 'claude-code', model: 'only-on-device', label: 'transcribe' },
    });
    expect(deps.openRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'mac-mini', workerId: 'worker-1', teamId: 'team-1', leadSessionId: 'lead-1',
      label: 'transcribe', role: '转写', agent: 'claude-code', model: 'only-on-device',
      permissionMode: 'auto', workingDir: '/Users/demo/Interviews', title: 'Worker · 转写 · transcribe',
    }));
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.recordRemoteWorker).toHaveBeenCalledWith({
      workerId: 'worker-1', teamId: 'team-1', leadSessionId: 'lead-1',
      proxySessionId: 'proxy-1', deviceId: 'mac-mini', remoteSessionId: 'remote-1',
      proxySession: expect.objectContaining({ model: 'only-on-device', agentKind: 'cc' }),
      label: 'transcribe', role: '转写',
      workingDir: '/Users/demo/Interviews',
    });
    expect(deps.getProviderRoutingContext).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.resolveWorkerWorkingDir).not.toHaveBeenCalled();
    expect(deps.releaseWorkerCreationReservation).toHaveBeenCalledWith('worker-1');
  });

  it('lets the device allocate a directory when none is given and accepts Windows paths', async () => {
    const { deps, service } = remoteDeps();
    await service.createWorker({
      leadSessionId: 'lead-1', role: 'dev', label: 'a', agent: 'codex', executionDeviceId: 'office',
    });
    expect(deps.openRemoteWorker).toHaveBeenLastCalledWith(expect.not.objectContaining({ workingDir: expect.anything() }));
    const windows = await service.createWorker({
      leadSessionId: 'lead-1', role: 'dev', label: 'b', agent: 'codex', executionDeviceId: 'office',
      workingDir: 'D:\\projects\\site',
    });
    expect(windows.ok).toBe(true);
  });

  it.each([false, true])('reports admitted remote Fast %s instead of the request after recording the Worker', async fastMode => {
    const { deps, service } = remoteDeps({
      openRemoteWorker: vi.fn(async () => ({ ok: true as const,
        proxySessionId: 'proxy-1', remoteSessionId: 'remote-1', agent: 'codex' as const,
        model: 'device-model', workingDir: '/remote',
        proxySession: { title: 'Worker', model: 'device-model', agentKind: 'codex', effort: null,
          permissionMode: 'auto', fastMode },
      })),
    });
    await expect(service.createWorker({ leadSessionId: 'lead-1', role: 'dev', label: 'a',
      agent: 'codex', executionDeviceId: 'mac-mini', fast: !fastMode })).resolves.toMatchObject({
      ok: true, resolved: { fastMode },
    });
    expect(deps.recordRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
      proxySession: expect.objectContaining({ fastMode }),
    }));
  });

  it.each(['medium', 'low', ''])('reports the admitted remote effort %s after recording the Worker', async effort => {
    const { deps, service } = remoteDeps({
      openRemoteWorker: vi.fn(async () => ({ ok: true as const,
        proxySessionId: 'proxy-1', remoteSessionId: 'remote-1', agent: 'codex' as const,
        model: 'device-model', workingDir: '/remote',
        proxySession: { title: 'Worker', model: 'device-model', agentKind: 'codex', effort,
          permissionMode: 'auto', fastMode: false },
      })),
    });
    await expect(service.createWorker({ leadSessionId: 'lead-1', role: 'dev', label: 'a',
      agent: 'codex', executionDeviceId: 'mac-mini' })).resolves.toMatchObject({
      ok: true, resolved: { effort: effort || null },
    });
    expect(deps.recordRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
      proxySession: expect.objectContaining({ effort }),
    }));
  });

  it.each([
    ['relative directory', { workingDir: 'relative/dir' }],
    ['malformed device id', { executionDeviceId: 'bad id/../' }],
  ])('rejects a %s before reserving a slot', async (_name, patch) => {
    const { deps, service } = remoteDeps();
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'dev', label: 'a', agent: 'codex', executionDeviceId: 'office', ...patch,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.openRemoteWorker).not.toHaveBeenCalled();
  });

  it('refuses a remote Worker worktree before reserving a slot while desktop maintenance is paused', async () => {
    const { deps, service } = remoteDeps({
      admitRemoteWorktreeCreation: beginComputerDriverMaintenance,
      findPendingOwnedWorker: async () => undefined,
    });
    const paused = pauseComputerDriverMaintenanceForClientUpgrade();
    expect(paused).not.toBeNull();
    try {
      const result = await service.createWorker({
        leadSessionId: 'lead-1', role: 'dev', label: 'a', agent: 'codex', executionDeviceId: 'office',
        workingDir: '/remote/project', worktree: { sourceBranch: 'main' },
      });
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('Driver maintenance is paused') });
      expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
      expect(deps.openRemoteWorker).not.toHaveBeenCalled();
    } finally {
      paused?.release();
    }
  });

  it('lets a tool retry an attached Worktree Worker through the existing label admission', async () => {
    const { deps, service } = remoteDeps({
      findPendingOwnedWorker: async () => ({ workerId: 'committed-worker', attached: true }),
      admitRemoteWorktreeCreation: () => () => {},
      listWorkersByLead: vi.fn(async () => [{ id: 'committed-worker', label: 'tester', status: 'idle' as const }]),
      openRemoteWorker: vi.fn(async () => ({
        ok: true as const, proxySessionId: 'committed-proxy', remoteSessionId: 'committed-remote',
        proxySession: { title: 'Tester', agentKind: 'codex', model: 'test-model', effort: null, permissionMode: 'auto', fastMode: false } as const,
        agent: 'codex' as const, model: 'test-model', workingDir: '/remote/checkout', worktree: { branch: 'cindy/checkout', path: '/remote/checkout' },
      })),
      recordRemoteWorker: vi.fn(async () => ({ recovered: true as const })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'tester', label: 'tester', agent: 'codex', executionDeviceId: 'office',
      workingDir: '/remote/project', worktree: {}, useCreationPrefs: true,
    });
    expect(result).toMatchObject({ ok: true, workerId: 'committed-worker', recovered: true });
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.openRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({ workerId: 'committed-worker' }));
  });

  it('keeps SSH execution on its original SSH host', async () => {
    const { deps, service } = remoteDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1', agentKind: 'codex' as const, workspaceKind: 'project' as const, workingDir: '/repo',
        model: 'gpt-5.5', effort: 'medium', permissionMode: 'default', fastMode: false, providerId: 'xd',
        remoteHostId: 'host-1',
      })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'dev', label: 'a', agent: 'codex', executionDeviceId: 'office',
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(deps.openRemoteWorker).not.toHaveBeenCalled();
  });

  it.each([undefined, null, 'provider-pc'])('places a remote-model Lead’s Worker on its work computer with Agent selection %s', async agentDeviceId => {
    const { deps, service } = remoteDeps({
      getLeadSessionRow: vi.fn(async () => ({ id: 'lead-1', agentKind: 'codex' as const,
        workspaceKind: 'project' as const, workingDir: 'D:/lead', model: 'gpt-5.5',
        effort: 'medium', permissionMode: 'default', fastMode: false, providerId: 'openai',
        remoteHostId: null, agentDeviceId: 'lead-model-pc' })),
    });
    const result = await service.createWorker({ leadSessionId: 'lead-1', role: 'tester', label: 'mac',
      agent: 'codex', executionDeviceId: 'mac', workingDir: '/Users/demo/project',
      ...(agentDeviceId !== undefined ? { agentDeviceId } : {}) });
    expect(result).toMatchObject({ ok: true, executionDeviceId: 'mac', workingDir: '/Users/demo/project' });
    const opened = vi.mocked(deps.openRemoteWorker!).mock.calls[0]![0];
    if (agentDeviceId === undefined) expect(opened).not.toHaveProperty('agentDeviceId');
    else expect(opened.agentDeviceId).toBe(agentDeviceId);
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.getProviderRoutingContext).not.toHaveBeenCalled();
  });

  it('passes through device errors without recording a worker', async () => {
    const { deps, service } = remoteDeps({
      openRemoteWorker: vi.fn(async () => ({
        ok: false as const, errorCode: 'UNSUPPORTED_CAPABILITY' as const, message: 'Mac mini 需要更新',
      })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'dev', label: 'a', agent: 'codex', executionDeviceId: 'mac-mini',
    });
    expect(result).toEqual({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Mac mini 需要更新' });
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.releaseWorkerCreationReservation).toHaveBeenCalledWith('worker-1');
  });

  it('discards the device task when persisting the worker fails', async () => {
    const { deps, service } = remoteDeps({
      recordRemoteWorker: vi.fn(async () => { throw new Error('disk full'); }),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'dev', label: 'a', agent: 'codex', executionDeviceId: 'mac-mini',
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
    expect(deps.discardRemoteWorker).toHaveBeenCalledWith({
      proxySessionId: 'proxy-1', deviceId: 'mac-mini', remoteSessionId: 'remote-1',
    });
    expect(deps.recordRemoteWorker).toHaveBeenCalledOnce();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.removeWorker).not.toHaveBeenCalled();
  });

  it('reports remote workers as unsupported when the host did not wire them', async () => {
    const { service } = createDeps();
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'dev', label: 'a', agent: 'codex', executionDeviceId: 'mac-mini',
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
  });
});

describe('Worker of a lead whose agent runs on another computer', () => {
  const sparkModels = ['spark/qwen', 'spark/deepseek'].map((id) => ({
    id, name: id, efforts: ['low', 'high'], defaultEffort: 'high', supportsFastMode: false,
  }));
  const views = [
    { id: 'spark', name: 'Spark', source: 'user', agents: ['claude-code', 'pi'], connected: true,
      models: { 'claude-code': sparkModels, pi: sparkModels }, routing: { 'claude-code': {}, pi: {} } },
    { id: 'offline', name: 'Offline', source: 'user', agents: ['pi'], connected: false,
      models: { pi: [{ id: 'offline/model', name: 'Offline', efforts: [], defaultEffort: null }] }, routing: { pi: {} } },
  ] as unknown as ProviderView[];
  const deviceLead = (overrides: Record<string, unknown> = {}) => ({
    id: 'lead-1', agentKind: 'pi' as const, workspaceKind: 'project' as const, workingDir: '/Users/me/repo',
    model: 'spark/qwen', effort: 'high', permissionMode: 'default', fastMode: false, providerId: 'spark',
    remoteHostId: null, agentDeviceId: 'device-b', ...overrides,
  });

  it.each([undefined, 'spark/deepseek', 'local-only'])('uses that computer for membership and defaults (%s)', async (model) => {
    const routing = deviceWorkerRoutingContext(views, 'pi');
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => deviceLead()),
      getProviderRoutingContext: vi.fn(async () => routing),
      getWorkerDefaults: vi.fn(() => ({ model: 'local-only', providerId: 'xd', effort: 'high' })),
    });
    const result = await service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'pi', model });
    expect(deps.getProviderRoutingContext).toHaveBeenCalledWith('pi', null, 'device-b');
    expect(deps.getAvailableModels).not.toHaveBeenCalled();
    expect(deps.getWorkerDefaults).not.toHaveBeenCalled();
    if (model === 'local-only') {
      expect(result.ok).toBe(false);
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
      return;
    }
    expect(result.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      model: model ?? 'spark/qwen', providerId: 'spark', agentDeviceId: 'device-b',
    }));
    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: 'device-b' }));
  });

  it("starts from that computer's first model when the lead uses another agent", async () => {
    const routing = deviceWorkerRoutingContext(views, 'claude-code');
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => deviceLead({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' })),
      getProviderRoutingContext: vi.fn(async () => routing),
    });
    const result = await service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'claude-code' });
    expect(result.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'claude-code', model: 'spark/qwen', providerId: 'spark', agentDeviceId: 'device-b',
    }));
  });

  it('lists only connected sources of that computer', () => {
    expect(deviceAvailableModels(views, 'pi')).toEqual([
      ...sparkModels.map(model => ({ id: model.id, label: model.name, providers: [{ id: 'spark', name: 'Spark',
        access: undefined,
        modelDetails: expect.objectContaining({ efforts: ['low', 'high'], defaultEffort: 'high', supportsFastMode: false }),
      }], defaultProviderId: 'spark' })),
    ]);
    expect(deviceAvailableModels(views, 'codex')).toEqual([]);
  });

  describe('when the Worker picks its own Agent location', () => {
    const create = (service: ReturnType<typeof createDeps>['service'], patch: Partial<OrcaWorkerCreateParams>) =>
      service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'pi', ...patch });

    it("runs a local Lead's Worker on another computer with that computer's catalog", async () => {
      const routing = deviceWorkerRoutingContext(views, 'pi');
      const { deps, service } = createDeps({ getProviderRoutingContext: vi.fn(async () => routing) });
      const result = await create(service, { model: 'spark/deepseek', agentDeviceId: 'device-b' });
      expect(result).toMatchObject({ ok: true, resolved: { model: 'spark/deepseek', providerId: 'spark', agentDeviceId: 'device-b' } });
      expect(deps.getProviderRoutingContext).toHaveBeenCalledWith('pi', null, 'device-b');
      expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
        model: 'spark/deepseek', providerId: 'spark', agentDeviceId: 'device-b',
      }));
    });

    it("runs a remote Lead's Worker on the task computer when asked", async () => {
      const { deps, service } = createDeps({ getLeadSessionRow: vi.fn(async () => deviceLead({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'xd' })) });
      const result = await service.createWorker({
        leadSessionId: 'lead-1', role: 'dev', label: 'dev', agent: 'codex', model: 'gpt-5.4', agentDeviceId: null,
      });
      expect(result).toMatchObject({ ok: true, resolved: { agentDeviceId: null } });
      expect(deps.getProviderRoutingContext).toHaveBeenCalledWith('codex', null);
      const opts = vi.mocked(deps.bootstrapSession).mock.calls[0]![0];
      expect(opts).not.toHaveProperty('agentDeviceId');
    });

    it("does not carry the Lead's model to a computer that lacks it", async () => {
      const { service } = createDeps({
        getLeadSessionRow: vi.fn(async () => deviceLead({ agentKind: 'codex', model: 'gpt-only-on-b', providerId: 'xd' })),
      });
      const result = await service.createWorker({
        leadSessionId: 'lead-1', role: 'dev', label: 'dev', agent: 'codex', agentDeviceId: null,
      });
      expect(result).toMatchObject({ ok: true, resolved: { model: 'gpt-5.5', agentDeviceId: null } });
    });

    it("does not carry the Lead's source to a different computer", async () => {
      const routing = deviceWorkerRoutingContext(views, 'pi');
      const { deps, service } = createDeps({
        getLeadSessionRow: vi.fn(async () => deviceLead({ providerId: 'other' })),
        getProviderRoutingContext: vi.fn(async () => routing),
      });
      const result = await create(service, { agentDeviceId: 'device-c' });
      expect(result).toMatchObject({ ok: true, resolved: { model: 'spark/qwen', providerId: 'spark', agentDeviceId: 'device-c' } });
      expect(deps.getProviderRoutingContext).toHaveBeenCalledWith('pi', null, 'device-c');
    });

    it('identifies denied model access before reserving a Worker on the task computer', async () => {
      const { deps, service } = createDeps({
        getProviderRoutingContext: vi.fn(async () => {
          throw Object.assign(new Error('access revoked by target device'), { code: 'ACCESS_REVOKED' });
        }),
      });
      await expect(create(service, { agentDeviceId: 'device-a' })).resolves.toMatchObject({
        ok: false, errorCode: 'DEVICE_LINK_ACCESS_REVOKED',
        message: 'The model computer has revoked access from the task computer.',
      });
      expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    });

    it.each([
      ['[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share', 'REMOTE_AGENT_SHARE_PAUSED'],
      ['[DEVICE_LINK_NOT_CONNECTED] offline', 'REMOTE_AGENT_DEVICE_UNREACHABLE'],
    ])('fails before reserving a slot when that catalog cannot be read (%s)', async (message, errorCode) => {
      const { deps, service } = createDeps({
        getProviderRoutingContext: vi.fn(async () => { throw new Error(message); }),
      });
      const result = await create(service, { agentDeviceId: 'share:abc' });
      expect(result).toMatchObject({ ok: false, errorCode });
      expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
    });

    it.each([
      ['an SSH Lead', { lead: { remoteHostId: 'host-1' }, params: {} }],
      ['a malformed id', { lead: {}, params: { agentDeviceId: 'bad id/..' } }],
    ])('rejects another computer for %s', async (_name, { lead, params }) => {
      const { deps, service } = createDeps({
        getLeadSessionRow: vi.fn(async () => deviceLead({ agentDeviceId: null, ...lead })),
      });
      const result = await create(service, { agentDeviceId: 'device-b', ...params });
      expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
      expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    });

    it('treats this computer as the task computer', async () => {
      const { deps, service } = createDeps({ isSelfDeviceId: (id) => id === 'self-pc' });
      const result = await service.createWorker({
        leadSessionId: 'lead-1', role: 'dev', label: 'dev', agent: 'codex', agentDeviceId: 'self-pc',
      });
      expect(result).toMatchObject({ ok: true, resolved: { agentDeviceId: null } });
      expect(deps.getProviderRoutingContext).toHaveBeenCalledWith('codex', null);
    });
  });

  describe('when the Lead runs through a provider group', () => {
    const create = (service: ReturnType<typeof createDeps>['service'], patch: Partial<OrcaWorkerCreateParams> = {}) =>
      service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'pi', ...patch });
    const groupedLead = (overrides: Record<string, unknown> = {}) => deviceLead({
      providerId: 'spark-b',
      providerGroupEntry: { agentDeviceId: null, providerId: 'spark' },
      ...overrides,
    });

    it('follows the group entry when no location is given, so the group picks the computer', async () => {
      const routing = deviceWorkerRoutingContext(views, 'pi');
      const { deps, service } = createDeps({
        getLeadSessionRow: vi.fn(async () => groupedLead()),
        getProviderRoutingContext: vi.fn(async () => routing),
      });
      const result = await create(service);
      expect(result).toMatchObject({ ok: true, resolved: { model: 'spark/qwen', providerId: 'spark', agentDeviceId: null } });
      expect(deps.getProviderRoutingContext).toHaveBeenCalledTimes(1);
      expect(deps.getProviderRoutingContext).toHaveBeenCalledWith('pi', null);
      const opts = vi.mocked(deps.bootstrapSession).mock.calls[0]![0];
      expect(opts).toMatchObject({ model: 'spark/qwen', providerId: 'spark' });
      expect(opts).not.toHaveProperty('agentDeviceId');
    });

    it("treats the Lead's own computer and source chosen in the panel as following the Lead", async () => {
      const routing = deviceWorkerRoutingContext(views, 'pi');
      const { deps, service } = createDeps({
        getLeadSessionRow: vi.fn(async () => groupedLead()),
        getProviderRoutingContext: vi.fn(async () => routing),
      });
      const result = await create(service, { agentDeviceId: 'device-b', providerId: 'spark-b', model: 'spark/deepseek' });
      expect(result).toMatchObject({ ok: true, resolved: { model: 'spark/deepseek', providerId: 'spark', agentDeviceId: null } });
      expect(vi.mocked(deps.bootstrapSession).mock.calls[0]![0]).not.toHaveProperty('agentDeviceId');
    });

    it('follows a group that lives on another computer', async () => {
      const routing = deviceWorkerRoutingContext(views, 'pi');
      const { deps, service } = createDeps({
        getLeadSessionRow: vi.fn(async () => groupedLead({ providerGroupEntry: { agentDeviceId: 'device-g', providerId: 'spark' } })),
        getProviderRoutingContext: vi.fn(async () => routing),
      });
      const result = await create(service);
      expect(result).toMatchObject({ ok: true, resolved: { providerId: 'spark', agentDeviceId: 'device-g' } });
      expect(deps.getProviderRoutingContext).toHaveBeenCalledWith('pi', null, 'device-g');
      expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: 'device-g', providerId: 'spark' }));
    });

    it("stays with the Lead's computer when the group entry does not offer the model", async () => {
      const routing = deviceWorkerRoutingContext(views, 'pi');
      const empty = deviceWorkerRoutingContext([], 'pi');
      const { deps, service } = createDeps({
        getLeadSessionRow: vi.fn(async () => groupedLead({ providerId: 'spark' })),
        getProviderRoutingContext: vi.fn(async (_agent, _host, device) => (device === 'device-b' ? routing : empty)),
      });
      const result = await create(service);
      expect(result).toMatchObject({ ok: true, resolved: { providerId: 'spark', agentDeviceId: 'device-b' } });
      expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: 'device-b' }));
    });

    it('keeps an explicit other location, source or agent as chosen', async () => {
      const routing = deviceWorkerRoutingContext(views, 'pi');
      const elsewhere = createDeps({
        getLeadSessionRow: vi.fn(async () => groupedLead()),
        getProviderRoutingContext: vi.fn(async () => routing),
      });
      expect(await create(elsewhere.service, { agentDeviceId: 'device-c' }))
        .toMatchObject({ ok: true, resolved: { agentDeviceId: 'device-c' } });

      const claude = deviceWorkerRoutingContext(views, 'claude-code');
      const otherAgent = createDeps({
        getLeadSessionRow: vi.fn(async () => groupedLead({ providerId: 'spark' })),
        getProviderRoutingContext: vi.fn(async () => claude),
      });
      expect(await create(otherAgent.service, { agent: 'claude-code' }))
        .toMatchObject({ ok: true, resolved: { agentDeviceId: 'device-b' } });
      expect(otherAgent.deps.getProviderRoutingContext).toHaveBeenCalledTimes(1);
    });
  });
});

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WORKER_SESSION_ID = '123e4567-e89b-42d3-a456-426614174000';

describe('buildNoProviderMessage (pi first-class)', () => {
  const snap = (name: string): OrcaWorkerProviderSnapshot => ({ name }) as OrcaWorkerProviderSnapshot;
  it('names Pi (not Claude Code) when pi has no connected provider', () => {
    const msg = buildNoProviderMessage('pi', { 'claude-code': [], codex: [], pi: [] });
    expect(msg).toContain('Pi 当前没有可用的模型供应商');
    expect(msg).not.toContain('Claude Code 当前没有');
  });
  it('suggests pi as a fallback agent when pi alone has a connected provider', () => {
    const msg = buildNoProviderMessage('codex', {
      'claude-code': [],
      codex: [],
      pi: [snap('Cindy AI')],
    });
    expect(msg).toContain('Pi(已连接:Cindy AI)');
  });
});

describe('providerRouteRequiresExplicitSelection', () => {
  it.each(['api-key-header', 'oauth-token', 'none'] as const)(
    'keeps %s routes pinned to the selected provider',
    (strategy) => {
      expect(providerRouteRequiresExplicitSelection(strategy)).toBe(true);
    },
  );

  it.each(['oauth-passthrough', 'provider-oauth-header', 'gateway-key', undefined] as const)(
    'does not force an explicit route for %s',
    (strategy) => {
      expect(providerRouteRequiresExplicitSelection(strategy)).toBe(false);
    },
  );
});

function providerRoutingContext(
  partial: Partial<Record<AgentKind, OrcaWorkerProviderSnapshot[]>>,
): OrcaWorkerProviderRoutingContext {
  const availability: Record<AgentKind, OrcaWorkerProviderSnapshot[]> = {
    'claude-code': partial['claude-code'] ?? [],
    codex: partial.codex ?? [],
    pi: partial.pi ?? [],
  };
  return {
    availability,
    resolveDefaultProviderIdForModel: (agent, model) => (
      availability[agent].find((provider) => provider.models.includes(model))?.id ?? null
    ),
  };
}

const capacityRequest = {
  leadSessionId: 'lead-1', role: 'developer', label: 'developer-1', modelGroup: 'coding', initialTask: 'Build',
};

function capacityFixture() {
  const first = { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'xd', agentDeviceId: 'desk-a' };
  const second = { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'xd', agentDeviceId: 'desk-b' };
  const token = 'receipt';
  const retryNext = vi.fn<ModelGroupSessionStart['retryNext']>()
    .mockResolvedValueOnce({ token, route: second }).mockResolvedValue(null);
  const discardRejectedStart = vi.fn();
  const { deps } = createDeps({
    modelGroupStart: { prepare: async () => ({ token, route: first }), retryNext, discardRejectedStart },
  });
  return { deps, retryNext, discardRejectedStart, service: createOrcaWorkerCreationService(deps) };
}

async function rejectedOpen(limit: string): Promise<never> {
  const invoke = remoteAgentInvoker('desk', async () => ({
    ok: false, error: { code: 'IPC_ERROR', message: `[REMOTE_AGENT_BUSY] [${limit}] remote task limit` },
  }));
  await invoke([{ op: 'open' }]);
  throw new Error('Expected a rejected open');
}

it.each(['DEVICE_LIMIT', 'TOTAL_LIMIT'])('revalidates the next Worker source after %s within the same reservation', async limit => {
  const { deps, service, discardRejectedStart } = capacityFixture();
  vi.mocked(deps.bootstrapSession).mockImplementationOnce(() => rejectedOpen(limit));
  const result = await service.createWorker(capacityRequest);
  expect(result).toMatchObject({ ok: true, resolved: { agent: 'codex', model: 'gpt-5.5', agentDeviceId: 'desk-b' } });
  expect(deps.bootstrapSession).toHaveBeenCalledTimes(2);
  expect(deps.bootstrapSession).toHaveBeenNthCalledWith(1, expect.objectContaining({ agentDeviceId: 'desk-a', id: WORKER_SESSION_ID }));
  expect(deps.bootstrapSession).toHaveBeenNthCalledWith(2, expect.objectContaining({
    agentDeviceId: 'desk-b', agentKind: 'codex', id: WORKER_SESSION_ID, modelGroupStart: 'receipt',
  }));
  expect(deps.reserveWorkerCreation).toHaveBeenCalledOnce();
  expect(deps.releaseWorkerCreationReservation).toHaveBeenCalledOnce();
  expect(deps.addOrUpdateWorker).toHaveBeenCalledOnce();
  expect(discardRejectedStart).not.toHaveBeenCalled();
});

it('releases the single reservation without a Worker when all eligible sources are full', async () => {
  const { deps, service, discardRejectedStart } = capacityFixture();
  vi.mocked(deps.bootstrapSession).mockImplementation(() => rejectedOpen('TOTAL_LIMIT'));
  expect(await service.createWorker(capacityRequest)).toMatchObject({
    ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', message: expect.stringContaining('capacity'),
  });
  expect(deps.bootstrapSession).toHaveBeenCalledTimes(2);
  expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  expect(deps.reserveWorkerCreation).toHaveBeenCalledOnce();
  expect(deps.releaseWorkerCreationReservation).toHaveBeenCalledOnce();
  expect(discardRejectedStart).toHaveBeenCalledExactlyOnceWith('receipt', WORKER_SESSION_ID);
});

it('stops before opening the fallback when Worker creation is cancelled before route selection', async () => {
  const { deps, service, retryNext } = capacityFixture();
  let cancelled = false;
  vi.mocked(deps.bootstrapSession).mockImplementationOnce(async () => {
    cancelled = true;
    return rejectedOpen('DEVICE_LIMIT');
  });
  const result = await service.createWorker(capacityRequest, async () => {
    if (cancelled) throw new Error('creation cancelled');
  });
  expect(result).toMatchObject({ ok: false, message: 'creation cancelled' });
  expect(retryNext).not.toHaveBeenCalled();
  expect(deps.bootstrapSession).toHaveBeenCalledOnce();
  expect(deps.releaseWorkerCreationReservation).toHaveBeenCalledOnce();
});

it.each(['[REMOTE_AGENT_BUSY] [DEVICE_LIMIT]', 'timeout', 'cancelled'])('does not retry an unconfirmed startup error %s', async message => {
  const { deps, service, retryNext } = capacityFixture();
  vi.mocked(deps.bootstrapSession).mockRejectedValueOnce(new Error(message));
  expect(await service.createWorker(capacityRequest)).toMatchObject({ ok: false, errorCode: 'INTERNAL', message });
  expect(retryNext).not.toHaveBeenCalled();
  expect(deps.releaseWorkerCreationReservation).toHaveBeenCalledOnce();
});

it('boots a Worker with the selected group route and leaves the first dispatch receipt on that Worker', async () => {
  const { deps } = createDeps({
    modelGroupStart: {
      prepare: vi.fn(async () => ({
        token: 'group-receipt',
        route: { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'xd', agentDeviceId: null },
      })),
    },
  });
  const result = await createOrcaWorkerCreationService(deps).createWorker({
    leadSessionId: 'lead-1', role: 'developer', label: 'developer-1',
    agent: 'codex', model: 'gpt-5.5', effort: 'low', modelGroup: 'coding',
  });
  expect(result).toMatchObject({ ok: true, resolved: { agent: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high', modelGroup: 'coding' } });
  expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
    id: WORKER_SESSION_ID, agentKind: 'claude-code', model: 'claude-sonnet-4-6', modelGroupStart: 'group-receipt',
  }));
});

it.each([
  { modelGroup: 'src:luna', routeTaskEffort: 'low', context: { effort: 'low', taskEffort: true }, resultEffort: 'low' },
  { modelGroup: 'custom-luna', routeTaskEffort: 'xhigh', context: { effort: 'xhigh', taskEffort: true }, resultEffort: 'high' },
  { modelGroup: 'src:luna', routeTaskEffort: 'future-tier', context: undefined, resultEffort: 'high' },
  { modelGroup: 'src:luna', routeTaskEffort: undefined, context: undefined, resultEffort: 'high' },
  { modelGroup: 'src:luna', routeTaskEffort: null, context: undefined, resultEffort: 'low' },
  { modelGroup: 'src:luna', routeTaskEffort: null, context: undefined, resultEffort: 'low', withoutFallback: true },
])('resolves a Worker route once with the expected effort for $routeTaskEffort on $modelGroup', async ({
  modelGroup, routeTaskEffort, context, resultEffort, withoutFallback,
}) => {
  const prepare = vi.fn(async () => ({
    token: 'group-receipt',
    route: { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'xd', agentDeviceId: null, effort: resultEffort },
  }));
  const { deps } = createDeps({ modelGroupStart: { prepare } });
  const result = await createOrcaWorkerCreationService(deps).createWorker({
    leadSessionId: 'lead-1', role: 'developer', label: 'developer-1',
    ...(withoutFallback ? {} : { agent: 'claude-code' as const, model: 'claude-sonnet-4-6', providerId: 'xd' }),
    effort: 'medium', modelGroup, routeTaskEffort,
  });
  expect(prepare).toHaveBeenCalledExactlyOnceWith(modelGroup, {
    keptModelName: withoutFallback ? 'gpt-5.5' : 'claude-sonnet-4-6',
    ...(context ? { context } : {}),
    onResolveError: expect.any(Function),
  });
  expect(result).toMatchObject({ ok: true, resolved: { effort: resultEffort } });
  expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ effort: resultEffort, modelGroupStart: 'group-receipt' }));
});

it('creates an MCP Worker from modelGroup without concrete agent, keeps explicit effort, and fails closed when unavailable', async () => {
  const prepare = vi.fn()
    .mockResolvedValueOnce({
      token: 'mg-token-1',
      route: { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'xd', agentDeviceId: null, effort: 'medium' },
    })
    .mockResolvedValueOnce({ token: 'mg-empty-token' });
  const { deps } = createDeps({
    getCreationSelection: vi.fn(() => null),
    modelGroupStart: { prepare },
  });
  const service = createOrcaWorkerCreationService(deps);

  const ok = await service.createWorker({
    leadSessionId: 'lead-1',
    role: 'developer',
    label: 'mg-dev',
    modelGroup: 'coding',
    effort: 'medium',
    useCreationPrefs: true,
  });
  expect(ok).toMatchObject({
    ok: true,
    resolved: { agent: 'claude-code', model: 'claude-sonnet-4-6', effort: 'medium', modelGroup: 'coding' },
  });
  expect(deps.getCreationSelection).not.toHaveBeenCalled();
  expect(prepare).toHaveBeenCalledWith('coding', expect.objectContaining({ context: { effort: 'medium', taskEffort: true } }));

  const unavailable = await service.createWorker({
    leadSessionId: 'lead-1',
    role: 'reviewer',
    label: 'mg-rev',
    modelGroup: 'coding',
    useCreationPrefs: true,
  });
  expect(unavailable).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
});

it('uses the explicit route effort for a local Worker even with a fallback agent', async () => {
  const prepare = vi.fn(async () => ({
    token: 'group-receipt',
    route: { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'xd', agentDeviceId: null, effort: 'medium' },
  }));
  const { deps } = createDeps({ modelGroupStart: { prepare } });
  const result = await createOrcaWorkerCreationService(deps).createWorker({
    leadSessionId: 'lead-1', role: 'developer', label: 'developer-1', agent: 'codex', modelGroup: 'coding', effort: 'medium',
  });
  expect(prepare).toHaveBeenCalledWith('coding', expect.objectContaining({ context: { effort: 'medium', taskEffort: true } }));
  expect(result).toMatchObject({ ok: true, resolved: { agent: 'claude-code', model: 'claude-sonnet-4-6', effort: 'medium' } });
});

function createDeps(overrides: Partial<OrcaWorkerCreationDeps> = {}) {
  const calls: string[] = [];
  const ids = ['worker-1'];
  const reservations = new Set<string>();
  const deps: OrcaWorkerCreationDeps = {
    getActiveTeamByLead: vi.fn(async (leadSessionId) => (
      leadSessionId === 'lead-1'
        ? { id: 'team-1', leadSessionId: 'lead-1' }
        : null
    )),
    listWorkersByLead: vi.fn(async () => []),
    isActiveWorkerStatus: vi.fn(isActiveWorkerStatus),
    readCollaborationSettings: vi.fn(() => ({ workerSoftLimit: 3, workerHardLimit: 5 })),
    getLeadSessionRow: vi.fn(async () => ({
      id: 'lead-1',
      agentKind: 'codex' as const,
      workspaceKind: 'project' as const,
      workingDir: 'C:\\repo',
      model: 'gpt-5.5',
      effort: 'medium',
      permissionMode: 'default',
      fastMode: false,
      providerId: 'xd',
      remoteHostId: null,
    })),
    getWorkerDefaults: vi.fn(() => ({})),
    getWorkerPermissionMode: vi.fn(() => 'auto' as const),
    resolveWorkerWorkingDir: vi.fn(async (dir) => dir),
    resolveWorkerWorktreeSource: vi.fn(async (_dir, source) => source ?? 'main'),
    getWorkerWorktree: vi.fn(() => ({path: '/repo/.cindy-worktrees/worker', branch: 'cindy/worker'})),
    getAvailableModels: vi.fn((agent: AgentKind) => (
      agent === 'codex'
        ? [
            { id: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true },
            { id: 'gpt-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true },
            { id: 'gpt-5.4-mini', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true },
            { id: 'codex/budget', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true },
          ]
        : [{ id: 'claude-sonnet-4-6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }]
    )),
    getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
      'claude-code': [{ id: 'xd', name: 'XD Gateway', models: ['claude-sonnet-4-6'] }],
      codex: [{
        id: 'xd',
        name: 'XD Gateway',
        models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'codex/budget', 'gpt-no-fast'],
      }],
    })),
    readClaudeApiKey: vi.fn((): string | null => 'sk-test'),
    reserveWorkerCreation: vi.fn(async ({ label }) => {
      const canonical = label.toLowerCase();
      if (reservations.has(canonical)) {
        return { ok: false as const, errorCode: 'WORKER_CREATION_IN_PROGRESS' as const };
      }
      reservations.add(canonical);
      return { ok: true as const, occupiedSlotsBefore: 0 };
    }),
    renewWorkerCreationReservation: vi.fn(async () => true),
    releaseWorkerCreationReservation: vi.fn(async () => undefined),
    createId: vi.fn(() => ids.shift() ?? `id-${ids.length}`),
    createSessionId: vi.fn(() => WORKER_SESSION_ID),
    buildCreateOptsWithStderr: vi.fn((opts: MakerSessionCreateOpts) => opts),
    bootstrapSession: vi.fn(async (opts: MakerSessionCreateOpts) => {
      calls.push(`bootstrapSession:${opts.id}`);
      return {
        session: {
          id: opts.id ?? WORKER_SESSION_ID,
          agentKind: opts.agentKind as AgentKind,
        },
        didInjectOrcaInstructions: true,
        didInjectProjectContext: false,
      };
    }),
    addOrUpdateWorker: vi.fn(async (worker) => {
      calls.push(`addOrUpdateWorker:${worker.id}`);
    }),
    markOrcaRoleIfNeeded: vi.fn(async (sessionId, role) => {
      calls.push(`markOrcaRoleIfNeeded:${sessionId}:${role}`);
    }),
    dispatchWorkerTask: vi.fn(async (params) => {
      calls.push(`dispatchWorkerTask:${params.targetSessionId}`);
      return {
        dispatched: true,
        dispatchOutcome: {
          kind: 'session-dispatch',
          source: params.dispatchMeta.source,
          dispatched: true,
        },
        agentKind: 'codex',
        wakeKind: 'resumed',
        targetTitle: 'Worker',
        targetLastUserSendAt: null,
      } satisfies DispatchWorkerTaskResult;
    }),
    broadcastSessionCreated: vi.fn((sessionId) => {
      calls.push(`broadcastSessionCreated:${sessionId}`);
    }),
    broadcastOrcaWorkerChanged: vi.fn((leadSessionId) => {
      calls.push(`broadcastOrcaWorkerChanged:${leadSessionId}`);
    }),
    closeWorkerSession: vi.fn(async (sessionId) => {
      calls.push(`closeWorkerSession:${sessionId}`);
    }),
    archiveWorkerSession: vi.fn(async (sessionId) => {
      calls.push(`archiveWorkerSession:${sessionId}`);
    }),
    forgetWorkerSession: vi.fn((sessionId) => {
      calls.push(`forgetWorkerSession:${sessionId}`);
    }),
    removeWorker: vi.fn(async (workerId) => {
      calls.push(`removeWorker:${workerId}`);
    }),
    ...overrides,
  };
  return {
    calls,
    deps,
    service: createOrcaWorkerCreationService(deps),
  };
}

describe('Worker creation lease at local write boundaries', () => {
  it.each(['bootstrap', 'worker record', 'role', 'companion lookup', 'authorized'] as const)(
    'honors the original lease during %s', async stage => {
      const db = new Database(':memory:');
      let revoked = false;
      const afterRead = (point: string) => { if (stage === point) revoked = true; };
      const check = () => { if (revoked) throw new Error('creation lease revoked'); };
      db.function('profile_status', () => {
        queueMicrotask(() => afterRead('companion lookup'));
        return 'active';
      });
      db.exec(`
        CREATE TABLE effects (name TEXT);
        CREATE VIEW bot_profiles AS SELECT 'buddy' AS id, 'Buddy' AS display_name, '' AS avatar,
          '' AS avatar_color, profile_status() AS status, 1 AS current_version;
        CREATE TABLE bot_session_links (id TEXT, bot_id TEXT, session_id TEXT UNIQUE, profile_version INTEGER,
          role TEXT, route_key TEXT, created_at INTEGER, archived_at INTEGER);
      `);
      const record = db.prepare('INSERT INTO effects VALUES (?)');
      const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
      setCurrentDbClient(client, 'worker-creation-fixture');
      try {
        const { service } = createDeps({
          resolveBotWorkerSpec: async botId => ({ ok: true, botId, displayName: 'Buddy', agent: 'codex' }),
          bootstrapSession: async (opts, assertLease) => {
            await Promise.resolve().then(() => afterRead('bootstrap'));
            assertLease?.();
            record.run('session');
            return { session: { id: opts.id!, agentKind: 'codex' }, didInjectOrcaInstructions: true, didInjectProjectContext: false };
          },
          addOrUpdateWorker: async () => { record.run('worker'); await Promise.resolve().then(() => afterRead('worker record')); },
          markOrcaRoleIfNeeded: async (_id, _role, assertLease) => {
            await Promise.resolve().then(() => afterRead('role'));
            assertLease?.();
            record.run('role');
          },
          linkBotToCollabSession: async (bot, id, assertLease) => Boolean(await linkBotToCollabSession(bot, id, assertLease)),
        });
        const result = await service.createWorkerInTeam({
          teamId: 'team-1', leadSessionId: 'lead-1', label: 'tail', role: 'reviewer', agent: 'codex', botId: 'buddy', assertLease: check,
        }, async () => check());
        const expected = stage === 'bootstrap' ? [] : stage === 'role' || stage === 'worker record' ? ['session', 'worker'] : ['session', 'worker', 'role'];
        expect(db.prepare('SELECT name FROM effects ORDER BY rowid').pluck().all()).toEqual(expected);
        expect(db.prepare('SELECT count(*) FROM bot_session_links').pluck().get()).toBe(stage === 'authorized' ? 1 : 0);
        expect(result).toMatchObject(stage === 'authorized' ? { ok: true } : { ok: false, message: 'creation lease revoked' });
      } finally {
        clearCurrentDbClient(client);
        db.close();
      }
    },
  );
});

describe('Worker creation rollback after bootstrap', () => {
  function rollbackFixture(stage: 'reservation renewal' | 'worker record' | 'role', options: { loseLease: boolean; loseLeaseOnRelease?: boolean }) {
    let revoked = false;
    const check = () => { if (revoked) throw new Error('creation lease revoked'); };
    const failAt = (point: typeof stage) => {
      if (point !== stage) return;
      if (options.loseLease) revoked = true;
      throw new Error(`${point} failed`);
    };
    const fixture = createDeps({
      bootstrapSession: async opts => ({
        session: { id: opts.id!, agentKind: 'codex' },
        didInjectOrcaInstructions: true,
        didInjectProjectContext: false,
        releaseIfCurrent: async () => {
          fixture.calls.push(`releaseIfCurrent:${opts.id}`);
          if (options.loseLeaseOnRelease) revoked = true;
        },
      }),
      renewWorkerCreationReservation: async () => {
        if (stage !== 'reservation renewal') return true;
        if (options.loseLease) revoked = true;
        return false;
      },
      addOrUpdateWorker: async worker => { fixture.calls.push(`addOrUpdateWorker:${worker.id}`); failAt('worker record'); },
      markOrcaRoleIfNeeded: async () => { failAt('role'); },
    });
    fixture.deps.archiveWorkerSession = vi.fn(async (sessionId, beforeMutation) => {
      await beforeMutation?.();
      fixture.calls.push(`archiveWorkerSession:${sessionId}`);
    });
    const create = () => fixture.service.createWorkerInTeam({
      teamId: 'team-1', leadSessionId: 'lead-1', label: 'tail', role: 'reviewer', agent: 'codex', assertLease: check,
    });
    return { ...fixture, create };
  }

  it.each(['reservation renewal', 'worker record', 'role'] as const)(
    'releases only the session it created after the lease is lost at %s', async stage => {
      const { calls, deps, create } = rollbackFixture(stage, { loseLease: true });
      const result = await create();
      expect(result).toMatchObject({ ok: false, message: 'creation lease revoked' });
      expect(calls.filter(call => !call.startsWith('addOrUpdateWorker'))).toEqual([`releaseIfCurrent:${WORKER_SESSION_ID}`]);
      expect(deps.closeWorkerSession).not.toHaveBeenCalled();
      expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
      expect(deps.forgetWorkerSession).not.toHaveBeenCalled();
      expect(deps.removeWorker).not.toHaveBeenCalled();
    },
  );

  it.each(['reservation renewal', 'worker record', 'role'] as const)(
    'rolls back through its own session handle while the lease holds at %s', async stage => {
      const { calls, deps, create } = rollbackFixture(stage, { loseLease: false });
      const result = await create();
      expect(result.ok).toBe(false);
      expect(calls.filter(call => !call.startsWith('addOrUpdateWorker'))).toEqual([
        `releaseIfCurrent:${WORKER_SESSION_ID}`,
        `forgetWorkerSession:${WORKER_SESSION_ID}`,
        `archiveWorkerSession:${WORKER_SESSION_ID}`,
        ...(stage === 'role' ? ['removeWorker:worker-1'] : []),
      ]);
      expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    },
  );

  it('stops the shared rollback once the lease is lost while releasing the session', async () => {
    const { calls, deps, create } = rollbackFixture('role', { loseLease: false, loseLeaseOnRelease: true });
    const result = await create();
    expect(result).toMatchObject({ ok: false, message: 'creation lease revoked' });
    expect(calls.filter(call => !call.startsWith('addOrUpdateWorker'))).toEqual([`releaseIfCurrent:${WORKER_SESSION_ID}`]);
    expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
    expect(deps.removeWorker).not.toHaveBeenCalled();
  });
});

describe('plugin engine Worker', () => {
  const PROVIDER = 'acp-plugin:dsh-acp:dsh';
  const admitted = () => vi.fn(() => ({ model: 'dsh-pro', effort: '', fastMode: false, permissionMode: 'bypassPermissions' }));

  it('uses the selected companion route rather than temporary Worker preferences', async () => {
    const admit = admitted();
    const linkBotToCollabSession = vi.fn(async () => true);
    const { deps, service } = createDeps({
      admitPluginEngineWorker: admit,
      linkBotToCollabSession,
      resolveBotWorkerSpec: vi.fn(async (botId: string) => ({
        ok: true as const, botId, displayName: 'Buddy', agent: 'acp' as const, model: 'dsh-pro',
        providerId: PROVIDER, agentDeviceId: null,
      })),
    });
    await expect(service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', botId: 'buddy',
      useCreationPrefs: true,
    })).resolves.toMatchObject({ ok: true, resolved: { agent: 'acp', model: 'dsh-pro', providerId: PROVIDER } });
    expect(deps.getProviderRoutingContext).not.toHaveBeenCalled();
    expect(linkBotToCollabSession).toHaveBeenCalledWith('buddy', WORKER_SESSION_ID);
  });

  it.each([
    { available: true, expectedModel: 'dsh-pro', expectedEffort: 'low' },
    { available: false, expectedModel: 'saved-model', expectedEffort: 'medium' },
  ])('keeps the plugin companion on ACP without stale effort when route availability is $available', async ({
    available, expectedModel, expectedEffort,
  }) => {
    const prepare = vi.fn(async () => ({
      token: 'team-route-receipt',
      route: available
        ? { agentKind: 'acp' as const, model: 'dsh-pro', providerId: PROVIDER, agentDeviceId: null, effort: 'low' }
        : undefined,
    }));
    const admit = vi.fn(({ model, effort }: { model: string; effort?: unknown }) => ({
      model, effort: typeof effort === 'string' ? effort : 'medium', fastMode: false, permissionMode: 'auto',
    }));
    const { deps, service } = createDeps({
      modelGroupStart: { prepare },
      admitPluginEngineWorker: admit,
      linkBotToCollabSession: vi.fn(async () => true),
      resolveBotWorkerSpec: vi.fn(async (botId: string) => ({
        ok: true as const, botId, displayName: 'Buddy', agent: 'acp' as const, model: 'saved-model',
        providerId: PROVIDER, effort: 'high' as const, modelGroup: 'team-route',
      })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', botId: 'buddy',
      agent: 'acp', model: 'saved-model', providerId: PROVIDER, modelGroup: 'team-route', routeTaskEffort: null,
    });
    expect(prepare).toHaveBeenCalledExactlyOnceWith('team-route', expect.not.objectContaining({ context: expect.anything() }));
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({
      providerId: PROVIDER, model: expectedModel, effort: available ? 'low' : undefined,
    }));
    expect(result).toMatchObject({ ok: true, resolved: { agent: 'acp', model: expectedModel, effort: expectedEffort } });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', model: expectedModel, effort: expectedEffort, modelGroupStart: 'team-route-receipt',
    }));
  });

  it('treats Fast as a preference when a model group chooses the plugin engine', async () => {
    const admit = vi.fn(({ model }: { model: string; fastMode?: unknown; carriedFastMode?: unknown }) => ({
      model, effort: 'medium', fastMode: false, permissionMode: 'auto',
    }));
    const { service } = createDeps({
      modelGroupStart: { prepare: vi.fn(async () => ({
        token: 'receipt', route: { agentKind: 'acp' as const, model: 'plain', providerId: PROVIDER, agentDeviceId: null },
      })) },
      admitPluginEngineWorker: admit,
    });
    expect(await service.createWorker({ leadSessionId: 'lead-1', role: 'developer', label: 'developer', modelGroup: 'r', fast: true }))
      .toMatchObject({ ok: true, resolved: { agent: 'acp', model: 'plain' } });
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({ carriedFastMode: true }));
    expect(admit.mock.calls[0]![0].fastMode).toBeUndefined();
  });

  it('rejects companion creation when the host cannot bind companion identity', async () => {
    const { deps, service } = createDeps();
    await expect(service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', botId: 'buddy',
    })).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('starts the Worker on the plugin engine the host admitted, without the built-in catalog', async () => {
    const admit = admitted();
    const { deps, service } = createDeps({ admitPluginEngineWorker: admit });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp',
      providerId: PROVIDER, model: 'dsh-pro', workerPermissionMode: 'bypassPermissions',
    });
    expect(result).toMatchObject({ ok: true, workerSessionId: WORKER_SESSION_ID });
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({ providerId: PROVIDER, model: 'dsh-pro' }));
    expect(deps.getProviderRoutingContext).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', providerId: PROVIDER, model: 'dsh-pro', permissionMode: 'bypassPermissions', fastMode: false,
      vendorOptions: expect.objectContaining({ orcaRole: 'worker', orcaWorkerId: 'worker-1', orcaLeadSessionId: 'lead-1' }),
    }));
    expect(deps.addOrUpdateWorker).toHaveBeenCalled();
  });

  it('checks out the requested worktree and starts the plugin engine Worker inside it', async () => {
    const { deps, service } = createDeps({
      admitPluginEngineWorker: admitted(),
      createWorkerWorktree: vi.fn(async () => '/repo/.cindy-worktrees/worker'),
      discardWorkerWorktree: vi.fn(async () => undefined),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp', providerId: PROVIDER,
      worktree: { sourceBranch: 'feature' },
    });
    expect(result).toMatchObject({
      ok: true, workingDir: '/repo/.cindy-worktrees/worker',
      worktree: { path: '/repo/.cindy-worktrees/worker', branch: 'cindy/worker' },
    });
    expect(deps.createWorkerWorktree).toHaveBeenCalledWith(WORKER_SESSION_ID, 'C:\\repo', 'feature');
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', providerId: PROVIDER, workingDir: '/repo/.cindy-worktrees/worker',
    }));
  });

  it('allocates a separate dialogue directory before bootstrapping a plugin engine Worker', async () => {
    const directory = path.resolve('dialogues', WORKER_SESSION_ID);
    const allocate = vi.fn(() => directory);
    const { deps, service } = createDeps({
      admitPluginEngineWorker: admitted(),
      allocateDialogueWorkspace: allocate,
    });
    const lead = { ...(await deps.getLeadSessionRow('lead-1'))!, workingDir: path.resolve('lead-project') };
    vi.mocked(deps.getLeadSessionRow).mockResolvedValue(lead);

    await expect(service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'dialogue-worker', agent: 'acp',
      providerId: PROVIDER, workerDialogue: true,
    })).resolves.toMatchObject({ ok: true, workingDir: directory, resolved: { agent: 'acp', providerId: PROVIDER } });
    expect(allocate).toHaveBeenCalledExactlyOnceWith(WORKER_SESSION_ID, expect.any(Number));
    expect(deps.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: WORKER_SESSION_ID, agentKind: 'acp', workspaceKind: 'dialogue', workingDir: directory,
    }));
    expect(deps.resolveWorkerWorkingDir).not.toHaveBeenCalled();
  });

  it('supports remote/shared agentDeviceId and remote executionDeviceId on plugin engine Workers', async () => {
    const admit = vi.fn(async () => ({ model: 'dsh-pro', effort: 'high', fastMode: false, permissionMode: 'bypassPermissions' }));
    const { deps, service } = createDeps({ admitPluginEngineWorker: admit });
    const remoteAgent = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp',
      providerId: PROVIDER, model: 'dsh-pro', agentDeviceId: 'share:friend',
    });
    expect(remoteAgent).toMatchObject({ ok: true, resolved: { agent: 'acp', providerId: PROVIDER, agentDeviceId: 'share:friend' } });
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({ providerId: PROVIDER, agentDeviceId: 'share:friend' }));
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', providerId: PROVIDER, agentDeviceId: 'share:friend',
    }));

    const openRemoteWorker = vi.fn(async () => ({
      ok: true as const,
      proxySessionId: 'proxy-acp-1',
      proxySession: {
        title: 'Developer', agentKind: 'acp', model: 'dsh-pro', effort: null,
        permissionMode: 'auto', fastMode: false, providerId: PROVIDER,
      },
      remoteSessionId: 'remote-acp-1',
      agent: 'acp' as const,
      model: 'dsh-pro',
      providerId: PROVIDER,
      workingDir: '/remote/repo',
    }));
    const recordRemoteWorker = vi.fn(async () => undefined);
    const discardRemoteWorker = vi.fn(async () => undefined);
    const remoteExec = createDeps({ openRemoteWorker, recordRemoteWorker, discardRemoteWorker });
    const execResult = await remoteExec.service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer-remote', agent: 'acp',
      providerId: PROVIDER, model: 'dsh-pro', executionDeviceId: 'desk-b',
    });
    expect(execResult).toMatchObject({
      ok: true, executionDeviceId: 'desk-b', workerSessionId: 'proxy-acp-1',
      resolved: { agent: 'acp', providerId: PROVIDER, model: 'dsh-pro' },
    });
    expect(openRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'desk-b', agent: 'acp', providerId: PROVIDER, model: 'dsh-pro',
    }));
  });

  it('still refuses an SSH Lead before starting anything', async () => {
    const admit = admitted();
    const base = await createDeps().deps.getLeadSessionRow('lead-1');
    const { deps, service } = createDeps({
      admitPluginEngineWorker: admit,
      getLeadSessionRow: vi.fn(async () => ({ ...base!, remoteHostId: 'box' })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp', providerId: PROVIDER,
    } as OrcaWorkerCreateParams);
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS', message: expect.stringContaining('plugin engine') });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  });

  it('starts with the explicitly selected plugin source without looking up a local namesake', async () => {
    const admit = admitted();
    const { deps, service } = createDeps({ admitPluginEngineWorker: admit });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp',
      providerId: PROVIDER, model: 'dsh-pro', agentDeviceId: 'model-computer',
    });
    expect(result).toMatchObject({ ok: true, workerSessionId: WORKER_SESSION_ID });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', providerId: PROVIDER, model: 'dsh-pro',
      workingDir: 'C:\\repo', agentDeviceId: 'model-computer',
    }));
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: 'model-computer' }));
  });

  it('keeps an empty admitted effort when creating the session so storage does not default it to high', async () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'New Maker',
        title_source TEXT,
        im_channel TEXT,
        working_dir TEXT,
        project_dir TEXT,
        workspace_kind TEXT NOT NULL DEFAULT 'project',
        model TEXT NOT NULL DEFAULT 'gpt-5.4',
        scheduled_model_baseline TEXT,
        pending_model_choice TEXT,
        effort TEXT NOT NULL DEFAULT 'high',
        permission_mode TEXT NOT NULL DEFAULT 'ask',
        status TEXT NOT NULL DEFAULT 'active',
        sdk_session_id TEXT,
        total_token_usage INTEGER NOT NULL DEFAULT 0,
        total_cost_usd REAL NOT NULL DEFAULT 0,
        total_cost_usd_is_approximate INTEGER DEFAULT 0,
        total_cost_amount REAL NOT NULL DEFAULT 0,
        total_cost_currency TEXT,
        total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        context_window INTEGER NOT NULL DEFAULT 0,
        context_window_runtime INTEGER,
        fast_mode INTEGER NOT NULL DEFAULT 0,
        plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
        cleared_at INTEGER,
        pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER, inbox_handled_at INTEGER,
        hidden_at INTEGER,
        notifications_muted INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        user_send_at INTEGER,
        last_activity_at INTEGER,
        agent_kind TEXT NOT NULL DEFAULT 'codex',
        orca_role TEXT,
        parent_session_id TEXT,
        forked_at_message_id TEXT,
        worktree_path TEXT,
        source TEXT NOT NULL DEFAULT 'desktop',
        side_chat_promoted INTEGER NOT NULL DEFAULT 0,
        side_chat_close_pending INTEGER NOT NULL DEFAULT 0,
        feishu_open_id TEXT,
        feishu_bot_app_id TEXT,
        im_bot_context_id TEXT,
        im_user_id TEXT,
        im_default_route TEXT,
        used_project_context INTEGER NOT NULL DEFAULT 0,
        codex_history_has_product_prompt INTEGER,
        codex_plan_json TEXT,
        extra_dirs TEXT NOT NULL DEFAULT '[]',
        writable_dirs TEXT NOT NULL DEFAULT '[]',
        remote_host_id TEXT,
        agent_device_id TEXT,
        orca_remote_lead TEXT,
        created_by_session TEXT,
        provider_id TEXT,
        active_turn_started_at INTEGER,
        active_turn_pid INTEGER,
        last_turn_ended_at INTEGER,
        last_turn_inbox_policy TEXT,
        list_preview TEXT,
        list_preview_role TEXT,
        list_message_count INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    const storage = new OwnerSessionStorage({ db: () => client });
    try {
      const { deps, service } = createDeps({
        admitPluginEngineWorker: vi.fn(async () => ({ model: 'dsh-pro', effort: '', fastMode: false, permissionMode: 'auto' })),
        bootstrapSession: vi.fn(async (opts: MakerSessionCreateOpts) => {
          await storage.create({
            id: opts.id!, agentKind: 'acp', workDir: opts.workingDir, title: opts.title ?? 'Worker',
            model: opts.model!, providerId: opts.providerId, workspaceKind: opts.workspaceKind,
            projectDir: opts.projectDir, effort: opts.effort as SessionMeta['effort'],
            permissionMode: opts.permissionMode, fastMode: opts.fastMode, planMode: opts.planMode,
          });
          return { session: { id: opts.id!, agentKind: 'acp' as const }, didInjectOrcaInstructions: true, didInjectProjectContext: false };
        }),
      });
      const result = await service.createWorker({
        leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp', providerId: PROVIDER, model: 'dsh-pro',
      });
      expect(result).toMatchObject({ ok: true, resolved: { agent: 'acp', model: 'dsh-pro', effort: '' } });
      expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'acp', effort: '' }));
      expect(db.prepare('SELECT effort FROM sessions WHERE id = ?').get(WORKER_SESSION_ID)).toEqual({ effort: '' });
    } finally {
      db.close();
    }
  });

  it('reports the plugin refusal (turned off or removed) and creates nothing', async () => {
    const { deps, service } = createDeps({
      admitPluginEngineWorker: vi.fn(() => { throw new Error('插件已停用或卸载'); }),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp', providerId: PROVIDER,
    });
    expect(result).toEqual({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', message: '插件已停用或卸载' });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('preserves revoked model access for an explicitly selected remote plugin engine', async () => {
    const { deps, service } = createDeps({
      admitPluginEngineWorker: vi.fn(async () => { throw new Error('access revoked by target device'); }),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp',
      providerId: PROVIDER, agentDeviceId: 'model-computer',
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'DEVICE_LINK_ACCESS_REVOKED' });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('does not leak a plugin-engine Lead model or provider onto a built-in Worker', async () => {
    const base = await createDeps().deps.getLeadSessionRow('lead-1');
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        ...base!,
        agentKind: 'acp' as const,
        model: 'dsh-pro',
        providerId: PROVIDER,
      })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'claude-code',
    });
    expect(result).toMatchObject({ ok: true, workerSessionId: WORKER_SESSION_ID });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'claude-code',
      model: expect.not.stringContaining('dsh-pro'),
    }));
    const opts = vi.mocked(deps.bootstrapSession).mock.calls[0]?.[0];
    expect(opts?.providerId).not.toBe(PROVIDER);
  });

  it('inherits the Lead plugin engine provider and model when an acp Lead creates an acp Worker without specifying them', async () => {
    const admit = admitted();
    const base = await createDeps().deps.getLeadSessionRow('lead-1');
    const { deps, service } = createDeps({
      admitPluginEngineWorker: admit,
      getLeadSessionRow: vi.fn(async () => ({
        ...base!,
        agentKind: 'acp' as const,
        model: 'dsh-pro',
        providerId: PROVIDER,
      })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'developer', label: 'developer', agent: 'acp',
    });
    expect(result).toMatchObject({ ok: true, workerSessionId: WORKER_SESSION_ID });
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({ providerId: PROVIDER, model: 'dsh-pro' }));
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp',
      providerId: PROVIDER,
      model: 'dsh-pro',
    }));
  });

  it.each([
    {
      name: 'explicit model + effort without providerId',
      input: { model: 'gemini-4-hydrogen', effort: 'xhigh' as const },
      expectedModel: 'gemini-4-hydrogen',
      expectedEffort: 'xhigh',
    },
    {
      name: 'omitted model and providerId',
      input: {},
      expectedModel: 'gemini-4-neon',
      expectedEffort: '',
    },
  ])('preserves acp Lead providerId/model through buildOrcaLeadSessionSnapshot and real plugin admission ($name)', async ({ input, expectedModel, expectedEffort }) => {
    const agyProvider = 'acp-plugin:cindy-antigravity-acp:agy';
    const agyView: PluginEngineView = {
      key: 'cindy-antigravity-acp:agy',
      providerId: agyProvider,
      ghostId: 'cindy-antigravity-acp',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available', version: '1.5.18' },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      ],
      permissionModes: [
        { id: 'default', displayName: 'Default' },
        { id: 'bypassPermissions', displayName: 'Allow all' },
      ],
      defaultPermissionMode: 'default',
    };
    const snapshot = buildOrcaLeadSessionSnapshot({
      id: 'lead-1',
      agentKind: 'acp',
      workspaceKind: 'project',
      workingDir: '/repo',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      permissionMode: 'default',
      fastMode: true,
      providerId: agyProvider,
      remoteHostId: null,
    }, { providerGroupEntry: { agentDeviceId: null, providerId: 'group-1' } });
    expect(snapshot).toMatchObject({
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: agyProvider,
      effort: '',
      fastMode: false,
    });
    expect(snapshot.providerGroupEntry).toBeUndefined();

    const { deps, service } = createDeps({
      admitPluginEngineWorker: async (target) => admitPluginEngineSwitchTarget(target, [agyView]),
      getLeadSessionRow: vi.fn(async () => snapshot),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      label: 'developer',
      agent: 'acp',
      ...input,
    });
    expect(result).toMatchObject({
      ok: true,
      workerSessionId: WORKER_SESSION_ID,
      resolved: { agent: 'acp', providerId: agyProvider, model: expectedModel, effort: expectedEffort },
    });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp',
      providerId: agyProvider,
      model: expectedModel,
      effort: expectedEffort,
    }));
  });

  it.each(['claude-code', 'codex'] as const)('never leaks acp Lead model/provider/effort/fastMode onto built-in %s Worker', async (targetAgent) => {
    const agyProvider = 'acp-plugin:cindy-antigravity-acp:agy';
    const base = await createDeps().deps.getLeadSessionRow('lead-1');
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        ...base!,
        agentKind: 'acp' as const,
        model: 'gemini-4-neon',
        effort: 'xhigh',
        fastMode: true,
        providerId: agyProvider,
      })),
      getWorkerDefaults: vi.fn(() => ({})),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      label: 'developer',
      agent: targetAgent,
    });
    expect(result).toMatchObject({ ok: true, workerSessionId: WORKER_SESSION_ID });
    const opts = vi.mocked(deps.bootstrapSession).mock.calls[0]?.[0];
    expect(opts?.agentKind).toBe(targetAgent);
    expect(opts?.model).not.toBe('gemini-4-neon');
    expect(opts?.providerId).not.toBe(agyProvider);
    expect(opts?.effort).not.toBe('xhigh');
    expect(opts?.fastMode).toBe(false);
  });
});

describe('Orca worker working directory', () => {
  const params: OrcaWorkerCreateParams = {
    leadSessionId: 'lead-1', role: 'developer', agent: 'codex', label: 'worker',
    initialTask: 'Run in the assigned project',
  };

  it.each(['project', 'dialogue'] as const)('allocates an independent dialogue for a %s Lead and preserves the old default', async workspaceKind => {
    const newDirectory = path.resolve('dialogues', WORKER_SESSION_ID);
    const allocate = vi.fn(() => newDirectory);
    const { deps, service } = createDeps({ allocateDialogueWorkspace: allocate });
    const lead = { ...(await deps.getLeadSessionRow('lead-1'))!, workspaceKind, workingDir: path.resolve('lead-directory') };
    vi.mocked(deps.getLeadSessionRow).mockResolvedValue(lead);
    await expect(service.createWorker(params)).resolves.toMatchObject({ ok: true, workingDir: lead.workingDir });
    expect(allocate).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({ workingDir: lead.workingDir, workspaceKind }));
    await expect(service.createWorker({ ...params, label: 'isolated-worker', workerDialogue: true })).resolves.toMatchObject({ ok: true, workingDir: newDirectory });
    expect(allocate).toHaveBeenCalledExactlyOnceWith(WORKER_SESSION_ID, expect.any(Number));
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      id: WORKER_SESSION_ID, workingDir: newDirectory, workspaceKind: 'dialogue',
    }));
    expect(deps.resolveWorkerWorkingDir).not.toHaveBeenCalled();
  });

  it.each([
    { workingDir: path.resolve('project') },
    { worktree: { sourceBranch: 'main' } },
    { executionDeviceId: 'remote' },
  ])('rejects conflicting dialogue options before allocation: %j', async fields => {
    const allocate = vi.fn(() => path.resolve('dialogues', WORKER_SESSION_ID));
    const { deps, service } = createDeps({ allocateDialogueWorkspace: allocate });
    await expect(service.createWorker({ ...params, workerDialogue: true, ...fields })).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(allocate).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('rejects explicit dialogue when the host lacks an allocator', async () => {
    const { deps, service } = createDeps();
    await expect(service.createWorker({ ...params, workerDialogue: true })).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('binds the resolved directory before bootstrap (dispatch belongs to lifecycle)', async () => {
    const requested = path.resolve('candidate link ');
    const resolved = path.resolve('candidate real ');
    const { deps, service } = createDeps({
      resolveWorkerWorkingDir: vi.fn(async () => resolved),
    });
    const result = await service.createWorker({ ...params, workingDir: requested });
    expect(result.ok).toBe(true);
    expect(deps.resolveWorkerWorkingDir).toHaveBeenCalledWith(requested, expect.objectContaining({ id: 'lead-1' }));
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      workingDir: resolved, workspaceKind: 'project',
    }));
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
    expect(vi.mocked(deps.resolveWorkerWorkingDir).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.bootstrapSession).mock.invocationCallOrder[0]!);
  });

  it('keeps the recorded Lead directory even when telemetry resolves to another worktree in the same repository', async () => {
    const recorded = path.resolve('recorded-project');
    const checkout = path.join(recorded, '.cindy-worktrees', 'agent');
    const { deps, service } = createDeps();
    const lead = { ...(await deps.getLeadSessionRow('lead-1'))!, workingDir: recorded };
    vi.mocked(deps.getLeadSessionRow).mockResolvedValue(lead);
    const inferred = await resolveWorkerInheritedDirectory(lead, {
      infer: input => resolveSessionGitDir(input, {
        recentToolUseContents: async () => [JSON.stringify({ toolName: 'exec', input: { cwd: checkout, command: 'pwd' } })],
        probeGitDir: async () => ({ kind: 'branch', branch: 'agent', shortSha: null }),
      }),
      probe: async directory => ({ directory, realDirectory: directory, checkoutRoot: directory,
        commonDir: path.join(recorded, '.git'), baseRepo: recorded, branch: 'agent',
        exists: true, dirty: false, isWorktree: directory === checkout }),
    });
    expect(inferred.directory).toBe(checkout);
    await expect(service.createWorker(params)).resolves.toMatchObject({ ok: true, workingDir: recorded });
    expect(deps.resolveWorkerWorkingDir).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ workingDir: recorded }));
  });

  it.each(['', ' ', 'relative/project', './project', 'a\0b'])('rejects invalid directory %j before creating anything', async (workingDir) => {
    const { deps, service } = createDeps();
    const result = await service.createWorker({ ...params, workingDir });
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    if (result.ok) throw new Error('Expected invalid directory rejection');
    let ipcError: unknown;
    try { throwOrcaServiceFailure(result); } catch (error) { ipcError = error; }
    expect(remoteWorkerProjectFailure(ipcError, { workingDir })).toBe('directory');
    expect(deps.resolveWorkerWorkingDir).not.toHaveBeenCalled();
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it.each(['missing directory', 'not a directory', 'collaboration disabled'])('does not fall back when resolution fails: %s', async (reason) => {
    const { deps, service } = createDeps({ resolveWorkerWorkingDir: vi.fn(async () => { throw new Error(reason); }) });
    const workingDir = path.resolve('candidate');
    const result = await service.createWorker({ ...params, workingDir });
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    if (result.ok) throw new Error('Expected unavailable directory rejection');
    let ipcError: unknown;
    try { throwOrcaServiceFailure(result); } catch (error) { ipcError = error; }
    expect(remoteWorkerProjectFailure(ipcError, { workingDir })).toBe('directory');
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('uses project context when a dialogue Lead explicitly selects a directory', async () => {
    const { deps, service } = createDeps();
    const lead = await deps.getLeadSessionRow('lead-1');
    vi.mocked(deps.getLeadSessionRow).mockResolvedValue({ ...lead!, workspaceKind: 'dialogue' });
    const workingDir = path.resolve('explicit project');
    expect(await service.createWorker({ ...params, workingDir })).toMatchObject({ ok: true });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ workingDir, workspaceKind: 'project' }));
  });

  it('resolves SSH paths on the inherited host and binds the result', async () => {
    const { deps, service } = createDeps();
    const lead = await deps.getLeadSessionRow('lead-1');
    vi.mocked(deps.getLeadSessionRow).mockResolvedValue({ ...lead!, remoteHostId: 'host-1' });
    vi.mocked(deps.resolveWorkerWorkingDir).mockResolvedValue('/remote/real');
    expect(await service.createWorker({ ...params, workingDir: '/remote/project' })).toMatchObject({ ok: true });
    expect(deps.resolveWorkerWorkingDir).toHaveBeenCalledWith('/remote/project', expect.objectContaining({ remoteHostId: 'host-1' }));
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ workingDir: '/remote/real', remoteHostId: 'host-1' }));
  });
});

describe('OrcaWorkerCreationService', () => {
  const workerStatus = (status: OrcaWorkerStatus): OrcaWorkerStatus => status;

  it('returns NOT_FOUND without side effects when the lead has no active team', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.createWorker({
        leadSessionId: 'missing-lead',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'NOT_FOUND',
      message: 'no active team for this lead',
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('rejects duplicate labels before bootstrapping a worker session', async () => {
    const { deps, service } = createDeps({
      listWorkersByLead: vi.fn(async () => [{ id: 'worker-existing', label: 'reviewer', status: workerStatus('idle') }]),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'DUPLICATE_LABEL',
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('rejects labels outside the shared worker label contract before reading worker slots', async () => {
    for (const label of ['bad label', '中文', 'x'.repeat(33)]) {
      const { deps, service } = createDeps();

      await expect(
        service.createWorker({
          leadSessionId: 'lead-1',
          role: 'reviewer',
          agent: 'codex',
          label,
        }),
      ).resolves.toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
      });

      expect(deps.listWorkersByLead).not.toHaveBeenCalled();
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
      expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
      expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
    }
  });

  it('persists trimmed worker labels after validating the shared label contract', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: ' Reviewer_1 ',
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        label: 'reviewer_1',
      },
    });

    expect(deps.addOrUpdateWorker).toHaveBeenCalledWith(expect.objectContaining({
      label: 'reviewer_1',
    }));
  });

  it('allows only one full create lifecycle for concurrent case-insensitive labels', async () => {
    const { deps, service } = createDeps();
    const results = await Promise.all([
      service.createWorker({ leadSessionId: 'lead-1', role: 'tester', agent: 'codex', label: 'tester' }),
      service.createWorker({ leadSessionId: 'lead-1', role: 'tester', agent: 'codex', label: 'TESTER' }),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.errorCode === 'WORKER_CREATION_IN_PROGRESS')).toHaveLength(1);
    expect(deps.bootstrapSession).toHaveBeenCalledTimes(1);
    expect(deps.addOrUpdateWorker).toHaveBeenCalledTimes(1);
    expect(deps.markOrcaRoleIfNeeded).toHaveBeenCalledTimes(1);
  });

  it('runs the remote ensure before bootstrap for a remote lead, and skips it for a local lead', async () => {
    const order: string[] = [];
    const ensureRemoteReadyForSessionStart = vi.fn(async () => {
      order.push('ensure');
    });
    const remoteLeadRow = {
      id: 'lead-1',
      agentKind: 'codex' as const,
      workspaceKind: 'project' as const,
      workingDir: '/srv/repo',
      model: 'gpt-5.5',
      effort: 'medium',
      permissionMode: 'default',
      fastMode: false,
      providerId: 'xd',
      remoteHostId: 'host-remote-1',
    };
    const { service } = createDeps({
      getLeadSessionRow: vi.fn(async () => remoteLeadRow),
      ensureRemoteReadyForSessionStart,
      bootstrapSession: vi.fn(async (opts: MakerSessionCreateOpts) => {
        order.push('bootstrap');
        return {
          session: { id: opts.id ?? WORKER_SESSION_ID, agentKind: opts.agentKind as AgentKind },
          didInjectOrcaInstructions: true,
          didInjectProjectContext: false,
        };
      }),
    });

    await expect(
      service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', agent: 'codex', label: 'reviewer' }),
    ).resolves.toMatchObject({ ok: true });

    expect(ensureRemoteReadyForSessionStart).toHaveBeenCalledTimes(1);
    expect(ensureRemoteReadyForSessionStart).toHaveBeenCalledWith({
      createOpts: expect.objectContaining({ remoteHostId: 'host-remote-1' }),
    });
    expect(order.slice(0, 2)).toEqual(['ensure', 'bootstrap']);

    const local = createDeps();
    await expect(
      local.service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', agent: 'codex', label: 'reviewer' }),
    ).resolves.toMatchObject({ ok: true });
    expect(local.deps.ensureRemoteReadyForSessionStart).toBeUndefined();
  });

  it.each([undefined, 'peer'])('uses the imported hard limit when reserving a worker on %s', async executionDeviceId => {
    const profile = await mkdtemp(path.join(os.tmpdir(), 'worker-reservation-'));
    try {
      const { deps, service } = createDeps({
        readCollaborationSettings: () => readHostCollaborationSettings(profile),
        async withLeadSendLock(_lead, reserve) {
          await promisify(execFile)(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])',
            path.join(profile, 'collaboration-settings.json'), JSON.stringify({ workerHardLimit: 1, workerSoftLimit: 1 })]);
          return reserve();
        },
        openRemoteWorker: vi.fn(), recordRemoteWorker: vi.fn(), discardRemoteWorker: vi.fn(),
        reserveWorkerCreation: vi.fn(async ({ hardLimit }) => hardLimit <= 1
          ? { ok: false as const, errorCode: 'WORKER_LIMIT_HARD_EXCEEDED' as const }
          : { ok: true as const, occupiedSlotsBefore: 1 }),
      });
      const result = await service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'codex', executionDeviceId });
      expect(result).toMatchObject({ ok: false, errorCode: 'WORKER_LIMIT_HARD_EXCEEDED', limit: { workerHardLimit: 1 } });
      expect(deps.reserveWorkerCreation).toHaveBeenCalledWith(expect.objectContaining({ hardLimit: 1 }));
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
      expect(deps.openRemoteWorker).not.toHaveBeenCalled();
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  it('counts terminal workers toward the hard limit before any creation side effects', async () => {
    const { deps, service } = createDeps({
      readCollaborationSettings: vi.fn(() => ({ workerSoftLimit: 2, workerHardLimit: 4 })),
      listWorkersByLead: vi.fn(async () => [
        { id: 'worker-1', label: 'one', status: workerStatus('idle') },
        { id: 'worker-2', label: 'two', status: workerStatus('running') },
        { id: 'worker-3', label: 'three', status: workerStatus('done') },
        { id: 'worker-4', label: 'four', status: workerStatus('error') },
      ]),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
      limit: {
        workerHardLimit: 4,
        occupiedSlots: 4,
        remainingSlots: 0,
      },
    });

    expect(deps.getAvailableModels).not.toHaveBeenCalled();
    expect(deps.getProviderRoutingContext).not.toHaveBeenCalled();
    expect(deps.getLeadSessionRow).not.toHaveBeenCalled();
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('returns a hard-limit snapshot when the atomic reservation loses a concurrent slot race', async () => {
    const { deps, service } = createDeps({
      readCollaborationSettings: vi.fn(() => ({ workerSoftLimit: 2, workerHardLimit: 3 })),
      reserveWorkerCreation: vi.fn(async () => ({
        ok: false as const,
        errorCode: 'WORKER_LIMIT_HARD_EXCEEDED' as const,
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
      limit: {
        workerHardLimit: 3,
        occupiedSlots: 3,
        remainingSlots: 0,
      },
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  });

  it('rejects unavailable explicit models before reading lead defaults', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
        model: 'gpt-unknown',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: expect.stringContaining('gpt-unknown'),
    });

    expect(deps.getLeadSessionRow).toHaveBeenCalledWith('lead-1');
    expect(deps.getWorkerDefaults).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  describe('provider-aware managed model aliases', () => {
    const shortId = 'deepseek-v4-flash';
    const canonicalId = 'deepseek/deepseek-v4-flash';
    const shortModelCapabilities: OrcaWorkerModelCapabilities = {
      id: shortId,
      efforts: ['high', 'max'],
      defaultEffort: 'high',
      supportsFastMode: false,
    };
    const canonicalModelCapabilities: OrcaWorkerModelCapabilities = {
      id: canonicalId,
      efforts: ['high', 'max'],
      defaultEffort: 'high',
      supportsFastMode: false,
    };
    const modelCapabilities: OrcaWorkerModelCapabilities[] = [
      shortModelCapabilities,
      canonicalModelCapabilities,
    ];

    const managedProvider = (
      models: string[] = [canonicalId],
      registryIdentityByModel: Readonly<Record<string, string>> = Object.fromEntries(
        models.map((model) => [model, model]),
      ),
    ): OrcaWorkerProviderSnapshot => ({
      id: 'xd',
      name: 'Cindy AI',
      models,
      registryIdentityByModel,
    });
    const customProvider = (models: string[] = [shortId]): OrcaWorkerProviderSnapshot => ({
      id: 'deepseek',
      name: 'DeepSeek',
      models,
      requiresExplicitRoute: true,
    });
    const workerParams = (
      overrides: Partial<OrcaWorkerCreateParams> = {},
    ): OrcaWorkerCreateParams => ({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      ...overrides,
    });
    const leadWithLegacyModel = (providerId: string | null) => ({
      id: 'lead-1',
      agentKind: 'codex' as const,
      workspaceKind: 'project' as const,
      workingDir: 'C:\\repo',
      model: shortId,
      effort: 'high',
      permissionMode: 'default',
      fastMode: false,
      providerId,
      remoteHostId: null,
    });
    const aliasHarness = (options: {
      agent?: AgentKind;
      providers?: OrcaWorkerProviderSnapshot[];
      availableModels?: OrcaWorkerModelCapabilities[];
      overrides?: Partial<OrcaWorkerCreationDeps>;
    } = {}) => {
      const agent = options.agent ?? 'codex';
      return createDeps({
        getAvailableModels: vi.fn(() => options.availableModels ?? modelCapabilities),
        getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
          [agent]: options.providers ?? [managedProvider()],
        })),
        ...options.overrides,
      });
    };
    const expectNoCreationState = (deps: OrcaWorkerCreationDeps): void => {
      expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
      expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    };

    it('keeps an exact managed canonical ID unchanged', async () => {
      const { deps, service } = aliasHarness();

      await expect(service.createWorker(workerParams({
        model: canonicalId,
      }))).resolves.toMatchObject({
        ok: true,
        resolved: { model: canonicalId },
      });

      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        model: canonicalId,
      }));
    });

    it.each(['codex', 'claude-code'] as const)(
      'maps a unique short ID to the managed canonical ID for %s workers',
      async (agent) => {
        const { deps, service } = aliasHarness({
          agent,
          availableModels: [canonicalModelCapabilities],
        });

        await expect(service.createWorker(workerParams({
          agent,
          model: shortId,
        }))).resolves.toMatchObject({
          ok: true,
          resolved: { model: canonicalId },
        });

        expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
          agentKind: agent,
          model: canonicalId,
        }));
      },
    );

    it('keeps a Custom Provider short ID unchanged', async () => {
      const { deps, service } = aliasHarness({
        providers: [managedProvider(), customProvider()],
      });

      await expect(service.createWorker(workerParams({
        model: shortId,
        providerId: 'deepseek',
      }))).resolves.toMatchObject({
        ok: true,
        resolved: { model: shortId, providerId: 'deepseek' },
      });

      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        model: shortId,
        providerId: 'deepseek',
      }));
    });

    it('prefers an exact connected short ID over a managed alias candidate', async () => {
      const { deps, service } = aliasHarness({
        providers: [managedProvider(), customProvider()],
      });

      await expect(service.createWorker(workerParams({
        model: shortId,
      }))).resolves.toMatchObject({
        ok: true,
        resolved: { model: shortId, providerId: 'deepseek' },
      });

      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        model: shortId,
        providerId: 'deepseek',
      }));
    });

    it('rejects ambiguous managed canonical candidates before creating state', async () => {
      const otherCanonicalId = `mirror/${shortId}`;
      const { deps, service } = aliasHarness({
        providers: [managedProvider([canonicalId, otherCanonicalId])],
        availableModels: [
          ...modelCapabilities,
          { id: otherCanonicalId, efforts: ['high'], defaultEffort: 'high' },
        ],
      });

      await expect(service.createWorker(workerParams({
        model: shortId,
      }))).resolves.toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
        message: expect.stringContaining('ambiguous'),
      });

      expectNoCreationState(deps);
    });

    it('rejects a unique managed suffix candidate with a different catalog identity', async () => {
      const standardId = 'gpt-5.5';
      const budgetId = 'codex/gpt-5.5';
      const { deps, service } = aliasHarness({
        providers: [managedProvider(
          [budgetId],
          { [budgetId]: 'xd/codex-gpt-5.5' },
        )],
        availableModels: [
          { id: standardId, efforts: ['high'], defaultEffort: 'high' },
          { id: budgetId, efforts: ['high'], defaultEffort: 'high' },
        ],
      });

      await expect(service.createWorker(workerParams({
        model: standardId,
        providerId: 'xd',
      }))).resolves.toMatchObject({
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: expect.stringContaining(`"${standardId}"`),
      });

      expectNoCreationState(deps);
    });

    it('fails closed when an explicit non-managed provider has no exact short ID', async () => {
      const custom = { ...customProvider(['another-model']), id: 'custom', name: 'Custom' };
      const { deps, service } = aliasHarness({
        providers: [managedProvider(), custom],
      });

      await expect(service.createWorker(workerParams({
        model: shortId,
        providerId: 'custom',
      }))).resolves.toMatchObject({
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: expect.stringContaining('Custom'),
      });

      expectNoCreationState(deps);
    });

    it('does not map a managed candidate that is absent from list_available_models capabilities', async () => {
      const { deps, service } = aliasHarness({
        availableModels: [modelCapabilities[0]],
      });

      await expect(service.createWorker(workerParams({
        model: shortId,
        providerId: 'xd',
      }))).resolves.toMatchObject({
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: expect.stringContaining('Cindy AI'),
      });

      expectNoCreationState(deps);
    });

    it('resolves a legacy persisted Lead model in memory without rewriting the Lead row', async () => {
      const legacyLead = leadWithLegacyModel('xd');
      const { deps, service } = aliasHarness({
        overrides: { getLeadSessionRow: vi.fn(async () => legacyLead) },
      });

      await expect(service.createWorker(workerParams())).resolves.toMatchObject({
        ok: true,
        resolved: { model: canonicalId, providerId: 'xd' },
      });

      expect(legacyLead.model).toBe(shortId);
      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        model: canonicalId,
        providerId: 'xd',
      }));
    });

    it('resolves an inherited legacy Worker default with the same rule as an explicit model', async () => {
      const legacyDefaults = { model: shortId, providerId: 'xd' };
      const { deps, service } = aliasHarness({
        overrides: { getWorkerDefaults: vi.fn(() => legacyDefaults) },
      });

      await expect(service.createWorker(workerParams())).resolves.toMatchObject({
        ok: true,
        resolved: { model: canonicalId, providerId: 'xd' },
      });

      expect(legacyDefaults.model).toBe(shortId);
      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        model: canonicalId,
        providerId: 'xd',
      }));
    });

    it('falls back from a stale default route while canonicalizing its legacy short ID', async () => {
      const legacyDefaults = { model: shortId, providerId: 'deleted-custom' };
      const { deps, service } = aliasHarness({
        overrides: { getWorkerDefaults: vi.fn(() => legacyDefaults) },
      });

      await expect(service.createWorker(workerParams())).resolves.toMatchObject({
        ok: true,
        resolved: { model: canonicalId, providerId: 'xd' },
      });

      expect(legacyDefaults).toEqual({ model: shortId, providerId: 'deleted-custom' });
      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        model: canonicalId,
        providerId: 'xd',
      }));
    });

    it('ignores a stale provider-only default when resolving a legacy Lead short ID', async () => {
      const legacyLead = leadWithLegacyModel('xd');
      const providerOnlyDefaults = { providerId: 'deleted-custom' };
      const { deps, service } = aliasHarness({
        overrides: {
          getLeadSessionRow: vi.fn(async () => legacyLead),
          getWorkerDefaults: vi.fn(() => providerOnlyDefaults),
        },
      });

      await expect(service.createWorker(workerParams())).resolves.toMatchObject({
        ok: true,
        resolved: { model: canonicalId, providerId: 'xd' },
      });

      expect(legacyLead.model).toBe(shortId);
      expect(providerOnlyDefaults).toEqual({ providerId: 'deleted-custom' });
      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        model: canonicalId,
        providerId: 'xd',
      }));
    });

    it('does not let a provider-only default override the paired Lead route when another provider offers the same model', async () => {
      const customLead = leadWithLegacyModel('deepseek');
      const otherCustom = {
        ...customProvider(),
        id: 'other-custom',
        name: 'Other Custom',
      };
      const { deps, service } = aliasHarness({
        providers: [managedProvider(), otherCustom, customProvider()],
        overrides: {
          getLeadSessionRow: vi.fn(async () => customLead),
          getWorkerDefaults: vi.fn(() => ({ providerId: 'xd' })),
        },
      });

      await expect(service.createWorker(workerParams())).resolves.toMatchObject({
        ok: true,
        resolved: { model: shortId, providerId: 'deepseek' },
      });

      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        model: shortId,
        providerId: 'deepseek',
      }));
    });

    it('rejects a listed short ID when no connected provider can route it', async () => {
      const legacyLead = leadWithLegacyModel(null);
      const { deps, service } = aliasHarness({
        providers: [{ id: 'other', name: 'Other', models: ['other-model'] }],
        availableModels: [
          modelCapabilities[0],
          { id: 'other-model', efforts: ['high'], defaultEffort: 'high' },
        ],
        overrides: { getLeadSessionRow: vi.fn(async () => legacyLead) },
      });

      await expect(service.createWorker(workerParams())).resolves.toMatchObject({
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: expect.stringContaining(`"${shortId}"`),
      });

      expectNoCreationState(deps);
    });
  });

  it('rejects worker creation when the target agent has no connected provider, suggesting another agent', async () => {
    const { deps, service } = createDeps({
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [{ id: 'xd', name: 'XD Gateway', models: ['claude-sonnet-4-6'] }],
        codex: [],
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'NO_PROVIDER_FOR_AGENT',
      message: expect.stringContaining('Claude Code'),
    });

    expect(deps.getLeadSessionRow).toHaveBeenCalledWith('lead-1');
    expect(deps.getWorkerDefaults).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('rejects worker creation when no agent has a connected provider, without an agent suggestion', async () => {
    const { deps, service } = createDeps({
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({ 'claude-code': [], codex: [] })),
    });

    const result = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    });

    expect(result).toMatchObject({ ok: false, errorCode: 'NO_PROVIDER_FOR_AGENT' });
    if (!result.ok) {
      expect(result.message).toContain('设置 → 模型供应商');
      expect(result.message).not.toContain('改用');
    }

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND when the lead session row is missing', async () => {
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => null),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
      message: 'lead session lead-1 not found',
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  });

  it('rejects a budget Codex model when no api key is configured', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'codex/budget', providerId: null })),
      readClaudeApiKey: vi.fn((): string | null => null),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
      message: expect.stringContaining('codex/budget'),
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('returns the budget-model error before explicit route fallback when the api key is missing', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.5', providerId: 'openai' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'openai', name: 'OpenAI', models: ['gpt-5.5'] }],
      })),
      readClaudeApiKey: vi.fn((): string | null => null),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'codex/budget',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
      message: expect.stringContaining('codex/budget'),
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  });

  it('returns the budget-model error for an XD-routed default when another provider is connected', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'codex/budget', providerId: 'xd' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'openai', name: 'OpenAI', models: ['gpt-5.5'] }],
      })),
      readClaudeApiKey: vi.fn((): string | null => null),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
      message: expect.stringContaining('codex/budget'),
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('rejects explicit minimal effort for a Codex GPT worker at the creation boundary', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
        model: 'gpt-5.4-mini',
        effort: 'minimal',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: expect.stringContaining('minimal'),
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  });

  it('normalizes inherited minimal effort from worker defaults to low for a Codex GPT worker', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.4-mini', effort: 'minimal', fastMode: false })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'gpt-5.4-mini',
        effort: 'low',
      },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.4-mini',
      effort: 'low',
    }));
  });

  it('inherits remoteHostId from a remote lead into the worker create opts', async () => {
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'codex' as const,
        workspaceKind: 'project' as const,
        workingDir: '/srv/repo',
        model: 'gpt-5.5',
        effort: 'medium',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'xd',
        remoteHostId: 'remote-host-1',
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      workingDir: '/srv/repo',
      remoteHostId: 'remote-host-1',
    }));
  });

  it('omits remoteHostId in worker create opts for a local lead', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({ ok: true });

    const arg = (deps.buildCreateOptsWithStderr as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<string, unknown>;
    expect('remoteHostId' in arg).toBe(false);
  });

  it('inherits dialogue workspace identity and the managed cwd from its lead', async () => {
    const dialogueWorkingDir = '/app-managed/dialogues/2026-08-02/lead-1';
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'codex' as const,
        workspaceKind: 'dialogue' as const,
        workingDir: dialogueWorkingDir,
        model: 'gpt-5.5',
        effort: 'medium',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'xd',
        remoteHostId: null,
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKind: 'dialogue',
      workingDir: dialogueWorkingDir,
    }));
  });

  it('normalizes inherited minimal effort from the lead session to low for a Codex GPT worker', async () => {
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'codex' as const,
        workspaceKind: 'project' as const,
        workingDir: 'C:\\repo',
        model: 'gpt-5.4-mini',
        effort: 'minimal',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'xd',
        remoteHostId: null,
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'gpt-5.4-mini',
        effort: 'low',
      },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.4-mini',
      effort: 'low',
    }));
  });

  it('normalizes inherited max effort to xhigh when the selected model uses Codex effort names', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.4-mini', effort: 'max', fastMode: false })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'gpt-5.4-mini',
        effort: 'xhigh',
      },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.4-mini',
      effort: 'xhigh',
    }));
  });

  it('cascades inherited ultra effort down to xhigh when the model tops out at xhigh (issue #352)', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.4-mini', effort: 'ultra', fastMode: false })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'gpt-5.4-mini',
        effort: 'xhigh',
      },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.4-mini',
      effort: 'xhigh',
    }));
  });

  it('rejects explicit max effort when the selected Codex model only supports xhigh', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
        model: 'gpt-5.4-mini',
        effort: 'max',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: expect.stringContaining('max'),
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  });

  it('keeps an explicit effort for a custom model whose capabilities were never declared (#5535)', async () => {
    const model = 'custom/step-5-preview';
    const { deps, service } = createDeps({
      getAvailableModels: vi.fn((agent: AgentKind) => (
        agent === 'claude-code'
          ? [{ id: model, efforts: [], defaultEffort: null, effortsUnknown: true }]
          : [{ id: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true }]
      )),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [{
          id: 'custom-anthropic',
          name: 'Custom Anthropic Messages',
          models: [model],
          effortMetaByModel: { [model]: { efforts: [], defaultEffort: null, effortsUnknown: true } },
          requiresExplicitRoute: true,
        }],
        codex: [{ id: 'xd', name: 'XD Gateway', models: ['gpt-5.5'] }],
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'claude-code',
        label: 'reviewer',
        model,
        effort: 'medium',
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: { model, effort: 'medium' },
    });
    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({ model, effort: 'medium' }));
  });

  it('rejects explicit minimal effort for a Claude Code worker at the creation boundary', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'claude-code',
        label: 'reviewer',
        model: 'claude-sonnet-4-6',
        effort: 'minimal',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: expect.stringContaining('minimal'),
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
  });

  it('normalizes inherited minimal effort to low for a Claude Code worker', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'claude-sonnet-4-6', effort: 'minimal' })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'claude-code',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'claude-sonnet-4-6',
        effort: 'low',
      },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      model: 'claude-sonnet-4-6',
      effort: 'low',
    }));
  });

  it('disables fast mode when the selected model capability does not support it', async () => {
    const { deps, service } = createDeps({
      getAvailableModels: vi.fn((agent: AgentKind) => (
        agent === 'codex'
          ? [{ id: 'gpt-no-fast', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', supportsFastMode: false }]
          : [{ id: 'claude-sonnet-4-6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }]
      )),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
        model: 'gpt-no-fast',
        fast: true,
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'gpt-no-fast',
        fastMode: false,
      },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-no-fast',
      fastMode: false,
    }));
  });

  it.each(['requested', 'remembered', 'inherited'] as const)(
    'keeps %s Fast off while the Grok account has not reported it', async source => {
      const { service, deps } = createDeps({
        getAvailableModels: vi.fn(() => [{ id: 'xai/grok-4.7', efforts: ['high'], defaultEffort: 'high', supportsFastMode: undefined }]),
        getWorkerDefaults: vi.fn(() => ({ model: 'xai/grok-4.7', providerId: 'grok-work',
          ...(source === 'remembered' ? { fastMode: true } : {}) })),
        getLeadSessionRow: vi.fn(async () => ({
          id: 'lead-1', agentKind: 'codex' as const, workspaceKind: 'project' as const, workingDir: '/repo',
          model: 'xai/grok-4.7', effort: 'high', permissionMode: 'default', fastMode: source === 'inherited',
          providerId: 'grok-work', remoteHostId: null,
        })),
        getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
          codex: [{ id: 'grok-work', name: 'Work', models: ['xai/grok-4.7'], fastModels: [] }],
        })),
      });
      await expect(service.createWorker({
        leadSessionId: 'lead-1', role: 'reviewer', agent: 'codex', label: 'reviewer',
        ...(source === 'requested' ? { fast: true } : {}),
      })).resolves.toMatchObject({ ok: true, resolved: { model: 'xai/grok-4.7', fastMode: false } });
      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({ fastMode: false }));
    });

  it('honors an explicit fast request for a Pi worker on a fast-capable model', async () => {
    const { deps, service } = createDeps({
      getAvailableModels: vi.fn((agent: AgentKind) => (
        agent === 'pi'
          ? [{ id: 'pi-fast-model', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: true }]
          : [{ id: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true }]
      )),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        pi: [
          { id: 'openai', name: 'ChatGPT', models: ['pi-fast-model'], fastModels: ['pi-fast-model'],
            modelDetailsByModel: { 'pi-fast-model': {
              contextWindow: 128_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'high', membershipSource: 'public-catalog',
            } } },
          { id: 'other-account', name: 'Other account', models: ['pi-fast-model'], fastModels: ['pi-fast-model'],
            modelDetailsByModel: { 'pi-fast-model': {
              contextWindow: 128_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'high', membershipSource: 'account-catalog',
            } } },
        ],
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'pi',
        label: 'reviewer',
        model: 'pi-fast-model',
        providerId: 'openai',
        fast: true,
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'pi-fast-model',
        fastMode: true,
      },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'pi',
      model: 'pi-fast-model',
      providerId: 'openai',
      fastMode: true,
    }));
  });

  it('drops an explicit fast request for a Pi worker when the model lacks Fast capability', async () => {
    const { service } = createDeps({
      getAvailableModels: vi.fn((agent: AgentKind) => (
        agent === 'pi'
          ? [{ id: 'pi-no-fast', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false }]
          : [{ id: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true }]
      )),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        pi: [{ id: 'xd', name: 'XD Gateway', models: ['pi-no-fast'], fastModels: [] }],
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'pi',
        label: 'reviewer',
        model: 'pi-no-fast',
        fast: true,
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'pi-no-fast',
        fastMode: false,
      },
    });
  });

  it('keeps medium effort for a Codex GPT worker', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.4-mini', effort: 'medium', fastMode: false })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      resolved: {
        model: 'gpt-5.4-mini',
        effort: 'medium',
      },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5.4-mini',
      effort: 'medium',
    }));
  });

  it('creates a worker with resolved defaults without dispatching or broadcasting from the creation boundary', async () => {
    const { calls, deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({
        model: 'gpt-5.4',
        effort: 'high',
        fastMode: true,
        providerId: 'xd',
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      teamId: 'team-1',
      workerId: 'worker-1',
      workerSessionId: WORKER_SESSION_ID,
      softLimitExceeded: false,
      limit: {
        workerHardLimit: 5,
        occupiedSlots: 1,
        remainingSlots: 4,
      },
    });

    expect(deps.createSessionId).toHaveBeenCalledTimes(1);
    expect(WORKER_SESSION_ID).toMatch(UUID_V4_RE);
    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      id: WORKER_SESSION_ID,
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
      providerId: 'xd',
      effort: 'high',
      fastMode: true,
      permissionMode: 'auto',
      title: 'Worker · reviewer',
      orcaRole: 'worker',
      vendorOptions: expect.objectContaining({
        orcaRole: 'worker',
        orcaWorkflowId: 'team-1',
        orcaLeadSessionId: 'lead-1',
        orcaWorkerId: 'worker-1',
        orcaWorkerSessionId: WORKER_SESSION_ID,
      }),
    }));
    expect(deps.addOrUpdateWorker).toHaveBeenCalledWith(expect.objectContaining({
      id: 'worker-1',
      teamId: 'team-1',
      sessionId: WORKER_SESSION_ID,
      status: 'idle',
      label: 'reviewer',
      role: 'reviewer',
      focused: false,
    }));
    expect(calls).toEqual([
      `bootstrapSession:${WORKER_SESSION_ID}`,
      'addOrUpdateWorker:worker-1',
      `markOrcaRoleIfNeeded:${WORKER_SESSION_ID}:worker`,
    ]);
  });

  it.each(
    (['auto', 'bypassPermissions'] as const).flatMap((workerPermissionMode) =>
      (['claude-code', 'codex', 'pi'] as const).map((workerAgent) => ({
        workerPermissionMode,
        workerAgent,
      })),
    ),
  )(
    'starts a $workerAgent Worker with the saved preference $workerPermissionMode',
    async ({ workerPermissionMode, workerAgent }) => {
      const workerModel = workerAgent === 'codex' ? 'gpt-5.5' : 'claude-sonnet-4-6';
      const { deps, service } = createDeps({
        getWorkerPermissionMode: vi.fn(() => workerPermissionMode),
        getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
          'claude-code': [{ id: 'xd', name: 'XD Gateway', models: ['claude-sonnet-4-6'] }],
          codex: [{ id: 'xd', name: 'XD Gateway', models: ['gpt-5.5'] }],
          pi: [{ id: 'xd', name: 'XD Gateway', models: ['claude-sonnet-4-6'] }],
        })),
      });

      await expect(service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: workerAgent,
        label: 'reviewer',
        model: workerModel,
        providerId: 'xd',
      })).resolves.toMatchObject({ ok: true });

      expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
        agentKind: workerAgent,
        permissionMode: workerPermissionMode,
      }));
    },
  );

  it('inherits the target-agent New Maker provider and persists it on the worker session', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({
        model: 'codex/budget',
        effort: 'high',
        fastMode: false,
        providerId: 'custom-codex',
      })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'custom-codex', name: 'Custom Codex', models: ['codex/budget'] }],
      })),
      readClaudeApiKey: vi.fn((): string | null => null),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'custom-codex', model: 'codex/budget' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'custom-codex',
      model: 'codex/budget',
    }));
  });

  it('prefers a compatible Lead route before a cached New Maker route', async () => {
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'claude-code' as const,
        workspaceKind: 'project' as const,
        workingDir: '/repo',
        model: 'claude-opus-5',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'anthropic',
        remoteHostId: null,
      })),
      getWorkerDefaults: vi.fn(() => ({
        model: 'claude-sonnet-4-6',
        providerId: 'xd',
      })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [
          { id: 'xd', name: 'Cindy AI', models: ['claude-sonnet-4-6'] },
          {
            id: 'anthropic',
            name: 'Anthropic',
            models: ['claude-opus-5', 'claude-sonnet-4-6'],
          },
        ],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      agent: 'claude-code',
      label: 'developer',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'anthropic', model: 'claude-sonnet-4-6' },
    });
    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
    }));
  });

  it.each([
    {
      name: 'trims a cached provider ID before inheriting it',
      providerId: ' custom-codex ',
      expectedProviderId: 'custom-codex',
    },
    {
      name: 'treats a whitespace-only cached provider ID as not selected',
      providerId: '   ',
      expectedProviderId: 'xd',
    },
  ])('$name', async ({ providerId, expectedProviderId }) => {
    const cachedDefaults = { model: 'gpt-5.4', providerId };
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'claude-code' as const,
        workspaceKind: 'project' as const,
        workingDir: '/repo',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'anthropic',
        remoteHostId: null,
      })),
      getWorkerDefaults: vi.fn(() => cachedDefaults),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [
          { id: 'xd', name: 'Cindy AI', models: ['gpt-5.4'] },
          { id: 'custom-codex', name: 'Custom Codex', models: ['gpt-5.4'] },
        ],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: expectedProviderId, model: 'gpt-5.4' },
    });
    expect(cachedDefaults.providerId).toBe(providerId);
    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: expectedProviderId,
      model: 'gpt-5.4',
    }));
  });

  it('keeps the compatible Anthropic Lead route for an explicit Claude Worker model', async () => {
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'claude-code' as const,
        workspaceKind: 'project' as const,
        workingDir: '/repo',
        model: 'claude-opus-5',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'anthropic',
        remoteHostId: null,
      })),
      getAvailableModels: vi.fn(() => [
        { id: 'claude-opus-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
      ]),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [
          { id: 'xd', name: 'Cindy AI', models: ['claude-opus-5'] },
          { id: 'anthropic', name: 'Anthropic', models: ['claude-opus-5'] },
        ],
      })),
    });

    const result = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      agent: 'claude-code',
      label: 'developer',
      model: 'claude-opus-5',
    });

    expect(result).toMatchObject({
      ok: true,
      resolved: { providerId: 'anthropic', model: 'claude-opus-5' },
    });
    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'anthropic',
      model: 'claude-opus-5',
    }));
    expect(resolveAgentCredentialMode({
      agentKind: 'claude-code',
      providerId: result.ok ? result.resolved.providerId : null,
      model: result.ok ? result.resolved.model : null,
    })).toBe('oauth-bearer');
  });

  it('rejects a missing Anthropic Lead route before falling back to Cindy AI', async () => {
    const { deps, service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'claude-code' as const,
        workspaceKind: 'project' as const,
        workingDir: '/repo',
        model: 'claude-opus-5',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'anthropic',
        remoteHostId: null,
      })),
      getAvailableModels: vi.fn(() => [
        { id: 'claude-opus-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
      ]),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [{ id: 'xd', name: 'Cindy AI', models: ['claude-opus-5'] }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      agent: 'claude-code',
      label: 'developer',
      model: 'claude-opus-5',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: expect.stringContaining('"anthropic" 当前未连接'),
    });
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('persists the current native route when a stale New Maker provider falls back', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.4', providerId: 'deleted-custom' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'xd', name: 'XD Gateway', models: ['gpt-5.4'] }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'xd', model: 'gpt-5.4' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'xd',
      model: 'gpt-5.4',
    }));
  });

  it('falls back from a stale New Maker provider to a sole custom credential route', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.4', providerId: 'deleted-custom' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{
          id: 'current-custom',
          name: 'Current Custom',
          models: ['gpt-5.4'],
          requiresExplicitRoute: true,
        }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'current-custom', model: 'gpt-5.4' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'current-custom',
      model: 'gpt-5.4',
    }));
  });

  it('persists the current native route for a model-only legacy default', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.5' })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'xd', model: 'gpt-5.5' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'xd',
    }));
  });

  it('routes a model-only legacy default through another connected provider', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.4' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [
          { id: 'xd', name: 'XD Gateway', models: ['gpt-5.5'] },
          {
            id: 'current-custom',
            name: 'Current Custom',
            models: ['gpt-5.4'],
            requiresExplicitRoute: true,
          },
        ],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'current-custom', model: 'gpt-5.4' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'current-custom',
      model: 'gpt-5.4',
    }));
  });

  it('pins the sole runtime provider when only the worker model is explicit', async () => {
    const availability = {
      'claude-code': [],
      codex: [
        { id: 'custom-codex', name: 'Custom Codex', models: ['gpt-5.5'] },
        { id: 'xd', name: 'XD Gateway', models: ['gpt-5.4'] },
      ],
      pi: [],
    } satisfies Record<AgentKind, OrcaWorkerProviderSnapshot[]>;
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.5', providerId: 'custom-codex' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext(availability)),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.4',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'xd', model: 'gpt-5.4' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'xd',
      model: 'gpt-5.4',
    }));
  });

  it('uses the sole XD catalog route for an explicit DeepSeek model instead of Codex native auth', async () => {
    const model = 'deepseek/deepseek-v4-pro';
    const { deps, service } = createDeps({
      getAvailableModels: vi.fn(() => [
        { id: model, efforts: ['high'], defaultEffort: 'high', supportsFastMode: false },
      ]),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{
          id: 'xd',
          name: 'XD Gateway',
          models: [model],
          requiresExplicitRoute: false,
        }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      agent: 'codex',
      label: 'deepseek_worker',
      model,
    })).resolves.toMatchObject({
      ok: true,
      resolved: { model, providerId: 'xd' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      model,
      providerId: 'xd',
    }));
  });

  it('persists the sole custom route when an explicit worker model requires session credentials', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.5', providerId: 'xd' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{
          id: 'custom-codex',
          name: 'Custom Codex',
          models: ['gpt-5.4'],
          requiresExplicitRoute: true,
        }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.4',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'custom-codex', model: 'gpt-5.4' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'custom-codex',
      model: 'gpt-5.4',
    }));
  });

  it('does not require a Cindy API key for an explicit budget model on a custom route', async () => {
    const { deps, service } = createDeps({
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{
          id: 'custom-codex',
          name: 'Custom Codex',
          models: ['codex/budget'],
          requiresExplicitRoute: true,
        }],
      })),
      readClaudeApiKey: vi.fn((): string | null => null),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'codex/budget',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'custom-codex', model: 'codex/budget' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'custom-codex',
      model: 'codex/budget',
    }));
  });

  it.each([
    { explicit: undefined, visible: 'alternate', expected: 'alternate' },
    { explicit: 'anthropic', visible: 'alternate', expected: 'anthropic' },
    { explicit: undefined, visible: null, expected: null },
  ])('uses the advertised source when a Codex Lead creates a Claude Worker: %j', async ({ explicit, visible, expected }) => {
    const model = 'claude-sonnet-4-6';
    const getVisibleProviderResolver = vi.fn(async () => () => visible);
    const { deps, service } = createDeps({
      getProviderRoutingContext: async () => ({
        ...providerRoutingContext({
          'claude-code': ['anthropic', 'alternate'].map(id => ({ id, name: id, models: [model] })),
          codex: [],
        }),
        getVisibleProviderResolver,
      }),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'claude-code', model, providerId: explicit,
    });
    if (expected === null) {
      expect(result).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ ok: true, resolved: { providerId: expected } });
      expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ providerId: expected }));
    }
    expect(getVisibleProviderResolver).toHaveBeenCalledTimes(explicit ? 0 : 1);
  });

  it('uses the first visible model when a cross-agent worker has no saved model', async () => {
    const models = ['hidden', 'default-off', 'visible'];
    const getVisibleProviderResolver = vi.fn(async () => (model: string) => model === 'visible' ? 'alternate' : null);
    const { service, deps } = createDeps({
      getAvailableModels: () => models.map(id => ({ id })),
      getProviderRoutingContext: async () => ({
        ...providerRoutingContext({ 'claude-code': [{ id: 'alternate', name: 'Alternate', models }], codex: [] }),
        getVisibleProviderResolver,
      }),
    });
    const result = await service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'claude-code' });
    expect(result).toMatchObject({ ok: true, resolved: { model: 'visible', providerId: 'alternate' } });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'visible', providerId: 'alternate' }));
    expect(getVisibleProviderResolver).toHaveBeenCalledTimes(1);
  });

  it('returns a route-specific error when no connected provider offers an explicit worker model', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.5', providerId: 'custom-codex' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'custom-codex', name: 'Custom Codex', models: ['gpt-5.5'] }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.4',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: expect.stringContaining('没有已连接的供应商提供模型 "gpt-5.4"'),
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('rejects a stale cached provider when no current source offers its model', async () => {
    const { deps, service } = createDeps({
      getWorkerDefaults: vi.fn(() => ({ model: 'gpt-5.4', providerId: 'custom-codex' })),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'custom-codex', name: 'Custom Codex', models: ['gpt-5.5'] }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: expect.stringContaining('没有已连接的供应商提供模型 "gpt-5.4"'),
    });

    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('reports soft-limit overflow while still creating the worker', async () => {
    const { deps, service } = createDeps({
      readCollaborationSettings: vi.fn(() => ({ workerSoftLimit: 1, workerHardLimit: 3 })),
      listWorkersByLead: vi.fn(async () => [{ id: 'worker-existing', label: 'existing', status: workerStatus('idle') }]),
      reserveWorkerCreation: vi.fn(async () => ({ ok: true as const, occupiedSlotsBefore: 1 })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      softLimitExceeded: true,
    });

    expect(deps.bootstrapSession).toHaveBeenCalledTimes(1);
    expect(deps.addOrUpdateWorker).toHaveBeenCalledTimes(1);
  });

  it('maps credential busy during worker bootstrap to BUSY without creating a worker row', async () => {
    const { deps, service } = createDeps({
      bootstrapSession: vi.fn(async () => {
        throw new CredentialModeSwitchBusyError(['busy-session']);
      }),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'BUSY',
    });

    expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
    expect(deps.markOrcaRoleIfNeeded).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('archives a bootstrapped worker session when persistence fails', async () => {
    const { calls, deps, service } = createDeps({
      addOrUpdateWorker: vi.fn(async () => {
        calls.push('addOrUpdateWorker:throw');
        throw new Error('insert failed');
      }),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'insert failed',
    });

    expect(calls).toEqual([
      `bootstrapSession:${WORKER_SESSION_ID}`,
      'addOrUpdateWorker:throw',
      `closeWorkerSession:${WORKER_SESSION_ID}`,
      `forgetWorkerSession:${WORKER_SESSION_ID}`,
      `archiveWorkerSession:${WORKER_SESSION_ID}`,
    ]);
    expect(deps.markOrcaRoleIfNeeded).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });

  it('recognizes SQLite expression-index conflicts regardless of quote style', async () => {
    const { deps, service } = createDeps({
      addOrUpdateWorker: vi.fn(async () => {
        throw new Error("UNIQUE constraint failed: index 'uniq_orca_workers_team_label'");
      }),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'DUPLICATE_LABEL',
    });

    expect(deps.archiveWorkerSession).toHaveBeenCalledWith(WORKER_SESSION_ID);
  });

  it('removes the worker link when role marking fails after persistence', async () => {
    const { calls, deps, service } = createDeps({
      markOrcaRoleIfNeeded: vi.fn(async () => {
        calls.push('markOrcaRoleIfNeeded:throw');
        throw new Error('role failed');
      }),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'role failed',
    });

    expect(calls).toEqual([
      `bootstrapSession:${WORKER_SESSION_ID}`,
      'addOrUpdateWorker:worker-1',
      'markOrcaRoleIfNeeded:throw',
      `closeWorkerSession:${WORKER_SESSION_ID}`,
      `forgetWorkerSession:${WORKER_SESSION_ID}`,
      `archiveWorkerSession:${WORKER_SESSION_ID}`,
      'removeWorker:worker-1',
    ]);
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  });
});

describe('buildNoProviderMessage', () => {
  it('suggests the other agent when it has a connected provider', () => {
    const msg = buildNoProviderMessage('codex', {
      'claude-code': [{ id: 'xd', name: 'XD Gateway', models: ['claude-sonnet-4-6'] }],
      pi: [],
      codex: [],
    });
    expect(msg).toContain('Codex 当前没有可用的模型供应商');
    expect(msg).toContain('改用');
    expect(msg).toContain('Claude Code(已连接:XD Gateway)');
  });

  it('omits the agent suggestion when no agent has a connected provider', () => {
    const msg = buildNoProviderMessage('claude-code', { 'claude-code': [], codex: [], pi: [] });
    expect(msg).toContain('Claude Code 当前没有可用的模型供应商');
    expect(msg).toContain('设置 → 模型供应商');
    expect(msg).not.toContain('改用');
  });

  it('honors an explicit panel-selected provider over the forced default route', async () => {
    const { deps, service } = createDeps({
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [
          { id: 'xd', name: 'XD Gateway', models: ['gpt-5.5'] },
          { id: 'openai', name: 'OpenAI', models: ['gpt-5.5'] },
        ],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      providerId: 'openai',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'openai', model: 'gpt-5.5' },
    });

    expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'openai',
      model: 'gpt-5.5',
    }));
  });

  it('treats an empty-string providerId as not-explicit and pins a sole runtime source', async () => {
    const { service } = createDeps();

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      providerId: '',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'xd', model: 'gpt-5.5' },
    });
  });

  it.each([true, false])('admits explicit Ultrafast only with selected account access (%s)', async (allowed) => {
    const { service, deps } = createDeps({
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'openai', name: 'OpenAI', models: ['gpt-5.5'],
          fastModels: ['gpt-5.5'], ultrafastModels: allowed ? ['gpt-5.5'] : [] }],
      })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1', role: 'reviewer', agent: 'codex', label: 'reviewer',
      model: 'gpt-5.5', providerId: 'openai', fast: 'ultrafast',
    });
    expect(result).toMatchObject(allowed
      ? { ok: true, resolved: { fastMode: 'ultrafast' } }
      : { ok: false, errorCode: 'INVALID_PARAMS' });
    if (allowed) expect(deps.buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({ fastMode: 'ultrafast' }));
    else expect(deps.buildCreateOptsWithStderr).not.toHaveBeenCalled();
  });

  it('resolves Fast from the explicit provider catalog entry, not the flattened union', async () => {
    const routing = () => providerRoutingContext({
      'claude-code': [],
      codex: [
        { id: 'xd', name: 'XD Gateway', models: ['gpt-5.5'], fastModels: [] },
        { id: 'openai', name: 'OpenAI', models: ['gpt-5.5'], fastModels: ['gpt-5.5'] },
      ],
    });
    const supportsFastByUnion = (supported: boolean) => vi.fn((agent: AgentKind) => (
      agent === 'codex'
        ? [{ id: 'gpt-5.5', efforts: ['high'], defaultEffort: 'high', supportsFastMode: supported }]
        : []
    ));

    const enabled = createDeps({
      getProviderRoutingContext: vi.fn(async () => routing()),
      getAvailableModels: supportsFastByUnion(false),
    });
    await expect(enabled.service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      providerId: 'openai',
      fast: true,
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'openai', fastMode: true },
    });

    const suppressed = createDeps({
      getProviderRoutingContext: vi.fn(async () => routing()),
      getAvailableModels: supportsFastByUnion(true),
    });
    await expect(suppressed.service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      providerId: 'xd',
      fast: true,
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'xd', fastMode: false },
    });
  });

  it('normalizes effort against the explicit provider catalog entry, not the flattened union', async () => {
    const { service } = createDeps({
      getAvailableModels: vi.fn((agent: AgentKind) => (
        agent === 'codex'
          ? [{ id: 'gpt-5.5', efforts: ['medium'], defaultEffort: 'medium', supportsFastMode: false }]
          : []
      )),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [
          { id: 'xd', name: 'XD Gateway', models: ['gpt-5.5'] },
          {
            id: 'openai',
            name: 'OpenAI',
            models: ['gpt-5.5'],
            effortMetaByModel: {
              'gpt-5.5': { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
            },
          },
        ],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: 'high',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'openai', effort: 'high' },
    });
  });

  it('rejects efforts the explicit no-effort provider copy does not support and defaults to null', async () => {
    const routing = () => providerRoutingContext({
      'claude-code': [],
      codex: [
        { id: 'xd', name: 'XD Gateway', models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'codex/budget'] },
        {
          id: 'custom',
          name: 'Custom Gateway',
          models: ['gpt-5.5'],
          effortMetaByModel: { 'gpt-5.5': { efforts: [], defaultEffort: null } },
        },
      ],
    });

    const rejected = createDeps({ getProviderRoutingContext: vi.fn(async () => routing()) });
    await expect(rejected.service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      providerId: 'custom',
      effort: 'high',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
    });

    const defaulted = createDeps({ getProviderRoutingContext: vi.fn(async () => routing()) });
    await expect(defaulted.service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      providerId: 'custom',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'custom', effort: null },
    });
  });

  it('allows an explicit effort the flattened descriptor lacks when the route provider supports it', async () => {
    const { service } = createDeps({
      getAvailableModels: vi.fn((agent: AgentKind) => (
        agent === 'codex'
          ? [{ id: 'gpt-5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsFastMode: false }]
          : []
      )),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{
          id: 'xd',
          name: 'XD Gateway',
          models: ['gpt-5.5'],
          effortMetaByModel: {
            'gpt-5.5': { efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          },
        }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      effort: 'xhigh',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { model: 'gpt-5.5', effort: 'xhigh' },
    });
  });

  it('surfaces the flattened rejection when the route provider carries no effort metadata', async () => {
    const { service } = createDeps();

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      effort: 'ultra',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
    });
  });

  it('renormalizes effort against the default route provider when no explicit source is set', async () => {
    const { service } = createDeps({
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{
          id: 'xd',
          name: 'XD Gateway',
          models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'codex/budget'],
          effortMetaByModel: { 'gpt-5.5': { efforts: ['low'], defaultEffort: 'low' } },
        }],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { model: 'gpt-5.5', effort: 'low' },
    });
  });

  it('rejects an explicit provider that does not offer the requested model', async () => {
    const { deps, service } = createDeps({
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [
          { id: 'xd', name: 'XD Gateway', models: ['gpt-5.5'] },
          { id: 'openai', name: 'OpenAI', models: ['gpt-5.4'] },
        ],
      })),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'gpt-5.5',
      providerId: 'openai',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
    });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('does not demand the gateway API key for a budget model on an explicit non-gateway route', async () => {
    const { service } = createDeps({
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'custom-codex', name: 'Custom Codex', models: ['codex/budget'] }],
      })),
      readClaudeApiKey: vi.fn((): string | null => null),
    });

    await expect(service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      agent: 'codex',
      label: 'reviewer',
      model: 'codex/budget',
      providerId: 'custom-codex',
    })).resolves.toMatchObject({
      ok: true,
      resolved: { providerId: 'custom-codex', model: 'codex/budget' },
    });
  });
});

describe('SSH remote worker model/provider compatibility gate (R23 P2)', () => {
  const remoteLeadRow = {
    id: 'lead-1',
    agentKind: 'codex' as const,
    workspaceKind: 'project' as const,
    workingDir: '/srv/repo',
    model: 'gpt-5.5',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    providerId: 'xd',
    remoteHostId: 'remote-host-1',
  };

  it('rejects subscription-direct models for a remote lead (they require the local proxy path)', async () => {
    const { service } = createDeps({
      getLeadSessionRow: vi.fn(async () => remoteLeadRow),
      getAvailableModels: vi.fn(() => [
        { id: 'chatgpt/gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true },
      ]),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'chatgpt', name: 'ChatGPT Subscription', models: ['chatgpt/gpt-5.5'] }],
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
        model: 'chatgpt/gpt-5.5',
        providerId: 'chatgpt',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: expect.stringContaining('not available for SSH remote workers'),
    });
  });

  it.each([['deepseek', 'codex'], ['user-openai-account', 'codex'], ['user-claude-account', 'pi']] as const)('rejects local-only source %s/%s before allocating a remote worker', async (providerId, agent) => {
    const { service, deps } = createDeps({
      getLeadSessionRow: vi.fn(async () => remoteLeadRow),
      getAvailableModels: vi.fn(() => [
        { id: 'deepseek-v4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true },
      ]),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        [agent]: [{ id: providerId, name: providerId, models: ['deepseek-v4'], localOnlyForSsh: true }],
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent,
        label: 'reviewer',
        model: 'deepseek-v4',
        providerId,
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: expect.stringContaining('not available for SSH remote workers'),
    });
    expect(deps.createSessionId).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'execution device', params: { executionDeviceId: 'other-pc' }, message: 'a Lead on an SSH host cannot place Workers on other devices' },
    { name: 'worktree', params: { worktree: { sourceBranch: 'release' } }, message: 'Worker worktree requires a local project' },
    { name: 'dialogue', params: { workerDialogue: true }, message: 'Worker dialogue requires local execution without project or worktree options' },
    { name: 'plugin engine', params: { agent: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'dsh-pro' }, message: 'plugin engines are not supported for SSH Lead Workers' },
  ] as const)('rejects an SSH saved-team member with $name before creating a session', async ({ params, message }) => {
    const { service, deps } = createDeps({
      getLeadSessionRow: vi.fn(async () => remoteLeadRow),
      openRemoteWorker: vi.fn(), recordRemoteWorker: vi.fn(), discardRemoteWorker: vi.fn(),
    });
    await expect(service.createWorker({
      leadSessionId: 'lead-1', role: 'reviewer', agent: 'codex', label: 'reviewer', model: 'gpt-5.5', ...params,
    })).resolves.toMatchObject({
      ok: false, errorCode: 'INVALID_PARAMS', message: expect.stringContaining(message),
    });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.createSessionId).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'companion', params: { agent: 'codex', model: 'gpt-5.5', botId: 'buddy', useCreationPrefs: false },
      message: 'Companion Workers are not supported for SSH Lead Workers' },
    { name: 'model group', params: { modelGroup: 'coding', useCreationPrefs: false },
      message: 'Model groups are not supported for SSH Lead Workers' },
  ] as const)('rejects an SSH saved-team member with a valid $name before resolving or creating a session', async ({ params, message }) => {
    const resolveBotWorkerSpec = vi.fn(async (botId: string) => ({
      ok: true as const, botId, displayName: 'Buddy', agent: 'codex' as const,
    }));
    const linkBotToCollabSession = vi.fn(async () => true);
    const prepare = vi.fn(async () => ({
      token: 'ssh-group',
      route: { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'xd', agentDeviceId: null },
    }));
    const { service, deps } = createDeps({
      getLeadSessionRow: vi.fn(async () => remoteLeadRow),
      resolveBotWorkerSpec, linkBotToCollabSession, modelGroupStart: { prepare },
    });
    await expect(service.createWorker({
      leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', ...params,
    })).resolves.toMatchObject({
      ok: false, errorCode: 'INVALID_PARAMS', message: expect.stringContaining(message),
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(linkBotToCollabSession).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.createSessionId).not.toHaveBeenCalled();
  });

  it('still allows SSH-compatible models for a remote lead', async () => {
    const { service } = createDeps({
      getLeadSessionRow: vi.fn(async () => remoteLeadRow),
    });
    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('allows Pi workers for a remote lead (pi SSH remote runtime landed — round 42)', async () => {
    const { service, deps } = createDeps({
      getLeadSessionRow: vi.fn(async () => remoteLeadRow),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'xd', name: 'XD Gateway', models: ['gpt-5.5'] }],
        pi: [{ id: 'xd', name: 'XD Gateway', models: ['claude-sonnet-4-6'] }],
      })),
    });
    const result = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      agent: 'pi',
      label: 'pi-dev',
    });
    expect(result).toMatchObject({ ok: true });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'pi',
        remoteHostId: 'remote-host-1',
        workingDir: '/srv/repo',
        orcaRole: 'worker',
      }),
    );
  });
});

  it('rejects chat-bridged providers resolved through the default route (no explicit providerId)', async () => {
    const { service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'codex' as const,
        workspaceKind: 'project' as const,
        workingDir: '/srv/repo',
        model: 'gpt-5.5',
        effort: 'medium',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'deepseek',
        remoteHostId: 'remote-host-1',
      })),
      getAvailableModels: vi.fn(() => [
        { id: 'deepseek-v4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true },
      ]),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'deepseek', name: 'DeepSeek', models: ['deepseek-v4'], localOnlyForSsh: true }],
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
        model: 'deepseek-v4',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: expect.stringContaining('not available for SSH remote workers'),
    });
  });

  it('rejects chat-bridged providers resolved for an inherited (lead) model with no explicit worker model/provider (R24 P2)', async () => {
    const { service } = createDeps({
      getLeadSessionRow: vi.fn(async () => ({
        id: 'lead-1',
        agentKind: 'codex' as const,
        workspaceKind: 'project' as const,
        workingDir: '/srv/repo',
        model: 'deepseek-v4',
        effort: 'medium',
        permissionMode: 'default',
        fastMode: false,
        providerId: 'deepseek',
        remoteHostId: 'remote-host-1',
      })),
      getAvailableModels: vi.fn(() => [
        { id: 'deepseek-v4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsFastMode: true },
      ]),
      getProviderRoutingContext: vi.fn(async () => providerRoutingContext({
        'claude-code': [],
        codex: [{ id: 'deepseek', name: 'DeepSeek', models: ['deepseek-v4'], localOnlyForSsh: true }],
      })),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: expect.stringContaining('not available for SSH remote workers'),
    });
  });

describe('local Worker worktree ownership', () => {
  const request = {leadSessionId: 'lead-1', role: 'developer', label: 'worker', agent: 'codex' as const,
    worktree: {sourceBranch: 'feature'}};
  it('resolves an omitted source and returns the actual subproject cwd separately from the owned checkout', async () => {
    const {deps, service} = createDeps({
      createWorkerWorktree: vi.fn(async () => '/repo/.cindy-worktrees/worker/apps/web'),
      discardWorkerWorktree: vi.fn(async () => {}),
      resolveWorkerWorktreeSource: vi.fn(async () => 'detached-commit'),
    });
    await expect(service.createWorker({...request, worktree: {}})).resolves.toMatchObject({
      ok: true, workingDir: '/repo/.cindy-worktrees/worker/apps/web',
      worktree: {path: '/repo/.cindy-worktrees/worker', branch: 'cindy/worker'},
    });
    expect(deps.createWorkerWorktree).toHaveBeenCalledWith(WORKER_SESSION_ID, 'C:\\repo', 'detached-commit');
    expect(deps.getWorkerWorktree).toHaveBeenCalledWith(WORKER_SESSION_ID);
  });

  it.each(['SSH', 'execution-device', 'dialogue', 'malformed'])('rejects %s worktree creation without probing or reserving', async kind => {
    const {deps, service} = createDeps({createWorkerWorktree: vi.fn(), discardWorkerWorktree: vi.fn()});
    const lead = await deps.getLeadSessionRow('lead-1');
    vi.mocked(deps.getLeadSessionRow).mockResolvedValue({...lead!,
      ...(kind === 'SSH' ? {remoteHostId: 'ssh-host'} : {}),
      ...(kind === 'dialogue' ? {workspaceKind: 'dialogue' as const} : {}),
    });
    const result = await service.createWorker({...request,
      ...(kind === 'execution-device' ? {executionDeviceId: 'other'} : {}),
      ...(kind === 'malformed' ? {worktree: null as never} : {}),
    });
    expect(result).toMatchObject({ok: false, errorCode: 'INVALID_PARAMS'});
    expect(deps.resolveWorkerWorktreeSource).not.toHaveBeenCalled();
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.createWorkerWorktree).not.toHaveBeenCalled();
  });

  it.each(['Repository has no commits', ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing])('rejects an unavailable Git target before reservation: %s', async message => {
    const {deps, service} = createDeps({createWorkerWorktree: vi.fn(), discardWorkerWorktree: vi.fn(),
      resolveWorkerWorktreeSource: vi.fn(async () => {throw new Error(message);}),
    });
    await expect(service.createWorker({...request, worktree: {}})).resolves.toMatchObject({ok: false, errorCode: 'INVALID_PARAMS', message});
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.createWorkerWorktree).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it.each([false, true])('revalidates a missing-subproject fallback before bootstrap (root allowed=%s)', async allowed => {
    const selected = path.resolve('repo/apps/web');
    const checkoutRoot = path.resolve('repo/.cindy-worktrees/worker');
    const {deps, service} = createDeps({
      createWorkerWorktree: vi.fn(async () => checkoutRoot),
      discardWorkerWorktree: vi.fn(async () => {}),
      resolveWorkerWorkingDir: vi.fn(async directory => {
        if (directory === checkoutRoot && !allowed) throw new Error('Collaboration disabled');
        return directory;
      }),
    });
    const result = await service.createWorker({...request, workingDir: selected});
    expect(deps.resolveWorkerWorkingDir).toHaveBeenNthCalledWith(2, checkoutRoot, expect.objectContaining({id: 'lead-1'}));
    if (allowed) {
      expect(result).toMatchObject({ok: true, workingDir: checkoutRoot});
      expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({workingDir: checkoutRoot}));
      expect(deps.discardWorkerWorktree).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ok: false, errorCode: 'INVALID_PARAMS',
        message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable});
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
      expect(deps.addOrUpdateWorker).not.toHaveBeenCalled();
      expect(deps.discardWorkerWorktree).toHaveBeenCalledWith(WORKER_SESSION_ID);
    }
    expect(deps.releaseWorkerCreationReservation).toHaveBeenCalledWith('worker-1');
  });

  it('allows a dialogue Lead to explicitly target another local Git project', async () => {
    const {deps, service} = createDeps({createWorkerWorktree: vi.fn(async () => '/new/checkout'), discardWorkerWorktree: vi.fn()});
    const lead = await deps.getLeadSessionRow('lead-1');
    vi.mocked(deps.getLeadSessionRow).mockResolvedValue({...lead!, workspaceKind: 'dialogue'});
    const selected = path.resolve('other-project');
    await expect(service.createWorker({...request, workingDir: selected})).resolves.toMatchObject({ok: true, workingDir: '/new/checkout'});
    expect(deps.resolveWorkerWorktreeSource).toHaveBeenCalledWith(selected, 'feature', 'C:\\repo');
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({workspaceKind: 'project', workingDir: '/new/checkout'}));
  });

  it('returns the recorded directory without claiming ownership when no worktree was requested', async () => {
    const {deps, service} = createDeps();
    const result = await service.createWorker({...request, worktree: undefined});
    expect(result).toMatchObject({ok: true, workingDir: 'C:\\repo'});
    expect(result).not.toHaveProperty('worktree');
    expect(deps.resolveWorkerWorktreeSource).not.toHaveBeenCalled();
    expect(deps.getWorkerWorktree).not.toHaveBeenCalled();
  });

  it('binds the newly created checkout to the Worker session and leaves success asynchronous', async () => {
    const {deps, service} = createDeps({
      createWorkerWorktree: vi.fn(async () => '/repo/.cindy-worktrees/worker'),
      discardWorkerWorktree: vi.fn(async () => {}),
    });
    await expect(service.createWorker(request)).resolves.toMatchObject({ok: true, workerSessionId: WORKER_SESSION_ID});
    expect(deps.createWorkerWorktree).toHaveBeenCalledWith(WORKER_SESSION_ID, 'C:\\repo', 'feature');
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({id: WORKER_SESSION_ID, workingDir: '/repo/.cindy-worktrees/worker'}));
    expect(deps.discardWorkerWorktree).not.toHaveBeenCalled();
  });
  it.each(['create', 'ownership', 'bootstrap', 'renewal', 'persist', 'postcheck'])('compensates a %s failure before releasing the reservation', async phase => {
    let finishCheckout!: () => void;
    const checkout = new Promise<void>(resolve => {finishCheckout = resolve;});
    let compensationStarted!: () => void;
    const entered = new Promise<void>(resolve => {compensationStarted = resolve;});
    const removed: string[] = [];
    const {deps, service} = createDeps({
      createWorkerWorktree: vi.fn(async () => {if (phase === 'create') throw new Error('Git failed'); return '/repo/.cindy-worktrees/worker';}),
      discardWorkerWorktree: vi.fn(async id => {compensationStarted(); await checkout; removed.push(id);}),
      ...(phase === 'ownership' ? {getWorkerWorktree: vi.fn(() => undefined)} : {}),
      ...(phase === 'bootstrap' ? {bootstrapSession: vi.fn(async () => {throw new Error('start failed');})} : {}),
      ...(phase === 'renewal' ? {renewWorkerCreationReservation: vi.fn(async () => false)} : {}),
      ...(phase === 'persist' ? {addOrUpdateWorker: vi.fn(async () => {throw new Error('write failed');})} : {}),
      ...(phase === 'postcheck' ? {markOrcaRoleIfNeeded: vi.fn(async () => {throw new Error('mark failed');})} : {}),
    });
    const result = service.createWorker(request);
    await entered;
    expect(removed).toEqual([]);
    expect(deps.releaseWorkerCreationReservation).not.toHaveBeenCalled();
    finishCheckout();
    await expect(result).resolves.toMatchObject({ok: false});
    expect(removed).toEqual([WORKER_SESSION_ID]);
    expect(deps.releaseWorkerCreationReservation).toHaveBeenCalledWith('worker-1');
    if (phase === 'create' || phase === 'ownership') expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });
  it('never claims or discards an inherited checkout, even when bootstrap fails', async () => {
    const {deps, service} = createDeps({
      createWorkerWorktree: vi.fn(), discardWorkerWorktree: vi.fn(),
      bootstrapSession: vi.fn(async () => {throw new Error('start failed');}),
    });
    await expect(service.createWorker({...request, worktree: undefined})).resolves.toMatchObject({ok: false});
    expect(deps.createWorkerWorktree).not.toHaveBeenCalled();
    expect(deps.discardWorkerWorktree).not.toHaveBeenCalled();
  });
  it('rejects a new worktree on an execution device before reservation', async () => {
    const {deps, service} = createDeps({createWorkerWorktree: vi.fn(), discardWorkerWorktree: vi.fn()});
    await expect(service.createWorker({...request, executionDeviceId: 'other'})).resolves.toMatchObject({ok: false, errorCode: 'INVALID_PARAMS'});
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
  });
});

describe('Worker tool defaults follow the submitted panel route atomically', () => {
  const request = { leadSessionId: 'lead-1', role: 'developer', label: 'worker', useCreationPrefs: true };
  const saved = { agent: 'codex' as const, model: 'gpt-5.4', effort: 'high', fast: true,
    providerId: 'xd', agentDeviceId: null };
  it.each([
    { label: 'another-worker', errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
      limit: { workerHardLimit: 1, occupiedSlots: 1, remainingSlots: 0 } },
    { label: ' WORKER ', errorCode: 'DUPLICATE_LABEL' },
  ])('rejects $errorCode before reading a saved route or catalog', async ({ label, errorCode, limit }) => {
    const getCreationSelection = vi.fn(() => ({ ...saved, providerId: 'disconnected' }));
    const { service, deps } = createDeps({
      getCreationSelection,
      listWorkersByLead: vi.fn(async () => [{ id: 'worker-existing', label: 'worker', status: 'idle' as const }]),
      readCollaborationSettings: vi.fn(() => ({ workerSoftLimit: 1, workerHardLimit: 1 })),
    });
    const result = await service.createWorker({ ...request, label });
    expect(result).toMatchObject({ ok: false, errorCode });
    if (limit) expect(result).toHaveProperty('limit', limit);
    else expect(result).not.toHaveProperty('limit');
    expect(getCreationSelection).not.toHaveBeenCalled();
    expect(deps.getProviderRoutingContext).not.toHaveBeenCalled();
    expect(deps.getAvailableModels).not.toHaveBeenCalled();
    expect(deps.getLeadSessionRow).not.toHaveBeenCalled();
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });
  it('checks existing creation authority before reading a remembered remote catalog', async () => {
    const getCreationSelection = vi.fn(() => ({ ...saved, agentDeviceId: 'another-computer' }));
    const assertCurrent = vi.fn(async () => { throw new Error('permission revoked'); });
    const { service, deps } = createDeps({ getCreationSelection });
    await expect(service.createWorker({ ...request, label: ' WORKER ' }, assertCurrent)).rejects.toThrow('permission revoked');
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(getCreationSelection).not.toHaveBeenCalled();
    expect(deps.getProviderRoutingContext).not.toHaveBeenCalled();
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
  });
  it('restores a submitted model without reasoning effort instead of treating empty effort as no selection', async () => {
    const { service } = createDeps({ getCreationSelection: () => ({ ...saved, model: 'no-effort', effort: '', fast: false }),
      getAvailableModels: () => [{ id: 'no-effort', efforts: [], defaultEffort: null }],
      getProviderRoutingContext: async () => providerRoutingContext({ codex: [{ id: 'xd', name: 'Gateway', models: ['no-effort'],
        effortMetaByModel: { 'no-effort': { efforts: [], defaultEffort: null } } }] }),
    });
    expect(await service.createWorker(request)).toMatchObject({ ok: true, defaults: { source: 'memory' }, resolved: { model: 'no-effort', effort: null } });
  });
  it.each([{}, { agent: 'codex' as const }, { model: 'gpt-5.4' }])('restores the entire route for %j', async explicit => {
    const { service, deps } = createDeps({
      getCreationSelection: () => saved,
      readCollaborationSettings: () => ({ workerSoftLimit: 3, workerHardLimit: 5,
        remoteWorkerModel: { agent: 'pi', model: 'remote-only', effort: 'low' } }),
    });
    const result = await service.createWorker({ ...request, ...explicit });
    expect(result).toMatchObject({ ok: true, defaults: { source: 'memory' }, resolved: {
      agent: 'codex', model: 'gpt-5.4', providerId: 'xd', agentDeviceId: null, effort: 'high', fastMode: true,
    } });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-5.4', effort: 'high', fastMode: true }));
  });
  it.each([{ model: 'gpt-5.5' }, { agent: 'claude-code' as const }, { agent: 'codex' as const, agentDeviceId: null },
    { agent: 'codex' as const, providerId: 'xd' }])('keeps original policy for explicit changes %j', async explicit => {
    const { service } = createDeps({ getCreationSelection: () => saved });
    const result = await service.createWorker({ ...request, ...explicit });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.defaults?.source).not.toBe('memory');
      expect(result.resolved.model).not.toBe(saved.model);
    }
  });
  it('requires an agent without a submitted selection and leaves all side effects untouched', async () => {
    const { service, deps } = createDeps();
    expect(await service.createWorker(request)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS', message: expect.stringContaining('Specify agent') });
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });
  it.each([{}, { agent: 'codex' as const }, { model: 'gpt-5.5' }])('drops every saved field on an unavailable provider %j', async explicit => {
    const { service, deps } = createDeps({ getCreationSelection: () => ({ ...saved, providerId: 'disconnected' }) });
    const result = await service.createWorker({ ...request, ...explicit });
    if (!('agent' in explicit) && !('model' in explicit)) {
      expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS', message: expect.stringContaining('Specify agent and retry') });
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ ok: true, defaults: { source: 'original-policy' }, resolved: { model: 'gpt-5.5', fastMode: false } });
      if ('agent' in explicit && result.ok) expect(result.defaults?.fallbackReason).toContain('provider is disconnected');
    }
  });
  it.each(['[REMOTE_AGENT_SHARE_PAUSED] secret-endpoint', 'offline secret-endpoint'])('returns a safe reason and never switches a failed saved device silently: %s', async error => {
    const { service, deps } = createDeps({ getCreationSelection: () => ({ ...saved, agentDeviceId: 'share:fake' }),
      getProviderRoutingContext: vi.fn(async () => { throw new Error(error); }) });
    const result = await service.createWorker(request);
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    if (!result.ok) { expect(result.message).toContain('shared provider'); expect(result.message).not.toContain('secret-endpoint'); }
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
  });
  it('explains why a saved computer can no longer supply the Worker model', async () => {
    const { service, deps } = createDeps({
      getCreationSelection: () => ({ ...saved, agentDeviceId: 'model-computer' }),
      getProviderRoutingContext: vi.fn(async () => { throw new Error('access revoked by target device'); }),
    });
    expect(await service.createWorker(request)).toMatchObject({
      ok: false, errorCode: 'INVALID_PARAMS', message: expect.stringContaining('revoked access from the task computer'),
    });
    expect(deps.reserveWorkerCreation).not.toHaveBeenCalled();
  });
  it('uses the saved agent to disambiguate a model, but refuses ambiguity after rejecting the route', async () => {
    const { service, deps } = createDeps({ getCreationSelection: () => ({ ...saved, agent: 'pi', model: 'auto', fast: false }),
      getAvailableModels: () => [{ id: 'auto', efforts: ['high'] }],
      getProviderRoutingContext: async () => providerRoutingContext({ codex: [{ id: 'xd', name: 'Gateway', models: ['auto'] }],
        pi: [{ id: 'xd', name: 'Gateway', models: ['auto'] }] }),
    });
    expect(await service.createWorker({ ...request, model: 'auto' })).toMatchObject({ ok: true, resolved: { agent: 'pi' } });
    deps.getCreationSelection = () => ({ ...saved, agent: 'pi', model: 'auto', providerId: 'missing' });
    expect(await service.createWorker({ ...request, label: 'retry', model: 'auto' })).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS', message: expect.stringContaining('multiple agents') });
  });
  it('does not apply panel memory to SSH, execution devices or manual creation', async () => {
    for (const kind of ['ssh', 'execution', 'manual']) {
      const getCreationSelection = vi.fn(() => saved);
      const { service, deps } = createDeps({ getCreationSelection });
      if (kind === 'ssh') vi.mocked(deps.getLeadSessionRow).mockResolvedValue({ ...(await deps.getLeadSessionRow('lead-1'))!, remoteHostId: 'ssh' });
      await service.createWorker({ ...request, agent: 'codex', ...(kind === 'execution' ? { executionDeviceId: 'device' } : {}), useCreationPrefs: kind !== 'manual' });
      expect(getCreationSelection).not.toHaveBeenCalled();
    }
  });
});

describe('Worker hidden inheritance and workspace placement', () => {
  it('propagates hiddenAt from a hidden Lead to both local and remote-execution proxy Workers', async () => {
    let seq = 0;
    const { service, deps } = createDeps({
      getActiveTeamByLead: vi.fn(async (leadSessionId) => ({ id: 'team-1', leadSessionId })),
      createId: vi.fn(() => `worker-${++seq}`),
      getLeadSessionRow: vi.fn(async () => buildOrcaLeadSessionSnapshot({
        id: 'lead-hidden',
        agentKind: 'codex',
        workspaceKind: 'dialogue',
        workingDir: '/dialogues/lead-hidden',
        hiddenAt: 1700000000000,
        model: 'gpt-5.5',
        effort: 'high',
        permissionMode: 'auto',
      })),
      resolveWorkerWorkingDir: vi.fn(async (dir) => dir),
      openRemoteWorker: vi.fn(async (input) => ({
        ok: true as const,
        proxySessionId: 'proxy-hidden',
        remoteSessionId: 'remote-hidden',
        proxySession: {
          title: input.title,
          agentKind: 'codex',
          model: 'gpt-5.5',
          effort: 'high',
          permissionMode: input.permissionMode,
          fastMode: false,
        },
        agent: 'codex' as const,
        model: 'gpt-5.5',
        workingDir: '/remote/work',
      })),
      recordRemoteWorker: vi.fn(async () => undefined),
      discardRemoteWorker: vi.fn(async () => undefined),
    });

    const localResult = await service.createWorker({
      leadSessionId: 'lead-hidden',
      role: 'developer',
      label: 'eval-run-1',
      agent: 'codex',
      workingDir: '/dialogues/lead-hidden/eval-runs/59514941-05d1-41bc-aba4-421148d5525f',
    });
    expect(localResult).toMatchObject({ ok: true, hidden: true });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKind: 'dialogue',
      workingDir: '/dialogues/lead-hidden/eval-runs/59514941-05d1-41bc-aba4-421148d5525f',
      hiddenAt: expect.any(Number),
    }));

    const remoteResult = await service.createWorker({
      leadSessionId: 'lead-hidden',
      role: 'developer',
      label: 'eval-remote-1',
      agent: 'codex',
      executionDeviceId: 'mac-mini',
    });
    expect(remoteResult).toMatchObject({ ok: true, hidden: true });
    expect(deps.openRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
      hidden: true,
    }));
    expect(deps.recordRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
      proxySession: expect.objectContaining({ hiddenAt: expect.any(Number) }),
    }));
  });

  it('normalizes Windows casing, long-path prefixes, UNC paths, and bounded canonicalization during containment checks', async () => {
    let seq = 0;
    const resolvedDirs = new Map<string, string>([
      ['/req/win-case', '\\\\?\\c:\\users\\alice\\lead\\eval-runs\\uuid-1'],
      ['/req/unc-child', '\\\\?\\UNC\\server\\share\\repo\\packages\\app'],
      ['/req/posix-same-tail', '/server/share/repo/packages/app'],
      ['/req/symlink-child', '/private/var/dialogues/lead-symlink/eval-runs/uuid-2'],
    ]);
    const canonicalizeDirectory = vi.fn(async (dir: string) => (
      dir === '/var/dialogues/lead-symlink' ? '/private/var/dialogues/lead-symlink' : dir
    ));
    const { service, deps } = createDeps({
      getActiveTeamByLead: vi.fn(async (leadSessionId) => ({ id: 'team-1', leadSessionId })),
      createId: vi.fn(() => `worker-${++seq}`),
      resolveWorkerWorkingDir: vi.fn(async (dir) => resolvedDirs.get(dir) ?? dir),
      canonicalizeDirectory,
    });

    vi.mocked(deps.getLeadSessionRow).mockResolvedValue(buildOrcaLeadSessionSnapshot({
      id: 'lead-win-dialogue',
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: 'C:\\Users\\Alice\\Lead',
      model: 'gpt-5.5',
      effort: 'high',
      permissionMode: 'auto',
    }));

    const winCaseRes = await service.createWorker({
      leadSessionId: 'lead-win-dialogue',
      role: 'developer',
      label: 'win-case',
      agent: 'codex',
      workingDir: '/req/win-case',
    });
    expect(winCaseRes.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceKind: 'dialogue',
    }));

    vi.mocked(deps.getLeadSessionRow).mockResolvedValue(buildOrcaLeadSessionSnapshot({
      id: 'lead-unc-project',
      agentKind: 'codex',
      workspaceKind: 'project',
      workingDir: '\\\\Server\\Share\\Repo',
      projectDir: '\\\\Server\\Share\\Repo',
      model: 'gpt-5.5',
      effort: 'high',
      permissionMode: 'auto',
    }));

    const uncChildRes = await service.createWorker({
      leadSessionId: 'lead-unc-project',
      role: 'developer',
      label: 'unc-child',
      agent: 'codex',
      workingDir: '/req/unc-child',
    });
    expect(uncChildRes.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceKind: 'project',
      projectDir: '\\\\Server\\Share\\Repo',
    }));

    const posixSameTailRes = await service.createWorker({
      leadSessionId: 'lead-unc-project',
      role: 'developer',
      label: 'posix-same-tail',
      agent: 'codex',
      workingDir: '/req/posix-same-tail',
    });
    expect(posixSameTailRes.ok).toBe(true);
    expect(vi.mocked(deps.bootstrapSession).mock.lastCall?.[0]).not.toHaveProperty('projectDir');

    vi.mocked(deps.getLeadSessionRow).mockResolvedValue(buildOrcaLeadSessionSnapshot({
      id: 'lead-symlink',
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '/var/dialogues/lead-symlink',
      model: 'gpt-5.5',
      effort: 'high',
      permissionMode: 'auto',
    }));

    canonicalizeDirectory.mockClear();
    const symlinkRes = await service.createWorker({
      leadSessionId: 'lead-symlink',
      role: 'developer',
      label: 'symlink-child',
      agent: 'codex',
      workingDir: '/req/symlink-child',
    });
    expect(symlinkRes.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceKind: 'dialogue',
    }));
    expect(canonicalizeDirectory).toHaveBeenCalledTimes(1);
    expect(canonicalizeDirectory).toHaveBeenCalledWith('/var/dialogues/lead-symlink');
  });

  it('keeps dialogue kind only for directories inside a dialogue Lead workspace and inherits projectDir inside a project Lead', async () => {
    let seq = 0;
    const { service, deps } = createDeps({
      getActiveTeamByLead: vi.fn(async (leadSessionId) => ({ id: 'team-1', leadSessionId })),
      createId: vi.fn(() => `worker-${++seq}`),
      resolveWorkerWorkingDir: vi.fn(async (dir) => dir),
    });

    vi.mocked(deps.getLeadSessionRow).mockResolvedValue(buildOrcaLeadSessionSnapshot({
      id: 'lead-dialogue',
      agentKind: 'codex',
      workspaceKind: 'dialogue',
      workingDir: '/dialogues/lead-dialogue',
      hiddenAt: null,
      model: 'gpt-5.5',
      effort: 'high',
      permissionMode: 'auto',
    }));

    const nestedRes = await service.createWorker({
      leadSessionId: 'lead-dialogue',
      role: 'developer',
      label: 'nested',
      agent: 'codex',
      workingDir: '/dialogues/lead-dialogue/eval-runs/uuid-1',
    });
    expect(nestedRes.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceKind: 'dialogue',
      workingDir: '/dialogues/lead-dialogue/eval-runs/uuid-1',
    }));
    expect(vi.mocked(deps.bootstrapSession).mock.lastCall?.[0]).not.toHaveProperty('hiddenAt');

    const siblingRes = await service.createWorker({
      leadSessionId: 'lead-dialogue',
      role: 'developer',
      label: 'sibling-prefix',
      agent: 'codex',
      workingDir: '/dialogues/lead-dialogue-other/repo',
    });
    expect(siblingRes.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceKind: 'project',
      workingDir: '/dialogues/lead-dialogue-other/repo',
    }));

    const traversalRes = await service.createWorker({
      leadSessionId: 'lead-dialogue',
      role: 'developer',
      label: 'traversal-outside',
      agent: 'codex',
      workingDir: '/dialogues/lead-dialogue/../outside-repo',
    });
    expect(traversalRes.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceKind: 'project',
      workingDir: '/dialogues/lead-dialogue/../outside-repo',
    }));

    vi.mocked(deps.getLeadSessionRow).mockResolvedValue(buildOrcaLeadSessionSnapshot({
      id: 'lead-project',
      agentKind: 'codex',
      workspaceKind: 'project',
      workingDir: '/repos/main/packages/app',
      projectDir: '/repos/main',
      model: 'gpt-5.5',
      effort: 'high',
      permissionMode: 'auto',
    }));

    const subpackageRes = await service.createWorker({
      leadSessionId: 'lead-project',
      role: 'developer',
      label: 'subpackage',
      agent: 'codex',
      workingDir: '/repos/main/packages/shared',
    });
    expect(subpackageRes.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceKind: 'project',
      workingDir: '/repos/main/packages/shared',
      projectDir: '/repos/main',
    }));

    const otherRepoRes = await service.createWorker({
      leadSessionId: 'lead-project',
      role: 'developer',
      label: 'other-repo',
      agent: 'codex',
      workingDir: '/repos/other',
    });
    expect(otherRepoRes.ok).toBe(true);
    expect(deps.bootstrapSession).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceKind: 'project',
      workingDir: '/repos/other',
    }));
    expect(vi.mocked(deps.bootstrapSession).mock.lastCall?.[0]).not.toHaveProperty('projectDir');
  });

  describe('ACP Lead automatic inheritance in create_worker / create_workers', () => {
    const LOCAL_PROVIDER = 'acp-plugin:_ns__local__alpha:main';
    const MARKET_PROVIDER = 'acp-plugin:_root__alpha:main';

    const makeAlphaView = (overrides: Partial<PluginEngineView> = {}): PluginEngineView => ({
      key: '_ns__local__alpha:main',
      providerId: LOCAL_PROVIDER,
      ghostId: '_ns__local__alpha',
      harnessId: 'main',
      name: 'Alpha',
      availability: { state: 'available', version: '1.0.0' },
      models: [
        { id: 'alpha-pro', displayName: 'Alpha Pro', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { id: 'alpha-lite', displayName: 'Alpha Lite', efforts: ['low'] },
      ],
      permissionModes: [
        { id: 'default', displayName: 'Default' },
        { id: 'bypassPermissions', displayName: 'Allow all' },
      ],
      defaultPermissionMode: 'default',
      ...overrides,
    });

    const acpLeadSnapshot = (overrides: Partial<Parameters<typeof buildOrcaLeadSessionSnapshot>[0]> = {}) =>
      buildOrcaLeadSessionSnapshot({
        id: 'lead-1',
        agentKind: 'acp',
        workspaceKind: 'project',
        workingDir: '/repo',
        model: 'alpha-pro',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        providerId: LOCAL_PROVIDER,
        remoteHostId: null,
        ...overrides,
      });

    it('inherits local Lead ACP engine, model, and compatible effort before remembered UI selection', async () => {
      const view = makeAlphaView();
      const { deps, service } = createDeps({
        getCreationSelection: vi.fn(() => ({
          agent: 'codex' as const,
          model: 'gpt-5.4',
          providerId: 'openai',
          agentDeviceId: null,
          effort: 'medium' as const,
          fast: false,
        })),
        readLocalPluginEngines: vi.fn(async () => [view]),
        admitPluginEngineWorker: async (target) => admitPluginEngineSwitchTarget(target, [view]),
        getLeadSessionRow: vi.fn(async () => acpLeadSnapshot()),
      });

      const omitted = await service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'local-acp-1',
        useCreationPrefs: true,
      });
      expect(omitted).toMatchObject({
        ok: true,
        resolved: { agent: 'acp', providerId: LOCAL_PROVIDER, model: 'alpha-pro', effort: 'high' },
      });

      const localExplicit = await service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'local-acp-2',
        agentDeviceId: null,
        useCreationPrefs: true,
      });
      expect(localExplicit).toMatchObject({
        ok: true,
        resolved: { agent: 'acp', providerId: LOCAL_PROVIDER, model: 'alpha-pro', effort: 'high' },
      });
      expect(deps.getCreationSelection).not.toHaveBeenCalled();
    });

    it('falls back to default model on local ACP engine when lead model is absent, and falls back to remembered when default is disallowed or engine unavailable', async () => {
      const viewWithDefault = makeAlphaView({
        models: [{ id: 'alpha-lite', displayName: 'Alpha Lite', efforts: ['low'] }],
      });
      const { service: svcDefault } = createDeps({
        readLocalPluginEngines: vi.fn(async () => [viewWithDefault]),
        admitPluginEngineWorker: async (target) => admitPluginEngineSwitchTarget(target, [viewWithDefault]),
        getLeadSessionRow: vi.fn(async () => acpLeadSnapshot({ model: 'alpha-removed', effort: 'high' })),
      });
      await expect(svcDefault.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'acp-default-model',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        resolved: { agent: 'acp', providerId: LOCAL_PROVIDER, model: 'default', effort: null },
      });

      const remembered = {
        agent: 'codex' as const,
        model: 'gpt-5.5',
        providerId: 'xd',
        agentDeviceId: null,
        effort: 'medium' as const,
        fast: false,
      };
      const unavailableView = makeAlphaView({ availability: { state: 'unavailable' } });
      const { service: svcFallback } = createDeps({
        getCreationSelection: vi.fn(() => remembered),
        readLocalPluginEngines: vi.fn(async () => [unavailableView]),
        admitPluginEngineWorker: async (target) => admitPluginEngineSwitchTarget(target, [unavailableView]),
        getLeadSessionRow: vi.fn(async () => acpLeadSnapshot()),
      });
      await expect(svcFallback.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'fallback-remembered',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        defaults: { source: 'memory' },
        resolved: { agent: 'codex', model: 'gpt-5.5', providerId: 'xd' },
      });
    });

    it('resolves model-only local request to ACP when offered by Lead engine and falls back to built-in inference otherwise', async () => {
      const view = makeAlphaView();
      const { service } = createDeps({
        getCreationSelection: vi.fn(() => ({
          agent: 'codex' as const,
          model: 'gpt-5.4',
          providerId: 'openai',
          agentDeviceId: null,
          effort: 'medium' as const,
          fast: false,
        })),
        readLocalPluginEngines: vi.fn(async () => [view]),
        admitPluginEngineWorker: async (target) => admitPluginEngineSwitchTarget(target, [view]),
        getLeadSessionRow: vi.fn(async () => acpLeadSnapshot()),
      });

      await expect(service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'acp-by-model',
        model: 'alpha-lite',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        resolved: { agent: 'acp', providerId: LOCAL_PROVIDER, model: 'alpha-lite' },
      });

      await expect(service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'builtin-by-model',
        model: 'claude-sonnet-4-6',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        resolved: { agent: 'claude-code', model: 'claude-sonnet-4-6' },
      });

      await expect(service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'acp-bad-effort',
        model: 'alpha-lite',
        effort: 'high',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
      });

      const hostRoutedProvider = 'acp-plugin:_ns__local__alpha:main@xai';
      const hostRoutedView = makeAlphaView({
        models: [],
        hostModelRouting: { protocols: ['openai-responses'] },
      });
      const { service: hostRoutedService } = createDeps({
        getCreationSelection: vi.fn(() => ({
          agent: 'codex' as const,
          model: 'gpt-5.5',
          providerId: 'xd',
          agentDeviceId: null,
          effort: 'medium' as const,
          fast: false,
        })),
        readLocalPluginEngines: vi.fn(async () => [hostRoutedView]),
        readLocalPluginHostCatalog: vi.fn(async () => ({
          providers: [{
            id: 'xai',
            name: 'xAI',
            connected: true,
            source: 'builtin' as const,
            auth: { method: 'oauth' as const, native: 'xai' as const },
            agents: ['codex' as const],
            routing: {
              codex: {
                upstream: 'https://api.x.ai/v1',
                wireProtocol: 'openai-responses' as const,
                authStrategy: 'oauth-passthrough' as const,
              },
            },
            models: {
              codex: [
                { id: 'grok-3', name: 'Grok 3', status: 'active' as const, mode: 'chat' as const, contextWindow: 128000, defaultEnabled: true, efforts: ['low' as const, 'high' as const], defaultEffort: 'high' as const },
                { id: 'grok-4', name: 'Grok 4', status: 'active' as const, mode: 'chat' as const, contextWindow: 128000, defaultEnabled: true, efforts: ['low' as const, 'high' as const], defaultEffort: 'high' as const },
              ],
            },
          }],
        })),
        admitPluginEngineWorker: vi.fn(async (target) => ({
          model: target.model,
          effort: typeof target.effort === 'string' ? target.effort : '',
          fastMode: false,
          permissionMode: 'default',
        })),
        getLeadSessionRow: vi.fn(async () => acpLeadSnapshot({ providerId: hostRoutedProvider, model: 'grok-3' })),
      });
      await expect(hostRoutedService.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'host-routed-alt-model',
        model: 'grok-4',
        effort: 'high',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        resolved: { agent: 'acp', providerId: hostRoutedProvider, model: 'grok-4', effort: 'high' },
      });
      await expect(hostRoutedService.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'host-routed-bad-effort',
        model: 'grok-4',
        effort: 'max',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
      });
      await expect(hostRoutedService.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'host-routed-builtin-model',
        model: 'claude-sonnet-4-6',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        resolved: { agent: 'claude-code', model: 'claude-sonnet-4-6' },
      });
    });

    it('inherits same ACP engine on remote executionDeviceId before remoteWorkerModel and falls back cleanly otherwise', async () => {
      const openRemoteWorker = vi.fn(async (input: Parameters<NonNullable<OrcaWorkerCreationDeps['openRemoteWorker']>>[0]) => ({
        ok: true as const,
        proxySessionId: `proxy-${input.label}`,
        proxySession: {
          title: input.title,
          agentKind: (input.agent === 'claude-code' ? 'cc' : input.agent) as 'cc' | 'codex' | 'pi' | 'acp',
          model: input.model ?? 'fallback',
          effort: input.effort ?? null,
          permissionMode: input.permissionMode,
          fastMode: false,
          providerId: input.providerId ?? null,
        },
        remoteSessionId: `remote-${input.label}`,
        agent: input.agent,
        model: input.model ?? 'fallback',
        providerId: input.providerId ?? null,
        workingDir: '/remote/repo',
      }));
      let remoteSupport: Awaited<ReturnType<NonNullable<OrcaWorkerCreationDeps['readRemotePluginEngineSupport']>>> = {
        supportsPluginEngines: true,
        pluginEngines: [{
          providerId: MARKET_PROVIDER,
          available: true,
          models: [
            { id: 'default' },
            { id: 'alpha-pro', efforts: ['low', 'high'] },
          ],
        }],
      };
      const { service } = createDeps({
        readCollaborationSettings: () => ({
          workerSoftLimit: 3,
          workerHardLimit: 5,
          remoteWorkerModel: { agent: 'codex', model: 'gpt-5.4', effort: 'medium' },
        }),
        readRemotePluginEngineSupport: vi.fn(async () => remoteSupport),
        openRemoteWorker,
        recordRemoteWorker: vi.fn(async () => undefined),
        discardRemoteWorker: vi.fn(async () => undefined),
        getLeadSessionRow: vi.fn(async () => acpLeadSnapshot()),
      });

      await expect(service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'remote-acp-exact',
        executionDeviceId: 'studio',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        executionDeviceId: 'studio',
        resolved: { agent: 'acp', providerId: MARKET_PROVIDER, model: 'alpha-pro', effort: 'high' },
      });

      remoteSupport = {
        supportsPluginEngines: true,
        pluginEngines: [{
          providerId: MARKET_PROVIDER,
          available: true,
          models: [{ id: 'default' }, { id: 'alpha-other' }],
        }],
      };
      await expect(service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'remote-acp-default-model',
        executionDeviceId: 'studio',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        resolved: { agent: 'acp', providerId: MARKET_PROVIDER, model: 'default', effort: null },
      });

      remoteSupport = { supportsPluginEngines: false, pluginEngines: [] };
      await expect(service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'remote-fallback-default',
        executionDeviceId: 'studio',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        defaults: { source: 'remote-default' },
        resolved: { agent: 'codex', model: 'gpt-5.4', effort: 'medium' },
      });

      remoteSupport = {
        supportsPluginEngines: true,
        pluginEngines: [{
          providerId: MARKET_PROVIDER,
          available: true,
          models: [{ id: 'default' }, { id: 'alpha-pro', efforts: ['high'] }],
        }],
      };
      await expect(service.createWorker({
        leadSessionId: 'lead-1',
        role: 'developer',
        label: 'remote-explicit-override',
        executionDeviceId: 'studio',
        agent: 'codex',
        model: 'gpt-5.4',
        useCreationPrefs: true,
      })).resolves.toMatchObject({
        ok: true,
        resolved: { agent: 'codex', model: 'gpt-5.4' },
      });
    });
  });
});
