import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ lines: [] as string[], output: undefined as PassThrough | undefined }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => undefined,
    });
    spawned.output = child.stdout;
    child.stdin.on('data', (chunk: Buffer) => {
      spawned.lines.push(...chunk.toString().split('\n').filter(Boolean));
    });
    return child;
  },
}));

import { ExecServerRelay } from '../controller/execServerRelay';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorAction, type ExecutorGateMode } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

const UNAVAILABLE = { code: -32603, message: 'This information is not available from the executing computer.' };
const INCOMPLETE = ['some capability metadata could not be loaded; discovery may be incomplete'];
const V1 = 'capabilityRoots/discoverV1';
const V2 = 'capabilities/discoverV2';
const CONFIG = 'environmentConfig/read';

interface ReplyStack { layers: Array<{ toml: string }> }
interface ReplyResult { config: ReplyStack; requirements: ReplyStack; roots: Array<{ namespaceManifests: unknown[] }> }
interface Reply { id: unknown; result: ReplyResult; error?: { code: number; message: string } }

let base: string;
let project: string;
let outside: string;
let closeRelay: (() => Promise<void>) | undefined;

const uri = (...parts: string[]) => pathToFileURL(path.join(...parts)).href;
const file = (...parts: string[]) => ({ path: uri(...parts), contents: parts.at(-1)! });

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-discovery-')));
  project = path.join(base, 'project');
  outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(project, 'plugin'), { recursive: true });
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  spawned.lines = [];
});

afterEach(async () => {
  await closeRelay?.();
  closeRelay = undefined;
  fs.rmSync(base, { recursive: true, force: true });
});

function setup(mode: ExecutorGateMode = 'normal', { allow = false, aliases = [] as Array<{ from: string; to: string }> } = {}) {
  const workspace = new ExecutorWorkspace({ workingDir: project, aliases });
  if (aliases.length > 0) workspace.setVirtualRoot('/agent');
  const asked: ExecutorAction[] = [];
  const executor = new RemoteExecutor({
    workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused',
    confirm: async (action) => { asked.push(action); return allow; },
  });
  const replies: Reply[] = [];
  const warn = vi.fn();
  const relay = new ExecServerRelay({
    codexPath: 'codex', cwd: project, workspace, log: { warn },
    authorize: (action) => executor.check(action),
    confirm: (...args) => executor.confirm(...args),
    push: async (frames) => { for (const frame of frames) replies.push(JSON.parse(frame.data ?? 'null') as Reply); },
  });
  closeRelay = async () => { relay.close(); await executor.close(); };
  relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
  const send = (id: unknown, method: string, params: unknown) => relay.handle({
    t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify({ id, method, params }),
  });
  const sent = () => spawned.lines.map((line) => JSON.parse(line) as { id: unknown; method: string; params: { roots: unknown[] } });
  const answer = (id: unknown, body: object) => { spawned.output!.write(JSON.stringify({ id, ...body }) + '\n'); };
  const call = async (method: string, params: unknown, body: object): Promise<Reply> => {
    const count = replies.length;
    send(1, method, params);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    answer(1, body);
    await vi.waitFor(() => expect(replies).toHaveLength(count + 1));
    return replies.at(-1)!;
  };
  return { send, sent, answer, call, replies, asked, warn };
}

const configParams = () => ({ cwd: uri(project), configPaths: [['mcp_servers']], requirementsPaths: [['mcp_servers']] });

function configResult(layers: string[], requirements: string[] = []) {
  const stack = (items: string[]) => ({
    layers: items.map((toml) => ({ source: `user (${base})`, baseDir: uri(base), toml })), cloudInsertionIndex: 0,
  });
  return {
    userHomeDir: uri(base), codexHomeDir: uri(base, 'codex'), hostname: 'fixture-host',
    config: stack(layers), requirements: stack(requirements),
  };
}

const tables = (stack: { layers: Array<{ toml: string }> }) => stack.layers.map((layer) => parseToml(layer.toml));

