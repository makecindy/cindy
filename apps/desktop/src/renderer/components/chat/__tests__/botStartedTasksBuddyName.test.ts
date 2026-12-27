import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '@/hooks/useCCAgentChat';
import { collectBotStartedTasks, currentBuddyName, pickSessionPrLink } from '../BotStartedTasks';
import type { PrStatusResult } from '@/lib/gitContext.types';

type Bots = Parameters<typeof currentBuddyName>[2];
const bots = (([
  { id: 'bot-1', name: 'Muffin', sessions: [{ id: 'session-1', role: 'canonical' }] },
]) as unknown) as Bots;

describe('pickSessionPrLink', () => {
  const okStatus = (prNumber: number, status: Extract<PrStatusResult, { ok: true }>['status'] = 'open'): PrStatusResult => ({
    ok: true, owner: 'cyancity', repo: 'cindy', prNumber, status,
    title: `PR ${prNumber}`, htmlUrl: `https://github.com/cyancity/cindy/pull/${prNumber}`,
    branch: 'feat/x', unresolvedCount: 0,
  });

  it('returns the lowest-numbered successful PR with its real URL', () => {
    const statuses = new Map<string, PrStatusResult>([
      ['b', okStatus(12)],
      ['a', okStatus(3, 'draft')],
      ['bad', { ok: false, owner: 'cyancity', repo: 'cindy', prNumber: 1, reason: 'not-found' }],
    ]);
    expect(pickSessionPrLink(statuses)).toEqual({
      prNumber: 3,
      htmlUrl: 'https://github.com/cyancity/cindy/pull/3',
      status: 'draft',
    });
  });

  it('returns null when there is no successful PR status', () => {
    expect(pickSessionPrLink(new Map())).toBeNull();
    expect(pickSessionPrLink(new Map<string, PrStatusResult>([
      ['bad', { ok: false, owner: 'o', repo: 'r', prNumber: 9, reason: 'gh-not-logged-in' }],
    ]))).toBeNull();
  });
});

describe('currentBuddyName', () => {
  it('uses the current name for a buddy chat on this computer', () => {
    expect(currentBuddyName('session-1', true, bots)).toBe('Muffin');
  });

  it('matches a bare canonical id after a device prefix', () => {
    expect(currentBuddyName('remote-mac::session-1', true, bots)).toBe('Muffin');
  });

  it('keeps the remote title when the session belongs to another computer', () => {
    expect(currentBuddyName('remote-mac::session-1', false, bots)).toBeNull();
    expect(currentBuddyName('session-1', false, bots)).toBeNull();
  });

  it('returns null for an unknown session', () => {
    expect(currentBuddyName('session-other', true, bots)).toBeNull();
    expect(currentBuddyName(undefined, true, bots)).toBeNull();
  });
});

describe('collectBotStartedTasks', () => {
  it('marks wake_kind=provisioning receipts as created tasks', () => {
    const turn = [
      {
        role: 'tool_use',
        toolName: 'cindy_helper__send_to_session',
        toolUseId: 'tu-1',
        toolInput: { use_worktree: true },
      },
      {
        role: 'tool_result',
        toolUseId: 'tu-1',
        content: JSON.stringify({
          ok: true,
          target_session_id: 'remote-mac::prov-1',
          target_title: '大仓修复',
          wake_kind: 'provisioning',
          worktree_status: 'provisioning',
        }),
      },
    ] as unknown as ChatMessage[];
    expect(collectBotStartedTasks(turn)).toEqual([
      { sessionId: 'remote-mac::prov-1', title: '大仓修复', created: true },
    ]);
  });
});

