import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { createExecServerShortcut, EXEC_SERVER_NOT_FOUND_CODE } from '../host/execServerShortcut';
import { createExecServerStartupBatch } from '../host/execServerStartupBatch';
import { LEGACY_WORKSPACE_SEGMENTS, namedWorkspaceSegments } from '../workspaceNames';

const base = path.resolve('batch-fixture');
const uri = (dir: string, marker = '.codex-plugin') => pathToFileURL(path.join(dir, marker, 'plugin.json')).href;
const query = (id: string | number, target = uri(base), extra = {}) => JSON.stringify({ id, method: 'fs/getMetadata', params: { path: target, ...extra } });
function fixture(shortcut: (data: string) => string | null = () => null, extra?: { initialActive?: boolean; onProgress?: () => void }) {
  const forwarded: string[] = [];
  const answered: string[] = [];
  const batch = createExecServerStartupBatch({
    shortcut,
    forward: data => forwarded.push(data),
    answer: data => answered.push(data),
    ...extra,
  });
  const reply = (target: string, value: object) => {
    const request = [...forwarded]
      .reverse()
      .map(data => JSON.parse(data))
      .find(rpc => typeof rpc.id === 'string' && rpc.id.startsWith('cindy-startup-') && rpc.params.path === target);
    expect(request).toBeDefined();
    return batch.response(JSON.stringify({ id: request.id, ...value }));
  };
  return { batch, forwarded, answered, reply };
}

