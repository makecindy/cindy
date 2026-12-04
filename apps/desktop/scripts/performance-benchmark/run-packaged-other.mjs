import { waitForPackagedMainPage } from './packaged-main-page.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { readPackageIdentity } from './startup-package-identity.mjs';
import { readCandidateBuild, runPackagedScene } from './suite-package.mjs';
import { checkContract, inspectOwner, checkOwner, localMode } from './packaged-ui-driver.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

async function collect(launchFile, out) {
  const l = JSON.parse(await readFile(launchFile));
  const buildBytes = await readFile(l.buildInfoPath);
  checkContract(l, JSON.parse(buildBytes), launchFile, out);
  assert.equal(sha(buildBytes), l.buildInfoSha256);
  checkOwner(l, inspectOwner(l));
  const identity = await readPackageIdentity(l.packageDir);
  assert.equal(identity.files.executable.sha256, l.exeSha256);
  assert.equal(identity.files.asar.sha256, l.asarSha256);
  const [port, ws] = String(await readFile(path.join(l.profileDir, 'DevToolsActivePort'))).trim().split(/\r?\n/);
  assert.equal(Number(port), l.cdpPort);
  assert(/^\/devtools\/browser\/[a-f0-9-]+$/i.test(ws),'profile-cdp');
  await mkdir(out);
  const sources = [];
  const save = async (name, content) => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(JSON.stringify(content, null, 2) + '\n');
    await writeFile(path.join(out, name), bytes, { flag: 'wx' });
    sources.push({ file: name, sha256: sha(bytes) });
  };
  let browser, passed = false, reason = null, pageSelection;
  try {
    browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + ws, { timeout: 15000 });
    const cdp = await browser.newBrowserCDPSession();
    const before = (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
    const mains=before.filter(p=>p.type==='browser');
    assert(mains.length===1 && mains[0].id===l.mainPid,'cdp-main');
    const page=await waitForPackagedMainPage(browser,l.packageDir,{launch:l,onEvidence:v=>{pageSelection=v;}});
    let auth = await localMode(page);
    if (auth.reason === 'privacy-consent-required') {
      const agree = page.locator('[data-testid="login-consent-agree"]:visible');
      assert.equal(await agree.count(), 1);
      await agree.click({ timeout: 5000 });
      auth = await localMode(page);
    }
    assert(auth.allowed, 'local-mode-required');
    const command = op => page.evaluate(op => window.electronAPI.performanceTrace.command(op), op);
    const start = await command('start');
    assert.equal(start.phase, 'recording');
    await delay(1800);
    await page.evaluate(() => {
      const el = document.querySelector('[data-scroll-container]') ?? document.scrollingElement;
      if (el) el.scrollTop += 100;
    });
    await delay(4200);
    const during = (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
    const stop = await command('stop');
    assert.equal(stop.phase, 'ready');
    assert.equal(stop.reportId, start.reportId);
    const found = [];
    for (const e of await readdir(path.join(l.profileDir, 'owners'), { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = path.join(l.profileDir, 'owners', e.name, 'diagnostics', 'performance-traces', stop.reportId);
      if ((await stat(path.join(dir, 'report.json')).catch(() => null))?.isFile()) found.push(dir);
    }
    assert.equal(found.length, 1);
    const raw = await readFile(path.join(found[0], 'report.json'));
    const otel = await readFile(path.join(found[0], 'otel-traces.json'));
    const report = JSON.parse(raw);
    assert.equal(report.reportId, stop.reportId);
    const types = {};
    for (const sample of report.samples ?? []) {
      for (const proc of sample.processes ?? []) {
        types[proc.type ?? 'missing'] = (types[proc.type ?? 'missing'] ?? 0) + 1;
      }
    }
    await save('report.json', raw);
    await save('otel-traces.json', otel);
    await save('index.json', {
      schema: 'cindy-packaged-other-probe-v1', runId: l.runId, reportId: stop.reportId,
      mainPid: l.mainPid, mainCreatedUtc: l.mainCreatedUtc,
      exeSha256: l.exeSha256, asarSha256: l.asarSha256,
      auth: { mode: auth.after?.mode, authenticated: auth.after?.authenticated },
      sampleCount: report.samples?.length ?? 0, processTypes: types,
      resourceCoverage: report.coverage?.resources ?? null, partial: report.partial,
      initialCdpTypes: before.map(p => p.type), duringCdpTypes: during.map(p => p.type),
      reportSha256: sha(raw), otelSha256: sha(otel)
    });
    checkOwner(l, inspectOwner(l));
    passed = true;
  } catch (e) {
    reason = String(e.message);
    await save('error.json', { reason, errorClass: e.name });
  } finally {
    await browser?.close().catch(() => {});
    await writeFile(path.join(out, 'receipt.json'), JSON.stringify({
      schema: 'cindy-packaged-ui-v1', runId: l.runId, sceneId: l.sceneId,
      marker: l.marker, mainPid: l.mainPid, profileDir: l.profileDir,
      passed, reason, sources, pageSelection
    }, null, 2) + '\n', { flag: 'wx' });
  }
  if (!passed) process.exitCode = 1;
}

async function run(out, buildFile) {
  const build = JSON.parse(await readFile(buildFile));
  const identity = await readPackageIdentity(build.packageDir);
  const candidateBuild = await readCandidateBuild(build.packageDir, buildFile, identity);
  await mkdir(out);
  const runId = randomUUID(), slot = { id: 'package-reply', executed: false, pids: [] };
  const ctx = { out, package: build.packageDir, 'package-build': buildFile, candidateBuild,
    packageIdentity: identity, packageDriver: fileURLToPath(import.meta.url),
    runId, b3Probe: true, b3Engine: 'codex' };
  try {
    const result = await runPackagedScene({ id: 'package-reply' }, ctx, slot, async argv => {
      const child = spawn(process.execPath, [...argv, '--collector'], {
        cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
      });
      const logs = [];
      for (const [stream, label] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']])
        stream.on('data', b => logs.push({ stream: label, text: b.toString('utf8') }));
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      await writeFile(path.join(out, 'collector-log.json'), JSON.stringify({ code, logs }, null, 2) + '\n', { flag: 'wx' });
      assert.equal(code, 0, 'resource-collector-failed');
    });
    await writeFile(path.join(out, 'run.json'), JSON.stringify({ runId, status: 'accepted', slot, files: result.files }, null, 2) + '\n', { flag: 'wx' });
  } catch (e) {
    await writeFile(path.join(out, 'run.json'), JSON.stringify({ runId, status: 'rejected', reason: e.message, slot }, null, 2) + '\n', { flag: 'wx' });
    process.exitCode = 1;
  }
}
const argv = process.argv.slice(2);
if (argv[0] === '--run' && argv[2] === '--build' && argv.length === 4 && path.isAbsolute(argv[1]) && path.isAbsolute(argv[3])) await run(argv[1], argv[3]);
else if (argv[0] === '--launch' && argv[2] === '--out' && argv[4] === '--collector') await collect(argv[1], argv[3]);
else throw Error('Expected --run ABS_OUTPUT --build ABS_MANIFEST or --launch FILE --out DIR --collector');
