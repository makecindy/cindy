import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { windowsInstallKey } from '../../apps/desktop/src/main/windowsInstallationVersion.ts';
import { auditPackages, auditPe, digest, inventoryOnlyAllowed, machine } from '../windows-qualification/package-checks.ts';
import type { Index } from '../windows-qualification/qualification-run.mts';
import { pair, verifyProducer, type Candidate, type ProducerRecord } from '../windows-qualification/run-contract.ts';
import { output, pin, prepare, publish, stage, verified, type Artifact, type Build, type Input, type Runner } from './common.mts';

type Entry = Index['entries'][number];
type Tools = {
  run: Runner; env: NodeJS.ProcessEnv; tar: string;
  inspect?: Parameters<typeof auditPe>[4];
  lifecycle?: typeof import('../../apps/host/scripts/host-package-windows-lifecycle.ts').runWindowsLifecycle;
};
type Windows = Input & { policy: Index['policy'] };
type Signed = Windows & { host: Artifact; attempt: number };
type Materials = Signed & { setup: Artifact; update: Artifact; installed: string; receipt: Artifact;
  source: { provider: 'gitlab'; producer: Artifact } | { provider: 'github'; artifactId: string } };

const helper = 'resources/tools/windows-atomic-rename/cindy-windows-atomic-rename.exe';
function role(entry: Entry, electron: string) {
  const { area, path: file } = entry;
  if (area === 'setup') return 'setup';
  if (!/\.exe$/i.test(file) && inventoryOnlyAllowed(entry)) return 'inventory-only';
  if (area === 'host') {
    if (file === 'bin/node.exe') return 'node';
    if (file === electron) return 'credential-runtime';
  } else {
    if (file === 'Cindy.exe') return 'desktop';
    if (file === 'Uninstall Cindy.exe') return 'uninstaller';
    if (file === 'resources/cindy-updater.exe') return 'updater';
  }
  return 'helper';
}

async function collect(area: Entry['area'], root: string, electron = '') {
  const entries: Entry[] = [];
  async function visit(file: string, name: string) {
    const stat = await lstat(file);
    assert(!stat.isSymbolicLink(), 'Linked input');
    if (stat.isDirectory()) {
      assert(area !== 'setup');
      for (const part of (await readdir(file)).sort()) await visit(path.join(file, part), path.posix.join(name, part));
      return;
    }
    assert(stat.isFile());
    const pe = await machine(file);
    if (!pe && area !== 'setup' && !/\.(exe|dll|node|sys|ocx)$/i.test(file)) return;
    assert(pe, 'Invalid PE: ' + name);
    const entry = { area, path: name, sha256: await digest(file), role: '' };
    entry.role = role(entry, electron);
    if (['node', 'credential-runtime', 'desktop'].includes(entry.role) || name === helper) assert.equal(pe, 0x8664);
    entries.push(entry);
  }
  await visit(root, area === 'setup' ? path.basename(root) : '');
  if (area === 'installed' || area === 'host') assert(entries.some(e => e.path === helper), 'Missing atomic rename helper');
  if (area === 'host') assert(entries.some(e => e.role === 'credential-runtime') && entries.some(e => e.role === 'node'));
  return entries;
}

function sdk(config: Windows, tools: Tools) {
  assert.equal(config.release.arch, 'x64');
  const file = tools.env.CINDY_QUALIFICATION_SIGNTOOL;
  assert(file && path.isAbsolute(file));
  assert(config.policy && Object.keys(config.policy).length);
  for (const allowed of Object.values(config.policy)) {
    assert(Array.isArray(allowed) && allowed.length);
    for (const publisher of allowed)
      assert(publisher.subject?.trim() && /^[0-9a-f]{64}$/i.test(publisher.fingerprint));
  }
  return file;
}

async function auditHost(root: string, entries: Entry[], config: Windows, tools: Tools) {
  const tool = sdk(config, tools);
  for (const entry of entries) {
    if (entry.role !== 'inventory-only') await auditPe(path.join(root, entry.path), entry, config.policy, tool, tools.inspect);
  }
}

export async function signWindows(config: Windows & Build, tools: Tools) {
  const command = tools.env.CINDY_HOST_WINDOWS_SIGN_CMD;
  assert(command && path.isAbsolute(command), 'Absolute signing command required');
  sdk(config, tools);
  const { out, root, electron, finish } = await prepare(config, 'win32');
  const entries = await collect('host', root, electron);
  const signed = new Set<string>();
  for (const entry of entries) {
    if (entry.role === 'inventory-only') continue;
    assert(Object.hasOwn(config.policy, entry.role), 'Missing publisher policy');
    tools.run(command, [path.join(root, entry.path)]);
    signed.add(entry.path);
  }
  const after = await collect('host', root, electron);
  assert.deepEqual(after.map(e => e.path), entries.map(e => e.path));
  await auditHost(root, after, config, tools);
  await finish(signed);
  tools.run(tools.tar, ['-czf', path.join(out, 'host.tar.gz'), '-C', root, '.']);
  return publish(out, 'host.tar.gz', null);
}

