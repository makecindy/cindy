import { waitForPackagedMainPage } from './packaged-main-page.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { readPackageIdentity } from './startup-package-identity.mjs';
import { readCandidateBuild } from './suite-package.mjs';
import { runPackageScene } from './packaged-ui-scenes.mjs';
import { runB3PackageScene } from './packaged-b3-scene.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const same = (a, b) => path.relative(a, b) === '';
const json = (data) => JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
const hex = (s, n) => typeof s === 'string' && s.length === n && /^[a-f0-9]+$/i.test(s);

export function checkContract(l, build, launch, out) {
  const parent = path.dirname(launch);
  assert(
    l.schema === 'cindy-packaged-launch-v1' && build.schema === 'cindy-candidate-build-v1',
    'schema',
  );
  assert(
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(l.runId) &&
      /^suite-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(l.marker),
    'run-identity',
  );
  assert(
    ['package-startup', 'package-history', 'package-reply', 'package-reply-pi', 'package-reply-claude'].includes(l.sceneId) &&
      path.basename(parent) === l.sceneId,
    'scene',
  );
  assert(
    [launch, out, l.packageDir, l.exePath, l.profileDir, l.buildInfoPath, build.packageDir].every(
      (p) => path.isAbsolute(p),
    ),
    'absolute-paths',
  );
  assert(
    same(out, path.join(parent, 'ui')) &&
      same(l.profileDir, path.join(parent, 'profile')) &&
      path.basename(launch) === 'launch.json' &&
      same(l.exePath, path.join(l.packageDir, 'Cindy.exe')),
    'scene-paths',
  );
  for (const k of ['sourceRevision', 'buildSourceDigest', 'exeSha256', 'asarSha256']) {
    assert(hex(l[k], k === 'sourceRevision' ? 40 : 64) && l[k] === build[k], k);
  }
  assert(
    build.sourceFiles === 'source-files.json' &&
      build.officialBuildInfo === 'forge-build-info.json',
    'build-artifacts',
  );
  assert(
    Number.isSafeInteger(l.mainPid) &&
      l.mainPid > 0 &&
      Number.isInteger(l.cdpPort) &&
      l.cdpPort > 0 &&
      l.cdpPort <= 65535,
    'process-or-port',
  );
  for (const date of [l.mainCreatedUtc, l.launchUtc])
    assert(
      typeof date === 'string' && date.endsWith('Z') && Number.isFinite(Date.parse(date)),
      'utc',
    );
}
const ps = (script, env) =>
  json(
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new();' + script], {
      env: { ...process.env, ...env },
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 1024 * 1024,
    }),
  );
