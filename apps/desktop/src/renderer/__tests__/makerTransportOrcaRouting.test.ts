import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';

beforeEach(() => {
  vi.resetModules();
});

async function primeOwnerFence(): Promise<void> {
  const { __testing: dataOwnerGenerationTesting, setDataOwnerGeneration } =
    await import('@/contexts/dataOwnerGeneration');
  const { __testing: remoteDataOwnerPushFenceTesting } =
    await import('@/lib/remoteDataOwnerPushFence');
  dataOwnerGenerationTesting.reset();
  remoteDataOwnerPushFenceTesting.reset();
  setDataOwnerGeneration('owner-a', 1);
}

function stubElectron(host = false) {
  const orcaSpies = {
    create: vi.fn(),
    getByLeadSession: vi.fn(),
    getByWorkerSession: vi.fn(),
    listWorkersByLead: vi.fn(),
    addWorker: vi.fn(),
    updateWorkerStatus: vi.fn(),
    onHostMembersChanged: vi.fn<(cb: (ids: string[] | null, owner?: unknown) => void) => () => void>(() => () => {}),
    onOrcaWorkerChanged: vi.fn<(cb: (p: unknown) => void) => () => void>(() => () => {}),
    createWorker: vi.fn(),
    switchFocus: vi.fn(),
    idleWorker: vi.fn(),
    archiveWorker: vi.fn(),
    endTeam: vi.fn(),
    getCollaborationSettings: vi.fn(),
    setCollaborationSetting: vi.fn(),
  };
  const onPatched = vi.fn<(cb: (p: unknown, ownerStamp?: unknown) => void) => () => void>(() => () => {});
  const invoke = vi.fn().mockResolvedValue(undefined);
  const onRemotePush = vi.fn<
    (cb: (p: { deviceId: string; channel: string; payload: unknown }) => void) => () => void
  >(() => () => {});
  vi.stubGlobal('window', {
    electronAPI: {
      localDb: { orcaWorkflows: { ...orcaSpies, onHostMembersChanged: host ? orcaSpies.onHostMembersChanged : undefined }, sessionsPush: { onPatched } },
      deviceLink: { invoke, onRemotePush },
    },
  });
  return { orcaSpies, invoke, onRemotePush, onPatched };
}

const sess = (id: string): Session => ({ id }) as unknown as Session;

