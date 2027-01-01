import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentKind } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, userData, utility } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  userData: { dir: '' },
  utility: { calls: 0 },
}));

vi.mock('electron', () => ({
  app: { getPath: () => userData.dir, getAppPath: () => userData.dir, isPackaged: false },
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, fn) },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (event: { trusted?: boolean }) => {
    if (!event.trusted) throw new Error('PERMISSION_DENIED');
  },
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  agentSupportsOneShot: () => true,
  requestUtilityText: async () => {
    utility.calls += 1;
    return { ok: false };
  },
}));

import { registerMakerHelpIpc } from '../help.js';
import { registerHelpFeedbackIpc } from '../help-feedback.js';
import { createHelpAsk, createHelpFeedbackDrafts, type HelpAskPorts } from '../helpOperationsCore.js';

const question = { messages: [{ role: 'user', content: 'How do I add a provider?' }], locale: 'en' };
const draft = { question: 'q', answer: 'a', title: 'Add a provider', body: 'b', locale: 'en' };

function makerSpy() {
  return {
    listAvailableAgents: vi.fn((): AgentKind[] => ['codex']),
    getAgentAuthState: vi.fn(async () => ({ authenticated: true })),
    oneShot: vi.fn(async () => 'Open providers <action tab="providers" />'),
  };
}

beforeEach(async () => {
  userData.dir = await mkdtemp(path.join(os.tmpdir(), 'help-core-'));
  handlers.clear();
  utility.calls = 0;
});

afterEach(async () => {
  await rm(userData.dir, { recursive: true, force: true });
});

describe('help entry points refuse untrusted renderers', () => {
  it('asks no model for an untrusted help question', async () => {
    const maker = makerSpy();
    registerMakerHelpIpc(maker as never);
    await expect(handlers.get('maker:help:ask')!({ trusted: false, sender: { isDestroyed: () => false } }, question))
      .rejects.toThrow('PERMISSION_DENIED');
    expect(maker.listAvailableAgents).not.toHaveBeenCalled();
    expect(maker.getAgentAuthState).not.toHaveBeenCalled();
    expect(utility.calls).toBe(0);
  });

  it('stores no feedback draft for an untrusted renderer', async () => {
    registerHelpFeedbackIpc();
    await expect(handlers.get('maker:help:feedback:create')!({ trusted: false }, draft)).rejects.toThrow('PERMISSION_DENIED');
    expect(await readdir(userData.dir)).toEqual([]);
    await expect(handlers.get('maker:help:feedback:create')!({ trusted: true }, draft)).resolves.toMatchObject({ title: 'Add a provider' });
    expect(JSON.parse(await readFile(path.join(userData.dir, 'help-feedback-drafts.json'), 'utf8'))).toHaveLength(1);
  });
});

