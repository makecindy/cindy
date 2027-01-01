import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { verifyDeferredThenApplied } from './admission.ts';
import type { armOldExit, bindWindowsLaunch, holdOverwrite, windowsPreflight } from './windows-sources.ts';
import { cooperativeProbe } from './windows-singleton-probe.ts';
import type { rollbackReceipt, snapshotInstallation } from './windows-update-log.ts';

export const rounds = ['safe-upgrade', 'updater-retry', 'abandoned-old-relaunched', 'manual-relaunch'] as const;
type Round = typeof rounds[number];
type Launch = Parameters<typeof bindWindowsLaunch>[0];
type Admission = Parameters<typeof verifyDeferredThenApplied>;
type Gate = Parameters<typeof windowsPreflight>[0] & { host: Launch['sameHost'][0] };
type Manifest = Record<string, string>;
type Probe = ReturnType<typeof cooperativeProbe>;
type Ports = {
  gate: Gate; platform: NodeJS.Platform; old: Launch['old']; log: string; versions: { old: string; next: string };
  baseline: Manifest; candidate: Manifest; additions: string[]; admission: [Admission[0], Admission[1]];
  armExit?: typeof armOldExit; hold?: typeof holdOverwrite; snapshot?: typeof snapshotInstallation;
  start(): Promise<void>; observe(): Promise<Launch>;
  rollback(): Promise<Parameters<typeof rollbackReceipt>[2]>;
  click(action: 'retry' | 'close', labels: string[], updater: Launch['updater']): Promise<{ at: string; zip?: string }>;
  oldAttachment(): Promise<{ pid: number; birth: string; host: Launch['sameHost'][0] }>;
  updater(): Promise<Pick<Launch, 'updater' | 'temp' | 'pinnedHash' | 'updaterHash'>>;
  singletonImage: string; installProbe(probe: Probe): Promise<void>; revokeProbe(probe: Probe): Promise<void>;
  firstLaunch(): Promise<Launch['old']>; livingMain(): Promise<number[]>;
  manualStart(): Promise<{ pid: number; parent: number; at: string }>;
};
const win = path.win32;
export async function buttonNames(action: 'retry' | 'close') {
  const locale = createContext({}) as { retryCopy(s: string): { retry: string }; updaterCopy(s: string): { close: string } };
  for (const file of ['retry-copy.js', 'copy.js']) {
    const source = new URL('../../../apps/desktop/cindy-updater/ui/' + file, import.meta.url);
    runInContext(await readFile(source, 'utf8'), locale);
  }
  return ['en', 'zh-CN', 'zh-TW'].map(s => action === 'retry' ? locale.retryCopy(s).retry : locale.updaterCopy(s).close);
}
const missing = ['windows-w1-observer-missing', 'windows-same-host-attach-missing'] as const;
type Reason = typeof missing[number] | 'windows-singleton-probe-unverified' | 'windows-preflight-missing' |
  'windows-candidate-pins-missing' | 'windows-interactive-desktop-missing' | 'windows-uia-unverified' |
  'windows-probe-revoke-failed' | 'windows-protected-sweep' | 'injection-missed' | 'windows-round-failed';
