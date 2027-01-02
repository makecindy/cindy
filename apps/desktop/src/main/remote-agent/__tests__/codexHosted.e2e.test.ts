import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { CodexAgent, type AgentDeps, type AgentEvent, type InteractionRequest, type Logger } from '@cindy/maker-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { collectPersonalConfig } from '../controller/projectFiles';
import { startRemoteAgentSession } from '../controller/startRemote';
import { createRemoteAgentHost } from '../host/runHost';
import { hostedStartOptions } from '../host/hostedStartOptions';
import '../executor/__tests__/foregroundScopeFixture';
import { createApprovalTarget } from './hostedApprovalFixture';
import { exerciseConnectionPool } from './poolHarness';

const REPO = path.resolve(__dirname, '../../../../../..');
const ARCH = `${process.platform}-${process.arch}`;
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', ARCH, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const RG = path.join(REPO, 'apps', 'ripgrep-bin', ARCH, process.platform === 'win32' ? 'rg.exe' : 'rg');
const available = fs.existsSync(CODEX) && fs.existsSync(RG);

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

function requestText(body: string): string {
  const parts: string[] = [];
  JSON.parse(body, (_key, value: unknown) => {
    if (typeof value === 'string') parts.push(value);
    return value;
  });
  return parts.join('\n');
}

