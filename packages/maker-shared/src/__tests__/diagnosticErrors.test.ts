import { describe, expect, it } from 'vitest';

import {
  classifyUnknownError,
  DIAGNOSTIC_ERROR_SCOPE,
  formatDiagnosticErrorLine,
  sanitizeDiagnosticError,
  sanitizeStackTrace,
} from '../diagnosticErrors';

describe('diagnosticErrors', () => {
  it('sanitizes valid structured error events and drops sensitive or free-form context fields', () => {
    const sanitized = sanitizeDiagnosticError({
      domain: 'mcp',
      code: 'TOOL_TIMEOUT',
      severity: 'error',
      component: 'cindy_browser',
      retryable: true,
      status: 504,
      errorName: 'TimeoutError',
      stackFrames: ['at runTool (/Users/alice/work/cindy/packages/lizi-mcps/src/server.ts:42:11)'],
      context: {
        attempt: 2,
        stage: 'connect',
        ok: false,
        prompt: 'user private message',
        token: 'sk-ant-1234567890abcdef',
        filePath: '/Users/alice/secret.txt',
        freeForm: 'this is a long sentence with spaces',
        url: 'https://private.internal/secret',
        secretValue: 'sk-proj-1234567890abcdef',
        codeHint: 'sk-ant-1234567890abcdef',
      },
    });

    expect(sanitized).toEqual({
      v: 1,
      domain: 'mcp',
      code: 'TOOL_TIMEOUT',
      severity: 'error',
      component: 'cindy_browser',
      retryable: true,
      status: 504,
      errorName: 'TimeoutError',
      stackFrames: ['runTool@src/server.ts:42:11'],
      context: {
        attempt: 2,
        stage: 'connect',
        ok: false,
      },
    });
  });

  it('rejects unknown domains', () => {
    expect(
      sanitizeDiagnosticError({
        domain: 'arbitrary' as never,
        code: 'BOOM',
      }),
    ).toBeNull();
  });

  it('strips user paths and queries from V8 and JSC stack traces', () => {
    const stack = [
      'TypeError: Cannot read properties of undefined (reading secret prompt)',
      '    at async handleSubmit (/Users/alice/private-repo/apps/desktop/src/renderer/App.tsx?v=123:88:19)',
      '    at C:\\Users\\bob\\project\\dist\\bundle.js:12:4',
      'renderScreen@file:///var/mobile/Containers/Bundle/Application/UUID/app.bundle:901:14',
    ].join('\n');

    expect(sanitizeStackTrace(stack)).toEqual([
      'handleSubmit@renderer/App.tsx:88:19',
      'dist/bundle.js:12:4',
      'renderScreen@UUID/app.bundle:901:14',
    ]);
  });

  it('classifies unknown errors without leaking error message text', () => {
    const err = Object.assign(new TypeError('Failed reading /Users/alice/notes.md: private text'), {
      code: 'EACCES',
      status: 403,
    });
    const classified = classifyUnknownError(err);

    expect(classified.errorName).toBe('TypeError');
    expect(classified.code).toBe('EACCES');
    expect(classified.status).toBe(403);
    expect(JSON.stringify(classified)).not.toContain('alice');
    expect(JSON.stringify(classified)).not.toContain('private text');
  });

  it('formats a single-line JSON record prefixed with diag-error scope', () => {
    const event = sanitizeDiagnosticError({
      domain: 'renderer',
      code: 'UNHANDLED_REJECTION',
      component: 'window',
    });
    const line = formatDiagnosticErrorLine(event!);
    expect(line.startsWith(`${DIAGNOSTIC_ERROR_SCOPE} `)).toBe(true);
    expect(line).not.toContain('\n');
    expect(JSON.parse(line.slice(DIAGNOSTIC_ERROR_SCOPE.length + 1))).toEqual(event);
  });
});
