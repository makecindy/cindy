import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMessage, RemoteSession } from '@/session/types';

const mocks = vi.hoisted(() => ({
  getItem: vi.fn<(key: string) => Promise<string | null>>(),
  setItem: vi.fn<(key: string, value: string) => Promise<void>>(),
  removeItem: vi.fn<(key: string) => Promise<void>>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: mocks.getItem,
    setItem: mocks.setItem,
    removeItem: mocks.removeItem,
  },
}));

vi.mock('expo-crypto', () => ({
  randomUUID: () => 'req-1',
}));

vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountKey: 'acct-1' }),
}));

import { forkLatestSessionReply } from '@/session/sessionListFork';

function makeSession(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id: 'sess-1',
    userId: 'u1',
    title: 'Task',
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'pi',
    effort: 'medium',
    permissionMode: 'auto',
    fastMode: false,
    status: 'active',
    agentKind: 'pi',
    userSendAt: null,
    lastActivityAt: '2026-12-28T10:00:00.000Z',
    createdAt: '2026-12-28T09:00:00.000Z',
    updatedAt: '2026-12-28T10:00:00.000Z',
    deviceLinkDeviceId: 'dev-1',
    canonicalDeviceId: 'dev-1',
    ...overrides,
  } as RemoteSession;
}

function makeMessage(overrides: Partial<RemoteMessage>): RemoteMessage {
  const id = overrides.id ?? 'm-1';
  return {
    id,
    clientId: overrides.clientId ?? id,
    sessionId: 'sess-1',
    role: 'assistant',
    content: '',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-12-28T09:00:00.000Z',
    ...overrides,
  };
}

describe('forkLatestSessionReply', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getItem.mockResolvedValue(null);
    mocks.setItem.mockResolvedValue(undefined);
    mocks.removeItem.mockResolvedValue(undefined);
  });

  it('skips persisted compactBoundary rows and forks from the previous real assistant reply', async () => {
    const forked = makeSession({ id: 'sess-forked' });
    const fork = vi.fn().mockResolvedValue(forked);
    const maker = {
      getSession: vi.fn().mockResolvedValue(makeSession()),
      listMessages: vi.fn().mockResolvedValue([
        makeMessage({
          id: 'm-compact',
          clientId: 'compact:b-1',
          role: 'assistant',
          content: '',
          agentMeta: { compactBoundary: { trigger: 'auto', turnScope: 'background' } },
          createdAt: '2026-12-28T09:05:00.000Z',
        }),
        makeMessage({
          id: 'm-err',
          clientId: 'err-1',
          role: 'error',
          content: '{"message":"boom"}',
          createdAt: '2026-12-28T09:04:00.000Z',
        }),
        makeMessage({
          id: 'm-user-2',
          clientId: 'u-2',
          role: 'user',
          content: 'follow-up',
          createdAt: '2026-12-28T09:03:00.000Z',
        }),
        makeMessage({
          id: 'm-reply',
          clientId: 'a-1',
          role: 'assistant',
          content: 'completed answer',
          createdAt: '2026-12-28T09:01:00.000Z',
        }),
      ]),
      getForkCapabilities: vi.fn().mockResolvedValue({ forkReceipts: false }),
      requestFork: vi.fn(),
      fork,
    };

    const result = await forkLatestSessionReply(maker, 'dev-1', 'sess-1', () => {}, false);

    expect(result).toEqual({ state: 'complete', session: forked });
    expect(fork).toHaveBeenCalledWith('sess-1', 'a-1');
  });
});
