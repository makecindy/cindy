import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const profile = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => profile.dir, getVersion: () => '1.0.0' } }));

import { inspectLogUploadSettings, isCrashAutoUploadEnabled } from '../logUploadSettingsStore';

const file = () => join(profile.dir, 'log-upload-settings.json');

beforeEach(() => {
  profile.dir = fs.mkdtempSync(join(tmpdir(), 'log-upload-settings-'));
});

afterEach(() => {
  fs.rmSync(profile.dir, { recursive: true, force: true });
});

describe('inspectLogUploadSettings', () => {
  it('follows the channel only for a missing preference, including compatible future records', () => {
    expect(isCrashAutoUploadEnabled()).toBe(false);
    fs.writeFileSync(join(profile.dir, 'update-channel-settings.json'), '{"enableBeta":true}');
    expect(isCrashAutoUploadEnabled()).toBe(true);
    fs.writeFileSync(file(), '{"futureKey":1}');
    expect(inspectLogUploadSettings()).toMatchObject({
      status: 'ready', value: { crashAutoUploadEnabled: true }, sources: { crashAutoUploadEnabled: 'default' },
    });
  });

  it.each([true, false])('honors an explicit %s even when the channel is unreadable', (enabled) => {
    fs.writeFileSync(join(profile.dir, 'update-channel-settings.json'), '{broken');
    fs.writeFileSync(file(), JSON.stringify({ crashAutoUploadEnabled: enabled, futureKey: 1 }));
    expect(isCrashAutoUploadEnabled()).toBe(enabled);
    expect(inspectLogUploadSettings()).toMatchObject({
      status: 'ready', value: { crashAutoUploadEnabled: enabled }, sources: { crashAutoUploadEnabled: 'override' },
    });
  });

  it.each([
    '{}', '{"crashAutoUploadEnabled":"yes"}', '{"crashAutoUploadEnabled":1}', '{"crashAutoUploadEnabled":null}',
    '{ not json', '42', '"a string"', '[]', 'null', '{"crashAutoUploadEnabled":true}' + ' '.repeat(64 * 1024),
  ])('preserves unreadable record %# without granting or denying consent', (raw) => {
    fs.writeFileSync(file(), raw);
    expect(inspectLogUploadSettings()).toEqual({ status: 'unreadable' });
    expect(() => isCrashAutoUploadEnabled()).toThrow();
    expect(fs.readFileSync(file(), 'utf8')).toBe(raw);
  });
});
