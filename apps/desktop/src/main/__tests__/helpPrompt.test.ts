import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getAppPath: vi.fn(() => '/tmp/xdt-maker-test/app'),
    getPath: vi.fn(() => '/tmp/xdt-maker-test'),
    isPackaged: false,
  },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}));

import { buildHelpPrompt, parseAssistantOutput } from '../maker-ipc/help';
import { HELP_KNOWLEDGE } from '../maker-ipc/helpKnowledge.generated';
import { truncateHelpHistory, type HelpMessage } from '../../shared/helpTypes';

describe('parseAssistantOutput', () => {
  it('extracts a whitelisted action and strips the tag', () => {
    const r = parseAssistantOutput('Open API Keys and paste your key.\n<action tab="api-keys" />');
    expect(r).toEqual({
      kind: 'ai',
      answer: 'Open API Keys and paste your key.',
      action: { kind: 'settings-tab', tab: 'api-keys' },
    });
  });

  it('returns ai without action when there is no tag', () => {
    expect(parseAssistantOutput('Just some guidance.')).toEqual({
      kind: 'ai',
      answer: 'Just some guidance.',
    });
  });

  it('drops a non-whitelisted tab but keeps the prose', () => {
    expect(parseAssistantOutput('We have no Slack integration.\n<action tab="slack" />')).toEqual({
      kind: 'ai',
      answer: 'We have no Slack integration.',
    });
  });

  it.each(['builtin-tools', 'computer-use'])('opens the existing %s settings page from help', (tab) => {
    expect(parseAssistantOutput(`Open settings. <action tab="${tab}" />`)).toEqual({
      kind: 'ai', answer: 'Open settings.', action: { kind: 'settings-tab', tab },
    });
  });

  it('honors only the first action and strips every tag from the prose', () => {
    const r = parseAssistantOutput('a <action tab="import" /> b <action tab="api-keys" />');
    expect(r).toEqual({ kind: 'ai', answer: 'a  b', action: { kind: 'settings-tab', tab: 'import' } });
  });

  it('is case-insensitive and tolerates extra whitespace', () => {
    const r = parseAssistantOutput('Go there. <ACTION   tab="voice-input"/>');
    expect(r).toEqual({
      kind: 'ai',
      answer: 'Go there.',
      action: { kind: 'settings-tab', tab: 'voice-input' },
    });
  });

  it('returns no-answer for empty or whitespace-only output', () => {
    expect(parseAssistantOutput('')).toEqual({ kind: 'no-answer' });
    expect(parseAssistantOutput('   \n ')).toEqual({ kind: 'no-answer' });
  });

  it('returns no-answer when only an action tag is present', () => {
    expect(parseAssistantOutput('<action tab="import" />')).toEqual({ kind: 'no-answer' });
  });
});

