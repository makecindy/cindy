import { describe, expect, it } from 'vitest';
import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import { listedSourceFolds, type ProviderView } from '@cindy/model-providers';
import { collectRemoteProviderGroups } from '@/lib/remoteProviderGroups';
import type { ProviderGroupConfig } from '../../../../shared/providerGroup';
import { modelGroupSourceKey } from '../../../../shared/modelGroups';
import type { Session } from '@/lib/ccAgent.types';
import { sessionProviderSource } from '../../../../shared/sessionProviderSource';
import { OTHER_ROUTE_TASK_SOURCE, providerTaskSummary, rankProviderTasks, selectProviderTasks, attributeProviderTask, describeProviderTaskTarget, providerTaskKey, localProviderTaskIndex, providerTaskModels, recordedProviderTaskSource, resolveProviderTaskNextTurn, type ProviderTaskRouteIndex } from '../providerTaskRows';

const provider = (id: string, extra: Partial<ProviderView> = {}) => ({
  id, name: id, connected: true, source: 'builtin', agents: ['codex'],
  auth: { method: 'oauth', native: 'codex' }, access: { kind: 'subscription' },
  routing: { codex: {} }, models: { codex: [{ id: 'gpt-5.5', mode: 'chat' }] },
  ...extra,
} as ProviderView);
const providers = [provider('openai'), provider('old', {
  subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai',
}), provider('xd')];
const task = (id: string, extra: Partial<Session> = {}) => ({
  id, title: id, agentKind: 'codex', status: 'active', model: 'gpt-5.5', providerId: 'openai',
  updatedAt: '2026-12-04T00:00:00Z', ...extra,
} as Session);