async function extract(artifact: Artifact, out: string, name: 'update' | 'host', tools: Tools) {
  const archive = path.join(out, name === 'host' ? 'host.tar.gz' : 'update.zip');
  const root = path.join(out, name);
  await stage(artifact, archive);
  await mkdir(root);
  tools.run(tools.tar, ['-xf', archive, '-C', root]);
  await pin(archive, artifact.sha256);
  return root;
}

async function unpack(config: Signed, tools: Tools) {
  sdk(config, tools);
  const { region, commit, runId } = config.release;
  assert(Number.isSafeInteger(config.attempt) && config.attempt > 0);
  const candidate: Candidate = { runId, commit, region, attempt: config.attempt, host: config.host.sha256 };
  const out = await output(config);
  const host = await extract(config.host, out, 'host', tools);
  const { sums, electron } = await verified(host, config.release, 'win32');
  const artifactName = 'windows-managed-stop-' + region;
  const folder = path.join(out, artifactName);
  await mkdir(folder);
  return { candidate, out, host, sums, folder, artifactName, receipt: path.join(folder, 'windows-lifecycle.json'),
    entries: await collect('host', host, electron) };
}

export async function windowsStop(config: Signed, tools: Tools) {
  const { env } = tools;
  assert.equal(env.GITLAB_CI, 'true');
  assert.equal(env.CI_PROJECT_PATH, 'smash/cindy-build');
  assert.equal(env.CI_PIPELINE_ID, config.release.runId);
  assert.equal(env.CINDY_HOST_COMMIT, config.release.commit);
  assert.equal(env.DESKTOP_REGION, config.release.region);
  const jobId = env.CI_JOB_ID;
  assert(jobId && /^[1-9]\d*$/.test(jobId));
  const { candidate, folder, host, receipt, artifactName, entries } = await unpack(config, tools);
  await auditHost(host, entries, config, tools);
  const run = tools.lifecycle ?? (await import('../../apps/host/scripts/host-package-windows-lifecycle.ts')).runWindowsLifecycle;
  await run({ ...config.release, root: host, target: 'win32-x64', sha256: candidate.host }, receipt);
  pair(candidate, candidate, JSON.parse(await readFile(receipt, 'utf8')));
  const record: ProducerRecord = { provider: 'gitlab', project: 'smash/cindy-build', pipelineId: candidate.runId,
    jobId, artifactName, candidate, lifecycle: await digest(receipt) };
  return publish(folder, 'producer.json', record);
}

export async function windowsIndex(config: Materials, tools: Tools) {
  const { out, candidate, host, sums, folder, receipt, entries } = await unpack(config, tools);
  const { policy, source, installed } = config;
  const setup = path.join(out, 'Setup.exe');
  await stage(config.receipt, receipt);
  const lifecycle = config.receipt.sha256;
  let gitlab: ProducerRecord | undefined;
  if (source.provider === 'gitlab') {
    const file = path.join(folder, 'producer.json');
    await stage(source.producer, file);
    const record: ProducerRecord = JSON.parse(await readFile(file, 'utf8'));
    verifyProducer(record, candidate, lifecycle, source.producer.sha256);
    gitlab = record;
  } else assert.equal(source.provider, 'github');
  const artifactId = source.provider === 'github' ? source.artifactId : gitlab!.jobId;
  assert(typeof artifactId === 'string' && /^[1-9]\d*$/.test(artifactId));
  const producer = gitlab?.candidate ?? candidate;
  pair(candidate, producer, JSON.parse(await readFile(receipt, 'utf8')));
  await stage(config.setup, setup);
  const update = await extract(config.update, out, 'update', tools);
  entries.push(...await collect('setup', setup), ...await collect('installed', installed), ...await collect('update', update));
  const audit = await auditPackages({ setup, update, installed, host }, entries, policy, sdk(config, tools), tools.inspect);
  assert.equal(audit.status, 'passed', 'Incomplete Windows signature verification');
  assert(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(config.release.version));
  const index: Index = {
    candidate, producer, artifactId, ...(gitlab && { gitlab }), lifecycle, policy, entries,
    setup: config.setup.sha256, update: config.update.sha256, hostFiles: sums, version: config.release.version,
    key: windowsInstallKey(candidate.region === 'cn' ? 'com.xd.cindycn' : 'com.xd.cindy'),
  };
  return publish(out, 'index.json', index);
}
