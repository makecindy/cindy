import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { launchDesktop, createDesktopReadyInitializer } from '../desktopStartupLifecycle';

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
});
