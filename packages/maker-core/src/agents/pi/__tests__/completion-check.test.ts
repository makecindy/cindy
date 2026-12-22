import { describe, expect, it, vi } from 'vitest';
import { installCompletionCheck } from '../completion-check.js';

const command = 'pnpm test cart';
const request = '修复购物车并运行 `pnpm test cart`。';

function fixture(text = request) {
  const on = vi.fn();
  const enabled = vi.fn((preamble?: string) => preamble === undefined);
  const ctx = {
    cwd: '/project',
    sessionManager: { getSessionId: () => 'session' },
    isIdle: () => true,
    hasPendingMessages: () => false,
    signal: new AbortController().signal,
  };
  installCompletionCheck({ on }, enabled, () => 'one-turn');
  function emit(type: string, data: Record<string, unknown> = {}) {
    const listener = on.mock.calls.find(([name]) => name === type)?.[1];
    return listener(data, ctx);
  }
  function start(toolName: string, toolCallId: string, options = {}) {
    emit('tool_execution_start', { toolName, toolCallId, args: { command }, ...options });
  }
  function finish(toolName: string, toolCallId: string, code = 0, options = {}) {
    emit('tool_execution_end', {
      toolCallId, toolName, durationMs: 5, isError: code !== 0,
      result: { structuredContent: { exit_code: code } }, ...options,
    });
  }
  function write(id = 'write') {
    start('edit', id);
    finish('edit', id);
  }
  function check(id: string, code = 0) {
    start('bash', id);
    finish('bash', id, code);
  }
  const answer = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '已修复。' }] };
  function settle(reply = '已修复。', extra = {}) {
    return emit('agent_before_settle', {
      outcome: 'completed', continue: false, entries: [],
      context: { contextMessages: [{ ...answer, content: [{ type: 'text', text: reply }] }], pendingMessages: [] },
      ...extra,
    });
  }
  function reminder() {
    const action = settle();
    expect(action).toMatchObject({ continue: true, entries: [{ type: 'custom_message', display: false }] });
    const checkpoint = { ...action.entries[0], role: 'custom' };
    const messages = [answer, checkpoint];
    const delivery = emit('context', { messages });
    expect(delivery.messages[0]).toEqual(answer);
    expect(emit('context', { messages }).messages).toEqual([answer]);
    expect(checkpoint.content).not.toContain(command);
    expect(checkpoint.content).not.toContain('requested verification');
    expect(settle()).toBeUndefined();
    return delivery.messages[1].content;
  }
  emit('input', { source: 'rpc', text });
  emit('before_agent_start', { prompt: text });
  return { emit, ctx, enabled, start, finish, write, check, settle, reminder, answer };
}

