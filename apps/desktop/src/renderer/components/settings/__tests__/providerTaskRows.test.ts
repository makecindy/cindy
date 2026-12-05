import { describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { Session } from '@/lib/ccAgent.types';
import { sessionProviderSource } from '../../../../shared/sessionProviderSource';
import { providerTaskSummary, rankProviderTasks, selectProviderTasks } from '../providerTaskRows';

// Test value: production route and list selectors determine which provider badge/list
// users see (provider-settings §1). Menubar collect tests cover running attribution only,
// not archived/hidden/remote candidates or retained pool aliases. Minimum input: one
// implicit Codex route, one alias and excluded rows, plus differing status/activity times.
// Tier: unit; in-memory catalog and sessions, no host/runtime (1.44s wall clock).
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