describe('native startup manifest batching', () => {
  it('leaves malformed and unrelated messages to the original transport', () => {
    for (const data of ['null', '{', JSON.stringify({ id: 1, method: 5 }), query(1, 'file://bad-host/path')]) {
      const f = fixture();
      expect(f.batch.request(data)).toBe(false);
      expect(f.forwarded).toEqual([]);
      expect(f.answered).toEqual([]);
    }
  });
  it('pipelines all candidates before receiving a reply and matches out-of-order absence to original ids', () => {
    const f = fixture();
    expect(f.batch.request(query(1))).toBe(true);
    expect(f.forwarded.length).toBeGreaterThan(3);
    expect(f.forwarded.length).toBeLessThanOrEqual(192);
    expect(f.answered).toEqual([]);
    const second = uri(base, '.claude-plugin');
    f.reply(second, { error: { code: -32004, message: 'missing' } });
    expect(f.batch.request(query('second', second))).toBe(true);
    expect(JSON.parse(f.answered[0])).toMatchObject({ id: 'second', error: { code: -32004 } });
    f.reply(uri(base), { error: { code: -32004, message: 'missing' } });
    expect(JSON.parse(f.answered[1])).toMatchObject({ id: 1, error: { code: -32004 } });
    expect(f.batch.response(JSON.stringify({ id: 'unrelated', result: {} }))).toBe(false);
  });

  it.each([
    { result: { isFile: true } },
    { error: { code: -32001, message: 'denied' } },
    { error: { code: -32601, message: 'unsupported' } },
  ])('answers held queries once for existing files and non-NotFound errors without caching: %j', value => {
    const f = fixture();
    const original = query('original');
    f.batch.request(original);
    f.reply(uri(base), value);
    expect(f.forwarded).not.toContain(original);
    expect(f.answered.map(data => JSON.parse(data))).toEqual([{ id: 'original', ...value }]);
    expect(f.batch.request(query('again'))).toBe(false);
  });

  it('consumes a large internal error reply and releases the original query', () => {
    const f = fixture();
    const original = query('original');
    expect(f.batch.request(original)).toBe(true);
    expect(f.reply(uri(base), { error: { code: -32001, message: 'x'.repeat(20 * 1024) } })).toBe(true);
    expect(f.forwarded).not.toContain(original);
    expect(JSON.parse(f.answered[0])).toMatchObject({ id: 'original', error: { code: -32001 } });
  });

  it('delivers an existing manifest after one slow round trip and re-queries after startup invalidation', async () => {
    vi.useFakeTimers();
    try {
      const forwarded: string[] = [];
      const answered: string[] = [];
      const batch = createExecServerStartupBatch({
        shortcut: () => null,
        forward: data => {
          forwarded.push(data);
          const rpc = JSON.parse(data);
          setTimeout(() => batch.response(JSON.stringify({ id: rpc.id, result: { isFile: true } })), 4400);
        },
        answer: data => answered.push(data),
      });
      batch.request(query('slow'));
      const count = forwarded.length;
      await vi.advanceTimersByTimeAsync(4400);
      expect(answered.map(data => JSON.parse(data))).toEqual([{ id: 'slow', result: { isFile: true } }]);
      expect(forwarded).toHaveLength(count);
      batch.finish();
      expect(batch.request(query('fresh'))).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('uses the original sandbox and never reuses a result under different permissions or for file content', () => {
    const f = fixture();
    const sandbox = { permissions: 'read-only' };
    f.batch.request(query(1, uri(base), { sandbox }));
    expect(f.forwarded.map(data => JSON.parse(data).params.sandbox)).toEqual(f.forwarded.map(() => sandbox));
    f.reply(uri(base), { error: { code: -32004 } });
    expect(f.batch.request(query(2, uri(base), { sandbox: { permissions: 'other' } }))).toBe(false);
    expect(f.batch.request(JSON.stringify({ id: 3, method: 'fs/readFile', params: { path: uri(base), sandbox } }))).toBe(false);
    expect(f.batch.request(query(4, uri(base), { sandbox }))).toBe(true);
  });

  it.each(['finish', 'fs/writeFile', 'process/start'])('discards negatives and releases held queries on %s, consuming late internal replies', reason => {
    const f = fixture();
    const held = query(1);
    f.batch.request(held);
    const second = uri(base, '.claude-plugin');
    f.reply(second, { error: { code: -32004 } });
    if (reason === 'finish') f.batch.finish();
    else expect(f.batch.request(JSON.stringify({ id: 2, method: reason, params: {} }))).toBe(false);
    expect(f.forwarded.at(-1)).toBe(held);
    expect(f.batch.request(query(3, second))).toBe(false);
    expect(f.reply(uri(base), { error: { code: -32004 } })).toBe(true);
    expect(f.answered).toEqual([]);
  });

  it('does not forward known-absent candidates, and bounds deep ancestry without guessing beyond it', () => {
    const deep = path.join(base, ...Array.from({ length: 80 }, () => 'level'));
    const f = fixture(data => JSON.parse(data).params.path.includes('.cursor-plugin') ? '{}' : null);
    f.batch.request(query(1, uri(deep)));
    expect(f.forwarded).toHaveLength(128);
    expect(f.batch.request(query(2, uri(path.parse(base).root)))).toBe(false);
    expect(f.batch.request(query(3, uri(path.join(base, 'unrelated'))))).toBe(false);
  });

  it('keeps batching active across fs/getMetadataBatch, pipelines multiple roots within budget, and re-arms fresh turn windows', () => {
    const onProgress = vi.fn();
    const projectSkill = path.join(base, 'project', '.agents', 'skills', 's1');
    const homeSkill = path.join(base, 'home', '.agents', 'skills', 'h1');
    const f = fixture(() => null, { initialActive: false, onProgress });
    expect(f.batch.request(query(1, uri(projectSkill)))).toBe(false);

    f.batch.beginWindow();
    expect(f.batch.request(JSON.stringify({ id: 2, method: 'fs/getMetadataBatch', params: { paths: [uri(projectSkill)], sandbox: null } }))).toBe(false);
    expect(f.batch.request(query(3, uri(projectSkill), { sandbox: null }))).toBe(true);
    const afterFirstRoot = f.forwarded.length;
    expect(f.batch.request(query(4, uri(homeSkill), { sandbox: null }))).toBe(true);
    expect(f.forwarded.length).toBeGreaterThan(afterFirstRoot);

    const staleRequest = f.forwarded.map(data => JSON.parse(data)).find(rpc => rpc.params.path === uri(projectSkill));
    expect(f.reply(uri(homeSkill), { error: { code: -32004, message: 'missing' } })).toBe(true);
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.answered[0])).toMatchObject({ id: 4, error: { code: -32004 } });

    f.batch.beginWindow();
    expect(f.batch.response(JSON.stringify({ id: staleRequest.id, error: { code: -32004, message: 'stale' } }))).toBe(true);
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(f.answered).toHaveLength(1);
    expect(f.batch.request(query(5, uri(homeSkill), { sandbox: null }))).toBe(true);
    expect(f.reply(uri(homeSkill), { result: { isFile: true } })).toBe(true);
    expect(JSON.parse(f.answered[1])).toMatchObject({ id: 5, result: { isFile: true } });
  });

  it('shortcuts fs/getMetadataBatch only when every path in the batch is unreachable on the task computer', () => {
    const mirrorRoot = path.join(base, 'mirror');
    const mappedRoot = path.join(mirrorRoot, 'workspace', 'p', 'mapped');
    const shortcut = createExecServerShortcut({ mirrorRoot, mappedRoot });
    const paddedA = pathToFileURL(path.join(mirrorRoot, 'workspace', 'p', '.git')).href;
    const paddedB = pathToFileURL(path.join(mirrorRoot, 'workspace', '.git')).href;
    const reachable = pathToFileURL(path.join(mappedRoot, '.git')).href;

    const allAbsent = shortcut(JSON.stringify({ id: 10, method: 'fs/getMetadataBatch', params: { paths: [paddedA, paddedB], sandbox: null } }));
    expect(JSON.parse(allAbsent!)).toEqual({
      id: 10,
      result: {
        results: [
          { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } },
          { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } },
        ],
      },
    });
    expect(shortcut(JSON.stringify({ id: 11, method: 'fs/getMetadataBatch', params: { paths: [paddedA, reachable], sandbox: null } }))).toBeNull();
    expect(shortcut(JSON.stringify({ id: 12, method: 'fs/getMetadataBatch', params: { paths: [], sandbox: null } }))).toBeNull();
  });

  it('keeps batching active across oversized read-only fs/getMetadataBatch payloads and finishes on oversized writes', () => {
    const f = fixture();
    const skillDir = path.join(base, 'repo', '.agents', 'skills', 's1');
    const primary = uri(skillDir, '.codex-plugin');
    const sibling = uri(skillDir, '.claude-plugin');
    const largePaths = Array.from({ length: 300 }, (_, i) => pathToFileURL(path.join(base, 'repo', `long-directory-segment-name-${i}`, '.git')).href);
    const largeBatch = JSON.stringify({ id: 1, method: 'fs/getMetadataBatch', params: { paths: largePaths, sandbox: null } });
    expect(largeBatch.length).toBeGreaterThan(16 * 1024);
    expect(f.batch.request(largeBatch)).toBe(false);

    expect(f.batch.request(query(2, primary))).toBe(true);
    expect(f.reply(sibling, { error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } })).toBe(true);
    expect(f.batch.request(query(3, sibling))).toBe(true);
    expect(JSON.parse(f.answered.at(-1)!)).toMatchObject({ id: 3, error: { code: EXEC_SERVER_NOT_FOUND_CODE } });

    const largeWrite = JSON.stringify({ id: 4, method: 'fs/writeFile', params: { path: primary, data: 'x'.repeat(20 * 1024) } });
    expect(f.batch.request(largeWrite)).toBe(false);
    expect(f.batch.request(query(5, sibling))).toBe(false);
  });

  it('normalizes percent-encoded manifest URIs to match canonical batch entries', () => {
    const f = fixture();
    const skillDir = path.join(base, 'repo', '.agents', 'skills', 'my skill');
    const canonical = uri(skillDir, '.codex-plugin');
    const nonCanonical = canonical.replace('plugin.json', '%70lugin.json');
    expect(nonCanonical).not.toBe(canonical);

    expect(f.batch.request(query(1, nonCanonical))).toBe(true);
    expect(f.reply(canonical, { error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } })).toBe(true);
    expect(JSON.parse(f.answered[0])).toMatchObject({ id: 1, error: { code: EXEC_SERVER_NOT_FOUND_CODE } });
    expect(f.batch.request(query(2, nonCanonical))).toBe(true);
    expect(JSON.parse(f.answered[1])).toMatchObject({ id: 2, error: { code: EXEC_SERVER_NOT_FOUND_CODE } });
  });

  it.each([
    { direction: 'upgrade', active: namedWorkspaceSegments('0123456789abcdef'), twin: LEGACY_WORKSPACE_SEGMENTS },
    { direction: 'downgrade', active: LEGACY_WORKSPACE_SEGMENTS, twin: namedWorkspaceSegments('0123456789abcdef') },
  ])('forwards twin workspace lookups across $direction while still shortcutting padded ancestors', ({ active, twin }) => {
    const mirrorRoot = path.join(base, 'workspaces', '0123456789abcdef', 'session-1', 'fs');
    const activeDir = path.join(mirrorRoot, 'workspace', ...active);
    const twinDir = path.join(mirrorRoot, 'workspace', ...twin);
    const activeMappedRoot = path.dirname(path.dirname(activeDir));
    const twinMappedRoot = path.dirname(path.dirname(twinDir));
    const twinPadded = path.dirname(twinMappedRoot);
    const shortcut = createExecServerShortcut({
      mirrorRoot,
      mappedRoot: activeMappedRoot,
      alternateMappedRoots: [twinMappedRoot],
      ancestorAbsence: [{ dir: path.dirname(activeDir), absent: new Set(['.git']) }],
    });

    for (const method of ['fs/readFile', 'fs/getMetadata', 'fs/canonicalize', 'fs/readDirectory']) {
      for (const reachable of [
        path.join(twinDir, 'src', 'index.ts'),
        path.join(path.dirname(twinDir), 'shared.md'),
        path.join(twinMappedRoot, 'entry'),
        path.join(activeMappedRoot, '..env'),
      ]) {
        expect(shortcut(JSON.stringify({ id: 1, method, params: { path: pathToFileURL(reachable).href } }))).toBeNull();
      }
      for (const unreachable of [
        path.join(twinPadded, '.git'),
        path.join(twinPadded, 'nope.txt'),
        path.join(mirrorRoot, 'workspace', '.git'),
        path.join(path.dirname(activeDir), '.git'),
      ]) {
        const reply = shortcut(JSON.stringify({ id: 2, method, params: { path: pathToFileURL(unreachable).href } }));
        expect(JSON.parse(reply!)).toMatchObject({ id: 2, error: { code: EXEC_SERVER_NOT_FOUND_CODE } });
      }
    }

    expect(shortcut(JSON.stringify({
      id: 3,
      method: 'fs/getMetadataBatch',
      params: {
        paths: [
          pathToFileURL(path.join(twinPadded, '.git')).href,
          pathToFileURL(path.join(twinDir, 'src', 'index.ts')).href,
        ],
      },
    }))).toBeNull();

    const allPadded = shortcut(JSON.stringify({
      id: 4,
      method: 'fs/getMetadataBatch',
      params: {
        paths: [
          pathToFileURL(path.join(twinPadded, '.git')).href,
          pathToFileURL(path.join(mirrorRoot, 'workspace', '.git')).href,
        ],
      },
    }));
    expect(JSON.parse(allPadded!)).toEqual({
      id: 4,
      result: {
        results: [
          { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } },
          { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } },
        ],
      },
    });

    const withoutAlternates = createExecServerShortcut({ mirrorRoot, mappedRoot: activeMappedRoot });
    const rejected = withoutAlternates(JSON.stringify({
      id: 5,
      method: 'fs/readFile',
      params: { path: pathToFileURL(path.join(twinDir, 'src', 'index.ts')).href },
    }));
    expect(JSON.parse(rejected!)).toMatchObject({ id: 5, error: { code: EXEC_SERVER_NOT_FOUND_CODE } });
  });

  it('caches read-only startup RPCs, coalesces in-flight reads, and populates per-path metadata from batches', () => {
    const forwarded: string[] = [];
    const answered: string[] = [];
    const batch = createExecServerStartupBatch({
      shortcut: () => null,
      cacheReadOnly: true,
      forward: data => forwarded.push(data),
      answer: data => answered.push(data),
    });
    const pathA = pathToFileURL(path.join(base, 'repo', '.git')).href;
    const pathB = pathToFileURL(path.join(base, 'repo', 'AGENTS.md')).href;
    const batchReq = (id: number, paths: string[]) => JSON.stringify({
      id, method: 'fs/getMetadataBatch', params: { paths, sandbox: null },
    });

    expect(batch.request(batchReq(1, [pathA, pathB]))).toBe(true);
    expect(batch.request(batchReq(2, [pathA, pathB]))).toBe(true);
    expect(forwarded).toHaveLength(1);
    const forwardedBatch = JSON.parse(forwarded[0]);
    expect(batch.response(JSON.stringify({
      id: forwardedBatch.id,
      result: {
        results: [
          { Ok: { isDirectory: true, isFile: false } },
          { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } },
        ],
      },
    }))).toBe(true);
    expect(answered.map(item => JSON.parse(item))).toEqual([
      { id: 1, result: { results: [{ Ok: { isDirectory: true, isFile: false } }, { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } }] } },
      { id: 2, result: { results: [{ Ok: { isDirectory: true, isFile: false } }, { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } }] } },
    ]);

    expect(batch.request(JSON.stringify({ id: 3, method: 'fs/getMetadata', params: { path: pathA, sandbox: null } }))).toBe(true);
    expect(batch.request(JSON.stringify({ id: 4, method: 'fs/getMetadata', params: { path: pathB, sandbox: null } }))).toBe(true);
    expect(batch.request(batchReq(5, [pathB, pathA]))).toBe(true);
    expect(forwarded).toHaveLength(1);
    expect(JSON.parse(answered[2])).toEqual({ id: 3, result: { isDirectory: true, isFile: false } });
    expect(JSON.parse(answered[3])).toEqual({ id: 4, error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } });
    expect(JSON.parse(answered[4])).toEqual({
      id: 5,
      result: {
        results: [
          { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } },
          { Ok: { isDirectory: true, isFile: false } },
        ],
      },
    });

    const envReq = (id: number) => JSON.stringify({
      id, method: 'environmentConfig/read', params: { cwd: pathToFileURL(base).href, configPaths: [['mcp_servers']] },
    });
    expect(batch.request(envReq(6))).toBe(true);
    const forwardedEnv = JSON.parse(forwarded[1]);
    expect(batch.response(JSON.stringify({ id: forwardedEnv.id, result: { config: {} } }))).toBe(true);
    expect(batch.request(envReq(7))).toBe(true);
    expect(forwarded).toHaveLength(2);
    expect(JSON.parse(answered.at(-1)!)).toEqual({ id: 7, result: { config: {} } });
  });

  it('prefetches SKILL.md and agents/openai.yaml canonicalize and readFile on skills fs/walk', () => {
    const forwarded: string[] = [];
    const answered: string[] = [];
    const batch = createExecServerStartupBatch({
      shortcut: () => null,
      cacheReadOnly: true,
      forward: data => forwarded.push(data),
      answer: data => answered.push(data),
    });
    const skillsDir = path.join(base, '.agents', 'skills');
    const skillMd = pathToFileURL(path.join(skillsDir, 'demo', 'SKILL.md')).href;
    const openAiYaml = pathToFileURL(path.join(skillsDir, 'demo', 'agents', 'openai.yaml')).href;
    const helperPy = pathToFileURL(path.join(skillsDir, 'demo', 'scripts', 'run.py')).href;

    expect(batch.request(JSON.stringify({
      id: 1,
      method: 'fs/walk',
      params: { path: pathToFileURL(skillsDir).href, sandbox: null },
    }))).toBe(true);
    expect(forwarded).toHaveLength(1);
    const walkReq = JSON.parse(forwarded[0]);
    expect(batch.response(JSON.stringify({
      id: walkReq.id,
      result: {
        entries: [
          { path: pathToFileURL(path.join(skillsDir, 'demo')).href, kind: 'directory' },
          { path: skillMd, kind: 'file' },
          { path: openAiYaml, kind: 'file' },
          { path: helperPy, kind: 'file' },
        ],
      },
    }))).toBe(true);

    const prefetched = forwarded.slice(1).map(item => JSON.parse(item));
    expect(prefetched.map(rpc => [rpc.method, rpc.params.path])).toEqual([
      ['fs/canonicalize', skillMd],
      ['fs/readFile', skillMd],
      ['fs/canonicalize', openAiYaml],
      ['fs/readFile', openAiYaml],
    ]);

    expect(batch.request(JSON.stringify({ id: 2, method: 'fs/canonicalize', params: { path: skillMd, sandbox: null } }))).toBe(true);
    expect(batch.request(JSON.stringify({ id: 3, method: 'fs/readFile', params: { path: skillMd, sandbox: null } }))).toBe(true);
    expect(forwarded).toHaveLength(5);

    expect(batch.response(JSON.stringify({ id: prefetched[0].id, result: { path: skillMd } }))).toBe(true);
    expect(batch.response(JSON.stringify({ id: prefetched[1].id, result: { dataBase64: 'SGk=' } }))).toBe(true);
    expect(answered.slice(1).map(item => JSON.parse(item))).toEqual([
      { id: 2, result: { path: skillMd } },
      { id: 3, result: { dataBase64: 'SGk=' } },
    ]);
  });

  it('hands off cached reads across startup to turn 1 within TTL, skips non-NotFound errors, and invalidates on expiry or mutation', () => {
    vi.useFakeTimers();
    try {
      let currentNow = 1_000;
      const forwarded: string[] = [];
      const answered: string[] = [];
      const batch = createExecServerStartupBatch({
        shortcut: () => null,
        cacheReadOnly: true,
        now: () => currentNow,
        forward: data => forwarded.push(data),
        answer: data => answered.push(data),
      });
      const fileUri = pathToFileURL(path.join(base, 'SKILL.md')).href;
      const deniedUri = pathToFileURL(path.join(base, 'secret.md')).href;
      const readReq = (id: number, target: string) => JSON.stringify({ id, method: 'fs/readFile', params: { path: target, sandbox: null } });

      expect(batch.request(readReq(1, fileUri))).toBe(true);
      expect(batch.response(JSON.stringify({ id: JSON.parse(forwarded[0]).id, result: { dataBase64: 'b2s=' } }))).toBe(true);
      expect(batch.request(readReq(2, deniedUri))).toBe(true);
      expect(batch.response(JSON.stringify({ id: JSON.parse(forwarded[1]).id, error: { code: -32001, message: 'denied' } }))).toBe(true);
      expect(batch.request(readReq(3, deniedUri))).toBe(true);
      expect(forwarded).toHaveLength(3);
      expect(batch.response(JSON.stringify({ id: JSON.parse(forwarded[2]).id, error: { code: -32001, message: 'denied' } }))).toBe(true);

      batch.armHandoff(10_000);
      currentNow += 5_000;
      batch.beginWindow({ reuseHandoff: true });
      expect(batch.request(readReq(4, fileUri))).toBe(true);
      expect(forwarded).toHaveLength(3);
      expect(JSON.parse(answered.at(-1)!)).toEqual({ id: 4, result: { dataBase64: 'b2s=' } });

      batch.armHandoff(10_000);
      currentNow += 10_001;
      vi.advanceTimersByTime(10_001);
      expect(batch.request(readReq(5, fileUri))).toBe(false);

      batch.beginWindow({ reuseHandoff: false });
      expect(batch.request(readReq(6, fileUri))).toBe(true);
      expect(forwarded).toHaveLength(4);
      expect(batch.response(JSON.stringify({ id: JSON.parse(forwarded[3]).id, result: { dataBase64: 'djI=' } }))).toBe(true);
      expect(batch.request(JSON.stringify({ id: 7, method: 'process/start', params: { command: 'ls' } }))).toBe(false);
      expect(batch.request(readReq(8, fileUri))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
