import { describe, expect, it, vi } from 'vitest';
import { recoverCloudModelBeforeStart, type CloudModelResumeDeps } from '../cloudModelResumeCore.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';

function fixture() {
  const options: MakerSessionCreateOpts = {
    id: 'task', agentKind: 'codex', agentDeviceId: 'retired', resumeSessionId: 'native',
    model: 'model', providerId: 'provider', workingDir: '/task',
    vendorOptions: { threadId: 'native', keep: true },
  };
  const row = {
    source: 'desktop', status: 'active', remoteHostId: null, orcaRole: null, clearedAt: 12,
    agentKind: 'codex', agentDeviceId: 'retired', sdkSessionId: 'native', model: 'model', providerId: 'provider',
  } as const;
  const deps: CloudModelResumeDeps = {
    assertCurrent: vi.fn(), eligible: () => true, selfId: () => 'controller',
    reachable: peer => peer === 'restored', denied: () => false, accessRevision: () => 'initial',
    readGeneration: () => 3, readRow: vi.fn(async () => row), findDevice: vi.fn(async () => 'restored'),
    checkModel: vi.fn(async () => 8000),
    listMessages: vi.fn(async () => ({
      messages: [{ role: 'user', content: 'remember the requirement', createdAt: 20 }], complete: true,
    })),
    commit: vi.fn(async () => ({ updatedAt: 40 })), setPending: vi.fn(), publish: vi.fn(),
  };
  return { options, row, deps };
}