describe('buildHelpPrompt', () => {
  const history: HelpMessage[] = [
    { role: 'user', content: 'how to import?' },
    { role: 'assistant', content: 'Open import.' },
    { role: 'user', content: 'not import, archive' },
  ];

  it('explains the Worker restriction on guest messages in sharing help', () => {
    const docs = HELP_KNOWLEDGE.filter(doc => doc.id === 'shared-tasks');
    const prompt = buildHelpPrompt(history, 'en', 'claude-code', docs);
    expect(prompt).toContain('Guest messages cannot trigger Worker assignments');
    expect(prompt).toContain('the permission mode you selected for the task, including **Full access**');
  });

  it('injects the locale name', () => {
    expect(buildHelpPrompt(history, 'zh-CN', 'claude-code', [])).toContain('Simplified Chinese');
    expect(buildHelpPrompt(history, 'ja', 'claude-code', [])).toContain('Japanese');
  });

  it('lists every allowed tab id', () => {
    const p = buildHelpPrompt(history, 'en', 'claude-code', []);
    for (const tab of ['import', 'providers', 'im-bot', 'voice-input', 'personalization']) {
      expect(p).toContain(tab);
    }
  });

  it('offers separate destinations for custom MCP servers and device automation', () => {
    const prompt = buildHelpPrompt(history, 'zh-CN', null, []);
    expect(prompt).toMatch(/^- builtin-tools -> .*custom MCP servers/im);
    expect(prompt).toMatch(/^- computer-use -> .*Android/im);
  });

  it('serializes history in order with the latest user turn last', () => {
    const p = buildHelpPrompt(history, 'en', 'claude-code', []);
    const iUser1 = p.indexOf('USER: how to import?');
    const iAssist = p.indexOf('ASSISTANT: Open import.');
    const iUser2 = p.indexOf('USER: not import, archive');
    expect(iUser1).toBeGreaterThanOrEqual(0);
    expect(iUser1).toBeLessThan(iAssist);
    expect(iAssist).toBeLessThan(iUser2);
    expect(p.trimEnd().endsWith('USER: not import, archive')).toBe(true);
  });

  it('adds a length hint for codex only', () => {
    expect(buildHelpPrompt(history, 'en', 'codex', [])).toContain('under 3 short sentences');
    expect(buildHelpPrompt(history, 'en', 'claude-code', [])).not.toContain('under 3 short sentences');
  });

  it('embeds routed doc content and forbids inventing beyond it', () => {
    const docs = [{ id: 'x', title: 'Test Topic', summary: 's', content: 'UNIQUE_BODY_TOKEN_42' }];
    const p = buildHelpPrompt(history, 'en', 'claude-code', docs);
    expect(p).toContain('UNIQUE_BODY_TOKEN_42');
    expect(p).toContain('Answer using ONLY the product knowledge below');
  });

  it('falls back to summaries when no docs were routed', () => {
    expect(buildHelpPrompt(history, 'en', 'claude-code', [])).toContain(
      'Only short topic summaries are available',
    );
  });

  it.each(['claude-code', 'codex'] as const)(
    'does not advertise disabled Cindy Make entries in the packaged help knowledge for %s',
    (agentKind) => {
      for (const docs of [HELP_KNOWLEDGE, []]) {
        const prompt = buildHelpPrompt(history, 'en', agentKind, docs);
        expect(prompt).not.toMatch(/cindy[ -]make/i);
      }
    },
  );

  it('explains progress card behavior consistently with the settings hint in the packaged help knowledge', () => {
    const docs = HELP_KNOWLEDGE.filter((doc) => doc.id === 'feishu-bot');
    expect(docs).toHaveLength(1);
    const prompt = buildHelpPrompt(history, 'en', 'claude-code', docs);
    expect(prompt).toContain('Turn off the progress card to hide progress');
    expect(prompt).toContain('Replies are usually sent in a new message after the work is finished');
    expect(prompt).toContain(
      'Before asking a question or requesting confirmation, some of the reply text may still be sent',
    );
    expect(prompt).toContain('You can still follow the task in Cindy');
    expect(prompt).toContain('Questions and approval requests still arrive');
    expect(prompt).not.toContain('receive the result in a new message when the task finishes');
  });

  it('explains silent run delivery and failure behavior consistently with the automation form', () => {
    const docs = HELP_KNOWLEDGE.filter((doc) => doc.id === 'scheduler');
    expect(docs).toHaveLength(1);
    const prompt = buildHelpPrompt(history, 'en', 'claude-code', docs);
    expect(prompt).toContain("don't notify or auto-post to Feishu, WeCom, or groups by default");
    expect(prompt).toContain('failures still follow your notification settings');
    expect(prompt).toContain('the same error may not notify again until it recovers');
    expect(prompt).not.toContain('failures still notify');
  });

  it.each(['claude-code', 'codex'] as const)(
    'packs cross-device automation preparation and manual assistance into the automation topic for %s',
    (agentKind) => {
      const docs = HELP_KNOWLEDGE.filter((doc) => doc.id === 'computer-use');
      expect(docs).toHaveLength(1);
      const prompt = buildHelpPrompt(history, 'en', agentKind, docs);
      expect(prompt).toContain('Remote Desktop');
      expect(prompt).toContain('send_to_session');
      expect(prompt).toContain('off by default');
      expect(prompt).toContain('needs no extra system permission');
      expect(prompt).toContain('Supported running sessions pick up changes when idle or on the next turn');
      expect(prompt).toContain('If the session does not support automatic tool updates, start a new session');
      expect(prompt).toContain('manual sign-in or input');
      expect(prompt).toContain('does not inherit paths from the source computer');
      expect(prompt).toContain('results and files stay there');
      expect(prompt).toContain('returned remote files and images');
      expect(prompt).toContain('Git repository the target computer can reach');
      expect(prompt).toContain('local files are not carried along with the message');
    },
  );

  it.each(['claude-code', 'codex'] as const)(
    'preserves enabled slash-command guidance in the packaged help knowledge for %s',
    (agentKind) => {
      const docs = HELP_KNOWLEDGE.filter((doc) => doc.id === 'commands');
      expect(docs).toHaveLength(1);
      const prompt = buildHelpPrompt(history, 'en', agentKind, docs);
      for (const command of ['/help', '/clear', '/cmd', '/issue', '/goal', '/workflows', '/jump-session']) {
        expect(prompt).toContain(command);
      }
      const clear = prompt.split('\n').find((line) => line.includes('`/clear`'));
      expect(clear).toContain('does not delete saved messages');
      expect(clear).toContain('Queued messages that have not been sent may be discarded');
    },
  );
});

describe('truncateHelpHistory', () => {
  const make = (n: number): HelpMessage[] =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `m${i}`,
    }));

  it('returns the same array when within the cap (<= 12)', () => {
    const h = make(12);
    expect(truncateHelpHistory(h)).toBe(h);
  });

  it('keeps the most recent MAX_HELP_MESSAGES when over the cap, when the tail naturally starts with a user', () => {
    const h = make(20);
    const t = truncateHelpHistory(h);
    expect(t).toEqual(h.slice(-12));
    expect(t).toHaveLength(12);
    expect(t[0].role).toBe('user');
  });

  it('drops a leading assistant from the tail so each assistant in the result has its paired user as immediate predecessor', () => {
    const h = make(13);
    const t = truncateHelpHistory(h);
    expect(t[0].role).toBe('user');
    expect(t).toEqual(h.slice(2));
    expect(t).toHaveLength(11);
  });

  it('preserves strict user/assistant alternation in the result', () => {
    const h = make(25);
    const t = truncateHelpHistory(h);
    for (let i = 0; i < t.length; i++) {
      const expected = i % 2 === 0 ? 'user' : 'assistant';
      expect(t[i].role).toBe(expected);
    }
  });
});
