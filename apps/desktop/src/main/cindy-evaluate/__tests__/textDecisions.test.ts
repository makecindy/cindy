import { describe, expect, it } from 'vitest';
import { planTextDecisions, readTextDecisionAnswers, TEXT_DECISION_MAX_QUESTIONS, TEXT_DECISION_MAX_STATE_CHARS, type TextDecisionPlan } from '../textDecisions.js';

const questions = {
  ask: { type: 'noul', instructions: 'Is it a request?', criteria: { true: 'asks for work', false: 'small talk' } },
  kind: { type: 'choice', instructions: 'Which kind?', criteria: { task: 'Task', chat: 'Chat', info: 'Notice' } },
  urgency: { type: 'score', instructions: 'How urgent?', criteria: ['low', 'medium', 'high'] },
};

function plan(input: Record<string, unknown> = questions, state: unknown = 'Send me the weekly report'): TextDecisionPlan {
  const result = planTextDecisions(input, state);
  if (typeof result === 'string') throw new Error(result);
  return result;
}

describe('planTextDecisions', () => {
  it('puts the material, every question, option and level into one prompt with a reply shape', () => {
    const { prompt, maxTokens } = plan();
    expect(prompt).toContain('<material>\nSend me the weekly report\n</material>');
    expect(prompt).toContain('["ask"] yes/no: Is it a request?');
    expect(prompt).toContain('true means: asks for work');
    expect(prompt).toContain('- "info": Notice');
    expect(prompt).toContain('- "2": high');
    expect(prompt).toContain('{"ask":{"p":0.5},"kind":{"task":0,"chat":0,"info":0},"urgency":{"0":0,"1":0,"2":0}}');
    expect(maxTokens).toBeGreaterThan(256);
    expect(maxTokens).toBeLessThanOrEqual(8192);
  });
  it('serializes structured material', () => {
    expect(plan(questions, { chat: 'team', lines: ['hi'] }).prompt).toContain('{"chat":"team","lines":["hi"]}');
  });
  it.each([
    [{ b: { type: 'box', instructions: 'Find' } }, 'state', 'box'],
    [{ k: { type: 'choice', instructions: 'Pick' } }, 'state', 'choice'],
    [{ s: { type: 'score', instructions: 'Rate', criteria: ['only'] } }, 'state', 'score'],
    [{ a: { type: 'noul', instructions: 'Check', criteria: 'yes' } }, 'state', 'noul'],
    [{ a: { type: 'noul', instructions: 'Check' } }, [{ type: 'image_url', image_url: { url: 'x' } }], '图片'],
    [{ a: { type: 'noul', instructions: 'Check' } }, 'x'.repeat(TEXT_DECISION_MAX_STATE_CHARS + 1), '字符'],
    [Object.fromEntries(Array.from({ length: TEXT_DECISION_MAX_QUESTIONS + 1 }, (_, i) => [`q${i}`, { type: 'noul', instructions: 'Check' }])), 'state', '题'],
  ])('explains input the text route cannot answer', (input, state, hint) => {
    const result = planTextDecisions(input, state);
    expect(typeof result).toBe('string');
    expect(result).toContain(hint);
  });
});

describe('readTextDecisionAnswers', () => {
  it('returns answers in the decisions response shape', () => {
    expect(readTextDecisionAnswers('Here you go: {"ask":{"p":0.8},"kind":{"task":0.7,"chat":0.2,"info":0.1},"urgency":[0.1,0.3,0.6]}', plan())).toEqual({
      ask: { type: 'noul', noul: 0.8 },
      kind: { type: 'choice', choice: 'task', confidence: 0.7, probabilities: { task: 0.7, chat: 0.2, info: 0.1 } },
      urgency: { type: 'score', score: 1.5, confidence: 0.6, probabilities: { 0: 0.1, 1: 0.3, 2: 0.6 }, legend: { 0: 'low', 1: 'medium', 2: 'high' } },
    });
  });
  it('normalizes weights, fills missing options with zero and reads percentages for yes/no', () => {
    expect(readTextDecisionAnswers('{"ask":85,"kind":{"chat":1,"info":3,"extra":9},"urgency":{"2":2}}', plan())).toMatchObject({
      ask: { noul: 0.85 },
      kind: { choice: 'info', probabilities: { task: 0, chat: 0.25, info: 0.75 } },
      urgency: { score: 2, confidence: 1 },
    });
  });
  it.each([
    'not json',
    '{"kind":{"task":1},"urgency":[1,0,0]}',
    '{"ask":1.5e3,"kind":{"task":1},"urgency":[1,0,0]}',
    '{"ask":0.5,"kind":{"task":0,"chat":0},"urgency":[1,0,0]}',
    '{"ask":0.5,"kind":{"task":-1},"urgency":[1,0,0]}',
    '{"ask":0.5,"kind":{"task":"high"},"urgency":[1,0,0]}',
  ])('rejects replies that do not answer every question: %s', text => {
    expect(readTextDecisionAnswers(text, plan())).toBeNull();
  });
});