type Stage = 'admission' | 'old-exited' | 'lock-released' | 'rollback-confirmed' | 'updater-action' | 'probe-released' | 'probe-revoked' | 'manual-start' | 'launch-bound';
type Row = { round: Round; status: 'blocked' | 'failed'; reasons: Reason[]; stages: Stage[]; sweepKills: number; recoveryOutcome: 'abandoned-old-relaunched' | null };
function receipt(round: Round, stages: Stage[], sweepKills: number, reason?: Reason): Row {
  const reasons: Reason[] = [...missing, 'windows-uia-unverified'];
  if (round === 'manual-relaunch') reasons.push('windows-singleton-probe-unverified');
  if (reason) reasons.unshift(reason);
  const failed = reason === 'injection-missed' || reason === 'windows-round-failed';
  const recoveryOutcome = round === 'abandoned-old-relaunched' && stages.includes('launch-bound') ? round : null;
  return { recoveryOutcome, round, status: failed ? 'failed' : 'blocked', reasons, stages, sweepKills };
}
async function within<T>(work: Promise<T>, limit: number, error: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error(error)), limit);
    })]);
  } finally { clearTimeout(timer); }
}
export async function driveRound(round: Round, p: Ports): Promise<Row> {
  const { armOldExit, bindWindowsLaunch, holdOverwrite, recoveryLaunch, windowsPreflight } = await import('./windows-sources.ts');
  const { rollbackReceipt, snapshotInstallation, windowsUpdateLog } = await import('./windows-update-log.ts');
  const stages: Stage[] = [];
  let sweepKills = 0;
  if (windowsPreflight(p.gate, p.platform).status !== 'ready') return receipt(round, stages, 0, 'windows-preflight-missing');
  const controller = new AbortController();
  let lock: Awaited<ReturnType<typeof holdOverwrite>> | undefined;
  let ownedProbe: Probe | undefined;
  let reason: Reason | undefined;
  let cleanupFailed = false;
  const revokeProbe = async () => {
    if (!ownedProbe) return;
    await p.revokeProbe(ownedProbe);
    ownedProbe = undefined;
    stages.push('probe-revoked');
  };
  try {
    const read = await windowsUpdateLog(p.log);
    const exe = p.old.image;
    assert.equal(win.relative(p.gate.install, win.dirname(exe)), '');
    assert.ok(p.versions.old && p.versions.next && p.versions.old !== p.versions.next);
    const lines = async () => {
      const log = await read();
      const kills = log.filter(s => s.startsWith('[proc-sweep] kill '));
      sweepKills = kills.length;
      const protectedPids = [p.old.pid, p.gate.host.pid, ...p.gate.probes.map(s => s.pid)];
      for (const kill of kills) {
        const pid = / \(pid (\d+)\) → (?:true|false)$/.exec(kill);
        if (!pid || protectedPids.includes(Number(pid[1]))) throw Error('windows-protected-sweep');
      }
      return log;
    };
    const wait = await (p.armExit ?? armOldExit)(p.old);
    if (round === 'manual-relaunch') {
      assert.ok(p.gate.probes.some(item => win.relative(item.image, p.singletonImage) === ''));
      ownedProbe = cooperativeProbe(p.gate.install, p.singletonImage);
      await p.installProbe(ownedProbe);
    } else if (round !== 'safe-upgrade') {
      lock = await (p.hold ?? holdOverwrite)(p.gate.install, p.baseline, p.candidate, win.basename(exe), p.log, controller.signal);
    }
    if (round === 'safe-upgrade') {
      const admission = await verifyDeferredThenApplied(...p.admission, p.versions.next);
      assert.equal(admission.oldPid, p.old.pid);
      stages.push('admission');
    } else await p.start();
    const exit = await within(wait(), 60_000, 'old exit timeout');
    assert.ok(exit.pid === p.old.pid && exit.birth === p.old.birth && exit.code === 0);
    stages.push('old-exited');
    const identity = await p.updater();
    const { updater } = identity;
    assert.match(win.relative(identity.temp, updater.image), /^cindy-update-(\d+)\\cindy-updater-\1\.exe$/i);
    assert.match(identity.pinnedHash, /^[0-9a-f]{64}$/);
    assert.equal(identity.updaterHash, identity.pinnedHash);
    assert.deepEqual([...updater.command.matchAll(/(?:^|\s)--pid\s+"?(\d+)"?(?=\s|$)/g)].map(m => Number(m[1])), [p.old.pid]);
    assert.ok(updater.parent === p.old.pid && BigInt(updater.birth) >= BigInt(p.old.birth) && BigInt(updater.birth) <= BigInt(exit.exitAt));
    const evidence = async (): Promise<Launch> => {
      const row = await p.observe();
      assert.deepEqual(row.updater, updater);
      assert.deepEqual(row.sameHost[0], p.gate.host);
      assert.deepEqual(row.probes, p.gate.probes);
      return { ...row, ...identity, old: p.old, installExe: exe, exit, lines: await lines() };
    };
    if (lock) {
      await within(lock.released, 180_000, 'injection-missed');
      stages.push('lock-released');
      const event = await p.rollback();
      const action = round === 'updater-retry' ? 'retry' : 'close';
      const disk = await (p.snapshot ?? snapshotInstallation)(p.gate.install);
      const rollback = rollbackReceipt(await lines(), lock.file, event, p.baseline, p.candidate, disk, p.additions, action);
      stages.push('rollback-confirmed');
      const trigger = await p.click(action, await buttonNames(action), updater);
      stages.push('updater-action');
      const row = await evidence();
      const bound = recoveryLaunch(rollback, row, trigger, p.versions);
      if (action === 'close') assert.deepEqual(await p.oldAttachment(), { pid: bound.pid, birth: bound.birth, host: row.sameHost[0] });
    } else if (ownedProbe) {
      const first = await p.firstLaunch();
      await ownedProbe.release({ pid: first.pid, birth: first.birth, image: first.image, parent: first.parent },
        exe, updater.pid, await lines(), p.livingMain);
      stages.push('probe-released');
      await revokeProbe();
      const launch = await p.manualStart();
      stages.push('manual-start');
      const row = await evidence();
      const successor = row.successor;
      assert.ok(successor && successor.pid === launch.pid && successor.pid !== first.pid && successor.pid === successor.windowPid);
      assert.ok(successor.parent === launch.parent && launch.parent !== updater.pid && BigInt(successor.birth) >= BigInt(launch.at));
      assert.ok(BigInt(launch.at) > BigInt(first.birth) && BigInt(first.birth) > BigInt(exit.exitAt));
      assert.equal(win.relative(exe, successor.image), '');
      assert.equal(row.version, p.versions.next);
      assert.deepEqual(...row.sameHost);
    } else bindWindowsLaunch({ ...await evidence(), attempt: 1, expectedVersion: p.versions.next });
    stages.push('launch-bound');
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    reason = message.includes('injection-missed') ? 'injection-missed' :
      message === 'windows-protected-sweep' ? 'windows-protected-sweep' : 'windows-round-failed';
  } finally {
    controller.abort();
    await lock?.released.catch(() => {});
    try { await revokeProbe(); } catch { cleanupFailed = true; }
  }
  const row = receipt(round, stages, sweepKills, reason);
  if (cleanupFailed) {
    row.status = 'failed';
    row.reasons.push('windows-probe-revoke-failed');
  }
  return row;
}
export async function publish(dir: string, rows: Row[]) {
  const code = rows.some(row => row.status === 'failed') ? 1 : 2;
  const output = { status: code === 2 ? 'blocked' : 'failed', exitCode: code,
    rounds: rows.map(({ round, status, reasons, stages, sweepKills, recoveryOutcome }) => ({ round, status, reasons, stages, sweepKills, recoveryOutcome })) };
  await mkdir(dir, { recursive: true });
  const temp = path.join(dir, randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(output) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temp, path.join(dir, 'receipt.json'));
  } finally { await rm(temp, { force: true }); }
  return code;
}
export async function entry(dir: string, pins: (string | undefined)[]) {
  const values = pins.map(s => s?.toLowerCase());
  const pinned = values.length === 4 && values.every((s, i) => (i % 2 ? /^[a-f0-9]{64}$/ : /^[a-f0-9]{40}$/).test(s ?? '')) &&
    values[0] !== values[2] && values[1] !== values[3];
  const reason: Reason = !pinned ? 'windows-candidate-pins-missing' : process.platform !== 'win32' ? 'windows-interactive-desktop-missing' : 'windows-preflight-missing';
  return publish(dir, rounds.map(round => receipt(round, [], 0, reason)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  void entry(process.argv[2], process.argv.slice(3)).then(code => { process.exitCode = code; });
