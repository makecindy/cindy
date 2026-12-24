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

import { buildRouterPrompt, parseRouterOutput, pickHelpAgent } from '../maker-ipc/help';
import { HELP_KNOWLEDGE } from '../maker-ipc/helpKnowledge.generated';
import type { HelpMessage } from '../../shared/helpTypes';
import type { AgentKind } from '@cindy/maker-core';

const KNOWN = new Set(HELP_KNOWLEDGE.map((d) => d.id));

describe('parseRouterOutput', () => {
  it('keeps known ids from a comma-separated list', () => {
    expect(parseRouterOutput('providers, integrations', KNOWN)).toEqual(['providers', 'integrations']);
  });

  it('filters out unknown ids', () => {
    expect(parseRouterOutput('providers, totally-made-up', KNOWN)).toEqual(['providers']);
  });

  it('returns [] for NONE (case-insensitive) and for empty', () => {
    expect(parseRouterOutput('NONE', KNOWN)).toEqual([]);
    expect(parseRouterOutput('none', KNOWN)).toEqual([]);
    expect(parseRouterOutput('   \n ', KNOWN)).toEqual([]);
  });

  it('caps at 2 ids', () => {
    expect(parseRouterOutput('providers, integrations, voice-input', KNOWN)).toHaveLength(2);
  });

  it('dedupes and tolerates whitespace, newlines and case', () => {
    expect(parseRouterOutput('  PROVIDERS\n providers ', KNOWN)).toEqual(['providers']);
  });
});

describe('pickHelpAgent', () => {
  const makeMaker = (available: AgentKind[], authed: AgentKind[]) => ({
    listAvailableAgents: () => available,
    getAgentAuthState: async (kind: AgentKind) => ({ authenticated: authed.includes(kind) }),
  }) as unknown as Parameters<typeof pickHelpAgent>[0];

  it('never selects Pi for the help oneShot even when it is the most recent / only-authed agent', async () => {
    await expect(
      pickHelpAgent(makeMaker(['pi', 'codex'], ['pi', 'codex']), 'pi'),
    ).resolves.toBe('codex');
    await expect(
      pickHelpAgent(makeMaker(['pi'], ['pi']), 'pi'),
    ).resolves.toBeNull();
  });

  it('still honors a supported preferred agent over the static priority', async () => {
    await expect(
      pickHelpAgent(makeMaker(['claude-code', 'codex'], ['claude-code', 'codex']), 'codex'),
    ).resolves.toBe('codex');
  });
});

describe('buildRouterPrompt', () => {
  it('lists every topic id and includes the conversation', () => {
    const history: HelpMessage[] = [{ role: 'user', content: 'how do I connect slack?' }];
    const p = buildRouterPrompt(history);
    for (const d of HELP_KNOWLEDGE) expect(p).toContain(d.id);
    expect(p).toContain('USER: how do I connect slack?');
  });
});

describe('HELP_KNOWLEDGE invariants', () => {
  const ALLOWED = new Set([
    'general',
    'appearance',
    'personalization',
    'api-keys',
    'providers',
    'voice-input',
    'import',
    'connections',
    'im-bot',
    'about',
    'ghosts',
    'builtin-tools',
    'computer-use',
    'remote-control',
  ]);

  it('is non-empty', () => {
    expect(HELP_KNOWLEDGE.length).toBeGreaterThan(0);
  });

  it('has unique ids', () => {
    const ids = HELP_KNOWLEDGE.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has non-empty title/summary/content and only whitelisted (or omitted) tabs', () => {
    for (const d of HELP_KNOWLEDGE) {
      expect(d.title.trim().length).toBeGreaterThan(0);
      expect(d.summary.trim().length).toBeGreaterThan(0);
      expect(d.content.trim().length).toBeGreaterThan(0);
      if (d.tab !== undefined) expect(ALLOWED.has(d.tab)).toBe(true);
    }
  });

  it('Cindy AI guidance stays under providers; retired api-keys doc is gone', () => {
    const providers = HELP_KNOWLEDGE.find((d) => d.id === 'providers');

    expect(providers?.tab).toBe('providers');
    expect(providers?.title).toContain('Cindy AI');
    expect(providers?.summary).toContain('Settings > Providers');

    expect(HELP_KNOWLEDGE.find((d) => d.id === 'api-keys')).toBeUndefined();
  });

  it('explains automatic tool updates for supported running sessions, including MCP removal', () => {
    const topic = HELP_KNOWLEDGE.find((d) => d.id === 'tools')!;
    expect(topic.tab).toBe('builtin-tools');
    const tools = topic.content;
    const [builtIn, external] = tools.split('**Settings > Tools > External tools (custom MCP):**');

    expect(builtIn).toMatch(/supported running sessions.*when idle or on the next turn/i);
    expect(external).toMatch(/supported running sessions.*(?:remov|delet).*when idle or on the next turn/i);
    expect(tools).not.toMatch(/new or restarted|sessions already running aren't affected|then start a new session/i);
  });

  it('routes device automation help to its own settings page', () => {
    const automation = HELP_KNOWLEDGE.find((d) => d.id === 'computer-use');
    expect(automation?.tab).toBe('computer-use');
    expect(automation?.content).toContain('**Settings > Automation:**');
    expect(automation?.content).toContain('**Android automation**');
    expect(automation?.content).not.toMatch(/only to sessions started afterward/i);
    expect(automation?.content).toMatch(/supported running sessions.*when idle or on the next turn/i);
    expect(automation?.content).toMatch(/Computer and Android automation.*across all projects on this computer/i);
  });

  it('collaboration guidance includes Pi as a lead and worker, locally or over SSH (round 42)', () => {
    const collaboration = HELP_KNOWLEDGE.find((d) => d.id === 'collaboration');

    expect(collaboration?.content).toContain('Claude Code, Codex, and Pi sessions can lead, locally or over SSH');
    expect(collaboration?.content).toContain('Claude Code, Codex, or Pi');
    expect(collaboration?.content).not.toContain('Pi sessions are local-only');
    expect(collaboration?.content).not.toContain('SSH remote leads currently use Claude Code or Codex');
  });
});
