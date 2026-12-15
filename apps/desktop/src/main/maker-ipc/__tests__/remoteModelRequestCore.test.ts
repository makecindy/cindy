import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { pluginEngineHostRoutedProviderId } from '../../../shared/pluginEngines.js';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import type { RemoteModelRequestEnvelope } from '../../../shared/remoteModelRequest.js';
import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl.js';
import { createRemoteModelRequestReviewer, type RemoteModelRequestReviewerDeps } from '../remoteModelRequestCore.js';
import type { ModelRequestPayloadRunResult } from '../runtimeModelRequestCore.js';
import { createTaskRuntimePlugins } from '../runtimePlugins.js';

const selected = (...onFailure: string[]) => ({
  'will-model-request': onFailure.map((action, index) => ({ pluginId: `plugin-${index}`, onFailure: action })),
}) as RuntimePluginSettings;

const envelope = (change: Partial<RemoteModelRequestEnvelope> = {}): RemoteModelRequestEnvelope => ({
  requestId: randomUUID(), requestStartedAt: 1, generation: randomUUID(), budgetMs: 400, agentKind: 'codex',
  request: { model: 'model', input: 'question' }, ...change,
});

function setup(change: Partial<RemoteModelRequestReviewerDeps> = {}) {
  const runPayload = vi.fn<RemoteModelRequestReviewerDeps['runPayload']>(async () => ({ kind: 'unchanged' }));
  const requestBudget = vi.fn((limit?: number) => ({ remaining: () => limit ?? 1_000, start: () => () => {} }));
  const unsupported = vi.fn();
  const reviewer = createRemoteModelRequestReviewer({
    control: () => ({ requestBudget }) as never, runPayload,
    readSettings: () => undefined, readTaskSettings: () => undefined,
    hasCompanionPayloadPlugins: () => false, readCompanionPayloadTargets: async () => [], unsupported, ...change,
  });
  const run = (value = envelope(), providerId: string | null = 'provider', signal = new AbortController().signal) =>
    reviewer.run({ sessionId: 'task', providerId, envelope: value, signal });
  return { reviewer, runPayload, requestBudget, unsupported, run };
}

describe('remote model request reviewer', () => {
  it.each([
    [[], null], [['allow'], 'allow'], [['skip-optimization'], 'allow'], [['allow', 'skip'], 'skip'], [['skip', 'block', 'allow'], 'block'],
  ] as const)('derives the strictest failure choice from %j', async (actions, expected) => {
    const { reviewer } = setup({ readSettings: () => actions.length ? selected(...actions) : undefined });
    expect(await reviewer.failurePolicy('task')).toBe(expected);
  });

  it('offers review for an authorized buddy plugin and ignores a failed lookup', async () => {
    const hasCompanionPayloadPlugins = () => true;
    const granted = setup({ hasCompanionPayloadPlugins, readCompanionPayloadTargets: async () => [{}] as never });
    expect(await granted.reviewer.failurePolicy('task')).toBe('allow');
    const failed = setup({ hasCompanionPayloadPlugins, readCompanionPayloadTargets: async () => { throw new Error('storage'); } });
    expect(await failed.reviewer.failurePolicy('task')).toBeNull();
  });

  it('runs the existing payload chain with the original identity, local route and remaining budget', async () => {
    const { run, runPayload, requestBudget } = setup();
    const value = envelope({ retained: [{ token: 'a'.repeat(16), chars: 5_000, preview: 'start' }] });
    expect(await run(value)).toEqual({ action: 'allow' });
    expect(requestBudget).toHaveBeenCalledExactlyOnceWith(400);
    expect(runPayload.mock.calls[0]![0]).toMatchObject({
      sessionId: 'task', requestIdentity: { requestId: value.requestId, requestStartedAt: 1 }, request: value.request,
      preRetained: value.retained, route: { agentKind: 'codex', providerId: 'provider', model: 'model' }, explicitTaskSelection: false,
    });
  });

  it('uses only the task selection for a managed engine', async () => {
    const { reviewer, run, runPayload } = setup({ readSettings: () => selected('block'), readTaskSettings: () => selected('skip') });
    expect(await reviewer.failurePolicy('task', undefined, true)).toBe('skip');
    await run(envelope({ agentKind: 'acp' }), pluginEngineHostRoutedProviderId('sample:engine', 'xd'));
    expect(runPayload.mock.calls[0]![0]).toMatchObject({ explicitTaskSelection: true,
      route: { agentKind: 'acp', harnessId: 'sample:engine', providerId: 'xd', model: 'model' } });
    await expect(run(envelope({ agentKind: 'acp' }), 'xd')).rejects.toThrow();
  });

  it.each([
    [{ kind: 'transformed', request: { model: 'model' } }, { action: 'transform', request: { model: 'model' } }],
    [{ kind: 'degraded' }, { action: 'allow' }],
    [{ kind: 'skip', reason: 'later', failure: false, pluginId: 'p' }, { action: 'skip', reason: 'later' }],
    [{ kind: 'block', reason: 'no', failure: false, pluginId: 'p' }, { action: 'block', reason: 'no' }],
  ] as Array<[ModelRequestPayloadRunResult, unknown]>)('answers %o', async (outcome, verdict) => {
    const { run, runPayload } = setup();
    runPayload.mockResolvedValue(outcome);
    expect(await run()).toEqual(verdict);
  });

  it('discards the verdict of a cancelled review', async () => {
    const cancel = new AbortController();
    const { run, runPayload } = setup();
    runPayload.mockImplementation(async () => { cancel.abort(); return { kind: 'transformed', request: {} }; });
    await expect(run(envelope(), 'provider', cancel.signal)).rejects.toThrow();
  });

  it('names every selected plugin when a route cannot be reviewed', () => {
    const { reviewer, unsupported } = setup({ readSettings: () => selected('allow', 'block') });
    reviewer.onUnsupported('task', 'route');
    expect(unsupported.mock.calls).toEqual([['task', 'plugin-0', 'route'], ['task', 'plugin-1', 'route']]);
  });

  it.each([[true, 'block'], [undefined, 'block']] as const)(
    'leaves a remote task to the remote review only where that is available (%s)', async (remoteRequestReview, onFailure) => {
      const settings = selected(onFailure);
      const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen: vi.fn() });
      const skipped = vi.fn();
      const plugins = createTaskRuntimePlugins({
        control, readSettings: () => settings, readTaskSettings: () => settings,
        readRoute: async () => ({ agentKind: 'codex', providerId: 'provider', model: 'model', agentDeviceId: 'other-computer' }),
        routeAvailable: vi.fn(), applyRoute: vi.fn(), changed: vi.fn(), skipped, remoteRequestReview,
      } as unknown as Parameters<typeof createTaskRuntimePlugins>[0]);
      const prepared = plugins.prepare('task', 'question');
      if (remoteRequestReview) await expect(prepared).resolves.toEqual({});
      else await expect(prepared).rejects.toThrow();
    });
});
