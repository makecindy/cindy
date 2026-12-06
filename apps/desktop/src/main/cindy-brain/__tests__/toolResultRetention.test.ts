import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import type { ToolLifecycleControl, ToolLifecycleEvent } from '@cindy/maker-core/tool-lifecycle';
import {
  createToolResultRetention,
  pruneStaleRetentionDirs,
  TOOL_RESULT_READ_PAGE_CHARS,
  withRetainedToolResults,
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
const keep = (text: string): string => {
  const file = join(dir, `t${seq += 1}.txt`);
  writeFileSync(file, Buffer.from(text, 'utf16le'));
  return file;
};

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
    const retention = createToolResultRetention({ maxEntries: 2 });
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep('1111'), chars: 4 });
    retention.put('bbbbbbbbbbbbbbbb', { sessionId: 's', toolUseId: 'b', file: keep('2222'), chars: 4 });
    retention.put('cccccccccccccccc', { sessionId: 's', toolUseId: 'c', file: keep('3333'), chars: 4 });
    expect(retention.stats).toEqual({ chars: 8, entries: 2 });
    expect(retention.read('aaaaaaaaaaaaaaaa').text).toBe('');
    expect(retention.read('cccccccccccccccc')).toMatchObject({ text: '3333', nextOffset: null, chars: 4 });
  });

  it('pages a read and answers out of range with an empty page instead of throwing', () => {
    const retention = createToolResultRetention({ pageChars: 4 });
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep('0123456789'), chars: 10 });
    expect(retention.read('aaaaaaaaaaaaaaaa')).toMatchObject({ text: '0123', nextOffset: 4, chars: 10 });
    expect(retention.read('aaaaaaaaaaaaaaaa', 4)).toMatchObject({ text: '4567', nextOffset: 8, chars: 10 });
    expect(retention.read('aaaaaaaaaaaaaaaa', 8)).toMatchObject({ text: '89', nextOffset: null, chars: 10 });
    expect(retention.read('aaaaaaaaaaaaaaaa', 99)).toEqual({ text: '', nextOffset: null, chars: 10 });
    expect(retention.read('bbbbbbbbbbbbbbbb')).toEqual({ text: '', nextOffset: null, chars: 0 });
  });

  it('caps one page at the 20k ceiling even when the plugin asks for more', () => {
    const retention = createToolResultRetention();
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep('y'.repeat(25_000)), chars: 25_000 });
    const page = retention.read('aaaaaaaaaaaaaaaa', 0, 1_000_000);
    expect(page.text).toHaveLength(TOOL_RESULT_READ_PAGE_CHARS);
    expect(page.nextOffset).toBe(TOOL_RESULT_READ_PAGE_CHARS);
  });

  it('never hands back half of a surrogate pair at a page edge', () => {
    const retention = createToolResultRetention({ pageChars: 3 });
    // 'ab😀cd': the emoji occupies char offsets 2..3, so a 3-char page would split it.
    const text = 'ab\u{1f600}cd';
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep(text), chars: text.length });
    const first = retention.read('aaaaaaaaaaaaaaaa');
    // A pair that would straddle the page end is taken whole, not dropped from this page.
    expect([...first.text]).toEqual(['a', 'b', '😀']);
    expect(first.nextOffset).toBe(4);
    // Paging keeps every unit exactly once: no half pair, no dropped or doubled char.
    let rebuilt = first.text;
    let offset = first.nextOffset;
    while (offset !== null) {
      const page = retention.read('aaaaaaaaaaaaaaaa', offset);
      rebuilt += page.text;
      offset = page.nextOffset;
    }
    expect(rebuilt).toBe(text);
  });

  it('drops only the closing session', () => {
    const retention = createToolResultRetention();
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's1', toolUseId: 'a', file: keep('one'), chars: 3 });
    retention.put('bbbbbbbbbbbbbbbb', { sessionId: 's2', toolUseId: 'b', file: keep('two'), chars: 3 });
    retention.dropSession('s1');
    expect(retention.read('aaaaaaaaaaaaaaaa').text).toBe('');
    expect(retention.read('bbbbbbbbbbbbbbbb').text).toBe('two');
  });

  // Unit, production `createToolResultRetention`: concurrent sessions must not evict each other,
  // `will-model-request` keeps the latest request set via `pruneSessionPoint` without a fixed count cap,
  // and the host-wide byte ceiling rejects over-cap entries before writing without touching other sessions.
  it('isolates sessions, prunes stale model-request tokens, and enforces the host-wide byte cap', async () => {
    const { existsSync, readdirSync } = await import('node:fs');
    const retention = createToolResultRetention({ maxEntries: 2, maxTotalBytes: 24 });
    const fS1a = keep('aaaa'); // 8 bytes
    const fS1b = keep('bbbb'); // 8 bytes
    const fS2a = keep('cccc'); // 8 bytes
    expect(retention.put('1111111111111111', { sessionId: 's1', toolUseId: 'a', file: fS1a, chars: 4, point: 'did-tool-result' })).toBe(true);
    expect(retention.put('2222222222222222', { sessionId: 's1', toolUseId: 'b', file: fS1b, chars: 4, point: 'did-tool-result' })).toBe(true);
    expect(retention.put('3333333333333333', { sessionId: 's2', toolUseId: 'c', file: fS2a, chars: 4, point: 'did-tool-result' })).toBe(true);
    // `s2` was not evicted by `s1`, and `s1` adding a 3rd entry only evicts `s1`'s oldest entry.
    const fS1c = keep('dddd'); // 8 bytes
    expect(retention.canPut('4444444444444444', 4, { sessionId: 's1', point: 'did-tool-result' })).toBe(true);
    expect(retention.put('4444444444444444', { sessionId: 's1', toolUseId: 'd', file: fS1c, chars: 4, point: 'did-tool-result' })).toBe(true);
    expect(retention.read('1111111111111111').text).toBe('');
    expect(existsSync(fS1a)).toBe(false);
    expect(retention.read('3333333333333333').text).toBe('cccc');
    expect(retention.bytes).toBe(24);

    // At the 24-byte host cap, another session's new model-request entry is rejected without evicting s1/s2.
    expect(retention.canPut('5555555555555555', 2, { sessionId: 's3', point: 'will-model-request' })).toBe(false);
    const fOver = keep('zz');
    expect(retention.put('5555555555555555', { sessionId: 's3', toolUseId: '', file: fOver, chars: 2, point: 'will-model-request' })).toBe(false);
    expect(retention.read('3333333333333333').text).toBe('cccc');
    expect(retention.read('5555555555555555').text).toBe('');

    // Freeing s1/s2 makes room for > maxEntries `will-model-request` entries in one session,
    // and pruning removes only tokens absent from the latest request.
    retention.dropSession('s1');
    retention.dropSession('s2');
    const m1 = keep('aa');
    const m2 = keep('bb');
    const m3 = keep('cc');
    expect(retention.put('aaaaaaaaaaaaaaaa', { sessionId: 'm', toolUseId: '', file: m1, chars: 2, point: 'will-model-request' })).toBe(true);
    expect(retention.put('bbbbbbbbbbbbbbbb', { sessionId: 'm', toolUseId: '', file: m2, chars: 2, point: 'will-model-request' })).toBe(true);
    expect(retention.put('cccccccccccccccc', { sessionId: 'm', toolUseId: '', file: m3, chars: 2, point: 'will-model-request' })).toBe(true);
    expect(retention.stats.entries).toBe(3);
    expect(retention.pruneSessionPoint('m', 'will-model-request', new Set(['bbbbbbbbbbbbbbbb']))).toBe(2);
    expect(existsSync(m1)).toBe(false);
    expect(existsSync(m2)).toBe(true);
    expect(existsSync(m3)).toBe(false);
    expect(retention.read('bbbbbbbbbbbbbbbb').text).toBe('bb');

    // Pre-write check in `withRetainedToolResults` skips writing disk files when over the byte cap.
    const capRoot = tempDir('cindy-retention-cap-');
    const cappedStore = createToolResultRetention({ maxTotalBytes: 1024 });
    const run = vi.fn(async () => ({}));
    const withRetention = withRetainedToolResults(
      { enabled: () => true, run } as ToolLifecycleControl,
      cappedStore,
      { rootDir: capRoot, readOwnerId: () => 'owner-a' },
    );
    await withRetention.run('session-cap', event({
      engine: 'claude-code',
      toolName: 'Bash',
      result: { stdout: 'x'.repeat(TOOL_LIFECYCLE_PAYLOAD_LIMIT + 100), stderr: '' },
    } as unknown as ToolLifecycleEvent), undefined);
    expect(readdirSync(capRoot)).toEqual([]);
    const passed = run.mock.calls[0] as unknown as [string, ToolLifecycleEvent & { retained?: { token: string; chars: number } }];
    expect(passed[1].retained).toBeDefined();
    expect(cappedStore.read(passed[1].retained!.token, 0, 100, 'owner-a')).toEqual({ text: '', nextOffset: null, chars: 0 });
  });

  it('streams retained files in chunks without splitting surrogate pairs', async () => {
    // Codex 第 22 轮：整文件物化（Buffer + 全量 UTF-16 串）峰值接近两倍文件大小；
    // 分块读取必须与整读逐字节等价，且绝不劈开跨块代理对。构造：第 2 MiB 字节
    // 边界恰好落在增补字符（4 字节）中间——拼接若不等价即红。
    const retention = createToolResultRetention();
    const astral = '\u{1D54F}'; // 𝕏：UTF-16 高代理 + 低代理，各 2 字节
    // 'a'×1_048_575（2,097,150 字节）→ astral 起始于 2,097,150，跨过 2,097,152 边界
    const big = 'a'.repeat(1_048_575) + astral + 'b'.repeat(100);
    const file = keep(big);
    expect(
      retention.put('dddddddddddddddd', { sessionId: 'm', toolUseId: '', file, chars: big.length, point: 'will-model-request' }),
    ).toBe(true);
    const chunks: string[] = [];
    const ok = await retention.readChunkedAsync!('dddddddddddddddd', undefined, async (chunk) => {
      chunks.push(chunk);
    });
    expect(ok).toBe(true);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(big);
  });
});

