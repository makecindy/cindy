import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { diagnostic } from './diagnostics.mts';
import { packageFile } from './launchagent-plist.mts';

type Run = (file: string, args: string[]) => string;
type Carrier = { path: string; payload: string; sha256: string; nested?: { archiveSha256: string; root: string } };
type Ticket = { log: string; sha256: string; submission: string; submissionId: string };
export type Policy = { commit: string; runId: string; version: string; region: 'global' | 'cn'; arch: 'arm64' | 'x64';
  payloadSha256: string; signers: Record<string, { team: string; identifier: string }>;
  carrier?: Carrier; ticket?: Ticket; desktop?: { app: string; sha256: string; main: string; signers: Policy['signers'] } };
const blocked = (message: string): never => { throw Object.assign(new Error(message), { blocked: true }); };
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

async function inspectFile(file: string) {
  const hash = createHash('sha256');
  let magic = '';
  for await (const bytes of createReadStream(file)) {
    if (!magic) magic = bytes.subarray(0, 4).toString('hex');
    hash.update(bytes);
  }
  return { digest: hash.digest('hex'), macho: /^(feedfa(ce|cf)|(ce|cf)faedfe|cafebab(e|f)|(be|bf)bafeca)$/.test(magic) };
}

export async function inventory(directory: string) {
  const root = realpathSync(directory);
  const rows: unknown[][] = [], binaries: string[] = [], bundles: string[] = [];
  async function visit(relative: string) {
    const file = path.join(root, relative), stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(file);
      assert(!path.isAbsolute(target) && realpathSync(file).startsWith(root + path.sep), 'Link outside payload');
      rows.push([relative, 'link', target]);
    } else if (stat.isDirectory()) {
      if (relative.endsWith('.app')) bundles.push(relative);
      rows.push([relative, 'dir', stat.mode & 0o111]);
      for (const name of readdirSync(file).sort()) await visit(path.posix.join(relative, name));
    } else {
      assert(stat.isFile(), 'Unexpected payload entry');
      const { digest, macho } = await inspectFile(file);
      rows.push([relative, 'file', stat.mode & 0o111, digest]);
      if (macho) binaries.push(relative);
    }
  }
  await visit('');
  return { digest: sha(JSON.stringify(rows)), binaries, bundles };
}

const native: Run = (file, args) => {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 4 << 20 });
  assert(!result.error && result.status === 0, 'Apple verification tool rejected input');
  return result.stdout + result.stderr;
};

function extractInScratch(run: Run, scratch: string, tool: string, args: string[]) {
  const profile = '(version 1) (allow default) (deny network*) (deny file-write*) (allow file-write* (subpath (param "SCRATCH")))';
  run('/usr/bin/sandbox-exec', ['-D', 'SCRATCH=' + scratch, '-p', profile,
    '/usr/bin/env', 'TMPDIR=' + scratch, tool, ...args]);
}

async function verifyCarrier(carrier: Carrier, digest: string, run: Run) {
  const file = realpathSync(carrier.path), ext = path.extname(file);
  assert(['.pkg', '.dmg', '.app'].includes(ext));
  assert.equal(ext === '.app' ? (await inventory(file)).digest : (await inspectFile(file)).digest, carrier.sha256);
  run('/usr/bin/xcrun', ['stapler', 'validate', file]);
  const assessment = ext === '.dmg' ? ['--type', 'open', '--context', 'context:primary-signature']
    : ['--type', ext === '.pkg' ? 'install' : 'execute'];
  run('/usr/sbin/spctl', ['--assess', ...assessment, file]);
  const scratch = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'host-ticket-'));
  const mount = path.join(scratch, 'mount');
  let mounted = false;
  try {
    let root = file;
    if (ext === '.pkg') {
      root = path.join(scratch, 'expanded');
      extractInScratch(run, scratch, '/usr/sbin/pkgutil', ['--expand-full', file, root]);
      assert(lstatSync(root).isDirectory(), 'Invalid expanded package root');
    } else if (ext === '.dmg') {
      root = mount;
      mkdirSync(root);
      run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', root, file]);
      mounted = true;
    }
    let payload = realpathSync(path.resolve(root, carrier.payload));
    assert(payload === realpathSync(root) || payload.startsWith(realpathSync(root) + path.sep));
    if (carrier.nested) {
      assert.equal((await inspectFile(payload)).digest, carrier.nested.archiveSha256);
      const inside = path.join(scratch, 'inner');
      mkdirSync(inside);
      extractInScratch(run, inside, '/usr/bin/tar', ['-xf', payload, '-C', inside]);
      payload = realpathSync(path.resolve(inside, carrier.nested.root));
      assert(payload === realpathSync(inside) || payload.startsWith(realpathSync(inside) + path.sep));
    }
    assert.equal((await inventory(payload)).digest, digest, 'Notarized payload differs');
  } finally {
    if (mounted) run('/usr/bin/hdiutil', ['detach', mount]);
    rmSync(scratch, { recursive: true, force: true });
  }
}

