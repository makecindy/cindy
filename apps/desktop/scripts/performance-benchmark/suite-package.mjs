import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { collectionEnvironment } from './collection-handoff.mjs';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, open, lstat, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { historyTraceFile, verifyHistoryTrace } from './packaged-history-chromium.mjs';
import { readPackageIdentity } from './startup-package-identity.mjs';
import { restoreTestProfile } from './suite-test-profile.mjs';
import { verifyDirDistManifest } from '../../../../tools/shared/dir-dist-manifest.mjs';
import { sha256File } from '../../../../tools/shared/verify-sha256.mjs';

const exec = promisify(execFile);
const hash = (b) => createHash('sha256').update(b).digest('hex');
const save = (file, value) =>
  writeFile(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
async function checkedFile(dir, rel, expected) {
  assert(
    typeof rel === 'string' && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..'),
    'Unexpected evidence path',
  );
  const file = await realpath(path.join(dir, rel));
  const relative = path.relative(await realpath(dir), file);
  assert(
    relative &&
      !path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith('..' + path.sep),
    'Evidence outside run directory',
  );
  const bytes = await readFile(file);
  assert.equal(hash(bytes), expected, 'Evidence SHA-256 mismatch');
  return { file, bytes };
}
export async function readCandidateBuild(packageDir, buildFile, identity) {
  assert(buildFile, 'Matching --package-build FILE required');
  const raw = await readFile(buildFile);
  const b = JSON.parse(raw),
    dir = path.dirname(buildFile);
  assert.equal(b.schema, 'cindy-candidate-build-v1');
  assert.match(b.sourceRevision, /^[0-9a-f]{40}$/);
  assert.match(b.buildSourceDigest, /^[0-9a-f]{64}$/);
  assert(
    same(await realpath(packageDir), await realpath(b.packageDir)),
    'Candidate package directory differs',
  );
  assert.equal(identity.files.executable.sha256, b.exeSha256);
  assert.equal(identity.files.asar.sha256, b.asarSha256);
  await checkedFile(dir, b.sourceFiles, b.buildSourceDigest);
  const official = JSON.parse(
    (await checkedFile(dir, b.officialBuildInfo, b.officialBuildInfoSha256)).bytes,
  );
  const resource = await readFile(path.join(packageDir, 'resources', 'cindy-source.json'));
  assert.equal(hash(resource), b.sourceResourceSha256);
  assert.equal(JSON.parse(resource).sourceCommit, b.sourceRevision);
  assert.equal(official.commitSha, b.sourceRevision);
  assert(
    official.platform === 'win32' && official.arch === 'x64' && official.versionless === true,
    'Expected local versionless Windows candidate',
  );
  if (b.observedPi) {
    for (const key of ['binarySha256','patchSha256','manifestSha256','buildReceiptSha256'])
      assert.match(b.observedPi[key], /^[a-f0-9]{64}$/);
    assert.equal(b.observedPi.upstream,'b4afdddf44e059c67ccf5097e5317d913521b470','Unsupported observation Pi upstream');
    await checkedFile(packageDir,'resources/perf-pi/pi.exe',b.observedPi.binarySha256);
    await checkedFile(packageDir,'resources/perf-pi/.manifest',b.observedPi.manifestSha256);
    const runtime=JSON.parse((await checkedFile(dir,b.observedPi.buildReceipt,b.observedPi.buildReceiptSha256)).bytes);
    assert.equal(runtime.schema,'pi-observation-build-v1');
    for (const key of ['binarySha256','patchSha256','upstream'])
      assert.equal(runtime[key],b.observedPi[key],'Observation Pi build receipt mismatch: '+key);
  }
  return { ...b, verifiedPlatform:official.platform, samplingBuildDigest:b.observedPi ? hash(JSON.stringify([b.buildSourceDigest,b.observedPi])) :
    b.buildSourceDigest, buildInfoSha256: hash(raw) };
}
export async function processReceipt(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0);
  const ps =
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new();$p=Get-Process -Id ' +
    pid +
    " -ErrorAction Stop;$c=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.Id) -ErrorAction Stop;[pscustomobject]@{exe=$p.Path;created=$p.StartTime.ToUniversalTime().ToString('o');commandLine=$c.CommandLine}|ConvertTo-Json -Compress";
  return JSON.parse(
    (
      await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        windowsHide: true,
        timeout: 10000,
      })
    ).stdout.replace(/^\uFEFF/, ''),
  );
}
export async function portFromProfile(child, profile, previous=null, read=readFile) {
  const timeout = Date.now() + 90000;
  while (Date.now() < timeout) {
    if (child.exitCode !== null || child.signalCode)
      throw Error('Candidate exited before profile CDP readiness: ' + child.exitCode);
    try {
      const raw = await read(path.join(profile, 'DevToolsActivePort'), 'utf8');
      const [port, ws] = raw.trim().split(/\r?\n/);
      if (raw!==previous && /^\d+$/.test(port) && +port>0 && +port <= 65535 && /^\/devtools\/browser\/[\da-f-]+$/i.test(ws))
        return { port: +port, ws };
    } catch (e) {
      if (!['ENOENT','EBUSY'].includes(e.code)) throw e;
    }
    await delay(100);
  }
  throw Error('Candidate did not expose the owned profile CDP receipt');
}
// The installer's empty marker is absent from the pristine distribution.
// The expected file list and digests always come from the pinned source.
async function verifyInstalledFiles(target, files) {
  assert((await lstat(target)).isDirectory(), 'Invalid installed runtime directory');
  const expected = new Map(files.map(row=>[row.path,row]));
  assert(expected.size === files.length && !expected.has('.verified'), 'Invalid pinned file list');
  expected.set('.verified',{size:0,sha256:hash('')});
  const verifiedFiles = expected.size;
  const directories = new Set();
  for (const name of expected.keys()) {
    assert(name.split('/').every(part=>part && part !== '.' && part !== '..' && !/[\\:]/.test(part)), 'Invalid pinned file path');
    for (let dir=path.posix.dirname(name);dir!=='.';dir=path.posix.dirname(dir)) directories.add(dir);
  }
  async function visit(dir) {
    for (const entry of await readdir(dir,{withFileTypes:true})) {
      const file=path.join(dir,entry.name);
      const name=path.relative(target,file).split(path.sep).join('/');
      if (entry.isDirectory()) {
        assert(directories.has(name),'Unexpected installed runtime directory');
        await visit(file);
      } else {
        const pin=expected.get(name);
        assert(entry.isFile() && pin && (await lstat(file)).size===pin.size,'Unexpected installed runtime file');
        assert.equal(sha256File(file),pin.sha256,'Installed runtime digest differs');
        expected.delete(name);
      }
    }
  }
  await visit(target);
  assert.equal(expected.size,0,'Installed runtime missing pinned files');
  return {exactDistribution:true,verifiedFiles};
}