// Only return normalized evidence about the specified process. Native argv parsing preserves quoted Windows paths.
const winApi = String.raw`Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class CandidateWin {
 [DllImport("shell32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr CommandLineToArgvW(string c,out int n);
 [DllImport("kernel32.dll")] public static extern IntPtr LocalFree(IntPtr p);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
 [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from,uint to,bool attach);
 [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int command);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
}
"@
`;
export function focusOwnedMain(l) {
  return ps(
    winApi + String.raw`
$ErrorActionPreference='Stop'
$p=Get-Process -Id ([int]$env:CANDIDATE_MAIN_PID)
if($p.StartTime.ToUniversalTime().ToString('o') -ne $env:CANDIDATE_MAIN_CREATED){throw 'main-generation-changed'}
$h=$p.MainWindowHandle
if($h -eq [IntPtr]::Zero){[pscustomobject]@{attempted=$false;focused=$false}|ConvertTo-Json;return}
[void][CandidateWin]::ShowWindow($h,9)
$activated=(New-Object -ComObject WScript.Shell).AppActivate($p.Id)
$setForeground=$false
$attachedForeground=$false
$setForegroundAfterAttach=$false
$foreground=[CandidateWin]::GetForegroundWindow()
for($i=0;$i -lt 5 -and $foreground -ne $h;$i++){
  Start-Sleep -Milliseconds 50
  $foreground=[CandidateWin]::GetForegroundWindow()
}
if($foreground -ne $h){
  $setForeground=[CandidateWin]::SetForegroundWindow($h)
  $foreground=[CandidateWin]::GetForegroundWindow()
  for($i=0;$i -lt 5 -and $foreground -ne $h;$i++){
    Start-Sleep -Milliseconds 50
    $foreground=[CandidateWin]::GetForegroundWindow()
  }
}
if($foreground -ne $h -and $foreground -ne [IntPtr]::Zero){
  $foregroundPid=[uint32]0
  $foregroundThread=[CandidateWin]::GetWindowThreadProcessId($foreground,[ref]$foregroundPid)
  $currentThread=[CandidateWin]::GetCurrentThreadId()
  if($foregroundThread -ne 0 -and $foregroundThread -ne $currentThread){
    $attachedForeground=[CandidateWin]::AttachThreadInput($currentThread,$foregroundThread,$true)
    if($attachedForeground){
      try {
        [void][CandidateWin]::BringWindowToTop($h)
        $setForegroundAfterAttach=[CandidateWin]::SetForegroundWindow($h)
      } finally {
        [void][CandidateWin]::AttachThreadInput($currentThread,$foregroundThread,$false)
      }
      $foreground=[CandidateWin]::GetForegroundWindow()
    }
  }
}
$foreground=[CandidateWin]::GetForegroundWindow()
$foregroundPid=[uint32]0
if($foreground -ne [IntPtr]::Zero){[void][CandidateWin]::GetWindowThreadProcessId($foreground,[ref]$foregroundPid)}
[pscustomobject]@{attempted=$true;focused=($foreground -eq $h);mainHandle=$h.ToInt64().ToString();foregroundHandle=$foreground.ToInt64().ToString();foregroundPid=$foregroundPid;appActivate=$activated;setForeground=$setForeground;attachedForeground=$attachedForeground;setForegroundAfterAttach=$setForegroundAfterAttach}|ConvertTo-Json
`,
    { CANDIDATE_MAIN_PID: String(l.mainPid), CANDIDATE_MAIN_CREATED: l.mainCreatedUtc },
  );
}
export function inspectOwner(l, { waitingForPort = false } = {}) {
  return ps(
    winApi +
      String.raw`
$ErrorActionPreference='Stop'
$p=Get-Process -Id ([int]$env:CANDIDATE_MAIN_PID)
$c=Get-CimInstance Win32_Process -Filter ("ProcessId="+$p.Id)
$n=0; $ptr=[CandidateWin]::CommandLineToArgvW($c.CommandLine,[ref]$n)
try {
  $argsList=@(for($i=1;$i -lt $n;$i++){[Runtime.InteropServices.Marshal]::PtrToStringUni([Runtime.InteropServices.Marshal]::ReadIntPtr($ptr,$i*[IntPtr]::Size))})
} finally { [void][CandidateWin]::LocalFree($ptr) }
$port=[int]$env:CANDIDATE_CDP_PORT
$owned=if($env:CANDIDATE_WAITING_FOR_PORT -eq '1') {
  Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $port
} else { Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop }
[pscustomobject]@{exe=$p.Path;createdUtc=$p.StartTime.ToUniversalTime().ToString('o');switches=@($argsList | Where-Object {$_ -match '^--(user-data-dir|remote-debugging-address|remote-debugging-port|cindy-benchmark-marker)=|^--no-protocol-registration$'});listen=@($owned|Select-Object LocalAddress,OwningProcess)} | ConvertTo-Json -Depth 4
`,
    { CANDIDATE_MAIN_PID: String(l.mainPid), CANDIDATE_CDP_PORT: String(l.cdpPort), CANDIDATE_WAITING_FOR_PORT: waitingForPort ? '1' : '0' },
  );
}
export function checkOwner(l, os) {
  assert(checkProfilePortOwner(l, os, '--cindy-benchmark-marker=' + l.marker), 'cdp-owner');
}

