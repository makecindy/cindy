import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  loadDotenv, parseCodesignTeamIdentifier, readMacNotaryLog, resolveAppleIdentity, signMacCode, submitMacArchive,
} from '../../apps/desktop/scripts/ci/lib.mjs';
import { applyMacSigningConfigToEnv } from '../../apps/desktop/scripts/ci/release-regions.mjs';
import { inventory, verifyHost, verifyRelease, type Policy } from '../macos-qualification/verify-candidate.mts';
import { digest } from '../windows-qualification/package-checks.ts';
import { acceptance, checkEmbeddedHost, checkManagedHost, endorseManagedHost, formal, issued, type Receipt } from './embedded.mts';
import { execute, output, pin, prepare, publish, stage, verified, type Build, type Input, type Runner } from './common.mts';

type Desktop = { app: string; main: string; sha256: string; identifier: string };
type Qa = { directory: string; app: string };
type Mac = Build & { team: string; desktop?: Desktop; qa?: Qa };
type MacPolicy = Input & { team: string; signed: string; receiptSha256: string; desktop: Desktop; qa?: Qa };
type Apple = ReturnType<typeof resolveAppleIdentity> & { applePassword: string };
type Dependencies = { run: Runner; identity: Apple; notary: NonNullable<Parameters<typeof submitMacArchive>[2]> };

const allowJit = 'com.apple.security.cs.allow-jit';
const loadThirdPartyModules = 'com.apple.security.cs.disable-library-validation';
const vendorEntitlements = [allowJit, loadThirdPartyModules, 'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.automation.apple-events', 'com.apple.security.device.audio-input'];
const nodeEntitlements = [allowJit, loadThirdPartyModules], jitEntitlements = [allowJit];
const vendorEngine = /^resources\/harnesses\/(?:claude-code|codex-package)-bin\//;
const vendorJitProgram = /\/(?:claude|codex|codex-code-mode-host)$/;
const piProgram = /^resources\/harnesses\/pi-bin\/[^/]+\/pi$/;

function readEntitlements(root: string, name: string, run: Runner) {
  const info = run('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', path.join(root, name)]);
  if (!info.includes('<plist')) return [];
  const body = /<plist[^>]*>\s*(?:<dict\s*\/>|<dict>([\s\S]*)<\/dict>)\s*<\/plist>/.exec(info);
  assert(body, 'Unreadable entitlements: ' + name);
  const keys: string[] = [];
  const rest = (body[1] ?? '').replace(/<key>([\w.-]+)<\/key>\s*<true\s*\/>/g, (_, key: string) => { keys.push(key); return ''; });
  assert(!rest.trim(), 'Unexpected entitlement value: ' + name);
  return keys.sort();
}

function plannedEntitlements(root: string, name: string, run: Runner) {
  if (name === 'bin/node') return nodeEntitlements;
  const pi = piProgram.test(name);
  if (!pi && !vendorEngine.test(name)) return [];
  const original = readEntitlements(root, name, run);
  const unknown = original.filter(key => !(pi ? jitEntitlements : vendorEntitlements).includes(key));
  assert(!unknown.length, 'Unexpected vendor entitlement: ' + name + ' ' + unknown.join(' '));
  if (pi) return jitEntitlements;
  assert(!vendorJitProgram.test(name) || original.includes(allowJit), 'Missing vendor entitlement: ' + name);
  return original;
}

async function entitlementsFile(out: string, name: string, keys: string[]) {
  const file = path.join(out, name);
  await writeFile(file, '<plist version="1.0"><dict>' + keys.map(key => '<key>' + key + '</key><true/>').join('') + '</dict></plist>');
  return ['--entitlements', file];
}

function signers(root: string, names: string[], team: string, run: Runner, host: boolean): Policy['signers'] {
  return Object.fromEntries(names.map(name => {
    const info = run('/usr/bin/codesign', ['-d', '--verbose=4', path.join(root, name)]);
    const identifier = /^Identifier=([\w.-]+)$/m.exec(info)?.[1];
    assert(identifier && parseCodesignTeamIdentifier(info) === team, 'Unexpected Apple identity: ' + name);
    if (host) assert(/^CodeDirectory .*flags=.*\bruntime\b/m.test(info) && /^Timestamp=.+/m.test(info), 'Missing runtime or timestamp');
    const requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "' +
      team + '" and identifier "' + identifier + '"';
    run('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', '-R=' + requirement, path.join(root, name)]);
    return [name, { team, identifier }];
  }));
}

