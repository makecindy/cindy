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

  it('removes an earlier unparsed result and keeps a later valid reused result when both calls precede their results', () => {
    const laterError = parseFailureResult('a');
    const text = [
      assistantLine('broken', [unparsedToolUse('a')]),
      assistantLine('retry_valid', [validToolUse('a', 'Bash', { command: 'cat validation.log' })]),
      userLine('error_broken', [parseFailureResult('a')]),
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

  it('reuses the first pairing when a user tool_result message is replayed for parallel duplicate IDs', () => {
    const text = [
      assistantLine('a_par', [unparsedToolUse('toolu_dup'), validToolUse('toolu_dup')], { parentUuid: 'u0' }),
      userLine('u_fail', [parseFailureResult('toolu_dup')], {
        parentUuid: 'a_par',
        sourceToolAssistantUUID: 'a_par',
      }),
      userLine('u_fail', [parseFailureResult('toolu_dup')], {
        parentUuid: 'a_par',
        sourceToolAssistantUUID: 'a_par',
      }),
      userLine('u_valid', [parseFailureResult('toolu_dup')], {
        parentUuid: 'a_par',
        sourceToolAssistantUUID: 'a_par',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(2);
    const entries = parseLines(result.text);
    expect(entries).toHaveLength(2);
    expect(contentOf(entries[0])).toEqual([validToolUse('toolu_dup')]);
    expect(entries[1]).toMatchObject({ uuid: 'u_valid' });
    expect(contentOf(entries[1])).toEqual([parseFailureResult('toolu_dup')]);
  });

  it('pairs a retry result with the latest unparsed call when an earlier valid call was orphaned', () => {
    const text = [
      assistantLine('a_orphan', [validToolUse('toolu_retry')], { parentUuid: 'u0' }),
      assistantLine('a_retry_bad', [unparsedToolUse('toolu_retry')], { parentUuid: 'a_orphan' }),
      userLine('u_retry_fail', [parseFailureResult('toolu_retry')], { parentUuid: 'u_other' }),
      assistantLine('a_later', [validToolUse('toolu_retry')], { parentUuid: 'u_retry_fail' }),
      userLine('u_later_ok', [{ type: 'tool_result', tool_use_id: 'toolu_retry', is_error: false, content: 'ok' }], {
        parentUuid: 'u_other',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(1);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_orphan', 'a_later', 'u_later_ok']);
  });

  it('ignores api-request-blob assistant copies when pairing reused tool_use results', () => {
    const text = [
      JSON.stringify({
        type: 'api-request-blob',
        uuid: 'blob_1',
        message: { role: 'assistant', content: [unparsedToolUse('toolu_blob_dup')] },
      }),
      assistantLine('a_valid', [validToolUse('toolu_blob_dup')], { parentUuid: 'u0' }),
      userLine('u_valid_err', [parseFailureResult('toolu_blob_dup')], { parentUuid: 'u_other' }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedBlobCount).toBe(1);
    expect(result.removedToolUseCount).toBe(0);
    expect(result.removedToolResultCount).toBe(0);
    const entries = parseLines(result.text);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ uuid: 'a_valid' });
    expect(entries[1]).toMatchObject({ uuid: 'u_valid_err' });
  });

  it('pairs a complete replayed result batch by ordinal even after individual results consumed both calls', () => {
    const validErr = parseFailureResult('toolu_batch');
    const text = [
      assistantLine('a_batch', [unparsedToolUse('toolu_batch'), validToolUse('toolu_batch')], { parentUuid: 'u0' }),
      userLine('u_single_1', [parseFailureResult('toolu_batch')], {
        parentUuid: 'a_batch',
        sourceToolAssistantUUID: 'a_batch',
      }),
      userLine('u_single_2', [validErr], {
        parentUuid: 'a_batch',
        sourceToolAssistantUUID: 'a_batch',
      }),
      userLine('u_batch_copy', [parseFailureResult('toolu_batch'), validErr], {
        parentUuid: 'a_batch',
        sourceToolAssistantUUID: 'a_batch',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(2);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_batch', 'u_single_2', 'u_batch_copy']);
    expect(contentOf(entries[2]!)).toEqual([validErr]);
  });

  it('does not shift remaining-result pairing when an unmatched tool_result is replayed', () => {
    const text = [
      userLine('u_dangling', [{ type: 'tool_result', tool_use_id: 'toolu_shift', is_error: false, content: 'stale' }]),
      userLine('u_dangling', [{ type: 'tool_result', tool_use_id: 'toolu_shift', is_error: false, content: 'stale' }]),
      assistantLine('a_orphan', [validToolUse('toolu_shift')], { parentUuid: 'u_dangling' }),
      assistantLine('a_bad', [unparsedToolUse('toolu_shift')], { parentUuid: 'a_orphan' }),
      userLine('u_bad_err', [parseFailureResult('toolu_shift')], { parentUuid: 'u_other' }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(1);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['u_dangling', 'u_dangling', 'a_orphan']);
  });

  it('does not let an out-of-order non-validation error steal an unparsed call in fallback pairing', () => {
    const text = [
      assistantLine('a_orphan', [validToolUse('toolu_ooo')], { parentUuid: 'u0' }),
      assistantLine('a_bad', [unparsedToolUse('toolu_ooo')], { parentUuid: 'a_orphan' }),
      assistantLine('a_valid', [validToolUse('toolu_ooo')], { parentUuid: 'a_bad' }),
      userLine('u_valid_err', [{ type: 'tool_result', tool_use_id: 'toolu_ooo', is_error: true, content: 'Command failed' }], {
        parentUuid: 'u_other',
      }),
      userLine('u_bad_err', [parseFailureResult('toolu_ooo')], { parentUuid: 'u_other' }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(1);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_orphan', 'a_valid', 'u_valid_err']);
  });

  it('preserves unparsed calls when an out-of-order valid result arrives first with sourceToolAssistantUUID', () => {
    const success = { type: 'tool_result', tool_use_id: 'toolu_src_ooo', is_error: false, content: 'ok' };
    const text = [
      assistantLine('a_par_ooo', [unparsedToolUse('toolu_src_ooo'), validToolUse('toolu_src_ooo')], { parentUuid: 'u0' }),
      userLine('u_valid_first', [success], {
        parentUuid: 'a_par_ooo',
        sourceToolAssistantUUID: 'a_par_ooo',
      }),
      userLine('u_bad_second', [parseFailureResult('toolu_src_ooo')], {
        parentUuid: 'a_par_ooo',
        sourceToolAssistantUUID: 'a_par_ooo',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(1);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_par_ooo', 'u_valid_first']);
    expect(contentOf(entries[0]!)).toEqual([validToolUse('toolu_src_ooo')]);
    expect(contentOf(entries[1]!)).toEqual([success]);
  });

  it('matches a new-UUID copy of an unparsed parse-failure result by signature after all calls are consumed', () => {
    const success = { type: 'tool_result', tool_use_id: 'toolu_sig', is_error: false, content: 'ok' };
    const text = [
      assistantLine('a_sig', [unparsedToolUse('toolu_sig'), validToolUse('toolu_sig')], { parentUuid: 'u0' }),
      userLine('u_sig_fail', [parseFailureResult('toolu_sig')], {
        parentUuid: 'a_sig',
        sourceToolAssistantUUID: 'a_sig',
      }),
      userLine('u_sig_ok', [success], {
        parentUuid: 'a_sig',
        sourceToolAssistantUUID: 'a_sig',
      }),
      userLine('u_sig_fail_copy_new_uuid', [parseFailureResult('toolu_sig')], {
        parentUuid: 'a_sig',
        sourceToolAssistantUUID: 'a_sig',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(2);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_sig', 'u_sig_ok']);
    expect(contentOf(entries[1]!)).toEqual([success]);
  });

  it('honors valid-result preference and established signatures for reversed complete result batches', () => {
    const success = { type: 'tool_result', tool_use_id: 'toolu_rev', is_error: false, content: 'ok' };
    const text = [
      assistantLine('a_rev', [unparsedToolUse('toolu_rev'), validToolUse('toolu_rev')], { parentUuid: 'u0' }),
      userLine('u_rev_first', [success, parseFailureResult('toolu_rev')], {
        parentUuid: 'a_rev',
        sourceToolAssistantUUID: 'a_rev',
      }),
      userLine('u_rev_copy', [success, parseFailureResult('toolu_rev')], {
        parentUuid: 'a_rev',
        sourceToolAssistantUUID: 'a_rev',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(2);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_rev', 'u_rev_first', 'u_rev_copy']);
    expect(contentOf(entries[0]!)).toEqual([validToolUse('toolu_rev')]);
    expect(contentOf(entries[1]!)).toEqual([success]);
    expect(contentOf(entries[2]!)).toEqual([success]);
  });

  it('preserves an ambiguous new-UUID error copy when both unparsed and valid calls emitted identical signatures', () => {
    const identicalErr = parseFailureResult('toolu_ambig');
    const text = [
      assistantLine('a_ambig', [unparsedToolUse('toolu_ambig'), validToolUse('toolu_ambig')], { parentUuid: 'u0' }),
      userLine('u_ambig_1', [identicalErr], {
        parentUuid: 'a_ambig',
        sourceToolAssistantUUID: 'a_ambig',
      }),
      userLine('u_ambig_2', [identicalErr], {
        parentUuid: 'a_ambig',
        sourceToolAssistantUUID: 'a_ambig',
      }),
      userLine('u_ambig_copy', [identicalErr], {
        parentUuid: 'a_ambig',
        sourceToolAssistantUUID: 'a_ambig',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(1);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_ambig', 'u_ambig_2', 'u_ambig_copy']);
    expect(contentOf(entries[2]!)).toEqual([identicalErr]);
  });

  it('removes a new-UUID copy of an unparsed parse failure arriving before the valid call result', () => {
    const success = { type: 'tool_result', tool_use_id: 'toolu_early_copy', is_error: false, content: 'ok' };
    const text = [
      assistantLine('a_ec', [unparsedToolUse('toolu_early_copy'), validToolUse('toolu_early_copy')], { parentUuid: 'u0' }),
      userLine('u_ec_fail_1', [parseFailureResult('toolu_early_copy')], {
        parentUuid: 'a_ec',
        sourceToolAssistantUUID: 'a_ec',
      }),
      userLine('u_ec_fail_copy', [parseFailureResult('toolu_early_copy')], {
        parentUuid: 'a_ec',
        sourceToolAssistantUUID: 'a_ec',
      }),
      userLine('u_ec_ok', [success], {
        parentUuid: 'a_ec',
        sourceToolAssistantUUID: 'a_ec',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(2);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_ec', 'u_ec_ok']);
    expect(contentOf(entries[1]!)).toEqual([success]);
  });

  it('removes a new-UUID copy of an unparsed parse failure before a later valid result in scoped fallback', () => {
    const success = { type: 'tool_result', tool_use_id: 'toolu_scope_copy', is_error: false, content: 'ok' };
    const text = [
      assistantLine('a_sc_1', [unparsedToolUse('toolu_scope_copy')], { parentUuid: 'u0' }),
      assistantLine('a_sc_2', [validToolUse('toolu_scope_copy')], { parentUuid: 'a_sc_1' }),
      userLine('u_sc_fail_1', [parseFailureResult('toolu_scope_copy')], { parentUuid: 'u_other' }),
      userLine('u_sc_fail_copy', [parseFailureResult('toolu_scope_copy')], { parentUuid: 'u_other' }),
      userLine('u_sc_ok', [success], { parentUuid: 'u_other' }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(2);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_sc_2', 'u_sc_ok']);
    expect(contentOf(entries[1]!)).toEqual([success]);
  });

  it('does not delete a valid validation error in an ambiguous out-of-order complete batch', () => {
    const success = { type: 'tool_result', tool_use_id: 'toolu_ooo_batch', is_error: false, content: 'ok' };
    const validErr = {
      ...parseFailureResult('toolu_ooo_batch'),
      content: '<tool_use_error>InputValidationError: Bash was called with input that could not be parsed as JSON.\nvalid-call-log</tool_use_error>',
    };
    const text = [
      assistantLine(
        'a_ooo_batch',
        [unparsedToolUse('toolu_ooo_batch'), validToolUse('toolu_ooo_batch'), validToolUse('toolu_ooo_batch')],
        { parentUuid: 'u0' },
      ),
      userLine('u_ooo_batch', [success, validErr, parseFailureResult('toolu_ooo_batch')], {
        parentUuid: 'a_ooo_batch',
        sourceToolAssistantUUID: 'a_ooo_batch',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(0);
    const entries = parseLines(result.text);
    expect(contentOf(entries[1]!)).toContainEqual(validErr);
  });

  it('removes the unparsed entry from a complete replay batch even when only the unparsed call was previously consumed', () => {
    const validErr = parseFailureResult('toolu_partial_replay');
    const text = [
      assistantLine('a_pr', [unparsedToolUse('toolu_partial_replay'), validToolUse('toolu_partial_replay')], { parentUuid: 'u0' }),
      userLine('u_pr_single', [parseFailureResult('toolu_partial_replay')], {
        parentUuid: 'a_pr',
        sourceToolAssistantUUID: 'a_pr',
      }),
      userLine('u_pr_batch', [parseFailureResult('toolu_partial_replay'), validErr], {
        parentUuid: 'a_pr',
        sourceToolAssistantUUID: 'a_pr',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(2);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_pr', 'u_pr_batch']);
    expect(contentOf(entries[1]!)).toEqual([validErr]);
  });

  it('does not let duplicated future successes inflate valid-call reservation and delete a valid validation error', () => {
    const success = { type: 'tool_result', tool_use_id: 'toolu_dup_ok', is_error: false, content: 'ok' };
    const validErr = parseFailureResult('toolu_dup_ok');
    const text = [
      assistantLine(
        'a_dup_ok',
        [validToolUse('toolu_dup_ok'), unparsedToolUse('toolu_dup_ok'), validToolUse('toolu_dup_ok')],
        { parentUuid: 'u0' },
      ),
      userLine('u_valid_err', [validErr], {
        parentUuid: 'a_dup_ok',
        sourceToolAssistantUUID: 'a_dup_ok',
      }),
      userLine('u_ok_1', [success], {
        parentUuid: 'a_dup_ok',
        sourceToolAssistantUUID: 'a_dup_ok',
      }),
      userLine('u_ok_copy', [success], {
        parentUuid: 'a_dup_ok',
        sourceToolAssistantUUID: 'a_dup_ok',
      }),
    ].join('\n') + '\n';

    const result = cleanupClaudeJsonlUnparsedToolBlocksText(text);
    expect(result.changed).toBe(true);
    expect(result.removedToolUseCount).toBe(1);
    expect(result.removedToolResultCount).toBe(0);
    const entries = parseLines(result.text);
    expect(entries.map((entry) => entry.uuid)).toEqual(['a_dup_ok', 'u_valid_err', 'u_ok_1', 'u_ok_copy']);
    expect(contentOf(entries[1]!)).toEqual([validErr]);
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
