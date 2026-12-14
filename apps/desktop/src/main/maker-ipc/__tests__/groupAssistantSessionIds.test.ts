import { describe, expect, it, vi } from 'vitest';
import { createChatServerAgentTools } from '../chatServerAgentTools.js';
import { createGroupAssistantTasks } from '../groupAssistantTask.js';
import {
  collectGroupAssistantSessionIds,
  createGroupAssistantSessionIdsLookup,
  findAssistantSessionRoomId,
} from '../groupAssistantSessionIdsCore.js';
import type {
  ChatAssistantSessionRecord,
  ChatLiveTaskCardRecord,
  ChatPendingTaskCardRecord,
  ChatPrivateTaskReturnRecord,
} from '../chatServerWorkspaces.js';

describe('createGroupAssistantTasks session history retention', () => {
  it('preserves previous sessionIds across projectDir switches, deduplicates, and caps history at 50', async () => {
    let stored: Record<string, ChatAssistantSessionRecord> = {};
    let dir = '/repo/0';
    let counter = 0;
    const tasks = createGroupAssistantTasks({
      current: () => true,
      store: () => ({
        read: () => ({ ...stored }),
        save: (value) => { stored = value; },
      }),
      folders: {
        forWork: vi.fn(async () => ({ auto: false, dir, continueConversation: false })),
        registered: vi.fn(async () => true),
      },
      groupChannel: () => 'Group',
      ensureSession: vi.fn(async ({ sessionId }) => ({
        ok: true as const,
        sessionId: sessionId ?? `group-sess-${++counter}`,
        created: !sessionId,
      })),
    });

    const first = await tasks.forRequest({ id: 'room-1', name: 'Dev Group' }, () => true);
    expect(first.sessionId).toBe('group-sess-1');
    expect(first.sessionChanged).toBe(true);

    const sameDir = await tasks.forRequest({ id: 'room-1', name: 'Dev Group' }, () => true);
    expect(sameDir.sessionId).toBe('group-sess-1');
    expect(sameDir.sessionChanged).toBeUndefined();

    dir = '/repo/1';
    const second = await tasks.forRequest({ id: 'room-1', name: 'Dev Group' }, () => true);
    expect(second.sessionId).toBe('group-sess-2');
    expect(second.sessionChanged).toBe(true);
    expect(stored['room-1']?.previousSessionIds).toEqual(['group-sess-1']);

    for (let i = 2; i <= 55; i += 1) {
      dir = `/repo/${i}`;
      await tasks.forRequest({ id: 'room-1', name: 'Dev Group' }, () => true);
    }
    expect(stored['room-1']?.sessionId).toBe('group-sess-56');
    expect(stored['room-1']?.previousSessionIds).toHaveLength(50);
    expect(stored['room-1']?.previousSessionIds?.[0]).toBe('group-sess-55');
    expect(stored['room-1']?.previousSessionIds?.includes('group-sess-56')).toBe(false);
  });
});

