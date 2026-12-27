import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  buildRegexpDiagnosticsPayload,
  extractRegexpNodesFromHeapSnapshot,
  groupRegexpObjects,
  parseHeapSnapshotStream,
  readMainRegexpDiagnosticsFlag,
  regexpGroupHash,
  runRegexpDiagnosticsSample,
  stableHash,
  summarizeRegexpSource,
} from '../regexp-diagnostics';

function minimalSnapshot(sources: readonly string[], sizes: readonly number[]) {
  const nodeFields = ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id', 'detachedness'];
  const nodeTypes = [
    ['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native', 'synthetic', 'concatenated string', 'sliced string', 'symbol', 'bigint', 'object shape'],
    'string', 'number', 'number', 'number', 'number', 'number',
  ];
  const nodes: number[] = [3, 0, 1, 24, 0, 0, 0];
  sources.forEach((_, index) => {
    nodes.push(6, index + 1, 100 + index, sizes[index]!, 0, 0, 0);
  });
  return {
    snapshot: { meta: { node_fields: nodeFields, node_types: nodeTypes } },
    nodes,
    strings: ['Object', ...sources],
  };
}

describe('regexp diagnostics privacy and limits', () => {
  it('defaults the hidden flag to off and only enables it for true', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'regexp-diagnostics-'));
    try {
      expect(readMainRegexpDiagnosticsFlag(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, 'log-config.json'), JSON.stringify({ mainHeapSampling: true }));
      expect(readMainRegexpDiagnosticsFlag(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, 'log-config.json'), JSON.stringify({ mainRegexpDiagnostics: false }));
      expect(readMainRegexpDiagnosticsFlag(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, 'log-config.json'), JSON.stringify({ mainRegexpDiagnostics: true }));
      expect(readMainRegexpDiagnosticsFlag(dir)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hashes source plus flags, escapes and truncates summaries, sorts and keeps the top N groups', () => {
    const secret = `secret-pattern-${'x'.repeat(120)}`;
    const samples = [
      { source: secret, flags: 'gi', selfSize: 56 },
      { source: secret, flags: 'gi', selfSize: 56 },
      { source: secret, flags: 'g', selfSize: 56 },
      { source: 'a\nb\tc\\d', flags: '', selfSize: 40 },
      { source: 'a\nb\tc\\d', flags: '', selfSize: 40 },
      { source: 'a\nb\tc\\d', flags: '', selfSize: 40 },
    ];
    expect(regexpGroupHash(secret, 'gi')).toBe(regexpGroupHash(secret, 'gi'));
    expect(regexpGroupHash(secret, 'gi')).not.toBe(regexpGroupHash(secret, 'g'));
    expect(regexpGroupHash(secret, 'gi')).toHaveLength(16);
    expect(stableHash('abc')).toMatch(/^[0-9a-f]{16}$/);
    expect(summarizeRegexpSource('a\nb\tc\\d')).toBe('*\\n*\\t*\\\\…');
    expect(summarizeRegexpSource('line1\nline2', 5)).toBe('*****…');

    const report = groupRegexpObjects(samples, { maxGroups: 2, maxSummaryChars: 16 });
    expect(report.totalObjects).toBe(6);
    expect(report.totalGroups).toBe(3);
    expect(report.groupsTruncated).toBe(true);
    expect(report.groups).toHaveLength(2);
    expect(report.groups[0]).toMatchObject({ flags: '', count: 3, summary: '*\\n*\\t*\\\\…', totalBytes: 120 });
    expect(report.groups[1]).toMatchObject({ flags: 'gi', count: 2, totalBytes: 112 });
    expect(report.groups[1]!.summary.endsWith('…')).toBe(true);
    expect(report.groups[1]!.summary).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain('\n');
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it('masks single-character path components and separated digits', () => {
    for (const source of [new RegExp('^/a/b/c$').source, '^1-2-3-4$']) {
      expect(summarizeRegexpSource(source, 64)).not.toMatch(/[abc1-4]/);
    }
  });

  it('never emits the full source and redacts literal runs and paths in summaries', () => {
    const cases = ['privateCustomer42', '/Users/alice/secret.txt', 'C:\\Users\\alice\\secret.txt', '用户私密文本', 'ab', 'a'];
    for (const source of cases) {
      const summary = summarizeRegexpSource(source);
      expect(summary.endsWith('…')).toBe(true);
      expect(summary).not.toContain(source);
      for (const fragment of ['privateCustomer', 'Users', 'alice', 'secret', '用户', '私密']) {
        if (source.includes(fragment)) expect(summary).not.toContain(fragment);
      }
    }
    const report = groupRegexpObjects(cases.map(source => ({ source, flags: 'g', selfSize: 56 })), {
      maxGroups: 10, maxSummaryChars: 64,
    });
    const payload = buildRegexpDiagnosticsPayload(report, {}, {
      maxGroups: 10, maxSummaryChars: 64, maxOutputBytes: 4096,
    });
    const serialized = JSON.stringify(payload);
    for (const secret of ['privateCustomer42', 'privateCustomer', '/Users/alice', 'alice', 'secret.txt', '用户', '私密']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('handles an empty or malformed heap snapshot without inventing entries', () => {
    expect(extractRegexpNodesFromHeapSnapshot(null)).toEqual([]);
    expect(extractRegexpNodesFromHeapSnapshot({})).toEqual([]);
    expect(extractRegexpNodesFromHeapSnapshot({ snapshot: { meta: { node_fields: ['type'] } }, nodes: [], strings: [] })).toEqual([]);
    const snapshot = minimalSnapshot(['alpha', 'beta\nline'], [56, 64]);
    expect(extractRegexpNodesFromHeapSnapshot(snapshot)).toEqual([
      { source: 'alpha', selfSize: 56 },
      { source: 'beta\nline', selfSize: 64 },
    ]);
    const report = groupRegexpObjects([], { maxGroups: 5, maxSummaryChars: 16 });
    expect(report).toMatchObject({ groups: [], totalObjects: 0, totalBytes: 0, totalGroups: 0, groupsTruncated: false });
  });

  it('streams the snapshot in chunks and stops without returning partial results', async () => {
    const snapshot = minimalSnapshot(['one', 'two\nthree', 'four'], [56, 56, 72]);
    const json = JSON.stringify(snapshot);
    const chunks = json.match(/.{1,7}/gs) ?? [];
    const parsed = await parseHeapSnapshotStream(Readable.from(chunks));
    expect(parsed).toEqual([
      { source: 'one', selfSize: 56 },
      { source: 'two\nthree', selfSize: 56 },
      { source: 'four', selfSize: 72 },
    ]);
    let seen = 0;
    const stopped = await parseHeapSnapshotStream(Readable.from(chunks), () => ++seen > 1);
    expect(stopped).toBeNull();
  });

  it('caps groups, summaries and total serialized output size', () => {
    const secret = `private-pattern-${'z'.repeat(200)}`;
    const report = groupRegexpObjects([
      { source: secret, flags: 'gi', selfSize: 56 },
      { source: secret, flags: 'gi', selfSize: 56 },
      { source: 'short', flags: 'g', selfSize: 56 },
    ], { maxGroups: 5, maxSummaryChars: 12 });
    const payload = buildRegexpDiagnosticsPayload(report, {
      codeSpaceUsedBytes: 100,
      codeSpaceCommittedBytes: 200,
      heapUsedBytes: 300,
      heapTotalBytes: 400,
      heapSizeLimitBytes: 500,
      mcpBridgeSessions: 9,
    }, { maxGroups: 5, maxSummaryChars: 12, maxOutputBytes: 320 });
    const serialized = JSON.stringify(payload);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(320);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('private-pattern');
    expect(payload.regexpGroupsTruncated).toBe(true);
    expect(payload).not.toHaveProperty('regexpGroupsTruncated', false);
    expect(Array.isArray(payload.regexpGroups)).toBe(true);
  });

  it('samples the current heap through the inspector and snapshot without logging raw sources or paths', async () => {
    const secret = `regexp-private-${'k'.repeat(80)}`;
    const shortSecret = 'privateCustomer42';
    const pathSecret = '/Users/alice/secret.txt';
    const segmented = new RegExp('^/a/b/c/1-2-3-4$', 'gu');
    const held = [
      ...Array.from({ length: 200 }, () => new RegExp(segmented)),
      new RegExp(secret, 'gi'),
      /sample\nline/g,
      ...Array.from({ length: 200 }, () => new RegExp(shortSecret, 'g')),
      ...Array.from({ length: 200 }, () => new RegExp(pathSecret, 'gu')),
    ];
    expect(held).toHaveLength(602);
    const log = { info: vi.fn(), warn: vi.fn() };
    await runRegexpDiagnosticsSample({
      intervalMs: 60_000,
      log,
      limits: { maxGroups: 100, maxSummaryChars: 64, maxOutputBytes: 200_000 },
      countBridgeMcpSessions: () => 3,
    });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledOnce();
    const [, payload] = log.info.mock.calls[0]!;
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(shortSecret);
    expect(serialized).not.toContain('privateCustomer');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('secret.txt');
    expect(payload).toMatchObject({ mcpBridgeSessions: 3 });
    expect(Number(payload.regexpTotalObjects)).toBeGreaterThan(0);
    expect(Number(payload.regexpTotalBytes)).toBeGreaterThan(0);
    expect(Array.isArray(payload.regexpGroups)).toBe(true);
    const groups = payload.regexpGroups as Array<Record<string, unknown>>;
    const sampled = groups.find(group => group.hash === regexpGroupHash(segmented.source, segmented.flags).slice(0, 12));
    expect(sampled?.summary).toEqual(expect.stringContaining('…'));
    expect(sampled?.summary).not.toMatch(/[abc1-4]/);
    expect(groups.some(group => typeof group.flags === 'string')).toBe(true);
    expect(groups.find(group => group.hash === regexpGroupHash(shortSecret, 'g').slice(0, 12))).toBeDefined();
    expect(groups.find(group => group.hash === regexpGroupHash(new RegExp(pathSecret, 'gu').source, 'gu').slice(0, 12))).toBeDefined();
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(200_000);
  }, 30_000);

  it('logs only warnings and omits fields when collection fails, and never logs raw sources', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    await runRegexpDiagnosticsSample({
      intervalMs: 60_000,
      log,
      collectInspector: async () => { throw new Error('inspector unavailable'); },
      readHeapSnapshot: () => { throw new Error('snapshot unavailable'); },
    });
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(2);

    log.info.mockClear();
    log.warn.mockClear();
    const secret = `secret-${'q'.repeat(160)}`;
    const shortSecret = 'privateCustomer42';
    const pathSecret = '/Users/alice/secret.txt';
    const snapshot = minimalSnapshot([secret, secret, shortSecret, shortSecret, pathSecret], [56, 56, 56, 56, 56]);
    await runRegexpDiagnosticsSample({
      intervalMs: 60_000,
      log,
      limits: { maxGroups: 5, maxSummaryChars: 12, maxOutputBytes: 2_000 },
      collectInspector: async () => { throw new Error('inspector unavailable'); },
      readHeapSnapshot: () => Readable.from([JSON.stringify(snapshot)]),
      readCodeSpace: () => ({ usedBytes: 111, committedBytes: 222 }),
      readHeapStatistics: () => ({ used_heap_size: 333, total_heap_size: 444, heap_size_limit: 555 }),
      countBridgeMcpSessions: () => 7,
    });
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledOnce();
    const [message, payload] = log.info.mock.calls[0]!;
    expect(message).toBe('regexp diagnostics');
    expect(payload).toMatchObject({
      codeSpaceUsedBytes: 111,
      codeSpaceCommittedBytes: 222,
      heapUsedBytes: 333,
      heapTotalBytes: 444,
      heapSizeLimitBytes: 555,
      mcpBridgeSessions: 7,
      regexpTotalObjects: 5,
      regexpTotalBytes: 280,
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('private-pattern');
    expect(serialized).not.toContain(shortSecret);
    expect(serialized).not.toContain('privateCustomer');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('secret.txt');
  });
});
