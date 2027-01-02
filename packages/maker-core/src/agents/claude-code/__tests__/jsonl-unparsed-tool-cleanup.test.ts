import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  cleanupClaudeJsonlUnparsedToolBlocksText,
  cleanupClaudeSessionJsonlUnparsedToolBlocks,
} from '../jsonl-unparsed-tool-cleanup.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function entry(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

function assistantLine(
  uuid: string,
  blocks: unknown[],
  extra: Record<string, unknown> = {},
): string {
  return entry({
    type: 'assistant',
    uuid,
    ...(extra.parentUuid ? { parentUuid: extra.parentUuid } : {}),
    ...(extra.parent_tool_use_id ? { parent_tool_use_id: extra.parent_tool_use_id } : {}),
    message: { role: 'assistant', content: blocks },
  });
}

function userLine(
  uuid: string,
  blocks: unknown[],
  extra: Record<string, unknown> = {},
): string {
  return entry({
    type: 'user',
    uuid,
    ...(extra.parentUuid ? { parentUuid: extra.parentUuid } : {}),
    ...(extra.sourceToolAssistantUUID ? { sourceToolAssistantUUID: extra.sourceToolAssistantUUID } : {}),
    ...(extra.parent_tool_use_id ? { parent_tool_use_id: extra.parent_tool_use_id } : {}),
    ...(extra.toolUseResult !== undefined ? { toolUseResult: extra.toolUseResult } : {}),
    message: { role: 'user', content: blocks },
  });
}

function unparsedToolUse(id: string, name = 'Bash'): Record<string, unknown> {
  return {
    type: 'tool_use',
    id,
    name,
    input: { __unparsedToolInput: { raw: '{"command":"echo hi', len: 19 } },
  };
}

function validToolUse(id: string, name = 'Bash', input: Record<string, unknown> = { command: 'echo hi' }): Record<string, unknown> {
  return { type: 'tool_use', id, name, input };
}

function parseFailureResult(toolUseId: string): Record<string, unknown> {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    is_error: true,
    content: '<tool_use_error>InputValidationError: Bash was called with input that could not be parsed as JSON.\n'
      + 'You sent (first 19 of 19 bytes): {"command":"echo hi\n'
      + 'Common causes: unescaped backslashes in file paths (use / or \\\\), unescaped control characters, or truncated output. Retry with valid JSON.</tool_use_error>',
  };
}

function schemaFailureResult(toolUseId: string): Record<string, unknown> {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    is_error: true,
    content: '<tool_use_error>InputValidationError: Bash failed due to the following issue:\n'
      + 'The parameter `command` type is expected as `string` but provided as `number`</tool_use_error>',
  };
}

