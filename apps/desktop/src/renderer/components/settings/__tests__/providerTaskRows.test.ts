import { describe, expect, it } from 'vitest';
import { listedSourceFolds, type ProviderView } from '@cindy/model-providers';
import { collectRemoteProviderGroups } from '@/lib/remoteProviderGroups';
import type { ProviderGroupConfig } from '../../../../shared/providerGroup';
import { modelGroupSourceKey } from '../../../../shared/modelGroups';
import type { Session } from '@/lib/ccAgent.types';
import { sessionProviderSource } from '../../../../shared/sessionProviderSource';
import { OTHER_ROUTE_TASK_SOURCE, providerTaskSummary, rankProviderTasks, selectProviderTasks, attributeProviderTask, providerTaskKey, localProviderTaskIndex, resolveProviderTaskNextTurn, type ProviderTaskRouteIndex } from '../providerTaskRows';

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
  it('shares actual/default/retained and plugin source attribution with the menubar', () => {
    expect(sessionProviderSource(task('default', { providerId: null }), providers)).toBe('openai');
    expect(sessionProviderSource(task('retained', { model: 'removed' }), providers)).toBe('openai');
    const acp = { agentKind: 'acp', providerId: 'engine', model: 'gpt-5.5' };
    expect(sessionProviderSource(acp, providers, [{ providerId: 'engine' }])).toBe('engine');
    expect(sessionProviderSource(acp, providers)).toBeNull();
  });

  it('shows a changed model alone and identifies a change of source for the same model', () => {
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
      kind: 'pendingSwitch', modelName: 'gpt-5.5',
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

  it.each(['codex', 'pi'] as const)('uses the same host-backed ACP model name for manual intent, hours exception and settled rows via the %s catalogue', (agent) => {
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
      .toEqual({ kind: 'pendingSwitch', modelName });

    const parent = { id: 'auto:openai', name: 'OpenAI' };
    const route = { id: 'src:daytime', name: 'GPT-5.5', parent, strategy: 'order' as const,
      candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: current.model, off: true }],
      exceptions: [{ when: { type: 'hours' as const, from: 9, to: 18 }, use: { type: 'route' as const, routeId: 'afternoon' } }],
    };
    const afternoon = { id: 'afternoon', name: 'Afternoon', strategy: 'order' as const,
      candidates: [{ agentKind: 'acp' as const, providerId, model }],
    };
    const bound = task('bound', { modelGroupBinding: {
      selection: { type: 'route', id: route.id }, parentId: parent.id, routeName: route.name, autoSwitch: true,
    } });
    expect(resolveProviderTaskNextTurn(bound, index, { routes: [route, afternoon] }, null, new Date(2026, 11, 7, 12).getTime()))
      .toEqual({ kind: 'sourceDisabled', routeId: afternoon.id, modelName });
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
    expect(next(null, 'remote', 'old-model')).toEqual({ kind: 'pendingSwitch', modelName: 'Remote model' });
    expect(next('remote', null)).toEqual({ kind: 'pendingSwitch', modelName: 'Local model', source: local });
    expect(next('remote', 'self')).toEqual({ kind: 'pendingSwitch', modelName: 'Local model', source: local });
    expect(next('remote')).toBeUndefined();
  });

  it('reports a disabled current source without guessing a destination or changing route weights', () => {
    const key = providerTaskKey(null, 'openai');
    const index = localProviderTaskIndex(providers, key, 'self');
    const parent = { id: 'auto:openai', name: 'OpenAI' };
    const child = {
      id: 'src:openai-child', name: 'OpenAI child', parent, strategy: 'rotate' as const, autoSwitch: false as const,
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
    expect(resolveProviderTaskNextTurn(bound, index, config, null)).toEqual({ kind: 'sourceDisabled', modelName: 'OpenAI child', routeId: child.id });
    expect(JSON.stringify(config)).toBe(before);
    expect(resolveProviderTaskNextTurn(bound, index, {
      routes: [{ ...child, candidates: child.candidates.map(candidate => ({ ...candidate, off: true })) }],
    }, null)).toBeUndefined();
    expect(resolveProviderTaskNextTurn(task('direct'), index, config, null)).toBeUndefined();
    expect(resolveProviderTaskNextTurn(bound, index, config, { target: 'codex', model: 'gpt-5.5', providerId: 'xd' }))
      .toMatchObject({ kind: 'pendingSwitch' });
  });

  it('uses the active hours target only when its eligible sources identify one model', () => {
    const index = localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self');
    const parent = { id: 'auto:openai', name: 'OpenAI' };
    const current = { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai' };
    const child = {
      id: 'src:openai-child', name: 'GPT-5.5', parent, strategy: 'rotate' as const,
      candidates: [{ ...current, off: true }, { ...current, providerId: 'xd' }],
      exceptions: [{
        when: { type: 'hours' as const, from: 21, to: 8, days: [1] },
        use: { type: 'route' as const, routeId: 'overnight' },
      }],
    };
    const overnight = {
      id: 'overnight', name: 'Overnight', strategy: 'rotate' as const,
      candidates: [{ ...current, providerId: 'xd', model: 'gpt-5.4' }],
    };
    const bound = task('bound', { modelGroupBinding: {
      selection: { type: 'route', id: child.id }, parentId: parent.id, routeName: child.name, autoSwitch: false,
    } });
    const mondayEvening = new Date(2026, 11, 7, 21).getTime();
    const tuesdayMorning = new Date(2026, 11, 8, 7).getTime();
    const tuesdayDaytime = new Date(2026, 11, 8, 8).getTime();
    const resolved = (route = overnight, now = mondayEvening) => resolveProviderTaskNextTurn(
      bound, index, { routes: [child, route] }, null, now,
    );
    expect(resolved()).toEqual({ kind: 'sourceDisabled', modelName: 'gpt-5.4', routeId: overnight.id });
    expect(resolved(overnight, tuesdayMorning)?.modelName).toBe('gpt-5.4');
    expect(resolved(overnight, tuesdayDaytime)?.modelName).toBe('GPT-5.5');
    expect(resolved({ ...overnight, candidates: [...overnight.candidates, { ...current, providerId: 'other' }] })).toBeUndefined();
    expect(resolved({ ...overnight, candidates: [current] })).toBeUndefined();
    expect(resolved({ ...overnight, candidates: [] })).toBeUndefined();
  });

  it('only shows the route preview for the disabled account of a multi-account provider', () => {
    const index = localProviderTaskIndex(providers, providerTaskKey(null, 'openai'), 'self');
    const candidate = { agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai' };
    const parent = { id: 'auto:openai', name: 'OpenAI' };
    const route = {
      id: 'src:accounts', name: 'GPT-5.5', parent, strategy: 'rotate' as const,
      candidates: [{ ...candidate, accountId: 'disabled', off: true }, { ...candidate, accountId: 'enabled' }],
    };
    const resolved = (currentAccountId?: string) => resolveProviderTaskNextTurn(task('bound', { modelGroupBinding: {
      selection: { type: 'route', id: route.id }, parentId: parent.id, routeName: route.name,
      autoSwitch: false, currentAccountId,
    } }), index, { routes: [route] }, null);
    expect(resolved('disabled')).toEqual({ kind: 'sourceDisabled', modelName: route.name, routeId: route.id });
    expect(resolved('enabled')).toBeUndefined();
    expect(resolved()).toBeUndefined();
  });

  it('uses a confirmed pending model for a remote route without borrowing the local route or link', () => {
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
    } }, index, config, null)).toEqual({ kind: 'pendingRoute', modelName: 'gpt-5.5' });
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
});