// A staged profile can retain its old endpoint until Chromium publishes this launch.
export function checkProfilePortOwner(l, os, markerSwitch) {
  assert(same(l.exePath, os.exe) && os.createdUtc === l.mainCreatedUtc, 'main-identity');
  assert.deepEqual(
    os.switches.slice().sort(),
    [
      '--no-protocol-registration',
      '--user-data-dir=' + l.profileDir,
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      ...(markerSwitch ? [markerSwitch] : []),
    ].sort(),
    'main-switches',
  );
  return os.listen.length === 1 &&
    os.listen[0]?.OwningProcess === l.mainPid &&
    os.listen[0].LocalAddress === '127.0.0.1';
}
export function nativeState(pid) {
  return ps(
    winApi +
      String.raw`
$p=Get-Process -Id ([int]$env:CANDIDATE_MAIN_PID) -ErrorAction Stop
$h=$p.MainWindowHandle
[pscustomobject]@{handle=$h.ToInt64().ToString();visible=[CandidateWin]::IsWindowVisible($h);focused=($h -ne [IntPtr]::Zero -and [CandidateWin]::GetForegroundWindow() -eq $h);minimized=[CandidateWin]::IsIconic($h)} | ConvertTo-Json
`,
    { CANDIDATE_MAIN_PID: String(pid) },
  );
}
export async function localMode(page) {
  const read = () =>
    page.evaluate(async () => {
      const a = await window.electronAPI.authInitialize();
      return { mode: a.mode, authenticated: a.isAuthenticated, canEnter: a.canEnterApp };
    });
  const before = await read();
  const local = (a) => a.mode === 'local' && a.authenticated === false && a.canEnter === true;
  if (local(before)) return { before, after: before, allowed: true };
  if (before.authenticated || before.mode !== 'signed-out')
    return { before, allowed: false, reason: 'local-mode-required' };
  const consent = page.locator('[data-testid="login-consent-dialog"]:visible');
  const entry = page.locator(
    '[data-testid="login-skip-entry"]:visible,[data-testid="login-local-mode"]:visible',
  );
  if (await consent.count()) return { before, allowed: false, reason: 'privacy-consent-required' };
  try {
    await entry.first().waitFor({ timeout: 30000 });
    await page.waitForFunction(() => {
      const buttons=[...document.querySelectorAll('[data-testid="login-skip-entry"],[data-testid="login-local-mode"]')]
        .filter(e=>e.getClientRects().length);
      return buttons.length===1 && !buttons[0].disabled;
    },null,{timeout:30000});
  } catch {
    const transitioned = await read();
    if (local(transitioned)) return { before, after: transitioned, allowed: true, transition: 'startup-local-mode' };
    return { before, allowed: false, reason: 'local-entry-unavailable' };
  }
  if ((await entry.count()) !== 1 || !(await entry.isEnabled())) {
    const transitioned = await read();
    if (local(transitioned)) return { before, after: transitioned, allowed: true, transition: 'startup-local-mode' };
    return { before, allowed: false, reason: 'local-entry-unavailable' };
  }
  await entry.click({ timeout: 5000 });
  await page
    .waitForFunction(
      () =>
        document.querySelector('[data-testid="login-consent-dialog"]') ||
        !location.hash.includes('/login'),
      null,
      { timeout: 5000 },
    )
    .catch(() => {});
  if (await consent.count()) return { before, allowed: false, reason: 'privacy-consent-required' };
  const after = await read();
  return {
    before,
    after,
    allowed: local(after),
    reason: local(after) ? null : 'local-mode-required',
  };
}

