import { describe, it, expect } from 'vitest';
import { HOST_CONTRACT_CHANNELS, createHostChannelHandlers } from '../hostChannelContract';

describe('HOST_CONTRACT_CHANNELS', () => {
  it('keeps dedicated terminal channels out of the generic contract', () => {
    expect(HOST_CONTRACT_CHANNELS.some(channel => channel.desktopChannel.startsWith('terminal:'))).toBe(false);
  });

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

it('routes explicit Host logout to the same writer as refresh', () => {
  const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'auth:logout')!;
  expect(entry.hostPath).toBe('/api/auth/logout');
  expect(entry.body?.([])).toEqual({});
});

it('preserves the steer projection while accepting legacy Host replies', () => {
  const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:input:steer')!;
  const projection = { sessionId: 's', turnInProgress: true, pendingQueue: [] };
  expect(entry.map?.({ ok: true, projection })).toEqual(projection);
  expect(entry.map?.({ ok: true })).toBe(true);
  expect(entry.map?.({ ok: false })).toBe(false);
});

it('forwards the steer options so a queued row can be steered on Host', () => {
  const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:input:steer')!;
  const item = { clientId: 'c', text: 'go' };
  expect(entry.body?.(['s', item, { removeFromQueue: true, expectedClearBoundaryMs: 42 }]))
    .toEqual({ sessionId: 's', item, options: { removeFromQueue: true, expectedClearBoundaryMs: 42 } });
  expect(entry.body?.(['s', item])).toEqual({ sessionId: 's', item });
});

it('forwards the remote control options for set-hold, like remove', () => {
  const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:input:set-hold')!;
  expect(entry.body?.(['s', 'c', { expectedClearBoundaryMs: 42 }]))
    .toEqual({ sessionId: 's', clientId: 'c', options: { expectedClearBoundaryMs: 42 } });
  expect(entry.body?.(['s', null])).toEqual({ sessionId: 's', clientId: null });
});

it('forwards queue-only resume intent without changing the legacy request', async () => {
  const requests: unknown[] = [];
  const handlers = createHostChannelHandlers(async (path, body) => { requests.push([path, body]); return {}; });
  await handlers['maker.input.resume'](['s']);
  await handlers['maker.input.resume'](['s', { resumeExecution: false }]);
  expect(requests).toEqual([
    ['/api/input/resume', { sessionId: 's' }],
    ['/api/input/resume', { sessionId: 's', options: { resumeExecution: false } }],
  ]);
});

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
  expect(clear.body?.(['s1', 'explicit', 'manual:tok-1'])).toEqual({
    sessionId: 's1',
    intent: 'explicit',
    expectedCompletionToken: 'manual:tok-1',
  });
  const markUnread = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'notification:mark-session-unread')!;
  expect(markUnread.hostPath).toBe('/api/notifications/mark-session-unread');
  expect(markUnread.body?.(['s1'])).toEqual({ sessionId: 's1' });
  const listManualUnread = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'notification:list-manual-unread')!;
  expect(listManualUnread.hostPath).toBe('/api/notifications/list-manual-unread');
  expect(listManualUnread.body?.([])).toBeNull();
  const retry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:input:retry-last-error')!;
  expect(retry.body?.(['s1'])).toEqual({ sessionId: 's1' });
  expect(retry.body?.(['s1', { ownerConfirmed: true }])).toEqual({ sessionId: 's1' });
  expect(retry.body?.(['s1', { ownerConfirmed: true, confirmedRecoveryClientId: 'r-1' }])).toEqual({
    sessionId: 's1',
    ownerConfirmed: true,
    confirmedRecoveryClientId: 'r-1',
  });
  expect(retry.body?.(['s1', { ownerConfirmed: false, confirmedRecoveryClientId: 'r-1' }])).toEqual({ sessionId: 's1' });
  expect(retry.body?.(['s1', { expectedTailRecoveryId: 't-1' }])).toEqual({ sessionId: 's1', expectedTailRecoveryId: 't-1' });
  expect(retry.body?.(['s1', { ownerConfirmed: true, confirmedRecoveryClientId: 'r-1', expectedTailRecoveryId: 't-1' }])).toEqual({
    sessionId: 's1', ownerConfirmed: true, confirmedRecoveryClientId: 'r-1', expectedTailRecoveryId: 't-1',
  });
  const clearError = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:input:clear-error')!;
  expect(clearError.body?.(['s1'])).toEqual({ sessionId: 's1' });
  expect(clearError.body?.(['s1', { expectedClearBoundaryMs: 1 }])).toEqual({ sessionId: 's1' });
  const omittedClearBody = clearError.body?.(['s1', { expectedTailRecoveryId: undefined }]) as Record<string, unknown>;
  expect(omittedClearBody).toStrictEqual({ sessionId: 's1' });
  expect(Object.hasOwn(omittedClearBody, 'expectedTailRecoveryId')).toBe(false);
  expect(clearError.body?.(['s1', { expectedTailRecoveryId: 7 }])).toEqual({ sessionId: 's1', expectedTailRecoveryId: 7 });
});

