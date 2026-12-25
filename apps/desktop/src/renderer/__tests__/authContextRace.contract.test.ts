import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('AuthContext auth-state races', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/renderer/contexts/AuthContext.tsx'),
    'utf8',
  );
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/App.tsx'), 'utf8');

  it('applies identity synchronously and resets session snapshot on account switch', () => {
    expect(source).toContain('activeDataOwnerIdRef.current !== state.dataOwnerId');
    expect(source).toContain('sessionsStore.reset();');
    expect(source).toContain('setUser(incoming);');
    expect(source).not.toContain('meService');
    expect(source).not.toContain('apiRequest<');
    expect(source).not.toContain('getMe(');
  });

  it('repartitions every owner-scoped renderer store at the same boundary', () => {
    const applyStart = source.indexOf('const applyIncomingState = useCallback');
    expect(applyStart).toBeGreaterThan(-1);
    const applyBlock = source.slice(applyStart, source.indexOf('[applyIncomingUser]', applyStart));
    for (const call of [
      'setNewMakerDraftOwner(state.dataOwnerId);',
      'setProviderModelMemoryOwner(state.dataOwnerId);',
      'setModelEnginePrefsOwner(state.dataOwnerId);',
      'setModelFavoritesOwner(state.dataOwnerId);',
      'setRecentModelsOwner(state.dataOwnerId);',
    ]) {
      expect(applyBlock).toContain(call);
    }
  });

  it('applies the complete owner transition on local-mode boundaries', () => {
    for (const entry of ['const enterLocalMode = useCallback', 'const exitLocalMode = useCallback']) {
      const start = source.indexOf(entry);
      expect(start).toBeGreaterThan(-1);
      const block = source.slice(start, source.indexOf('[applyIncomingState, runDataOwnerBoundary]', start));
      expect(block).toContain('applyIncomingState(state);');
      expect(block).not.toContain('setModelEnginePrefsOwner(state.dataOwnerId);');
    }
  });

  it('ignores initialize results after a newer pushed auth event', () => {
    expect(source).toContain('authStateVersionRef.current += 1;');
    expect(source).toContain('authStateVersionRef.current !== initializeVersion');
  });

  it('clears login progress at auth boundaries', () => {
    expect(source).toContain('setLoginState(null);');
    expect(source).toContain('clearWorkersCache();');
  });

  it('publishes a data-owner generation at every auth boundary', () => {
    expect(source).toContain('cancelRemoteOptimisticSendsForDataOwnerBoundary();');
    expect(source).toContain('setDataOwnerGeneration(dataOwnerId, ownerGeneration);');
    expect(source).toContain('recentWorkdirsStore.setDataOwner(getDataOwnerGeneration());');
    expect(source).toContain('invalidateProvidersSnapshot();');
    expect(source).toContain('publishDataOwnerGeneration(');
    expect(source).toContain('{ finalizeSessions: ownerBoundaryCommitted && !initialOwnerHydration }');
    const sessionExpiredAt = source.indexOf('window.electronAPI.onAuthSessionExpired(');
    expect(sessionExpiredAt).toBeGreaterThan(-1);
    const expiredInvalidateAt = source.indexOf(
      'publishDataOwnerGeneration(null);',
      sessionExpiredAt,
    );
    const expiredConfirmAt = source.indexOf('void confirm({', sessionExpiredAt);
    expect(expiredInvalidateAt).toBeGreaterThan(sessionExpiredAt);
    expect(expiredConfirmAt).toBeGreaterThan(expiredInvalidateAt);
    expect(source.match(/publishDataOwnerGeneration\(null\);/g)?.length).toBeGreaterThanOrEqual(2);
    expect(source.indexOf('cancelRemoteOptimisticSendsForDataOwnerBoundary();')).toBeLessThan(
      source.indexOf('setDataOwnerGeneration(dataOwnerId, ownerGeneration);'),
    );
    const enterLocal = source.indexOf('const enterLocalMode = useCallback');
    const exitLocal = source.indexOf('const exitLocalMode = useCallback');
    expect(source.indexOf('applyIncomingState(state);', enterLocal)).toBeLessThan(exitLocal);
    expect(source.indexOf('applyIncomingState(state);', exitLocal)).toBeGreaterThan(exitLocal);
    expect(source).toContain('activeDataOwnerGenerationRef.current');
    expect(source).toContain('setDataOwnerRecoveryEpoch((epoch) => epoch + 1);');
    expect(appSource).toContain("`${dataOwnerId ?? 'signed-out'}:${dataOwnerRecoveryEpoch}`");
    expect(appSource).toContain('<RouterProvider key={ownerKey} router={router} />');
  });

  it('projects browser waiting state before the main-process loopback request settles', () => {
    expect(source).toContain("if (action.type === 'start-browser')");
    expect(source).toContain("setLoginState({ step: 'browser-redirect', label: action.label });");
  });

  it('auto-continues a sole method-choice so fake pickers never paint', () => {
    expect(source).toContain('soleLoginMethod(result.state.methods)');
    expect(source).toContain("type: 'start-browser'");
    expect(source).toContain('providerOrConnectionId: sole.connectionId');
    expect(source).toContain("type: 'request-code'");
    expect(source).toContain("kind: 'email'");
    expect(source).toContain('identifier: result.state.email');
    const projectWaiting = source.indexOf(
      "setLoginState({ step: 'browser-redirect', label: action.label });",
    );
    const autoStart = source.indexOf('soleLoginMethod(result.state.methods)');
    expect(projectWaiting).toBeGreaterThan(-1);
    expect(autoStart).toBeGreaterThan(projectWaiting);
  });

  it('gates the sole-email auto request-code behind the login captcha gate', () => {
    expect(source).toContain("from '@/lib/loginCaptchaGate'");
    const gateAt = source.indexOf('getLoginEmailCaptchaGate()');
    const autoRequestAt = source.indexOf("type: 'request-code'");
    expect(gateAt).toBeGreaterThan(-1);
    expect(gateAt).toBeLessThan(autoRequestAt);
    expect(source).toContain('if (captchaToken === null)');
    expect(source).toContain('captchaToken,');
  });
});
