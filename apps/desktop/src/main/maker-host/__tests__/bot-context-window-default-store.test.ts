import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-buddy-context-window-default-'));
const FILE = path.join(tempRoot, 'buddy-context-window-default.json');

vi.mock('../../ownerContext.js', () => ({
  ownerScopedPath: (...parts: string[]) => path.join(tempRoot, ...parts),
}));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

import {
  readBuddyContextWindowDefault,
  writeBuddyContextWindowDefault,
} from '../bot-context-window-default-store';

describe('buddy context window default store', () => {
  beforeEach(() => {
    fs.rmSync(FILE, { force: true });
  });

  it('starts at follow-model-default and round-trips a written value', async () => {
    expect(readBuddyContextWindowDefault()).toBeNull();
    expect(await writeBuddyContextWindowDefault(500_000)).toBe(500_000);
    expect(readBuddyContextWindowDefault()).toBe(500_000);
    expect(JSON.parse(fs.readFileSync(FILE, 'utf-8'))).toEqual({ contextWindowBudget: 500_000 });
  });

  it('clears back to follow-model-default instead of snapshotting the window', async () => {
    await writeBuddyContextWindowDefault(500_000);
    expect(await writeBuddyContextWindowDefault(null)).toBeNull();
    expect(readBuddyContextWindowDefault()).toBeNull();
    expect(fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf-8')) : {}).toEqual({});
  });

  it('follows a hand-edited file and ignores unusable values', async () => {
    fs.writeFileSync(FILE, JSON.stringify({ contextWindowBudget: 262_144 }), 'utf-8');
    expect(readBuddyContextWindowDefault()).toBe(262_144);
    fs.writeFileSync(FILE, JSON.stringify({ contextWindowBudget: 999 }), 'utf-8');
    expect(readBuddyContextWindowDefault()).toBeNull();
    fs.writeFileSync(FILE, '{ not json', 'utf-8');
    expect(readBuddyContextWindowDefault()).toBeNull();
  });
});
