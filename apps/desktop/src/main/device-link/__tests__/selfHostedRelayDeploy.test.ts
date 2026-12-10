import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileFunction, constants as vmConstants } from 'node:vm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrivateNetwork } from '@cindy/agent-net-relay';

const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-deploy-test-'));
const appPath = path.join(appRoot, 'apps', 'desktop');
const bundleDir = path.join(appRoot, 'packages', 'device-link-relay', 'dist');
fs.mkdirSync(appPath, { recursive: true });
fs.mkdirSync(bundleDir, { recursive: true });
fs.writeFileSync(path.join(bundleDir, 'relay.mjs'), 'export {};\n');
const v2BundleDir = path.join(appRoot, 'packages', 'agent-net-relay', 'dist');
fs.mkdirSync(v2BundleDir, { recursive: true }); fs.writeFileSync(path.join(v2BundleDir, 'relay.mjs'), 'export {};\n');

type Exec = { stdout: string; stderr: string; exitCode: number | null };
const mocks = vi.hoisted(() => ({
  responses: {} as Record<string, (command: string, input?: Buffer) => Exec>,
  commands: [] as Array<{ label: string; command: string }>,
  ensureReady: vi.fn(async () => undefined),
  stream: vi.fn(),
}));

vi.mock('electron', () => ({ app: { getAppPath: () => appPath } }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../remote-ssh/index.js', () => ({
  ensureRemoteHostReady: mocks.ensureReady,
  getRemoteSshPool: () => ({
    get: () => ({
      execStream: mocks.stream,
      exec: vi.fn(async (command: string, options: { label: string; input?: Buffer }) => {
        mocks.commands.push({ label: options.label, command });
        if (options.label === 'relay-deploy-upload' || options.label === 'relay-deploy-agent-net-upload') {
          mocks.responses[options.label]?.(command, options.input);
          const { createHash } = await import('node:crypto');
          return {
            stdout: `SHA ${createHash('sha256').update(options.input!).digest('hex')}\n`,
            stderr: '',
            exitCode: 0,
          };
        }
        const respond = mocks.responses[options.label];
        return respond ? respond(command, options.input) : { stdout: '', stderr: '', exitCode: 0 };
      }),
    }),
  }),
}));

import { checkRelayServer, deployRelayToServer, uninstallRelayFromServer, RelayDeployError } from '../selfHostedRelayDeploy';

const ok = (stdout: string): Exec => ({ stdout, stderr: '', exitCode: 0 });
const PROBE_SUDO = 'OS Linux\nARCH x86_64\nROOT sudo\nSYSTEMD yes\nIPV6 no\nFETCH yes\n';
const init = {
  name: 'My relay',
  relayId: '0b7a4a52-8f6a-4d55-9a53-3f1f6f2c9e10',
  ownerUserId: 'u1',
  ownerDeviceId: 'pc-1',
  ownerDeviceName: 'PC',
  ownerCredentialHash: 'a'.repeat(64),
  ownerPublicKey: 'Q'.repeat(43),
  ownerCert: { v: 1 },
};

async function run(overrides: Partial<Parameters<typeof deployRelayToServer>[0]> = {}) {
  const steps: string[] = [];
  const promise = deployRelayToServer({
    sshHostId: 'my-vps',
    address: '203.0.113.10',
    baseUrl: 'https://203.0.113.10',
    replaceExisting: false,
    init,
    preferMirror: false,
    onStep: (step) => steps.push(step),
    onProgress: () => {},
    ...overrides,
  });
  const settled = promise.then(
    (value) => ({ value, error: null }),
    (error: unknown) => ({ value: null, error }),
  );
  await vi.runAllTimersAsync();
  return { ...(await settled), steps };
}

