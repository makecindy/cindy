// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const motionPreference = vi.hoisted(() => ({ reduced: false }));

const portraitRuntime = vi.hoisted(() => ({
  hubs: [] as Array<{
    ownerKey: string;
    mounted: number;
    destroyed: boolean;
    states: string[];
    partners: string[];
  }>,
  sdk: { PARTNER_BY_CLIENT_INDEX: { 0: 'cindy' } as Record<number, string> },
}));

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => motionPreference.reduced }));
vi.mock('../animated-avatar/companionPortraitRuntime', () => ({
  loadCompanionPortraitSdk: () => Promise.resolve(portraitRuntime.sdk),
  portraitPartnerId: (sdk: typeof portraitRuntime.sdk, index: number) =>
    sdk.PARTNER_BY_CLIENT_INDEX[index] ?? null,
  acquireCompanionPortraitHub: (_sdk: unknown, ownerKey: string) => {
    const record = {
      ownerKey,
      mounted: 0,
      destroyed: false,
      states: [] as string[],
      partners: [] as string[],
    };
    portraitRuntime.hubs.push(record);
    return {
      mount: (host: HTMLElement, partnerId: string) => {
        record.mounted += 1;
        record.partners.push(partnerId);
        host.innerHTML = '<svg data-companion-portrait-art=""></svg>';
        return {
          partnerId,
          unmount: () => {
            record.mounted -= 1;
            host.innerHTML = '';
          },
        };
      },
      setState: (_partnerId: string, state: string) => {
        record.states.push(state);
      },
    };
  },
  releaseCompanionPortraitHub: (ownerKey: string) => {
    const record = [...portraitRuntime.hubs].reverse().find((hub) => hub.ownerKey === ownerKey && !hub.destroyed);
    if (record) record.destroyed = true;
  },
}));
vi.mock('../animated-avatar/companionPortraitArt', () => ({ useCompanionPortraitArt: () => null }));

import { BotAvatar } from '../BotAvatar';
import { COMPANION_AVATAR_DONE_MS, type CompanionAvatarActivity } from '../animated-avatar/companionAvatarState';
import { identifyCompanionPortrait, resetCompanionPortraitIdentityForTests } from '../animated-avatar/companionPortraitIdentity';
import { resetCompanionAvatarCacheForTests } from '../companionAvatarCache';

const CINDY = { name: 'Cindy', avatar: 'cindy://avatar/preset/cindy' };

function portrait(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-companion-portrait-state]');
}

function lastHub() {
  return portraitRuntime.hubs.at(-1);
}

function renderAvatar(activity: CompanionAvatarActivity | null, options: { animateWhenIdle?: boolean; bot?: typeof CINDY } = {}) {
  return render(
    <BotAvatar
      bot={options.bot ?? CINDY}
      motion={{ ownerKey: 'cindy-default', activity, animateWhenIdle: options.animateWhenIdle }}
    />,
  );
}

function installWindowHiddenBridge(): (hidden: boolean) => void {
  let notify: ((hidden: boolean) => void) | null = null;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onWindowHiddenChange: (callback: (hidden: boolean) => void) => {
        notify = callback;
        return () => {
          notify = null;
        };
      },
    },
  });
  return (hidden) => notify?.(hidden);
}

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  private target: Element | null = null;

  constructor(private readonly callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.target = target;
  }

  unobserve(): void {}

  disconnect(): void {}

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  trigger(isIntersecting: boolean): void {
    this.callback([
      { isIntersecting, target: this.target } as unknown as IntersectionObserverEntry,
    ], this as unknown as IntersectionObserver);
  }
}

beforeEach(() => {
  motionPreference.reduced = false;
  portraitRuntime.hubs.length = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined });
  resetCompanionAvatarCacheForTests();
  resetCompanionPortraitIdentityForTests();
});

