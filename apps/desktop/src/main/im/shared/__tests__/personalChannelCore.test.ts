import { describe, expect, it, vi } from 'vitest';

import { createPersonalChannelCore, type PersonalChannelCoreDeps } from '../personalChannelCore';
import type { PersonalChannel, PersonalChannelChoice } from '../personalChannelStore';

function harness() {
  let owner = 'owner-a';
  const choices = new Map<PersonalChannel, PersonalChannelChoice>();
  const withBotLocks = vi.fn(async (_ids: string[], run: () => Promise<unknown>) => run());
  const read = (channel: PersonalChannel) => ({ projectDir: null, companionBotId: null, ...choices.get(channel) });
  const deps = {
    activeOwnerKey: () => owner,
    assertOwnerSettled: (key: string) => { if (key !== owner) throw new Error('OWNER_CHANGED'); },
    assertWritable: vi.fn(),
    syncProjectWorkspaces: vi.fn(async () => {}),
    listProjects: vi.fn(async () => [{ workingDir: '/work/app', displayName: 'App' }]),
    projectAlias: () => null,
    projectModel: async () => null,
    readChoice: read,
    writeChoice: vi.fn((channel: PersonalChannel, patch: Partial<PersonalChannelChoice>) => {
      choices.set(channel, { ...read(channel), ...patch });
    }),
    clearChoice: vi.fn(() => false),
    clearCompanion: vi.fn((channel: PersonalChannel, botId: string) => {
      if (read(channel).companionBotId !== botId) return false;
      choices.set(channel, { ...read(channel), companionBotId: null });
      return true;
    }),
    listChannelsForCompanion: (botId: string) =>
      (['telegram', 'discord'] as const).filter((channel) => read(channel).companionBotId === botId),
    readBotStatus: vi.fn(async (): Promise<string | null> => 'active'),
    withBotLocks: withBotLocks as PersonalChannelCoreDeps['withBotLocks'],
    switchReplyTarget: vi.fn(async (_channel: PersonalChannel, commit: () => void) => { commit(); }),
    emitChanged: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn() },
  } satisfies PersonalChannelCoreDeps;
  return { deps, withBotLocks, choices, switchOwner: () => { owner = 'owner-b'; }, core: createPersonalChannelCore(deps) };
}

describe('personal channel core', () => {
  it('drops a project choice when the owner switches while projects are listed', async () => {
    const h = harness();
    h.deps.listProjects.mockImplementationOnce(async () => {
      h.switchOwner();
      return [{ workingDir: '/work/app', displayName: 'App' }];
    });
    await expect(h.core.setProject('telegram', '/work/app')).rejects.toThrow('OWNER_CHANGED');
    expect(h.deps.writeChoice).not.toHaveBeenCalled();
    expect(h.deps.emitChanged).not.toHaveBeenCalled();
  });

  it('refuses a project outside the sidebar list', async () => {
    const h = harness();
    await expect(h.core.setProject('telegram', '/elsewhere')).rejects.toThrow('[NOT_FOUND] PROJECT_NOT_FOUND');
    expect(h.deps.writeChoice).not.toHaveBeenCalled();
  });

  it('refuses an inactive teammate under its profile lock and keeps Cindy replying', async () => {
    const h = harness();
    h.deps.readBotStatus.mockResolvedValueOnce('deleted');
    await expect(h.core.setCompanion('discord', 'bot-1')).rejects.toThrow('[NOT_FOUND] BOT_INACTIVE');
    expect(h.withBotLocks).toHaveBeenCalledWith(['bot-1'], expect.any(Function));
    expect(h.deps.switchReplyTarget).not.toHaveBeenCalled();
    expect(h.deps.writeChoice).not.toHaveBeenCalled();
  });

  it('assigns a teammate through the reply-target switch and broadcasts the new state once', async () => {
    const h = harness();
    const state = await h.core.setCompanion('discord', 'bot-1');
    expect(state.companionBotId).toBe('bot-1');
    expect(h.deps.emitChanged).toHaveBeenCalledWith(state);
    expect(h.deps.emitChanged).toHaveBeenCalledTimes(1);
  });

  it('clears a deleted teammate even when the live switch refuses, but not a channel reassigned meanwhile', async () => {
    const h = harness();
    h.choices.set('telegram', { projectDir: null, companionBotId: 'bot-1' });
    h.choices.set('discord', { projectDir: null, companionBotId: 'bot-1' });
    h.deps.switchReplyTarget
      .mockImplementationOnce(async () => { throw new Error('TASK_BUSY'); })
      .mockImplementationOnce(async (_channel, commit) => {
        h.choices.set('discord', { projectDir: null, companionBotId: 'bot-2' });
        commit();
      });
    await h.core.clearForCompanion('bot-1', 'owner-a');
    expect(h.choices.get('telegram')?.companionBotId).toBeNull();
    expect(h.choices.get('discord')?.companionBotId).toBe('bot-2');
  });
});
