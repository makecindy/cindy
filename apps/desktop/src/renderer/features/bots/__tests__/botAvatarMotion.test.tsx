// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const motionPreference = vi.hoisted(() => ({ reduced: false }));

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => motionPreference.reduced }));
vi.mock('../animated-avatar/AnimatedCompanionPortrait', () => ({
  AnimatedCompanionPortrait: ({ state, portraitIndex }: { state: string; portraitIndex: number }) => (
    <span data-testid="animated-portrait" data-state={state} data-index={portraitIndex} />
  ),
}));
vi.mock('../animated-avatar/companionPortraitArt', () => ({ useCompanionPortraitArt: () => null }));

import { BotAvatar } from '../BotAvatar';
import { COMPANION_AVATAR_DONE_MS, type CompanionAvatarActivity } from '../animated-avatar/companionAvatarState';
import { identifyCompanionPortrait, resetCompanionPortraitIdentityForTests } from '../animated-avatar/companionPortraitIdentity';
import { resetCompanionAvatarCacheForTests } from '../companionAvatarCache';

const CINDY = { name: 'Cindy', avatar: 'cindy://avatar/preset/cindy' };

function portrait() {
  return screen.queryByTestId('animated-portrait');
}

function renderAvatar(activity: CompanionAvatarActivity | null, options: { animateWhenIdle?: boolean; bot?: typeof CINDY } = {}) {
  return render(
    <BotAvatar
      bot={options.bot ?? CINDY}
      motion={{ ownerKey: 'cindy-default', activity, animateWhenIdle: options.animateWhenIdle }}
    />,
  );
}

beforeEach(() => {
  motionPreference.reduced = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetCompanionAvatarCacheForTests();
  resetCompanionPortraitIdentityForTests();
});

describe('BotAvatar companion motion', () => {
  it('keeps an idle companion static unless the surface animates idle companions', () => {
    const view = renderAvatar(null);
    expect(portrait()).toBeNull();
    view.unmount();
    renderAvatar(null, { animateWhenIdle: true });
    expect(portrait()?.dataset.state).toBe('idle');
    expect(portrait()?.dataset.index).toBe('0');
  });

  it('animates a working companion as thinking or coding by its working phase', () => {
    const view = renderAvatar({ phase: 'running' });
    expect(portrait()?.dataset.state).toBe('thinking');
    view.rerender(
      <BotAvatar bot={CINDY} motion={{ ownerKey: 'cindy-default', activity: { phase: 'running', workingPhase: 'reading-file' } }} />,
    );
    expect(portrait()?.dataset.state).toBe('coding');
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

  it('leaves page-origin artwork unread instead of fetching it for identification', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(identifyCompanionPortrait(new URL('/assets/portrait.png', window.location.href).href)).resolves.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('shows done briefly and then settles back to the static portrait', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    renderAvatar({ phase: 'completed', lastActivityAtMs: 1_000_000 });
    expect(portrait()?.dataset.state).toBe('done');
    act(() => {
      vi.advanceTimersByTime(COMPANION_AVATAR_DONE_MS + 1);
    });
    expect(portrait()).toBeNull();
  });
});
