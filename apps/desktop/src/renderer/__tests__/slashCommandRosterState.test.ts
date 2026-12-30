import { describe, expect, it } from 'vitest';

import {
  beginSlashCommandRosterLoad,
  canReuseSlashCommandRoster,
  completeSlashCommandRosterLoad,
  EMPTY_SLASH_COMMANDS,
  failSlashCommandRosterLoad,
  isDesktopCommandConfirmed,
  isSlashCommandRosterReady,
  mergeCommands,
  type SlashCommandRosterState,
  type UnifiedCommand,
} from '../lib/slashCommands';

const help: UnifiedCommand = {
  kind: 'desktop',
  name: 'help',
  description: 'Open help',
};

const deploySkill: UnifiedCommand = {
  kind: 'agent-skill',
  name: 'deploy',
  description: 'Deploy project',
  source: 'skill',
  scope: 'project',
  enabled: true,
};

function ready(contextKey = 'local', reuseKey?: string): SlashCommandRosterState {
  return {
    contextKey,
    ...(reuseKey !== undefined ? { reuseKey } : {}),
    status: 'ready',
    commands: [help],
  };
}

describe('slash command roster refresh state', () => {
  it('keeps the successful same-context roster available during refresh', () => {
    const state = beginSlashCommandRosterLoad(ready(), 'local');

    expect(state).toEqual({ contextKey: 'local', status: 'refreshing', commands: [help] });
    expect(isSlashCommandRosterReady(state, 'local')).toBe(true);
  });

  it('restores the previous roster when a same-context refresh fails', () => {
    const state = failSlashCommandRosterLoad(
      { contextKey: 'local', status: 'refreshing', commands: [help] },
      'local',
    );

    expect(state).toEqual({ contextKey: 'local', status: 'ready', commands: [help] });
    expect(isSlashCommandRosterReady(state, 'local')).toBe(true);
  });

  it('confirms a desktop command only while every project skill is known', () => {
    const state = ready();
    expect(isDesktopCommandConfirmed(state, 'local', 'HELP')).toBe(true);
    expect(isDesktopCommandConfirmed(state, 'local', 'clear')).toBe(false);
    expect(isDesktopCommandConfirmed(state, 'remote', 'help')).toBe(false);

    const refreshing = beginSlashCommandRosterLoad(state, 'local');
    expect(isDesktopCommandConfirmed(refreshing, 'local', 'help')).toBe(false);
    expect(isDesktopCommandConfirmed(failSlashCommandRosterLoad(refreshing, 'local'), 'local', 'help')).toBe(false);
    expect(isDesktopCommandConfirmed(ready(), 'local', 'help')).toBe(true);

    const discovered: UnifiedCommand = {
      kind: 'agent-skill', name: 'help', source: 'skill', scope: 'repo', runtimeStatus: 'discovered',
    };
    const commands = mergeCommands([help], [], [discovered]);
    expect(commands).toEqual([help]);
    expect(isDesktopCommandConfirmed({ contextKey: 'local', status: 'ready', commands }, 'local', 'help')).toBe(false);
  });

  it('does not reuse a clean roster when an equivalent refresh is marked unreadable', () => {
    const clean = ready();
    const unreadableCommands = failSlashCommandRosterLoad(
      { contextKey: 'local', status: 'refreshing', commands: [{ ...help }] },
      'local',
    ).commands;

    const completed = completeSlashCommandRosterLoad(clean, 'local', unreadableCommands);

    expect(completed.commands).toBe(unreadableCommands);
    expect(isDesktopCommandConfirmed(completed, 'local', 'help')).toBe(false);
  });

  it('clears commands until a new context finishes loading', () => {
    const loading = beginSlashCommandRosterLoad(ready('local'), 'remote');

    expect(loading).toEqual({
      contextKey: 'remote',
      status: 'loading',
      commands: EMPTY_SLASH_COMMANDS,
    });
    expect(isSlashCommandRosterReady(loading, 'remote')).toBe(false);
    expect(failSlashCommandRosterLoad(loading, 'remote')).toEqual({
      contextKey: 'remote',
      status: 'error',
      commands: EMPTY_SLASH_COMMANDS,
    });
  });

  it('reuses the command list without clearing across same-directory same-engine session switches and preserves reference when unchanged', () => {
    const initial = completeSlashCommandRosterLoad(
      { contextKey: '', status: 'loading', commands: EMPTY_SLASH_COMMANDS },
      'owner1|dirA|claude|session1',
      [help, deploySkill],
      'owner1|dirA|claude',
    );
    expect(canReuseSlashCommandRoster(initial, 'owner1|dirA|claude')).toBe(true);

    const refreshing = beginSlashCommandRosterLoad(
      initial,
      'owner1|dirA|claude|session2',
      'owner1|dirA|claude',
    );
    expect(refreshing.status).toBe('refreshing');
    expect(refreshing.commands).toBe(initial.commands);

    const completedSame = completeSlashCommandRosterLoad(
      refreshing,
      'owner1|dirA|claude|session2',
      [{ ...help }, { ...deploySkill }],
      'owner1|dirA|claude',
    );
    expect(completedSame.status).toBe('ready');
    expect(completedSame.commands).toBe(initial.commands);

    const completedDifferent = completeSlashCommandRosterLoad(
      completedSame,
      'owner1|dirA|claude|session3',
      [help],
      'owner1|dirA|claude',
    );
    expect(completedDifferent.commands).toEqual([help]);
    expect(completedDifferent.commands).not.toBe(initial.commands);
  });

  it('clears immediately when directory, engine, owner, or hostClientMode reuse key changes, and clears reused commands if the new session load fails', () => {
    const initial = ready('owner1|dirA|claude|session1', 'owner1|dirA|claude');
    expect(canReuseSlashCommandRoster(initial, 'owner1|dirB|claude')).toBe(false);
    expect(canReuseSlashCommandRoster(initial, 'owner1|dirA|codex')).toBe(false);
    expect(canReuseSlashCommandRoster(initial, 'owner2|dirA|claude')).toBe(false);
    expect(canReuseSlashCommandRoster(initial, undefined)).toBe(false);

    const crossDir = beginSlashCommandRosterLoad(
      initial,
      'owner1|dirB|claude|session2',
      'owner1|dirB|claude',
    );
    expect(crossDir.status).toBe('loading');
    expect(crossDir.commands).toBe(EMPTY_SLASH_COMMANDS);

    const reusedRefreshing = beginSlashCommandRosterLoad(
      initial,
      'owner1|dirA|claude|session2',
      'owner1|dirA|claude',
    );
    expect(failSlashCommandRosterLoad(reusedRefreshing, 'owner1|dirA|claude|session2')).toEqual({
      contextKey: 'owner1|dirA|claude|session2',
      status: 'error',
      commands: EMPTY_SLASH_COMMANDS,
    });
  });
});
