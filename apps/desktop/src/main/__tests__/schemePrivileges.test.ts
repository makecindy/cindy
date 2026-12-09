import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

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

  it('single call site lives in bootstrap-electron.ts with all six schemes', () => {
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
    expect(path.basename(callSites[0])).toBe('bootstrap-electron.ts');

    const bootstrapSrc = readFileSync(callSites[0], 'utf8');
    const callStart = bootstrapSrc.indexOf(CALL);
    const callBlock = bootstrapSrc.slice(callStart, callStart + 400);
    for (const name of [
      'imageSchemePrivilege',
      'videoSchemePrivilege',
      'localFileSchemePrivilege',
      'audioFileSchemePrivilege',
      'modelSchemePrivilege',
      'remoteMediaSchemePrivilege',
      'cindyMediaSchemePrivilege',
    ]) {
      expect(callBlock).toContain(name);
    }
  });
});
