import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dir: '', url: '', failRead: false }));

vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));
vi.mock('../../window-behavior-settings-store', () => ({
  readWindowBehaviorSettingsStrict: () => {
    if (h.failRead) throw new Error('unreadable settings');
    return { privacyScreenImageUrl: h.url };
  },
}));

import { privacyScreenBackgroundUrl } from '../privacyScreenBackground';

const hash = 'a'.repeat(64);
const url = `cindy-media://client-wallpaper/${hash}.webp`;
const cover = () =>
  path.join(h.dir, 'cindy-media', 'client-wallpaper', hash.slice(0, 2), `${hash}.webp`);

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-background-'));
  h.url = url;
  h.failRead = false;
  fs.mkdirSync(path.dirname(cover()), { recursive: true });
});
afterEach(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('privacy screen background', () => {
  it('uses the stored cover while its media file exists', () => {
    fs.writeFileSync(cover(), 'webp');
    expect(privacyScreenBackgroundUrl()).toBe(url);
  });

  it('falls back to the bundled cover when the media file is gone', () => {
    expect(privacyScreenBackgroundUrl()).toBe('');
  });

  it('falls back instead of throwing when the settings file is unreadable', () => {
    h.failRead = true;
    expect(privacyScreenBackgroundUrl()).toBe('');
  });

  it('ignores videos and non-wallpaper addresses', () => {
    fs.writeFileSync(cover(), 'webp');
    for (const value of [
      `cindy-media://client-wallpaper/${hash}.mp4`,
      'cindy-media://blobs/' + hash + '.webp',
      'file:///etc/passwd',
      '',
    ]) {
      h.url = value;
      expect(privacyScreenBackgroundUrl()).toBe('');
    }
  });
});
