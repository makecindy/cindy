import { afterEach, describe, expect, it, vi } from 'vitest';
import { installRemoteAgent, type ExecOpts, type RemoteHost } from '@cindy/maker-remote-ssh';
import { NPM_RENAME_CONFLICT } from '../../../../../../packages/maker-remote-ssh/src/bootstrap/bootstrap-script.js';
import { clearCcManagerInstallCache, ensureCcManagerInstalledOrInstall } from '../cc-manager-install.js';

vi.mock('electron', () => ({ app: {}, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
}) }));
vi.mock('../agent-proxy.js', () => ({ getInstallerProxySetup: () => undefined }));
vi.mock('@cindy/maker-cc-manager', () => ({ CC_MGR_BUNDLE_VERSION: 'fixture' }));
vi.mock('@cindy/maker-cc-manager/protocol', () => ({ PROTOCOL_VERSION: 1 }));

function remote(id: string) {
  const state = { installs: 0, ready: false, repair: false, nodeVersion: '22.13.0' };
  const host = {
    id, getStatus: () => 'ready',
    async exec(_command: string, opts: ExecOpts) {
      const installation = 'INSTALL_DIR /fixture\nNODE_CACHED ' + state.nodeVersion;
      let stdout: string;
      let exitCode = 0;
      if (opts.label === 'cc-manager-probe') {
        stdout = 'NODE_READY ' + state.nodeVersion + '\nMGR_READY {"managerVersion":"fixture","protocolVersion":1}';
      } else if (opts.label === 'cc-mgr-shim-check') {
        stdout = 'OK';
      } else if (opts.input?.includes('NPM_BIN=')) {
        state.installs++;
        state.ready = state.repair;
        exitCode = state.ready ? 0 : 4;
        stdout = installation + (state.ready ? '\nREADY managed' :
          '\nERROR npm install failed (exit 217): ' + NPM_RENAME_CONFLICT);
      } else {
        stdout = installation + (state.ready ? '\nREADY managed' : '\nNOT_INSTALLED');
      }
      return { stdout, stderr: '', exitCode, signal: null };
    },
  } as unknown as RemoteHost;
  return { state, host, start: () => ensureCcManagerInstalledOrInstall({ host }) };
}

afterEach(() => {
  clearCcManagerInstallCache();
  vi.restoreAllMocks();
});

describe('SSH Claude Code session preflight', () => {
  const failure = { code: 'SSH_INSTALL_FAILED', message: expect.stringContaining('exit 217): ENOTEMPTY (rename)') };

  it('shares concurrent failures, backs off per host and retries after expiry or a runtime change', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const a = remote('host-a');
    const b = remote('host-b');
    await Promise.all([a.start(), a.start()].map(request => expect(request).rejects.toMatchObject(failure)));
    await expect(a.start()).rejects.toMatchObject(failure);
    await expect(b.start()).rejects.toMatchObject(failure);
    expect([a.state.installs, b.state.installs]).toEqual([1, 1]);
    now.mockReturnValue(61_000);
    await expect(a.start()).rejects.toMatchObject(failure);
    expect(a.state.installs).toBe(2);
    a.state.nodeVersion = '22.15.0';
    await expect(a.start()).rejects.toMatchObject(failure);
    expect(a.state.installs).toBe(3);
  });

  it('allows explicit installation and recognizes the repaired runtime on the next start', async () => {
    const a = remote('repaired');
    await expect(a.start()).rejects.toMatchObject(failure);
    a.state.repair = true;
    expect((await installRemoteAgent(a.host, 'claude-code')).ready).toBe(true);
    await expect(a.start()).resolves.toBeUndefined();
    expect(a.state.installs).toBe(2);
  });
});
