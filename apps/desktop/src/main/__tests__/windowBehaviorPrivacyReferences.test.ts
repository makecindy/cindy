import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));
vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

import {
  readPrivacyScreenImageReferences,
  readWindowBehaviorSettings,
  writePrivacyScreenCustomImage,
} from '../window-behavior-settings-store';

const second = `cindy-media://client-wallpaper/${'b'.repeat(64)}.webp`;
const cover = `cindy-media://client-wallpaper/${'c'.repeat(64)}.webp`;
const file = () => path.join(h.dir, 'window-behavior-settings.json');

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-references-'));
});
afterEach(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('privacy screen media references', () => {
  it('treats a missing preferences file as no references', () => {
    expect(readPrivacyScreenImageReferences()).toEqual([]);
  });

  it('returns the active and last custom cover from disk', () => {
    fs.writeFileSync(
      file(),
      JSON.stringify({ privacyScreenImageUrl: cover, privacyScreenCustomImageUrl: second }),
    );
    expect(readPrivacyScreenImageReferences()).toEqual([cover, second]);
  });

  it('fails closed on an unreadable or invalid preferences file', () => {
    fs.writeFileSync(file(), '{');
    expect(() => readPrivacyScreenImageReferences()).toThrow();
    readWindowBehaviorSettings();
    expect(fs.existsSync(file())).toBe(true);
    fs.writeFileSync(file(), JSON.stringify({ privacyScreenImageUrl: 'file:///etc/passwd' }));
    expect(() => readPrivacyScreenImageReferences()).toThrow();
  });

  it('merges image fields into the latest disk state from another instance', async () => {
    readWindowBehaviorSettings();
    // reset-modules: prove two independent store instances share one userData file.
    vi.resetModules();
    const other = await import('../window-behavior-settings-store');
    other.readWindowBehaviorSettings();
    await writePrivacyScreenCustomImage(cover);
    await other.writePrivacyScreenImage({ kind: 'wallpaper', id: 'cindy-whisper' }, second);
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, unknown>;
    expect(raw.privacyScreenCustomImageUrl).toBe(cover);
    expect(raw.privacyScreenImageUrl).toBe(second);
  });

  it('keeps image references when another instance writes a non-image field', async () => {
    readWindowBehaviorSettings();
    // reset-modules: prove two independent store instances share one userData file.
    vi.resetModules();
    const other = await import('../window-behavior-settings-store');
    other.readWindowBehaviorSettings();
    await writePrivacyScreenCustomImage(cover);
    await other.writeAwayGuardDelay(60);
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, unknown>;
    expect(raw.privacyScreenCustomImageUrl).toBe(cover);
    expect(raw.awayGuardDelaySeconds).toBe(60);
  });
});