describe('same-account cloud model resume after a verified reinstall', () => {
  it.each(['codex', 'claude-code', 'pi'] as const)('rebuilds %s once without resuming the retired native session', async agent => {
    const { options, row, deps } = fixture();
    options.agentKind = agent;
    const agentKind = agent === 'claude-code' ? 'cc' : agent;
    deps.readRow = async () => ({ ...row, agentKind });
    await recoverCloudModelBeforeStart(options, deps);
    expect(deps.findDevice).toHaveBeenCalledWith('retired');
    expect(deps.checkModel).toHaveBeenCalledWith('restored', agent, 'model', 'provider');
    expect(deps.commit).toHaveBeenCalledWith('task', expect.stringContaining('remember the requirement'), expect.objectContaining({
      reason: 'native-session-recovery', expectedClearedAt: 12, expectedSdkSessionId: 'native',
      restoredModelRoute: { from: 'retired', to: 'restored', agentKind, model: 'model', providerId: 'provider' },
    }));
    expect(deps.setPending).toHaveBeenCalledWith('task', expect.stringContaining('remember the requirement'), 3);
    expect(deps.publish).toHaveBeenCalledWith('task', 'restored');
    expect(options.agentDeviceId).toBe('restored');
    expect(options.resumeSessionId).toBeUndefined();
    expect(options.vendorOptions).toEqual({ keep: true });
    await recoverCloudModelBeforeStart(options, deps);
    expect(deps.commit).toHaveBeenCalledOnce();
  });

  it.each([
    { agentDeviceId: 'share:other' }, { agentDeviceId: 'local' }, { agentDeviceId: 'controller' },
    { agentDeviceId: 'restored' }, { resumeSessionId: undefined }, { remoteHostId: 'ssh' }, { providerId: null },
    { agentKind: 'acp' }, { orcaRole: 'worker' }, { vendorOptions: { forkSession: true } },
    { vendorOptions: { _cindyRequireNativeResume: true } }, { vendorOptions: { resumeSessionAt: 'earlier' } },
  ])('leaves unrelated execution alone %j', async patch => {
    const { options, deps } = fixture();
    await recoverCloudModelBeforeStart(Object.assign(options, patch), deps);
    expect(deps.findDevice).not.toHaveBeenCalled();
    expect(deps.commit).not.toHaveBeenCalled();
  });

  it.each([{ sdkSessionId: 'changed' }, { model: 'different' }, { agentDeviceId: 'other' }, { providerId: 'other' },
    { source: 'bot' }, { status: 'archived' }, { orcaRole: 'lead' }] as const)('checks the persisted task %j', async patch => {
    const { options, deps, row } = fixture();
    deps.readRow = async () => ({ ...row, ...patch });
    await recoverCloudModelBeforeStart(options, deps);
    expect(deps.findDevice).not.toHaveBeenCalled();
  });

  it.each([null, 'retired', 'share:other', 'controller', 'offline'])('refuses an unconfirmed successor %s', async to => {
    const { options, deps } = fixture();
    deps.findDevice = async () => to;
    await recoverCloudModelBeforeStart(options, deps);
    expect(deps.checkModel).not.toHaveBeenCalled();
    expect(deps.listMessages).not.toHaveBeenCalled();
  });

  it.each(['source', 'target', 'account', 'lookup', 'scope', 'empty'] as const)('keeps the original route for %s', async reason => {
    const { options, deps } = fixture();
    if (reason === 'source') deps.denied = peer => peer === 'retired';
    if (reason === 'target') deps.denied = peer => peer === 'restored';
    if (reason === 'account') deps.selfId = () => null;
    if (reason === 'lookup') deps.findDevice = async () => { throw new Error('unavailable'); };
    if (reason === 'scope') deps.eligible = () => false;
    if (reason === 'empty') deps.listMessages = async () => ({ messages: [], complete: true });
    await recoverCloudModelBeforeStart(options, deps);
    expect(deps.commit).not.toHaveBeenCalled();
    expect(options.agentDeviceId).toBe('retired');
    expect(options.resumeSessionId).toBe('native');
  });

  it.each(['model', 'denied', 'old-back', 'changed', 'cleared', 'account', 'write'])('aborts safely on %s', async reason => {
    const { options, deps } = fixture();
    deps.checkModel = async () => {
      if (reason === 'model') throw new Error('not offered');
      if (reason === 'denied') deps.denied = peer => peer === 'restored';
      if (reason === 'old-back') deps.reachable = () => true;
      if (reason === 'changed') deps.accessRevision = peer => peer === 'restored' ? 'new' : 'initial';
      if (reason === 'cleared') deps.readGeneration = () => 4;
      if (reason === 'account') deps.assertCurrent = () => { throw new Error('changed'); };
      if (reason === 'write') deps.commit = async () => { throw new Error('conflict'); };
      return 8000;
    };
    await expect(recoverCloudModelBeforeStart(options, deps)).rejects.toThrow();
    if (reason !== 'write') expect(deps.listMessages).not.toHaveBeenCalled();
    expect(deps.setPending).not.toHaveBeenCalled();
    expect(deps.publish).not.toHaveBeenCalled();
    expect(options.agentDeviceId).toBe('retired');
    expect(options.resumeSessionId).toBe('native');
  });

  it('records pending handoff and publishes migration even if target goes offline during commit, then aborts startup', async () => {
    const { options, deps } = fixture();
    let targetOnline = true;
    deps.reachable = peer => peer === 'restored' && targetOnline;
    deps.commit = vi.fn(async () => {
      targetOnline = false;
      return { updatedAt: 40 };
    });

    await expect(recoverCloudModelBeforeStart(options, deps)).rejects.toThrow('Restored model device is no longer available');
    expect(deps.commit).toHaveBeenCalledOnce();
    expect(deps.setPending).toHaveBeenCalledWith('task', expect.stringContaining('remember the requirement'), 3);
    expect(deps.publish).toHaveBeenCalledWith('task', 'restored');
    expect(options.agentDeviceId).toBe('restored');
    expect(options.resumeSessionId).toBeUndefined();
    expect(options.vendorOptions).toEqual({ keep: true });
  });

  it.each(['owner', 'self', 'generation'] as const)('skips pending handoff and publish if %s changes during commit', async change => {
    const { options, deps } = fixture();
    deps.commit = vi.fn(async () => {
      if (change === 'owner') deps.assertCurrent = () => { throw new Error('owner changed'); };
      if (change === 'self') deps.selfId = () => 'other-controller';
      if (change === 'generation') deps.readGeneration = () => 4;
      return { updatedAt: 40 };
    });

    await expect(recoverCloudModelBeforeStart(options, deps)).rejects.toThrow();
    expect(deps.commit).toHaveBeenCalledOnce();
    expect(deps.setPending).not.toHaveBeenCalled();
    expect(deps.publish).not.toHaveBeenCalled();
  });
});
