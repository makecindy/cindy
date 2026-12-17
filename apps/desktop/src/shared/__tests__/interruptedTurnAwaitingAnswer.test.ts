import { describe, expect, it } from 'vitest';

import {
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
});
