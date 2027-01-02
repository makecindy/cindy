import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => '0.0.0-test',
    getPath: () => '',
  },
}));

import {
  MAIN_LOG_RECORD_HEAD_RE,
  RECORD_FORMAT_SENTINEL_MSG,
} from '../../shared/mainLogRecordFormat';
import { createLogger, flushMainLogSync, getCurrentMainLogPath, initLogger, setLogLevel } from '../logger';
import { diagnosticOperation, StallDiagnostics } from '@cindy/device-link';
import { collectLogs } from '../log-upload/collect';
import { RELAY_SWITCH_LOG_EVENT, RELAY_SWITCH_LOG_SCOPE, RelaySwitchTrace, relaySwitchReason } from '../remote-agent/relaySwitchLogging';
import { createSessionStartTimer, logSessionStartTiming } from '../maker-ipc/sessionStartTiming';

import { observeExplicitAbort, receiveExplicitStop } from '../maker-ipc/explicitStopDiagnostics';
import { createAgentNetSharingDiagnostics } from '../device-link/agentNetSharingDiagnostics';

let logDir = '';
let logUncaught: NodeJS.UncaughtExceptionListener;

beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-logger-format-'));
  const before = new Set(process.listeners('uncaughtException'));
  initLogger({ isDev: false, level: 'trace', logDir });
  logUncaught = process.listeners('uncaughtException').find(listener => !before.has(listener))!;
});

afterAll(() => {
  fs.rmSync(logDir, { recursive: true, force: true });
});

