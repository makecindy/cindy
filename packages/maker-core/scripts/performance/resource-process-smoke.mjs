/** Lightweight owned Node-child correctness smoke; no model, user profile or CPU pressure. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureProcessResources } from './process-resource-observation.mjs';
import { resourceCapability } from './resource-platform-capabilities.mjs';
const [outArg, ...extra] = process.argv.slice(2); assert(outArg && !extra.length, 'Expected NEW_DIRECTORY');
const out = path.resolve(outArg); await mkdir(out);
const files = ['process-resource-platform.mjs', 'process-resource-observation.mjs', 'resource-platform-capabilities.mjs', 'resource-process-smoke.mjs'];
const fingerprints = async () => Promise.all(files.map(async name => ({ path: name,
  sha256: createHash('sha256').update(await readFile(fileURLToPath(new URL(name, import.meta.url)))).digest('hex') })));
const report = { schema: 'cindy-cross-platform-process-smoke-v1', sampleClass: 'functional', platform: process.platform,
  arch: process.arch, passed: false, sourceBefore: await fingerprints(), samples: [], modelRequests: 0, profileAccess: false };
let child, exit;
try {
  const capability = resourceCapability('process-counters');
  if (!capability.supported) { report.status = 'unsupported'; report.reason = capability.reason; }
  else {
    child = spawn(process.execPath, ['-e', "process.send('ready');process.on('message',()=>process.exit(0));"], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    exit = once(child, 'exit');
    await once(child, 'message');
    const subjects = [{ pid: process.pid, role: 'driver-node-host' }, { pid: child.pid, role: 'owned-node-child' }];
    report.samples.push(await captureProcessResources(subjects, 'running-first'));
    await new Promise(resolve => setTimeout(resolve, 50));
    report.samples.push(await captureProcessResources(subjects, 'running-second'));
    child.send('exit'); const [code] = await exit; report.childExitCode = code;
    report.samples.push(await captureProcessResources(subjects, 'after-exit'));
    assert.equal(code, 0);
    const [first, second, last] = report.samples;
    for (const [i, row] of first.processes.entries()) {
      assert(row.createdAt && row.cpuSeconds !== null); assert.equal(second.processes[i].createdAt, row.createdAt);
      assert(second.processes[i].cpuSeconds >= row.cpuSeconds); assert.equal(row.cpuPercentOneCore, null);
      if (process.platform === 'darwin') {
        assert.equal(second.processes[i].cpuPercentOneCore, null);
        assert.equal(second.processes[i].fieldStatus.cpuPercentOneCore.reason, 'identity-resolution-insufficient');
      } else assert(second.processes[i].cpuPercentOneCore !== null);
    }
    assert.equal(last.processes[1].cpuSeconds, null); assert.equal(last.processes[1].workingSetBytes, null);
    assert(last.processes[0].cpuSeconds !== null); assert.equal(last.processes.length, 2);
    report.status = 'completed'; report.passed = true;
  }
} catch { report.status = 'failed'; report.reason = 'resource-correctness-failed'; }
finally {
  if (child && child.exitCode === null) { child.send('exit'); await exit; }
  report.sourceAfter = await fingerprints(); report.sourcesStable = JSON.stringify(report.sourceBefore) === JSON.stringify(report.sourceAfter);
  report.passed &&= report.sourcesStable;
  await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
console.log(JSON.stringify({ status: report.status, passed: report.passed, samples: report.samples.length, platform: report.platform }));
if (!report.passed && report.status !== 'unsupported') process.exitCode = 1;