type Step = { kind: 'exec'; cmd: string | (() => string); requestEscalation?: boolean } | { kind: 'patch'; patch: string };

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
          ? { type: 'function_call', id: `fc_${done}`, call_id: `call_${done}`, name: 'exec_command', arguments: JSON.stringify({
            cmd: typeof step.cmd === 'function' ? step.cmd() : step.cmd,
            ...(step.requestEscalation ? { sandbox_permissions: 'require_escalated', justification: 'Remove the test directory outside the workspace.' } : {}),
          }), status: 'completed' }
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

  function codexDeps(home: string, extraConfig: readonly string[] = []): AgentDeps {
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
      ...extraConfig,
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

  async function run(
    permissionMode: 'bypassPermissions' | 'default' | 'plan',
    resolve?: (request: InteractionRequest) => boolean,
    extraConfig: readonly string[] = [],
  ) {
    const runName = extraConfig.length > 0 ? `${permissionMode}-configured` : permissionMode;
    const project = path.join(root, `project-${runName}`);
    const hostRoot = path.join(root, `host-${runName}`);
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'hello.txt'), 'hello from the controller\n');
    fs.writeFileSync(path.join(project, 'AGENTS.md'), '# Rules\nKeep answers short.\n');
    const agent = new CodexAgent(codexDeps(path.join(root, `codex-home-${runName}`), extraConfig));
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      isAgentAvailable: (kind) => kind === 'codex',
      startHosted: (input) => agent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const handle = await startRemoteAgentSession('codex', {
      sessionId: `codex-hosted-${runName}`,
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
    const last = requestText(bodies.at(-1)!);
    expect(last).not.toContain(project);
    expect(last).toContain(hostRoot);
    expect(last).toContain('hello.txt');
    const first = requestText(bodies[0]);
    expect(first).not.toContain(project);
    expect(first).toContain(hostRoot);
    expect(first).toContain('Keep answers short.');
    const hostFiles = fs.readdirSync(hostRoot, { recursive: true }).map(String);
    expect(hostFiles.some((file) => file.endsWith('made-by-codex.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each(['default', 'plan'] as const)('finishes the task with the command environment of this computer in %s mode', { timeout: 180_000 }, async (mode) => {
    steps = [
      { kind: 'exec', cmd: 'ls; printenv PAGER; printenv LC_ALL; printenv CODEX_CI' },
      { kind: 'exec', cmd: 'printenv EXAMPLE_SETTING || echo not-applied' },
      { kind: 'exec', cmd: 'printenv PATH' },
    ];
    bodies.length = 0;
    const { events } = await run(mode, undefined, [
      '[shell_environment_policy]', 'exclude=["EXAMPLE_*"]',
      '[shell_environment_policy.set]', 'EXAMPLE_SETTING="from-agent-computer"', 'PATH="/agent-computer/bin"',
    ]);
    const outputs = (JSON.parse(bodies.at(-1)!) as { input: Array<{ type: string; output?: string }> }).input
      .filter((item) => item.type === 'function_call_output').map((item) => item.output ?? '');
    expect(outputs).toHaveLength(3);
    expect(outputs[0]).toMatch(/hello\.txt\ncat\nC\.UTF-8\n1/);
    expect(outputs[1]).toContain('not-applied');
    expect(outputs[2]).toContain('/usr/bin');
    expect(outputs[2]).not.toContain('/agent-computer/bin');
    expect(events.at(-1)?.type).toBe('done');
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
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(runnerPr, path.join(runnerHome, 'skills', 'cindy-cindy-plugin-cindy-github%3Apr'), linkType);
    const project = path.join(root, `project-managed-skills-${layout}`);
    const hostRoot = path.join(root, `host-managed-skills-${layout}`);
    const projectSkillRoot = layout === 'symlink' ? '.claude' : '.agents';
    skill(path.join(project, projectSkillRoot, 'skills', 'release-notes'), 'release-notes', 'PROJECT-SKILL');
    if (layout === 'symlink') {
      fs.mkdirSync(path.join(project, '.agents'));
      const target = process.platform === 'win32' ? path.join(project, '.claude', 'skills') : '../.claude/skills';
      fs.symlinkSync(target, path.join(project, '.agents', 'skills'), linkType);
    }
    const deps = codexDeps(runnerHome);
    deps.getManagedSkills = async () => [{
      kind: 'agent-skill', name: 'pr', source: 'skill', scope: 'user', enabled: true,
      path: fs.realpathSync(path.join(runnerPr, 'SKILL.md')), claudeCommandName: 'cindy-plugin-cindy-github:pr',
    }];
    const agent = new CodexAgent(deps);
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: (kind) => kind === 'codex',
      startHosted: (input) => agent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const expectedSkills = [
      ['pr', 'CONTROLLER-PR'],
      ['learn', 'CONTROLLER-LEARN'],
      ['release-notes', 'PROJECT-SKILL'],
    ] as const;
    const skillList = (body: string) => body.slice(body.indexOf('### Available skills'), body.indexOf('### How to use skills'));
    steps = expectedSkills.map(([name, description]) => ({
      kind: 'exec',
      cmd: () => {
        const first = requestText(bodies[0]);
        const listed = new RegExp(`- ${name}: (?:${description} )?\\(file: (r\\d+)/([\\w-]+/SKILL\\.md)\\)`).exec(skillList(first));
        const dir = [...first.matchAll(/- `(r\d+)` = `([^`]+)`/g)].find((match) => match[1] === listed?.[1])?.[2];
        if (!listed || !dir || !path.normalize(dir).startsWith(hostRoot + path.sep)
          || !path.normalize(dir).endsWith(path.join('.agents', 'skills'))) return 'false';
        if (process.platform === 'win32') return `Get-Content -Raw -LiteralPath '${path.join(dir, listed[2]).replaceAll("'", "''")}'`;
        return `cat '${dir.replaceAll("'", "'\\''")}/${listed[2]}'`;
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

    const first = requestText(bodies[0]);
    const listed = skillList(first);
    const last = JSON.parse(bodies.at(-1)!) as { input: Array<{ type: string; output?: string }> };
    const reads = last.input.filter(item => item.type === 'function_call_output');
    expect(reads).toHaveLength(expectedSkills.length);
    for (const [index, [name, description]] of expectedSkills.entries()) {
      expect(listed.match(new RegExp(`- ${name}: `, 'g'))).toHaveLength(1);
      expect(reads[index].output?.replaceAll('\r\n', '\n')).toContain(`name: ${name}\ndescription: ${description}\n---\n\n${description}-BODY`);
    }
    expect(first).not.toContain('RUNNER-PR');
    expect(bodies.at(-1)).not.toContain('RUNNER-PR');
    const managedRoot = /- `r\d+` = `([^`]+[\\/]\.agents[\\/]skills)`/.exec(first)?.[1] ?? '';
    expect(path.normalize(managedRoot).startsWith(hostRoot + path.sep), managedRoot).toBe(true);
    expect(asked).toEqual([]);
  });

  it('asks on this computer before Codex runs a risky command, and runs only what was approved', { timeout: 180_000 }, async () => {
    const shell = process.platform === 'win32' ? 'powershell' : 'bash';
    const approved = createApprovalTarget(root, shell);
    const denied = createApprovalTarget(root, shell);
    steps = [approved, denied].map(({ command }) => ({
      kind: 'exec', cmd: command, requestEscalation: process.platform === 'win32',
    }));
    bodies.length = 0;
    const { asked } = await run('default', (request) =>
      !(request.kind === 'permission' && String(request.input.command ?? '').includes(path.basename(denied.dir))));
    const commands = asked
      .filter((request): request is Extract<InteractionRequest, { kind: 'permission' }> => request.kind === 'permission')
      .map((request) => String(request.input.command));
    expect(commands).toEqual(expect.arrayContaining([
      expect.stringContaining(approved.command),
      expect.stringContaining(denied.command),
    ]));
    expect(fs.existsSync(approved.dir)).toBe(false);
    expect(fs.existsSync(denied.dir)).toBe(true);
  });
});
