import { afterEach, expect, it, vi } from 'vitest';

import {
  clearRemoteSendRejection, noteRemoteSendFailure, recordSendDiagnostic, rememberRemoteSendRejection,
  remoteSendDiagnosticScope, remoteSendFailureOf, sendDiagnosticPowerContext, sendDiagnosticRef,
  sendDiagnosticTime, withRemoteSendDiagnosticScope,
} from '../sendDiagnostics';

afterEach(() => vi.restoreAllMocks());

it.each(['enter', 'exit'] as const)('preserves the send outcome and never repeats dispatch if diagnostic scope fails on %s', phase => {
  vi.spyOn(remoteSendDiagnosticScope, 'run').mockImplementation((_scope, send) => {
    if (phase === 'exit') send();
    throw new Error('diagnostic scope unavailable');
  });
  const success = Promise.resolve('accepted');
  const send = vi.fn(() => success);
  expect(withRemoteSendDiagnosticScope({}, send)).toBe(success);
  expect(send).toHaveBeenCalledOnce();

  const original = new Error('business failure');
  const reject = vi.fn(() => { throw original; });
  expect(() => withRemoteSendDiagnosticScope({}, reject)).toThrow(original);
  expect(reject).toHaveBeenCalledOnce();
});

it('isolates diagnostic metadata and clock failures', () => {
  const unavailable = () => { throw new Error('diagnostics unavailable'); };
  const scope = vi.spyOn(remoteSendDiagnosticScope, 'getStore').mockImplementation(unavailable);
  const failure = { hop: 'local-to-host', stage: 'link-ensure' } as const;
  expect(() => clearRemoteSendRejection()).not.toThrow();
  expect(() => rememberRemoteSendRejection(failure.hop, failure.stage, new Error())).not.toThrow();
  expect(scope).toHaveBeenCalledTimes(2);
  expect(() => noteRemoteSendFailure(1 as unknown as Error, failure)).not.toThrow();
  expect(remoteSendFailureOf(new Proxy(new Error(), { getPrototypeOf: unavailable }))).toBeUndefined();
  expect(sendDiagnosticRef(null as unknown as string)).toBeUndefined();

  const power = vi.spyOn(sendDiagnosticPowerContext, 'snapshot').mockImplementation(unavailable);
  expect(() => recordSendDiagnostic('invoke timeout', 'power-fault', () => ({}))).not.toThrow();
  expect(power).toHaveBeenCalledOnce();
  vi.spyOn(performance, 'now').mockImplementation(unavailable);
  expect(sendDiagnosticTime()).toBeUndefined();
  expect(() => recordSendDiagnostic('invoke timeout', 'clock-fault', () => ({}))).not.toThrow();
});

it('rate limits recovery diagnostics independently for each wait', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(20_000);
  const fields = vi.fn(() => ({}));
  for (const waitRef of ['first', 'second', 'first', 'second']) {
    recordSendDiagnostic('network recovery check', 'wait-rate-test', fields, waitRef);
  }
  expect(fields).toHaveBeenCalledTimes(2);
  now.mockReturnValue(21_000);
  recordSendDiagnostic('network recovery check', 'wait-rate-test', fields, 'first');
  expect(fields).toHaveBeenCalledTimes(3);
});