// A restored profile must reach the app through the renderer's own auth startup.
// Its owner can still be changing while the packaged splash is visible.
export async function restoredLocalMode(page, profileDir, provenance, timeoutMs = 60000) {
  const start = performance.now();
  const logs = path.join(profileDir, 'logs');
  let target = null;
  do {
    const names = await readdir(logs).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    target = null;
    for (const name of names.filter(name => /^main-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort()) {
      const body = await readFile(path.join(logs, name), 'utf8');
      const latest = [...body.matchAll(/^\[[^\r\n\]]+\] \[INFO *\] \[r:app-shell-cover\] startup target changed (\{[^\r\n]*\})\r?$/gm)].at(-1);
      if (latest) target = JSON.parse(latest[1]);
    }
    if (target?.target === 'app' && Number.isSafeInteger(target.generation)) break;
    if (performance.now() - start >= timeoutMs)
      return { allowed: false, reason: 'restored-shell-not-ready', shellTarget: target?.target ?? null };
    await delay(200);
  } while (true);

  for (const name of ['app-session.json', 'analytics-settings.json']) {
    const file = path.join(profileDir, name);
    const info = await lstat(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info?.isFile() || info.nlink !== 1 || info.size >= 2 * 1024 * 1024
      || !same(await realpath(file), file) || sha(await readFile(file)) !== provenance.files?.[name])
      return { allowed: false, reason: 'restored-profile-files-changed' };
  }
  const state = await page.evaluate(async () => {
    const a = await window.electronAPI.authInitialize();
    return { mode: a.mode, authenticated: a.isAuthenticated, canEnter: a.canEnterApp,
      generation: a.ownerGeneration, boundaryPending: a.ownerBoundaryPending === true };
  });
  const allowed = state.mode === 'local' && state.authenticated === false && state.canEnter === true
    && !state.boundaryPending && state.generation === target.generation;
  return { before: state, after: state, allowed, reason: allowed ? null : 'restored-local-profile-required',
    shellGeneration: target.generation, waitMs: performance.now() - start };
}

export async function ensureLocalMode(page, acceptTestTerms = false) {
  let auth = await localMode(page);
  if (acceptTestTerms === true && auth.reason === 'privacy-consent-required') {
    const agree = page.locator('[data-testid="login-consent-agree"]:visible');
    assert.equal(await agree.count(), 1, 'privacy-consent-control');
    await agree.click({ timeout: 5000 });
    auth = await localMode(page);
    auth.consentAction = 'clicked-visible-test-profile-agree';
  }
  return auth;
}

// A fresh local profile can show the product welcome dialog over the composer.
// Dismiss it through the visible UI before any scene decides that a row or input
// is interactable. This setup time is never counted as a renderer stage.
export async function dismissWelcome(page) {
  const welcome = page.getByRole('dialog').filter({
    has: page.getByRole('heading', { name: '欢迎使用 Cindy' }),
  });
  const count = await welcome.count();
  assert(count <= 1, 'unique-welcome-dialog');
  if (count === 0) return { present: false, dismissed: false };
  const buttons = welcome.locator('button');
  assert.equal(await buttons.count(), 2, 'welcome-controls');
  assert.equal((await buttons.last().innerText()).trim(), '开始', 'welcome-start-control');
  await buttons.first().click({ timeout: 5000 });
  await welcome.waitFor({ state: 'hidden', timeout: 5000 });
  return { present: true, dismissed: true, action: 'visible-welcome-skip' };
}