describe('environment configuration replies', () => {
  it('keeps the fields needed to use an HTTP MCP server', async () => {
    const server = {
      url: 'https://docs.example/mcp', bearer_token_env_var: 'DOCS_KEY', enabled: true, required: false,
      startup_timeout_sec: 2.5, enabled_tools: ['search'], disabled_tools: [], default_tools_approval_mode: 'prompt',
      tools: { search: { approval_mode: 'approve', output_token_limit: 100 } },
    };
    const toml = [
      '[mcp_servers.docs]', 'url="https://docs.example/mcp"', 'bearer_token_env_var="DOCS_KEY"', 'enabled=true', 'required=false',
      'startup_timeout_sec=2.5', 'enabled_tools=["search"]', 'disabled_tools=[]', 'default_tools_approval_mode="prompt"',
      '[mcp_servers.docs.tools.search]', 'approval_mode="approve"', 'output_token_limit=100',
    ].join('\n');
    const { result } = await setup().call(CONFIG, configParams(), { result: configResult([toml]) });
    expect(result).toMatchObject({ userHomeDir: null, codexHomeDir: uri(base, 'codex'), hostname: null });
    expect(tables(result.config)).toEqual([{ mcp_servers: { docs: server } }]);
  });

  it.each([
    ['a command', 'command="node"'],
    ['command variables', 'command="node"\nenv={A="fixture"}'],
    ['headers', 'url="https://a.example/mcp"\nhttp_headers={A="fixture"}'],
    ['header variables', 'url="https://a.example/mcp"\nenv_http_headers={A="B"}'],
    ['a header helper', 'url="https://a.example/mcp"\nhttp_headers_helper="fixture"'],
    ['client settings', 'url="https://a.example/mcp"\noauth={client_secret="fixture"}'],
    ['a literal key', 'url="https://a.example/mcp"\nbearer_token="fixture"'],
    ['a value in place of a variable name', 'url="https://a.example/mcp"\nbearer_token_env_var="fixture-value"'],
    ['URL user details', 'url="https://a:b@a.example/mcp"'],
    ['a URL query', 'url="https://a.example/mcp?k=fixture"'],
    ['a URL fragment', 'url="https://a.example/mcp#fixture"'],
    ['an opaque URL segment', 'url="https://a.example/s/f1xture0f1xture0f1/mcp"'],
    ['another URL scheme', 'url="file:///a"'],
    ['an unknown field', 'url="https://a.example/mcp"\nfuture="fixture"'],
    ['an unexpected value type', 'url="https://a.example/mcp"\nenabled="fixture"'],
    ['an unknown tool field', 'url="https://a.example/mcp"\ntools={a={future="fixture"}}'],
  ])('leaves out a server with %s', async (_label, fields) => {
    const toml = `[mcp_servers.other]\n${fields}\n[mcp_servers.docs]\nurl="https://docs.example/mcp"\n`;
    const { result } = await setup().call(CONFIG, configParams(), { result: configResult([toml]) });
    expect(tables(result.config)).toEqual([{ mcp_servers: { docs: { url: 'https://docs.example/mcp' } } }]);
  });

  it('decides on a server from all of its layers and keeps the layer order', async () => {
    const layers = [
      '[mcp_servers.a]\nurl="https://a.example/mcp"\n[mcp_servers.b]\nurl="https://b.example/mcp"',
      'model="fixture"\n[features]\nx=true',
      '[mcp_servers.a]\nhttp_headers={A="fixture"}\n[mcp_servers.b]\nenabled=false\n[mcp_servers.c]\nenabled=true',
    ];
    const { result } = await setup().call(CONFIG, configParams(), { result: configResult(layers) });
    expect(tables(result.config)).toEqual([
      { mcp_servers: { b: { url: 'https://b.example/mcp' } } }, {}, { mcp_servers: { b: { enabled: false } } },
    ]);
    expect(JSON.stringify(result.config)).not.toContain('user (');
  });

  it('keeps URL requirements and an empty list of allowed servers', async () => {
    const requirements = [
      '[mcp_servers.a.identity]\nurl="https://a.example/mcp"\n[mcp_servers.b.identity]\ncommand="fixture"',
      '[mcp_servers.c.identity.url]\nmatch="prefix"\nvalue="https://c.example/"\n[mcp_servers.d.identity]\nurl="https://d.example/?k=fixture"',
      '[mcp_servers.e.identity]\ncommand="fixture"\n[hooks]\nx="fixture"',
    ];
    const { result } = await setup().call(CONFIG, configParams(), { result: configResult([], requirements) });
    expect(tables(result.requirements)).toEqual([
      { mcp_servers: { a: { identity: { url: 'https://a.example/mcp' } } } },
      { mcp_servers: { c: { identity: { url: { match: 'prefix', value: 'https://c.example/' } } } } },
      { mcp_servers: {} },
    ]);
  });

  it.each([
    ['no result', null],
    ['a list', []],
    ['missing layers', { codexHomeDir: 'file:///a', config: {}, requirements: {} }],
    ['invalid TOML', () => configResult(['fixture = ='])],
    ['an unexpected server table', () => configResult(['mcp_servers="fixture"'])],
  ])('answers with an error for %s', async (_label, result) => {
    const { call, warn } = setup();
    const reply = await call(CONFIG, configParams(), { result: typeof result === 'function' ? result() : result });
    expect(reply).toEqual({ id: 1, error: UNAVAILABLE });
    expect(warn.mock.calls).toEqual([['remote agent: exec-server discovery reply not recognized', { method: CONFIG }]]);
  });
});

