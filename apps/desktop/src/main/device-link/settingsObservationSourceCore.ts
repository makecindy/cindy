import type { DesktopControlCommits } from './settingsObservationClientCore.js';

export type DesktopObservedCommits = DesktopControlCommits & { dispose(): void };

export function createDesktopSettingsObservationSource(ports: {
  readonly enabled?: boolean;
  profile(): string | null;
  observe(profile: string): DesktopObservedCommits;
}) {
  let held: { profile: string; source: DesktopObservedCommits } | undefined;
  let disposed = false;
  function release() {
    const previous = held;
    held = undefined;
    previous?.source.dispose();
  }
  return Object.freeze({
    commits(): DesktopControlCommits | null {
      if (ports.enabled !== true || disposed) return null;
      const profile = ports.profile();
      if (!profile) {
        release();
        return null;
      }
      if (held?.profile === profile && held.source.latest()) return held.source;
      release();
      const source = ports.observe(profile);
      held = { profile, source };
      return source;
    },
    dispose() {
      disposed = true;
      release();
    },
  });
}