describe('provider tasks in use', () => {
  it('marks only an explicitly disabled effective source on a bound task', () => {
    const model = 'gpt-5.5';
    const selection = { type: 'route' as const, id: 'selected' };
    const binding = { selection, routeName: 'Selected route', autoSwitch: false, currentAccountId: 'active-account' };
    const bound = task('bound', { modelGroupBinding: binding });
    const enabled = provider('openai');
    const paused = provider('old', { suspended: true, subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai' });
    const base = localProviderTaskIndex([enabled, paused], providerTaskKey(null, 'openai'), 'self');
    const resolve = (session: Session, index = base) => resolveProviderTaskNextTurn(session, index, { routes: [] }, null);
    const stopped = { ...base, local: [{ ...enabled, suspended: true }, paused] };
    expect(resolve(bound, stopped)).toEqual({ kind: 'disabledSource', disabledReason: 'source' });
    expect(resolve(bound, { ...base, local: [{ ...enabled, removed: true }] })).toEqual({
      kind: 'disabledSource', disabledReason: 'source',
    });
    expect(resolve(task('manual'), stopped)).toBeUndefined();
    expect(resolve(bound)).toBeUndefined();
    expect(resolve({ ...bound, providerId: paused.id })).toEqual({ kind: 'disabledSource', disabledReason: 'source' });
    expect(resolve({ ...bound, providerId: paused.id, runtimeEffective: {
      agentKind: 'codex', providerId: enabled.id, model, effort: null, fastMode: false,
    } })).toBeUndefined();
    const disabledModel = { ...enabled, models: { codex: [{ ...enabled.models.codex![0], disabled: true }] } };
    const modelWarning = resolve(bound, { ...base, local: [disabledModel] });
    expect(modelWarning).toEqual({ kind: 'disabledSource', disabledReason: 'model' });
    expect(providerTaskModels(bound, model, modelWarning).filterModel).toEqual({ modelName: model, routing: { routeId: selection.id } });

    const piece = { ...bound, modelGroupBinding: { ...binding, alignmentTarget: {
      agentKind: 'codex' as const, providerId: 'xd', model,
    } } };
    expect(resolve(piece, { ...stopped, local: [...stopped.local, provider('xd')] })).toMatchObject({ kind: 'pendingSwitch' });
    const nextSelection = { type: 'route' as const, id: 'next' };
    expect(resolveProviderTaskNextTurn({
      ...piece, modelGroupBinding: { ...piece.modelGroupBinding, selection: nextSelection, currentSelection: selection, pendingSwitch: true },
    }, stopped, { routes: [] }, null)).toMatchObject({ kind: 'pendingRoute' });
  });

  it('uses fresh device evidence and exact plugin flags for the warning', () => {
    const binding = { selection: { type: 'route' as const, id: 'selected' }, routeName: 'Selected route', autoSwitch: false };
    const bound = task('remote', { modelGroupBinding: binding, agentDeviceId: 'demo-device' });
    const suspended = provider('openai', { suspended: true });
    const base = localProviderTaskIndex([suspended], providerTaskKey(null, 'openai'), 'self');
    const resolve = (session: Session, index = base) => resolveProviderTaskNextTurn(session, index, { routes: [] }, null);
    expect(resolve(bound)).toBeUndefined();
    expect(resolve(bound, { ...base, remote: new Map([['demo-device', { providers: [suspended], retained: true }]]) })).toBeUndefined();
    expect(resolve(bound, { ...base, remote: new Map([['demo-device', { providers: [suspended] }]]) }))
      .toEqual({ kind: 'disabledSource', disabledReason: 'source' });
    const shared = { ...bound, agentDeviceId: 'share:demo' };
    expect(resolve(shared, { ...base, remote: new Map([['share:demo', { providers: [suspended] }]]) })).toBeUndefined();

    const engine = { providerId: 'acp-plugin:demo:engine', models: [] };
    const acp = task('plugin', { agentKind: 'acp' as Session['agentKind'], providerId: engine.providerId, model: 'default', modelGroupBinding: binding });
    expect(resolve(acp, { ...base, engines: [{ deviceId: null, engine: { ...engine, suspended: true } }] }))
      .toEqual({ kind: 'disabledSource', disabledReason: 'source' });
    expect(resolve(acp, { ...base, engines: [{ deviceId: null, engine: { ...engine, defaultModelAllowed: false } }] }))
      .toEqual({ kind: 'disabledSource', disabledReason: 'model' });
  });

  it('uses the same concrete source for model-route alignment and the next turn when device names match', () => {
    const model = 'gpt-6-luna';
    const deviceId = 'mbp-a';
    const makeProvider = (name: string) => provider('openai', { name: 'OpenAI', models: {
      codex: [{ id: model, name, mode: 'chat', contextWindow: 128000, efforts: [], defaultEffort: null }],
    } });
    const index = {
      ...localProviderTaskIndex([makeProvider('GPT-6 Luna')], providerTaskKey(null, 'openai'), 'self'),
      remote: new Map([[deviceId, { providers: [makeProvider('GPT-6-Luna')] }]]),
      deviceNames: new Map([[deviceId, 'Demo MBP (9)'], ['mbp-b', 'Demo MBP (9)']]),
    };
    const target = { providerId: 'openai', agentKind: 'codex', model, deviceId };
    const description = describeProviderTaskTarget(index, deviceId, target);
    const source = recordedProviderTaskSource(index, target, description, 'GPT-6-Luna · OpenAI · Demo MBP (9) (1) · Codex');
    expect(source).toBe('OpenAI · Demo MBP (9)');
    expect(describeProviderTaskTarget(index, null, target).modelName).toBe('GPT-6 Luna');
    expect(resolveProviderTaskNextTurn(task('model-alignment', { model, modelGroupBinding: {
      selection: { type: 'route', id: 'model-route' }, routeName: 'Model route', autoSwitch: true,
      alignmentTarget: { providerId: 'openai', agentKind: 'codex', model, agentDeviceId: deviceId },
    } }), index, { routes: [] }, null)).toEqual({ kind: 'pendingSwitch', modelName: 'GPT-6-Luna', source });
  });

  it('shares actual/default/retained and plugin source attribution with the menubar', () => {
    expect(sessionProviderSource(task('default', { providerId: null }), providers)).toBe('openai');
    expect(sessionProviderSource(task('retained', { model: 'removed' }), providers)).toBe('openai');
    const acp = { agentKind: 'acp', providerId: 'engine', model: 'gpt-5.5' };
    expect(sessionProviderSource(acp, providers, [{ providerId: 'engine' }])).toBe('engine');
    expect(sessionProviderSource(acp, providers)).toBeNull();
  });

  it('shows exactly the changed model and source', () => {
    const target = provider('next', { name: 'Next source', models: { codex: [{ id: 'gpt-6', name: 'Next model', mode: 'chat', contextWindow: 128000, efforts: [], defaultEffort: 'medium' }] } });
    const key = providerTaskKey(null, 'openai');
    const index = localProviderTaskIndex([...providers, target], key, 'self');
    const session = task('manual', { model: 'gpt-6', providerId: target.id });
    const intent = { target: 'codex' as const, model: 'gpt-5.5', providerId: target.id };
    const config = { routes: [] };
    expect(resolveProviderTaskNextTurn(session, index, config, intent)).toEqual({
      kind: 'pendingSwitch', modelName: 'gpt-5.5',
    });
    expect(resolveProviderTaskNextTurn(session, index, config, { ...intent, providerId: 'openai' })).toEqual({
      kind: 'pendingSwitch', modelName: 'gpt-5.5', source: providers[0],
    });
    expect(resolveProviderTaskNextTurn(session, index, config, { ...intent, providerId: 'openai', agentDeviceId: null })).toEqual({
      kind: 'pendingSwitch', modelName: 'gpt-5.5', source: providers[0],
    });
    const old = task('source-only', { providerId: 'xd' });
    expect(resolveProviderTaskNextTurn(old, index, config, { ...intent, providerId: 'openai' })).toEqual({
      kind: 'pendingSwitch', modelName: 'gpt-5.5', source: providers[0],
    });
    expect(attributeProviderTask(task('still-here'), index)?.key).toBe(key);
    expect(resolveProviderTaskNextTurn(session, index, { routes: [] }, { ...intent, preparation: 'failed' })).toBeUndefined();
    expect(resolveProviderTaskNextTurn(session, index, { routes: [] }, { ...intent, model: session.model })).toBeUndefined();
  });

  it('projects a planned alignment into the existing next-turn switch, without changing the current source', () => {
    const index = localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self');
    const session = task('alignment', { modelGroupBinding: {
      selection: { type: 'route', id: 'route' }, routeName: 'Route', autoSwitch: true,
      alignmentTarget: { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.5' },
    } });
    expect(attributeProviderTask(session, index)?.key).toBe(providerTaskKey(null, 'openai'));
    expect(resolveProviderTaskNextTurn(session, index, { routes: [] }, null)).toEqual({
      kind: 'pendingSwitch', modelName: 'gpt-5.5', source: providers[2],
    });
  });

  it.each([
    ['office', 'OpenAI · Office Mac', 'Model on Office Mac'],
    ['share:alex', 'Shared by Alex', 'Model on Alex’s source'],
  ])('shows the recorded alignment model and named source on %s even when the local model and provider IDs match', (agentDeviceId, source, modelName) => {
    const providerId = 'openai';
    const model = 'chatgpt/gpt-6.2-sol';
    const remoteCatalog = (name: string) => new Map([[agentDeviceId, { providers: [provider(providerId, { models: {
      codex: [{ id: model, name, mode: 'chat', contextWindow: 128000, efforts: [], defaultEffort: null }],
    } })] }]]);
    const index = {
      ...localProviderTaskIndex(providers, providerTaskKey(null, providerId), 'self'),
      remote: remoteCatalog(modelName),
      sourceLabels: new Map([[modelGroupSourceKey({ providerId, agentDeviceId }), source]]),
    };
    const session = task('alignment', { model, modelGroupBinding: {
      selection: { type: 'route', id: 'route' }, routeName: 'Route', autoSwitch: true,
      alignmentTarget: { agentKind: 'codex', providerId, model, agentDeviceId },
    } });
    expect(attributeProviderTask(session, index)?.key).toBe(providerTaskKey(null, providerId));
    expect(resolveProviderTaskNextTurn(session, index, { routes: [] }, null))
      .toEqual({ kind: 'pendingSwitch', modelName, source });
    const withoutRemoteCatalog = { ...index, remote: new Map() };
    const canonicalName = 'GPT-6.2 Sol';
    expect(resolveProviderTaskNextTurn(session, withoutRemoteCatalog, { routes: [] }, null))
      .toEqual({ kind: 'pendingSwitch', modelName: canonicalName, source });
    expect(resolveProviderTaskNextTurn(session, { ...index, remote: remoteCatalog(model) }, { routes: [] }, null))
      .toEqual({ kind: 'pendingSwitch', modelName: canonicalName, source });
    expect(describeProviderTaskTarget(withoutRemoteCatalog, agentDeviceId, { providerId, model, agentKind: 'codex' }).modelName)
      .toBe(canonicalName);
    expect(describeProviderTaskTarget(index, agentDeviceId, { providerId, model: 'custom/unknown-model', agentKind: 'codex' }).modelName)
      .toBe('custom/unknown-model');
  });

  it.each(['codex', 'pi'] as const)('uses the same host-backed ACP model name for manual intent and settled rows via the %s catalogue', (agent) => {
    const model = 'custom-model-8c2a';
    const modelName = 'Custom model display name';
    const host = provider('host', { models: {
      [agent]: [{ id: model, name: modelName, mode: 'chat', contextWindow: 128000, efforts: [], defaultEffort: null }],
    } });
    const alias = provider('host-alias', { subscriptionPoolAlias: true, subscriptionPoolTarget: host.id });
    const providerId = 'acp-plugin:example:engine@host-alias';
    const index = localProviderTaskIndex([host, alias], providerTaskKey(null, host.id), 'self');
    const current = task('current');
    const settled = task('settled', { agentKind: 'acp' as Session['agentKind'], providerId, model });

    expect(attributeProviderTask(settled, index)).toMatchObject({ modelName });
    expect(resolveProviderTaskNextTurn(current, index, { routes: [] }, { target: 'acp', providerId, model }))
      .toEqual({ kind: 'pendingSwitch', modelName, source: alias });


  });

  it.each([
    task('native'),
    task('plugin', { agentKind: 'acp' as Session['agentKind'], providerId: 'acp-plugin:example:a@openai' }),
  ])('names the new ACP engine when switching from $id on the same host', session => {
    const index = {
      ...localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self'),
      engineIdentities: [
        { deviceId: null, engine: { providerId: 'acp-plugin:example:a', name: 'Engine A', models: [] } },
        { deviceId: null, engine: { providerId: 'acp-plugin:example:b', name: 'Engine B', models: [] } },
      ],
    };
    const next = resolveProviderTaskNextTurn(session, index, { routes: [] }, {
      target: 'acp', model: session.model, providerId: 'acp-plugin:example:b@openai',
    });
    expect(next).toEqual({
      kind: 'pendingSwitch', modelName: session.model, source: providers[0], agentKind: 'acp', engineName: 'Engine B',
    });
  });

  it('names the destination host when the same ACP engine switches providers', () => {
    const engine = { providerId: 'acp-plugin:example:engine', name: 'Example engine', models: [] };
    const index = {
      ...localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self'),
      engineIdentities: [{ deviceId: null, engine }],
    };
    const session = task('host-switch', { agentKind: 'acp' as Session['agentKind'], providerId: engine.providerId + '@openai' });
    const target = { agentKind: 'acp' as const, providerId: engine.providerId + '@xd', model: session.model };
    const expected = { kind: 'pendingSwitch', modelName: session.model, source: providers[2] };
    expect(attributeProviderTask(session, index)?.pluginEngine?.name).toBe(engine.name);
    expect(resolveProviderTaskNextTurn(session, index, { routes: [] }, {
      target: target.agentKind, model: target.model, providerId: target.providerId,
    })).toEqual(expected);
    expect(resolveProviderTaskNextTurn({ ...session, modelGroupBinding: {
      selection: { type: 'route', id: 'route' }, routeName: 'Route', autoSwitch: true, alignmentTarget: target,
    } }, index, { routes: [] }, null)).toEqual(expected);
    expect(resolveProviderTaskNextTurn(session, index, { routes: [] }, {
      target: 'acp', model: target.model, providerId: engine.providerId,
    })?.source).toBe(engine.name);
  });

  it('resolves the next turn against the destination catalogue in a projected cross-device switch', () => {
    const model = 'gpt-5.5';
    const namedProvider = (name: string, displayName: string) => provider('openai', { name, models: {
      codex: [{ id: model, name: displayName, mode: 'chat', contextWindow: 128000, efforts: [], defaultEffort: null }],
    } });
    const local = namedProvider('Local OpenAI', 'Local model');
    const remote = namedProvider('Remote OpenAI', 'Remote model');
    const index = {
      ...localProviderTaskIndex([local], providerTaskKey(null, local.id), 'self'),
      remote: new Map([['remote', { providers: [remote] }]]),
    };
    const next = (currentDevice: string | null, agentDeviceId?: string | null, currentModel = model) =>
      resolveProviderTaskNextTurn(task('device-switch', {
        agentDeviceId: currentDevice, model: currentModel, runtimePending: { generation: 1, source: 'agent', profile: {
          agentKind: 'codex', providerId: local.id, model, effort: null, fastMode: false, agentDeviceId,
        } },
      }), index, { routes: [] }, null);
    expect(next(null, 'remote')).toEqual({ kind: 'pendingSwitch', modelName: 'Remote model', source: remote });
    expect(next(null, 'remote', 'old-model')).toEqual({ kind: 'pendingSwitch', modelName: 'Remote model', source: remote });
    expect(next('remote', null)).toEqual({ kind: 'pendingSwitch', modelName: 'Local model', source: local });
    expect(next('remote', 'self')).toEqual({ kind: 'pendingSwitch', modelName: 'Local model', source: local });
    expect(next('remote')).toBeUndefined();
  });

  it('keeps an unplanned source closure out of the next turn for every strategy', () => {
    const key = providerTaskKey(null, 'openai');
    const index = localProviderTaskIndex(providers, key, 'self');
    const parent = { id: 'auto:openai', name: 'OpenAI' };
    const child = {
      id: 'src:openai-child', name: 'OpenAI child', parent, strategy: 'order' as const, autoSwitch: false as const,
      candidates: [
        { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai', off: true, weight: 4 },
        { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'xd', weight: 8 },
      ],
    };
    const bound = task('bound', { modelGroupBinding: {
      selection: { type: 'route', id: child.id }, parentId: parent.id, routeName: child.name, autoSwitch: false,
    } });
    const config = { routes: [child] };
    const before = JSON.stringify(config);
    expect(resolveProviderTaskNextTurn(bound, index, config, null)).toBeUndefined();
    expect(JSON.stringify(config)).toBe(before);
    for (const strategy of ['weighted', 'rotate'] as const) {
      expect(resolveProviderTaskNextTurn(bound, index, { routes: [{ ...child, strategy }] }, null)).toBeUndefined();
    }
    expect(resolveProviderTaskNextTurn(bound, index, {
      routes: [{ ...child, candidates: child.candidates.map(candidate => ({ ...candidate, off: true })) }],
    }, null)).toBeUndefined();
    expect(resolveProviderTaskNextTurn(task('direct'), index, config, null)).toBeUndefined();
    expect(resolveProviderTaskNextTurn(bound, index, config, { target: 'codex', model: 'gpt-5.5', providerId: 'xd' }))
      .toMatchObject({ kind: 'pendingSwitch' });
  });

  it('shows the concrete model of a recorded local route without choosing its source', () => {
    const index = localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self');
    const route = { id: 'new-route', name: 'Custom route name', strategy: 'order' as const, candidates: [
      { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.4' },
      { agentKind: 'codex' as const, providerId: 'xd', model: 'gpt-5.4' },
    ] };
    const session = task('route-choice', { modelGroupBinding: {
      selection: { type: 'route', id: route.id }, routeName: route.name, pendingSwitch: true, autoSwitch: true,
    } });
    expect(resolveProviderTaskNextTurn(session, index, { routes: [route] }, null)).toEqual({
      kind: 'pendingRoute', modelName: 'gpt-5.4', routing: { routeId: route.id },
    });
    const ambiguous = { ...route, candidates: [...route.candidates, { ...route.candidates[0]!, model: 'gpt-5.5' }] };
    expect(resolveProviderTaskNextTurn(session, index, { routes: [ambiguous] }, null)).toBeUndefined();
    const exceptional = { ...route, exceptions: [{ when: { type: 'image' as const }, use: 'vision' as const }] };
    expect(resolveProviderTaskNextTurn(session, index, { routes: [exceptional] }, null)).toBeUndefined();
    expect(resolveProviderTaskNextTurn(session, index, { routes: [] }, null)).toBeUndefined();
  });

  it('requires a concrete model for a recorded remote route and omits the local link', () => {
    const index = localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self');
    const config = { routes: [{ id: 'src:remote', name: 'Local model', strategy: 'order' as const, candidates: [] }] };
    const bound = task('remote-pending', { modelGroupBinding: {
      selection: { type: 'route', id: 'src:remote', deviceId: 'remote' },
      routeName: 'Remote provider', isSourceRoute: true, pendingSwitch: true, autoSwitch: true,
    } });
    expect(resolveProviderTaskNextTurn(bound, index, config, null)).toBeUndefined();
    expect(resolveProviderTaskNextTurn({ ...bound, runtimePending: {
      generation: 2, source: 'agent',
      profile: { model: 'gpt-5.5', providerId: 'openai', agentKind: 'codex', effort: null, fastMode: false },
    } }, index, config, null)).toEqual({ kind: 'pendingRoute', modelName: 'gpt-5.5', routing: { routeId: undefined } });
  });

  it('uses the effective device for attribution and pending comparisons, including an explicit local null', () => {
    const shareId = 'share:publisher';
    const localKey = providerTaskKey(null, 'openai');
    const shareKey = providerTaskKey(shareId, 'openai');
    const index = { ...localProviderTaskIndex(providers, localKey, 'self'),
      shares: [{ shareId: 'publisher', providerId: 'openai' }],
      visible: new Set([localKey, shareKey]),
    };
    const route = {
      id: 'src:openai', name: 'OpenAI model', parent: { id: 'auto:openai', name: 'OpenAI' },
      strategy: 'weighted' as const, candidates: [
        { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai', agentDeviceId: shareId, off: true },
        { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai' },
      ],
    };
    const binding = { selection: { type: 'route' as const, id: route.id }, parentId: route.parent.id, routeName: route.name, autoSwitch: true };
    const profile = { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai', effort: null, fastMode: false };
    const local = task('local', { modelGroupBinding: binding, agentDeviceId: shareId, runtimeEffective: { ...profile, agentDeviceId: null } });
    const shared = task('shared', { modelGroupBinding: binding, agentDeviceId: null, runtimeEffective: { ...profile, agentDeviceId: shareId } });
    const legacy = { ...local, runtimeEffective: profile };
    expect(attributeProviderTask(local, index)?.key).toBe(localKey);
    expect(attributeProviderTask(shared, index)?.key).toBe(shareKey);
    expect(attributeProviderTask(legacy, index)?.key).toBe(shareKey);
    expect(resolveProviderTaskNextTurn(local, index, { routes: [route] }, null)).toBeUndefined();
    const intent = { target: 'codex' as const, model: 'gpt-5.5', providerId: 'openai', agentDeviceId: null };
    expect(resolveProviderTaskNextTurn(local, index, { routes: [route] }, intent)).toBeUndefined();
    expect(resolveProviderTaskNextTurn(shared, index, { routes: [route] }, intent)).toMatchObject({ source: providers[0] });
    expect(resolveProviderTaskNextTurn(legacy, index, { routes: [route] }, intent)).toMatchObject({ source: providers[0] });
  });

  it('hides a pending selection or alignment that matches every current field', () => {
    const index = { ...localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self'),
      sourceLabels: new Map([[modelGroupSourceKey({ providerId: 'openai', accountId: 'second' }), 'OpenAI · Second account']]),
    };
    const candidate = { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai', accountId: 'default' };
    const route = { id: 'route', name: 'Route', strategy: 'order' as const, candidates: [candidate] };
    const selection = { type: 'route' as const, id: route.id };
    const binding = { selection, routeName: route.name, autoSwitch: true, currentAccountId: 'default' };
    const current = task('pending', { modelGroupBinding: binding });
    const pending = (accountId: string) => resolveProviderTaskNextTurn({
      ...current, modelGroupBinding: { ...binding, alignmentTarget: { ...candidate, accountId } },
    }, index, { routes: [route] }, null);
    expect(pending('default')).toBeUndefined();
    expect(pending('second')).toEqual({ kind: 'pendingSwitch', modelName: 'gpt-5.5', source: 'OpenAI · Second account' });
    expect(pending('unknown')).toBeUndefined();
    const deferred = { ...current, modelGroupBinding: { ...binding, pendingSwitch: true, currentSelection: selection } };
    expect(resolveProviderTaskNextTurn(deferred, index, { routes: [route] }, null)).toBeUndefined();
    const nextTurn = pending('second');
    const models = providerTaskModels(current, 'GPT-5.5', nextTurn);
    expect(models.filterModel).toEqual({ modelName: 'gpt-5.5' });
    expect(models.nextTurn?.routing).toBeUndefined();
  });

  it('keeps pending model and engine changes when the target account label is unavailable', () => {
    const index = localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self');
    const candidate = { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai', accountId: 'default' };
    const route = { id: 'route', name: 'Route', strategy: 'order' as const, candidates: [candidate] };
    const selection = { type: 'route' as const, id: route.id };
    const binding = { selection, routeName: route.name, autoSwitch: true, currentAccountId: 'default' };
    const current = task('pending-unlabeled-account', { modelGroupBinding: binding });

    const modelChange = resolveProviderTaskNextTurn({
      ...current,
      modelGroupBinding: { ...binding, alignmentTarget: { ...candidate, model: 'gpt-6', accountId: 'unlabeled' } },
    }, index, { routes: [route] }, null);
    expect(modelChange).toEqual({ kind: 'pendingSwitch', modelName: 'gpt-6' });
    expect(providerTaskModels(current, 'gpt-5.5', modelChange).filterModel).toEqual({ modelName: 'gpt-6' });

    const engineChange = resolveProviderTaskNextTurn({
      ...current,
      modelGroupBinding: { ...binding, pendingAccountId: 'unlabeled' },
      runtimePending: {
        generation: 1,
        source: 'agent',
        profile: { agentKind: 'pi', providerId: 'openai', model: 'gpt-5.5', effort: null, fastMode: false },
      },
    }, index, { routes: [route] }, null);
    expect(engineChange).toEqual({ kind: 'pendingSwitch', agentKind: 'pi' });
  });

  it('includes only active local routes and folds aliases into the destination pool', () => {
    const sessions = [
      task('default', { providerId: null }), task('explicit'),
      task('pool alias', { providerId: 'old' }), task('self', { agentDeviceId: 'self' }),
      task('archive', { status: 'archived' }), task('delete', { status: 'deleted' }),
      task('hidden', { hiddenAt: '2026-12-04' }), task('elsewhere', { agentDeviceId: 'other' }),
      task('remote owner', { deviceLinkDeviceId: 'other' }),
      task('ssh codex', { remoteHostId: 'ssh' }),
      task('plugin', { agentKind: 'acp' as Session['agentKind'] }),
      task('other source', { providerId: 'xd' }),
      task('runtime override', { providerId: 'xd', runtimeEffective: { agentKind: 'codex',
        model: 'gpt-5.5', providerId: 'openai', effort: null, fastMode: false } }),
      task('ssh claude', { remoteHostId: 'ssh', providerId: null, agentKind: 'cc' }),
    ];
    expect(selectProviderTasks(sessions, providers, 'openai', 'self').map(task => task.id))
      .toEqual(['default', 'explicit', 'pool alias', 'self', 'runtime override']);
    expect(selectProviderTasks(sessions, providers, 'xd', 'self').map(task => task.id)).toEqual(['other source', 'ssh claude']);
    expect(selectProviderTasks(sessions, providers, 'old', 'self')).toEqual([]);
  });

  it('attributes each local task to the visible route across remote, group, share and plugin rows', () => {
    const own = provider('openai', { subscriptionAccountKeys: ['same'], runLocation: 'borrow' } as Partial<ProviderView>);
    const equal = provider('other-id', { subscriptionAccountKeys: ['same'], remoteInvocationEnabled: true });
    const direct = provider('direct', { remoteInvocationEnabled: true, subscriptionAccountKeys: ['direct'] });
    const sharedRemote = provider('owned-shared', { remoteInvocationEnabled: true, subscriptionAccountKeys: ['same'] });
    const alias = provider('alias', { subscriptionPoolAlias: true, subscriptionPoolTarget: 'direct', remoteInvocationEnabled: true });
    const sharedLocal = provider('local-share', { subscriptionAccountKeys: ['same'] });
    const localDuplicate = provider('duplicate', { subscriptionAccountKeys: ['same'] });
    const member = (kind: 'local' | 'device' | 'share', agentDeviceId: string | null, providerId: string) =>
      ({ key: `${kind}:${providerId}`, kind, agentDeviceId, providerId, limit: 4, weight: 1, paused: false });
    const group: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [
      member('local', null, 'local-group'), member('device', 'members', 'member-local'),
    ] };
    const remoteGroup = { ...provider('remote-group', { remoteInvocationEnabled: true }), group: {
      strategy: 'expiring', autoSwitch: true, members: [{ kind: 'local' },
        { kind: 'device', agentDeviceId: 'members', providerId: 'member-remote' },
        { kind: 'share', agentDeviceId: 'share:folded-share', providerId: 'shared' }],
    } } as ProviderView;
    const catalogs = [
      { deviceId: 'borrow', providers: [equal] },
      { deviceId: 'direct-device', providers: [provider('not-open'), direct, alias] },
      { deviceId: 'owned-device', providers: [sharedRemote] },
      { deviceId: 'group-device', providers: [remoteGroup] },
      { deviceId: 'members', providers: ['member-local','member-remote'].map(id => provider(id, { remoteInvocationEnabled: true })) },
      { deviceId: 'other-a', providers: [provider('same-remote', { remoteInvocationEnabled: true, subscriptionAccountKeys: ['remote-same'] })] },
      { deviceId: 'other-b', providers: [provider('other-remote', { remoteInvocationEnabled: true, subscriptionAccountKeys: ['remote-same'] })] },
    ];
    const localGroup = provider('local-group');
    const groups = collectRemoteProviderGroups(catalogs, { 'local-group': group }, { includeDisabledGroups: true });
    const folds = listedSourceFolds({
      base: [own, localDuplicate, localGroup], baseExempt: id => id === 'local-group',
      others: catalogs.filter(c => c.deviceId !== 'owned-device').map(c => ({ deviceId: c.deviceId, providers: c.providers.filter(p => !p.subscriptionPoolAlias
        && p.remoteInvocationEnabled && !groups.hidden.has(providerTaskKey(c.deviceId, p.id))) })),
    });
    const shares = [{ shareId: 'plain', providerId:'shared' }, { shareId:'folded-share', providerId:'shared' }, { shareId:'engine-share', providerId:'acp-plugin:shared' }];
    const engines = [
      { deviceId: null, engine: { providerId:'acp-plugin:local', name:'Local plugin engine', models: [{id:'gpt-5.5',displayName:'Local engine model'}] } },
      { deviceId: 'owned-device', engine: { providerId:'acp-plugin:remote', name:'Remote plugin engine', models: [{id:'gpt-5.5',displayName:'Remote engine model'}] } },
    ];
    const visible = new Set([
      providerTaskKey(null, own.id), providerTaskKey(null, localGroup.id), providerTaskKey(null, sharedLocal.id),
      providerTaskKey('direct-device', direct.id), providerTaskKey('owned-device', sharedRemote.id), providerTaskKey('group-device', remoteGroup.id),
      providerTaskKey('other-a','same-remote'), providerTaskKey('share:plain','shared'), providerTaskKey('share:engine-share','acp-plugin:shared'),
      ...engines.map(e => providerTaskKey(e.deviceId,e.engine.providerId)),
    ]);
    const index: ProviderTaskRouteIndex = {
      selfDeviceId: 'self', local:[own, localDuplicate, localGroup, sharedLocal], remote: new Map(catalogs.map(c => [c.deviceId,c])),
      shares, engines, visible, foldedInto:folds.foldedInto, groupMembers:groups.memberOf,
      engineIdentities: [...engines, { deviceId: 'share:engine-share', engine: {
        providerId: 'acp-plugin:shared', name: 'Shared plugin engine',
        models: [{ id: 'gpt-5.5', displayName: 'Shared engine model' }],
      } }],
    };
    const check = (extra: Partial<Session>, device: string|null, id: string) =>
      expect(attributeProviderTask(task('t', extra),index)?.key).toBe(providerTaskKey(device,id));
    check({ agentDeviceId:'borrow', providerId:equal.id },null,own.id);
    check({ agentDeviceId:'self', providerId:localDuplicate.id },null,own.id);
    check({ agentDeviceId:'direct-device',providerId:direct.id },'direct-device',direct.id);
    check({ agentDeviceId:'direct-device',providerId:null },'direct-device',direct.id);
    check({ agentDeviceId:'direct-device',providerId:alias.id },'direct-device',direct.id);
    check({ agentDeviceId:'owned-device',providerId:sharedRemote.id },'owned-device',sharedRemote.id);
    check({ providerId:sharedLocal.id },null,sharedLocal.id);
    check({ agentDeviceId:'other-b',providerId:'other-remote' },'other-a','same-remote');
    check({ agentDeviceId:'members',providerId:'member-local' },null,'local-group');
    check({ agentDeviceId:'members',providerId:'member-remote' },'group-device','remote-group');
    check({ agentKind: 'acp' as Session['agentKind'], providerId: 'acp-plugin:grok-acp:grok@openai', model: 'gpt-5.5' }, null, own.id);
    check({ agentDeviceId:'share:folded-share',providerId:'shared' },'group-device','remote-group');
    check({ agentDeviceId:'share:plain',providerId:null },'share:plain','shared');
    check({ agentKind:'acp' as Session['agentKind'],providerId:'acp-plugin:local' },null,'acp-plugin:local');
    check({ agentKind:'acp' as Session['agentKind'],agentDeviceId:'owned-device',providerId:'acp-plugin:remote' },'owned-device','acp-plugin:remote');
    check({ agentKind:'acp' as Session['agentKind'],agentDeviceId:'share:engine-share',providerId:'acp-plugin:shared' },'share:engine-share','acp-plugin:shared');
    expect(attributeProviderTask(task('shared plugin', {
      agentKind: 'acp' as Session['agentKind'], agentDeviceId: 'share:engine-share', providerId: 'acp-plugin:shared',
    }), index)).toMatchObject({ modelName: 'Shared engine model', pluginEngine: { name: 'Shared plugin engine' } });
    expect(attributeProviderTask(task('plugin',{ agentKind:'acp' as Session['agentKind'],agentDeviceId:'owned-device',providerId:'acp-plugin:remote' }),index)).toMatchObject({
      modelName: 'Remote engine model', pluginEngine: { name: 'Remote plugin engine' },
    });
    for (const extra of [
      { agentDeviceId:'offline',providerId:null }, { agentDeviceId:'offline',providerId:direct.id },
      { agentDeviceId:'share:missing', providerId:'shared' }, { agentDeviceId:'share:plain',providerId:'wrong' },
      { deviceLinkDeviceId:'other' }, { remoteHostId:'ssh' }, { status:'archived' }, { hiddenAt:'2026-12-04' },
    ] as Partial<Session>[]) expect(attributeProviderTask(task('excluded',extra),index)).toBeNull();
  });

  it('assigns route tasks to the explicitly listed member, plugin or account before falling back to its provider', () => {
    const providerGroup = provider('group');
    const member = provider('member', { remoteInvocationEnabled: true });
    const indexed = localProviderTaskIndex([...providers, providerGroup], providerTaskKey(null, 'group'), 'self');
    const index: ProviderTaskRouteIndex = {
      ...indexed,
      remote: new Map([['peer', { providers: [member] }]]),
      groupMembers: new Map([[providerTaskKey('peer', 'member'), { providerId: 'group', deviceId: null }]]),
      engineIdentities: [{ deviceId: null, engine: {
        providerId: 'acp-plugin:plugin:demo', name: 'Plugin', models: [{ id: 'gpt-5.5', displayName: 'Plugin model' }],
      } }],
    };
    const account = { providerId: 'openai', accountId: 'account-a' };
    const whole = { providerId: 'openai' };
    const group = { providerId: 'group' };
    const listedMember = { providerId: 'member', agentDeviceId: 'peer' };
    const plugin = { providerId: 'acp-plugin:plugin:demo' };
    const routeKeys = new Set([account, whole, group, listedMember, plugin].map(modelGroupSourceKey));
    const bound = task('account', { modelGroupBinding: {
      selection: { type: 'route', id: 'src:route-model' }, routeName: 'Preview', parentId: 'auto:preview',
      autoSwitch: true, currentAccountId: account.accountId,
    } });
    expect(attributeProviderTask(bound, index, routeKeys)?.key).toBe(modelGroupSourceKey(account));
    expect(attributeProviderTask({
      ...bound,
      modelGroupCurrentBinding: { currentSelection: bound.modelGroupBinding!.selection, currentAccountId: account.accountId },
      modelGroupBinding: null,
    }, index, routeKeys)?.key).toBe(modelGroupSourceKey(account));
    expect(attributeProviderTask(task('unbound-account'), index, routeKeys)?.key).toBe(modelGroupSourceKey(whole));

    const remoteMember = task('member', { providerId: member.id, agentDeviceId: 'peer' });
    expect(attributeProviderTask(remoteMember, index)?.key).toBe(providerTaskKey(null, 'group'));
    expect(attributeProviderTask(remoteMember, index, routeKeys)?.key).toBe(modelGroupSourceKey(listedMember));
    expect(attributeProviderTask(remoteMember, index, new Set([modelGroupSourceKey(group)]))?.key).toBe(modelGroupSourceKey(group));

    expect(attributeProviderTask(task('plugin', { ...plugin, agentKind: 'acp' as Session['agentKind'] }), index, routeKeys)).toMatchObject({
      key: modelGroupSourceKey(plugin), modelName: 'Plugin model', pluginEngine: { name: 'Plugin' },
    });
    expect(attributeProviderTask(task('removed', { providerId: 'removed' }), index, routeKeys)?.key).toBe(OTHER_ROUTE_TASK_SOURCE);
    expect(attributeProviderTask(task('archived', { status: 'archived' }), index, routeKeys)).toBeNull();
  });

  it.each([
    { name: 'a completed retry', endedAt: 400, running: false, expected: 'idle' },
    { name: 'a running retry', endedAt: 100, running: true, expected: 'running' },
    { name: 'a retry after Codex denied model access', endedAt: 100, running: true, errorMsg: CODEX_MODEL_ACCESS_DENIED_MESSAGE, expected: 'running' },
    { name: 'a clean turn after Codex denied model access', endedAt: 400, running: false, errorMsg: CODEX_MODEL_ACCESS_DENIED_MESSAGE, expected: 'idle' },
    { name: 'an unresolved precheck', endedAt: 100, running: true, preRunBlocked: true as const, expected: 'error' },
    { name: 'an unread execution failure', endedAt: 200, running: false, expected: 'error' },
    { name: 'a read execution failure', endedAt: 200, running: false, read: true, expected: 'idle' },
    { name: 'an unread credential failure', endedAt: 400, running: false, errorMsg: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] Sign in', expected: 'error' },
    { name: 'a read credential failure', endedAt: 400, running: false, read: true, errorMsg: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] Sign in', expected: 'idle' },
  ])('uses current task status after $name without clearing unread failures', ({ endedAt, running, preRunBlocked, read, errorMsg, expected }) => {
    const failure = {
      hasUnreadFailedRun: !read, hasUnreadRun: !read,
      latestFailedRun: { runId: 'old-failure', firedAt: 150, finishedAt: 200, preRunBlocked, errorMsg },
    };
    const rows = rankProviderTasks(
      [task('retry', { activeTurnStartedAt: 300, lastTurnEndedAt: endedAt })],
      new Set(running ? ['retry'] : []), new Map(), new Map(), new Map([['retry', failure]]),
    );
    expect(rows[0]?.status).toBe(expected);
    expect(providerTaskSummary(rows).status).toBe(expected);
    expect(failure.hasUnreadFailedRun).toBe(!read);
  });

  it.each([
    { name: 'a read error', attention: false, expected: 'idle' },
    { name: 'an unread error', attention: true, expected: 'error' },
    { name: 'a read error with a separate error reminder', attention: false, ownAttention: 'error' as const, expected: 'error' },
    { name: 'a read error with an unread non-failed run', attention: false, hasUnreadRun: true, expected: 'idle' },
    { name: 'a read error with an unread completion', attention: false, ownAttention: 'done' as const, expected: 'idle' },
  ])('shows $expected for $name', ({ attention, ownAttention, hasUnreadRun, expected }) => {
    const currentError = {
      sessionId: 'current-error', phase: 'error' as const, compactDetail: '', attention,
      startedAtMs: 300, lastActivityAtMs: 400, currentActionSummary: null, turnGeneration: null,
      gracefulStopState: 'none' as const, source: 'live', workflow: null,
    };
    const rows = rankProviderTasks(
      [task('current-error')], new Set(), new Map([['current-error', currentError]]),
      new Map(ownAttention ? [['current-error', ownAttention]] : []),
      new Map(hasUnreadRun ? [['current-error', { hasUnreadRun, hasUnreadFailedRun: false }]] : []),
    );
    expect(rows[0]?.status).toBe(expected);
    expect(providerTaskSummary(rows).status).toBe(expected);
  });

  it('prefers running work to its historical error and preserves worktree failures', () => {
    const rows = rankProviderTasks([task('retry'), task('worktree-failed')],
      new Set(['retry']), new Map(), new Map([['retry', 'error']]), new Map(),
      new Map([['worktree-failed', { pendingIssueConfirm: false, worktreeStatus: 'failed' }]]));
    expect(rows.map(row => [row.session.id, row.status])).toEqual([
      ['retry', 'running'], ['worktree-failed', 'error'],
    ]);
    expect(providerTaskSummary(rows).counts).toMatchObject({ running: 1, error: 1 });
  });

  it.each([
    { workerAttention: 'error', expected: 'error' },
    { workerAttention: 'awaiting', expected: 'awaiting' },
    { workerAttention: undefined, expected: 'idle' },
  ] as const)('shows $expected when a completed lead has worker attention $workerAttention', ({ workerAttention, expected }) => {
    const completed = {
      sessionId: 'lead', phase: 'completed' as const, compactDetail: '', attention: false,
      startedAtMs: 300, lastActivityAtMs: 400, currentActionSummary: null, turnGeneration: null,
      gracefulStopState: 'none' as const, source: 'live', workflow: null,
    };
    const rows = rankProviderTasks(
      [task('lead')], new Set(), new Map([['lead', completed]]), new Map([['lead', 'error']]), new Map(),
      undefined, new Map(workerAttention ? [['lead', workerAttention]] : []),
    );
    expect(rows[0]?.status).toBe(expected);
    expect(providerTaskSummary(rows).status).toBe(expected);
  });

  it('ranks active work before attention and idle using actual activity time within each tier', () => {
    const rows = rankProviderTasks([
      task('idle', { updatedAt: '2026-12-04T09:00:00Z' }),
      task('running old'),
      task('awaiting', { lastActivityAt: '2026-12-04T03:00:00Z' }),
      task('error', { lastActivityAt: '2026-12-04T01:00:00Z' }),
      task('running new', { lastActivityAt: '2026-12-04T02:00:00Z' }),
    ], new Set(['running old', 'running new']), new Map(), new Map([['awaiting', 'awaiting']]), new Map([
      ['error', { hasUnreadRun: true, hasUnreadFailedRun: true }],
    ]));
    expect(rows.map(row => [row.session.id, row.status])).toEqual([
      ['running new', 'running'], ['running old', 'running'], ['awaiting', 'awaiting'], ['error', 'error'], ['idle', 'idle'],
    ]);
    expect(providerTaskSummary(rows)).toMatchObject({ total: 5, status: 'running', count: 2 });
    expect(providerTaskSummary(rows.slice(2))).toMatchObject({ status: 'awaiting', count: 1 });
    expect(providerTaskSummary(rows.slice(3))).toMatchObject({ status: 'error', count: 1 });
    expect(providerTaskSummary(rows.slice(4))).toMatchObject({ status: 'idle', count: 1 });
  });

  it('ignores off candidates when deriving recordedRouteModel for pendingRoute next-turn label', () => {
    const index = localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self');
    const route = {
      id: 'route-with-off',
      name: 'Mixed Route',
      strategy: 'order' as const,
      candidates: [
        { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai' },
        { agentKind: 'cc' as const, model: 'claude-sonnet-4-5', providerId: 'anthropic', off: true },
      ],
    };
    const pendingTask = task('pending-route-off', {
      modelGroupBinding: {
        selection: { type: 'route', id: route.id },
        routeName: route.name,
        autoSwitch: true,
        pendingSwitch: true,
      },
    });
    expect(resolveProviderTaskNextTurn(pendingTask, index, { routes: [route] }, null)).toEqual({
      kind: 'pendingRoute',
      modelName: 'gpt-5.5',
      routing: { routeId: route.id },
    });
  });
});