describe('withRetainedToolResults', () => {
  const base = (enabled: boolean, run = vi.fn(async () => ({}))) => ({
    control: { enabled: () => enabled, run } as ToolLifecycleControl,
    run,
  });

  it('keeps only the handle and hands plugins the preview plus the token', async () => {
    const { control, run } = base(true);
    const retention = createToolResultRetention();
    const bridgeDir = join(tempDir('cindy-bridge-home-'), 'tool-retention');
    const { mkdirSync, writeFileSync: write } = await import('node:fs');
    mkdirSync(bridgeDir, { recursive: true });
    const file = join(bridgeDir, 'aaaaaaaaaaaaaaaa.txt');
    write(file, Buffer.from('x'.repeat(5_000), 'utf16le'));
    const withRetention = withRetainedToolResults(control, retention);
    const preview = { content: [{ type: 'text', text: 'x'.repeat(4_000) }], details: { exitCode: 0 }, isError: false };
    await withRetention.run('session-1', event({
      result: preview, retained: { token: 'aaaaaaaaaaaaaaaa', chars: 5_100, file },
    } as unknown as ToolLifecycleEvent), undefined);

    // The declared char count loses to the real file length: the page index must
    // line up with the bytes the plugin can actually read.
    expect(retention.read('aaaaaaaaaaaaaaaa').chars).toBe(5_000);
    const passed = run.mock.calls[0] as unknown as [string, ToolLifecycleEvent];
    expect(passed[0]).toBe('session-1');
    expect(passed[1]).toMatchObject({ result: preview, retained: { token: 'aaaaaaaaaaaaaaaa', chars: 5_100 } });
    // Neither the file path nor the original text may reach the plugin dispatch layer.
    expect(JSON.stringify(passed[1])).not.toContain(file);
  });

  it('changes nothing while no plugin subscribes to did-tool-result', async () => {
    const { control, run } = base(false);
    const retention = createToolResultRetention();
    const withRetention = withRetainedToolResults(control, retention);
    const data = event({ retained: { token: 'aaaaaaaaaaaaaaaa', chars: 5_100, file: keep('abc') } } as unknown as ToolLifecycleEvent);
    await withRetention.run('session-1', data, undefined);
    expect(retention.stats).toEqual({ chars: 0, entries: 0 });
    const seen = run.mock.calls[0] as unknown as [string, unknown];
    expect(seen[1]).toBe(data);
  });

  it('trims an oversized result the harness could not trim itself', async () => {
    const { control, run } = base(true);
    const retention = createToolResultRetention();
    const withRetention = withRetainedToolResults(control, retention);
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
    expect(retention.read(token, 0, 4_000).text).toBe(shown.content[0].text);
    const tail = retention.read(token, 1_999_000, TOOL_RESULT_READ_PAGE_CHARS);
    expect(tail.text).toBe(original.slice(1_999_000));
    expect(tail.nextOffset).toBeNull();
    retention.dropSession('session-claude');
    expect(retention.read(token).text).toBe('');
  });

  it('keeps Claude\'s native result shape instead of turning it into a JSON string', async () => {
    const { control, run } = base(true);
    const retention = createToolResultRetention();
    const withRetention = withRetainedToolResults(control, retention);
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
    const { control, run } = base(true);
    const retention = createToolResultRetention();
    const withRetention = withRetainedToolResults(control, retention);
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
    const { control } = base(true);
    const root = tempDir('cindy-retention-mode-');
    const withRetention = withRetainedToolResults(control, createToolResultRetention(), { rootDir: root });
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

  it('sweeps originals a crashed run left behind before writing a new one', async () => {
    const { control } = base(true);
    const root = tempDir('cindy-retention-crash-');
    const withRetention = withRetainedToolResults(control, createToolResultRetention(), { rootDir: root });
    const { readdirSync, utimesSync, writeFileSync: write } = await import('node:fs');
    const crash = join(root, 'stale-crash.txt');
    write(crash, Buffer.from('x'.repeat(10), 'utf16le'));
    const day = 24 * 60 * 60;
    utimesSync(crash, new Date(Date.now() - day * 1000 - 60_000), new Date(Date.now() - day * 1000 - 60_000));

    await withRetention.run('session-crash', event({
      engine: 'claude-code',
      result: { stdout: 'y'.repeat(2_000_000) },
    } as unknown as ToolLifecycleEvent), undefined);

    expect(readdirSync(root)).not.toContain('stale-crash.txt');
  });

  it('ignores will-tool-call events and rejects arbitrary or symlinked transfer file paths', async () => {
    const { control, run } = base(true);
    const root = tempDir('cindy-retention-sec-');
    const outsideDir = tempDir('cindy-retention-outside-');
    const outsideFile = join(outsideDir, '1111222233334444.txt');
    const { symlinkSync, writeFileSync: write } = await import('node:fs');
    write(outsideFile, Buffer.from('secret', 'utf16le'));

    const retention = createToolResultRetention();
    const withRetention = withRetainedToolResults(control, retention, { rootDir: root, readOwnerId: () => 'owner-a' });

    // `will-tool-call` must never trigger local retention or accept transferred files.
    await withRetention.run('session-call', {
      engine: 'claude-code',
      phase: 'call',
      toolName: 'Write',
      toolCallId: 'call-write',
      input: { content: 'z'.repeat(2_000_000) },
    }, undefined);
    expect(retention.stats.entries).toBe(0);

    // Arbitrary file outside `tool-retention` / rootDir must not be trusted.
    await withRetention.run('session-bad-path', event({
      engine: 'pi',
      retained: { token: '1111222233334444', chars: 6, file: outsideFile },
    } as unknown as ToolLifecycleEvent), undefined);
    expect(retention.meta('1111222233334444')).toBeUndefined();

    // Symlink placed inside rootDir pointing outside must also be rejected.
    const symlinkPath = join(root, '5555666677778888.txt');
    try {
      symlinkSync(outsideFile, symlinkPath);
      await withRetention.run('session-symlink', event({
        engine: 'pi',
        retained: { token: '5555666677778888', chars: 6, file: symlinkPath },
      } as unknown as ToolLifecycleEvent), undefined);
      expect(retention.meta('5555666677778888')).toBeUndefined();
    } catch { /* Windows without symlink privilege */ }
  });

  it('isolates retained entries by ownerId and drops previous file when overwriting a token', async () => {
    const root = tempDir('cindy-retention-owner-');
    const { existsSync, writeFileSync: write } = await import('node:fs');
    const f1 = join(root, 'aaaa1111bbbb2222.txt');
    const f2 = join(root, 'cccc3333dddd4444.txt');
    write(f1, Buffer.from('owner-a-secret', 'utf16le'));
    write(f2, Buffer.from('owner-a-v2', 'utf16le'));
    const retention = createToolResultRetention();
    retention.put('aaaa1111bbbb2222', { sessionId: 's1', toolUseId: 'c1', file: f1, chars: 14, ownerId: 'owner-a' });
    expect(retention.read('aaaa1111bbbb2222', 0, 100, 'owner-a').text).toBe('owner-a-secret');
    expect(retention.read('aaaa1111bbbb2222', 0, 100, 'owner-b').text).toBe('');
    retention.put('aaaa1111bbbb2222', { sessionId: 's1', toolUseId: 'c2', file: f2, chars: 10, ownerId: 'owner-a' });
    expect(existsSync(f1)).toBe(false);
    retention.dropOwner('owner-a');
    expect(existsSync(f2)).toBe(false);
    expect(retention.stats.entries).toBe(0);
  });

  // Unit, production directory sweeper: crashed processes skip `exit` callbacks, so a fresh launch
  // must reclaim stale `cindy-payload-retention-*` sibling dirs while never deleting live processes,
  // recently active dirs, non-matching dirs, or symlinks.
  it('reclaims stale crashed retention directories without deleting live or fresh directories', async () => {
    const sandbox = tempDir('cindy-retention-sweep-');
    const { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync: write } = await import('node:fs');
    const now = Date.now();
    const staleDate = new Date(now - 24 * 60 * 60 * 1000 - 60_000);
    const freshDate = new Date(now - 60_000);
    const setStale = (target: string) => utimesSync(target, staleDate, staleDate);

    const legacyStale = join(sandbox, 'cindy-payload-retention-legacy1');
    const deadPidStale = join(sandbox, 'cindy-payload-retention-999999-dead');
    const livePidStale = join(sandbox, 'cindy-payload-retention-424242-live');
    const freshChildDir = join(sandbox, 'cindy-payload-retention-999998-activefile');
    const currentDir = join(sandbox, `cindy-payload-retention-${process.pid}-current`);
    const unrelatedDir = join(sandbox, 'other-dir');
    const symlinkTarget = join(sandbox, 'outside-target');
    const symlinkDir = join(sandbox, 'cindy-payload-retention-symlink');

    for (const d of [legacyStale, deadPidStale, livePidStale, freshChildDir, currentDir, unrelatedDir, symlinkTarget]) {
      mkdirSync(d, { recursive: true });
    }
    write(join(legacyStale, 'aaaa1111bbbb2222.txt'), Buffer.from('old', 'utf16le'));
    setStale(join(legacyStale, 'aaaa1111bbbb2222.txt'));
    setStale(legacyStale);

    write(join(deadPidStale, 'cccc3333dddd4444.txt'), Buffer.from('dead', 'utf16le'));
    setStale(join(deadPidStale, 'cccc3333dddd4444.txt'));
    setStale(deadPidStale);

    write(join(livePidStale, 'eeee5555ffff6666.txt'), Buffer.from('live', 'utf16le'));
    setStale(join(livePidStale, 'eeee5555ffff6666.txt'));
    setStale(livePidStale);

    // Dir mtime is stale, but a recent file inside means it is still active.
    const recentFile = join(freshChildDir, '1111222233334444.txt');
    write(recentFile, Buffer.from('active', 'utf16le'));
    utimesSync(recentFile, freshDate, freshDate);
    setStale(freshChildDir);

    setStale(currentDir);
    setStale(unrelatedDir);
    setStale(symlinkTarget);
    let hasSymlink = false;
    try {
      symlinkSync(symlinkTarget, symlinkDir);
      hasSymlink = true;
    } catch { /* Windows without symlink privilege */ }

    pruneStaleRetentionDirs(sandbox, currentDir, now, pid => pid === 424242);

    expect(existsSync(legacyStale)).toBe(false);
    expect(existsSync(deadPidStale)).toBe(false);
    expect(existsSync(livePidStale)).toBe(true);
    expect(existsSync(freshChildDir)).toBe(true);
    expect(existsSync(currentDir)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
    if (hasSymlink) {
      expect(existsSync(symlinkDir)).toBe(true);
      expect(existsSync(symlinkTarget)).toBe(true);
    }
  });
});
