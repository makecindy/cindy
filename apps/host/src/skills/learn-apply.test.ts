import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { LearnController, type LearnApplyContext } from '../../../desktop/src/main/learn-host/controllerCore.js';
import { collectLearnProposalFiles } from '../../../desktop/src/main/learn-host/stagingCore.js';
import { computeProposalFingerprint } from '../../../desktop/src/main/learn-host/stagingValidation.pure.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { acquireSharedSkillMutationLease } from '../../../desktop/src/main/skillhub/sharedMutationLease.js';
import { computeTwoDirDiff } from '../../../desktop/src/main/skillhub/snapshot.js';
import { getSkillInstallLockOwner, tryAcquireSkillInstallLock } from '../../../desktop/src/main/skillhub/installLock.js';
import { registryService } from '../../../desktop/src/main/skillhub/registry/index.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { recoverSkillInstalls } from '../../../desktop/src/main/skillhub/installTransaction.js';
import type { LearnProvenance } from '../../../desktop/src/shared/learnTypes.js';
import { captureHostLearnStorage } from '../agent/learn-storage.js';
import { holdError } from '../agent/profile-hold.js';
import { installDevRenumbering } from '../test-support/renumber-dev.js';
import { slowFsScaledTimeout } from '../test-support/slow-fs-timeout.js';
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
    home, profile, proposal, installed, scope, apply,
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

