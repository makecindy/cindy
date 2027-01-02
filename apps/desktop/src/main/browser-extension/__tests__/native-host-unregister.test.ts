import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const warnings = vi.hoisted(() => [] as unknown[][]);
vi.mock('../../logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warnings.push(args),
    error: vi.fn(),
  }),
}));

import { createNativeBinding } from '../native-binding';

const HOST = 'com.example.unregister';
const EXT = 'a'.repeat(32);
const KEYS = [
  'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + HOST,
  'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\' + HOST,
  'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\' + HOST,
];
const dirs: string[] = [];

afterEach(async () => {
  warnings.length = 0;
  await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-native-unregister-'));
  dirs.push(dir);
  const binaryDir = path.join(dir, 'pkg', 'native-host', 'bin');
  await fs.mkdir(path.join(binaryDir, 'win32-x64'), { recursive: true });
  await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
  const root = path.join(dir, 'native');
  const registrationFile = path.join(root, HOST + '.json');
  const registry = new Map<string, string | null>(KEYS.map(key => [key, null]));
  const calls: string[][] = [];
  let readFailure: 'throw' | 'invalid' | 'fallback' | null = null;
  type PowerShellFailure = 'command' | 'timeout' | 'malformed' | 'invalid-shape' | 'incomplete' | null;
  let powerShellFailure: PowerShellFailure = null;

  const run = vi.fn(async (_file: string, args: string[]) => {
    calls.push(args);
    if (_file.endsWith('powershell.exe')) {
      if (powerShellFailure === 'command') throw new Error('command failed');
      if (powerShellFailure === 'timeout') throw Object.assign(new Error('deadline'), { killed: true });
      if (powerShellFailure === 'malformed') return { stdout: 'not json' };
      if (powerShellFailure === 'invalid-shape') return { stdout: JSON.stringify({ marker: 'unexpected-shape' }) };
      if (powerShellFailure === 'incomplete') return { stdout: JSON.stringify([{ value: 'incomplete-shape-marker' }]) };
      return { stdout: JSON.stringify(KEYS.map(key => ({ value: registry.get(key) }))) };
    }
    if (args[0] === 'ADD') {
      const valueIndex = args.indexOf('/d');
      registry.set(args[1] ?? '', valueIndex >= 0 ? args[valueIndex + 1] ?? null : null);
      return {};
    }
    if (args[0] === 'DELETE') {
      if (args[2] === '/ve') registry.set(args[1] ?? '', null);
      else registry.delete(args[1] ?? '');
      return {};
    }
    return {};
  });

  const binding = createNativeBinding({
    hostName: HOST,
    binaryDir,
    root,
    platform: 'win32',
    arch: 'x64',
    env: { SystemRoot: 'C:\\Windows' },
    run,
    loadWindowsManifestReader: async () => readFailure === 'fallback' ? undefined : key => {
      if (readFailure === 'throw') throw new Error('registry read failed');
      if (readFailure === 'invalid') return undefined as unknown as string | null;
      return registry.get(key) ?? null;
    },
  });

  return {
    dir,
    root,
    registrationFile,
    registry,
    calls,
    run,
    binding,
    failRead(mode: 'throw' | 'invalid' | 'fallback') {
      readFailure = mode;
    },
    failPowerShell(mode: Exclude<PowerShellFailure, null>) {
      powerShellFailure = mode;
    },
  };
}

function deleteCalls(calls: string[][]): string[][] {
  return calls.filter(args => args[0] === 'DELETE');
}

function warningText(): string {
  return warnings.flat().map(String).join(' ');
}

function warningMeta(): Record<string, unknown> | undefined {
  return warnings[0]?.find((arg): arg is Record<string, unknown> =>
    typeof arg === 'object' && arg !== null) as Record<string, unknown> | undefined;
}

describe('native-binding · Windows unregister ownership', () => {
  it('keeps registry entries owned by another program and only deletes our own', async () => {
    const h = await fixture();
    expect(await h.binding.install(19001, [EXT])).toEqual({ ok: true });
    const foreignManifest = path.join(h.dir, 'other', 'manifest.json');
    h.registry.set(KEYS[0], foreignManifest);
    h.registry.set(KEYS[1], null);
    h.calls.length = 0;

    await h.binding.close();

    expect(h.registry.get(KEYS[0])).toBe(foreignManifest);
    expect(h.registry.get(KEYS[1])).toBeNull();
    expect(h.registry.has(KEYS[2])).toBe(false);
    expect(deleteCalls(h.calls).map(args => args[1])).toEqual([KEYS[2]]);
    expect(warnings).toHaveLength(1);
    const text = warningText();
    expect(text).not.toContain(h.root);
    expect(text).not.toContain(h.registrationFile);
    expect(text).not.toContain('HKCU\\');
    expect(text).not.toContain(KEYS[0]);
    await expect(fs.access(h.registrationFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['throw', 'invalid'] as const)(
    'keeps registry entries and manifest when the current registry values cannot be read (%s)',
    async (mode) => {
      const h = await fixture();
      expect(await h.binding.install(19002, [EXT])).toEqual({ ok: true });
      h.calls.length = 0;
      h.failRead(mode);

      await h.binding.close();

      for (const key of KEYS) expect(h.registry.get(key)).toBe(h.registrationFile);
      expect(deleteCalls(h.calls)).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warningMeta()).toEqual({
        stage: 'registry-read',
        code: mode === 'throw' ? 'REGISTRY_READ_FAILED' : 'REGISTRY_READ_INVALID',
      });
      const text = warningText();
      expect(text).not.toContain(h.root);
      expect(text).not.toContain(h.registrationFile);
      expect(text).not.toContain('HKCU\\');
      expect(text).not.toContain('registry read failed');
      await expect(fs.access(h.registrationFile)).resolves.toBeUndefined();
    },
  );

  it('keeps all entries and the manifest when PowerShell returns an empty registry value', async () => {
    const h = await fixture();
    expect(await h.binding.install(19006, [EXT])).toEqual({ ok: true });
    h.failRead('fallback');
    h.registry.set(KEYS[1], '');
    h.calls.length = 0;

    await h.binding.close();

    expect(h.calls[0]).toContain('-EncodedCommand');
    expect(deleteCalls(h.calls)).toEqual([]);
    expect(KEYS.map(key => h.registry.get(key))).toEqual([h.registrationFile, '', h.registrationFile]);
    await expect(fs.access(h.registrationFile)).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warningMeta()).toEqual({ stage: 'registry-read', code: 'REGISTRY_READ_EMPTY' });
    expect(warningText()).not.toContain(h.root);
    expect(warningText()).not.toContain('HKCU\\');
  });

  it.each([
    ['command failure', 'command', 'REGISTRY_READ_FAILED', 'command failed'],
    ['timeout', 'timeout', 'REGISTRY_READ_TIMEOUT', 'deadline'],
    ['unparsable output', 'malformed', 'REGISTRY_READ_PARSE_FAILED', 'not json'],
    ['invalid output shape', 'invalid-shape', 'REGISTRY_READ_INVALID', 'unexpected-shape'],
    ['incomplete output', 'incomplete', 'REGISTRY_READ_INCOMPLETE', 'incomplete-shape-marker'],
  ] as const)(
    'keeps entries and records a controlled diagnostic when the registry read fails (%s)',
    async (_label, failure, code, raw) => {
      const h = await fixture();
      expect(await h.binding.install(19007, [EXT])).toEqual({ ok: true });
      h.failRead('fallback');
      h.failPowerShell(failure);
      h.calls.length = 0;

      await h.binding.close();

      for (const key of KEYS) expect(h.registry.get(key)).toBe(h.registrationFile);
      expect(deleteCalls(h.calls)).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warningMeta()).toEqual({ stage: 'registry-read', code });
      const text = warningText();
      expect(text).not.toContain(h.root);
      expect(text).not.toContain(h.registrationFile);
      expect(text).not.toContain('HKCU\\');
      expect(text).not.toContain(raw);
      await expect(fs.access(h.registrationFile)).resolves.toBeUndefined();
    },
  );

  it('treats the same manifest path in another case or slash style as its own and can install again', async () => {
    const h = await fixture();
    expect(await h.binding.install(19004, [EXT])).toEqual({ ok: true });
    h.registry.set(KEYS[0], h.registrationFile.toUpperCase());
    h.registry.set(KEYS[1], h.registrationFile.replaceAll('\\', '/'));
    h.calls.length = 0;

    await h.binding.close();

    expect(deleteCalls(h.calls).map(args => args[1])).toEqual(KEYS);
    expect(warnings).toEqual([]);
    await expect(fs.access(h.registrationFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await h.binding.install(19004, [EXT])).toEqual({ ok: true });
  });

  it('keeps the manifest when one of our entries cannot be deleted', async () => {
    const h = await fixture();
    expect(await h.binding.install(19005, [EXT])).toEqual({ ok: true });
    h.run.mockRejectedValueOnce(new Error('access denied'));

    await h.binding.close();

    expect(h.registry.get(KEYS[0])).toBe(h.registrationFile);
    expect(h.registry.has(KEYS[1])).toBe(false);
    expect(h.registry.has(KEYS[2])).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warningMeta()).toEqual({ stage: 'registry-delete', code: 'REGISTRY_DELETE_FAILED' });
    expect(warningText()).not.toContain('access denied');
    expect(warningText()).not.toContain('HKCU\\');
    await expect(fs.access(h.registrationFile)).resolves.toBeUndefined();
    expect(await h.binding.install(19005, [EXT])).toEqual({ ok: true });
  });

  it('deletes all three entries and the manifest when every entry points to our manifest', async () => {
    const h = await fixture();
    expect(await h.binding.install(19003, [EXT])).toEqual({ ok: true });
    h.calls.length = 0;

    await h.binding.close();

    for (const key of KEYS) expect(h.registry.has(key)).toBe(false);
    expect(deleteCalls(h.calls).map(args => args[1])).toEqual(KEYS);
    expect(warnings).toEqual([]);
    await expect(fs.access(h.registrationFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
