import { describe, expect, it } from 'vitest';

import { stripGoalVerdictBlock, stripStrictGoalVerdictBlock } from '../goalVerdict';

describe('stripGoalVerdictBlock', () => {
  it('strips a trailing fenced json verdict block', () => {
    const input = 'I added the test and it passes.\n\n```json\n{"goal_status":"complete","reason":"green"}\n```';
    expect(stripGoalVerdictBlock(input)).toBe('I added the test and it passes.');
  });

  it('strips a fenced block without the json language tag', () => {
    const input = 'Working on it.\n```\n{"goal_status":"continue","reason":"wip"}\n```';
    expect(stripGoalVerdictBlock(input)).toBe('Working on it.');
  });

  it('strips a trailing bare verdict object when there is no fence', () => {
    const input = 'Done.\n{"goal_status":"complete","reason":"ok"}';
    expect(stripGoalVerdictBlock(input)).toBe('Done.');
  });

  it('leaves content unchanged when there is no verdict', () => {
    const input = 'Just a normal reply with some `code` and a list.';
    expect(stripGoalVerdictBlock(input)).toBe(input);
  });

  it('does not strip a goal_status mention in the MIDDLE of the text', () => {
    const input = 'The field {"goal_status":"continue"} is what I emit, then I keep writing.';
    expect(stripGoalVerdictBlock(input)).toBe(input);
  });

  it('handles empty / non-string input', () => {
    expect(stripGoalVerdictBlock('')).toBe('');
    expect(stripGoalVerdictBlock(undefined as unknown as string)).toBe(undefined as unknown as string);
  });

  it('strips a trailing fenced goal_setup block (intake turn)', () => {
    const input =
      '"试试goal功能" 作为目标太宽泛,我无法判定何时算完成。请补充具体对象和完成标准。\n\n```json\n{"goal_setup":true,"ready":false,"objective":"试试goal功能","maxTurns":null,"budgetTokens":null,"noProgressLimit":3,"note":"目标过于宽泛,需用户补充。"}\n```';
    expect(stripGoalVerdictBlock(input)).toBe(
      '"试试goal功能" 作为目标太宽泛,我无法判定何时算完成。请补充具体对象和完成标准。',
    );
  });

  it('keeps the existing loose key match for chat and mobile callers', () => {
    const bare = 'Reply.\n{"field":"goal_status","count":2}';
    const fenced = 'Reply.\n\n```json\n{"column":"goal_setup","enabled":false}\n```';
    expect(stripGoalVerdictBlock(bare)).toBe('Reply.');
    expect(stripGoalVerdictBlock(fenced)).toBe('Reply.');
  });

  it('strips trailing verdict blocks when whitespace precedes the colon', () => {
    const fenced =
      'Done.\n\n```json\n{"goal_status" : "complete","reason":"ok"}\n```';
    const bare = 'Done.\n{"goal_setup" : true,"ready":true,"objective":"x"}';
    expect(stripGoalVerdictBlock(fenced)).toBe('Done.');
    expect(stripGoalVerdictBlock(bare)).toBe('Done.');
  });

  it('strips a trailing bare goal_setup object', () => {
    const input = 'Ready to go.\n{"goal_setup":true,"ready":true,"objective":"x","maxTurns":20,"budgetTokens":null,"noProgressLimit":3,"note":"ok"}';
    expect(stripGoalVerdictBlock(input)).toBe('Ready to go.');
  });
});

