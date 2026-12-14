import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  voiceOverlayLoaded: vi.fn(),
  mainEntryLoaded: vi.fn(),
}));

vi.mock('../i18n', () => ({ i18nReady: Promise.resolve() }));
vi.mock('../voice-input-overlay-entry', () => {
  mocks.voiceOverlayLoaded();
  return {};
});
vi.mock('../main-entry', () => {
  mocks.mainEntryLoaded();
  return {};
});

describe('voice input overlay renderer entry dispatch & preview lightbox exports', () => {
  it('routes ?view=voice-input-overlay to voice-input-overlay-entry instead of main-entry', async () => {
    vi.stubGlobal('window', {
      location: { search: '?view=voice-input-overlay' },
      electronAPI: { logToMain: vi.fn() },
    });
    try {
      await import('../index');
      await vi.waitFor(() => {
        expect(mocks.voiceOverlayLoaded).toHaveBeenCalledOnce();
      });
      expect(mocks.mainEntryLoaded).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exports lazy TextLightbox and MermaidLightbox without an eager startup preloader', async () => {
    const mod = await import('../components/chat/lazyPreviewLightboxes');
    expect(typeof mod.TextLightbox).toBe('function');
    expect(typeof mod.MermaidLightbox).toBe('function');
    expect('schedulePreviewLightboxPreload' in mod).toBe(false);
  });
});
