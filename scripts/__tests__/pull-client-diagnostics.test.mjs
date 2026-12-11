import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import {
  CLIENT_LOG_TOPIC,
  DEFAULT_SLS_TIMEOUT_SEC,
  DIAG_EVENT_TOPIC,
  MAX_REPEAT_COUNT,
  SLS_REQUEST_TIMEOUT_MS,
  UsageError,
  buildGetLogsRequest,
  cacheFileBase,
  clusterDiagnosticEvents,
  desktopLogDirCandidates,
  detectDesktopLogDir,
  escapeTerminalText,
  normalizeClusterMessage,
  normalizeRecord,
  parseArgs,
  parseRecordsText,
  pruneOldLocalDays,
  readCredentials,
  repeatCountOf,
  resolveSlsTargets,
  runCli,
  safeResolveUnder,
  signSlsRequest,
} from '../pull-client-diagnostics.mjs';

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const SECRET = 'test-secret-value-should-never-leak';
const CREDS_ENV = { CINDY_SLS_ACCESS_KEY_ID: 'test-ak', CINDY_SLS_ACCESS_KEY_SECRET: SECRET };
const TARGETS = {
  cn: { region: 'cn', project: 'cn-proj', logstore: 'cn-log', endpointHost: 'cn-shanghai.log.aliyuncs.com' },
  global: { region: 'global', project: 'gl-proj', logstore: 'gl-log', endpointHost: 'ap-southeast-1.log.aliyuncs.com' },
  dev: null,
};

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pull-diag-'));
  tempDirs.push(dir);
  return dir;
}

function writeFile(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function sink() {
  let text = '';
  return { write(chunk) { text += chunk; return true; }, get text() { return text; } };
}

function diagEvent(overrides = {}) {
  return {
    __topic__: DIAG_EVENT_TOPIC,
    ts: '2026-12-09T08:00:00.000Z',
    level: 'error',
    category: 'agent',
    code: 'E_TIMEOUT',
    message: 'request 3f2504e0-4f89-11d3-9a0c-0305e82c3301 timed out after 1500ms',
    stack: 'Error: timeout\n    at run (agent.ts:10)',
    route: '/session/abc',
    peerId: 'peer-1',
    platform: 'desktop',
    appVersion: '1.2.3',
    buildVersion: '1.2.3+45',
    region: 'cn',
    accountId: 'acct-1',
    deviceId: 'dev-1',
    uploadCode: 'CN-ABCD-EFGH',
    meta: { repeatCount: 1 },
    ...overrides,
  };
}

function slsLog(index, overrides = {}) {
  return {
    __time__: String(Math.floor(Date.UTC(2026, 11, 8, 1, 0, index) / 1000)),
    __topic__: DIAG_EVENT_TOPIC,
    __source__: 'darwin-arm64',
    ts: new Date(Date.UTC(2026, 11, 8, 1, 0, index)).toISOString(),
    level: index % 2 === 0 ? 'error' : 'warn',
    category: 'sync',
    code: 'E_SYNC',
    message: `sync failed for job ${100000 + index}`,
    platform: 'desktop',
    appVersion: '1.0.0',
    meta: JSON.stringify({ repeatCount: 2 }),
    ...overrides,
  };
}

function mockSls(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const call = { url: parsed, init, params: Object.fromEntries(parsed.searchParams) };
    calls.push(call);
    return handler(call);
  };
  return { calls, fetchImpl };
}

function jsonResponse(body, { status = 200, progress = 'Complete' } = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-log-progress': progress } });
}

test('parseArgs applies defaults and resolves the UTC calendar window', () => {
  const options = parseArgs([], { now: NOW });
  assert.equal(options.days, 2);
  assert.equal(options.platform, 'all');
  assert.equal(options.region, 'all');
  assert.equal(options.topic, DIAG_EVENT_TOPIC);
  assert.equal(options.pruneDays, 14);
  assert.equal(options.top, 30);
  assert.equal(options.timeoutSec, DEFAULT_SLS_TIMEOUT_SEC);
  assert.equal(SLS_REQUEST_TIMEOUT_MS, 60_000);
  assert.equal(options.offline, false);
  assert.equal(options.out, path.join(os.homedir(), '.cindy', 'client-diagnostics'));
  assert.equal(options.fromMs, Date.UTC(2026, 11, 8));
  assert.equal(options.toMs, NOW);

  const since = parseArgs(['--since=2026-11-09', '--platform', 'mobile', '--topic', 'all', '--errors-only', '--json', '--prune-days', '0'], { now: NOW });
  assert.equal(since.days, 31);
  assert.equal(since.fromMs, Date.UTC(2026, 10, 9));
  assert.equal(since.platform, 'mobile');
  assert.equal(since.topic, 'all');
  assert.equal(since.errorsOnly, true);
  assert.equal(since.json, true);
  assert.equal(since.pruneDays, 0);

  const offline = parseArgs(['--file', 'a.ndjson', '--file', 'b.json', '--input-dir', 'exports'], { now: NOW });
  assert.equal(offline.offline, true);
  assert.equal(offline.files.length, 2);
  assert.equal(offline.explicitWindow, false);
  assert.equal(parseArgs(['--endpoint', 'cn-hangzhou'], { now: NOW }).endpoint, 'cn-hangzhou.log.aliyuncs.com');
  assert.equal(parseArgs(['-h'], { now: NOW }).help, true);
});

test('parseArgs rejects invalid, conflicting and out-of-range input', () => {
  const cases = [
    [['--days', '0'], /1–31/],
    [['--days', '32'], /1–31/],
    [['--days', '2x'], /整数/],
    [['--since', '2026-12-10'], /未来/],
    [['--since', '2026-11-08'], /31 天/],
    [['--since', '2026-02-30'], /有效日期/],
    [['--since', '20261201'], /YYYY-MM-DD/],
    [['--days', '3', '--since', '2026-12-01'], /互斥/],
    [['--platform', 'tv'], /--platform/],
    [['--region', 'eu'], /--region/],
    [['--topic', 'other'], /--topic/],
    [['--bogus'], /未知参数/],
    [['--user'], /缺少取值/],
    [['--user', '--json'], /缺少取值/],
    [['--json=1'], /不接受取值/],
    [['--days', '1', '--days', '2'], /重复/],
    [['--project', 'Bad_Name'], /--project/],
    [['--endpoint', 'bad host'], /--endpoint/],
    [['--top', '0'], /--top/],
  ];
  for (const [argv, pattern] of cases) {
    assert.throws(() => parseArgs(argv, { now: NOW }), (error) => error instanceof UsageError && pattern.test(error.message), argv.join(' '));
  }
});

