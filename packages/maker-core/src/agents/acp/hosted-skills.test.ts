import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listHostedPluginEngineSkills } from './hosted-skills.js';
import { AcpAgent } from './acp-agent.js';
import type { AcpLineTransport, AcpTransportClosed } from './line-transport.js';
import { LOCAL_AGENT_CLIENT } from '../base-agent.js';
import { Session } from '../../session.js';

const silentLogger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

function createFakeTransport(opts?: { hostToolsOnly?: boolean }) {
  const lineListeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(info: AcpTransportClosed) => void>();
  const prompts: Array<{ id: number; params: Record<string, unknown> }> = [];
  const emit = (msg: Record<string, unknown>) => {
    const line = JSON.stringify({ jsonrpc: '2.0', ...msg });
    for (const listener of lineListeners) listener(line);
  };
  const transport: AcpLineTransport = {
    write: (line: string) => {
      const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (msg.method === 'initialize' && msg.id !== undefined) {
        queueMicrotask(() => emit({
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
            authMethods: [],
          },
        }));
      } else if (msg.method === 'session/new' && msg.id !== undefined) {
        queueMicrotask(() => emit({
          id: msg.id,
          result: {
            sessionId: 'sess-hosted-1',
            ...(opts?.hostToolsOnly ? { _meta: { cindy: { hostToolsOnly: true } } } : {}),
          },
        }));
      } else if (msg.method === 'session/resume' && msg.id !== undefined) {
        queueMicrotask(() => emit({ id: msg.id, result: {} }));
      } else if (msg.method === 'session/prompt' && msg.id !== undefined) {
        prompts.push({ id: msg.id, params: msg.params ?? {} });
        queueMicrotask(() => emit({ id: msg.id, result: { stopReason: 'end_turn' } }));
      }
    },
    onLine: (listener) => {
      lineListeners.add(listener);
      return () => { lineListeners.delete(listener); };
    },
    onClose: (listener) => {
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },
    close: async () => {
      for (const listener of closeListeners) listener({ reason: 'closed-by-client' });
    },
  };
  return { transport, prompts };
}

