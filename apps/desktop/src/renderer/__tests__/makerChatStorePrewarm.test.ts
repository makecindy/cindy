import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  prewarmSessionFor: vi.fn(async (_sessionId: string, _createOpts: unknown) => ({ accepted: true })),
}));

vi.mock('@/lib/makerTransport', () => ({
  prewarmSessionFor: mocks.prewarmSessionFor,
  isRemoteSession: vi.fn(() => false),
  isRemoteSessionSticky: vi.fn(() => false),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
  getUserPromptRevision: () => undefined,
}));

import { makerChatStore } from '@/lib/makerChatStore';

describe('makerChatStore.prewarmSession', () => {
  beforeEach(() => {
    mocks.prewarmSessionFor.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks once per window while typing, but again right away after a settings change', () => {
    const sid = `prewarm-${Math.random()}`;
    makerChatStore.prewarmSession(sid, 'model-a', 'high', 'auto', '/repo');
    makerChatStore.prewarmSession(sid, 'model-a', 'high', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(1);

    makerChatStore.prewarmSession(sid, 'model-b', 'high', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(2);
    expect(mocks.prewarmSessionFor.mock.calls[1]?.[1]).toMatchObject({ model: 'model-b' });

    makerChatStore.prewarmSession(sid, 'model-b', 'low', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(3);

    makerChatStore.prewarmSession(sid, 'model-b', 'low', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(30_000);
    makerChatStore.prewarmSession(sid, 'model-b', 'low', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(4);
  });

  it('re-requests prewarm immediately when returning to an earlier session after visiting another', () => {
    const sidA = `prewarm-a-${Math.random()}`;
    const sidB = `prewarm-b-${Math.random()}`;
    const sidC = `prewarm-c-${Math.random()}`;

    makerChatStore.prewarmSession(sidA, 'model-a', 'high', 'auto', '/repo');
    vi.advanceTimersByTime(1_000);
    makerChatStore.prewarmSession(sidB, 'model-a', 'high', 'auto', '/repo');
    vi.advanceTimersByTime(1_000);
    makerChatStore.prewarmSession(sidC, 'model-a', 'high', 'auto', '/repo');
    vi.advanceTimersByTime(1_000);
    makerChatStore.prewarmSession(sidA, 'model-a', 'high', 'auto', '/repo');
    expect(mocks.prewarmSessionFor.mock.calls.map(([id]) => id)).toEqual([sidA, sidB, sidC, sidA]);

    makerChatStore.prewarmSession(sidA, 'model-a', 'high', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(4);
  });

  it('skips prewarm when sessionId or workingDir is missing or when agent switch is pending', () => {
    const sid = `prewarm-guard-${Math.random()}`;
    makerChatStore.prewarmSession('', 'model-a', 'high', 'auto', '/repo');
    makerChatStore.prewarmSession(sid, 'model-a', 'high', 'auto', '');
    expect(mocks.prewarmSessionFor).not.toHaveBeenCalled();

    makerChatStore.noteAgentSwitchIntent(sid, 'codex', {
      model: 'gpt-5',
      effort: 'high',
      providerId: null,
    });
    makerChatStore.prewarmSession(sid, 'model-a', 'high', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).not.toHaveBeenCalled();

    makerChatStore.clearAgentSwitchIntent(sid);
    makerChatStore.prewarmSession(sid, 'model-a', 'high', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(1);
  });

  it('clears prewarm throttle when session state is purged', () => {
    const sid = `prewarm-purge-${Math.random()}`;
    makerChatStore.prewarmSession(sid, 'model-a', 'high', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(1);

    makerChatStore.purgeSession(sid);
    makerChatStore.prewarmSession(sid, 'model-a', 'high', 'auto', '/repo');
    expect(mocks.prewarmSessionFor).toHaveBeenCalledTimes(2);
  });
});