describe('BotAvatar companion motion', () => {
  it('keeps an idle companion static unless the surface animates idle companions', async () => {
    const view = renderAvatar(null);
    expect(portrait()).toBeNull();
    view.unmount();
    renderAvatar(null, { animateWhenIdle: true });
    expect(portrait()?.getAttribute('data-companion-portrait-state')).toBe('idle');
    await act(async () => {});
    expect(lastHub()?.partners).toEqual(['cindy']);
  });

  it('animates a working companion as thinking or coding by its working phase', async () => {
    const view = renderAvatar({ phase: 'running' });
    expect(portrait()?.getAttribute('data-companion-portrait-state')).toBe('thinking');
    view.rerender(
      <BotAvatar bot={CINDY} motion={{ ownerKey: 'cindy-default', activity: { phase: 'running', workingPhase: 'reading-file' } }} />,
    );
    expect(portrait()?.getAttribute('data-companion-portrait-state')).toBe('coding');
    await act(async () => {});
  });

  it('isolates eye movement and effect changes from message list observers', async () => {
    const { container } = renderAvatar({ phase: 'running' });
    await act(async () => {});
    const artwork = portrait()?.shadowRoot?.querySelector('svg');
    if (!artwork) throw new Error('Expected a mounted portrait');
    const observer = new MutationObserver(() => {});
    observer.observe(container, { subtree: true, attributes: true, childList: true });
    artwork.setAttribute('transform', 'translate(2, 1)');
    artwork.append(document.createElementNS(artwork.namespaceURI, 'path'));
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });

  it('keeps every surface static when reduced motion is on', () => {
    motionPreference.reduced = true;
    renderAvatar({ phase: 'running' }, { animateWhenIdle: true });
    expect(portrait()).toBeNull();
  });

  it('never animates artwork that is not a built-in companion portrait', () => {
    renderAvatar({ phase: 'running' }, { bot: { name: 'Writer', avatar: '🙂' } });
    expect(portrait()).toBeNull();
  });

  it('never reads bundled preset artwork to identify a portrait', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    renderAvatar({ phase: 'running' }, { bot: { name: 'Dash', avatar: 'cindy://avatar/preset/dash' } });
    await act(async () => {});
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(portrait()).toBeNull();
    fetchSpy.mockRestore();
  });

  it('shows a public avatarUrl instead of the Cindy preset portrait when both are present', async () => {
    const publicUrl = 'https://cdn.example.com/avatars/member.png';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(
      <BotAvatar
        bot={{ ...CINDY, avatarUrl: publicUrl }}
        motion={{ ownerKey: 'cindy-default', activity: { phase: 'running' }, animateWhenIdle: true }}
      />,
    );
    await act(async () => {});
    expect(portrait()).toBeNull();
    expect(document.querySelector('img')?.getAttribute('src')).toBe(publicUrl);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('leaves page-origin artwork unread instead of fetching it for identification', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(identifyCompanionPortrait(new URL('/assets/portrait.png', window.location.href).href)).resolves.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('shows done briefly and then settles back to the static portrait', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    renderAvatar({ phase: 'completed', lastActivityAtMs: 1_000_000 });
    expect(portrait()?.getAttribute('data-companion-portrait-state')).toBe('done');
    await act(async () => {});
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS + 1);
    });
    expect(portrait()).toBeNull();
  });
});

describe('BotAvatar companion motion element visibility', () => {
  it('releases the portrait hub while its hosting surface is hidden by layout and resumes the current state when it is shown again', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    FakeIntersectionObserver.instances.length = 0;
    renderAvatar({ phase: 'running' });
    await act(async () => {});
    const observer = FakeIntersectionObserver.instances.at(-1)!;
    act(() => observer.trigger(false));
    expect(portraitRuntime.hubs).toHaveLength(0);

    act(() => observer.trigger(true));
    await act(async () => {});
    expect(lastHub()?.mounted).toBe(1);
    expect(lastHub()?.states).toEqual(['thinking']);

    act(() => observer.trigger(false));
    expect(lastHub()?.mounted).toBe(0);
    expect(lastHub()?.destroyed).toBe(true);
    expect(portrait()?.shadowRoot?.querySelector('[data-companion-portrait-art]')).toBeNull();

    act(() => observer.trigger(true));
    await act(async () => {});
    expect(portraitRuntime.hubs).toHaveLength(2);
    expect(lastHub()?.mounted).toBe(1);
    expect(lastHub()?.states).toEqual(['thinking']);
  });
});

describe('BotAvatar companion motion window visibility', () => {
  it('releases the portrait hub while the window is hidden or minimized by the host and resumes the current state when shown again', async () => {
    const reportHidden = installWindowHiddenBridge();
    renderAvatar({ phase: 'running' });
    await act(async () => {});
    expect(lastHub()?.mounted).toBe(1);
    expect(lastHub()?.states).toEqual(['thinking']);
    act(() => reportHidden(true));
    expect(lastHub()?.mounted).toBe(0);
    expect(lastHub()?.destroyed).toBe(true);
    act(() => reportHidden(false));
    await act(async () => {});
    expect(portraitRuntime.hubs).toHaveLength(2);
    expect(lastHub()?.mounted).toBe(1);
    expect(lastHub()?.states).toEqual(['thinking']);
  });

  it('releases the portrait hub while the document is hidden', async () => {
    renderAvatar({ phase: 'running' });
    await act(async () => {});
    const hub = lastHub();
    expect(hub?.mounted).toBe(1);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(hub?.mounted).toBe(0);
    expect(hub?.destroyed).toBe(true);
    expect(portrait()?.shadowRoot?.querySelector('[data-companion-portrait-art]')).toBeNull();
  });
});
