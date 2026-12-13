import { describe, expect, it, vi } from 'vitest';
import { createLiziMcpProviders, type XdtHelperMcpDeps } from '@cindy/mcps';
import { readAcpSendToSessionHint } from '../acpSendToSessionHint.js';

function fixture(deps: XdtHelperMcpDeps = {}) {
  const providers = createLiziMcpProviders({ xdtHelper: deps }).map(provider => ({
    ...provider, capability: { title: provider.name, description: '', source: 'builtin' as const },
  }));
  return { agentKind: 'acp' as const, providers,
    context: { agentKind: 'pi' as const, workingDir: '/fixture', sessionId: 'fixture-task', sessionInstanceId: 'fixture-runtime' },
    hasAcceptedHelper: () => true, isCurrent: () => true };
}

describe('ACP buddy delivery capability', () => {
  it('uses actual progressive discovery without authorizing or sending a message', async () => {
    const sendToSession = vi.fn();
    const authorizeCall = vi.fn();
    expect(await readAcpSendToSessionHint(fixture({ sendToSession, authorizeCall })))
      .toEqual({ agentKind: 'acp', supportsRemote: false });
    expect(await readAcpSendToSessionHint({ ...fixture({ sendToSession, authorizeCall }), supportsRemote: true }))
      .toEqual({ agentKind: 'acp', supportsRemote: true });
    expect(await readAcpSendToSessionHint({ ...fixture({ sendToSession, authorizeCall }), supportsRemote: false }))
      .toEqual({ agentKind: 'acp', supportsRemote: false });
    expect(sendToSession).not.toHaveBeenCalled();
    expect(authorizeCall).not.toHaveBeenCalled();
  });

  it.each(['missing-port', 'restricted', 'no-bridge', 'review', 'remote', 'stale'] as const)
    ('keeps %s unavailable', async state => {
      const sendToSession = vi.fn();
      const input = fixture({ ...(state === 'missing-port' ? {} : { sendToSession }),
        resolveSurface: async () => state === 'restricted' ? 'restricted' : 'default' });
      expect(await readAcpSendToSessionHint({ ...input,
        supportsRemote: true,
        reviewMode: state === 'review', hasAcceptedHelper: () => state !== 'no-bridge',
        isCurrent: () => state !== 'stale',
        context: { ...input.context, ...(state === 'remote' ? { remoteHostId: 'fixture-host' } : {}) },
      })).toBeUndefined();
      expect(sendToSession).not.toHaveBeenCalled();
    });

  it('rechecks the task surface and discards a prior runtime generation after discovery', async () => {
    let restricted = false;
    let current = true;
    let duringRead = () => {};
    const input = fixture({ sendToSession: vi.fn(), resolveSurface: async () => {
      duringRead();
      return restricted ? 'restricted' : 'default';
    } });
    input.isCurrent = () => current;
    expect(await readAcpSendToSessionHint(input)).toBeDefined();
    restricted = true;
    expect(await readAcpSendToSessionHint(input)).toBeUndefined();
    restricted = false;
    duringRead = () => { current = false; };
    expect(await readAcpSendToSessionHint(input)).toBeUndefined();
    current = true;
    duringRead = () => {};
    expect(await readAcpSendToSessionHint(input)).toBeDefined();
  });
});
