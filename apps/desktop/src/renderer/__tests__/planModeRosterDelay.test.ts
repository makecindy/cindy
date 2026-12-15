// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

import { isPlanModeComposerCommandText } from '../components/new-chat/planModeComposerCommand';
import {
  beginSlashCommandRosterLoad,
  EMPTY_SLASH_COMMANDS,
  isSlashCommandRosterReady,
  type SlashCommandRosterState,
  type UnifiedCommand,
} from '../lib/slashCommands';

const help: UnifiedCommand = { kind: 'desktop', name: 'help', description: 'Open help' };

describe('/plan under delayed slash-roster load', () => {
  it('does not treat /plan as plan-mode while the roster is still loading', () => {
    const loading = beginSlashCommandRosterLoad(
      { contextKey: '', status: 'ready', commands: EMPTY_SLASH_COMMANDS },
      'ctx',
    );
    const ready = isSlashCommandRosterReady(loading, 'ctx');
    const commands: UnifiedCommand[] | null = ready ? loading.commands : null;

    expect(ready).toBe(false);
    expect(isPlanModeComposerCommandText('/plan', true, commands)).toBe(false);
  });

  it('recognizes /plan once the delayed roster becomes ready', () => {
    const readyState: SlashCommandRosterState = {
      contextKey: 'ctx',
      status: 'ready',
      commands: [help],
    };
    const ready = isSlashCommandRosterReady(readyState, 'ctx');
    const commands: UnifiedCommand[] | null = ready ? readyState.commands : null;

    expect(ready).toBe(true);
    expect(isPlanModeComposerCommandText('/plan', true, commands)).toBe(true);
  });
});