async function trustDesktop({ app, main, sha256, identifier }: Desktop, team: string, run: Runner) {
  assert(path.isAbsolute(app));
  const original = await inventory(app);
  assert.equal(original.digest, sha256);
  const trusted = signers(app, original.binaries, team, run, false);
  assert(trusted[main] && trusted[main].identifier === identifier);
  return { app, main, sha256, signers: trusted };
}

function trustHost(root: string, names: string[], team: string, run: Runner) {
  const trusted = signers(root, names, team, run, true);
  assert.equal(trusted['bin/node'].identifier, 'com.xd.cindy.host.node');
  return trusted;
}

function relocate(policy: Policy, qa?: Qa) {
  if (!qa) return;
  assert(path.isAbsolute(qa.directory) && path.isAbsolute(qa.app) && qa.app.endsWith('.app'));
  policy.ticket!.log = path.join(qa.directory, path.basename(policy.ticket!.log));
  policy.ticket!.submission = path.join(qa.directory, path.basename(policy.ticket!.submission));
  policy.desktop!.app = qa.app;
}

export async function mac(config: Mac, { run, identity, notary }: Dependencies, kind = acceptance) {
  assert(identity.applePassword && /^[A-Z0-9]{10}$/.test(config.team) && identity.teamId === config.team);
  const { team } = config;
  if (!config.desktop || kind === formal) assert.deepEqual(Object.keys(config).sort(), ['inventorySha256', 'out', 'release', 'root', 'team'],
    'Signing a Host without Desktop accepts no other fields');
  const desktop = config.desktop && await trustDesktop(config.desktop, team, run);
  const { out, root, finish, electron } = await prepare(config, 'darwin');
  if (!desktop) await checkManagedHost(root, config.release, config.inventorySha256);
  const before = await inventory(root);
  for (const name of ['bin/node', electron, 'resources/native/vec0.dylib', 'resources/native/cindy-tree-observer'])
    assert(before.binaries.includes(name), 'Missing Mach-O: ' + name);
  const jit = await entitlementsFile(out, 'jit.plist', jitEntitlements), node = await entitlementsFile(out, 'node.plist', nodeEntitlements);
  const planned = new Map(before.binaries.map(name => [name, plannedEntitlements(root, name, run)]));
  for (const app of before.bundles) {
    const main = app + '/Contents/MacOS/' + path.basename(app, '.app');
    assert(planned.has(main), 'Missing Mach-O: ' + main);
    planned.set(main, jitEntitlements);
  }
  const bundles = new Set(before.bundles);
  for (const name of before.binaries) {
    for (let dir = path.dirname(name); dir !== '.'; dir = path.dirname(dir)) {
      if (/\.(framework|xpc|appex)$/.test(dir)) bundles.add(dir);
    }
    const id = name === 'bin/node' ? 'node' : createHash('sha256').update(name).digest('hex').slice(0, 24);
    const keys = planned.get(name)!;
    const entitlements = keys === nodeEntitlements ? node : keys === jitEntitlements ? jit : keys.length ? ['--preserve-metadata=entitlements'] : [];
    const options = ['--identifier', 'com.xd.cindy.host.' + id, ...entitlements];
    signMacCode(path.join(root, name), identity, options, run);
  }
  for (const bundle of [...bundles].sort((a, b) => b.length - a.length)) {
    signMacCode(path.join(root, bundle), identity, bundle.endsWith('.app') ? jit : [], run);
    run('/usr/bin/codesign', ['--verify', '--strict', '--deep', path.join(root, bundle)]);
  }
  for (const [name, keys] of planned)
    assert.deepEqual(readEntitlements(root, name, run), [...keys].sort(), 'Wrong entitlements after signing: ' + name);
  await finish(new Set(before.binaries));
  const signed = await inventory(root);
  assert.deepEqual(signed.binaries, before.binaries);
  const hostSigners = trustHost(root, signed.binaries, team, run);
  const submission = path.join(out, 'host.zip'), log = path.join(out, 'notary-log.json');
  run('/usr/bin/ditto', ['-c', '-k', '--keepParent', root, submission]);
  const accepted = submitMacArchive(submission, identity, notary);
  assert(accepted.id, 'Missing Apple submission ID');
  await publish(out, 'notary-submission.json', accepted);
  await writeFile(log, readMacNotaryLog(accepted.id, identity, notary), { flag: 'wx' });
  const policy: Policy = {
    ...config.release, payloadSha256: signed.digest, signers: hostSigners,
    ticket: { log, submission, submissionId: accepted.id, sha256: await digest(log) },
  };
  if (!desktop) {
    await verifyHost(root, policy, run);
    await publish(out, 'host.zip', null);
    await publish(out, 'notary-log.json', null);
    return endorseManagedHost(out, config.release, signed.digest, kind);
  }
  policy.desktop = desktop;
  await verifyRelease(root, policy, run);
  relocate(policy, config.qa);
  await publish(out, 'host.zip', null);
  return publish(out, 'releasePolicy.json', policy);
}

