import { describe, expect, it } from 'vitest';

import {
  TurnRetryTracker,
  buildBackendUnreachableMessage,
  describeOutboundPath,
  RETRY_ESCALATION_MAX_COUNT,
  RETRY_ESCALATION_MAX_ELAPSED_MS,
  type OutboundPathFact,
} from './retry-escalation.js';

describe('TurnRetryTracker', () => {
  it('does not escalate before the count threshold', () => {
    const t = new TurnRetryTracker();
    let last;
    for (let i = 0; i < RETRY_ESCALATION_MAX_COUNT - 1; i += 1) {
      last = t.track('turn-1', 1000 + i * 1000);
    }
    expect(last!.escalate).toBe(false);
    expect(last!.retryCount).toBe(RETRY_ESCALATION_MAX_COUNT - 1);
  });

  it('escalates at the count threshold', () => {
    const t = new TurnRetryTracker();
    let last;
    for (let i = 0; i < RETRY_ESCALATION_MAX_COUNT; i += 1) {
      last = t.track('turn-1', 1000 + i * 100);
    }
    expect(last!.escalate).toBe(true);
    expect(last!.retryCount).toBe(RETRY_ESCALATION_MAX_COUNT);
  });

  it('escalates when the elapsed time crosses the cap even with few retries', () => {
    const t = new TurnRetryTracker();
    t.track('turn-1', 0);
    const slow = t.track('turn-1', RETRY_ESCALATION_MAX_ELAPSED_MS + 1);
    expect(slow.retryCount).toBe(2);
    expect(slow.escalate).toBe(true);
  });

  it('treats a turnId change as a fresh sequence', () => {
    const t = new TurnRetryTracker();
    for (let i = 0; i < RETRY_ESCALATION_MAX_COUNT - 1; i += 1) {
      t.track('turn-1', i * 1000);
    }
    const fresh = t.track('turn-2', 999_000);
    expect(fresh.retryCount).toBe(1);
    expect(fresh.escalate).toBe(false);
  });

  it('reset() clears the sequence', () => {
    const t = new TurnRetryTracker();
    for (let i = 0; i < RETRY_ESCALATION_MAX_COUNT - 1; i += 1) {
      t.track('turn-1', i * 1000);
    }
    t.reset();
    const fresh = t.track('turn-1', 999_000);
    expect(fresh.retryCount).toBe(1);
    expect(fresh.escalate).toBe(false);
  });
});

describe('buildBackendUnreachableMessage', () => {
  it('remote variant names the host, keeps the last error, and points at the proxy tunnel setting', () => {
    const msg = buildBackendUnreachableMessage({
      isRemote: true,
      remoteHostId: 'gpu-box',
      retryCount: 30,
      elapsedMs: 32_000,
      lastError: 'unexpected status 403 Forbidden',
    });
    expect(msg).toContain('"gpu-box"');
    expect(msg).toContain('chatgpt.com');
    expect(msg).toContain('403 Forbidden');
    expect(msg).toContain('30 times');
    expect(msg).toContain('32s');
    expect(msg).toContain('Route agent traffic via local proxy');
  });

  it('local variant omits the tunnel hint and host', () => {
    const msg = buildBackendUnreachableMessage({
      isRemote: false,
      retryCount: 5,
      elapsedMs: 121_000,
      lastError: 'fetch failed',
    });
    expect(msg).toContain('fetch failed');
    expect(msg).toContain('121s');
    expect(msg).not.toContain('local proxy');
    expect(msg).not.toContain('SSH remote hosts');
  });

  it('collapses whitespace and truncates a pathological last error', () => {
    const long = `line1\nline2   ${'x'.repeat(500)}`;
    const msg = buildBackendUnreachableMessage({
      isRemote: true,
      remoteHostId: 'h',
      retryCount: 1,
      elapsedMs: 0,
      lastError: long,
    });
    expect(msg).not.toContain('\nline2');
    expect(msg.length).toBeLessThan(900);
  });

  it('local variant replaces the generic cause list with the measured outbound path', () => {
    const msg = buildBackendUnreachableMessage({
      isRemote: false,
      retryCount: 30,
      elapsedMs: 30_000,
      lastError: 'fetch failed',
      outboundPath: {
        source: 'system',
        kind: 'direct',
        upstream: 'https://chatgpt.com',
      },
    });
    expect(msg).toContain('direct connection');
    expect(msg).toContain('https://chatgpt.com');
    expect(msg).not.toContain('Likely causes');
  });

  it('falls back to the generic cause list when no outbound fact is available', () => {
    const msg = buildBackendUnreachableMessage({
      isRemote: false,
      retryCount: 30,
      elapsedMs: 30_000,
      lastError: 'fetch failed',
      outboundPath: null,
    });
    expect(msg).toContain('Likely causes');
  });

  it('never attaches the local outbound path to a remote failure', () => {
    const msg = buildBackendUnreachableMessage({
      isRemote: true,
      remoteHostId: 'gpu-box',
      retryCount: 30,
      elapsedMs: 30_000,
      lastError: 'Network unreachable',
      outboundPath: {
        source: 'env',
        kind: 'proxy',
        proxy: 'http://127.0.0.1:7890',
        upstream: 'https://chatgpt.com',
      },
    });
    expect(msg).not.toContain('127.0.0.1:7890');
    expect(msg).not.toContain("Cindy's outbound path");
    expect(msg).toContain('Route agent traffic via local proxy');
  });
});

