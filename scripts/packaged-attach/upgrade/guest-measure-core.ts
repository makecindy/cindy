import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import type { RecoveryAttempt, FailedLaunchState } from './handoff.ts';

type Scope = { round: string; bundle: string; instance: string; owner: string };
type Launch = { pid: number; birth: string; inspectorPort: number };
type Input = Record<string, unknown>;
type SourceEvent =
  | { kind: 'click-query'; id: string; pid: number; busy: boolean; categories: string[] }
  | { kind: 'confirmation'; id: string; pid: number; action: 'shown' | 'later' | 'continue' }
  | { kind: 'apply'; id: string | null; pid: number }
  | { kind: 'open-start'; attempt: number; source: RecoveryAttempt['source'] }
  | { kind: 'open-exit'; attempt: number; code: number; failureState?: FailedLaunchState }
  | { kind: 'main-start' | 'main-ready'; attempt: number; pid: number; birth: string }
  | { kind: 'observation-end'; attempt: number; failureState?: FailedLaunchState };

export interface GuestSources {
  capabilities(): Promise<string[]>;
  arm(scope: Scope, emit: (event: SourceEvent) => void): Promise<void>;
  nextLaunch(oldPid: number): Promise<Launch>;
  subscription(pid: number): Promise<unknown>;
  prepare(round: string, pid: number): Promise<{blocker: { requestId: string; sessionId: string; kind: string }}>;
  bannerState(): Promise<Record<string, unknown>>;
  observeClick(id: string, pid: number): Promise<void>;
  resolve(input: Input): Promise<number>;
  snapshot(): Promise<FailedLaunchState>;
  latch(input: Input): Promise<unknown>;
  requestPermission(input: Input): Promise<{kind:string; behavior:string}>;
  waitPending(input: Input): Promise<void>;
  seal(): Promise<void>;
}

type EffectTool = (file: string, requestId: string, confirm: () => Promise<{kind:string; behavior:string}>) =>
  Promise<{ invoke(): Promise<unknown>; effects(): Promise<number>; close(): Promise<void> }>;