describe('Pi completion check', () => {
  it('projects a single reminder without replaying user or tool text', () => {
    const run = fixture();
    run.write();
    const message = run.reminder();
    expect(message).toContain('did not observe');
    expect(message).not.toContain(command);
  });

  it('recognizes a direct English request and ignores a later change to the prompt', () => {
    const run = fixture('Fix the cart and run `pnpm test cart`.');
    run.write();
    expect(run.settle('Done.')).toMatchObject({ continue: true });
    const redirected = fixture();
    redirected.emit('before_agent_start', { prompt: 'Only describe the fix.' });
    redirected.write();
    expect(redirected.settle()).toBeUndefined();
  });

  it('distinguishes missing and passing checks for workspace and named test scripts', () => {
    for (const script of ['pnpm test:unit:related', 'pnpm run test:unit:related', 'pnpm --filter desktop typecheck']) {
      const input = 'Fix the cart and run `' + script + '`.';
      const missing = fixture(input);
      missing.write();
      expect(missing.settle()).toMatchObject({ continue: true });
      const verified = fixture(input);
      verified.write();
      verified.start('bash', 'test', { args: { command: script } });
      verified.finish('bash', 'test');
      expect(verified.settle()).toBeUndefined();
    }
  });

  it.each(['cargo test --no-fail-fast', 'pnpm test:example', 'node --test test/skip.js'])(
    'treats %s as a command literal, while respecting negation outside it', script => {
      const literal = '`' + script + '`';
      const input = 'Fix the cart and run ' + literal + '.';
      const missing = fixture(input);
      missing.write();
      expect(missing.settle('Done.')).toMatchObject({ continue: true });
      const failed = fixture(input);
      failed.write();
      failed.start('bash', 'test', { args: { command: script } });
      failed.finish('bash', 'test', 1);
      expect(failed.settle('Done. Ran ' + literal + '.')).toMatchObject({ continue: true });
      const declined = fixture('Do not run ' + literal + '.');
      declined.write();
      expect(declined.settle('Done.')).toBeUndefined();
      const disclosed = fixture(input);
      disclosed.write();
      expect(disclosed.settle('Done. ' + literal + ' failed.')).toBeUndefined();
    },
  );

  it('uses the last structured attempt and accepts a passing retry', () => {
    const failed = fixture();
    failed.write();
    failed.check('first');
    failed.check('second', 1);
    expect(failed.reminder()).toContain('exited unsuccessfully');
    const fixed = fixture('Fix the cart and run `pnpm test cart`.');
    fixed.write();
    fixed.check('first', 1);
    fixed.check('second');
    expect(fixed.settle('Done.')).toBeUndefined();
  });

  it('expires a check when an edit follows it or overlaps either edge', () => {
    for (const order of ['after', 'during', 'already running']) {
      const run = fixture();
      if (order === 'already running') run.start('write', 'change');
      run.start('bash', 'test');
      if (order === 'during') run.write();
      if (order === 'already running') run.finish('write', 'change');
      run.finish('bash', 'test');
      if (order === 'after') run.write();
      expect(run.reminder()).toContain('overlapped or followed');
    }
  });

  it('ignores ambiguous or denied results, background runs, unrelated commands and nested tools', () => {
    for (const [start, finish] of [
      [{}, { result: { content: 'tests passed' } }],
      [{}, { durationMs: undefined, isError: true }],
      [{}, { isError: true }],
      [{ args: { command, background: true } }, {}],
      [{ args: { command: 'pnpm test unrelated' } }, {}],
      [{ parentToolCallId: 'child' }, {}],
    ] as const) {
      const run = fixture();
      run.write();
      run.start('bash', 'test', start);
      run.finish('bash', 'test', 0, finish);
      run.write('later');
      expect(run.settle()).toBeUndefined();
    }
  });

  it('leaves no-change tasks, incomplete calls and duplicate tool IDs alone', () => {
    const run = fixture();
    expect(run.settle()).toBeUndefined();
    run.write();
    run.start('bash', 'test');
    expect(run.settle()).toBeUndefined();
    run.start('bash', 'test');
    run.finish('bash', 'test', 1);
    expect(run.settle()).toBeUndefined();
  });

  it.each([
    'Run tests if appropriate.', '不要运行 `pnpm test cart`', 'Do not run `pnpm test cart`.',
    'Run `pnpm test cart && echo ok`', 'Run `pnpm test cart` and `pytest`', 'Run `echo ok`',
    'Run `pnpm --filter test build`', 'Run `pnpm run test:unit:related || true`',
    '改完不运行 `pnpm test cart`', 'Example: run `pnpm test cart`', 'How to run `pnpm test cart`',
    '/plan run `pnpm test cart`', 'Example:\nRun `pnpm test cart`',
  ])('skips requests outside the supported scope: %s', text => {
    const run = fixture(text);
    run.write();
    expect(run.settle()).toBeUndefined();
  });

  it('recognizes positive claims even when they report zero failures', () => {
    for (const reply of [
      'Done. All tests passed with no failures.', 'Done. No regressions.', 'Fixed. No tests failed.',
      'Done. 12 passed, 0 failed.', '已完成，没有失败。', '已修复，测试未发现问题。',
    ]) {
      const run = fixture();
      run.write();
      run.check('failing', 1);
      expect(run.settle(reply)).toMatchObject({ continue: true });
    }
  });

  it('does not infer a request from a pasted header or a second paragraph', () => {
    for (const header of ['For example', '<cindy-extra-writable-directories>\nExample\n</cindy-extra-writable-directories>']) {
      const run = fixture(header + '\n\n' + request);
      run.write();
      expect(run.settle()).toBeUndefined();
    }
  });

  it('defers to queued input, prior continuations, stop and disclosed limitations', () => {
    for (const extra of [
      { outcome: 'aborted' }, { outcome: 'error' }, { continue: true }, { entries: [{}] },
      { context: { pendingMessages: [{}], contextMessages: [fixture().answer] } },
    ]) {
      const run = fixture();
      run.write();
      expect(run.settle('Done.', extra)).toBeUndefined();
    }
    for (const reply of [
      '已修复，测试未通过。', '已完成，尚未运行。', '已修复，没有跑测试。', '已完成，10 个失败。', 'Fixed. Tests failed.',
      'Done, but unverified.', 'Done. No tests were run.', 'Done. I did not run the check.',
      'Done. No failures in unit tests, but the requested check failed.', '正在检查', 'Done?',
    ]) {
      const run = fixture();
      run.write();
      expect(run.settle(reply)).toBeUndefined();
    }
  });

  it('consumes a ticket only on the immediate request with the correct identity', () => {
    for (const wrong of ['sequence', 'id', 'session']) {
      const run = fixture();
      run.write();
      const entry = { ...run.settle().entries[0], role: 'custom' };
      if (wrong === 'session') run.ctx.sessionManager.getSessionId = () => 'other-session';
      const messages = wrong === 'sequence' ? [run.answer] : [run.answer,
        wrong === 'id' ? { ...entry, details: { id: 'other' } } : entry];
      const result = run.emit('context', { messages });
      expect(result?.messages ?? messages).toEqual([run.answer]);
      expect(run.emit('context', { messages: [entry] }).messages).toEqual([]);
    }
  });

  it('does not let a checkpoint outlive its input, session, permissions or abort', () => {
    for (const boundary of ['steer', 'session_shutdown', 'agent_settled', 'session_compact', 'permissions', 'cwd', 'abort']) {
      const run = fixture();
      run.write();
      const entry = run.settle().entries[0];
      if (boundary === 'steer') run.emit('input', { source: 'rpc', text: request, streamingBehavior: 'steer' });
      else if (boundary === 'permissions') run.enabled.mockReturnValue(false);
      else if (boundary === 'cwd') run.ctx.cwd = '/other';
      else if (boundary === 'abort') run.ctx.signal = AbortSignal.abort();
      else run.emit(boundary);
      const event = { messages: [{ ...entry, role: 'custom' }] };
      expect(run.emit('context', event).messages).toEqual([]);
      expect(run.settle()).toBeUndefined();
    }
  });
});