it('maps session runtime-control and around-client-id routes with trustedRenderer admission', () => {
  const handlers = createHostChannelHandlers(async () => ({ ok: true }));
  const expectedChannels = [
    ['maker:get-session-agent-switch-intent', '/api/sessions/agent-switch-intent', 'maker.getSessionAgentSwitchIntent'],
    ['maker:switch-session-agent', '/api/sessions/switch-agent', 'maker.switchSessionAgent'],
    ['maker:set-model', '/api/sessions/set-model', 'maker.setModel'],
    ['maker:set-effort', '/api/sessions/set-effort', 'maker.setEffort'],
    ['maker:set-fast-mode', '/api/sessions/set-fast-mode', 'maker.setFastMode'],
    ['maker:set-thinking-enabled', '/api/sessions/set-thinking-enabled', 'maker.setThinkingEnabled'],
    ['maker:set-permission-mode', '/api/sessions/set-permission-mode', 'maker.setPermissionMode'],
    ['maker:set-plan-mode', '/api/sessions/set-plan-mode', 'maker.setPlanMode'],
    ['local-db:messages:around-client-id', '/api/messages/around-client-id', 'localDb.messages.aroundClientId'],
  ] as const;
  for (const [desktopChannel, hostPath, webPath] of expectedChannels) {
    const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === desktopChannel);
    expect(entry, desktopChannel).toBeDefined();
    expect(entry?.hostPath).toBe(hostPath);
    expect(entry?.trustedRenderer).toBe(true);
    expect(handlers[webPath]).toBeUndefined();
  }
  const setModel = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:set-model')!;
  expect(setModel.body?.(['s1', 'gpt-5', 'openai', 3, { effort: 'high', fastMode: false }])).toEqual({
    sessionId: 's1', model: 'gpt-5', providerId: 'openai', revision: 3, selection: { effort: 'high', fastMode: false },
  });
  const switchAgent = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:switch-session-agent')!;
  expect(switchAgent.body?.(['s1', 'codex', 'gpt-5', null, 'high', true, { confirmedContextWindow: 200_000 }, false])).toEqual({
    sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-5', providerId: null, effort: 'high', fastMode: true,
    options: { confirmedContextWindow: 200_000 }, thinking: false,
  });
  const setEffort = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'maker:set-effort')!;
  expect(setEffort.body?.(['s1', 'medium'])).toEqual({ sessionId: 's1', effort: 'medium' });
  expect(setEffort.body?.(['s1', 'high', { taskChoice: true }])).toEqual({ sessionId: 's1', effort: 'high', options: { taskChoice: true } });
  expect(setEffort.map?.(null)).toBeUndefined();
  const around = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'local-db:messages:around-client-id')!;
  expect(around.body?.(['s1', 'c1', { before: 10, after: 10 }])).toEqual({
    sessionId: 's1', clientId: 'c1', opts: { before: 10, after: 10 },
  });
});

describe('local-db:sessions:update', () => {
  const body = (patch?: unknown) =>
    HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'local-db:sessions:update')!.body?.(['s', patch]);

  it.each(['side-chat', 'task'])('sends the %s delete target beside the patch', deleteTarget => {
    const patch = { status: 'deleted', deleteTarget };
    expect(body(patch)).toEqual({ sessionId: 's', patch: { status: 'deleted' }, deleteTarget });
    expect(patch).toEqual({ status: 'deleted', deleteTarget });
  });

  it('leaves a request without a delete target unchanged', () => {
    const patch = { title: 'Renamed' };
    expect(body(patch)).toEqual({ sessionId: 's', patch });
    expect(body(patch)).not.toHaveProperty('deleteTarget');
    expect(body()).toEqual({ sessionId: 's', patch: {} });
  });
});

it('maps restored question agent-island routes with trustedRenderer admission and keeps them out of web', () => {
  const handlers = createHostChannelHandlers(async () => ({ ok: true }));
  for (const [desktopChannel, hostPath, webPath] of [
    ['agent-island:restored-awaiting-questions', '/api/agent-island/restored-awaiting-questions', 'agentIsland.listRestoredAwaitingQuestions'],
    ['agent-island:restored-question-cards', '/api/agent-island/restored-question-cards', 'agentIsland.listRestoredQuestions'],
    ['agent-island:completion-action', '/api/agent-island/completion-action', 'agentIsland.dismissRestoredQuestions'],
  ] as const) {
    const entry = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === desktopChannel);
    expect(entry, desktopChannel).toBeDefined();
    expect(entry?.hostPath).toBe(hostPath);
    expect(entry?.trustedRenderer).toBe(true);
    expect(handlers[webPath]).toBeUndefined();
  }
  expect(Object.keys(handlers).some(key => key.startsWith('agentIsland.'))).toBe(false);
  const cards = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'agent-island:restored-question-cards')!;
  expect(cards.body?.(['s1', { verify: true }])).toEqual({ sessionId: 's1', options: { verify: true } });
  const action = HOST_CONTRACT_CHANNELS.find(c => c.desktopChannel === 'agent-island:completion-action')!;
  expect(action.body?.(['s1', 'dismiss-restored-questions', 'batch-1'])).toEqual({
    sessionId: 's1',
    action: 'dismiss-restored-questions',
    token: 'batch-1',
  });
});
