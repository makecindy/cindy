/** Read-only H6 feasibility audit. No session start/stop, workload, ETL collection or policy change. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const evidence = path.resolve(root, '../../outputs/cindy-performance-benchmark');
const [outArg, ...extra] = process.argv.slice(2); assert(outArg && !extra.length, 'Expected NEW_AUDIT_DIRECTORY');
assert.equal(process.platform, 'win32');
const out = path.resolve(outArg), relative = path.relative(evidence, out);
assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
assert.equal((await realpath(evidence)).toLowerCase(), evidence.toLowerCase());
assert.equal((await realpath(path.dirname(out))).toLowerCase(), path.dirname(out).toLowerCase());
await mkdir(out);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const save = (name, text) => writeFile(path.join(out, name), text, { flag: 'wx' });
const commands = [];
function query(name, program, args) {
  const start = new Date().toISOString();
  const result = spawnSync(program, args, { cwd: root, windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
  const decode = bytes => {
    if (!bytes) return { text: '', encoding: 'utf8' };
    try { return { text: new TextDecoder('utf8', { fatal: true }).decode(bytes), encoding: 'utf8' }; }
    catch { return { text: new TextDecoder('gb18030', { fatal: true }).decode(bytes), encoding: 'gb18030' }; }
  };
  const stdout = decode(result.stdout), stderr = decode(result.stderr);
  const record = { name, program, args, startedUtc: start, endedUtc: new Date().toISOString(),
    exitCode: result.status, signal: result.signal ?? null, errorCode: result.error?.code ?? null,
    stdout: stdout.text, stderr: stderr.text, stdoutEncoding: stdout.encoding, stderrEncoding: stderr.encoding,
    stdoutBase64: (result.stdout ?? Buffer.alloc(0)).toString('base64'), stderrBase64: (result.stderr ?? Buffer.alloc(0)).toString('base64') };
  commands.push(record); return record;
}
const ps = (name, source) => query(name, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from("[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; $ProgressPreference='SilentlyContinue'; " + source, 'utf16le').toString('base64')]);
const sources = ['apps/desktop/scripts/performance-benchmark/h6-physical-io-readiness.mjs',
  'apps/desktop/scripts/performance-benchmark/storage-disk-io.mjs',
  'apps/desktop/scripts/performance-benchmark/storage-disk-io-child.mjs'];
const fingerprints = async () => Promise.all(sources.map(async file => ({ path: file, sha256: sha(await readFile(path.join(root, file))) })));
const before = await fingerprints();
const privileges = query('token-privileges', 'whoami.exe', ['/priv']);
// Filter to built-in authorization groups; no account or machine-specific group names are saved.
const groups = ps('token-builtin-groups', "whoami /groups /fo csv /nh | Where-Object { $_ -match 'S-1-5-32-(544|559)|S-1-16-(8192|12288)' }");
const wprBefore = query('wpr-status-before', 'wpr.exe', ['-status']);
query('wpr-profiles', 'wpr.exe', ['-profiles']);
query('kernel-disk-provider', 'logman.exe', ['query', 'providers', 'Microsoft-Windows-Kernel-Disk']);
query('kernel-disk-channel', 'wevtutil.exe', ['gl', 'Microsoft-Windows-Kernel-Disk/Analytic', '/f:xml']);
query('kernel-disk-provider-metadata', 'wevtutil.exe', ['gp', 'Microsoft-Windows-Kernel-Disk', '/ge:true', '/f:xml']);
query('diskperf-query-only', 'diskperf.exe', []);
ps('tool-availability', "$names='wpr','wpa','xperf','tracerpt','logman','typeperf'; @($names | ForEach-Object { $c=Get-Command $_ -ErrorAction SilentlyContinue; [pscustomobject]@{name=$_;available=($null -ne $c)} }) | ConvertTo-Json -Compress");
for (const [name, klass] of [['physical-disk-schema', 'Win32_PerfRawData_PerfDisk_PhysicalDisk'],
  ['logical-disk-schema', 'Win32_PerfRawData_PerfDisk_LogicalDisk'],
  ['process-io-schema', 'Win32_PerfRawData_PerfProc_Process'], ['thread-schema', 'Win32_PerfRawData_PerfProc_Thread']])
  ps(name, `$ErrorActionPreference='Stop'; @((Get-CimClass -ClassName ${klass}).CimClassProperties.Name) | ConvertTo-Json -Compress`);
ps('physical-disk-single-snapshot', "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Select-Object Name,DiskReadBytesPersec,DiskWriteBytesPersec,CurrentDiskQueueLength) | ConvertTo-Json -Compress");
ps('storage-reliability-schema', "$ErrorActionPreference='Stop'; @((Get-CimClass -Namespace root/Microsoft/Windows/Storage -ClassName MSFT_StorageReliabilityCounter).CimClassProperties.Name) | ConvertTo-Json -Compress");
const wprAfter = query('wpr-status-after', 'wpr.exe', ['-status']);
const prior = [];
for (const file of ['h6-etw-20261123-a/wpr-start-output.txt', 'h6-etw-20261123-a/wpr-start-exit-code.txt',
  'h6-etw-20261123-a/wpr-status-before.txt', 'h6-etw-20261123-a/wpr-status-after.txt',
  'h6-policy-20261123/report.json', 'h6-logical-bytes-analysis-20261123.json']) {
  try { const bytes = await readFile(path.join(evidence, file)); prior.push({ path: file, sha256: sha(bytes), bytes: bytes.length }); }
  catch (error) { prior.push({ path: file, unavailable: error.code ?? 'read-failed' }); }
}
const after = await fingerprints();
const parse = name => { const c = commands.find(c => c.name === name); try { return c.exitCode === 0 ? JSON.parse(c.stdout) : null; } catch { return null; } };
const diskSchema = parse('physical-disk-schema'), threadSchema = parse('thread-schema');
const report = { schema: 'cindy-h6-physical-io-readiness-v1', sampleClass: 'read-only-feasibility', status: 'partial',
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  operations: { readOnlyCommands: commands.length, recordingStarts: 0, recordingStops: 0, workloads: 0,
    policyChanges: 0, elevationAttempts: 0, desktopAttachments: 0 },
  token: { privilegeQuerySucceeded: privileges.exitCode === 0, systemProfilePrivilegeListed: privileges.stdout.includes('SeSystemProfilePrivilege'),
    groupsQuerySucceeded: groups.exitCode === 0, relevantBuiltinGroupsOnly: true },
  observations: { wprNotRecordingBefore: wprBefore.exitCode === 0 && /WPR is not recording/i.test(wprBefore.stdout),
    wprNotRecordingAfter: wprAfter.exitCode === 0 && /WPR is not recording/i.test(wprAfter.stdout),
    physicalDiskSchemaReadable: Array.isArray(diskSchema),
    physicalDiskHasPidOrTid: Array.isArray(diskSchema) ? diskSchema.some(p => /^(IDProcess|IDThread|ProcessId|ThreadId)$/i.test(p)) : null,
    threadSchemaHasDiskBytes: Array.isArray(threadSchema) ? threadSchema.some(p => /Disk|IOReadBytes|IOWriteBytes/i.test(p)) : null },
  physicalDiskBytesByMain: null, physicalDiskBytesByWorker: null, ioWaitByThreadMs: null,
  alternativeProviderEnablePermission: 'not-tested-no-session-start',
  conclusion: 'No validated runnable process/thread-attributed physical-disk collector under the current token; existing logical-I/O evidence remains partial',
  boundaries: ['Device aggregate counters cannot be joined to process logical bytes to infer per-process physical bytes',
    'Database Worker is a thread within Main; process counters cannot split their I/O',
    'Provider metadata/channel read access does not prove capture-enable permission',
    'Disk-stack request bytes are not SSD NAND bytes or fsync confirmation',
    'No inference of a new WPR start denial: actual failure is the separately hashed historical evidence'],
  sourceBefore: before, sourceAfter: after, sourcesStable: JSON.stringify(before) === JSON.stringify(after), priorEvidence: prior,
};
for (const c of commands) { const name = c.name + '.json'; await save(name, JSON.stringify(c, null, 2) + '\n'); c.artifact = name; c.sha256 = sha(await readFile(path.join(out, name))); }
report.commands = commands.map(({ name, program, args, exitCode, signal, errorCode, artifact, sha256 }) => ({ name, program, args, exitCode, signal, errorCode, artifact, sha256 }));
await save('report.json', JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ status: report.status, operations: report.operations, token: report.token,
  observations: report.observations, sourcesStable: report.sourcesStable, reportSha256: sha(await readFile(path.join(out, 'report.json'))) }));
if (!report.sourcesStable) process.exitCode = 1;
