import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { CreateSessionOptions, Session } from '@cindy/maker-core';
import { DeviceShareHost } from '../deviceShareCore.js';
import { isDeviceShareStartDirectory, sharedWorkspaceForGhost, releaseDeviceShareBinding, prepareDeviceShareBinding, readDeviceShareBinding } from '../deviceShareBindingCore.js';
import { createDeviceShareSessionPorts, closeDeviceShareSession, prepareDeviceShareSession } from '../deviceShareSessionCore.js';

vi.mock('@cindy/maker-core', () => ({ LOCAL_AGENT_CLIENT: Symbol('local-agent-client') }));
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cb of cleanups.splice(0).reverse()) cb(); });

async function fixture(projectRoot?: string) {
  const profile = mkdtempSync(path.join(tmpdir(), 'share-native-'));
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const id = randomUUID();
  const input = { op: 'prepare', shareId: 's', clientId: id, workingDir: '/project', projectRoot, useWorktree: false, permissionMode: 'ask' } as const;
  const guest = { shareId: 's', memberId: 'm', memberVersion: 1, guestSubject: 'guest', isCurrent: () => true };
  const run = vi.fn(async () => ({ text: 'remote result', exitCode: 0 }));
  const host = new DeviceShareHost(path.join(profile, 'remote'), { open: async cwd => ({ cwd }), run }, () => true);
  host.update('s', { directories: ['/project'], worktree: 'optional', maxPermissionMode: 'ask' });
  const remote = await host.handle(guest, input);
  const binding = prepareDeviceShareBinding(profile, input, remote);
  const session = { stablePlanModeState: { enabled: false, generation: 0 }, stablePermissionModeState: { mode: 'ask', generation: 0 }, getStatus: () => 'active' } as Session;
  const ports = { profile, getSession: () => session, confirm: vi.fn(async () => true),
    invoke: vi.fn(async (_share: string, body: unknown) => host.handle(guest, body)) };
  const opts = { workingDir: binding.localDir, agentKind: 'claude-code', permissionMode: 'ask' } as CreateSessionOptions;
  cleanups.push(() => closeDeviceShareSession(opts));
  return { opts, id, ports, binding, host, run, input, remote };
}