export async function saveSource(out, sources, stem, obj) {
  assert(/^[a-zA-Z0-9-]+$/.test(stem), 'source-stem');
  const file = stem + '.json';
  const bytes = Buffer.isBuffer(obj) ? obj : Buffer.from(JSON.stringify(obj, null, 2) + '\n');
  await writeFile(path.join(out, file), bytes, { flag: 'wx' });
  sources.push({ file, sha256: sha(bytes) });
}
// Restored profiles open the shell before the provider IPC and DB may accept writes.
export async function waitForOwnedServices(profileDir, timeoutMs=60000) {
  const logs=path.join(profileDir,'logs');
  const start=performance.now();
  let maker=false, db=null;
  do {
    const names=await readdir(logs).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    for (const n of names.filter(n=>/^main-\d{4}-\d{2}-\d{2}\.log$/.test(n))) {
      const body=await readFile(path.join(logs,n),'utf8');
      maker ||= body.includes('[maker-ipc] maker:* IPC handlers registered');
      if (body.includes('[DbClient] smoke OK, table count =')) db='worker';
      else if (body.includes('[DbClient] inproc fallback active after worker takeover failed')) db='inproc-fallback';
    }
    if (maker && db) return {maker,db,waitMs:performance.now()-start};
    await delay(200);
  } while(performance.now()-start < timeoutMs);
  throw Error('owned-services-not-ready');
}
export async function drive(launch, out) {
  assert(
    path.isAbsolute(launch) &&
      path.isAbsolute(out) &&
      same(out, path.join(path.dirname(launch), 'ui')),
    'output-path',
  );
  assert(same(await realpath(path.dirname(launch)), path.dirname(launch)), 'scene-realpath');
  const l = json(await readFile(launch));
  await mkdir(out);
  const receipt = {
    schema: 'cindy-packaged-ui-v1',
    runId: l.runId,
    sceneId: l.sceneId,
    marker: l.marker,
    mainPid: l.mainPid,
    profileDir: l.profileDir,
    passed: false,
    sources: [],
  };
  const save = (stem, obj) => saveSource(out, receipt.sources, stem, obj);
  let browser;
  let sceneStage = 'candidate-ownership';
  try {
    const buildBytes = await readFile(l.buildInfoPath),
      build = json(buildBytes);
    checkContract(l, build, launch, out);
    assert(sha(buildBytes) === l.buildInfoSha256, 'build-manifest-sha');
    assert(same(await realpath(l.packageDir), await realpath(build.packageDir)), 'package-root');
    for (const p of [
      l.profileDir,
      l.packageDir,
      l.exePath,
      path.join(l.packageDir, 'resources', 'app.asar'),
    ])
      assert(same(await realpath(p), p), 'unexpected-realpath');
    const is = await readPackageIdentity(l.packageDir);
    assert(
      is.files.executable.sha256 === l.exeSha256 && is.files.asar.sha256 === l.asarSha256,
      'package-sha',
    );
    await readCandidateBuild(l.packageDir, l.buildInfoPath, is);
    checkOwner(l, inspectOwner(l));
    const [port, ws] = String(await readFile(path.join(l.profileDir, 'DevToolsActivePort')))
      .trim()
      .split(/\r?\n/);
    assert(
      Number(port) === l.cdpPort && /^\/devtools\/browser\/[a-f0-9-]+$/i.test(ws),
      'profile-cdp',
    );
    browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + ws, { timeout: 10000 });
    const root = await browser.newBrowserCDPSession();
    const mains = (await root.send('SystemInfo.getProcessInfo')).processInfo.filter(
      (p) => p.type === 'browser',
    );
    await root.detach();
    assert(mains.length === 1 && mains[0].id === l.mainPid, 'cdp-main');
    sceneStage = 'candidate-main-renderer';
    const page = await waitForPackagedMainPage(browser,l.packageDir,{launch:l,
      onEvidence: value => { receipt.pageSelection=value; },
    });
    sceneStage = 'candidate-auth';
    if (l.b3Probe === true || l.acceptTestTerms === true) await save('auth-page', await page.evaluate(() => ({
      hash: location.hash,
      readyState: document.readyState,
      visibleTestIds: [...document.querySelectorAll('[data-testid]')]
        .filter(e => e.getClientRects().length).map(e => e.getAttribute('data-testid')).slice(0, 40),
    })));
    const auth = l.restoredProfile
      ? await restoredLocalMode(page, l.profileDir, l.restoredProfile)
      : await ensureLocalMode(page, l.acceptTestTerms === true);
    await save('ownership', {
      runId: l.runId,
      exeSha256: l.exeSha256,
      asarSha256: l.asarSha256,
      mainCreatedUtc: l.mainCreatedUtc,
      cdpPort: l.cdpPort,
      auth,
    });
    if (l.b3Probe === true && !auth.allowed) await save('auth-page-after', await page.evaluate(() => ({
      hash:location.hash,readyState:document.readyState,
      visibleTestIds:[...document.querySelectorAll('[data-testid]')]
        .filter(e=>e.getClientRects().length).map(e=>e.getAttribute('data-testid')).slice(0,60),
      localButtons:[...document.querySelectorAll('[data-testid="login-skip-entry"],[data-testid="login-local-mode"]')]
        .map(e=>({id:e.getAttribute('data-testid'),visible:!!e.getClientRects().length,disabled:e.disabled})),
    })));
    assert(auth.allowed, auth.reason);
    sceneStage = 'local-services-wait';
    if (l.restoredProfile && l.sceneId!=='package-startup') {
      await save('owned-services-ready',await waitForOwnedServices(l.profileDir));
    }
    await page.waitForFunction(async () => {
      try {
        const [sessions, providers] = await Promise.all([
          window.electronAPI.localDb.sessions.list(1, 'active'),
          window.electronAPI.maker.listProviders(),
        ]);
        return Array.isArray(sessions) && Array.isArray(providers?.providers);
      } catch {
        return false;
      }
    }, null, { timeout: 60000 });
    sceneStage = 'local-services-ready';
    if (l.b3Probe !== true) await save('welcome-setup', await dismissWelcome(page));
    sceneStage = 'scene-start';
    receipt.passed = await (l.b3Probe === true ? runB3PackageScene : runPackageScene)({
      l,
      browser,
      page,
      save,
      out,
      addChromiumSource: ({file, bytes, sha256, reportId}) => receipt.sources.push({file, bytes, sha256, reportId, role:'chromium-trace'}),
      native: () => nativeState(l.mainPid),
      focus: () => focusOwnedMain(l),
      stage: (value) => { sceneStage = value; },
    });
    checkOwner(l, inspectOwner(l));
  } catch (e) {
    receipt.passed = false;
    const knownCause = ['session-create', 'seed-write', 'provider-create', 'route-proof', 'session-route']
      .filter((code) => new RegExp('(?:^|[^a-z-])' + code + '(?:$|[^a-z-])').test(String(e.message)));
    receipt.reason =
      e.code === 'ERR_ASSERTION' && /^[a-z0-9-]+$/.test(e.message)
        ? e.message
        : knownCause.length === 1 ? knownCause[0] : 'ui-driver-error';
    receipt.errorClass = e.name;
    receipt.errorStage = sceneStage;
    const message = String(e.message);
    receipt.errorFlags = {
      methodMissing: /not a function/.test(message),
      propertyMissing: /Cannot read properties of (?:undefined|null)/.test(message),
      precondition: /PRECONDITION_FAILED|Account changed|not ready/i.test(message),
      invalidParams: /INVALID_PARAMS|invalid agentKind/i.test(message),
      contextClosed: /Execution context was destroyed|Target closed|Page closed/i.test(message),
    };
    // Fresh local test profiles contain no account credentials. Retain only the
    // first diagnostic line, with paths, URLs and opaque identifiers removed.
    receipt.errorSummary = message.split(/\r?\n/, 1)[0]
      .replace(/(?:[A-Za-z]:\\|https?:\/\/)[^\s]*/g, '<location>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '<id>')
      .slice(0, 180);
    if (!receipt.sources.some((s) => s.file === 'index.json'))
      await save('index', {
        runId: l.runId,
        sceneId: l.sceneId,
        status: 'not-accepted',
        reason: receipt.reason,
      });
  } finally {
    // Playwright disconnects a connectOverCDP client. Main lifecycle belongs to suite.
    if (browser)
      await browser.close().catch(() => {
        receipt.passed = false;
        receipt.reason = 'cdp-disconnect-error';
      });
    await writeFile(path.join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', {
      flag: 'wx',
    });
  }
  return receipt;
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [a, launch, b, out, ...extra] = process.argv.slice(2);
  assert(a === '--launch' && b === '--out' && !extra.length);
  if (!(await drive(launch, out)).passed) process.exitCode = 1;
}
