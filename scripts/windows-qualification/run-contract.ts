import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

export const qualificationTargets = ['win32-x64', 'win32-arm64'] as const;
export type QualificationTarget = typeof qualificationTargets[number];
export const qualificationTarget: QualificationTarget = 'win32-x64';
export function isQualificationTarget(value: unknown): value is QualificationTarget {
  return value === 'win32-x64' || value === 'win32-arm64';
}
export function resolveQualificationTarget(target?: string): QualificationTarget {
  const resolved = target ?? qualificationTarget;
  assert.ok(isQualificationTarget(resolved), 'invalid-target');
  return resolved;
}
export function managedStopArtifactName(target: QualificationTarget, region: string): string {
  return target === qualificationTarget
    ? 'windows-managed-stop-' + region
    : 'windows-managed-stop-' + target + '-' + region;
}
export type Outcome = 'passed' | 'blocked' | 'failed';
export type Identity = { runId: string; sid: string; root: string; fileId: string };
export type ProcessId = { pid: number; birth: string };
export type Candidate = { runId: string; attempt: number; commit: string; region: string; host: string; target?: QualificationTarget };
type Seal = { stage: string; detail?: { members: string[]; eof: boolean; lost: number[] } };
export type Lifecycle = Candidate & { status: string; target: string; sha256: string; endpointsWithdrawn: number;
  originalSessionRead: boolean; unrelatedSurvived: boolean; timeline: Seal[] };
export function verifyUpload(c: Candidate, artifact: {name:string;created_at:string;workflow_run:{id:number;head_sha:string}},
  jobs: {run_attempt:number;labels:string[];started_at:string;completed_at:string}[]) {
  assert.equal(artifact.name, managedStopArtifactName(resolveQualificationTarget(c.target), c.region));
  assert.equal(String(artifact.workflow_run.id), c.runId); assert.equal(artifact.workflow_run.head_sha,c.commit);
  const uploaded = Date.parse(artifact.created_at);
  assert.ok(jobs.some(j => j.run_attempt === c.attempt && j.labels.some(l => /^windows-/i.test(l)) &&
    Date.parse(j.started_at) <= uploaded && uploaded <= Date.parse(j.completed_at)), 'artifact-from-another-attempt');
}
export function pair(c: Candidate, origin: Candidate, receipt: Lifecycle) {
  assert.deepEqual(origin, c);
  const target = resolveQualificationTarget(c.target);
  assert.match(c.commit, /^[a-f0-9]{40}$/); assert.match(c.host, /^[a-f0-9]{64}$/);
  assert.match(c.runId, /^[1-9]\d*$/); assert.ok(Number.isSafeInteger(c.attempt) && c.attempt >= 1);
  assert.ok(['cn', 'global'].includes(c.region));
  assert.deepEqual([receipt.runId, receipt.commit, receipt.region, receipt.target, receipt.sha256, receipt.status],
    [c.runId, c.commit, c.region, target, c.host, 'passed']);
  const seals = receipt.timeline.filter(s => ['sealed-h0', 'sealed-h1'].includes(s.stage));
  assert.deepEqual(seals.map(s => s.stage), ['sealed-h0', 'sealed-h1']);
  for (const [i, { detail }] of seals.entries()) {
    assert.ok(detail?.eof === true && Array.isArray(detail.members) && new Set(detail.members).size >= (i ? 2 : 4));
    assert.ok(detail.members.every(id => /^\d+\/\d+$/.test(id))); assert.deepEqual(detail.lost, [0, 0, 0]);
  }
  assert.deepEqual([receipt.endpointsWithdrawn, receipt.originalSessionRead, receipt.unrelatedSurvived], [2, true, true]);
}
export type ProducerRecord = {
  provider: 'gitlab'; project: 'smash/cindy-build'; pipelineId: string; jobId: string;
  artifactName: string; candidate: Candidate; lifecycle: string;
};

export function verifyProducer(record: ProducerRecord, candidate: Candidate, lifecycle: string, pin?: string) {
  assert.equal(typeof pin, 'string', 'Missing independent GitLab producer digest');
  assert.equal(createHash('sha256').update(JSON.stringify(record, null, 2) + '\n').digest('hex'), pin, 'Wrong GitLab producer digest');
  assert.ok(typeof record.jobId === 'string' && /^[1-9]\d*$/.test(record.jobId));
  assert.match(lifecycle, /^[a-f0-9]{64}$/);
  assert.deepEqual(record, {
    provider: 'gitlab', project: 'smash/cindy-build', pipelineId: candidate.runId, jobId: record.jobId,
    artifactName: managedStopArtifactName(resolveQualificationTarget(candidate.target), candidate.region), candidate, lifecycle,
  });
}

