import { describe, expect, it } from 'vitest';

import { readCompanionConfigSnapshot } from '../configSnapshot.js';
import type { CompanionApi } from '../types.js';
import {
  COMPANION_AUTOMATION_PREFIX,
  COMPANION_CAPABILITIES_KEY,
  COMPANION_MEMORY_PREFIX,
  COMPANION_PROFILE_KEY,
  COMPANION_SKILL_PREFIX,
} from '../uploader.js';

function makeApi(rows: unknown[]): CompanionApi {
  return async <T,>() => rows as T;
}

describe('readCompanionConfigSnapshot', () => {
  const actor = { id: 'actor-1', externalId: 'bot_coach', name: 'Coach', avatar: 'https://cdn.example/avatar.png' };

  it('extracts portable profile, capabilities without model overrides, personal skills, and avatar without memory or automations', async () => {
    const api = makeApi([
      {
        key: COMPANION_PROFILE_KEY,
        revision: 1,
        value: {
          name: 'Product Coach',
          description: 'Helps shape product specs',
          soul: 'Direct and concise partner',
          systemPrompt: 'ignored',
          user: 'Prefers bullet points',
          avatarColor: 'emerald',
          gender: 'female',
        },
      },
      {
        key: COMPANION_CAPABILITIES_KEY,
        revision: 1,
        value: {
          skills: ['writing', 'research'],
          skillMode: 'allowlist',
          skillsExcluded: ['legacy'],
          toolsets: ['docs'],
          toolsetMode: 'allowlist',
          mcpServers: ['mcp-linear'],
          mcpMode: 'allowlist',
          mcpServerNames: { 'mcp-linear': 'Linear' },
          memory: true,
          inputHandoff: false,
          allowSchedulerFollow: true,
          systemSkillsOff: ['web-search'],
          modelChain: [{ harness: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'high', fastMode: false }],
          taskModel: { harness: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'low', fastMode: true },
        },
      },
      {
        key: `${COMPANION_SKILL_PREFIX}spec-review`,
        revision: 1,
        value: {
          enabled: true,
          content: '---\nname: Spec Review\ndescription: Reviews PRDs\n---\n\nCheck goals and risks.',
        },
      },
      {
        key: `${COMPANION_SKILL_PREFIX}draft-notes`,
        revision: 1,
        value: {
          enabled: false,
          content: '---\nname: Draft Notes\ndescription: Cleans notes\n---\n\nTurn notes into outline.',
        },
      },
      {
        key: `${COMPANION_MEMORY_PREFIX}2026-01-01.md`,
        revision: 1,
        value: { content: 'Private memory entry' },
      },
      {
        key: `${COMPANION_AUTOMATION_PREFIX}job-1`,
        revision: 1,
        value: { schedule: '0 9 * * *' },
      },
    ]);

    const result = await readCompanionConfigSnapshot({
      api,
      actor,
      botId: 'bot_coach',
      restoreAvatar: async () => ({ imageBase64: 'YWJj' }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot).toEqual({
      name: 'Product Coach',
      description: 'Helps shape product specs',
      identitySource: 'Direct and concise partner',
      userContextSource: 'Prefers bullet points',
      avatarImageBase64: 'YWJj',
      avatarColor: 'emerald',
      gender: 'female',
      capabilities: {
        skills: ['writing', 'research'],
        skillMode: 'allowlist',
        skillsExcluded: ['legacy'],
        toolsets: ['docs'],
        toolsetMode: 'allowlist',
        mcpServers: ['mcp-linear'],
        mcpMode: 'allowlist',
        mcpServerNames: { 'mcp-linear': 'Linear' },
        memory: true,
        inputHandoff: false,
        allowSchedulerFollow: true,
        systemSkillsOff: ['web-search'],
      },
      personalSkills: [
        {
          slug: 'spec-review',
          name: 'Spec Review',
          description: 'Reviews PRDs',
          body: 'Check goals and risks.',
          enabled: true,
        },
        {
          slug: 'draft-notes',
          name: 'Draft Notes',
          description: 'Cleans notes',
          body: 'Turn notes into outline.',
          enabled: false,
        },
      ],
    });
    expect('modelChain' in result.snapshot.capabilities).toBe(false);
    expect('taskModel' in result.snapshot.capabilities).toBe(false);
  });

  it('returns PROFILE_SNAPSHOT_MISSING when no profile snapshot exists', async () => {
    const api = makeApi([]);
    const result = await readCompanionConfigSnapshot({ api, actor, botId: 'bot_coach' });
    expect(result).toEqual({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });
  });

  it('refuses default Cindy identity snapshots', async () => {
    const api = makeApi([
      {
        key: COMPANION_PROFILE_KEY,
        revision: 1,
        value: {
          name: 'Cindy',
          description: '',
          soul: 'Default Cindy',
          systemPrompt: '',
          user: '',
          templateId: 'cindy',
        },
      },
    ]);
    const result = await readCompanionConfigSnapshot({
      api,
      actor: { ...actor, externalId: 'cindy-default' },
      botId: 'cindy-default',
    });
    expect(result).toEqual({ ok: false, code: 'CINDY_NOT_ALLOWED' });
  });
});