test('SLS signature follows the canonical LOG scheme and signs the STS token', () => {
  const credentials = { accessKeyId: 'ak-id', accessKeySecret: 'sk-secret', securityToken: 'sts-token' };
  const { url, headers } = buildGetLogsRequest({
    target: TARGETS.cn,
    credentials,
    topic: DIAG_EVENT_TOPIC,
    fromSec: 1765152000,
    toSec: 1765238400,
    offset: 200,
    now: NOW,
  });
  const date = new Date(NOW).toUTCString();
  const stringToSign = [
    'GET',
    '',
    '',
    date,
    'x-acs-security-token:sts-token\nx-log-apiversion:0.6.0\nx-log-bodyrawsize:0\nx-log-signaturemethod:hmac-sha1',
    `/logstores/cn-log?from=1765152000&line=100&offset=200&query=*&reverse=false&to=1765238400&topic=${DIAG_EVENT_TOPIC}&type=log`,
  ].join('\n');
  const expected = crypto.createHmac('sha1', 'sk-secret').update(stringToSign).digest('base64');
  assert.equal(headers.Authorization, `LOG ak-id:${expected}`);
  assert.equal(headers.Date, date);
  const parsed = new URL(url);
  assert.equal(parsed.host, 'cn-proj.cn-shanghai.log.aliyuncs.com');
  assert.equal(parsed.pathname, '/logstores/cn-log');
  assert.equal(parsed.searchParams.get('query'), '*');
  assert.equal(parsed.searchParams.get('offset'), '200');
  assert.ok(!url.includes('sk-secret'));

  const again = signSlsRequest({ method: 'get', resource: '/logstores/x', params: { b: '2', a: '1' }, headers: { Date: 'd', 'X-Log-B': '2', 'x-log-a': '1', Other: 'z' }, accessKeyId: 'k', accessKeySecret: 's' });
  const manual = crypto.createHmac('sha1', 's').update('GET\n\n\nd\nx-log-a:1\nx-log-b:2\n/logstores/x?a=1&b=2').digest('base64');
  assert.equal(again, `LOG k:${manual}`);
});

test('readCredentials prefers Cindy variables and falls back to Alibaba Cloud ones', () => {
  assert.equal(readCredentials({}), null);
  assert.equal(readCredentials({ CINDY_SLS_ACCESS_KEY_ID: 'a' }), null);
  assert.deepEqual(readCredentials({ ...CREDS_ENV, ALIBABA_CLOUD_ACCESS_KEY_ID: 'other' }), { accessKeyId: 'test-ak', accessKeySecret: SECRET, securityToken: null });
  assert.deepEqual(
    readCredentials({ ALIBABA_CLOUD_ACCESS_KEY_ID: 'x', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'y', ALIBABA_CLOUD_SECURITY_TOKEN: 'z' }),
    { accessKeyId: 'x', accessKeySecret: 'y', securityToken: 'z' },
  );
  assert.throws(() => readCredentials({ ...CREDS_ENV, ALIBABA_CLOUD_SECURITY_TOKEN: 'tok\nleak' }), (error) => error instanceof UsageError && !error.message.includes('leak'));
});

test('one failing region becomes a warning while network errors and partial results are retried', async () => {
  const out = makeTempDir();
  let cnAttempts = 0;
  const { calls, fetchImpl } = mockSls(({ url }) => {
    if (url.host.startsWith('gl-proj.')) return new Response('{"errorCode":"Unauthorized"}', { status: 401 });
    cnAttempts += 1;
    if (cnAttempts === 1) throw new TypeError('fetch failed');
    if (cnAttempts === 2) return jsonResponse([], { progress: 'Incomplete' });
    return jsonResponse([slsLog(1, { ts: '2026-12-09T03:00:00.000Z', level: 'error', meta: undefined })]);
  });
  const sleeps = [];
  const deps = { fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, env: { ...CREDS_ENV, CINDY_SLS_SECURITY_TOKEN: 'sts-token' }, now: () => NOW, loadTargets: () => TARGETS, homedir: out, platform: 'linux', exists: async () => false, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--out', out, '--days', '1', '--json'], deps), 0, deps.stderr.text);
  assert.deepEqual(sleeps, [500, 1000]);
  assert.ok(calls.every((c) => c.init.headers['x-acs-security-token'] === 'sts-token' && c.init.signal));
  const report = JSON.parse(deps.stdout.text);
  assert.equal(report.totals.events, 1);
  assert.deepEqual(report.source.days.map((d) => [d.region, d.incomplete]), [['cn', false]]);
  assert.match(report.warnings.join('\n'), /global 拉取失败.*HTTP 401 Unauthorized/);
  assert.ok(!deps.stdout.text.includes(SECRET));

  assert.deepEqual(report.source.excludedTargets.map((t) => t.region), ['global']);

  const allDown = mockSls(() => new Response('{}', { status: 403 }));
  const failing = { ...deps, fetchImpl: allDown.fetchImpl, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--out', out, '--days', '1', '--json'], failing), 1);
  assert.match(failing.stderr.text, /cn: SLS GetLogs 失败 HTTP 403/);
  assert.equal(failing.stdout.text, '');
});

test('resolveSlsTargets reads config targets and validates explicit overrides', () => {
  const load = () => TARGETS;
  assert.deepEqual(resolveSlsTargets(parseArgs([], { now: NOW }), load).map((t) => t.region), ['cn', 'global']);
  assert.deepEqual(resolveSlsTargets(parseArgs(['--region', 'global'], { now: NOW }), load), [TARGETS.global]);
  assert.throws(() => resolveSlsTargets(parseArgs(['--region', 'dev'], { now: NOW }), load), /没有区域 dev/);
  const withDev = () => ({ ...TARGETS, dev: { region: 'dev', project: 'dev-proj', logstore: 'dev-log', endpointHost: 'cn-hangzhou.log.aliyuncs.com' } });
  assert.deepEqual(resolveSlsTargets(parseArgs([], { now: NOW }), withDev).map((t) => t.region), ['cn', 'global']);
  assert.deepEqual(resolveSlsTargets(parseArgs(['--region', 'dev'], { now: NOW }), withDev).map((t) => t.region), ['dev']);
  assert.throws(() => resolveSlsTargets(parseArgs([], { now: NOW }), () => null), /未找到 config\/log-upload.json/);
  assert.deepEqual(
    resolveSlsTargets(parseArgs(['--region', 'cn', '--logstore', 'cn-other'], { now: NOW }), load),
    [{ ...TARGETS.cn, logstore: 'cn-other' }],
  );
  assert.deepEqual(
    resolveSlsTargets(parseArgs(['--project', 'p', '--logstore', 'l', '--endpoint', 'https://cn-beijing.log.aliyuncs.com/'], { now: NOW }), () => null),
    [{ region: 'custom', project: 'p', logstore: 'l', endpointHost: 'cn-beijing.log.aliyuncs.com' }],
  );
  assert.throws(() => resolveSlsTargets(parseArgs(['--project', 'p'], { now: NOW }), () => null), /--logstore、--endpoint/);
});

test('SLS mode pages GetLogs, caches finished days and only refreshes today', async () => {
  const out = makeTempDir();
  const dayOne = Array.from({ length: 250 }, (_, i) => slsLog(i));
  const today = [slsLog(0, { ts: '2026-12-09T09:00:00.000Z', level: 'error', code: 'E_TODAY', message: 'today failure', platform: 'ios', meta: undefined })];
  const { calls, fetchImpl } = mockSls(({ params }) => {
    const offset = Number(params.offset);
    const from = Number(params.from) * 1000;
    const rows = from === Date.UTC(2026, 11, 8) ? dayOne : today;
    return jsonResponse(rows.slice(offset, offset + Number(params.line)));
  });
  const sleeps = [];
  const deps = { fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, env: CREDS_ENV, now: () => NOW, loadTargets: () => ({ cn: TARGETS.cn }), homedir: out, platform: 'linux', stdout: sink(), stderr: sink() };

  const code = await runCli(['--out', out, '--json'], deps);
  assert.equal(code, 0, deps.stderr.text);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map((c) => c.params.offset), ['0', '100', '200', '0']);
  assert.ok(calls.every((c) => c.init.headers.Authorization.startsWith('LOG test-ak:')));
  assert.equal(calls[3].params.to, String(NOW / 1000));
  assert.deepEqual(sleeps, []);

  const report = JSON.parse(deps.stdout.text);
  assert.equal(report.source.mode, 'sls');
  assert.deepEqual(report.source.days.map((d) => [d.date, d.status, d.records]), [['2026-12-08', 'fetched', 250], ['2026-12-09', 'fetched', 1]]);
  assert.equal(report.byPlatform.desktop.events, 500);
  assert.equal(report.byPlatform.desktop.errors, 250);
  assert.equal(report.byPlatform.mobile.events, 1);
  assert.equal(report.clusters[0].code, 'E_SYNC');
  assert.equal(report.clusters[0].level, 'error');
  assert.equal(report.clusters[0].count, 250);
  assert.equal(report.clusters[0].normalizedMessage, 'sync failed for job <num>');
  assert.ok(!deps.stdout.text.includes(SECRET));

  const cacheDir = path.join(out, '2026-12-08');
  const cacheBase = cacheFileBase(TARGETS.cn, DIAG_EVENT_TOPIC);
  const cacheFile = path.join(cacheDir, `${cacheBase}.ndjson`);
  assert.equal(fs.readFileSync(cacheFile, 'utf8').trim().split('\n').length, 250);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile.replace(/\.ndjson$/, '.meta.json'), 'utf8')).complete, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, '2026-12-09', `${cacheBase}.meta.json`), 'utf8')).complete, false);
  assert.deepEqual(fs.readdirSync(cacheDir).filter((name) => name.endsWith('.tmp')), []);

  const rerun = { ...deps, now: () => NOW + 60_000, stdout: sink() };
  assert.equal(await runCli(['--out', out, '--json'], rerun), 0);
  assert.equal(calls.length, 5);
  assert.equal(calls[4].params.from, String(Date.UTC(2026, 11, 9) / 1000));
  const second = JSON.parse(rerun.stdout.text);
  assert.deepEqual(second.source.days.map((d) => d.status), ['cached', 'fetched']);
  assert.equal(second.totals.events, 501);
});

