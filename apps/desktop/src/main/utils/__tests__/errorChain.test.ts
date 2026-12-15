import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { describeErrorChain, extractSafeTransportErrorCode } from '../errorChain.js';

describe('describeErrorChain', () => {
  it('includes code and errno without introducing a new log line', () => {
    const socket = Object.assign(new Error('closed\r\nduring read'), { code: 'ECONNRESET', errno: -54 });
    const file = Object.assign(new Error('read failed'), { errno: -13 });
    expect(describeErrorChain(new Error('request failed', { cause: socket })))
      .toBe('request failed <- closed during read (ECONNRESET) (-54)');
    expect(describeErrorChain(file)).toBe('read failed (-13)');
  });

  it('summarizes only the first five aggregate errors and bounds the full line', () => {
    const error = new AggregateError(Array.from({ length: 7 }, (_, index) => new Error(`failure-${index}`)), 'connect');
    expect(describeErrorChain(error))
      .toBe('connect [failure-0; failure-1; failure-2; failure-3; failure-4; ...+2 more]');
    const oversized = describeErrorChain(new Error('x'.repeat(2048), { cause: error }));
    expect(oversized.length).toBeLessThanOrEqual(1024);
    expect(oversized.endsWith('...')).toBe(true);
  });

  it('does not expose a SyntaxError message or its cause', () => {
    const error = new SyntaxError('PRIVATE_RESPONSE_BODY', { cause: new Error('PRIVATE_RESPONSE_BODY') });
    expect(describeErrorChain(error)).toBe('SyntaxError');
    expect(describeErrorChain(runInNewContext('new SyntaxError("PRIVATE_RESPONSE_BODY")'))).toBe('SyntaxError');
    expect(describeErrorChain(new AggregateError([error], 'response read failed')))
      .toBe('response read failed [SyntaxError]');
  });

  it('survives throwing getters and revoked proxies', () => {
    const error = Object.defineProperty(new Error(), 'message', { get() { throw new Error('PRIVATE_GETTER'); } });
    const { proxy, revoke } = Proxy.revocable(new Error(), {});
    revoke();
    expect(describeErrorChain(error)).toBe('[error details unavailable]');
    expect(describeErrorChain(proxy)).toBe('[error details unavailable]');
  });
});

describe('extractSafeTransportErrorCode', () => {
  it('finds known codes in cause and aggregate entries and supports symbolic errno', () => {
    const nested = new TypeError('fetch failed', { cause: new AggregateError([
      { code: 'PROVIDER_PRIVATE_FAILURE' },
      new Error('socket failure', { cause: { errno: 'UND_ERR_SOCKET' } }),
    ]) });
    expect(extractSafeTransportErrorCode(nested)).toBe('UND_ERR_SOCKET');
    expect(extractSafeTransportErrorCode({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
  });

  it('maps exact Electron net.fetch failures without using text around a code', () => {
    expect(extractSafeTransportErrorCode(new Error('net::ERR_CONNECTION_REFUSED'))).toBe('ECONNREFUSED');
    expect(extractSafeTransportErrorCode(new Error('net::ERR_CONNECTION_REFUSED PRIVATE_DETAIL'))).toBe('UNKNOWN');
  });

  it.each([
    'PROVIDER_PRIVATE_FAILURE', '123456', 123456, 'CLIENT_TIMEOUT', 'ENOTFOUND_PRIVATE',
  ])('classifies unrecognized code %s as UNKNOWN', (code) => {
    expect(extractSafeTransportErrorCode({ code })).toBe('UNKNOWN');
  });

  it('bounds traversal and handles hostile values without throwing', () => {
    const found = { code: 'ENOTFOUND' };
    const deep = Array.from({ length: 4 }).reduce<unknown>(cause => ({ cause }), found);
    const entry = Object.defineProperty({}, 'code', { get() { throw new Error('PRIVATE_GETTER'); } });
    const cycle: { cause?: unknown } = {};
    cycle.cause = cycle;
    expect(extractSafeTransportErrorCode(deep)).toBe('ENOTFOUND');
    expect(extractSafeTransportErrorCode({ cause: deep })).toBe('UNKNOWN');
    expect(extractSafeTransportErrorCode(new AggregateError([entry, found]))).toBe('ENOTFOUND');
    expect(extractSafeTransportErrorCode(new AggregateError([...Array(5).fill(entry), found]))).toBe('UNKNOWN');
    expect(extractSafeTransportErrorCode(cycle)).toBe('UNKNOWN');
  });

  it('uses the known abort source before examining the error', () => {
    const reason = { code: 'ETIMEDOUT' };
    expect(extractSafeTransportErrorCode(reason, { timedOut: true })).toBe('CLIENT_TIMEOUT');
    expect(extractSafeTransportErrorCode(reason, { aborted: true })).toBe('ABORTED');
  });
});
