import { release, stopHost, portClosed, until, type Holder, type Host, type Endpoint } from './recovery.mts';
import { verifyPackagedHost } from '../../apps/host/scripts/host-package-launch.ts';
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, realpathSync } from 'node:fs';
import { auditPackages, auditPe, check, digest, fileArgs, powershell } from './package-checks.ts';
import { probeHelper } from './ntfs-helper.ts';
import { windowsInstallKey } from '../../apps/desktop/src/main/windowsInstallationVersion.ts';
import { authResults, finish, guard, installation, isQualificationTarget, managedStopArtifactName, overall, pair, qualificationTarget, resolveQualificationTarget, verifyUpload, verifyProducer, type ProducerRecord, type Candidate, type Identity, type Lifecycle,
  type Outcome, type ProcessId, type Snapshot, type State } from './run-contract.ts';

type Entry = Parameters<typeof auditPackages>[1][number];
export type Index = { gitlab?: ProducerRecord; candidate: Candidate; version: string; key: string; setup: string; update: string; lifecycle: string;
  hostFiles: Record<string,string>; producer: Candidate; artifactId:string; entries: Entry[]; policy: Parameters<typeof auditPe>[2] };

export async function verifyOrigin(index: Index, receipt: Lifecycle,
  metadata: (route: string) => Promise<Parameters<typeof verifyUpload>[1] & { jobs: Parameters<typeof verifyUpload>[2] }>,
  gitlabPin?: string) {
  pair(index.candidate, index.producer, receipt);
  check(/^[1-9]\d*$/.test(index.artifactId), 'invalid-artifact-id');
  if (gitlabPin !== undefined || index.gitlab !== undefined) {
    check(index.gitlab && index.gitlab.jobId === index.artifactId, 'wrong-gitlab-job');
    verifyProducer(index.gitlab, index.candidate, index.lifecycle, gitlabPin);
    return;
  }
  const meta = await metadata('artifacts/'+index.artifactId);
  const jobs = await metadata('runs/'+index.candidate.runId+'/attempts/'+index.candidate.attempt+'/jobs?per_page=100');
  verifyUpload(index.candidate,meta,jobs.jobs);
}

type PeRow = { area:string; sha256:string; inventory:boolean; signatures:{index:number; fingerprint:string; timestamp:string}[] };
type LockEvidence = { status: string; source?: string; sourceErrorCode?: number; targetOutcome?: string | null; targetErrorCode?: number | null;
  oldHandle?: string; differentParent?: string; crossVolume?: string; reason?: string };
type Journal = State & { owner: Identity; profile: string | null; input: string; hash: string; runId: string; owned?: ProcessId;
  stopAccepted?:boolean; lockId?:string; holder?:Holder; host?:Host; released?:Outcome; stopped?:Outcome; candidate?: Candidate; trust?: PeRow[]; locks?: ReturnType<typeof lockRow>[]; lifecycle?: Outcome; auth?: ReturnType<typeof authResults>;
  cleanup?: Outcome; failed?: boolean; failureReason?: string; plan?: Record<string, string>; cleaning?: boolean; clean?: boolean };
const nativeFailureReasons = new Set(['foreign-writer','registration-changed','installer-changed','installer-failed','interactive-desktop-required']);
const failureReasons = new Set([...nativeFailureReasons,'native-operation-failed','artifact-mismatch','uninstall-left-residue',
  'installation-incomplete','reinstall-incomplete','cleanup-incomplete','changed-cleanup-plan','lock-probe-failed','observation-mismatch']);