describe('native shared workspace', () => {
  it('checks the current binding for startup hooks with and without a session id', async () => {
    const { ports: { profile }, binding: { localDir }, id } = await fixture();
    expect(isDeviceShareStartDirectory(profile, localDir, id)).toBe(true);
    expect(isDeviceShareStartDirectory(profile, localDir)).toBe(true);
    expect(isDeviceShareStartDirectory(profile, path.join(profile, 'repo', id))).toBe(false);
    expect(isDeviceShareStartDirectory(profile, path.join(profile, 'repo', 'device-share-workspaces', 'src'))).toBe(false);
    expect(() => isDeviceShareStartDirectory(profile, localDir, randomUUID())).toThrow('DEVICE_SHARE_BINDING_UNAVAILABLE');
    expect(() => isDeviceShareStartDirectory(path.join(profile, 'other'), localDir)).toThrow('DEVICE_SHARE_BINDING_UNAVAILABLE');
  });

  it('resumes from the original Host binding only after fresh context is available', async () => {
    const { opts, id, ports, binding, run } = await fixture('/project');
    const anotherHost = { ...ports, profile: path.join(ports.profile, 'another-host') };
    await expect(prepareDeviceShareSession(id, opts, anotherHost)).rejects.toThrow('DEVICE_SHARE_BINDING_UNAVAILABLE');
    expect(ports.invoke).not.toHaveBeenCalled();
    ports.invoke.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ documents: [], isGitRepo: false, canRequestWrite: true });
    await expect(prepareDeviceShareSession(id, opts, ports)).rejects.toThrow('offline');
    expect(opts.deviceHosted).toBeUndefined();
    expect(ports.invoke).toHaveBeenCalledOnce();
    await prepareDeviceShareSession(id, opts, ports);
    expect(ports.invoke).toHaveBeenLastCalledWith('s', { op: 'context', workspaceId: binding.workspaceId });
    expect(opts.deviceHosted?.workingDir).toBe(binding.workingDir);
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps a replacement session live when the prior context request fails late', async () => {
    const { opts, id, ports } = await fixture('/project');
    let fail!: (error: Error) => void;
    ports.invoke.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce({ documents: [], isGitRepo: false, canRequestWrite: true });
    const previous = prepareDeviceShareSession(id, opts, ports);
    closeDeviceShareSession(opts);
    const replacement = prepareDeviceShareSession(id, opts, ports);
    fail(new Error('offline'));
    await expect(previous).rejects.toThrow('offline');
    await replacement;
    expect(opts.deviceHosted).toBeDefined();
  });

  it('rejects stale responses and stops dispatching after the owner changes', async () => {
    let current = true;
    const invoke = vi.fn(async () => { current = false; return 'stale'; });
    const ports = createDeviceShareSessionPorts({
      profile: 'profile', getSession: () => undefined, current: () => current, invoke,
      request: async () => { throw new Error('unexpected interaction'); },
    });
    await expect(ports.invoke('share', {})).rejects.toThrow('DEVICE_SHARE_UNAVAILABLE');
    await expect(ports.invoke('share', {})).rejects.toThrow('DEVICE_SHARE_UNAVAILABLE');
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('removes an empty local placeholder on deletion without making the path locally executable', async () => {
    const { ports, binding, id } = await fixture();
    await releaseDeviceShareBinding(ports.profile, id, ports.invoke);
    expect(() => readDeviceShareBinding(ports.profile, id, binding.localDir)).toThrow();
    expect(ports.invoke).not.toHaveBeenCalled();
  });
  it('discards the binding and alias independently of retained native history', async () => {
    const { ports, binding, id } = await fixture();
    const storage = path.join(binding.localDir, '.cindy-device-share');
    mkdirSync(storage);
    writeFileSync(path.join(storage, 'history'), 'private');
    const removeAlias = vi.fn(async () => undefined);
    await releaseDeviceShareBinding(ports.profile, id, ports.invoke, removeAlias);
    expect(removeAlias).toHaveBeenCalledOnce();
    expect(existsSync(binding.localDir + '.json')).toBe(false);
    expect(existsSync(path.join(storage, 'history'))).toBe(true);
    expect(sharedWorkspaceForGhost(ports.profile, id, binding.localDir)).toBeUndefined();
    writeFileSync(binding.localDir + '.json', 'invalid');
    expect(sharedWorkspaceForGhost(ports.profile, id, binding.localDir)).toBeUndefined();
  });

  it('hydrates a native task after restart and rejects mismatched directories and session identities', async () => {
    const { ports, binding, input, id, remote } = await fixture();
    expect(prepareDeviceShareBinding(ports.profile, input, remote)).toEqual(binding);
    expect(readDeviceShareBinding(ports.profile, id, binding.localDir)).toMatchObject(binding);
    expect(() => readDeviceShareBinding(ports.profile, randomUUID(), binding.localDir)).toThrow();
    expect(() => readDeviceShareBinding(ports.profile, id, ports.profile)).toThrow();
    expect(() => prepareDeviceShareBinding(ports.profile, { ...input, shareId: 'other' }, remote)).toThrow();
    expect(readDeviceShareBinding(ports.profile, randomUUID(), ports.profile)).toBeUndefined();
    expect(readDeviceShareBinding(ports.profile, randomUUID(), ports.profile + '/project/device-share-workspaces/src')).toBeUndefined();
    expect(() => readDeviceShareBinding(ports.profile + '/other', id, binding.localDir)).toThrow();
  });
  it('routes the native MCP call through confirmation and never falls back after revocation', async () => {
    const { opts, id, ports, host, run } = await fixture();
    await prepareDeviceShareSession(id, opts, ports);
    expect(opts).toMatchObject({ makerMemorySwitchOwned: true, makerMemoryEnabled: false });
    const hosted = opts.deviceHosted!;
    const call = async () => {
      const result = await fetch(hosted.tunnelUrl + '/mcp/cindy_exec', {
        method: 'POST', headers: { authorization: 'Bearer ' + hosted.tunnelToken },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Bash', arguments: { command: 'echo test' } } }),
      });
      return (await result.json() as { result: { isError?: boolean; content: { text: string }[] } }).result;
    };
    const state = ports.getSession().stablePermissionModeState!;
    const plan = ports.getSession().stablePlanModeState!;
    plan.enabled = true;
    expect((await call()).isError).toBe(true);
    expect(ports.confirm).not.toHaveBeenCalled();
    plan.enabled = false;
    ports.confirm.mockImplementationOnce(async () => { plan.generation++; return true; });
    expect((await call()).isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
    ports.confirm.mockClear();
    Object.assign(state, { mode: 'plan' });
    expect((await call()).isError).toBe(true);
    expect(ports.confirm).not.toHaveBeenCalled();
    for (const mode of ['default', 'acceptEdits', 'auto']) {
      Object.assign(state, { mode });
      ports.confirm.mockResolvedValueOnce(false);
      expect((await call()).isError).toBe(true);
      expect(ports.confirm).toHaveBeenCalledOnce();
      ports.confirm.mockClear();
      expect(run).not.toHaveBeenCalled();
    }
    Object.assign(state, { mode: 'ask' });
    ports.confirm.mockResolvedValueOnce(false);
    expect((await call()).isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect((await call()).content[0].text).toContain('remote result');
    expect(run).toHaveBeenCalledOnce();
    host.update('s', null);
    expect((await call()).isError).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });
  it('refuses alternate execution routes and leaves ordinary sessions alone', async () => {
    const { opts, id, ports } = await fixture();
    await expect(prepareDeviceShareSession(id, { ...opts, agentDeviceId: 'other' }, ports)).rejects.toThrow();
    const local = { ...opts, workingDir: ports.profile };
    await prepareDeviceShareSession(randomUUID(), local, ports);
    expect(local.deviceHosted).toBeUndefined();
    expect(ports.invoke).not.toHaveBeenCalled();
  });
});
