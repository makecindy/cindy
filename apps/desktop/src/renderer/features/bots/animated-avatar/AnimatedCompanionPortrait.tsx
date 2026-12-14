import { useEffect, useRef, useState } from 'react';
import type { CindyAvatarHub, PartnerId } from '@/vendor/cindy-avatars/cindy-avatars.js';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { cn } from '@/lib/utils';
import type { CompanionAvatarState } from './companionAvatarState';
import {
  acquireCompanionPortraitHub,
  loadCompanionPortraitSdk,
  portraitPartnerId,
  releaseCompanionPortraitHub,
} from './companionPortraitRuntime';

export interface AnimatedCompanionPortraitProps {
  portraitIndex: number;
  ownerKey: string;
  state: CompanionAvatarState;
  pokeOnClick?: boolean;
  className?: string;
}

interface PortraitBinding {
  hub: CindyAvatarHub;
  partnerId: PartnerId;
}

export function AnimatedCompanionPortrait({
  portraitIndex,
  ownerKey,
  state,
  pokeOnClick = false,
  className,
}: AnimatedCompanionPortraitProps) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const previousState = useRef<CompanionAvatarState | null>(null);
  const [binding, setBinding] = useState<PortraitBinding | null>(null);
  const [inView, setInView] = useState(true);
  const windowShown = useWindowShown();

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => setInView(entries.some((entry) => entry.isIntersecting)),
      { rootMargin: '128px 0px' },
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const attached = windowShown && inView;

  useEffect(() => {
    if (!attached) return;
    let active = true;
    let release: (() => void) | null = null;
    void loadCompanionPortraitSdk().then(
      (sdk) => {
        const host = hostRef.current;
        const partnerId = portraitPartnerId(sdk, portraitIndex);
        if (!active || !host || !partnerId) return;
        const hub = acquireCompanionPortraitHub(sdk, ownerKey);
        const handle = hub.mount(host, partnerId, { mode: 'live', pokeOnClick });
        release = () => {
          handle.unmount();
          releaseCompanionPortraitHub(ownerKey);
        };
        setBinding({ hub, partnerId });
      },
      () => setBinding(null),
    );
    return () => {
      active = false;
      release?.();
      previousState.current = null;
      setBinding(null);
    };
  }, [attached, ownerKey, portraitIndex, pokeOnClick]);

  useEffect(() => {
    if (!binding) return;
    const changed = previousState.current !== null && previousState.current !== state;
    binding.hub.setState(binding.partnerId, state, { poke: changed });
    previousState.current = state;
  }, [binding, state]);

  return (
    <span
      ref={hostRef}
      aria-hidden
      className={cn('block', className)}
      style={{ contain: 'layout paint style' }}
      data-companion-portrait-state={state}
    />
  );
}
