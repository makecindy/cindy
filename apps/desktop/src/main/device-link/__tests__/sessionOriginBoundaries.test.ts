import { afterEach, describe, expect, it } from 'vitest';

import { buildSessionCreatedBy, parseSessionCreatedBy, resolveDispatchGroupOrigin } from '../../../shared/sessionOrigin';
import { sessionCreateToRow, sessionToCamel } from '../../localDb/mapper';
import { coerceCachedSession } from '../mirrorCacheStore';
import { projectRemoteSessionResult, setRemoteBotSessionLookup } from '../remoteBotSessionBoundary';
import {
  redactMessageRowForSharedGuest,
  redactNavRailEntryForSharedGuest,
  redactSessionRowForSharedGuest,
  redactSharedGuestPush,
} from '../sharedTaskMessageOrigin';

afterEach(() => {
  setRemoteBotSessionLookup(null);
});

describe('session-level origin persistence and privacy boundaries', () => {
  it('removes route attribution from shared guest history and message pushes', () => {
    const content = JSON.stringify({ handoff: 'Continue task', attribution: {
      by: 'provider-group', reason: 'quota_rebalance',
      from: { agentDeviceId: 'private-device' }, to: { agentDeviceId: 'studio' },
    } });
    const message = { id: 'switch-1', role: 'agent_switch', content, agentMeta: null };
    const history = redactMessageRowForSharedGuest(message);
    expect(JSON.parse(history.content)).toEqual({ handoff: 'Continue task' });
    expect(message.content).toBe(content);
    expect(redactSharedGuestPush('local-db:messages:created', { sessionId: 'shared-1', message }))
      .toEqual({ sessionId: 'shared-1', message: history });
    expect(redactMessageRowForSharedGuest({ ...message, content: JSON.parse(content) }).content)
      .toEqual({ handoff: 'Continue task' });
  });
  it('strips senderMessageClientId from both session and orca origins for shared-task guests', () => {
    const sessionMsg = {
      id: 'm-session',
      role: 'user',
      content: 'handoff',
      agentMeta: {
        origin: {
          kind: 'session',
          senderSessionId: 'private-task',
          senderMessageClientId: 'private-turn-1',
          senderSessionTitle: 'Private',
        },
      },
    };
    const orcaMsg = {
      id: 'm-orca',
      role: 'user',
      content: JSON.stringify({ orcaSource: 'worker', content: 'done' }),
      agentMeta: {
        origin: {
          kind: 'orca',
          senderLabel: 'QA',
          senderSessionId: 'worker-secret',
          senderMessageClientId: 'worker-turn-9',
        },
      },
    };
    const redactedSession = redactMessageRowForSharedGuest(sessionMsg);
    const redactedOrca = redactMessageRowForSharedGuest(orcaMsg);
    expect((redactedSession.agentMeta as { origin: unknown }).origin).toEqual({ kind: 'session' });
    expect((redactedOrca.agentMeta as { origin: unknown }).origin).toEqual({ kind: 'orca', senderLabel: 'QA' });
    const orcaAnchorOnly = redactMessageRowForSharedGuest({
      id: 'm-orca-anchor',
      role: 'user',
      content: 'done',
      agentMeta: { origin: { kind: 'orca', senderLabel: 'QA', senderMessageClientId: 'worker-turn-9' } },
    });
    expect((orcaAnchorOnly.agentMeta as { origin: unknown }).origin).toEqual({ kind: 'orca', senderLabel: 'QA' });
  });

  it('redacts account-level and cross-project memoryReads for shared guests while keeping project reads', () => {
    const mixed = {
      id: 'm-reads-mixed',
      role: 'assistant',
      content: 'Checked',
      agentMeta: {
        memoryReads: [
          { key: 'user_secret.md', title: 'Private Account Note', scope: 'user' },
          { key: 'other_repo.md', title: 'Other Project Note' },
          { key: 'project_rule.md', title: 'Repo Rule', scope: 'project' },
        ],
      },
    };
    const redactedMixed = redactMessageRowForSharedGuest(mixed);
    expect(redactedMixed.agentMeta).toEqual({
      memoryReads: [{ key: 'project_rule.md', title: 'Repo Rule', scope: 'project' }],
    });

    const userOnly = {
      id: 'm-reads-user',
      role: 'assistant',
      content: 'Checked',
      agentMeta: {
        memoryReads: [{ key: 'user_secret.md', title: 'Private Account Note', scope: 'user' }],
      },
    };
    expect(redactMessageRowForSharedGuest(userOnly).agentMeta).toEqual({});

    const projectOnly = {
      id: 'm-reads-project',
      role: 'assistant',
      content: 'Checked',
      agentMeta: {
        memoryReads: [{ key: 'project_rule.md', title: 'Repo Rule', scope: 'project' }],
      },
    };
    expect(redactMessageRowForSharedGuest(projectOnly)).toBe(projectOnly);
  });

  it('derives the group name from the active dispatch record after renames and never borrows a name across groups', () => {
    const named = buildSessionCreatedBy({ sessionId: 'parent', groupId: 'alpha', groupName: 'Alpha Old' });
    const idOnly = parseSessionCreatedBy(JSON.stringify({ kind: 'session', sessionId: 'legacy', groupId: 'alpha' }));
    const nameOnly = parseSessionCreatedBy(JSON.stringify({ kind: 'session', sessionId: 'legacy', groupName: 'Alpha Old' }));

    expect(resolveDispatchGroupOrigin(undefined, { groupId: 'alpha', name: 'Alpha New' }, named))
      .toEqual({ groupId: 'alpha', groupName: 'Alpha New' });
    expect(resolveDispatchGroupOrigin(undefined, { groupId: 'beta', name: '   ' }, named)).toEqual({ groupId: 'beta' });
    expect(resolveDispatchGroupOrigin(undefined, { groupId: 'beta', name: '' }, named)).toEqual({ groupId: 'beta' });
    expect(resolveDispatchGroupOrigin('buddy', { groupId: 'beta', name: ' \n ' }, named)).toEqual({});

    expect(resolveDispatchGroupOrigin(undefined, undefined, idOnly)).toEqual({ groupId: 'alpha' });
    expect(resolveDispatchGroupOrigin(undefined, { groupId: 'beta', name: 'Beta' }, idOnly))
      .toEqual({ groupId: 'beta', groupName: 'Beta' });
    expect(resolveDispatchGroupOrigin(undefined, undefined, nameOnly)).toEqual({});
    expect(resolveDispatchGroupOrigin('buddy', undefined, named)).toEqual({});
  });

  it('only attributes buddy tasks to the active group and never turns a display name into an owner', () => {
    const prior = buildSessionCreatedBy({ sessionId: 'parent', groupId: 'old', groupName: 'Previous' });
    const active = { groupId: 'current', name: '  Design\nTeam ' };
    expect(resolveDispatchGroupOrigin('buddy', active, prior)).toEqual({ groupName: 'Design Team' });
    expect(resolveDispatchGroupOrigin('buddy', undefined, prior)).toEqual({});
    expect(resolveDispatchGroupOrigin(undefined, undefined, prior)).toEqual({ groupId: 'old', groupName: 'Previous' });
    expect(resolveDispatchGroupOrigin(undefined, { groupId: 'new' }, prior)).toEqual({ groupId: 'new' });
    const buddy = buildSessionCreatedBy({ sessionId: 'child', botId: 'buddy', groupName: active.name });
    expect(resolveDispatchGroupOrigin(undefined, undefined, buddy)).toEqual({});
    expect(buildSessionCreatedBy({ sessionId: 'plain', groupName: 'Unowned' })).toEqual({ kind: 'session', sessionId: 'plain' });
  });

  it('round-trips createdBySession through mapper without touching parentSessionId and tolerates corrupted JSON', () => {
    const origin = buildSessionCreatedBy({
      sessionId: 'origin-task-1',
      messageClientId: ' origin-turn-7 ',
      title: 'Fix sidebar\n\rbugs',
      botId: 'bot-1',
      botName: 'Alex',
    });
    expect(origin).toEqual({
      kind: 'session',
      sessionId: 'origin-task-1',
      messageClientId: 'origin-turn-7',
      title: 'Fix sidebar bugs',
      botId: 'bot-1',
      botName: 'Alex',
    });

    const row = sessionCreateToRow('child-task', {
      title: 'Follow up PR',
      model: 'claude-sonnet-4-6',
      createdBySession: origin,
    }, 1_700_000_000_000);

    expect(row.parentSessionId).toBeNull();
    expect(typeof row.createdBySession).toBe('string');

    const camel = sessionToCamel({
      ...row,
      totalTokenUsage: 0,
      totalCostUsd: 0,
      totalCostUsdIsApproximate: false,
      totalCostCurrency: null,
      totalCostAmount: 0,
      totalCostIsApproximate: false,
      contextTokens: 0,
      contextWindow: 0,
      fastMode: false,
      planModeEnabled: false,
      clearedAt: null,
      pinnedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      hiddenAt: null,
      notificationsMuted: false,
      userSendAt: null,
      lastActivityAt: null,
      sideChatPromoted: false,
      orcaRole: null,
      parentSessionId: null,
      forkedAtMessageId: null,
      worktreePath: null,
      usedProjectContext: false,
      extraDirs: '[]',
      writableDirs: '[]',
      remoteHostId: null,
      agentDeviceId: null,
      orcaRemoteLead: null,
      activeTurnStartedAt: null,
      activeTurnPid: null,
      lastTurnEndedAt: null,
      listPreview: null,
      listPreviewRole: null,
      listMessageCount: null,
      scheduledModelBaseline: null,
      summary: null,
      messageCount: 1,
    } as Parameters<typeof sessionToCamel>[0]);

    expect(camel.parentSessionId).toBeNull();
    expect(camel.createdBySession).toEqual(origin);
    expect(parseSessionCreatedBy('{broken-json')).toBeNull();
    expect(parseSessionCreatedBy({ kind: 'session', sessionId: '' })).toBeNull();
  });

  it('strips createdBySession, orcaRemoteLead, and modelGroupBinding from shared-task guest reads and pushes', () => {
    const row = {
      id: 'shared-1',
      title: 'Shared task',
      createdBySession: { kind: 'session', sessionId: 'private-task', title: 'Private plan', botId: 'buddy', groupName: 'Private group' },
      orcaRemoteLead: {
        leadDeviceId: 'dev-a',
        leadDeviceName: 'Office Mac',
        leadSessionId: 'lead-1',
        leadTitle: 'Secret team',
        workerLabel: 'worker-a',
      },
      modelGroupCurrentBinding: { currentSelection: { type: 'route', id: 'private-route' } },
      modelGroupBinding: {
        selection: { type: 'route', id: 'private-route' },
        routeName: 'Private Pool',
        autoSwitch: true,
      },
      runtimeLastRouteChange: {
        at: '2026-11-28T10:00:00.000Z',
        by: 'model-group',
        reason: 'provider_safety_refusal',
        from: { agentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null },
        to: { agentKind: 'codex', model: 'gpt-5.6', providerId: 'openai', agentDeviceId: 'mac-studio' },
      },
    };
    const redactedRow = redactSessionRowForSharedGuest(row);
    expect(redactedRow).toMatchObject({
      id: 'shared-1',
      createdBySession: null,
      orcaRemoteLead: null,
    });
    expect(redactedRow).not.toHaveProperty('modelGroupBinding');
    expect(redactedRow).not.toHaveProperty('modelGroupCurrentBinding');
    expect(redactedRow).not.toHaveProperty('runtimeLastRouteChange');
    expect(redactSharedGuestPush('local-db:sessions:created', { session: row })).toEqual({
      session: { id: 'shared-1', title: 'Shared task', createdBySession: null, orcaRemoteLead: null },
    });
    expect(redactSharedGuestPush('local-db:sessions:patched', {
      sessionId: 'shared-1',
      patch: {
        createdBySession: row.createdBySession,
        modelGroupBinding: row.modelGroupBinding,
        modelGroupCurrentBinding: row.modelGroupCurrentBinding,
        runtimeLastRouteChange: row.runtimeLastRouteChange,
      },
    })).toEqual({ sessionId: 'shared-1', patch: { createdBySession: null } });
  });

  it('preserves valid orcaRemoteLead and createdBySession in offline mirror cache and drops invalid payloads', () => {
    const valid = coerceCachedSession({
      id: 's1',
      status: 'active',
      title: 'Task',
      orcaRemoteLead: {
        leadDeviceId: 'dev-a',
        leadDeviceName: 'Studio',
        leadSessionId: 'lead-1',
        leadTitle: 'Release',
        workerLabel: 'w1',
      },
      createdBySession: {
        kind: 'session',
        sessionId: 'dev-a::parent-1',
        messageClientId: 'parent-turn-3',
        title: 'Triage',
        deviceId: 'dev-a',
        deviceName: 'Studio',
        botId: 'buddy',
        groupName: 'Design Team',
      },
    });
    expect(valid?.orcaRemoteLead).toMatchObject({ leadDeviceId: 'dev-a', workerLabel: 'w1' });
    expect(valid?.createdBySession).toMatchObject({
      kind: 'session',
      sessionId: 'dev-a::parent-1',
      messageClientId: 'parent-turn-3',
      deviceName: 'Studio',
      botId: 'buddy',
      groupName: 'Design Team',
    });

    const invalid = coerceCachedSession({
      id: 's2',
      status: 'active',
      title: 'Task',
      orcaRemoteLead: { bogus: true },
      createdBySession: { kind: 'other', sessionId: 'x' },
    });
    expect(invalid).not.toHaveProperty('orcaRemoteLead');
    expect(invalid).not.toHaveProperty('createdBySession');
  });

  it('omits hidden/background createdBySession on list channels while keeping background on exact-ID reads and failing closed on incomplete batches', async () => {
    setRemoteBotSessionLookup(async (id) => (
      id === 'hidden-owner' ? 'hidden'
        : id === 'hidden-companion' ? 'background'
          : 'ordinary'
    ));
    const deniedOriginRow = {
      id: 'visible-1',
      createdBySession: { kind: 'session', sessionId: 'hidden-owner', title: 'Denied' },
    };
    const backgroundCompanionOriginRow = {
      id: 'visible-bg',
      createdBySession: { kind: 'session', sessionId: 'hidden-companion', title: 'Hidden companion' },
    };
    const visibleOriginRow = {
      id: 'visible-2',
      createdBySession: { kind: 'session', sessionId: 'ordinary-origin', title: 'Public' },
    };
    const crossDeviceOriginRow = {
      id: 'visible-3',
      createdBySession: { kind: 'session', sessionId: 'other-device::hidden-companion', title: 'Remote', deviceId: 'other-device' },
    };

    const listed = await projectRemoteSessionResult('local-db:sessions:list', [
      deniedOriginRow,
      backgroundCompanionOriginRow,
      visibleOriginRow,
      crossDeviceOriginRow,
    ]) as Array<Record<string, unknown>>;

    expect(listed).toEqual([
      { id: 'visible-1' },
      { id: 'visible-bg' },
      visibleOriginRow,
      crossDeviceOriginRow,
    ]);
    expect(await projectRemoteSessionResult('local-db:sessions:get', deniedOriginRow)).toEqual({ id: 'visible-1' });
    expect(await projectRemoteSessionResult('local-db:sessions:get', backgroundCompanionOriginRow)).toEqual(backgroundCompanionOriginRow);

    setRemoteBotSessionLookup(
      async () => 'ordinary',
      async () => new Map([['visible-2', 'ordinary']]),
    );
    expect(await projectRemoteSessionResult('local-db:sessions:list', [visibleOriginRow])).toEqual([{ id: 'visible-2' }]);
  });

  it('redacts private host origin metadata from nav-index entries for shared task guests', () => {
    const privateSessionEntry = {
      id: 'u-session',
      preview: 'Delegated question',
      isOwn: false,
      sender: {
        sourceDevice: { deviceId: 'mac-owner', deviceName: 'Owner Mac', platform: 'desktop' },
        sourcePlugin: { pluginId: 'feishu-relay', name: 'Feishu', relay: { im: 'feishu' } },
        hookSource: { im: 'feishu', sender: 'private-colleague' },
        automationOrigin: {
          kind: 'session',
          senderSessionId: 'private-task-1',
          senderSessionTitle: 'Secret Roadmap',
          senderBotId: 'bot-9',
        },
        sharedAuthorName: 'Guest Bob',
        createdAt: '2026-12-09T10:00:00.000Z',
      },
    };
    expect(redactNavRailEntryForSharedGuest(privateSessionEntry)).toEqual({
      id: 'u-session',
      preview: 'Delegated question',
      isOwn: false,
      sender: {
        automationOrigin: { kind: 'session' },
        sharedAuthorName: 'Guest Bob',
        createdAt: '2026-12-09T10:00:00.000Z',
      },
    });

    const schedulerEntry = {
      id: 'u-sched',
      preview: 'Daily run',
      isOwn: false,
      sender: {
        automationOrigin: {
          kind: 'scheduler',
          scheduleId: 'sched-secret',
          scheduleName: 'Private Cron',
          runId: 'run-42',
        },
      },
    };
    expect(redactNavRailEntryForSharedGuest(schedulerEntry)).toEqual({
      id: 'u-sched',
      preview: 'Daily run',
      isOwn: false,
      sender: {
        automationOrigin: { kind: 'scheduler' },
      },
    });

    const orcaEntry = {
      id: 'u-orca',
      preview: 'Worker report',
      isOwn: false,
      orcaSource: 'worker',
      sender: {
        automationOrigin: {
          kind: 'session',
          orca: true,
          orcaSenderLabel: 'Backend',
          senderSessionId: 'worker-secret-id',
        },
      },
    };
    expect(redactNavRailEntryForSharedGuest(orcaEntry)).toEqual({
      id: 'u-orca',
      preview: 'Worker report',
      isOwn: false,
      orcaSource: 'worker',
      sender: {
        automationOrigin: { kind: 'session', orca: true, orcaSenderLabel: 'Backend' },
      },
    });

    const cleanEntry = {
      id: 'u-clean',
      preview: 'Plain question',
      isOwn: true,
      sender: { createdAt: '2026-12-09T10:00:00.000Z' },
    };
    expect(redactNavRailEntryForSharedGuest(cleanEntry)).toBe(cleanEntry);
  });
});