test('Learn without legacy directories writes a rollback-compatible version 1 receipt', async t => {
  const f = await fixture(t, false);
  const journal = path.join(f.profile, 'skillhub', 'install-switches');
  const versions = new Set<number>();
  f.onCheck(() => {
    if (!fs.existsSync(journal)) return;
    for (const name of fs.readdirSync(journal)) {
      if (!name.endsWith('.json')) continue;
      const receipt = JSON.parse(fs.readFileSync(path.join(journal, name), 'utf8'));
      versions.add(receipt.version);
      assert.equal(receipt.legacyLearn, undefined);
    }
  });
  await f.install();
  assert.deepEqual([...versions], [1]);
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

async function upgradedReview(t: TestContext) {
  const binary = Buffer.from([0, 1, 2, 3]);
  const f = await fixture(t, false, dir => fs.writeFileSync(path.join(dir, 'example.bin'), binary));
  const stage = f.scope.staging.stagingDirForRun(RUN);
  fs.renameSync(path.dirname(f.proposal), stage);
  const proposal = path.join(stage, SKILL);
  const history = path.join(f.scope.root, 'runs.json');
  const binaryHash = createHash('sha256').update(binary).digest('hex');
  const legacy = createHash('sha256')
    .update(`example.bin\0${binary.length}\0binary:${binaryHash}\0SKILL.md\0${Buffer.byteLength(MATERIAL)}\0${MATERIAL}\0`)
    .digest('hex');
  const updatedAt = Date.now();
  fs.writeFileSync(history, JSON.stringify({ schemaVersion: 1, runs: [{
    runId: RUN, status: 'awaiting-review', sourceKind: 'session', input: '', dataOwnerId: OWNER,
    skillName: SKILL, usedSessionEvidence: true, createdAt: updatedAt, updatedAt,
    proposalFingerprint: legacy, reviewedProposalFingerprint: legacy, reviewTargetFingerprint: null,
  }] }));
  const forbidden = async () => assert.fail('review recovery must not start a Learn turn');
  const staging = f.scope.staging;
  const broadcasts: unknown[] = [];
  const controller = new LearnController({
    createSession: forbidden, isTerminalErrorEvent: () => false, search: forbidden, store: f.scope.store,
    broadcast: event => broadcasts.push(event),
    staging: {
      create: staging.createStagingDir, scan: staging.scanStaging, cleanup: staging.cleanupStaging,
      renameProposalDir: staging.renameProposalDir, freezeProposal: staging.freezeProposal,
      collectProposal: staging.collectProposalFiles, unfreezeProposal: staging.unfreezeProposal,
      dirForRun: staging.stagingDirForRun, writeReferenceFiles: staging.writeReferenceFiles,
    },
    applyProposal: f.apply, computeDiff: computeTwoDirDiff, computeTargetFingerprint: async () => 'fixture-target',
    resolveInstalledSkillDir: () => f.installed[0],
    dirExists: async dir => fs.existsSync(dir), readFileText: forbidden, persistUserMessage: forbidden,
    backfillSessionMeta: forbidden, getAppLocale: () => 'zh-CN', getCurrentDataOwnerId: () => OWNER,
    collectProfile: forbidden, getSessionWorkdir: forbidden, getConversationBlock: forbidden,
    getInstalledSkillsIndex: forbidden, logger: { info() {}, warn() {}, error() {} },
  }, {
    tryAcquire: name => tryAcquireSkillInstallLock(name, 'learn-apply'),
    getOwner: getSkillInstallLockOwner,
    acquireShared: name => acquireSharedSkillMutationLease([name], undefined, { beforeAttempt: f.scope.assertWrite }),
  }, null);
  assert.deepEqual(await controller.resume(), new Set([RUN]));
  assert.equal(f.scope.store.get(RUN)?.proposalFingerprint, legacy);
  return { ...f, controller, proposal, history, legacy, updatedAt, broadcasts };
}

test('reopening one stored pre-upgrade Learn proposal upgrades its review and applies it', async t => {
  const f = await upgradedReview(t);
  await assert.rejects(f.controller.apply(RUN), { code: 'LEARN_INVALID_STATE' });
  assert.equal(f.scope.store.get(RUN)?.proposalFingerprint, f.legacy);
  const diff = await f.controller.getProposalDiff(RUN);
  assert.deepEqual(diff.changes.map(file => file.path).sort(), ['SKILL.md', 'example.bin']);
  const reviewed = JSON.parse(fs.readFileSync(f.history, 'utf8')).runs[0];
  assert.equal(reviewed.proposalFingerprint, reviewed.reviewedProposalFingerprint);
  assert.match(reviewed.proposalFingerprint, /^v2:[0-9a-f]{64}$/);
  assert.equal(reviewed.updatedAt, f.updatedAt);
  assert.deepEqual(f.broadcasts, []);
  const installed = await f.controller.apply(RUN);
  assert.equal(skillContents(installed.absolutePath), MATERIAL);
  assert.equal(f.scope.store.get(RUN)?.status, 'applied');
});

test('reopening a stored pre-upgrade Learn proposal rejects a same-size binary change', async t => {
  const f = await upgradedReview(t);
  const before = fs.readFileSync(f.history);
  fs.writeFileSync(path.join(f.proposal, 'example.bin'), Buffer.from([0, 1, 2, 4]));
  await assert.rejects(f.controller.getProposalDiff(RUN), { code: 'LEARN_INVALID_STATE' });
  assert.deepEqual(fs.readFileSync(f.history), before);
  assert.equal(fs.existsSync(f.installed[0]), false);
});

test('an upgraded Learn review rejects an execution-bit change before applying', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await upgradedReview(t);
  await f.controller.getProposalDiff(RUN);
  fs.chmodSync(path.join(f.proposal, 'example.bin'), 0o700);
  await assert.rejects(f.controller.apply(RUN), { code: 'LEARN_INVALID_STATE' });
  assert.equal(f.scope.store.get(RUN)?.status, 'awaiting-review');
  assert.equal(fs.existsSync(f.installed[0]), false);
});

test('Learn recovers committed legacy directories and Claude projection after reboot st_dev drift while rejecting same-run and mid-recovery drift', {
  skip: process.platform === 'win32',
  timeout: slowFsScaledTimeout(15_000, 'same-run rejection and restarted-process reboot st_dev recovery'),
}, async t => {
  const f = await fixture(t);
  const dev = await installDevRenumbering(t, f.home);
  const [target, claude, codex] = f.installed;
  fs.rmSync(target, { recursive: true });
  const originalLink = path.relative(path.dirname(target), claude);
  fs.symlinkSync(originalLink, target, 'dir');

  const journals = path.join(f.profile, 'skillhub', 'install-switches');
  const origRename = fs.renameSync;
  let heldAfterCommit = false;
  const hook = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    origRename(from, to);
    const toStr = String(to);
    if (!heldAfterCommit && path.dirname(toStr) === journals) {
      const receipt = JSON.parse(fs.readFileSync(toStr, 'utf8')) as { entry?: unknown };
      if (receipt.entry) {
        heldAfterCommit = true;
        f.hold();
      }
    }
  });
  await assert.rejects(f.install(), { code: 'PRECONDITION_FAILED' });
  hook.mock.restore();
  assert.equal(heldAfterCommit, true);
  assert.equal(fs.readdirSync(journals).length, 1);

  f.release();
  dev.bump([path.dirname(target), target, path.dirname(claude), path.dirname(codex)]);

  const sameRunErrors: unknown[] = [];
  const sameRunRecovered: string[] = [];
  await recoverSkillInstalls(OWNER, () => {}, error => sameRunErrors.push(error), installed => sameRunRecovered.push(installed));
  assert.equal(sameRunErrors.length, 1);
  assert.deepEqual(sameRunRecovered, []);
  assert.equal(fs.readdirSync(journals).length, 1);

  const modules = [
    new URL('../../../desktop/src/main/userDataPath.ts', import.meta.url).href,
    new URL('../../../desktop/src/main/skillhub/installTransaction.ts', import.meta.url).href,
    new URL('../test-support/renumber-dev.ts', import.meta.url).href,
  ];
  const script = [
    'import assert from "node:assert/strict";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    `import { configureUserDataDir, configureAppDataDir } from ${JSON.stringify(modules[0])};`,
    `import { recoverSkillInstalls } from ${JSON.stringify(modules[1])};`,
    `import { installDevRenumbering } from ${JSON.stringify(modules[2])};`,
    `const home = ${JSON.stringify(f.home)};`,
    `const profile = ${JSON.stringify(f.profile)};`,
    `const target = ${JSON.stringify(target)};`,
    `const claude = ${JSON.stringify(claude)};`,
    `const codex = ${JSON.stringify(codex)};`,
    'configureUserDataDir(profile);',
    'configureAppDataDir(path.join(profile, "app"));',
    'const dev = await installDevRenumbering({ after() {} }, home);',
    'dev.bump([path.dirname(target), target, path.dirname(claude), path.dirname(codex)]);',
    'let bumpedMidRecovery = false;',
    'const midErrors = [];',
    `await recoverSkillInstalls(${JSON.stringify(OWNER)}, () => {`,
    '  if (!bumpedMidRecovery && fs.existsSync(path.join(profile, "skillhub", "manifests"))) {',
    '    bumpedMidRecovery = true;',
    '    dev.bump([path.dirname(target)]);',
    '  }',
    '}, error => midErrors.push(error));',
    'assert.equal(bumpedMidRecovery, true);',
    'assert.ok(midErrors.length > 0);',
    'const errors = [];',
    'const recovered = [];',
    `await recoverSkillInstalls(${JSON.stringify(OWNER)}, () => {}, error => errors.push(error), installed => recovered.push(installed));`,
    'assert.deepEqual(errors, []);',
    'assert.deepEqual(recovered, [target]);',
  ].join('\n');
  await promisify(execFile)(process.execPath, [
    '--import', new URL('../loaders/test-region.mjs', import.meta.url).href,
    '--import', 'tsx',
    '--import', new URL('../loaders/register-raw.mjs', import.meta.url).href,
    '--input-type=module', '--eval', script,
  ], {
    env: { ...process.env, HOME: f.home, USERPROFILE: f.home },
    timeout: slowFsScaledTimeout(10_000, 'restarted host learn recovery subprocess'),
  });

  assert.equal(skillContents(target), MATERIAL);
  assert.equal(fs.realpathSync.native(claude), target);
  assert.equal(fs.realpathSync.native(codex), target);
  const backups = ownerScopedPath(f.profile, OWNER, 'learn', 'backups');
  const archived = fs.readdirSync(backups).map(file => skillContents(path.join(backups, file))).sort();
  assert.deepEqual(archived, ['Original 1', 'Original 2']);
  assert.deepEqual(fs.readdirSync(journals), []);
  const lease = await acquireSharedSkillMutationLease([SKILL]);
  assert.ok(lease);
  await lease();
});
