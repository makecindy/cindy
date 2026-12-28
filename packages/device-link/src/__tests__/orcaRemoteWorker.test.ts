import { isPeerResetRetryableInvoke } from '../invokePolicy.js';
import { describe, expect, it } from 'vitest';
import {
  INVOKE_TIMEOUT_OVERRIDES_MS,
  ORCA_REMOTE_WORKER_CAPS_CHANNEL,
  ORCA_REMOTE_WORKER_BRIDGE_CHANNEL,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  ORCA_REMOTE_WORKER_OPEN_CHANNEL,
  ORCA_REMOTE_WORKER_OPEN_TIMEOUT_MS,
  ORCA_REMOTE_WORKER_WORKTREE_CHANNEL,
  parseOrcaRemoteWorkerWorktreeRequest,
  ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL,
  ORCA_REMOTE_WORKER_RELEASE_CHANNEL,
  REMOTE_INVOKE_ALLOWLIST,
  parseOrcaRemoteWorkerOpenRequest,
  parseOrcaRemoteWorkerReleaseRequest,
  parseOrcaRemoteWorkerBridgeRequest,
  parseOrcaRemoteWorkerModelsRequest,
} from '../index.js';

const base = {
  sessionId: 'w_remote_1',
  agentKind: 'claude-code',
  permissionMode: 'auto',
  title: 'Worker · 转写',
  lead: { leadSessionId: 'lead-1', leadTitle: '整理产品访谈报告', workerLabel: '转写' },
};

describe('parseOrcaRemoteWorkerBridgeRequest', () => {
  const request = { sessionId: 'remote-1', leadSessionId: 'lead-1', tool: 'send_to_lead', args: { worker_id: 'worker-1' } };
  it('accepts legacy requests and copies bounded input correlation', () => {
    expect(parseOrcaRemoteWorkerBridgeRequest(request)).toEqual(request);
    const ids = ['a', 'a', 'b'];
    const parsed = parseOrcaRemoteWorkerBridgeRequest({ ...request, reportedInputClientIds: ids, senderMessageClientId: 'a' });
    ids.push('c');
    expect(parsed.reportedInputClientIds).toEqual(['a', 'b']);
    expect(parsed.senderMessageClientId).toBe('a');
  });
  it.each(['../x', 'unsafe anchor', 'x'.repeat(129)])('drops the invalid navigation anchor without blocking the report', (anchor) => {
    expect(parseOrcaRemoteWorkerBridgeRequest({ ...request, senderMessageClientId: anchor })).toEqual(request);
  });
  it.each([null, 'a', ['../x'], Array.from({ length: 65 }, (_, i) => `input-${i}`)])(
    'rejects invalid input correlation %j', (ids) => {
      expect(() => parseOrcaRemoteWorkerBridgeRequest({ ...request, reportedInputClientIds: ids })).toThrow(/INVALID_PARAMS/);
    },
  );
});

it('keeps the plugin-engine route separate from the Worker execution computer', () => {
  expect(parseOrcaRemoteWorkerOpenRequest({
    ...base, agentKind: 'acp', providerId: 'acp-plugin:example:engine',
    model: 'plugin-model', agentDeviceId: 'model-computer',
  })).toMatchObject({
    agentKind: 'acp', providerId: 'acp-plugin:example:engine',
    model: 'plugin-model', agentDeviceId: 'model-computer',
  });
});

it('marks a remembered engine speed as a preference only when the sender says so', () => {
  const engine = { ...base, agentKind: 'acp', providerId: 'acp-plugin:example:engine', model: 'm', fastMode: true };
  expect(parseOrcaRemoteWorkerOpenRequest({ ...engine, fastModeCarried: true })).toMatchObject({ fastMode: true, fastModeCarried: true });
  expect(parseOrcaRemoteWorkerOpenRequest({ ...engine, fastModeCarried: 'yes' })).not.toHaveProperty('fastModeCarried');
});

