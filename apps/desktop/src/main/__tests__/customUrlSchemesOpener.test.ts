import { describe, expect, it, vi } from 'vitest';
import {
  openCustomExternalUrl,
  openMcpAppExternalLink,
} from '../custom-url-schemes-opener.js';

// Basis: Issue #12251 desktop native confirmation + allowlist + MCP App openLink error boundary.
// Gap: Custom URL scheme prompt, fail-closed cancel, allowlist bypass, and error propagation had no tests.
// Minimal failing input: `eudic://dict/cut%20back`, `pab://internal.corp/app`, `ms-msdt://id/PCWDiagnostic`.
// Tier: unit.
describe('custom-url-schemes-opener', () => {
  const translate = (key: string, params?: Record<string, string>) =>
    params ? `${key}:${JSON.stringify(params)}` : key;

  it.each([
    'javascript:alert(1)',
    'file:///etc/passwd',
    'smb://fileserver/share',
    'ms-msdt://id/PCWDiagnostic',
    'cindy://session/abc',
    'eudic://user:pass@dict/word',
  ])('blocks dangerous or internal URL without prompting: %s', async (url) => {
    const showMessageBox = vi.fn();
    const openExternal = vi.fn();
    const res = await openCustomExternalUrl(url, {
      isAllowed: () => true,
      showMessageBox,
      openExternal,
      translate,
    });
    expect(res).toEqual({ ok: false, status: 'blocked' });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('prompts on first use and fails closed on Cancel', async () => {
    const showMessageBox = vi.fn().mockResolvedValue({ response: 0, checkboxChecked: false });
    const allowScheme = vi.fn();
    const openExternal = vi.fn();

    const res = await openCustomExternalUrl('eudic://dict/cut%20back', {
      isAllowed: () => false,
      allowScheme,
      showMessageBox,
      openExternal,
      translate,
    });

    expect(res).toEqual({ ok: false, status: 'cancelled', scheme: 'eudic' });
    expect(showMessageBox).toHaveBeenCalledWith(
      null,
      expect.objectContaining({
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        detail: expect.stringContaining('eudic://dict/cut%20back'),
      }),
    );
    expect(allowScheme).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('opens once without persisting when user selects Open Once', async () => {
    const showMessageBox = vi.fn().mockResolvedValue({ response: 1, checkboxChecked: false });
    const allowScheme = vi.fn();
    const openExternal = vi.fn().mockResolvedValue(undefined);

    const res = await openCustomExternalUrl('pab://internal.corp.example/dashboard', {
      isAllowed: () => false,
      allowScheme,
      showMessageBox,
      openExternal,
      translate,
    });

    expect(res).toEqual({ ok: true, status: 'opened', scheme: 'pab' });
    expect(allowScheme).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('pab://internal.corp.example/dashboard');
  });

  it('persists scheme and opens when user selects Always Allow', async () => {
    const showMessageBox = vi.fn().mockResolvedValue({ response: 2, checkboxChecked: false });
    const allowScheme = vi.fn();
    const openExternal = vi.fn().mockResolvedValue(undefined);

    const res = await openCustomExternalUrl('obsidian://open?vault=Notes', {
      isAllowed: () => false,
      allowScheme,
      showMessageBox,
      openExternal,
      translate,
    });

    expect(res).toEqual({ ok: true, status: 'opened', scheme: 'obsidian' });
    expect(allowScheme).toHaveBeenCalledWith('obsidian');
    expect(openExternal).toHaveBeenCalledWith('obsidian://open?vault=Notes');
  });

  it('skips confirmation when scheme is already allowlisted', async () => {
    const showMessageBox = vi.fn();
    const openExternal = vi.fn().mockResolvedValue(undefined);

    const res = await openCustomExternalUrl('anki://x-callback-url/addnote', {
      isAllowed: (scheme) => scheme === 'anki',
      showMessageBox,
      openExternal,
      translate,
    });

    expect(res).toEqual({ ok: true, status: 'opened', scheme: 'anki' });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('anki://x-callback-url/addnote');
  });

  it('returns failed status and throws MCP_APP_OPEN_LINK_FAILED when OS cannot open scheme', async () => {
    const openExternal = vi.fn().mockRejectedValue(new Error('No application knows how to open URL'));

    const res = await openCustomExternalUrl('eudic://dict/cut%20back', {
      isAllowed: () => true,
      openExternal,
      translate,
    });
    expect(res).toEqual({ ok: false, status: 'failed', scheme: 'eudic' });

    await expect(
      openMcpAppExternalLink('eudic://dict/cut%20back', {
        isAllowed: () => true,
        openExternal,
        translate,
      }),
    ).rejects.toThrow('MCP_APP_OPEN_LINK_FAILED');
  });

  it('throws MCP_APP_LINK_CANCELLED when user cancels custom scheme from MCP App', async () => {
    const showMessageBox = vi.fn().mockResolvedValue({ response: 0, checkboxChecked: false });
    await expect(
      openMcpAppExternalLink('eudic://dict/cut%20back', {
        isAllowed: () => false,
        showMessageBox,
        openExternal: vi.fn(),
        translate,
      }),
    ).rejects.toThrow('MCP_APP_LINK_CANCELLED');
  });

  it('opens http(s) MCP App links directly without custom scheme prompt', async () => {
    const showMessageBox = vi.fn();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    await openMcpAppExternalLink('https://example.com/docs', {
      showMessageBox,
      openExternal,
      translate,
    });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs');
  });

  // Basis: PR #14023 P1 review — confirmation dialog must coordinate with MCP App link grant deadline.
  // Gap: Late confirmation after grant expiry could launch external app while host already failed the RPC.
  // Minimal failing input: `openMcpAppExternalLink('eudic://dict/cut%20back', { timeoutMs: 25 })` with delayed confirm.
  // Tier: unit.
  it('aborts confirmation and refuses to open external app once grant timeoutMs expires', async () => {
    const allowScheme = vi.fn();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    let capturedSignal: AbortSignal | undefined;

    const showMessageBox = vi.fn().mockImplementation(
      (_parent, options: Electron.MessageBoxOptions) =>
        new Promise((resolve) => {
          capturedSignal = options.signal;
          options.signal?.addEventListener('abort', () => {
            // Even if a platform dialog resolves with "Always Allow" on abort,
            // the opener must still reject as expired and never launch the app.
            resolve({ response: 2, checkboxChecked: false });
          });
        }),
    );

    await expect(
      openMcpAppExternalLink('eudic://dict/cut%20back', {
        isAllowed: () => false,
        allowScheme,
        showMessageBox,
        openExternal,
        translate,
        timeoutMs: 25,
      }),
    ).rejects.toThrow('MCP_APP_LINK_NOT_AUTHORIZED');

    expect(capturedSignal?.aborted).toBe(true);
    expect(allowScheme).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('immediately expires without prompting when timeoutMs is already exhausted', async () => {
    const showMessageBox = vi.fn();
    const openExternal = vi.fn();
    const res = await openCustomExternalUrl('eudic://dict/cut%20back', {
      isAllowed: () => false,
      showMessageBox,
      openExternal,
      translate,
      timeoutMs: 0,
    });
    expect(res).toEqual({ ok: false, status: 'expired', scheme: 'eudic' });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  // Basis: PR #14023 P1 review — opener must not hang or launch if platform dialog ignores AbortSignal.
  // Gap: Without racing AbortSignal against showMessageBox, a dialog that ignores signal keeps waiting past expiry.
  // Minimal failing input: openMcpAppExternalLink('eudic://dict/cut%20back', { timeoutMs: 25 }) with non-aborting dialog.
  // Tier: unit.
  it('rejects immediately on timeoutMs expiry even if showMessageBox ignores AbortSignal and resolves late', async () => {
    const allowScheme = vi.fn();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    let resolveLateDialog!: (value: Electron.MessageBoxReturnValue) => void;

    const showMessageBox = vi.fn().mockImplementation(
      () =>
        new Promise<Electron.MessageBoxReturnValue>((resolve) => {
          resolveLateDialog = resolve;
        }),
    );

    await expect(
      openMcpAppExternalLink('eudic://dict/cut%20back', {
        isAllowed: () => false,
        allowScheme,
        showMessageBox,
        openExternal,
        translate,
        timeoutMs: 25,
      }),
    ).rejects.toThrow('MCP_APP_LINK_NOT_AUTHORIZED');

    // Simulate user clicking "Always Allow" after the grant has already expired.
    resolveLateDialog({ response: 2, checkboxChecked: false });
    await Promise.resolve();
    expect(allowScheme).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });
});