function verifySignatures(root: string, actual: Awaited<ReturnType<typeof inventory>>, signers: Policy['signers'], main: string,
  archName: string, contents: TicketRow[] | null, run: Run) {
  assert(actual.binaries.includes(main));
  assert.deepEqual([...actual.binaries].sort(), Object.keys(signers).sort());
  for (const bundle of actual.bundles) run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '--all-architectures', path.join(root, bundle)]);
  for (const name of actual.binaries) {
    const file = packageFile(root, name), { team, identifier } = signers[name];
    assert(/^[A-Z0-9]{10}$/.test(team) && /^[\w.-]+$/.test(identifier));
    const requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "' + team + '" and identifier "' + identifier + '"';
    run('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', '-R=' + requirement, file]);
    const archs = run('/usr/bin/lipo', ['-archs', file]).trim().split(/\s+/);
    if (name === main) assert(archs.includes(archName === 'x64' ? 'x86_64' : archName));
    for (const arch of archs) {
      assert(/^[a-zA-Z0-9_]+$/.test(arch));
      if (!contents) continue;
      const info = run('/usr/bin/codesign', ['-d', '--verbose=4', '--arch', arch, file]);
      const cdhash = /^CDHash=([0-9a-f]{40})$/m.exec(info)?.[1];
      const algorithm = /^Hash type=(\w+)/m.exec(info)?.[1];
      assert(cdhash && algorithm && contents.some(row => row.arch === arch && row.cdhash === cdhash
        && row.digestAlgorithm.toLowerCase().replaceAll('-', '') === algorithm), 'Missing Host ticket slice');
    }
  }
}

type TicketRow = { arch: string; digestAlgorithm: string; cdhash: string };
export async function verifyHost(root: string, policy: Policy, run: Run) {
  assert(['arm64', 'x64'].includes(policy.arch) && ['global', 'cn'].includes(policy.region) && policy.version);
  assert(/^[0-9a-f]{40}$/.test(policy.commit) && /^\d+$/.test(policy.runId));
  const release = JSON.parse(readFileSync(packageFile(root, 'release.json'), 'utf8'));
  assert.equal(release.platform, 'darwin');
  for (const key of ['region', 'arch', 'version', 'commit', 'runId'] as const) assert.equal(release[key], policy[key]);
  const actual = await inventory(root);
  assert.equal(actual.digest, policy.payloadSha256, 'Wrong release payload');
  let contents: TicketRow[] = [];
  if (policy.ticket) {
    const ticket = policy.ticket, raw = readFileSync(ticket.log);
    assert.equal(sha(raw), ticket.sha256);
    const log = JSON.parse(raw.toString());
    assert.equal(log.status, 'Accepted');
    assert(log.jobId && log.jobId === ticket.submissionId);
    assert.equal(log.sha256, (await inspectFile(ticket.submission)).digest);
    assert(Array.isArray(log.ticketContents));
    contents = log.ticketContents;
  }
  verifySignatures(root, actual, policy.signers, 'bin/node', policy.arch, policy.ticket ? contents : null, run);
  if (policy.carrier) await verifyCarrier(policy.carrier, actual.digest, run);
  else if (!policy.ticket) blocked('Missing independent Host notarization evidence');
}

export async function verifyRelease(root: string, policy: Policy, run: Run) {
  await verifyHost(root, policy, run);
  const desktop = policy.desktop ?? blocked('Missing matching Desktop');
  assert(path.extname(desktop.app) === '.app');
  const actual = await inventory(desktop.app);
  assert.equal(actual.digest, desktop.sha256);
  verifySignatures(desktop.app, actual, desktop.signers, desktop.main, policy.arch, null, run);
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--all-architectures', desktop.app]);
  run('/usr/bin/xcrun', ['stapler', 'validate', desktop.app]);
  run('/usr/sbin/spctl', ['--assess', '--type', 'execute', desktop.app]);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.platform !== 'darwin' || process.env.CI !== 'true' || os.userInfo().username !== 'cindy-qualification'
        || !process.argv[4]) blocked('Isolated verifier and pinned policy required');
    const policy = readFileSync(process.argv[3]);
    assert.equal(sha(policy), process.argv[4]);
    const spec: Policy = JSON.parse(policy.toString());
    await verifyRelease(realpathSync(process.argv[2]), spec, native);
    console.log(JSON.stringify(diagnostic({ status: 'passed', stage: 'notarization', commit: spec.commit,
      region: spec.region, arch: spec.arch, artifactSha256: spec.payloadSha256 })));
  } catch (e) {
    const missing = (e as { blocked?: boolean }).blocked;
    console.log(JSON.stringify(diagnostic({ status: missing ? 'blocked' : 'failed', stage: 'notarization' })));
    process.exitCode = missing ? 4 : 5;
  }
}
