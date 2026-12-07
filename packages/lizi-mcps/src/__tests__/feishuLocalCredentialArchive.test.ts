import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodeFeishuLocalPort } from '../feishu-local/nodePort.js';

const roots: string[] = [];

function archive(text: string): string {
  return JSON.stringify({ v: 1, files: [{ rel: 'auth.json', data: Buffer.from(text, 'utf8').toString('base64') }] });
}

function authStatusSpawn() {
  return vi.fn((_binary: string, _argv: string[], _options: unknown) => {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn(() => true);
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ identities: { user: {
        available: true, tokenStatus: 'valid', scope: 'sheets:spreadsheet drive:drive', userName: 'Fixture User',
      } } })));
      child.emit('close', 0);
    });
    return child;
  });
}

async function createPort(initial: string | null = null) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-local-archive-'));
  roots.push(root);
  const binary = path.join(root, 'lark-cli');
  await fs.writeFile(binary, '', { mode: 0o755 });
  const homeDir = path.join(root, 'home');
  const configDir = path.join(homeDir, '.config', 'lark-cli');
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, 'auth.json'), 'fixture-terminal-profile');
  let value: string | null = initial;
  const writes: string[] = [];
  const port = createNodeFeishuLocalPort({
    platform: 'linux',
    homeDir,
    profileDir: root,
    deviceId: () => 'device-fixture',
    credentials: {
      read: async () => value,
      write: async (next: string) => { writes.push(next); value = next; },
      bind: () => ({ read: async () => value, write: async (next: string) => { writes.push(next); value = next; }, assertCurrent: () => {} }),
    },
    managedBinaryPath: binary,
    resolveManagedImage: async () => null,
    spawnFn: authStatusSpawn() as never,
  });
  return { port, root, configDir, writes, getValue: () => value };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('Feishu local CLI credential archive', () => {
  it('preserves the existing credential record when a profile subtree is unreadable', async () => {
    const original = archive('fixture-existing-credential');
    const { port, configDir, writes, getValue } = await createPort(original);
    const nested = path.join(configDir, 'nested');
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(path.join(nested, 'second.json'), 'fixture-second-file');
    const originalReadDir = fs.readdir.bind(fs);
    vi.spyOn(fs, 'readdir').mockImplementation(async (target, options) => {
      if (String(target) === nested) {
        const error = Object.assign(new Error('EACCES'), { code: 'EACCES' });
        throw error;
      }
      return originalReadDir(target, options) as never;
    });

    const result = await port.connect({ mode: 'import-terminal' });
    expect(result.ok).toBe(false);
    expect(writes).toEqual([]);
    expect(getValue()).toBe(original);
  });
});
