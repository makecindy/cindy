// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GhostToolCard } from '../GhostToolCard';
import { applyGhostCardBusyVisual, syncGhostCardBusyStyle } from '@/cindy-brain/ghostCardBusy';
import {
  applyMotionPreference,
  installMotionPreferenceRuntime,
} from '@/lib/motionPreference';
import { DEFAULT_APPEARANCE_SETTINGS } from '../../../../shared/appearanceSettings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/cindy-brain/useGhostCardThemeVars', () => ({ useGhostCardThemeVars: () => '' }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => [] }));
vi.mock('@/features/right-sidebar/lib/mailPreview', () => ({ openMailCard: vi.fn() }));
vi.mock('@/contexts/PrRefsContext', () => ({
  useTaskPrArchiveEligibility: () => ({ eligible: false, checkEligibility: () => false }),
  usePrStatuses: () => ({ statuses: new Map() }),
}));
vi.mock('../GhostCardModelSelect', () => ({ GhostCardModelSelect: () => null }));
vi.mock('../GhostCardSessionLink', () => ({ GhostCardSessionLink: () => null }));

function createFakeMatchMedia(initialReduced: boolean) {
  let reduced = initialReduced;
  const listeners = new Set<() => void>();
  const matchMedia = vi.fn((query: string) => ({
    media: query,
    get matches() {
      if (query.includes('reduce')) return reduced;
      if (query.includes('no-preference')) return !reduced;
      return false;
    },
    onchange: null,
    addEventListener: (_type: string, fn: () => void) => {
      listeners.add(fn);
    },
    removeEventListener: (_type: string, fn: () => void) => {
      listeners.delete(fn);
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;

  return {
    matchMedia,
    setSystemReduced(next: boolean) {
      reduced = next;
      for (const fn of [...listeners]) fn();
    },
  };
}

describe('GhostToolCard motionPreference live updates', () => {
  const originalMatchMedia = window.matchMedia;
  let disposeRuntime: (() => void) | null = null;

  afterEach(() => {
    cleanup();
    disposeRuntime?.();
    disposeRuntime = null;
    applyMotionPreference('system');
    window.matchMedia = originalMatchMedia;
    document.documentElement.style.removeProperty('--motion-spinner-cycle');
    vi.unstubAllGlobals();
  });

  function renderCardWithLiveDot() {
    vi.stubGlobal('electronAPI', {
      ghosts: {
        onCardPending: () => () => {},
        getCardPendingSnapshot: async () => ({}),
      },
    });
    const view = render(
      <GhostToolCard
        callId="live-card-1"
        ghostId="xd-sites"
        toolName="preview"
        toolInput={{}}
        html='<div><span data-ghost-live="1"></span></div>'
        height={80}
        running
      />,
    );
    const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
    frame.contentDocument!.open();
    frame.contentDocument!.write(frame.srcdoc);
    frame.contentDocument!.close();
    const dot = frame.contentDocument!.querySelector<HTMLElement>('[data-ghost-live]')!;
    const animations: Array<{ playState: string; play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> }> = [];
    const animate = vi.fn(() => {
      const animation = {
        playState: 'running',
        play: vi.fn(),
        pause: vi.fn(),
        cancel: vi.fn(),
      };
      animations.push(animation);
      return animation as unknown as Animation;
    });
    Object.defineProperty(dot, 'animate', { value: animate, configurable: true });
    fireEvent.load(frame);
    return { view, frame, dot, animate, animations };
  }

  it('starts and cancels live indicator animations when switching motionPreference on an open card', () => {
    const fake = createFakeMatchMedia(true);
    window.matchMedia = fake.matchMedia;
    disposeRuntime = installMotionPreferenceRuntime({
      getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, motionPreference: 'system' }),
    });

    const { view, frame, animate, animations } = renderCardWithLiveDot();
    expect(animate).not.toHaveBeenCalled();

    act(() => {
      applyMotionPreference('always');
    });
    expect(frame.contentDocument!.documentElement.dataset.motionPreference).toBe('always');
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animations[0]?.cancel).not.toHaveBeenCalled();

    act(() => {
      applyMotionPreference('reduce');
    });
    expect(frame.contentDocument!.documentElement.dataset.motionPreference).toBe('reduce');
    expect(animations[0]?.cancel).toHaveBeenCalledTimes(1);

    act(() => {
      applyMotionPreference('always');
    });
    expect(animate).toHaveBeenCalledTimes(2);

    view.unmount();
    expect(animations[1]?.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps busy spinner style motion-preference aware and refreshes spinner cycle token', () => {
    const doc = document.implementation.createHTMLDocument('busy');
    doc.body.innerHTML = '<button data-ghost-action="go">Go</button>';
    document.documentElement.style.setProperty('--motion-spinner-cycle', '0ms');

    applyGhostCardBusyVisual(doc, { actionId: 'go', label: 'Working', slow: false });
    const style = doc.head.querySelector<HTMLStyleElement>('style[data-xdt-host-style="card-busy"]');
    expect(style?.textContent).toContain(':where(:root:not([data-motion-preference="always"])) [data-xdt-busy-spinner]');
    expect(style?.textContent).toContain(':where(:root[data-motion-preference="reduce"]) [data-xdt-busy-spinner]');
    expect(style?.textContent).toContain('--motion-spinner-cycle:0ms');

    document.documentElement.style.setProperty('--motion-spinner-cycle', '900ms');
    syncGhostCardBusyStyle(doc);
    expect(style?.textContent).toContain('--motion-spinner-cycle:900ms');
  });
});
