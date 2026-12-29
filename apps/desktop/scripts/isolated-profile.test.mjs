import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIsolatedProfile } from './isolated-profile.mjs';

let root;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-isolated-profile-test-'));
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('createIsolatedProfile', () => {
  it('refuses an existing profile without changing its sentinel', async () => {
    const profile = path.join(root, 'existing-profile');
    const sentinel = path.join(profile, 'sentinel.txt');
    fs.mkdirSync(profile);
    fs.writeFileSync(sentinel, 'keep');

    await expect(createIsolatedProfile(profile)).rejects.toMatchObject({ code: 'EEXIST' });

    expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
  });

  it('creates a new profile after creating only its parent path', async () => {
    const profile = path.join(root, 'nested', 'new-profile');

    await expect(createIsolatedProfile(profile)).resolves.toBeUndefined();

    expect(fs.statSync(profile).isDirectory()).toBe(true);
  });
});
