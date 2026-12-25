import { describe, expect, it } from 'vitest';
import { encodeAcpElicitationResponse, parseAcpElicitationForm } from './elicitation.js';

const context = 'The meeting room closes at noon.';

function parse(message: string, properties: Record<string, unknown>) {
  const form = parseAcpElicitationForm({
    message,
    requestedSchema: { type: 'object', properties, required: Object.keys(properties) },
  });
  if (!form) throw new Error('Expected a supported form');
  return form;
}

describe('ACP elicitation question context', () => {
  it('keeps the context on each step and maps answers back to the original fields', () => {
    const form = parse(context, {
      room: { type: 'string', title: 'Room', enum: ['north', 'east'], enumNames: ['North', 'East'] },
      lunch: { type: 'boolean', title: 'Reserve lunch?', description: 'Served in the lobby.' },
    });

    expect(form.questions.map(q => q.question)).toEqual([
      context + '\n\nRoom',
      context + '\n\nReserve lunch?\n\nServed in the lobby.',
    ]);
    expect(encodeAcpElicitationResponse(form, {
      kind: 'ask_user_question',
      answers: { room: 'East', lunch: 'false' },
    })).toEqual({ action: 'accept', content: { room: 'east', lunch: false } });
  });

  it('only shows matching titles and descriptions once within each step', () => {
    const form = parse('  ' + context + '  ', {
      floor: { type: 'integer', title: 'Floor', description: context },
      confirm: { type: 'boolean', title: context, description: 'Continue?' },
      guests: { type: 'integer', description: 'Guest count' },
      notes: { type: 'string', description: context },
    });

    expect(form.questions.map(q => q.question)).toEqual([
      context + '\n\nFloor',
      context + '\n\nContinue?',
      context + '\n\nGuest count',
      context + '\n\nnotes',
    ]);
  });

  it('preserves the single question header and filters generic question counts', () => {
    const room = { type: 'string', title: 'Room', description: 'Room' };
    expect(parse(context, { room }).questions[0]).toMatchObject({
      header: 'Room', question: context + '\n\nRoom',
    });
    const form = parse('The agent has 2 questions.', { room, guests: { type: 'integer' } });
    expect(form.questions.map(q => q.question)).toEqual(['Room', 'guests']);
  });

  it('separates only the exact form message from field-specific review questions', () => {
    const detail = context + '\n\nExcept on Fridays.';
    const form = parse(context, {
      room: { type: 'string', title: context, description: 'Room name' },
      access: { type: 'boolean', title: 'Access', description: detail },
      days: { type: 'array', title: detail, items: { type: 'string', enum: ['Friday'] } },
      count: { type: 'integer', description: context },
    });
    expect(form.fields.map(field => field.questionWithoutMessage)).toEqual([
      'Room name', 'Access\n\n' + detail, detail, 'count',
    ]);
    expect(form.fields.map(field => field.questionText)).toEqual(form.questions.map(item => item.question));
  });

  it('accepts a literal multi-select label starting with a bracket when answering by question text', () => {
    const form = parse(context, {
      rooms: { type: 'array', title: 'Rooms', items: { type: 'string', enum: ['[A] Lobby'] } },
      lunch: { type: 'boolean', title: 'Reserve lunch?' },
    });
    expect(encodeAcpElicitationResponse(form, {
      kind: 'ask_user_question',
      answers: { [form.questions[0]!.question]: '[A] Lobby', lunch: 'true' },
    })).toEqual({ action: 'accept', content: { rooms: ['[A] Lobby'], lunch: true } });
  });
});
