import { afterEach, describe, expect, it } from 'vitest';

import {
  consumePendingProjectFocus,
  getPendingProjectFocus,
  requestProjectFocus,
} from '@/state/pendingProjectFocus';

afterEach(() => {
  consumePendingProjectFocus();
});

describe('session-only project focus requests', () => {
  it('records a locate request that carries only a session id', () => {
    requestProjectFocus('', { sessionId: 'session-1' });
    const pending = getPendingProjectFocus();
    expect(pending?.workingDir).toBe('');
    expect(pending?.sessionId).toBe('session-1');
    const firstNonce = pending?.nonce;
    requestProjectFocus('', { sessionId: 'session-1' });
    expect(getPendingProjectFocus()?.nonce).toBeGreaterThan(firstNonce ?? 0);
  });

  it('ignores requests with neither a working dir nor a session id', () => {
    requestProjectFocus('/some/project');
    const before = getPendingProjectFocus();
    requestProjectFocus('');
    expect(getPendingProjectFocus()).toBe(before);
  });

  it('keeps working-dir requests working', () => {
    requestProjectFocus('/some/project', { sessionId: 'session-2' });
    expect(getPendingProjectFocus()?.workingDir).toBe('/some/project');
    expect(getPendingProjectFocus()?.sessionId).toBe('session-2');
  });
});
