import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { AdmissionError, isHostProfileAdopted, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { launchDesktop, createDesktopReadyInitializer } from '../desktopStartupLifecycle';
import { attachAdoptedDesktop, authenticatedClientSingleton, cutoverProof, cutoverScope, cutoverSocket } from '../host-cutover-launch';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-used-here' },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  },
}));

vi.mock('../device-link/index', () => ({ remoteInvoke: vi.fn() }));
vi.mock('../device-link/filePeer', () => ({ tryPeerFile: vi.fn(async () => null) }));
vi.mock('../device-link/mediaTransfer.desktop', () => ({
  downloadToBuffer: vi.fn(),
  openMediaStream: vi.fn(),
  removeRemote: vi.fn(),
}));

const { imageSchemePrivilege } = await import('../imageProtocol');
const { videoSchemePrivilege } = await import('../videoProtocol');
const { localFileSchemePrivilege } = await import('../localFileProtocol');
const { audioFileSchemePrivilege } = await import('../audioFileProtocol');
const { modelSchemePrivilege } = await import('../modelProtocol');
const { remoteMediaSchemePrivilege } = await import(
  '../device-link/remoteMediaProtocol'
);
const { cindyMediaSchemePrivilege } = await import(
  '../cindy-media/cindyMediaProtocol'
);

const ALL = [
  { entry: imageSchemePrivilege, scheme: 'xdt-image' },
  { entry: videoSchemePrivilege, scheme: 'xdt-video' },
  { entry: localFileSchemePrivilege, scheme: 'xdt-file' },
  { entry: audioFileSchemePrivilege, scheme: 'xdt-audio' },
  { entry: modelSchemePrivilege, scheme: 'xdt-model' },
  { entry: remoteMediaSchemePrivilege, scheme: 'cindy-remote-media' },
  { entry: cindyMediaSchemePrivilege, scheme: 'cindy-media' },
];

describe('scheme privilege constants', () => {
  it.each(ALL)('$scheme keeps the full privilege set', ({ entry, scheme }) => {
    expect(entry.scheme).toBe(scheme);
    expect(entry.privileges).toEqual({
      standard: true,
      secure: true,
      supportFetchAPI: true,
      bypassCSP: false,
      stream: false,
      corsEnabled: false,
    });
  });
});

describe('registerSchemesAsPrivileged is called exactly once (static scan)', () => {
  const MAIN_DIR = path.resolve(__dirname, '..');

  function collectTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      if (name === '__tests__' || name === 'node_modules') continue;
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) {
        out.push(...collectTsFiles(p));
      } else if (name.endsWith('.ts')) {
        out.push(p);
      }
    }
    return out;
  }

  const CALL = 'protocol.registerSchemesAsPrivileged(';

  it('only the early startup entry registers schemes', () => {
    const callSites: string[] = [];
    for (const file of collectTsFiles(MAIN_DIR)) {
      const src = readFileSync(file, 'utf8');
      let idx = src.indexOf(CALL);
      while (idx !== -1) {
        callSites.push(file);
        idx = src.indexOf(CALL, idx + 1);
      }
    }

    expect(callSites).toHaveLength(1);
    expect(path.basename(callSites[0])).toBe('desktopStartupLifecycle.ts');
  });
});