function parseLines(text: string): Array<Record<string, unknown>> {
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function contentOf(item: Record<string, unknown>): Array<Record<string, unknown>> {
  return (item.message as Record<string, unknown>).content as Array<Record<string, unknown>>;
}

describe('cleanupClaudeJsonlUnparsedToolBlocksText', () => {
  it('keeps a successful log read after a broken call with the same ID', () => {
    const success = { ...parseFailureResult('a'), is_error: false };
    const text = [
      assistantLine('broken', [unparsedToolUse('a')]),
      userLine('error', [parseFailureResult('a')]),
      assistantLine('read', [validToolUse('a', 'Read', { file_path: 'log' })]),
      userLine('result', [success]),
    ].join('\n');
    const kept = parseLines(cleanupClaudeJsonlUnparsedToolBlocksText(text).text);
    expect(kept.map((line) => line.uuid)).toEqual(['read', 'result']);
    expect(contentOf(kept[1]!)).toEqual([success]);
  });

  it('keeps an error result from a later valid call that reuses the same tool ID', () => {
    const laterError = parseFailureResult('a');
    const text = [
      assistantLine('broken', [unparsedToolUse('a')]),
      userLine('error_broken', [parseFailureResult('a')]),
      assistantLine('retry_valid', [validToolUse('a', 'Bash', { command: 'cat validation.log' })]),
      userLine('error_valid', [laterError]),
    ].join('\n');
    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(1);
    const kept = parseLines(result.text);
    expect(kept.map((line) => line.uuid)).toEqual(['retry_valid', 'error_valid']);
    expect(contentOf(kept[1]!)).toEqual([laterError]);
  });

  it('does not delete a subagent error result when only a main-agent call with the same ID was unparsed', () => {
    const childError = parseFailureResult('a');
    const text = [
      assistantLine('broken_main', [unparsedToolUse('a')]),
      userLine('error_main', [parseFailureResult('a')]),
      assistantLine('valid_child', [validToolUse('a')], { parent_tool_use_id: 'parent_1' }),
      userLine('error_child', [childError], { parentUuid: 'valid_child', parent_tool_use_id: 'parent_1' }),
    ].join('\n');
    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(1);
    const kept = parseLines(result.text);
    expect(kept.map((line) => line.uuid)).toEqual(['valid_child', 'error_child']);
    expect(contentOf(kept[1]!)).toEqual([childError]);
  });

  it('conservatively keeps a validation error when the same assistant contains both unparsed and valid calls with the same ID', () => {
    const errBlock = parseFailureResult('a');
    const text = [
      assistantLine('a_mixed_same_id', [unparsedToolUse('a'), validToolUse('a')], { parentUuid: 'u0' }),
      userLine('u_mixed_same_id', [errBlock], {
        parentUuid: 'a_mixed_same_id',
        sourceToolAssistantUUID: 'a_mixed_same_id',
      }),
    ].join('\n');
    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(0);
    const kept = parseLines(result.text);
    expect(contentOf(kept[0]!)).toEqual([validToolUse('a')]);
    expect(contentOf(kept[1]!)).toEqual([errBlock]);
  });

  it('ignores api-request-blob assistant copies when matching reused tool IDs', () => {
    const errBlock = parseFailureResult('a');
    const text = [
      entry({
        type: 'api-request-blob',
        uuid: 'blob_1',
        message: { role: 'assistant', content: [unparsedToolUse('a')] },
      }),
      assistantLine('a_valid', [validToolUse('a')], { parentUuid: 'u0' }),
      userLine('u_valid_err', [errBlock]),
    ].join('\n');
    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedBlobCount).toBe(1);
    expect(result.removedToolUseCount).toBe(0);
    expect(result.removedToolResultCount).toBe(0);
    const kept = parseLines(result.text);
    expect(kept.map((line) => line.uuid)).toEqual(['a_valid', 'u_valid_err']);
  });

  it('removes the unparsed tool_use and its paired parse-failure result, relinks parentUuid, and stays idempotent', () => {
    const text = [
      userLine('u0', [{ type: 'text', text: 'run it' }]),
      assistantLine('a_ok', [validToolUse('toolu_ok')], { parentUuid: 'u0' }),
      userLine('u_ok', [{ type: 'tool_result', tool_use_id: 'toolu_ok', is_error: false, content: 'hi' }], {
        parentUuid: 'a_ok',
        sourceToolAssistantUUID: 'a_ok',
      }),
      assistantLine('a_bad', [unparsedToolUse('toolu_bad')], { parentUuid: 'u_ok' }),
      userLine('u_bad', [parseFailureResult('toolu_bad')], {
        parentUuid: 'a_bad',
        sourceToolAssistantUUID: 'a_bad',
        toolUseResult: 'InputValidationError: JSON parse failed (19 bytes)',
      }),
      assistantLine('a_after', [{ type: 'text', text: 'after' }], { parentUuid: 'u_bad' }),
      entry({
        type: 'api-request-blob',
        sessionId: 's1',
        hash: 'blob-bad',
        message: { role: 'user', content: [parseFailureResult('toolu_bad')] },
      }),
      entry({
        type: 'api-request-blob',
        sessionId: 's1',
        hash: 'blob-ok',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ok', content: 'hi' }] },
      }),
    ].join('\n') + '\n';

    const first = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(first.changed).toBe(true);
    expect(first.skipped).toBe(false);
    expect(first.removedToolUseCount).toBe(1);
    expect(first.removedToolResultCount).toBe(1);
    expect(first.removedBlobCount).toBe(1);
    expect(first.text).not.toContain('__unparsedToolInput');
    expect(first.text).not.toContain('could not be parsed as JSON');
    expect(first.text).not.toContain('blob-bad');

    const entries = parseLines(first.text);
    expect(entries.map((item) => item.type)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'api-request-blob',
    ]);
    expect(contentOf(entries[1]).map((block) => block.id)).toEqual(['toolu_ok']);
    expect(contentOf(entries[2]).map((block) => block.tool_use_id)).toEqual(['toolu_ok']);
    expect(entries[3]).toMatchObject({ type: 'assistant', uuid: 'a_after', parentUuid: 'u_ok' });
    expect(entries[4]).toMatchObject({ type: 'api-request-blob', hash: 'blob-ok' });

    const second = cleanupClaudeJsonlUnparsedToolBlocksText(first.text);
    expect(second.changed).toBe(false);
    expect(second.skipped).toBe(true);
    expect(second.text).toBe(first.text);
  });

  it('keeps real schema validation failures and valid tool blocks', () => {
    const text = [
      assistantLine('a_schema', [validToolUse('toolu_schema', 'Bash', { command: 123 })], { parentUuid: 'u0' }),
      userLine('u_schema', [schemaFailureResult('toolu_schema')], {
        parentUuid: 'a_schema',
        sourceToolAssistantUUID: 'a_schema',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(text);
  });

  it('does not pair a parse-failure result with a different source assistant uuid', () => {
    const text = [
      assistantLine('a_bad', [unparsedToolUse('toolu_bad')], { parentUuid: 'u0' }),
      userLine('u_other', [parseFailureResult('toolu_bad')], {
        parentUuid: 'a_other',
        sourceToolAssistantUUID: 'a_other',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(0);
    const entries = parseLines(result.text);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ type: 'user', uuid: 'u_other' });
  });

  it('filters only the unparsed block from a mixed assistant message and removes only its result from a mixed user message', () => {
    const text = [
      assistantLine('a_mixed', [
        { type: 'text', text: 'checking' },
        unparsedToolUse('toolu_bad'),
        validToolUse('toolu_ok'),
      ], { parentUuid: 'u0' }),
      userLine('u_mixed', [
        parseFailureResult('toolu_bad'),
        { type: 'tool_result', tool_use_id: 'toolu_ok', is_error: false, content: 'ok' },
      ], { parentUuid: 'a_mixed', sourceToolAssistantUUID: 'a_mixed' }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(1);
    const entries = parseLines(result.text);
    expect(contentOf(entries[0])).toEqual([
      { type: 'text', text: 'checking' },
      validToolUse('toolu_ok'),
    ]);
    expect(contentOf(entries[1])).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_ok', is_error: false, content: 'ok' },
    ]);
  });

  it('keeps valid subagent tool blocks with parent_tool_use_id while removing an unparsed subagent block', () => {
    const text = [
      assistantLine('a_child', [
        validToolUse('toolu_child_ok'),
        unparsedToolUse('toolu_child_bad'),
      ], { parentUuid: 'u0', parent_tool_use_id: 'toolu_parent' }),
      userLine('u_child', [
        { type: 'tool_result', tool_use_id: 'toolu_child_ok', is_error: false, content: 'ok' },
        parseFailureResult('toolu_child_bad'),
      ], {
        parentUuid: 'a_child',
        sourceToolAssistantUUID: 'a_child',
        parent_tool_use_id: 'toolu_parent',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    const entries = parseLines(result.text);
    expect(contentOf(entries[0]).map((block) => block.id)).toEqual(['toolu_child_ok']);
    expect(contentOf(entries[1]).map((block) => block.tool_use_id)).toEqual(['toolu_child_ok']);
  });

  it('conservatively keeps a chained error result whose parentUuid misses a direct assistant when a valid call reused the same tool_use_id on an interleaved branch', () => {
    const text = [
      assistantLine('a_valid', [validToolUse('toolu_a'), validToolUse('toolu_b')], { parentUuid: 'u0' }),
      userLine('r_b', [{ type: 'tool_result', tool_use_id: 'toolu_b', is_error: false, content: 'ok' }], {
        parentUuid: 'a_valid',
      }),
      assistantLine('a_branch_bad', [unparsedToolUse('toolu_a')], { parentUuid: 'u0' }),
      userLine('r_a', [parseFailureResult('toolu_a')], {
        parentUuid: 'r_b',
      }),
    ].join('\n');

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(0);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_valid', 'r_b', 'r_a']);
    expect(result.text).not.toContain('__unparsedToolInput');

    const crossScopeText = [
      assistantLine('a_main_ok', [validToolUse('toolu_shared')], { parentUuid: 'u0' }),
      assistantLine('a_sub_bad', [unparsedToolUse('toolu_shared'), validToolUse('toolu_sub_other')], {
        parentUuid: 'sub_u0',
        parent_tool_use_id: 'sub_parent',
      }),
      userLine('r_sub_other', [{ type: 'tool_result', tool_use_id: 'toolu_sub_other', is_error: false, content: 'ok' }], {
        parentUuid: 'a_sub_bad',
        parent_tool_use_id: 'sub_parent',
      }),
      userLine('r_sub_bad', [parseFailureResult('toolu_shared')], {
        parentUuid: 'r_sub_other',
        parent_tool_use_id: 'sub_parent',
      }),
    ].join('\n');
    const crossScope = cleanupClaudeJsonlUnparsedToolBlocksText(crossScopeText);
    expect(crossScope.changed).toBe(true);
    expect(crossScope.removedToolUseCount).toBe(1);
    expect(crossScope.removedToolResultCount).toBe(1);
    expect(parseLines(crossScope.text).map((entry) => entry.uuid)).toEqual(['a_main_ok', 'a_sub_bad', 'r_sub_other']);

    const sameScopeReuseText = [
      assistantLine('a_turn1_ok', [validToolUse('toolu_a')], { parentUuid: 'u0' }),
      userLine('r_turn1_ok', [{ type: 'tool_result', tool_use_id: 'toolu_a', is_error: false, content: 'ok' }], {
        parentUuid: 'a_turn1_ok',
      }),
      assistantLine('a_turn2_mix', [unparsedToolUse('toolu_a'), validToolUse('toolu_b')], {
        parentUuid: 'r_turn1_ok',
      }),
      userLine('r_turn2_b', [{ type: 'tool_result', tool_use_id: 'toolu_b', is_error: false, content: 'ok-b' }], {
        parentUuid: 'a_turn2_mix',
      }),
      userLine('r_turn2_a_bad', [parseFailureResult('toolu_a')], {
        parentUuid: 'r_turn2_b',
      }),
      assistantLine('a_turn3', [{ type: 'text', text: 'done' }], { parentUuid: 'r_turn2_a_bad' }),
    ].join('\n');
    const sameScopeReuse = cleanupClaudeJsonlUnparsedToolBlocksText(sameScopeReuseText);
    expect(sameScopeReuse.changed).toBe(true);
    expect(sameScopeReuse.removedToolUseCount).toBe(1);
    expect(sameScopeReuse.removedToolResultCount).toBe(1);
    const sameScopeEntries = parseLines(sameScopeReuse.text);
    expect(sameScopeEntries.map((entry) => entry.uuid)).toEqual([
      'a_turn1_ok',
      'r_turn1_ok',
      'a_turn2_mix',
      'r_turn2_b',
      'a_turn3',
    ]);
    expect((sameScopeEntries[0]!.message as { content: Array<{ id?: string }> }).content.map((b) => b.id)).toEqual(['toolu_a']);
    expect((sameScopeEntries[2]!.message as { content: Array<{ id?: string }> }).content.map((b) => b.id)).toEqual(['toolu_b']);
    expect(sameScopeEntries[4]!.parentUuid).toBe('r_turn2_b');

    const splitAssistantText = [
      assistantLine('a_prev_ok', [validToolUse('toolu_a')], { parentUuid: 'u0' }),
      userLine('r_prev_ok', [{ type: 'tool_result', tool_use_id: 'toolu_a', is_error: false, content: 'ok' }], {
        parentUuid: 'a_prev_ok',
      }),
      assistantLine('a_split_1', [unparsedToolUse('toolu_a')], { parentUuid: 'r_prev_ok' }),
      assistantLine('a_split_2', [validToolUse('toolu_b')], { parentUuid: 'a_split_1' }),
      userLine('r_split_b', [{ type: 'tool_result', tool_use_id: 'toolu_b', is_error: false, content: 'ok-b' }], {
        parentUuid: 'a_split_2',
      }),
      userLine('r_split_a_bad', [parseFailureResult('toolu_a')], {
        parentUuid: 'r_split_b',
      }),
    ].join('\n');
    const splitAssistant = cleanupClaudeJsonlUnparsedToolBlocksText(splitAssistantText);
    expect(splitAssistant.changed).toBe(true);
    expect(splitAssistant.removedToolUseCount).toBe(1);
    expect(splitAssistant.removedToolResultCount).toBe(1);
    expect(parseLines(splitAssistant.text).map((entry) => entry.uuid)).toEqual([
      'a_prev_ok',
      'r_prev_ok',
      'a_split_2',
      'r_split_b',
    ]);

    const promptWalkText = [
      assistantLine('a_old_bad', [unparsedToolUse('toolu_prompt_walk')], { parentUuid: 'u0' }),
      userLine('u_next_prompt', [{ type: 'text', text: 'new turn prompt' }], { parentUuid: 'a_old_bad' }),
      assistantLine('a_later_valid', [validToolUse('toolu_prompt_walk')], { parentUuid: 'u_next_prompt' }),
      userLine('r_later_misparented', [parseFailureResult('toolu_prompt_walk')], {
        parentUuid: 'u_next_prompt',
      }),
    ].join('\n');
    const promptWalk = cleanupClaudeJsonlUnparsedToolBlocksText(promptWalkText);
    expect(promptWalk.removedToolUseCount).toBe(1);
    expect(promptWalk.removedToolResultCount).toBe(0);
    expect(parseLines(promptWalk.text).map((entry) => entry.uuid)).toEqual([
      'u_next_prompt',
      'a_later_valid',
      'r_later_misparented',
    ]);
  });

  it('keeps a malformed tail line while cleaning earlier lines', () => {
    const text = [
      assistantLine('a_bad', [unparsedToolUse('toolu_bad')], { parentUuid: 'u0' }),
      userLine('u_bad', [parseFailureResult('toolu_bad')], {
        parentUuid: 'a_bad',
        sourceToolAssistantUUID: 'a_bad',
      }),
      '{"type":"partial"',
    ].join('\n');

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.keptMalformedTailLine).toBe(true);
    expect(result.text.endsWith('{"type":"partial"')).toBe(true);
    expect(result.text).not.toContain('__unparsedToolInput');
  });
});

describe('cleanupClaudeSessionJsonlUnparsedToolBlocks', () => {
  it('rewrites the session file with a backup and is idempotent', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-unparsed-cleanup-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'session.jsonl');
    const text = [
      userLine('u0', [{ type: 'text', text: 'run it' }]),
      assistantLine('a_bad', [unparsedToolUse('toolu_bad')], { parentUuid: 'u0' }),
      userLine('u_bad', [parseFailureResult('toolu_bad')], {
        parentUuid: 'a_bad',
        sourceToolAssistantUUID: 'a_bad',
      }),
      assistantLine('a_after', [{ type: 'text', text: 'after' }], { parentUuid: 'u_bad' }),
    ].join('\n') + '\n';
    await writeFile(filePath, text, 'utf8');

    const first = await cleanupClaudeSessionJsonlUnparsedToolBlocks(filePath);
    expect(first.changed).toBe(true);
    expect(first.removedToolUseCount).toBe(1);
    expect(first.removedToolResultCount).toBe(1);
    expect(first.backupPath).toBeDefined();
    const rewritten = await readFile(filePath, 'utf8');
    expect(rewritten).not.toContain('__unparsedToolInput');
    expect(rewritten).not.toContain('could not be parsed as JSON');
    const entries = parseLines(rewritten);
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({ type: 'assistant', uuid: 'a_after', parentUuid: 'u0' });
    expect(await readFile(first.backupPath!, 'utf8')).toBe(text);
    const names = await readdir(dir);
    expect(names.filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const second = await cleanupClaudeSessionJsonlUnparsedToolBlocks(filePath);
    expect(second.changed).toBe(false);
    expect(second.skipped).toBe(true);
    expect(await readFile(filePath, 'utf8')).toBe(rewritten);
  });

  it('leaves a clean session file untouched', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-unparsed-clean-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'clean.jsonl');
    const text = [
      assistantLine('a_ok', [validToolUse('toolu_ok')], { parentUuid: 'u0' }),
      userLine('u_ok', [{ type: 'tool_result', tool_use_id: 'toolu_ok', is_error: false, content: 'ok' }], {
        parentUuid: 'a_ok',
        sourceToolAssistantUUID: 'a_ok',
      }),
    ].join('\n') + '\n';
    await writeFile(filePath, text, 'utf8');

    const result = await cleanupClaudeSessionJsonlUnparsedToolBlocks(filePath);
    expect(result.changed).toBe(false);
    expect(result.skipped).toBe(true);
    expect(await readFile(filePath, 'utf8')).toBe(text);
    expect(await readdir(dir)).toEqual(['clean.jsonl']);
  });
});
