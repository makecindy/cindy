import { describe, expect, it } from 'vitest';
import { buildHandoff, type BuildHandoffOptions, type HandoffSourceMessage } from '../agentHandoff';

const options: BuildHandoffOptions = {
  fromLabel: 'Pi',
  toLabel: 'Pi',
  reason: 'context-overflow',
  targetContextWindow: 8_000,
  sessionId: 'ordinary',
};

function tool(id: string, toolName: string, input: unknown, result: unknown): HandoffSourceMessage[] {
  return [
    { role: 'tool_use', content: { toolName, input }, toolUseId: id, createdAt: 0 },
    { role: 'tool_result', content: result, toolUseId: id, createdAt: 0 },
  ];
}

const edit = tool('write', 'Edit', { file_path: 'cart.ts' }, { fullText: 'Updated cart.ts' });
const verify = tool('check', 'Bash', { command: 'pnpm test cart' }, { exitCode: 0, fullText: '3 passed' });
const plan = {
  role: 'tool_use', toolUseId: 'plan:pi-1', createdAt: 0,
  content: { toolName: 'update_plan', input: { plan: [
    { step: 'Fix the cart', status: 'completed' },
    { step: 'Check limits', status: 'in_progress' },
    { step: 'Document behaviour', status: 'pending' },
  ] } },
};

function recover(actions: HandoffSourceMessage[], override: Partial<BuildHandoffOptions> = {}, count = 26) {
  const rows: HandoffSourceMessage[] = [
    { role: 'user', content: 'Fix quantity, verify, then document it. Do not publish.', createdAt: 0 },
    ...actions,
    ...Array.from({ length: count }, (_, i) => [
      ...tool('read-' + i, 'Bash', { command: 'ls docs/' + i }, 'guide.md'),
      { role: 'assistant', content: 'Reviewing guidance. '.repeat(30), createdAt: 0 },
    ]).flat(),
    { role: 'assistant', content: 'Next I will update cart.md.', createdAt: 0 },
  ];
  return buildHandoff(rows.map((row, createdAt) => ({ ...row, createdAt })), { ...options, ...override });
}

function replay(text: string) {
  const heading = '== Conversation replay ==';
  expect(text).toContain(heading);
  return text.slice(text.indexOf(heading) + heading.length);
}