describe('desktop startup during profile attachment', () => {
  it.each([
    { readyFirst: true, authenticated: true, locked: true, count: 1 },
    { readyFirst: false, authenticated: true, locked: true, count: 1 },
    { readyFirst: true, authenticated: false, locked: true, count: 0 },
    { readyFirst: true, authenticated: true, locked: false, count: 0 },
  ])('readyFirst=$readyFirst authenticated=$authenticated locked=$locked', async ({ readyFirst, authenticated, locked, count }) => {
    const handshake = Promise.withResolvers<void>();
    const lockChecked = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let isReady = false;
    const app = Object.assign(new EventEmitter(), { whenReady: () => ready.promise, isReady: () => isReady });
    const fireReady = () => { isReady = true; ready.resolve(); app.emit('ready'); };
    const initialize = vi.fn(async () => {});
    const registerSchemesAsPrivileged = vi.fn();
    const startup = launchDesktop({ registerSchemesAsPrivileged }, async () => {
      expect(isReady).toBe(false);
      expect(registerSchemesAsPrivileged).toHaveBeenCalledTimes(1);
      const schemes = registerSchemesAsPrivileged.mock.calls[0][0];
      expect(schemes).toHaveLength(10);
      for (const { entry } of ALL) expect(schemes).toContainEqual(entry);
      expect(schemes).toContainEqual({ scheme: 'cindy-mcp-app', privileges: {
        standard: true, secure: true, supportFetchAPI: true, corsEnabled: true,
      } });
      await handshake.promise;
      if (!authenticated) throw new Error('attachment denied');
      const bootstrap = createDesktopReadyInitializer(app, () => locked, initialize);
      const initialized = bootstrap();
      expect(bootstrap()).toBe(initialized);
      lockChecked.resolve();
      await initialized;
    });
    if (readyFirst) fireReady();
    expect(initialize).not.toHaveBeenCalled();
    handshake.resolve();
    if (!readyFirst) {
      await lockChecked.promise;
      expect(initialize).not.toHaveBeenCalled();
      fireReady();
    }
    if (authenticated) await startup;
    else await expect(startup).rejects.toThrow('attachment denied');
    expect(initialize).toHaveBeenCalledTimes(count);
  });

  it('routes unreadable and post-handshake vanished profiles to the handover dialog with zero initialization', async () => {
    const showErrorBox = vi.fn();
    const exit = vi.fn();
    const initialize = vi.fn(async () => {});
    const ready = Promise.resolve();
    const fakeApp = { whenReady: () => ready };
    const runStartupGate = async (profile: string, env: NodeJS.ProcessEnv, afterHandshake?: () => void) => {
      let failed = false;
      await launchDesktop({ registerSchemesAsPrivileged: vi.fn() }, async () => {
        if (isHostProfileAdopted(profile)) {
          try {
            await attachAdoptedDesktop(profile, env);
          } catch (error) {
            if (!(error instanceof AdmissionError)) throw error;
            showErrorBox('Cindy', error.code);
            exit(1);
            failed = true;
            return;
          }
        }
        afterHandshake?.();
        try {
          authenticatedClientSingleton(profile, env);
        } catch (error) {
          if (!(error instanceof AdmissionError)) throw error;
          showErrorBox('Cindy', error.code);
          exit(1);
          failed = true;
          return;
        }
        const bootstrap = createDesktopReadyInitializer(fakeApp, () => !failed, initialize);
        await bootstrap();
      });
    };

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const locked = realpathSync(mkdtempSync(path.join(tmpdir(), 'desktop-cutover-eacces-')));
      try {
        chmodSync(locked, 0o000);
        await runStartupGate(locked, {});
        expect(showErrorBox).toHaveBeenLastCalledWith('Cindy', 'HANDOVER_UNVERIFIED');
        expect(exit).toHaveBeenLastCalledWith(1);
        expect(initialize).toHaveBeenCalledTimes(0);
      } finally {
        try { chmodSync(locked, 0o700); } catch {}
        rmSync(locked, { recursive: true, force: true });
      }
    }

    const profile = realpathSync(mkdtempSync(path.join(tmpdir(), 'desktop-cutover-vanish-')));
    const token = randomUUID();
    const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:4321', pid: process.pid };
    writeFileSync(path.join(profile, 'host-api-token'), token, { mode: 0o600 });
    writeFileSync(path.join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
    writeFileSync(path.join(profile, WRITER_ADMISSION_MARKER_FILE), JSON.stringify({ version: 1, profile }));
    const scope = cutoverScope(profile);
    const socket = cutoverSocket(scope, endpoint.instanceId);
    const server = createServer((req, res) => {
      const nonce = String(req.headers['x-cindy-challenge'] ?? '');
      res.writeHead(204, { 'x-cindy-proof': cutoverProof(token, 'host', scope, endpoint, nonce) }).end();
    });
    server.listen(socket);
    await once(server, 'listening');
    const callsBefore = showErrorBox.mock.calls.length;
    try {
      await runStartupGate(profile, {}, () => {
        rmSync(profile, { recursive: true, force: true });
      });
    } finally {
      server.close();
      server.closeAllConnections();
      rmSync(profile, { recursive: true, force: true });
    }
    expect(showErrorBox).toHaveBeenCalledTimes(callsBefore + 1);
    expect(showErrorBox).toHaveBeenLastCalledWith('Cindy', 'HANDOVER_UNVERIFIED');
    expect(exit).toHaveBeenLastCalledWith(1);
    expect(initialize).toHaveBeenCalledTimes(0);
  });
});
