import { describe, expect, it } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import {
  buildMobileSessionDeepLink,
  buildMobileSessionMessageDeepLink,
  extractSessionLinkIds,
  isCindyDeepLinkUrl,
  parseProjectDeepLinkUrl,
  parseSessionDeepLinkUrl,
  resolveSessionLinkDeviceId,
  shortSessionId,
} from '@/session/sessionLinks';

describe('session links', () => {
  it('matches the desktop xdt-maker session deep link format', () => {
    expect(buildMobileSessionDeepLink('session/with space')).toBe(
      'cindy://session/session%2Fwith%20space',
    );
  });

  it('parses session deep links with optional message anchor', () => {
    expect(parseSessionDeepLinkUrl('cindy://session/abc-123')).toEqual({
      sessionId: 'abc-123',
      messageClientId: null,
      deviceId: null,
    });
    expect(parseSessionDeepLinkUrl('cindycn://session/abc-123?device=mac-1&message=m-1')).toEqual({
      sessionId: 'abc-123',
      messageClientId: 'm-1',
      deviceId: 'mac-1',
    });
    expect(parseSessionDeepLinkUrl('CindyCN://session/AbC-123')).toEqual({
      sessionId: 'AbC-123',
      messageClientId: null,
      deviceId: null,
    });
    expect(parseSessionDeepLinkUrl('cindydev://session/abc-123')).toEqual({
      sessionId: 'abc-123',
      messageClientId: null,
      deviceId: null,
    });
    expect(parseProjectDeepLinkUrl('CindyCN://project/%2Ftmp%2Fdemo')).toEqual({
      workingDir: '/tmp/demo',
    });
    expect(isCindyDeepLinkUrl('cindycn://gift/ABC')).toBe(true);
    expect(isCindyDeepLinkUrl('CindyCN://chat-invite/xyz')).toBe(true);
    expect(isCindyDeepLinkUrl('cindydev://session/1')).toBe(true);
    expect(isCindyDeepLinkUrl('https://example.com')).toBe(false);
    expect(parseSessionDeepLinkUrl('xdt-maker://session/abc-123')).toEqual({
      sessionId: 'abc-123',
      messageClientId: null,
      deviceId: null,
    });
    expect(parseSessionDeepLinkUrl(buildMobileSessionMessageDeepLink('abc', 'client/9'))).toEqual({
      sessionId: 'abc',
      messageClientId: 'client/9',
      deviceId: null,
    });
    expect(parseSessionDeepLinkUrl('xdt-maker://session/abc?message=')).toEqual({
      sessionId: 'abc',
      messageClientId: null,
      deviceId: null,
    });
    expect(parseSessionDeepLinkUrl('xdt-maker://session/abc?message=%ZZ')).toEqual({
      sessionId: 'abc',
      messageClientId: null,
      deviceId: null,
    });
    expect(parseSessionDeepLinkUrl('xdt-maker://project/foo')).toBeNull();
    expect(parseSessionDeepLinkUrl('xdt-maker://session/')).toBeNull();
    expect(parseSessionDeepLinkUrl('xdt-maker://session/%ZZ')).toBeNull();
  });

  it('parses the frozen device parameter emitted by desktop deep links', () => {
    expect(parseSessionDeepLinkUrl('cindy://session/abc?device=dev-studio')).toEqual({
      sessionId: 'abc',
      messageClientId: null,
      deviceId: 'dev-studio',
    });
    expect(parseSessionDeepLinkUrl('cindy://session/abc?message=m1&device=dev-1')).toEqual({
      sessionId: 'abc',
      messageClientId: 'm1',
      deviceId: 'dev-1',
    });
    expect(parseSessionDeepLinkUrl('cindy://session/abc?device=')).toEqual({
      sessionId: 'abc',
      messageClientId: null,
      deviceId: null,
    });
    expect(parseSessionDeepLinkUrl('cindy://session/abc?device=%ZZ&message=m1')).toEqual({
      sessionId: 'abc',
      messageClientId: 'm1',
      deviceId: null,
    });
  });

  it('extracts unique session ids from message text', () => {
    const a = 'xdt-maker://session/03e0c22d-19db-4ac5-814f-1ea04040b471';
    const b = 'cindycn://session/aaaa1111-2222-3333-4444-555566667777?message=m1';
    expect(extractSessionLinkIds(`看 ${a} 和 ${b},还有重复 ${a}。`)).toEqual([
      '03e0c22d-19db-4ac5-814f-1ea04040b471',
      'aaaa1111-2222-3333-4444-555566667777',
    ]);
    expect(extractSessionLinkIds('CindyCN://session/Task CINDYDEV://Session/Other')).toEqual(['Task']);
    expect(extractSessionLinkIds('没有链接')).toEqual([]);
  });

  it('freezes the owner device into generated links in the desktop query order', () => {
    expect(buildMobileSessionDeepLink('abc', { deviceId: 'device/1' })).toBe(
      'cindy://session/abc?device=device%2F1',
    );
    expect(buildMobileSessionMessageDeepLink('abc', 'client/9', { deviceId: 'device/1' })).toBe(
      'cindy://session/abc?message=client%2F9&device=device%2F1',
    );
    expect(parseSessionDeepLinkUrl(buildMobileSessionMessageDeepLink('abc', 'client/9', { deviceId: 'device/1' }))).toEqual({
      sessionId: 'abc',
      messageClientId: 'client/9',
      deviceId: 'device/1',
    });
    expect(buildMobileSessionMessageDeepLink('abc', 'c1', { deviceId: null })).toBe('cindy://session/abc?message=c1');
  });

  it.each([
    [{ canonicalDeviceId: 'canonical', deviceLinkDeviceId: 'physical' }, 'canonical'],
    [{ deviceLinkDeviceId: 'physical' }, 'physical'],
    [null, 'route'],
  ] as const)('uses current session ownership before the retained route: %j', (session, expected) => {
    const options = { session, deviceId: 'route' };
    expect(parseSessionDeepLinkUrl(buildMobileSessionDeepLink('abc', options))?.deviceId).toBe(expected);
    expect(parseSessionDeepLinkUrl(buildMobileSessionMessageDeepLink('abc', 'm1', options))?.deviceId).toBe(expected);
  });

  it('keeps the shared task scope even when the same session id is listed on another device', () => {
    const deviceId = sharedTaskHostPeer('shared-task', 'host-device');
    const target = parseSessionDeepLinkUrl(buildMobileSessionDeepLink('abc', {
      session: { canonicalDeviceId: 'physical-host', deviceLinkDeviceId: deviceId },
    }))!;
    expect(target.deviceId).toBe(deviceId);
    expect(buildMobileSessionMessageDeepLink('abc', 'm1', { deviceId })).toBe('cindy://session/abc?message=m1');
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'other-device',
      linkedDeviceId: target.deviceId,
    })).toBe(deviceId);
    expect(resolveSessionLinkDeviceId({
      linkedDeviceId: null,
      currentDeviceId: deviceId,
    })).toBe(deviceId);
  });

  it('resolves the device for a session link, falling back when the target is not listed', () => {
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'listed',
      linkedDeviceId: 'linked',
      currentDeviceId: 'current',
    })).toBe('listed');
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: undefined,
      linkedDeviceId: 'linked',
      currentDeviceId: 'current',
    })).toBe('linked');
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: undefined,
      linkedDeviceId: null,
      currentDeviceId: 'current',
    })).toBe('current');
    expect(resolveSessionLinkDeviceId({ linkedDeviceId: null, currentDeviceId: undefined })).toBeNull();
  });

  it('keeps an MCP App route bound to its execution computer over stale cache', () => {
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'old-cache',
      linkedDeviceId: 'execution-device',
      deviceIdSource: 'mcp-app',
    })).toBe('execution-device');
  });

  it('prefers the resolved companion home device or explicit bot route device over a stale shard on another computer', () => {
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'old-mac',
      listedPhysicalDeviceId: 'old-mac',
      linkedDeviceId: 'old-mac',
      companionHomeDeviceId: 'new-mini',
    })).toBe('new-mini');
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'old-mac',
      listedPhysicalDeviceId: 'old-mac',
      linkedDeviceId: 'new-mini',
      resourceKind: 'bot',
    })).toBe('new-mini');
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'canonical-mac',
      listedPhysicalDeviceId: 'relinked-old-id',
      linkedDeviceId: 'relinked-old-id',
      resourceKind: 'bot',
    })).toBe('canonical-mac');
  });

  it('pins companion thread routes to their creating computer even after the companion moves home', () => {
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'old-mac',
      listedPhysicalDeviceId: 'old-mac',
      linkedDeviceId: 'old-mac',
      resourceKind: 'bot',
      companionHomeDeviceId: 'new-mini',
      isCompanionThread: true,
    })).toBe('old-mac');
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'new-mini',
      listedPhysicalDeviceId: 'new-mini',
      linkedDeviceId: 'old-mac',
      companionHomeDeviceId: 'new-mini',
      isCompanionThread: true,
    })).toBe('old-mac');
    expect(resolveSessionLinkDeviceId({
      listedDeviceId: 'canonical-old-mac',
      listedPhysicalDeviceId: 'relinked-old-mac',
      linkedDeviceId: 'relinked-old-mac',
      companionHomeDeviceId: 'new-mini',
      isCompanionThread: true,
    })).toBe('canonical-old-mac');
  });

  it('shortens long session ids for display', () => {
    expect(shortSessionId('03e0c22d-19db-4ac5-814f-1ea04040b471')).toBe('03e0c22d…b471');
    expect(shortSessionId('short-id')).toBe('short-id');
  });
});