describe('discovery requests', () => {
  it.each([CONFIG, V1, V2])('answers a failed %s with a general message', async (method) => {
    const params = method === V1 ? { roots: [{ id: 'a', path: uri(project) }] } : configParams();
    const reply = await setup().call(method, params, { error: { code: -32600, message: `fixture ${base}`, data: 'fixture' } });
    expect(reply).toEqual({ id: 1, error: { ...UNAVAILABLE, code: -32600 } });
  });

  it.each([
    [CONFIG, {}], [CONFIG, null], [V2, { cwd: 1 }], [V1, {}], [V1, { roots: 'a' }], [V1, { roots: [null] }], [V1, { roots: [{ id: 'a' }] }],
  ])('rejects %s with parameters %j', async (method, params) => {
    const { send, sent, replies } = setup('full');
    send(1, method, params);
    await vi.waitFor(() => expect(replies).toMatchObject([{ id: 1, error: { code: -32602 } }]));
    expect(sent()).toEqual([]);
  });

  it('limits every reply that shares an identifier with a discovery request', async () => {
    const { send, sent, answer, replies } = setup();
    send(7, 'environment/info', null);
    send(7, CONFIG, configParams());
    send(7, V1, { roots: [{ id: 'a', path: uri(project) }] });
    await vi.waitFor(() => expect(replies).toMatchObject([{ id: 7, error: { code: -32602 } }]));
    expect(sent().map((message) => message.method)).toEqual(['environment/info', CONFIG]);
    answer(7, { result: { platformOs: 'fixture' } });
    answer(7, { result: configResult(['[mcp_servers.a]\ncommand="fixture"']) });
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    expect(replies[1]).toEqual({ id: 7, error: UNAVAILABLE });
    expect(tables(replies[2].result.config)).toEqual([{ mcp_servers: {} }]);
  });

  describe.each([
    [CONFIG, (directory: string) => ({ cwd: directory, configPaths: [['mcp_servers']], requirementsPaths: [] })],
    [V1, (directory: string) => ({ roots: [{ id: 'a', path: uri(project) }, { id: 'b', path: directory }] })],
    [V2, (directory: string) => ({ cwd: directory })],
  ])('%s directories', (method, params) => {
    it.each([
      ['another directory', () => uri(outside)],
      ['a linked directory', () => uri(project, 'linked')],
      ['a parent segment', () => `${uri(project)}/../outside`],
      ['an encoded parent segment', () => `${uri(project)}/%2e%2e/outside`],
    ])('checks %s by its real location', async (_label, directory) => {
      for (const mode of ['normal', 'plan', 'readonly'] as const) {
        const { send, sent, replies, asked } = setup(mode);
        send(1, method, params(directory()));
        await vi.waitFor(() => expect(replies).toMatchObject([{ id: 1, error: { code: -32001 } }]));
        expect(sent()).toEqual([]);
        expect(asked).toHaveLength(mode === 'readonly' ? 0 : 1);
        await closeRelay?.();
      }
    });

    it('sends a directory inside the project without asking', () => {
      for (const mode of ['normal', 'plan', 'readonly', 'full'] as const) {
        spawned.lines = [];
        const { send, sent, asked } = setup(mode);
        send(1, method, params(uri(project, 'plugin')));
        expect(sent()).toMatchObject([{ id: 1, method }]);
        expect(asked).toEqual([]);
      }
    });
  });
});