describe('stripStrictGoalVerdictBlock', () => {
  const invalidPayloads: Array<[string, string]> = [
    ['a valid goal_status with a business field', '{"goal_status":"complete","count":2}'],
    ['goal_setup true with a business field', '{"goal_setup":true,"enabled":false}'],
    ['a braced reason with a business field', '{"goal_status":"complete","reason":"{name}","count":2}'],
    ['a braced setup note with a business field', '{"goal_setup":true,"note":"}","enabled":false}'],
    ['a non-verdict draft status', '{"goal_status":"draft","count":2}'],
    ['a numeric status', '{"goal_status":1}'],
    ['a wrong-case status', '{"goal_status":"Complete"}'],
    ['goal_setup false', '{"goal_setup":false}'],
    ['goal_setup string ready', '{"goal_setup":"ready"}'],
    ['goal_status only as a value', '{"field":"goal_status","count":2}'],
    ['goal_setup only as a value', '{"column":"goal_setup","enabled":false}'],
    ['verdict words inside the reason of an invalid status', '{"goal_status":"draft","reason":"\\"goal_status\\":\\"complete\\""}'],
    ['valid verdict text inside an ordinary value', '{"note":"\\"goal_setup\\":true"}'],
    ['an escaped quote inside a property name ending with goal_status', '{"not_\\"goal_status":"complete"}'],
    ['an escaped quote inside a property name ending with goal_setup', '{"not_\\"goal_setup":true}'],
    ['a triple-backslash escaped quote before goal_status', '{"not_\\\\\\"goal_status":"complete"}'],
    ['non-JSON trailing brace text containing a raw verdict substring', '{"goal_setup":true_ish}'],
    ['a nested verdict example', '{"example":{"goal_status":"complete","reason":"{}"}}'],
    ['an escaped verdict example with braces', JSON.stringify({ note: '{"goal_setup":true}' })],
    ['an earlier example before unmatched quotes', '{"reason":"{","goal_status":"complete"} stays. {"note":"one " quote"}'],
  ];

  it.each(invalidPayloads)('preserves %s alone', (_name, payload) => {
    expect(stripStrictGoalVerdictBlock(payload)).toBe(payload);
  });

  it.each(invalidPayloads)('preserves %s with preceding prose', (_name, payload) => {
    const content = `Visible answer.\n${payload}`;
    expect(stripStrictGoalVerdictBlock(content)).toBe(content);
  });

  it.each(invalidPayloads)('preserves %s when fenced', (_name, payload) => {
    const content = `Visible answer.\n\n\`\`\`json\n${payload}\n\`\`\``;
    expect(stripStrictGoalVerdictBlock(content)).toBe(content);
  });

  it.each([
    ['complete', '{"goal_status":"complete","reason":"ok"}'],
    ['continue', '{"goal_status":"continue","reason":"wip"}'],
    ['blocked', '{"goal_status":"blocked","reason":"stuck"}'],
    ['waiting', '{"goal_status":"waiting","reason":"wait"}'],
    ['a refined objective', '{"goal_status":"continue","reason":"ok","refined_objective":"x"}'],
    ['goal_setup true', '{"goal_setup":true,"ready":false,"objective":"x"}'],
    ['a full goal setup', '{"goal_setup":true,"ready":true,"objective":"x","maxTurns":20,"budgetTokens":null,"noProgressLimit":3,"note":"ok"}'],
  ])('strips a valid %s verdict with preceding prose', (_name, payload) => {
    expect(stripStrictGoalVerdictBlock(`Visible answer.\n${payload}`)).toBe('Visible answer.');
    expect(stripStrictGoalVerdictBlock(`Visible answer.\n\n\`\`\`json\n${payload}\n\`\`\``)).toBe('Visible answer.');
  });

  it.each(['{}', '{', '}', 'say "}" then {', 'end {\\', 'a \\"{b}"'])(
    'ignores braces inside verdict strings containing %s',
    (value) => {
      const status = JSON.stringify({ goal_status: 'complete', reason: value });
      const setup = JSON.stringify({ note: value, goal_setup: true });
      const prose = 'Example: {"goal_status":"continue"} stays here.';
      for (const payload of [status, setup]) {
        expect(stripStrictGoalVerdictBlock(`${prose}\n${payload}`)).toBe(prose);
        expect(stripStrictGoalVerdictBlock(`${prose}\n\`\`\`json\n${payload}\n\`\`\``)).toBe(prose);
        expect(stripStrictGoalVerdictBlock(`${payload}\nMore text.`)).toBe(`${payload}\nMore text.`);
      }
    },
  );

  const malformedVerdictPayloads: Array<[string, string]> = [
    ['unescaped quotes inside reason', '{"goal_status":"complete","reason":"已完成"登录"功能"}'],
    ['one unescaped quote inside reason', '{"goal_status":"complete","reason":"one " quote"}'],
    ['raw newline and tab inside reason', '{"goal_status":"complete","reason":"line1\nline2\tok"}'],
    ['a trailing comma', '{"goal_status":"complete","reason":"ok",}'],
    ['an invalid backslash escape inside reason', String.raw`{"goal_status":"complete","reason":"C:\dir"}`],
    ['malformed goal_setup with unescaped quotes and trailing comma', '{"goal_setup":true,"note":"已完成"设置"步骤",}'],
  ];

  it.each(malformedVerdictPayloads)('still strips a bare verdict block with %s', (_name, payload) => {
    expect(stripStrictGoalVerdictBlock(`Hi.\n${payload}`)).toBe('Hi.');
  });

  it.each(malformedVerdictPayloads)('still strips a fenced verdict block with %s', (_name, payload) => {
    expect(stripStrictGoalVerdictBlock(`Hi.\n\n\`\`\`json\n${payload}\n\`\`\``)).toBe('Hi.');
  });

  it('strips jsonc fences, whitespace and newlines around colons, reordered keys and backticks in reason', () => {
    expect(
      stripStrictGoalVerdictBlock('Done.\n\n```jsonc\n{"goal_status"\n:\n"complete","reason":"ok"}\n```'),
    ).toBe('Done.');
    expect(
      stripStrictGoalVerdictBlock('Done.\n{"reason":"ok","goal_status":"complete"}'),
    ).toBe('Done.');
    expect(
      stripStrictGoalVerdictBlock('Done.\n\n```json\n{"goal_status":"complete","reason":"Use ``` fences."}\n```'),
    ).toBe('Done.');
    expect(
      stripStrictGoalVerdictBlock('Done.\n\n```json\n{"goal_setup": true, "ready": true}\n```'),
    ).toBe('Done.');
    expect(
      stripStrictGoalVerdictBlock('Done.\n{"note":"trail\\\\","goal_status":"complete"}'),
    ).toBe('Done.');
    expect(
      stripStrictGoalVerdictBlock('Done.\n{"note":"trail\\\\","goal_setup":true}'),
    ).toBe('Done.');
  });

  it('keeps the existing looser behavior unchanged for other callers', () => {
    const braced = '{"goal_status":"complete","reason":"{}"}';
    expect(stripGoalVerdictBlock(braced)).toBe(braced);
    expect(stripGoalVerdictBlock('{"goal_status":"draft","count":2}')).toBe('');
    expect(stripGoalVerdictBlock('{"goal_setup":"ready"}')).toBe('');
  });
});
