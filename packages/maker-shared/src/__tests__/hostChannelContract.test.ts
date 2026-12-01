import { describe, it, expect } from 'vitest';
import { HOST_CONTRACT_CHANNELS, createHostChannelHandlers } from '../hostChannelContract';

describe('HOST_CONTRACT_CHANNELS', () => {
  it('has unique desktop channels and web paths', () => {
    const desktopChannels = HOST_CONTRACT_CHANNELS.map(c => c.desktopChannel);
    const webPaths = HOST_CONTRACT_CHANNELS.map(c => c.webPath);
    expect(new Set(desktopChannels).size).toBe(desktopChannels.length);
    expect(new Set(webPaths).size).toBe(webPaths.length);
  });

  it('every entry points to a valid api endpoint', () => {
    for (const entry of HOST_CONTRACT_CHANNELS) {
      expect(entry.hostPath.startsWith('/api/')).toBe(true);
      expect(entry.desktopChannel.length).toBeGreaterThan(0);
      expect(entry.webPath.length).toBeGreaterThan(0);
    }
  });

  it('correctly maps estimatedSessionValue instead of the dead estimated-value', () => {
    const entry = HOST_CONTRACT_CHANNELS.find(c => c.hostPath === '/api/messages/estimated-value');
    expect(entry?.desktopChannel).toBe('local-db:messages:estimatedSessionValue');
  });
});

// The preload passes two arguments. Shifting them made every approval return 404.
it('preserves the preload interaction answer and acceptance result', () => {
  const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:resolve-interaction')!;
  const decision = { behavior: 'allow' };
  expect(entry.body?.(['request-1', decision])).toEqual({ requestId: 'request-1', decision });
  expect(entry.map?.({ accepted: true })).toEqual({ accepted: true });
  expect(entry.map?.({ accepted: false, ok: true })).toEqual({ accepted: false });
});

it('asks for runtime sessions and preserves versioned snapshot options', () => {
  const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:list-active')!;
  expect(entry.hostPath).toBe('/api/runtime/sessions');
  expect(entry.body?.([{ summary: true, snapshotVersion: 2 }])).toEqual({ options: { summary: true, snapshotVersion: 2 } });
});

// Regression: an explicit Host client must log out the credential owner, not
// mutate the desktop client's unrelated local credential record.
it('routes explicit Host logout to the same writer as refresh', () => {
  const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'auth:logout')!;
  expect(entry.hostPath).toBe('/api/auth/logout');
  expect(entry.body?.([])).toEqual({});
});

// The shared coordinator returns the authoritative queue state after steer;
// older Hosts returned only a boolean. Both remain readable during upgrades.
it('preserves the steer projection while accepting legacy Host replies', () => {
  const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:input:steer')!;
  const projection = { sessionId: 's', turnInProgress: true, pendingQueue: [] };
  expect(entry.map?.({ ok: true, projection })).toEqual(projection);
  expect(entry.map?.({ ok: true })).toBe(true);
  expect(entry.map?.({ ok: false })).toBe(false);
});

// Trusted Desktop settings must not silently become privileged Web shim calls.
// Exercise dispatch, not only channel declarations; no network or timers.
it('keeps privileged browser settings out of the web adapter', async () => {
  const requests: string[] = [];
  const handlers = createHostChannelHandlers(async path => { requests.push(path); return { ok: true }; });
  expect(handlers['browserBackend.setKind']).toBeUndefined();
  expect(handlers['browserBackend.openExtensionStore']).toBeUndefined();
  await handlers['auth.logout']();
  expect(requests).toEqual(['/api/auth/logout']);
});

