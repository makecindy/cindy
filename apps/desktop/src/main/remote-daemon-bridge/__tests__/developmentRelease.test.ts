import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { developmentReleaseCandidates } from '../developmentRelease.js';

describe('development daemon release discovery', () => {
  let base: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dev-daemon-'));
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it('isolates the Mac architecture and bundle, including the global bundle used by dev builds', async () => {
    const intel = path.join(base, 'darwin-x64', 'com.xd.cindy.remote-daemon', '2.0.0');
    const arm = path.join(base, 'darwin-arm64', 'com.xd.cindy.remote-daemon', '3.0.0');
    const cn = path.join(base, 'darwin-x64', 'com.xd.cindycn.remote-daemon', '4.0.0');
    for (const dir of [intel, arm, cn]) await fs.mkdir(dir, { recursive: true });
    const target = { platform: 'darwin', arch: 'x64' };
    expect(await developmentReleaseCandidates(base, target, 'global')).toEqual([intel]);
    expect(await developmentReleaseCandidates(base, target, 'dev')).toEqual([intel]);
    expect(await developmentReleaseCandidates(base, target, 'cn')).toEqual([cn]);
    expect(await developmentReleaseCandidates(base, { ...target, arch: 'arm64' }, 'global')).toEqual([arm]);
  });

  it('keeps flat releases, preferring the scoped directory for the same version', async () => {
    const target = { platform: 'darwin', arch: 'arm64' };
    const flat = path.join(base, '1.0.10');
    const scoped = path.join(base, 'darwin-arm64', 'com.xd.cindy.remote-daemon', '1.0.10');
    const older = path.join(base, '1.0.9');
    await fs.mkdir(flat);
    expect(await developmentReleaseCandidates(base, target, 'global')).toEqual([flat]);
    await fs.mkdir(older);
    await fs.mkdir(scoped, { recursive: true });
    expect(await developmentReleaseCandidates(base, target, 'global')).toEqual([scoped, flat, older]);
    expect(await developmentReleaseCandidates(base, { platform: 'linux', arch: 'arm64' }, 'global')).toEqual([flat, older]);
  });
});
