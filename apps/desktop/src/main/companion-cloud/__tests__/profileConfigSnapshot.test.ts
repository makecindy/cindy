import { describe, expect, it, vi } from 'vitest';

import { buildCompanionProfileConfigSnapshot } from '../profileConfigSnapshot';
import {
  COMPANION_AUTOMATION_PREFIX,
  COMPANION_CAPABILITIES_KEY,
  COMPANION_MEMORY_PREFIX,
  COMPANION_PROFILE_KEY,
  COMPANION_PROJECT_RULES_KEY,
  COMPANION_SKILL_FILES_PREFIX,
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

  it('ignores null deletion tombstones and prefers displayName from frontmatter', async () => {
    const result = await buildCompanionProfileConfigSnapshot({
      actor,
      restoreAvatar: vi.fn(async () => ({ portable: '' })),
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: {
            name: 'Writer',
            description: '',
            soul: 'Direct.',
            user: '',
            systemPrompt: '',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}active-skill`,
          value: {
            slug: 'active-skill',
            content: '---\nname: "active-skill"\nmetadata:\n  displayName: "Active Display"\ndescription: "Summary"\n---\n\nRun checks.\n',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}deleted-skill`,
          value: {
            slug: 'deleted-skill',
            content: '---\nname: "Deleted"\n---\n\nOld body.\n',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}deleted-skill`,
          value: null,
        },
        {
          key: COMPANION_SKILL_PREFIX,
          value: null,
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.snapshot.skills).toEqual([
      {
        slug: 'active-skill',
        name: 'Active Display',
        description: 'Summary',
        body: 'Run checks.',
        enabled: true,
      },
    ]);
  });

  it('preserves blank-body markers for frontmatter-only, blank, malformed, and empty-slug skill rows', async () => {
    const result = await buildCompanionProfileConfigSnapshot({
      actor,
      restoreAvatar: vi.fn(async () => ({ portable: '' })),
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: {
            name: 'Writer',
            description: '',
            soul: 'Direct.',
            user: '',
            systemPrompt: '',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}good-skill`,
          value: {
            slug: 'good-skill',
            content: '---\nname: "Good Skill"\ndescription: "Valid"\n---\n\nValid body.\n',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}repaired-skill`,
          value: 'corrupt-first',
        },
        {
          key: `${COMPANION_SKILL_PREFIX}repaired-skill`,
          value: {
            slug: 'repaired-skill',
            content: '---\nname: "Repaired"\ndescription: "Recovered"\n---\n\nRecovered body.\n',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}frontmatter-only`,
          value: {
            slug: 'frontmatter-only',
            content: '---\nname: "frontmatter-only"\nmetadata:\n  displayName: "Frontmatter Title"\n---\n   \n',
            enabled: false,
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}blank-content`,
          value: {
            slug: 'blank-content',
            name: 'Blank Content',
            content: '   \n',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}corrupt-value`,
          value: 'not-an-object',
        },
        {
          key: `${COMPANION_SKILL_PREFIX}deleted-object`,
          value: { deleted: true },
        },
        {
          key: COMPANION_SKILL_PREFIX,
          value: { content: 'invalid empty slug' },
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.snapshot.skills.filter((skill) => skill.body.trim()).map((skill) => skill.slug)).toEqual([
      'good-skill',
      'repaired-skill',
    ]);
    expect(result.snapshot.skills.filter((skill) => !skill.body.trim())).toEqual([
      { slug: '', name: '', description: '', body: '', enabled: false },
      { slug: 'blank-content', name: 'Blank Content', description: '', body: '', enabled: true },
      { slug: 'corrupt-value', name: 'corrupt-value', description: '', body: '', enabled: false },
      { slug: 'deleted-object', name: 'deleted-object', description: '', body: '', enabled: true },
      { slug: 'frontmatter-only', name: 'Frontmatter Title', description: '', body: '', enabled: false },
    ]);
  });

  it('emits a single slugless blank-body marker when empty or whitespace-only slug skill rows exist', async () => {
    const result = await buildCompanionProfileConfigSnapshot({
      actor,
      restoreAvatar: vi.fn(async () => ({ portable: '' })),
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: {
            name: 'Writer',
            description: '',
            soul: 'Direct.',
            user: '',
            systemPrompt: '',
          },
        },
        {
          key: COMPANION_SKILL_PREFIX,
          value: { content: 'orphan' },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}   `,
          value: { content: 'ignored' },
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.snapshot.skills).toEqual([
      { slug: '', name: '', description: '', body: '', enabled: false },
    ]);
  });

  it('marks skills with non-empty, omitted, truncated, or malformed skill-files rows as having sidecar files', async () => {
    const result = await buildCompanionProfileConfigSnapshot({
      actor,
      restoreAvatar: vi.fn(async () => ({ portable: '' })),
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: { name: 'Writer', description: '', soul: 'Direct.', user: '', systemPrompt: '' },
        },
        { key: `${COMPANION_SKILL_PREFIX}with-file`, value: { content: '---\nname: With File\n---\nRun script.' } },
        {
          key: `${COMPANION_SKILL_FILES_PREFIX}with-file`,
          value: { files: [{ path: 'scripts/run.sh', size: 12, sha256: 'abc', mediaId: 'm1' }], omitted: [], truncated: false },
        },
        { key: `${COMPANION_SKILL_PREFIX}with-omitted`, value: { content: '---\nname: With Omitted\n---\nUse data.' } },
        {
          key: `${COMPANION_SKILL_FILES_PREFIX}with-omitted`,
          value: { files: [], omitted: ['data/large.bin'], truncated: false },
        },
        { key: `${COMPANION_SKILL_PREFIX}corrupt-manifest`, value: { content: '---\nname: Corrupt Manifest\n---\nCheck.' } },
        { key: `${COMPANION_SKILL_FILES_PREFIX}corrupt-manifest`, value: 'unexpected-shape' },
        { key: `${COMPANION_SKILL_PREFIX}tombstone-files`, value: { content: '---\nname: Tombstone\n---\nClean.' } },
        { key: `${COMPANION_SKILL_FILES_PREFIX}tombstone-files`, value: null },
        { key: `${COMPANION_SKILL_PREFIX}empty-files`, value: { content: '---\nname: Empty Files\n---\nClean.' } },
        { key: `${COMPANION_SKILL_FILES_PREFIX}empty-files`, value: { files: [], omitted: [], truncated: false } },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    const bySlug = new Map(result.snapshot.skills.map((skill) => [skill.slug, skill]));
    expect(bySlug.get('with-file')?.hasSidecarFiles).toBe(true);
    expect(bySlug.get('with-omitted')?.hasSidecarFiles).toBe(true);
    expect(bySlug.get('corrupt-manifest')?.hasSidecarFiles).toBe(true);
    expect(bySlug.get('tombstone-files')?.hasSidecarFiles).toBeUndefined();
    expect(bySlug.get('empty-files')?.hasSidecarFiles).toBeUndefined();
  });
});
