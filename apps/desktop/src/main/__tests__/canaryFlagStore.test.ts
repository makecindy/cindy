import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => state.dir },
}));

import { readState } from '../canaryFlagStore';

function writeFlag(content: string): void {
  writeFileSync(path.join(state.dir, 'canary-flag.json'), content);
}

beforeEach(() => {
  state.dir = mkdtempSync(path.join(os.tmpdir(), 'cindy-canary-flag-'));
});

describe('canaryFlagStore.readState', () => {
  it('treats a missing flag file as a definite non-canary state', () => {
    expect(readState()).toBe(false);
  });

  it('reads explicit boolean markers', () => {
    writeFlag(JSON.stringify({ canary: true }));
    expect(readState()).toBe(true);
    writeFlag(JSON.stringify({ canary: false }));
    expect(readState()).toBe(false);
  });

  it.each(['{}', '[]', '{"canary":"true"}', '{"canary":1}', 'null', 'not-json'])(
    'reports an unreadable marker as unknown for %s',
    (content) => {
      writeFlag(content);
      expect(readState()).toBeNull();
    },
  );
});

