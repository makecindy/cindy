import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readProcessIdentity } from '../../../apps/host/scripts/host-package-launch.ts';
import { prepareHostPackage } from '../artifacts.mts';
import { hostCall, readEndpoint, startHost, stopHost } from '../host.mts';
import { assertRunAllowed } from '../run-dir.mts';
import type { Renderer } from '../renderer.ts';
import { checkCandidatePair, serveRetainedMacUpdate, verifyRetainedCandidate, type PackageSource } from './candidate.ts';
import type { Candidate, Replacement, WindowObservation } from './handoff.ts';
import { withMacUpgradeGuest } from './mac-observers.ts';
import { readMacRenderer } from './mac-renderer.ts';
import { rounds, runNativeRound, type MacRound, type RoundPorts } from './mac-round.ts';
import { upgradeEvents } from './interaction.ts';
import { observeMacUpdate } from './mac-update-log.ts';

declare const window: Renderer & { electronAPI: { maker: {
  getPendingInteractions(id: string): Promise<{ request: { requestId: string; kind: string } }[]>;
  resolveInteraction(id: string, decision: object): Promise<{ accepted: boolean }>;
} } };
const execute = promisify(execFile);
const root = '/Library/Application Support/CindyUpgrade';
type Image = { driver: string; target: Parameters<typeof withMacUpgradeGuest>[0]; share: string; profile: string; log: string;
  old: PackageSource; next: PackageSource; hostDigest: string };
type Pins = { round: MacRound; candidate: string; baseline: string; artifact: string; candidateArtifact: string };
type Launch = { pid: number; inspectorPort: number; birth: string };
const blocked = (reason: string) => ({ status: 'blocked' as const, reason });

const requireLocale = createRequire(import.meta.url);
const labels = ['en', 'zh-CN', 'zh-TW'].map(locale =>
  requireLocale('../../../apps/desktop/src/renderer/i18n/locales/' + locale + '/common.json').update.banner as Record<string,string>);
export function bannerNames(keys: string[], version: string) {
  return labels.flatMap(banner => keys.map(key => banner[key].replace('{{version}}', version)));
}

export function preflight(pins: Pins, image?: Image) {
  if (!rounds.includes(pins.round) || ![pins.candidate, pins.baseline].every(v => /^[0-9a-f]{40}$/.test(v)) ||
      ![pins.artifact, pins.candidateArtifact].every(v => /^[1-9]\d*$/.test(v))) return blocked('immutable-candidates');
  if (!image?.target?.publicKey || !image.share || !image.target.image || !image.target.tag) return blocked('dedicated-image-or-mailbox');
  assert.equal(image.old.commit, pins.baseline);
  assert.equal(image.old.artifactId, pins.artifact);
  assert.equal(image.next.commit, pins.candidate);
  assert.equal(image.next.artifactId, pins.candidateArtifact);
  assert.ok(image.old.commit !== image.next.commit);
  checkCandidatePair(image, image);
}

export function instrumentation(socketPath: string, run: string, signal: AbortSignal) {
  return function call<T>(op: string, input?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path: '/v1/measurement', method: 'POST', signal,
        headers: { 'content-type': 'application/json' } }, res => {
        const chunks: Buffer[] = [];
        let length = 0;
        res.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > 1024 * 1024) req.destroy(Error('measurement exceeds limit'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const reply = JSON.parse(Buffer.concat(chunks).toString());
            if (res.statusCode !== 200) throw Error('measurement ' + String(reply.reason ?? 'rejected'));
            assert.ok(reply.run === run && reply.op === op);
            resolve(reply.value);
          } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify({ run, op, input }));
    });
  };
}