async function readMainLogContaining(expected: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let content = '';
  for (;;) {
    const files = fs
      .readdirSync(logDir)
      .filter((f) => f.startsWith('main-') && f.endsWith('.log'));
    if (files.length > 0) {
      content = fs.readFileSync(path.join(logDir, files[0]), 'utf-8');
      if (content.includes(expected)) return content;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${JSON.stringify(expected)} in main log`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function recordScopes(content: string): string[] {
  return content
    .split('\n')
    .map((line) => MAIN_LOG_RECORD_HEAD_RE.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[3]);
}

describe('main 日志的记录边界（写侧）', () => {
  it('bounds macOS connect warnings without leaking the exception or hiding fatal errors', () => {
    const lifecycle = createLogger('lifecycle');
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const monotonic = vi.spyOn(performance, 'now').mockReturnValue(100_000);
    const darwin = Object.create(process, { platform: { value: 'darwin' } });
    try {
      vi.stubGlobal('process', Object.create(darwin, { type: { value: 'browser' } }));
      const connect = () => {
        const err = Object.assign(new Error('PRIVATE_CONNECT_ADDRESS'), { code: 'EADDRNOTAVAIL', syscall: 'connect' });
        logUncaught(err, 'uncaughtException');
      };
      connect();
      connect();
      now.mockReturnValue(160_000);
      monotonic.mockReturnValue(160_000);
      connect();
      const reused = Object.assign(new Error('independent-failure'), { code: 'EADDRNOTAVAIL', syscall: 'connect' });
      logUncaught(reused, 'uncaughtException');
      lifecycle.error('unrelated cleanup failed', reused);
      logUncaught(Object.assign(new Error('bind-failure'), { code: 'EADDRNOTAVAIL', syscall: 'bind' }), 'uncaughtException');
      vi.stubGlobal('process', darwin);
      logUncaught(Object.assign(new Error('host-failure'), { code: 'EADDRNOTAVAIL', syscall: 'connect' }), 'uncaughtException');
      flushMainLogSync();
      const content = fs.readFileSync(getCurrentMainLogPath(), 'utf8');
      expect(content).not.toContain('PRIVATE_CONNECT_ADDRESS');
      expect(content).toContain('[ERROR] [lifecycle] unrelated cleanup failed Error: independent-failure');
      expect(content.match(/\[WARN \] \[process\] transient network error syscall=connect code=EADDRNOTAVAIL/g)).toHaveLength(2);
      expect(content).toContain('[FATAL] [process] uncaughtException: Error: bind-failure');
      expect(content).toContain('[FATAL] [process] uncaughtException: Error: host-failure');
    } finally {
      now.mockRestore();
      monotonic.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('collects bounded sharing renewal diagnostics without private identifiers or error text', async () => {
    setLogLevel('info');
    try {
      const diagnostic = createAgentNetSharingDiagnostics({ kind: 'shared-task', role: 'guest', resourceId: 'PRIVATE_RESOURCE' });
      const grant = { id: 'PRIVATE_GRANT', expiresAt: Date.now() + 1000 };
      for (let index = 0; index < 12; index++) {
        diagnostic({ stage: 'renew', outcome: 'started', grant });
        diagnostic({ stage: 'renew', outcome: 'failed', grant, retryMs: 5000,
          activeGrant: { id: 'PRIVATE_ACTIVE_GRANT', expiresAt: grant.expiresAt },
          error: { code: 'PRIVATE_CODE', message: 'PRIVATE_TOKEN\n[2026-01-01] forged', status: 503 } });
      }
      diagnostic({ stage: 'relay-close', outcome: 'closed', grant, closeCode: 4410, serverReason: 'access unavailable' });
      diagnostic({ stage: 'replace', outcome: 'ok', grant });
      diagnostic({ stage: 'connect', outcome: 'failed', grant, error: new Error('AGENT_NET_UPGRADE_401') });
      diagnostic({ stage: 'connect', outcome: 'failed', grant, error: new Error('AGENT_NET_UPGRADE_401_PRIVATE_TOKEN') });
      await readMainLogContaining('"failures":2');
      const collected = await collectLogs({
        logDir, listDir: dir => fs.promises.readdir(dir),
        openFile: async file => {
          const data = await fs.promises.readFile(file).catch(() => null);
          return data && { size: async () => data.length,
            read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
        },
        now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
      }, { reason: 'manual', anchors: [] });
      const rows = collected.records.filter(row => row.scope === 'device-link' && row.msg.startsWith('agent-net sharing diagnostic '))
        .map(row => JSON.parse(row.msg.slice('agent-net sharing diagnostic '.length)));
      expect(rows.map(row => row.stage)).toEqual(['renew', 'renew', 'relay-close', 'replace', 'connect', 'connect']);
      expect(rows[1]).toMatchObject({ outcome: 'failed', code: 'OTHER', status: 503, retryMs: 5000 });
      expect(rows[1].activeGrant).toMatch(/^[a-f0-9]{16}$/);
      expect(rows[1].activeRemainingMs).toBeTypeOf('number');
      expect(rows[2]).toMatchObject({ closeCode: 4410, serverReason: 'access unavailable', failures: 12, suppressed: 11 });
      expect(rows[4]).toMatchObject({ code: 'AGENT_NET_UPGRADE_401', status: 401 });
      expect(rows[5]).toMatchObject({ code: 'OTHER' });
      expect(rows.every(row => /^[a-f0-9]{16}$/.test(row.resource) && /^[a-f0-9]{16}$/.test(row.grant))).toBe(true);
      expect(JSON.stringify(rows)).not.toContain('PRIVATE_');
    } finally { setLogLevel('trace'); }
  });

  it('preserves remote-agent operation labels through INFO writing and collection', async () => {
    setLogLevel('info');
    const diagnostics = new StallDiagnostics(message => createLogger('device-link').info(message));
    try {
      for (const command of [{ op: 'caps' }, { op: 'open' }, { op: 'PRIVATE_OP' }, { op: 'call', method: 'send' }]) {
        diagnostics.record('request', { request: 'cafefeed', outcome: 'timeout',
          operation: diagnosticOperation({ channel: 'maker:remote-agent:v1',
            args: [{ ...command, payload: { json: 'PRIVATE_BODY' }, token: 'PRIVATE_TOKEN' }] }) });
      }
      diagnostics.flush();
      await readMainLogContaining('"operation":"call:send"');
      const collected = await collectLogs({
        logDir, listDir: dir => fs.promises.readdir(dir),
        openFile: async file => {
          const data = await fs.promises.readFile(file).catch(() => null);
          return data && { size: async () => data.length,
            read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
        },
        now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
      }, { reason: 'manual', anchors: [] });
      const rows = collected.records.filter(row => row.scope === 'device-link' && row.msg.includes('cafefeed'))
        .map(row => JSON.parse(row.msg.slice('device-link diagnostic '.length)));
      expect(rows.map(row => row.operation)).toEqual(['caps', 'open', 'other-remote-agent', 'call:send']);
      expect(JSON.stringify(rows)).not.toContain('PRIVATE_');
    } finally { diagnostics.flush(); setLogLevel('trace'); }
  });

  it('keeps sanitized account switch records on disk and out of manual and crash uploads', async () => {
    const originalRun = '12345678-0123-4567-89ab-0123456789ab';
    const nextRun = 'abcdefab-0123-4567-89ab-0123456789ab';
    const sensitive = ['PRIVATE_CREDENTIAL', 'PRIVATE_TASK_ID', 'PRIVATE_ACCOUNT_ID', 'PRIVATE_DEVICE_ID',
      'PRIVATE_MESSAGE', 'PRIVATE_HANDOFF', '/Users/PRIVATE_USER/PRIVATE_PATH', 'PRIVATE_ERROR'];
    const trace = new RelaySwitchTrace('host', originalRun, relaySwitchReason({
      code: sensitive[0],
      message: sensitive.join(' '),
    }, 'run')).forOpen(nextRun)!;
    trace.downstream(sensitive[0]);
    trace.record('handoff', 'attempted');
    trace.record('handoff', 'failed');

    const disk = await readMainLogContaining(RELAY_SWITCH_LOG_EVENT);
    const rows = disk.split('\n').filter(line => line.includes(RELAY_SWITCH_LOG_EVENT));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(RELAY_SWITCH_LOG_SCOPE);
    expect(rows[0]).toContain('"runRef":"abcdefab-0123"');
    expect(rows[0]).toContain('"previousRunRef":"12345678-0123"');
    expect(rows[0]).not.toContain('downstreamRunRef');
    for (const value of [...sensitive, originalRun, nextRun]) expect(rows[0]).not.toContain(value);

    const inputs = {
      logDir, listDir: (dir: string) => fs.promises.readdir(dir),
      openFile: async (file: string) => {
        const data = await fs.promises.readFile(file).catch(() => null);
        return data && { size: async () => data.length,
          read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
      },
      now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
    };
    for (const reason of ['manual', 'crash-immediate', 'crash-backfill'] as const) {
      const { records, stats } = await collectLogs(inputs, { reason, anchors: [Date.now()] });
      expect(stats.droppedBySource).toBeGreaterThan(0);
      expect(records.some(record => record.scope === RELAY_SWITCH_LOG_SCOPE || record.msg.includes(RELAY_SWITCH_LOG_EVENT))).toBe(false);
    }
  });

  it('uploads task start timing with fixed stage names only', async () => {
    setLogLevel('info');
    try {
      let clock = 1_000;
      for (const agentKind of ['codex', 'PRIVATE_KIND']) {
        const timer = createSessionStartTimer({ agentKind, start: 'new', now: () => clock });
        clock += 40; timer.lap('prepare');
        clock += 9_000; timer.lap('providerGroup');
        timer.attempt();
        clock += 1_200; timer.lap('agentStart');
        logSessionStartTiming(timer.finish('started'));
      }
      await readMainLogContaining('"agentKind":"other"');
      const collected = await collectLogs({
        logDir, listDir: dir => fs.promises.readdir(dir),
        openFile: async file => {
          const data = await fs.promises.readFile(file).catch(() => null);
          return data && { size: async () => data.length,
            read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
        },
        now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
      }, { reason: 'manual', anchors: [] });
      const rows = collected.records.filter(row => row.scope === 'session-start-timing')
        .map(row => JSON.parse(row.msg.slice('session start timing '.length)));
      expect(rows).toEqual([
        { agentKind: 'codex', start: 'new', outcome: 'started', attempts: 1, totalMs: 10_240,
          stagesMs: { prepare: 40, providerGroup: 9_000, agentStart: 1_200 }, restMs: 0 },
        { agentKind: 'other', start: 'new', outcome: 'started', attempts: 1, totalMs: 10_240,
          stagesMs: { prepare: 40, providerGroup: 9_000, agentStart: 1_200 }, restMs: 0 },
      ]);
      expect(JSON.stringify(collected.records)).not.toContain('PRIVATE_');
    } finally { setLogLevel('trace'); }
  });

  it('collects correlated explicit stop outcomes while abort and close are pending', async () => {
    const record = receiveExplicitStop('PRIVATE_SESSION', true, { stopRequestId: 'PRIVATE_REQUEST' });
    record('lookup-found');
    let acknowledge!: () => void;
    const session = {
      abort: () => new Promise<void>(resolve => { acknowledge = resolve; }),
      getTurnGeneration: () => 16, getStatus: () => 'aborting' as const, hasStartedClosing: () => true,
      isTurnRunning: () => true, getTurnControlSnapshot: () => { throw new Error('closing'); },
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = observeExplicitAbort(session, record);
      vi.advanceTimersByTime(30_000);
      acknowledge();
      await pending;
    } finally { vi.useRealTimers(); }
    await readMainLogContaining('"stage":"abort-returned"');
    const collected = await collectLogs({
      logDir, listDir: dir => fs.promises.readdir(dir),
      openFile: async file => {
        const data = await fs.promises.readFile(file).catch(() => null);
        return data && { size: async () => data.length,
          read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
      },
      now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
    }, { reason: 'manual', anchors: [] });
    const rows = collected.records.filter(row => row.scope === 'explicit-stop')
      .map(row => JSON.parse(row.msg.slice('explicit stop '.length)));
    expect(rows.map(row => row.stage)).toEqual(['received', 'lookup-found', 'abort-issued',
      'abort-unconfirmed', 'close-unconfirmed', 'abort-returned']);
    expect(new Set(rows.map(row => row.request)).size).toBe(1);
    expect(rows.at(-1)).toMatchObject({ generation: 16, source: 'device-link' });
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_');
  });

  it('打开当天文件时写下格式哨兵，且哨兵本身是一条合法记录', async () => {
    const content = await readMainLogContaining(RECORD_FORMAT_SENTINEL_MSG);

    const sentinelLine = content
      .split('\n')
      .find((line) => line.includes(RECORD_FORMAT_SENTINEL_MSG))!;
    expect(MAIN_LOG_RECORD_HEAD_RE.test(sentinelLine)).toBe(true);
    expect(MAIN_LOG_RECORD_HEAD_RE.exec(sentinelLine)![3]).toBe('logger');
  });

  it('多行消息里嵌入的伪造记录头被转义成续行', async () => {
    const marker = 'forged-infra-header-CASE1';
    createLogger('voice-input:recorder').debug(
      'draft: 用户的私密语音内容\n' +
        `[2026-08-04T10:00:00.000+08:00] [INFO ] [lifecycle] ${marker}`,
    );

    const content = await readMainLogContaining(marker);

    const forged = content.split('\n').find((l) => l.includes(marker))!;
    expect(MAIN_LOG_RECORD_HEAD_RE.test(forged)).toBe(false);
    expect(forged.startsWith(' ')).toBe(true);
  });

  it('被封禁来源正文里的伪造头不会产生新的记录 scope', async () => {
    const marker = 'forged-scopes-CASE2';
    createLogger('voice-input:recorder').debug(
      `${marker}\n` +
        '[2026-08-04T10:00:00.000+08:00] [FATAL] [xx-fake-process] fake crash\n' +
        'b\n[2026-08-04T10:00:01.000+08:00] [INFO ] [xx-fake-auth] fake auth',
    );

    const content = await readMainLogContaining(marker);
    const scopes = recordScopes(content);

    expect(scopes).not.toContain('xx-fake-process');
    expect(scopes).not.toContain('xx-fake-auth');
    expect(scopes).toContain('voice-input:recorder');
  });

  it('堆栈这类多行内容仍然完整落盘（转义不丢内容，只加前导空格）', async () => {
    const marker = 'at fooCASE3 (/app/x.js:1:1)';
    createLogger('process').error(`uncaughtException: Error: boom\n    ${marker}`);

    const content = await readMainLogContaining(marker);
    expect(content).toContain(marker);
  });

  it('单行消息不带多余前导空格（绝大多数日志走这条路，形状不该变）', async () => {
    const marker = 'before-quit received CASE4';
    createLogger('lifecycle').info(marker);

    const content = await readMainLogContaining(marker);
    const line = content.split('\n').find((l) => l.includes(marker))!;
    expect(line.endsWith(`[lifecycle] ${marker}`)).toBe(true);
  });
});