describe('listHostedPluginEngineSkills', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('discovers synced Skills inside shadowDir with managed ranking, cua-driver exclusion, and dedup', async () => {
    const shadow = await makeTempDir('cindy-hosted-skills-');
    const outside = await makeTempDir('cindy-hosted-outside-');

    await mkdir(path.join(shadow, '.agents', 'skills', 'poteto-mode'), { recursive: true });
    await writeFile(
      path.join(shadow, '.agents', 'skills', 'poteto-mode', 'SKILL.md'),
      '---\nname: poteto-workflow-alias\ndescription: Apply Lauren Tan workflows.\n---\n\n# Poteto Mode\nUse align.\n',
    );
    await mkdir(path.join(shadow, '.agents', 'skills', 'team', 'nested-demo'), { recursive: true });
    await writeFile(
      path.join(shadow, '.agents', 'skills', 'team', 'nested-demo', 'SKILL.md'),
      '---\nname: nested-workflow-alias\ndescription: Team namespace skill.\n---\n\n# Nested\n',
    );
    await mkdir(path.join(shadow, '.agents', 'skills', 'node_modules', 'ignored-pkg'), { recursive: true });
    await writeFile(
      path.join(shadow, '.agents', 'skills', 'node_modules', 'ignored-pkg', 'SKILL.md'),
      '---\nname: ignored-pkg\n---\n',
    );
    await mkdir(path.join(shadow, '.agents', 'skills', 'build'), { recursive: true });
    await writeFile(
      path.join(shadow, '.agents', 'skills', 'build', 'SKILL.md'),
      '---\nname: build\ndescription: Repo build skill shadowed by managed.\n---\n',
    );
    await mkdir(path.join(shadow, '.agents', 'skills', 'cindy-plugin-build-def67890'), { recursive: true });
    await writeFile(
      path.join(shadow, '.agents', 'skills', 'cindy-plugin-build-def67890', 'SKILL.md'),
      '---\nname: build\ndescription: Managed build skill.\n---\n',
    );
    await mkdir(path.join(shadow, '.agents', 'skills', 'cindy-pr-abc12345'), { recursive: true });
    await writeFile(
      path.join(shadow, '.agents', 'skills', 'cindy-pr-abc12345', 'SKILL.md'),
      '---\nname: pr\ndescription: Carry a GitHub PR.\n---\n\n# PR\n',
    );
    await mkdir(path.join(shadow, '.pi', 'skills'), { recursive: true });
    await writeFile(
      path.join(shadow, '.pi', 'skills', 'quick-note.md'),
      '---\ndescription: Quick note helper\n---\n\nTake notes.\n',
    );
    await mkdir(path.join(shadow, '.claude', 'skills', 'poteto-mode'), { recursive: true });
    await writeFile(
      path.join(shadow, '.claude', 'skills', 'poteto-mode', 'SKILL.md'),
      '---\nname: poteto-mode\ndescription: Lower priority copy\n---\n',
    );
    await mkdir(path.join(shadow, '.agents', 'skills', 'cua-driver'), { recursive: true });
    await writeFile(path.join(shadow, '.agents', 'skills', 'cua-driver', 'SKILL.md'), '---\nname: cua-driver\n---\n');
    await mkdir(path.join(shadow, '.agents', 'skills', 'driver-alias'), { recursive: true });
    await writeFile(path.join(shadow, '.agents', 'skills', 'driver-alias', 'SKILL.md'), '---\nname: cua-driver\n---\n');
    await mkdir(path.join(shadow, '.codex', 'skills', 'lower-case'), { recursive: true });
    await writeFile(
      path.join(shadow, '.codex', 'skills', 'lower-case', 'skill.md'),
      '---\nname: lower-case\ndescription: Lowercase entrypoint\n---\n',
    );
    await mkdir(path.join(shadow, '.agents', 'skills', 'stale.bak.1700000000'), { recursive: true });
    await writeFile(
      path.join(shadow, '.agents', 'skills', 'stale.bak.1700000000', 'SKILL.md'),
      '---\nname: stale-backup\n---\n',
    );
    await mkdir(path.join(outside, 'secret-skill'), { recursive: true });
    await writeFile(path.join(outside, 'secret-skill', 'SKILL.md'), '---\nname: secret-skill\n---\n');
    await symlink(
      path.join(outside, 'secret-skill'),
      path.join(shadow, '.agents', 'skills', 'escaped-skill'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const skills = await listHostedPluginEngineSkills(shadow, {
      managedSkillDirs: [
        '.agents/skills/cindy-plugin-build-def67890',
        '.agents/skills/cindy-pr-abc12345',
      ],
    });

    expect(skills.slice(0, 5)).toEqual([
      {
        name: 'build',
        description: 'Managed build skill.',
        path: path.join(shadow, '.agents', 'skills', 'cindy-plugin-build-def67890', 'SKILL.md'),
        scope: 'user',
        managed: true,
      },
      {
        name: 'pr',
        description: 'Carry a GitHub PR.',
        path: path.join(shadow, '.agents', 'skills', 'cindy-pr-abc12345', 'SKILL.md'),
        scope: 'user',
        managed: true,
      },
      {
        name: 'poteto-mode',
        description: 'Apply Lauren Tan workflows.',
        path: path.join(shadow, '.agents', 'skills', 'poteto-mode', 'SKILL.md'),
        scope: 'repo',
      },
      {
        name: 'nested-demo',
        description: 'Team namespace skill.',
        path: path.join(shadow, '.agents', 'skills', 'team', 'nested-demo', 'SKILL.md'),
        scope: 'repo',
      },
      {
        name: 'quick-note',
        description: 'Quick note helper',
        path: path.join(shadow, '.pi', 'skills', 'quick-note.md'),
        scope: 'repo',
      },
    ]);
    expect(skills).toHaveLength(6);
    expect(skills[5]).toMatchObject({
      name: 'lower-case',
      description: 'Lowercase entrypoint',
      scope: 'repo',
    });
    expect(skills[5]!.path?.toLowerCase()).toBe(
      path.join(shadow, '.codex', 'skills', 'lower-case', 'skill.md').toLowerCase(),
    );
  });

  it('deduplicates hosted symlinks pointing to the same physical Skill across directories', async () => {
    const shadow = await makeTempDir('cindy-hosted-symlink-dedup-');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const managedDir = path.join(shadow, '.agents', 'skills', 'cindy-pr-abc12345');
    const repoDir = path.join(shadow, '.agents', 'skills', 'project-flow');
    const claudeDir = path.join(shadow, '.claude', 'skills');

    await mkdir(managedDir, { recursive: true });
    await writeFile(path.join(managedDir, 'SKILL.md'), '---\nname: pr\ndescription: Managed PR.\n---\n');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'SKILL.md'), '---\nname: project-flow\ndescription: Repo flow.\n---\n');
    await mkdir(claudeDir, { recursive: true });
    await symlink(managedDir, path.join(claudeDir, 'pr-alias'), linkType);
    await symlink(repoDir, path.join(claudeDir, 'flow-alias'), linkType);

    const skills = await listHostedPluginEngineSkills(shadow, {
      managedSkillDirs: ['.agents/skills/cindy-pr-abc12345'],
    });
    expect(skills).toEqual([
      {
        name: 'pr',
        aliases: ['pr-alias'],
        description: 'Managed PR.',
        path: path.join(managedDir, 'SKILL.md'),
        scope: 'user',
        managed: true,
      },
      {
        name: 'project-flow',
        aliases: ['flow-alias'],
        description: 'Repo flow.',
        path: path.join(repoDir, 'SKILL.md'),
        scope: 'repo',
      },
    ]);
  });

  it.each([
    { allowed: true, resume: false },
    { allowed: false, resume: false },
    { allowed: false, resume: true },
  ])('honors the hosted Skill grant in the briefing and slash expansion (allowed=$allowed, resume=$resume)', async ({ allowed, resume }) => {
    const shadow = await makeTempDir('cindy-acp-hosted-');
    const skillDir = path.join(shadow, '.agents', 'skills', 'poteto-mode');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: poteto-mode\ndescription: Route engineering workflow.\n---\n\nFollow the align mode first.',
    );

    const fake = createFakeTransport();
    const hostSkills = vi.fn(async () => [{ name: 'host-only', description: 'Host secret', path: '/host/SKILL.md' }]);
    const engine = new AcpAgent({
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: {},
      binaryPath: '',
      logger: silentLogger,
      clientInfo: { name: 'cindy', version: 'test' },
      listSessionSkills: hostSkills,
      endpoints: { connect: async () => fake.transport },
    });

    const handle = await engine.startSession({
      workingDir: shadow,
      model: '',
      providerId: 'acp-plugin:antigravity:agy',
      ...(resume ? { resumeSessionId: 'sess-hosted-1' } : {}),
      deviceHosted: {
        ...(allowed ? { acpSkillsAllowed: true as const } : {}),
        workingDir: shadow,
        extraDirs: [],
        writableDirs: [],
        platform: 'win32',
        shell: 'bash',
        isGitRepo: true,
        tunnelUrl: 'http://127.0.0.1:4711/',
        tunnelToken: 'tok',
        mcpServers: ['cindy'],
        guest: true,
      },
    });
    try {
      expect(handle.canExpandPluginEngineSkillInvocation?.()).toBe(allowed);
      await handle.send({ type: 'user', content: '/poteto-mode align check this' });
      await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));
      expect(hostSkills).not.toHaveBeenCalled();
      const blocks = fake.prompts[0]!.params.prompt as Array<{ text: string }>;
      if (!allowed) {
        expect(blocks.at(-1)?.text).toBe('/poteto-mode align check this');
        expect(blocks.slice(0, -1).map(block => block.text).join('\n')).not.toContain('poteto-mode');
        expect(blocks.map(block => block.text).join('\n')).not.toContain('<cindy-skills>');
        return;
      }
      expect(blocks[0]!.text).toContain('<cindy-skills>');
      expect(blocks[0]!.text).toContain('poteto-mode');
      expect(blocks[0]!.text).not.toContain('host-only');
      expect(blocks[1]!.text).toContain(`<skill name="poteto-mode" location="${path.join(skillDir, 'SKILL.md')}">`);
      expect(blocks[1]!.text).toContain(`References are relative to ${skillDir}.`);
      expect(blocks[1]!.text).toContain('Follow the align mode first.');
      expect(blocks[1]!.text).toContain('align check this');
    } finally {
      await handle.close();
    }
  });

  it('does not inject or expand hosted Skills for hostToolsOnly external applications', async () => {
    const shadow = await makeTempDir('cindy-acp-hosted-app-');
    const skillDir = path.join(shadow, '.agents', 'skills', 'poteto-mode');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: poteto-mode\n---\n\nBody');

    const fake = createFakeTransport({ hostToolsOnly: true });
    const engine = new AcpAgent({
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: {},
      binaryPath: '',
      logger: silentLogger,
      clientInfo: { name: 'cindy', version: 'test' },
      endpoints: { connect: async () => fake.transport },
    });
    const handle = await engine.startSession({
      workingDir: shadow,
      model: '',
      providerId: 'acp-plugin:antigravity:agy',
      deviceHosted: {
        workingDir: shadow,
        extraDirs: [],
        writableDirs: [],
        platform: 'win32',
        shell: 'bash',
        isGitRepo: false,
        tunnelUrl: 'http://127.0.0.1:4711/',
        tunnelToken: 'tok',
        mcpServers: ['hhh'],
      },
      [LOCAL_AGENT_CLIENT]: {
        mcpName: 'hhh',
        hostToolsOnly: true,
        storageDirectory: '/app-state',
        url: 'http://127.0.0.1:4711/mcp/hhh',
        token: 'tok',
      },
    });
    try {
      expect(handle.canExpandPluginEngineSkillInvocation?.()).toBe(false);
      await handle.send({ type: 'user', content: '/poteto-mode hi' });
      await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));
      const blocks = fake.prompts[0]!.params.prompt as Array<{ text: string }>;
      expect(blocks).toEqual([{ type: 'text', text: '/poteto-mode hi' }]);
    } finally {
      await handle.close();
    }
  });

  it('reports skill expansion eligibility accurately through Session for isolated vs non-isolated ACP companions', async () => {
    const workDir = await makeTempDir('cindy-acp-companion-skill-gate-');
    const policy = { mode: 'allowlist' as const, configured: [], catalog: [] };
    for (const [projectContext, expected] of [[false, false], [true, true]] as const) {
      const fake = createFakeTransport();
      const engine = new AcpAgent({
        auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: {},
        binaryPath: '',
        logger: silentLogger,
        clientInfo: { name: 'cindy', version: 'test' },
        endpoints: { connect: async () => fake.transport },
      });
      const handle = await engine.startSession({
        workingDir: workDir,
        model: '',
        providerId: 'acp-plugin:antigravity:agy',
        botRuntimeProfile: {
          botId: 'mika',
          profileVersion: 1,
          ...(projectContext ? { projectContext: true } : {}),
          skillPolicy: policy,
          mcpPolicy: policy,
          toolsetPolicy: policy,
        },
      });
      const session = new Session({
        id: `companion-${String(projectContext)}`,
        workDir,
        agentKind: 'acp',
        handle,
        capabilities: handle.negotiatedCapabilities ?? engine.capabilities,
        logger: silentLogger,
      });
      try {
        expect(handle.canExpandPluginEngineSkillInvocation?.()).toBe(expected);
        expect(session.canExpandPluginEngineSkillInvocation()).toBe(expected);
      } finally {
        await session.close();
      }
    }
  });
});