describe('collectGroupAssistantSessionIds', () => {
  const ROOM_A = '00000000-0000-4000-8000-000000000001';
  const ROOM_B = '00000000-0000-4000-8000-000000000002';
  const ASSISTANT = '00000000-0000-4000-8000-000000000010';
  const PARTNER = '00000000-0000-4000-8000-000000000020';

  it('collects current, thread, previous, committed card, pending card, and private opener sessions while excluding local partners', () => {
    const assistants: Record<string, ChatAssistantSessionRecord> = {
      [ROOM_A]: {
        sessionId: 'main-current',
        resolved: true,
        projectDir: '/repo/b',
        previousSessionIds: ['main-prev'],
      },
      [`${ROOM_A}:thread:t1`]: {
        sessionId: 'thread-current',
        resolved: true,
        projectDir: '/repo/b',
        previousSessionIds: ['thread-prev'],
      },
      [ROOM_B]: {
        sessionId: 'other-room-main',
        resolved: true,
        projectDir: '/repo/other',
      },
    };
    const cards: Record<string, ChatLiveTaskCardRecord> = {
      c1: {
        roomId: ROOM_A,
        botId: ASSISTANT,
        requesterId: null,
        taskId: 'card-local',
        deviceId: 'dev-self',
        title: 'Local card',
        requesterName: 'Owner',
        botName: 'Cindy',
        state: 'running',
        threadRootId: null,
        revision: 1,
        createdAt: 1,
      },
      c2: {
        roomId: ROOM_A,
        botId: ASSISTANT,
        requesterId: null,
        taskId: 'card-remote',
        deviceId: 'dev-other',
        title: 'Remote card',
        requesterName: 'Owner',
        botName: 'Cindy',
        state: 'running',
        threadRootId: null,
        revision: 1,
        createdAt: 1,
      },
      c3: {
        roomId: ROOM_A,
        botId: PARTNER,
        requesterId: null,
        taskId: 'partner-card',
        openerTaskId: 'main-current',
        deviceId: 'dev-self',
        title: 'Partner card',
        requesterName: 'Owner',
        botName: 'Mimi',
        state: 'running',
        threadRootId: null,
        revision: 1,
        createdAt: 1,
      },
    };
    const pending: Record<string, ChatPendingTaskCardRecord> = {
      p1: {
        taskId: 'pending-child',
        openerTaskId: 'main-prev',
        deviceId: 'dev-self',
        createdAt: 1,
        target: { roomId: ROOM_A, botId: ASSISTANT, requesterId: null },
        turns: [],
        answers: [],
      },
      p2: {
        taskId: 'pending-remote',
        openerTaskId: 'main-current',
        deviceId: 'dev-other',
        createdAt: 1,
        target: null,
        reply: {
          roomId: ROOM_A,
          botId: ASSISTANT,
          requesterId: null,
          threadRootId: null,
          taskId: 'pending-remote',
          deviceId: 'dev-other',
          title: 'Pending remote',
          requesterName: 'Owner',
          botName: 'Cindy',
          state: 'running',
          executionId: 'exec-1',
          epoch: 1,
        },
        turns: [],
        answers: [],
      },
      pPartner: {
        taskId: 'pending-partner',
        openerTaskId: 'partner-lane',
        deviceId: 'dev-self',
        createdAt: 1,
        target: { roomId: ROOM_A, botId: PARTNER, requesterId: null },
        turns: [],
        answers: [],
      },
    };
    const privateOpeners: Record<string, ChatPrivateTaskReturnRecord> = {
      'private-silent': {
        openerTaskId: 'thread-prev',
        deviceId: 'dev-self',
        createdAt: 1,
        target: { roomId: ROOM_A, botId: ASSISTANT, requesterId: null },
      },
      'private-other-room': {
        openerTaskId: 'other-room-main',
        deviceId: 'dev-self',
        createdAt: 1,
        target: { roomId: ROOM_B, botId: ASSISTANT, requesterId: null },
      },
    };

    const result = collectGroupAssistantSessionIds({
      roomId: ROOM_A,
      assistantActorId: ASSISTANT,
      selfDeviceId: 'dev-self',
      isLocalBot: (botId) => botId === PARTNER,
      readAssistantSessions: () => assistants,
      readTaskCards: () => cards,
      readPendingCards: () => pending,
      readPrivateOpeners: () => privateOpeners,
    });

    expect(result).toEqual([
      'card-local',
      'dev-other::card-remote',
      'dev-other::pending-remote',
      'main-current',
      'main-prev',
      'pending-child',
      'private-silent',
      'thread-current',
      'thread-prev',
    ]);
  });

  it('matches both active and previous assistant sessions in findAssistantSessionRoomId', () => {
    const records: Record<string, ChatAssistantSessionRecord> = {
      [ROOM_A]: { sessionId: 'main-2', projectDir: '/repo/b', previousSessionIds: ['main-1'] },
      [`${ROOM_B}:thread:t9`]: { sessionId: 'thread-2', projectDir: null, previousSessionIds: ['thread-1'] },
    };
    expect(findAssistantSessionRoomId(records, 'main-2')).toBe(ROOM_A);
    expect(findAssistantSessionRoomId(records, 'main-1')).toBe(ROOM_A);
    expect(findAssistantSessionRoomId(records, 'thread-1')).toBe(ROOM_B);
    expect(findAssistantSessionRoomId(records, 'unknown')).toBeUndefined();
  });

  it('resolves previousSessionIds in chatServerAgentTools defaultGroupForSession and resolveSessionGroupBinding', () => {
    const THREAD_ROOT = '00000000-0000-4000-8000-000000000099';
    const tools = createChatServerAgentTools({
      ensureReady: async () => {},
      ensureAssistantSessionsReady: async () => {},
      selfId: () => '00000000-0000-4000-8000-000000000003',
      supportsMessageSearch: () => false,
      caps: () => ({
        independentReplies: false,
        supportsMemberMentionAll: false,
        supportsMentionAudiences: false,
        supportsPersonalMentionHistory: false,
      }),
      assistantActorId: () => ASSISTANT,
      localBot: () => undefined,
      isHiddenRoom: () => false,
      api: async () => [] as never,
      postMessage: async () => ({} as never),
      postReaction: async () => ({} as never),
      changed: () => {},
      recentSnapshot: async () => ({} as never),
      quoteSnapshot: async () => ({} as never),
      projection: {
        memberName: () => '',
        shownMessages: (messages) => messages,
        isAssistant: () => false,
      },
      assistantSessions: () => ({
        [ROOM_A]: { sessionId: 'main-2', previousSessionIds: ['main-1'] },
        [`${ROOM_B}:thread:${THREAD_ROOT}`]: { sessionId: 'thread-2', previousSessionIds: ['thread-1'] },
      }),
    });

    expect(tools.defaultGroupForSession('main-1')).toBe(ROOM_A);
    expect(tools.defaultGroupForSession('main-2')).toBe(ROOM_A);
    expect(tools.resolveSessionGroupBinding('thread-1')).toEqual({
      groupId: ROOM_B,
      threadRootId: THREAD_ROOT,
      sender: 'assistant',
    });
  });

  it('reserves capacity for current sessions and active tasks before backfilling previousSessionIds past the 200 cap', () => {
    const previousSessionIds = Array.from({ length: 210 }, (_, index) =>
      `000-hist-${String(index).padStart(3, '0')}`,
    );
    const assistantSessions: Record<string, ChatAssistantSessionRecord> = {
      [ROOM_A]: {
        sessionId: 'zzz-main-current',
        projectDir: '/repo/a',
        previousSessionIds,
      },
      [`${ROOM_A}:thread:t1`]: {
        sessionId: 'zzz-thread-current',
        projectDir: null,
        previousSessionIds: ['000-thread-hist-000'],
      },
    };
    const taskCards: Record<string, ChatLiveTaskCardRecord> = {
      live: {
        messageId: 'm-live',
        roomId: ROOM_A,
        botId: ASSISTANT,
        taskId: 'zzz-card-live',
        deviceId: null,
        requesterId: 'user-1',
        title: 'Live card',
        requesterName: 'User',
        botName: 'Cindy',
        state: 'running',
        threadRootId: null,
        revision: 1,
        createdAt: 1,
      },
    };
    const pendingCards: Record<string, ChatPendingTaskCardRecord> = {
      'zzz-pending-live': {
        taskId: 'zzz-pending-live',
        openerTaskId: '000-hist-001',
        deviceId: null,
        createdAt: 2,
        target: { roomId: ROOM_A, botId: 'remote-bot', requesterId: null },
        turns: [],
        answers: [],
      },
    };
    const privateOpeners: Record<string, ChatPrivateTaskReturnRecord> = {
      'zzz-private-live': {
        openerTaskId: 'zzz-main-current',
        deviceId: null,
        createdAt: 3,
        target: { roomId: ROOM_A, botId: ASSISTANT, requesterId: null },
      },
    };

    const result = collectGroupAssistantSessionIds({
      roomId: ROOM_A,
      assistantActorId: ASSISTANT,
      selfDeviceId: 'dev-local',
      isLocalBot: () => false,
      readAssistantSessions: () => assistantSessions,
      readTaskCards: () => taskCards,
      readPendingCards: () => pendingCards,
      readPrivateOpeners: () => privateOpeners,
    });

    expect(result).toHaveLength(200);
    expect(result).toContain('zzz-main-current');
    expect(result).toContain('zzz-thread-current');
    expect(result).toContain('zzz-card-live');
    expect(result).toContain('zzz-pending-live');
    expect(result).toContain('zzz-private-live');
  });

  it('reuses a single snapshot read across multiple rooms in createGroupAssistantSessionIdsLookup and survives throwing stores', () => {
    const readAssistantSessions = vi.fn((): Record<string, ChatAssistantSessionRecord> => ({
      [ROOM_A]: { sessionId: 'main-a', projectDir: null, previousSessionIds: ['prev-a'] },
      [ROOM_B]: { sessionId: 'main-b', projectDir: null },
    }));
    const readTaskCards = vi.fn((): Record<string, ChatLiveTaskCardRecord> => ({
      c1: {
        messageId: 'm1',
        roomId: ROOM_A,
        botId: ASSISTANT,
        taskId: 'card-a',
        deviceId: null,
        requesterId: 'u1',
        title: 'Card A',
        requesterName: 'User',
        botName: 'Cindy',
        state: 'running',
        threadRootId: null,
        revision: 1,
        createdAt: 1,
      },
    }));
    const readPendingCards = vi.fn((): Record<string, ChatPendingTaskCardRecord> => ({
      'pending-b': {
        taskId: 'pending-b',
        openerTaskId: 'main-b',
        deviceId: null,
        createdAt: 2,
        target: { roomId: ROOM_B, botId: ASSISTANT, requesterId: null },
        turns: [],
        answers: [],
      },
    }));
    const readPrivateOpeners = vi.fn((): Record<string, ChatPrivateTaskReturnRecord> => ({
      'private-a': {
        openerTaskId: 'main-a',
        deviceId: null,
        createdAt: 3,
        target: { roomId: ROOM_A, botId: ASSISTANT, requesterId: null },
      },
    }));

    const lookup = createGroupAssistantSessionIdsLookup({
      assistantActorId: ASSISTANT,
      selfDeviceId: 'dev-local',
      isLocalBot: () => false,
      readAssistantSessions,
      readTaskCards,
      readPendingCards,
      readPrivateOpeners,
    });

    expect(lookup(ROOM_A)).toEqual(['card-a', 'main-a', 'prev-a', 'private-a']);
    expect(lookup(ROOM_B)).toEqual(['main-b', 'pending-b']);
    expect(lookup('00000000-0000-4000-8000-000000000099')).toEqual([]);
    expect(readAssistantSessions).toHaveBeenCalledTimes(1);
    expect(readTaskCards).toHaveBeenCalledTimes(1);
    expect(readPendingCards).toHaveBeenCalledTimes(1);
    expect(readPrivateOpeners).toHaveBeenCalledTimes(1);

    const resilientLookup = createGroupAssistantSessionIdsLookup({
      assistantActorId: ASSISTANT,
      selfDeviceId: 'dev-local',
      isLocalBot: () => false,
      readAssistantSessions: () => { throw new Error('no userData'); },
      readTaskCards: () => { throw new Error('no userData'); },
      readPendingCards: () => { throw new Error('no userData'); },
      readPrivateOpeners: () => { throw new Error('no userData'); },
    });
    expect(resilientLookup(ROOM_A)).toEqual([]);
  });

  it('refreshes the shared snapshot when getRevision advances mid-list', () => {
    let revision = 0;
    let sessions: Record<string, ChatAssistantSessionRecord> = {
      [ROOM_A]: { sessionId: 'main-a-1', projectDir: null },
      [ROOM_B]: { sessionId: 'main-b-1', projectDir: null },
    };
    const readAssistantSessions = vi.fn(() => sessions);
    const readTaskCards = vi.fn((): Record<string, ChatLiveTaskCardRecord> => ({}));

    const lookup = createGroupAssistantSessionIdsLookup({
      assistantActorId: ASSISTANT,
      selfDeviceId: 'dev-local',
      isLocalBot: () => false,
      readAssistantSessions,
      readTaskCards,
      getRevision: () => revision,
    });

    expect(lookup(ROOM_A)).toEqual(['main-a-1']);
    expect(lookup(ROOM_B)).toEqual(['main-b-1']);
    expect(readAssistantSessions).toHaveBeenCalledTimes(1);

    sessions = {
      [ROOM_A]: { sessionId: 'main-a-1', projectDir: null },
      [ROOM_B]: { sessionId: 'main-b-2', projectDir: '/repo/new', previousSessionIds: ['main-b-1'] },
    };
    revision += 1;

    expect(lookup(ROOM_B)).toEqual(['main-b-1', 'main-b-2']);
    expect(lookup(ROOM_A)).toEqual(['main-a-1']);
    expect(readAssistantSessions).toHaveBeenCalledTimes(2);
  });
});
