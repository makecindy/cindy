import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { composerPetApproval, getPluginHostUi, messageActionApproval } from '@cindy/plugin-protocol';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ghostTaskEventApproved, validateGhostManifest, type InstalledGhost } from '../../../shared/ghost';
import { hasPluginHostToolGroupApproval } from '../taskCapability';
import { handlePluginHostToolRequest } from '../hostToolSlot';
import { getPluginHostToolCaller } from '../../mcp-integrations/hostToolCaller';
import type { GhostSnapshotMutationRequest } from '../ghostSnapshotCapability';

import {
  createGhostInstallReceipt,
  effectiveInstallOrigin,
  type GhostInstallReceipt,
  GhostInstallReceiptStore,
  isValidGhostSourceStateArchiveId,
  matchesUninstallApproval,
} from '../ghostInstallReceipt';

describe('GhostInstallReceiptStore cleanup', () => {
  it('accepts only a canonical random archive namespace destination', () => {
    expect(isValidGhostSourceStateArchiveId('_ns__cindy-archive-00000000-0000-4000-8000-000000000002__hello')).toBe(true);
    for (const value of ['hello', '../hello', '_ns__acme__hello',
      'cindy-source-00000000-0000-4000-8000-000000000002',
      '_ns__cindy-archive-not-random__hello']) {
      expect(isValidGhostSourceStateArchiveId(value)).toBe(false);
    }
  });
  let workDir: string;
  let stateRoot: string;
  let store: GhostInstallReceiptStore;

  beforeEach(async () => {
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-receipt-cleanup-'));
    const rawStateRoot = path.join(workDir, 'state');
    await fs.promises.mkdir(rawStateRoot);
    stateRoot = await fs.promises.realpath(rawStateRoot);
    store = new GhostInstallReceiptStore(() => stateRoot, async ({ parentDir, targetName, operation }) => {
      if (operation === 'remove') await fs.promises.rm(path.join(parentDir, targetName), { recursive: true, force: true });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(workDir, { recursive: true, force: true });
  });

  it('lists legacy, root and organization journals together', async () => {
    const ids = ['hello', '_ns/_root/hello', '_ns/acme/hello'];
    for (const id of ids) await store.writePendingMutation(id, { kind: 'uninstall' });
    expect(store.listPendingMutationIdsSync()).toEqual({ state: 'ok', ids: expect.arrayContaining(ids), blocked: false });
  });

  it.each(['_ns/_root', '_ns/acme'])('blocks cleanup for malformed journals under %s', async (parent) => {
    await store.writePendingMutation(parent + '/hello', { kind: 'uninstall' });
    await fs.promises.writeFile(path.join(stateRoot, parent, '.pending-BAD!.json'), '{}');
    expect(store.listPendingMutationIdsSync()).toEqual({
      state: 'ok', ids: [parent + '/hello'], blocked: true,
    });
  });

  it.each(['_ns/_root', '_ns/acme'])('does not ignore journals when %s disappears during scanning', async (parent) => {
    await store.writePendingMutation(parent + '/hello', { kind: 'uninstall' });
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation((...args) => {
      if (String(args[0]) === path.join(stateRoot, parent)) {
        throw Object.assign(new Error('journal parent disappeared'), { code: 'ENOENT' });
      }
      return readdir(...args);
    });
    expect(store.listPendingMutationIdsSync().state).toBe('unreadable');
  });

  it.each([true, 'invalid', false, undefined])('tolerates optional UI approval fact %j', async fact => {
    const receipt = createSetupReceipt();
    await store.write(receipt);
    const file = path.join(stateRoot, 'hello.json');
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    raw.uiCapabilityApproved = fact;
    await fs.promises.writeFile(file, JSON.stringify(raw));
    const result = store.readForRecovery('hello');
    expect(result.state).toBe('approved');
    if (result.state === 'approved') expect(result.receipt.uiCapabilityApproved).toBe(fact === true ? true : undefined);
  });

  it('ignores obsolete Host grants without migrating or deleting receipt data', async () => {
    await store.write(createSetupReceipt());
    const file = path.join(stateRoot, 'hello.json');
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    raw.approvedHostUi = ['obsolete'];
    const bytes = JSON.stringify(raw);
    await fs.promises.writeFile(file, bytes);
    const loaded = await store.readAsync('hello');
    expect(loaded.state).toBe('approved');
    if (loaded.state !== 'approved') throw new Error('install must remain approved');
    expect(loaded.receipt).not.toHaveProperty('approvedHostUi');
    expect(await fs.promises.readFile(file, 'utf8')).toBe(bytes);
  });

  it.each([true, 'invalid', false, undefined])('never infers change-check consent from an old receipt: %j', async fact => {
    await store.write(createSetupReceipt());
    const file = path.join(stateRoot, 'hello.json');
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    raw.checksCapabilityApproved = fact;
    await fs.promises.writeFile(file, JSON.stringify(raw));
    const loaded = store.readForRecovery('hello');
    expect(loaded.state).toBe('approved');
    if (loaded.state === 'approved') {
      expect(loaded.receipt.checksCapabilityApproved).toBe(fact === true ? true : undefined);
      await store.write(loaded.receipt);
      expect(await store.readAsync('hello')).toMatchObject({ state: 'approved', receipt: loaded.receipt });
    }
  });

  it.each([undefined, ['harness:read:tasks'], { obsolete: true }])(
    'round-trips legacy receipts without reviving removed grants: %j', async legacyGrant => {
      const original = createSetupReceipt();
      original.manifest.schemaVersion = 3;
      original.manifest.minCindyVersion = '0.1.61';
      await store.write(original);
      const file = path.join(stateRoot, 'hello.json');
      const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      raw.harnessCapabilityApproved = legacyGrant;
      if (legacyGrant !== undefined) raw.manifest.harness = { read: ['tasks'] };
      await fs.promises.writeFile(file, JSON.stringify(raw));
      const loaded = store.readForRecovery('hello');
      expect(loaded.state).toBe('approved');
      if (loaded.state !== 'approved') throw new Error('legacy receipt rejected');
      expect(loaded.receipt).toMatchObject({ revision: original.revision, enabled: true,
        manifest: original.manifest, trust: original.trust });
      expect(loaded.receipt.uiCapabilityApproved).toBeUndefined();
      expect(loaded.receipt).not.toHaveProperty('harnessCapabilityApproved');
      await store.write(loaded.receipt);
      const reread = await store.readAsync('hello');
      expect(reread).toMatchObject({ state: 'approved', receipt: loaded.receipt });
      const persisted = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      expect(persisted).not.toHaveProperty('harnessCapabilityApproved');
      expect(persisted).not.toHaveProperty('uiCapabilityApproved');
    });

  function createSetupReceipt(): GhostInstallReceipt {
    const parsed = validateGhostManifest({
      schemaVersion: 2,
      id: 'hello',
      name: 'Hello',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      settingsHtml: 'settings.html',
      slots: ['tool', 'network'],
      tools: [{ name: 'do_thing', description: 'Do something' }],
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'api_key',
            label: 'API Key',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
        ],
        connections: [
          {
            key: 'account',
            label: 'Account',
            inject: { header: 'X-Account', format: '{value}' },
          },
        ],
      },
      setup: {
        requires: [
          { anyOf: ['secret:api_key'] },
          { anyOf: ['connection:account', { kv: 'repoDir', label: '本机 cindy 项目目录' }] },
        ],
      },
    });
    if (!parsed.ok) throw new Error(parsed.reason);

    return createGhostInstallReceipt({
      manifest: parsed.manifest,
      localeResources: {},
      enabled: true,
      trust: {
        level: 'unverified',
        publisherSigned: false,
        publisherVerified: false,
        reviewed: false,
      },
      skillContentSha256: {},
    });
  }

  it('keeps old receipt data usable without granting pet events and round-trips explicit approval', async () => {
    const base = createSetupReceipt();
    const parsed = validateGhostManifest({
      schemaVersion: 3, id: 'hello', name: 'Hello', version: '1.0.0', kind: 'chip', entry: 'main.js', minCindyVersion: '0.1.180',
      mcpApps: { ui: { resources: [{ uri: 'ui://a', file: 'index.html' }], tools: {} },
        host: { views: [{ id: 'a', title: 'A', resourceUri: 'ui://a' }], composerPet: { view: 'a', width: 48, height: 48 } } },
    });
    if (!parsed.ok) throw new Error(parsed.reason);
    const manifest = parsed.manifest;
    const approvedComposerPet = composerPetApproval(getPluginHostUi(manifest));
    expect(approvedComposerPet).toBeTruthy();
    const legacy = createGhostInstallReceipt({ ...base, manifest });
    await store.write(legacy);
    const prior = store.read('hello');
    expect(prior.state).toBe('approved');
    if (prior.state === 'approved') expect(prior.receipt.approvedComposerPet).toBeUndefined();
    await store.write(createGhostInstallReceipt({ ...base, manifest, approvedComposerPet }));
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { approvedComposerPet } });
  });

  it('round-trips the exact action grant and discards mismatched message permissions', async () => {
    const base = createSetupReceipt();
    const parsed = validateGhostManifest({
      schemaVersion: 3, id: 'hello', name: 'Hello', version: '1.0.0', kind: 'chip', entry: 'main.js', minCindyVersion: '0.1.180',
      tools: [{ name: 'inspect', description: 'Inspect' }],
      mcpApps: { ui: { resources: [{ uri: 'ui://notes', file: 'index.html' }], tools: { inspect: { visibility: ['app'] } } },
        host: { contributions: [{ id: 'notes', title: 'Notes', position: 'message.actions', tool: 'inspect', messageAccess: 'read' }] } },
    });
    if (!parsed.ok) throw new Error(parsed.reason);
    const manifest = parsed.manifest;
    const approvedMessageActions = messageActionApproval(getPluginHostUi(manifest));
    expect(approvedMessageActions).toBeTruthy();
    expect(createGhostInstallReceipt({ ...base, manifest, approvedMessageActions: 'invalid' }).approvedMessageActions).toBeUndefined();
    await store.write(createGhostInstallReceipt({ ...base, manifest, approvedMessageActions }));
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { approvedMessageActions } });
  });

  it('commits a disabled receipt without snapshot work and still verifies re-enabling', async () => {
    const base = createSetupReceipt();
    const receipt = createGhostInstallReceipt({ ...base,
      manifest: { ...base.manifest, skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo' }] } },
      skillContentSha256: { 'skills/demo': 'a'.repeat(64) },
    });
    const mutate = vi.fn(async () => { throw new Error('snapshot worker unavailable'); });
    const receipts = new GhostInstallReceiptStore(() => stateRoot, mutate);
    await receipts.write({ ...receipt, enabled: false }, { requireSkillSnapshot: false });
    expect(receipts.read('hello')).toMatchObject({ state: 'approved', receipt: { enabled: false } });
    expect(mutate).not.toHaveBeenCalled();
    await expect(receipts.write(receipt)).rejects.toThrow('snapshot worker unavailable');
    expect(receipts.read('hello')).toMatchObject({ state: 'approved', receipt: { enabled: false } });
    expect(mutate).toHaveBeenCalledOnce();
  });

  it('reads fresh receipt bytes throughout a host call without an authorization cache', async () => {
    const receipt = createSetupReceipt();
    receipt.manifest.agent = { hostTools: ['history'] };
    await store.write(receipt);
    const receiptPath = path.join(stateRoot, 'hello.json');
    const originalOpen = fs.openSync;
    let reads = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (String(args[0]) === receiptPath) reads++;
      return originalOpen(...args);
    });
    const getGhost = () => {
      const read = store.read('hello');
      return read.state === 'approved' ? { manifest: read.receipt.manifest, dir: '/fixture/plugin', enabled: read.receipt.enabled,
        approval: { state: 'approved' as const, revision: read.receipt.revision } } as never : null;
    };
    let revoke: 'none' | 'after-await' | 'queued' = 'none';
    const write = vi.fn();
    const call = () => handlePluginHostToolRequest('hello', { type: 'host-tool-request', server: 'cindy_helper', tool: 'list_sessions', args: {} }, () => true, {
      getGhost, owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      createRuntime: () => ({ describe: () => ({ name: 'list_sessions', category: 'history' }), close: async () => {},
        call: async () => {
          const caller = getPluginHostToolCaller()!;
          const before = reads;
          getGhost(); getGhost();
          expect(reads - before).toBe(2);
          caller.assertCurrent(); caller.assertCurrent();
          await Promise.resolve();
          if (revoke === 'queued') {
            const pending = Promise.resolve().then(() => {
              const value = JSON.parse(fs.readFileSync(receiptPath, 'utf8')); value.enabled = false;
              fs.writeFileSync(receiptPath, JSON.stringify(value));
              caller.assertCurrent(); write();
            });
            caller.assertCurrent();
            await pending;
          } else if (revoke === 'after-await') {
            const value = JSON.parse(fs.readFileSync(receiptPath, 'utf8')); value.enabled = false;
            fs.writeFileSync(receiptPath, JSON.stringify(value));
          }
          caller.assertCurrent();
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        } }),
    });
    expect(await call()).toMatchObject({ content: [{ text: '{"ok":true}' }] });
    const previous = reads;
    revoke = 'after-await';
    expect(await call()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('PERMISSION_DENIED') }] });
    expect(reads).toBeGreaterThan(previous);
    const enabled = JSON.parse(fs.readFileSync(receiptPath, 'utf8')); enabled.enabled = true;
    fs.writeFileSync(receiptPath, JSON.stringify(enabled));
    revoke = 'queued';
    expect(await call()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('PERMISSION_DENIED') }] });
    expect(write).not.toHaveBeenCalled();
    reads = 0; store.read('hello'); store.read('hello');
    expect(reads).toBe(2);
  });

  it('async reading rejects a linked namespace parent', async () => {
    const outside = path.join(workDir, 'outside');
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, 'hello.json'), JSON.stringify(createSetupReceipt()));
    await fs.promises.mkdir(path.join(stateRoot, '_ns'));
    await fs.promises.symlink(outside, path.join(stateRoot, '_ns', 'acme'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await store.readAsync('_ns/acme/hello')).toMatchObject({ state: 'invalid' });
  });

  it('reuses unchanged icon validation while checking changed bytes and approval state', () => {
    const receipt = createSetupReceipt();
    const icon = 'data:image/png;base64,' + Buffer.from(workDir).toString('base64');
    const receiptPath = path.join(stateRoot, 'hello.json');
    const persist = (iconDataUrl: string, enabled = true) => {
      fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, iconDataUrl, enabled }));
    };
    const regexTest = vi.spyOn(RegExp.prototype, 'test');
    const iconChecks = (value: string) => regexTest.mock.calls.filter(([input]) => input === value).length;

    persist(icon);
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { iconDataUrl: icon } });
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { iconDataUrl: icon } });
    expect(iconChecks(icon)).toBe(1);

    const originalStat = fs.statSync(receiptPath);
    const invalidIcon = icon.slice(0, -1) + '!';
    persist(invalidIcon);
    fs.utimesSync(receiptPath, originalStat.atime, originalStat.mtime);
    expect(store.read('hello')).toMatchObject({ state: 'invalid' });
    expect(iconChecks(invalidIcon)).toBe(1);

    const replacement = icon.replace('image/png', 'image/gif');
    persist(replacement);
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { iconDataUrl: replacement } });
    persist(replacement, false);
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { enabled: false } });
    expect(iconChecks(replacement)).toBe(1);

    fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, iconDataUrl: replacement, trust: null }));
    expect(store.read('hello')).toMatchObject({ state: 'invalid' });
  });

  it.each([
    { budget: 'entry count', count: 70, payloadSize: 32 },
    { budget: 'retained bytes', count: 7, payloadSize: 700 * 1024 },
  ])('revalidates evicted icons after exceeding the $budget budget', ({ count, payloadSize }) => {
    const receipt = createSetupReceipt();
    const receiptPath = path.join(stateRoot, 'hello.json');
    const prefix = 'data:image/png;base64,' + Buffer.from(workDir).toString('base64').replace(/=+$/, '');
    const firstIcon = prefix + 'A'.repeat(payloadSize) + '0';
    const regexTest = vi.spyOn(RegExp.prototype, 'test');
    for (let index = 0; index < count; index++) {
      fs.writeFileSync(receiptPath, JSON.stringify({
        ...receipt, iconDataUrl: prefix + 'A'.repeat(payloadSize) + index,
      }));
      expect(store.read('hello').state).toBe('approved');
    }
    fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, iconDataUrl: firstIcon }));
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { iconDataUrl: firstIcon } });
    expect(regexTest.mock.calls.filter(([input]) => input === firstIcon)).toHaveLength(2);
  });

  it('reuses content-verified parsed receipts across sync/async reads while detecting same-stat tamper and swaps', async () => {
    const receipt = createSetupReceipt();
    const icon = 'data:image/png;base64,' + Buffer.alloc(64 * 1024, 0x41).toString('base64');
    const receiptPath = path.join(stateRoot, 'hello.json');
    await store.write({ ...receipt, iconDataUrl: icon });

    const originalOpen = fs.openSync;
    let opens = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (path.resolve(String(args[0])) === path.resolve(receiptPath)) opens++;
      return originalOpen(...args);
    });
    const parseSpy = vi.spyOn(JSON, 'parse');

    const first = store.read('hello');
    expect(first.state).toBe('approved');
    if (first.state !== 'approved') throw new Error('expected approved');
    expect(Object.isFrozen(first.receipt)).toBe(true);
    expect(Object.isFrozen(first.receipt.manifest)).toBe(true);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    const second = store.readForRecovery('hello');
    const third = await store.readAsync('hello');
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(opens).toBe(2);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    const origStat = fs.statSync(receiptPath);
    const rawBytes = fs.readFileSync(receiptPath, 'utf8');
    const tampered = rawBytes.replace(icon, icon.slice(0, -1) + '!');
    expect(Buffer.byteLength(tampered, 'utf8')).toBe(Buffer.byteLength(rawBytes, 'utf8'));
    fs.writeFileSync(receiptPath, tampered);
    fs.utimesSync(receiptPath, origStat.atime, origStat.mtime);
    expect(store.read('hello')).toMatchObject({ state: 'invalid' });
    expect(parseSpy).toHaveBeenCalledTimes(2);

    const nextRevision = '00000000-0000-4000-8000-000000000099';
    await store.write({ ...receipt, revision: nextRevision, iconDataUrl: icon });
    const swapped = store.read('hello');
    expect(swapped).toMatchObject({ state: 'approved', receipt: { revision: nextRevision } });

    const swappedRaw = fs.readFileSync(receiptPath);
    const parsesBeforeRemove = parseSpy.mock.calls.length;
    await store.remove('hello');
    fs.writeFileSync(receiptPath, swappedRaw);
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { revision: nextRevision } });
    expect(parseSpy.mock.calls.length).toBe(parsesBeforeRemove + 1);
    await store.remove('hello');
    expect(store.readForRecovery('hello')).toEqual({ state: 'missing' });
  });

  it('avoids re-parsing across multi-plugin sweeps exceeding the 4 MiB icon validation cache', async () => {
    const base = createSetupReceipt();
    const ids = Array.from({ length: 8 }, (_, index) => `big-plugin-${index}`);
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index]!;
      const raw = Buffer.alloc(450 * 1024, 0x30 + index);
      raw.writeUInt32BE(index + 1, 0);
      const iconDataUrl = 'data:image/png;base64,' + raw.toString('base64');
      await store.write({
        ...base,
        id,
        manifest: { ...base.manifest, id, name: `Big ${index}` },
        iconDataUrl,
      });
    }
    for (const id of ids) expect(store.read(id).state).toBe('approved');

    const parseSpy = vi.spyOn(JSON, 'parse');
    const regexSpy = vi.spyOn(RegExp.prototype, 'test');
    for (const id of ids) {
      const res = store.read(id);
      expect(res.state).toBe('approved');
    }
    expect(parseSpy).not.toHaveBeenCalled();
    expect(
      regexSpy.mock.calls.filter(([input]) => typeof input === 'string' && input.startsWith('data:image/')),
    ).toHaveLength(0);
  });

  it('removes a regular receipt and managed snapshot tree', async () => {
    const receipt = path.join(stateRoot, 'hello.json');
    const snapshot = path.join(stateRoot, 'skill-snapshots', 'hello', 'revision');
    await fs.promises.mkdir(snapshot, { recursive: true });
    await fs.promises.writeFile(receipt, '{}');
    await fs.promises.writeFile(path.join(snapshot, 'SKILL.md'), 'approved');

    await store.remove('hello');

    expect(fs.existsSync(receipt)).toBe(false);
    expect(fs.existsSync(path.join(stateRoot, 'skill-snapshots', 'hello'))).toBe(false);
  });

  it('propagates transient snapshot-root IO failures so cleanup can be retried', async () => {
    const snapshotsRoot = path.join(stateRoot, 'skill-snapshots');
    const realLstat = fs.promises.lstat;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(snapshotsRoot)) {
        throw Object.assign(new Error('state root unreadable'), { code: 'EACCES' });
      }
      return realLstat(target, options as never);
    });

    await expect(store.remove('hello')).rejects.toThrow('state root unreadable');
  });

  it('serializes corrupt receipt cleanup with newer skill snapshot publication', async () => {
    const original = createSetupReceipt();
    await store.write(original);
    const receiptPath = path.join(stateRoot, 'hello.json');
    await fs.promises.writeFile(receiptPath, '{broken');
    const invalid = store.readForRecovery('hello', undefined, true);
    expect(invalid.state).toBe('invalid');
    if (invalid.state !== 'invalid' || invalid.fingerprint === undefined) throw new Error('invalid receipt fingerprint missing');
    let releaseEnsure!: () => void;
    let markEnsureStarted!: () => void;
    const ensureStarted = new Promise<void>(resolve => { markEnsureStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseEnsure = resolve; });
    const mutate = async ({ parentDir, targetName, operation }: GhostSnapshotMutationRequest) => {
      if (operation === 'ensure') {
        await fs.promises.mkdir(path.join(parentDir, targetName), { recursive: true });
        await fs.promises.writeFile(path.join(parentDir, targetName, 'SKILL.md'), 'new');
        markEnsureStarted();
        await release;
        return;
      }
      await fs.promises.rm(path.join(parentDir, targetName), { recursive: true, force: true });
    };
    const lockedStore = new GhostInstallReceiptStore(() => stateRoot, mutate);
    const next = createGhostInstallReceipt({
      ...original,
      revision: crypto.randomUUID(),
      manifest: { ...original.manifest, skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Demo' }] } },
      skillContentSha256: { 'skills/demo': 'a'.repeat(64) },
    });
    const publish = lockedStore.write(next);
    await ensureStarted;
    const removalRejected = expect(lockedStore.remove('hello', 'invalid', invalid.fingerprint))
      .rejects.toThrow('Cannot identify the installed approval');
    releaseEnsure();
    await Promise.all([publish, removalRejected]);
    expect(lockedStore.read('hello')).toMatchObject({ state: 'approved', receipt: { revision: next.revision } });
    expect(fs.existsSync(lockedStore.skillSnapshotRoot('hello', next.revision))).toBe(true);
    expect(await fs.promises.readFile(path.join(lockedStore.skillSnapshotRoot('hello', next.revision), 'SKILL.md'), 'utf8')).toBe('new');
  });

  it('refuses corrupt receipt cleanup after a newer receipt was published', async () => {
    const original = createSetupReceipt();
    await store.write(original);
    await fs.promises.writeFile(path.join(stateRoot, 'hello.json'), '{broken');
    const invalid = store.readForRecovery('hello', undefined, true);
    if (invalid.state !== 'invalid' || invalid.fingerprint === undefined) throw new Error('invalid receipt fingerprint missing');
    const next = createGhostInstallReceipt({ ...original, revision: crypto.randomUUID() });
    await store.write(next);
    const snapshot = path.join(stateRoot, 'skill-snapshots', 'hello', next.revision);
    await fs.promises.mkdir(snapshot, { recursive: true });
    await fs.promises.writeFile(path.join(snapshot, 'SKILL.md'), 'new');
    await expect(store.remove('hello', 'invalid', invalid.fingerprint))
      .rejects.toThrow('Cannot identify the installed approval');
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { revision: next.revision } });
    expect(await fs.promises.readFile(path.join(snapshot, 'SKILL.md'), 'utf8')).toBe('new');
  });

  it('propagates transient snapshot-root IO failures from synchronous recovery', () => {
    const snapshotsRoot = path.join(stateRoot, 'skill-snapshots');
    const realLstatSync = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      if (path.resolve(String(target)) === path.resolve(snapshotsRoot)) {
        throw Object.assign(new Error('state root unreadable'), { code: 'EIO' });
      }
      return realLstatSync(target, options as never);
    });

    expect(() => store.removeSync('hello')).toThrow('state root unreadable');
  });

  it('treats an unreadable migration marker as present', () => {
    const marker = path.join(stateRoot, '.migrated-hello');
    const realLstatSync = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      if (path.resolve(String(target)) === path.resolve(marker)) {
        throw Object.assign(new Error('migration marker unreadable'), { code: 'EACCES' });
      }
      return realLstatSync(target, options as never);
    });

    expect(store.hasMigrationMarker('hello')).toBe(true);
  });

  it('does not publish a receipt when migration marker state is unavailable', async () => {
    const marker = path.join(stateRoot, '.migrated-hello');
    const realLstatSync = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      if (path.resolve(String(target)) === path.resolve(marker)) {
        throw Object.assign(new Error('migration marker unavailable'), { code: 'EIO' });
      }
      return realLstatSync(target, options as never);
    });

    const receipt = createGhostInstallReceipt({
      manifest: {
        schemaVersion: 2,
        id: 'hello',
        name: 'Hello',
        version: '1.0.0',
        kind: 'chip',
        entry: 'main.js',
        slots: ['tool'],
        tools: [{ name: 'do_thing', description: 'Do something' }],
      },
      localeResources: {},
      enabled: true,
      trust: {
        level: 'unverified',
        publisherSigned: false,
        publisherVerified: false,
        reviewed: false,
      },
      skillContentSha256: {},
    });

    await expect(store.write(receipt)).rejects.toThrow('migration marker unavailable');
    expect(fs.existsSync(path.join(stateRoot, 'hello.json'))).toBe(false);
  });

  it.each(['future', { future: true }, null, false])('reads and rewrites old unknown tasks %j without changing approval evidence', async (tasks) => {
    const original = createSetupReceipt();
    await store.write(original);
    const file = path.join(stateRoot, 'hello.json');
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    raw.manifest.slots.splice(1, 0, 'agent');raw.manifest.agent = { tasks };
    await fs.promises.writeFile(file, JSON.stringify(raw));
    const loaded = store.read('hello');
    expect(loaded.state).toBe('approved');
    if (loaded.state !== 'approved') throw new Error('fixture not approved');
    expect(loaded.receipt).toMatchObject({revision:original.revision,enabled:true,manifest:{agent:{tasks}},skillContentSha256:original.skillContentSha256});
    expect(loaded.receipt.taskCapabilityApproved).toBeUndefined();
    await store.write(loaded.receipt);
    const saved = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    expect(saved).toEqual(raw);
  });

  it('round trips independent target approval without inferring it from old tasks grants', async () => {
    const receipt = createSetupReceipt();
    receipt.manifest.agent = { tasks: true, targets: true };
    receipt.taskCapabilityApproved = true;
    await store.write(receipt);
    const old = store.read('hello');
    if (old.state !== 'approved') throw new Error('fixture not approved');
    expect(old.receipt.targetCapabilityApproved).toBeUndefined();
    await store.write({ ...old.receipt, targetCapabilityApproved: true });
    const approved = store.read('hello');
    expect(approved).toMatchObject({ state: 'approved', receipt: { taskCapabilityApproved: true, targetCapabilityApproved: true, revision: receipt.revision } });
  });

  it('round trips explicit auto tool grants without granting predeclared tools', async () => {
    const receipt = createSetupReceipt();
    receipt.manifest.tools = [{ name: 'read', description: 'Read', approval: 'auto' },
      { name: 'write', description: 'Write', approval: 'each-call' }];
    await store.write(receipt);
    const old = store.read('hello');
    if (old.state !== 'approved') throw new Error('fixture not approved');
    expect(old.receipt.approvedAutoTools).toBeUndefined();
    await store.write({ ...old.receipt, approvedAutoTools: ['read', 'read', 'write', 'unknown'] });
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: {
      approvedAutoTools: ['read'], revision: receipt.revision,
    } });
  });

  it('ignores runtime point grants without rewriting old receipt data', async () => {
    const base = createSetupReceipt();
    const fragments = [{ id: 'style', text: 'Static task instructions', order: 10, scope: 'selected-task' as const }];
    const hooks = ['will-start-turn', 'will-model-request', 'will-compose-context', 'will-search-memory', 'will-tool-call', 'did-tool-result', 'will-schedule-run'] as const;
    const receipt = createGhostInstallReceipt({ ...base,
      manifest: { ...base.manifest, schemaVersion: 3, minCindyVersion: '0.0.0', systemPrompt: fragments,
        subscribe: { hooks: [...hooks] } },
      approvedControlPoints: [...hooks, 'system-prompt'],
    });
    expect(receipt.approvedControlPoints).toEqual(['will-schedule-run']);
    await store.write(receipt);
    const file = path.join(stateRoot, 'hello.json');
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    raw.approvedControlPoints = [...hooks, 'system-prompt'];
    const previousBytes = JSON.stringify(raw);
    await fs.promises.writeFile(file, previousBytes);
    expect(await store.readAsync('hello')).toMatchObject({ state: 'approved', receipt: {
      manifest: { systemPrompt: fragments }, approvedControlPoints: ['will-schedule-run'], revision: receipt.revision,
    } });
    expect(await fs.promises.readFile(file, 'utf8')).toBe(previousBytes);
  });

  it('keeps legacy model declarations inert and round trips only explicit model grants', async () => {
    const receipt = createSetupReceipt();
    receipt.manifest.cindy = { image: ['generate'] };
    await store.write(receipt);
    const file = path.join(stateRoot, 'hello.json');
    const historical = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    historical.manifest.cindy.models = {};
    await fs.promises.writeFile(file, JSON.stringify(historical));
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { enabled: true,
      manifest: { cindy: { image: ['generate'] } } } });
    receipt.manifest.cindy.models = ['rerank'];
    await store.write(receipt);
    const old = store.read('hello');
    if (old.state !== 'approved') throw new Error('legacy receipt rejected');
    expect(old.receipt.approvedCindyModelActions).toBeUndefined();
    await store.write({ ...old.receipt, approvedCindyModelActions: ['rerank', 'decisions'] });
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { enabled: true,
      approvedCindyModelActions: ['rerank'], revision: receipt.revision } });
  });

  it('round trips approved control points and keeps older receipts approved without them', async () => {
    const receipt = createSetupReceipt();
    receipt.manifest.subscribe = { hooks: ['will-routine-run', 'will-later-point'] as never };
    await store.write(receipt);
    const old = store.read('hello');
    if (old.state !== 'approved') throw new Error('fixture not approved');
    expect(old.receipt.approvedControlPoints).toBeUndefined();
    await store.write({ ...old.receipt, approvedControlPoints: ['will-routine-run', 'will-later-point', 'undeclared'] });
    const approved = store.read('hello');
    expect(approved).toMatchObject({
      state: 'approved',
      receipt: { approvedControlPoints: ['will-later-point', 'will-routine-run'], revision: receipt.revision },
    });
  });

  it('round trips approved task engines and keeps older receipts approved without them', async () => {
    const base = createSetupReceipt();
    const parsed = validateGhostManifest({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'hello', name: 'Hello', version: '1.0.0',
      entry: 'main.js', node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
      harnesses: [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'engine.js' }, { id: 'later', name: 'Later', protocol: 'acp/2', entry: 'engine.js' }] });
    if (!parsed.ok) throw new Error(parsed.reason);
    await store.write(createGhostInstallReceipt({ ...base, manifest: parsed.manifest, localeResources: {}, skillContentSha256: {} }));
    const old = store.read('hello');
    if (old.state !== 'approved') throw new Error('fixture not approved');
    expect(old.receipt.approvedHarnesses).toBeUndefined();
    await store.write({ ...old.receipt, approvedHarnesses: ['dsh', 'later', 'undeclared'] });
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { approvedHarnesses: ['dsh'], revision: old.receipt.revision } });
  });

  it('round trips the runtime default-on consent and keeps older receipts approved without it', async () => {
    const base = createSetupReceipt();
    const parsed = validateGhostManifest({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'hello', name: 'Hello', version: '1.0.0',
      entry: 'main.js', subscribe: { hooks: ['will-model-request'], defaultOn: true } });
    if (!parsed.ok) throw new Error(parsed.reason);
    await store.write(createGhostInstallReceipt({ ...base, manifest: parsed.manifest, localeResources: {}, skillContentSha256: {} }));
    const old = store.read('hello');
    if (old.state !== 'approved') throw new Error('fixture not approved');
    expect(old.receipt.approvedRuntimeDefaultOn).toBeUndefined();
    await store.write({ ...old.receipt, approvedRuntimeDefaultOn: true });
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { approvedRuntimeDefaultOn: true, revision: old.receipt.revision } });
  });

  it('round trips independent observe approval without inferring it from tasks or targets grants', async () => {
    const receipt = createSetupReceipt();
    receipt.manifest.agent = { tasks: true, targets: true, observe: true };
    receipt.taskCapabilityApproved = true;
    receipt.targetCapabilityApproved = true;
    await store.write(receipt);
    const old = store.read('hello');
    if (old.state !== 'approved') throw new Error('fixture not approved');
    expect(old.receipt.observeCapabilityApproved).toBeUndefined();
    await store.write({ ...old.receipt, observeCapabilityApproved: true });
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { observeCapabilityApproved: true, revision: receipt.revision } });
  });

  it.each([
    { legacy: undefined }, { legacy: [] }, { legacy: ['history', 'message'] },
    { legacy: 'invalid' }, { legacy: { history: true } },
  ])('ignores old capability fields without writing during receipt reads: $legacy', async ({ legacy }) => {
    const receipt = createSetupReceipt();
    receipt.manifest.agent = { tasks: true, hostTools: ['history', 'future-group'] };
    receipt.manifest.subscribe = { topics: ['message'] };
    receipt.taskCapabilityApproved = true;
    await store.write(receipt);
    const receiptPath = path.join(stateRoot, 'hello.json');
    const raw = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    Object.assign(raw, { approvedHostToolGroups: legacy, approvedEventTopics: legacy });
    fs.writeFileSync(receiptPath, JSON.stringify(raw));
    const before = fs.readFileSync(receiptPath, 'utf8');
    const old = store.read('hello');
    expect(old).toMatchObject({ state: 'approved', receipt: { enabled: true, taskCapabilityApproved: true } });
    if (old.state !== 'approved') throw new Error('fixture not approved');
    expect(old.receipt).not.toHaveProperty('approvedHostToolGroups');
    expect(old.receipt).not.toHaveProperty('approvedEventTopics');
    const installed = { enabled: old.receipt.enabled, manifest: old.receipt.manifest,
      approval: { state: 'approved', revision: old.receipt.revision } } as InstalledGhost;
    expect(hasPluginHostToolGroupApproval(installed, 'history')).toBe(true);
    expect(ghostTaskEventApproved(installed, 'message')).toBe(true);
    expect(fs.readFileSync(receiptPath, 'utf8')).toBe(before);
  });

  it('round trips companions approval without inferring it from other grants', async () => {
    const receipt = createSetupReceipt();
    receipt.manifest.agent = { tasks: true, observe: true, companions: true };
    receipt.taskCapabilityApproved = true;
    receipt.observeCapabilityApproved = true;
    await store.write(receipt);
    const old = store.read('hello');
    if (old.state !== 'approved') throw new Error('fixture not approved');
    expect(old.receipt).not.toHaveProperty('companionsCapabilityApproved');
    await store.write({ ...old.receipt, companionsCapabilityApproved: true });
    expect(store.read('hello')).toMatchObject({ state: 'approved', receipt: { companionsCapabilityApproved: true, revision: receipt.revision } });
  });

  it('writes setup in the author format accepted by the v0.1.48 receipt reader', async () => {
    const receipt = createSetupReceipt();
    await store.write(receipt);

    const persisted = JSON.parse(
      await fs.promises.readFile(path.join(stateRoot, 'hello.json'), 'utf8'),
    ) as { manifest: unknown };
    expect(persisted.manifest).toMatchObject({
      setup: {
        requires: [
          { anyOf: ['secret:api_key'] },
          {
            anyOf: [
              'connection:account',
              { kv: 'repoDir', label: '本机 cindy 项目目录' },
            ],
          },
        ],
      },
    });
    expect(validateGhostManifest(persisted.manifest).ok).toBe(true);

    expect(store.read('hello')).toMatchObject({
      state: 'approved',
      receipt: {
        manifest: {
          setup: {
            requires: [
              { anyOf: [{ kind: 'secret', key: 'api_key' }] },
              {
                anyOf: [
                  { kind: 'connection', key: 'account' },
                  { kind: 'kv', key: 'repoDir', label: '本机 cindy 项目目录' },
                ],
              },
            ],
          },
        },
      },
    });
  });

  it('still reads normalized setup receipts emitted by affected builds', async () => {
    const receipt = createSetupReceipt();
    await fs.promises.writeFile(
      path.join(stateRoot, 'hello.json'),
      `${JSON.stringify(receipt, null, 2)}\n`,
      'utf8',
    );

    expect(store.read('hello')).toMatchObject({
      state: 'approved',
      receipt: { manifest: receipt.manifest },
    });
  });

  it('recognizes only the Host-owned Forge origin as an effective authorization fact', async () => {
    await store.write(
      createGhostInstallReceipt({
        ...createSetupReceipt(),
        installOrigin: 'agent-forge',
      }),
    );

    const read = store.read('hello');
    expect(read.state).toBe('approved');
    if (read.state !== 'approved') return;
    expect(effectiveInstallOrigin(read.receipt)).toBe('agent-forge');
    expect(effectiveInstallOrigin({ installOrigin: 'future-origin' })).toBe('manual');
  });

  it('reads receipts through a state-root path with a linked ancestor', async () => {
    const realRoot = path.join(workDir, 'real-state');
    const linkedRoot = path.join(workDir, 'linked-state');
    await fs.promises.mkdir(realRoot);
    try {
      await fs.promises.symlink(
        realRoot,
        linkedRoot,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }
    const linkedStore = new GhostInstallReceiptStore(
      () => linkedRoot,
      async () => {},
    );

    await linkedStore.write(createSetupReceipt());

    expect(linkedStore.read('hello')).toMatchObject({ state: 'approved' });
  });

  it('treats only a missing migration marker as absent', () => {
    expect(store.hasMigrationMarker('hello')).toBe(false);
  });
  it('rejects a linked snapshot root without touching its target', async () => {
    const external = path.join(workDir, 'external');
    const sentinel = path.join(external, 'hello', 'sentinel.txt');
    await fs.promises.mkdir(path.dirname(sentinel), { recursive: true });
    await fs.promises.writeFile(sentinel, 'keep');
    try {
      await fs.promises.symlink(
        external,
        path.join(stateRoot, 'skill-snapshots'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      return;
    }

    await expect(store.remove('hello')).rejects.toThrow(
      'skill snapshot path segment is not a real directory',
    );
    expect(await fs.promises.readFile(sentinel, 'utf8')).toBe('keep');
  });

  it('rejects a linked receipt instead of treating it as cleaned', async () => {
    const externalReceipt = path.join(workDir, 'external-receipt.json');
    await fs.promises.writeFile(externalReceipt, '{}');
    try {
      await fs.promises.symlink(externalReceipt, path.join(stateRoot, 'hello.json'), 'file');
    } catch {
      return;
    }

    await expect(store.remove('hello')).rejects.toThrow(
      'ghost receipt path is not a regular file',
    );
    expect(await fs.promises.readFile(externalReceipt, 'utf8')).toBe('{}');
  });

  it('retains stale snapshots instead of using unsafe pathname-based recursive cleanup', async () => {
    const parent = path.join(stateRoot, 'skill-snapshots', 'hello');
    const movedParent = path.join(stateRoot, 'skill-snapshots', 'hello-moved');
    const external = path.join(workDir, 'external-prune-target');
    await fs.promises.mkdir(path.join(parent, 'stale'), { recursive: true });
    await fs.promises.mkdir(path.join(external, 'stale'), { recursive: true });
    await fs.promises.writeFile(path.join(external, 'stale', 'sentinel.txt'), 'keep');
    const verifiedParent = await fs.promises.realpath(parent);

    const realReaddir = fs.promises.readdir;
    let swapped = false;
    vi.spyOn(fs.promises, 'readdir').mockImplementation(async (target, options) => {
      const entries = await realReaddir(target, options as never);
      if (!swapped && path.resolve(String(target)) === path.resolve(verifiedParent)) {
        swapped = true;
        await fs.promises.rename(parent, movedParent);
        await fs.promises.symlink(external, parent, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return entries as never;
    });

    await (store as unknown as {
      pruneStaleSkillSnapshots(receipt: { id: string; revision: string }): Promise<void>;
    }).pruneStaleSkillSnapshots({ id: 'hello', revision: 'current' });

    expect(swapped).toBe(false);
    expect(await fs.promises.readFile(path.join(external, 'stale', 'sentinel.txt'), 'utf8')).toBe(
      'keep',
    );
    expect(fs.existsSync(path.join(parent, 'stale'))).toBe(true);
  });

  it('keeps corrupt receipt uninstall approval valid across reboot st_dev drift while accepting unchanged legacy hash and rejecting recreated file or same-run drift', async () => {
    if (process.platform === 'win32') return;
    const receiptFile = path.join(stateRoot, 'broken-plugin.json');
    const rawBytes = Buffer.from('{corrupt-receipt');
    await fs.promises.writeFile(receiptFile, rawBytes);

    const before = store.readForRecovery('broken-plugin', undefined, true);
    expect(before.state).toBe('invalid');
    if (before.state !== 'invalid' || !before.fingerprint || !before.legacyFingerprint) {
      throw new Error('expected invalid receipt with fingerprint');
    }
    expect(before.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(before.fingerprint).not.toBe(before.legacyFingerprint);
    expect(matchesUninstallApproval(before, 'invalid', before.legacyFingerprint)).toBe(true);

    const realLstatSync = fs.lstatSync;
    const realFstatSync = fs.fstatSync;
    const realStatSync = fs.statSync;
    const realRealpathSync = fs.realpathSync;
    const realRealpathNative = fs.realpathSync.native;
    const baseDev = realLstatSync(receiptFile, { bigint: true }).dev;
    const devShift = 17n;
    const translatePath = <T>(value: T): T => {
      if (process.platform !== 'darwin' || typeof value !== 'string') return value;
      const shiftedPrefix = `/.vol/${baseDev + devShift}/`;
      return (value.startsWith(shiftedPrefix) ? `/.vol/${baseDev}/${value.slice(shiftedPrefix.length)}` : value) as T;
    };
    const rewrite = <T>(st: T): T => {
      if (!st || typeof st !== 'object' || !('dev' in st)) return st;
      const entry = st as { dev: bigint | number };
      if (BigInt(entry.dev) !== baseDev) return st;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        dev: typeof entry.dev === 'bigint' ? baseDev + devShift : Number(baseDev + devShift),
      });
    };
    fs.lstatSync = ((target: fs.PathLike, options?: fs.StatSyncOptions) =>
      rewrite(realLstatSync(translatePath(target), options as never))) as typeof fs.lstatSync;
    fs.statSync = ((target: fs.PathLike, options?: fs.StatSyncOptions) =>
      rewrite(realStatSync(translatePath(target), options as never))) as typeof fs.statSync;
    fs.fstatSync = ((...args: Parameters<typeof fs.fstatSync>) =>
      rewrite(realFstatSync(...args))) as typeof fs.fstatSync;
    fs.realpathSync = Object.assign(
      ((target: fs.PathLike, options?: fs.EncodingOption) => realRealpathSync(translatePath(target), options as never)),
      { native: ((target: fs.PathLike, options?: fs.EncodingOption) => realRealpathNative(translatePath(target), options as never)) },
    ) as typeof fs.realpathSync;
    syncBuiltinESMExports();
    try {
      const after = store.readForRecovery('broken-plugin', undefined, true);
      expect(after.state).toBe('invalid');
      if (after.state !== 'invalid') throw new Error('expected invalid');
      expect(after.fingerprint).toBe(before.fingerprint);
      expect(matchesUninstallApproval(after, 'invalid', before.fingerprint)).toBe(true);
      await expect(
        store.remove('broken-plugin', 'invalid', before.fingerprint, before.legacyFingerprint),
      ).rejects.toThrow(/Cannot identify the installed approval/);
      await store.remove('broken-plugin', 'invalid', before.fingerprint);
      expect(fs.existsSync(receiptFile)).toBe(false);
    } finally {
      fs.lstatSync = realLstatSync;
      fs.statSync = realStatSync;
      fs.fstatSync = realFstatSync;
      fs.realpathSync = realRealpathSync;
      syncBuiltinESMExports();
    }

    await fs.promises.writeFile(receiptFile, rawBytes);
    const recreated = store.readForRecovery('broken-plugin', undefined, true);
    expect(recreated.state).toBe('invalid');
    expect(matchesUninstallApproval(recreated, 'invalid', before.fingerprint)).toBe(false);
    await expect(store.remove('broken-plugin', 'invalid', before.fingerprint)).rejects.toThrow(
      /Cannot identify the installed approval/,
    );
  });
});
