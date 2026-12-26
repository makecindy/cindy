import { describe, expect, it } from 'vitest';
import { handoffHeading, handoffRows, type HandoffAction, type HandoffMessage } from '../groupHandoffState';

function event(sequence: number, actor: string, action: HandoffAction, target: number): HandoffMessage {
  return {
    id: String(sequence), sequence, authorBotId: actor, authorName: actor.toUpperCase(), authorKind: 'user', kind: 'message',
    content: handoffHeading(action, 'Label') + '\nText',
    quote: { messageId: String(target), sequence: target, authorName: 'Alex', authorKind: 'user',
      excerpt: '', attachmentCount: 0, attachmentName: null },
  };
}

const offer = event(1, 'a', 'offer', 0);
const requests = [offer, event(2, 'b', 'apply', 1), event(3, 'c', 'apply', 1)];
const assigned = [...requests, event(4, 'a', 'assign', 3)];

describe('group handoff', () => {
  it('lets the creator choose between applicants with the same name and keeps the first confirmation', () => {
    const creator = handoffRows(requests, 'a');
    expect(creator.get('2')?.actions).toEqual(['assign']);
    expect(creator.get('3')?.actions).toEqual(['assign']);
    expect(handoffRows(requests, 'b').get('1')?.actions).toEqual([]);
    expect(handoffRows(requests, 'd').get('1')?.actions).toEqual(['apply']);
    const raced = [...assigned, event(5, 'a', 'assign', 2), event(6, 'b', 'deliver', 4)];
    expect(handoffRows(raced, 'c').get('4')?.actions).toEqual(['deliver']);
    expect(handoffRows(raced, 'b').get('4')?.actions).toEqual([]);
    expect(handoffRows(raced, 'a').has('2')).toBe(false);
  });

  it('links each decision to its delivery and only lets the creator publish after acceptance', () => {
    const pending = [...assigned, event(5, 'c', 'deliver', 4), event(6, 'a', 'revise', 5),
      event(7, 'c', 'deliver', 6), event(8, 'a', 'accept', 5), event(9, 'b', 'accept', 7)];
    expect(handoffRows(pending, 'a').get('7')).toMatchObject({ title: 'Text', assigneeName: 'C', stage: 'deliver', version: 2, actions: ['accept', 'revise'] });
    const accepted = [...pending, event(10, 'a', 'accept', 7)];
    expect(handoffRows(accepted, 'a').get('10')?.actions).toEqual(['publish']);
    expect(handoffRows(accepted, 'c').get('10')?.actions).toEqual([]);
    expect(handoffRows([...accepted, event(11, 'a', 'publish', 10)], 'a').get('1')).toMatchObject({ stage: 'publish', version: 2 });
  });

  it('ignores broken chains, edits, bots, pending messages and attempts to assign someone else’s work', () => {
    const confirm = assigned[3]!;
    for (const patch of [{ edited: true }, { pending: true }, { deleted: true }, { authorKind: 'bot' as const },
      { authorBotId: 'b' }, { threadRootId: 'thread' }, { quote: undefined }]) {
      expect(handoffRows([...requests, { ...confirm, ...patch }], 'c').has('4')).toBe(false);
    }
    expect(handoffRows(assigned.slice(1), 'a').size).toBe(0);
    expect(handoffRows([{ ...offer, content: '📋 · text' }], 'b').size).toBe(0);
  });
});
