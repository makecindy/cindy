// @vitest-environment jsdom
import { sanitizeStructuredDiagnosticEvent } from '@cindy/maker-shared/diagnostic-events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CSP_DIAGNOSTIC_REPEAT_MS,
  RENDERER_DIAGNOSTIC_LOCAL_LIMIT,
  classifyCspBlockedUri,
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

  it('keeps only the CSP directive, disposition and closed-set blocked URI category, never the raw URI', () => {
    const event = securityPolicyViolationDiagnostic({
      effectiveDirective: 'connect-src',
      violatedDirective: 'connect-src https://example.com',
      disposition: 'enforce',
      blockedURI: 'https://evil.example.com/steal?token=abc',
    } as unknown as SecurityPolicyViolationEvent);
    expect(event).toMatchObject({
      code: 'CSP_VIOLATION',
      meta: { kind: 'connect-src', disposition: 'enforce', reason: 'https', source: 'csp' },
    });
    expect(JSON.stringify(event)).not.toContain('evil.example.com');
    expect(JSON.stringify(event)).not.toContain('steal');
    expect(JSON.stringify(event)).not.toContain('token');
    const sanitized = sanitizeStructuredDiagnosticEvent(event, { fallbackTs: 1_000 });
    expect(sanitized?.meta).toMatchObject({
      kind: 'connect-src',
      disposition: 'enforce',
      reason: 'https',
    });
    expect(
      securityPolicyViolationDiagnostic({
        effectiveDirective: 'https://not-a-directive',
        violatedDirective: '',
        disposition: 'report',
      } as SecurityPolicyViolationEvent),
    ).toBeNull();
  });

  it('classifies blockedURI values into a fixed enum without echoing paths, hosts or unknown schemes', () => {
    const cases: Array<[unknown, string]> = [
      ['file:///Users/alice/secret.png', 'file'],
      ['file', 'file'],
      ['FILE:///C:/Users/bob/a.png', 'file'],
      ['xdt-audio://local/?path=%2Ftmp%2Fa.mp3', 'xdt_audio'],
      ['xdt-audio', 'xdt_audio'],
      ['cindy-ghost://demo/media/abc.png', 'cindy_ghost'],
      ['cindy-ghost', 'cindy_ghost'],
      ['cindy://session/123', 'cindy_deeplink'],
      ['xdt-maker://open', 'cindy_deeplink'],
      ['xdt-maker', 'cindy_deeplink'],
      ['cindy', 'cindy_deeplink'],
      ['cindy-mcp-app://view/index.html', 'cindy_mcp_app'],
      ['cindy-desktop-capture://capture/index.html', 'cindy_desktop_capture'],
      ['xdt-image://sess/pic.png', 'app_media_scheme'],
      ['xdt-file://local/?path=/a', 'app_media_scheme'],
      ['cindy-media://blobs/abc.png', 'app_media_scheme'],
      ['cindy-remote-media://m/dev/a', 'app_media_scheme'],
      ['cindy-oss-attach://m/secret', 'attachment_transfer'],
      ['xdt-oss-attach://m/secret', 'attachment_transfer'],
      ['cindy-peer-attach', 'attachment_transfer'],
      ['https://cdn.example.com/a.png', 'https'],
      ['http://127.0.0.1:8080/a.png', 'http'],
      ['ws://127.0.0.1:9222/ws', 'ws'],
      ['wss://relay.example.com/ws', 'wss'],
      ['data:image/png;base64,AAAA', 'data'],
      ['data', 'data'],
      ['blob:https://example.com/uuid', 'blob'],
      ['blob', 'blob'],
      ['about:blank', 'about'],
      ['about', 'about'],
      ['filesystem:https://example.com/temp/a.png', 'filesystem'],
      ['inline', 'inline'],
      ['eval', 'eval'],
      ['wasm-eval', 'eval'],
      ['ftp://secret.example.com/img.png', 'other_scheme'],
      ['vscode-file://vscode-app/private.png', 'other_scheme'],
      ['weixin://private/path', 'other_scheme'],
      ['cid:attachment-42', 'other_scheme'],
      ['chrome-extension', 'other_scheme'],
      ['constructor:payload', 'other_scheme'],
      ['constructor', 'other_scheme'],
      ['toString', 'other_scheme'],
      ['C:\\Users\\bob\\secret.png', 'unknown'],
      ['C:/Users/bob/secret.png', 'unknown'],
      ['c', 'unknown'],
      ['__proto__', 'unknown'],
      ['', 'unknown'],
      ['   ', 'unknown'],
      [undefined, 'unknown'],
      [null, 'unknown'],
      ['self', 'unknown'],
      ['none', 'unknown'],
      ['trusted-types-policy', 'unknown'],
      ['trusted-types-sink', 'unknown'],
      ['/relative/path/secret.png', 'unknown'],
      ['//host.example.com/img.png', 'unknown'],
    ];

    for (const [input, expected] of cases) {
      const reason = classifyCspBlockedUri(input);
      expect(reason).toBe(expected);
      expect(reason).not.toContain('alice');
      expect(reason).not.toContain('secret');
      expect(reason).not.toContain('vscode');
      expect(reason).not.toContain('weixin');
    }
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

    const csp = (blockedURI: string) => {
      const event = new Event('securitypolicyviolation') as SecurityPolicyViolationEvent;
      Object.assign(event, {
        effectiveDirective: 'img-src',
        violatedDirective: 'img-src',
        disposition: 'report',
        blockedURI,
      });
      document.dispatchEvent(event);
    };
    csp('file:///Users/a/1.png');
    csp('file:///Users/a/2.png');
    csp('ftp://example.com/1.png');
    now += CSP_DIAGNOSTIC_REPEAT_MS;
    csp('file:///Users/a/3.png');

    target.dispatchEvent(new Event('online'));

    expect(record.mock.calls.map(([input]) => input.code)).toEqual([
      'RENDERER_UNCAUGHT_ERROR',
      'RENDERER_UNHANDLED_REJECTION',
      'CSP_VIOLATION',
      'CSP_VIOLATION',
      'CSP_VIOLATION',
    ]);
    expect(
      record.mock.calls
        .filter(([input]) => input.code === 'CSP_VIOLATION')
        .map(([input]) => input.meta?.reason),
    ).toEqual(['file', 'other_scheme', 'file']);
    expect(notifyOnline).toHaveBeenCalledTimes(1);

    dispose();
    const after = new Event('error') as ErrorEvent;
    Object.assign(after, { error: new Error('after'), message: 'after' });
    target.dispatchEvent(after);
    expect(record).toHaveBeenCalledTimes(5);
  });
});