export interface MeasureChannel { dir: string; open(server: Server): Promise<void> }
export type MeasureProfile = { rounds: readonly string[]; capabilities: readonly string[]; faultRounds: readonly string[]; fault: string; tool: EffectTool };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export async function serveMeasurements(channel: MeasureChannel, run: string, round: string, profile: MeasureProfile, sources?: GuestSources, waitMs = 30_000) {
  assert.ok(uuid.test(run) && profile.rounds.includes(round));
  const dir = channel.dir;
  let scope: Scope | undefined, firstPid = 0, invoked = false, tainted = false, ready = false, sealed = false, resolving = false;
  let preparing: Promise<unknown> | undefined, lastReady: { pid: number; birth: string } | undefined;
  const recovery = profile.faultRounds.includes(round), waiters = new Set<() => void>();
  let blocker: { requestId: string; sessionId: string; kind: string } | undefined;
  let current: { id: string; pid: number; shown: boolean; action?: string; query?: { clickId: string; busy: boolean; categories: string[] } } | undefined;
  let tool: Awaited<ReturnType<EffectTool>> | undefined, background: Promise<unknown> | undefined;
  const clicks = new Set<string>(), applies: string[] = [], launches = new Set<number>(), attempts: RecoveryAttempt[] = [];
  let onFailure!: (state: FailedLaunchState) => void, stopWaiting!: (error: Error) => void;
  const failure = new Promise<FailedLaunchState>((yes,no) => { onFailure = yes; stopWaiting = no; });
  void failure.catch(() => {});
  const ended = new AbortController();
  let observation: { id: number; source: RecoveryAttempt['source']; code?: number; main?: {pid:number; birth:string}; ready:boolean } | undefined;
  function firstFailure(state?: FailedLaunchState) {
    assert.ok(scope && state && state.host.instance === scope.instance && state.host.owner === scope.owner);
    onFailure(structuredClone(state));
  }
  async function until(settled: () => boolean) {
    const stop = AbortSignal.any([ended.signal, AbortSignal.timeout(waitMs)]);
    while (!tainted && !settled()) {
      if (stop.aborted) throw Error(ended.signal.aborted ? 'observer stopped' : 'observation-timeout');
      await new Promise<void>(wake => { const done = () => { waiters.delete(done); stop.removeEventListener('abort', done); wake(); };
        waiters.add(done); stop.addEventListener('abort', done, { once: true }); });
    }
    assert.ok(!tainted);
  }
  const emit = (e: SourceEvent) => {
    if (tainted || sealed || ended.signal.aborted) return;
    try {
      if ('attempt' in e) {
        assert.ok(scope && Number.isSafeInteger(e.attempt) && e.attempt === attempts.length + 1 && e.attempt <= 3);
        if (e.kind === 'open-start') {
          assert.ok(!observation && (e.source === 'updater' || (round === 'manual-reopen' && e.source === 'user' && attempts.length > 0)));
          observation = { id:e.attempt, source:e.source, ready:false };
          return;
        }
        assert.ok(observation && observation.id === e.attempt);
        if (e.kind === 'open-exit') {
          assert.ok(observation.code === undefined && Number.isInteger(e.code) && e.code >= 0 && e.code <= 255);
          observation.code = e.code;
          if (e.attempt === 1 && e.code !== 0) firstFailure(e.failureState);
        } else if (e.kind === 'observation-end') {
          assert.notEqual(observation.code, undefined);
          if (e.attempt === 1 && observation.code === 0 && !observation.ready) firstFailure(e.failureState);
          attempts.push({ source:observation.source, openExit:observation.code!, processObserved:!!observation.main, windowReady:observation.ready });
          lastReady = observation.ready ? observation.main : undefined;
          observation = undefined;
        } else {
          assert.ok(Number.isSafeInteger(e.pid) && e.pid > 0 && e.pid !== firstPid && e.birth);
          if (e.kind === 'main-start') { assert.ok(!observation.main); observation.main = {pid:e.pid,birth:e.birth}; }
          else { assert.deepEqual(observation.main,{pid:e.pid,birth:e.birth}); observation.ready = true; }
        }
        return;
      }
      assert.ok(current && e.pid === current.pid && e.id === current.id);
      if (e.kind === 'click-query') {
        assert.ok(!current.query && typeof e.busy === 'boolean' && Array.isArray(e.categories));
        current.query = { clickId: current.id, busy: e.busy, categories: [...e.categories] };
      } else if (e.kind === 'confirmation') {
        assert.ok(current.query?.busy && !current.action);
        if (e.action === 'shown') { assert.ok(!current.shown); current.shown = true; }
        else { assert.ok(current.shown); current.action = e.action; }
      } else {
        assert.ok(e.kind === 'apply' && !applies.length && current.query && (!current.query.busy || current.action === 'continue'));
        applies.push(current.id);
      }
    } catch { tainted = true; } finally { for (const wake of [...waiters]) wake(); }
  };

  async function measure(op: string, input: Input) {
    assert.ok(!tainted && !sealed);
    if (op === 'capabilities') {
      assert.equal(input.round, round);
      const actual = sources ? await sources.capabilities() : [];
      const required = [...profile.capabilities, ...(recovery ? [profile.fault] : [])];
      ready = required.every(name => actual.includes(name));
      return ready ? required : [];
    }
    assert.ok(ready && sources);
    if (op === 'arm-launch-observer') {
      assert.ok(!scope && input.round === round && typeof input.bundle === 'string' && path.isAbsolute(input.bundle));
      assert.ok(typeof input.instance === 'string' && input.instance && typeof input.owner === 'string' && input.owner);
      scope = { bundle: input.bundle, instance: input.instance, owner: input.owner, round };
      try { await sources.arm(scope, emit); } catch (e) { tainted = true; throw e; }
      return true;
    }
    assert.ok(scope);
    if (op === 'next-launch') {
      assert.ok(input.bundle === scope.bundle && input.oldPid === firstPid);
      const launch = await sources.nextLaunch(firstPid);
      assert.ok(Number.isSafeInteger(launch.pid) && launch.pid > 0 && launch.birth && !launches.has(launch.pid));
      const won = observation?.ready ? observation.main : lastReady;
      if (firstPid && (recovery || attempts.length || observation)) assert.ok(won?.pid === launch.pid && won.birth === launch.birth);
      launches.add(launch.pid); firstPid ||= launch.pid;
      return launch;
    }
    if (op === 'renderer-subscription') {
      assert.ok(launches.has(Number(input.pid)));
      return sources.subscription(Number(input.pid));
    }
    if (op === 'prepare-business') {
      assert.ok(!preparing && firstPid && input.pid === firstPid && input.round === round);
      return preparing = (async () => {
        const prepared = await sources.prepare(round, firstPid);
        assert.ok(prepared.blocker.requestId && prepared.blocker.sessionId && prepared.blocker.kind);
        const request = {sessionId:prepared.blocker.sessionId, requestId:prepared.blocker.requestId, kind:prepared.blocker.kind};
        tool = await profile.tool(path.join(dir,'effect-'+run),request.requestId,() => sources.requestPermission(request));
        blocker = structuredClone(request);
        if (round !== 'continuity') {
          background = tool.invoke();
          void background.catch(() => { tainted = true; });
          await sources.waitPending(request);
        }
        return prepared;
      })();
    }
    assert.ok(blocker);
    switch (op) {
      case 'apply-sources': return [...applies];
      case 'banner-state': return { ...await sources.bannerState(), applyCount: applies.length };
      case 'observe-banner-click': {
        assert.ok(!current && input.pid === firstPid && typeof input.id === 'string' && uuid.test(input.id) && !clicks.has(input.id));
        clicks.add(input.id);
        current = { id: input.id, pid: firstPid, shown: false };
        await sources.observeClick(input.id, firstPid);
        return true;
      }
      case 'banner-confirmation-shown': {
        const c = current;
        assert.ok(c && c.id === input.id);
        await until(() => !!c.query && (!c.query.busy || c.shown));
        return c.shown;
      }
      case 'observed-banner-result': {
        const c = current;
        assert.ok(c && c.id === input.id && c.query);
        await until(() => (!c.shown || !!c.action) && (applies.includes(c.id) || c.action === 'later'));
        const { id, shown, action, query } = c;
        assert.ok(shown === query.busy && (!shown || action === input.choice));
        assert.equal(applies.includes(id), !shown || action === 'continue');
        current = undefined;
        return round === 'safe' ? { clickId: id, query, confirmation: shown ? { clickId: id, action } : null }
          : { clickId: id, confirmationClickId: shown ? id : null, choice: action, applyCount: applies.length };
      }
      case 'resolve-blocker': case 'invoke-original': case 'original-effect-count': {
        assert.ok(input.requestId === blocker.requestId && input.sessionId === blocker.sessionId && input.kind === blocker.kind);
        assert.ok(tool);
        if (op === 'resolve-blocker') {
          assert.ok(!resolving); resolving = true;
          const count = await sources.resolve(input); await background; return count;
        }
        if (op === 'original-effect-count') return tool.effects();
        assert.ok(!invoked && round === 'continuity'); invoked = true;
        return tool.invoke();
      }
      case 'model-latch': {
        assert.ok(['status','release','release-queue','wait'].includes(String(input.op)));
        return sources.latch(input);
      }
      case 'business-snapshot': return sources.snapshot();
      case 'snapshot-at-first-open-failure': return failure;
      case 'native-open-attempts': {
        assert.ok(recovery && (input.count === 1 || input.count === 2));
        await until(() => !observation && attempts.filter(a => a.source === 'updater').length >= Number(input.count));
        return structuredClone(attempts.filter(a => a.source === 'updater'));
      }
      case 'manual-launch-attempt': {
        await until(() => !observation && attempts.some(a => a.source === 'user'));
        const manual = attempts.filter(a => a.source === 'user');
        assert.equal(manual.length, 1);
        return manual[0];
      }
      case 'seal-observation': {
        assert.ok(input.round === round && !current && applies.length === 1);
        await until(() => !observation); await sources.seal();
        assert.ok(!tainted && (input.attempts === undefined || input.attempts === attempts.length));
        sealed = true;
        return { round, applies: [...applies], attempts: attempts.length, effects: await tool!.effects() };
      }
      default: throw Error('unknown observation');
    }
  }

  const server = createServer(async (req, res) => {
    try {
      assert.ok(req.method === 'POST' && req.url === '/v1/measurement' && req.headers['content-type'] === 'application/json');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) { size += chunk.length; assert.ok(size <= 32768); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.ok(body.run === run && typeof body.op === 'string');
      const value = await measure(body.op, body.input ?? {});
      assert.ok(!tainted);
      res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify({ op:body.op, run, value }));
    } catch (error) {
      const reason = tainted ? 'contradicting-evidence' : (error as Error).message === 'observation-timeout' ? 'observation-timeout' : 'rejected';
      res.writeHead(409, { 'content-type':'application/json' }).end(JSON.stringify({ run, reason }));
    }
  });
  await channel.open(server);
  return async () => {
    ended.abort();
    stopWaiting(Error('observer stopped'));
    await tool?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
  };
}

export function unixSocketChannel(socket: string): MeasureChannel {
  assert.ok(path.isAbsolute(socket));
  const dir = path.dirname(socket);
  return { dir, async open(server) {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    const parent = await lstat(dir);
    assert.ok(await realpath(dir) === dir && parent.isDirectory() && (parent.mode & 0o777) === 0o700 && parent.uid === process.getuid!());
    const mask = process.umask(0o177);
    try { server.listen(socket); } finally { process.umask(mask); }
    await once(server, 'listening');
  } };
}
