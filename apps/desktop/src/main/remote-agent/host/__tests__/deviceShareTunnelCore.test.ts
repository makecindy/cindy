import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_CLIENT, type StartSessionOptions } from '@cindy/maker-core';
import { COMMAND_NOT_STARTED_MESSAGE } from '../../../maker-host/command-admission.js';
import { attachDeviceShareTools, createDeviceShareTunnel, sharedModelRouter } from '../deviceShareTunnelCore.js';

vi.mock('@cindy/maker-core', () => ({ LOCAL_AGENT_CLIENT: Symbol('local-agent-client') }));

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

async function setup(agentKind: string, permissionMode: 'ask' | 'plan' | 'bypassPermissions' = 'ask') {
  const controller = new AbortController();
  const invoke = vi.fn(async (_share: string, _request: unknown): Promise<unknown> => ({ text: 'sample' }));
  const authorize = vi.fn(async () => true);
  const tunnel = await createDeviceShareTunnel({
    binding: { workspaceId: 'work', shareId: 'team', workingDir: '/remote', platform: 'linux', localDir: '/shadow', permissionMode },
    signal: controller.signal, agentKind, invoke, authorize,
  });
  const { deviceHosted, close } = tunnel;
  cleanup.push(close);
  const post = (route: string, body: unknown, token = deviceHosted.tunnelToken) =>
    fetch(deviceHosted.tunnelUrl + route, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
  const call = async (name: string, args: unknown) => (await post('/mcp/cindy_exec',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json() as Promise<{
    result: { isError?: boolean; content: { text: string }[] };
  }>;
  return { invoke, authorize, controller, post, call, tunnel };
}

describe('shared workspace native tool tunnel', () => {
  it.each(['ask', 'bypassPermissions'])('requires approval after leaving plan for %s on the selected model device without local fallback', async mode => {
    const invoke = vi.fn(async () => ({ text: 'remote only' }));
    const authorize = vi.fn(async () => true);
    const controller = new AbortController();
    const tunnel = await createDeviceShareTunnel({
      binding: { workspaceId: 'work', shareId: 'team', workingDir: '/remote', platform: 'linux', localDir: '/shadow',
        permissionMode: 'plan', canRequestWrite: true },
      currentMode: () => mode, authorize,
      signal: controller.signal, agentKind: 'pi', modelDeviceId: 'mine', invoke,
    });
    cleanup.push(tunnel.close);
    expect(() => sharedModelRouter(tunnel.deviceHosted, 'another')).toThrow();
    const { route, setShadow } = sharedModelRouter(tunnel.deviceHosted, 'mine');
    setShadow('/model/shadow', '/model/twin');
    const request = { method: 'POST', path: '/exec/exec.run', headers: [],
      body: Buffer.from(JSON.stringify({ command: 'cat "/model/shadow/file" /model/twin/other', cwd: '/model/shadow' })) };
    expect((await route(request, controller.signal)).status).toBe(200);
    expect(authorize).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith('team', expect.objectContaining({ requestedMode: 'ask', approved: true,
      action: { kind: 'shell', command: 'cat "/remote/file" /remote/other' } }));
    expect((await route({ ...request, path: '/mcp/cindy' }, controller.signal)).status).toBe(404);
    tunnel.close();
    expect((await route(request, controller.signal)).status).toBe(403);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('maps workspace aliases and accepts only provider paths inside the chosen project', async () => {
    const invoke = vi.fn(async () => ({ text: 'ok' }));
    const { signal } = new AbortController();
    const tunnel = await createDeviceShareTunnel({
      binding: { workspaceId: 'work', shareId: 'team', projectRoot: '/repo', workingDir: '/repo/sub', platform: 'linux',
        localDir: '/shadow', permissionMode: 'plan' },
      signal, agentKind: 'pi', modelDeviceId: 'mine', invoke, authorize: async () => false,
    });
    cleanup.push(tunnel.close);
    const { route, setShadow } = sharedModelRouter(tunnel.deviceHosted, 'mine');
    setShadow('/model/shadow', '/model/twin');
    const read = (path: string) => route({ method: 'POST', path: '/exec/fs.read', headers: [],
      body: Buffer.from(JSON.stringify({ path })) }, signal);
    for (const file of ['file', '/model/shadow/file', '/model/twin/file', '/repo/sub/file']) {
      expect((await read(file)).status).toBe(200);
      expect(invoke).toHaveBeenLastCalledWith('team', expect.objectContaining({ action: { kind: 'read', path: '/repo/sub/file' } }));
    }
    expect((await read('/repo/AGENTS.md')).status).toBe(200);
    for (const file of ['/repo2/a', '/model/twin/../secret', '../../secret', '/shadow/foo', 'C:/outside']) {
      expect((await read(file)).status).toBe(403);
    }
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it.each(['pi', 'claude-code'])('projects %s writes and edits before approval using the active workspace', async agentKind => {
    const { signal } = new AbortController();
    const invoke = vi.fn(async () => ({ text: 'ok' }));
    const authorize = vi.fn(async () => true);
    const tunnel = await createDeviceShareTunnel({
      binding: { workspaceId: 'work', shareId: 'team', projectRoot: '/repo', workingDir: '/repo/sub', platform: 'linux',
        localDir: '/shadow', permissionMode: 'ask' },
      signal, agentKind, modelDeviceId: 'mine', invoke, authorize,
    });
    cleanup.push(tunnel.close);
    const { route, setShadow } = sharedModelRouter(tunnel.deviceHosted, 'mine');
    setShadow('/model/old/task');
    setShadow('C:\\model\\one\\task', 'C:\\model\\two\\task', 'C:\\model');
    const send = (path: string, body: unknown) => route({ method: 'POST', path, headers: [],
      body: Buffer.from(JSON.stringify(body)) }, signal);
    const file = 'C:\\model\\one\\task\\config.json';
    const data = JSON.stringify({ directory: 'C:\\model\\two\\task\\src', note: '/model/old/task' });
    const check = (action: unknown) => {
      expect(authorize).toHaveBeenLastCalledWith(action);
      expect(invoke).toHaveBeenLastCalledWith('team', expect.objectContaining({ action, approved: true }));
    };
    const call = (name: string, args: unknown) => send('/mcp/cindy_exec', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    if (agentKind === 'pi') await send('/exec/fs.write', { path: file, data: Buffer.from(data).toString('base64') });
    else await call('Write', { file_path: file, content: data });
    check({ kind: 'write', path: '/repo/sub/config.json', content: JSON.stringify({ directory: '/repo/sub/src', note: '/model/old/task' }) });
    if (agentKind === 'pi') {
      const binary = 'C:/model/one/task/file\0';
      await send('/exec/fs.write', { path: file, data: Buffer.from(binary).toString('base64') });
      check({ kind: 'write', path: '/repo/sub/config.json', content: binary });
    } else {
      await call('Edit', { file_path: file, old_string: 'C:/model/one/task/src', new_string: 'C:/model/two/lib' });
      check({ kind: 'edit', path: '/repo/sub/config.json', oldText: '/repo/sub/src', newText: '/repo/lib', replaceAll: false });
    }
  });

  it.each([
    ['linux', 'pi'], ['win32', 'pi'], ['win32', 'claude-code'],
  ] as const)('preserves the %s root and source separators for %s', async (platform, agentKind) => {
    const root = platform === 'win32' ? 'D:\\' : '/';
    const { signal } = new AbortController();
    const invoke = vi.fn(async () => ({ text: 'ok' }));
    const tunnel = await createDeviceShareTunnel({
      binding: { workspaceId: 'work', shareId: 'team', projectRoot: root, workingDir: root + 'sub', platform,
        localDir: '/shadow', permissionMode: 'ask' },
      signal, agentKind, modelDeviceId: 'mine', invoke, authorize: async () => true,
    });
    cleanup.push(tunnel.close);
    const { route, setShadow } = sharedModelRouter(tunnel.deviceHosted, 'mine');
    setShadow('/model/root/task', null, '/model');
    const send = (path: string, body: unknown) => route({ method: 'POST', path, headers: [],
      body: Buffer.from(JSON.stringify(body)) }, signal);
    const file = '/model/root/config';
    const sourceRoot = root.replace('\\', '/');
    const script = 'const dir = "/model/root/task/repo";';
    const projected = 'const dir = "' + sourceRoot + 'sub/repo";';
    const call = (name: string, args: unknown) => send('/mcp/cindy_exec', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    for (const [data, expected] of [
      [script, projected],
      [JSON.stringify({ root: '/model/root', file }), JSON.stringify({ root: sourceRoot, file: sourceRoot + 'config' })],
    ]) {
      if (agentKind === 'pi') await send('/exec/fs.write', { path: file, data: Buffer.from(data).toString('base64') });
      else await call('Write', { file_path: file, content: data });
      expect(invoke).toHaveBeenLastCalledWith('team', expect.objectContaining({
        action: { kind: 'write', path: root + 'config', content: expected },
      }));
    }
    if (agentKind === 'claude-code') {
      await call('Edit', { file_path: file, old_string: script, new_string: '/model/root/new' });
      expect(invoke).toHaveBeenLastCalledWith('team', expect.objectContaining({
        action: { kind: 'edit', path: root + 'config', oldText: projected, newText: sourceRoot + 'new', replaceAll: false },
      }));
      return;
    }
    await send('/exec/exec.run', { cwd: '/model/root/task', command: 'echo "/model/root" "/model/root/file"' });
    expect(invoke).toHaveBeenLastCalledWith('team', expect.objectContaining({
      action: { kind: 'shell', command: 'echo "' + sourceRoot + '" "' + sourceRoot + 'file"' },
    }));
  });

  it('binds Codex only to the isolated tool catalog and refuses a competing execution route', async () => {
    const { tunnel, call, invoke } = await setup('codex');
    const options = { workingDir: '/shadow' } as StartSessionOptions;
    attachDeviceShareTools(options, tunnel);
    expect(options.deviceHosted).toBeUndefined();
    expect(options[LOCAL_AGENT_CLIENT]).toMatchObject({
      sharedWorkspace: { workingDir: '/remote', platform: 'linux', shell: '/bin/sh' },
      mcpName: 'cindy_exec', hostToolsOnly: true, url: tunnel.deviceHosted.tunnelUrl + '/mcp/cindy_exec',
      token: tunnel.deviceHosted.tunnelToken,
    });
    expect(() => attachDeviceShareTools(options, tunnel)).toThrow('DEVICE_SHARE_CONFLICTING_EXECUTOR');
    await call('Read', { file_path: 'a' });
    expect(invoke).toHaveBeenCalledWith('team', expect.objectContaining({ action: { kind: 'read', path: '/remote/a' } }));
  });
  it.each(['claude-code', 'acp'])('serves scoped MCP reads and approved writes for %s', async engine => {
    const { call, post, invoke, authorize } = await setup(engine);
    expect((await post('/mcp/cindy_exec', {}, 'wrong')).status).toBe(401);
    expect((await post('/mcp/cindy_helper', {})).status).toBe(404);
    expect((await call('Read', { file_path: 'a' })).result.content[0].text).toBe('sample');
    expect(invoke).toHaveBeenCalledWith('team', { op: 'execute', workspaceId: 'work', requestId: expect.any(String),
      action: { kind: 'read', path: '/remote/a' } });
    expect(authorize).not.toHaveBeenCalled();
    await call('Write', { file_path: 'b', content: 'x' });
    const action = { kind: 'write', path: '/remote/b', content: 'x' };
    expect(authorize).toHaveBeenCalledWith(action);
    expect(invoke).toHaveBeenLastCalledWith('team', expect.objectContaining({ action, approved: true }));
    authorize.mockResolvedValueOnce(false);
    expect((await call('Bash', { command: 'echo denied' })).result.isError).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('fails closed on unsupported engines and unrecognized actions', async () => {
    await expect(setup('unknown')).rejects.toThrow('DEVICE_SHARE_ENGINE_UNSUPPORTED');
    const { call, invoke } = await setup('claude-code', 'plan');
    for (const [name, args] of [['Write', { file_path: 'a', content: 'test' }], ['Bash', { command: 'pwd' }], ['other', {}]] as const) {
      expect((await call(name, args)).result.isError).toBe(true);
    }
    expect(invoke).not.toHaveBeenCalled();
  });
  it('serves native Pi HTTP file and command operations without local execution', async () => {
    const { post, invoke, authorize } = await setup('pi', 'bypassPermissions');
    const response = await post('/exec/fs.read', { path: 'src/a' });
    expect(await response.json()).toEqual({ data: Buffer.from('sample').toString('base64') });
    expect(invoke).toHaveBeenCalledWith('team', expect.objectContaining({ action: { kind: 'read', path: '/remote/src/a' } }));
    expect((await post('/exec/exec.run', { command: 'pwd', cwd: '/remote/sub' })).status).toBe(200);
    expect(invoke).toHaveBeenCalledWith('team', expect.objectContaining({ action: { kind: 'shell', command: 'pwd', cwd: '/remote/sub' } }));
    const shell = await post('/exec/exec.run', { command: 'echo example', cwd: '/remote' });
    expect(shell.status).toBe(200);
    expect(invoke).toHaveBeenLastCalledWith('team', { op: 'execute', workspaceId: 'work', requestId: expect.any(String),
      action: { kind: 'shell', command: 'echo example' } });
    expect(authorize).not.toHaveBeenCalled();
    expect((await post('/exec/exec.run', { command: 'echo', cwd: '/other' })).status).toBe(403);
  });
  it.each(['codex', 'claude-code', 'pi'])('tells %s that a command held back by the resource limit was not started', async engine => {
    const { invoke, call, post } = await setup(engine);
    invoke.mockResolvedValue({ text: COMMAND_NOT_STARTED_MESSAGE, exitCode: 75 });
    if (engine === 'pi') {
      const response = await post('/exec/exec.run', { command: 'pnpm test', cwd: '/remote' });
      expect(await response.json()).toEqual({ output: Buffer.from(COMMAND_NOT_STARTED_MESSAGE).toString('base64'), exitCode: 75 });
    } else {
      const { result } = await call('Bash', { command: 'pnpm test' });
      expect(result.content[0].text).toBe(COMMAND_NOT_STARTED_MESSAGE + '\nExit code 75');
    }
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('forwards Pi line ranges only for reads and leaves full reads intact', async () => {
    const { post, invoke, tunnel } = await setup('pi');
    expect(tunnel.deviceHosted.piReadRanges).toBe(true);
    const response = await post('/exec/fs.read', { path: 'large', offset: 3, limit: 1 });
    expect(await response.json()).toEqual({ data: Buffer.from('sample').toString('base64') });
    expect(invoke).toHaveBeenCalledWith('team', expect.objectContaining({
      action: { kind: 'read', path: '/remote/large', offset: 3, limit: 1 },
    }));
    expect((await post('/exec/fs.read', { path: 'large', offset: -1 })).status).toBe(403);
    expect((await post('/exec/fs.write', { path: 'large', data: '', limit: 1 })).status).toBe(403);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('negotiates once, bounds Pi timeout seconds and preserves the timeout result', async () => {
    const plan = await setup('pi', 'plan');
    expect((await plan.post('/exec/exec.run', { command: 'build', cwd: '/remote', timeout: 2 })).status).toBe(403);
    expect(plan.invoke).not.toHaveBeenCalled();
    const { post, invoke, authorize } = await setup('pi');
    invoke.mockResolvedValueOnce({ shellTimeout: true }).mockResolvedValue({ text: 'partial', timedOut: true });
    for (const [requested, seconds] of [[0.25, 0.25], [1800, 900]]) {
      const response = await post('/exec/exec.run', { command: 'build', cwd: '/remote', timeout: requested });
      expect(await response.json()).toEqual({ output: Buffer.from('partial').toString('base64'), exitCode: null, timedOut: true });
      const action = { kind: 'shell', command: 'build', timeout: seconds };
      expect(authorize).toHaveBeenLastCalledWith(action);
      expect(invoke).toHaveBeenLastCalledWith('team', expect.objectContaining({ action, approved: true }));
    }
    expect(invoke).toHaveBeenNthCalledWith(1, 'team', { op: 'describe' });
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it('cancels a legacy peer by request id without sending unknown fields or replaying the command', async () => {
    const { post, invoke } = await setup('pi');
    let stop!: () => void;
    invoke.mockResolvedValueOnce({ platform: 'linux' })
      .mockImplementationOnce(() => new Promise((_, reject) => { stop = () => reject(new Error('cancelled')); }))
      .mockImplementationOnce(async () => { stop(); return { cancelled: true }; });
    const response = await post('/exec/exec.run', { command: 'build', cwd: '/remote', timeout: 0.02 });
    expect(await response.json()).toEqual({ output: '', exitCode: null, timedOut: true });
    const { requestId } = invoke.mock.calls[1][1] as { requestId: string };
    expect(invoke).toHaveBeenNthCalledWith(2, 'team', expect.objectContaining({ action: { kind: 'shell', command: 'build' } }));
    expect(invoke).toHaveBeenLastCalledWith('team', { op: 'cancel', workspaceId: 'work', requestId });
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it('cancels only the in-flight remote request using its exact id on teardown', async () => {
    const { controller, invoke, call } = await setup('claude-code');
    let finish!: () => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ text: 'done' }); }));
    const result = call('Bash', { command: 'build' }).catch(() => undefined);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    const { requestId } = invoke.mock.calls[0][1] as { requestId: string };
    controller.abort();
    expect(invoke).toHaveBeenLastCalledWith('team', { op: 'cancel', workspaceId: 'work', requestId });
    finish();
    await result;
  });
});
