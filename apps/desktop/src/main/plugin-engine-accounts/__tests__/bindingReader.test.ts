import fs from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPluginEngineBindingReader } from '../bindingReader.js';

describe('asynchronous plugin engine account bindings', () => {
  let directory: string;
  let file: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cindy-binding-reader-'));
    file = path.join(directory, 'accounts.json');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  async function replace(bindings: Record<string, { accountId: string }>): Promise<void> {
    await writeFile(file + '.next', JSON.stringify({ bindings }));
    await rename(file + '.next', file);
  }

  it('reuses an unchanged binding and sees atomic replacements without synchronous filesystem calls', async () => {
    const read = createPluginEngineBindingReader(8 * 1024 * 1024, 20_000, 32, vi.fn());
    const lookup = () => read(file, 'owner:1', 'agy:agy|task:active', () => true);
    const stat = vi.spyOn(fs, 'statSync');
    const load = vi.spyOn(fs, 'readFileSync');
    const current = { accountId: 'default' };
    await replace({ 'agy:agy|task:active': current });
    expect(await Promise.all([lookup(), lookup()])).toEqual([{ ...current, suffixes: [] }, { ...current, suffixes: [] }]);
    expect(await lookup()).toEqual({ ...current, suffixes: [] });

    const next = { accountId: 'replacement' };
    await replace({ 'agy:agy|task:active': next });
    expect(await lookup()).toEqual({ ...next, suffixes: [] });
    expect(stat.mock.calls.some(([p]) => p === file)).toBe(false);
    expect(load.mock.calls.some(([p]) => p === file)).toBe(false);
  });

  it('retains the file binding limit and rejects results after an owner switch', async () => {
    const read = createPluginEngineBindingReader(4096, 1, 32, vi.fn());
    await replace({ 'agy:agy|task:older': { accountId: 'old' }, 'agy:agy|task:recent': { accountId: 'new' } });
    expect(await read(file, 'owner:1', 'agy:agy|task:older', () => true)).toBeNull();
    let current = true;
    const pending = read(file, 'owner:1', 'agy:agy|task:recent', () => current);
    current = false;
    expect(await pending).toBeNull();
    expect(await read(file, 'owner:2', 'agy:agy|task:recent', () => true)).toEqual({ accountId: 'new', suffixes: [] });
  });

  it('reports malformed binding files with a bounded diagnostic and retries the repaired file', async () => {
    const warn = vi.fn();
    const read = createPluginEngineBindingReader(4096, 100, 32, warn);
    const lookup = () => read(file, 'owner:1', 'agy:agy|task:active', () => true);
    expect(await lookup()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    await writeFile(file, '{broken');
    expect(await lookup()).toBeNull();
    expect(await lookup()).toBeNull();
    expect(warn.mock.calls).toEqual([['projection']]);
    await writeFile(file, JSON.stringify({
      bindings: { 'agy:agy|task:active': { accountId: 'default' } },
      engines: { 'agy:agy': { accounts: [], providers: { '01ffffff': {}, invalid: {} } } },
    }));
    expect(await lookup()).toEqual({ accountId: 'default', suffixes: ['01ffffff'] });
  });

});