describe('context overflow recovery', () => {
  it('keeps a plan and the original call/result order after unrelated commands evict the test from the ledger', () => {
    const after = recover([plan, ...edit, ...verify]);
    const before = recover([plan, ...verify, ...edit]);
    for (const result of [after, before]) {
      expect(result.handoffCoverage).toBe('condensed');
      expect(result.handoffTokens).toBeLessThanOrEqual(2400);
      const history = replay(result.handoff);
      expect(history).toContain('Do not publish.');
      expect(history).toContain('Fix the cart');
      expect(history).toContain('Check limits');
      expect(history).toContain('Document behaviour');
      expect(history).toContain('Next I will update cart.md.');
      expect(history).toContain('ls docs/25');
    }
    expect(replay(after.handoff)).toMatch(/Edit.*cart\.ts[\s\S]*Updated cart\.ts[\s\S]*pnpm test cart[\s\S]*3 passed/);
    expect(replay(before.handoff)).toMatch(/pnpm test cart[\s\S]*3 passed[\s\S]*Edit.*cart\.ts[\s\S]*Updated cart\.ts/);
  });

  it.each(['Use the screenshot to check the cart.', ''])(
    'keeps the latest image alongside edit and check evidence with request "%s"', text => {
      const request = {
        role: 'user', clientId: 'latest', createdAt: 0,
        content: { text, images: [{ originalName: 'latest.png', url: 'cindy-media://blobs/latest.png' }], files: [] },
        agentMeta: { delivery: 'turn', autoReviewUserText: text },
      };
      const result = recover([request, ...edit, ...verify]);
      expect(result.handoffCoverage).toBe('condensed');
      expect(result.handoffTokens).toBeLessThanOrEqual(2400);
      const history = replay(result.handoff);
      if (text) expect(history.split(text)).toHaveLength(2);
      expect(history.split('image latest.png · cindy-media://blobs/latest.png')).toHaveLength(2);
      expect(history).toMatch(/Updated cart\.ts[\s\S]*pnpm test cart[\s\S]*3 passed/);
    },
  );

  it('keeps the most recent edit even if verification has not started', () => {
    const update = tool('new', 'write', { path: 'cart.ts' }, { fullText: 'Second write finished' });
    const history = replay(recover([...edit, ...update]).handoff);
    expect(history).toMatch(/id=new.*cart\.ts[\s\S]*Second write finished/);
    expect(history).not.toContain('3 passed');
  });

  it('retains the latest failure and a write while the check was running in arrival order', () => {
    const [run, done] = tool('second', 'Bash', { command: 'python3 -m unittest -v test_limits' },
      { isError: true, exitCode: 1, fullText: 'Negative inventory rejected' });
    const result = recover([...verify, run!, ...edit, done!]);
    expect(replay(result.handoff)).toMatch(/test_limits[\s\S]*Updated cart\.ts[\s\S]*id=second; failed[\s\S]*Negative inventory rejected/);
  });

  it.each([
    'pnpm test:unit:related',
    'pnpm run test:unit:related',
    'pnpm --filter desktop run test:git-integration',
    'npm run check:dev-docs',
    'pnpm --filter desktop typecheck',
    'pnpm --filter=@cindy/maker-core exec vitest run cart.test.ts',
    'node --import tsx --test cart.test.ts',
    'node --require=./setup.cjs --test cart.test.cjs',
  ])('retains the newer failing check: %s', command => {
    const latest = tool('latest', 'Bash', { command }, { isError: true, exitCode: 1, fullText: 'Quantity mismatch' });
    const history = replay(recover([...edit, ...verify, ...latest]).handoff);
    expect(history).toContain(command);
    expect(history).toContain('Quantity mismatch');
  });

  it('retains a named test script that succeeds after a subsequent edit', () => {
    const retry = tool('retest', 'Bash', { command: 'pnpm run test:unit:related' }, { exitCode: 0, fullText: '4 passed' });
    const history = replay(recover([...verify, ...edit, ...retry]).handoff);
    expect(history).toMatch(/Updated cart\.ts[\s\S]*test:unit:related[\s\S]*4 passed/);
  });

  it('keeps a later failed command even when the check runner is project-specific', () => {
    const failure = tool('custom', 'Bash', { command: './ci/cart-check' }, { exitCode: 1, fullText: 'Wrong quantity' });
    const history = replay(recover([...edit, ...verify, ...failure]).handoff);
    expect(history).toMatch(/cart-check[\s\S]*Wrong quantity/);
  });

  it('keeps the failed verifier when a later read also fails', () => {
    const failure = tool('custom', 'Bash', { command: './ci/cart-check' }, { exitCode: 1, fullText: 'Wrong quantity' });
    const read = tool('missing', 'Read', { file_path: 'old.md' }, { isError: true, fullText: 'Not found' });
    const history = replay(recover([...edit, ...verify, ...failure, ...read]).handoff);
    expect(history).toMatch(/3 passed[\s\S]*cart-check[\s\S]*Wrong quantity/);
  });

  it('keeps the last failed command by result order even if calls overlap', () => {
    const [run, done] = tool('slow', 'Bash', { command: './ci/cart-check' }, { exitCode: 1, fullText: 'Wrong quantity' });
    const fast = tool('fast', 'Bash', { command: './ci/build' }, { exitCode: 1, fullText: 'Build failed' });
    const history = replay(recover([...edit, run!, ...verify, ...fast, done!]).handoff);
    expect(history).toMatch(/cart-check[\s\S]*3 passed[\s\S]*Wrong quantity/);
  });

  it.each([6_300, 8_000])('retains a late test failure alongside a passing concurrent check at %i tokens', targetContextWindow => {
    const [start, failure] = tool('slow', 'Bash', { command: 'pnpm test limits' }, { exitCode: 1, fullText: 'Negative quantity' });
    const result = recover([...edit, start!, ...verify, failure!], { targetContextWindow });
    expect(result.handoffCoverage).toBe('condensed');
    const history = replay(result.handoff);
    expect(history).toMatch(/pnpm test limits[\s\S]*pnpm test cart[\s\S]*3 passed[\s\S]*Negative quantity/);
    expect(history.match(/Negative quantity/g)).toHaveLength(1);
  });

  it.each(['Edit', 'ACP'])('includes a late %s write even when another edit and check finish first', kind => {
    const [start, finish] = tool('slow', 'Edit', { file_path: 'limits.ts' }, 'Updated limits.ts');
    if (kind === 'ACP') start!.content = { toolName: 'Change limits.ts', acpKind: 'edit' };
    const result = recover([start!, ...edit, ...verify, finish!]);
    expect(result.handoffCoverage).toBe('condensed');
    const history = replay(result.handoff);
    expect(history).toMatch(/limits\.ts[\s\S]*Updated cart\.ts[\s\S]*3 passed[\s\S]*Updated limits\.ts/);
    expect(history.match(/Updated limits\.ts/g)).toHaveLength(1);
  });

  it('preserves both ends of overlapping checks without replacing the more recent failure', () => {
    const [start, finish] = tool('slow', 'Bash', { command: 'pnpm test limits' }, { exitCode: 0, fullText: 'Limits passed' });
    const fast = tool('fast', 'Bash', { command: 'pnpm test cart' }, { exitCode: 1, fullText: 'Cart failed' });
    const history = replay(recover([start!, ...edit, ...fast, finish!]).handoff);
    expect(history).toMatch(/pnpm test limits[\s\S]*Updated cart\.ts[\s\S]*Cart failed[\s\S]*Limits passed/);
  });

  const steer = {
    role: 'user', content: 'Include a check for negative stock.', createdAt: 0,
    agentMeta: { delivery: 'steer' },
  };

  it.each(['pnpm test limits', './ci/limits'])('pairs a failing %s across a steer without reviving completed work', command => {
    const [start, finish] = tool('slow', 'Bash', { command }, { exitCode: 1, fullText: 'Negative stock failed' });
    const history = replay(recover([plan, ...edit, start!, steer, ...verify, finish!]).handoff);
    expect(history).toContain(command);
    expect(history).toMatch(/id=slow\)[\s\S]*Include a check[\s\S]*3 passed[\s\S]*Negative stock failed/);
    expect(history).not.toMatch(/Updated cart\.ts|Document behaviour/);
  });

  it('keeps the start and finish of writes still outstanding at a steer', () => {
    const [start, finish] = tool('slow', 'Edit', { file_path: 'limits.ts' }, 'Updated limits.ts');
    const history = replay(recover([start!, edit[0]!, steer, edit[1]!, ...verify, finish!]).handoff);
    expect(history).toMatch(/limits\.ts[\s\S]*cart\.ts[\s\S]*Include a check[\s\S]*Updated cart\.ts[\s\S]*3 passed[\s\S]*Updated limits\.ts/);
  });

  it('allows IDs to be reused after completion but refuses two outstanding calls with the same ID', () => {
    const previous = tool('check', 'Bash', { command: 'pnpm test old' }, { exitCode: 0, fullText: 'Old result' });
    const current = replay(recover([...previous, steer, ...verify]).handoff);
    expect(current).toContain('3 passed');
    expect(current).not.toContain('Old result');
    const ambiguous = replay(recover([previous[0]!, steer, ...verify]).handoff);
    expect(ambiguous).not.toContain('3 passed');
  });

  const launched = tool('launch', 'Bash', { command: 'pnpm test cart', run_in_background: true }, {
    fullText: 'Command running in background with ID: bash_01234567. Output is being written to: /tmp/bash_01234567.output. Use BashOutput with this ID to read new output, and KillShell to stop it.',
    isError: false,
  });
  const output = tool('out', 'BashOutput', { bash_id: 'bash_01234567' }, {
    fullText: '<status>completed</status>\n<exit_code>1</exit_code>\n<output>\nQuantity mismatch\n</output>',
    isError: false,
  });

  it('does not displace terminal BashOutput with the earlier launch acknowledgement', () => {
    const rows: HandoffSourceMessage[] = [
      { role: 'user', content: 'Fix checkout, verify and document. Keep my files.', createdAt: 0 },
      ...tool('edit', 'Edit', { file_path: 'cart.ts' }, 'Updated cart.ts'), ...launched,
      ...tool('read-a', 'Read', { file_path: 'a.md' }, 'Notes on checkout.'),
      ...tool('read-b', 'Read', { file_path: 'b.md' }, 'Notes on inventory.'), ...output,
      ...Array.from({ length: 20 }, (_, i) =>
        tool('read-' + i, 'Read', { file_path: 'docs/' + i + '.md' }, 'guide.md ' + 'g'.repeat(40))).flat(),
      { role: 'assistant', content: 'Next I will update cart.md.', createdAt: 0 },
    ];
    const result = buildHandoff(rows.map((row, createdAt) => ({ ...row, createdAt })), {
      ...options, fromLabel: 'Claude Code', toLabel: 'Claude Code', fromAgentKind: 'claude-code', toAgentKind: 'claude-code',
    });
    expect(result.handoffCoverage).toBe('condensed');
    expect(replay(result.handoff)).toMatch(/BashOutput[\s\S]*<exit_code>1<\/exit_code>[\s\S]*Quantity mismatch/);
  });

  it('does not prioritize a background launch as a completed check', () => {
    const history = replay(recover([...edit, ...launched]).handoff);
    expect(history).not.toContain('Command running in background');
  });

  it('limits the background fallback to the active work, including a late output across a steer', () => {
    const late = replay(recover([...launched, output[0]!, steer, ...verify, output[1]!]).handoff);
    expect(late).not.toContain('3 passed');
    const current = replay(recover([...launched, ...output, steer, ...verify]).handoff);
    expect(current).toContain('3 passed');
  });

  it('keeps the successful rerun of a project command after a fix, not a similar command', () => {
    const failed = tool('first', 'Bash', { command: './ci/cart-check' }, { exitCode: 1, fullText: 'Wrong quantity' });
    const retry = tool('retry', 'Bash', { command: './ci/cart-check' }, { exitCode: 0, fullText: 'Correct quantity' });
    const other = tool('other', 'Bash', { command: './ci/cart-check-docs' }, { exitCode: 0, fullText: 'Docs valid' });
    const history = replay(recover([...failed, ...edit, ...retry, ...other]).handoff);
    expect(history).toMatch(/Wrong quantity[\s\S]*Updated cart\.ts[\s\S]*id=retry\)[\s\S]*Correct quantity/);
  });

  it('preserves the last completed retry after multiple failures and intervening calls', () => {
    const run = (id: string, exitCode: number) => tool(id, 'Bash', { command: 'make check-cart' }, { exitCode, fullText: id + ' result' });
    const history = replay(recover([
      ...run('early', 1), ...run('again', 1), ...edit, ...run('verified', 0),
      ...tool('preview', 'Read', { file_path: 'usage.md' }, 'documentation'),
    ]).handoff);
    expect(history).toMatch(/again result[\s\S]*Updated cart\.ts[\s\S]*verified result/);
  });

  it.each(['Edit', 'Write'])('does not let a rejected %s obscure a change after passing tests', toolName => {
    const rejected = tool('rejected', toolName, { file_path: 'limits.ts' }, { isError: true, fullText: 'String to replace not found' });
    const history = replay(recover([...verify, ...edit, ...rejected]).handoff);
    expect(history).toMatch(/3 passed[\s\S]*Updated cart\.ts[\s\S]*String to replace not found/);
  });

  it('preserves an existing unrelated command result when prioritizing a retry', () => {
    const run = (id: string, command: string, exitCode: number) => tool(id, 'Bash', { command },
      { isError: exitCode !== 0, exitCode, fullText: 'DIAG-' + id + '-END' });
    const rows: HandoffSourceMessage[] = [
      { role: 'user', content: 'Fix the cart and test. Do not publish.', createdAt: 0 },
      ...run('runfailed', './ci/cart-check', 1),
      ...tool('editA', 'Edit', { file_path: 'A.ts' }, { isError: false, fullText: 'DIAG-editA-END' }),
      ...run('runretry', './ci/cart-check', 0),
      ...run('runnext', './ci/price-check', 0),
      ...Array.from({ length: 7 }, (_, i) =>
        tool('q' + i, 'Read', { file_path: 'docs/' + i + '.md' }, 'guide.md ' + 'g'.repeat(190))).flat(),
      { role: 'assistant', content: 'I will update docs/cart.md next.', createdAt: 0 },
    ];
    const result = buildHandoff(rows.map((row, createdAt) => ({ ...row, createdAt })), { ...options, targetContextWindow: 6_300 });
    expect(result.handoffCoverage).toBe('condensed');
    expect(replay(result.handoff)).toContain('DIAG-runnext-END');
  });

  it.each([
    ['Agent', 24, 34], ['Task', 21, 55], ['mcp__example__verify', 24, 34],
  ] as const)('preserves the visible parent result of %s without replaying child records', (name, count, length) => {
    const [delegate, result] = tool('delegate', name, { prompt: 'Verify cart' },
      { isError: false, fullText: 'Tests failed: Negative inventory rejected' });
    const rows: HandoffSourceMessage[] = [
      { role: 'user', content: 'Fix quantity, verify, then document it. Do not publish.', createdAt: 0 },
      ...tool('check', 'Bash', { command: 'pnpm --filter desktop exec vitest run src/checkout/cart.test.ts src/checkout/inventory.test.ts' },
        { exitCode: 0, fullText: '3 passed. Exit code 0. Verified checkout, cart totals and discounts.' }),
      ...tool('before', 'Read', { file_path: 'a' }, 'ok'),
      delegate!,
      ...tool('child', 'Bash', { command: 'pnpm test limits' }, 'Private child stderr')
        .map(row => ({ ...row, agentMeta: { parentToolUseId: 'delegate' } })),
      result!,
      ...Array.from({ length: count }, (_, i) =>
        tool('r' + i, 'Read', { file_path: 'docs/' + i + '.md' }, 'g'.repeat(length))).flat(),
      { role: 'assistant', content: 'Next I will update cart.md.', createdAt: 0 },
    ];
    const recovered = buildHandoff(rows.map((row, createdAt) => ({ ...row, createdAt })), {
      ...options, fromLabel: 'Claude Code', toLabel: 'Claude Code', fromAgentKind: 'claude-code', toAgentKind: 'claude-code',
    });
    expect(recovered.handoffCoverage).toBe('condensed');
    const history = replay(recovered.handoff);
    expect(history).toContain('Negative inventory rejected');
    expect(history).not.toContain('Private child stderr');
  });

  it.each([
    ['tests failed', undefined], ['exit 7', 7], ['exit 0', 0],
  ] as const)('preserves an older result summary (%s) when recovering a missing edit', (outcome, exitCode) => {
    const detail = exitCode === undefined ? 'Tests failed: Negative inventory rejected' : 'Details';
    const rows: HandoffSourceMessage[] = [
      { role: 'user', content: 'Fix quantity, verify, then document it. Do not publish.', createdAt: 0 },
      ...verify,
      ...tool('delegate', 'Agent', { prompt: 'Verify cart' }, {
        isError: false, exitCode, fullText: 'a'.repeat(2200) + '\n' + detail + '\n' + 'b'.repeat(2200),
      }),
      ...Array.from({ length: 5 }, (_, i) => ({ role: 'user', content: 'Continue step ' + (i + 1), createdAt: 0 })),
      ...tool('write', 'Edit', { file_path: 'cart.ts', old_string: 'a'.repeat(190), new_string: 'b' }, { fullText: 'Updated cart.ts' }),
      ...Array.from({ length: 12 }, (_, i) =>
        tool('r' + i, 'Read', { file_path: 'docs/' + i + '.md' }, 'g'.repeat(165))).flat(),
      { role: 'assistant', content: 'Next I will update cart.md.', createdAt: 0 },
    ];
    const result = buildHandoff(rows.map((row, createdAt) => ({ ...row, createdAt })), {
      ...options, fromLabel: 'Claude Code', toLabel: 'Claude Code', fromAgentKind: 'claude-code', toAgentKind: 'claude-code',
    });
    expect(result.handoffCoverage).toBe('condensed');
    expect(result.handoffTokens).toBeLessThanOrEqual(2400);
    const history = replay(result.handoff);
    expect(history.split('\n').find(line => line.includes('id=delegate;'))).toContain(outcome);
    expect(history).toMatch(/Edit \(id=write\)[\s\S]*Updated cart\.ts/);
  });

  it.each([
    ['go test ./... > check.log 2>&1', 'check.log',
      '--- FAIL: TestQuantity (0.00s)\n    cart_test.go:4: Negative inventory must be rejected\nFAIL\nFAIL\texample/cart\t0.003s\nFAIL', 95],
    ['pnpm test cart > result 2>&1', 'result', '[cart-quantity] Negative inventory must be rejected', 100],
  ] as const)('keeps diagnostics from a successful Read after %s', (command, file_path, fullText, length) => {
    for (const distinct of [false, true]) {
      const rows: HandoffSourceMessage[] = [
        { role: 'user', content: 'Fix quantity, verify, then document it. Do not publish.', createdAt: 0 },
        ...tool('write', 'Edit', { file_path: 'cart.ts', old_string: 'const stock=calculateCount(items);'.repeat(8),
          new_string: 'let stock=calculateCount(items);' }, { fullText: 'Updated cart.ts' }),
        ...tool('check', 'Bash', { command }, { isError: true, fullText: 'Exit code 1' }),
        ...tool('before', 'Read', { file_path: 'guide.md' }, { isError: false, fullText: 'ok' }),
        ...tool('report', 'Read', { file_path }, { isError: false, fullText }),
        ...Array.from({ length: 15 }, (_, i) => tool('r' + i, 'Read', { file_path: 'docs/' + i + '.md' },
          { isError: false, fullText: (distinct ? '@' + i : '') + 'g'.repeat(length) })).flat(),
        { role: 'assistant', content: 'Next I will update cart.md.', createdAt: 0 },
      ];
      const result = buildHandoff(rows.map((row, createdAt) => ({ ...row, createdAt })), {
        ...options, fromLabel: 'Claude Code', toLabel: 'Claude Code', fromAgentKind: 'claude-code', toAgentKind: 'claude-code',
      });
      expect(result.handoffCoverage).toBe('condensed');
      expect(result.handoffTokens).toBeLessThanOrEqual(2400);
      const history = replay(result.handoff);
      expect(history).toMatch(/Read \(id=report\)[\s\S]*id=report;[\s\S]*Negative inventory must be rejected/);
      if (!distinct) expect(history).toContain('Updated cart.ts');
    }
  });

  it.each([
    ['run-new.log', 'sequential'], ['run-old.log', 'sequential'], ['run-new.log', 'overlapping'], ['run-new.log', 'adjacent'],
  ] as const)('keeps both report observations for %s (%s)', (path, order) => {
    const report = (id: string, file: string) => tool(id, 'Read', { file_path: file }, {
      isError: false, fullText: '--- FAIL: TestQuantity (0.00s)\n    cart_test.go:4: Negative inventory must be rejected\nFAIL\nFAIL\texample/cart\t0.003s\nFAIL',
    });
    const old = report('old', 'run-old.log');
    const recent = report('new', path);
    const actions = order === 'adjacent' ? [...verify, ...old, ...recent]
      : order === 'overlapping' ? [old[0]!, verify[0]!, old[1]!, recent[0]!, verify[1]!, recent[1]!]
        : [...old, ...verify, ...recent];
    const rows: HandoffSourceMessage[] = [
      { role: 'user', content: 'Fix quantity, verify, then document it. Do not publish.', createdAt: 0 },
      ...tool('write', 'Edit', { file_path: 'cart.ts', old_string: 'const stock=calculateCount(items);'.repeat(8),
        new_string: 'let stock=calculateCount(items);' }, { fullText: 'Updated cart.ts' }),
      ...actions,
      ...Array.from({ length: 14 }, (_, i) => tool('r' + i, 'Read', { file_path: 'docs/' + i + '.md' },
        { isError: false, fullText: 'g'.repeat(105) })).flat(),
      { role: 'assistant', content: 'Next I will update cart.md.', createdAt: 0 },
    ];
    const result = buildHandoff(rows.map((row, createdAt) => ({ ...row, createdAt })), {
      ...options, fromLabel: 'Claude Code', toLabel: 'Claude Code', fromAgentKind: 'claude-code', toAgentKind: 'claude-code',
    });
    const history = replay(result.handoff);
    expect(result.handoffTokens).toBeLessThanOrEqual(2400);
    expect(history).toContain(path);
    expect(history).toMatch(/id=old;[\s\S]*Negative inventory[\s\S]*id=new;[\s\S]*Negative inventory/);
    if (order !== 'adjacent') expect(history).toMatch(/Negative inventory[\s\S]*3 passed[\s\S]*Negative inventory/);
    expect(history).toContain('Updated cart.ts');
    expect(history).toMatch(/id=r0;[^\n]+\ng{105}/);
    expect(history).toMatch(/id=r13;[^\n]+\ng{105}/);
    for (let i = 1; i < 13; i++) {
      expect(history).toContain(`Read (id=r${i})`);
      expect(history).toContain(`[Tool result id=r${i}; same output as preceding read]`);
    }
  });

  it('skips ambiguous or unpaired failures without losing the last matching result', () => {
    const failure = tool('custom', 'Bash', { command: './ci/cart-check' }, { exitCode: 1, fullText: 'Wrong quantity' });
    const other = tool('reused', 'Bash', { command: './ci/ambiguous' }, { exitCode: 1, fullText: 'Unrelated failure' });
    const orphan = tool('lost', 'Bash', {}, { exitCode: 1, fullText: 'Orphan failure' });
    for (const tail of [[...other, ...other], [orphan[1]!]]) {
      const history = replay(recover([...edit, ...verify, ...failure, ...tail]).handoff);
      expect(history).toMatch(/3 passed[\s\S]*cart-check[\s\S]*Wrong quantity/);
      expect(history).not.toMatch(/Unrelated failure|Orphan failure/);
    }
  });

  it('does not treat a script argument or an option value as a test runner', () => {
    const script = tool('other', 'Bash', { command: 'node app.js --test' }, 'printed usage');
    const filters = tool('filters', 'Bash', { command: 'pnpm --filter test build' }, 'built');
    const history = replay(recover([...edit, ...verify, ...script, ...filters]).handoff);
    expect(history).toContain('pnpm test cart');
    expect(history).toContain('3 passed');
  });

  it('keeps an ACP edit after verification even when the display title replaces the tool name', () => {
    const change = tool('acp-edit', 'Edit cart.ts', {}, 'Applied quantity fix');
    change[0]!.content = { toolName: 'Edit cart.ts', acpKind: 'edit', acpLocations: [{ path: 'cart.ts' }] };
    const history = replay(recover([...edit, ...verify, ...change]).handoff);
    expect(history).toMatch(/3 passed[\s\S]*Edit cart\.ts[\s\S]*Applied quantity fix/);
  });

  it.each([undefined, 'Run vitest cart'])('accepts ACP execute with an optional explicit title: %s', title => {
    const run = tool('acp-test', 'Run vitest cart', {}, { isError: true, fullText: 'Failed boundary case' });
    run[0]!.content = { toolName: 'Run vitest cart', acpKind: 'execute', title };
    const history = replay(recover([...edit, ...verify, ...run]).handoff);
    expect(history).toMatch(/Run vitest cart[\s\S]*Failed boundary case/);
  });

  it('does not promote an ACP read titled Edit over a file change', () => {
    const read = tool('acp-read', 'Edit', {}, 'Just a preview');
    read[0]!.content = { toolName: 'Edit', acpKind: 'read', input: { path: 'file.md' } };
    const history = replay(recover([...edit, ...verify, ...read]).handoff);
    expect(history).toContain('Updated cart.ts');
    expect(history).toContain('3 passed');
  });

  it('does not promote evidence with ambiguous IDs, missing results or an intervening user correction', () => {
    const correction = { role: 'user', content: 'Forget the cart. Work on delivery instead.', createdAt: 0 };
    const other = tool('check', 'Bash', { command: 'echo other' }, 'other');
    for (const rows of [
      [...edit, ...verify, correction],
      [...edit, ...verify, ...other],
      [...edit, verify[0]!],
    ]) {
      expect(replay(recover(rows).handoff)).not.toContain('pnpm test cart');
    }
    expect(replay(recover([...edit, ...verify, correction]).handoff)).toContain('Work on delivery instead.');
  });

  it('leaves complete history in its original order without duplicating evidence', () => {
    const result = recover([plan, ...edit, ...verify], {}, 0);
    expect(result.handoffCoverage).toBe('complete');
    const history = replay(result.handoff);
    expect(history.match(/pnpm test cart/g)).toHaveLength(1);
    expect(history.match(/3 passed/g)).toHaveLength(1);
  });

  it('honours hidden tool results, truncated history and the original multi-byte budget', () => {
    const actions = [...edit, ...verify];
    const hidden = recover(actions, { includeToolResults: false });
    expect(hidden.handoff).not.toContain('3 passed');
    expect(replay(recover(actions, { sqlTruncated: true }).handoff)).not.toContain('pnpm test cart');
    const tight = recover([plan, ...actions, { role: 'assistant', content: '校对文档。'.repeat(400), createdAt: 0 }],
      { maxUtf8Bytes: 2900 });
    expect(Buffer.byteLength(tight.handoff, 'utf8')).toBeLessThanOrEqual(2900);
    expect(tight.handoff).toContain('Do not publish.');
  });
});
