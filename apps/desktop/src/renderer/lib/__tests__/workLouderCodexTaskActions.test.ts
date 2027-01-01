import { marked } from 'marked';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listMessagesFor: vi.fn(),
  writeText: vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined),
  forkAtMessage: vi.fn(),
  emitRefresh: vi.fn(),
  getSessionDeviceId: vi.fn(),
  refreshRemoteDeviceSessions: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/makerTransport', () => ({
  listMessagesFor: mocks.listMessagesFor,
}));
vi.mock('@/lib/sessionService', () => ({
  forkAtMessage: mocks.forkAtMessage,
}));
vi.mock('@/lib/sessionsBus', () => ({
  emitRefresh: mocks.emitRefresh,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: mocks.getSessionDeviceId,
}));
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: mocks.refreshRemoteDeviceSessions,
}));
vi.mock('@/lib/toast', () => ({
  toast: mocks.toast,
}));

import {
  copyCurrentTaskMarkdown,
  forkCurrentTaskFromKeyboard,
} from '../workLouderCodexTaskActions';

describe('workLouderCodexTaskActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listMessagesFor.mockReset();
    mocks.getSessionDeviceId.mockReturnValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText: mocks.writeText } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('forks at the latest assistant reply and opens the new task', async () => {
    mocks.listMessagesFor.mockResolvedValue([
      { role: 'assistant', clientId: 'a2', content: 'later', id: 'm2', createdAt: '2026-08-18T01:00:00.000Z' },
      { role: 'user', clientId: 'u2', content: 'again', id: 'm3', createdAt: '2026-08-18T00:30:00.000Z' },
      { role: 'assistant', clientId: 'a1', content: 'hi', id: 'm1', createdAt: '2026-08-18T00:00:00.000Z' },
    ]);
    mocks.forkAtMessage.mockResolvedValue({ id: 'forked' });
    const navigate = vi.fn();

    await forkCurrentTaskFromKeyboard('session-1', { navigate, t: (key) => key });

    expect(mocks.forkAtMessage).toHaveBeenCalledWith('session-1', 'a2');
    expect(mocks.emitRefresh).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledWith('/cc-agent/forked');
  });

  it('copies readable conversation markdown', async () => {
    const newestPage: Array<{
      role: 'user' | 'assistant';
      content: string;
      id: string;
      createdAt: string;
    }> = Array.from({ length: 100 }, (_, index) => ({
      role: 'user',
      content: `later-${index}`,
      id: `later-${index}`,
      createdAt: '2026-08-18T02:00:00.000Z',
    }));
    newestPage[0] = {
      role: 'assistant',
      content: 'latest',
      id: 'latest',
      createdAt: '2026-08-18T02:01:00.000Z',
    };
    mocks.listMessagesFor
      .mockResolvedValueOnce(newestPage)
      .mockResolvedValueOnce([
        { role: 'assistant', content: 'world', id: 'old-2', createdAt: '2026-08-18T00:01:00.000Z' },
        { role: 'user', content: 'hello', id: 'old-1', createdAt: '2026-08-18T00:00:00.000Z' },
      ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith(
      expect.stringMatching(/^## User\n\nhello\n\n## Cindy\n\nworld[\s\S]*## Cindy\n\nlatest$/),
    );
    expect(mocks.listMessagesFor).toHaveBeenCalledTimes(2);
    expect(mocks.toast.success).toHaveBeenCalled();
  });

  it.each([
    { scenario: 'plain body', body: 'Please review', renderedBody: '<p>Please review</p>\n' },
    {
      scenario: 'unclosed code fence',
      body: '```ts\nconst x = 1;',
      renderedBody: '<pre><code class="language-ts">const x = 1;\n</code></pre>\n',
    },
    {
      scenario: 'a code fence ended by a list boundary',
      body: '- Example:\n  ```ts\n  x\n\nOutside paragraph',
      renderedBody: '<p>Outside paragraph</p>\n',
    },
  ])('renders entity-like attachment names in copied Markdown with $scenario', async ({ body, renderedBody }) => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      {
        role: 'user',
        content: { text: body, files: [{ name: 'a&amp;b.txt', path: '/private/entity.txt' }] },
      },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledOnce();
    const copied = mocks.writeText.mock.calls[0][0];
    expect(await marked.parse(copied)).toContain(`${renderedBody}<p>a&amp;amp;b.txt</p>`);
  });

  it('preserves business JSON across ordinary turns even when it matches the verdict schema', async () => {
    const replies = [
      '结果：\n{"goal_status":"complete","count":2}',
      '{"goal_status":"continue"}',
      'Before {"goal_status":"waiting"} after',
      'Report\n```json\n{"goal_status":"blocked","reason":"stock"}\n```',
      '{"goal_setup":true,"ready":true}',
    ];
    mocks.listMessagesFor.mockResolvedValueOnce([
      { role: 'assistant', content: [{ type: 'text', text: '{"goal_' }, { type: 'text', text: 'status":"waiting"}' }] },
      ...replies.map((content) => ({ role: 'assistant', content })).reverse(),
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith(
      [...replies, '{"goal_status":"waiting"}'].map((text) => `## Cindy\n\n${text}`).join('\n\n'),
    );
    expect(mocks.listMessagesFor).toHaveBeenCalledTimes(1);
  });

  it('only hides verdicts between the objective and completion across remote pages', async () => {
    const status = '{"goal_status":"complete","reason":"ok"}';
    mocks.listMessagesFor.mockResolvedValueOnce([
      { role: 'assistant', content: status },
      { role: 'assistant', content: '', agentMeta: { goalCompletion: { turnsUsed: 2 } } },
      {
        role: 'assistant',
        content: `Done.\n${status}`,
        id: 'cursor',
        createdAt: '2026-08-18T02:00:00.000Z',
        agentMeta: { remoteRowsTrimmed: true },
      },
    ]).mockResolvedValueOnce([
      { role: 'assistant', content: 'Working.\n{"goal_status":"continue"}' },
      { role: 'user', content: 'Run', agentMeta: { goalObjective: { updated: false } } },
      { role: 'assistant', content: status },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith(
      `## Cindy\n\n${status}\n\n## User\n\nRun\n\n## Cindy\n\nWorking.\n\n## Cindy\n\nDone.\n\n## Cindy\n\n${status}`,
    );
    expect(mocks.listMessagesFor).toHaveBeenCalledTimes(2);
  });

  it('defers filtering until an older page confirms an unfinished goal and preserves user JSON', async () => {
    const status = '{"goal_status":"waiting"}';
    mocks.listMessagesFor.mockResolvedValueOnce([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Next.\n{"goal_' }, { type: 'text', text: 'status":"waiting"}' }],
        id: 'cursor',
        createdAt: '2026-08-18T02:00:00.000Z',
        agentMeta: { remoteRowsTrimmed: true },
      },
    ]).mockResolvedValueOnce([
      { role: 'user', content: 'Edit', agentMeta: { goalObjective: { updated: true } } },
      { role: 'assistant', content: `First.\n${status}` },
      { role: 'user', content: status, agentMeta: { goalObjective: { updated: false } } },
      { role: 'assistant', content: status },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith(
      `## Cindy\n\n${status}\n\n## User\n\n${status}\n\n## Cindy\n\nFirst.\n\n## User\n\nEdit\n\n## Cindy\n\nNext.`,
    );
  });

  it('copies assistant prose without trailing goal blocks', async () => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      { role: 'assistant', content: '', agentMeta: { goalCompletion: { turnsUsed: 1 } } },
      {
        role: 'assistant',
        content: 'Done.\n```json\n{"goal_status":"complete","reason":"ok"}\n```',
        id: 'assistant-1',
        createdAt: '2026-08-18T02:00:00.000Z',
      },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith('## Cindy\n\nDone.');
    expect(mocks.toast.success).toHaveBeenCalled();
  });

  it('removes braced verdicts from goal replies but keeps user text and ordinary replies', async () => {
    const verdict = JSON.stringify({ goal_status: 'complete', reason: 'Use "{name}" or }' });
    const tail = `\`\`\`json\n${verdict}\n\`\`\``;
    const split = tail.indexOf('{name}');
    const createdAt = '2026-08-18T02:00:00.000Z';
    mocks.listMessagesFor.mockResolvedValueOnce([
      { role: 'assistant', content: tail },
      { role: 'assistant', content: '', agentMeta: { goalCompletion: { turnsUsed: 2 } } },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: `Second.\n${tail.slice(0, split)}` },
          { type: 'text', text: tail.slice(split) },
        ],
        id: 'split',
        createdAt,
      },
      { role: 'assistant', content: `First.\n${tail}`, id: 'direct', createdAt },
      { role: 'user', content: tail, agentMeta: { goalObjective: { updated: false } } },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith(
      `## User\n\n${tail}\n\n## Cindy\n\nFirst.\n\n## Cindy\n\nSecond.\n\n## Cindy\n\n${tail}`,
    );
  });

  it('copies assistant prose with non-verdict goal JSON intact', async () => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      {
        role: 'assistant',
        content: 'Payload:\n{"goal_status":"complete","count":2}',
        id: 'assistant-1',
        createdAt: '2026-08-18T02:00:00.000Z',
      },
      {
        role: 'assistant',
        content: '{"goal_setup":"ready"}',
        id: 'assistant-2',
        createdAt: '2026-08-18T01:00:00.000Z',
      },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith(
      '## Cindy\n\n{"goal_setup":"ready"}\n\n## Cindy\n\nPayload:\n{"goal_status":"complete","count":2}',
    );
  });

  it('drops assistant sections whose visible body is empty after removing goal blocks', async () => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      {
        role: 'assistant',
        content: '```json\n{"goal_status":"complete","reason":"ok"}\n```',
        id: 'goal-only',
        createdAt: '2026-08-18T02:00:00.000Z',
      },
      {
        role: 'user',
        content: 'hello',
        agentMeta: { goalObjective: { updated: false } },
        id: 'user-1',
        createdAt: '2026-08-18T01:00:00.000Z',
      },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith('## User\n\nhello');
    expect(mocks.writeText.mock.calls[0]![0]).not.toContain('## Cindy');
    expect(mocks.writeText.mock.calls[0]![0]).not.toContain('goal_status');
  });

  it('warns instead of copying an empty heading for a goal-only conversation', async () => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      { role: 'assistant', content: '', agentMeta: { goalCompletion: { turnsUsed: 1 } } },
      { role: 'assistant', content: '```json\n{"goal_status":"complete","reason":"}"}\n```', id: 'status-only', createdAt: '2026-08-18T02:01:00.000Z' },
      { role: 'assistant', content: '{"goal_setup":true,"ready":true}', id: 'goal-only', createdAt: '2026-08-18T02:00:00.000Z' },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.toast.warning).toHaveBeenCalledWith(
      'settings.shortcuts.workLouderCodex.commands.copyConversationMarkdown.empty',
    );
  });

  it('continues across trimmed remote pages even when a page contains only tool rows', async () => {
    const createdAt = '2026-08-18T02:00:00.000Z';
    const agentMeta = { remoteRowsTrimmed: true, remoteContentTruncated: true };
    mocks.listMessagesFor
      .mockResolvedValueOnce([
        { role: 'tool_result', id: 'm4', content: 'result', createdAt, agentMeta },
        { role: 'tool_use', id: 'm3', content: 'call', createdAt, agentMeta },
      ])
      .mockResolvedValueOnce([
        { role: 'assistant', id: 'm2', content: 'reply', createdAt, agentMeta },
      ])
      .mockResolvedValueOnce([
        { role: 'user', id: 'm1', content: 'question', createdAt },
      ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    const beforeTs = Date.parse(createdAt);
    expect(mocks.listMessagesFor.mock.calls).toEqual([
      ['session-1', { limit: 100 }],
      ['session-1', { limit: 100, before: 'm3', beforeTs }],
      ['session-1', { limit: 100, before: 'm2', beforeTs }],
    ]);
    expect(mocks.writeText).toHaveBeenCalledOnce();
    expect(mocks.writeText).toHaveBeenCalledWith('## User\n\nquestion\n\n## Cindy\n\nreply');
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it('stops on a short page when only message content was truncated', async () => {
    mocks.listMessagesFor.mockResolvedValueOnce([
      { role: 'assistant', id: 'm1', content: 'preview', agentMeta: { remoteContentTruncated: true } },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.listMessagesFor).toHaveBeenCalledOnce();
    expect(mocks.writeText).toHaveBeenCalledWith('## Cindy\n\npreview');
  });

  it('fails without replacing the clipboard when a trimmed page repeats its cursor', async () => {
    const page = [
      { role: 'assistant', id: 'm2', content: 'reply', agentMeta: { remoteRowsTrimmed: true } },
    ];
    mocks.listMessagesFor
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(page)
      .mockResolvedValue([]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.listMessagesFor).toHaveBeenCalledTimes(2);
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'settings.shortcuts.workLouderCodex.commands.copyConversationMarkdown.failed',
    );
  });

  it('preserves the first code line in user text, assistant text and assistant blocks', async () => {
    mocks.listMessagesFor.mockResolvedValue([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '\tif ready:\n' },
          { type: 'tool_use', text: 'ignored' },
          { type: 'text', text: '\t\tship()' },
        ],
      },
      { role: 'assistant', content: '    # demo.py\n    print(42)' },
      { role: 'user', content: JSON.stringify({ text: ' \r\n    def run():\n        pass\n' }) },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith(
      '## User\n\n    def run():\n        pass\n\n' +
      '## Cindy\n\n    # demo.py\n    print(42)\n\n' +
      '## Cindy\n\n\tif ready:\n\t\tship()',
    );
  });

  it('keeps quote text and attachment names while skipping empty and non-dialogue rows', async () => {
    mocks.listMessagesFor.mockResolvedValue([
      { role: 'assistant', content: ' \t\n' },
      { role: 'tool_result', content: 'ignored' },
      { role: 'user', content: { text: '  ', files: [{ name: 'brief.pdf', path: '/brief.pdf' }] } },
      {
        role: 'user',
        content: { text: '> <!-- cindy-composer-quote -->\n> quoted\n\nreply', quotesEncoded: true },
      },
    ]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).toHaveBeenCalledWith('## User\n\n> quoted\n\nreply\n\n## User\n\nbrief.pdf');
  });

  it('shows an error when there is no assistant reply to fork from', async () => {
    mocks.listMessagesFor.mockResolvedValue([{ role: 'user', clientId: 'u1', content: 'hello' }]);

    await forkCurrentTaskFromKeyboard('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.forkAtMessage).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith('chat.userMessage.forkErrors.noPriorAssistant');
  });

  it('warns when there is no conversation text to copy', async () => {
    mocks.listMessagesFor.mockResolvedValue([]);

    await copyCurrentTaskMarkdown('session-1', { navigate: vi.fn(), t: (key) => key });

    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.toast.warning).toHaveBeenCalledWith(
      'settings.shortcuts.workLouderCodex.commands.copyConversationMarkdown.empty',
    );
  });
});
