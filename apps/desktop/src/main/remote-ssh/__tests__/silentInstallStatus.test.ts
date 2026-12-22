import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { isIpcErrorCode } from '../../../shared/ipc-errors.js';
import { redactCredentialText } from '../../maker-host/piCredentialRedaction.js';
import { extractSafeTransportErrorCode } from '../../utils/errorChain.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { prepareRemoteAgentInstall } from '../codex-install-lifecycle.js';
import { redactHostLocalPaths } from '../remoteSshSnapshotCore.js';

const source = readFileSync(resolve(__dirname, '..', 'index.ts'), 'utf8');
const start = source.indexOf('export async function ensureRemoteAgentInstalledOrInstall(');
const end = source.indexOf('\nconst pinnedDeviceHostKeys', start);
const js = transpileModule(source.slice(start, end).replace('export async', 'async'), {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;

function harness(install: (...args: any[]) => Promise<unknown>) {
  const status = vi.fn();
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const cache = new Map();
  const inFlight = new Map();
  const ensure = new Function('remoteAgentInstalledCache', 'isAgentCacheHit',
    'ensureRemoteAgentInstalled', 'inFlightKey', 'inFlightInstall', 'getPool',
    'log', 'installRemoteAgent', 'broadcastSilentInstallStatus', 'broadcastInstallProgress',
    'redactCredentialText', 'redactHostLocalPaths', 'throwIpcError', 'isIpcErrorCode', 'extractSafeTransportErrorCode',
    js + '; return ensureRemoteAgentInstalledOrInstall;')(
    cache, (cached: Map<string, unknown> | undefined, kind: string) => cached?.has(kind),
    async () => throwIpcError('SSH_AGENT_NOT_INSTALLED', 'needs upgrade'),
    (hostId: string, kind: string) => hostId + ':' + kind, inFlight,
    () => new Map([['builder', { getStatus: () => 'ready', config: { identityFile: '/fixture/private/key' } }]]),
    log, install, status, vi.fn(),
    redactCredentialText, redactHostLocalPaths, throwIpcError, isIpcErrorCode, extractSafeTransportErrorCode,
  );
  return { run: () => ensure('builder', 'codex'), status, cache, inFlight, log };
}

describe('silent installation terminal status', () => {
  it.each(['live turn', 'daemon stop failure'])('ends a %s preflight failure and permits retry', async (reason) => {
    const deps = {
      isInstalled: async () => false,
      hasLiveTurn: vi.fn(() => reason === 'live turn'),
      stopDaemon: vi.fn(async () => ({ ok: reason !== 'daemon stop failure' })),
    };
    const installPackage = vi.fn(async () => ({ ready: true, installedVersion: 'managed' }));
    const h = harness(async () => {
      await prepareRemoteAgentInstall('codex', deps);
      return installPackage();
    });
    const error = await h.run().catch((err: Error) => err);
    expect(error).toMatchObject({ code: 'SSH_INSTALL_FAILED' });
    expect(h.status.mock.calls.map(([event]) => event)).toEqual([
      { hostId: 'builder', agentKind: 'codex', phase: 'started' },
      { hostId: 'builder', agentKind: 'codex', phase: 'failed', message: error.message },
    ]);
    expect(installPackage).not.toHaveBeenCalled();
    if (reason === 'live turn') expect(deps.stopDaemon).not.toHaveBeenCalled();
    expect(h.cache.size).toBe(0);
    expect(h.inFlight.size).toBe(0);

    deps.hasLiveTurn.mockReturnValue(false);
    deps.stopDaemon.mockResolvedValue({ ok: true });
    h.status.mockClear();
    await expect(h.run()).resolves.toMatchObject({ ready: true });
    expect(h.status.mock.calls.map(([event]) => event.phase)).toEqual(['started', 'done']);
    expect(installPackage).toHaveBeenCalledOnce();
    expect(h.cache.get('builder').get('codex')).toEqual({ installedVersion: 'managed' });
    expect(h.inFlight.size).toBe(0);
  });

  it('emits one failure with the diagnostic log tail for a not-ready result', async () => {
    const h = harness(async (_host, _kind, progress) => {
      progress({ kind: 'install-log', line: 'curl: HTTP 403' });
      return { ready: false, error: 'download failed' };
    });
    await expect(h.run()).rejects.toMatchObject({
      code: 'SSH_INSTALL_FAILED', message: '[SSH_INSTALL_FAILED] download failed\ncurl: HTTP 403',
    });
    expect(h.status.mock.calls.map(([event]) => event.phase)).toEqual(['started', 'progress', 'failed']);
    expect(h.status).toHaveBeenLastCalledWith({
      hostId: 'builder', agentKind: 'codex', phase: 'failed', message: 'download failed\ncurl: HTTP 403',
    });
    expect(h.inFlight.size).toBe(0);
  });

  it.each([
    [undefined, 'UNKNOWN'],
    ['STREAM_CLOSED', 'UNKNOWN'],
    ['ECONNRESET', 'ECONNRESET'],
    ['PROVIDER_PRIVATE_FAILURE', 'UNKNOWN'],
  ])('records only a safe diagnostic for unexpected error %s', async (code, diagnostic) => {
    const h = harness(async () => {
      throw Object.assign(new Error('transport closed', { cause: new Error('PRIVATE_FIXTURE_TOKEN') }), { code });
    });
    const error = await h.run().catch((err: unknown) => err);
    expect(error).toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] transport closed' });
    expect(error).not.toHaveProperty('cause');
    expect(h.log.error.mock.calls).toEqual([['silent-install: unexpected error', { agentKind: 'codex', code: diagnostic }]]);
    expect(h.status.mock.calls.map(([event]) => event.phase)).toEqual(['started', 'failed']);
    expect(h.status).toHaveBeenLastCalledWith({
      hostId: 'builder', agentKind: 'codex', phase: 'failed', message: 'transport closed',
    });
    expect(h.inFlight.size).toBe(0);
  });

  it('scrubs credentials and identity paths from the unexpected IPC error and status event', async () => {
    const h = harness(async () => { throw new Error('transport closed token=FIXTURE_SECRET /fixture/private/key'); });
    const error = await h.run().catch((err: unknown) => err);
    expect(error).toMatchObject({ code: 'INTERNAL', message: '[INTERNAL] transport closed [REDACTED]=[REDACTED] <identity-file>' });
    expect(h.status).toHaveBeenLastCalledWith({
      hostId: 'builder', agentKind: 'codex', phase: 'failed', message: 'transport closed [REDACTED]=[REDACTED] <identity-file>',
    });
    expect(h.log.error.mock.calls).toEqual([['silent-install: unexpected error', { agentKind: 'codex', code: 'UNKNOWN' }]]);
  });
});
