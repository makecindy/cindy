import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  aroundMessagesByClientIdFor: vi.fn(),
}));

vi.mock('@/lib/makerTransport', () => ({
  aroundMessagesByClientIdFor: mocks.aroundMessagesByClientIdFor,
}));

import type { Message } from '@/lib/ccAgent.types';
import { assistantDisplayContent } from '@/components/chat/AssistantMessage';
import { resolveSessionMessageText, sessionMessageDisplayText } from '@/lib/sessionMessageText';

function message(overrides: Partial<Message>): Message {
  return {
    id: 'row-1',
    clientId: 'client-1',
    sessionId: 'session-1',
    role: 'user',
    content: 'hello',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-07-22T00:00:00.000Z',
    ...overrides,
  };
}

describe('sessionMessageDisplayText', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads user text and hides private quote markers', () => {
    expect(
      sessionMessageDisplayText(
        message({
          content: JSON.stringify({
            text: '> <!-- cindy-composer-quote -->\n> quoted text\n\nreply',
            images: [],
            files: [],
            quotesEncoded: true,
          }),
        }),
      ),
    ).toBe('> quoted text\n\nreply');
  });

  it('uses attachment names when a user message has no text', () => {
    expect(
      sessionMessageDisplayText(
        message({
          content: { text: '', images: [], files: [{ name: 'brief.pdf', path: '/brief.pdf' }] },
        }),
      ),
    ).toBe('brief.pdf');
  });

  it('appends attachment names in markdown while leaving display text unchanged', () => {
    const msg = message({
      content: {
        text: 'Please review',
        images: [{ url: 'xdt-image://img/1', mimeType: 'image/png', originalName: 'shot[1].png' }],
        files: [{ name: 'report.pdf', path: '/private/report.pdf' }],
      },
    });
    expect(sessionMessageDisplayText(msg)).toBe('Please review');
    expect(sessionMessageDisplayText(msg, 'markdown')).toBe(
      'Please review\n\nshot\\[1\\].png · report.pdf',
    );
  });

  it('formats attachment-only markdown names and escapes markdown special characters', () => {
    const msg = message({
      content: {
        text: '',
        images: [],
        files: [{ name: '`notes`[1].md\n# injected', path: '/private/notes' }],
      },
    });
    expect(sessionMessageDisplayText(msg)).toBe('`notes`[1].md\n# injected');
    expect(sessionMessageDisplayText(msg, 'markdown')).toBe(
      '\\`notes\\`\\[1\\].md \\# injected',
    );
  });

  it.each([
    ['- report.pdf', '\\- report.pdf', 'Please review'],
    ['+ plus.txt', '\\+ plus.txt', ''],
    ['1. intro.md', '1\\. intro.md', ''],
  ])('keeps leading list markers literal in markdown attachment names: %s', (name, expected, text) => {
    const msg = message({
      content: { text, images: [], files: [{ name, path: '/private/notes' }] },
    });
    expect(sessionMessageDisplayText(msg, 'markdown')).toBe(
      [text, expected].filter(Boolean).join('\n\n'),
    );
    expect(sessionMessageDisplayText(msg)).toBe(text || name);
  });

  it('reads assistant prose but never stringifies structured tool rows', () => {
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: '  answer  ' }))).toBe(
      'answer',
    );
    expect(
      sessionMessageDisplayText(message({ role: 'tool_result', content: { output: 'secret' } })),
    ).toBeNull();
  });

  it('strips trailing goal_status and goal_setup blocks from assistant text', () => {
    const status = 'Done.\n```json\n{"goal_status":"complete","reason":"ok"}\n```';
    const spaced = 'Done.\n```json\n{"goal_status" : "complete","reason":"ok"}\n```';
    const setup = 'Need details.\n\n```json\n{"goal_setup":true,"ready":false,"objective":"x"}\n```';
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: status }))).toBe('Done.');
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: status }), 'markdown')).toBe('Done.');
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: spaced }))).toBe('Done.');
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: setup }))).toBe('Need details.');
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: setup }), 'markdown')).toBe('Need details.');
  });

  it('strips goal blocks split across assistant text blocks in array content', () => {
    const status = message({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Done.\n```json\n{"goal_' },
        { type: 'tool_use', text: 'ignored' },
        { type: 'text', text: 'status":"complete","reason":"ok"}\n```' },
      ] as never,
    });
    const setup = message({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Need details.\n' },
        { type: 'text', text: '{"goal_setup":true,"ready":false,"objective":"x"}' },
      ] as never,
    });
    expect(sessionMessageDisplayText(status)).toBe('Done.');
    expect(sessionMessageDisplayText(status, 'markdown')).toBe('Done.');
    expect(sessionMessageDisplayText(setup)).toBe('Need details.');
    expect(sessionMessageDisplayText(setup, 'markdown')).toBe('Need details.');
  });

  it('returns null when removing the goal block leaves no assistant text', () => {
    const status = '```json\n{"goal_status":"complete","reason":"ok"}\n```';
    const setup = [
      { type: 'text', text: '{"goal_setup":true,' },
      { type: 'text', text: '"ready":true}' },
    ];
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: status }))).toBeNull();
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: status }), 'markdown')).toBeNull();
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: setup as never }))).toBeNull();
  });

  it('keeps ordinary JSON, inline goal text and user-authored goal blocks unchanged', () => {
    const ordinary = 'Payload:\n{"name":"demo","count":2}';
    const inline = 'Protocol emits {"goal_status":"complete"} in the middle of a turn.';
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: ordinary }))).toBe(ordinary);
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: inline }))).toBe(inline);
    const userGoal = 'Done.\n```json\n{"goal_status":"complete","reason":"ok"}\n```';
    expect(
      sessionMessageDisplayText(message({
        role: 'user',
        content: JSON.stringify({ text: userGoal, images: [], files: [] }),
      })),
    ).toBe(userGoal);
  });

  it('keeps trailing ordinary JSON when goal keys only appear as values in string and array content', () => {
    const bare = '{"field":"goal_status","count":2}';
    const fenced = 'Result:\n\n```json\n{"column":"goal_setup","enabled":false}\n```';
    for (const format of ['display', 'markdown'] as const) {
      expect(sessionMessageDisplayText(message({ role: 'assistant', content: bare }), format)).toBe(bare);
      expect(sessionMessageDisplayText(message({ role: 'assistant', content: fenced }), format)).toBe(fenced);
      expect(
        sessionMessageDisplayText(
          message({
            role: 'assistant',
            content: [
              { type: 'text', text: '{"field":' },
              { type: 'text', text: '"goal_status","count":2}' },
            ] as never,
          }),
          format,
        ),
      ).toBe(bare);
      expect(
        sessionMessageDisplayText(
          message({
            role: 'assistant',
            content: [
              { type: 'text', text: 'Result:\n\n```json\n{"column":' },
              { type: 'text', text: '"goal_setup","enabled":false}\n```' },
            ] as never,
          }),
          format,
        ),
      ).toBe(fenced);
    }
  });

  it('matches AssistantMessage while streaming an unfinished goal block', () => {
    const partial = 'Working on it.\n\n```json\n{"goal_status":"continue","reason":"';
    const complete = 'Working on it.\n\n```json\n{"goal_status":"continue","reason":"still working"}\n```';
    const partialText = sessionMessageDisplayText(message({ role: 'assistant', content: partial }));
    const completeText = sessionMessageDisplayText(message({ role: 'assistant', content: complete }));
    expect(partialText).toBe(assistantDisplayContent(partial));
    expect(completeText).toBe(assistantDisplayContent(complete));
  });

  it('fetches only the anchored row and selects the matching client id', async () => {
    mocks.aroundMessagesByClientIdFor.mockResolvedValue([
      message({ clientId: 'other', content: 'other' }),
      message({ clientId: 'target', content: 'target body' }),
    ]);

    await expect(resolveSessionMessageText('session-1', 'target')).resolves.toBe('target body');
    expect(mocks.aroundMessagesByClientIdFor).toHaveBeenCalledWith('session-1', 'target', {
      radius: 0,
    });
  });
  it('preserves non-verdict goal JSON while stripping valid verdicts from text and array content', () => {
    const preserved = [
      '{"goal_status":"draft","count":2}',
      '{"goal_status":1}',
      '{"goal_status":"Complete"}',
      '{"goal_setup":false}',
      '{"goal_setup":"ready"}',
      'Payload:\n{"goal_status":"draft","count":2}',
      '{"goal_status":"draft","reason":"\\"goal_status\\":\\"complete\\""}',
      '{"not_\\"goal_status":"complete"}',
      '{"not_\\"goal_setup":true}',
      '{"goal_setup":true_ish}',
    ];
    for (const content of preserved) {
      for (const format of ['display', 'markdown'] as const) {
        expect(sessionMessageDisplayText(message({ role: 'assistant', content }), format)).toBe(content);
        expect(
          sessionMessageDisplayText(
            message({ role: 'assistant', content: [{ type: 'text', text: content }] as never }),
            format,
          ),
        ).toBe(content);
      }
    }
    for (const status of ['complete', 'continue', 'blocked', 'waiting']) {
      const content = `Done.\n{\"goal_status\":\"${status}\",\"reason\":\"ok\"}`;
      expect(sessionMessageDisplayText(message({ role: 'assistant', content }))).toBe('Done.');
      expect(sessionMessageDisplayText(message({ role: 'assistant', content }), 'markdown')).toBe('Done.');
    }
    const malformedVerdicts = [
      '{"goal_status":"complete","reason":"已完成"登录"功能"}',
      '{"goal_status":"complete","reason":"line1\nline2\tok"}',
      '{"goal_status":"complete","reason":"ok",}',
      String.raw`{"goal_status":"complete","reason":"C:\dir"}`,
    ];
    for (const payload of malformedVerdicts) {
      for (const content of [`Hi.\n${payload}`, `Hi.\n\n\`\`\`json\n${payload}\n\`\`\``]) {
        expect(sessionMessageDisplayText(message({ role: 'assistant', content }))).toBe('Hi.');
        expect(sessionMessageDisplayText(message({ role: 'assistant', content }), 'markdown')).toBe('Hi.');
      }
    }
    const backticks = 'Done.\n\n```json\n{"goal_status":"complete","reason":"Use ``` fences."}\n```';
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: backticks }))).toBe('Done.');
    expect(sessionMessageDisplayText(message({ role: 'assistant', content: backticks }), 'markdown')).toBe('Done.');
  });

});
