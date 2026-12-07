/*
 * Production Learn apply and shared Skill transaction, with filesystem and
 * registry under a disposable HOME. Tier: Host regression.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { LearnApplyContext } from '../../../desktop/src/main/learn-host/controllerCore.js';
import { collectLearnProposalFiles } from '../../../desktop/src/main/learn-host/stagingCore.js';
import { computeProposalFingerprint } from '../../../desktop/src/main/learn-host/stagingValidation.pure.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { acquireSharedSkillMutationLease } from '../../../desktop/src/main/skillhub/sharedMutationLease.js';
import { registryService } from '../../../desktop/src/main/skillhub/registry/index.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { recoverSkillInstalls } from '../../../desktop/src/main/skillhub/installTransaction.js';
import type { LearnProvenance } from '../../../desktop/src/shared/learnTypes.js';
import { captureHostLearnStorage } from '../agent/learn-storage.js';
import { holdError } from '../agent/profile-hold.js';
import { createHostLearnApply } from './learn-apply.js';

const OWNER = 'learn-owner';
const SKILL = 'release-notes';
const RUN = 'e3ae0d96-8c5c-42f9-b020-6d81ed172fa9';
const MATERIAL = '---\nname: release-notes\ndescription: Prepare release notes\n---\nUse the reviewed checklist.\n';
const provenance: LearnProvenance = {
  method: 'learn', sourceKind: 'session', usedSessionEvidence: true, personal: true, learnedAt: 1, runId: RUN,
};

async function fixture(t: TestContext, setup = true, prepare?: (proposal: string) => void) {
  const root = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(root, 'cindy-learn-apply-'));
  const oldHome = process.env.HOME;
  const oldProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (fs.realpathSync.native(os.homedir()) !== home) throw new Error('Skill test HOME is not isolated');
  const profile = path.join(home, 'profile');
  fs.mkdirSync(profile);
  configureUserDataDir(profile);
  configureAppDataDir(path.join(profile, 'app'));
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = oldProfile;
    fs.rmSync(home, { recursive: true, force: true });
  });
  let held = false;
  let generation = 0;
  let onCheck = () => {};
  const owner = { dataOwnerId: OWNER, ownerGeneration: 1 };
  // Applying a Skill does not query the account database. Its identity is pinned.
  const database: CurrentDbClientSnapshot = { userId: OWNER, clientEpoch: 1, client: {} as CurrentDbClientSnapshot['client'] };
  const scope = captureHostLearnStorage({
    profileDir: profile,
    getDatabase: () => database,
    readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => generation,
    assertWritable: () => {
      if (held) throw holdError('Desktop owns the profile');
      onCheck();
    },
    log: { info() {}, warn() {} },
    maskPath: value => value,
  }, owner);
  assert.ok(scope);
  const proposal = path.join(scope.staging.stagingRoot(), RUN + '.apply', SKILL);
  fs.mkdirSync(proposal, { recursive: true });
  fs.writeFileSync(path.join(proposal, 'SKILL.md'), MATERIAL);
  fs.writeFileSync(path.join(proposal, '.env'), 'unreviewed text');
  prepare?.(proposal);
  const reviewedProposalFingerprint = computeProposalFingerprint((await scope.staging.collectProposalFiles(proposal)).files);
  const installed = ['.agents', '.claude', '.codex'].map(root => path.join(home, root, 'skills', SKILL));
  if (setup) installed.forEach((dir, index) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'Original ' + index);
  });
  const apply = createHostLearnApply(scope, 'local-author');
  return {
    home, profile, proposal, installed,
    async install(recheckTarget: LearnApplyContext['recheckTarget'] = async () => {}) {
      const lease = await acquireSharedSkillMutationLease([SKILL], undefined, { beforeAttempt: scope.assertWrite });
      assert.ok(lease);
      try {
        return await lease.run(() => apply({ proposalDir: proposal, skillName: SKILL, provenance }, {
          lease, reviewedProposalFingerprint, recheckTarget,
        }));
      } finally {
        await lease();
      }
    },
    hold() { held = true; generation++; },
    release() { held = false; },
    onCheck(check: () => void) { onCheck = check; },
  };
}

function skillContents(dir: string) {
  return fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
}

test('Learn installs reviewed bytes and backs up real Claude and Codex directories with provenance', async t => {
  const f = await fixture(t);
  const [target, claude, codex] = f.installed;
  const receipt = await f.install();
  assert.equal(skillContents(target), MATERIAL);
  assert.equal(fs.existsSync(path.join(target, '.env')), false);
  assert.equal(fs.realpathSync.native(claude), target);
  assert.equal(fs.realpathSync.native(codex), target);
  const backups = ownerScopedPath(f.profile, OWNER, 'learn', 'backups');
  const prior = fs.readdirSync(backups).map(file => skillContents(path.join(backups, file))).sort();
  assert.deepEqual(prior, ['Original 1', 'Original 2']);
  assert.ok(receipt.replacedBackupPath?.startsWith(backups + path.sep));
  const manifest = await registryService.readManifest(SKILL, { readOnly: true });
  assert.deepEqual(manifest?.installs[target]?.provenance, provenance);
  assert.equal(manifest?.installs[target]?.origin, 'learned');
  assert.equal(skillContents(f.proposal), MATERIAL);
});

test('Learn rolls back real legacy directories if final switch fails before durable intent', async t => {
  const f = await fixture(t);
  const [target, claude] = f.installed;
  let plantedFailure = false;
  f.onCheck(() => {
    if (!plantedFailure && !fs.existsSync(claude) && fs.existsSync(target)) {
      plantedFailure = true;
      throw new Error('fixture failure between legacy switches');
    }
  });
  await assert.rejects(f.install(), /fixture failure/);
  assert.deepEqual(f.installed.map(skillContents), ['Original 0', 'Original 1', 'Original 2']);
  assert.equal(skillContents(f.proposal), MATERIAL);
  assert.equal(await registryService.readManifest(SKILL, { readOnly: true }), null);
  await f.install();
  assert.equal(skillContents(target), MATERIAL);
});

test('Learn rechecks target review and hold while waiting inside the registry lock', async t => {
  const f = await fixture(t);
  await assert.rejects(f.install(async () => { throw new Error('target changed after review'); }), /target changed/);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const installing = f.install(async () => {
    entered.resolve();
    await release.promise;
  });
  const rejected = assert.rejects(installing, { code: 'PRECONDITION_FAILED' });
  await Promise.race([entered.promise, installing]);
  f.hold();
  release.resolve();
  await rejected;
  assert.deepEqual(f.installed.map(skillContents), ['Original 0', 'Original 1', 'Original 2']);
  assert.equal(await registryService.readManifest(SKILL, { readOnly: true }), null);
  f.release();
  const errors: unknown[] = [];
  await recoverSkillInstalls(OWNER, () => {}, error => errors.push(error));
  assert.deepEqual(errors, []);
  assert.deepEqual(f.installed.map(skillContents), ['Original 0', 'Original 1', 'Original 2']);
});

test('Learn refuses content that changed since review even when the size is unchanged', async t => {
  const f = await fixture(t, false);
  fs.writeFileSync(path.join(f.proposal, 'SKILL.md'), MATERIAL.replace('reviewed', 'modified'));
  await assert.rejects(f.install(), { code: 'LEARN_INVALID_STATE' });
  assert.equal(fs.existsSync(f.installed[0]), false);
  assert.equal(await registryService.readManifest(SKILL, { readOnly: true }), null);
});

test('Learn rolls back a verified Claude projection and archives its original directory on success', async t => {
  const f = await fixture(t);
  const [target, claude] = f.installed;
  fs.rmSync(target, { recursive: true });
  const originalLink = path.relative(path.dirname(target), claude);
  fs.symlinkSync(process.platform === 'win32' ? claude : originalLink, target,
    process.platform === 'win32' ? 'junction' : 'dir');
  const link = fs.readlinkSync(target);
  let failure = true;
  f.onCheck(() => {
    if (failure && !fs.existsSync(claude) && fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })?.isDirectory()) {
      failure = false;
      throw new Error('fixture failure after replacing the projection');
    }
  });
  await assert.rejects(f.install(), /fixture failure/);
  assert.equal(fs.readlinkSync(target), link);
  assert.equal(skillContents(target), 'Original 1');
  const result = await f.install();
  assert.equal(skillContents(target), MATERIAL);
  assert.equal(fs.realpathSync.native(claude), target);
  assert.ok(result.replacedBackupPath);
  assert.equal(skillContents(result.replacedBackupPath), 'Original 1');
});

test('Learn rejects a projection to a different Skill before changing files', async t => {
  const f = await fixture(t);
  const [target, claude, codex] = f.installed;
  fs.rmSync(target, { recursive: true });
  fs.symlinkSync(codex, target, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.install(), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.realpathSync.native(target), codex);
  assert.equal(skillContents(claude), 'Original 1');
});

test('Learn installs the reviewed owner execute bit and rejects a post-review mode change', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t, false, proposal => {
    fs.writeFileSync(path.join(proposal, 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  });
  const script = path.join(f.proposal, 'run.sh');
  fs.chmodSync(script, 0o600);
  await assert.rejects(f.install(), { code: 'LEARN_INVALID_STATE' });
  fs.chmodSync(script, 0o700);
  const result = await f.install();
  assert.equal(fs.statSync(path.join(result.absolutePath, 'run.sh')).mode & 0o777, 0o700);
});

test('Learn rejects a byte change hidden by replacement characters in the text preview', async t => {
  const f = await fixture(t, false, proposal => {
    fs.writeFileSync(path.join(proposal, 'notes.txt'), Buffer.from([0xe9, 0x0a]));
  });
  const before = await collectLearnProposalFiles(f.proposal);
  fs.writeFileSync(path.join(f.proposal, 'notes.txt'), Buffer.from([0xea, 0x0a]));
  const after = await collectLearnProposalFiles(f.proposal);
  assert.equal(before.files.find(file => file.relPath === 'notes.txt')?.text,
    after.files.find(file => file.relPath === 'notes.txt')?.text);
  assert.notEqual(computeProposalFingerprint(before.files), computeProposalFingerprint(after.files));
  await assert.rejects(f.install(), { code: 'LEARN_INVALID_STATE' });
});
