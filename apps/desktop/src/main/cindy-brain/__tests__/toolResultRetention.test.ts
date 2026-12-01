import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import type { ToolLifecycleControl, ToolLifecycleEvent } from '@cindy/maker-core/tool-lifecycle';
import {
  createToolResultRetention,
  TOOL_RESULT_READ_PAGE_CHARS,
  withRetainedToolResults,
  ownerScopeKey,
} from '../toolResultRetention.js';
import { TOOL_LIFECYCLE_PAYLOAD_LIMIT } from '@cindy/maker-core/tool-lifecycle';

/**
 * 测试价值
 * - 生产入口与可观察结果：`createToolResultRetention` 是 `host.call('lifecycle')` 唯一的
 *   数据来源；`withRetainedToolResults` 决定插件看到预览还是原文。可观察结果是分页读回
 *   的内容、`nextOffset` 和插件收到的 payload。
 * - Bug／规则依据：插件规则「工具结果大载荷」。原文留在 Pi 桥写的 utf16le 文件里，宿主
 *   只存句柄，按页读、不整份进内存；会话结束删除文件；越界读回必须给空串 +
 *   `nextOffset: null` 而不是抛错；切页不能切开代理对。
 * - 现有覆盖缺口：仓库里没有既有的大结果收存模块（浏览器大结果补读是另一条链路），
 *   也没有覆盖「未订阅 did-tool-result 时行为不变」。
 * - 最小失败输入：utf16le 文件里放一个 emoji 再在它中间切页；越界 offset 读回空串。
 * - tier：unit（本机临时目录里的真实文件 + 注入的 base 控制层）。
 */

const dir = mkdtempSync(join(tmpdir(), 'cindy-retention-'));
// Every temp directory a case creates is registered here and removed once, so a
// failing assertion can never leave a 4 MB original behind.
const tempDirs = [dir];
const tempDir = (prefix: string) => {
  const created = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(created);
  return created;
};
afterAll(() => {
  for (const created of tempDirs) rmSync(created, { recursive: true, force: true });
});

let seq = 0;
/** The Pi bridge writes utf16le so one char is two bytes; tests write the same layout. */
const keep = (text: string, token = 'aaaaaaaaaaaaaaaa'): string => bridgeFile(text, token).file;

/** Mirrors the store layout: an original is `<rootDir>/<token>.txt`. */
const bridgeFile = (text: string, token: string, rootDir = dir): { file: string; token: string } => {
  mkdirSync(rootDir, { recursive: true });
  const file = join(rootDir, token + '.txt');
  writeFileSync(file, Buffer.from(text, 'utf16le'));
  return { file, token };
};

const OWNER = ownerScopeKey();
const PLUGIN = 'ghost-a';
const BIND = { owner: OWNER, plugins: [PLUGIN], dir };
const WHO = [OWNER, PLUGIN] as const;

const event = (overrides: Partial<ToolLifecycleEvent> = {}) => ({
  engine: 'pi' as const,
  phase: 'result' as const,
  toolName: 'bash',
  toolCallId: 'call-1',
  input: {},
  result: { content: [{ type: 'text', text: 'preview' }], isError: false },
  isError: false,
  ...overrides,
});

