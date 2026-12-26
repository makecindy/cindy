import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscordFinalTextOutbox } from '../../../../../../../packages/lizi-im/src/discord/finalTextOutbox';
import { createDiscordFinalTextStorage } from '../finalTextStorageCore';

describe('Discord final text storage', () => {
  let root: string;

  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-discord-final-text-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const createStorage = () => createDiscordFinalTextStorage({
    root, connectionKey: 'personal', secretPrefix: '', assertCurrent() {},
    secretRevision: () => 'revision', authorizationStamp: () => 'grant',
  });
  const createOutbox = () => new DiscordFinalTextOutbox({
    storage: createStorage, identity: () => 'bot:owner', ready: () => true, warn: vi.fn(),
    prepare: async () => ({ assertCurrent() {}, send: async () => 'sent' }),
  });
  const copies = () => fs.readdirSync(root).filter(name => name.includes('.corrupt-'));

  it('keeps the exact corrupt bytes beside a working ledger across restart', async () => {
    const file = createStorage().key;
    const corrupt = Buffer.from([0x7b, 0xff, 0x00, 0x80]);
    fs.writeFileSync(file, corrupt);
    const first = createOutbox();
    try {
      expect(first.hasCompleted('first', 'g/10/20')).toBe(false);
      expect(await first.complete('first', 'g/10/20', 'answer')).toBe('delivered');
    } finally { first.stop(); }
    const restarted = createOutbox();
    try {
      expect(restarted.hasCompleted('first', 'g/10/20')).toBe(true);
      expect(await restarted.complete('second', 'g/10/20', 'answer')).toBe('delivered');
    } finally { restarted.stop(); }
    const saved = copies();
    expect(saved).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, saved[0]!))).toEqual(corrupt);
  });

  it.each(['EACCES', 'EIO'])('leaves the ledger in place when reading it fails with %s', code => {
    const file = createStorage().key;
    fs.writeFileSync(file, '{broken');
    const readFile = fs.readFileSync;
    const failure = vi.spyOn(fs, 'readFileSync').mockImplementation(((target, options) => {
      if (target === file) throw Object.assign(new Error('synthetic read failure'), { code });
      return readFile(target, options);
    }) as typeof fs.readFileSync);
    const outbox = createOutbox();
    try {
      expect(() => outbox.hasCompleted('first', 'g/10/20')).toThrow(expect.objectContaining({ code }));
    } finally {
      outbox.stop();
      failure.mockRestore();
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
    expect(copies()).toEqual([]);
  });
});