it('forwards history view options and maps work-details to its Host route', () => {
  const view = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'local-db:messages:view')!;
  expect(view.body?.(['s1', { before: 'm1', lazyDetails: true, workLines: true }])).toEqual({
    sessionId: 's1',
    before: 'm1',
    opts: { before: 'm1', lazyDetails: true, workLines: true },
  });
  const details = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'local-db:messages:work-details')!;
  expect(details.hostPath).toBe('/api/messages/work-details');
  expect(details.webPath).toBe('localDb.messages.workDetails');
  expect(details.body?.(['s1', { key: 'work-1', firstMessageId: 'm1', lastMessageId: 'm2' }, { after: 'm1' }])).toEqual({
    sessionId: 's1',
    ref: { key: 'work-1', firstMessageId: 'm1', lastMessageId: 'm2' },
    after: 'm1',
  });
});

it('maps ack-interrupted and dismiss-error to their Host routes', () => {
  const ack = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'local-db:sessions:ack-interrupted')!;
  expect(ack.hostPath).toBe('/api/sessions/ack-interrupted');
  expect(ack.body?.(['s1'])).toEqual({ sessionId: 's1' });
  const dismiss = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'local-db:messages:dismiss-error')!;
  expect(dismiss.hostPath).toBe('/api/messages/dismiss-error');
  expect(dismiss.body?.(['s1', 'c-err'])).toEqual({ sessionId: 's1', clientId: 'c-err' });
  const clear = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'notification:clear-session-attention')!;
  expect(clear.hostPath).toBe('/api/notifications/clear-session-attention');
  expect(clear.body?.(['s1', 'explicit'])).toEqual({ sessionId: 's1', intent: 'explicit' });
});

// 测试价值
// - 生产入口：packages/maker-shared/src/hostChannelContract.ts 的 HOST_CONTRACT_CHANNELS。
// - 依据：preload 的 setProviderOrder 走 3 个位置参数而桌面 IPC 收 1 个对象参数，两者共用契约必须都映射到同一请求体；
//   presentation / model-disable / git-safety 写操作同步开放给网页端与 Electron 客户端模式。
// - 现有覆盖缺口：此前无契约单测覆盖 provider settings 与 git-safety 通道参数映射。
// - 最小失败输入：分别用 3 参数数组与单对象调用 maker:provider:order:set 的 body 映射。tier：unit。
it('maps provider settings and git-safety channels for both desktop IPC and web shim shapes', () => {
  const order = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:provider:order:set')!;
  expect(order.hostPath).toBe('/api/providers/order/set');
  expect(order.webPath).toBe('maker.setProviderOrder');
  expect(order.body?.(['owner-1', 2, ['xd', 'openai']])).toEqual({
    dataOwnerId: 'owner-1',
    ownerGeneration: 2,
    providerIds: ['xd', 'openai'],
  });
  expect(order.body?.([{ dataOwnerId: 'owner-1', ownerGeneration: 2, providerIds: ['xd', 'openai'] }])).toEqual({
    dataOwnerId: 'owner-1',
    ownerGeneration: 2,
    providerIds: ['xd', 'openai'],
  });

  const presentation = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:provider:presentation:set')!;
  expect(presentation.hostPath).toBe('/api/providers/presentation/set');
  expect(presentation.body?.([{ providerId: 'openai', action: 'rename', name: 'Work', dataOwnerId: 'owner-1', ownerGeneration: 2 }])).toEqual({
    providerId: 'openai',
    action: 'rename',
    name: 'Work',
    dataOwnerId: 'owner-1',
    ownerGeneration: 2,
  });

  const disable = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:model-disable:set')!;
  expect(disable.hostPath).toBe('/api/model-disable/set');
  expect(disable.body?.([{ kind: 'provider', providerId: 'openai', disabled: true }])).toEqual({
    kind: 'provider',
    providerId: 'openai',
    disabled: true,
  });

  const gitSafetySet = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:git-safety:set')!;
  expect(gitSafetySet.hostPath).toBe('/api/settings/git-safety/set');
  expect(gitSafetySet.body?.(['all-projects'])).toEqual({ mode: 'all-projects' });
  const gitSafetyReset = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:git-safety:reset')!;
  expect(gitSafetyReset.hostPath).toBe('/api/settings/git-safety/reset');
  expect(gitSafetyReset.body?.([])).toEqual({});
});