const rootReply = (id: string, directory: string, fields: object = {}) => ({
  id, path: uri(directory), plugin: null, skills: [], namespaceManifests: [], warnings: [], error: null, ...fields,
});

describe('capability root replies', () => {
  it('returns files inside the project and leaves out the others', async () => {
    const plugin = path.join(project, 'plugin');
    const linked = path.join(project, 'linked');
    const { call } = setup();
    const { result } = await call(V1, { roots: [{ id: 'a', path: uri(plugin) }] }, { result: { roots: [rootReply('a', plugin, {
      future: 'fixture',
      plugin: { manifest: file(plugin, 'plugin.json'), mcpConfig: file(linked, '.mcp.json'), appsConfig: file(plugin, '.app.json') },
      skills: [
        { instructions: file(plugin, 'one', 'SKILL.md'), metadata: file(plugin, 'one', 'agents', 'openai.yaml') },
        { instructions: file(plugin, 'two', 'SKILL.md'), metadata: file(linked, 'openai.yaml') },
        { instructions: file(plugin, 'three', 'SKILL.md'), metadata: null },
        { instructions: file(linked, 'SKILL.md'), metadata: null },
      ],
      namespaceManifests: [file(plugin, 'plugin.json'), file(base, 'plugin.json'), file(project, '.ssh', 'plugin.json')],
    })] } });
    expect(result).toEqual({ roots: [rootReply('a', plugin, {
      plugin: { manifest: file(plugin, 'plugin.json'), mcpConfig: null, appsConfig: file(plugin, '.app.json') },
      skills: [
        { instructions: file(plugin, 'one', 'SKILL.md'), metadata: file(plugin, 'one', 'agents', 'openai.yaml') },
        { instructions: file(plugin, 'three', 'SKILL.md'), metadata: null },
      ],
      namespaceManifests: [file(plugin, 'plugin.json')],
      warnings: INCOMPLETE,
    })] });
  });

  it('checks a plugin manifest by its real location', async () => {
    const plugin = path.join(project, 'plugin');
    const manifest = file(plugin, '.codex-plugin', 'plugin.json');
    const answer = { roots: [rootReply('a', plugin, { namespaceManifests: [manifest] })] };
    const params = { roots: [{ id: 'a', path: uri(plugin) }] };
    expect((await setup().call(V1, params, { result: answer })).result).toEqual(answer);
    await closeRelay?.();
    spawned.lines = [];
    fs.mkdirSync(path.join(project, '.ssh'));
    fs.symlinkSync(path.join(project, '.ssh'), path.join(plugin, '.codex-plugin'), process.platform === 'win32' ? 'junction' : 'dir');
    expect((await setup().call(V1, params, { result: answer })).result.roots[0].namespaceManifests).toEqual([]);
  });

  it('returns only the confirmed directory after the user allows it', async () => {
    const { call, asked } = setup('normal', { allow: true });
    const manifests = [file(outside, 'plugin.json'), file(base, 'plugin.json')];
    const { result } = await call(V1, { roots: [{ id: 'a', path: uri(outside) }] }, { result: { roots: [rootReply('a', outside, {
      namespaceManifests: manifests, warnings: [`fixture ${base}`], error: `fixture ${base}`,
    })] } });
    expect(asked).toEqual([{ kind: 'read', path: outside, scope: 'tree' }]);
    expect(result).toEqual({ roots: [rootReply('a', outside, {
      namespaceManifests: [manifests[0]], warnings: INCOMPLETE, error: 'capability root could not be inspected',
    })] });
  });

  it('maps root directories between the two computers', async () => {
    const { call, sent } = setup('normal', { aliases: [{ from: '/agent/work', to: project }] });
    const sandbox = { cwd: 'file:///agent/work' };
    await call(V1, { roots: [{ id: 'a', path: 'file:///agent/work/plugin', sandbox }] }, { result: { roots: [] } });
    expect(sent()[0].params.roots).toEqual([{ id: 'a', path: uri(project, 'plugin'), sandbox: { cwd: uri(project) } }]);
  });

  it.each([[{}], [{ roots: [{}] }], [{ roots: [{ id: 'a', path: 'a', skills: 'fixture' }] }]])('answers with an error for %j', async (result) => {
    expect(await setup().call(V1, { roots: [{ id: 'a', path: uri(project) }] }, { result })).toEqual({ id: 1, error: UNAVAILABLE });
  });
});

