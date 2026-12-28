import { describe, expect, it } from 'vitest';

import { fitPiSubagentApprovalPayload, parsePiPermissionPayload } from '../permission-payload.js';

const BUDGET = 64 * 1024;

describe('fitPiSubagentApprovalPayload', () => {
  it('passes a payload that fits through unchanged', () => {
    const raw = JSON.stringify({ toolName: 'bash', input: { command: 'x'.repeat(40_000) } });
    expect(fitPiSubagentApprovalPayload(raw, BUDGET)).toBe(raw);
  });

  it('shortens only the file content of an oversized write', () => {
    const payload = {
      toolName: 'write',
      input: { path: `${'d/'.repeat(3_000)}a.txt`, content: '界'.repeat(200_000) },
      resolvedWritePath: '/work/a.txt',
      resolvedWritableRoots: ['/work'],
      controlPlaneWrite: true,
    };
    const fitted = fitPiSubagentApprovalPayload(JSON.stringify(payload), BUDGET)!;
    const parsed = JSON.parse(fitted);
    expect(parsed).toEqual({ ...payload, input: { path: payload.input.path, content: expect.any(String) } });
    expect(parsed.input.content).toMatch(/^\[Content omitted: showing the first 4000 of 200000 characters\]\n界+$/);
    expect(parsePiPermissionPayload(fitted)?.inputIncomplete).toBe(false);
  });

  it('keeps an oversized edit readable however many changes it carries', () => {
    const edits = Array.from({ length: 5_000 }, (_, index) => ({ oldText: `old ${index}`, newText: 'n'.repeat(5_000) }));
    const fitted = fitPiSubagentApprovalPayload(
      JSON.stringify({ toolName: 'edit', input: { path: 'a.txt', edits } }), 128 * 1024,
    )!;
    const { input } = JSON.parse(fitted);
    expect(input.path).toBe('a.txt');
    expect(input.edits).toHaveLength(101);
    expect(input.edits[0]).toEqual({ oldText: 'old 0', newText: expect.stringContaining('[Content omitted: ') });
    expect(input.edits[100]).toBe('[Content omitted: 4900 more changes]');
  });

  it('marks a shortened command as incomplete', () => {
    const fitted = fitPiSubagentApprovalPayload(
      JSON.stringify({ toolName: 'bash', input: { command: `echo ${'x'.repeat(200_000)}` } }), BUDGET,
    );
    const payload = parsePiPermissionPayload(fitted);
    expect(payload?.inputIncomplete).toBe(true);
    expect(payload?.input.command).toMatch(/^\[Content omitted: showing the first 4000 of 200005 characters\]\necho x/);
  });

  it('never splits a surrogate pair', () => {
    const fitted = fitPiSubagentApprovalPayload(
      JSON.stringify({ toolName: 'write', input: { path: 'a', content: `x${'😀'.repeat(100_000)}` } }), BUDGET,
    )!;
    expect(JSON.parse(fitted).input.content).toMatch(/first 3999 of 200001 characters\]\nx(?:😀)+$/u);
  });

  it.each([
    ['an oversized path', JSON.stringify({ toolName: 'write', input: { path: 'p'.repeat(100_000), content: '' } })],
    ['oversized evidence', JSON.stringify({ toolName: 'write', input: { path: 'a' }, resolvedWritePath: 'p'.repeat(100_000) })],
    ['oversized text that is not JSON', 'x'.repeat(100_000)],
    ['an oversized payload without an input object', JSON.stringify({ toolName: 'bash', input: 'x'.repeat(100_000) })],
  ])('refuses %s', (_case, raw) => {
    expect(fitPiSubagentApprovalPayload(raw, BUDGET)).toBeNull();
  });
});

describe('parsePiPermissionPayload', () => {
  it('accepts the question preflight, which carries no input', () => {
    expect(parsePiPermissionPayload(JSON.stringify({ toolName: 'cindy:ask_user_question_preflight' })))
      .toEqual({ toolName: 'cindy:ask_user_question_preflight', input: {}, inputIncomplete: false });
  });

  it.each([
    undefined, '', '{', 'null', '[]', '{}',
    JSON.stringify({ input: {} }),
    JSON.stringify({ toolName: '', input: {} }),
    JSON.stringify({ toolName: 'bash' }),
    JSON.stringify({ toolName: 'bash', input: [] }),
  ])('rejects %s', (raw) => {
    expect(parsePiPermissionPayload(raw)).toBeNull();
  });

  const parse = (payload: Record<string, unknown>) => parsePiPermissionPayload(JSON.stringify({ input: {}, ...payload }));

  it.each(['read', 'grep', 'find', 'ls', 'bash', 'powershell'])('requires credential evidence for %s', (toolName) => {
    expect(parse({ toolName })?.resolvedCredentialPaths).toBeNull();
    expect(parse({ toolName, resolvedCredentialPaths: [] })?.resolvedCredentialPaths).toEqual([]);
    expect(parse({ toolName, resolvedCredentialPaths: ['/a', '/b'] })?.resolvedCredentialPaths).toEqual(['/a', '/b']);
  });

  it.each(['write', 'edit'])('requires target evidence for %s', (toolName) => {
    expect(parse({ toolName })).toMatchObject({ resolvedWritePath: null, resolvedWritableRoots: null });
    expect(parse({ toolName, resolvedWritePath: '/w/a', resolvedWritableRoots: ['/w'] }))
      .toMatchObject({ resolvedWritePath: '/w/a', resolvedWritableRoots: ['/w'] });
    expect(parse({ toolName, resolvedWritePath: '' })?.resolvedWritePath).toBeNull();
  });

  it.each([null, '/a', {}, [''], [1], Array(65).fill('/a')])('treats malformed path evidence as unverifiable (%j)', (paths) => {
    expect(parse({ toolName: 'read', resolvedCredentialPaths: paths })?.resolvedCredentialPaths).toBeNull();
    expect(parse({ toolName: 'write', resolvedWritableRoots: paths })?.resolvedWritableRoots).toBeNull();
  });

  it('leaves evidence unset for tools that do not need it', () => {
    const payload = parse({ toolName: 'mcp__x__y' });
    expect(payload?.resolvedCredentialPaths).toBeUndefined();
    expect(payload?.resolvedWritePath).toBeUndefined();
    expect(payload?.resolvedWritableRoots).toBeUndefined();
  });
});