describe('orca remote worker channels', () => {
  it('registers caps / open / release on the same-account allowlist', () => {
    for (const channel of [
      ORCA_REMOTE_WORKER_CAPS_CHANNEL,
      ORCA_REMOTE_WORKER_BRIDGE_CHANNEL,
      ORCA_REMOTE_WORKER_MODELS_CHANNEL,
      ORCA_REMOTE_WORKER_OPEN_CHANNEL,
      ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL,
      ORCA_REMOTE_WORKER_RELEASE_CHANNEL,
    ]) {
      expect(REMOTE_INVOKE_ALLOWLIST.has(channel)).toBe(true);
    }
  });

  it('gives open a longer invoke budget than the default', () => {
    expect(INVOKE_TIMEOUT_OVERRIDES_MS[ORCA_REMOTE_WORKER_OPEN_CHANNEL]).toBe(
      ORCA_REMOTE_WORKER_OPEN_TIMEOUT_MS,
    );
  });
});

describe('parseOrcaRemoteWorkerOpenRequest', () => {
  it.each([null, 'provider-pc', 'share:approved'])('preserves the independent Agent location %s', agentDeviceId => {
    expect(parseOrcaRemoteWorkerOpenRequest({ ...base, agentDeviceId })).toMatchObject({ agentDeviceId });
  });
  it('keeps known fields, trims text and drops unknown fields', () => {
    expect(
      parseOrcaRemoteWorkerOpenRequest({
        ...base,
        model: ' claude-opus-5-5 ',
        workingDir: '/Users/demo/Interviews',
        fastMode: false,
        leadDeviceId: 'spoofed',
        extra: 1,
      }),
    ).toEqual({
      ...base,
      model: 'claude-opus-5-5',
      workingDir: '/Users/demo/Interviews',
      fastMode: false,
    });
  });

  it('treats blank optional fields as absent', () => {
    expect(parseOrcaRemoteWorkerOpenRequest({ ...base, model: '  ', workingDir: '' })).toEqual(base);
  });
  it('keeps only trailing ordinary spaces on absolute POSIX working directories', () => {
    const request = (workingDir: string) => parseOrcaRemoteWorkerOpenRequest({ ...base, workingDir }).workingDir;
    expect(request('/Users/demo/Interview ')).toBe('/Users/demo/Interview ');
    expect(request('/Users/demo/Interview   ')).toBe('/Users/demo/Interview   ');
    expect(request(' /Users/demo/Interview ')).toBe('/Users/demo/Interview');
    expect(request('/Users/demo/Interview\t')).toBe('/Users/demo/Interview');
    expect(request('/Users/demo/Interview\u00a0')).toBe('/Users/demo/Interview');
    expect(request('/Users/demo/Interview\n')).toBe('/Users/demo/Interview');
    expect(request('  C:\\Users\\demo\\Interview  ')).toBe('C:\\Users\\demo\\Interview');
  });

  it('rejects an overlong working dir with a long run of spaces in linear time（线上 f1a33c3dc66c 因正则回溯会超时失败）', () => {
    const workingDir = '/' + ' '.repeat(100_000) + 'x';
    const started = performance.now();
    expect(() => parseOrcaRemoteWorkerOpenRequest({ ...base, workingDir })).toThrow('[INVALID_PARAMS] value too long');
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('preserves optional companion botId and model default flag', () => {
    expect(parseOrcaRemoteWorkerOpenRequest({ ...base, botId: 'bot_win_1', useCompanionModelDefaults: true })).toEqual({
      ...base,
      botId: 'bot_win_1',
      useCompanionModelDefaults: true,
    });
    expect(parseOrcaRemoteWorkerOpenRequest({ ...base, useCompanionModelDefaults: true })).toEqual(base);
  });

  it('preserves optional hidden flag only when true', () => {
    expect(parseOrcaRemoteWorkerOpenRequest({ ...base, hidden: true })).toEqual({
      ...base,
      hidden: true,
    });
    expect(parseOrcaRemoteWorkerOpenRequest({ ...base, hidden: false })).toEqual(base);
  });

  it.each([
    ['unsafe session id', { ...base, sessionId: '../x' }],
    ['unsafe bot id', { ...base, botId: '../bot' }],
    ['non-boolean useCompanionModelDefaults', { ...base, botId: 'bot_1', useCompanionModelDefaults: 'yes' }],
    ['non-boolean hidden', { ...base, hidden: 'yes' }],
    ['unknown agent', { ...base, agentKind: 'gpt' }],
    ['unsupported permission mode', { ...base, permissionMode: 'ask' }],
    ['missing title', { ...base, title: ' ' }],
    ['missing lead', { ...base, lead: undefined }],
    ['unsafe lead session id', { ...base, lead: { ...base.lead, leadSessionId: 'a/b' } }],
    ['missing worker label', { ...base, lead: { ...base.lead, workerLabel: '' } }],
    ['working dir with newline', { ...base, workingDir: '/tmp/a\nb' }],
    ['non-boolean fastMode', { ...base, fastMode: 'yes' }],
    ['invalid model computer', { ...base, agentDeviceId: '../elsewhere' }],
  ])('rejects %s', (_name, input) => {
    expect(() => parseOrcaRemoteWorkerOpenRequest(input)).toThrow(/\[INVALID_PARAMS\]/);
  });
});

describe('execution host model discovery', () => {
  it('preserves remote scopes and rejects malformed inputs before discovery', () => {
    expect(parseOrcaRemoteWorkerModelsRequest({})).toEqual({});
    expect(parseOrcaRemoteWorkerModelsRequest({ agent: 'pi', agentDeviceId: 'provider-pc' })).toEqual({ agent: 'pi', agentDeviceId: 'provider-pc' });
    expect(parseOrcaRemoteWorkerModelsRequest({ agentDeviceId: 'target', snapshotOnly: true, omitLocations: true }))
      .toEqual({ agentDeviceId: 'target', snapshotOnly: true, omitLocations: true });
    expect(() => parseOrcaRemoteWorkerModelsRequest({ snapshotOnly: 'true' })).toThrow(/INVALID_PARAMS/);
    expect(() => parseOrcaRemoteWorkerModelsRequest({ omitLocations: 1 })).toThrow(/INVALID_PARAMS/);
    expect(() => parseOrcaRemoteWorkerModelsRequest({ agentDeviceId: 42 })).toThrow(/INVALID_PARAMS/);
    expect(() => parseOrcaRemoteWorkerModelsRequest({ agent: 'unknown' })).toThrow(/INVALID_PARAMS/);
  });
});

describe('parseOrcaRemoteWorkerReleaseRequest', () => {
  it('accepts a safe session id only', () => {
    expect(parseOrcaRemoteWorkerReleaseRequest({ sessionId: 'w_remote_1', x: 1 })).toEqual({
      sessionId: 'w_remote_1',
    });
    expect(() => parseOrcaRemoteWorkerReleaseRequest({ sessionId: 'a b' })).toThrow(/INVALID_PARAMS/);
    expect(() => parseOrcaRemoteWorkerReleaseRequest(null)).toThrow(/INVALID_PARAMS/);
  });
});

it.each(['low', null])('carries route effort %s in the Lead data for normal and worktree Worker opens', (routeTaskEffort) => {
  const input = { ...base, modelGroup: 'luna', effort: 'high', workingDir: '/project',
    lead: { ...base.lead, routeTaskEffort } };
  expect(parseOrcaRemoteWorkerOpenRequest(input)).toMatchObject({ effort: 'high', lead: { routeTaskEffort } });
  const worktree = { ...input, action: 'open', workerId: 'worker-1', teamId: 'team-1', leadSessionId: base.lead.leadSessionId };
  expect(parseOrcaRemoteWorkerWorktreeRequest(worktree)).toMatchObject({ action: 'open', lead: { routeTaskEffort } });
  expect(parseOrcaRemoteWorkerWorktreeRequest({ ...worktree, lead: base.lead })).not.toHaveProperty('lead.routeTaskEffort');
  expect(parseOrcaRemoteWorkerOpenRequest({ ...input, modelGroup: undefined })).not.toHaveProperty('lead.routeTaskEffort');
});

it('only retries the read-only worktree status and rejects write fields on that action', () => {
  const id = { sessionId: 'a', workerId: 'b', teamId: 'c', leadSessionId: 'd' };
  const request = { ...id, action: 'status' };
  expect(REMOTE_INVOKE_ALLOWLIST.has(ORCA_REMOTE_WORKER_WORKTREE_CHANNEL)).toBe(true);
  expect(parseOrcaRemoteWorkerWorktreeRequest(request)).toEqual(request);
  expect(isPeerResetRetryableInvoke(ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, [request])).toBe(true);
  for (const action of ['open', 'archive', 'abandon']) {
    expect(isPeerResetRetryableInvoke(ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, [{ ...id, action }])).toBe(false);
  }
  expect(() => parseOrcaRemoteWorkerWorktreeRequest({ ...request, workingDir: '/project' })).toThrow('[INVALID_PARAMS]');
});
