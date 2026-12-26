import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  parseCodesignTeamIdentifier, readMacNotaryLog, resolveAppleIdentity, signMacCode, submitMacArchive,
} from '../../apps/desktop/scripts/ci/lib.mjs';
import { inventory, verifyRelease, type Policy } from '../macos-qualification/verify-candidate.mts';
import { digest } from '../windows-qualification/package-checks.ts';
import { execute, prepare, publish, type Build, type Runner } from './common.mts';

type Mac = Build & {
  team: string;
  desktop: { app: string; main: string; sha256: string; identifier: string };
  qa?: { directory: string; app: string };
};
type Apple = ReturnType<typeof resolveAppleIdentity> & { applePassword: string };
type Dependencies = { run: Runner; identity: Apple; notary: NonNullable<Parameters<typeof submitMacArchive>[2]> };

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

export async function mac(config: Mac, { run, identity, notary }: Dependencies) {
  assert(identity.applePassword && /^[A-Z0-9]{10}$/.test(config.team) && identity.teamId === config.team);
  const { desktop, team } = config;
  assert(path.isAbsolute(desktop.app));
  const original = await inventory(desktop.app);
  assert.equal(original.digest, desktop.sha256);
  const desktopSigners = signers(desktop.app, original.binaries, team, run, false);
  assert(desktopSigners[desktop.main] && desktopSigners[desktop.main].identifier === desktop.identifier);
  const { out, root, finish, electron } = await prepare(config, 'darwin');
  const before = await inventory(root);
  for (const name of ['bin/node', electron, 'resources/native/vec0.dylib', 'resources/native/cindy-tree-observer'])
    assert(before.binaries.includes(name), 'Missing Mach-O: ' + name);
  const entitlement = path.join(out, 'jit.plist');
  await writeFile(entitlement, '<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>');
  const jit = ['--entitlements', entitlement];
  const bundles = new Set(before.bundles);
  for (const name of before.binaries) {
    for (let dir = path.dirname(name); dir !== '.'; dir = path.dirname(dir)) {
      if (/\.(framework|xpc|appex)$/.test(dir)) bundles.add(dir);
    }
    const id = name === 'bin/node' ? 'node' : createHash('sha256').update(name).digest('hex').slice(0, 24);
    const options = ['--identifier', 'com.xd.cindy.host.' + id, ...(name === 'bin/node' ? jit : [])];
    signMacCode(path.join(root, name), identity, options, run);
  }
  for (const bundle of [...bundles].sort((a, b) => b.length - a.length)) {
    signMacCode(path.join(root, bundle), identity, bundle.endsWith('.app') ? jit : [], run);
    run('/usr/bin/codesign', ['--verify', '--strict', '--deep', path.join(root, bundle)]);
  }
  await finish(new Set(before.binaries));
  const signed = await inventory(root);
  assert.deepEqual(signed.binaries, before.binaries);
  const hostSigners = signers(root, signed.binaries, team, run, true);
  assert.equal(hostSigners['bin/node'].identifier, 'com.xd.cindy.host.node');
  const submission = path.join(out, 'host.zip'), log = path.join(out, 'notary-log.json');
  run('/usr/bin/ditto', ['-c', '-k', '--keepParent', root, submission]);
  const accepted = submitMacArchive(submission, identity, notary);
  assert(accepted.id, 'Missing Apple submission ID');
  await publish(out, 'notary-submission.json', accepted);
  await writeFile(log, readMacNotaryLog(accepted.id, identity, notary), { flag: 'wx' });
  const policy: Policy = {
    ...config.release, payloadSha256: signed.digest, signers: hostSigners,
    ticket: { log, submission, submissionId: accepted.id, sha256: await digest(log) },
    desktop: { app: desktop.app, main: desktop.main, sha256: original.digest, signers: desktopSigners },
  };
  await verifyRelease(root, policy, run);
  if (config.qa) {
    assert(path.isAbsolute(config.qa.directory) && path.isAbsolute(config.qa.app) && config.qa.app.endsWith('.app'));
    policy.ticket!.log = path.join(config.qa.directory, path.basename(log));
    policy.ticket!.submission = path.join(config.qa.directory, path.basename(submission));
    policy.desktop!.app = config.qa.app;
  }
  await publish(out, 'host.zip', null);
  return publish(out, 'releasePolicy.json', policy);
}

export function signMac(config: Mac) {
  assert.equal(process.platform, 'darwin');
  return mac(config, { run: execute, identity: { ...resolveAppleIdentity(), applePassword: process.env.APPLE_APP_PASSWORD ?? '' }, notary: {} });
}