describe('deployRelayToServer', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    mocks.commands = [];
    mocks.ensureReady.mockReset().mockResolvedValue(undefined);
    mocks.stream.mockImplementation(async (command: string) => {
      mocks.commands.push({ label: 'relay-deploy-runtime', command });
      let stdout: (value: string) => void = () => {};
      let stderr: (value: string) => void = () => {};
      let close: (value: { code: number }) => void = () => {};
      return {
        onStdout: (cb: typeof stdout) => { stdout = cb; return () => {}; },
        onStderr: (cb: typeof stderr) => { stderr = cb; return () => {}; },
        onClose: (cb: typeof close) => { close = cb; return () => {}; },
        onError: () => () => {},
        end: () => queueMicrotask(() => {
          const result = mocks.responses['relay-deploy-runtime']?.(command) ?? ok('');
          stdout(result.stdout);
          stderr(result.stderr);
          close({ code: result.exitCode ?? 0 });
        }),
        kill: vi.fn(),
      };
    });
    mocks.responses = {
      'relay-deploy-probe': () => ok(PROBE_SUDO),
      'relay-deploy-runtime': () => ok('NODE_READY v24.22.1\n'),
      'relay-deploy-configure': () => ok('INITIALIZED\nCONFIGURED\n'),
      'relay-deploy-status': () => ok(`ACTIVE active\nSTATUS {"certificate":{"state":"ready","identifier":"203.0.113.10"}}\n`),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ relayId: init.relayId }), { status: 200 })),
    );
  });

  afterEach(() => { vi.useRealTimers(); });

  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fs.rmSync(appRoot, { recursive: true, force: true });
  });

  it('runs every step through sudo -n and checks the relay over https', async () => {
    const result = await run();
    expect(result.error).toBeNull();
    expect(result.steps).toEqual(['check', 'runtime', 'upload', 'configure', 'certificate', 'verify']);
    const privileged = mocks.commands.filter((c) => c.label !== 'relay-deploy-probe');
    expect(privileged.length).toBeGreaterThan(0);
    expect(privileged.every((c) => c.command.startsWith('sudo -n bash -c '))).toBe(true);
    expect(fetch).toHaveBeenCalledWith('https://203.0.113.10/api/device-link/relay/info', expect.anything());
  });
  it.each(['stage-timeout', 'unhealthy'] as const)('retains HTTPS after optional TURN %s', async failure => {
    mocks.responses['relay-deploy-inspect'] = () => ok('TURN_MANAGED yes\n');
    mocks.responses['relay-deploy-turn-runtime'] = () => {
      if (failure === 'stage-timeout') throw new Error('relay-deploy-turn-runtime timed out after 60000ms');
      return ok('TURN_STAGED\n');
    };
    mocks.responses['relay-deploy-turn-configure'] = () => ({ exitCode: 1, stderr: '', stdout: '' });
    expect((await run()).error).toBeNull();
    const labels = mocks.commands.map(c => c.label);
    expect(labels.includes('relay-deploy-turn-configure')).toBe(failure === 'unhealthy');
    expect(labels).toContain('relay-deploy-turn-disable');
    expect(fetch).toHaveBeenCalledWith('https://203.0.113.10/api/device-link/relay/info', expect.anything());
  });
  it('deploys an independent V2 process using the existing owner vault and verifies its pinned directory', async () => {
    const { bootstrap } = createPrivateNetwork('Unit private network');
    const order: string[] = [], verifyAgentNet = vi.fn(async () => { order.push('verify'); });
    let uploaded: Buffer | undefined;
    mocks.responses['relay-deploy-agent-net-configure'] = (_command, input) => { uploaded = input; return ok(''); };
    const testInit = { ...init, relayId: bootstrap.networkId.slice(8), ownerPublicKey: bootstrap.rootPublicKey };
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ relayId: testInit.relayId }), { status: 200 }));
    const result = await run({ init: testInit, onServerChange: () => order.push('persist'),
      agentNetBootstrap: () => { order.push('bootstrap'); return bootstrap; }, agentNetAuthIssuer: 'https://auth.example.test', verifyAgentNet });
    expect(result.error).toBeNull(); expect(order).toEqual(['persist', 'bootstrap', 'verify']);
    expect(JSON.parse(uploaded!.toString())).toEqual(bootstrap);
    expect(uploaded!.toString()).not.toContain('PRIVATE KEY');
    expect(mocks.commands.find((c) => c.label === 'relay-deploy-agent-net-configure')?.command).toContain('cindy-agent-net.service');
    expect(mocks.commands.find((c) => c.label === 'relay-deploy-agent-net-configure')?.command).toContain('https://auth.example.test');
    expect(verifyAgentNet).toHaveBeenCalledWith('https://203.0.113.10');
    verifyAgentNet.mockRejectedValueOnce(new Error('unit-test-untrusted-directory'));
    expect((await run({ init: testInit, agentNetBootstrap: () => bootstrap, verifyAgentNet })).error).toMatchObject({ code: 'AGENT_NET_VERIFY_FAILED' });
    verifyAgentNet.mockClear();
    mocks.responses['relay-deploy-agent-net-configure'] = () => ({ stdout: '', stderr: '', exitCode: 24 });
    expect((await run({ init: testInit, agentNetBootstrap: () => bootstrap, verifyAgentNet })).error).toMatchObject({ code: 'AGENT_NET_START_FAILED' });
    expect(verifyAgentNet).not.toHaveBeenCalled();
  });

  it.each([false, true])('waits for TLS material before starting the gateway (CA failure: %s)', async (failed) => {
    const { bootstrap } = createPrivateNetwork('Certificate ordering');
    const testInit = { ...init, relayId: bootstrap.networkId.slice(8), ownerPublicKey: bootstrap.rootPublicKey };
    let certificateReady = false;
    mocks.responses['relay-deploy-status'] = () => {
      certificateReady = !failed;
      return ok(`ACTIVE active\nSTATUS ${JSON.stringify({ certificate: failed
        ? { state: 'failed', error: 'validation failed: connection refused' } : { state: 'ready' } })}\n`);
    };
    mocks.responses['relay-deploy-agent-net-configure'] = () => certificateReady ? ok('') : { stdout: '', stderr: '', exitCode: 24 };
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ relayId: testInit.relayId }), { status: 200 }));
    const result = await run({ init: testInit, agentNetBootstrap: () => bootstrap, verifyAgentNet: async () => {} });
    if (failed) {
      expect(result.error).toMatchObject({ code: 'CERTIFICATE_FAILED' });
      expect(mocks.commands.some(c => c.label === 'relay-deploy-agent-net-configure')).toBe(false);
    } else {
      expect(result.error).toBeNull();
      const labels = mocks.commands.map(c => c.label);
      expect(labels.indexOf('relay-deploy-agent-net-configure')).toBeGreaterThan(labels.indexOf('relay-deploy-status'));
    }
  });

  it('reports allowlisted download events before the SSH command finishes', async () => {
    let emit!: (chunk: string) => void;
    let finish!: (value: { code: number }) => void;
    mocks.stream.mockImplementationOnce(async () => ({
      onStdout: (cb: typeof emit) => { emit = cb; return () => {}; },
      onStderr: () => () => {},
      onClose: (cb: typeof finish) => { finish = cb; return () => {}; },
      onError: () => () => {},
      end: () => {},
      kill: vi.fn(),
    }));
    const progress = vi.fn();
    const steps = vi.fn();
    const promise = deployRelayToServer({
      sshHostId: 'my-vps', address: '203.0.113.10', baseUrl: 'https://203.0.113.10',
      replaceExisting: false, init, preferMirror: false, onStep: steps, onProgress: progress,
    });
    const result = promise.then(value => ({ value, error: null }), error => ({ value: null, error }));
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'));
    emit('private server output\nPROG');
    emit('RESS runtime-download\nPROGRESS unknown-value\n');
    expect(progress.mock.calls).toEqual([['runtime-download']]);
    expect(steps).not.toHaveBeenCalledWith('upload');
    emit('PROGRESS runtime-checksum\nNODE_READY v24.22.1\n');
    finish({ code: 0 });
    await vi.runAllTimersAsync();
    expect((await result).error).toBeNull();
    expect(progress).toHaveBeenCalledWith('runtime-checksum');
  });

  it.each(['timeout', 'progress-error'] as const)('ends the download on %s without uploading', async (failure) => {
    const kill = vi.fn();
    const opened = vi.fn();
    let emit: (chunk: string) => void = () => {};
    mocks.stream.mockImplementationOnce(async () => ({
      onStdout: (cb: typeof emit) => { emit = cb; return () => {}; }, onStderr: () => () => {},
      onClose: () => () => {}, onError: () => () => {},
      end: () => {
        opened();
        if (failure === 'progress-error') queueMicrotask(() => emit('PROGRESS runtime-download\n'));
      },
      kill,
    }));
    const promise = run({ onProgress: () => { throw new Error('progress display failed'); } });
    const { error } = await promise;
    expect(opened).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ code: 'DOWNLOAD_FAILED', detail: failure === 'timeout' ? 'runtime download timed out' : 'progress display failed' });
    expect(kill).toHaveBeenCalledOnce();
    expect(mocks.commands.some(c => c.label === 'relay-deploy-upload')).toBe(false);
  });

  it.each([
    [
      'no root or passwordless sudo',
      { 'relay-deploy-probe': () => ok(PROBE_SUDO.replace('ROOT sudo', 'ROOT none')) },
      'NEEDS_ROOT',
      undefined,
    ],
    ['an SSH account without a shell', { 'relay-deploy-probe': () => ok('') }, 'SHELL_UNAVAILABLE', undefined],
    ['port 80 used by another program', { 'relay-deploy-inspect': () => ok('BUSY 80 apache2\n') }, 'PORT_BUSY', 'apache2'],
    [
      'ports published by a Docker container',
      { 'relay-deploy-inspect': () => ok('BUSY 80 docker:fp2-server-nginx-1,\nBUSY 443 docker:fp2-server-nginx-1,\n') },
      'PORT_BUSY_CONTAINER',
      'fp2-server-nginx-1',
    ],
    [
      'Node rejecting the uploaded Nginx helper before it can emit JSON',
      {
        'relay-deploy-inspect': () => ok('BUSY 80 nginx\n'),
        'relay-deploy-nginx-prepare': () => ({ stdout: '', stderr: 'TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension\n', exitCode: 1 }),
      },
      'NGINX_FAILED',
      'ERR_UNKNOWN_FILE_EXTENSION',
    ],
    [
      'runtime download failing with a server error',
      { 'relay-deploy-runtime': () => ({ stdout: 'ERROR DOWNLOAD\n', stderr: 'curl: (22) HTTP 404\n', exitCode: 21 }) },
      'DOWNLOAD_FAILED',
      'curl: (22) HTTP 404',
    ],
    [
      'a relay owned by someone else',
      { 'relay-deploy-inspect': () => ok(`STATE 2 ${init.relayId} ${'R'.repeat(43)}\n`) },
      'RELAY_MISMATCH',
      undefined,
    ],
    [
      'the CA rejecting validation',
      {
        'relay-deploy-status': () =>
          ok('ACTIVE active\nSTATUS {"certificate":{"state":"failed","error":"validation failed: connection refused"}}\n'),
      },
      'CERTIFICATE_FAILED',
      'validation failed: connection refused',
    ],
  ])('stops on %s', async (_label, responses, code, detail) => {
    Object.assign(mocks.responses, responses);
    const onServerChange = vi.fn();
    const { error } = await run({ onServerChange });
    expect(error).toBeInstanceOf(RelayDeployError);
    expect(error).toMatchObject({ code, detail });
    const configured = mocks.commands.some((c) => c.label === 'relay-deploy-configure');
    expect(configured).toBe(code === 'CERTIFICATE_FAILED');
    const checkStage = ['SHELL_UNAVAILABLE', 'NEEDS_ROOT', 'PORT_BUSY', 'PORT_BUSY_CONTAINER', 'RELAY_MISMATCH'].includes(code);
    expect(onServerChange).toHaveBeenCalledTimes(checkStage ? 0 : 1);
  });

  it('checks a server read-only and reports the plan and existing relay', async () => {
    mocks.responses['relay-deploy-probe'] = () => ok(`${PROBE_SUDO}DISTRO Debian GNU/Linux 13 (trixie)\n`);
    mocks.responses['relay-deploy-inspect'] = () => ok(`BUSY 80 nginx\nSTATE 2 ${init.relayId} ${init.ownerPublicKey}\n`);
    await expect(checkRelayServer('my-vps', init)).resolves.toEqual({
      system: 'Debian GNU/Linux 13 (trixie) · x86_64',
      plan: 'nginx',
      existing: 'mine',
    });
    await expect(checkRelayServer('my-vps', null)).resolves.toMatchObject({ existing: 'other' });
    expect(new Set(mocks.commands.map((c) => c.label))).toEqual(new Set(['relay-deploy-probe', 'relay-deploy-inspect']));
  });

  it('waits while the relay retries an unreachable certificate authority', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const unreachable = (at: string) =>
      ok(`ACTIVE active\nSTATUS {"certificate":{"state":"failed","transient":true,"error":"could not reach the certificate authority (ECONNRESET)","updatedAt":"${at}"}}\n`);
    let polls = 0;
    mocks.responses['relay-deploy-status'] = () =>
      ++polls < 3 ? unreachable('t1') : ok('ACTIVE active\nSTATUS {"certificate":{"state":"ready"}}\n');
    const progress = vi.fn();
    const recovered = await run({ onProgress: progress });
    expect(recovered.error).toBeNull();
    expect(progress.mock.calls.filter(([message]) => message === 'certificate-retry')).toHaveLength(1);

    mocks.responses['relay-deploy-status'] = () => unreachable(`t${++polls}`);
    const { error } = await run();
    expect(error).toMatchObject({ code: 'CA_UNREACHABLE', detail: expect.stringContaining('ECONNRESET') });
  });

  it('automatically deploys behind the existing Nginx and restores it if verification fails', async () => {
    mocks.responses['relay-deploy-inspect'] = () => ok('BUSY 80 nginx\nBUSY 443 nginx\nBUSY 443 nginx\n');
    mocks.responses['relay-deploy-nginx-prepare'] = () =>
      ok('{"event":"nginx","port":47822,"challengePort":47823,"existingCertificate":false}\n');
    const success = await run();
    expect(success.error).toBeNull();
    expect(mocks.commands.some(c => c.label === 'relay-deploy-turn-runtime')).toBe(false);
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-nginx-activate')).toBe(true);
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-nginx-commit')).toBe(true);
    const configure = mocks.commands.find((c) => c.label === 'relay-deploy-configure')!;
    expect(configure.command).toContain("'203.0.113.10' '127.0.0.1' 'https://203.0.113.10'");
    expect(configure.command).toContain("'nginx-acme' '47822' '47823'");
    mocks.commands = [];
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 502 }));
    const failed = await run();
    expect(failed.error).toMatchObject({ code: 'NOT_REACHABLE' });
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-nginx-rollback')).toBe(true);
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-nginx-commit')).toBe(false);
  });

  it('uploads a staged program that the Node ESM loader can run during Nginx preparation', async () => {
    let invokedPath = '';
    mocks.responses['relay-deploy-inspect'] = () => ok('BUSY 80 nginx\n');
    mocks.responses['relay-deploy-upload'] = (command, input) => {
      const uploadedPath = /cat > (\S+)/.exec(command)![1];
      fs.writeFileSync(path.join(appRoot, path.posix.basename(uploadedPath)), input!);
      return ok('');
    };
    mocks.responses['relay-deploy-nginx-prepare'] = (command) => {
      const staged = /if \[ -f (\S+) \]; then BUNDLE=([^;\s]+)/.exec(command)!;
      const selected = fs.existsSync(path.join(appRoot, path.posix.basename(staged[1])))
        ? staged[2] : /\bBUNDLE=(\S+)/.exec(command)![1];
      invokedPath = path.join(appRoot, path.posix.basename(selected));
      return ok('{"event":"nginx","port":47822,"challengePort":47823,"existingCertificate":false}\n');
    };
    const result = await run();
    expect(result.error).toBeNull();
    const nativeImport = compileFunction('return import(specifier)', ['specifier'], {
      importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    }) as (specifier: string) => Promise<unknown>;
    await expect(nativeImport(pathToFileURL(invokedPath).href)).resolves.toBeDefined();
  });

  it('uses the existing trusted HTTPS certificate without waiting for a new certificate', async () => {
    mocks.responses['relay-deploy-inspect'] = () => ok('BUSY 80 nginx\nBUSY 443 nginx\n');
    mocks.responses['relay-deploy-nginx-prepare'] = () =>
      ok('{"event":"nginx","port":47820,"challengePort":47821,"existingCertificate":true}\n');
    const { error } = await run();
    expect(error).toBeNull();
    expect(mocks.commands.some(c => c.label === 'relay-deploy-status')).toBe(false);
    expect(mocks.commands.find(c => c.label === 'relay-deploy-configure')!.command).toContain("'nginx-existing' '47820' '47821'");
  });

  it('replaces a foreign relay only when asked to', async () => {
    mocks.responses['relay-deploy-inspect'] = () => ok(`STATE 2 other-relay ${'R'.repeat(43)}\n`);
    const { error } = await run({ replaceExisting: true });
    expect(error).toBeNull();
    const configure = mocks.commands.find((c) => c.label === 'relay-deploy-configure')!;
    expect(configure.command).toContain(`'203.0.113.10' '0.0.0.0' 'https://203.0.113.10' '1'`);
  });

  it.each([
    [`2 ${init.relayId} ${init.ownerPublicKey}`, true],
    [`2 ${init.relayId} ${'R'.repeat(43)}`, false],
    ['unknown', false],
  ])('rechecks retained data after restoring Node: %s', async (state, matches) => {
    let inspections = 0;
    mocks.responses['relay-deploy-inspect'] = () => ok(`STATE ${++inspections === 1 ? 'unknown' : state}\n`);
    const { error } = await run();
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-runtime')).toBe(true);
    expect(inspections).toBe(2);
    if (matches) expect(error).toBeNull();
    else expect(error).toMatchObject({ code: 'RELAY_MISMATCH' });
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-upload')).toBe(matches);
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-configure')).toBe(matches);
  });

  it('does not access another account’s SSH connection after the owner changes while connecting', async () => {
    let current = true;
    mocks.ensureReady.mockImplementationOnce(async () => {
      current = false;
    });
    const { error } = await run({
      assertCurrent: () => {
        if (!current) throw new Error('owner changed');
      },
    });
    expect(error).toMatchObject({ message: 'owner changed' });
    expect(mocks.commands).toEqual([]);
  });

  it('refuses uninstall when the server belongs to another relay owner', async () => {
    mocks.responses['relay-deploy-inspect'] = () => ok(`STATE 2 ${init.relayId} ${'R'.repeat(43)}\n`);
    await expect(uninstallRelayFromServer('my-vps', init, true, () => {})).rejects.toMatchObject({
      code: 'RELAY_MISMATCH',
    });
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-uninstall')).toBe(false);
  });

  it('removes an incomplete deployment that never wrote device records', async () => {
    mocks.responses['relay-deploy-inspect'] = () => ok('');
    mocks.responses['relay-deploy-uninstall'] = () => ok('UNINSTALLED\n');
    await expect(uninstallRelayFromServer('my-vps', init, true, () => {})).resolves.toBeUndefined();
    expect(mocks.commands.some((c) => c.label === 'relay-deploy-uninstall')).toBe(true);
  });

  it('uninstalls a matching relay and rejects an identity changed before deletion', async () => {
    mocks.responses['relay-deploy-inspect'] = () => ok(`STATE 2 ${init.relayId} ${init.ownerPublicKey}\n`);
    await expect(uninstallRelayFromServer('my-vps', init, true, () => {})).resolves.toBeUndefined();
    mocks.responses['relay-deploy-uninstall'] = () => ({
      stdout: 'RELAY_MISMATCH\n',
      stderr: '',
      exitCode: 22,
    });
    await expect(uninstallRelayFromServer('my-vps', init, true, () => {})).rejects.toMatchObject({
      code: 'RELAY_MISMATCH',
    });
  });
});
