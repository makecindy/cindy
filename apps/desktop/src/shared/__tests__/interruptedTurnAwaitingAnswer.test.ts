import { describe, expect, it } from 'vitest';

import {
  findReopenableAskClientId,
  interruptedAskCardState,
  isBlockingAskUserToolName,
} from '../interruptedTurn';

describe('interrupted turn waiting on a question', () => {
  it('recognizes blocking question tools but not the async one', () => {
    expect(isBlockingAskUserToolName('AskUserQuestion')).toBe(true);
    expect(isBlockingAskUserToolName('mcp__cindy__ask_user_question')).toBe(true);
    expect(isBlockingAskUserToolName('dynamic:cindy__ask_user_question')).toBe(true);
    expect(isBlockingAskUserToolName('mcp__cindy_helper__ask_user_question_async')).toBe(false);
    expect(isBlockingAskUserToolName('Bash')).toBe(false);
    expect(isBlockingAskUserToolName(undefined)).toBe(false);
  });

  it('classifies the card left by the exit', () => {
    expect(interruptedAskCardState({ status: 'pending' })).toBe('open');
    expect(interruptedAskCardState({ status: 'cancelled' })).toBe('closed');
    expect(interruptedAskCardState({ status: 'cancelled', withdrawalReason: ' ' })).toBe('closed');
    expect(interruptedAskCardState({ status: 'cancelled', withdrawalReason: 'superseded' })).toBe('settled');
    expect(interruptedAskCardState({ status: 'answered' })).toBe('settled');
    expect(interruptedAskCardState({})).toBe('settled');
  });

  it('reopens the latest unanswered card of the current turn, even after a waiting line', () => {
    expect(findReopenableAskClientId([
      { role: 'user', clientId: 'u' },
      { role: 'ask_user', clientId: 'q', askUserStatus: 'expired' },
      { role: 'tool_use', clientId: 't' },
      { role: 'assistant', clientId: 'a' },
    ])).toBe('q');
  });

  it('does not reopen answered or withdrawn cards, or cards from an earlier turn', () => {
    expect(findReopenableAskClientId([{ role: 'ask_user', clientId: 'q', askUserStatus: 'answered' }])).toBeNull();
    expect(findReopenableAskClientId([
      { role: 'ask_user', clientId: 'q', askUserStatus: 'expired', askUserWithdrawalReason: 'superseded' },
    ])).toBeNull();
    expect(findReopenableAskClientId([
      { role: 'ask_user', clientId: 'q', askUserStatus: 'expired' },
      { role: 'user', clientId: 'u' },
      { role: 'assistant', clientId: 'a' },
    ])).toBeNull();
    expect(findReopenableAskClientId([])).toBeNull();
  });
});