export type Snapshot = { owner: Identity; profile: string | null; registry: 'ours' | 'absent' | 'unknown';
  exe: boolean; uninstaller: boolean; writers: ProcessId[] };
export function guard(owner: Identity, profile: string | null, now: Snapshot, allowed: ProcessId[] = []) {
  assert.deepEqual(now.owner, owner, 'ownership-changed');
  assert.equal(now.profile, profile, 'profile-changed');
  assert.notEqual(now.registry, 'unknown', 'foreign-registration');
  for (const p of now.writers) assert.ok(allowed.some(a => a.pid === p.pid && a.birth === p.birth), 'foreign-writer');
}
export type Phase = 'new' | 'installing' | 'installed' | 'removing' | 'removed' | 'reinstalling' | 'reinstalled';
export type State = { phase: Phase; intermediate?: Outcome; reinstallCount: number; installId?: string };
type Ports = { read(): Promise<Snapshot & { installId: string | null }>; save(s: State): Promise<void>; setup(): Promise<void>; uninstall(): Promise<void>;
  qualify(): Promise<void>; version(): Promise<void> };
export async function installation(s: State, ports: Ports) {
  async function phase(value: Phase) { s.phase = value; await ports.save(s); }
  function installed(n: Snapshot) { return n.registry === 'ours' && n.exe && n.uninstaller && n.profile !== null; }
  if (s.intermediate === 'failed') throw Error('uninstall-left-residue');
  if (s.phase === 'new') {
    const n = await ports.read(); assert.ok(n.registry === 'absent' && !n.exe && !n.uninstaller);
    await phase('installing'); await ports.setup();
  }
  if (s.phase === 'installing') { assert.ok(installed(await ports.read()), 'installation-incomplete'); await phase('installed'); }
  if (s.phase === 'installed') {
    await ports.qualify(); assert.ok(installed(await ports.read()));
    await phase('removing'); await ports.uninstall();
  }
  if (s.phase === 'removing') {
    const n = await ports.read();
    s.intermediate = !n.exe && !n.uninstaller && n.registry === 'absent' && n.profile !== null ? 'passed' : 'failed';
    await ports.save(s);
    if (s.intermediate === 'failed') throw Error('uninstall-left-residue');
    await phase('removed');
  }
  if (s.phase === 'removed') {
    const n = await ports.read(); assert.ok(s.intermediate === 'passed' && !n.exe && !n.uninstaller && n.registry === 'absent' && n.profile);
    if (n.installId === null) delete s.installId;
    s.reinstallCount++; await phase('reinstalling'); await ports.setup();
  }
  if (s.phase === 'reinstalling') {
    assert.ok(installed(await ports.read()), 'reinstall-incomplete'); await ports.qualify(); await ports.version(); await phase('reinstalled');
  }
}
export const authRows = ['adoptA', 'denyB', 'copyIsolation', 'ciphertext', 'backupDesktop', 'backupHost', 'aUnchanged',
  'expiredRejected', 'transientPreserved', 'resetAdopted', 'damagedColdWindow'] as const;
export function authResults(observed: Partial<Record<typeof authRows[number], Outcome>>) {
  return Object.fromEntries(authRows.map(k => [k, observed[k] === 'passed' || observed[k] === 'failed' ? observed[k] : 'blocked'])) as Record<typeof authRows[number], Outcome>;
}
export function overall(rows: Outcome[]) {
  return rows.includes('failed') ? 1 : !rows.length || rows.some(x => x !== 'passed') ? 2 : 0;
}
export async function finish(work: () => Promise<void>, cleanup: () => Promise<void>) {
  const errors: unknown[] = [];
  try { await work(); } catch (e) { errors.push(e); }
  try { await cleanup(); } catch (e) { errors.push(e); }
  if (errors.length > 1) throw new AggregateError(errors, 'run-and-finalization-failed', { cause: errors[0] });
  if (errors.length) throw errors[0];
}
