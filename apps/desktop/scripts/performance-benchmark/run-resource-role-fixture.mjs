import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const repo = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const require = createRequire(path.join(repo, 'apps/desktop/package.json'));
const electron = require('electron');
if (process.argv.length !== 3) throw Error('usage: node run-resource-role-fixture.mjs NEW_OUT');
const out = path.resolve(process.argv[2]);
await mkdir(out);
const fixture = fileURLToPath(new URL('./resource-role-fixture.cjs', import.meta.url));
const sha = (x) => createHash('sha256').update(x).digest('hex');
const source = await readFile(fixture),
  sourceBefore = sha(source);
await writeFile(path.join(out, 'fixture-source.cjs'), source, { flag: 'wx' });
const basics = new Set([
  'PATH',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
]);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => basics.has(k.toUpperCase())),
);
Object.assign(env, { HOME: out, USERPROFILE: out, APPDATA: out, LOCALAPPDATA: out });
let stdout = '',
  stderr = '',
  mainPid;
const start = Date.now();
const exit = await new Promise((resolve) => {
  const p = spawn(electron, [fixture, out], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  mainPid = p.pid;
  let timer = setTimeout(() => {
    p.kill();
  }, 15000);
  p.stdout.on('data', (b) => (stdout += b));
  p.stderr.on('data', (b) => (stderr += b));
  p.once('error', () => {
    clearTimeout(timer);
    resolve({ code: null, reason: 'spawn-error' });
  });
  p.once('exit', (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal });
  });
});
let capture;
try {
  capture = JSON.parse(await readFile(path.join(out, 'capture.json')));
} catch {
  capture = {
    schema: 'cindy-resource-role-fixture-v1',
    status: 'failed',
    samples: [],
    reason: 'capture-missing',
  };
}
const pids = [
  ...new Set([mainPid, ...capture.samples.flatMap((s) => s.processes.map((p) => p.pid))]),
];
const command =
  '$ids=@(' +
  pids.join(',') +
  '); $present=@($ids|ForEach-Object {Get-Process -Id $_ -ErrorAction SilentlyContinue}|Select-Object -ExpandProperty Id);[PSCustomObject]@{checkedPids=$ids;stillPresent=$present;checkedUtc=[DateTime]::UtcNow.ToString("o")}|ConvertTo-Json -Compress';
const os = JSON.parse(
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true,
    encoding: 'utf8',
  }),
);
const report = {
  ...capture,
  exit,
  wallMs: Date.now() - start,
  sourceBefore,
  sourceAfter: sha(await readFile(fixture)),
  sourceStable: sourceBefore === sha(await readFile(fixture)),
  cleanup: {
    mainExited: !os.stillPresent.includes(mainPid),
    allObservedExited: os.stillPresent.length === 0,
  },
  os,
  nativeBinarySha256: sha(await readFile(electron)),
  stderr: { bytes: Buffer.byteLength(stderr), sha256: sha(stderr) },
};
await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
console.log(
  JSON.stringify({
    status: report.status,
    exit: report.exit,
    sourceStable: report.sourceStable,
    cleanup: report.cleanup,
    roles: [...new Set(report.samples.flatMap((s) => s.processes.map((p) => p.nativeType)))],
    reportSha256: sha(await readFile(path.join(out, 'report.json'))),
  }),
);
if (report.status !== 'completed' || exit.code !== 0 || !report.cleanup.allObservedExited)
  process.exitCode = 1;
