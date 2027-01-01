import './nodeHelperFixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopLease } from '@cindy/device-link';
import type { NativeMediaClient } from '../media/nativeMediaClient.js';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import { RemoteDesktopService, type PlatformDesktopAdapter } from '../remoteDesktopService.js';

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString('base64');

const leaseFor = (id = 'display:1'): RemoteDesktopLease => ({
  lease: 'lease-test-1',
  display: { id, name: 'Primary', width: 1920, height: 1080 },
  controlling: false,
});

function fakeMediaClient(offer: () => Promise<string>): NativeMediaClient {
  return {
    offer: vi.fn(offer),
    stop: vi.fn(async () => {}),
    dispose: vi.fn(),
  } as unknown as NativeMediaClient;
}

describe('Windows lock-screen capture diagnosis', () => {
  let root = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-lock-diag-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeHelper(name: string, body: string): Promise<string> {
    const file = path.join(root, name);
    await fs.writeFile(file, `#!${process.execPath}\n${body}\n`, { encoding: 'utf8', mode: 0o755 });
    return file;
  }

  async function createWindowsAdapter(options: {
    lockState: 'locked' | 'unlocked' | 'unavailable';
    serviceReady?: boolean;
    snapshot?: 'frame' | 'empty';
  }) {
    const inputBinaryPath = await writeHelper(
      `input-${options.lockState}.fixture.cjs`,
      `const args = process.argv.slice(2);
if (args[0] === '--lock-state') { process.stdout.write(${JSON.stringify(options.lockState)} + '\\n'); process.exit(0); }
process.exit(2);`,
    );
    const mediaBinaryPath = await writeHelper(
      `media-${options.snapshot ?? 'frame'}.fixture.cjs`,
      `const args = process.argv.slice(2);
if (args[0] === '--list-displays') {
  process.stdout.write(JSON.stringify([
    { id: 'display:1', name: 'Primary', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, primary: true }
  ]) + '\\n');
  process.exit(0);
}
if (args[0] === '--snapshot') {
  ${options.snapshot === 'empty' ? 'process.exit(1);' : `process.stdout.write(${JSON.stringify(FAKE_JPEG)} + '\\n'); process.exit(0);`}
}
process.exit(2);`,
    );
    const windowsDesktopInstallDir = path.join(root, 'desktop');
    const hostBinaryPath = path.join(
      windowsDesktopInstallDir,
      'resources',
      'tools',
      'remote-desktop',
      'cindy-windows-desktop-host.exe',
    );
    await fs.mkdir(path.dirname(hostBinaryPath), { recursive: true });
    await fs.writeFile(
      hostBinaryPath,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--status') { process.stdout.write(${JSON.stringify(options.serviceReady ? 'ready' : 'missing')} + '\\n'); process.exit(0); }
process.exit(2);
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    return createDefaultPlatformAdapter({
      platform: 'win32',
      env: { ...process.env, CINDY_WINDOWS_HOST_BIN: '' },
      windowsDesktopInstallDir,
      inputBinaryPath,
      mediaBinaryPath,
    });
  }

  function createService(adapter: PlatformDesktopAdapter, offer = async () => 'answer') {
    return new RemoteDesktopService({
      adapter,
      mediaClient: fakeMediaClient(offer),
      getSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
    });
  }

  it('reports DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED for locked Windows offer and frame without the lock-screen service', async () => {
    const adapter = await createWindowsAdapter({ lockState: 'locked', serviceReady: false, snapshot: 'empty' });
    expect(await adapter.canCapture?.()).toBe(false);
    await expect(adapter.resolveVideoSource!(leaseFor())).rejects.toThrow(
      'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
    );
    const service = createService(adapter);
    try {
      const started = (await service.handleRequest('viewer', {
        op: 'start', displayId: 'display:1', control: false,
      })) as { lease: string };
      await expect(
        service.handleRequest('viewer', { op: 'offer', lease: started.lease, sdp: 'v=0\r\n' }),
      ).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      await expect(
        service.handleRequest('viewer', { op: 'frame', lease: started.lease }),
      ).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
    } finally {
      service.dispose();
    }
  });

  it('allows locked Windows capture when the lock-screen service is ready', async () => {
    const adapter = await createWindowsAdapter({ lockState: 'locked', serviceReady: true, snapshot: 'frame' });
    expect(await adapter.lockScreenServiceReady?.()).toBe(true);
    expect(await adapter.canCapture?.()).toBe(true);
    await expect(adapter.resolveVideoSource!(leaseFor())).resolves.toMatchObject({
      kind: 'windows-display',
    });
    const service = createService(adapter);
    try {
      await expect(service.permissions()).resolves.toMatchObject({
        capture: true,
        lockState: 'locked',
        lockScreenServiceReady: true,
      });
      const started = (await service.handleRequest('viewer', {
        op: 'start', displayId: 'display:1', control: false,
      })) as { lease: string };
      await expect(
        service.handleRequest('viewer', { op: 'offer', lease: started.lease, sdp: 'v=0\r\n' }),
      ).resolves.toEqual({ sdp: 'answer' });
      await expect(
        service.handleRequest('viewer', { op: 'frame', lease: started.lease }),
      ).resolves.toEqual({ jpeg: FAKE_JPEG });
    } finally {
      service.dispose();
    }
  });

  it('keeps the generic unlocked result when a Windows snapshot fails', async () => {
    const adapter = await createWindowsAdapter({ lockState: 'unlocked', serviceReady: false, snapshot: 'empty' });
    const service = createService(adapter, async () => {
      throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    });
    try {
      const started = (await service.handleRequest('viewer', {
        op: 'start', displayId: 'display:1', control: false,
      })) as { lease: string };
      await expect(
        service.handleRequest('viewer', { op: 'frame', lease: started.lease }),
      ).resolves.toEqual({ jpeg: null });
      await expect(
        service.handleRequest('viewer', { op: 'offer', lease: started.lease, sdp: 'v=0\r\n' }),
      ).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
    } finally {
      service.dispose();
    }
  });

  it('converts media negotiation failures and empty frames for a locked Windows adapter', async () => {
    const adapter: PlatformDesktopAdapter = {
      platform: 'win32',
      listDisplays: async () => [{ id: 'display:1', name: 'Primary', width: 1920, height: 1080 }],
      canControl: async () => true,
      canCapture: async () => false,
      resolveVideoSource: async () => ({ kind: 'external' }),
      readFrame: async () => null,
      readLockState: async () => 'locked',
      lockScreenServiceReady: async () => false,
    };
    const service = createService(adapter, async () => {
      throw new Error('media negotiation failed');
    });
    try {
      const started = (await service.handleRequest('viewer', {
        op: 'start', displayId: 'display:1', control: false,
      })) as { lease: string };
      await expect(
        service.handleRequest('viewer', { op: 'offer', lease: started.lease, sdp: 'v=0\r\n' }),
      ).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
      await expect(
        service.handleRequest('viewer', { op: 'frame', lease: started.lease }),
      ).rejects.toThrow('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
    } finally {
      service.dispose();
    }
  });
});