export async function installPinnedRuntime(profile,kind,build){
  if (kind === 'claude-code') {
    const repo=fileURLToPath(new URL('../../../../', import.meta.url));
    const pinned=JSON.parse(await readFile(path.join(repo,'tools/claude/latest.json')));
    const source=path.join(repo,'apps/claude-code-bin/win32-x64');
    const bytes=await readFile(path.join(source,'claude.exe'));
    const version=(await readFile(path.join(source,'.version'),'utf8')).trim();
    assert(/^\d+\.\d+\.\d+$/.test(version) && version===pinned.version,'Pinned Claude version invalid');
    const binarySha256=hash(bytes);
    assert(binarySha256===pinned.runtimeAssets?.['win32-x64']?.sha256,'Pinned Claude asset SHA invalid');
    const target=path.join(profile,'claude-code',version);
    const reused=(await lstat(path.join(target,'.verified')).catch(error=>{if(error.code!=='ENOENT')throw error;}))?.isFile();
    if (!reused) {
      await mkdir(target,{recursive:true});
      await writeFile(path.join(target,'claude.exe'),bytes,{flag:'wx'});
      await writeFile(path.join(target,'.verified'),'',{flag:'wx'});
    }
    const verified=await verifyInstalledFiles(target,[{path:'claude.exe',size:bytes.length,sha256:binarySha256}]);
    return {kind,version,binarySha256,...verified,...(reused?{reused:true}:{})};
  }
  assert(['codex','pi'].includes(kind));

    const source = kind==='pi' && build?.observedPi ? path.join(build.packageDir,'resources','perf-pi') : path.join(fileURLToPath(new URL('../../../../', import.meta.url)),
      kind==='codex'?'apps/codex-package-bin/win32-x64':'apps/pi-bin/win32-x64');
    if (kind==='pi' && build?.observedPi) {
      await checkedFile(build.packageDir,'resources/perf-pi/pi.exe',build.observedPi.binarySha256);
      await checkedFile(build.packageDir,'resources/perf-pi/.manifest',build.observedPi.manifestSha256);
    }
    assert(verifyDirDistManifest(source), 'Pinned agent package manifest invalid');
    const version = (await readFile(path.join(source,'.version'),'utf8')).trim();
    assert(/^\d+\.\d+\.\d+$/.test(version), 'Pinned agent version invalid');
    const target = path.join(profile,kind==='codex'?'codex-package':'pi',version);
    const manifest=await readFile(path.join(source,'.manifest'));
    const versionBytes=await readFile(path.join(source,'.version'));
    const sourceManifestSha256=hash(manifest);
    const files=JSON.parse(manifest).files;
    const binary=kind==='codex'?'bin/codex.exe':'pi.exe';
    const binarySha256=files.find(row=>row.path===binary)?.sha256;
    assert(binarySha256,'Pinned binary missing from distribution');
    const reused=(await lstat(path.join(target,'.verified')).catch(error=>{if(error.code!=='ENOENT')throw error;}))?.isFile();
    if (!reused) {
      await mkdir(path.dirname(target),{recursive:true});
      await cp(source,target,{recursive:true,force:false,errorOnExist:true});
      assert(verifyDirDistManifest(target), 'Copied agent package manifest invalid');
      await writeFile(path.join(target,'.verified'),'',{flag:'wx'});
    }
    const verified=await verifyInstalledFiles(target,[...files,
      {path:'.version',size:versionBytes.length,sha256:hash(versionBytes)},
      {path:'.manifest',size:manifest.length,sha256:sourceManifestSha256}]);
    return {kind,version,binarySha256,sourceManifestSha256,...verified,...(reused?{reused:true}:{})};
}
export async function runPackagedScene(s, ctx, slot, launchCollector) {
  const dest = ctx.sceneDest ?? path.join(ctx.out, s.id),
    profile = path.join(dest, 'profile'),
    home = path.join(dest, 'os-home');
  await mkdir(dest);
  await mkdir(profile);
  await mkdir(home);
  const restoredProfile = ctx['test-profile']
    ? await restoreTestProfile(ctx['test-profile'],ctx.candidateBuild,profile,ctx.profileProvenance)
    : null;
  let seededAgent = null;
  // The fixed local B1 reply uses the packaged Codex runtime. Fresh profiles
  // have no agent install, so seed the same manifest-verified local asset used
  // by B3 before launching the candidate. No account material is copied.
  const agentKind = ctx.b3Probe === true ? ctx.b3Engine : s.replyEngine ?? (s.id === 'package-reply' ? 'codex' : null);
  if (['codex','pi','claude-code'].includes(agentKind)) {
    seededAgent=await installPinnedRuntime(profile,agentKind);
  }
  const roaming = path.join(home, 'AppData', 'Roaming'),
    local = path.join(home, 'AppData', 'Local'),
    temp = path.join(home, 'Temp');
  for (const folder of [roaming, local, temp]) await mkdir(folder, { recursive: true });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PATHEXT|PROGRAMFILES(\(X86\))?|PROGRAMW6432|PROGRAMDATA|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|USERNAME|USERDOMAIN|OS)$/i.test(
        k,
      ),
    ),
  );
  Object.assign(env, {
    // The physical package-reply helper can serve a terminal/prepared scene.
    // Keep collection ownership on the registered suite slot, not the helper.
    ...collectionEnvironment({...ctx,collectionRequired:true},slot.id ?? s.id),
    USERPROFILE: home,
    HOME: home,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TEMP: temp,
    TMP: temp,
    CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    PI_CODING_AGENT_DIR: path.join(home, '.pi'),
  });
  // Measurement-only candidate probe. The packaged app still requires the
  // unique marker and private --user-data-dir before it writes B3 clock receipts.
  if (ctx.b3Probe === true) {
    env.XDT_B3_MAIN_CLOCK = '1';
    env.XDT_B3_CANDIDATE = '1';
  }
  const exe = await realpath(path.join(ctx.package, 'Cindy.exe')),
    marker = 'suite-' + ctx.runId;
  const launchUtc = new Date().toISOString();
  const f = await open(path.join(dest, 'process.log'), 'wx');
  let child, cdp, connection, closing, identity, traceScratch;
  try {
    if (s.id === 'package-history') {
      assert(/^suite-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(marker));
      traceScratch = await mkdtemp(path.join(await realpath(tmpdir()), 'cindy-trace-' + marker + '-'));
      env.CINDY_BENCH_CHROMIUM_TEMP = traceScratch;
    }
    child = spawn(
      exe,
      [
        '--no-protocol-registration',
        '--user-data-dir=' + profile,
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        '--cindy-benchmark-marker=' + marker,
      ],
      { cwd: home, env, windowsHide: false, stdio: ['ignore', f.fd, f.fd] },
    );
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    closing = new Promise((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );
    slot.executed = true;
    slot.pids = [child.pid];
    identity = await processReceipt(child.pid);
    assert(same(identity.exe, exe), 'Main process image differs from candidate');
    for (const flag of [
      '--no-protocol-registration',
      '--cindy-benchmark-marker=' + marker,
      '--user-data-dir=' + profile,
    ]) {
      assert(identity.commandLine.includes(flag), 'Main command line missing expected launch flag');
    }
    const { port, ws } = await portFromProfile(child, profile);
    const { chromium } = await import('playwright-core');
    connection = await chromium.connectOverCDP('ws://127.0.0.1:' + port + ws, { timeout: 15000 });
    cdp = await connection.newBrowserCDPSession();
    const processes = (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
    assert(
      processes.some((p) => p.type === 'browser' && p.id === child.pid),
      'CDP Main PID differs from candidate',
    );
    const launch = {
      schema: 'cindy-packaged-launch-v1',
      runId: ctx.runId,
      sceneId: s.id,
      marker,
      packageDir: ctx.package,
      exePath: exe,
      profileDir: profile,
      mainPid: child.pid,
      mainCreatedUtc: identity.created,
      launchUtc,
      protocolRegistrationDisabled: true,
      b3Probe: ctx.b3Probe === true,
      acceptTestTerms: ctx['accept-test-terms'] === 'yes',
      restoredProfile,
      sdkIsolation: {
        home,
        USERPROFILE: home,
        HOME: home,
        APPDATA: roaming,
        LOCALAPPDATA: local,
        CODEX_HOME: env.CODEX_HOME,
        CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
        PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR,
        ambientProviderCredentialsInherited: false,
        seededAgent,
      },
      cdpPort: port,
      buildInfoPath: ctx['package-build'],
      ...Object.fromEntries(
        ['sourceRevision', 'buildSourceDigest', 'exeSha256', 'asarSha256', 'buildInfoSha256'].map(
          (k) => [k, ctx.candidateBuild[k]],
        ),
      ),
    };
    const launchFile = path.join(dest, 'launch.json');
    await save(launchFile, launch);
    const attended = Number(ctx['await-local-seconds'] ?? 0);
    if (attended) {
      const until = Date.now() + attended * 1000;
      await save(path.join(dest, 'local-setup.json'), {
        runId: ctx.runId,
        mainPid: child.pid,
        profileDir: profile,
        deadlineUtc: new Date(until).toISOString(),
        action: 'Use the visible product login page to enter local mode in this profile.',
      });
      let ready = false;
      while (Date.now() < until && child.exitCode === null) {
        const pages = connection
          .contexts()
          .flatMap((context) => context.pages())
          .filter((page) => {
            try {
              const url = new URL(page.url());
              return (
                url.protocol === 'file:' &&
                /^\.vite\/renderer\/[^/]+\/index\.html$/.test(
                  path
                    .relative(path.join(ctx.package, 'resources', 'app.asar'), fileURLToPath(url))
                    .replaceAll('\\', '/'),
                )
              );
            } catch {
              return false;
            }
          });
        if (pages.length === 1)
          ready = await pages[0]
            .evaluate(
              () =>
                !!document.querySelector('[contenteditable=true]') &&
                !document.querySelector('[data-testid=login-skip-entry]'),
            )
            .catch(() => false);
        if (ready) break;
        await delay(1000);
      }
      assert(ready, 'Timed out waiting for attended local-mode setup');
    }
    const ui = path.join(dest, 'ui');
    await launchCollector([ctx.packageDriver, '--launch', launchFile, '--out', ui], ctx, slot);
    const receipt = JSON.parse(await readFile(path.join(ui, 'receipt.json')));
    for (const key of ['runId', 'sceneId', 'marker', 'mainPid'])
      assert.equal(receipt[key], launch[key], 'Driver launch identity mismatch: ' + key);
    assert(
      same(receipt.profileDir, profile) && receipt.passed === true,
      'Driver did not verify owned scenario',
    );
    assert(
      Array.isArray(receipt.sources) && receipt.sources.length,
      'Missing candidate measurement sources',
    );
    const files = [];
    for (const src of receipt.sources) {
      if (s.id === 'package-history' && src.file === historyTraceFile) continue;
      const { file } = await checkedFile(ui, src.file, src.sha256);
      files.push({ file, sha256: src.sha256 });
    }
    assert.deepEqual(await processReceipt(child.pid), identity);
    assert.deepEqual(await readPackageIdentity(ctx.package), ctx.packageIdentity);
    // The route index owns its span-linked recording; raw Desktop and OTel companions
    // stay adjacent for the existing report verifier, without counting the run twice.
    if (s.id === 'package-history') {
      const indexFile = files.find((f) => path.basename(f.file) === 'index.json');
      assert(indexFile, 'Missing history index');
      const history = JSON.parse(await readFile(indexFile.file));
      const [attempt] = history.attempts ?? [];
      assert(history.sceneId === s.id && history.runId === ctx.runId && history.attempts?.length === 1 &&
        attempt.name === 'run1' && Number.isFinite(attempt.routeToFirstDomMs), 'Missing history trace binding');
      const raw = files.filter(f => path.basename(f.file) === 'run1-report.json');
      assert(raw.length === 1 && raw[0].sha256 === attempt.rawSha256, 'History recording not bound to index');
      await verifyHistoryTrace(ui, attempt, JSON.parse(await readFile(raw[0].file)),
        {profileDir: profile, delivery: receipt.sources});
      return { files: [indexFile] };
    }
    if (s.id === 'package-reply' || s.replyEngine) {
      const indexFile = files.find((f) => path.basename(f.file) === 'index.json');
      if (indexFile && ctx.b3Probe !== true) {
        const index = JSON.parse(await readFile(indexFile.file));
        const recording = files.find((f) => path.basename(f.file) === 'run1-report.json');
        const otel = files.find((f) => path.basename(f.file) === 'run1-otel.json');
        if (recording && otel) {
          assert.equal(recording.sha256, index.rawSha256, 'Reply recording not bound to index');
          assert.equal(otel.sha256, index.otelSha256, 'Reply OTel not bound to index');
          return { files: [indexFile, recording] };
        }
      }
      if (indexFile) return { files: [indexFile] };
    }
    return { files };
  } finally {
    if (closing) {
      if (cdp) await Promise.race([cdp.send('Browser.close').catch(() => {}), delay(1000)]);
      const exited = () => child.exitCode !== null || child.signalCode !== null;
      // Desktop allows up to 16 s for disposers and arms a 20 s watchdog.
      // Allow those disposers to drain and freeze the recorder before escalation.
      const shutdownStarted=performance.now();
      if (!exited()) await Promise.race([closing, delay(22_000, undefined, {ref:false})]);
      const forcedTermination=!exited();
      if (forcedTermination) child.kill(); // Node retains the handle to the exact child we spawned.
      if (!exited()) await Promise.race([closing, delay(5000)]);
      let chromiumScratch;
      if (traceScratch && exited()) {
        try {
          await rm(traceScratch, {recursive:true, force:true, maxRetries:3});
          chromiumScratch = 'removed';
        } catch { chromiumScratch = 'cleanup-failed'; }
      }
      await save(path.join(dest, 'cleanup.json'), {
        mainPid: child.pid,
        mainExited: exited(),
        forcedTermination,
        exitCode: child.exitCode, signalCode: child.signalCode,
        shutdownWaitMs: Math.round(performance.now()-shutdownStarted),
        observedCreation: identity?.created ?? null,
        ...(traceScratch ? {chromiumScratch: chromiumScratch ?? 'retained-main-running'} : {}),
      });
      if (!exited()) throw Error('Owned candidate Main exit not confirmed');
      if (forcedTermination || child.signalCode || (child.exitCode !== null && child.exitCode !== 0)) throw Error('Owned candidate Main did not exit gracefully');
      if (chromiumScratch === 'cleanup-failed') throw Error('Owned Chromium trace scratch cleanup failed');
    } else if (traceScratch && !child?.pid) await rm(traceScratch, {recursive:true, force:true, maxRetries:3});
    await connection?.close().catch(() => {});
    await f.close();
  }
}
