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

  it('rejects secret-shaped identifiers in code, component, and errorName', () => {
    const sanitized = sanitizeDiagnosticError({
      domain: 'auth',
      code: 'sk-ant-1234567890abcdef',
      component: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      errorName: 'ghp_1234567890abcdefghij',
    });

    expect(sanitized).toEqual({
      v: 1,
      domain: 'auth',
      code: 'UNKNOWN_ERROR',
      severity: 'error',
    });

    const err = Object.assign(new Error('secret failure'), {
      code: 'sk-proj-secret1234567890',
      name: 'aigw:secret-token',
    });
    const classified = classifyUnknownError(err, 'AUTH_FALLBACK');
    expect(classified.code).toBe('AUTH_FALLBACK');
    expect(classified.errorName).toBe('Error');
    expect(JSON.stringify(classified)).not.toContain('sk-proj');
    expect(JSON.stringify(classified)).not.toContain('aigw:');

    const ctxSanitized = sanitizeDiagnosticError({
      domain: 'auth',
      code: 'AUTH_ERR',
      stackFrames: [
        'at loadScript (https://cdn.example.com/ghp_1234567890abcdefghij/bundle.js:12:4)',
        'fn@ghp_1234567890abcdefghij/bundle.js:12',
      ],
      context: {
        stage: 'ghp_1234567890abcdefghij',
        region: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        ok: true,
      },
    });
    expect(ctxSanitized?.context).toEqual({ ok: true });
    expect(ctxSanitized?.stackFrames).toEqual([
      'loadScript@redacted/bundle.js:12:4',
      'fn@redacted/bundle.js:12',
    ]);
    expect(JSON.stringify(ctxSanitized)).not.toContain('ghp_');
    expect(JSON.stringify(ctxSanitized)).not.toContain('eyJhbGci');
  });

  it('never parses V8 error header lines or multiline message text as stack frames', () => {
    const stack = [
      'TypeError: private document text:12:4',
      'user prompt line:99:1',
      'secret:payload:7:3',
      '    at submitPrompt (/Users/alice/work/apps/desktop/src/renderer/Chat.tsx:45:9)',
      'handleClick@app/Button.tsx:10:2',
    ].join('\n');

    expect(sanitizeStackTrace(stack)).toEqual([
      'submitPrompt@renderer/Chat.tsx:45:9',
      'handleClick@app/Button.tsx:10:2',
    ]);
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