export async function guestRound(pins: Pins, job?: { driver: string; tag: string; nonce: string }) {
  try { assertRunAllowed(process.env); } catch { return blocked('gui-test-disabled'); }
  if (process.platform !== 'darwin') return blocked('macos-required');
  const config = path.join(root, 'guest.json');
  let image: Image;
  try {
    const stat = await lstat(config);
    assert.ok(stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022) && await realpath(config) === config);
    image = JSON.parse(await readFile(config, 'utf8'));
  } catch { return blocked('dedicated-image-config'); }
  if (job) {
    if (job.driver !== image.driver || !/^up-[0-9a-f]{32}$/.test(job.tag)) return blocked('guest-driver-revision-or-tag');
    image.target = { ...image.target, tag: job.tag };
  }
  const missing = preflight(pins, image);
  if (missing) return missing;
  const isolation = await withMacUpgradeGuest(image.target, image.share, async (readWindow, birth, challenge) => {
    const signal = AbortSignal.timeout(19 * 60_000);
    const deadline = Date.now() + 19 * 60_000;
    const socket = path.join(root, 'instrumentation', 'observer.sock');
    const call = instrumentation(socket, job?.nonce ?? randomUUID(), signal);
    const needs = ['native-launch-events', 'renderer-inspector', 'original-invocation', 'click-correlation', 'synthetic-owner',
      'model-queue-latches', ...(pins.round.includes('retry') || pins.round === 'manual-reopen' ? ['native-open-fault'] : [])];
    try {
      assert.ok((await lstat(socket)).isSocket());
      const available = await call<string[]>('capabilities', { round: pins.round });
      if (!needs.every(n => available.includes(n))) return blocked('image-instrumentation');
    } catch { return blocked('image-instrumentation'); }
    const dir = await mkdtemp(path.join(os.tmpdir(), 'upgrade-round-'));
    try {
      const artifact = (id: string) => path.join(root, 'retained', id);
      const acquisition = async (id: string) => JSON.parse(await readFile(path.join(artifact(id), 'acquisition.json'), 'utf8'));
      const old = await verifyRetainedCandidate(artifact(image.old.artifactId), dir, image.old, await acquisition(image.old.artifactId));
      assert.equal(image.old.target, 'darwin-' + process.arch);
      assert.ok(old.index.region === 'cn' || old.index.region === 'global');
      const hostPackage = await prepareHostPackage(path.join(root, 'host'), path.join(dir, 'host'), pins.candidate, old.index.region);
      assert.equal(hostPackage.archiveSha256, image.hostDigest);
      const service = await serveRetainedMacUpdate(artifact(image.next.artifactId), dir, image.next, await acquisition(image.next.artifactId));
      try {
        const bundle = image.target.bundle;
        assert.ok(await realpath(bundle) === bundle);
        assert.deepEqual(await readdir(bundle), [], 'fresh empty guest installation required');
        const source = path.dirname(path.dirname(path.dirname(old.executable)));
        assert.equal(path.basename(source), path.basename(bundle));
        await execute('/usr/bin/ditto', [source, bundle], { signal });
        const executable = path.join(bundle, 'Contents/MacOS', path.basename(old.executable));
        const build = (pin: PackageSource): Candidate => ({ version: pin.version, target: pin.target, commit: pin.commit,
          channel: pin.channel, region: pin.region, executable, bundle });
        const host = await startHost(hostPackage.root, image.profile, { ...process.env, CINDY_HOST_DATA_DIR: image.profile,
          CINDY_HOST_APP_DATA_DIR: image.profile, CINDY_HOST_PORT: '0', CINDY_HOST_REGION: image.old.region }, path.join(dir, 'host.log'), deadline);
        try {
          const hostScope = async () => {
            const endpoint = readEndpoint(image.profile);
            assert.ok(endpoint?.pid === host.pid && endpoint.instanceId === host.instanceId && endpoint.baseUrl === host.baseUrl);
            assert.equal(readProcessIdentity(host.pid)?.started, host.started);
            const auth = await hostCall(host, '/api/auth/state', null, 'guest owner');
            assert.ok(auth.dataOwnerId && Number.isSafeInteger(auth.ownerGeneration));
            return { pid: host.pid, started: host.started, instance: host.instanceId, baseUrl: host.baseUrl,
              owner: String(auth.dataOwnerId), generation: Number(auth.ownerGeneration) };
          };
          const scope = await hostScope();
          const markerSession = (await hostCall(host, '/api/sessions/create', { title: 'Upgrade observation', workingDir: dir,
            model: 'fixture-model', agentKind: 'codex', providerId: 'cprov-attach' }, 'marker session'))?.id;
          assert.ok(typeof markerSession === 'string' && markerSession);
          const publishTitle = async (marker: string) => {
            await hostCall(host, '/api/sessions/update', { sessionId: markerSession, patch: { title: marker } }, 'window marker');
          };
          await call('arm-launch-observer', { bundle, round: pins.round, instance: scope.instance, owner: scope.owner });
          const openApp = () => execute('/usr/bin/open', ['--env', 'XDT_CDN_BASE_URL=' + service.baseUrl,
            '--env', 'CINDY_HOST_API=' + host.baseUrl, '--env', 'CINDY_HOST_INSTANCE=' + host.instanceId, bundle], { signal });
          await openApp();
          const views = new Map<number, Awaited<ReturnType<typeof readMacRenderer>>>();
          const observe = async (expected: Candidate, oldPid: number) => {
            const launch = await call<Launch>('next-launch', { oldPid, bundle });
            assert.ok(launch.birth && launch.birth === await birth(launch.pid));
            const view = await readMacRenderer(expected, scope, oldPid, launch, deadline, readWindow,
              publishTitle, pid => call('renderer-subscription', { pid }));
            views.set(launch.pid, view);
            return view.record;
          };
          try {
            const oldBuild = build(image.old), newBuild = build(image.next);
            const w0 = await observe(oldBuild, 0);
            const identity = readProcessIdentity(w0.pid);
            assert.ok(identity && identity.executable === executable);
            const update = await observeMacUpdate(image.log, { ...w0, started: identity.started }, deadline);
            let oldExit: { pid: number; started: string; cause: 'self' } | undefined;
            const waitForOldExit = async () => {
              const exit = await update.waitForOldExit();
              assert.notEqual(await birth(exit.pid), w0.started);
              oldExit = { ...exit, started: w0.started };
              return oldExit;
            };
            const prepared = await call<Pick<Replacement,'session'|'queuedSession'|'turn'|'queuedTurn'|'request'> &
              { blocker: RoundPorts['blocker'] }>('prepare-business', { round: pins.round, pid: w0.pid });
            const read = (w: WindowObservation, session: string, queuedSession: string) =>
              views.get(w.pid)!.page.evaluate(async ([id,q]) => ({ messages: await window.electronAPI.localDb.messages.list(id, { limit: 200 }),
                queue: await window.electronAPI.maker.input.getProjection(q) }), [session, queuedSession]);
            const latest = () => Array.from(views.values()).at(-1)!;
            const readPending = async (pid: number) => {
              const { sessionId, requestId } = prepared.blocker;
              const all = await views.get(pid)!.page.evaluate(id => window.electronAPI.maker.getPendingInteractions(id), sessionId);
              const match = all.filter(entry => entry.request.requestId === requestId);
              assert.equal(match.length, 1);
              return { sessionId, requestId, kind: match[0].request.kind };
            };
            const respond = (pid: number, requestId: string, decision: object) => views.get(pid)!.page.evaluate(
              async ({ id, value }) => (await window.electronAPI.maker.resolveInteraction(id, value)).accepted, { id: requestId, value: decision });
            const pair = { ...prepared, old: w0, oldBuild, newBuild, host: scope,
              oldSnapshot: await read(w0, prepared.session, prepared.queuedSession) };
            async function click<T>(id: string, choice: 'later' | 'continue'): Promise<T> {
              const page = views.get(w0.pid)!.page;
              const button = (...keys: string[]) => bannerNames(keys, newBuild.version)
                .map(name => page.getByRole('button', { name, exact: true })).reduce((a,b) => a.or(b));
              await call('observe-banner-click', { id, pid: w0.pid });
              await button('ariaCollapsed', 'ariaExpanded').click({ timeout: 10_000 });
              if (await call<boolean>('banner-confirmation-shown', { id }))
                await button(choice === 'later' ? 'cancelAria' : 'confirmAria').click({ timeout: 10_000 });
              return call('observed-banner-result', { id, choice });
            }
            const result = await runNativeRound(pins.round, { token: host.token, blocker: prepared.blocker, log: { ...update, waitForOldExit },
              banner: { state: () => call('banner-state'), click: (id, choice) => click(id, choice),
                resolve: request => call('resolve-blocker', request), applySources: () => call('apply-sources') },
              original: { replacement: pair, handoff: {
                host: hostScope, started: pid => readProcessIdentity(pid)?.started, waitForOldExit, observeReplacement: () => observe(newBuild, w0.pid),
                async pushAfterAttach(w, marker) {
                  const stream = upgradeEvents(scope, host.token, signal);
                  try {
                    assert.equal((await stream.next()).value?.type, 'host_stream');
                    await publishTitle(marker);
                    for await (const event of stream) {
                      if (!('patch' in event) || event.sessionId !== markerSession || event.patch?.title !== marker) continue;
                      await views.get(w.pid)!.page.getByText(marker, { exact: true }).waitFor({ timeout: 10_000 });
                      assert.equal(await birth(w.pid), w.started);
                      return { windowPid: w.pid, marker, seq: event.seq };
                    }
                    throw Error('missing Host marker');
                  } finally { await stream.return(); }
                }, readWindow: read,
                persisted: sessionId => hostCall(host, '/api/messages/list', { sessionId, limit: 200 }, 'persisted'),
                control: input => call('model-latch', input) },
                start() {
                  return { result: call('invoke-original', prepared.blocker), effects: () => call<number>('original-effect-count', prepared.blocker) };
                }, pending: side => readPending(side === 'old' ? w0.pid : latest().record.pid), confirmUpgrade: id => click(id, 'continue'),
                respond: decision => respond(latest().record.pid, prepared.blocker.requestId, decision),
                publishMarker: async (sessionId, title) => { await hostCall(host, '/api/sessions/update', { sessionId, patch: { title } }, 'barrier'); } },
              failureSnapshot: () => call('business-snapshot'), observeFirstFailure: () => call('snapshot-at-first-open-failure'),
              launchAttempts: count => call('native-open-attempts', { count }), seal: attempts => call('seal-observation', { round: pins.round, attempts }),
              async manualOpen() { await execute('/usr/bin/open', [bundle], { signal }); return call('manual-launch-attempt'); },
              readRecovered: async w => ({ ...await call<Awaited<ReturnType<RoundPorts['failureSnapshot']>>>('business-snapshot', { pid: w.pid }),
                host: await hostScope(), history: await read(w, pair.session, pair.queuedSession) }),
            }, signal);
            const transfer = await service.receipt();
            assert.ok(transfer.manifests > 0 && transfer.downloads > 0);
            const capture = (w: WindowObservation) => ({ pid: w.pid, started: w.started, version: w.version, commit: w.commit,
              ownerHash: createHash('sha256').update(w.host.owner).digest('hex'), executableHash: createHash('sha256').update(w.executable).digest('hex'),
              instance: w.host.instance, hostPid: w.host.pid, generation: w.host.generation, attachedSeq: w.attachedSeq });
            return { status: 'passed' as const, ...result, transfer, challenge, oldExit, old: capture(w0), next: capture(latest().record) };
          } finally { await Promise.all([...views.values()].map(view => view.disconnect())); }
        } finally { await stopHost(image.profile, host, Date.now() + 20_000); }
      } finally { await service.close(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  return isolation.status === 'opened' ? isolation.result : isolation;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [mode, mailbox] = process.argv.slice(2);
  assert.equal(mode, '--mailbox');
  assertRunAllowed(process.env);
  const job = JSON.parse(await readFile(path.join(mailbox, 'round.json'), 'utf8'));
  assert.match(job.nonce, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const result = await guestRound(job, job).catch(error => ({ status: 'failed' as const,
    reason: error instanceof Error && error.message === 'window-not-ready' ? 'window-not-ready' : 'native-round-failed' }));
  const output = path.join(mailbox, 'result-' + job.nonce);
  const temp = output + '.' + randomUUID();
  await writeFile(temp, JSON.stringify({ job, result }), { flag: 'wx', mode: 0o600 });
  await rename(temp, output);
  process.exitCode = result.status === 'passed' ? 0 : result.status === 'blocked' ? 4 : 5;
}
