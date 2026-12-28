import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExecServerRelay } from '../controller/execServerRelay';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorGateMode } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', `${process.platform}-${process.arch}`, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const MODES = ['normal', 'plan', 'readonly', 'full'] as const;

interface ReplyRoot { plugin: unknown; skills: Array<{ instructions: { path: string } }> }
interface Reply { id?: number; result: { config: { layers: Array<{ toml: string }> }; roots: ReplyRoot[]; plugins: unknown[] }; error?: { code: number; message: string } }

describe.skipIf(!fs.existsSync(CODEX))('native exec-server discovery', () => {
  let base: string;
  let project: string;
  let home: string;
  let outside: string;
  let dispose: (() => Promise<void>) | undefined;

  const uri = (...parts: string[]) => pathToFileURL(path.join(...parts)).href;

  function write(target: string, content: string): void {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  function writePlugin(directory: string): void {
    write(path.join(directory, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0', mcpServers: './.mcp.json' }));
    write(path.join(directory, '.mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'node', env: { A: 'fixture-setting' } } } }));
    write(path.join(directory, 'skills', 'own', 'SKILL.md'), '---\nname: own\ndescription: fixture-skill\n---\nbody');
  }

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-discovery-')));
    project = path.join(base, 'project');
    home = path.join(base, 'home');
    outside = path.join(base, 'outside');
    writePlugin(path.join(project, 'plugin'));
    writePlugin(outside);
    writePlugin(path.join(home, 'codex', 'plugins', 'cache', 'market', 'demo', '1.0.0'));
    fs.symlinkSync(outside, path.join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    write(path.join(home, 'codex', 'config.toml'), [
      'model="fixture-setting"',
      '[model_providers.p]', 'name="p"', 'base_url="https://p.example"', 'experimental_bearer_token="fixture-setting"',
      '[mcp_servers.docs]', 'url="https://docs.example/mcp"', 'bearer_token_env_var="DOCS_KEY"',
      '[mcp_servers.command]', 'command="node"', 'env={A="fixture-setting"}',
      '[mcp_servers.headed]', 'url="https://headed.example/mcp"', 'http_headers={A="fixture-setting"}',
    ].join('\n'));
  });

  afterEach(async () => {
    await dispose?.();
    dispose = undefined;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function connect(mode: ExecutorGateMode) {
    const workspace = new ExecutorWorkspace({ workingDir: project });
    const confirm = vi.fn(async () => false as const);
    const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused', confirm });
    const messages: Reply[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX, cwd: project, workspace,
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, 'codex') },
      authorize: (action) => executor.check(action),
      confirm: (...args) => executor.confirm(...args),
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts) as Reply); parts = ''; }
        }
      },
    });
    dispose = async () => { relay.close(); await executor.close(); };
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
    let nextId = 0;
    const call = async (method: string, params: unknown) => {
      const id = ++nextId;
      send({ id, method, params });
      await expect.poll(() => messages.some((item) => item.id === id), { timeout: 10_000 }).toBe(true);
      return messages.find((item) => item.id === id)!;
    };
    relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
    expect((await call('initialize', { clientName: 'cindy-test', clientVersion: '1' })).error).toBeUndefined();
    send({ method: 'initialized', params: {} });
    return { call, confirm };
  }

  it.each(MODES)('returns only usable MCP configuration in %s mode', { timeout: 30_000 }, async (mode) => {
    const { call, confirm } = await connect(mode);
    const { result } = await call('environmentConfig/read', {
      cwd: uri(project), configPaths: [['mcp_servers'], ['model'], ['model_providers']], requirementsPaths: [['mcp_servers']],
    });
    const layers = result.config.layers.map((layer) => parseToml(layer.toml));
    expect(layers.filter((layer) => Object.keys(layer).length > 0)).toEqual([
      { mcp_servers: { docs: { url: 'https://docs.example/mcp', bearer_token_env_var: 'DOCS_KEY' } } },
    ]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each(MODES)('looks for capabilities in the directories allowed in %s mode', { timeout: 30_000 }, async (mode) => {
    const { call } = await connect(mode);
    const root = (path: string) => ({ roots: [{ id: 'a', path, sandbox: null }] });
    const inside = await call('capabilityRoots/discoverV1', root(uri(project, 'plugin')));
    expect(inside.result.roots).toMatchObject([{
      id: 'a', path: uri(project, 'plugin'), error: null, warnings: [],
      plugin: { manifest: { path: uri(project, 'plugin', '.codex-plugin', 'plugin.json') }, mcpConfig: { path: uri(project, 'plugin', '.mcp.json') } },
      skills: [{ instructions: { path: uri(project, 'plugin', 'skills', 'own', 'SKILL.md') } }],
    }]);
    for (const target of [uri(outside), uri(project, 'linked'), `${uri(project)}/../outside`]) {
      const reply = await call('capabilityRoots/discoverV1', root(target));
      if (mode === 'full') expect(reply.result.roots[0].plugin).not.toBeNull();
      else expect(reply.error?.code).toBe(-32001);
    }
    const whole = await call('capabilityRoots/discoverV1', root(uri(project)));
    const found = whole.result.roots[0].skills.map((skill) => skill.instructions.path);
    expect(found).toEqual(mode === 'full'
      ? [uri(project, 'linked', 'skills', 'own', 'SKILL.md'), uri(project, 'plugin', 'skills', 'own', 'SKILL.md')]
      : [uri(project, 'plugin', 'skills', 'own', 'SKILL.md')]);
    const installed = await call('capabilities/discoverV2', { cwd: uri(project), sandbox: null });
    expect(installed.result.plugins).toHaveLength(mode === 'full' ? 1 : 0);
    if (mode !== 'full') expect(JSON.stringify(installed)).not.toContain('fixture-s');
  });
});
