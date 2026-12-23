import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createForgeInstallAutoConsentStore } from '../ghostInstallAutoConsent.js';

const tempDirs: string[] = [];

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-forge-auto-consent-'));
  tempDirs.push(dir);
  const filePath = path.join(dir, 'plugin-forge-auto-consent.json');
  return {
    dir,
    filePath,
    store: createForgeInstallAutoConsentStore(() => filePath),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('createForgeInstallAutoConsentStore', () => {
  it('binds always-allow records to both storagePart and canonical sourceDir and notifies listeners', async () => {
    const { store, filePath } = createTempStore();
    const onGranted = vi.fn();
    const onOtherDirGranted = vi.fn();
    const unsubscribe = store.subscribeGrant('_ns__local__demo', '/work/demo', onGranted);
    const unsubscribeOther = store.subscribeGrant('_ns__local__demo', '/work/other', onOtherDirGranted);

    expect(store.has('_ns__local__demo', '/work/demo')).toBe(false);

    await store.grant('_ns__local__demo', {
      ghostId: 'demo',
      namespace: 'local',
      sourceDir: '/work/demo',
    });

    expect(store.has('_ns__local__demo', '/work/demo')).toBe(true);
    expect(store.has('_ns__local__demo', '/work/other')).toBe(false);
    expect(store.has('_ns__local__other', '/work/demo')).toBe(false);
    expect(onGranted).toHaveBeenCalledTimes(1);
    expect(onOtherDirGranted).not.toHaveBeenCalled();

    const persisted = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    expect(persisted['_ns__local__demo']).toMatchObject({
      ghostId: 'demo',
      namespace: 'local',
      sourceDir: '/work/demo',
    });

    unsubscribe();
    unsubscribeOther();
    await store.grant('_ns__local__demo', {
      ghostId: 'demo',
      namespace: 'local',
      sourceDir: '/work/demo-v2',
    });
    expect(store.has('_ns__local__demo', '/work/demo')).toBe(false);
    expect(store.has('_ns__local__demo', '/work/demo-v2')).toBe(true);
    expect(onGranted).toHaveBeenCalledTimes(1);
  });

  it('isolates pending root grants by account and keeps bare instances separate', async () => {
    const { dir, filePath } = createTempStore();
    let accountFile = filePath;
    const store = createForgeInstallAutoConsentStore(() => accountFile);
    const source = { ghostId: 'demo', namespace: null, sourceDir: '/work/demo' };
    const recheck = vi.fn();
    store.subscribeGrant('_root__demo', source.sourceDir, recheck);
    await store.grant('demo', source);
    expect(store.has('_root__demo', source.sourceDir)).toBe(false);
    accountFile = path.join(dir, 'other-account.json');
    await store.grant('_root__demo', source);
    expect(recheck).not.toHaveBeenCalled();
    accountFile = filePath;
    expect(store.has('_root__demo', source.sourceDir)).toBe(false);
    await store.grant('_root__demo', source);
    expect(recheck).toHaveBeenCalledOnce();
  });

  it('skips disk writes when revoking an absent entry and removes existing entries', async () => {
    const { store, filePath } = createTempStore();
    await store.revoke('_ns__local__missing');
    expect(fs.existsSync(filePath)).toBe(false);

    await store.grant('_ns__local__demo', {
      ghostId: 'demo',
      namespace: 'local',
      sourceDir: '/work/demo',
    });
    expect(store.has('_ns__local__demo', '/work/demo')).toBe(true);

    await store.revoke('_ns__local__demo');
    expect(store.has('_ns__local__demo', '/work/demo')).toBe(false);

    await store.grant('_ns__local__demo', {
      ghostId: 'demo',
      namespace: 'local',
      sourceDir: '/work/dir-a',
    });
    await store.revokeIfDifferentSourceDir('_ns__local__demo', '/work/dir-a');
    expect(store.has('_ns__local__demo', '/work/dir-a')).toBe(true);
    await store.revokeIfDifferentSourceDir('_ns__local__demo', '/work/dir-b');
    expect(store.has('_ns__local__demo', '/work/dir-a')).toBe(false);
  });

  it('revokes both installation keys together and leaves other grants intact', async () => {
    const { store, filePath } = createTempStore();
    const source = { ghostId: 'demo', namespace: null, sourceDir: '/work/demo' };
    const reopen = () => createForgeInstallAutoConsentStore(() => filePath);
    await store.revokeForUninstall('_root__demo', 'demo', () => {});
    expect(fs.existsSync(filePath)).toBe(false);
    await store.grant('_root__demo', source);
    await store.grant('demo', source);
    await store.grant('other', { ...source, ghostId: 'other' });
    const before = fs.readFileSync(filePath, 'utf8');
    let current = true;
    const pending = store.revokeForUninstall('_root__demo', 'demo', () => {
      if (!current) throw new Error('owner changed');
    });
    current = false;
    await expect(pending).rejects.toThrow('owner changed');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(before);
    await reopen().revokeForUninstall('_root__demo', 'demo', () => {});
    const check = reopen();
    expect(check.has('_root__demo', source.sourceDir)).toBe(false);
    expect(check.has('demo', source.sourceDir)).toBe(false);
    expect(check.has('other', source.sourceDir)).toBe(true);
  });

  it('preserves leading and trailing whitespace in canonical sourceDir identities', async () => {
    const { store, filePath } = createTempStore();
    const onTrimmedGranted = vi.fn();
    const onSpacedGranted = vi.fn();
    const unsubTrimmed = store.subscribeGrant('_ns__local__demo', '/work/dev-tool', onTrimmedGranted);
    const unsubSpaced = store.subscribeGrant('_ns__local__demo', '/work/dev-tool ', onSpacedGranted);

    await store.grant('_ns__local__demo', {
      ghostId: 'demo',
      namespace: 'local',
      sourceDir: '/work/dev-tool',
    });

    expect(store.has('_ns__local__demo', '/work/dev-tool')).toBe(true);
    expect(store.has('_ns__local__demo', '/work/dev-tool ')).toBe(false);
    expect(store.has('_ns__local__demo', ' /work/dev-tool')).toBe(false);
    expect(onTrimmedGranted).toHaveBeenCalledTimes(1);
    expect(onSpacedGranted).not.toHaveBeenCalled();

    await store.revokeIfDifferentSourceDir('_ns__local__demo', '/work/dev-tool ');
    expect(store.has('_ns__local__demo', '/work/dev-tool')).toBe(false);

    await store.grant('_ns__local__demo', {
      ghostId: 'demo',
      namespace: 'local',
      sourceDir: '/work/dev-tool ',
    });
    expect(store.has('_ns__local__demo', '/work/dev-tool ')).toBe(true);
    expect(store.has('_ns__local__demo', '/work/dev-tool')).toBe(false);
    expect(onSpacedGranted).toHaveBeenCalledTimes(1);

    const persisted = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, { sourceDir?: string }>;
    expect(persisted['_ns__local__demo']?.sourceDir).toBe('/work/dev-tool ');

    await store.grant('_ns__local__blank', {
      ghostId: 'blank',
      namespace: 'local',
      sourceDir: '   ',
    });
    expect(store.has('_ns__local__blank', '   ')).toBe(false);

    unsubTrimmed();
    unsubSpaced();
  });
});
