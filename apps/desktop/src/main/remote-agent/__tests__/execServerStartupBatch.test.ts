import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { createExecServerShortcut, EXEC_SERVER_NOT_FOUND_CODE } from '../host/execServerShortcut';
import { createExecServerStartupBatch } from '../host/execServerStartupBatch';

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

  it('pipelines git, AGENTS instruction, and skill root probes independently while skipping shortcutted ancestors', () => {
    const repo = path.join(base, 'repo');
    const nested = path.join(repo, 'packages', 'app');
    const isAboveRepo = (target: string) => {
      const rel = path.relative(repo, target);
      return rel.startsWith('..') || path.isAbsolute(rel);
    };
    const f = fixture(data => {
      const p = new URL(JSON.parse(data).params.path).pathname;
      const normalized = process.platform === 'win32' ? p.replace(/^\/([A-Za-z]:)/, '$1').replace(/\//g, '\\') : p;
      return isAboveRepo(normalized) ? JSON.stringify({ id: 0, error: { code: EXEC_SERVER_NOT_FOUND_CODE } }) : null;
    });

    const overrideUri = pathToFileURL(path.join(nested, 'AGENTS.override.md')).href;
    const agentsUri = pathToFileURL(path.join(nested, 'AGENTS.md')).href;
    const repoAgentsUri = pathToFileURL(path.join(repo, 'AGENTS.md')).href;
    expect(f.batch.request(query(1, overrideUri, { sandbox: null }))).toBe(true);
    const agentPaths = f.forwarded.map(d => JSON.parse(d).params.path);
    expect(agentPaths).toContain(overrideUri);
    expect(agentPaths).toContain(agentsUri);
    expect(agentPaths).toContain(repoAgentsUri);
    expect(agentPaths).toHaveLength(6);

    expect(f.reply(agentsUri, { error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } })).toBe(true);
    expect(f.batch.request(query(2, agentsUri, { sandbox: null }))).toBe(true);
    expect(JSON.parse(f.answered[0])).toMatchObject({ id: 2, error: { code: EXEC_SERVER_NOT_FOUND_CODE } });

    const beforeGit = f.forwarded.length;
    const gitUri = pathToFileURL(path.join(nested, '.git')).href;
    const repoGitUri = pathToFileURL(path.join(repo, '.git')).href;
    expect(f.batch.request(query(3, gitUri, { sandbox: null }))).toBe(true);
    const gitPaths = f.forwarded.slice(beforeGit).map(d => JSON.parse(d).params.path);
    expect(gitPaths).toContain(gitUri);
    expect(gitPaths).toContain(repoGitUri);
    expect(gitPaths).toHaveLength(3);
    expect(f.reply(gitUri, { error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } })).toBe(true);
    expect(f.batch.request(query(4, gitUri, { sandbox: null }))).toBe(true);
    expect(JSON.parse(f.answered.at(-1)!)).toMatchObject({ id: 4, error: { code: EXEC_SERVER_NOT_FOUND_CODE } });

    const beforeSkills = f.forwarded.length;
    const agentsSkillsUri = pathToFileURL(path.join(nested, '.agents', 'skills')).href;
    const codexSkillsUri = pathToFileURL(path.join(nested, '.codex', 'skills')).href;
    expect(f.batch.request(query(5, agentsSkillsUri, { sandbox: null }))).toBe(true);
    const skillPaths = f.forwarded.slice(beforeSkills).map(d => JSON.parse(d).params.path);
    expect(skillPaths).toContain(agentsSkillsUri);
    expect(skillPaths).toContain(codexSkillsUri);
    expect(skillPaths).toHaveLength(6);
    expect(f.reply(codexSkillsUri, { error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } })).toBe(true);
    expect(f.batch.request(query(6, codexSkillsUri, { sandbox: null }))).toBe(true);
    expect(JSON.parse(f.answered.at(-1)!)).toMatchObject({ id: 6, error: { code: EXEC_SERVER_NOT_FOUND_CODE } });
  });

  it('shortcuts unmapped host paths outside mirrorRoot when crossPlatformTask is true while keeping previousMirrorRoots reachable', () => {
    const mirrorRoot = path.join(base, 'sessions', 's2', 'fs');
    const previousMirrorRoot = path.join(base, 'sessions', 's1', 'fs');
    const mappedRoot = path.join(mirrorRoot, 'workspace', 'p', 'mapped');
    const outsideGit = pathToFileURL(path.join(base, 'sessions', '.git')).href;
    const outsideAgents = pathToFileURL(path.join(base, '.git')).href;
    const previousParentGit = pathToFileURL(path.join(base, 'sessions', 's1', '.git')).href;
    const previousWorkspaceFile = pathToFileURL(path.join(previousMirrorRoot, 'workspace', 'p', 'mapped', 'AGENTS.md')).href;
    const previousHomeSkills = pathToFileURL(path.join(previousMirrorRoot, 'home', '.agents', 'skills')).href;
    const mappedHome = pathToFileURL(path.join(mirrorRoot, 'home', '.agents', 'skills')).href;
    const mappedWorkspace = pathToFileURL(path.join(mappedRoot, 'AGENTS.md')).href;

    const samePlatform = createExecServerShortcut({ mirrorRoot, mappedRoot });
    expect(samePlatform(query(1, outsideGit))).toBeNull();

    const crossPlatform = createExecServerShortcut({
      mirrorRoot,
      mappedRoot,
      crossPlatformTask: true,
      previousMirrorRoots: [previousMirrorRoot],
    });
    expect(JSON.parse(crossPlatform(query(2, outsideGit))!)).toMatchObject({
      id: 2,
      error: { code: EXEC_SERVER_NOT_FOUND_CODE },
    });
    expect(JSON.parse(crossPlatform(query(3, previousParentGit))!)).toMatchObject({
      id: 3,
      error: { code: EXEC_SERVER_NOT_FOUND_CODE },
    });
    expect(JSON.parse(crossPlatform(JSON.stringify({
      id: 4,
      method: 'fs/getMetadataBatch',
      params: { paths: [outsideGit, outsideAgents], sandbox: null },
    }))!)).toEqual({
      id: 4,
      result: {
        results: [
          { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } },
          { Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } },
        ],
      },
    });
    expect(crossPlatform(query(5, mappedHome))).toBeNull();
    expect(crossPlatform(query(6, mappedWorkspace))).toBeNull();
    expect(crossPlatform(query(7, previousWorkspaceFile))).toBeNull();
    expect(crossPlatform(query(8, previousHomeSkills))).toBeNull();
    expect(crossPlatform(JSON.stringify({
      id: 9,
      method: 'fs/readFile',
      params: { path: previousWorkspaceFile, sandbox: null },
    }))).toBeNull();
    expect(crossPlatform(JSON.stringify({
      id: 10,
      method: 'fs/getMetadataBatch',
      params: { paths: [outsideGit, previousWorkspaceFile], sandbox: null },
    }))).toBeNull();
  });
});