describe('describeOutboundPath', () => {
  const fact = (over: Partial<OutboundPathFact>): OutboundPathFact => ({
    source: 'system',
    kind: 'direct',
    upstream: 'https://chatgpt.com',
    ...over,
  });

  it('names the proxy and where the verdict came from', () => {
    expect(describeOutboundPath(fact({
      kind: 'proxy', proxy: 'http://127.0.0.1:7890', source: 'env',
    }))).toContain('via http://127.0.0.1:7890');
    expect(describeOutboundPath(fact({
      kind: 'proxy', proxy: 'socks5://127.0.0.1:7891', source: 'system',
    }))).toContain('system proxy settings');
  });

  it('states a system-sourced direct path without asserting the system has no proxy', () => {
    const text = describeOutboundPath(fact({ source: 'system', kind: 'direct' }));
    expect(text).toContain('direct connection');
    expect(text).toContain('no proxy env var is set');
    expect(text).toContain('returned a direct route for this upstream');
    expect(text).toContain('bypassing this host');
    expect(text).not.toContain('reported none');
  });

  it('renders an env-sourced direct path as a bypass, never as missing proxy config', () => {
    const text = describeOutboundPath(fact({ source: 'env', kind: 'direct' }));
    expect(text).toContain('proxy env vars are set');
    expect(text).toContain('NO_PROXY');
    expect(text).toContain('bypassed');
    expect(text).not.toContain('no proxy env var is set');
    expect(text).not.toContain('reported none');
  });

  it('renders an unsupported system proxy as configured-but-unusable, not as absent', () => {
    const text = describeOutboundPath(fact({ source: 'system', kind: 'unsupported' }));
    expect(text).toContain('do list a proxy');
    expect(text).toContain('cannot use');
    expect(text).toContain('SOCKS5');
    expect(text).not.toContain('no proxy env var is set');
  });

  it('points env-sourced unsupported values at the variable, not the system settings', () => {
    const text = describeOutboundPath(fact({ source: 'env', kind: 'unsupported' }));
    expect(text).toContain('proxy env var is set');
    expect(text).toContain('http:// or socks5://');
    expect(text).not.toContain('system proxy settings');
  });

  it('always returns a non-empty diagnostic for every kind', () => {
    for (const kind of ['proxy', 'direct', 'unsupported', 'unknown'] as const) {
      for (const source of ['env', 'system'] as const) {
        expect(describeOutboundPath(fact({ kind, source })).length).toBeGreaterThan(0);
      }
    }
  });

  it('marks an unresolved path as a guess rather than a confirmed no-proxy', () => {
    const text = describeOutboundPath(fact({ kind: 'unknown', reason: 'resolve_timeout' }));
    expect(text).toContain('could not determine');
    expect(text).toContain('resolve_timeout');
    expect(text).toContain('a guess');
    expect(text).not.toContain('reported none');
  });
});