export async function macRelease(config: Mac, { notary, ...tools }: Dependencies) {
  const logger = new console.Console(process.stderr);
  const receiptSha256 = await mac(config, { ...tools, notary: { logger, ...notary } }, formal), file = path.join(config.out, formal.receipt);
  await pin(file, receiptSha256);
  const { inventorySha256 }: Receipt = JSON.parse(await readFile(file, 'utf8'));
  logger.log(formal.notice + '\n' + formal.receipt + ' SHA256', receiptSha256);
  return inventorySha256;
}

export async function macPolicy(config: MacPolicy, run: Runner) {
  const { team, release } = config;
  assert(/^[A-Z0-9]{10}$/.test(team) && path.isAbsolute(config.signed));
  const { receipt, purpose } = issued(config.signed);
  const root = path.join(config.signed, 'host'), signing = { file: path.join(config.signed, receipt), sha256: config.receiptSha256 };
  await pin(signing.file, signing.sha256);
  const { inventorySha256, payloadSha256, ...issue }: Receipt = JSON.parse(await readFile(signing.file, 'utf8'));
  assert.equal(issue.purpose, purpose, 'Receipt renamed');
  await pin(path.join(root, 'SHA256SUMS.json'), inventorySha256);
  await verified(root, release, 'darwin');
  const host = await inventory(root);
  assert.equal(host.digest, payloadSha256, 'Host changed after signing');
  const desktop = await trustDesktop(config.desktop, team, run);
  await checkEmbeddedHost(desktop.app, root, release, inventorySha256);
  const submission = path.join(config.signed, 'host.zip'), log = path.join(config.signed, 'notary-log.json');
  const accepted = JSON.parse(await readFile(path.join(config.signed, 'notary-submission.json'), 'utf8'));
  const policy: Policy = {
    ...release, payloadSha256: host.digest, signers: trustHost(root, host.binaries, team, run),
    ticket: { log, submission, submissionId: accepted.id, sha256: await digest(log) }, desktop,
  };
  await verifyRelease(root, policy, run);
  relocate(policy, config.qa);
  const out = await output(config);
  await stage(signing, path.join(out, receipt));
  return publish(out, 'releasePolicy.json', policy);
}

function signingMachine(): Dependencies {
  assert.equal(process.platform, 'darwin');
  return { run: execute, identity: { ...resolveAppleIdentity(), applePassword: process.env.APPLE_APP_PASSWORD ?? '' }, notary: {} };
}

export function signMac(config: Mac) {
  return mac(config, signingMachine());
}

export function signMacRelease(config: Mac) {
  loadDotenv(undefined, { refreshReleaseConfig: false });
  applyMacSigningConfigToEnv(config.release.region);
  return macRelease(config, signingMachine());
}

export function signMacPolicy(config: MacPolicy) {
  assert.equal(process.platform, 'darwin');
  return macPolicy(config, execute);
}
