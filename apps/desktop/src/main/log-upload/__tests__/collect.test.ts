import { describe, expect, it } from 'vitest';
import path from 'node:path';

import {
  escapeMainLogContinuationLines,
  RECORD_FORMAT_SENTINEL_MSG,
} from '../../../shared/mainLogRecordFormat';
import {
  collectLogs,
  computeCoveredAnchors,
  earliestAnchorOnDay,
  resolveLookbackDays,
  trimByAnchors,
  type CollectDeps,
  type FileCoverageMap,
} from '../collect';
import { MAX_LOOKBACK_DAYS_CAP, MAX_RECORDS } from '../limits';
import type { ParsedRecord } from '../types';
import { InvokeScheduler } from '../../../../../../packages/device-link/src/invokeScheduler';
import { DeviceLinkError, StallDiagnostics } from '@cindy/device-link';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 7, 4, 12, 0, 0).getTime();

function isoLocal(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function mainLine(tsMs: number, level: string, scope: string, msg: string): string {
  return `[${isoLocal(tsMs)}] [${level}] [${scope}] ${escapeMainLogContinuationLines(msg)}`;
}

function dayKey(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function harness(files: Record<string, string>): {
  deps: CollectDeps;
  openedPaths: string[];
} {
  const openedPaths: string[] = [];
  const logDir = path.join('/tmp', 'cindy-logs');
  const deps: CollectDeps = {
    logDir,
    listDir: async (dir) => {
      if (dir !== logDir) throw new Error(`unexpected listDir ${dir}`);
      return Object.keys(files)
        .map((p) => p.slice(logDir.length + 1))
        .filter((rel) => !rel.includes(path.sep))
        .concat(['sessions']);
    },
    openFile: async (filePath) => {
      openedPaths.push(filePath);
      const content = files[filePath];
      if (content === undefined) return null;
      const buf = Buffer.from(content, 'utf8');
      return {
        size: async () => buf.length,
        read: async (offset: number, length: number) =>
          buf.subarray(offset, Math.min(offset + length, buf.length)),
        close: async () => undefined,
      };
    },
    now: () => NOW,
    homeDir: '/Users/tester',
    yieldToEventLoop: async () => undefined,
    joinPath: (...parts) => path.join(...parts),
  };
  return { deps, openedPaths };
}

const SENTINEL = mainLine(NOW - 60_000, 'INFO ', 'logger', RECORD_FORMAT_SENTINEL_MSG);

it('preserves correlated bounded queue evidence through actual collection and redaction', async () => {
  const lines: string[] = [];
  const diagnostics = new StallDiagnostics(message => lines.push(message));
  const scheduler = new InvokeScheduler();
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const channels = ['local-db:sessions:list', 'maker:session:messages:view', 'maker:remote-resources:invoke'];
  const running = Array.from({ length: 140 }, (_, n) => scheduler.run('host', false, 30_000, () => hold,
    { channel: channels[n % channels.length], request: 'abcdef12-0000-0000-0000-000000000000', source: 'renderer' }).catch(e => e));
  diagnostics.record('request', { request: 'abcdef12', outcome: 'timeout', admission: scheduler.snapshot('host'),
    transport: { head: channels.map((channel, n) => ({ channel, seq: n + 1, bytes: 1_000_000, path: 'relay',
      request: 'abcdef12', ageMs: 30_000, attempts: 3, gate: 'socket-budget' })),
      otherPeers: channels.map((_, n) => ({ peer: `abcdef${n}1`, pending: 64, bytes: 4_000_000, relayBytes: 4_000_000 })),
      receive: [{ delivered: 1, ready: 3, firstReady: 3, assembling: 0, bytes: 500_000 }] } });
  diagnostics.flush(); scheduler.clear(new DeviceLinkError('NOT_CONNECTED', 'stop')); release(); await Promise.all(running);
  expect(lines.length).toBeGreaterThan(1);
  expect(lines.every(line => line.length < 2000)).toBe(true);
  const scopes = ['device-link', 'device-link:ipc-diagnostics', 'device-link:execution-diagnostics', 'device-link-transfer'];
  const { deps } = harness({ [path.join('/tmp/cindy-logs', `main-${dayKey(NOW)}.log`)]: [SENTINEL,
    ...scopes.flatMap(scope => lines.map(msg => mainLine(NOW - 1000, 'INFO ', scope, msg))),
    mainLine(NOW - 1000, 'INFO ', 'device-link:execution-diagnostics/payload', 'PRIVATE_PAYLOAD'),
  ].join('\n') });
  const collected = await collectLogs(deps, { reason: 'manual', anchors: [] });
  expect(collected.records).toHaveLength(scopes.length * lines.length);
  expect(new Set(collected.records.map(row => row.scope))).toEqual(new Set(scopes));
  const decoded = collected.records.filter(row => row.scope === 'device-link')
    .map(row => JSON.parse(row.msg.slice('device-link diagnostic '.length)));
  expect(new Set(decoded.map(row => `${row.instance}:${row.event}`)).size).toBe(1);
  expect(decoded.every(row => row.parts === lines.length)).toBe(true);
  expect(decoded.map(row => row.part)).toEqual(lines.map((_, n) => n + 1));
  expect(JSON.stringify(decoded)).toContain('socket-budget');
  expect(JSON.stringify(decoded)).toContain('abcdef12');
  expect(JSON.stringify(collected)).not.toContain('PRIVATE_PAYLOAD');
});

describe('第一层源白名单：会话目录与调试原文永不被打开', () => {
  it('诱饵文件存在也不被读取，且内容不出现在结果里', async () => {
    const logDir = path.join('/tmp', 'cindy-logs');
    const today = dayKey(NOW);
    const files: Record<string, string> = {
      [path.join(logDir, `main-${today}.log`)]: [
        SENTINEL,
        mainLine(NOW - 30_000, 'INFO ', 'lifecycle', 'before-quit received'),
      ].join('\n'),
      [path.join(logDir, 'sessions', 'abc', `${today}.ndjson`)]: JSON.stringify({
        ts: NOW,
        level: 'info',
        source: 'maker',
        scope: 'maker/s:abc',
        msg: '用户的完整对话正文',
      }),
      [path.join(logDir, 'sessions', 'abc', 'cc-debug.raw.log')]: '请求与响应原文',
      [path.join(logDir, 'cc-debug.raw.log')]: '全局请求响应原文',
    };
    const { deps, openedPaths } = harness(files);

    const result = await collectLogs(deps, { reason: 'crash-backfill', anchors: [NOW - 30_000] });

    for (const opened of openedPaths) {
      expect(opened).not.toContain(`${path.sep}sessions${path.sep}`);
      expect(opened).not.toContain('cc-debug');
    }
    const serialized = JSON.stringify(result.records);
    expect(serialized).not.toContain('对话正文');
    expect(serialized).not.toContain('原文');
    expect(result.records).toHaveLength(1);
  });

  it('普通手动上报不读 agent 流（不含 /issue 同意路径）', async () => {
    const logDir = path.join('/tmp', 'cindy-logs');
    const today = dayKey(NOW);
    const files: Record<string, string> = {
      [path.join(logDir, `main-${today}.log`)]: [
        SENTINEL,
        mainLine(NOW - 30_000, 'INFO ', 'lifecycle', 'ok'),
      ].join('\n'),
      [path.join(logDir, `agent-${today}.ndjson`)]: JSON.stringify({
        ts: NOW - 20_000,
        level: 'info',
        source: 'proxy',
        scope: 'cc-proxy/req',
        msg: 'POST /v1/messages 200 812ms',
      }),
    };
    const { deps, openedPaths } = harness(files);

    await collectLogs(deps, { reason: 'manual', anchors: [] });

    expect(openedPaths.some((p) => p.includes('agent-'))).toBe(false);
  });

  it('手动路径仅在 includeAgentLogs=true 时读 agent 流，且仍只取 proxy 源', async () => {
    const logDir = path.join('/tmp', 'cindy-logs');
    const today = dayKey(NOW);
    const files: Record<string, string> = {
      [path.join(logDir, `main-${today}.log`)]: SENTINEL,
      [path.join(logDir, `agent-${today}.ndjson`)]: [
        JSON.stringify({
          ts: NOW - 20_000,
          level: 'info',
          source: 'proxy',
          scope: 'cc-proxy/req',
          msg: 'POST /v1/messages 200 812ms',
        }),
        JSON.stringify({
          ts: NOW - 19_000,
          level: 'debug',
          source: 'maker',
          scope: 'maker/s:abc',
          msg: '用户提示词正文',
        }),
      ].join('\n'),
    };
    const { deps, openedPaths } = harness(files);

    const result = await collectLogs(deps, {
      reason: 'manual',
      anchors: [],
      includeAgentLogs: true,
    });

    expect(openedPaths.some((p) => p.includes('agent-'))).toBe(true);
    expect(result.records).toHaveLength(1);
    expect(result.records[0].src).toBe('proxy');
    expect(JSON.stringify(result.records)).not.toContain('提示词');
  });

  it('崩溃路径读 agent 流，但只取 proxy 源', async () => {
    const logDir = path.join('/tmp', 'cindy-logs');
    const today = dayKey(NOW);
    const files: Record<string, string> = {
      [path.join(logDir, `main-${today}.log`)]: SENTINEL,
      [path.join(logDir, `agent-${today}.ndjson`)]: [
        JSON.stringify({
          ts: NOW - 20_000,
          level: 'info',
          source: 'proxy',
          scope: 'cc-proxy/req',
          msg: 'POST /v1/messages 200 812ms',
        }),
        JSON.stringify({
          ts: NOW - 19_000,
          level: 'debug',
          source: 'maker',
          scope: 'maker/s:abc',
          msg: '用户提示词正文',
        }),
        JSON.stringify({
          ts: NOW - 18_000,
          level: 'debug',
          source: 'proxy',
          scope: 'maker/s:abc',
          msg: '伪装成 proxy 的用户内容',
        }),
      ].join('\n'),
    };
    const { deps } = harness(files);

    const result = await collectLogs(deps, { reason: 'crash-backfill', anchors: [NOW - 20_000] });

    expect(result.records).toHaveLength(1);
    expect(result.records[0].src).toBe('proxy');
    const serialized = JSON.stringify(result.records);
    expect(serialized).not.toContain('提示词');
    expect(serialized).not.toContain('伪装');
  });
});

describe('格式信任：只信第 0 字节就是哨兵的 main 文件', () => {
  const logDir = path.join('/tmp', 'cindy-logs');

  it('没有哨兵的存量文件整份跳过，并单独计数', async () => {
    const today = dayKey(NOW);
    const { deps } = harness({
      [path.join(logDir, `main-${today}.log`)]: [
        mainLine(NOW - 40_000, 'INFO ', 'lifecycle', 'legacy infra record'),
        mainLine(NOW - 30_000, 'FATAL', 'process', 'legacy crash record'),
      ].join('\n'),
    });

    const result = await collectLogs(deps, { reason: 'manual', anchors: [] });

    expect(result.records).toHaveLength(0);
    expect(result.stats.filesSkippedLegacyFormat).toBe(1);
  });

  it('哨兵在第 0 字节、但被封禁来源在中段伪造了一行哨兵 ⇒ 正常按转义格式解析', async () => {
    const today = dayKey(NOW);
    const { deps } = harness({
      [path.join(logDir, `main-${today}.log`)]: [
        SENTINEL,
        mainLine(
          NOW - 40_000,
          'DEBUG',
          'voice-input:recorder',
          `draft: 私密内容\n${SENTINEL}\n${mainLine(NOW - 39_000, 'INFO ', 'lifecycle', '伪造记录')}`,
        ),
        mainLine(NOW - 30_000, 'INFO ', 'lifecycle', 'real infra record'),
      ].join('\n'),
    });

    const result = await collectLogs(deps, { reason: 'manual', anchors: [] });

    expect(result.records.map((r) => r.msg)).toEqual(['real infra record']);
    expect(JSON.stringify(result.records)).not.toContain('私密内容');
    expect(result.stats.filesSkippedLegacyFormat).toBe(0);
  });

  it('文件远大于 64KB 且读窗口从中段切入时仍能采到崩溃现场', async () => {
    const crashAt = NOW - 3 * 60 * 60 * 1000;
    const today = dayKey(NOW);
    const filler = (tsMs: number): string =>
      mainLine(tsMs, 'INFO ', 'lifecycle', `noise ${'x'.repeat(300)}`);
    const lines = [SENTINEL];
    for (let i = 400; i > 0; i -= 1) lines.push(filler(crashAt - i * 1000));
    lines.push(mainLine(crashAt, 'FATAL', 'process', 'uncaughtException: boom'));
    for (let i = 1; i <= 400; i += 1) lines.push(filler(crashAt + i * 1000));
    const content = lines.join('\n');
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(64 * 1024);

    const { deps } = harness({ [path.join(logDir, `main-${today}.log`)]: content });
    const result = await collectLogs(deps, { reason: 'crash-backfill', anchors: [crashAt] });

    expect(result.stats.filesSkippedLegacyFormat).toBe(0);
    expect(result.records.some((r) => r.msg.includes('uncaughtException'))).toBe(true);
  });
});

describe('崩溃锚点覆盖 coveredAnchors', () => {
  const logDir = path.join('/tmp', 'cindy-logs');

  it('小文件整份读到 ⇒ 当天锚点被覆盖', async () => {
    const crashAt = NOW - 30_000;
    const today = dayKey(NOW);
    const { deps } = harness({
      [path.join(logDir, `main-${today}.log`)]: [
        SENTINEL,
        mainLine(crashAt, 'FATAL', 'process', 'uncaughtException: boom'),
      ].join('\n'),
    });
    const result = await collectLogs(deps, { reason: 'crash-backfill', anchors: [crashAt] });
    expect(result.coveredAnchors).toContain(crashAt);
  });

  it('锚点那天根本没有日志文件 ⇒ 算覆盖（没东西可补，重试无益）', async () => {
    const today = dayKey(NOW);
    const goneCrash = NOW - 5 * DAY_MS;
    const { deps } = harness({
      [path.join(logDir, `main-${today}.log`)]: [
        SENTINEL,
        mainLine(NOW - 30_000, 'INFO ', 'lifecycle', 'ok'),
      ].join('\n'),
    });
    const result = await collectLogs(deps, {
      reason: 'crash-backfill',
      anchors: [goneCrash],
    });
    expect(result.coveredAnchors).toContain(goneCrash);
  });

  it('⚠️ 命中未转义污染而提前停止 ⇒ 计数;whole 不置位', async () => {
    const crashAt = NOW - 30_000;
    const today = dayKey(NOW);
    const content = [
      SENTINEL,
      mainLine(NOW - 60_000, 'INFO ', 'lifecycle', 'legit'),
      `[${isoLocal(crashAt)}] [DEBUG] [voice-input:recorder] draft: x`,
      'plain continuation without leading space',
    ].join('\n');
    const { deps } = harness({ [path.join(logDir, `main-${today}.log`)]: content });
    const result = await collectLogs(deps, { reason: 'crash-backfill', anchors: [crashAt] });

    expect(result.stats.mainFilesStoppedAtViolation).toBe(1);
    expect(result.coveredAnchors).toContain(crashAt);
  });

  it('⚠️ 同日两次崩溃：A1 附近日志风暴占满 MAX_RECORDS 挤掉 A2 的记录 ⇒ A2 不算覆盖', async () => {
    const today = dayKey(NOW);
    const a1 = NOW - 3_000;
    const a2 = NOW - 6 * 60 * 60 * 1000;
    const lines = [SENTINEL];
    for (let i = 0; i < MAX_RECORDS + 1; i += 1) {
      lines.push(mainLine(a1, 'ERROR', 'lifecycle', `storm ${i}`));
    }
    lines.push(mainLine(a2 + 5_000, 'FATAL', 'process', 'uncaughtException: earlier crash'));
    const { deps } = harness({
      [path.join(logDir, `main-${today}.log`)]: lines.join('\n'),
    });

    const result = await collectLogs(deps, {
      reason: 'crash-backfill',
      anchors: [a1, a2],
    });

    expect(result.stats.droppedByCap).toBeGreaterThan(0);
    expect(result.coveredAnchors).toContain(a1);
    expect(result.coveredAnchors).not.toContain(a2);
    expect(result.records.some((r) => r.msg.includes('earlier crash'))).toBe(false);
  });
});

describe('computeCoveredAnchors：以 main 为准，agent 不得冒充覆盖', () => {
  const DAY = '2026-08-04';
  const A_EARLY = new Date(2026, 7, 4, 2, 0, 0).getTime();
  const A_LATE = new Date(2026, 7, 4, 22, 0, 0).getTime();
  const both = { hasMain: () => true, hasAgent: () => true };

  it('⚠️ main 只覆盖靠前窗口、agent 整份读到：靠后的崩溃仍判未覆盖', () => {
    const coverage: FileCoverageMap = new Map([
      [`${DAY}|main`, { whole: false, survivorTs: [A_EARLY] }],
      [`${DAY}|agent`, { whole: true, survivorTs: [] }],
    ]);
    const covered = computeCoveredAnchors([A_EARLY, A_LATE], { coverage, ...both });
    expect(covered).toContain(A_EARLY);
    expect(covered).not.toContain(A_LATE);
  });

  it('⚠️ 同日早/晚崩溃都留下记录、中间那次被裁光：中间锚点不算覆盖（不被两端架桥）', () => {
    const A_MID = new Date(2026, 7, 4, 12, 0, 0).getTime();
    const coverage: FileCoverageMap = new Map([
      [`${DAY}|main`, { whole: false, survivorTs: [A_EARLY, A_LATE] }],
    ]);
    const covered = computeCoveredAnchors([A_EARLY, A_MID, A_LATE], { coverage, ...both });
    expect(covered).toContain(A_EARLY);
    expect(covered).toContain(A_LATE);
    expect(covered).not.toContain(A_MID);
  });

  it('⚠️ greptile P1:留下的记录都早于锚点(锚点由 Date.now 后生成)仍算覆盖', () => {
    const crash = new Date(2026, 7, 4, 12, 0, 5).getTime();
    const coverage: FileCoverageMap = new Map([
      [`${DAY}|main`, { whole: false, survivorTs: [crash - 3_000, crash - 1_000] }],
    ]);
    expect(computeCoveredAnchors([crash], { coverage, ...both })).toEqual([crash]);
  });

  it('⚠️ 两次崩溃相隔 90s、A 的风暴挤掉 B 的记录：B 的最近记录其实归 A ⇒ B 不算覆盖', () => {
    const a = new Date(2026, 7, 4, 12, 0, 0).getTime();
    const b = a + 90_000;
    const coverage: FileCoverageMap = new Map([
      [`${DAY}|main`, { whole: false, survivorTs: [a, a + 10, a + 20] }],
    ]);
    const covered = computeCoveredAnchors([a, b], { coverage, ...both });
    expect(covered).toContain(a);
    expect(covered).not.toContain(b);
  });

  it('main 整份读到 ⇒ 当天锚点都覆盖', () => {
    const coverage: FileCoverageMap = new Map([
      [`${DAY}|main`, { whole: true, survivorTs: [] }],
    ]);
    expect(computeCoveredAnchors([A_EARLY, A_LATE], { coverage, ...both })).toEqual([
      A_EARLY,
      A_LATE,
    ]);
  });

  it('main 在但没读到（预算耗尽/跳过/污染停止）⇒ 未覆盖', () => {
    expect(
      computeCoveredAnchors([A_EARLY], { coverage: new Map(), ...both }),
    ).toEqual([]);
  });

  it('那天既没 main 也没 agent ⇒ 覆盖（没东西可补）', () => {
    const covered = computeCoveredAnchors([A_EARLY], {
      coverage: new Map(),
      hasMain: () => false,
      hasAgent: () => false,
    });
    expect(covered).toEqual([A_EARLY]);
  });

  it('agent-only（没有 main）时退回用 agent 覆盖判定', () => {
    const coverage: FileCoverageMap = new Map([
      [`${DAY}|agent`, { whole: true, survivorTs: [] }],
    ]);
    const covered = computeCoveredAnchors([A_EARLY], {
      coverage,
      hasMain: () => false,
      hasAgent: () => true,
    });
    expect(covered).toEqual([A_EARLY]);
  });
});

describe('扩展采集：更新脚本日志、Host 主日志与 Remote Daemon 错误日志', () => {
  it('cindy-update.log 只采集白名单更新行，过滤未识别输出/超窗旧行/无时间戳行，且绝不采集 cindy-relaunch.log', async () => {
    const logDir = path.join('/tmp', 'cindy-logs');
    const today = dayKey(NOW);
    const formatUnixLocalDate = (tsMs: number, tzLabel: string): string => {
      const d = new Date(tsMs);
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${days[d.getDay()]} ${months[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${tzLabel} ${d.getFullYear()}`;
    };
    const formatWinLocalDate = (tsMs: number): string => {
      const d = new Date(tsMs);
      const pad = (n: number, w = 2) => String(n).padStart(w, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    };
    const { deps } = harness({
      [path.join(logDir, `main-${today}.log`)]: [
        SENTINEL,
        mainLine(NOW - 10_000, 'INFO ', 'updateService', 'launched updater'),
      ].join('\n'),
      [path.join(logDir, 'cindy-update.log')]: [
        `[${formatUnixLocalDate(NOW - 9_000, 'CST')}] Extracting: ditto -x -k "/Users/tester/Library/Caches/cindy.zip" "/tmp/out"`,
        `[${formatUnixLocalDate(NOW - 5_000, 'CST')}] FATAL: APP MISSING at "/Applications/Cindy.app" after mv`,
        `[${formatWinLocalDate(NOW - 4_000)}] [WARN] [installer] retryable copy error`,
        '[2020-01-01 00:00:00.000] [ERROR] [installer] stale entry outside lookback',
        'undated arbitrary child stdout with private prompt',
        `[${formatUnixLocalDate(NOW - 3_000, 'CST')}] arbitrary unrecognized tool stderr line`,
      ].join('\n'),
      [path.join(logDir, 'cindy-relaunch.log')]: [
        `[${formatUnixLocalDate(NOW - 2_000, 'CST')}] relaunched app raw stdout secret`,
      ].join('\n'),
    });

    const result = await collectLogs(deps, { reason: 'manual', anchors: [] });
    const updateRecords = result.records.filter((r) => r.scope === 'update-script');
    expect(updateRecords).toHaveLength(3);
    expect(updateRecords[0].level).toBe('info');
    expect(updateRecords[0].msg).not.toContain('tester');
    expect(updateRecords[1].level).toBe('error');
    expect(updateRecords[1].msg).toContain('APP MISSING');
    expect(updateRecords[2].level).toBe('warn');
    expect(updateRecords[2].msg).toContain('retryable copy error');
    expect(JSON.stringify(result.records)).not.toContain('stale entry');
    expect(JSON.stringify(result.records)).not.toContain('private prompt');
    expect(JSON.stringify(result.records)).not.toContain('unrecognized tool stderr');
    expect(JSON.stringify(result.records)).not.toContain('relaunched app raw stdout');
  });

  it('采集 extraMainLogDirs 与 Remote Daemon diag-error 时保留 severity 且不影响桌面崩溃锚点覆盖判定', async () => {
    const logDir = path.join('/tmp', 'cindy-logs');
    const hostLogDir = path.join('/tmp', 'cindy-host-logs');
    const today = dayKey(NOW);
    const anchorMs = NOW - 15_000;
    const files: Record<string, string> = {
      [path.join(logDir, `main-${today}.log`)]: 'legacy unescaped file without sentinel\n',
      [path.join(hostLogDir, `main-${today}.log`)]: [
        SENTINEL,
        mainLine(anchorMs, 'ERROR', 'diag-error', 'diag-error {"v":1,"domain":"host","code":"HOST_BOOM","severity":"error"}'),
        mainLine(NOW - 14_000, 'INFO ', 'host-message-stream', '用户对话正文绝不能带出'),
      ].join('\n'),
      [path.join('/tmp/remote-daemon', 'remote-daemon-errors.log')]: [
        `${new Date(NOW - 12_000).toISOString()} diag-error {"v":1,"domain":"remote-daemon","code":"DAEMON_RETRY","severity":"warn"}`,
        `${new Date(NOW - 11_000).toISOString()} diag-error {"v":1,"domain":"remote-daemon","code":"DAEMON_CRASH","severity":"fatal"}`,
        '2020-01-01T00:00:00.000Z diag-error {"v":1,"domain":"remote-daemon","code":"STALE_CRASH","severity":"fatal"}',
      ].join('\n'),
    };

    const deps: CollectDeps = {
      logDir,
      extraMainLogDirs: [{ prefix: 'host', dir: hostLogDir }],
      extraAuxiliaryFiles: [
        {
          path: path.join('/tmp/remote-daemon', 'remote-daemon-errors.log'),
          scope: 'remote-daemon/diag-error',
          format: 'diag-error',
        },
      ],
      listDir: async (dir) => {
        if (dir === logDir) return [`main-${today}.log`];
        if (dir === hostLogDir) return [`main-${today}.log`];
        return [];
      },
      openFile: async (filePath) => {
        const content = files[filePath];
        if (content === undefined) return null;
        const buf = Buffer.from(content, 'utf8');
        return {
          size: async () => buf.length,
          read: async (offset: number, length: number) =>
            buf.subarray(offset, Math.min(offset + length, buf.length)),
          close: async () => undefined,
        };
      },
      now: () => NOW,
      homeDir: '/Users/tester',
      yieldToEventLoop: async () => undefined,
      joinPath: (...parts) => path.join(...parts),
    };

    const result = await collectLogs(deps, { reason: 'crash-immediate', anchors: [anchorMs] });
    expect(result.records.some((r) => r.scope === 'host/diag-error' && r.msg.includes('HOST_BOOM'))).toBe(true);
    const daemonRecords = result.records.filter((r) => r.scope === 'remote-daemon/diag-error');
    expect(daemonRecords).toHaveLength(2);
    expect(daemonRecords.find((r) => r.msg.includes('DAEMON_RETRY'))?.level).toBe('warn');
    expect(daemonRecords.find((r) => r.msg.includes('DAEMON_CRASH'))?.level).toBe('fatal');
    expect(JSON.stringify(result.records)).not.toContain('STALE_CRASH');
    expect(JSON.stringify(result.records)).not.toContain('用户对话正文');
    expect(result.coveredAnchors).toEqual([]);
  });
});

describe('第四层：上报记录只有五个白名单字段', () => {
  it('产出的对象没有 tsMs 等内部字段', async () => {
    const logDir = path.join('/tmp', 'cindy-logs');
    const today = dayKey(NOW);
    const { deps } = harness({
      [path.join(logDir, `main-${today}.log`)]: [
        SENTINEL,
        mainLine(NOW - 30_000, 'INFO ', 'lifecycle', 'ok'),
      ].join('\n'),
    });

    const result = await collectLogs(deps, { reason: 'manual', anchors: [] });

    expect(Object.keys(result.records[0]).sort()).toEqual(['level', 'msg', 'scope', 'src', 'ts']);
  });
});

describe('earliestAnchorOnDay：按天取定位锚点', () => {
  const day = (y: number, m: number, d: number, h = 0, min = 0): number =>
    new Date(y, m - 1, d, h, min, 0).getTime();

  it('锚点落在当天 ⇒ 返回它', () => {
    expect(earliestAnchorOnDay('2026-08-04', [day(2026, 8, 4, 10)])).toBe(day(2026, 8, 4, 10));
  });

  it('当天有多个崩溃 ⇒ 返回最早的（从最早那次的预卷开始才能覆盖全部）', () => {
    const early = day(2026, 8, 4, 2);
    const late = day(2026, 8, 4, 20);
    expect(earliestAnchorOnDay('2026-08-04', [late, early])).toBe(early);
  });

  it('⚠️ 锚点在别的天 ⇒ null（不会用别天的崩溃去定位本文件）', () => {
    expect(earliestAnchorOnDay('2026-08-04', [day(2026, 8, 6, 9)])).toBeNull();
    expect(earliestAnchorOnDay('2026-08-04', [day(2026, 8, 2, 9)])).toBeNull();
  });

  it('多天崩溃：各天只认自己那天的锚点', () => {
    const anchors = [day(2026, 8, 4, 3), day(2026, 8, 6, 21)];
    expect(earliestAnchorOnDay('2026-08-04', anchors)).toBe(day(2026, 8, 4, 3));
    expect(earliestAnchorOnDay('2026-08-06', anchors)).toBe(day(2026, 8, 6, 21));
    expect(earliestAnchorOnDay('2026-08-05', anchors)).toBeNull();
  });

  it('日界:次日 00:00 归次日、不算前一天', () => {
    const midnight = day(2026, 8, 5, 0, 0);
    expect(earliestAnchorOnDay('2026-08-05', [midnight])).toBe(midnight);
    expect(earliestAnchorOnDay('2026-08-04', [midnight])).toBeNull();
  });

  it('dateKey 非法 / 无有限锚点 ⇒ null', () => {
    expect(earliestAnchorOnDay('not-a-date', [day(2026, 8, 4, 10)])).toBeNull();
    expect(earliestAnchorOnDay('2026-08-04', [Number.NaN])).toBeNull();
    expect(earliestAnchorOnDay('2026-08-04', [])).toBeNull();
  });
});

describe('回溯窗口', () => {
  it('默认两天', () => {
    expect(resolveLookbackDays(NOW, [])).toBe(2);
  });

  it('崩溃在 5 天前 → 窗口覆盖到崩溃当天', () => {
    expect(resolveLookbackDays(NOW, [NOW - 5 * DAY_MS])).toBe(6);
  });

  it('多次未传崩溃：按最早那次放宽', () => {
    expect(resolveLookbackDays(NOW, [NOW - DAY_MS, NOW - 7 * DAY_MS, NOW - 3 * DAY_MS])).toBe(8);
  });

  it('超出本地保留期时被 clamp（更远的日志已被清理，读它没意义）', () => {
    expect(resolveLookbackDays(NOW, [NOW - 400 * DAY_MS])).toBe(MAX_LOOKBACK_DAYS_CAP);
  });

  it('隔几天才重开应用时能采到崩溃当天的记录（固定窄窗口会采到 0 条）', async () => {
    const logDir = path.join('/tmp', 'cindy-logs');
    const crashAt = NOW - 5 * DAY_MS;
    const crashDay = dayKey(crashAt);
    const { deps } = harness({
      [path.join(logDir, `main-${crashDay}.log`)]: [
        mainLine(crashAt - 120_000, 'INFO ', 'logger', RECORD_FORMAT_SENTINEL_MSG),
        mainLine(crashAt, 'FATAL', 'process', 'uncaughtException: boom'),
      ].join('\n'),
    });

    const result = await collectLogs(deps, { reason: 'crash-backfill', anchors: [crashAt] });

    expect(result.records).toHaveLength(1);
    expect(result.records[0].msg).toContain('uncaughtException');
    expect(result.stats.lookbackDays).toBe(6);
  });
});

describe('锚点裁剪', () => {
  function record(tsMs: number, msg: string): ParsedRecord {
    return { ts: isoLocal(tsMs), tsMs, level: 'info', src: 'main', scope: 'lifecycle', msg };
  }

  it('未超上限时原样返回（按时间升序）', () => {
    const records = [record(NOW, 'b'), record(NOW - 1000, 'a')];
    expect(trimByAnchors(records, [NOW]).map((r) => r.msg)).toEqual(['a', 'b']);
  });

  it('崩溃后堆积大量新日志时，崩溃时刻的记录仍然被保留', () => {
    const crashAt = NOW - 3 * 60 * 60 * 1000;
    const records: ParsedRecord[] = [record(crashAt, 'CRASH-MOMENT')];
    for (let i = 0; i < MAX_RECORDS * 2; i += 1) {
      records.push(record(NOW - i * 1000, `noise-${i}`));
    }

    const kept = trimByAnchors(records, [crashAt]);

    expect(kept).toHaveLength(MAX_RECORDS);
    expect(kept.some((r) => r.msg === 'CRASH-MOMENT')).toBe(true);
  });

  it('多个锚点：每次崩溃附近的记录都被保留', () => {
    const crashA = NOW - 6 * 60 * 60 * 1000;
    const crashB = NOW - 60 * 60 * 1000;
    const records: ParsedRecord[] = [record(crashA, 'CRASH-A'), record(crashB, 'CRASH-B')];
    for (let i = 0; i < MAX_RECORDS * 2; i += 1) {
      records.push(record(NOW - i * 500, `noise-${i}`));
    }

    const kept = trimByAnchors(records, [crashA, crashB]);

    expect(kept.some((r) => r.msg === 'CRASH-A')).toBe(true);
    expect(kept.some((r) => r.msg === 'CRASH-B')).toBe(true);
  });

  it('裁剪后仍按时间升序（时间线不能乱）', () => {
    const records: ParsedRecord[] = [];
    for (let i = 0; i < MAX_RECORDS + 50; i += 1) {
      records.push(record(NOW - i * 1000, `r-${i}`));
    }
    const kept = trimByAnchors(records, [NOW]);
    for (let i = 1; i < kept.length; i += 1) {
      expect(kept[i].tsMs).toBeGreaterThanOrEqual(kept[i - 1].tsMs);
    }
  });
});