const failureReason = (reason: unknown) => typeof reason === 'string' && failureReasons.has(reason) ? reason : 'qualification-failed';
const isHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const asRow = (v: unknown): Outcome => v === 'passed' || v === 'failed' ? v : 'blocked';
const json = async <T,>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8'));
async function exists(f: string) {
  return lstat(f, { bigint: true }).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
}
async function id(f: string) {
  const s = await exists(f);
  if (!s) return null;
  check(path.relative(await realpath(f), path.resolve(f)) === '' && !s.isSymbolicLink() && s.ino > 0n, 'unsafe-path');
  check(s.isDirectory() || (s.isFile() && s.nlink === 1n), 'unsafe-file');
  return s.dev + '/' + s.ino;
}
async function directory(f: string) {
  check(await id(path.dirname(f)), 'unsafe-parent');
  if (!await exists(f)) await mkdir(f);
  check(await id(f), 'unsafe-root');
}
async function put(f: string, value: string) {
  const tmp = f + '.' + crypto.randomUUID();
  await writeFile(tmp, value, { flag: 'wx', mode: 0o600 }); await rename(tmp, f);
}
export async function inventory(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = Object.create(null);
  async function visit(relative: string) {
    const f = path.join(root, relative), identity = await id(f);
    check(identity, 'item-missing'); result[relative] = identity;
    if ((await lstat(f)).isDirectory()) for (const name of await readdir(f)) await visit(path.join(relative, name));
  }
  await visit('.'); return result;
}
export async function removePlanned(root: string, plan: Record<string, string>, recheck: () => Promise<void>, preserveA = false) {
  await recheck(); const now = await inventory(root);
  for (const [name, identity] of Object.entries(now)) check(identity === plan[name], 'changed-cleanup-plan');
  for (const name of Object.keys(now).reverse()) {
    if (preserveA && (name === '.' || name.split(path.sep)[0].toLowerCase() === 'a')) continue;
    const f = path.join(root, name); check(await id(f) === plan[name], 'item-replaced');
    if ((await lstat(f)).isDirectory()) await rmdir(f); else await unlink(f);
  }
  return preserveA ? 2 : 0;
}
export function observedAuth(data: { checks?: ReturnType<typeof authResults>;
  copyReceipt?: { copy?:string; damage?:string; refreshDeltaA?:number; backup?:{desktop?:string;host?:string} }; window?: { cold?: boolean; interactive?: boolean;
  isolated?: boolean; profile?: string; state?: string; exeHash?: string } }, exeHash: string) {
  const rows = authResults(data.checks ?? {}), win = data.window;
  const copy = data.copyReceipt;
  if (copy?.copy !== 'passed' || copy.refreshDeltaA !== 0) rows.copyIsolation = rows.copyIsolation === 'failed' ? 'failed' : 'blocked';
  if (copy?.damage !== 'passed') rows.ciphertext = rows.ciphertext === 'failed' ? 'failed' : 'blocked';
  if (copy?.backup?.desktop !== 'restored') rows.backupDesktop = rows.backupDesktop === 'failed' ? 'failed' : 'blocked';
  if (copy?.backup?.host !== 'primary-missing') rows.backupHost = rows.backupHost === 'failed' ? 'failed' : 'blocked';
  rows.damagedColdWindow = win?.cold === true && win.interactive === true && win.isolated === true &&
    win.profile === 'damaged-C' && win.exeHash === exeHash ? (['signed-out','login-required'].includes(win.state ?? '') ? 'passed' : 'failed') : 'blocked';
  return rows;
}
export const files = ['candidate.json','authenticode.json','locks.ndjson','auth-recovery.json','cleanup.json','qualification.json'];
export function lockRow(area: string, l: LockEvidence) {
  const outcome = l.targetOutcome;
  const targetOutcome = outcome === 'denied' || outcome === 'replaced' || outcome === 'failed' ? outcome : null;
  return { area:area === 'host' ? 'host' : 'installed', status:asRow(targetOutcome === 'failed' ? 'failed' : !targetOutcome && l.status === 'passed' ? 'blocked' : l.status),
    source:l.sourceErrorCode === 32 ? 'passed' : asRow(l.source),targetOutcome,targetDenied:targetOutcome === 'denied',targetErrorCode:Number.isSafeInteger(l.targetErrorCode) ? l.targetErrorCode : null,
    oldHandle:asRow(l.oldHandle),differentParent:asRow(l.differentParent),crossVolume:asRow(l.crossVolume),
    ...(l.reason === 'second-ntfs-volume-missing' ? { reason:l.reason } : {}) };
}
export async function report(dir: string, s?: Journal) {
  const c = s?.candidate, auth = authResults(s?.auth ?? {});
  const locks = (s?.locks ?? []).map(l => lockRow(l.area,l));
  if (c) check(/^[0-9a-f]{40}$/.test(c.commit) && isHash(c.host) && ['cn','global'].includes(c.region) &&
    isQualificationTarget(c.target ?? qualificationTarget) &&
    /^[1-9]\d*$/.test(c.runId) && Number.isSafeInteger(c.attempt),'invalid-candidate-row');
  const pe = (s?.trust ?? []).map(e => {
    check(['setup','installed','update','host'].includes(e.area) && isHash(e.sha256),'invalid-artifact-row');
    return { area:e.area,sha256:e.sha256,inventory:e.inventory === true,signatures:e.signatures.map(t => {
      check(isHash(t.fingerprint.toLowerCase()) && Number.isSafeInteger(t.index),'invalid-signature-row');
      return {index:t.index,fingerprint:t.fingerprint.toLowerCase(),timestamp:new Date(t.timestamp).toISOString()};
    }) };
  });
  const rows: Record<string, Outcome> = { candidate: c ? 'passed' : 'blocked', authenticode: s?.trust ? 'passed' : 'blocked',
    locks: locks.length === 2 ? (locks.some(x => x.status === 'failed') ? 'failed' : locks.every(x => x.status === 'passed') ? 'passed' : 'blocked') : 'blocked',
    release:asRow(s?.released), managedStop:asRow(s?.stopped), lifecycle: asRow(s?.lifecycle), beforeReinstall: asRow(s?.intermediate), reinstall: s?.phase === 'reinstalled' ? 'passed' : 'blocked',
    ...auth, cleanup: asRow(s?.cleanup) };
  const code = s?.failed ? 1 : overall(Object.values(rows));
  const qualification = { status: ['passed','failed','blocked'][code], rows, reinstallCount: s?.reinstallCount ?? 0,
    ...(s?.failed ? { reason:failureReason(s.failureReason) } : {}) };
  const values = [c ? { commit: c.commit, region: c.region, target: resolveQualificationTarget(c.target), hostSha256: c.host, run: c.runId, attempt: c.attempt, lifecycle: rows.lifecycle } : { status:'blocked' },
    { status: rows.authenticode, files: pe }, null, auth, { status: rows.cleanup }, qualification];
  for (const [i, name] of files.entries()) await put(path.join(dir,name), (i === 2 ?
    (locks.length ? locks : [{ status: 'blocked' }]).map(row => JSON.stringify(row)).join('\n') : JSON.stringify(values[i])) + '\n');
  return code;
}
export async function execute(action: string, runId: string, probe?: (op:string) => unknown) {
  check(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId), 'invalid-run');
  const base = process.env.CINDY_QUALIFICATION_BASE!, root = path.join(base,runId);
  for (const f of [base,root,path.join(root,'reports')]) await directory(f);
  const reports = path.join(root,'reports'), journal = path.join(root,'private.json'), work = path.join(root,'work');
  let s: Journal | undefined = await id(journal) ? await json(journal) : undefined;
  const save = () => put(journal, JSON.stringify(s));
  if (!s && (action !== 'Run' || !process.env.CINDY_QUALIFICATION_INPUT || !isHash(process.env.CINDY_QUALIFICATION_HASH))) return report(reports);
  const input = s?.input ?? path.resolve(process.env.CINDY_QUALIFICATION_INPUT!);
  const rel = path.relative(base,input), back = path.relative(input,base);
  const outside = (v:string) => path.isAbsolute(v) || v === '..' || v.startsWith('..'+path.sep);
  check(outside(rel) && outside(back),'input-overlaps-run');
  const hash = s?.hash ?? process.env.CINDY_QUALIFICATION_HASH!;
  if (!await exists(path.join(input,'index.json'))) return (await report(reports,s)) === 1 ? 1 : 2;
  check(await id(input) && await id(path.join(input,'index.json')) && await digest(path.join(input,'index.json')) === hash, 'index-changed');
  const index = await json<Index>(path.join(input,'index.json')), install = path.join(work,'Cindy');
  const candidateTarget = resolveQualificationTarget(index.candidate.target);
  check(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(index.key) && /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(index.version), 'invalid-install-identity');
  check(index.key === windowsInstallKey(index.candidate.region === 'cn' ? 'com.xd.cindycn' : 'com.xd.cindy'), 'wrong-registry-key');
  const setup = path.join(input,'Setup.exe'), exe = path.join(install,'Cindy.exe'), uninstaller = path.join(install,'Uninstall Cindy.exe');
  const state = () => { check(s, 'missing-state'); return s; };
  async function artifact(file:string, expected:string) {
    if (!await exists(file) || !expected) throw new Waiting();
    check(isHash(expected) && await id(file) && await digest(file) === expected, 'artifact-mismatch');
  }
  function native<T>(op: string, binaryHash?: string, uninstallCopy?: string): T {
    if (probe) return probe(op) as T;
    const query = { op, work, hostDir:path.join(input,'host'), install, setup, exe, uninstaller, uninstallCopy, key:index.key, version:index.version, sid:s?.owner.sid, holder:s?.holder, owned:s?.owned, driver:process.pid, binaryHash };
    let out: string;
    try {
      out = execFileSync(powershell(), fileArgs('run-ownership.ps1'), { input:JSON.stringify(query), encoding:'utf8',
        stdio:['pipe','pipe','pipe'], windowsHide:true, timeout:300000 });
    } catch (error) {
      const reason = (error as { stderr?: string }).stderr?.trim();
      throw Error(reason && nativeFailureReasons.has(reason) ? reason : 'native-operation-failed');
    }
    return JSON.parse(out.replace(/^\uFEFF/,''));
  }
  async function snapshot(): Promise<Snapshot & {interactive:boolean}> {
    const n = native<{sid:string;registry:Snapshot['registry'];writers:ProcessId[];interactive:boolean}>('snapshot');
    const fileId = await id(work);
    return { ...n, owner:{ runId, sid:n.sid, root:work, fileId:fileId ?? '' }, profile:await id(path.join(work,'A')),
      exe:!!await id(exe), uninstaller:!!await id(uninstaller) };
  }
  async function ready(allowed: ProcessId[] = []) {
    const j = state(), disk = await json<Journal>(journal), n = await snapshot();
    check(JSON.stringify(disk.host) === JSON.stringify(j.host) && JSON.stringify(disk.holder) === JSON.stringify(j.holder) && disk.runId === runId && disk.hash === hash && disk.input === input &&
      disk.profile === j.profile && disk.installId === j.installId && JSON.stringify(disk.owned) === JSON.stringify(j.owned), 'journal-changed');
    guard(disk.owner, disk.cleaning && disk.auth?.aUnchanged === 'passed' && !n.profile ? null : disk.profile, n, allowed);
    const installId = await id(install);
    if (installId && j.installId) check(installId === j.installId, 'install-root-replaced');
    if (installId && !j.installId && !['installing','reinstalling'].includes(j.phase)) throw Error('unclaimed-install');
    if (!j.installId && installId && n.registry === 'ours' && n.exe && n.uninstaller) j.installId = installId;
    return { ...n, installId };
  }
  async function stop() {
    const j = state(), n = await ready(j.owned ? [j.owned] : []);
    if (j.owned && n.writers.length) native('stop');
    await ready(); delete j.owned; await save();
  }
  const signed = async (role: string, f: string) => {
    const list = index.entries.filter(e => e.role === role && e.area === (role === 'setup' ? 'setup' : 'installed') && e.path === path.basename(f));
    check(list.length === 1 && index.policy[role]?.length, 'missing-signing-input');
    await auditPe(f,list[0],index.policy,sdk()); return list[0].sha256;
  };
  function sdk() { const f = process.env.CINDY_QUALIFICATION_SIGNTOOL; check(f,'missing-sdk'); return f; }
  async function removeInstall() {
    const j = state(); await ready();
    const hash = await signed('uninstaller',uninstaller);
    const scratch = await mkdtemp(path.join(root,'uninstall-')), copy = path.join(scratch,path.basename(uninstaller));
    await copyFile(uninstaller,copy,constants.COPYFILE_EXCL);
    await ready(); native('uninstall',hash,copy);
    await unlink(copy); await rmdir(scratch);
    if (!await exists(install)) delete j.installId;
    await save();
  }
  async function qualify() {
    const j = state(); j.installId = (await id(install))!; await save();
    const roots = { setup, installed:install, update:path.join(input,'update'), host:path.join(input,'host') };
    const trust = await auditPackages(roots,index.entries,index.policy,sdk());
    if (trust.status !== 'passed') throw new Waiting();
    j.trust = trust.receipts.map(e => ({ area:e.area,sha256:e.sha256,inventory:e.role === 'inventory-only',
      signatures:e.signatures.map(({index,fingerprint,timestamp}) => ({index,fingerprint,timestamp:new Date(timestamp).toISOString()})) }));
    j.locks = [];
    for (const area of ['installed','host'] as const) {
      const helper = trust.receipts.find(r => r.area === area && r.role === 'helper' && r.path === 'resources/tools/windows-atomic-rename/cindy-windows-atomic-rename.exe');
      check(helper,'missing-helper');
      const l = await probeHelper(roots[area],helper.sha256,candidateTarget,work,process.env.CINDY_QUALIFICATION_SECOND_VOLUME);
      j.locks.push(lockRow(area,l));
    }
    await save(); check(!j.locks.some(l => l.status === 'failed'),'lock-probe-failed');
  }
  const hostDir = path.join(input,'host'), launcher = path.join(hostDir,'cindy-host.cmd'), profile = path.join(work,'host-profile');
  const target = path.join(work,'active-lock'), endpointFile = path.join(profile,'host-endpoint.json');
  const environment = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(SystemRoot|WINDIR|SystemDrive|ComSpec|PATH|PATHEXT|TEMP|TMP)$/i.test(k)));
  const env = {...environment,HOME:profile,USERPROFILE:profile,LOCALAPPDATA:profile,APPDATA:profile,CINDY_HOST_DATA_DIR:profile,
    CINDY_HOST_APP_DATA_DIR:path.join(profile,'app'),CINDY_HOST_PORT:'0',XDT_DISABLE_MODELS_FETCH:'1'};
  async function launcherId() {
    for (const name of ['cindy-host.cmd','bin/host.mjs','bin/node.exe']) await artifact(path.join(hostDir,name),index.hostFiles?.[name]);
    check(!/["%\r\n]/.test(launcher),'unsupported-launcher-path'); return (await id(launcher))!;
  }
  const cmd = path.join(process.env.SystemRoot ?? 'C:\\Windows','System32','cmd.exe');
  const args = (verb:string) => ['/d','/v:off','/s','/c','""'+launcher+'" '+verb+'"'];
  const options = {env,cwd:hostDir,windowsHide:true,windowsVerbatimArguments:true};
  const endpoint = async () => await id(endpointFile) ? json<Endpoint>(endpointFile) : null;
  const allowed = (j:Journal) => [j.owned,j.host?.wrapper,j.host?.process,j.holder].filter((v):v is ProcessId => !!v);
  async function startRecovery(j:Journal) {
    if (!j.host && !j.stopped) {
      const fileId = await launcherId(); check(!await exists(profile),'unclaimed-host-profile'); await directory(profile);
      const child = spawn(cmd,args('serve'),{...options,detached:true,stdio:'ignore'}); child.unref();
      await until(async () => { check(child.exitCode === null,'host-start-failed'); return !!await endpoint(); });
      const ep = (await endpoint())!; verifyPackagedHost(hostDir,ep.pid,child.pid!);
      const writers = (await snapshot()).writers, wrapper = writers.find(p => p.pid === child.pid), proc = writers.find(p => p.pid === ep.pid);
      check(wrapper && proc && ep.instanceId,'host-registration-failed');
      j.host = {wrapper,process:proc,endpoint:ep,launcher,fileId}; await save();
    }
    if (!j.holder && !j.released) {
      await ready(allowed(j)); await writeFile(target,'Q',{flag:'wx'}); const nonce = crypto.randomUUID();
      const child = spawn(powershell(),fileArgs('hold-file.ps1',target,nonce,runId),{detached:true,windowsHide:true,stdio:'ignore'}); child.unref();
      const mark = target+'.'+nonce+'.held'; await until(async () => !!await id(mark));
      const h = await json<Holder>(mark); check(h.pid === child.pid && h.nonce === nonce && h.runId === runId && h.path === target,'holder-registration-failed');
      j.lockId = (await id(target))!; j.holder = h; await save();
    }
  }
  async function releaseLock(j:Journal) {
    if (j.released) return;
    const h = j.holder; if (!h) throw new Waiting();
    check(h.path === target && h.runId === runId && /^[0-9a-f-]{36}$/.test(h.nonce) && j.lockId === await id(target) &&
      (await lstat(target,{bigint:true})).ino.toString(16).padStart(16,'0') === h.inode,'holder-file-changed');
    const record = async (suffix:string) => { const f = target+'.'+h.nonce+'.'+suffix; return await id(f) ? json<Holder>(f) : null; };
    const held = await record('held'); check(held,'missing-holder-receipt');
    await release(h,held,() => native('release'),() => record('released'),async () => !(await snapshot()).writers.some(p => p.pid === h.pid));
    j.released = 'passed'; delete j.holder; await save();
  }
  async function managedStop(j:Journal) {
    if (!j.host) { if (j.owned) await stop(); if (!j.stopped) throw new Waiting(); return; }
    const h = j.host; check(h.launcher === launcher && await launcherId() === h.fileId,'launcher-changed');
    const command = (verb:string) => execFileSync(cmd,args(verb),{...options,encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']});
    if (await endpoint()) {
      await ready(allowed(j)); verifyPackagedHost(hostDir,h.process.pid,h.wrapper.pid);
      const status = JSON.parse(command('status --json')); check(status.running && status.instanceId === h.endpoint.instanceId && status.pid === h.process.pid,'host-changed');
    }
    await stopHost(h,endpoint,async () => { const message = command('stop'); if (message.trim() === 'Cindy Host is stopping.') { j.stopAccepted = true; await save(); } return message; },async () => {
      const n = await ready(allowed(j)); return !n.writers.some(p => p.pid === h.process.pid || p.pid === h.wrapper.pid) && await portClosed(h.endpoint.baseUrl);
    },j.stopAccepted);
    j.stopped = 'passed'; delete j.host; await save();
  }
  async function observations(j:Journal) {
    const obs = path.join(input,'observations.json'), proof = process.env.CINDY_QUALIFICATION_OBSERVATION_SHA256;
    if (proof && await exists(obs)) {
      await artifact(obs,proof);
      const record = await json<Parameters<typeof observedAuth>[0] & {runId:string; host:string; setup:string}>(obs);
      check(record.runId === runId && record.host === index.candidate.host && record.setup === index.setup,'observation-mismatch');
      const desktop = index.entries.find(e => e.area === 'installed' && e.role === 'desktop' && e.path === path.basename(exe));
      check(desktop && j.trust?.some(e => e.area === 'installed' && e.sha256 === desktop.sha256),'missing-verified-desktop');
      j.auth = observedAuth(record,desktop.sha256); await save();
    }
  }
  async function run() {
    const hostTarget = `${process.platform}-${process.arch}`;
    if (!probe && (process.platform !== 'win32' || !isQualificationTarget(hostTarget) || hostTarget !== candidateTarget)) throw new Waiting();
    if (!s) {
      check(!await exists(work),'unclaimed-work'); await directory(work); await directory(path.join(work,'A'));
      const n = await snapshot(); check(!n.writers.length && n.registry === 'absent' && n.profile,'foreign-registration');
      await writeFile(path.join(work,'A','window-behavior-settings.json'),JSON.stringify({windowsCloseBehavior:'quit'}),{flag:'wx'});
      s = { owner:n.owner,profile:n.profile,input,hash,runId,phase:'new',reinstallCount:0 }; await save();
    }
    const j = state(); check(j.runId === runId && j.owner.runId === runId, 'run-changed');
    if (j.clean || (j.cleaning && j.auth?.aUnchanged === 'passed' && !await exists(work))) {
      check(['VerifyClean','Cleanup','Status','Export'].includes(action),'finished-run');
      const n = await snapshot();
      check(!n.owner.fileId && n.owner.sid === j.owner.sid && n.registry === 'absent' && !n.writers.length,'cleanup-incomplete');
      j.clean = true; j.cleanup = 'passed'; await save(); return;
    }
    const n = await ready(allowed(j));
    if (action === 'Status' || action === 'Export') return;
    if (action === 'StopOwned') return managedStop(j);
    if (action === 'ReleaseLock') return releaseLock(j);
    if (action === 'VerifyClean') throw new Waiting();
    if (action === 'CleanupPlan' || action === 'Cleanup') {
      await ready(); native('exclusive');
      if (action === 'CleanupPlan') { j.plan = await inventory(work); await save(); return; }
      check(j.plan && (j.cleaning || JSON.stringify(j.plan) === JSON.stringify(await inventory(work))), 'cleanup-plan-required');
      check(!n.exe && !n.uninstaller || n.registry === 'ours', 'unregistered-install-remains');
      await observations(j);
      j.cleaning = true; await save();
      if (n.registry === 'ours') await removeInstall();
      const removed = await ready(); check(removed.registry === 'absent' && !removed.exe && !removed.uninstaller,'uninstall-left-residue');
      const pending = await removePlanned(work,j.plan,async () => { await ready(); native('exclusive'); },j.auth?.aUnchanged !== 'passed');
      if (pending) { j.cleanup = 'blocked'; throw new Waiting(); }
      const end = await snapshot(); check(!end.owner.fileId && end.registry === 'absent' && !end.writers.length,'cleanup-incomplete');
      j.clean = true; j.cleanup = 'passed'; await save(); return;
    }
    check(action === 'Run' && !j.cleaning, 'invalid-action');
    if (!index.policy || !Object.keys(index.policy).length || !n.interactive || !process.env.CINDY_QUALIFICATION_SIGNTOOL) throw new Waiting();
    await artifact(setup,index.setup); await artifact(path.join(input,'update.zip'),index.update);
    await artifact(path.join(input,'host.tar.gz'),index.candidate.host);
    check(['cn','global'].includes(index.candidate.region),'invalid-region');
    const receipt = path.join(input,managedStopArtifactName(candidateTarget,index.candidate.region),'windows-lifecycle.json');
    await artifact(receipt,index.lifecycle);
    async function metadata(route:string) {
      const response = await fetch('https://api.github.com/repos/makecindy/cindy/actions/'+route, { redirect:'error',
        signal:AbortSignal.timeout(15000) }).catch(() => null);
      if (!response?.ok) throw new Waiting();
      return response.json();
    }
    await verifyOrigin(index, await json<Lifecycle>(receipt), metadata, process.env.CINDY_QUALIFICATION_GITLAB_SOURCE_SHA256);
    j.candidate = index.candidate; j.lifecycle = 'passed'; await save();
    await installation(j,{ read:() => ready(),save,qualify,uninstall:removeInstall,
      setup:async () => { await ready(); native('install',await signed('setup',setup)); },
      version:async () => { await ready(); j.owned = native('launch',await signed('desktop',exe)); await save(); await stop(); } });
    await startRecovery(j);
    await observations(j);
  }
  let result = 2;
  try { await finish(run,async () => { if (s) await save(); result = await report(reports,s); }); }
  catch (e) {
    if (!(e instanceof Waiting)) {
      try { if (s) {
        const cause = e instanceof AggregateError ? e.cause : e;
        s.failed = true; s.failureReason = failureReason(cause instanceof Error ? cause.message : undefined);
        if (action.startsWith('Cleanup') || action === 'VerifyClean') s.cleanup = 'failed';
        await save();
      }
      await report(reports,s); } catch (secondary) { throw new AggregateError([e,secondary], 'evidence-failed', {cause:e}); } throw e;
    }
    return result === 1 ? 1 : 2;
  }
  if (['Run','Export','Status','VerifyClean'].includes(action)) return result;
  return 0;
}
class Waiting extends Error {}
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try { process.exitCode = await execute(process.argv[2],process.argv[3]); }
  catch { console.error('Qualification failed; preserve the private run journal.'); process.exitCode = 1; }
}
