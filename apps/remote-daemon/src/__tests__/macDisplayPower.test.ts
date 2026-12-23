import './nodeHelperFixtures.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import { RemoteDesktopService, type PlatformDesktopAdapter } from '../remoteDesktopService.js';

const run = promisify(execFile);

describe('macOS remote-daemon display enumeration and power lifecycle', () => {
  it.runIf(process.platform === 'darwin')(
    'filters mirrored/invalid online displays, orders main first, wakes sleeping displays with bounded wait, and releases assertions idempotently',
    async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-h264-display-power-'));
      try {
        const source = fileURLToPath(
          new URL('../../native-macos/H264DisplayPower.test.m', import.meta.url),
        );
        const binary = path.join(directory, 'display-power-test');
        await run('xcrun', [
          'clang',
          '-fobjc-arc',
          '-fblocks',
          '-framework',
          'Foundation',
          '-framework',
          'CoreGraphics',
          '-framework',
          'IOKit',
          source,
          '-o',
          binary,
        ]);
        const { stderr } = await run(binary, [], { cwd: directory });
        expect(stderr).toBe('');
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('acquires display-awake guard only for active authenticated sessions and releases it when the last lease ends or on dispose', async () => {
    const awakeTransitions: boolean[] = [];
    const adapter: PlatformDesktopAdapter = {
      platform: 'darwin',
      listDisplays: async () => [
        { id: '1', name: 'Display 1', width: 1920, height: 1080 },
        { id: '2', name: 'Display 2', width: 2560, height: 1440 },
      ],
      canControl: async () => true,
      setDisplayAwake: (awake) => {
        awakeTransitions.push(awake);
      },
    };
    const service = new RemoteDesktopService({
      adapter,
      getSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: ['revoked-viewer'],
      }),
    });

    try {
      await service.handleRequest('viewer', { op: 'capabilities' });
      expect(awakeTransitions).toEqual([]);

      await expect(
        service.handleRequest('revoked-viewer', { op: 'start', displayId: '1' }),
      ).rejects.toThrow();
      expect(awakeTransitions).toEqual([]);

      const lease1 = (await service.handleRequest('viewer', {
        op: 'start',
        displayId: '1',
      })) as { lease: string };
      expect(awakeTransitions).toEqual([true]);

      const lease2 = (await service.handleRequest('viewer', {
        op: 'start',
        displayId: '2',
        multiDisplay: true,
      })) as { lease: string };
      expect(awakeTransitions).toEqual([true]);

      await service.handleRequest('viewer', { op: 'stop', lease: lease1.lease });
      expect(awakeTransitions).toEqual([true]);

      await service.handleRequest('viewer', { op: 'stop', lease: lease2.lease });
      expect(awakeTransitions).toEqual([true, false]);

      await service.handleRequest('viewer', { op: 'start', displayId: '1' });
      expect(awakeTransitions).toEqual([true, false, true]);
    } finally {
      service.dispose();
    }
    expect(awakeTransitions).toEqual([true, false, true, false]);
  });

  it('spawns and deterministically stops the macOS --keep-awake helper without affecting non-darwin platforms', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-keep-awake-adapter-'));
    try {
      const eventLog = path.join(tmpDir, 'events.log');
      const helper = path.join(tmpDir, 'mock-h264-capture.fixture.cjs');
      await fs.writeFile(
        helper,
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--list-displays') {
  process.stdout.write(JSON.stringify([{ id: '64', name: 'Display 1', x: 0, y: 0, width: 1920, height: 1080 }]));
  process.exit(0);
}
if (args[0] === '--keep-awake') {
  fs.appendFileSync(${JSON.stringify(eventLog)}, 'start:' + String(process.pid) + '\\n');
  let finished = false;
  const finish = (reason) => {
    if (finished) return;
    finished = true;
    fs.appendFileSync(${JSON.stringify(eventLog)}, 'stop:' + reason + '\\n');
    process.exit(0);
  };
  process.stdin.resume();
  process.stdin.on('end', () => finish('eof'));
  process.on('SIGTERM', () => finish('sigterm'));
  return;
}
process.exit(2);
`,
        { encoding: 'utf8', mode: 0o755 },
      );

      const darwinAdapter = createDefaultPlatformAdapter({
        platform: 'darwin',
        macCaptureBinaryPath: helper,
      });
      const linuxAdapter = createDefaultPlatformAdapter({ platform: 'linux' });
      const winAdapter = createDefaultPlatformAdapter({ platform: 'win32' });
      expect(typeof darwinAdapter.setDisplayAwake).toBe('function');
      expect(linuxAdapter.setDisplayAwake).toBeUndefined();
      expect(winAdapter.setDisplayAwake).toBeUndefined();

      expect(await darwinAdapter.listDisplays()).toEqual([
        { id: '64', name: 'Display 1', width: 1920, height: 1080 },
      ]);
      await expect(fs.access(eventLog)).rejects.toThrow();

      darwinAdapter.setDisplayAwake!(true);
      darwinAdapter.setDisplayAwake!(true);
      let childPid = 0;
      await vi.waitFor(async () => {
        const lines = (await fs.readFile(eventLog, 'utf8')).trim().split('\n');
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^start:\d+$/);
        childPid = Number(lines[0].slice('start:'.length));
      });

      darwinAdapter.setDisplayAwake!(false);
      await vi.waitFor(async () => {
        if (process.platform !== 'win32') {
          const lines = (await fs.readFile(eventLog, 'utf8')).trim().split('\n');
          expect(lines).toHaveLength(2);
          expect(lines[1]).toMatch(/^stop:(eof|sigterm)$/);
        }
        expect(() => process.kill(childPid, 0)).toThrow();
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