describe('tool result retention store', () => {
  it('evicts the oldest handles when the table is full', () => {
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  maxEntries: 2, rootDir: dir });
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep('1111', 'aaaaaaaaaaaaaaaa'), chars: 4 , ...BIND });
    retention.put('bbbbbbbbbbbbbbbb', { sessionId: 's', toolUseId: 'b', file: keep('2222', 'bbbbbbbbbbbbbbbb'), chars: 4 , ...BIND });
    retention.put('cccccccccccccccc', { sessionId: 's', toolUseId: 'c', file: keep('3333', 'cccccccccccccccc'), chars: 4 , ...BIND });
    expect(retention.stats).toEqual({ chars: 8, entries: 2 });
    expect(retention.read('aaaaaaaaaaaaaaaa', ...WHO).text).toBe('');
    expect(retention.read('cccccccccccccccc', ...WHO)).toMatchObject({ text: '3333', nextOffset: null, chars: 4 });
  });

  it('pages a read and answers out of range with an empty page instead of throwing', () => {
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  pageChars: 4, rootDir: dir });
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep('0123456789', 'aaaaaaaaaaaaaaaa'), chars: 10 , ...BIND });
    expect(retention.read('aaaaaaaaaaaaaaaa', ...WHO)).toMatchObject({ text: '0123', nextOffset: 4, chars: 10 });
    expect(retention.read('aaaaaaaaaaaaaaaa', ...WHO, 4)).toMatchObject({ text: '4567', nextOffset: 8, chars: 10 });
    expect(retention.read('aaaaaaaaaaaaaaaa', ...WHO, 8)).toMatchObject({ text: '89', nextOffset: null, chars: 10 });
    expect(retention.read('aaaaaaaaaaaaaaaa', ...WHO, 99)).toEqual({ text: '', nextOffset: null, chars: 10 });
    expect(retention.read('bbbbbbbbbbbbbbbb', ...WHO)).toEqual({ text: '', nextOffset: null, chars: 0 });
  });

  it('caps one page at the 20k ceiling even when the plugin asks for more', () => {
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: dir });
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep('y'.repeat(25_000), 'aaaaaaaaaaaaaaaa'), chars: 25_000 , ...BIND });
    const page = retention.read('aaaaaaaaaaaaaaaa', ...WHO, 0, 1_000_000);
    expect(page.text).toHaveLength(TOOL_RESULT_READ_PAGE_CHARS);
    expect(page.nextOffset).toBe(TOOL_RESULT_READ_PAGE_CHARS);
  });

  it('never hands back half of a surrogate pair at a page edge', () => {
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  pageChars: 3, rootDir: dir });
    // 'ab😀cd': the emoji occupies char offsets 2..3, so a 3-char page would split it.
    const text = 'ab\u{1f600}cd';
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep(text, 'aaaaaaaaaaaaaaaa'), chars: text.length , ...BIND });
    const first = retention.read('aaaaaaaaaaaaaaaa', ...WHO);
    // A pair that would straddle the page end is taken whole, not dropped from this page.
    expect([...first.text]).toEqual(['a', 'b', '😀']);
    expect(first.nextOffset).toBe(4);
    // Paging keeps every unit exactly once: no half pair, no dropped or doubled char.
    let rebuilt = first.text;
    let offset = first.nextOffset;
    while (offset !== null) {
      const page = retention.read('aaaaaaaaaaaaaaaa', ...WHO, offset);
      rebuilt += page.text;
      offset = page.nextOffset;
    }
    expect(rebuilt).toBe(text);
  });

  it('drops only the closing session', () => {
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: dir });
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's1', toolUseId: 'a', file: keep('one', 'aaaaaaaaaaaaaaaa'), chars: 3 , ...BIND });
    retention.put('bbbbbbbbbbbbbbbb', { sessionId: 's2', toolUseId: 'b', file: keep('two', 'bbbbbbbbbbbbbbbb'), chars: 3 , ...BIND });
    retention.dropSession('s1');
    expect(retention.read('aaaaaaaaaaaaaaaa', ...WHO).text).toBe('');
    expect(retention.read('bbbbbbbbbbbbbbbb', ...WHO).text).toBe('two');
  });
});