describe('help ask core', () => {
  function ports(overrides: Partial<HelpAskPorts> = {}) {
    let scope = 'owner-a';
    const maker = makerSpy();
    const value: HelpAskPorts = {
      maker,
      agentSupportsOneShot: () => true,
      readOwnerScopeKey: () => scope,
      isBoundaryPending: () => false,
      readAuxiliaryChain: () => ({ source: 'auto', snapshot: 'chain-1' }),
      readRecentSessionAgent: async () => 'codex',
      requestUtilityText: vi.fn(async () => ({ ok: false })),
      isAgentOneShotRouteDisabled: async () => false,
      ...overrides,
    };
    return { value, maker, switchOwner: () => { scope = 'owner-b'; } };
  }

  it('answers through the session agent when the automatic chain has no utility answer', async () => {
    const { value, maker } = ports();
    await expect(createHelpAsk(value)(question)).resolves.toEqual({
      kind: 'ai', answer: 'Open providers', action: { kind: 'settings-tab', tab: 'providers' },
    });
    expect(maker.oneShot).toHaveBeenCalledTimes(2);
  });

  async function answerPromptFor(topic: string, content: string): Promise<string> {
    const { value, maker } = ports();
    maker.oneShot.mockResolvedValueOnce(topic);
    await createHelpAsk(value)({ messages: [{ role: 'user', content }], locale: 'en' });
    return vi.mocked(value.requestUtilityText).mock.calls[1]?.[0] ?? '';
  }

  it('explains the cross-session restriction for other group members with tool access', async () => {
    const prompt = await answerPromptFor('buddies', 'Can another group member ask my buddy to message an existing session?');

    expect(prompt).toContain('Even with tool access, your buddy cannot send messages to other sessions when responding to another member.');
    expect(prompt).toContain('Approval cannot override this restriction.');
  });

  it.each(['feishu-bot', 'integrations'])('explains group member access under a buddy when help routes to %s alone', async (topic) => {
    const prompt = await answerPromptFor(topic, 'A buddy replies through my bot. How can other group members ask it questions?');

    expect(prompt).toContain('Members can ask too');
    expect(prompt).toMatch(/under \*\*Group\*\*[^\n]*when a buddy replies/);
    expect(prompt).toContain("You don't need to switch back to **Start new sessions**");
    expect(prompt).toContain('Follow buddy');
    expect(prompt).toMatch(/saved separately for \*\*Start new sessions\*\* and for each buddy[^\n]*check \*\*Members can ask too\*\*/);
    expect(prompt).toMatch(/Auto review at most[^\n]*pause until you @mention the bot there or click \*\*Resume\*\*/);
    expect(prompt).toMatch(/buddy's separate bot[^\n]*\*\*Messaging platforms\*\* page/);
    expect(prompt).toContain(topic === 'feishu-bot'
      ? "For a buddy's separate bot, groups where it was already answering members before this switch was added stay on; you can turn them off here. New groups start off."
      : 'On Feishu / Lark, WeCom, DingTalk and iMessage, new groups start off. On Telegram and Discord, a group follows the access you already gave it on that platform until you change the switch. If buddies share an iMessage connection, turning the switch off for a group turns it off for all of them; turning it on applies only to the buddy that currently replies there.');
    expect(prompt).not.toMatch(/no \*\*Members can ask too\*\* switch/i);
    expect(prompt).toMatch(/separate Cindy Host/);
    expect(prompt).not.toMatch(/can't (?:be )?change(?:d)? (?:them )?from this app/i);
    expect(prompt).not.toMatch(/buddy[^\n]*(?:hides[^\n]*Groups and DMs|Groups and DMs[^\n]*hidden)/i);
    if (topic === 'feishu-bot') {
      expect(prompt).not.toMatch(/only the bound user can ask/i);
      expect(prompt).toContain('`im:chat:read`');
      expect(prompt).toContain('`im:chat:readonly`');
      expect(prompt).toContain('Neither permission enables member questions');
    }
  });

  it('explains how a WeCom group gets listed without claiming a Host limits buddy-reply members', async () => {
    const prompt = await answerPromptFor('integrations', 'Why can’t other members ask my WeCom bot questions?');

    expect(prompt).toMatch(/WeCom[^\n]*bound user must @mention the bot there once/);
    expect(prompt).toMatch(/separate Cindy Host[^\n]*Host manages the bot and its group settings/);
    expect(prompt).not.toMatch(/only the bound user can ask/i);
    expect(prompt).not.toMatch(/can't (?:be )?change(?:d)? from this app/i);
  });

  it('never falls back to the session agent for a custom chain', async () => {
    const { value, maker } = ports({ readAuxiliaryChain: () => ({ source: 'custom', snapshot: 'chain-1' }) });
    await expect(createHelpAsk(value)(question)).resolves.toEqual({ kind: 'no-answer' });
    expect(maker.oneShot).not.toHaveBeenCalled();
  });

  it('drops the answer and stops dispatching after the account changes', async () => {
    const harness = ports();
    harness.value.requestUtilityText = vi.fn(async () => {
      harness.switchOwner();
      return { ok: false };
    });
    await expect(createHelpAsk(harness.value)(question)).resolves.toEqual({ kind: 'no-answer' });
    expect(harness.maker.oneShot).not.toHaveBeenCalled();
  });

  it('drops the answer when the caller check fails after a dispatch', async () => {
    const { value, maker } = ports();
    let live = true;
    maker.oneShot.mockImplementation(async () => { live = false; return 'late'; });
    const answer = await createHelpAsk(value)(question, () => { if (!live) throw new Error('gone'); });
    expect(answer).toEqual({ kind: 'no-answer' });
    expect(maker.oneShot).toHaveBeenCalledTimes(1);
  });
});

describe('help feedback drafts', () => {
  it('publishes nothing when the writer loses admission before the rename', async () => {
    const file = path.join(userData.dir, 'help-feedback-drafts.json');
    await writeFile(file, '[]');
    let checks = 0;
    const drafts = createHelpFeedbackDrafts({ file: () => file });
    await expect(drafts.create(draft, () => { if (++checks > 3) throw new Error('lease retired'); })).rejects.toThrow('lease retired');
    expect(await readFile(file, 'utf8')).toBe('[]');
    expect(await readdir(userData.dir)).toEqual(['help-feedback-drafts.json']);
  });

  it('keeps a corrupt draft file aside and starts a fresh list', async () => {
    const file = path.join(userData.dir, 'help-feedback-drafts.json');
    await writeFile(file, '{broken');
    const drafts = createHelpFeedbackDrafts({ file: () => file, now: () => new Date('2026-12-11T00:00:00.000Z') });
    await drafts.create(draft);
    expect(JSON.parse(await readFile(file, 'utf8'))).toHaveLength(1);
    expect(await readFile(`${file}.corrupted-2026-12-11T00-00-00-000Z`, 'utf8')).toBe('{broken');
  });
});