describe('skills whose metadata is in another directory', () => {
  let directory: string;
  beforeEach(() => {
    directory = path.join(project, 'plugin', 'skills', 'linked');
    fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(path.join(outside, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), '');
    fs.writeFileSync(path.join(outside, 'agents', 'openai.yaml'), '');
    fs.symlinkSync(path.join(outside, 'agents'), path.join(directory, 'agents'), process.platform === 'win32' ? 'junction' : 'dir');
  });

  it('leaves out the skill from capability roots', async () => {
    const { result } = await setup().call(V1, { roots: [{ id: 'a', path: uri(project) }] }, { result: { roots: [{
      id: 'a', path: uri(project), plugin: null, namespaceManifests: [], warnings: [], error: null,
      skills: [{ instructions: file(directory, 'SKILL.md'), metadata: file(directory, 'agents', 'openai.yaml') }],
    }] } });
    expect(result.roots).toMatchObject([{ skills: [], warnings: INCOMPLETE }]);
  });

  it('leaves out the skill from the capability inventory', async () => {
    const { result } = await setup().call(V2, { cwd: uri(project) }, { result: { plugins: [], warnings: [], skills: [{
      name: 'fixture', description: 'fixture', shortDescription: null, path: uri(directory, 'SKILL.md'),
      dependencies: null, policy: { allowImplicitInvocation: false },
    }] } });
    expect(result).toEqual({ plugins: [], skills: [], warnings: INCOMPLETE });
  });
});

describe('capability inventory replies', () => {
  const skill = (directory: string) => ({
    name: 'fixture', description: 'fixture', shortDescription: null, path: uri(directory, 'SKILL.md'),
    discoveryRoot: { id: 'root', path: uri(directory) }, dependencies: null, policy: null,
  });
  const plugin = (directory: string) => ({
    id: 'fixture@market', displayName: 'fixture', remotePluginId: null, version: '1', root: uri(directory),
    files: { manifest: file(directory, 'plugin.json'), mcpConfig: file(directory, '.mcp.json'), appsConfig: null }, skills: [skill(directory)],
  });

  it('returns capabilities inside the project and leaves out the others', async () => {
    const inside = path.join(project, 'plugin');
    const inventory = (directories: string[], warnings: string[]) => ({
      plugins: directories.map(plugin), skills: directories.map(skill), warnings,
    });
    const everything = [inside, outside, path.join(project, 'linked'), path.join(project, '.codex')];
    for (const mode of ['normal', 'plan', 'readonly', 'full'] as const) {
      spawned.lines = [];
      const { call, asked } = setup(mode);
      const { result } = await call(V2, { cwd: uri(project) }, { result: inventory(everything, []) });
      expect(result).toEqual(mode === 'full' ? inventory(everything, []) : inventory([inside], INCOMPLETE));
      expect(asked).toEqual([]);
    }
  });

  it.each([[{}], [{ plugins: [], skills: [{}], warnings: [] }], [{ plugins: [{}], skills: [], warnings: [] }]])('answers with an error for %j', async (result) => {
    expect(await setup().call(V2, { cwd: uri(project) }, { result })).toEqual({ id: 1, error: UNAVAILABLE });
  });
});
