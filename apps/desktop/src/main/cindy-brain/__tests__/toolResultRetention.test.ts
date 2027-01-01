import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

const dir = mkdtempSync(join(tmpdir(), 'cindy-retention-'));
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
    const text = 'ab\u{1f600}cd';
    retention.put('aaaaaaaaaaaaaaaa', { sessionId: 's', toolUseId: 'a', file: keep(text), chars: text.length });
    const first = retention.read('aaaaaaaaaaaaaaaa');
    expect([...first.text]).toEqual(['a', 'b', '😀']);
    expect(first.nextOffset).toBe(4);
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

  it('isolates sessions, prunes stale model-request tokens, and enforces the host-wide byte cap', async () => {
    const { existsSync, readdirSync } = await import('node:fs');
    const retention = createToolResultRetention({ maxEntries: 2, maxTotalBytes: 24 });
    const fS1a = keep('aaaa');
    const fS1b = keep('bbbb');
    const fS2a = keep('cccc');
    expect(retention.put('1111111111111111', { sessionId: 's1', toolUseId: 'a', file: fS1a, chars: 4, point: 'did-tool-result' })).toBe(true);
    expect(retention.put('2222222222222222', { sessionId: 's1', toolUseId: 'b', file: fS1b, chars: 4, point: 'did-tool-result' })).toBe(true);
    expect(retention.put('3333333333333333', { sessionId: 's2', toolUseId: 'c', file: fS2a, chars: 4, point: 'did-tool-result' })).toBe(true);
    const fS1c = keep('dddd');
    expect(retention.canPut('4444444444444444', 4, { sessionId: 's1', point: 'did-tool-result' })).toBe(true);
    expect(retention.put('4444444444444444', { sessionId: 's1', toolUseId: 'd', file: fS1c, chars: 4, point: 'did-tool-result' })).toBe(true);
    expect(retention.read('1111111111111111').text).toBe('');
    expect(existsSync(fS1a)).toBe(false);
    expect(retention.read('3333333333333333').text).toBe('cccc');
    expect(retention.bytes).toBe(24);

    expect(retention.canPut('5555555555555555', 2, { sessionId: 's3', point: 'will-model-request' })).toBe(false);
    const fOver = keep('zz');
    expect(retention.put('5555555555555555', { sessionId: 's3', toolUseId: '', file: fOver, chars: 2, point: 'will-model-request' })).toBe(false);
    expect(retention.read('3333333333333333').text).toBe('cccc');
    expect(retention.read('5555555555555555').text).toBe('');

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
  });

  it('verifies utf-8 sha256 digests across chunk boundaries, surrogate pairs, caches, owners, and byte budgets', () => {
    const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
    const retention = createToolResultRetention();
    const boundaryText = 'a'.repeat(32_767) + '\u{1f600}' + 'b'.repeat(500);
    const loneHighText = 'c'.repeat(32_767) + '\ud83d' + 'd'.repeat(10) + '\ud83d';
    const smallText = 'hello-retained';
    const otherOwnerText = 'other-owner-secret';

    const boundaryFile = keep(boundaryText);
    const loneHighFile = keep(loneHighText);
    const smallFile = keep(smallText);
    const truncatedFile = keep('short');
    const missingFile = join(dir, 'deleted-retained.txt');
    const otherFile = keep(otherOwnerText);

    retention.put('1111111111111111', {
      sessionId: 's1', toolUseId: '', file: boundaryFile, chars: boundaryText.length, ownerId: 'owner-a', point: 'will-model-request',
    });
    retention.put('2222222222222222', {
      sessionId: 's1', toolUseId: '', file: loneHighFile, chars: loneHighText.length, ownerId: 'owner-a', point: 'will-model-request',
    });
    retention.put('3333333333333333', {
      sessionId: 's1', toolUseId: '', file: smallFile, chars: smallText.length, ownerId: 'owner-a', point: 'will-model-request',
    });
    retention.put('4444444444444444', {
      sessionId: 's1', toolUseId: '', file: truncatedFile, chars: 100, ownerId: 'owner-a', point: 'will-model-request',
    });
    retention.put('5555555555555555', {
      sessionId: 's1', toolUseId: '', file: missingFile, chars: 10, ownerId: 'owner-a', point: 'will-model-request',
    });
    retention.put('6666666666666666', {
      sessionId: 's2', toolUseId: '', file: otherFile, chars: otherOwnerText.length, ownerId: 'owner-b', point: 'will-model-request',
    });

    expect(retention.verify('1111111111111111', sha256(boundaryText), 'owner-a')).toEqual({
      status: 'match', chars: boundaryText.length,
    });
    expect(retention.verify('1111111111111111', sha256('wrong'), 'owner-a')).toEqual({
      status: 'mismatch', chars: boundaryText.length,
    });
    expect(retention.verify('2222222222222222', sha256(loneHighText), 'owner-a')).toEqual({
      status: 'match', chars: loneHighText.length,
    });
    expect(retention.verify('4444444444444444', sha256('short'), 'owner-a')).toEqual({
      status: 'unavailable', chars: 0,
    });
    expect(retention.verify('5555555555555555', sha256('0123456789'), 'owner-a')).toEqual({
      status: 'unavailable', chars: 0,
    });
    expect(retention.verify('6666666666666666', sha256(otherOwnerText), 'owner-a')).toEqual({
      status: 'unavailable', chars: 0,
    });
    expect(retention.verify('9999999999999999', sha256(smallText), 'owner-a')).toEqual({
      status: 'unavailable', chars: 0,
    });
    expect(retention.verify('3333333333333333', 'INVALID', 'owner-a')).toEqual({
      status: 'unavailable', chars: 0,
    });

    const tightBudget = { uncachedBytes: 0, maxUncachedBytes: 16 };
    const extraFile = keep('second-uncached-item');
    retention.put('7777777777777777', {
      sessionId: 's1', toolUseId: '', file: extraFile, chars: 'second-uncached-item'.length, ownerId: 'owner-a', point: 'will-model-request',
    });
    expect(retention.verify('3333333333333333', sha256(smallText), 'owner-a', tightBudget)).toEqual({
      status: 'match', chars: smallText.length,
    });
    expect(retention.verify('7777777777777777', sha256('second-uncached-item'), 'owner-a', tightBudget)).toEqual({
      status: 'deferred', chars: 'second-uncached-item'.length,
    });
    expect(retention.verify('3333333333333333', sha256(smallText), 'owner-a', tightBudget)).toEqual({
      status: 'match', chars: smallText.length,
    });
    expect(retention.verify('7777777777777777', sha256('second-uncached-item'), 'owner-a')).toEqual({
      status: 'match', chars: 'second-uncached-item'.length,
    });

    rmSync(extraFile, { force: true });
    expect(retention.verify('7777777777777777', sha256('second-uncached-item'), 'owner-a')).toEqual({
      status: 'unavailable', chars: 0,
    });

    const replacedFile = keep('mutated-payload');
    retention.put('8888888888888888', {
      sessionId: 's1', toolUseId: '', file: replacedFile, chars: 'mutated-payload'.length, ownerId: 'owner-a', point: 'will-model-request',
    });
    expect(retention.verify('8888888888888888', sha256('mutated-payload'), 'owner-a')).toEqual({
      status: 'match', chars: 'mutated-payload'.length,
    });
    writeFileSync(replacedFile, Buffer.from('changed-payload', 'utf16le'));
    const later = new Date(Date.now() + 60_000);
    utimesSync(replacedFile, later, later);
    expect(retention.verify('8888888888888888', sha256('mutated-payload'), 'owner-a')).toEqual({
      status: 'mismatch', chars: 'changed-payload'.length,
    });
    expect(retention.verify('8888888888888888', sha256('changed-payload'), 'owner-a')).toEqual({
      status: 'match', chars: 'changed-payload'.length,
    });
    writeFileSync(replacedFile, Buffer.from('short', 'utf16le'));
    expect(retention.verify('8888888888888888', sha256('changed-payload'), 'owner-a')).toEqual({
      status: 'unavailable', chars: 0,
    });
  });

  it('skips writing retained tool results when host byte cap is exceeded', async () => {
    const { readdirSync } = await import('node:fs');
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

    expect(retention.read('aaaaaaaaaaaaaaaa').chars).toBe(5_000);
    const passed = run.mock.calls[0] as unknown as [string, ToolLifecycleEvent];
    expect(passed[0]).toBe('session-1');
    expect(passed[1]).toMatchObject({ result: preview, retained: { token: 'aaaaaaaaaaaaaaaa', chars: 5_100 } });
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
    expect(typeof shown.stdout).toBe('string');
    expect(shown.stdout.length).toBeLessThan(5_000);
    expect(shown.stderr).toBe('warn');
    expect(shown.interrupted).toBe(false);
    expect(shown.isImage).toBe(false);
    expect(JSON.stringify(passed[1])).not.toContain('tool-retention');
    expect(passed[1].retained).not.toHaveProperty('file');
  });

  it('passes an oversized result through untouched when only non-text blocks remain', async () => {
    const { control, run } = base(true);
    const retention = createToolResultRetention();
    const withRetention = withRetainedToolResults(control, retention);
    const data = event({
      engine: 'claude-code',
      result: { content: [{ type: 'image', data: 'A'.repeat(2_000_000), mediaType: 'image/png' }], isError: false },
    } as unknown as ToolLifecycleEvent);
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

    await withRetention.run('session-call', {
      engine: 'claude-code',
      phase: 'call',
      toolName: 'Write',
      toolCallId: 'call-write',
      input: { content: 'z'.repeat(2_000_000) },
    }, undefined);
    expect(retention.stats.entries).toBe(0);

    await withRetention.run('session-bad-path', event({
      engine: 'pi',
      retained: { token: '1111222233334444', chars: 6, file: outsideFile },
    } as unknown as ToolLifecycleEvent), undefined);
    expect(retention.meta('1111222233334444')).toBeUndefined();

    const symlinkPath = join(root, '5555666677778888.txt');
    try {
      symlinkSync(outsideFile, symlinkPath);
      await withRetention.run('session-symlink', event({
        engine: 'pi',
        retained: { token: '5555666677778888', chars: 6, file: symlinkPath },
      } as unknown as ToolLifecycleEvent), undefined);
      expect(retention.meta('5555666677778888')).toBeUndefined();
    } catch { }
  });

  it('skips local retention when result length falls outside resultFilter and deletes filtered transfer files', async () => {
    const { control, run } = base(true);
    const root = tempDir('cindy-retention-filter-');
    const { existsSync, writeFileSync: write } = await import('node:fs');
    const retention = createToolResultRetention();
    const withRetention = withRetainedToolResults(
      { ...control, resultFilter: () => ({ minChars: 10, maxChars: 500_000 }) },
      retention,
      { rootDir: root, readOwnerId: () => 'owner-a' },
    );
    expect(withRetention.resultFilter?.('s')).toEqual({ minChars: 10, maxChars: 500_000 });
    await withRetention.run('s', event({ result: { content: [{ type: 'text', text: 'x'.repeat(2_000_000) }], isError: false } }), undefined);
    expect(retention.stats.entries).toBe(0);
    expect(run).not.toHaveBeenCalled();
    const transferFile = join(root, 'aaaa1111bbbb2222.txt');
    write(transferFile, Buffer.from('y'.repeat(600_000), 'utf16le'));
    await withRetention.run('s', event({
      engine: 'pi',
      retained: { token: 'aaaa1111bbbb2222', chars: 600_000, file: transferFile },
    } as unknown as ToolLifecycleEvent), undefined);
    expect(existsSync(transferFile)).toBe(false);
    expect(retention.meta('aaaa1111bbbb2222')).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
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

  it('prunes revoked companion deliveries before the per-plugin alias cap so live deliveries keep their aliases', () => {
    const root = tempDir('cindy-retention-alias-prune-');
    const file = join(root, 'ab12cd34ef567890.txt');
    writeFileSync(file, Buffer.from('shared-original', 'utf16le'));
    const retention = createToolResultRetention();
    retention.put('ab12cd34ef567890', {
      sessionId: 's1', toolUseId: 'c1', file, chars: 15, point: 'will-model-request',
    });
    const live = retention.bindCompanionReader('ab12cd34ef567890', {
      grant: 'grant-shared', pluginId: 'dashboard', isCurrent: async () => true, isGrantCurrent: () => true,
    })!;
    const revoked: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const alias = retention.bindCompanionReader('ab12cd34ef567890', {
        grant: 'grant-shared',
        pluginId: 'dashboard',
        isCurrent: async () => true,
        isGrantCurrent: () => false,
      })!;
      revoked.push(alias);
    }
    expect(retention.companionReader(live)?.token).toBe('ab12cd34ef567890');
    expect(retention.companionReader(revoked[19])?.token).toBe('ab12cd34ef567890');
    revoked.slice(0, 19).forEach((alias) => expect(retention.companionReader(alias)).toBeUndefined());
  });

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
    } catch { }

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