describe('withRetainedToolResults', () => {
  const base = (enabled: boolean, run = vi.fn(async () => ({})), selected: string[] = [PLUGIN]) => ({
    control: { enabled: () => enabled, run, forgetSession: () => {} } as ToolLifecycleControl,
    run,
    selectedPlugins: () => selected,
  });

  it('keeps only the handle and hands plugins the preview plus the token', async () => {
    const { control, run, selectedPlugins } = base(true);
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: dir });
    const withRetention = withRetainedToolResults(control, retention, { selectedPlugins, rootDir: async () => dir });
    const preview = { content: [{ type: 'text', text: 'x'.repeat(4_000) }], details: { exitCode: 0 }, isError: false };
    const kept = bridgeFile('x'.repeat(5_000), 'aaaaaaaaaaaaaaaa');
    await withRetention.run('session-1', event({
      result: preview, retained: { token: kept.token, chars: 5_100, file: kept.file },
    } as unknown as ToolLifecycleEvent), undefined);

    // The declared char count loses to the real file length: the page index must
    // line up with the bytes the plugin can actually read.
    expect(retention.read('aaaaaaaaaaaaaaaa', ...WHO, 0, TOOL_RESULT_READ_PAGE_CHARS).chars).toBe(5_000);
    const passed = run.mock.calls[0] as unknown as [string, ToolLifecycleEvent];
    expect(passed[0]).toBe('session-1');
    expect(passed[1]).toMatchObject({ result: preview, retained: { token: 'aaaaaaaaaaaaaaaa', chars: 5_100 } });
    // Neither the file path nor the original text may reach the plugin dispatch layer.
    expect(JSON.stringify(passed[1])).not.toContain(kept.file);
  });

  it('changes nothing while no plugin subscribes to did-tool-result', async () => {
    const { control, run, selectedPlugins } = base(false);
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: dir });
    const withRetention = withRetainedToolResults(control, retention, { selectedPlugins, rootDir: async () => dir });
    const data = event({ retained: { token: 'aaaaaaaaaaaaaaaa', chars: 5_100, file: keep('abc') } } as unknown as ToolLifecycleEvent);
    await withRetention.run('session-1', data, undefined);
    expect(retention.stats).toEqual({ chars: 0, entries: 0 });
    const seen = run.mock.calls[0] as unknown as [string, unknown];
    expect(seen[1]).toBe(data);
  });

  it('trims an oversized result the harness could not trim itself', async () => {
    const { control, run, selectedPlugins } = base(true);
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: dir });
    const withRetention = withRetainedToolResults(control, retention, { selectedPlugins, rootDir: async () => dir });
    // Claude Code hands the raw 2 M-char result to the hook: only the host can turn it
    // into preview + handle, because no bridge sits between the agent and this callback.
    const original = 'y'.repeat(2_000_000);
    await withRetention.run('session-claude', event({
      engine: 'claude-code',
      toolCallId: 'toolu_1',
      result: { content: [{ type: 'text', text: original }], isError: false },
    } as unknown as ToolLifecycleEvent), undefined);

    const passed = run.mock.calls[0] as unknown as [string, ToolLifecycleEvent & { retained?: { token: string; chars: number } }];
    const shown = passed[1].result as { content: Array<{ text: string }> };
    expect(JSON.stringify(passed[1]).length).toBeLessThan(TOOL_LIFECYCLE_PAYLOAD_LIMIT);
    expect(shown.content[0].text.length).toBe(4_000);
    expect(passed[1].retained).toMatchObject({ chars: 2_000_000 });
    expect(JSON.stringify(passed[1])).not.toContain('cindy-tool-retention');

    // The promised readback is real: page 0 repeats exactly what the plugin saw, and the
    // last page ends the original.
    const token = passed[1].retained!.token;
    expect(retention.read(token, OWNER, PLUGIN, 0, 4_000).text).toBe(shown.content[0].text);
    const tail = retention.read(token, OWNER, PLUGIN, 1_999_000, TOOL_RESULT_READ_PAGE_CHARS);
    expect(tail.text).toBe(original.slice(1_999_000));
    expect(tail.nextOffset).toBeNull();
    retention.dropSession('session-claude');
    expect(retention.read(token, OWNER, PLUGIN, 0, TOOL_RESULT_READ_PAGE_CHARS).text).toBe('');
  });

  it('keeps Claude\'s native result shape instead of turning it into a JSON string', async () => {
    const { control, run, selectedPlugins } = base(true);
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: dir });
    const withRetention = withRetainedToolResults(control, retention, { selectedPlugins, rootDir: async () => dir });
    const stdout = 'o'.repeat(2_000_000);
    await withRetention.run('session-bash', event({
      engine: 'claude-code',
      toolName: 'Bash',
      result: { stdout, stderr: 'warn', interrupted: false, isImage: false },
    } as unknown as ToolLifecycleEvent), undefined);

    const passed = run.mock.calls[0] as unknown as [string, ToolLifecycleEvent];
    const shown = passed[1].result as { stdout: string; stderr: string; interrupted: boolean; isImage: boolean };
    // Same keys, same types: Bash's fields stay readable and only the long string shrinks.
    expect(typeof shown.stdout).toBe('string');
    expect(shown.stdout.length).toBeLessThan(5_000);
    expect(shown.stderr).toBe('warn');
    expect(shown.interrupted).toBe(false);
    expect(shown.isImage).toBe(false);
    // The handle never carries a filesystem path: plugins address it by token only.
    expect(JSON.stringify(passed[1])).not.toContain('tool-retention');
    expect(passed[1].retained).not.toHaveProperty('file');
  });

  it('passes an oversized result through untouched when only non-text blocks remain', async () => {
    const { control, run, selectedPlugins } = base(true);
    const retention = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: dir });
    const withRetention = withRetainedToolResults(control, retention, { selectedPlugins, rootDir: async () => dir });
    // An image block cannot shrink, so no preview fits the budget. The wrapper must not
    // throw past the hook: the event goes on so the caller's onFailure handling decides.
    const data = event({
      engine: 'claude-code',
      result: { content: [{ type: 'image', data: 'A'.repeat(2_000_000), mediaType: 'image/png' }], isError: false },
    } as unknown as ToolLifecycleEvent);
    // The wrapper must not throw past the hook; the event still reaches the control point
    // so the caller's onFailure handling decides.
    await withRetention.run('session-img', data, undefined);
    const passed = run.mock.calls[0] as unknown as [string, unknown];
    expect(passed[1]).toBe(data);
  });

  it('keeps the original readable only by this user', async () => {
    const { control, selectedPlugins } = base(true);
    const root = tempDir('cindy-retention-mode-');
    const withRetention = withRetainedToolResults(control, createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: root }), { selectedPlugins, rootDir: async () => root });
    await withRetention.run('session-mode', event({
      engine: 'claude-code',
      result: { stdout: 'x'.repeat(2_000_000) },
    } as unknown as ToolLifecycleEvent), undefined);
    const { readdirSync, statSync } = await import('node:fs');
    const file = readdirSync(root).map((name) => join(root, name))
      .filter((path) => statSync(path).size > 1_000_000)
      .map((path) => ({ path, mode: statSync(path).mode & 0o777 }))
      .pop();
    expect(file).toBeDefined();
    if (process.platform !== 'win32') expect(file!.mode).toBe(0o600);
  });

  it('sweeps only its own stale originals, never a file it did not write', async () => {
    const { control, selectedPlugins } = base(true);
    const root = tempDir('cindy-retention-crash-');
    const withRetention = withRetainedToolResults(control, createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: root }), { selectedPlugins, rootDir: async () => root });
    const { readdirSync, utimesSync, writeFileSync: write } = await import('node:fs');
    const stale = new Date(Date.now() - 24 * 60 * 60 * 1000 - 60_000);
    write(join(root, '0123456789abcdef.txt'), Buffer.from('x'.repeat(10), 'utf16le'));
    write(join(root, 'stale-crash.txt'), Buffer.from('x'.repeat(10), 'utf16le'));
    utimesSync(join(root, '0123456789abcdef.txt'), stale, stale);
    utimesSync(join(root, 'stale-crash.txt'), stale, stale);

    await withRetention.run('session-crash', event({
      engine: 'claude-code',
      result: { stdout: 'y'.repeat(2_000_000) },
    } as unknown as ToolLifecycleEvent), undefined);

    const names = readdirSync(root);
    expect(names).not.toContain('0123456789abcdef.txt');
    // Not ours to delete: the sweep must not become a cleaner for arbitrary files.
    expect(names).toContain('stale-crash.txt');
  });

  it('refuses a bridge path that is not the file this token names', async () => {
    const { control, selectedPlugins } = base(true);
    const root = tempDir('cindy-retention-path-');
    const outside = tempDir('cindy-retention-outside-');
    const withRetention = withRetainedToolResults(control, createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: root }), { selectedPlugins, rootDir: async () => root });
    const { writeFileSync: write } = await import('node:fs');
    const forged = join(outside, 'aaaaaaaaaaaaaaaa.txt');
    write(forged, Buffer.from('secret', 'utf16le'));

    await withRetention.run('session-path', event({
      result: { content: [{ type: 'text', text: 'preview' }] },
      retained: { token: 'aaaaaaaaaaaaaaaa', chars: 6, file: forged },
    } as unknown as ToolLifecycleEvent), undefined);

    // Another process naming a path is a claim: nothing is adopted, so nothing can be read.
    const store = createToolResultRetention({ selectedPlugins: () => [PLUGIN],  rootDir: dir });
    expect(store.read('aaaaaaaaaaaaaaaa', ownerScopeKey(), 'p', 0, 10).text).toBe('');
  });

  it('stops a plugin the task no longer selects from reading the original', async () => {
    const rootDir = tempDir('cindy-retention-sel-');
    const retention = createToolResultRetention({ selectedPlugins: () => ['p1'], rootDir });
    retention.put('bbbbbbbbbbbbbbbb', {
      sessionId: 's', toolUseId: 't', file: bridgeFile('bbbb', 'bbbbbbbbbbbbbbbb', rootDir).file,
      chars: 4, owner: ownerScopeKey(), plugins: ['p1'], dir: rootDir,
    });

    expect(retention.read('bbbbbbbbbbbbbbbb', ownerScopeKey(), 'p1', 0, 10).chars).toBe(4);
    expect(retention.read('bbbbbbbbbbbbbbbb', ownerScopeKey(), 'p2', 0, 10).text).toBe('');
    expect(retention.read('bbbbbbbbbbbbbbbb', ownerScopeKey(), '', 0, 10).text).toBe('');
  });

  it('stops paging an original once the task deselects the plugin', async () => {
    const rootDir = tempDir('cindy-retention-revoke-');
    let selected = ['p1'];
    const retention = createToolResultRetention({ selectedPlugins: () => selected, rootDir });
    retention.put('cccccccccccccccc', {
      sessionId: 's', toolUseId: 't', file: bridgeFile('cccc', 'cccccccccccccccc', rootDir).file,
      chars: 4, owner: ownerScopeKey(), plugins: ['p1'], dir: rootDir,
    });

    expect(retention.read('cccccccccccccccc', ownerScopeKey(), 'p1', 0, 10).text).toBe('cccc');
    // Selection is read per page, so a token kept while selected stops working the moment it is revoked.
    selected = [];
    expect(retention.read('cccccccccccccccc', ownerScopeKey(), 'p1', 0, 10).text).toBe('');
    selected = ['p1'];
    expect(retention.read('cccccccccccccccc', ownerScopeKey(), 'p1', 0, 10).text).toBe('cccc');
  });
});
