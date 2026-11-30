import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn() },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  },
}));

import { parseMobileMarkdownInlines } from '../messageMarkdown';
import { openCustomExternalUrlMobile } from '../openCustomExternalUrl';

// Basis: Issue #12251 mobile Markdown parsing and confirmation/allowlist flow for custom URL schemes.
// Gap: Mobile Markdown stripped third-party schemes and had no confirmation/failure handling.
// Minimal failing input: `[cut back](eudic://dict/cut%20back)`, `[Intranet](pab://internal.corp/a)`, `file:///etc/passwd`.
// Tier: unit.
describe('mobile custom URL scheme support', () => {
  it('parses valid third-party custom URL scheme links in Markdown while ignoring blocked schemes', () => {
    expect(parseMobileMarkdownInlines('[cut back](eudic://dict/cut%20back)')).toEqual([
      { type: 'link', text: 'cut back', url: 'eudic://dict/cut%20back' },
    ]);
    expect(parseMobileMarkdownInlines('[Intranet](pab://internal.corp.example/app?q=1)')).toEqual([
      { type: 'link', text: 'Intranet', url: 'pab://internal.corp.example/app?q=1' },
    ]);

    for (const blocked of [
      '[x](javascript:alert(1))',
      '[x](data:text/html,hi)',
      '[x](smb://fileserver/share)',
      '[x](ms-msdt://id/PCWDiagnostic)',
    ]) {
      const tokens = parseMobileMarkdownInlines(blocked);
      expect(tokens.some((token) => token.type === 'link')).toBe(false);
    }
  });

  it('prompts on first use and respects Cancel, Open Once, and Always Allow', async () => {
    const openURL = vi.fn().mockResolvedValue(undefined);
    const allowScheme = vi.fn().mockResolvedValue(undefined);

    // Cancel
    const cancelled = await openCustomExternalUrlMobile('eudic://dict/cut%20back', {
      isAllowed: async () => false,
      allowScheme,
      openURL,
      alert: (_title, _message, buttons) => {
        buttons?.[0]?.onPress?.();
      },
    });
    expect(cancelled).toEqual({ ok: false, status: 'cancelled', scheme: 'eudic' });
    expect(openURL).not.toHaveBeenCalled();
    expect(allowScheme).not.toHaveBeenCalled();

    // Open Once
    const once = await openCustomExternalUrlMobile('pab://internal.corp.example/path', {
      isAllowed: async () => false,
      allowScheme,
      openURL,
      alert: (_title, _message, buttons) => {
        buttons?.[1]?.onPress?.();
      },
    });
    expect(once).toEqual({ ok: true, status: 'opened', scheme: 'pab' });
    expect(openURL).toHaveBeenCalledWith('pab://internal.corp.example/path');
    expect(allowScheme).not.toHaveBeenCalled();

    // Always Allow
    const always = await openCustomExternalUrlMobile('obsidian://open?vault=Notes', {
      isAllowed: async () => false,
      allowScheme,
      openURL,
      alert: (_title, _message, buttons) => {
        buttons?.[2]?.onPress?.();
      },
    });
    expect(always).toEqual({ ok: true, status: 'opened', scheme: 'obsidian' });
    expect(allowScheme).toHaveBeenCalledWith('obsidian');
    expect(openURL).toHaveBeenCalledWith('obsidian://open?vault=Notes');
  });

  it('skips prompt when allowlisted and shows failure alert when Linking.openURL rejects', async () => {
    const alert = vi.fn();
    const openURL = vi.fn().mockRejectedValue(new Error('Unable to open URL'));

    const res = await openCustomExternalUrlMobile('eudic://dict/cut%20back', {
      isAllowed: async () => true,
      openURL,
      alert,
    });

    expect(res).toEqual({ ok: false, status: 'failed', scheme: 'eudic' });
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('rejects hard-blocked schemes without alerting or calling Linking.openURL', async () => {
    const alert = vi.fn();
    const openURL = vi.fn();
    const res = await openCustomExternalUrlMobile('smb://fileserver/share', {
      isAllowed: async () => true,
      openURL,
      alert,
    });
    expect(res).toEqual({ ok: false, status: 'blocked' });
    expect(alert).not.toHaveBeenCalled();
    expect(openURL).not.toHaveBeenCalled();
  });
});