test('SLS mode caps pagination, retries transient failures and never echoes credentials', async () => {
  const out = makeTempDir();
  let failures = 1;
  const { calls, fetchImpl } = mockSls(({ params }) => {
    if (failures > 0) {
      failures -= 1;
      return new Response('{"errorCode":"InternalServerError","errorMessage":"busy"}', { status: 500 });
    }
    return jsonResponse(Array.from({ length: 100 }, (_, i) => slsLog(i + Number(params.offset))));
  });
  const sleeps = [];
  const deps = { fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, env: CREDS_ENV, now: () => NOW, loadTargets: () => ({ cn: TARGETS.cn }), homedir: out, platform: 'linux', stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--out', out, '--days', '1', '--max-pages', '3', '--json'], deps), 0);
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, [500]);
  const report = JSON.parse(deps.stdout.text);
  assert.equal(report.source.days[0].truncated, true);
  assert.match(report.warnings[0], /翻页上限 3/);

  const denied = mockSls(() => new Response(JSON.stringify({ errorCode: 'Unauthorized', errorMessage: `bad key ${'\u001b[31m'}x` }), { status: 401 }));
  const failing = { ...deps, fetchImpl: denied.fetchImpl, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--out', out, '--days', '1'], failing), 1);
  assert.equal(denied.calls.length, 1);
  assert.match(failing.stderr.text, /HTTP 401 Unauthorized: bad key x/);
  assert.ok(!failing.stderr.text.includes(SECRET));
  assert.ok(!failing.stderr.text.includes('\u001b'));
});

test('missing credentials explain offline usage without touching the network', async () => {
  const { calls, fetchImpl } = mockSls(() => jsonResponse([]));
  const deps = { fetchImpl, env: {}, now: () => NOW, loadTargets: () => TARGETS, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--out', makeTempDir()], deps), 1);
  assert.equal(calls.length, 0);
  assert.match(deps.stderr.text, /CINDY_SLS_ACCESS_KEY_ID/);
  assert.match(deps.stderr.text, /--input-dir/);
  assert.equal(deps.stdout.text, '');
});

test('offline input merges desktop and mobile logs from NDJSON, arrays and upload envelopes', async () => {
  const dir = makeTempDir();
  const exportsDir = path.join(dir, 'exports');
  writeFile(exportsDir, 'desktop/2026-12-09.ndjson', [
    JSON.stringify(diagEvent({ meta: { repeatCount: 3 } })),
    JSON.stringify(diagEvent({ message: 'request 9b2e1c4a-0000-4000-8000-000000000001 timed out after 2400ms', ts: '2026-12-09T09:00:00.000Z', deviceId: 'dev-2', accountId: 'acct-2' })),
    'not json',
    '',
  ].join('\n'));
  writeFile(exportsDir, 'mobile/upload.json', JSON.stringify({
    __topic__: CLIENT_LOG_TOPIC,
    __source__: 'mobile',
    __tags__: { uploadCode: 'GLOBAL-WXYZ-2345', region: 'global', platform: 'ios', appVersion: '2.0.0', userId: 'acct-9' },
    __logs__: [
      { ts: '2026-12-09T10:00:00.000Z', level: 'info', src: 'mobile', scope: 'mobile-diagnostics', msg: JSON.stringify({ event: 'relay_drop', peer: 'x' }), uploadCode: 'GLOBAL-WXYZ-2345' },
      { ts: '2026-12-09T10:01:00.000Z', level: 'info', src: 'mobile', scope: 'mobile-diagnostics', msg: JSON.stringify({ peer: 'y', event: 'relay_drop' }), uploadCode: 'GLOBAL-WXYZ-2345' },
    ],
  }));
  writeFile(exportsDir, 'ignored.txt', 'skip me');
  writeFile(exportsDir, 'cache.meta.json', '{"complete":true}');
  const arrayFile = writeFile(dir, 'desktop-client.json', JSON.stringify([
    { __time__: String(Math.floor(Date.UTC(2026, 11, 9, 11) / 1000)), __topic__: CLIENT_LOG_TOPIC, __source__: 'win32-x64', '__tag__:region': 'cn', '__tag__:appVersion': '1.2.3', level: 'warn', src: 'main', scope: 'updater', msg: 'download stalled at 12345 bytes', uploadCode: 'CN-AAAA-BBBB' },
  ]));
  const { calls, fetchImpl } = mockSls(() => jsonResponse([]));
  const deps = { fetchImpl, env: CREDS_ENV, now: () => NOW, homedir: dir, platform: 'linux', exists: async () => false, stdout: sink(), stderr: sink() };

  assert.equal(await runCli(['--input-dir', exportsDir, '--file', arrayFile, '--topic', 'all', '--json'], deps), 0, deps.stderr.text);
  assert.equal(calls.length, 0);
  const report = JSON.parse(deps.stdout.text);
  assert.equal(report.source.mode, 'local');
  assert.equal(report.source.files.length, 3);
  assert.equal(report.totals.rawRecords, 5);
  assert.equal(report.totals.records, 5);
  assert.equal(report.totals.events, 7);
  assert.deepEqual(report.byPlatform.desktop, { events: 5, errors: 4 });
  assert.deepEqual(report.byPlatform.mobile, { events: 2, errors: 0 });
  assert.equal(report.window.from, null);
  assert.equal(report.outDir, null);
  assert.equal(report.desktopLogDir, null);
  assert.match(report.warnings.join('\n'), /1 行不是合法 JSON/);

  const [top, ...rest] = report.clusters;
  assert.equal(top.platform, 'desktop');
  assert.equal(top.code, 'E_TIMEOUT');
  assert.equal(top.count, 4);
  assert.equal(top.records, 2);
  assert.equal(top.normalizedMessage, 'request <uuid> timed out after <dur>');
  assert.deepEqual(top.accountIds, ['acct-1', 'acct-2']);
  assert.equal(top.affectedDevices, 2);
  assert.equal(top.firstSeen, '2026-12-09T08:00:00.000Z');
  assert.equal(top.lastSeen, '2026-12-09T09:00:00.000Z');
  assert.equal(top.sampleRoute, '/session/abc');
  assert.match(top.sampleStack, /^Error: timeout/);
  const mobile = rest.find((cluster) => cluster.platform === 'mobile');
  assert.equal(mobile.category, 'mobile-diagnostics');
  assert.equal(mobile.code, 'relay_drop');
  assert.equal(mobile.count, 2);
  assert.equal(mobile.normalizedMessage, 'relay_drop {peer}');
  assert.equal(mobile.sampleMessage, JSON.stringify({ peer: 'y', event: 'relay_drop' }));
  assert.deepEqual(mobile.uploadCodes, ['GLOBAL-WXYZ-2345']);
  assert.deepEqual(mobile.accountIds, ['acct-9']);
  assert.deepEqual(mobile.regions, ['global']);
  const windows = rest.find((cluster) => cluster.category === 'updater');
  assert.equal(windows.platform, 'desktop');
  assert.equal(windows.normalizedMessage, 'download stalled at <num> bytes');
  assert.equal(windows.lastSeen, '2026-12-09T11:00:00.000Z');

  const mobileOnly = { ...deps, stdout: sink() };
  assert.equal(await runCli(['--input-dir', exportsDir, '--file', arrayFile, '--topic', 'all', '--platform', 'mobile', '--region', 'global', '--json'], mobileOnly), 0);
  assert.deepEqual(JSON.parse(mobileOnly.stdout.text).clusters.map((c) => c.code), ['relay_drop']);

  const defaultTopic = { ...deps, stdout: sink() };
  assert.equal(await runCli(['--input-dir', exportsDir, '--json'], defaultTopic), 0);
  assert.deepEqual(JSON.parse(defaultTopic.stdout.text).clusters.map((c) => c.code), ['E_TIMEOUT']);

  const windowed = { ...deps, stdout: sink() };
  assert.equal(await runCli(['--file', arrayFile, '--topic', 'all', '--since', '2026-12-10', '--json'], { ...windowed, now: () => Date.UTC(2026, 11, 10, 1) }), 0);
  assert.equal(JSON.parse(windowed.stdout.text).totals.events, 0);
});

test('clusterDiagnosticEvents expands repeatCount, ranks errors first and honors filters', () => {
  const events = [
    normalizeRecord(diagEvent({ level: 'warn', code: 'W_BIG', meta: JSON.stringify({ repeatCount: 50 }), ts: '2026-12-09T01:00:00Z' })),
    normalizeRecord(diagEvent({ code: 'E_A', meta: { repeatCount: 2 }, ts: '2026-12-09T02:00:00Z' })),
    normalizeRecord(diagEvent({ code: 'E_B', meta: { repeatCount: 2 }, ts: '2026-12-09T03:00:00Z' })),
    normalizeRecord(diagEvent({ code: 'E_HUGE', meta: { repeatCount: 10 ** 9 }, accountId: 'acct-x', ts: '2026-12-08T00:00:00Z' })),
    normalizeRecord(diagEvent({ code: 'E_MOBILE', platform: 'android', appVersion: '9.9.9', buildVersion: '9.9.9+1', uploadCode: 'CN-ZZZZ-YYYY', ts: '2026-12-09T04:00:00Z' })),
  ];
  const all = clusterDiagnosticEvents(events);
  assert.deepEqual(all.clusters.map((c) => c.code), ['E_HUGE', 'E_B', 'E_A', 'E_MOBILE', 'W_BIG']);
  assert.equal(all.clusters[0].count, MAX_REPEAT_COUNT);
  assert.equal(all.clusters.at(-1).count, 50);
  assert.deepEqual(all.byPlatform.mobile, { events: 1, errors: 1 });
  assert.equal(all.totals.events, MAX_REPEAT_COUNT + 2 + 2 + 1 + 50);

  assert.deepEqual(clusterDiagnosticEvents(events, { errorsOnly: true }).clusters.map((c) => c.code), ['E_HUGE', 'E_B', 'E_A', 'E_MOBILE']);
  assert.deepEqual(clusterDiagnosticEvents(events, { platform: 'mobile' }).clusters.map((c) => c.code), ['E_MOBILE']);
  assert.deepEqual(clusterDiagnosticEvents(events, { version: '9.9.9+1' }).clusters.map((c) => c.code), ['E_MOBILE']);
  assert.deepEqual(clusterDiagnosticEvents(events, { uploadCode: 'cn-zzzz-yyyy' }).clusters.map((c) => c.code), ['E_MOBILE']);
  assert.deepEqual(clusterDiagnosticEvents(events, { user: 'acct-x' }).clusters.map((c) => c.code), ['E_HUGE']);
  assert.deepEqual(clusterDiagnosticEvents(events, { fromMs: Date.UTC(2026, 11, 9), toMs: NOW }).clusters.map((c) => c.code), ['E_B', 'E_A', 'E_MOBILE', 'W_BIG']);
  assert.deepEqual(clusterDiagnosticEvents(events, { region: 'global' }).clusters, []);
});

test('repeatCountOf accepts positive integers only and caps oversized values', () => {
  assert.equal(repeatCountOf(undefined), 1);
  assert.equal(repeatCountOf({ repeatCount: 7 }), 7);
  assert.equal(repeatCountOf('{"repeatCount":"12"}'), 12);
  assert.equal(repeatCountOf({ repeatCount: 0 }), 1);
  assert.equal(repeatCountOf({ repeatCount: -4 }), 1);
  assert.equal(repeatCountOf({ repeatCount: 2.5 }), 1);
  assert.equal(repeatCountOf({ repeatCount: '1e9' }), 1);
  assert.equal(repeatCountOf({ repeatCount: Number.MAX_SAFE_INTEGER }), MAX_REPEAT_COUNT);
  assert.equal(repeatCountOf('{broken'), 1);
});

test('normalizeClusterMessage folds volatile tokens into stable placeholders', () => {
  assert.equal(
    normalizeClusterMessage('task 3F2504E0-4F89-11D3-9A0C-0305E82C3301 took 2500ms\n\tcommit 9fceb02d0ae598e95dc970b74767f19372d61af8 port 8080 retry 12s'),
    'task <uuid> took <dur> commit <hex> port <num> retry 12s',
  );
  assert.equal(normalizeClusterMessage('id 1733740800000 and deadbeefcafe12'), 'id <num> and <hex>');
  assert.equal(normalizeClusterMessage('waited 450s at step 12'), 'waited <dur> at step 12');
  assert.equal(normalizeClusterMessage('x'.repeat(500)).length, 180);
  assert.equal(normalizeClusterMessage(undefined), '');
});

test('normalizeRecord maps client-log sources to desktop or mobile', () => {
  assert.equal(normalizeRecord({ __topic__: CLIENT_LOG_TOPIC, __source__: 'darwin-arm64', src: 'main', scope: 'proxy', msg: 'm' }).platform, 'desktop');
  assert.equal(normalizeRecord({ __topic__: CLIENT_LOG_TOPIC, __source__: 'mobile', src: 'mobile', scope: 's', msg: 'm' }).platform, 'mobile');
  assert.equal(normalizeRecord({ __topic__: CLIENT_LOG_TOPIC, src: 'proxy', scope: 's', msg: 'm' }).platform, 'desktop');
  assert.equal(normalizeRecord({ __topic__: DIAG_EVENT_TOPIC, platform: 'iOS', message: 'm' }).platform, 'mobile');
  assert.equal(normalizeRecord({ message: 'm', category: 'c' }).topic, DIAG_EVENT_TOPIC);
  assert.equal(normalizeRecord({ msg: 'm', scope: 's' }).topic, CLIENT_LOG_TOPIC);
  const unknown = normalizeRecord({ message: 'm', ts: 1765238400 });
  assert.equal(unknown.platform, 'unknown');
  assert.equal(unknown.tsMs, 1765238400000);
  assert.equal(unknown.level, 'info');
  assert.equal(normalizeRecord({ level: 'WARNING', message: 'm' }).level, 'warn');
  assert.equal(normalizeRecord(null), null);
  assert.deepEqual(parseRecordsText('[1, {"a":1}]').records, [{ a: 1 }]);
  assert.deepEqual(parseRecordsText('{\n  "message": "pretty"\n}').records, [{ message: 'pretty' }]);
});

test('escapeTerminalText strips ANSI sequences and escapes control characters', () => {
  assert.equal(escapeTerminalText('\u001b[31mred\u001b[0m'), 'red');
  assert.equal(escapeTerminalText('\u001b]8;;https://evil\u0007link\u001b]8;;\u0007'), 'link');
  assert.equal(escapeTerminalText('a\nb\rc\td\u0000e\u0007f\u007f'), 'a\\nb\\rc\\td\\x00e\\x07f\\x7f');
  assert.equal(escapeTerminalText('\u009b2Jx\u202eabc'), 'x\\u202eabc');
  assert.equal(escapeTerminalText('\u001bcclear'), 'clear');
  assert.equal(escapeTerminalText(null), '');
  assert.equal(escapeTerminalText('中文 ok'), '中文 ok');
});

test('safeResolveUnder rejects traversal, absolute and empty keys', () => {
  const root = makeTempDir();
  assert.equal(safeResolveUnder(root, '2026-12-09/a.ndjson'), path.join(root, '2026-12-09', 'a.ndjson'));
  for (const key of ['../x', '..', 'a/../../x', '/etc/passwd', 'C:\\Windows', '', '.', 'a\0b']) {
    assert.throws(() => safeResolveUnder(root, key), /非法相对路径|越出目录/, JSON.stringify(key));
  }
});

test('pruneOldLocalDays removes only expired date directories', async () => {
  const out = makeTempDir();
  for (const name of ['2026-11-20', '2026-11-25', '2026-11-26', '2026-12-09', 'notes', '2026-02-30']) {
    fs.mkdirSync(path.join(out, name));
  }
  const diagBase = cacheFileBase(TARGETS.cn, DIAG_EVENT_TOPIC);
  const clientBase = cacheFileBase(TARGETS.global, CLIENT_LOG_TOPIC);
  writeFile(out, `2026-11-20/${diagBase}.ndjson`, '');
  writeFile(out, `2026-11-20/${diagBase}.meta.json`, '{}');
  writeFile(out, `2026-11-25/${clientBase}.meta.json`, '{}');
  writeFile(out, `2026-11-26/${clientBase}.meta.json`, '{}');
  fs.mkdirSync(path.join(out, '2026-11-12'));
  writeFile(out, '2026-11-10/personal-notes.txt', 'not ours');
  fs.mkdirSync(path.join(out, '2026-11-11', 'nested'), { recursive: true });
  writeFile(out, '2026-11-01', 'a file, not a directory');
  assert.deepEqual(await pruneOldLocalDays(out, 0, NOW), []);
  assert.deepEqual(await pruneOldLocalDays(out, 14, NOW), ['2026-11-20', '2026-11-25']);
  assert.deepEqual(fs.readdirSync(out).sort(), ['2026-02-30', '2026-11-01', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-26', '2026-12-09', 'notes']);
  assert.deepEqual(await pruneOldLocalDays(path.join(out, 'missing'), 14, NOW), []);
});

test('SLS mode prunes old cache days but keeps the requested window', async () => {
  const out = makeTempDir();
  const base = cacheFileBase(TARGETS.cn, DIAG_EVENT_TOPIC);
  writeFile(out, `2026-11-01/${base}.meta.json`, '{}');
  writeFile(out, `2026-11-20/${base}.meta.json`, '{}');
  const { fetchImpl } = mockSls(() => jsonResponse([]));
  const deps = { fetchImpl, sleep: async () => {}, env: CREDS_ENV, now: () => NOW, loadTargets: () => ({ cn: TARGETS.cn }), homedir: out, platform: 'linux', exists: async () => false, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--out', out, '--days', '20', '--prune-days', '3', '--json'], deps), 0, deps.stderr.text);
  assert.deepEqual(JSON.parse(deps.stdout.text).prunedDays, ['2026-11-01']);
  assert.ok(fs.existsSync(path.join(out, '2026-11-20')));
});

test('desktop log directory detection covers macOS, Windows and Linux', async () => {
  assert.deepEqual(desktopLogDirCandidates({ platform: 'darwin', env: {}, homedir: '/Users/u' }), [
    '/Users/u/Library/Application Support/Cindy/logs',
    '/Users/u/Library/Application Support/CindyGlobal/logs',
  ]);
  assert.deepEqual(desktopLogDirCandidates({ platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, homedir: 'C:\\Users\\u', region: 'global' }), [
    'C:\\Users\\u\\AppData\\Roaming\\CindyGlobal\\logs',
    'C:\\Users\\u\\AppData\\Roaming\\Cindy\\logs',
  ]);
  assert.deepEqual(desktopLogDirCandidates({ platform: 'linux', env: {}, homedir: '/home/u' })[0], '/home/u/.config/Cindy/logs');
  assert.deepEqual(desktopLogDirCandidates({ platform: 'linux', env: { XDG_CONFIG_HOME: '/cfg' }, homedir: '/home/u' })[0], '/cfg/Cindy/logs');
  const seen = [];
  const found = await detectDesktopLogDir({ platform: 'darwin', env: {}, homedir: '/Users/u', exists: async (dir) => { seen.push(dir); return dir.includes('CindyGlobal'); } });
  assert.equal(found, '/Users/u/Library/Application Support/CindyGlobal/logs');
  assert.equal(seen.length, 2);
});

test('text report escapes hostile log content and help exits cleanly', async () => {
  const dir = makeTempDir();
  const file = writeFile(dir, 'evil.ndjson', `${JSON.stringify(diagEvent({ message: 'boom \u001b[2J\u001b]0;pwned\u0007 done', route: '/r\u0000' }))}\n`);
  const logDir = path.join(dir, 'logs');
  const deps = { env: {}, now: () => NOW, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--file', file, '--desktop-log-dir', logDir], deps), 0);
  assert.ok(!deps.stdout.text.includes('\u001b'));
  assert.ok(!deps.stdout.text.includes('\u0000'));
  assert.match(deps.stdout.text, /boom {2}done/);
  assert.match(deps.stdout.text, /route: \/r\\x00/);
  assert.match(deps.stdout.text, /\[error\] desktop · agent\/E_TIMEOUT ×1/);
  assert.ok(deps.stdout.text.includes(`本机 Desktop 日志目录: ${logDir}`));

  const help = { stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--help'], help), 0);
  assert.match(help.stdout.text, /--input-dir/);
  const bad = { stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--days', '99'], bad), 2);
  assert.match(bad.stderr.text, /1–31/);
});

test('--json report exposes a stable top-level shape', async () => {
  const dir = makeTempDir();
  const file = writeFile(dir, 'one.ndjson', `${JSON.stringify(diagEvent())}\n`);
  const deps = { env: {}, now: () => NOW, homedir: dir, platform: 'linux', exists: async () => false, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--file', file, '--days', '1', '--top', '1', '--json'], deps), 0);
  const report = JSON.parse(deps.stdout.text);
  assert.deepEqual(Object.keys(report), ['schemaVersion', 'generatedAt', 'window', 'filters', 'source', 'totals', 'byPlatform', 'clusters', 'desktopLogDir', 'outDir', 'prunedDays', 'warnings']);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.window.fromDate, '2026-12-09');
  assert.deepEqual(Object.keys(report.clusters[0]), [
    'rank', 'signature', 'platform', 'level', 'category', 'code', 'normalizedMessage', 'count', 'records', 'firstSeen', 'lastSeen',
    'topics', 'regions', 'appVersions', 'buildVersions', 'accountIds', 'deviceIds', 'peerIds', 'uploadCodes',
    'affectedAccounts', 'affectedDevices', 'affectedSessions', 'sampleRoute', 'sampleMessage', 'sampleStack',
  ]);
  assert.equal(report.clusters[0].signature, 'desktop|error|agent|E_TIMEOUT|request <uuid> timed out after <dur>');
  assert.deepEqual(report.clusters[0].buildVersions, ['1.2.3+45']);
  assert.deepEqual(report.clusters[0].peerIds, ['peer-1']);

  const hostile = writeFile(dir, 'hostile.ndjson', `${JSON.stringify(diagEvent({ message: 'a\u009b2Jb\u202ec' }))}\n`);
  const raw = { ...deps, stdout: sink() };
  assert.equal(await runCli(['--file', hostile, '--json'], raw), 0);
  assert.ok(!/[\u0080-\u009f\u202e]/.test(raw.stdout.text));
  assert.equal(JSON.parse(raw.stdout.text).clusters[0].sampleMessage, 'a\u009b2Jb\u202ec');
});

test('a region failing on a later day is excluded entirely instead of reported as partial data', async () => {
  const out = makeTempDir();
  const { fetchImpl } = mockSls(({ url, params }) => {
    const isToday = Number(params.from) * 1000 === Date.UTC(2026, 11, 9);
    if (url.host.startsWith('cn-proj.') && isToday) return new Response('{"errorCode":"Unauthorized"}', { status: 403 });
    const region = url.host.startsWith('cn-proj.') ? 'cn' : 'global';
    return jsonResponse([slsLog(1, { code: `E_${region.toUpperCase()}`, meta: undefined, ts: isToday ? '2026-12-09T01:00:00.000Z' : '2026-12-08T01:00:00.000Z' })]);
  });
  const deps = { fetchImpl, sleep: async () => {}, env: CREDS_ENV, now: () => NOW, loadTargets: () => TARGETS, homedir: out, platform: 'linux', exists: async () => false, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--out', out, '--json'], deps), 0, deps.stderr.text);
  const report = JSON.parse(deps.stdout.text);
  assert.deepEqual(report.clusters.map((c) => c.code), ['E_GLOBAL']);
  assert.equal(report.totals.events, 2);
  assert.ok(report.source.days.every((day) => day.region === 'global'));
  assert.deepEqual(report.source.excludedTargets.map((t) => t.region), ['cn']);
  assert.match(report.warnings.join('\n'), /cn 拉取失败，本次报告已整体排除该区域/);
});

test('cache entries are keyed by the full target so look-alike targets never share data', async () => {
  const a = { region: 'cn', project: 'alpha--beta', logstore: 'events', endpointHost: 'cn-shanghai.log.aliyuncs.com' };
  const b = { region: 'cn', project: 'alpha', logstore: 'beta--events', endpointHost: 'cn-shanghai.log.aliyuncs.com' };
  const c = { ...a, endpointHost: 'cn-beijing.log.aliyuncs.com' };
  assert.notEqual(cacheFileBase(a, DIAG_EVENT_TOPIC), cacheFileBase(b, DIAG_EVENT_TOPIC));
  assert.notEqual(cacheFileBase(a, DIAG_EVENT_TOPIC), cacheFileBase(c, DIAG_EVENT_TOPIC));
  assert.notEqual(cacheFileBase(a, DIAG_EVENT_TOPIC), cacheFileBase(a, CLIENT_LOG_TOPIC));

  const out = makeTempDir();
  const base = cacheFileBase(TARGETS.cn, DIAG_EVENT_TOPIC);
  writeFile(out, `2026-12-08/${base}.ndjson`, `${JSON.stringify(slsLog(1, { code: 'E_FOREIGN', meta: undefined }))}\n`);
  writeFile(out, `2026-12-08/${base}.meta.json`, JSON.stringify({ complete: true, region: 'cn', project: 'other', logstore: 'cn-log', endpointHost: TARGETS.cn.endpointHost, topic: DIAG_EVENT_TOPIC }));
  const { calls, fetchImpl } = mockSls(() => jsonResponse([slsLog(2, { code: 'E_OWN', meta: undefined })]));
  const deps = { fetchImpl, sleep: async () => {}, env: CREDS_ENV, now: () => NOW, loadTargets: () => ({ cn: TARGETS.cn }), homedir: out, platform: 'linux', exists: async () => false, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--out', out, '--json'], deps), 0, deps.stderr.text);
  assert.equal(calls.length, 2);
  const report = JSON.parse(deps.stdout.text);
  assert.ok(!report.clusters.some((cluster) => cluster.code === 'E_FOREIGN'));
  assert.deepEqual(report.source.days.map((d) => d.status), ['fetched', 'fetched']);
});

test('offline input reads each file once and survives out-of-range timestamps', async () => {
  const dir = makeTempDir();
  const exportsDir = path.join(dir, 'exports');
  const file = writeFile(exportsDir, 'a.ndjson', [
    JSON.stringify(diagEvent({ code: 'E_ONE', meta: undefined })),
    JSON.stringify(diagEvent({ code: 'E_BAD_TS', meta: undefined, ts: 10000000000000000 })),
    JSON.stringify(diagEvent({ code: 'E_BAD_TS_STR', meta: undefined, ts: '99999999999999999', __time__: '1765242000' })),
  ].join('\n'));
  const deps = { env: {}, now: () => NOW, homedir: dir, platform: 'linux', exists: async () => false, stdout: sink(), stderr: sink() };
  assert.equal(await runCli(['--input-dir', exportsDir, '--file', file, '--file', path.join(exportsDir, '.', 'a.ndjson'), '--json'], deps), 0, deps.stderr.text);
  const report = JSON.parse(deps.stdout.text);
  assert.equal(report.source.files.length, 1);
  assert.equal(report.totals.events, 3);
  const badTs = report.clusters.find((cluster) => cluster.code === 'E_BAD_TS');
  assert.equal(badTs.lastSeen, null);
  assert.equal(report.clusters.find((cluster) => cluster.code === 'E_BAD_TS_STR').lastSeen, new Date(1765242000 * 1000).toISOString());
  assert.equal(normalizeRecord({ message: 'm', ts: Number.MAX_VALUE }).tsMs, null);
});

test('parseArgs validates --timeout bounds', () => {
  assert.equal(parseArgs(['--timeout', '15'], { now: NOW }).timeoutSec, 15);
  assert.equal(parseArgs(['--timeout=300'], { now: NOW }).timeoutSec, 300);
  for (const bad of ['0', '4', '301', '-5', 'abc']) {
    assert.throws(() => parseArgs(['--timeout', bad], { now: NOW }), UsageError, bad);
  }
});

test('SLS HTTP 200 body timeout and stream reset are reported accurately instead of invalid JSON', async () => {
  const out = makeTempDir();
  const baseDeps = {
    sleep: async () => {},
    env: CREDS_ENV,
    now: () => NOW,
    loadTargets: () => ({ cn: TARGETS.cn }),
    homedir: out,
    platform: 'linux',
    exists: async () => false,
  };

  const timeoutError = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const timeoutRun = {
    ...baseDeps,
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers({ 'x-log-progress': 'Complete' }),
      text: async () => { throw timeoutError; },
    }),
    stdout: sink(),
    stderr: sink(),
  };
  assert.equal(await runCli(['--out', out, '--days', '1', '--timeout', '15', '--json'], timeoutRun), 1);
  assert.match(timeoutRun.stderr.text, /SLS 响应读取失败: 超时 15s/);
  assert.doesNotMatch(timeoutRun.stderr.text, /不是合法 JSON/);

  const wrappedTimeoutRun = {
    ...baseDeps,
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers({ 'x-log-progress': 'Complete' }),
      text: async () => { throw new TypeError('terminated', { cause: timeoutError }); },
    }),
    stdout: sink(),
    stderr: sink(),
  };
  assert.equal(await runCli(['--out', out, '--days', '1', '--timeout', '20', '--json'], wrappedTimeoutRun), 1);
  assert.match(wrappedTimeoutRun.stderr.text, /SLS 响应读取失败: 超时 20s/);
  assert.doesNotMatch(wrappedTimeoutRun.stderr.text, /不是合法 JSON/);

  const resetCause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const resetRun = {
    ...baseDeps,
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers({ 'x-log-progress': 'Complete' }),
      text: async () => { throw new TypeError('terminated', { cause: resetCause }); },
    }),
    stdout: sink(),
    stderr: sink(),
  };
  assert.equal(await runCli(['--out', out, '--days', '1', '--json'], resetRun), 1);
  assert.match(resetRun.stderr.text, /SLS 响应读取失败: ECONNRESET/);
  assert.doesNotMatch(resetRun.stderr.text, /不是合法 JSON/);

  const invalidJsonRun = {
    ...baseDeps,
    fetchImpl: async () => new Response('<html>502</html>', { status: 200, headers: { 'x-log-progress': 'Complete' } }),
    stdout: sink(),
    stderr: sink(),
  };
  assert.equal(await runCli(['--out', out, '--days', '1', '--json'], invalidJsonRun), 1);
  assert.match(invalidJsonRun.stderr.text, /SLS GetLogs 返回的不是合法 JSON/);
});

test('normalizeRecord unwraps SLS cindy-diag-event msg payloads and top-level repeatCount', async () => {
  const rowA = {
    __topic__: DIAG_EVENT_TOPIC,
    __source__: 'ios',
    __time__: String(Math.floor(Date.UTC(2026, 11, 9, 8, 0, 0) / 1000)),
    '__tag__:uploadCode': 'CN-ABCD-2345',
    '__tag__:region': 'cn',
    '__tag__:platform': 'ios',
    '__tag__:appVersion': '0.1.172',
    '__tag__:buildVersion': '0.1.172+10',
    '__tag__:deviceId': 'dev-ios-1',
    '__tag__:userId': 'acct-1',
    ts: '2026-12-09T08:00:00.000Z',
    level: 'error',
    category: 'sync-error',
    code: 'SYNC_TIMEOUT',
    route: '/session/:id',
    peerId: 'peer-1',
    repeatCount: '4',
    src: 'ios',
    scope: 'structured-diagnostics',
    msg: JSON.stringify({
      ts: Date.UTC(2026, 11, 9, 8, 0, 0),
      level: 'error',
      category: 'sync-error',
      code: 'SYNC_TIMEOUT',
      message: 'request 3f2504e0-4f89-11d3-9a0c-0305e82c3301 timed out after 1500ms',
      stack: 'Error: sync timeout\n    at sync.ts:42',
      route: '/session/:id',
      peerId: 'peer-1',
      meta: { repeatCount: 4, phase: 'history' },
    }),
    uploadCode: 'CN-ABCD-2345',
    batchId: 'batch-1',
  };
  const rowB = {
    ...rowA,
    __time__: String(Math.floor(Date.UTC(2026, 11, 9, 9, 0, 0) / 1000)),
    '__tag__:deviceId': 'dev-ios-2',
    ts: '2026-12-09T09:00:00.000Z',
    repeatCount: '3',
    msg: JSON.stringify({
      ts: Date.UTC(2026, 11, 9, 9, 0, 0),
      level: 'error',
      category: 'sync-error',
      code: 'SYNC_TIMEOUT',
      message: 'request 9b2e1c4a-0000-4000-8000-000000000001 timed out after 2400ms',
      stack: 'Error: sync timeout\n    at sync.ts:42',
      meta: { repeatCount: 3 },
    }),
  };

  const clustered = clusterDiagnosticEvents([normalizeRecord(rowA), normalizeRecord(rowB)]);
  assert.equal(clustered.clusters.length, 1);
  assert.equal(clustered.clusters[0].platform, 'mobile');
  assert.equal(clustered.clusters[0].category, 'sync-error');
  assert.equal(clustered.clusters[0].code, 'SYNC_TIMEOUT');
  assert.equal(clustered.clusters[0].count, 7);
  assert.equal(clustered.clusters[0].records, 2);
  assert.equal(clustered.clusters[0].normalizedMessage, 'request <uuid> timed out after <dur>');
  assert.match(clustered.clusters[0].sampleStack, /^Error: sync timeout/);

  const emptyMsgEvent = normalizeRecord({
    __topic__: DIAG_EVENT_TOPIC,
    src: 'darwin-arm64',
    level: 'error',
    category: 'react-error',
    repeatCount: '99999999',
    msg: JSON.stringify({ ts: Date.UTC(2026, 11, 9, 10, 0, 0), level: 'error', category: 'react-error', message: '' }),
  });
  assert.equal(emptyMsgEvent.platform, 'desktop');
  assert.equal(emptyMsgEvent.message, '');
  assert.equal(emptyMsgEvent.repeatCount, MAX_REPEAT_COUNT);

  const nestedMetaOnly = normalizeRecord({
    __topic__: DIAG_EVENT_TOPIC,
    src: 'ios',
    msg: JSON.stringify({
      ts: Date.UTC(2026, 11, 9, 10, 30, 0),
      level: 'warn',
      category: 'media-error',
      code: 'UPLOAD_TIMEOUT',
      message: 'upload timed out',
      meta: { repeatCount: 6 },
    }),
  });
  assert.equal(nestedMetaOnly.platform, 'mobile');
  assert.equal(nestedMetaOnly.category, 'media-error');
  assert.equal(nestedMetaOnly.code, 'UPLOAD_TIMEOUT');
  assert.equal(nestedMetaOnly.repeatCount, 6);
  assert.equal(nestedMetaOnly.tsMs, Date.UTC(2026, 11, 9, 10, 30, 0));
});

test('clusterDiagnosticEvents splits sync-error by meta channel/action/phase and counts affectedSessions', async () => {
  const events = [
    normalizeRecord({
      __topic__: DIAG_EVENT_TOPIC,
      __time__: '1796923492',
      '__tag__:platform': 'desktop-linux',
      '__tag__:appVersion': '0.1.173',
      '__tag__:userId': 'u-1',
      '__tag__:deviceId': 'd-1',
      '__tag__:clientSessionId': 'sess-d1',
      level: 'warn',
      category: 'sync-error',
      code: 'SYNC_NOT_CONNECTED',
      msg: JSON.stringify({
        ts: 1796923492000,
        level: 'warn',
        category: 'sync-error',
        code: 'SYNC_NOT_CONNECTED',
        message: 'device link operation failed',
        meta: { service: 'device-link', action: 'open-link', channel: 'open-link' },
      }),
    }),
    normalizeRecord({
      __topic__: DIAG_EVENT_TOPIC,
      __time__: '1796923495',
      '__tag__:platform': 'desktop-darwin',
      '__tag__:appVersion': '0.1.173',
      '__tag__:userId': 'u-2',
      '__tag__:deviceId': 'd-2',
      '__tag__:clientSessionId': 'sess-d2',
      level: 'warn',
      category: 'sync-error',
      code: 'SYNC_NOT_CONNECTED',
      msg: JSON.stringify({
        ts: 1796923495000,
        level: 'warn',
        category: 'sync-error',
        code: 'SYNC_NOT_CONNECTED',
        message: 'device link operation failed',
        meta: { service: 'device-link', action: 'invoke', channel: 'maker:provider:list' },
      }),
    }),
    // Mobile events omit userId/deviceId by design; affectedSessions should still count clientSessionId.
    normalizeRecord({
      __topic__: DIAG_EVENT_TOPIC,
      __time__: '1796934106',
      '__tag__:platform': 'android',
      '__tag__:appVersion': '0.1.66',
      '__tag__:clientSessionId': 'mob-sess-1',
      level: 'warn',
      category: 'sync-error',
      code: 'SYNC_FAILED',
      msg: JSON.stringify({
        ts: 1796934106000,
        level: 'warn',
        category: 'sync-error',
        code: 'SYNC_FAILED',
        message: 'sync phase failed',
        meta: { source: 'recovery', phase: 'pending' },
      }),
    }),
    normalizeRecord({
      __topic__: DIAG_EVENT_TOPIC,
      __time__: '1796934200',
      '__tag__:platform': 'android',
      '__tag__:appVersion': '0.1.66',
      '__tag__:clientSessionId': 'mob-sess-2',
      level: 'warn',
      category: 'sync-error',
      code: 'SYNC_FAILED',
      msg: JSON.stringify({
        ts: 1796934200000,
        level: 'warn',
        category: 'sync-error',
        code: 'SYNC_FAILED',
        message: 'sync phase failed',
        meta: { source: 'recovery', phase: 'pending' },
      }),
    }),
    normalizeRecord({
      __topic__: DIAG_EVENT_TOPIC,
      __time__: '1796934300',
      '__tag__:platform': 'android',
      '__tag__:appVersion': '0.1.66',
      '__tag__:clientSessionId': 'mob-sess-3',
      level: 'warn',
      category: 'sync-error',
      code: 'SYNC_FAILED',
      msg: JSON.stringify({
        ts: 1796934300000,
        level: 'warn',
        category: 'sync-error',
        code: 'SYNC_FAILED',
        message: 'sync phase failed',
        meta: { source: 'recovery', phase: 'subscription' },
      }),
    }),
  ];

  const { clusters } = clusterDiagnosticEvents(events);
  assert.equal(clusters.length, 4);

  const pending = clusters.find((c) => c.normalizedMessage === '[pending] sync phase failed');
  assert.ok(pending);
  assert.equal(pending.count, 2);
  assert.equal(pending.affectedAccounts, 0);
  assert.equal(pending.affectedDevices, 0);
  assert.equal(pending.affectedSessions, 2);

  assert.ok(clusters.some((c) => c.normalizedMessage === '[subscription] sync phase failed' && c.affectedSessions === 1));
  assert.ok(clusters.some((c) => c.normalizedMessage === '[open-link] device link operation failed' && c.affectedDevices === 1 && c.affectedSessions === 1));
  assert.ok(clusters.some((c) => c.normalizedMessage === '[maker:provider:list] device link operation failed' && c.affectedDevices === 1 && c.affectedSessions === 1));

  // Verify text output renders session counts
  const dir = makeTempDir();
  const file = writeFile(dir, 'mob.ndjson', `${JSON.stringify({
    __topic__: DIAG_EVENT_TOPIC,
    __time__: '1796934106',
    '__tag__:platform': 'android',
    '__tag__:appVersion': '0.1.66',
    '__tag__:clientSessionId': 'mob-sess-1',
    level: 'warn',
    category: 'runtime-error',
    code: 'JS_STALL_SEVERE',
    msg: JSON.stringify({ level: 'warn', category: 'runtime-error', code: 'JS_STALL_SEVERE', message: 'js thread stalled', meta: { durationMs: 8000 } }),
  })}\n`);
  const out = sink();
  const err = sink();
  assert.equal(await runCli(['--file', file], { env: {}, now: () => NOW, homedir: dir, platform: 'linux', exists: async () => false, stdout: out, stderr: err }), 0, err.text);
  assert.match(out.text, /账号 0 设备 0 会话 1/);
});
