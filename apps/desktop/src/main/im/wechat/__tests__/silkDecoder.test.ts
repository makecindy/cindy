import { Buffer } from 'node:buffer';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { __testing } from '../silkDecoder';

describe('SILK decoder input preparation', () => {
  it('copies Buffer-backed input before it can be transferred', () => {
    const source = Buffer.from([1, 2, 3, 4]);
    const copy = __testing.copySilkBytes(source);

    source[0] = 9;

    expect(copy).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(copy.buffer).not.toBe(source.buffer);
  });

  it('prefers an explicit worker path and resolves a local worker script by default', () => {
    const explicitPath = path.join(path.sep, 'custom', 'silk-worker.mjs');
    const explicitUrl = new URL('file:///custom/silk-worker.mjs');

    expect(__testing.resolveSilkWorkerPath(explicitPath)).toBe(explicitPath);
    expect(__testing.resolveSilkWorkerPath(explicitUrl)).toBe(explicitUrl);
    expect(String(__testing.resolveSilkWorkerPath())).toMatch(/silk(?:Worker\.(?:js|ts)|-worker\.mjs)$/);
  });
});
