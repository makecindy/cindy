import { describe, expect, it } from 'vitest';
import { deriveDiagnosticsAuthScope } from './diagnosticsAuthScope';

describe('diagnostics auth scope', () => {
  const signedIn = { initialized: true, switching: false, accountKey: 'cn:user-123', hasUser: true };

  it('stays pending until sign-in state has loaded or while switching accounts', () => {
    expect(deriveDiagnosticsAuthScope({ ...signedIn, initialized: false })).toBeUndefined();
    expect(deriveDiagnosticsAuthScope({ ...signedIn, switching: true })).toBeUndefined();
    expect(deriveDiagnosticsAuthScope({ ...signedIn, accountKey: '' })).toBeUndefined();
  });

  it('reports signed-out sessions as null', () => {
    expect(deriveDiagnosticsAuthScope({ initialized: true, switching: false, accountKey: '', hasUser: false })).toBeNull();
  });

  it('derives a stable opaque scope that never contains the account id', () => {
    const scope = deriveDiagnosticsAuthScope(signedIn);
    expect(scope).toMatch(/^acct-[0-9a-f]{32}$/);
    expect(scope).not.toContain('user-123');
    expect(deriveDiagnosticsAuthScope({ ...signedIn })).toBe(scope);
    expect(deriveDiagnosticsAuthScope({ ...signedIn, accountKey: 'cn:user-456' })).not.toBe(scope);
  });
});
