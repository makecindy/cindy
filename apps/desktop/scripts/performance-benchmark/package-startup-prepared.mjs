// One process-cold launch of a previously verified, local-only candidate profile.
// This measures the packaged Main's direct editable-DOM milestone, not first-run setup.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { readPackageIdentity } from './startup-package-identity.mjs';
import { portFromProfile, processReceipt, readCandidateBuild } from './suite-package.mjs';

const exec = promisify(execFile);
const hash = (x) => createHash('sha256').update(x).digest('hex');
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const save = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const json = (x) => JSON.parse(x);
const stopWait = (child) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve();
  child.once('exit', resolve);
});
const exited = (child) => child.exitCode !== null || child.signalCode !== null;
async function logOffsets(dir) {
  const result = new Map();
  for (const name of await readdir(dir).catch(() => []))
    if (/^main-\d{4}-\d{2}-\d{2}\.log$/.test(name))
      result.set(name, (await stat(path.join(dir, name))).size);
  return result;
}
export async function newStartupLines(dir, offsets) {
  const lines = [];
  for (const name of await readdir(dir).catch(() => [])) {
    if (!/^main-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
    const bytes = await readFile(path.join(dir, name));
    const prior = offsets.get(name) ?? 0;
    if (bytes.length < prior) throw Error('log-shrank-during-launch');
    for (const line of bytes.subarray(prior).toString('utf8').split(/\r?\n/))
      if (/\[logger\] === App started ===|\[startup\] clock source=(?:electron-creation|runtime-uptime) |\[startup\] milestone main-window-(login-page-committed|protected-shell-committed|composer-editable-dom) t\+\d+ms/.test(line))
        lines.push(line);
  }
  return lines;
}
export async function readPreparedProfile(priorFile, expectedRunId) {
  const prior = json(await readFile(priorFile));
  assert(prior.schema === 'cindy-packaged-launch-v1' &&
    ['package-startup','package-reply'].includes(prior.sceneId), 'Expected verified local startup or reply');
  if (expectedRunId) assert.equal(prior.runId, expectedRunId, 'Prepared profile belongs to another run');
  assert(same(priorFile, path.join(path.dirname(prior.profileDir), 'launch.json')));
  const root = path.dirname(prior.profileDir);
  const receipt = json(await readFile(path.join(root, 'ui', 'receipt.json')));
  const cleanup = json(await readFile(path.join(root, 'cleanup.json')));
  assert(receipt.passed === true && receipt.runId === prior.runId &&
    receipt.sceneId === prior.sceneId && receipt.marker === prior.marker &&
    receipt.mainPid === prior.mainPid && same(receipt.profileDir, prior.profileDir) &&
    cleanup.mainExited === true && cleanup.mainPid === prior.mainPid &&
    cleanup.observedCreation === prior.mainCreatedUtc, 'Prepared profile receipt identity or cleanup mismatch');
  const sources = {};
  for (const name of ['ownership.json','index.json']) {
    const bytes = await readFile(path.join(root,'ui',name));
    const refs = receipt.sources.filter(s => s.file === name);
    assert(refs.length === 1 && refs[0].sha256 === hash(bytes), 'Prepared profile source digest mismatch');
    sources[name] = json(bytes);
  }
  const owner = sources['ownership.json'], index = sources['index.json'];
  assert(owner.runId === prior.runId && owner.mainCreatedUtc === prior.mainCreatedUtc &&
    owner.exeSha256 === prior.exeSha256 && owner.asarSha256 === prior.asarSha256,
    'Prepared profile owner identity mismatch');
  assert(owner.auth?.allowed === true && owner.auth.after?.mode === 'local' &&
    owner.auth.after.authenticated === false && owner.auth.after.canEnter === true,
    'Prepared profile must be verified local-only');
  assert(index.runId === prior.runId && index.sceneId === prior.sceneId, 'Prepared index run mismatch');
  if (prior.sceneId === 'package-startup')
    assert(index.documentReceipt?.reason === null && index.documentReceipt.mainPid === prior.mainPid &&
      index.editor?.editable === true && index.editor.documentVisible === true, 'Prepared local editor not verified');
  else assert(index.passed === true, 'Prior reply did not pass');
  assert(same(await realpath(prior.profileDir), prior.profileDir));
  return {prior,root};
}
async function main() {
  const args = process.argv.slice(2);
  assert(args.length === 4 && args[0] === '--prior-launch' && args[2] === '--out', 'arguments');
  const priorFile = path.resolve(args[1]), out = path.resolve(args[3]);
  const {prior,root} = await readPreparedProfile(priorFile);
  const build = await readCandidateBuild(prior.packageDir, prior.buildInfoPath,
    await readPackageIdentity(prior.packageDir));
  assert(build.exeSha256 === prior.exeSha256 && build.asarSha256 === prior.asarSha256);
  assert(same(await realpath(prior.exePath), prior.exePath));
  const previous = await readFile(path.join(prior.profileDir, 'DevToolsActivePort'), 'utf8').catch(() => null);
  const candidates = json((await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-Process Cindy -ErrorAction SilentlyContinue | Select-Object Id,Path | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: 10000 })).stdout || 'null');
  assert(![candidates].flat().filter(Boolean).some((p) => same(p.Path ?? '', prior.exePath)),
    'candidate-already-running');
  await mkdir(out); // Exclusive: prior reports and rejected attempts are never overwritten.
  const runId = randomUUID();
  const home = prior.sdkIsolation?.home;
  assert(prior.sdkIsolation?.ambientProviderCredentialsInherited === false &&
    same(home, path.join(root, 'os-home')));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PATHEXT|PROGRAMFILES(\(X86\))?|PROGRAMW6432|PROGRAMDATA|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|USERNAME|USERDOMAIN|OS)$/i.test(key)));
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME',
    'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR']) env[key] = prior.sdkIsolation[key];
  env.TEMP = env.TMP = path.join(home, 'Temp');
  const offsets = await logOffsets(path.join(prior.profileDir, 'logs'));
  const marker = 'suite-' + runId;
  const launchUtc = new Date().toISOString();
  const child = spawn(prior.exePath, ['--no-protocol-registration',
    '--user-data-dir=' + prior.profileDir, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', '--cindy-benchmark-marker=' + marker],
    { cwd: home, env, stdio: 'ignore', windowsHide: false });
  let browser, cdp, identity, status = 'rejected', reason = null, directMs = null,
    editor = null, lines = [];
  try {
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    identity = await processReceipt(child.pid);
    assert(same(identity.exe, prior.exePath) &&
      identity.commandLine.includes('--user-data-dir=' + prior.profileDir) &&
      identity.commandLine.includes('--cindy-benchmark-marker=' + marker), 'process-identity');
    const { port, ws } = await portFromProfile(child,prior.profileDir,previous);
    browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + ws, { timeout: 10000 });
    cdp = await browser.newBrowserCDPSession();
    const processes = (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
    assert(processes.filter((p) => p.type === 'browser' && p.id === child.pid).length === 1,
      'cdp-process-identity');
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      const matches = browser.contexts().flatMap((c) => c.pages());
      const values = await Promise.all(matches.map((page) => page.evaluate(() => ({
        hash: location.hash,
        editable: [...document.querySelectorAll('[data-chat-input-root] [contenteditable=true]')]
          .filter((el) => el.isContentEditable && !el.closest('[aria-hidden=true],[inert],[aria-disabled=true]') &&
            el.getBoundingClientRect().width > 0).length,
      })).catch(() => null)));
      const ready = values.filter((v) => v?.editable === 1 && v.hash?.startsWith('#/cc-agent/'));
      if (ready.length === 1) { editor = ready[0]; break; }
      await delay(100);
    }
    const logDeadline = Date.now() + 5000;
    do {
      lines = await newStartupLines(path.join(prior.profileDir, 'logs'), offsets);
      if (lines.some((x) => x.includes('main-window-composer-editable-dom'))) break;
      await delay(100);
    } while (Date.now() < logDeadline);
    const started = lines.filter((x) => x.includes('=== App started ==='));
    const protectedShell = lines.filter((x) => x.includes('main-window-protected-shell-committed'));
    const editable = lines.filter((x) => x.includes('main-window-composer-editable-dom'));
    const login = lines.filter((x) => x.includes('main-window-login-page-committed'));
    if (started.length !== 1 || protectedShell.length !== 1 || editable.length !== 1 || login.length || !editor)
      throw Error('direct-startup-milestones-incomplete');
    directMs = Number(editable[0].match(/ t\+(\d+)ms$/)?.[1]);
    assert(Number.isFinite(directMs) && directMs >= 0, 'invalid-main-milestone');
    status = 'passed';
  } catch (e) { reason = String(e.message); }
  finally {
    if (cdp) await Promise.race([cdp.send('Browser.close').catch(() => {}), delay(1000)]);
    if (!exited(child)) await Promise.race([stopWait(child), delay(2500)]);
    if (!exited(child)) child.kill();
    if (!exited(child)) await Promise.race([stopWait(child), delay(5000)]);
    await browser?.close().catch(() => {});
    const report = { schema: 'cindy-package-startup-prepared-v1', runId, marker,
      priorRunId: prior.runId, priorReceiptSha256: hash(await readFile(path.join(root, 'ui', 'receipt.json'))),
      package: { exeSha256: build.exeSha256, asarSha256: build.asarSha256,
        sourceRevision: build.sourceRevision, buildSourceDigest: build.buildSourceDigest },
      profileDir: prior.profileDir, mainPid: child.pid, mainCreatedUtc: identity?.created ?? null,
      launchUtc, status, reason, processToComposerEditableDomMs: directMs,
      condition: 'process-cold, existing local-only profile, OS cache uncontrolled',
      editor, startupLines: lines, mainExited: exited(child) };
    await save(path.join(out, 'report.json'), report);
    if (status !== 'passed' || !report.mainExited) process.exitCode = 2;
    process.stdout.write(JSON.stringify({ out, runId, status, directMs, mainExited: report.mainExited }) + '\n');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  await main();
