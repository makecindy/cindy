import { describe, expect, it } from 'vitest';
import { createMakeBuildOutput } from '../buildDiagnostic';
import { parseCindyMakeBuildDiagnostic } from '../../../shared/cindyMakeBuildDiagnostic';

describe('personal build failure diagnostics', () => {
  it('keeps the download failure instead of only the outer command failure', () => {
    const output = createMakeBuildOutput();
    output.append(
      'An unhandled rejection has occurred inside Forge:\nRequestError: connect ETIMEDOUT 192.0.2.1:443\n',
    );
    output.append('    at ClientRequest.emit (C:/private/node_modules/got/index.js:970:111)\n');
    output.append('Error: Command failed: npx electron-forge make\n');
    expect(output.failure(1).message).toBe(
      'RequestError: connect ETIMEDOUT 192.0.2.1:443\nError: Command failed: npx electron-forge make',
    );
  });
  it('keeps the actual fatal cause across terminal chunks and wrapper stack traces', () => {
    const output = createMakeBuildOutput();
    output.append(
      '\u001b[31mFATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of',
    );
    output.append(' memory\u001b[0m\r\n');
    output.append('1: 00007FF6B8B750BF node::OnFatalError+1343\r\n');
    output.append(
      'Error: Command failed: npx electron-forge make\r\n    at runForgeMake (C:/Users/Private/source/package.mjs:220:3)',
    );
    expect(output.failure(1)).toEqual({
      kind: 'outOfMemory',
      exitCode: 1,
      message:
        'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory\nError: Command failed: npx electron-forge make',
    });
  });

  it('keeps the latest decisive error after eight ordinary errors and the outer failure', () => {
    const output = createMakeBuildOutput();
    const ordinaryErrors = Array.from(
      { length: 8 },
      (_, index) => `Error: ordinary compile issue ${index + 1}`,
    );
    output.append(
      [
        ...ordinaryErrors,
        'FATAL ERROR: Allocation failed - JavaScript heap out of memory',
        'Error: Command failed: electron-forge make',
      ].join('\n'),
    );

    expect(output.failure(1).message).toBe(
      [
        ...ordinaryErrors.slice(0, 6),
        'FATAL ERROR: Allocation failed - JavaScript heap out of memory',
        'Error: Command failed: electron-forge make',
      ].join('\n'),
    );
  });

  it.each([
    'Error: Allocation failed - JavaScript heap out of memory',
    'Allocation failed near heap limit',
    'JavaScript heap out of memory',
  ])('retains the heap cause even without a fatal error prefix: %s', (cause) => {
    const output = createMakeBuildOutput();
    const errors = Array.from({ length: 8 }, (_, index) => 'Error: intermediate ' + index);
    output.append([...errors, cause, 'Error: wrapper failed', 'Error: cleanup failed'].join('\n'));

    const diagnostic = output.failure(1);
    expect(diagnostic.kind).toBe('outOfMemory');
    expect(diagnostic.message?.split('\n')).toContain(cause);
    expect(diagnostic.message?.split('\n').slice(-2)).toEqual(['Error: wrapper failed', 'Error: cleanup failed']);
  });

  it('keeps an explicit ENOSPC cause and the outer failure in their original order', () => {
    const output = createMakeBuildOutput();
    const ordinaryErrors = Array.from(
      { length: 8 },
      (_, index) => `Error: ordinary compile issue ${index + 1}`,
    );
    output.append(
      [
        ...ordinaryErrors,
        'Error: ENOSPC: no space left on device',
        'Error: Command failed: electron-forge make',
      ].join('\n'),
    );

    expect(output.failure(1).message).toBe(
      [
        ...ordinaryErrors.slice(0, 6),
        'Error: ENOSPC: no space left on device',
        'Error: Command failed: electron-forge make',
      ].join('\n'),
    );
  });

  it('keeps the last cause before the outer failure when it is not FATAL or ENOSPC', () => {
    const output = createMakeBuildOutput();
    const warnings = Array.from({ length: 8 }, (_, index) => `Error: warning ${index + 1}`);
    output.append(
      [
        ...warnings,
        'Error: ETIMEDOUT: request timed out',
        'Error: wrapper failed: build command exited',
      ].join('\n'),
    );

    expect(output.failure(1).message).toBe(
      [
        ...warnings.slice(0, 6),
        'Error: ETIMEDOUT: request timed out',
        'Error: wrapper failed: build command exited',
      ].join('\n'),
    );
  });

  it('keeps the decisive and trailing errors within the shared 2,000-character limit', () => {
    const output = createMakeBuildOutput();
    const warnings = Array.from(
      { length: 8 },
      (_, index) => `Error: warning ${index + 1} ${'x'.repeat(345)}`,
    );
    const decisiveError = 'FATAL ERROR: heap out of memory';
    const wrapperError = 'Error: wrapper failed: build command exited';
    output.append([...warnings, decisiveError, wrapperError].join('\n'));

    const message = output.failure(1).message;
    expect(message).toBe([...warnings.slice(0, 5), decisiveError, wrapperError].join('\n'));
    expect(message?.length).toBeLessThanOrEqual(2000);
  });

  it('skips a whole overlong ordinary line to retain a short cause and wrapper', () => {
    const output = createMakeBuildOutput();
    const longWarning = `Error: warning ${'x'.repeat(2500)}`;
    const decisiveError = 'FATAL ERROR: heap out of memory';
    const wrapperError = 'Error: wrapper failed: build command exited';
    output.append([longWarning, decisiveError, wrapperError].join('\n'));

    expect(output.failure(1).message).toBe(`${decisiveError}\n${wrapperError}`);
  });

  it('passes an overlong decisive line whole to shared truncation ahead of the wrapper', () => {
    const output = createMakeBuildOutput();
    const decisiveError = `FATAL ERROR: heap out of memory ${'x'.repeat(2070)}`;
    output.append(`${decisiveError}\nError: wrapper failed: build command exited`);

    const expectedMessage = parseCindyMakeBuildDiagnostic({
      kind: 'outOfMemory',
      message: decisiveError,
    })?.message;
    const message = output.failure(1).message;
    expect(message).toBe(expectedMessage);
    expect(message).toContain('FATAL ERROR: heap out of memory');
    expect(message).not.toContain('wrapper failed');
    expect(message).toHaveLength(2000);
  });

  it('leaves a single overlong line to the existing shared truncation', () => {
    const output = createMakeBuildOutput();
    output.append(`Error: warning ${'x'.repeat(2500)}`);

    expect(output.failure(1).message).toHaveLength(2000);
  });

  it.each(['Error', 'FATAL ERROR'])('budgets a shortened %s line by its displayed length', (prefix) => {
    const output = createMakeBuildOutput();
    output.append(prefix + ': file /' + 'x'.repeat(2200) + '\nError: wrapper failed');

    expect(output.failure(1).message).toBe(prefix + ': file <path>\nError: wrapper failed');
  });

  it('falls back to shared truncation when every error line exceeds the budget', () => {
    const output = createMakeBuildOutput();
    const errors = [
      `Error: warning 1 ${'x'.repeat(2200)}`,
      `Error: warning 2 ${'y'.repeat(2200)}`,
    ];
    output.append(errors.join('\n'));

    const existingMessage = parseCindyMakeBuildDiagnostic({
      kind: 'process',
      message: errors.join('\n'),
    })?.message;
    const message = output.failure(1).message;
    expect(message).toBe(existingMessage);
    expect(message?.length).toBe(2000);
    expect(message).toContain('Error: warning 1');
  });

  it('keeps all errors unchanged when the summary fits within eight lines', () => {
    const output = createMakeBuildOutput();
    const errors = Array.from({ length: 8 }, (_, index) => `Error: compile issue ${index + 1}`);
    output.append(errors.join('\n'));

    expect(output.failure(1).message).toBe(errors.join('\n'));
  });

  it('redacts credentials and both platforms paths before retaining a receipt', () => {
    const output = createMakeBuildOutput();
    output.append(
      'Error: api_key=not-a-real-secret; C:\\Users\\Private User\\project\\file.ts(2,3): MSB8040\n',
    );
    output.append('Error: missing /Users/private/project/file.ts\n');
    output.append(
      'Error: download https://user:not-a-real-password@example.test/pkg?token=not-a-real-token\n',
    );
    output.append(
      'C:\\Program Files (x86)\\private\\Microsoft.Cpp.targets(811,5): error MSB4018: FileTracker failed\n',
    );
    const result = output.failure(134);
    expect(result.exitCode).toBe(134);
    expect(result.message).toContain('MSB8040');
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).not.toMatch(/not-a-real|Private|private|example\.test/);
    expect(parseCindyMakeBuildDiagnostic(result)).toEqual(result);
  });

  it('bounds progress noise without retaining a truncated credential or stale failure', () => {
    const output = createMakeBuildOutput();
    output.append('Error: stale failure\n');
    output.append('Error: token=' + 'secret'.repeat(10_000));
    output.append('Error: secret continuation');
    output.append('\nError: ENOSPC: no space left on device\n');
    expect(output.failure(1).message).toBe('Error: ENOSPC: no space left on device');
    expect(createMakeBuildOutput().failure(0, true)).toEqual({ kind: 'timeout', exitCode: 0 });
    expect(createMakeBuildOutput().failure(2)).toEqual({ kind: 'process', exitCode: 2 });
  });

  it('validates saved fields, strips terminal hyperlinks and bounds display text', () => {
    expect(parseCindyMakeBuildDiagnostic({ kind: 'unknown', message: 'private' })).toBeUndefined();
    const result = parseCindyMakeBuildDiagnostic({
      kind: 'process',
      exitCode: 'private',
      message:
        '\u001b]8;;https://private.test\u0007Error: missing dependency\u001b]8;;\u0007\n' +
        'x'.repeat(5000),
      stdout: 'private',
    });
    expect(result).not.toHaveProperty('stdout');
    expect(result).not.toHaveProperty('exitCode');
    expect(result?.message).toHaveLength(2000);
    expect(result?.message).toMatch(/^Error: missing dependency/);
    expect(result?.message).not.toMatch(/private|\u001b/);
  });
});
