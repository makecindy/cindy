import { describe, expect, it, vi } from 'vitest';
import { mergeGatewayVideoBilling, readGatewayVideoBilling } from '../gatewayVideoSettlementHeader.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn }) }));

function response(headers: Record<string, string> = {}, status = 200): Response {
  return new Response(null, { status, headers });
}

const pendingHeaders = {
  'X-Xindong-Billing-Mode': 'final',
  'X-Xindong-Settlement-Ref': 'stable-ref',
  'X-Xindong-Settlement-State': 'pending',
  'X-Xindong-Currency': 'CNY',
};
const completeHeaders = {
  ...pendingHeaders,
  'X-Xindong-Settlement-State': 'complete',
  'X-Xindong-Charged-Amount': '0.1234567890123456789',
  'X-Xindong-Currency': 'CNY',
  'X-Xindong-Settlement-Id': 'settlement-id',
  'X-Xindong-Settlement-Outcome': 'succeeded',
};

describe('video settlement response projection', () => {
  it('distinguishes missing mode, legacy, pending, and a final response with incomplete headers', () => {
    expect(readGatewayVideoBilling(response())).toEqual({ mode: 'unknown' });
    expect(readGatewayVideoBilling(response({ 'X-Xindong-Billing-Mode': 'legacy' }))).toEqual({ mode: 'legacy' });
    expect(readGatewayVideoBilling(response(pendingHeaders))).toEqual({
      mode: 'final', settlement: { ref: 'stable-ref', state: 'pending', currency: 'CNY' },
    });
    expect(readGatewayVideoBilling(response({ 'X-Xindong-Billing-Mode': 'final' }))).toEqual({
      mode: 'final', settlement: null,
    });
  });

  it.each(['', 'complete'])('keeps a pending binding only for successful creation with incomplete state %s', (state) => {
    const headers = { ...pendingHeaders, 'X-Xindong-Settlement-State': state };
    expect(readGatewayVideoBilling(response(headers, 202), 'creation')).toEqual({
      mode: 'final', settlement: { ref: 'stable-ref', state: 'pending', currency: 'CNY' },
    });
    expect(readGatewayVideoBilling(response(headers, 202))).toEqual({ mode: 'final', settlement: null });
    expect(readGatewayVideoBilling(response(headers, 500), 'creation')).toEqual({ mode: 'final', settlement: null });
    expect(readGatewayVideoBilling(response(headers, 403), 'creation')).toEqual({ mode: 'unknown' });
  });

  it.each(['X-Xindong-Settlement-Ref', 'X-Xindong-Currency'])('requires a valid %s for an incomplete creation', (header) => {
    expect(readGatewayVideoBilling(response({
      ...pendingHeaders, 'X-Xindong-Settlement-State': '', [header]: '',
    }, 202), 'creation')).toEqual({ mode: 'final', settlement: null });
  });

  it('uses each Cindy settlement field ahead of its legacy equivalent', () => {
    const conflicting = response({
      'X-Xindong-Billing-Mode': 'legacy',
      'X-Xindong-Settlement-Ref': 'old-ref',
      'X-Xindong-Settlement-State': 'pending',
      'X-Xindong-Currency': 'USD',
      'X-Xindong-Charged-Amount': '9',
      'X-Xindong-Settlement-Id': 'old-id',
      'X-Xindong-Settlement-Outcome': 'old-outcome',
      ...Object.fromEntries(Object.entries(completeHeaders).map(([name, value]) => [name.replace('X-Xindong-', 'Cindy-'), value])),
    });
    warn.mockClear();
    expect(readGatewayVideoBilling(conflicting)).toEqual(readGatewayVideoBilling(response(completeHeaders)));
    readGatewayVideoBilling(conflicting);
    expect(warn).toHaveBeenCalledExactlyOnceWith('Conflicting Gateway video settlement headers', { field: 'Billing-Mode' });
  });

  it('preserves exact decimal charged amount and uses ref separately from settlement id', () => {
    expect(readGatewayVideoBilling(response(completeHeaders))).toEqual({
      mode: 'final',
      settlement: {
        ref: 'stable-ref', state: 'complete', settlementId: 'settlement-id',
        chargedAmount: '0.1234567890123456789', currency: 'CNY', outcome: 'succeeded',
      },
    });
  });

  it.each(['succeeded', 'failed', 'cancelled', 'expired', 'timeout', 'future_outcome'])(
    'accepts confirmed zero amount without inferring status from outcome %s', (outcome) => {
      expect(readGatewayVideoBilling(response({
        ...completeHeaders,
        'X-Xindong-Charged-Amount': '0.000000000',
        'X-Xindong-Settlement-Outcome': outcome,
      }))).toMatchObject({
        mode: 'final', settlement: { state: 'complete', chargedAmount: '0.000000000', outcome },
      });
    },
  );

  it.each(['', '-1', 'NaN', 'Infinity', '1e-9', '1, 2', '0.'])(
    'never substitutes zero for invalid charged amount %s', (amount) => {
      expect(readGatewayVideoBilling(response({
        ...completeHeaders, 'X-Xindong-Charged-Amount': amount,
      }))).toEqual({ mode: 'final', settlement: null });
    },
  );

  it.each([200, 404, 410, 500, 503])('reads authorized settlement independently of HTTP %s', (status) => {
    expect(readGatewayVideoBilling(response(completeHeaders, status))).toMatchObject({
      mode: 'final', settlement: { state: 'complete', ref: 'stable-ref', chargedAmount: '0.1234567890123456789' },
    });
  });

  it.each([401, 403, 404, 500])('preserves unknown when HTTP %s has no settlement headers', (status) => {
    expect(readGatewayVideoBilling(response({}, status))).toEqual({ mode: 'unknown' });
  });

  it.each([401, 403])('ignores unexpected settlement headers on authorization failure %s', (status) => {
    expect(readGatewayVideoBilling(response(completeHeaders, status))).toEqual({ mode: 'unknown' });
  });

  it('requires a recognized frozen currency even for pending', () => {
    for (const currency of ['', 'EUR', 'cny']) {
      expect(readGatewayVideoBilling(response({
        ...pendingHeaders, 'X-Xindong-Currency': currency,
      }))).toEqual({ mode: 'final', settlement: null });
    }
  });

  it('preserves known final mode and refuses another ref, missing mode, legacy, or reordered pending', () => {
    const pending = readGatewayVideoBilling(response(pendingHeaders));
    const complete = readGatewayVideoBilling(response(completeHeaders));
    const unrelated = readGatewayVideoBilling(response({ ...completeHeaders, 'X-Xindong-Settlement-Ref': 'other-ref' }));
    expect(mergeGatewayVideoBilling(pending, unrelated)).toEqual(pending);
    expect(mergeGatewayVideoBilling(pending, readGatewayVideoBilling(response({
      ...completeHeaders, 'X-Xindong-Currency': 'USD',
    })))).toEqual(pending);
    expect(mergeGatewayVideoBilling(pending, { mode: 'unknown' })).toEqual(pending);
    expect(mergeGatewayVideoBilling(pending, { mode: 'legacy' })).toEqual(pending);
    expect(mergeGatewayVideoBilling(pending, complete)).toEqual(complete);
    expect(mergeGatewayVideoBilling(complete, pending)).toEqual(complete);
    expect(mergeGatewayVideoBilling(complete, unrelated)).toEqual(complete);
    expect(mergeGatewayVideoBilling(complete, { mode: 'unknown' })).toEqual(complete);
    expect(mergeGatewayVideoBilling(complete, complete)).toEqual(complete);
  });
});