describe('orcaWorkflowsFor 路由', () => {
  it('远程 lead:读 / 管理命中对应隧道 channel + args(与 preload 对齐)', async () => {
    const { invoke } = stubElectron();
    const { orcaWorkflowsFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('lead')]);

    const orca = orcaWorkflowsFor('lead');
    await orca.listWorkersByLead('lead');
    await orca.getByLeadSession('lead');
    await orca.createWorker({ leadSessionId: 'lead', role: 'developer' });
    await orca.switchFocus({ leadSessionId: 'lead', workerIdOrLabel: 'w1' });
    await orca.idleWorker('lead', 'w1');
    await orca.idleWorker('lead', 'w1', 'done');
    await orca.archiveWorker('lead', 'w1');
    await orca.updateWorker({ leadSessionId: 'lead', workerId: 'w1', role: 'reviewer', label: 'reviewer-2' });
    await orca.endTeam('lead');
    await orca.getCollaborationSettings();
    await orca.listExecutionDevices();
    await orca.projectContext('lead');
    await orca.projectContext('lead', '/other');

    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:orca-workflows:list-workers-by-lead', ['lead']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:orca-workflows:get-by-lead', ['lead']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:create', [{ leadSessionId: 'lead', role: 'developer' }]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:switch-focus', [{ leadSessionId: 'lead', workerIdOrLabel: 'w1' }]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:idle', [{ leadSessionId: 'lead', workerId: 'w1' }]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:acknowledge-done', [{ leadSessionId: 'lead', workerId: 'w1' }]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:archive', [{ leadSessionId: 'lead', workerId: 'w1' }]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:update', [{ leadSessionId: 'lead', workerId: 'w1', role: 'reviewer', label: 'reviewer-2' }]);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:team:end', ['lead']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:collaboration-settings:get', []);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:orca:execution-devices', []);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:project-context', ['lead']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:worker:project-context', ['lead', '/other']);
  });

  it('getByWorkerSession 按 worker session 的 deviceId 路由', async () => {
    const { invoke } = stubElectron();
    const { orcaWorkflowsFor } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('worker-1')]);

    await orcaWorkflowsFor('worker-1').getByWorkerSession('worker-1');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:orca-workflows:get-by-worker-session', ['worker-1']);
  });

  it('本机 lead:走本机 orcaWorkflows,不经隧道(零回归)', async () => {
    const { orcaSpies, invoke } = stubElectron();
    const { orcaWorkflowsFor } = await import('@/lib/makerTransport');

    const orca = orcaWorkflowsFor('local-lead');
    await orca.listWorkersByLead('local-lead');
    await orca.createWorker({ leadSessionId: 'local-lead' });

    expect(orcaSpies.listWorkersByLead).toHaveBeenCalledWith('local-lead');
    expect(orcaSpies.createWorker).toHaveBeenCalledWith({ leadSessionId: 'local-lead' });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('subscribeOrcaWorkerChanged 分流', () => {
  it('filters Host replay by retained lead, account generation and execution device at delivery and refresh', async () => {
    const { orcaSpies, invoke } = stubElectron(true);
    await primeOwnerFence();
    const { setDataOwnerGeneration } = await import('@/contexts/dataOwnerGeneration');
    const { subscribeOrcaWorkerChanged } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const run = vi.fn<(current?: () => boolean) => void>();
    subscribeOrcaWorkerChanged('lead', run);
    const receive = orcaSpies.onHostMembersChanged.mock.calls[0][0];
    const stamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    receive(null);
    receive(['other'], stamp);
    receive(['lead'], { ...stamp, ownerGeneration: 0 });
    expect(run).not.toHaveBeenCalled();
    receive(null, stamp);
    expect(run).toHaveBeenCalledOnce();
    const check = run.mock.calls[0][0]!;
    expect(check()).toBe(true);
    setDataOwnerGeneration('owner-a', 2);
    receive(['lead'], stamp);
    expect(check()).toBe(false);
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('lead')]);
    receive(null, { ...stamp, ownerGeneration: 2 });
    expect(run).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('本机 lead → 本机 onOrcaWorkerChanged,按 leadSessionId 过滤', async () => {
    const { orcaSpies, onRemotePush } = stubElectron();
    const { subscribeOrcaWorkerChanged } = await import('@/lib/makerTransport');

    const cb = vi.fn();
    subscribeOrcaWorkerChanged('local-lead', cb);
    expect(orcaSpies.onOrcaWorkerChanged).toHaveBeenCalled();
    expect(onRemotePush).not.toHaveBeenCalled();

    const handler = orcaSpies.onOrcaWorkerChanged.mock.calls[0][0];
    handler({ leadSessionId: 'local-lead' });
    handler({ leadSessionId: 'other' });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it.each(['local', 'remote'] as const)('refreshes only relevant %s worker runtime patches', async origin => {
    const { onPatched, onRemotePush } = stubElectron();
    const { subscribeOrcaWorkerChanged } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    await primeOwnerFence();
    if (origin === 'remote') remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('lead')]);
    const refresh = vi.fn();
    subscribeOrcaWorkerChanged('lead', refresh, sessionId => sessionId === 'worker');
    const patch = { sessionId: 'worker', patch: { modelGroupBinding: null } };
    if (origin === 'remote') {
      const handler = onRemotePush.mock.calls[0][0];
      handler({ deviceId: 'dev-2', channel: 'local-db:sessions:patched', payload: patch });
      handler({ deviceId: 'dev-1', channel: 'local-db:sessions:patched', payload: patch });
      handler({ deviceId: 'dev-1', channel: 'local-db:sessions:patched', payload: { ...patch, sessionId: 'other' } });
    } else {
      const handler = onPatched.mock.calls[0][0];
      handler(patch, { dataOwnerId: 'other', ownerGeneration: 1 });
      handler(patch);
      handler({ ...patch, sessionId: 'other' });
      handler({ ...patch, patch: { title: 'updated' } });
    }
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('远程 lead → device-link onRemotePush,按 channel + leadSessionId 过滤', async () => {
    const { orcaSpies, onRemotePush } = stubElectron();
    const { subscribeOrcaWorkerChanged } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    await primeOwnerFence();
    remoteProjectsStore.setDeviceSessions('dev-1', 'Mac', [sess('rlead')]);

    const cb = vi.fn();
    subscribeOrcaWorkerChanged('rlead', cb);
    expect(onRemotePush).toHaveBeenCalled();
    expect(orcaSpies.onOrcaWorkerChanged).not.toHaveBeenCalled();

    const handler = onRemotePush.mock.calls[0][0];
    handler({ deviceId: 'dev-1', channel: 'maker:orca:worker-changed', payload: { leadSessionId: 'rlead' } });
    handler({ deviceId: 'dev-1', channel: 'maker:event', payload: { sessionId: 'rlead' } });
    handler({ deviceId: 'dev-1', channel: 'maker:orca:worker-changed', payload: { leadSessionId: 'other' } });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('远程 lead 的映射短暂消失时，worker-changed 订阅仍留在被控端', async () => {
    const { orcaSpies, onRemotePush } = stubElectron();
    const { subscribeOrcaWorkerChanged } = await import('@/lib/makerTransport');
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const { getStickySessionDeviceId } = await import(
      '@/features/device-link/stickySessionOrigin'
    );
    await primeOwnerFence();
    remoteProjectsStore.setDeviceSessions('dev-sticky', 'Mac', [sess('sticky-lead')]);
    expect(getStickySessionDeviceId('sticky-lead')).toBe('dev-sticky');
    remoteProjectsStore.setDeviceSessions('dev-sticky', 'Mac', []);

    const cb = vi.fn();
    subscribeOrcaWorkerChanged('sticky-lead', cb);

    expect(onRemotePush).toHaveBeenCalled();
    expect(orcaSpies.onOrcaWorkerChanged).not.toHaveBeenCalled();
    const handler = onRemotePush.mock.calls[0][0];
    handler({
      deviceId: 'dev-sticky',
      channel: 'maker:orca:worker-changed',
      payload: { leadSessionId: 'sticky-lead' },
    });
    expect(cb).toHaveBeenCalledTimes(1);
  });
});
