import { describe, expect, it, vi } from 'vitest';

import { buildCompanionProfileConfigSnapshot } from '../profileConfigSnapshot';
import {
  COMPANION_AUTOMATION_PREFIX,
  COMPANION_CAPABILITIES_KEY,
  COMPANION_MEMORY_PREFIX,
  COMPANION_PROFILE_KEY,
  COMPANION_PROJECT_RULES_KEY,
  COMPANION_SKILL_PREFIX,
  COMPANION_WORKBENCH_KEY,
} from '../uploader';

describe('buildCompanionProfileConfigSnapshot', () => {
  const actor = {
    id: 'actor-1',
    externalId: 'bot_writer',
    name: 'Writer',
    avatar: 'https://cdn.example.com/avatar.png',
  };

  it('extracts portable profile, capabilities without models, personal skills, and avatar while excluding memory and workspace state', async () => {
    const restoreAvatar = vi.fn(async () => ({ imageBase64: 'aW1hZ2U=' }));
    const result = await buildCompanionProfileConfigSnapshot({
      actor,
      restoreAvatar,
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: {
            name: 'Writer Pro',
            description: 'Edits technical essays',
            soul: 'Be crisp and direct.',
            user: 'Prefers concise outlines.',
            systemPrompt: 'Custom prompt',
          },
        },
        {
          key: COMPANION_CAPABILITIES_KEY,
          value: {
            skills: ['writing-guide', 'missing-skill'],
            skillMode: 'allowlist',
            skillsExcluded: ['noisy-skill'],
            toolsets: ['docs'],
            toolsetMode: 'allowlist',
            mcpServers: ['mcp-notion'],
            mcpMode: 'allowlist',
            mcpServerNames: { 'mcp-notion': 'Notion Docs' },
            memory: true,
            inputHandoff: false,
            allowSchedulerFollow: true,
            systemSkillsOff: ['builtin-x'],
            gender: 'female',
            modelChain: [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic' }],
            taskModel: { harness: 'codex', model: 'gpt-5', providerId: 'openai' },
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}style-check`,
          value: {
            slug: 'style-check',
            content: '---\nname: "Style Check"\ndescription: "Reviews clarity"\n---\n\nCheck active voice.\n',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}paused-skill`,
          value: {
            slug: 'paused-skill',
            content: '---\nname: "Paused Skill"\ndescription: "Disabled copy"\n---\n\nHold for later.\n',
            enabled: false,
          },
        },
        {
          key: `${COMPANION_MEMORY_PREFIX}facts.md`,
          value: { filename: 'facts.md', content: 'PRIVATE SECRET MEMORY' },
        },
        {
          key: COMPANION_WORKBENCH_KEY,
          value: { directories: ['/Users/secret/project'] },
        },
        {
          key: COMPANION_PROJECT_RULES_KEY,
          value: { content: 'secret project rules' },
        },
        {
          key: `${COMPANION_AUTOMATION_PREFIX}job-1`,
          value: { name: 'secret schedule' },
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.snapshot).toEqual({
      name: 'Writer Pro',
      description: 'Edits technical essays',
      identitySource: 'Be crisp and direct.',
      userContextSource: 'Prefers concise outlines.',
      avatarImageBase64: 'aW1hZ2U=',
      skills: [
        {
          slug: 'paused-skill',
          name: 'Paused Skill',
          description: 'Disabled copy',
          body: 'Hold for later.',
          enabled: false,
        },
        {
          slug: 'style-check',
          name: 'Style Check',
          description: 'Reviews clarity',
          body: 'Check active voice.',
          enabled: true,
        },
      ],
      capabilities: {
        skills: ['writing-guide', 'missing-skill'],
        skillMode: 'allowlist',
        skillsExcluded: ['noisy-skill'],
        toolsets: ['docs'],
        toolsetMode: 'allowlist',
        mcpServers: ['mcp-notion'],
        mcpMode: 'allowlist',
        mcpServerNames: { 'mcp-notion': 'Notion Docs' },
        memory: true,
        inputHandoff: false,
        allowSchedulerFollow: true,
        systemSkillsOff: ['builtin-x'],
        gender: 'female',
      },
    });
    expect(JSON.stringify(result.snapshot)).not.toContain('PRIVATE SECRET MEMORY');
    expect(JSON.stringify(result.snapshot)).not.toContain('claude-sonnet-4-6');
    expect(JSON.stringify(result.snapshot)).not.toContain('/Users/secret/project');
  });

  it('returns PROFILE_SNAPSHOT_MISSING when companion.profile.v1 is absent', async () => {
    const result = await buildCompanionProfileConfigSnapshot({
      actor,
      rows: [],
      restoreAvatar: vi.fn(async () => ({ portable: '' })),
    });
    expect(result).toEqual({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });
  });

  it('blocks copying the default Cindy identity from cloud snapshots', async () => {
    const result = await buildCompanionProfileConfigSnapshot({
      actor: { ...actor, externalId: 'cindy-default', name: 'Cindy' },
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: {
            name: 'Cindy',
            description: 'Default',
            soul: 'Cindy soul',
            user: '',
            systemPrompt: '',
            templateId: 'cindy',
          },
        },
      ],
      restoreAvatar: vi.fn(async () => ({ portable: '' })),
    });
    expect(result).toEqual({ ok: false, code: 'CINDY_IDENTITY_BLOCKED' });
  });
});
