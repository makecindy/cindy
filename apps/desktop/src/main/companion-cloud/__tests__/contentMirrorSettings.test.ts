import fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createContentMirrorSettingsStore, DEFAULT_CONTENT_MIRROR_SETTINGS } from '../contentMirrorSettings.js';

describe('companion-cloud mirror settings', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });
  const store = () => createContentMirrorSettingsStore({ filePath: () => path.join(dir, 'companion-cloud', 'mirror-settings.json') });

  it('defaults to the cloud reading the mirror', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'companion-mirror-settings-'));
    expect(store().read()).toEqual(DEFAULT_CONTENT_MIRROR_SETTINGS);
  });

  it('persists "cloud can not read" atomically and sees another instance change it', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'companion-mirror-settings-'));
    expect(store().write({ contentMirrorEnabled: false })).toEqual({ contentMirrorEnabled: false });
    expect(JSON.parse(readFileSync(path.join(dir, 'companion-cloud', 'mirror-settings.json'), 'utf8')))
      .toEqual({ contentMirrorEnabled: false });
    // A second instance sharing the file reads the change even with its own warm cache.
    const other = store();
    other.write({ contentMirrorEnabled: true });
    expect(store().read()).toEqual({ contentMirrorEnabled: true });
    expect(other.read()).toEqual({ contentMirrorEnabled: true });
  });

  it('reads a corrupt or partial file as the default', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'companion-mirror-settings-'));
    const file = path.join(dir, 'companion-cloud', 'mirror-settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{not json');
    expect(store().read()).toEqual(DEFAULT_CONTENT_MIRROR_SETTINGS);
    writeFileSync(file, '{}');
    expect(store().read()).toEqual(DEFAULT_CONTENT_MIRROR_SETTINGS);
  });
});