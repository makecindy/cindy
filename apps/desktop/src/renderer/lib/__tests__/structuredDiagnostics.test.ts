// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CSP_DIAGNOSTIC_REPEAT_MS,
  RENDERER_DIAGNOSTIC_LOCAL_LIMIT,
  crashDiagnosticInput,
  installStructuredDiagnosticsCapture,
  reportRendererDiagnostic,
  resetRendererDiagnosticBudgetForTests,
  runtimeErrorDiagnostic,
  securityPolicyViolationDiagnostic,
  summarizeError,
  unhandledRejectionDiagnostic,
} from '../structuredDiagnostics';

let record: ReturnType<typeof vi.fn>;
let notifyOnline: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetRendererDiagnosticBudgetForTests();
  record = vi.fn(async () => true);
  notifyOnline = vi.fn(async () => undefined);
  Object.defineProperty(window, 'electronAPI', {
    value: { recordStructuredDiagnostic: record, notifyDiagnosticsNetworkOnline: notifyOnline },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('renderer diagnostic summaries', () => {
  it('caps messages and only keeps well-formed error names', () => {
    const error = new Error('x'.repeat(500));
    error.name = 'Type Error <script>';
    const summary = summarizeError(error);
    expect(summary.message).toHaveLength(300);
    expect(summary.errorName).toBeUndefined();
    expect(summarizeError({ secret: 'value' })).toEqual({ message: 'non-error rejection' });
  });

  it('ignores noisy browser errors', () => {
    expect(runtimeErrorDiagnostic({ error: null, message: 'ResizeObserver loop limit exceeded', lineno: 0, colno: 0 })).toBeNull();
    expect(runtimeErrorDiagnostic({ error: null, message: 'Script error.', lineno: 0, colno: 0 })).toBeNull();
  });

  it('builds uncaught error and rejection events', () => {
    const runtime = runtimeErrorDiagnostic({ error: new TypeError('bad'), message: 'bad', lineno: 12, colno: 4 });
    expect(runtime).toMatchObject({
      level: 'error',
      category: 'runtime-error',
      code: 'RENDERER_UNCAUGHT_ERROR',
      meta: { handled: false, errorName: 'TypeError', line: 12, column: 4 },
    });
    expect(unhandledRejectionDiagnostic('plain reason')).toMatchObject({
      category: 'unhandled-rejection',
      code: 'RENDERER_UNHANDLED_REJECTION',
      message: 'plain reason',
    });
  });

  it('keeps only the CSP directive and disposition, never the blocked URI', () => {
    const event = securityPolicyViolationDiagnostic({
      effectiveDirective: 'connect-src',
      violatedDirective: 'connect-src https://example.com',
      disposition: 'enforce',
      blockedURI: 'https://evil.example.com/steal?token=abc',
    } as unknown as SecurityPolicyViolationEvent);
    expect(event).toMatchObject({ code: 'CSP_VIOLATION', meta: { kind: 'connect-src', disposition: 'enforce', source: 'csp' } });
    expect(JSON.stringify(event)).not.toContain('evil.example.com');
    expect(
      securityPolicyViolationDiagnostic({
        effectiveDirective: 'https://not-a-directive',
        violatedDirective: '',
        disposition: 'report',
      } as SecurityPolicyViolationEvent),
    ).toBeNull();
  });

  it('builds React crash events with the current route', () => {
    window.history.replaceState(null, '', '/#/settings/about');
    expect(crashDiagnosticInput('REACT_SECTION_CRASH', { message: 'boom', stack: 'Error: boom' }, { component: 'sidebar' })).toEqual({
      level: 'error',
      category: 'react-error',
      code: 'REACT_SECTION_CRASH',
      message: 'boom',
      stack: 'Error: boom',
      route: '/settings/about',
      meta: { component: 'sidebar' },
    });
  });
});

describe('reportRendererDiagnostic', () => {
  it('limits records per local window', () => {
    for (let index = 0; index < RENDERER_DIAGNOSTIC_LOCAL_LIMIT + 3; index += 1) {
      reportRendererDiagnostic({ level: 'warn', category: 'runtime-error', code: `CODE_${index}` }, 1_000);
    }
    expect(record).toHaveBeenCalledTimes(RENDERER_DIAGNOSTIC_LOCAL_LIMIT);
    reportRendererDiagnostic({ level: 'warn', category: 'runtime-error' }, 20_000);
    expect(record).toHaveBeenCalledTimes(RENDERER_DIAGNOSTIC_LOCAL_LIMIT + 1);
  });

  it('never throws when the bridge is missing or fails', () => {
    record.mockImplementation(() => {
      throw new Error('bridge gone');
    });
    expect(() => reportRendererDiagnostic({ level: 'warn', category: 'runtime-error' })).not.toThrow();
    Reflect.deleteProperty(window, 'electronAPI');
    expect(() => reportRendererDiagnostic({ level: 'warn', category: 'runtime-error' })).not.toThrow();
  });
});

describe('installStructuredDiagnosticsCapture', () => {
  it('captures errors, rejections and CSP violations until disposed', () => {
    let now = 5_000;
    const target = Object.assign(new EventTarget(), { electronAPI: window.electronAPI }) as unknown as Window;
    const dispose = installStructuredDiagnosticsCapture(target, document, () => now);

    const uncaught = new Event('error') as ErrorEvent;
    Object.assign(uncaught, { error: new Error('uncaught'), message: 'uncaught', lineno: 3, colno: 7 });
    target.dispatchEvent(uncaught);
    const rejection = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejection, 'reason', { value: new Error('rejected') });
    target.dispatchEvent(rejection);

    const csp = () => {
      const event = new Event('securitypolicyviolation') as SecurityPolicyViolationEvent;
      Object.assign(event, { effectiveDirective: 'img-src', violatedDirective: 'img-src', disposition: 'report' });
      document.dispatchEvent(event);
    };
    csp();
    csp();
    now += CSP_DIAGNOSTIC_REPEAT_MS;
    csp();

    target.dispatchEvent(new Event('online'));

    expect(record.mock.calls.map(([input]) => input.code)).toEqual([
      'RENDERER_UNCAUGHT_ERROR',
      'RENDERER_UNHANDLED_REJECTION',
      'CSP_VIOLATION',
      'CSP_VIOLATION',
    ]);
    expect(notifyOnline).toHaveBeenCalledTimes(1);

    dispose();
    const after = new Event('error') as ErrorEvent;
    Object.assign(after, { error: new Error('after'), message: 'after' });
    target.dispatchEvent(after);
    expect(record).toHaveBeenCalledTimes(4);
  });
});
