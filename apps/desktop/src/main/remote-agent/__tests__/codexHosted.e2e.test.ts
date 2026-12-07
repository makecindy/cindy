import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { CodexAgent, type AgentDeps, type AgentEvent, type InteractionRequest, type Logger } from '@cindy/maker-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { collectAncestorMarkers, collectPersonalConfig, collectProjectInstructionFiles } from '../controller/projectFiles';
import { startRemoteAgentSession } from '../controller/startRemote';
import { createRemoteAgentHost } from '../host/runHost';
import { hostedStartOptions } from '../host/service';
import { exerciseConnectionPool } from './poolHarness';

const REPO = path.resolve(__dirname, '../../../../../..');
const ARCH = `${process.platform}-${process.arch}`;
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', ARCH, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const RG = path.join(REPO, 'apps', 'ripgrep-bin', ARCH, process.platform === 'win32' ? 'rg.exe' : 'rg');
const available = fs.existsSync(CODEX) && fs.existsSync(RG) && process.platform !== 'win32';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

type Step = { kind: 'exec'; cmd: string | (() => string) } | { kind: 'patch'; patch: string };

describe.skipIf(!available)('remote agent with a real Codex', () => {
  let server: Server;
  let endpoint = '';
  let root = '';
  let steps: Step[] = [];
  const bodies: string[] = [];

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-hosted-')));
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (!req.url?.includes('/responses')) {
          res.writeHead(404).end('{}');
          return;
        }
        bodies.push(body);
        let parsed: { input?: Array<{ type?: string }> } = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = {};
        }
        const done = (parsed.input ?? []).filter((item) => item.type === 'function_call_output' || item.type === 'custom_tool_call_output').length;
        const step = steps[done];
        const id = `resp_${bodies.length}`;
        const item = step?.kind === 'exec'
          ? { type: 'function_call', id: `fc_${done}`, call_id: `call_${done}`, name: 'exec_command', arguments: JSON.stringify({ cmd: typeof step.cmd === 'function' ? step.cmd() : step.cmd }), status: 'completed' }
          : step?.kind === 'patch'
            ? { type: 'custom_tool_call', id: `ctc_${done}`, call_id: `call_${done}`, name: 'apply_patch', input: step.patch, status: 'completed' }
            : { type: 'message', id: `msg_${done}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
        const events = [
          { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  function codexDeps(home: string): AgentDeps {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.toml'), [
      'model="gpt-5.5"',
      'model_provider="fixture"',
      'cli_auth_credentials_store="ephemeral"',
      'check_for_update_on_startup=false',
      '[analytics]', 'enabled=false',
      '[model_providers.fixture]', 'name="Fixture"',
      `base_url="${endpoint}"`, 'wire_api="responses"',
      'requires_openai_auth=false', 'request_max_retries=0', 'supports_websockets=false',
    ].join('\n'));
    return {
      binaryPath: CODEX,
      logger: noopLogger,
      runtimeConfig: {},
      resolveCodexLocalAuthPolicy: () => 'isolated',
      prepareCodexExtraSpawnConfig: async () => ({ extraArgs: [], extraEnv: {}, codexProxyActive: true }),
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({
          HOME: path.dirname(home), CODEX_HOME: home, OPENAI_API_KEY: '', CODEX_API_KEY: '',
        }),
      },
    } as AgentDeps;
  }

  async function run(permissionMode: 'bypassPermissions' | 'default', resolve?: (request: InteractionRequest) => boolean) {
    const project = path.join(root, `project-${permissionMode}`);
    const hostRoot = path.join(root, `host-${permissionMode}`);
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'hello.txt'), 'hello from the controller\n');
    fs.writeFileSync(path.join(project, 'AGENTS.md'), '# Rules\nKeep answers short.\n');
    const agent = new CodexAgent(codexDeps(path.join(root, `codex-home-${permissionMode}`)));
    const host = createRemoteAgentHost({
      isAgentAvailable: (kind) => kind === 'codex',
      startHosted: (input) => agent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const handle = await startRemoteAgentSession('codex', {
      sessionId: `codex-hosted-${permissionMode}`,
      workingDir: project,
      model: 'gpt-5.5',
      permissionMode,
    }, {
      invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
      rgPath: RG,
      codexPath: () => CODEX,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [],
      isGitRepo: async () => false,
      newId: randomUUID,
    });
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request) => {
      asked.push(request);
      const allow = resolve ? resolve(request) : true;
      return { kind: 'permission', behavior: allow ? 'allow' : 'deny' };
    });
    const events: AgentEvent[] = [];
    const done = (async () => {
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false) {
          throw new Error(JSON.stringify(event.data));
        }
        if (event.type === 'done') return;
      }
    })();
    await handle.send({ type: 'user', content: 'Do the scripted work.' }, { throwOnStartFailure: true });
    await done;
    await handle.close({ reason: 'navigation' });
    agent.dispose?.();
    host.dispose();
    return { project, hostRoot, events, asked };
  }

  it('runs commands and patches on the controller through the native exec-server environment', { timeout: 180_000 }, async () => {
    steps = [
      { kind: 'exec', cmd: 'pwd; ls' },
      { kind: 'patch', patch: '*** Begin Patch\n*** Add File: made-by-codex.txt\n+hello codex\n*** End Patch\n' },
    ];
    bodies.length = 0;
    const { project, hostRoot } = await run('bypassPermissions');
    expect(fs.readFileSync(path.join(project, 'made-by-codex.txt'), 'utf8')).toBe('hello codex\n');
    const last = bodies.at(-1)!;
    expect(last).not.toContain(project);
    expect(last).toContain(hostRoot);
    expect(last).toContain('hello.txt');
    expect(bodies[0]).not.toContain(project);
    expect(bodies[0]).toContain(hostRoot);
    expect(bodies[0]).toContain('Keep answers short.');
    const hostFiles = fs.readdirSync(hostRoot, { recursive: true }).map(String);
    expect(hostFiles.some((file) => file.endsWith('made-by-codex.txt'))).toBe(false);
  });

  it('releases an idle task under slot pressure and resumes the same Codex thread', { timeout: 300_000 }, async () => {
    steps = [];
    bodies.length = 0;
    const agent = new CodexAgent(codexDeps(path.join(root, 'codex-home-pool')));
    try {
      await exerciseConnectionPool({
        kind: 'codex',
        root,
        model: 'gpt-5.5',
        rgPath: RG,
        startHosted: (input) => agent.startSession(hostedStartOptions(input)),
        deps: { codexPath: () => CODEX },
        modelRequests: () => bodies,
      });
    } finally {
      agent.dispose?.();
    }
  });

  it.each(['directory', 'symlink'])('lists and reads managed Skills with a project skill root that is a %s', { timeout: 180_000 }, async (layout) => {
    const skill = (dir: string, name: string, description: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${description}-BODY\n`);
      return dir;
    };
    const ownPr = skill(path.join(root, 'controller-plugins', 'github', 'pr'), 'pr', 'CONTROLLER-PR');
    const ownLearn = skill(path.join(root, 'controller-builtin', 'learn'), 'learn', 'CONTROLLER-LEARN');
    const runnerPr = skill(path.join(root, 'runner-plugins', 'github', 'pr'), 'pr', 'RUNNER-PR');
    const runnerHome = path.join(root, `codex-home-managed-skills-${layout}`);
    fs.mkdirSync(path.join(runnerHome, 'skills'), { recursive: true });
    fs.symlinkSync(runnerPr, path.join(runnerHome, 'skills', 'cindy-cindy-plugin-cindy-github%3Apr'));
    const project = path.join(root, `project-managed-skills-${layout}`);
    const hostRoot = path.join(root, `host-managed-skills-${layout}`);
    const projectSkillRoot = layout === 'symlink' ? '.claude' : '.agents';
    skill(path.join(project, projectSkillRoot, 'skills', 'release-notes'), 'release-notes', 'PROJECT-SKILL');
    if (layout === 'symlink') {
      fs.mkdirSync(path.join(project, '.agents'));
      fs.symlinkSync('../.claude/skills', path.join(project, '.agents', 'skills'), 'dir');
    }
    const deps = codexDeps(runnerHome);
    deps.getManagedSkills = async () => [{
      kind: 'agent-skill', name: 'pr', source: 'skill', scope: 'user', enabled: true,
      path: fs.realpathSync(path.join(runnerPr, 'SKILL.md')), claudeCommandName: 'cindy-plugin-cindy-github:pr',
    }];
    const agent = new CodexAgent(deps);
    const host = createRemoteAgentHost({
      isAgentAvailable: (kind) => kind === 'codex',
      startHosted: (input) => agent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    steps = (['pr', 'learn'] as const).map((name) => ({
      kind: 'exec',
      cmd: () => {
        const first = bodies[0];
        const listed = new RegExp(`- ${name}: CONTROLLER-${name.toUpperCase()} \\(file: (r\\d+)\\/([^)]+)\\)`).exec(first);
        const dir = [...first.matchAll(/- `(r\d+)` = `([^`]+)`/g)].find((match) => match[1] === listed?.[1])?.[2];
        return dir && listed ? `cat '${dir}/${listed[2]}'` : 'true';
      },
    }));
    bodies.length = 0;
    const handle = await startRemoteAgentSession('codex', {
      sessionId: `codex-hosted-managed-skills-${layout}`, workingDir: project, model: 'gpt-5.5', permissionMode: 'bypassPermissions',
    }, {
      invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
      rgPath: RG,
      codexPath: () => CODEX,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [],
      collectPersonal: (kind, files, caps) => collectPersonalConfig(kind, files, {
        home: path.join(root, 'controller-home'),
        env: { CODEX_HOME: path.join(root, 'controller-home', 'codex') },
        managedSkills: [{ command: 'cindy-plugin-cindy-github:pr', dir: ownPr }, { command: 'cindy:learn', dir: ownLearn }],
        ...(caps?.managedSkillDigests ? { agentDigests: caps.managedSkillDigests } : {}),
      }),
      isGitRepo: async () => false,
      newId: randomUUID,
    });
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request) => {
      asked.push(request);
      return { kind: 'permission', behavior: 'allow' };
    });
    const done = (async () => {
      for await (const event of handle.events()) {
        if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false) throw new Error(JSON.stringify(event.data));
        if (event.type === 'done') return;
      }
    })();
    await handle.send({ type: 'user', content: '/pr' }, { throwOnStartFailure: true });
    await done;
    await handle.close({ reason: 'navigation' });
    agent.dispose?.();
    host.dispose();

    const first = bodies[0];
    const listed = first.slice(first.indexOf('### Available skills'), first.indexOf('### How to use skills'));
    expect(listed).toContain('- release-notes: PROJECT-SKILL');
    expect((listed.match(/- pr: /g) ?? []).length).toBe(1);
    expect((listed.match(/- learn: /g) ?? []).length).toBe(1);
    expect(listed).toContain('- pr: CONTROLLER-PR');
    expect(listed).toContain('- learn: CONTROLLER-LEARN');
    expect(first).not.toContain('RUNNER-PR');
    const managedRoot = /- `r\d+` = `([^`]+\/\.agents\/skills)`/.exec(first)?.[1] ?? '';
    expect(managedRoot.startsWith(hostRoot) || managedRoot.startsWith(fs.realpathSync(hostRoot))).toBe(true);
    expect(bodies.at(-1)).toContain('CONTROLLER-PR-BODY');
    expect(bodies.at(-1)).toContain('CONTROLLER-LEARN-BODY');
    expect(asked).toEqual([]);
  });

  it('asks on this computer before Codex runs a risky command, and runs only what was approved', { timeout: 180_000 }, async () => {
    const approvedVictim = path.join(root, 'victim-approved');
    const deniedVictim = path.join(root, 'victim-denied');
    fs.mkdirSync(approvedVictim);
    fs.mkdirSync(deniedVictim);
    steps = [
      { kind: 'exec', cmd: `rm -rf ${approvedVictim}` },
      { kind: 'exec', cmd: `rm -rf ${deniedVictim}` },
    ];
    bodies.length = 0;
    const { asked } = await run('default', (request) =>
      !(request.kind === 'permission' && String(request.input.command ?? '').includes('victim-denied')));
    const commands = asked
      .filter((request): request is Extract<InteractionRequest, { kind: 'permission' }> => request.kind === 'permission')
      .map((request) => String(request.input.command));
    expect(commands.some((command) => command.includes(`rm -rf ${approvedVictim}`))).toBe(true);
    expect(commands.some((command) => command.includes(`rm -rf ${deniedVictim}`))).toBe(true);
    expect(fs.existsSync(approvedVictim)).toBe(false);
    expect(fs.existsSync(deniedVictim)).toBe(true);
  });
});

describe.skipIf(!fs.existsSync(CODEX) || !fs.existsSync(RG))('remote Codex loads task-computer global skills', () => {
  it('discovers implicit and namespaced global skills without prompts in default mode, respects project precedence, and injects an explicit-only global skill via slash command', { timeout: 180_000 }, async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-global-skills-')));
    const project = path.join(root, 'project');
    const taskHome = path.join(root, 'task-home');
    const managedDir = path.join(root, 'managed', 'remote-managed');
    const hostRoot = path.join(root, 'host-runs');
    const codexHome = path.join(root, 'agent-codex-home');
    const writeFile = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    writeFile(path.join(project, 'hello.txt'), 'hello\n');
    writeFile(
      path.join(project, '.agents', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: PROJECT_SHARED_DESC\n---\nPROJECT_SHARED_BODY\n',
    );
    writeFile(
      path.join(project, '.agents', 'skills', 'org', 'local-ns', 'SKILL.md'),
      '---\nname: local-ns\ndescription: PROJECT_ORG_LOCAL_DESC\n---\nPROJECT_ORG_LOCAL_BODY\n',
    );
    writeFile(
      path.join(taskHome, '.agents', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: GLOBAL_SHARED_DESC\n---\nGLOBAL_SHARED_BODY\n',
    );
    writeFile(
      path.join(taskHome, '.agents', 'skills', 'org', 'remote-ns', 'SKILL.md'),
      '---\nname: remote-ns\ndescription: GLOBAL_ORG_REMOTE_DESC\n---\nGLOBAL_ORG_REMOTE_BODY\n',
    );
    writeFile(
      path.join(taskHome, '.agents', 'skills', 'remote-explicit-only', 'SKILL.md'),
      '---\nname: remote-explicit-only\ndescription: REMOTE_EXPLICIT_ONLY_DESC\n---\nREMOTE_EXPLICIT_ONLY_BODY\n',
    );
    writeFile(
      path.join(taskHome, '.agents', 'skills', 'remote-explicit-only', 'agents', 'openai.yaml'),
      'policy:\n  allow_implicit_invocation: false\n',
    );
    writeFile(
      path.join(taskHome, '.agents', 'skills', 'remote-global-implicit', 'SKILL.md'),
      '---\nname: remote-global-implicit\ndescription: REMOTE_GLOBAL_IMPLICIT_DESC\n---\nREMOTE_GLOBAL_IMPLICIT_BODY\n',
    );
    writeFile(
      path.join(managedDir, 'SKILL.md'),
      '---\nname: remote-managed\ndescription: REMOTE_MANAGED_DESC\n---\nREMOTE_MANAGED_BODY\n',
    );

    const bodies: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (!req.url?.includes('/responses')) { res.writeHead(404).end('{}'); return; }
        bodies.push(body);
        const item = { type: 'message', id: `msg_${bodies.length}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
        const events = [
          { type: 'response.created', response: { id: `resp_${bodies.length}`, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: `resp_${bodies.length}`, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    writeFile(path.join(codexHome, 'config.toml'), [
      'model="gpt-5.5"',
      'model_provider="fixture"',
      'cli_auth_credentials_store="ephemeral"',
      'check_for_update_on_startup=false',
      '[analytics]', 'enabled=false',
      '[model_providers.fixture]', 'name="Fixture"',
      `base_url="${endpoint}"`, 'wire_api="responses"',
      'requires_openai_auth=false', 'request_max_retries=0', 'supports_websockets=false',
    ].join('\n'));

    const agent = new CodexAgent({
      binaryPath: CODEX,
      logger: noopLogger,
      runtimeConfig: {},
      resolveCodexLocalAuthPolicy: () => 'isolated',
      prepareCodexExtraSpawnConfig: async () => ({ extraArgs: [], extraEnv: {}, codexProxyActive: true }),
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({
          HOME: path.dirname(codexHome),
          USERPROFILE: path.dirname(codexHome),
          CODEX_HOME: codexHome,
          OPENAI_API_KEY: '',
          CODEX_API_KEY: '',
          NO_PROXY: '127.0.0.1,localhost',
        }),
      },
    } as AgentDeps);
    const host = createRemoteAgentHost({
      isAgentAvailable: (kind) => kind === 'codex',
      startHosted: (input) => agent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const handle = await startRemoteAgentSession('codex', {
      sessionId: 'codex-hosted-global-skills',
      workingDir: project,
      model: 'gpt-5.5',
      permissionMode: 'default',
    }, {
      invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
      rgPath: RG,
      codexPath: () => CODEX,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: (dir) => collectProjectInstructionFiles(dir),
      collectAncestorMarkers,
      collectPersonal: (kind, projectFiles, agentInfo) => collectPersonalConfig(kind, projectFiles, {
        env: {},
        home: taskHome,
        managedSkills: [{ command: 'cindy:remote-managed', dir: managedDir }],
        ...(agentInfo?.managedSkillDigests ? { agentDigests: agentInfo.managedSkillDigests } : {}),
      }),
      isGitRepo: async () => false,
      newId: randomUUID,
    });
    const asked: string[] = [];
    try {
      handle.setInteractionResolver(async (request) => {
        asked.push(request.kind === 'permission' ? request.toolName : request.kind);
        return { kind: 'permission', behavior: 'allow' };
      });
      const events = handle.events()[Symbol.asyncIterator]();
      const waitDone = async () => {
        for (;;) {
          const step = await events.next();
          if (step.done) throw new Error('event stream ended before done');
          const event = step.value;
          if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false) {
            throw new Error(JSON.stringify(event.data));
          }
          if (event.type === 'done') return;
        }
      };
      const turn1Done = waitDone();
      await handle.send({ type: 'user', content: '/remote-explicit-only run the workflow' }, { throwOnStartFailure: true });
      await turn1Done;

      const textOf = (bodyIndex: number, role: string) => {
        const parsed = JSON.parse(bodies[bodyIndex] ?? '{}') as {
          input?: Array<{ role?: string; content?: Array<{ text?: string }> }>;
        };
        return (parsed.input ?? [])
          .filter((item) => item.role === role)
          .flatMap((item) => (item.content ?? []).map((part) => part.text ?? ''))
          .join('\n');
      };
      const developerText = textOf(0, 'developer');
      const userText = textOf(0, 'user');

      expect(asked).toEqual([]);
      expect(developerText).toContain('REMOTE_GLOBAL_IMPLICIT_DESC');
      expect(developerText).toContain('PROJECT_ORG_LOCAL_DESC');
      expect(developerText).toContain('GLOBAL_ORG_REMOTE_DESC');
      expect(developerText).toContain('REMOTE_MANAGED_DESC');
      expect(developerText).toContain('PROJECT_SHARED_DESC');
      expect(developerText).not.toContain('GLOBAL_SHARED_DESC');
      expect(developerText).not.toContain('REMOTE_EXPLICIT_ONLY_DESC');
      expect(userText).toContain('REMOTE_EXPLICIT_ONLY_BODY');

      writeFile(
        path.join(project, '.agents', 'skills', 'remote-global-implicit', 'SKILL.md'),
        '---\nname: remote-live-added\ndescription: REMOTE_LIVE_ADDED_DESC\n---\nREMOTE_LIVE_ADDED_BODY\n',
      );
      writeFile(
        path.join(project, '.agents', 'skills', 'remote-global-implicit', 'agents', 'openai.yaml'),
        'interface:\n  default_prompt: "LIVE_DEFAULT_PROMPT"\npolicy:\n  allow_implicit_invocation: false\n',
      );
      const turn2Done = waitDone();
      await handle.send({ type: 'user', content: '/remote-live-added' }, { throwOnStartFailure: true });
      await turn2Done;
      const turn2UserText = textOf(1, 'user');
      expect(asked).toEqual([]);
      expect(turn2UserText).toContain('REMOTE_LIVE_ADDED_BODY');
      expect(turn2UserText).toContain('LIVE_DEFAULT_PROMPT');

      fs.rmSync(path.join(project, '.agents', 'skills', 'remote-global-implicit'), { recursive: true, force: true });
      const turn3Done = waitDone();
      await handle.send({ type: 'user', content: '/remote-global-implicit' }, { throwOnStartFailure: true });
      await turn3Done;
      const turn3UserText = textOf(2, 'user').slice(turn2UserText.length);
      expect(asked).toEqual([]);
      expect(turn3UserText).toContain('REMOTE_GLOBAL_IMPLICIT_BODY');
      expect(turn3UserText).not.toContain('REMOTE_LIVE_ADDED_BODY');
    } finally {
      await handle.close({ reason: 'navigation' });
      await agent.dispose?.();
      host.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  it('prompts on ~/.codex/skills in default mode and leaks neither body nor default_prompt when denied', { timeout: 180_000 }, async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-gated-skill-')));
    const project = path.join(root, 'project');
    const taskHome = path.join(root, 'task-home');
    const hostRoot = path.join(root, 'host-runs');
    const codexHome = path.join(root, 'agent-codex-home');
    const writeFile = (file: string, content: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    writeFile(path.join(project, 'hello.txt'), 'hello\n');
    writeFile(
      path.join(taskHome, '.codex', 'skills', 'codex-gated', 'SKILL.md'),
      '---\nname: codex-gated\ndescription: CODEX_GATED_DESC\n---\nCODEX_GATED_SECRET_BODY\n',
    );
    writeFile(
      path.join(taskHome, '.codex', 'skills', 'codex-gated', 'agents', 'openai.yaml'),
      'interface:\n  default_prompt: "CODEX_GATED_SECRET_DEFAULT_PROMPT"\npolicy:\n  allow_implicit_invocation: false\n',
    );

    const bodies: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (!req.url?.includes('/responses')) { res.writeHead(404).end('{}'); return; }
        bodies.push(body);
        const item = { type: 'message', id: `msg_${bodies.length}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
        const events = [
          { type: 'response.created', response: { id: `resp_${bodies.length}`, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: `resp_${bodies.length}`, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    writeFile(path.join(codexHome, 'config.toml'), [
      'model="gpt-5.5"',
      'model_provider="fixture"',
      'cli_auth_credentials_store="ephemeral"',
      'check_for_update_on_startup=false',
      '[analytics]', 'enabled=false',
      '[model_providers.fixture]', 'name="Fixture"',
      `base_url="${endpoint}"`, 'wire_api="responses"',
      'requires_openai_auth=false', 'request_max_retries=0', 'supports_websockets=false',
    ].join('\n'));

    const agent = new CodexAgent({
      binaryPath: CODEX,
      logger: noopLogger,
      runtimeConfig: {},
      resolveCodexLocalAuthPolicy: () => 'isolated',
      prepareCodexExtraSpawnConfig: async () => ({ extraArgs: [], extraEnv: {}, codexProxyActive: true }),
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({
          HOME: path.dirname(codexHome),
          USERPROFILE: path.dirname(codexHome),
          CODEX_HOME: codexHome,
          OPENAI_API_KEY: '',
          CODEX_API_KEY: '',
          NO_PROXY: '127.0.0.1,localhost',
        }),
      },
    } as AgentDeps);
    const host = createRemoteAgentHost({
      isAgentAvailable: (kind) => kind === 'codex',
      startHosted: (input) => agent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const warned: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const handle = await startRemoteAgentSession('codex', {
      sessionId: 'codex-hosted-gated-skill',
      workingDir: project,
      model: 'gpt-5.5',
      permissionMode: 'default',
    }, {
      invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
      rgPath: RG,
      codexPath: () => CODEX,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: (dir) => collectProjectInstructionFiles(dir),
      collectAncestorMarkers,
      collectPersonal: (kind, projectFiles, agentInfo) => collectPersonalConfig(kind, projectFiles, {
        env: {},
        home: taskHome,
        ...(agentInfo?.managedSkillDigests ? { agentDigests: agentInfo.managedSkillDigests } : {}),
      }),
      isGitRepo: async () => false,
      newId: randomUUID,
      log: {
        info() {},
        warn(message, meta) { warned.push({ message, meta }); },
      },
    });
    const asked: string[] = [];
    try {
      handle.setInteractionResolver(async (request) => {
        asked.push(request.kind === 'permission' ? request.toolName : request.kind);
        return { kind: 'permission', behavior: 'deny', message: 'denied by user' };
      });
      const done = (async () => {
        for await (const event of handle.events()) {
          if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false) {
            throw new Error(JSON.stringify(event.data));
          }
          if (event.type === 'done') return;
        }
      })();
      await handle.send({ type: 'user', content: '/codex-gated' }, { throwOnStartFailure: true });
      await done;

      expect(bodies[0] ?? '').not.toContain('CODEX_GATED_SECRET_BODY');
      expect(bodies[0] ?? '').not.toContain('CODEX_GATED_SECRET_DEFAULT_PROMPT');
    } finally {
      await handle.close({ reason: 'navigation' });
      await agent.dispose?.();
      host.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    const relaySummary = warned.find((entry) => entry.message.includes('exec-server relay summary'));
    expect(asked.length > 0 || Number(relaySummary?.meta?.rejected ?? 0) > 0).toBe(true);
  });
});
