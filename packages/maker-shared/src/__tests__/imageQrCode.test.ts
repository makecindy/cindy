import { describe, expect, it } from 'vitest';
import { resolveImageQrCode, selectFirstValidImageQrCode } from '../imageQrCode.js';

describe('resolveImageQrCode', () => {
  it('resolves https and http links as openable on both mobile and desktop', () => {
    const httpsMobile = resolveImageQrCode('  https://cindy.app/docs?tab=1  ', 'mobile');
    expect(httpsMobile).toEqual({
      qr: { text: 'https://cindy.app/docs?tab=1', url: 'https://cindy.app/docs?tab=1' },
      text: 'https://cindy.app/docs?tab=1',
      link: { url: 'https://cindy.app/docs?tab=1', site: 'cindy.app', web: true },
      openLink: { url: 'https://cindy.app/docs?tab=1', site: 'cindy.app', web: true },
      copyKind: 'link',
    });

    const httpDesktop = resolveImageQrCode('http://localhost:3000/preview', 'desktop');
    expect(httpDesktop?.openLink).toEqual({
      url: 'http://localhost:3000/preview',
      site: 'localhost:3000',
      web: true,
    });
    expect(httpDesktop?.copyKind).toBe('link');
  });

  it('allows app deep links to open on mobile while keeping copy-only on desktop', () => {
    const mobileApp = resolveImageQrCode('weixin://dl/business/?t=abc123', 'mobile');
    expect(mobileApp?.openLink).toEqual({
      url: 'weixin://dl/business/?t=abc123',
      site: 'weixin',
      web: false,
    });
    expect(mobileApp?.copyKind).toBe('link');

    const desktopApp = resolveImageQrCode('weixin://dl/business/?t=abc123', 'desktop');
    expect(desktopApp?.link).toEqual({
      url: 'weixin://dl/business/?t=abc123',
      site: 'weixin',
      web: false,
    });
    expect(desktopApp?.openLink).toBeNull();
    expect(desktopApp?.copyKind).toBe('link');
  });

  it('blocks dangerous schemes, userinfo URLs, and non-URL content from direct opening', () => {
    for (const unsafe of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'blob:https://cindy.app/123',
      'about:blank',
      'vbscript:msgbox(1)',
      'https://user:secret@example.com/login',
      'WIFI:S:Office;T:WPA;P:12345678;;',
      'tel:+8613800138000',
      'BEGIN:VCARD\nFN:Alice\nEND:VCARD',
      'plain qr payload',
    ]) {
      for (const platform of ['mobile', 'desktop'] as const) {
        const result = resolveImageQrCode(unsafe, platform);
        expect(result).not.toBeNull();
        expect(result?.openLink).toBeNull();
        expect(result?.copyKind).toBe('text');
      }
    }
  });

  it('rejects empty, control-character, or oversized payloads', () => {
    expect(resolveImageQrCode(null, 'mobile')).toBeNull();
    expect(resolveImageQrCode('   ', 'desktop')).toBeNull();
    expect(resolveImageQrCode('https://example.com/\u0000bad', 'mobile')).toBeNull();
    expect(resolveImageQrCode('a'.repeat(2049), 'desktop')).toBeNull();
  });

  it('picks the first valid candidate from multiple scan results', () => {
    const picked = selectFirstValidImageQrCode(
      ['', 'bad\u0000payload', 'alipays://platformapi/startapp?appId=20000067', 'https://cindy.app'],
      'mobile',
    );
    expect(picked?.openLink?.site).toBe('alipays');
  });
});
