import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { utilityProcess } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost';
import { createUtilityNodeWorkerProcess, GhostNodeRuntimeBroker } from '../nodeRuntimeBroker.desktop';

const SYSTEM_PATH = '/usr/bin:/bin';
const LOCATE_PKILL = 'command -v pkill';
const GUARDED_PKILL = /\/cindy-pkill-guard-[^/]+\/bin\/pkill$/m;

class FakeUtilityProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined;
  postMessage = vi.fn();
  kill = vi.fn(() => true);
}

function engineGhost(inheritEnv: boolean): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3,
      id: 'engine-plugin',
      name: 'Engine plugin',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', entries: ['node/engine.cjs'], inheritEnv },
      harnesses: [{ id: 'engine', name: 'Engine', protocol: 'acp', entry: 'node/engine.cjs' }],
    },
    dir: '/fake/engine-plugin',
    enabled: true,
    approval: { state: 'approved', revision: 'r1' },
    approvedHarnesses: ['engine'],
  } as InstalledGhost;
}

async function launchedEngineEnv(
  inheritEnv: boolean,
  options?: { remoteWorkspace?: boolean; guestWorkspace?: boolean },
): Promise<NodeJS.ProcessEnv> {
  const child = new FakeUtilityProcess();
  const fork = vi.spyOn(utilityProcess, 'fork').mockImplementation(() => {
    queueMicrotask(() => child.emit('message', { type: 'ready' }));
    return child as never;
  });
  const ghost = engineGhost(inheritEnv);
  const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost, prepareLocalHarnessProxy: () => undefined });
  try {
    await broker.spawnHarness('engine-plugin', 'engine', options);
    return fork.mock.calls[0][2]!.env as NodeJS.ProcessEnv;
  } finally {
    child.emit('exit', 0);
    broker.destroyAll();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.runIf(process.platform === 'darwin')('plugin engine environment on macOS', () => {
  it.each([
    { workspace: 'local', inheritEnv: false, options: undefined },
    { workspace: 'local', inheritEnv: true, options: undefined },
    { workspace: 'remote', inheritEnv: false, options: { remoteWorkspace: true } },
    { workspace: 'guest', inheritEnv: false, options: { remoteWorkspace: true, guestWorkspace: true } },
  ])('resolves pkill to the guard for a $workspace workspace (inheritEnv=$inheritEnv)', async ({ inheritEnv, options }) => {
    vi.stubEnv('PATH', SYSTEM_PATH);
    vi.stubEnv('ZDOTDIR', undefined);

    const env = await launchedEngineEnv(inheritEnv, options);
    const result = spawnSync('/bin/bash', ['-c', LOCATE_PKILL], { env, encoding: 'utf8' });

    expect(result.stdout).toMatch(GUARDED_PKILL);
    expect(env.PATH?.endsWith(`:${SYSTEM_PATH}`)).toBe(true);
    expect(env).not.toHaveProperty('ZDOTDIR');
    expect(process.env.PATH).toBe(SYSTEM_PATH);
  });

  it.each([
    { process: 'worker', childArgs: undefined },
    { process: 'helper', childArgs: ['--probe'] },
  ])('keeps the inherited PATH for a plugin $process that is not an engine', ({ childArgs }) => {
    vi.stubEnv('PATH', SYSTEM_PATH);
    const fork = vi.fn((_entry: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => new FakeUtilityProcess());

    createUtilityNodeWorkerProcess('/fake/demo.cjs', '/fake', 'demo', fork as never, childArgs);

    expect(fork.mock.calls[0][2].env.PATH).toBe(SYSTEM_PATH);
  });
});

describe('plugin engine environment on other systems', () => {
  it.each(['linux', 'win32'] as const)('keeps the inherited PATH on %s', async (value) => {
    vi.stubEnv('PATH', SYSTEM_PATH);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value });
      expect((await launchedEngineEnv(false)).PATH).toBe(SYSTEM_PATH);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
